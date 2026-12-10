import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { AiProviderErrorCategory, ProviderCooldownStatus } from '../../types.js';
import type { AIProviderAdapter, AIRequest, AIResponse } from './types.js';
import { BackupProviderError, getGeminiBackupApiKey } from './backupProvider.js';
import { GEMINI_DEFAULT_MODEL, validateModelSelection } from './modelRegistry.js';
import { aiUsageContextStorage } from '../supabaseAdmin.js';
import {
  recordAiCallRetryOrRateLimit,
  recordAiDiagnosticEvent,
  registerProviderStatusReader,
} from './usageTelemetry.js';

type GeminiCooldownReason =
  | 'healthy'
  | 'rate_limited'
  | 'daily_quota_exhausted'
  | 'auth_failed'
  | 'model_unavailable';

const DAILY_QUOTA_COOLDOWN_MS = 10 * 60_000; // 10 minutes — stops daily quota retry storms
const AUTH_COOLDOWN_MS = 5 * 60_000; // 5 minutes — stops hammering invalid credentials
const MODEL_UNAVAILABLE_COOLDOWN_MS = 10 * 60_000;

let geminiCooldownUntil = 0;
let geminiCooldownReason: GeminiCooldownReason = 'healthy';
let geminiCooldownRetryAfterSeconds = 6;
let geminiCooldownMessage = 'Google Gemini quota or rate limit reached.';
const unavailableGeminiModels = new Map<string, number>();

export function isGeminiInCooldown(model?: string): boolean {
  const now = Date.now();
  if (geminiCooldownUntil > now) {
    return true;
  }
  if (geminiCooldownUntil > 0 && geminiCooldownUntil <= now) {
    geminiCooldownUntil = 0;
    geminiCooldownReason = 'healthy';
  }
  if (model) {
    const modelUntil = unavailableGeminiModels.get(model) || 0;
    if (modelUntil > now) return true;
    if (modelUntil > 0) unavailableGeminiModels.delete(model);
  }
  return false;
}

export function getGeminiCooldownStatus(): ProviderCooldownStatus {
  const configured = Boolean(getGeminiBackupApiKey());
  if (!configured) {
    return {
      provider: 'gemini',
      configured: false,
      status: 'unconfigured',
      cooldownRemainingSeconds: 0,
      message: 'GEMINI_API_KEY not configured.',
    };
  }
  const now = Date.now();
  if (geminiCooldownUntil > now) {
    return {
      provider: 'gemini',
      configured: true,
      status: geminiCooldownReason === 'healthy' ? 'rate_limited' : geminiCooldownReason,
      cooldownRemainingSeconds: Math.max(1, Math.ceil((geminiCooldownUntil - now) / 1000)),
      message: geminiCooldownMessage,
    };
  }
  if (geminiCooldownUntil > 0) {
    geminiCooldownUntil = 0;
    geminiCooldownReason = 'healthy';
  }
  return {
    provider: 'gemini',
    configured: true,
    status: 'healthy',
    cooldownRemainingSeconds: 0,
  };
}

export function clearGeminiCooldownsForTest(): void {
  geminiCooldownUntil = 0;
  geminiCooldownReason = 'healthy';
  geminiCooldownRetryAfterSeconds = 6;
  geminiCooldownMessage = 'Google Gemini quota or rate limit reached.';
  unavailableGeminiModels.clear();
}

function parseRetryAfterHeaderSeconds(headers?: any): number | undefined {
  if (!headers) return undefined;
  const raw =
    typeof headers.get === 'function'
      ? headers.get('retry-after')
      : headers['retry-after'] ?? headers['Retry-After'];
  if (raw == null) return undefined;
  const asNum = Number(raw);
  if (Number.isFinite(asNum) && asNum > 0) {
    return Math.min(Math.ceil(asNum), 3600);
  }
  if (typeof raw === 'string') {
    const parsedDate = Date.parse(raw);
    if (Number.isFinite(parsedDate)) {
      const diffSec = Math.ceil((parsedDate - Date.now()) / 1000);
      if (diffSec > 0) return Math.min(diffSec, 3600);
    }
  }
  return undefined;
}

export function parseGeminiErrorDetails(
  rawMsg: string,
  headers?: any
): {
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
      const msgMatch = working.match(/"message"\s*:\s*"([^"]+)"/);
      if (msgMatch?.[1]) {
        working = msgMatch[1].replace(/\\n/g, ' ').trim();
      }
    }
  }

  let retryAfterSeconds: number | undefined = parseRetryAfterHeaderSeconds(headers);
  const retryTextMatch =
    working.match(/retry in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?!s))?\s*(?:([\d.]+)\s*(ms|s))?\b/i) ||
    rawMsg.match(/"retryDelay"\s*:\s*"([\d.]+)\s*s"/i);
  if (retryTextMatch) {
    let secs: number;
    if (retryTextMatch.length >= 5) {
      const h = Number(retryTextMatch[1] || 0);
      const m = Number(retryTextMatch[2] || 0);
      const val = Number(retryTextMatch[3] || 0);
      const unit = (retryTextMatch[4] || 's').toLowerCase();
      secs = h * 3600 + m * 60 + (unit === 'ms' ? Math.ceil(val / 1000) : Math.ceil(val));
    } else {
      secs = Math.ceil(Number(retryTextMatch[1] || 0));
    }
    if (Number.isFinite(secs) && secs > 0) {
      const clamped = Math.min(Math.max(secs, 3), 3600);
      retryAfterSeconds = retryAfterSeconds ? Math.max(retryAfterSeconds, clamped) : clamped;
    }
  }

  const isQuotaBillingExhausted =
    /exceeded your current quota|plan and billing|billing details|limit:\s*0\b|per[_\s-]?day|daily\s+(?:limit|quota)|tokens\s+per\s+day|\bTPD\b|\bRPD\b|requests\s+per\s+day/i.test(
      `${rawMsg} ${working}`
    );

  const firstSentence = working
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\* Quota exceeded.*$/is, '')
    .replace(/For more information on this error[^.]*\./gi, '')
    .replace(/To monitor your current usage[^.]*\./gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  const cleanMessage = isQuotaBillingExhausted
    ? 'Google Gemini API quota exceeded (daily/billing limit reached). Failing over to Groq secondary provider.'
    : firstSentence || 'Google Gemini rate limit reached. Failing over or retry briefly.';

  return {
    cleanMessage: cleanMessage.slice(0, 220),
    retryAfterSeconds: isQuotaBillingExhausted
      ? retryAfterSeconds
        ? Math.max(retryAfterSeconds, 20)
        : Math.round(DAILY_QUOTA_COOLDOWN_MS / 1000)
      : retryAfterSeconds,
    isQuotaBillingExhausted,
  };
}

function mapThinkingLevel(level?: AIRequest['thinkingLevel']): ThinkingLevel | undefined {
  if (!level) return undefined;
  if (level === 'LOW') return ThinkingLevel.LOW;
  if (level === 'MEDIUM') return ThinkingLevel.MEDIUM;
  if (level === 'HIGH') return ThinkingLevel.HIGH;
  return undefined;
}

function estimateTokensFromChars(text: string): number {
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}

export class GeminiProvider implements AIProviderAdapter {
  provider = 'gemini' as const;
  name = 'Google Gemini Flash (gemini-3.8-flash)';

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

    const model = validateModelSelection('gemini', request.model) || GEMINI_DEFAULT_MODEL;
    const usageCtx = aiUsageContextStorage.getStore();

    if (isGeminiInCooldown(model)) {
      const now = Date.now();
      const modelUntil = unavailableGeminiModels.get(model) || 0;
      if (modelUntil > now && geminiCooldownUntil <= now) {
        throw new BackupProviderError({
          provider: 'gemini',
          status: 502,
          code: 'AI_MODEL_UNAVAILABLE',
          errorCategory: 'model_unavailable',
          retryable: false,
          message: `Gemini model "${model}" is temporarily marked unavailable after upstream 404.`,
        });
      }
      const remSec = Math.max(
        3,
        Math.ceil((geminiCooldownUntil - now) / 1000) || geminiCooldownRetryAfterSeconds
      );
      const code =
        geminiCooldownReason === 'daily_quota_exhausted'
          ? 'AI_DAILY_QUOTA_EXHAUSTED'
          : geminiCooldownReason === 'auth_failed'
          ? 'AI_PROVIDER_AUTH_FAILED'
          : 'AI_PROVIDER_RATE_LIMIT';
      const errorCategory: AiProviderErrorCategory =
        geminiCooldownReason === 'daily_quota_exhausted'
          ? 'daily_quota_exhausted'
          : geminiCooldownReason === 'auth_failed'
          ? 'auth_failed'
          : 'rate_limited';
      throw new BackupProviderError({
        provider: 'gemini',
        status: geminiCooldownReason === 'auth_failed' ? 401 : 429,
        code,
        errorCategory,
        retryable: geminiCooldownReason === 'rate_limited',
        retryAfterSeconds: Math.min(remSec, 3600),
        message: geminiCooldownMessage,
      });
    }

    const startTime = Date.now();
    const isLongForm =
      request.taskCategory === 'long_form_content' || request.taskCategory === 'qa';
    // Bound Gemini to <=30s so Groq failover still has 18-20s inside Vercel's 60s maxDuration
    const defaultTimeout = isLongForm ? 26000 : 20000;
    const timeoutMs = Math.min(Math.max(request.timeoutMs || defaultTimeout, 5000), 30000);
    const deadline = startTime + timeoutMs;
    const defaultMaxTokens = isLongForm ? 16384 : 8192;
    const maxOutputTokens = Math.min(
      Math.max(request.maxTokens || defaultMaxTokens, 512),
      32768
    );
    const thinkingLevelEnum = mapThinkingLevel(request.thinkingLevel);
    const externalSignal = usageCtx?.abortSignal;

    const maxTransientAttempts = 2; // 1 initial + at most 1 bounded jittered retry on 500/502/503 only
    let lastError: any = null;

    for (let attempt = 0; attempt < maxTransientAttempts; attempt++) {
      if (externalSignal?.aborted) {
        throw new BackupProviderError({
          provider: 'gemini',
          status: 504,
          code: 'AI_SERVER_TIMEOUT',
          retryable: true,
          message: 'Gemini request cancelled because the request deadline expired or client disconnected.',
        });
      }
      const remaining = deadline - Date.now();
      if (remaining < 3000) {
        throw new BackupProviderError({
          provider: 'gemini',
          status: 504,
          code: 'AI_SERVER_TIMEOUT',
          retryable: true,
          message: `Gemini request timed out after ${Math.round(timeoutMs / 1000)}s.`,
        });
      }

      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      if (externalSignal) {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(), remaining);

      try {
        const ai = new GoogleGenAI({
          apiKey,
          httpOptions: {
            headers: {
              'User-Agent': 'aistudio-build',
            },
          },
        });

        // Omit deprecated temperature/topP/topK/candidateCount and thinkingBudget; thinkingLevel supported on Gemini 3 & 4 series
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
            ...(thinkingLevelEnum && /^gemini-(?:3(?:\.\d+)?|4)-/i.test(model)
              ? { thinkingConfig: { thinkingLevel: thinkingLevelEnum } }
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
        const hasMeasuredTokens =
          usageMeta &&
          (typeof usageMeta.promptTokenCount === 'number' ||
            typeof usageMeta.candidatesTokenCount === 'number');
        const inputTokens = hasMeasuredTokens
          ? Number(usageMeta.promptTokenCount || 0)
          : estimateTokensFromChars(`${request.systemInstruction || ''}\n${request.prompt}`);
        const outputTokens = hasMeasuredTokens
          ? Number(usageMeta.candidatesTokenCount || 0)
          : estimateTokensFromChars(text);

        return {
          text,
          provider: 'gemini',
          model,
          finishReason,
          failoverUsed: Boolean(request.preferBackupModel),
          tokenSource: hasMeasuredTokens ? 'provider_reported' : 'estimated',
          durationMs: Date.now() - startTime,
          usage: {
            inputTokens,
            outputTokens,
          },
        };
      } catch (err: any) {
        lastError = err;
        if (err instanceof BackupProviderError) throw err;
        const statusRaw = Number(err?.status || err?.statusCode || 0);
        const msg = String(err?.message || 'Gemini provider error.');
        const isAbort =
          err?.name === 'AbortError' ||
          statusRaw === 504 ||
          /abort|timed out|timeout/i.test(msg);
        const isAuth =
          statusRaw === 401 ||
          statusRaw === 403 ||
          /api[_\s]?key[_\s]?invalid|invalid api key|permission[_\s]?denied|unauthorized|unauthenticated/i.test(
            msg
          );
        const isModelNotFound =
          statusRaw === 404 ||
          /not[_\s]?found|model.*not\s+found|is not found for api version|unsupported model/i.test(
            msg
          );
        const isRate =
          statusRaw === 429 ||
          /rate limit|quota|resource[_\s]exhausted|too many requests/i.test(msg);
        const isTransientOutage =
          !isAbort &&
          !isAuth &&
          !isModelNotFound &&
          !isRate &&
          (statusRaw === 500 ||
            statusRaw === 502 ||
            statusRaw === 503 ||
            /overloaded|temporarily unavailable|internal error|econnreset|fetch failed|network/i.test(
              msg
            ));

        if (isRate) {
          const parsed = parseGeminiErrorDetails(msg, err?.headers || err?.response?.headers);
          const cooldownMs = parsed.isQuotaBillingExhausted
            ? Math.max(DAILY_QUOTA_COOLDOWN_MS, (parsed.retryAfterSeconds || 0) * 1000)
            : Math.min(Math.max((parsed.retryAfterSeconds || 8) * 1000, 4000), 120_000);
          geminiCooldownUntil = Date.now() + cooldownMs;
          geminiCooldownReason = parsed.isQuotaBillingExhausted
            ? 'daily_quota_exhausted'
            : 'rate_limited';
          geminiCooldownRetryAfterSeconds = Math.max(
            3,
            Math.min(3600, parsed.retryAfterSeconds || Math.ceil(cooldownMs / 1000))
          );
          geminiCooldownMessage = parsed.cleanMessage;

          recordAiCallRetryOrRateLimit({
            companyId: usageCtx?.companyId,
            provider: 'gemini',
            model,
            operation: request.operation || usageCtx?.operation,
            is429: true,
          });
          if (usageCtx?.requestId) {
            recordAiDiagnosticEvent({
              requestId: usageCtx.requestId,
              companyId: usageCtx.companyId,
              userId: usageCtx.userId,
              event: 'provider_error',
              endpoint: usageCtx.endpoint,
              operation: request.operation || usageCtx.operation,
              provider: 'gemini',
              model,
              durationMs: Date.now() - startTime,
              code: parsed.isQuotaBillingExhausted
                ? 'AI_DAILY_QUOTA_EXHAUSTED'
                : 'AI_PROVIDER_RATE_LIMIT',
              errorCategory: parsed.isQuotaBillingExhausted
                ? 'daily_quota_exhausted'
                : 'rate_limited',
              retryAfterSeconds: geminiCooldownRetryAfterSeconds,
              reason: parsed.cleanMessage,
            });
          }

          throw new BackupProviderError({
            provider: 'gemini',
            status: 429,
            code: parsed.isQuotaBillingExhausted
              ? 'AI_DAILY_QUOTA_EXHAUSTED'
              : 'AI_PROVIDER_RATE_LIMIT',
            errorCategory: parsed.isQuotaBillingExhausted
              ? 'daily_quota_exhausted'
              : 'rate_limited',
            retryable: !parsed.isQuotaBillingExhausted,
            retryAfterSeconds: geminiCooldownRetryAfterSeconds,
            message: parsed.cleanMessage,
          });
        }

        if (isAuth) {
          geminiCooldownUntil = Date.now() + AUTH_COOLDOWN_MS;
          geminiCooldownReason = 'auth_failed';
          geminiCooldownRetryAfterSeconds = Math.round(AUTH_COOLDOWN_MS / 1000);
          geminiCooldownMessage =
            'Google Gemini API credentials were rejected. Verify GEMINI_API_KEY configuration.';

          if (usageCtx?.requestId) {
            recordAiDiagnosticEvent({
              requestId: usageCtx.requestId,
              companyId: usageCtx.companyId,
              userId: usageCtx.userId,
              event: 'provider_error',
              endpoint: usageCtx.endpoint,
              operation: request.operation || usageCtx.operation,
              provider: 'gemini',
              model,
              durationMs: Date.now() - startTime,
              code: 'AI_PROVIDER_AUTH_FAILED',
              errorCategory: 'auth_failed',
              reason: geminiCooldownMessage,
            });
          }

          throw new BackupProviderError({
            provider: 'gemini',
            status: 401,
            code: 'AI_PROVIDER_AUTH_FAILED',
            errorCategory: 'auth_failed',
            retryable: false,
            message: geminiCooldownMessage,
          });
        }

        if (isModelNotFound) {
          unavailableGeminiModels.set(model, Date.now() + MODEL_UNAVAILABLE_COOLDOWN_MS);
          const unavailMsg = `Google Gemini model "${model}" is unavailable (HTTP 404). Verify GEMINI_MODEL is set to "${GEMINI_DEFAULT_MODEL}".`;
          if (usageCtx?.requestId) {
            recordAiDiagnosticEvent({
              requestId: usageCtx.requestId,
              companyId: usageCtx.companyId,
              userId: usageCtx.userId,
              event: 'provider_error',
              endpoint: usageCtx.endpoint,
              operation: request.operation || usageCtx.operation,
              provider: 'gemini',
              model,
              durationMs: Date.now() - startTime,
              code: 'AI_MODEL_UNAVAILABLE',
              errorCategory: 'model_unavailable',
              reason: unavailMsg,
            });
          }
          throw new BackupProviderError({
            provider: 'gemini',
            status: 502,
            code: 'AI_MODEL_UNAVAILABLE',
            errorCategory: 'model_unavailable',
            retryable: false,
            message: unavailMsg,
          });
        }

        if (isTransientOutage && attempt + 1 < maxTransientAttempts && !externalSignal?.aborted) {
          const jitterMs = 500 + Math.floor(Math.random() * 600);
          if (deadline - Date.now() > jitterMs + 5000) {
            recordAiCallRetryOrRateLimit({
              companyId: usageCtx?.companyId,
              provider: 'gemini',
              model,
              operation: request.operation || usageCtx?.operation,
              isRetry: true,
            });
            await new Promise<void>(resolve => {
              const t = setTimeout(() => {
                if (externalSignal) externalSignal.removeEventListener('abort', onAbortSleep);
                resolve();
              }, jitterMs);
              const onAbortSleep = () => {
                clearTimeout(t);
                resolve();
              };
              if (externalSignal) {
                externalSignal.addEventListener('abort', onAbortSleep, { once: true });
              }
            });
            continue;
          }
        }

        if (usageCtx?.requestId) {
          recordAiDiagnosticEvent({
            requestId: usageCtx.requestId,
            companyId: usageCtx.companyId,
            userId: usageCtx.userId,
            event: isAbort ? 'timeout' : 'provider_error',
            endpoint: usageCtx.endpoint,
            operation: request.operation || usageCtx.operation,
            provider: 'gemini',
            model,
            durationMs: Date.now() - startTime,
            code: isAbort ? 'AI_SERVER_TIMEOUT' : 'BACKUP_PROVIDER_FAILED',
            errorCategory: isAbort ? 'timeout' : 'network_or_transient',
            reason: isAbort
              ? `Gemini request timed out after ${Math.round(timeoutMs / 1000)}s.`
              : msg,
          });
        }

        throw new BackupProviderError({
          provider: 'gemini',
          status: isAbort ? 504 : 502,
          code: isAbort ? 'AI_SERVER_TIMEOUT' : 'BACKUP_PROVIDER_FAILED',
          errorCategory: isAbort ? 'timeout' : 'network_or_transient',
          retryable: true,
          message: isAbort
            ? `Gemini request timed out after ${Math.round(timeoutMs / 1000)}s.`
            : msg,
        });
      } finally {
        clearTimeout(timer);
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    throw new BackupProviderError({
      provider: 'gemini',
      status: 502,
      code: 'BACKUP_PROVIDER_FAILED',
      retryable: true,
      message: String(lastError?.message || 'Gemini provider failed.'),
    });
  }
}

export const geminiProvider = new GeminiProvider();

registerProviderStatusReader('gemini', getGeminiCooldownStatus);
