import type {
  AIProvider,
  AiConcurrencySnapshot,
  AiDiagnosticEvent,
  AiDiagnosticEventType,
  AiProviderErrorCategory,
  AiProviderOrchestrationStatus,
  AiTaskComplexity,
  AiUsageRecord,
  AiUsageStatsReport,
  ObservedRateLimitSnapshot,
  ProviderCooldownStatus,
  ProviderUsageBucket,
} from '../../types.js';
import { getOperationRoutingPolicy } from './taskRouting.js';

interface DailyCompanyLedger {
  dateKey: string;
  requestsToday: number;
  failedRequestsToday: number;
  failoversToday: number;
  inputTokensToday: number;
  outputTokensToday: number;
  totalTokensToday: number;
  estimatedCostTodayUsd: number;
  retriesToday: number;
  rateLimits429Today: number;
  disconnectRecoveries499Today: number;
  idempotencyCacheHitsToday: number;
  responseCacheHitsToday: number;
  staleLocksRecoveredToday: number;
  deterministicRepairsCompletedToday: number;
  aiRepairsCompletedToday: number;
  aiRepairsFailedToday: number;
  partialRemediationsToday: number;
  timeoutsToday: number;
  dailyQuotaExhaustionsToday: number;
  providerReportedCallsToday: number;
  estimatedTokenCallsToday: number;
  byProvider: Record<string, ProviderUsageBucket>;
  byModel: AiUsageStatsReport['byModel'];
  byStage: AiUsageStatsReport['byStage'];
  byOperation: AiUsageStatsReport['byOperation'];
  recentRecords: AiUsageRecord[];
  recentDiagnostics: AiDiagnosticEvent[];
}

const DEFAULT_TPD_ASSUMPTIONS: Record<string, number> = {
  'openai/gpt-oss-120b': 200_000,
  'openai/gpt-oss-20b': 200_000,
};

// Transparent reference rates (USD per 1M tokens) for cost estimation only
const REFERENCE_MODEL_PRICING_PER_1M: Record<string, { input: number; output: number }> = {
  'gemini-3.8-flash': { input: 0.15, output: 0.6 },
  'gemini-4-hydrogen': { input: 0.15, output: 0.6 },
  'openai/gpt-oss-120b': { input: 0.15, output: 0.75 },
  'openai/gpt-oss-20b': { input: 0.1, output: 0.5 },
  'llama-3.3-70b-versatile': { input: 0.59, output: 0.79 },
  'meta-llama/llama-4-scout-17b-16e-instruct': { input: 0.11, output: 0.34 },
  'qwen/qwen3.8-27b': { input: 0.29, output: 0.59 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
};

const companyLedgers = new Map<string, DailyCompanyLedger>();
const observedHeadersByModel = new Map<string, ObservedRateLimitSnapshot>();
const providerStatusReaders = new Map<AIProvider, () => ProviderCooldownStatus>();

export function registerProviderStatusReader(
  provider: AIProvider,
  reader: () => ProviderCooldownStatus
): void {
  providerStatusReaders.set(provider, reader);
}

export function estimateAiCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number
): number {
  const rate =
    REFERENCE_MODEL_PRICING_PER_1M[model] ||
    (/^gemini-/i.test(model)
      ? { input: 0.15, output: 0.6 }
      : { input: 0.15, output: 0.6 });
  const cost =
    (Math.max(0, inputTokens) / 1_000_000) * rate.input +
    (Math.max(0, outputTokens) / 1_000_000) * rate.output;
  return Number(cost.toFixed(6));
}

function getUtcDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function createEmptyProviderBucket(): ProviderUsageBucket {
  return {
    requests: 0,
    failures: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    retries: 0,
    rateLimits429: 0,
    failoversIn: 0,
    failoversOut: 0,
    estimatedCostUsd: 0,
  };
}

function getOrCreateLedger(companyId: string): DailyCompanyLedger {
  const key = companyId || 'local';
  const dateKey = getUtcDateKey();
  const existing = companyLedgers.get(key);
  if (existing && existing.dateKey === dateKey) {
    return existing;
  }
  const fresh: DailyCompanyLedger = {
    dateKey,
    requestsToday: 0,
    failedRequestsToday: 0,
    failoversToday: 0,
    inputTokensToday: 0,
    outputTokensToday: 0,
    totalTokensToday: 0,
    estimatedCostTodayUsd: 0,
    retriesToday: 0,
    rateLimits429Today: 0,
    disconnectRecoveries499Today: 0,
    idempotencyCacheHitsToday: 0,
    responseCacheHitsToday: 0,
    staleLocksRecoveredToday: 0,
    deterministicRepairsCompletedToday: 0,
    aiRepairsCompletedToday: 0,
    aiRepairsFailedToday: 0,
    partialRemediationsToday: 0,
    timeoutsToday: 0,
    dailyQuotaExhaustionsToday: 0,
    providerReportedCallsToday: 0,
    estimatedTokenCallsToday: 0,
    byProvider: {},
    byModel: {},
    byStage: {},
    byOperation: {},
    recentRecords: [],
    recentDiagnostics: [],
  };
  companyLedgers.set(key, fresh);
  return fresh;
}

function readHeaderValue(headers: any, name: string): string | null {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const val = headers.get(name);
    return val != null ? String(val) : null;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && v != null) {
      return String(v);
    }
  }
  return null;
}

function parseOptionalInt(raw: string | null): number | null {
  if (!raw) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

export function recordGroqRateLimitHeaders(params: {
  model: string;
  keyLabel?: string;
  headers?: any;
  errorMessage?: string;
}): void {
  const h = params.headers;
  const existing = observedHeadersByModel.get(params.model);

  const limitTokensPerDay =
    parseOptionalInt(readHeaderValue(h, 'x-ratelimit-limit-tokens-day')) ??
    existing?.limitTokensPerDay ??
    null;
  const remainingTokensPerDay =
    parseOptionalInt(readHeaderValue(h, 'x-ratelimit-remaining-tokens-day')) ??
    existing?.remainingTokensPerDay ??
    null;
  const limitTokensPerMinute =
    parseOptionalInt(readHeaderValue(h, 'x-ratelimit-limit-tokens')) ??
    existing?.limitTokensPerMinute ??
    null;
  const remainingTokensPerMinute =
    parseOptionalInt(readHeaderValue(h, 'x-ratelimit-remaining-tokens')) ??
    existing?.remainingTokensPerMinute ??
    null;
  const limitRequestsPerDay =
    parseOptionalInt(readHeaderValue(h, 'x-ratelimit-limit-requests')) ??
    existing?.limitRequestsPerDay ??
    null;
  const remainingRequestsPerDay =
    parseOptionalInt(readHeaderValue(h, 'x-ratelimit-remaining-requests')) ??
    existing?.remainingRequestsPerDay ??
    null;
  const resetTokens =
    readHeaderValue(h, 'x-ratelimit-reset-tokens') ?? existing?.resetTokens ?? null;
  const resetRequests =
    readHeaderValue(h, 'x-ratelimit-reset-requests') ?? existing?.resetRequests ?? null;

  let tpdLimitFromMsg = limitTokensPerDay;
  let tpdRemFromMsg = remainingTokensPerDay;
  if (params.errorMessage && /tokens per day|tpd/i.test(params.errorMessage)) {
    const m = params.errorMessage.match(/Limit\s+(\d+)\s*,\s*Used\s+(\d+)/i);
    if (m) {
      const lim = Number(m[1]);
      const used = Number(m[2]);
      if (Number.isFinite(lim) && Number.isFinite(used)) {
        tpdLimitFromMsg = lim;
        tpdRemFromMsg = Math.max(0, lim - used);
      }
    }
  }

  if (
    tpdLimitFromMsg !== null ||
    tpdRemFromMsg !== null ||
    limitTokensPerMinute !== null ||
    remainingTokensPerMinute !== null ||
    limitRequestsPerDay !== null ||
    remainingRequestsPerDay !== null
  ) {
    observedHeadersByModel.set(params.model, {
      model: params.model,
      keyLabel: params.keyLabel,
      limitTokensPerDay: tpdLimitFromMsg,
      remainingTokensPerDay: tpdRemFromMsg,
      limitTokensPerMinute,
      remainingTokensPerMinute,
      limitRequestsPerDay,
      remainingRequestsPerDay,
      limitRequestsPerMinute: null,
      remainingRequestsPerMinute: null,
      resetTokens,
      resetRequests,
      observedAt: new Date().toISOString(),
    });
  }
}

export function recordAiCallRetryOrRateLimit(params: {
  companyId?: string;
  provider?: string;
  model: string;
  operation?: string;
  isRetry?: boolean;
  is429?: boolean;
}): void {
  const ledger = getOrCreateLedger(params.companyId || 'local');
  if (params.isRetry) ledger.retriesToday += 1;
  if (params.is429) ledger.rateLimits429Today += 1;

  const providerKey =
    params.provider || (/^gemini-/i.test(params.model) ? 'gemini' : 'groq');
  const pBucket = (ledger.byProvider[providerKey] ||= createEmptyProviderBucket());
  if (params.isRetry) pBucket.retries += 1;
  if (params.is429) pBucket.rateLimits429 += 1;

  const modelEntry = (ledger.byModel[params.model] ||= {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    retries: 0,
    rateLimits429: 0,
    estimatedCostUsd: 0,
  });
  if (params.isRetry) modelEntry.retries += 1;
  if (params.is429) modelEntry.rateLimits429 += 1;
}

export function recordAiCallFailure(params: {
  companyId?: string;
  provider: string;
  model?: string;
  operation?: string;
  is429?: boolean;
}): void {
  const ledger = getOrCreateLedger(params.companyId || 'local');
  ledger.failedRequestsToday += 1;
  const pBucket = (ledger.byProvider[params.provider] ||= createEmptyProviderBucket());
  pBucket.failures += 1;
  if (params.is429) {
    // Only increment if caller indicates a 429 that wasn't already recorded by provider retries
  }
}

export function recordAiFailover(params: {
  companyId?: string;
  fromProvider: string;
  toProvider: string;
  operation?: string;
}): void {
  const ledger = getOrCreateLedger(params.companyId || 'local');
  ledger.failoversToday += 1;
  const fromBucket = (ledger.byProvider[params.fromProvider] ||= createEmptyProviderBucket());
  fromBucket.failoversOut += 1;
  const toBucket = (ledger.byProvider[params.toProvider] ||= createEmptyProviderBucket());
  toBucket.failoversIn += 1;
}

export function recordIdempotencyCacheHit(companyId?: string): void {
  const ledger = getOrCreateLedger(companyId || 'local');
  ledger.idempotencyCacheHitsToday += 1;
}

export function recordResponseCacheHit(companyId?: string): void {
  const ledger = getOrCreateLedger(companyId || 'local');
  ledger.responseCacheHitsToday += 1;
  ledger.idempotencyCacheHitsToday += 1;
}

export function recordDisconnectRecovery499(companyId?: string): void {
  const ledger = getOrCreateLedger(companyId || 'local');
  ledger.disconnectRecoveries499Today += 1;
}

export function recordStaleLockRecovery(companyId?: string): void {
  const ledger = getOrCreateLedger(companyId || 'local');
  ledger.staleLocksRecoveredToday += 1;
}

function sanitizeDiagnosticText(text?: string): string | undefined {
  if (!text) return undefined;
  return String(text)
    .replace(/gsk_[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/AIza[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/AQ\.[A-Za-z0-9_-]{12,}/g, '[redacted-key]')
    .replace(/sb_[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export function recordRemediationSummary(params: {
  requestId?: string;
  companyId?: string;
  userId?: string | null;
  deterministicRepairsCompleted: number;
  aiRepairsCompleted: number;
  aiRepairsFailed: number;
  partial: boolean;
  durationMs: number;
  provider?: string;
  model?: string;
  errorCategory?: AiProviderErrorCategory;
  retryAfterSeconds?: number;
  failoverAttempts?: number;
}): void {
  const ledger = getOrCreateLedger(params.companyId || 'local');
  ledger.deterministicRepairsCompletedToday += Math.max(0, params.deterministicRepairsCompleted);
  ledger.aiRepairsCompletedToday += Math.max(0, params.aiRepairsCompleted);
  ledger.aiRepairsFailedToday += Math.max(0, params.aiRepairsFailed);
  if (params.partial) {
    ledger.partialRemediationsToday += 1;
  }

  recordAiDiagnosticEvent({
    requestId: params.requestId || `remed-${Date.now().toString(36)}`,
    companyId: params.companyId,
    userId: params.userId,
    event: 'remediation_summary',
    endpoint: '/v2/qa/remediate',
    operation: 'qa.remediate',
    provider: params.provider,
    model: params.model,
    durationMs: params.durationMs,
    errorCategory: params.errorCategory,
    retryAfterSeconds: params.retryAfterSeconds,
    failoverAttempts: params.failoverAttempts,
    deterministicRepairsCompleted: params.deterministicRepairsCompleted,
    aiRepairsCompleted: params.aiRepairsCompleted,
    aiRepairsFailed: params.aiRepairsFailed,
    partialRemediation: params.partial,
    reason: params.partial
      ? `Partial remediation: ${params.deterministicRepairsCompleted} deterministic, ${params.aiRepairsCompleted} AI repaired, ${params.aiRepairsFailed} failed`
      : `Remediation complete: ${params.deterministicRepairsCompleted} deterministic, ${params.aiRepairsCompleted} AI repaired`,
  });
}

export function recordAiDiagnosticEvent(params: {
  requestId: string;
  companyId?: string;
  userId?: string | null;
  event: AiDiagnosticEventType;
  endpoint?: string;
  operation?: string;
  provider?: string;
  model?: string;
  userActiveCount?: number;
  companyActiveCount?: number;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  code?: string;
  errorCategory?: AiProviderErrorCategory;
  retryAfterSeconds?: number;
  failoverAttempts?: number;
  deterministicRepairsCompleted?: number;
  aiRepairsCompleted?: number;
  aiRepairsFailed?: number;
  partialRemediation?: boolean;
  reason?: string;
}): void {
  const ledger = getOrCreateLedger(params.companyId || 'local');
  if (params.errorCategory === 'timeout' || params.event === 'timeout') {
    ledger.timeoutsToday += 1;
  }
  if (params.errorCategory === 'daily_quota_exhausted') {
    ledger.dailyQuotaExhaustionsToday += 1;
  }
  const safeReason = sanitizeDiagnosticText(params.reason);
  const entry: AiDiagnosticEvent = {
    requestId: params.requestId,
    timestamp: new Date().toISOString(),
    event: params.event,
    ...(params.endpoint ? { endpoint: params.endpoint } : {}),
    ...(params.operation ? { operation: params.operation } : {}),
    ...(params.provider ? { provider: params.provider } : {}),
    ...(params.model ? { model: params.model } : {}),
    ...(typeof params.userActiveCount === 'number' ? { userActiveCount: params.userActiveCount } : {}),
    ...(typeof params.companyActiveCount === 'number'
      ? { companyActiveCount: params.companyActiveCount }
      : {}),
    ...(params.startedAt ? { startedAt: params.startedAt } : {}),
    ...(params.completedAt ? { completedAt: params.completedAt } : {}),
    ...(typeof params.durationMs === 'number' ? { durationMs: Math.round(params.durationMs) } : {}),
    ...(params.code ? { code: params.code } : {}),
    ...(params.errorCategory ? { errorCategory: params.errorCategory } : {}),
    ...(typeof params.retryAfterSeconds === 'number' && params.retryAfterSeconds > 0
      ? { retryAfterSeconds: Math.round(params.retryAfterSeconds) }
      : {}),
    ...(typeof params.failoverAttempts === 'number'
      ? { failoverAttempts: params.failoverAttempts }
      : {}),
    ...(typeof params.deterministicRepairsCompleted === 'number'
      ? { deterministicRepairsCompleted: params.deterministicRepairsCompleted }
      : {}),
    ...(typeof params.aiRepairsCompleted === 'number'
      ? { aiRepairsCompleted: params.aiRepairsCompleted }
      : {}),
    ...(typeof params.aiRepairsFailed === 'number'
      ? { aiRepairsFailed: params.aiRepairsFailed }
      : {}),
    ...(typeof params.partialRemediation === 'boolean'
      ? { partialRemediation: params.partialRemediation }
      : {}),
    ...(safeReason ? { reason: safeReason } : {}),
  };

  ledger.recentDiagnostics.unshift(entry);
  if (ledger.recentDiagnostics.length > 80) {
    ledger.recentDiagnostics.length = 80;
  }

  // Emit structured non-sensitive operational logs for critical lifecycle events in non-test runtimes
  if (
    process.env.NODE_ENV !== 'test' &&
    !process.env.VITEST &&
    (params.event === 'lock_rejected' ||
      params.event === 'lock_lease_expired' ||
      params.event === 'duplicate_detected' ||
      params.event === 'provider_failover' ||
      params.event === 'provider_error' ||
      params.event === 'remediation_summary' ||
      params.event === 'timeout' ||
      params.event === 'client_cancelled')
  ) {
    console.warn(
      JSON.stringify({
        component: 'ai_lifecycle',
        ...entry,
      })
    );
  }
}

export function recordAiCallSuccess(params: {
  companyId?: string;
  userId?: string | null;
  provider: string;
  model: string;
  operation?: string;
  inputTokens?: number;
  outputTokens?: number;
  tokenSource?: 'provider_reported' | 'estimated';
}): void {
  const companyId = params.companyId || 'local';
  const ledger = getOrCreateLedger(companyId);
  const inputTokens = Math.max(0, Math.round(params.inputTokens || 0));
  const outputTokens = Math.max(0, Math.round(params.outputTokens || 0));
  const total = inputTokens + outputTokens;
  const opKey = params.operation || 'general';
  const policy = getOperationRoutingPolicy(opKey);
  const estimatedCost = estimateAiCostUsd(params.model, inputTokens, outputTokens);

  ledger.requestsToday += 1;
  ledger.inputTokensToday += inputTokens;
  ledger.outputTokensToday += outputTokens;
  ledger.totalTokensToday += total;
  ledger.estimatedCostTodayUsd = Number(
    (ledger.estimatedCostTodayUsd + estimatedCost).toFixed(6)
  );
  if (params.tokenSource === 'estimated') {
    ledger.estimatedTokenCallsToday += 1;
  } else {
    ledger.providerReportedCallsToday += 1;
  }

  const pBucket = (ledger.byProvider[params.provider] ||= createEmptyProviderBucket());
  pBucket.requests += 1;
  pBucket.inputTokens += inputTokens;
  pBucket.outputTokens += outputTokens;
  pBucket.totalTokens += total;
  pBucket.estimatedCostUsd = Number((pBucket.estimatedCostUsd + estimatedCost).toFixed(6));

  const mBucket = (ledger.byModel[params.model] ||= {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    retries: 0,
    rateLimits429: 0,
    estimatedCostUsd: 0,
  });
  mBucket.requests += 1;
  mBucket.inputTokens += inputTokens;
  mBucket.outputTokens += outputTokens;
  mBucket.totalTokens += total;
  mBucket.estimatedCostUsd = Number(((mBucket.estimatedCostUsd || 0) + estimatedCost).toFixed(6));

  const sBucket = (ledger.byStage[policy.stage] ||= {
    requests: 0,
    totalTokens: 0,
    operations: [],
  });
  sBucket.requests += 1;
  sBucket.totalTokens += total;
  if (!sBucket.operations.includes(opKey)) {
    sBucket.operations.push(opKey);
  }

  const oBucket = (ledger.byOperation[opKey] ||= {
    requests: 0,
    totalTokens: 0,
    complexity: policy.complexity as AiTaskComplexity,
  });
  oBucket.requests += 1;
  oBucket.totalTokens += total;

  ledger.recentRecords.unshift({
    id: `ai-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    companyId,
    userId: params.userId || null,
    provider: params.provider,
    model: params.model,
    operation: opKey,
    inputTokens,
    outputTokens,
    estimatedCost,
    createdAt: new Date().toISOString(),
  });
  if (ledger.recentRecords.length > 40) {
    ledger.recentRecords.length = 40;
  }
}

export function getProviderCooldownSnapshots(): ProviderCooldownStatus[] {
  const snapshots: ProviderCooldownStatus[] = [];
  for (const provider of ['gemini', 'groq', 'openai'] as AIProvider[]) {
    const reader = providerStatusReaders.get(provider);
    if (reader) {
      try {
        const snap = reader();
        if (provider === 'openai' && !snap.configured) {
          continue;
        }
        snapshots.push(snap);
      } catch {
        /* ignore reader errors */
      }
    }
  }
  return snapshots;
}

export function getAiUsageStats(
  companyId?: string,
  thresholds?: {
    warningPercent?: number;
    elevatedPercent?: number;
    criticalPercent?: number;
    activeConcurrency?: AiConcurrencySnapshot;
    providerOrchestration?: AiProviderOrchestrationStatus;
  }
): AiUsageStatsReport {
  const cid = companyId || 'local';
  const ledger = getOrCreateLedger(cid);
  const warnPct = thresholds?.warningPercent ?? 70;
  const elevPct = thresholds?.elevatedPercent ?? 85;
  const critPct = thresholds?.criticalPercent ?? 95;

  const observedHeaders = Array.from(observedHeadersByModel.values());
  const providerCooldowns =
    thresholds?.providerOrchestration?.providers ?? getProviderCooldownSnapshots();

  // Compute utilization % separating header-reported TPD vs estimated session TPD
  let utilizationPercent: number | null = null;
  let utilizationBasis: AiUsageStatsReport['thresholds']['utilizationBasis'] = 'unavailable';

  const headerWithTpd = observedHeaders.find(
    h => h.limitTokensPerDay && h.limitTokensPerDay > 0 && h.remainingTokensPerDay != null
  );
  if (headerWithTpd && headerWithTpd.limitTokensPerDay && headerWithTpd.remainingTokensPerDay != null) {
    utilizationPercent = Math.min(
      100,
      Math.max(
        0,
        Math.round(
          ((headerWithTpd.limitTokensPerDay - headerWithTpd.remainingTokensPerDay) /
            headerWithTpd.limitTokensPerDay) *
            100
        )
      )
    );
    utilizationBasis = 'header_reported';
  } else if (ledger.totalTokensToday > 0) {
    const highestModelTokens = Object.entries(ledger.byModel).reduce((maxPct, [model, stats]) => {
      if (/^gemini-/i.test(model)) return maxPct;
      const assumed = DEFAULT_TPD_ASSUMPTIONS[model] || 200_000;
      const pct = Math.round((stats.totalTokens / assumed) * 100);
      return Math.max(maxPct, pct);
    }, 0);
    if (highestModelTokens > 0) {
      utilizationPercent = Math.min(100, highestModelTokens);
      utilizationBasis = 'estimated';
    }
  }

  let currentLevel: AiUsageStatsReport['thresholds']['currentLevel'] = 'ok';
  const alerts: string[] = [];

  if (utilizationPercent !== null) {
    if (utilizationPercent >= critPct) {
      currentLevel = 'critical_95';
      alerts.push(
        `CRITICAL (${utilizationPercent}% ${utilizationBasis === 'header_reported' ? 'Groq-reported' : 'estimated'} daily quota): Heavy tasks route to Gemini Flash; pause broad Groq calls or use deterministic fixes.`
      );
    } else if (utilizationPercent >= elevPct) {
      currentLevel = 'elevated_85';
      alerts.push(
        `Elevated Groq usage (${utilizationPercent}% threshold): Automatic failover to Gemini Flash is active for high-volume tasks.`
      );
    } else if (utilizationPercent >= warnPct) {
      currentLevel = 'warning_70';
      alerts.push(
        `Warning (${utilizationPercent}% of Groq daily reference budget reached): Smart routing prefers Gemini Flash for authoring/QA and 20B for lightweight tasks.`
      );
    }
  }

  for (const cd of providerCooldowns) {
    if (cd.configured && cd.status !== 'healthy') {
      const name =
        cd.displayName ||
        (cd.provider === 'gemini'
          ? 'Google Gemini'
          : cd.provider === 'groq'
          ? 'Groq Cloud'
          : 'Third AI Provider');
      const timingNote =
        cd.resetAt && cd.resetEvidence && cd.resetEvidence !== 'unknown'
          ? ` (reset ~${cd.cooldownRemainingSeconds}s)`
          : cd.status === 'rate_limited' && cd.cooldownRemainingSeconds > 0
          ? ` (~${cd.cooldownRemainingSeconds}s cooldown)`
          : ' (reset time unknown)';
      alerts.push(
        `${name} is ${cd.status.replace(/_/g, ' ')}${timingNote} — automatic failover active where available.`
      );
    }
  }

  const tokenMeasurement: AiUsageStatsReport['dataProvenance']['tokenMeasurement'] =
    ledger.estimatedTokenCallsToday > 0 && ledger.providerReportedCallsToday > 0
      ? 'mixed'
      : ledger.estimatedTokenCallsToday > 0
      ? 'estimated'
      : 'provider_reported';

  return {
    companyId: cid,
    dateKey: ledger.dateKey,
    requestsToday: ledger.requestsToday,
    failedRequestsToday: ledger.failedRequestsToday,
    failoversToday: ledger.failoversToday,
    inputTokensToday: ledger.inputTokensToday,
    outputTokensToday: ledger.outputTokensToday,
    totalTokensToday: ledger.totalTokensToday,
    estimatedCostTodayUsd: ledger.estimatedCostTodayUsd,
    retriesToday: ledger.retriesToday,
    rateLimits429Today: ledger.rateLimits429Today,
    disconnectRecoveries499Today: ledger.disconnectRecoveries499Today,
    idempotencyCacheHitsToday: ledger.idempotencyCacheHitsToday,
    responseCacheHitsToday: ledger.responseCacheHitsToday,
    byProvider: ledger.byProvider,
    byModel: ledger.byModel,
    byStage: ledger.byStage,
    byOperation: ledger.byOperation,
    observedHeaders,
    providerCooldowns,
    ...(thresholds?.providerOrchestration
      ? { providerOrchestration: thresholds.providerOrchestration }
      : {}),
    thresholds: {
      warningPercent: warnPct,
      elevatedPercent: elevPct,
      criticalPercent: critPct,
      currentLevel,
      utilizationPercent,
      utilizationBasis,
      alerts,
    },
    dataProvenance: {
      sessionTotals: 'measured',
      tokenMeasurement,
      costEstimate: 'estimated',
      rateLimitRemaining: observedHeaders.length > 0 ? 'header_reported' : 'unavailable',
      tpdPercent: utilizationBasis,
    },
    recentRecords: ledger.recentRecords,
    staleLocksRecoveredToday: ledger.staleLocksRecoveredToday,
    ...(thresholds?.activeConcurrency ? { activeConcurrency: thresholds.activeConcurrency } : {}),
    recentDiagnostics: ledger.recentDiagnostics,
    remediationTelemetry: {
      deterministicRepairsCompletedToday: ledger.deterministicRepairsCompletedToday,
      aiRepairsCompletedToday: ledger.aiRepairsCompletedToday,
      aiRepairsFailedToday: ledger.aiRepairsFailedToday,
      partialRemediationsToday: ledger.partialRemediationsToday,
      timeoutsToday: ledger.timeoutsToday,
      dailyQuotaExhaustionsToday: ledger.dailyQuotaExhaustionsToday,
    },
  };
}

export function clearUsageTelemetryForTest(): void {
  companyLedgers.clear();
  observedHeadersByModel.clear();
}
