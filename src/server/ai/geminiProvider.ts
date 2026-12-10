import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type {
  AiProviderErrorCategory,
  AiProviderHealthState,
  ProviderCooldownStatus,
} from '../../types.js';
import type { AIProviderAdapter, AIRequest, AIResponse } from './types.js';
import { BackupProviderError, getGeminiBackupApiKey } from './backupProvider.js';
import {
  GEMINI_DEFAULT_MODEL,
  resolveGeminiModel,
  validateModelSelection,
} from './modelRegistry.js';
import { aiUsageContextStorage } from '../supabaseAdmin.js';
import {
  PROVIDER_SCOPE_MODEL,
  buildModelHealthSnapshot,
  getEffectiveHealthState,
  getProviderStateStore,
  isRecordBlockingAvailability,
  mapHealthStateToLegacyStatus,
} from './providerStateStore.js';
import {
  recordAiCallRetryOrRateLimit,
  recordAiDiagnosticEvent,
  registerProviderStatusReader,
} from './usageTelemetry.js';

const DAILY_QUOTA_COOLDOWN_MS = 10 * 60_000; // 10m circuit breaker when no provider reset timestamp exists
const BILLING_LIMIT_COOLDOWN_MS = 30 * 60_000; // 30m circuit breaker — never hammer billing-exhausted key
const AUTH_COOLDOWN_MS = 5 * 60_000;
const MODEL_UNAVAILABLE_COOLDOWN_MS = 10 * 60_000;

export function isGeminiInCooldown(model?: string): boolean {
  const store = getProviderStateStore();
  const now = Date.now();
  const providerRec = store.getStateSync('gemini', PROVIDER_SCOPE_MODEL);
  if (isRecordBlockingAvailability(providerRec, now)) {
    return true;
  }
  if (model) {
    const modelRec = store.getStateSync('gemini', model);
    if (isRecordBlockingAvailability(modelRec, now)) {
      return true;
    }
  }
  return false;
}

export function getGeminiCooldownStatus(): ProviderCooldownStatus {
  const configured = Boolean(getGeminiBackupApiKey());
  const store = getProviderStateStore();
  const now = Date.now();
  const rec = store.getStateSync('gemini', PROVIDER_SCOPE_MODEL);
  const modelRecs = store
    .getAllSync()
    .filter(r => r.provider === 'gemini' && r.modelId !== PROVIDER_SCOPE_MODEL)
    .map(r => buildModelHealthSnapshot(r, now));

  let activeModel: string | null = null;
  if (configured) {
    try {
      activeModel = resolveGeminiModel();
    } catch {
      activeModel = GEMINI_DEFAULT_MODEL;
    }
  }

  if (!configured) {
    return {
      provider: 'gemini',
      displayName: 'Google Gemini Flash',
      role: 'primary',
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
      lastFailureReason: rec?.lastFailureReason ?? null,
      lastFailureCategory: rec?.lastFailureCategory ?? null,
      models: modelRecs,
      message: 'GEMINI_API_KEY not configured.',
    };
  }

  let effectiveState = getEffectiveHealthState(rec, true, now);
  let activeRecord = rec;

  // If provider-level is available but the configured primary model is marked unavailable, reflect MODEL_UNAVAILABLE
  if (effectiveState === 'AVAILABLE' && activeModel) {
    const mRec = store.getStateSync('gemini', activeModel);
    if (isRecordBlockingAvailability(mRec, now) && mRec) {
      effectiveState = getEffectiveHealthState(mRec, true, now);
      activeRecord = mRec;
    }
  }

  const remMs =
    effectiveState !== 'AVAILABLE' &&
    activeRecord?.cooldownUntilMs &&
    activeRecord.cooldownUntilMs > now
      ? activeRecord.cooldownUntilMs - now
      : 0;

  const resetStillValid =
    activeRecord?.resetAtMs !== null &&
    activeRecord?.resetAtMs !== undefined &&
    activeRecord.resetAtMs > now &&
    activeRecord.resetEvidence !== 'unknown';

  const quotaStatus =
    effectiveState === 'DAILY_QUOTA_EXHAUSTED' || effectiveState === 'BILLING_LIMIT_REACHED'
      ? 'EXHAUSTED'
      : activeRecord?.quotaStatus || 'UNKNOWN';

  return {
    provider: 'gemini',
    displayName: 'Google Gemini Flash',
    role: 'primary',
    configured: true,
    status: mapHealthStateToLegacyStatus(effectiveState, true),
    healthState: effectiveState,
    activeModel,
    quotaStatus,
    cooldownRemainingSeconds: remMs > 0 ? Math.max(1, Math.ceil(remMs / 1000)) : 0,
    cooldownUntil:
      remMs > 0 && activeRecord?.cooldownUntilMs
        ? new Date(activeRecord.cooldownUntilMs).toISOString()
        : null,
    resetAt:
      resetStillValid && activeRecord?.resetAtMs
        ? new Date(activeRecord.resetAtMs).toISOString()
        : null,
    resetEvidence: resetStillValid && activeRecord ? activeRecord.resetEvidence : 'unknown',
    lastSuccessAt: rec?.lastSuccessAtMs ? new Date(rec.lastSuccessAtMs).toISOString() : null,
    lastFailureAt: activeRecord?.lastFailureAtMs
      ? new Date(activeRecord.lastFailureAtMs).toISOString()
      : null,
    lastFailureReason: activeRecord?.lastFailureReason ?? null,
    lastFailureCategory: activeRecord?.lastFailureCategory ?? null,
    requestsRemaining: rec?.requestsRemaining ?? null,
    requestsLimit: rec?.requestsLimit ?? null,
    tokensRemaining: rec?.tokensRemaining ?? null,
    tokensLimit: rec?.tokensLimit ?? null,
    models: modelRecs,
    message:
      effectiveState === 'AVAILABLE'
        ? undefined
        : activeRecord?.lastFailureReason ||
          'Google Gemini is temporarily unavailable.',
  };
}

export function clearGeminiCooldownsForTest(): void {
  const store = getProviderStateStore();
  // Reset any gemini records in the active shared store
  const existing = store.getAllSync().filter(r => r.provider === 'gemini');
  for (const rec of existing) {
    store.upsertSync({
      provider: 'gemini',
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

function parseRetryAfterHeaderSeconds(headers?: any): number | undefined {
  if (!headers) return undefined;
  const raw =
    typeof headers.get === 'function'
      ? headers.get('retry-after')
      : headers['retry-after'] ?? headers['Retry-After'];
  if (raw == null) return undefined;
  const asNum = Number(raw);
  if (Number.isFinite(asNum) && asNum > 0) {
    return Math.min(Math.ceil(asNum), 86400);
  }
  if (typeof raw === 'string') {
    const parsedDate = Date.parse(raw);
    if (Number.isFinite(parsedDate)) {
      const diffSec = Math.ceil((parsedDate - Date.now()) / 1000);
      if (diffSec > 0) return Math.min(diffSec, 86400);
    }
  }
  return undefined;
}

export function parseGeminiErrorDetails(
  rawMsg: string,
  headers?: any
): {
  cleanMessage: string;
  /** Strictly evidence-backed retry-after seconds from provider header or error payload; undefined if none supplied */
  retryAfterSeconds?: number;
  resetEvidence: 'provider_header' | 'provider_error' | 'unknown';
  isBillingLimitReached: boolean;
  isDailyQuotaExhausted: boolean;
  isQuotaBillingExhausted: boolean;
} {
  let working = String(rawMsg || '').trim();
  let errorPayloadRetrySec: number | undefined;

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
              errorPayloadRetrySec = errorPayloadRetrySec
                ? Math.max(errorPayloadRetrySec, sec)
                : sec;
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

  const headerRetrySec = parseRetryAfterHeaderSeconds(headers);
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
      const clamped = Math.min(Math.max(secs, 1), 86400);
      errorPayloadRetrySec = errorPayloadRetrySec
        ? Math.max(errorPayloadRetrySec, clamped)
        : clamped;
    }
  }

  let retryAfterSeconds: number | undefined;
  let resetEvidence: 'provider_header' | 'provider_error' | 'unknown' = 'unknown';
  if (headerRetrySec !== undefined && errorPayloadRetrySec !== undefined) {
    retryAfterSeconds = Math.max(headerRetrySec, errorPayloadRetrySec);
    resetEvidence = headerRetrySec >= errorPayloadRetrySec ? 'provider_header' : 'provider_error';
  } else if (headerRetrySec !== undefined) {
    retryAfterSeconds = headerRetrySec;
    resetEvidence = 'provider_header';
  } else if (errorPayloadRetrySec !== undefined) {
    retryAfterSeconds = errorPayloadRetrySec;
    resetEvidence = 'provider_error';
  }

  const combined = `${rawMsg} ${working}`;
  const isBillingLimitReached =
    /billing\s+(?:account|limit|disabled|not\s+enabled|quota|exceeded)|spending\s+limit|payment\s+required|insufficient\s+credits?|credit\s+balance/i.test(
      combined
    ) && !/free_tier|per[_\s-]?day|daily\s+(?:limit|quota)|tokens\s+per\s+day|\bTPD\b|\bRPD\b|requests\s+per\s+day/i.test(combined);

  const isDailyQuotaExhausted =
    !isBillingLimitReached &&
    /exceeded your current quota|free_tier|per[_\s-]?day|daily\s+(?:request\s+|token\s+)?(?:limit|quota)|tokens\s+per\s+day|\bTPD\b|\bRPD\b|requests\s+per\s+day|generaterequestsperday|limit:\s*0\b/i.test(
      combined
    );

  const isQuotaBillingExhausted = isBillingLimitReached || isDailyQuotaExhausted;

  // Preserve verified-only retryAfterSeconds (never invent when undefined),
  // while enforcing a sensible 20s minimum floor when Google returns a tiny retryDelay on quota exhaustion
  if (isQuotaBillingExhausted && retryAfterSeconds !== undefined && retryAfterSeconds < 20) {
    retryAfterSeconds = 20;
  }

  const firstSentence = working
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\* Quota exceeded.*$/is, '')
    .replace(/For more information on this error[^.]*\./gi, '')
    .replace(/To monitor your current usage[^.]*\./gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  const cleanMessage = isBillingLimitReached
    ? 'Google Gemini API billing limit reached or billing not enabled for this quota. Provider suspended until billing is updated; failing over to secondary provider.'
    : isDailyQuotaExhausted
    ? 'Google Gemini API quota exceeded (daily quota exhausted). Provider suspended to prevent repeated retries; failing over to secondary provider.'
    : firstSentence || 'Google Gemini rate limit reached. Failing over to secondary provider.';

  return {
    cleanMessage: cleanMessage.slice(0, 220),
    retryAfterSeconds,
    resetEvidence,
    isBillingLimitReached,
    isDailyQuotaExhausted,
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
        code: 'AI_PROVIDER_CONFIG_ERROR',
        errorCategory: 'configuration_error',
        retryable: false,
        message: 'Gemini provider is not configured (GEMINI_API_KEY missing).',
      });
    }

    const model = validateModelSelection('gemini', request.model) || GEMINI_DEFAULT_MODEL;
    const usageCtx = aiUsageContextStorage.getStore();
    const store = getProviderStateStore();

    if (isGeminiInCooldown(model)) {
      const now = Date.now();
      const modelRec = store.getStateSync('gemini', model);
      const providerRec = store.getStateSync('gemini', PROVIDER_SCOPE_MODEL);

      if (
        isRecordBlockingAvailability(modelRec, now) &&
        !isRecordBlockingAvailability(providerRec, now)
      ) {
        throw new BackupProviderError({
          provider: 'gemini',
          status: 502,
          code: 'AI_MODEL_UNAVAILABLE',
          errorCategory: 'model_unavailable',
          retryable: false,
          message:
            modelRec?.lastFailureReason ||
            `Gemini model "${model}" is marked unavailable after upstream 404.`,
        });
      }

      const health = getEffectiveHealthState(providerRec, true, now);
      const remSec =
        providerRec?.cooldownUntilMs && providerRec.cooldownUntilMs > now
          ? Math.max(1, Math.ceil((providerRec.cooldownUntilMs - now) / 1000))
          : undefined;
      const hasEvidence =
        providerRec?.resetAtMs !== null &&
        providerRec?.resetAtMs !== undefined &&
        providerRec.resetAtMs > now &&
        providerRec.resetEvidence !== 'unknown';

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
      const errorCategory: AiProviderErrorCategory =
        health === 'BILLING_LIMIT_REACHED'
          ? 'billing_limit_reached'
          : health === 'DAILY_QUOTA_EXHAUSTED'
          ? 'daily_quota_exhausted'
          : health === 'AUTHENTICATION_FAILED'
          ? 'auth_failed'
          : health === 'MODEL_UNAVAILABLE'
          ? 'model_unavailable'
          : 'rate_limited';

      throw new BackupProviderError({
        provider: 'gemini',
        status: health === 'AUTHENTICATION_FAILED' ? 401 : 429,
        code,
        errorCategory,
        retryable: health === 'RATE_LIMITED',
        retryAfterSeconds: hasEvidence ? remSec : undefined,
        resetAtMs: hasEvidence ? providerRec?.resetAtMs ?? null : null,
        resetEvidence: hasEvidence ? providerRec?.resetEvidence : 'unknown',
        message:
          providerRec?.lastFailureReason ||
          `Google Gemini is currently suspended (${health.toLowerCase().replace(/_/g, ' ')}).`,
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
          errorCategory: 'timeout',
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
          errorCategory: 'timeout',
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

        // Persist healthy state to shared store
        store.upsertSync({
          provider: 'gemini',
          modelId: PROVIDER_SCOPE_MODEL,
          healthState: 'AVAILABLE',
          quotaStatus: 'AVAILABLE',
          isSuccess: true,
        });
        store.upsertSync({
          provider: 'gemini',
          modelId: model,
          healthState: 'AVAILABLE',
          quotaStatus: 'AVAILABLE',
          isSuccess: true,
        });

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
        const isBilling402 =
          statusRaw === 402 ||
          /billing\s+(?:account|limit|disabled|not\s+enabled|quota)|payment\s+required/i.test(msg);
        const isRate =
          isBilling402 ||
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
          const isBilling = isBilling402 || parsed.isBillingLimitReached;
          const isDaily = !isBilling && parsed.isDailyQuotaExhausted;
          const healthState: AiProviderHealthState = isBilling
            ? 'BILLING_LIMIT_REACHED'
            : isDaily
            ? 'DAILY_QUOTA_EXHAUSTED'
            : 'RATE_LIMITED';

          const cooldownMs = isBilling
            ? BILLING_LIMIT_COOLDOWN_MS
            : isDaily
            ? Math.max(DAILY_QUOTA_COOLDOWN_MS, (parsed.retryAfterSeconds || 0) * 1000)
            : Math.min(Math.max((parsed.retryAfterSeconds || 8) * 1000, 4000), 120_000);

          // Strictly ONLY persist resetAtMs when backed by real provider Retry-After / retryDelay evidence
          const resetAtMs =
            parsed.retryAfterSeconds !== undefined && parsed.resetEvidence !== 'unknown'
              ? Date.now() + parsed.retryAfterSeconds * 1000
              : null;

          const errCode = isBilling
            ? 'AI_BILLING_LIMIT_REACHED'
            : isDaily
            ? 'AI_DAILY_QUOTA_EXHAUSTED'
            : 'AI_PROVIDER_RATE_LIMIT';
          const errCategory: AiProviderErrorCategory = isBilling
            ? 'billing_limit_reached'
            : isDaily
            ? 'daily_quota_exhausted'
            : 'rate_limited';

          store.upsertSync({
            provider: 'gemini',
            modelId: PROVIDER_SCOPE_MODEL,
            healthState,
            quotaStatus: isBilling || isDaily ? 'EXHAUSTED' : 'UNKNOWN',
            cooldownMs,
            resetAtMs,
            resetEvidence: resetAtMs ? parsed.resetEvidence : 'unknown',
            failureReason: parsed.cleanMessage,
            failureCategory: errCategory,
          });
          store.upsertSync({
            provider: 'gemini',
            modelId: model,
            healthState,
            quotaStatus: isBilling || isDaily ? 'EXHAUSTED' : 'UNKNOWN',
            cooldownMs,
            resetAtMs,
            resetEvidence: resetAtMs ? parsed.resetEvidence : 'unknown',
            failureReason: parsed.cleanMessage,
            failureCategory: errCategory,
          });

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
              code: errCode,
              errorCategory: errCategory,
              retryAfterSeconds: parsed.retryAfterSeconds,
              reason: parsed.cleanMessage,
            });
          }

          throw new BackupProviderError({
            provider: 'gemini',
            status: 429,
            code: errCode,
            errorCategory: errCategory,
            retryable: !isBilling && !isDaily,
            retryAfterSeconds: parsed.retryAfterSeconds,
            resetAtMs,
            resetEvidence: resetAtMs ? parsed.resetEvidence : 'unknown',
            message: parsed.cleanMessage,
          });
        }

        if (isAuth) {
          const authMsg =
            'Google Gemini API credentials were rejected. Verify GEMINI_API_KEY configuration.';
          store.upsertSync({
            provider: 'gemini',
            modelId: PROVIDER_SCOPE_MODEL,
            healthState: 'AUTHENTICATION_FAILED',
            quotaStatus: 'UNKNOWN',
            cooldownMs: AUTH_COOLDOWN_MS,
            resetAtMs: null,
            resetEvidence: 'unknown',
            failureReason: authMsg,
            failureCategory: 'auth_failed',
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
              code: 'AI_PROVIDER_AUTH_FAILED',
              errorCategory: 'auth_failed',
              reason: authMsg,
            });
          }

          throw new BackupProviderError({
            provider: 'gemini',
            status: 401,
            code: 'AI_PROVIDER_AUTH_FAILED',
            errorCategory: 'auth_failed',
            retryable: false,
            message: authMsg,
          });
        }

        if (isModelNotFound) {
          const unavailMsg = `Google Gemini model "${model}" is unavailable (HTTP 404). Verify GEMINI_MODEL is set to "${GEMINI_DEFAULT_MODEL}".`;
          store.upsertSync({
            provider: 'gemini',
            modelId: model,
            healthState: 'MODEL_UNAVAILABLE',
            quotaStatus: 'UNKNOWN',
            cooldownMs: MODEL_UNAVAILABLE_COOLDOWN_MS,
            resetAtMs: null,
            resetEvidence: 'unknown',
            failureReason: unavailMsg,
            failureCategory: 'model_unavailable',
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

        if (isTransientOutage) {
          store.upsertSync({
            provider: 'gemini',
            modelId: PROVIDER_SCOPE_MODEL,
            healthState: 'TEMPORARILY_UNAVAILABLE',
            cooldownMs: 15_000,
            resetAtMs: null,
            resetEvidence: 'unknown',
            failureReason: msg,
            failureCategory: 'network_or_transient',
          });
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
