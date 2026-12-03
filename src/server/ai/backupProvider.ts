import type { AIProvider } from '../../types.js';
import type { AIProviderAdapter, AIRequest, AIResponse } from './types.js';

const PLACEHOLDER_KEYS = new Set([
  'MY_GEMINI_API_KEY',
  'YOUR_GEMINI_API_KEY',
  'MY_OPENAI_API_KEY',
  'YOUR_OPENAI_API_KEY',
  'MY_BACKUP_AI_API_KEY',
]);

function readCleanKey(...candidates: Array<string | undefined>): string | null {
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length > 10 && !PLACEHOLDER_KEYS.has(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export function getGeminiBackupApiKey(): string | null {
  return readCleanKey(process.env.GEMINI_API_KEY, process.env.GOOGLE_API_KEY);
}

export function getOpenAIBackupApiKey(): string | null {
  return readCleanKey(process.env.OPENAI_API_KEY, process.env.BACKUP_AI_API_KEY);
}

export function hasIndependentBackupConfigured(): {
  gemini: boolean;
  openai: boolean;
  any: boolean;
} {
  const gemini = Boolean(getGeminiBackupApiKey());
  const openai = Boolean(getOpenAIBackupApiKey());
  return { gemini, openai, any: gemini || openai };
}

export class BackupProviderError extends Error {
  status: number;
  code: string;
  retryable: boolean;
  provider: AIProvider;

  constructor(params: {
    message: string;
    status?: number;
    code?: string;
    retryable?: boolean;
    provider: AIProvider;
  }) {
    super(params.message);
    this.name = 'BackupProviderError';
    this.status = params.status ?? 502;
    this.code = params.code ?? 'BACKUP_PROVIDER_FAILED';
    this.retryable = params.retryable ?? true;
    this.provider = params.provider;
  }
}

export class GeminiBackupProvider implements AIProviderAdapter {
  provider = 'gemini' as const;
  name = 'Google Gemini (Backup Provider)';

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
        message: 'Gemini backup provider is not configured.',
      });
    }

    const startTime = Date.now();
    const model = String(process.env.GEMINI_BACKUP_MODEL || '').trim() || 'gemini-2.5-flash';
    const timeoutMs = Math.min(Math.max(request.timeoutMs || 18000, 5000), 28000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent`;
      const body: Record<string, any> = {
        contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
        generationConfig: {
          temperature: typeof request.temperature === 'number' ? request.temperature : 0.2,
          maxOutputTokens: Math.min(Math.max(request.maxTokens || 2400, 256), 8192),
          ...(request.responseFormat === 'json'
            ? { responseMimeType: 'application/json' }
            : {}),
        },
      };
      if (request.systemInstruction) {
        body.systemInstruction = {
          parts: [{ text: request.systemInstruction }],
        };
      }

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const payload: any = await response.json().catch(() => null);
      if (!response.ok) {
        const msg =
          payload?.error?.message || `Gemini backup HTTP ${response.status}`;
        const isTimeout = response.status === 504;
        const isAuth = response.status === 401 || response.status === 403;
        const isRate = response.status === 429;
        throw new BackupProviderError({
          provider: 'gemini',
          status: isTimeout ? 504 : isRate ? 429 : 502,
          code: isAuth
            ? 'BACKUP_PROVIDER_AUTH_FAILED'
            : isRate
            ? 'BACKUP_PROVIDER_RATE_LIMIT'
            : isTimeout
            ? 'AI_SERVER_TIMEOUT'
            : 'BACKUP_PROVIDER_FAILED',
          retryable: !isAuth,
          message: msg,
        });
      }

      const text =
        payload?.candidates?.[0]?.content?.parts
          ?.map((p: any) => String(p?.text || ''))
          .join('')
          .trim() || '';
      if (!text) {
        throw new BackupProviderError({
          provider: 'gemini',
          status: 502,
          code: 'BACKUP_PROVIDER_EMPTY',
          retryable: true,
          message: 'Gemini backup provider returned an empty response.',
        });
      }

      return {
        text,
        provider: 'gemini',
        model,
        failoverUsed: true,
        durationMs: Date.now() - startTime,
        usage: payload?.usageMetadata
          ? {
              inputTokens: payload.usageMetadata.promptTokenCount,
              outputTokens: payload.usageMetadata.candidatesTokenCount,
            }
          : undefined,
      };
    } catch (err: any) {
      if (err instanceof BackupProviderError) throw err;
      const isAbort = err?.name === 'AbortError' || /abort|timed out|timeout/i.test(String(err?.message || ''));
      throw new BackupProviderError({
        provider: 'gemini',
        status: isAbort ? 504 : 502,
        code: isAbort ? 'AI_SERVER_TIMEOUT' : 'BACKUP_PROVIDER_FAILED',
        retryable: true,
        message: isAbort
          ? `Gemini backup request timed out after ${Math.round(timeoutMs / 1000)}s.`
          : String(err?.message || 'Gemini backup provider error.'),
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

export class OpenAIBackupProvider implements AIProviderAdapter {
  provider = 'openai' as const;
  name = 'OpenAI-Compatible (Backup Provider)';

  isConfigured(): boolean {
    return Boolean(getOpenAIBackupApiKey());
  }

  getKeyCount(): number {
    return this.isConfigured() ? 1 : 0;
  }

  async execute(request: AIRequest): Promise<AIResponse> {
    const apiKey = getOpenAIBackupApiKey();
    if (!apiKey) {
      throw new BackupProviderError({
        provider: 'openai',
        status: 502,
        code: 'BACKUP_PROVIDER_NOT_CONFIGURED',
        retryable: false,
        message: 'OpenAI-compatible backup provider is not configured.',
      });
    }

    const startTime = Date.now();
    const baseUrl = (
      String(process.env.BACKUP_AI_BASE_URL || '').trim() || 'https://api.openai.com/v1'
    ).replace(/\/+$/, '');
    const model = String(process.env.OPENAI_BACKUP_MODEL || '').trim() || 'gpt-4o-mini';
    const timeoutMs = Math.min(Math.max(request.timeoutMs || 18000, 5000), 28000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
      if (request.systemInstruction) {
        messages.push({ role: 'system', content: request.systemInstruction });
      }
      messages.push({ role: 'user', content: request.prompt });

      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: typeof request.temperature === 'number' ? request.temperature : 0.2,
          max_tokens: Math.min(Math.max(request.maxTokens || 2400, 256), 8192),
          ...(request.responseFormat === 'json'
            ? { response_format: { type: 'json_object' } }
            : {}),
        }),
        signal: controller.signal,
      });

      const payload: any = await response.json().catch(() => null);
      if (!response.ok) {
        const msg =
          payload?.error?.message || `OpenAI backup HTTP ${response.status}`;
        const isTimeout = response.status === 504;
        const isAuth = response.status === 401 || response.status === 403;
        const isRate = response.status === 429;
        throw new BackupProviderError({
          provider: 'openai',
          status: isTimeout ? 504 : isRate ? 429 : 502,
          code: isAuth
            ? 'BACKUP_PROVIDER_AUTH_FAILED'
            : isRate
            ? 'BACKUP_PROVIDER_RATE_LIMIT'
            : isTimeout
            ? 'AI_SERVER_TIMEOUT'
            : 'BACKUP_PROVIDER_FAILED',
          retryable: !isAuth,
          message: msg,
        });
      }

      const text = String(payload?.choices?.[0]?.message?.content || '').trim();
      if (!text) {
        throw new BackupProviderError({
          provider: 'openai',
          status: 502,
          code: 'BACKUP_PROVIDER_EMPTY',
          retryable: true,
          message: 'OpenAI backup provider returned an empty response.',
        });
      }

      return {
        text,
        provider: 'openai',
        model,
        failoverUsed: true,
        durationMs: Date.now() - startTime,
        usage: payload?.usage
          ? {
              inputTokens: payload.usage.prompt_tokens,
              outputTokens: payload.usage.completion_tokens,
            }
          : undefined,
      };
    } catch (err: any) {
      if (err instanceof BackupProviderError) throw err;
      const isAbort = err?.name === 'AbortError' || /abort|timed out|timeout/i.test(String(err?.message || ''));
      throw new BackupProviderError({
        provider: 'openai',
        status: isAbort ? 504 : 502,
        code: isAbort ? 'AI_SERVER_TIMEOUT' : 'BACKUP_PROVIDER_FAILED',
        retryable: true,
        message: isAbort
          ? `OpenAI backup request timed out after ${Math.round(timeoutMs / 1000)}s.`
          : String(err?.message || 'OpenAI backup provider error.'),
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

export const geminiBackupProvider = new GeminiBackupProvider();
export const openaiBackupProvider = new OpenAIBackupProvider();
