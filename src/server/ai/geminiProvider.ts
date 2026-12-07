import { GoogleGenAI } from '@google/genai';
import type { AIProviderAdapter, AIRequest, AIResponse } from './types.js';
import { BackupProviderError, getGeminiBackupApiKey } from './backupProvider.js';
import { GEMINI_DEFAULT_MODEL, validateModelSelection } from './modelRegistry.js';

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
      const isRate = statusRaw === 429 || /rate limit|quota|resource exhausted/i.test(msg);

      throw new BackupProviderError({
        provider: 'gemini',
        status: isAbort ? 504 : isRate ? 429 : isAuth ? 401 : 502,
        code: isAuth
          ? 'BACKUP_PROVIDER_AUTH_FAILED'
          : isRate
          ? 'BACKUP_PROVIDER_RATE_LIMIT'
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
