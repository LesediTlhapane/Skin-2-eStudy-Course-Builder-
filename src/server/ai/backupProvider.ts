import type {
  AIProvider,
  AiProviderErrorCategory,
  AiProviderHealthState,
  ProviderCooldownStatus,
} from '../../types.js';
import type { AIProviderAdapter, AIRequest, AIResponse } from './types.js';
import { aiUsageContextStorage } from '../supabaseAdmin.js';
import {
  PROVIDER_SCOPE_MODEL,
  buildModelHealthSnapshot,
  getEffectiveHealthState,
  getProviderStateStore,
  isRecordBlockingAvailability,
  mapHealthStateToLegacyStatus,
} from './providerStateStore.js';
import { registerProviderStatusReader } from './usageTelemetry.js';

const PLACEHOLDER_KEYS = new Set([
  'MY_GEMINI_API_KEY',
  'YOUR_GEMINI_API_KEY',
  'MY_OPENAI_API_KEY',
  'YOUR_OPENAI_API_KEY',
  'MY_BACKUP_AI_API_KEY',
  'MY_THIRD_AI_PROVIDER_API_KEY',
  'YOUR_THIRD_AI_PROVIDER_API_KEY',
]);

const BILLING_COOLDOWN_MS = 30 * 60_000;
const DAILY_QUOTA_COOLDOWN_MS = 10 * 60_000;
const AUTH_COOLDOWN_MS = 5 * 60_000;
const MODEL_UNAVAILABLE_COOLDOWN_MS = 10 * 60_000;

function readCleanKey(...candidates: Array<string | undefined>): string | null {
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const trimmed = raw.trim().replace(/^["'](.*)["']$/, '$1').trim();
    if (
      trimmed.length > 10 &&
      !PLACEHOLDER_KEYS.has(trimmed) &&
      !/^__[A-Z0-9_]+__$/i.test(trimmed) &&
      !/^(?:MY|YOUR)_[A-Z0-9_]+$/i.test(trimmed)
    ) {
      return trimmed;
    }
  }
  return null;
}

function isPrivateOrUnsafeHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('169.254.') ||
    host.startsWith('192.168.') ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80')
  ) {
    return true;
  }
  const match172 = host.match(/^172\.(\d+)\./);
  if (match172) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

export function resolveSafeThirdProviderBaseUrl(): string | null {
  const raw =
    String(process.env.THIRD_AI_PROVIDER_BASE_URL || '').trim() ||
    String(process.env.BACKUP_AI_BASE_URL || '').trim() ||
    'https://api.openai.com/v1';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') {
      return null;
    }
    if (isPrivateOrUnsafeHost(parsed.hostname)) {
      return null;
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function getThirdProviderConfig(): {
  enabled: boolean;
  configured: boolean;
  displayName: string;
  apiKey: string | null;
  baseUrl: string | null;
  model: string;
  configError: string | null;
} {
  const explicitFlag = String(process.env.THIRD_AI_PROVIDER_ENABLED || '')
    .trim()
    .toLowerCase();
  const explicitlyDisabled = explicitFlag === 'false' || explicitFlag === '0' || explicitFlag === 'no';
  const apiKey = explicitlyDisabled
    ? null
    : readCleanKey(
        process.env.THIRD_AI_PROVIDER_API_KEY,
        process.env.OPENAI_API_KEY,
        process.env.BACKUP_AI_API_KEY
      );
  const rawBaseUrl =
    String(process.env.THIRD_AI_PROVIDER_BASE_URL || '').trim() ||
    String(process.env.BACKUP_AI_BASE_URL || '').trim();
  const baseUrl = resolveSafeThirdProviderBaseUrl();
  const displayName =
    String(process.env.THIRD_AI_PROVIDER_NAME || '').trim() ||
    'OpenAI-Compatible (Third Provider)';
  const model =
    String(process.env.THIRD_AI_PROVIDER_MODEL || '').trim() ||
    String(process.env.OPENAI_BACKUP_MODEL || '').trim() ||
    'gpt-4o-mini';

  let configError: string | null = null;
  if (!explicitlyDisabled && (explicitFlag === 'true' || Boolean(apiKey)) && rawBaseUrl && !baseUrl) {
    configError =
      'Invalid third provider base URL: only public HTTPS endpoints are permitted (localhost and private/internal addresses are blocked).';
  } else if (!explicitlyDisabled && explicitFlag === 'true' && !apiKey) {
    configError =
      'THIRD_AI_PROVIDER_ENABLED is true, but THIRD_AI_PROVIDER_API_KEY is not configured.';
  }

  const configured = Boolean(apiKey && baseUrl && !configError);

  return {
    enabled: configured,
    configured,
    displayName,
    apiKey,
    baseUrl,
    model,
    configError,
  };
}

export function getGeminiBackupApiKey(): string | null {
  return readCleanKey(process.env.GEMINI_API_KEY, process.env.GOOGLE_API_KEY);
}

export function getOpenAIBackupApiKey(): string | null {
  return getThirdProviderConfig().apiKey;
}

export function hasIndependentBackupConfigured(): {
  gemini: boolean;
  openai: boolean;
  any: boolean;
} {
  const gemini = Boolean(getGeminiBackupApiKey());
  const openai = getThirdProviderConfig().enabled;
  return { gemini, openai, any: gemini || openai };
}

export function isOpenAIInCooldown(model?: string): boolean {
  const store = getProviderStateStore();
  const now = Date.now();
  const providerRec = store.getStateSync('openai', PROVIDER_SCOPE_MODEL);
  if (isRecordBlockingAvailability(providerRec, now)) return true;
  if (model) {
    const modelRec = store.getStateSync('openai', model);
    if (isRecordBlockingAvailability(modelRec, now)) return true;
  }
  return false;
}

export function clearOpenAICooldownsForTest(): void {
  const store = getProviderStateStore();
  const existing = store.getAllSync().filter(r => r.provider === 'openai');
  for (const rec of existing) {
    store.upsertSync({
      provider: 'openai',
      modelId: rec.modelId,
      healthState: 'AVAILABLE',
      quotaStatus: 'UNKNOWN',
      cooldownUntilMs: null,
      resetAtMs: null,
      resetEvidence: 'unknown',
      isSuccess: true,
    });
  }
}

export function getOpenAICooldownStatus(): ProviderCooldownStatus {
  const cfg = getThirdProviderConfig();
  const store = getProviderStateStore();
  const now = Date.now();
  const rec = store.getStateSync('openai', PROVIDER_SCOPE_MODEL);
  const modelRecs = store
    .getAllSync()
    .filter(r => r.provider === 'openai' && r.modelId !== PROVIDER_SCOPE_MODEL)
    .map(r => buildModelHealthSnapshot(r, now));

  if (!cfg.enabled) {
    return {
      provider: 'openai',
      displayName: cfg.displayName,
      role: 'tertiary',
      configured: false,
      status: 'unconfigured',
      healthState: 'CONFIGURATION_ERROR',
      activeModel: null,
      quotaStatus: 'UNKNOWN',
      cooldownRemainingSeconds: 0,
      cooldownUntil: null,
      resetAt: null,
      resetEvidence: 'unknown',
      lastSuccessAt: rec?.lastSuccessAtMs ? new Date(rec.lastSuccessAtMs).toISOString() : null,
      lastFailureAt: rec?.lastFailureAtMs ? new Date(rec.lastFailureAtMs).toISOString() : null,
      lastFailureReason: cfg.configError ?? rec?.lastFailureReason ?? null,
      lastFailureCategory: cfg.configError ? 'configuration_error' : rec?.lastFailureCategory ?? null,
      models: modelRecs,
      message:
        cfg.configError || 'Optional third AI provider not configured (disabled by default).',
    };
  }

  const effectiveState = getEffectiveHealthState(rec, true, now);
  const remMs =
    effectiveState !== 'AVAILABLE' && rec?.cooldownUntilMs && rec.cooldownUntilMs > now
      ? rec.cooldownUntilMs - now
      : 0;
  const resetStillValid =
    rec?.resetAtMs !== null &&
    rec?.resetAtMs !== undefined &&
    rec.resetAtMs > now &&
    rec.resetEvidence !== 'unknown';

  return {
    provider: 'openai',
    displayName: cfg.displayName,
    role: 'tertiary',
    configured: true,
    status: mapHealthStateToLegacyStatus(effectiveState, true),
    healthState: effectiveState,
    activeModel: cfg.model,
    quotaStatus:
      effectiveState === 'DAILY_QUOTA_EXHAUSTED' || effectiveState === 'BILLING_LIMIT_REACHED'
        ? 'EXHAUSTED'
        : rec?.quotaStatus || 'UNKNOWN',
    cooldownRemainingSeconds: remMs > 0 ? Math.max(1, Math.ceil(remMs / 1000)) : 0,
    cooldownUntil:
      remMs > 0 && rec?.cooldownUntilMs ? new Date(rec.cooldownUntilMs).toISOString() : null,
    resetAt: resetStillValid && rec?.resetAtMs ? new Date(rec.resetAtMs).toISOString() : null,
    resetEvidence: resetStillValid && rec ? rec.resetEvidence : 'unknown',
    lastSuccessAt: rec?.lastSuccessAtMs ? new Date(rec.lastSuccessAtMs).toISOString() : null,
    lastFailureAt: rec?.lastFailureAtMs ? new Date(rec.lastFailureAtMs).toISOString() : null,
    lastFailureReason: rec?.lastFailureReason ?? null,
    lastFailureCategory: rec?.lastFailureCategory ?? null,
    requestsRemaining: rec?.requestsRemaining ?? null,
    requestsLimit: rec?.requestsLimit ?? null,
    tokensRemaining: rec?.tokensRemaining ?? null,
    tokensLimit: rec?.tokensLimit ?? null,
    models: modelRecs,
    message:
      effectiveState === 'AVAILABLE'
        ? undefined
        : rec?.lastFailureReason || `${cfg.displayName} is currently ${effectiveState.toLowerCase().replace(/_/g, ' ')}.`,
  };
}

export class BackupProviderError extends Error {
  status: number;
  code: string;
  retryable: boolean;
  provider: AIProvider;
  retryAfterSeconds?: number;
  resetAtMs?: number | null;
  resetEvidence?: 'provider_header' | 'provider_error' | 'unknown';
  errorCategory: AiProviderErrorCategory;

  constructor(params: {
    message: string;
    status?: number;
    code?: string;
    retryable?: boolean;
    provider: AIProvider;
    retryAfterSeconds?: number;
    resetAtMs?: number | null;
    resetEvidence?: 'provider_header' | 'provider_error' | 'unknown';
    errorCategory?: AiProviderErrorCategory;
  }) {
    super(params.message);
    this.name = 'BackupProviderError';
    this.status = params.status ?? 502;
    this.code = params.code ?? 'BACKUP_PROVIDER_FAILED';
    this.retryable = params.retryable ?? true;
    this.provider = params.provider;
    this.retryAfterSeconds = params.retryAfterSeconds;
    this.resetAtMs = params.resetAtMs ?? null;
    this.resetEvidence = params.resetEvidence ?? 'unknown';
    this.errorCategory =
      params.errorCategory ??
      (this.code === 'AI_SERVER_TIMEOUT' || this.status === 504
        ? 'timeout'
        : this.code === 'AI_BILLING_LIMIT_REACHED'
        ? 'billing_limit_reached'
        : this.code === 'AI_DAILY_QUOTA_EXHAUSTED'
        ? 'daily_quota_exhausted'
        : this.code === 'AI_PROVIDER_RATE_LIMIT' ||
          this.code === 'BACKUP_PROVIDER_RATE_LIMIT' ||
          this.status === 429
        ? 'rate_limited'
        : this.code === 'AI_PROVIDER_AUTH_FAILED' ||
          this.code === 'BACKUP_PROVIDER_AUTH_FAILED' ||
          this.status === 401 ||
          this.status === 403
        ? 'auth_failed'
        : this.code === 'AI_PROVIDER_CONFIG_ERROR' || this.code === 'BACKUP_PROVIDER_NOT_CONFIGURED'
        ? 'configuration_error'
        : this.code === 'AI_MODEL_UNAVAILABLE'
        ? 'model_unavailable'
        : 'network_or_transient');
  }
}

export class GeminiBackupProvider implements AIProviderAdapter {
  provider = 'gemini' as const;
  name = 'Google Gemini (gemini-3.8-flash)';

  isConfigured(): boolean {
    return Boolean(getGeminiBackupApiKey());
  }

  getKeyCount(): number {
    return this.isConfigured() ? 1 : 0;
  }

  async execute(request: AIRequest): Promise<AIResponse> {
    const { geminiProvider } = await import('./geminiProvider.js');
    return geminiProvider.execute(request);
  }
}

function parseRetryAfterHeader(headers: Headers | null | undefined): number | undefined {
  if (!headers) return undefined;
  const raw = headers.get('retry-after');
  if (!raw) return undefined;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec > 0) return Math.min(Math.ceil(sec), 86400);
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    const diff = Math.ceil((parsed - Date.now()) / 1000);
    if (diff > 0) return Math.min(diff, 86400);
  }
  return undefined;
}

function parseOptIntHeader(headers: Headers | null | undefined, name: string): number | null {
  const raw = headers?.get(name);
  if (raw == null) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : null;
}

export class OpenAIBackupProvider implements AIProviderAdapter {
  provider = 'openai' as const;
  name = 'OpenAI-Compatible (Third Provider)';

  isConfigured(): boolean {
    return getThirdProviderConfig().enabled;
  }

  getKeyCount(): number {
    return this.isConfigured() ? 1 : 0;
  }

  async execute(request: AIRequest): Promise<AIResponse> {
    const cfg = getThirdProviderConfig();
    if (!cfg.enabled || !cfg.apiKey || !cfg.baseUrl) {
      throw new BackupProviderError({
        provider: 'openai',
        status: 502,
        code: 'AI_PROVIDER_CONFIG_ERROR',
        errorCategory: 'configuration_error',
        retryable: false,
        message: 'Optional third AI provider is not configured or has an invalid HTTPS base URL.',
      });
    }

    const model = request.model?.trim() || cfg.model;
    const store = getProviderStateStore();
    if (isOpenAIInCooldown(model)) {
      const status = getOpenAICooldownStatus();
      const health = status.healthState || 'RATE_LIMITED';
      const code =
        health === 'BILLING_LIMIT_REACHED'
          ? 'AI_BILLING_LIMIT_REACHED'
          : health === 'DAILY_QUOTA_EXHAUSTED'
          ? 'AI_DAILY_QUOTA_EXHAUSTED'
          : health === 'AUTHENTICATION_FAILED'
          ? 'AI_PROVIDER_AUTH_FAILED'
          : health === 'MODEL_UNAVAILABLE'
          ? 'AI_MODEL_UNAVAILABLE'
          : 'AI_PROVIDER_RATE_LIMIT';
      throw new BackupProviderError({
        provider: 'openai',
        status: health === 'AUTHENTICATION_FAILED' ? 401 : health === 'MODEL_UNAVAILABLE' ? 502 : 429,
        code,
        retryable: health === 'RATE_LIMITED' || health === 'TEMPORARILY_UNAVAILABLE',
        retryAfterSeconds: status.cooldownRemainingSeconds || undefined,
        message: status.message || `${cfg.displayName} is currently unavailable (${health}).`,
      });
    }

    const startTime = Date.now();
    const timeoutMs = Math.min(Math.max(request.timeoutMs || 18000, 5000), 28000);
    const controller = new AbortController();
    const externalSignal = aiUsageContextStorage.getStore()?.abortSignal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        throw new BackupProviderError({
          provider: 'openai',
          status: 504,
          code: 'AI_SERVER_TIMEOUT',
          errorCategory: 'timeout',
          retryable: true,
          message: 'Third provider request cancelled because the request deadline expired or client disconnected.',
        });
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
      if (request.systemInstruction) {
        messages.push({ role: 'system', content: request.systemInstruction });
      }
      messages.push({ role: 'user', content: request.prompt });

      const response = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`,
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

      const reqRem = parseOptIntHeader(response.headers, 'x-ratelimit-remaining-requests');
      const reqLim = parseOptIntHeader(response.headers, 'x-ratelimit-limit-requests');
      const tokRem = parseOptIntHeader(response.headers, 'x-ratelimit-remaining-tokens');
      const tokLim = parseOptIntHeader(response.headers, 'x-ratelimit-limit-tokens');
      const retryAfterSec = parseRetryAfterHeader(response.headers);

      const payload: any = await response.json().catch(() => null);
      if (!response.ok) {
        const msg = String(
          payload?.error?.message || `${cfg.displayName} HTTP ${response.status}`
        );
        const errCode = String(payload?.error?.code || payload?.error?.type || '').toLowerCase();
        const combined = `${msg} ${errCode}`.toLowerCase();

        const isTimeout = response.status === 504;
        const isAuth = response.status === 401 || response.status === 403;
        const isModelNotFound =
          response.status === 404 ||
          errCode.includes('model_not_found') ||
          /model.*not\s+found|does not exist|decommissioned/i.test(msg);
        const isBilling =
          response.status === 402 ||
          errCode.includes('insufficient_quota') ||
          errCode.includes('billing_hard_limit') ||
          /billing|credit\s+balance|payment\s+required|insufficient_quota|exceeded your current quota/i.test(
            combined
          );
        const isDailyQuota =
          !isBilling &&
          response.status === 429 &&
          /per\s+day|daily\s+(?:limit|quota)|tokens\s+per\s+day|\bTPD\b|\bRPD\b/i.test(combined);
        const isRate = !isBilling && !isDailyQuota && response.status === 429;
        const isTransient = response.status === 500 || response.status === 502 || response.status === 503;

        let healthState: AiProviderHealthState = 'TEMPORARILY_UNAVAILABLE';
        let cooldownMs: number | null = 15_000;
        let category: AiProviderErrorCategory = 'network_or_transient';
        let outCode = 'BACKUP_PROVIDER_FAILED';
        let outStatus = 502;
        let retryable = true;
        let resetAtMs: number | null = null;
        let resetEvidence: 'provider_header' | 'provider_error' | 'unknown' = 'unknown';

        if (isBilling) {
          healthState = 'BILLING_LIMIT_REACHED';
          cooldownMs = BILLING_COOLDOWN_MS;
          category = 'billing_limit_reached';
          outCode = 'AI_BILLING_LIMIT_REACHED';
          outStatus = 429;
          retryable = false;
        } else if (isDailyQuota) {
          healthState = 'DAILY_QUOTA_EXHAUSTED';
          cooldownMs = retryAfterSec ? Math.max(retryAfterSec * 1000, DAILY_QUOTA_COOLDOWN_MS) : DAILY_QUOTA_COOLDOWN_MS;
          category = 'daily_quota_exhausted';
          outCode = 'AI_DAILY_QUOTA_EXHAUSTED';
          outStatus = 429;
          retryable = false;
          if (retryAfterSec) {
            resetAtMs = Date.now() + retryAfterSec * 1000;
            resetEvidence = 'provider_header';
          }
        } else if (isRate) {
          healthState = 'RATE_LIMITED';
          cooldownMs = Math.min(Math.max((retryAfterSec || 10) * 1000, 3000), 300_000);
          category = 'rate_limited';
          outCode = 'AI_PROVIDER_RATE_LIMIT';
          outStatus = 429;
          retryable = true;
          if (retryAfterSec) {
            resetAtMs = Date.now() + retryAfterSec * 1000;
            resetEvidence = 'provider_header';
          }
        } else if (isAuth) {
          healthState = 'AUTHENTICATION_FAILED';
          cooldownMs = AUTH_COOLDOWN_MS;
          category = 'auth_failed';
          outCode = 'AI_PROVIDER_AUTH_FAILED';
          outStatus = 401;
          retryable = false;
        } else if (isModelNotFound) {
          healthState = 'MODEL_UNAVAILABLE';
          cooldownMs = MODEL_UNAVAILABLE_COOLDOWN_MS;
          category = 'model_unavailable';
          outCode = 'AI_MODEL_UNAVAILABLE';
          outStatus = 502;
          retryable = false;
        } else if (isTimeout) {
          healthState = 'TEMPORARILY_UNAVAILABLE';
          cooldownMs = null;
          category = 'timeout';
          outCode = 'AI_SERVER_TIMEOUT';
          outStatus = 504;
          retryable = true;
        } else if (isTransient) {
          healthState = 'TEMPORARILY_UNAVAILABLE';
          cooldownMs = 15_000;
          category = 'network_or_transient';
          outCode = 'BACKUP_PROVIDER_FAILED';
          outStatus = 502;
          retryable = true;
        }

        const scopeModel = isModelNotFound ? model : PROVIDER_SCOPE_MODEL;
        store.upsertSync({
          provider: 'openai',
          modelId: scopeModel,
          healthState,
          quotaStatus: isBilling || isDailyQuota ? 'EXHAUSTED' : undefined,
          cooldownMs,
          resetAtMs,
          resetEvidence,
          failureReason: msg,
          failureCategory: category,
          requestsRemaining: reqRem,
          requestsLimit: reqLim,
          tokensRemaining: tokRem,
          tokensLimit: tokLim,
        });

        throw new BackupProviderError({
          provider: 'openai',
          status: outStatus,
          code: outCode,
          errorCategory: category,
          retryable,
          retryAfterSeconds: retryAfterSec,
          resetAtMs,
          resetEvidence,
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
          message: `${cfg.displayName} returned an empty response.`,
        });
      }

      store.upsertSync({
        provider: 'openai',
        modelId: PROVIDER_SCOPE_MODEL,
        healthState: 'AVAILABLE',
        quotaStatus: 'AVAILABLE',
        isSuccess: true,
        requestsRemaining: reqRem,
        requestsLimit: reqLim,
        tokensRemaining: tokRem,
        tokensLimit: tokLim,
      });
      store.upsertSync({
        provider: 'openai',
        modelId: model,
        healthState: 'AVAILABLE',
        quotaStatus: 'AVAILABLE',
        isSuccess: true,
      });

      return {
        text,
        provider: 'openai',
        model,
        finishReason: String(payload?.choices?.[0]?.finish_reason || '').trim() || undefined,
        failoverUsed: true,
        tokenSource: payload?.usage ? 'provider_reported' : 'estimated',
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
      const isAbort =
        err?.name === 'AbortError' || /abort|timed out|timeout/i.test(String(err?.message || ''));
      throw new BackupProviderError({
        provider: 'openai',
        status: isAbort ? 504 : 502,
        code: isAbort ? 'AI_SERVER_TIMEOUT' : 'BACKUP_PROVIDER_FAILED',
        errorCategory: isAbort ? 'timeout' : 'network_or_transient',
        retryable: true,
        message: isAbort
          ? `${cfg.displayName} request timed out after ${Math.round(timeoutMs / 1000)}s.`
          : String(err?.message || `${cfg.displayName} error.`),
      });
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}

export const geminiBackupProvider = new GeminiBackupProvider();
export const openaiBackupProvider = new OpenAIBackupProvider();
export const openAIBackupProvider = openaiBackupProvider;

registerProviderStatusReader('openai', getOpenAICooldownStatus);
