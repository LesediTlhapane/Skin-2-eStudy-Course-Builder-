import { GoogleGenAI } from '@google/genai';
import type { AIProviderAdapter, AIRequest, AIResponse } from './types.js';
import { BackupProviderError, getGeminiBackupApiKey } from './backupProvider.js';
import { GEMINI_DEFAULT_MODEL, validateModelSelection } from './modelRegistry.js';

let geminiRateLimitCooldownUntil = 0;
let geminiRateLimitRetryAfterSeconds = 6;
let geminiRateLimitCooldownMessage = 'Google Gemini quota or rate limit reached.';

export function isGeminiInCooldown(): boolean {
  if (geminiRateLimitCooldownUntil <= Date.now()) {
    geminiRateLimitCooldownUntil = 0;
    return false;
  }
  return true;
}

export function clearGeminiCooldownsForTest(): void {
  geminiRateLimitCooldownUntil = 0;
  geminiRateLimitRetryAfterSeconds = 6;
  geminiRateLimitCooldownMessage = 'Google Gemini quota or rate limit reached.';
}

export function parseGeminiErrorDetails(rawMsg: string): {
  cleanMessage: string;
  retryAfterSeconds?: number;
  isQuotaBillingExhausted: boolean;
} {
  let working = String(rawMsg || '').trim();

  // Extract structured Google API JSON message instead of leaking truncated JSON braces to the UI
  const jsonStart = working.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(working.slice(jsonStart));
      const nestedMsg = parsed?.error?.message || parsed?.message;
      if (typeof nestedMsg === 'string' && nestedMsg.trim()) {
        working = nestedMsg.trim();
      }
      const details = Array.isArray(parsed?.error?.details) ? parsed.error.details : [];
      for (const d of details) {
        if (typeof d?.retryDelay === 'string') {
          const m = d.retryDelay.match(/([\d.]+)\s*s/i);
          if (m) {
            const sec = Math.ceil(Number(m[1]));
            if (Number.isFinite(sec) && sec > 0) {
              working += ` (retry in ${sec}s)`;
            }
          }
        }
      }
    } catch {
      // Fallback: extract "message":"..." manually if JSON string was pre-truncated
      const msgMatch = working.match(/"message"\s*:\s*"([^"]+)"/);
      if (msgMatch?.[1]) {
        working = msgMatch[1].replace(/\\n/g, ' ').trim();
      }
    }
  }

  let retryAfterSeconds: number | undefined;
  const retryTextMatch =
    working.match(/retry in\s+([\d.]+)\s*(ms|s)\b/i) ||
    rawMsg.match(/"retryDelay"\s*:\s*"([\d.]+)\s*s"/i);
  if (retryTextMatch) {
    const val = Number(retryTextMatch[1]);
    if (Number.isFinite(val) && val > 0) {
      const unit = (retryTextMatch[2] || 's').toLowerCase();
      const secs = unit === 'ms' ? Math.ceil(val / 1000) : Math.ceil(val);
      retryAfterSeconds = Math.min(Math.max(secs, 3), 30);
    }
  }

  const isQuotaBillingExhausted =
    /exceeded your current quota|plan and billing|billing details|limit:\s*0\b/i.test(
      `${rawMsg} ${working}`
    );

  // Strip verbose Google docs URLs and metric bullet lists so user sees a crisp actionable explanation
  const firstSentence = working
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\* Quota exceeded.*$/is, '')
    .replace(/For more information on this error[^.]*\./gi, '')
    .replace(/To monitor your current usage[^.]*\./gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  const cleanMessage = isQuotaBillingExhausted
    ? 'Google Gemini API quota exceeded. Check your Gemini API plan/billing or switch to Groq in the AI model selector.'
    : firstSentence || 'Google Gemini rate limit reached. Please retry briefly or switch to Groq.';

  return {
    cleanMessage: cleanMessage.slice(0, 220),
    retryAfterSeconds: isQuotaBillingExhausted
      ? Math.max(retryAfterSeconds || 0, 20)
      : retryAfterSeconds,
    isQuotaBillingExhausted,
  };
}

export class GeminiProvider implements AIProviderAdapter {
  provider = 'gemini' as const;
  name = 'Google Gemini (gemini-4-hydrogen)';

  isConfigured(): boolean {
    return Boolean(getGeminiBackupApiKey());
  }

  getKeyCount(): number {
    return this.isConfigured() ? 1 : 0;
  }

  async execute(request: AIRequest): Promise<AIResponse> {
    const apiKey = getGeminiBackupApiKey();
    if (!apiKey) {
      throw new BackupProviderError({
        provider: 'gemini',
        status: 502,
        code: 'BACKUP_PROVIDER_NOT_CONFIGURED',
        retryable: false,
        message: 'Gemini provider is not configured (GEMINI_API_KEY missing).',
      });
    }

    if (isGeminiInCooldown()) {
      const remSec = Math.max(
        3,
        Math.min(
          30,
          Math.ceil((geminiRateLimitCooldownUntil - Date.now()) / 1000) ||
            geminiRateLimitRetryAfterSeconds
        )
      );
      throw new BackupProviderError({
        provider: 'gemini',
        status: 429,
        code: 'BACKUP_PROVIDER_RATE_LIMIT',
        retryable: true,
        retryAfterSeconds: Math.max(remSec, geminiRateLimitRetryAfterSeconds),
        message: geminiRateLimitCooldownMessage,
      });
    }

    const startTime = Date.now();
    const model = validateModelSelection('gemini', request.model) || GEMINI_DEFAULT_MODEL;
    const isLongForm =
      request.taskCategory === 'long_form_content' || request.taskCategory === 'qa';
    const defaultTimeout = isLongForm ? 65000 : 35000;
    const timeoutMs = Math.min(Math.max(request.timeoutMs || defaultTimeout, 5000), 90000);
    const defaultMaxTokens = isLongForm ? 16384 : 8192;
    const maxOutputTokens = Math.min(
      Math.max(request.maxTokens || defaultMaxTokens, 512),
      32768
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });

      // Omit deprecated temperature/topP/topK/candidateCount and thinkingBudget on gemini-4-*
      const response = await ai.models.generateContent({
        model,
        contents: request.prompt,
        config: {
          ...(request.systemInstruction
            ? { systemInstruction: request.systemInstruction }
            : {}),
          ...(request.responseFormat === 'json'
            ? { responseMimeType: 'application/json' }
            : {}),
          maxOutputTokens,
          abortSignal: controller.signal,
        },
      });

      const text = String(response?.text || '').trim();
      const finishReason =
        String(response?.candidates?.[0]?.finishReason || '').trim() || undefined;

      if (!text) {
        throw new BackupProviderError({
          provider: 'gemini',
          status: 502,
          code: 'BACKUP_PROVIDER_EMPTY',
          retryable: true,
          message: 'Gemini provider returned an empty response.',
        });
      }

      const usageMeta: any = response?.usageMetadata;
      return {
        text,
        provider: 'gemini',
        model,
        finishReason,
        failoverUsed: Boolean(request.preferBackupModel),
        durationMs: Date.now() - startTime,
        usage: usageMeta
          ? {
              inputTokens: usageMeta.promptTokenCount,
              outputTokens: usageMeta.candidatesTokenCount,
            }
          : undefined,
      };
    } catch (err: any) {
      if (err instanceof BackupProviderError) throw err;
      const statusRaw = Number(err?.status || err?.statusCode || 0);
      const msg = String(err?.message || 'Gemini provider error.');
      const isAbort =
        err?.name === 'AbortError' ||
        statusRaw === 504 ||
        /abort|timed out|timeout/i.test(msg);
      const isAuth = statusRaw === 401 || statusRaw === 403 || /api key|permission|unauthorized/i.test(msg);
      const isRate = statusRaw === 429 || /rate limit|quota|resource[_\s]exhausted/i.test(msg);

      if (isRate) {
        const parsed = parseGeminiErrorDetails(msg);
        const cooldownMs = parsed.isQuotaBillingExhausted
          ? 30_000
          : Math.min(Math.max((parsed.retryAfterSeconds || 6) * 1000, 4000), 20_000);
        geminiRateLimitCooldownUntil = Date.now() + cooldownMs;
        geminiRateLimitRetryAfterSeconds = parsed.retryAfterSeconds || 6;
        geminiRateLimitCooldownMessage = parsed.cleanMessage;

        throw new BackupProviderError({
          provider: 'gemini',
          status: 429,
          code: 'BACKUP_PROVIDER_RATE_LIMIT',
          retryable: true,
          retryAfterSeconds: parsed.retryAfterSeconds || 6,
          message: parsed.cleanMessage,
        });
      }

      throw new BackupProviderError({
        provider: 'gemini',
        status: isAbort ? 504 : isAuth ? 401 : 502,
        code: isAuth
          ? 'BACKUP_PROVIDER_AUTH_FAILED'
          : isAbort
          ? 'AI_SERVER_TIMEOUT'
          : 'BACKUP_PROVIDER_FAILED',
        retryable: !isAuth,
        message: isAbort
          ? `Gemini request timed out after ${Math.round(timeoutMs / 1000)}s.`
          : msg,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

export const geminiProvider = new GeminiProvider();
