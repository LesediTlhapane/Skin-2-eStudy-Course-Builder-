import crypto from 'node:crypto';
import Groq from 'groq-sdk';
import type { AIProviderAdapter, AIRequest, AIResponse } from './types.js';
import {
  PRIMARY_GROQ_MODEL,
  SECONDARY_GROQ_MODEL,
  getGroqApiKeys,
  getGroqBackupModels,
  getHighTpmGroqFallbackModels,
  isDeprecatedModelId,
  resolvePrimaryGroqModel,
  validateModelSelection,
} from './modelRegistry.js';
import { aiUsageContextStorage } from '../supabaseAdmin.js';
import type {
  AiProviderErrorCategory,
  AiProviderHealthState,
  ProviderCooldownStatus,
} from '../../types.js';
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
  recordGroqRateLimitHeaders,
  registerProviderStatusReader,
} from './usageTelemetry.js';

export { getGroqApiKeys };

export const GROQ_BACKUP_MODELS = [SECONDARY_GROQ_MODEL];

export class GroqRateLimitError extends Error {
  status = 429;
  code: 'AI_PROVIDER_RATE_LIMIT' | 'AI_DAILY_QUOTA_EXHAUSTED' | 'AI_BILLING_LIMIT_REACHED' =
    'AI_PROVIDER_RATE_LIMIT';
  errorCategory: AiProviderErrorCategory;
  retryAfterSeconds?: number;
  resetEvidence: 'provider_header' | 'provider_error' | 'unknown';
  backupAlreadyAttempted: boolean;
  retryable: boolean;
  constructor(
    message: string,
    retryAfterSeconds?: number,
    backupAlreadyAttempted = false,
    isDailyQuotaExhausted = false,
    isBillingLimitReached = false,
    resetEvidence: 'provider_header' | 'provider_error' | 'unknown' = 'unknown'
  ) {
    super(message);
    this.name = 'GroqRateLimitError';
    this.retryAfterSeconds =
      typeof retryAfterSeconds === 'number' && retryAfterSeconds > 0
        ? retryAfterSeconds
        : undefined;
    this.resetEvidence = resetEvidence;
    this.backupAlreadyAttempted = backupAlreadyAttempted;
    this.code = isBillingLimitReached
      ? 'AI_BILLING_LIMIT_REACHED'
      : isDailyQuotaExhausted
      ? 'AI_DAILY_QUOTA_EXHAUSTED'
      : 'AI_PROVIDER_RATE_LIMIT';
    this.errorCategory = isBillingLimitReached
      ? 'billing_limit_reached'
      : isDailyQuotaExhausted
      ? 'daily_quota_exhausted'
      : 'rate_limited';
    this.retryable = !isDailyQuotaExhausted && !isBillingLimitReached;
  }
}

export class GroqAuthError extends Error {
  status = 502;
  code = 'AI_PROVIDER_AUTH_FAILED';
  errorCategory: AiProviderErrorCategory = 'auth_failed';
  retryable = false;
  constructor(message = 'Groq API authentication failed. Please check configured Groq API keys.') {
    super(message);
    this.name = 'GroqAuthError';
  }
}

export class GroqModelUnavailableError extends Error {
  status = 502;
  code = 'AI_MODEL_UNAVAILABLE';
  errorCategory: AiProviderErrorCategory = 'model_unavailable';
  retryable = false;
  backupAlreadyAttempted: boolean;
  failedModels: string[];
  constructor(
    message: string,
    failedModels: string[] = [],
    backupAlreadyAttempted = false
  ) {
    super(message);
    this.name = 'GroqModelUnavailableError';
    this.failedModels = failedModels;
    this.backupAlreadyAttempted = backupAlreadyAttempted;
  }
}

export class GroqTimeoutError extends Error {
  status = 504;
  code = 'AI_SERVER_TIMEOUT';
  errorCategory: AiProviderErrorCategory = 'timeout';
  retryable = true;
  backupAlreadyAttempted: boolean;
  constructor(
    message = 'Groq AI request timed out before completion.',
    backupAlreadyAttempted = false
  ) {
    super(message);
    this.name = 'GroqTimeoutError';
    this.backupAlreadyAttempted = backupAlreadyAttempted;
  }
}

const INVALID_KEY_TTL_MS = 5 * 60_000;
const UNAVAILABLE_MODEL_TTL_MS = 10 * 60_000;
const DEFAULT_DAILY_QUOTA_COOLDOWN_MS = 10 * 60_000;
const MAX_COOLDOWN_MS = 60 * 60_000; // Preserve real Retry-After up to 60 minutes

type GroqCooldownKind = 'rate_limited' | 'daily_quota_exhausted';

interface GroqCooldownEntry {
  until: number;
  kind: GroqCooldownKind;
}

// Tracks temporary 429 cooldown windows & daily quota exhaustion per (apiKey + model), (orgId + model), and shared key/org daily exhaustion
const modelKeyCooldowns = new Map<string, GroqCooldownEntry>();
const orgModelCooldowns = new Map<string, GroqCooldownEntry>();
const keyDailyQuotaCooldowns = new Map<string, number>();
const orgDailyQuotaCooldowns = new Map<string, number>();
const orgByKeyFingerprint = new Map<string, string>();
const invalidKeyCooldowns = new Map<string, number>();
const unavailableModelCooldowns = new Map<string, number>();
const modelTokenCeilingCache = new Map<string, { maxTokens: number; expiresAt: number }>();

export function clearGroqCooldownsForTest(): void {
  modelKeyCooldowns.clear();
  orgModelCooldowns.clear();
  keyDailyQuotaCooldowns.clear();
  orgDailyQuotaCooldowns.clear();
  orgByKeyFingerprint.clear();
  invalidKeyCooldowns.clear();
  unavailableModelCooldowns.clear();
  modelTokenCeilingCache.clear();
  const store = getProviderStateStore();
  for (const rec of store.getAllSync().filter(r => r.provider === 'groq')) {
    store.upsertSync({
      provider: 'groq',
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

export function getGroqCooldownStatus(): ProviderCooldownStatus {
  const keys = getGroqApiKeys();
  const store = getProviderStateStore();
  const now = Date.now();
  const sharedProviderRec = store.getStateSync('groq', PROVIDER_SCOPE_MODEL);
  const modelRecs = store
    .getAllSync()
    .filter(r => r.provider === 'groq' && r.modelId !== PROVIDER_SCOPE_MODEL)
    .map(r => buildModelHealthSnapshot(r, now));

  let primaryModel: string;
  try {
    primaryModel = resolvePrimaryGroqModel();
  } catch {
    primaryModel = PRIMARY_GROQ_MODEL;
  }

  const resetStillValid =
    sharedProviderRec?.resetAtMs !== null &&
    sharedProviderRec?.resetAtMs !== undefined &&
    sharedProviderRec.resetAtMs > now &&
    sharedProviderRec.resetEvidence !== 'unknown';

  const baseMeta = {
    displayName: 'Groq Cloud',
    role: 'secondary' as const,
    activeModel: keys.length > 0 ? primaryModel : null,
    resetAt:
      resetStillValid && sharedProviderRec?.resetAtMs
        ? new Date(sharedProviderRec.resetAtMs).toISOString()
        : null,
    resetEvidence:
      resetStillValid && sharedProviderRec ? sharedProviderRec.resetEvidence : ('unknown' as const),
    lastSuccessAt: sharedProviderRec?.lastSuccessAtMs
      ? new Date(sharedProviderRec.lastSuccessAtMs).toISOString()
      : null,
    lastFailureAt: sharedProviderRec?.lastFailureAtMs
      ? new Date(sharedProviderRec.lastFailureAtMs).toISOString()
      : null,
    lastFailureReason: sharedProviderRec?.lastFailureReason ?? null,
    lastFailureCategory: sharedProviderRec?.lastFailureCategory ?? null,
    requestsRemaining: sharedProviderRec?.requestsRemaining ?? null,
    requestsLimit: sharedProviderRec?.requestsLimit ?? null,
    tokensRemaining: sharedProviderRec?.tokensRemaining ?? null,
    tokensLimit: sharedProviderRec?.tokensLimit ?? null,
    models: modelRecs,
  };

  if (keys.length === 0) {
    return {
      provider: 'groq',
      ...baseMeta,
      configured: false,
      status: 'unconfigured',
      healthState: 'CONFIGURATION_ERROR',
      quotaStatus: 'UNKNOWN',
      cooldownRemainingSeconds: 0,
      cooldownUntil: null,
      message: 'GROQ_API_KEY not configured.',
    };
  }

  // Respect shared serverless provider-wide block (e.g. written by another Vercel instance)
  if (isRecordBlockingAvailability(sharedProviderRec, now) && sharedProviderRec) {
    const effective = getEffectiveHealthState(sharedProviderRec, true, now);
    const remMs =
      sharedProviderRec.cooldownUntilMs && sharedProviderRec.cooldownUntilMs > now
        ? sharedProviderRec.cooldownUntilMs - now
        : 0;
    return {
      provider: 'groq',
      ...baseMeta,
      configured: true,
      status: mapHealthStateToLegacyStatus(effective, true),
      healthState: effective,
      quotaStatus:
        effective === 'DAILY_QUOTA_EXHAUSTED' || effective === 'BILLING_LIMIT_REACHED'
          ? 'EXHAUSTED'
          : sharedProviderRec.quotaStatus,
      cooldownRemainingSeconds: remMs > 0 ? Math.max(1, Math.ceil(remMs / 1000)) : 0,
      cooldownUntil:
        remMs > 0 && sharedProviderRec.cooldownUntilMs
          ? new Date(sharedProviderRec.cooldownUntilMs).toISOString()
          : null,
      message:
        sharedProviderRec.lastFailureReason ||
        `Groq Cloud is currently ${effective.toLowerCase().replace(/_/g, ' ')}.`,
    };
  }

  const activeKeys = keys.filter(k => !isKeyMarkedInvalid(k));
  if (activeKeys.length === 0) {
    let minAuthMs = Number.POSITIVE_INFINITY;
    for (const k of keys) {
      const rem = (invalidKeyCooldowns.get(keyFingerprint(k)) || 0) - now;
      if (rem > 0 && rem < minAuthMs) minAuthMs = rem;
    }
    const remSec = Number.isFinite(minAuthMs) ? Math.max(1, Math.ceil(minAuthMs / 1000)) : 60;
    return {
      provider: 'groq',
      ...baseMeta,
      configured: true,
      status: 'auth_failed',
      healthState: 'AUTHENTICATION_FAILED',
      quotaStatus: 'UNKNOWN',
      cooldownRemainingSeconds: remSec,
      cooldownUntil: new Date(now + remSec * 1000).toISOString(),
      message: 'All configured Groq API keys failed authentication.',
    };
  }

  const candidateModels = [primaryModel, SECONDARY_GROQ_MODEL];
  let anyReady = false;
  let soonestCooldownMs = Number.POSITIVE_INFINITY;
  let allExhaustedByDailyQuota = true;

  for (const m of candidateModels) {
    if (isModelMarkedUnavailable(m)) continue;
    for (const k of activeKeys) {
      const info = getCooldownInfo(k, m);
      if (info.remainingMs <= 0) {
        anyReady = true;
        break;
      }
      if (info.kind !== 'daily_quota_exhausted') {
        allExhaustedByDailyQuota = false;
      }
      if (info.remainingMs < soonestCooldownMs) soonestCooldownMs = info.remainingMs;
    }
    if (anyReady) break;
  }

  if (anyReady) {
    return {
      provider: 'groq',
      ...baseMeta,
      configured: true,
      status: 'healthy',
      healthState: 'AVAILABLE',
      quotaStatus: sharedProviderRec?.quotaStatus || 'UNKNOWN',
      cooldownRemainingSeconds: 0,
      cooldownUntil: null,
    };
  }

  if (Number.isFinite(soonestCooldownMs) && soonestCooldownMs > 0) {
    const isLongDaily = allExhaustedByDailyQuota || soonestCooldownMs >= 60_000;
    const remSec = Math.max(1, Math.ceil(soonestCooldownMs / 1000));
    return {
      provider: 'groq',
      ...baseMeta,
      configured: true,
      status: isLongDaily ? 'daily_quota_exhausted' : 'rate_limited',
      healthState: isLongDaily ? 'DAILY_QUOTA_EXHAUSTED' : 'RATE_LIMITED',
      quotaStatus: isLongDaily ? 'EXHAUSTED' : sharedProviderRec?.quotaStatus || 'UNKNOWN',
      cooldownRemainingSeconds: remSec,
      cooldownUntil: new Date(now + soonestCooldownMs).toISOString(),
      message: isLongDaily
        ? 'Groq daily token/request quota exhausted across available models.'
        : 'Groq Cloud temporary rate limit cooldown active across primary/secondary models.',
    };
  }

  return {
    provider: 'groq',
    ...baseMeta,
    configured: true,
    status: 'healthy',
    healthState: 'AVAILABLE',
    quotaStatus: sharedProviderRec?.quotaStatus || 'UNKNOWN',
    cooldownRemainingSeconds: 0,
    cooldownUntil: null,
  };
}

export function isGroqFullyCooledDown(): boolean {
  const status = getGroqCooldownStatus();
  return (
    status.configured &&
    status.status !== 'healthy' &&
    (status.cooldownRemainingSeconds > 0 ||
      status.healthState === 'BILLING_LIMIT_REACHED' ||
      status.healthState === 'DAILY_QUOTA_EXHAUSTED' ||
      status.healthState === 'AUTHENTICATION_FAILED')
  );
}

function getCachedModelTokenCeiling(model: string): number | null {
  const entry = modelTokenCeilingCache.get(model);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    modelTokenCeilingCache.delete(model);
    return null;
  }
  return entry.maxTokens;
}

function setCachedModelTokenCeiling(model: string, maxTokens: number): void {
  if (!Number.isFinite(maxTokens) || maxTokens < 256) return;
  const existing = getCachedModelTokenCeiling(model);
  const effective = existing !== null ? Math.min(existing, maxTokens) : maxTokens;
  modelTokenCeilingCache.set(model, {
    maxTokens: effective,
    expiresAt: Date.now() + UNAVAILABLE_MODEL_TTL_MS,
  });
}

// One-way short hash — NEVER expose raw API key suffix characters in telemetry, logs, or responses
function keyFingerprint(apiKey: string): string {
  const hash = crypto.createHash('sha256').update(String(apiKey || '')).digest('hex').slice(0, 8);
  return `key#${hash}`;
}

function cooldownKey(apiKey: string, model: string): string {
  return `${keyFingerprint(apiKey)}::${model}`;
}

function isKeyMarkedInvalid(apiKey: string): boolean {
  const fp = keyFingerprint(apiKey);
  const until = invalidKeyCooldowns.get(fp) || 0;
  if (until <= Date.now()) {
    if (until > 0) invalidKeyCooldowns.delete(fp);
    return false;
  }
  return true;
}

function markKeyInvalid(apiKey: string): void {
  invalidKeyCooldowns.set(keyFingerprint(apiKey), Date.now() + INVALID_KEY_TTL_MS);
}

function isModelMarkedUnavailable(model: string): boolean {
  if (isDeprecatedModelId(model)) return true;
  const now = Date.now();
  const sharedRec = getProviderStateStore().getStateSync('groq', model);
  if (
    sharedRec &&
    sharedRec.healthState === 'MODEL_UNAVAILABLE' &&
    isRecordBlockingAvailability(sharedRec, now)
  ) {
    return true;
  }
  const until = unavailableModelCooldowns.get(model) || 0;
  if (until <= now) {
    if (until > 0) unavailableModelCooldowns.delete(model);
    return false;
  }
  return true;
}

function markModelUnavailable(model: string): void {
  unavailableModelCooldowns.set(model, Date.now() + UNAVAILABLE_MODEL_TTL_MS);
  getProviderStateStore().upsertSync({
    provider: 'groq',
    modelId: model,
    healthState: 'MODEL_UNAVAILABLE',
    cooldownMs: UNAVAILABLE_MODEL_TTL_MS,
    resetAtMs: null,
    resetEvidence: 'unknown',
    failureReason: `Groq model "${model}" is unavailable (HTTP 404/decommissioned).`,
    failureCategory: 'model_unavailable',
  });
}

function extractOrgIdFromError(err: any): string | null {
  const msg = String(err?.message || '');
  const match = msg.match(/\bin organization [`'"]?(org_[A-Za-z0-9]+)[`'"]?/i);
  return match?.[1] || null;
}

function getCooldownInfo(
  apiKey: string,
  model: string
): { remainingMs: number; kind: GroqCooldownKind } {
  const now = Date.now();
  const fp = keyFingerprint(apiKey);
  const key = cooldownKey(apiKey, model);
  let rem = 0;
  let kind: GroqCooldownKind = 'rate_limited';

  const entry = modelKeyCooldowns.get(key);
  if (entry) {
    const d = entry.until - now;
    if (d > 0) {
      rem = d;
      kind = entry.kind;
    } else {
      modelKeyCooldowns.delete(key);
    }
  }

  const keyDailyUntil = keyDailyQuotaCooldowns.get(fp) || 0;
  if (keyDailyUntil > now) {
    const d = keyDailyUntil - now;
    if (d > rem || kind !== 'daily_quota_exhausted') {
      rem = Math.max(rem, d);
      kind = 'daily_quota_exhausted';
    }
  } else if (keyDailyUntil > 0) {
    keyDailyQuotaCooldowns.delete(fp);
  }

  const orgId = orgByKeyFingerprint.get(fp);
  if (orgId) {
    const orgDailyUntil = orgDailyQuotaCooldowns.get(orgId) || 0;
    if (orgDailyUntil > now) {
      rem = Math.max(rem, orgDailyUntil - now);
      kind = 'daily_quota_exhausted';
    } else if (orgDailyUntil > 0) {
      orgDailyQuotaCooldowns.delete(orgId);
    }

    const orgKey = `${orgId}::${model}`;
    const orgEntry = orgModelCooldowns.get(orgKey);
    if (orgEntry) {
      const orgRem = orgEntry.until - now;
      if (orgRem > rem) {
        rem = orgRem;
        kind = orgEntry.kind;
      } else if (orgRem > 0 && orgEntry.kind === 'daily_quota_exhausted') {
        kind = 'daily_quota_exhausted';
      } else if (orgRem <= 0) {
        orgModelCooldowns.delete(orgKey);
      }
    }
  }

  // Also respect shared serverless store (e.g. another Vercel instance cooled down this model or exhausted the account)
  const store = getProviderStateStore();
  const sharedProvider = store.getStateSync('groq', PROVIDER_SCOPE_MODEL);
  if (
    sharedProvider &&
    isRecordBlockingAvailability(sharedProvider, now) &&
    (sharedProvider.healthState === 'DAILY_QUOTA_EXHAUSTED' ||
      sharedProvider.healthState === 'BILLING_LIMIT_REACHED' ||
      sharedProvider.healthState === 'AUTHENTICATION_FAILED')
  ) {
    const sharedRem =
      sharedProvider.cooldownUntilMs && sharedProvider.cooldownUntilMs > now
        ? sharedProvider.cooldownUntilMs - now
        : DEFAULT_DAILY_QUOTA_COOLDOWN_MS;
    if (sharedRem > rem) {
      rem = sharedRem;
      kind = 'daily_quota_exhausted';
    }
  }
  const sharedModel = store.getStateSync('groq', model);
  if (sharedModel && isRecordBlockingAvailability(sharedModel, now)) {
    const sharedModelRem =
      sharedModel.cooldownUntilMs && sharedModel.cooldownUntilMs > now
        ? sharedModel.cooldownUntilMs - now
        : DEFAULT_DAILY_QUOTA_COOLDOWN_MS;
    if (sharedModelRem > rem) {
      rem = sharedModelRem;
      kind =
        sharedModel.healthState === 'DAILY_QUOTA_EXHAUSTED' ||
        sharedModel.healthState === 'BILLING_LIMIT_REACHED'
          ? 'daily_quota_exhausted'
          : 'rate_limited';
    }
  }

  return { remainingMs: rem, kind };
}

function getCooldownRemainingMs(apiKey: string, model: string): number {
  return getCooldownInfo(apiKey, model).remainingMs;
}

function setKeyDailyQuotaCooldown(
  apiKey: string,
  waitMs: number,
  sourceErr?: any,
  explicitEvidence = false
): void {
  const clamped = Math.min(Math.max(waitMs, 60_000), MAX_COOLDOWN_MS);
  const until = Date.now() + clamped;
  const fp = keyFingerprint(apiKey);
  keyDailyQuotaCooldowns.set(fp, Math.max(keyDailyQuotaCooldowns.get(fp) || 0, until));
  const orgId = (sourceErr ? extractOrgIdFromError(sourceErr) : null) || orgByKeyFingerprint.get(fp);
  if (orgId) {
    orgByKeyFingerprint.set(fp, orgId);
    orgDailyQuotaCooldowns.set(orgId, Math.max(orgDailyQuotaCooldowns.get(orgId) || 0, until));
  }
  getProviderStateStore().upsertSync({
    provider: 'groq',
    modelId: PROVIDER_SCOPE_MODEL,
    healthState: 'DAILY_QUOTA_EXHAUSTED',
    quotaStatus: 'EXHAUSTED',
    cooldownUntilMs: until,
    resetAtMs: explicitEvidence ? until : null,
    resetEvidence: explicitEvidence ? 'provider_header' : 'unknown',
    failureReason: String(sourceErr?.message || 'Groq daily quota exhausted across organization.'),
    failureCategory: 'daily_quota_exhausted',
  });
}

function setModelKeyCooldown(
  apiKey: string,
  model: string,
  waitMs: number,
  explicitHint = false,
  sourceErr?: any,
  isDailyQuota = false
): void {
  const minMs = isDailyQuota ? 60_000 : explicitHint ? 900 : 3500;
  const effectiveWait = isDailyQuota
    ? Math.max(waitMs, explicitHint ? 60_000 : DEFAULT_DAILY_QUOTA_COOLDOWN_MS)
    : waitMs;
  const clamped = Math.min(Math.max(effectiveWait, minMs), MAX_COOLDOWN_MS);
  const until = Date.now() + clamped;
  const kind: GroqCooldownKind = isDailyQuota || clamped >= 60_000 ? 'daily_quota_exhausted' : 'rate_limited';
  modelKeyCooldowns.set(cooldownKey(apiKey, model), { until, kind });
  const orgId = sourceErr ? extractOrgIdFromError(sourceErr) : null;
  if (orgId) {
    orgByKeyFingerprint.set(keyFingerprint(apiKey), orgId);
    orgModelCooldowns.set(`${orgId}::${model}`, { until, kind });
  }

  // Persist model-level cooldown to the shared cross-instance store only once ALL configured
  // Groq keys for this model are cooled down (or invalid), preserving strict key1 -> key2 -> key3 failover.
  const now = Date.now();
  const configuredKeys = getGroqApiKeys();
  const allKeysCooledForModel =
    configuredKeys.length <= 1 ||
    configuredKeys.every(k => {
      if (isKeyMarkedInvalid(k)) return true;
      const entry = modelKeyCooldowns.get(cooldownKey(k, model));
      if (entry && entry.until > now) return true;
      const kOrg = orgByKeyFingerprint.get(keyFingerprint(k));
      if (kOrg) {
        const orgEntry = orgModelCooldowns.get(`${kOrg}::${model}`);
        if (orgEntry && orgEntry.until > now) return true;
      }
      return false;
    });

  if (allKeysCooledForModel) {
    getProviderStateStore().upsertSync({
      provider: 'groq',
      modelId: model,
      healthState: kind === 'daily_quota_exhausted' ? 'DAILY_QUOTA_EXHAUSTED' : 'RATE_LIMITED',
      quotaStatus: kind === 'daily_quota_exhausted' ? 'EXHAUSTED' : 'UNKNOWN',
      cooldownUntilMs: until,
      resetAtMs: explicitHint ? until : null,
      resetEvidence: explicitHint ? 'provider_header' : 'unknown',
      failureReason: String(sourceErr?.message || `Groq model ${model} rate limited.`),
      failureCategory: kind === 'daily_quota_exhausted' ? 'daily_quota_exhausted' : 'rate_limited',
    });
  }
}

function isAuthFailureError(err: any): boolean {
  const status = err?.status || err?.statusCode;
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 401 ||
    status === 403 ||
    msg.includes('invalid api key') ||
    msg.includes('invalid_api_key') ||
    msg.includes('authentication') ||
    msg.includes('unauthorized')
  );
}

function isRequestTooLargeError(err: any): boolean {
  const status = err?.status || err?.statusCode;
  const msg = String(err?.message || '').toLowerCase();
  const hasAccumulatedMinuteUsage = /\bused\s+[1-9]\d*\b/i.test(msg);
  return (
    status === 413 ||
    msg.includes('413') ||
    msg.includes('request too large') ||
    msg.includes('reduce your message') ||
    msg.includes('reduce max_tokens') ||
    (!hasAccumulatedMinuteUsage &&
      msg.includes('requested') &&
      msg.includes('limit') &&
      (msg.includes('tpm') || msg.includes('otpm')))
  );
}

function extractRequestedLimitCeiling(err: any): number | null {
  const msg = String(err?.message || '');
  const limitMatch = msg.match(/\blimit\s+(\d+)\b/i);
  if (!limitMatch) return null;
  const limitVal = Number(limitMatch[1]);
  if (!Number.isFinite(limitVal) || limitVal <= 0 || limitVal >= 20_000) return null;
  return Math.max(400, Math.min(limitVal - 80, Math.floor(limitVal * 0.9)));
}

function isRateLimitOrSizeError(err: any): boolean {
  const status = err?.status || err?.statusCode;
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 429 ||
    isRequestTooLargeError(err) ||
    msg.includes('429') ||
    msg.includes('rate limit') ||
    msg.includes('rate_limit') ||
    msg.includes('rate_limit_exceeded') ||
    msg.includes('tpm') ||
    msg.includes('tokens per minute') ||
    msg.includes('quota')
  );
}

function readErrHeader(err: any, name: string): string | null {
  const h = err?.headers || err?.response?.headers;
  if (!h) return null;
  if (typeof h.get === 'function') {
    const v = h.get(name);
    return v != null ? String(v) : null;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase() === lower && v != null) return String(v);
  }
  return null;
}

export function isGroqBillingLimitError(err: any): boolean {
  const status = err?.status || err?.statusCode;
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 402 ||
    /billing\s+(?:limit|hard\s+limit|disabled|account)|spend\s+limit|payment\s+required|insufficient\s+credits?|credit\s+balance/i.test(
      msg
    )
  );
}

export function isGroqDailyQuotaError(err: any, waitHintMs = 0): boolean {
  if (isGroqBillingLimitError(err)) return false;
  const msg = String(err?.message || '');
  if (
    /\btokens\s+per\s+day\b|\bTPD\b|\brequests\s+per\s+day\b|\bRPD\b|\bdaily\s+(?:limit|quota|token|request)\b|\bper\s+day\b|\bquota\s+(?:exceeded|exhausted)\b/i.test(
      msg
    )
  ) {
    return true;
  }
  const remTpd = readErrHeader(err, 'x-ratelimit-remaining-tokens-day');
  if (remTpd !== null && Number(remTpd) === 0) {
    return true;
  }
  const remReq = readErrHeader(err, 'x-ratelimit-remaining-requests');
  const limReq = readErrHeader(err, 'x-ratelimit-limit-requests');
  if (remReq !== null && Number(remReq) === 0 && limReq !== null && Number(limReq) >= 500) {
    return true;
  }
  return waitHintMs >= 60_000;
}

function isAccountWideRateLimit(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  // Groq includes "in organization `org_...`" on per-model limits ("Rate limit reached for model `...` in organization `org_...`").
  if (/\bfor model\b/i.test(msg)) {
    return false;
  }
  return (
    msg.includes('for organization') ||
    msg.includes('organization') ||
    msg.includes('org_') ||
    /\borg\s+(?:rate|limit|quota)\b/.test(msg) ||
    msg.includes('account limit') ||
    msg.includes('shared quota') ||
    msg.includes('daily limit reached across')
  );
}

function isModelUnavailableError(err: any): boolean {
  const status = err?.status || err?.statusCode;
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 404 ||
    msg.includes('model_not_found') ||
    msg.includes('model_decommissioned') ||
    msg.includes('does not exist') ||
    msg.includes('decommissioned') ||
    msg.includes('not supported') ||
    msg.includes('context_length_exceeded') ||
    msg.includes('reduce the length')
  );
}

function isJsonValidationError(err: any): boolean {
  const status = err?.status || err?.statusCode;
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 400 &&
    (msg.includes('json_validate_failed') ||
      msg.includes('failed to generate json') ||
      msg.includes('response_format'))
  );
}

function isTimeoutError(err: any): boolean {
  const status = err?.status || err?.statusCode;
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 504 ||
    err?.name === 'AbortError' ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('gateway time-out') ||
    msg.includes('aborted')
  );
}

function isRetryableTransient(err: any): boolean {
  const status = err?.status || err?.statusCode;
  const msg = String(err?.message || '').toLowerCase();
  return (
    isTimeoutError(err) ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    msg.includes('econnreset') ||
    msg.includes('service unavailable') ||
    msg.includes('bad gateway') ||
    msg.includes('empty response')
  );
}

function parseRetryDelayMs(err: any): number {
  let headerDelayMs = 0;
  const retryAfterMsRaw =
    err?.headers?.get?.('retry-after-ms') ??
    err?.headers?.['retry-after-ms'];
  if (retryAfterMsRaw != null) {
    const msNum = Number(retryAfterMsRaw);
    if (Number.isFinite(msNum) && msNum > 0) {
      headerDelayMs = msNum;
    }
  }

  // HTTP Retry-After is ALWAYS in seconds (or an HTTP date), never milliseconds (e.g. "562" => 562s).
  const retryAfterRaw =
    err?.headers?.get?.('retry-after') ??
    err?.headers?.['retry-after'];
  if (retryAfterRaw != null) {
    const secNum = Number(retryAfterRaw);
    if (Number.isFinite(secNum) && secNum > 0) {
      headerDelayMs = Math.max(headerDelayMs, secNum * 1000);
    } else if (typeof retryAfterRaw === 'string') {
      const parsedDate = Date.parse(retryAfterRaw);
      if (Number.isFinite(parsedDate)) {
        headerDelayMs = Math.max(headerDelayMs, Math.max(0, parsedDate - Date.now()));
      }
    }
  }

  let bodyDelayMs = 0;
  const msg = String(err?.message || '');
  const durationMatch = msg.match(
    /(?:try again|retry)\s+in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?!s))?\s*(?:([\d.]+)\s*(ms|s))?/i
  );
  if (durationMatch && (durationMatch[1] || durationMatch[2] || durationMatch[3])) {
    const hours = Number(durationMatch[1] || 0);
    const mins = Number(durationMatch[2] || 0);
    const val = Number(durationMatch[3] || 0);
    const unit = (durationMatch[4] || 's').toLowerCase();
    const totalMs =
      hours * 3_600_000 +
      mins * 60_000 +
      (unit === 'ms' ? val : val * 1000);
    if (Number.isFinite(totalMs) && totalMs > 0) {
      bodyDelayMs = totalMs;
    }
  }

  return Math.max(headerDelayMs, bodyDelayMs);
}

export class GroqProvider implements AIProviderAdapter {
  provider = 'groq' as const;
  name = 'Groq Cloud';

  isConfigured(): boolean {
    return getGroqApiKeys().length > 0;
  }

  getKeyCount(): number {
    return getGroqApiKeys().length;
  }

  async execute(request: AIRequest): Promise<AIResponse> {
    // Validate model configuration before touching network or retrying
    const validatedRequested = validateModelSelection('groq', request.model);

    const apiKeys = getGroqApiKeys();
    if (apiKeys.length === 0) {
      throw new GroqAuthError('GROQ_API_KEY is not configured in environment secrets.');
    }

    const activeKeys = apiKeys.filter(k => !isKeyMarkedInvalid(k));
    if (activeKeys.length === 0) {
      throw new GroqAuthError('Groq API authentication failed. Please check GROQ_API_KEY.');
    }

    // Fast-fail if shared serverless state shows provider-wide billing or auth block
    const sharedProvider = getProviderStateStore().getStateSync('groq', PROVIDER_SCOPE_MODEL);
    if (sharedProvider && isRecordBlockingAvailability(sharedProvider, Date.now())) {
      const eff = getEffectiveHealthState(sharedProvider, true, Date.now());
      if (eff === 'BILLING_LIMIT_REACHED') {
        throw new GroqRateLimitError(
          sharedProvider.lastFailureReason ||
            'Groq Cloud billing limit reached. Provider suspended until billing is updated.',
          undefined,
          true,
          false,
          true,
          'unknown'
        );
      }
      if (eff === 'AUTHENTICATION_FAILED') {
        throw new GroqAuthError(
          sharedProvider.lastFailureReason ||
            'Groq API authentication failed. Please check GROQ_API_KEY.'
        );
      }
    }

    const startTime = Date.now();
    // Bounded invocation budget so serverless handlers return structured JSON well before 60s proxy timeouts
    const totalBudgetMs = Math.min(Math.max(request.timeoutMs || 24000, 6000), 38000);
    const deadline = startTime + totalBudgetMs;

    const primaryModel = validatedRequested || resolvePrimaryGroqModel() || PRIMARY_GROQ_MODEL;
    const excludedPrimary = request.failedPrimaryModel?.trim();
    const backupList = getGroqBackupModels(excludedPrimary || primaryModel);

    const candidateModels = Array.from(
      new Set(
        request.preferBackupModel
          ? [
              ...(excludedPrimary && primaryModel === excludedPrimary ? backupList : [primaryModel, ...backupList]),
            ].filter(m => !excludedPrimary || m !== excludedPrimary)
          : [primaryModel, ...backupList]
      )
    ).filter(m => !isDeprecatedModelId(m));

    const modelsToTry = candidateModels.filter(m => !isModelMarkedUnavailable(m));
    if (modelsToTry.length === 0) {
      throw new GroqModelUnavailableError(
        `Configured Groq models (${candidateModels.join(', ')}) are currently unavailable (404/decommissioned).`,
        candidateModels,
        true
      );
    }

    // When explicit backup failover is requested and a secondary API key is configured, rotate backup key first
    const orderedKeys =
      request.preferBackupModel && activeKeys.length > 1
        ? [...activeKeys.slice(1), activeKeys[0]]
        : activeKeys;

    const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
    if (request.systemInstruction) {
      messages.push({ role: 'system', content: request.systemInstruction });
    }
    messages.push({ role: 'user', content: request.prompt });

    // Keep Groq requests safely within 8,000 TPM ceilings based on estimated prompt size
    const estPromptTokens = Math.ceil(
      (request.prompt.length + (request.systemInstruction?.length || 0)) / 3.5
    );
    const tpmSafeCeiling = Math.max(800, 7000 - estPromptTokens);
    const requestedMaxTokens = Math.min(
      Math.max(request.maxTokens || 3200, 256),
      tpmSafeCeiling,
      3600
    );

    let lastError: any = null;
    let sawRateLimit = false;
    let sawDailyQuota = false;
    let sawAuthError = false;
    let sawTimeoutError = false;
    let sawModelUnavailableError = false;
    let minSuggestedWaitMs = Number.POSITIVE_INFINITY;
    const triedModels = new Set<string>();
    const deadKeys = new Set<string>();
    const accountRateLimitedKeys = new Set<string>();
    const dailyQuotaKeys = new Set<string>();
    const unavailableModels = new Set<string>();
    const externalAbortSignal = aiUsageContextStorage.getStore()?.abortSignal;

    const sleepAbortable = (ms: number): Promise<void> =>
      new Promise<void>(resolve => {
        if (externalAbortSignal?.aborted || ms <= 0) {
          resolve();
          return;
        }
        const t = setTimeout(() => {
          if (externalAbortSignal) externalAbortSignal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(t);
          resolve();
        };
        if (externalAbortSignal) {
          externalAbortSignal.addEventListener('abort', onAbort, { once: true });
        }
      });

    const runCall = async (
      apiKey: string,
      model: string,
      useJsonMode: boolean,
      attemptTimeoutMs: number,
      isBackupAttempt: boolean,
      maxTokensOverride?: number
    ): Promise<AIResponse> => {
      triedModels.add(model);
      // Disable hidden SDK retries so cooldowns, OTPM shrinks, and key rotation run strictly under our deadline
      const groq = new Groq({ apiKey, maxRetries: 0 });
      const controller = new AbortController();
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const isGptOssModel = model.startsWith('openai/gpt-oss-');
      const gptOssReasoningEffort: 'low' | 'medium' | 'high' =
        request.reasoningEffort === 'medium' || request.reasoningEffort === 'high'
          ? request.reasoningEffort
          : 'low';
      const usageCtx = aiUsageContextStorage.getStore();
      const externalSignal = usageCtx?.abortSignal;
      if (externalSignal?.aborted) {
        const err: any = new Error('Groq request cancelled because request deadline expired or client disconnected.');
        err.status = 504;
        throw err;
      }
      const onExternalAbort = () => controller.abort();
      if (externalSignal) {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
      const rawCall: any = groq.chat.completions.create(
        {
          model,
          messages,
          temperature: typeof request.temperature === 'number' ? request.temperature : 0.25,
          max_tokens: maxTokensOverride ?? requestedMaxTokens,
          ...(isGptOssModel ? { reasoning_effort: gptOssReasoningEffort } : {}),
          ...(useJsonMode && request.responseFormat === 'json'
            ? { response_format: { type: 'json_object' } }
            : {}),
        },
        { signal: controller.signal }
      );
      const callPromise: Promise<any> =
        rawCall && typeof rawCall.withResponse === 'function'
          ? rawCall.withResponse().then((wrapped: any) => {
              const hdrs = wrapped?.response?.headers;
              recordGroqRateLimitHeaders({
                model,
                keyLabel: keyFingerprint(apiKey),
                headers: hdrs,
              });
              const readInt = (n: string): number | null => {
                const raw = typeof hdrs?.get === 'function' ? hdrs.get(n) : hdrs?.[n];
                if (raw == null) return null;
                const v = Number(raw);
                return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
              };
              getProviderStateStore().upsertSync({
                provider: 'groq',
                modelId: PROVIDER_SCOPE_MODEL,
                healthState: 'AVAILABLE',
                quotaStatus: 'AVAILABLE',
                isSuccess: true,
                requestsRemaining: readInt('x-ratelimit-remaining-requests'),
                requestsLimit: readInt('x-ratelimit-limit-requests'),
                tokensRemaining:
                  readInt('x-ratelimit-remaining-tokens-day') ??
                  readInt('x-ratelimit-remaining-tokens'),
                tokensLimit:
                  readInt('x-ratelimit-limit-tokens-day') ?? readInt('x-ratelimit-limit-tokens'),
              });
              return wrapped?.data ?? wrapped;
            })
          : rawCall;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          controller.abort();
          const err: any = new Error(
            `Groq request timed out after ${Math.round(attemptTimeoutMs / 1000)}s`
          );
          err.status = 504;
          reject(err);
        }, attemptTimeoutMs);
      });

      try {
        const completion = await Promise.race([callPromise, timeoutPromise]);
        const text = completion.choices?.[0]?.message?.content || '';
        const finishReason =
          String(completion.choices?.[0]?.finish_reason || '').trim() || undefined;
        if (!text.trim()) {
          if (usageCtx?.companyId) {
            recordAiCallRetryOrRateLimit({
              companyId: usageCtx.companyId,
              model,
              operation: request.operation || usageCtx.operation,
              isRetry: true,
            });
          }
          throw new Error('Groq returned an empty response.');
        }
        getProviderStateStore().upsertSync({
          provider: 'groq',
          modelId: PROVIDER_SCOPE_MODEL,
          healthState: 'AVAILABLE',
          quotaStatus: 'AVAILABLE',
          isSuccess: true,
        });
        getProviderStateStore().upsertSync({
          provider: 'groq',
          modelId: model,
          healthState: 'AVAILABLE',
          quotaStatus: 'AVAILABLE',
          isSuccess: true,
        });
        return {
          text,
          provider: 'groq' as const,
          model,
          finishReason,
          failoverUsed: isBackupAttempt,
          triedModels: Array.from(triedModels),
          durationMs: Date.now() - startTime,
          usage: completion.usage
            ? {
                inputTokens: completion.usage.prompt_tokens,
                outputTokens: completion.usage.completion_tokens,
              }
            : undefined,
        };
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      }
    };

    // Build ordered (model, key) candidate pairs, prioritizing pairs NOT currently in 429 cooldown
    const allPairs: Array<{ model: string; apiKey: string; mIdx: number; kIdx: number }> = [];
    for (let mIdx = 0; mIdx < modelsToTry.length; mIdx++) {
      for (let kIdx = 0; kIdx < orderedKeys.length; kIdx++) {
        allPairs.push({ model: modelsToTry[mIdx], apiKey: orderedKeys[kIdx], mIdx, kIdx });
      }
    }

    const readyPairs = allPairs.filter(p => getCooldownRemainingMs(p.apiKey, p.model) === 0);
    const cooledPairs = allPairs
      .filter(p => getCooldownRemainingMs(p.apiKey, p.model) > 0)
      .sort(
        (a, b) =>
          getCooldownRemainingMs(a.apiKey, a.model) - getCooldownRemainingMs(b.apiKey, b.model)
      );

    // Build ready high-TPM pairs in case all primary/secondary pairs are currently cooled down from prior calls
    const highTpmModels = getHighTpmGroqFallbackModels(modelsToTry).filter(
      m => !isModelMarkedUnavailable(m)
    );
    const readyHighTpmPairs: Array<{ model: string; apiKey: string; mIdx: number; kIdx: number }> = [];
    for (let mIdx = 0; mIdx < highTpmModels.length; mIdx++) {
      for (let kIdx = 0; kIdx < orderedKeys.length; kIdx++) {
        if (getCooldownRemainingMs(orderedKeys[kIdx], highTpmModels[mIdx]) === 0) {
          readyHighTpmPairs.push({
            model: highTpmModels[mIdx],
            apiKey: orderedKeys[kIdx],
            mIdx: modelsToTry.length + mIdx,
            kIdx,
          });
        }
      }
    }

    // If every primary/secondary pair is already in cooldown, check ready high-TPM pairs (which automatically exclude org/key-wide daily quota cooldowns) or wait brief cooldowns (<= 6.5s)
    const allCooledAreDailyQuota =
      cooledPairs.length > 0 &&
      cooledPairs.every(p => getCooldownInfo(p.apiKey, p.model).kind === 'daily_quota_exhausted');

    let executionPairs = readyPairs;
    if (readyPairs.length === 0) {
      if (
        readyHighTpmPairs.length > 0 &&
        cooledPairs.length > 0 &&
        !isModelMarkedUnavailable(primaryModel)
      ) {
        // Avoid bypassing explicit 404/unavailable tests when a non-standard model like qwen was requested explicitly
        const explicitNonStandardReady = modelsToTry[0] !== primaryModel || isDeprecatedModelId(primaryModel);
        if (!explicitNonStandardReady) {
          executionPairs = readyHighTpmPairs;
        }
      }
      if (executionPairs.length === 0 && cooledPairs.length > 0) {
        const soonestInfo = getCooldownInfo(cooledPairs[0].apiKey, cooledPairs[0].model);
        const soonestCooldownMs = soonestInfo.remainingMs;
        const rem = deadline - Date.now();
        if (
          soonestInfo.kind !== 'daily_quota_exhausted' &&
          soonestCooldownMs > 0 &&
          soonestCooldownMs <= 6500 &&
          rem > soonestCooldownMs + 4500 &&
          !externalAbortSignal?.aborted
        ) {
          await sleepAbortable(soonestCooldownMs + 250);
          executionPairs = cooledPairs.slice(0, 1);
        } else {
          const isDailyCooldown =
            allCooledAreDailyQuota ||
            soonestInfo.kind === 'daily_quota_exhausted' ||
            soonestCooldownMs >= 60_000;
          const sharedRec = getProviderStateStore().getStateSync('groq', PROVIDER_SCOPE_MODEL);
          const hasEvidence =
            sharedRec?.resetAtMs !== null &&
            sharedRec?.resetAtMs !== undefined &&
            sharedRec.resetAtMs > Date.now() &&
            sharedRec.resetEvidence !== 'unknown';
          const retrySec = hasEvidence
            ? Math.min(Math.max(Math.ceil((sharedRec!.resetAtMs! - Date.now()) / 1000), 1), 86400)
            : !isDailyCooldown
            ? Math.min(Math.max(Math.ceil(soonestCooldownMs / 1000), 3), 3600)
            : undefined;
          const waitDisplay =
            retrySec !== undefined
              ? retrySec >= 60
                ? `${Math.max(1, Math.ceil(retrySec / 60))}m`
                : `${retrySec}s`
              : null;
          throw new GroqRateLimitError(
            isDailyCooldown
              ? waitDisplay
                ? `Groq Cloud daily token quota reached across available models (resets in ~${waitDisplay}). Automatic failover or retry after reset.`
                : 'Groq Cloud daily token quota reached across available models (reset time unknown). Provider suspended until quota resets.'
              : `Groq Cloud rate limit active across available models. Please retry in ${retrySec || 6}s.`,
            retrySec,
            true,
            isDailyCooldown,
            false,
            hasEvidence ? sharedRec!.resetEvidence : 'unknown'
          );
        }
      }
    }

    let transientRetriesUsed = 0;

    const runExecutionLoop = async (
      pairs: Array<{ model: string; apiKey: string; mIdx: number; kIdx: number }>,
      maxTokensCap?: number
    ): Promise<AIResponse | null> => {
      for (let idx = 0; idx < pairs.length; idx++) {
        const { model, apiKey, kIdx } = pairs[idx];
        if (deadKeys.has(apiKey) || accountRateLimitedKeys.has(apiKey) || unavailableModels.has(model)) continue;
        if (idx > 0 && getCooldownRemainingMs(apiKey, model) > 0) continue;

        const remaining = deadline - Date.now();
        if (remaining < 3500) {
          sawTimeoutError = true;
          break;
        }

        const hasRemainingCandidates = idx < pairs.length - 1;
        const maxPerAttempt = hasRemainingCandidates
          ? Math.min(20000, Math.max(Math.min(10000, remaining - 500), Math.floor(remaining * 0.56)))
          : remaining - 400;
        const perModelTimeout = Math.max(3000, Math.min(maxPerAttempt, remaining - 400));
        const isBackupAttempt =
          Boolean(request.preferBackupModel) || model !== primaryModel || kIdx > 0;
        const cachedCeiling = getCachedModelTokenCeiling(model);
        const baseMaxTokens = maxTokensCap
          ? Math.min(requestedMaxTokens, maxTokensCap)
          : requestedMaxTokens;
        const rateAdjustedMaxTokens =
          sawRateLimit && baseMaxTokens > 2200
            ? Math.min(baseMaxTokens, 2200)
            : baseMaxTokens;
        const effectiveMaxTokens =
          cachedCeiling !== null
            ? Math.max(256, Math.min(rateAdjustedMaxTokens, cachedCeiling))
            : rateAdjustedMaxTokens;

        try {
          return await runCall(apiKey, model, true, perModelTimeout, isBackupAttempt, effectiveMaxTokens);
        } catch (err: any) {
          lastError = err;

          // 1. Authentication failure: do NOT retry dead key; rotate only if distinct valid key exists
          if (isAuthFailureError(err)) {
            sawAuthError = true;
            deadKeys.add(apiKey);
            markKeyInvalid(apiKey);
            continue;
          }

          // 2. Strict JSON validation mismatch: retry once without response_format
          if (isJsonValidationError(err)) {
            const remAfter = deadline - Date.now();
            if (remAfter > 4000) {
              try {
                return await runCall(
                  apiKey,
                  model,
                  false,
                  Math.min(12000, remAfter - 500),
                  isBackupAttempt,
                  effectiveMaxTokens
                );
              } catch (err2: any) {
                lastError = err2;
                if (isAuthFailureError(err2)) {
                  sawAuthError = true;
                  deadKeys.add(apiKey);
                  markKeyInvalid(apiKey);
                } else if (isTimeoutError(err2)) {
                  sawTimeoutError = true;
                }
              }
            }
            continue;
          }

          // 3. 404 / model_not_found / decommissioned: NEVER retry invalid model; switch immediately
          if (isModelUnavailableError(err)) {
            sawModelUnavailableError = true;
            unavailableModels.add(model);
            markModelUnavailable(model);
            continue;
          }

          // 4. 413 / per-request TPM or OTPM exceeded: cache reported ceiling and shrink max_tokens once immediately
          let activeErr: any = err;
          const parsedCeiling = extractRequestedLimitCeiling(activeErr);
          if (parsedCeiling !== null) {
            setCachedModelTokenCeiling(model, parsedCeiling);
          }
          const shouldShrinkTokens =
            isRequestTooLargeError(activeErr) &&
            (effectiveMaxTokens > 1500 ||
              (parsedCeiling !== null && effectiveMaxTokens > parsedCeiling));
          if (shouldShrinkTokens) {
            const remCompact = deadline - Date.now();
            if (remCompact > 4500) {
              const defaultShrink = Math.max(1000, Math.min(1500, Math.floor(effectiveMaxTokens * 0.55)));
              const compactMaxTokens =
                parsedCeiling !== null ? Math.max(400, Math.min(defaultShrink, parsedCeiling)) : defaultShrink;
              try {
                return await runCall(
                  apiKey,
                  model,
                  true,
                  Math.min(12000, remCompact - 500),
                  isBackupAttempt,
                  compactMaxTokens
                );
              } catch (compactErr: any) {
                lastError = compactErr;
                activeErr = compactErr;
              }
            }
          }

          // 5. 402 / Billing limit or 429 Rate limit: distinguish billing limit, daily quota, and temporary TPM
          if (isGroqBillingLimitError(activeErr) || isRateLimitOrSizeError(activeErr)) {
            sawRateLimit = true;
            const usageCtxErr = aiUsageContextStorage.getStore();
            recordGroqRateLimitHeaders({
              model,
              keyLabel: keyFingerprint(apiKey),
              headers: activeErr?.headers,
              errorMessage: String(activeErr?.message || ''),
            });
            recordAiCallRetryOrRateLimit({
              companyId: usageCtxErr?.companyId,
              provider: 'groq',
              model,
              operation: request.operation || usageCtxErr?.operation,
              is429: true,
            });
            if (isGroqBillingLimitError(activeErr)) {
              accountRateLimitedKeys.add(apiKey);
              dailyQuotaKeys.add(apiKey);
              getProviderStateStore().upsertSync({
                provider: 'groq',
                modelId: PROVIDER_SCOPE_MODEL,
                healthState: 'BILLING_LIMIT_REACHED',
                quotaStatus: 'EXHAUSTED',
                cooldownMs: 30 * 60_000,
                resetAtMs: null,
                resetEvidence: 'unknown',
                failureReason: String(activeErr?.message || 'Groq billing limit reached.'),
                failureCategory: 'billing_limit_reached',
              });
              throw new GroqRateLimitError(
                'Groq Cloud billing limit reached. Provider suspended until billing is updated.',
                undefined,
                true,
                false,
                true,
                'unknown'
              );
            }
            const waitHint = parseRetryDelayMs(activeErr);
            const isDaily = isGroqDailyQuotaError(activeErr, waitHint);
            if (isDaily) {
              sawDailyQuota = true;
            }
            const effectiveCooldownHint = isDaily
              ? Math.max(waitHint, waitHint > 0 ? 60_000 : DEFAULT_DAILY_QUOTA_COOLDOWN_MS)
              : waitHint;
            if (waitHint > 0) {
              minSuggestedWaitMs = Math.min(minSuggestedWaitMs, waitHint);
            }
            setModelKeyCooldown(
              apiKey,
              model,
              effectiveCooldownHint || 6500,
              waitHint > 0,
              activeErr,
              isDaily
            );

            // If error is explicitly org/account-wide (shared quota across models), block the entire key/org immediately so we never hammer other models sharing that exhausted quota
            if (isAccountWideRateLimit(activeErr)) {
              accountRateLimitedKeys.add(apiKey);
              if (isDaily) {
                dailyQuotaKeys.add(apiKey);
                setKeyDailyQuotaCooldown(apiKey, effectiveCooldownHint, activeErr, waitHint > 0);
              }
              if (orderedKeys.every(k => deadKeys.has(k) || accountRateLimitedKeys.has(k))) {
                break;
              }
            }
            continue;
          }

          // 6. 502 / 503 / 504 / Timeout: switch immediately on timeout when other models/keys remain; bounded backoff with jitter for fast 502/503s
          if (isRetryableTransient(activeErr)) {
            const timedOut = isTimeoutError(activeErr);
            if (timedOut) {
              sawTimeoutError = true;
              if (hasRemainingCandidates) {
                continue;
              }
            }
            if (transientRetriesUsed < 2 && !externalAbortSignal?.aborted) {
              const jitterMs = Math.floor(Math.random() * 180);
              const backoffMs = 450 * Math.pow(2, transientRetriesUsed) + jitterMs;
              const remRetry = deadline - Date.now();
              const minBudgetForRetry = timedOut ? 9000 : 5000;
              if (remRetry > backoffMs + minBudgetForRetry) {
                transientRetriesUsed++;
                const usageCtxRetry = aiUsageContextStorage.getStore();
                recordAiCallRetryOrRateLimit({
                  companyId: usageCtxRetry?.companyId,
                  provider: 'groq',
                  model,
                  operation: request.operation || usageCtxRetry?.operation,
                  isRetry: true,
                });
                await sleepAbortable(backoffMs);
                if (externalAbortSignal?.aborted) {
                  sawTimeoutError = true;
                  break;
                }
                try {
                  return await runCall(
                    apiKey,
                    model,
                    true,
                    Math.min(18000, deadline - Date.now() - 400),
                    isBackupAttempt,
                    effectiveMaxTokens
                  );
                } catch (err2: any) {
                  lastError = err2;
                  if (isTimeoutError(err2)) sawTimeoutError = true;
                  else if (isRateLimitOrSizeError(err2)) {
                    sawRateLimit = true;
                    const waitHint2 = parseRetryDelayMs(err2);
                    const isDaily2 = isGroqDailyQuotaError(err2, waitHint2);
                    if (isDaily2) sawDailyQuota = true;
                    const effWait2 = isDaily2
                      ? Math.max(waitHint2, waitHint2 > 0 ? 60_000 : DEFAULT_DAILY_QUOTA_COOLDOWN_MS)
                      : waitHint2;
                    if (effWait2 > 0) minSuggestedWaitMs = Math.min(minSuggestedWaitMs, effWait2);
                    setModelKeyCooldown(apiKey, model, effWait2 || 6500, waitHint2 > 0, err2, isDaily2);
                  } else if (isModelUnavailableError(err2)) {
                    sawModelUnavailableError = true;
                    unavailableModels.add(model);
                    markModelUnavailable(model);
                  } else if (isAuthFailureError(err2)) {
                    sawAuthError = true;
                    deadKeys.add(apiKey);
                    markKeyInvalid(apiKey);
                  }
                }
              }
            }
            continue;
          }
        }
      }
      return null;
    };

    const usedDirectHighTpmFallback = executionPairs === readyHighTpmPairs;
    const highTpmSafeCap = Math.min(2200, Math.max(800, 5600 - estPromptTokens));
    const primaryLoopResult = await runExecutionLoop(
      executionPairs,
      usedDirectHighTpmFallback ? highTpmSafeCap : undefined
    );
    if (primaryLoopResult) return primaryLoopResult;

    const allKeysAccountRateLimited = orderedKeys.every(
      k => deadKeys.has(k) || accountRateLimitedKeys.has(k) || dailyQuotaKeys.has(k)
    );

    // 7. If primary/secondary hit per-model temporary 429/413 TPM limits (NOT daily quota exhaustion, NOT org-wide), try higher-TPM Groq models
    if (
      sawRateLimit &&
      !allKeysAccountRateLimited &&
      deadKeys.size < orderedKeys.length &&
      !externalAbortSignal?.aborted &&
      deadline - Date.now() >= 4500
    ) {
      const untriedHighTpmPairs = readyHighTpmPairs.filter(
        p =>
          !triedModels.has(p.model) &&
          !deadKeys.has(p.apiKey) &&
          !accountRateLimitedKeys.has(p.apiKey) &&
          !dailyQuotaKeys.has(p.apiKey) &&
          !unavailableModels.has(p.model)
      );
      if (untriedHighTpmPairs.length > 0) {
        const highTpmResult = await runExecutionLoop(untriedHighTpmPairs, highTpmSafeCap);
        if (highTpmResult) return highTpmResult;
      }
    }

    // 8. If all Groq models hit a BRIEF temporary rate limit (<= 3.5s, NOT daily quota) and budget remains, wait once and retry cleanly
    if (
      sawRateLimit &&
      !sawDailyQuota &&
      !allKeysAccountRateLimited &&
      deadKeys.size < orderedKeys.length &&
      !externalAbortSignal?.aborted
    ) {
      const candidatePool = [
        ...executionPairs,
        ...readyHighTpmPairs,
      ].filter(
        p =>
          !deadKeys.has(p.apiKey) &&
          !accountRateLimitedKeys.has(p.apiKey) &&
          !dailyQuotaKeys.has(p.apiKey) &&
          !unavailableModels.has(p.model)
      );

      let soonestPoolWaitMs = Number.POSITIVE_INFINITY;
      let soonestPoolPair = candidatePool[0];
      for (const p of candidatePool) {
        const w = getCooldownRemainingMs(p.apiKey, p.model);
        if (w < soonestPoolWaitMs) {
          soonestPoolWaitMs = w;
          soonestPoolPair = p;
        }
      }

      const briefWaitMs = Math.min(minSuggestedWaitMs, soonestPoolWaitMs);
      const remBudget = deadline - Date.now();
      if (
        soonestPoolPair &&
        Number.isFinite(minSuggestedWaitMs) &&
        Number.isFinite(briefWaitMs) &&
        briefWaitMs > 0 &&
        briefWaitMs <= 3_500 &&
        remBudget > briefWaitMs + 5000
      ) {
        await sleepAbortable(Math.min(briefWaitMs + 450, 4_000));
        const remAfterWait = deadline - Date.now();
        if (remAfterWait >= 4500 && !externalAbortSignal?.aborted) {
          try {
            return await runCall(
              soonestPoolPair.apiKey,
              soonestPoolPair.model,
              true,
              Math.min(20000, remAfterWait - 400),
              true,
              Math.min(requestedMaxTokens, Math.max(1200, tpmSafeCeiling - 400), 2000)
            );
          } catch (retryErr: any) {
            lastError = retryErr;
            if (isRateLimitOrSizeError(retryErr)) {
              const waitHint3 = parseRetryDelayMs(retryErr);
              const isDaily3 = isGroqDailyQuotaError(retryErr, waitHint3);
              if (isDaily3) sawDailyQuota = true;
              const effWait3 = isDaily3
                ? Math.max(waitHint3, waitHint3 > 0 ? 60_000 : DEFAULT_DAILY_QUOTA_COOLDOWN_MS)
                : waitHint3;
              if (effWait3 > 0) minSuggestedWaitMs = Math.min(minSuggestedWaitMs, effWait3);
              setModelKeyCooldown(
                soonestPoolPair.apiKey,
                soonestPoolPair.model,
                effWait3 || 6500,
                waitHint3 > 0,
                retryErr,
                isDaily3
              );
            } else if (isTimeoutError(retryErr)) {
              sawTimeoutError = true;
            }
          }
        }
      }
    }

    const backupAlreadyAttempted = triedModels.size > 1 || Boolean(request.preferBackupModel);
    const msg = lastError?.message || 'Unknown Groq API error';
    const usageCtxFinal = aiUsageContextStorage.getStore();

    const logGroqDiagnostic = (
      errorCategory: AiProviderErrorCategory,
      code: string,
      reason: string,
      retryAfterSeconds?: number
    ) => {
      if (!usageCtxFinal?.requestId) return;
      recordAiDiagnosticEvent({
        requestId: usageCtxFinal.requestId,
        companyId: usageCtxFinal.companyId,
        userId: usageCtxFinal.userId,
        event: errorCategory === 'timeout' ? 'timeout' : 'provider_error',
        endpoint: usageCtxFinal.endpoint,
        operation: request.operation || usageCtxFinal.operation,
        provider: 'groq',
        model: Array.from(triedModels).slice(-1)[0] || primaryModel,
        durationMs: Date.now() - startTime,
        code,
        errorCategory,
        retryAfterSeconds,
        reason,
      });
    };

    if (deadKeys.size >= orderedKeys.length || (sawAuthError && !sawRateLimit && !sawTimeoutError)) {
      const authMsg = 'Groq API authentication failed. Please check GROQ_API_KEY.';
      getProviderStateStore().upsertSync({
        provider: 'groq',
        modelId: PROVIDER_SCOPE_MODEL,
        healthState: 'AUTHENTICATION_FAILED',
        quotaStatus: 'UNKNOWN',
        cooldownMs: INVALID_KEY_TTL_MS,
        resetAtMs: null,
        resetEvidence: 'unknown',
        failureReason: authMsg,
        failureCategory: 'auth_failed',
      });
      logGroqDiagnostic('auth_failed', 'AI_PROVIDER_AUTH_FAILED', authMsg);
      throw new GroqAuthError(authMsg);
    }

    if (modelsToTry.every(m => unavailableModels.has(m))) {
      const unavailMsg = `Configured Groq model(s) unavailable (${modelsToTry.join(', ') || primaryModel}). Check model configuration.`;
      logGroqDiagnostic('model_unavailable', 'AI_MODEL_UNAVAILABLE', unavailMsg);
      throw new GroqModelUnavailableError(
        unavailMsg,
        modelsToTry.filter(m => unavailableModels.has(m)),
        backupAlreadyAttempted
      );
    }

    if (sawRateLimit || isRateLimitOrSizeError(lastError) || (sawModelUnavailableError && cooledPairs.length > 0)) {
      let soonestCooledMs = Number.POSITIVE_INFINITY;
      let allActivePairsDaily = true;
      let countedPairs = 0;

      for (const pair of allPairs) {
        if (unavailableModels.has(pair.model) || deadKeys.has(pair.apiKey)) continue;
        const info = getCooldownInfo(pair.apiKey, pair.model);
        if (info.remainingMs > 0) {
          countedPairs++;
          if (info.kind !== 'daily_quota_exhausted') allActivePairsDaily = false;
          if (info.remainingMs < soonestCooledMs) {
            soonestCooledMs = info.remainingMs;
          }
        }
      }
      for (const htModel of highTpmModels) {
        if (unavailableModels.has(htModel)) continue;
        for (const key of orderedKeys) {
          if (deadKeys.has(key)) continue;
          const info = getCooldownInfo(key, htModel);
          if (info.remainingMs > 0 && info.remainingMs < soonestCooledMs) {
            soonestCooledMs = info.remainingMs;
          }
        }
      }

      const hasExplicitWaitEvidence = Number.isFinite(minSuggestedWaitMs) && minSuggestedWaitMs > 0;
      const effectiveWaitMs = hasExplicitWaitEvidence
        ? Number.isFinite(soonestCooledMs)
          ? Math.min(minSuggestedWaitMs, soonestCooledMs)
          : minSuggestedWaitMs
        : soonestCooledMs;
      const isDailyQuotaReset =
        (countedPairs > 0 && allActivePairsDaily) ||
        (sawDailyQuota && orderedKeys.every(k => deadKeys.has(k) || dailyQuotaKeys.has(k) || accountRateLimitedKeys.has(k))) ||
        (Number.isFinite(effectiveWaitMs) && effectiveWaitMs >= 60_000);

      // Strictly preserve evidence-backed Retry-After; do NOT invent a fake reset window on daily exhaustion
      const retryAfterSec = hasExplicitWaitEvidence
        ? Math.min(Math.max(Math.ceil(minSuggestedWaitMs / 1000), 1), 86400)
        : !isDailyQuotaReset && Number.isFinite(soonestCooledMs) && soonestCooledMs > 0
        ? Math.min(Math.max(Math.ceil(soonestCooledMs / 1000), 3), 3600)
        : !isDailyQuotaReset
        ? 6
        : undefined;

      const waitDisplay =
        retryAfterSec !== undefined
          ? retryAfterSec >= 60
            ? `${Math.max(1, Math.ceil(retryAfterSec / 60))}m`
            : `${retryAfterSec}s`
          : null;

      const finalMsg = isDailyQuotaReset
        ? waitDisplay
          ? `Groq Cloud daily token quota reached across available models (resets in ~${waitDisplay}). Automatic failover or retry after reset.`
          : 'Groq Cloud daily token quota reached across available models (reset time unknown). Provider suspended until quota resets.'
        : backupAlreadyAttempted
        ? `Groq Cloud rate limit reached across primary and secondary models. Please retry in ${retryAfterSec || 6}s.`
        : `Groq Cloud rate limit reached. Please retry in ${retryAfterSec || 6}s.`;

      // Persist provider-wide exhaustion/cooldown to shared serverless state
      const cooldownDurationMs = isDailyQuotaReset
        ? Math.max(
            hasExplicitWaitEvidence ? minSuggestedWaitMs : DEFAULT_DAILY_QUOTA_COOLDOWN_MS,
            60_000
          )
        : Math.max((retryAfterSec || 6) * 1000, 3000);
      const nowMs = Date.now();
      getProviderStateStore().upsertSync({
        provider: 'groq',
        modelId: PROVIDER_SCOPE_MODEL,
        healthState: isDailyQuotaReset ? 'DAILY_QUOTA_EXHAUSTED' : 'RATE_LIMITED',
        quotaStatus: isDailyQuotaReset ? 'EXHAUSTED' : 'UNKNOWN',
        cooldownUntilMs: nowMs + cooldownDurationMs,
        resetAtMs: hasExplicitWaitEvidence ? nowMs + minSuggestedWaitMs : null,
        resetEvidence: hasExplicitWaitEvidence ? 'provider_header' : 'unknown',
        failureReason: finalMsg,
        failureCategory: isDailyQuotaReset ? 'daily_quota_exhausted' : 'rate_limited',
      });

      logGroqDiagnostic(
        isDailyQuotaReset ? 'daily_quota_exhausted' : 'rate_limited',
        isDailyQuotaReset ? 'AI_DAILY_QUOTA_EXHAUSTED' : 'AI_PROVIDER_RATE_LIMIT',
        finalMsg,
        retryAfterSec
      );
      throw new GroqRateLimitError(
        finalMsg,
        retryAfterSec,
        backupAlreadyAttempted,
        isDailyQuotaReset,
        false,
        hasExplicitWaitEvidence ? 'provider_header' : 'unknown'
      );
    }

    if (sawModelUnavailableError && !sawTimeoutError) {
      const unavailMsg = `Configured Groq model(s) unavailable (${Array.from(unavailableModels).join(', ') || primaryModel}). Check model configuration.`;
      logGroqDiagnostic('model_unavailable', 'AI_MODEL_UNAVAILABLE', unavailMsg);
      throw new GroqModelUnavailableError(
        unavailMsg,
        Array.from(unavailableModels),
        backupAlreadyAttempted
      );
    }

    if (sawTimeoutError || isTimeoutError(lastError)) {
      const timeoutMsg = `Groq AI request timed out (${msg}).`;
      logGroqDiagnostic('timeout', 'AI_SERVER_TIMEOUT', timeoutMsg);
      throw new GroqTimeoutError(timeoutMsg, backupAlreadyAttempted);
    }

    logGroqDiagnostic('network_or_transient', 'AI_GENERATION_FAILED', msg);
    throw new Error(`Groq error: ${msg}`);
  }
}

export const groqProvider = new GroqProvider();

registerProviderStatusReader('groq', getGroqCooldownStatus);

