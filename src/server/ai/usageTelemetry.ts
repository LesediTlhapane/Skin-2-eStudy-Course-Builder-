import type {
  AiTaskComplexity,
  AiUsageRecord,
  AiUsageStatsReport,
  ObservedRateLimitSnapshot,
} from '../../types.js';
import { getOperationRoutingPolicy } from './taskRouting.js';

interface DailyCompanyLedger {
  dateKey: string;
  requestsToday: number;
  inputTokensToday: number;
  outputTokensToday: number;
  totalTokensToday: number;
  retriesToday: number;
  rateLimits429Today: number;
  disconnectRecoveries499Today: number;
  idempotencyCacheHitsToday: number;
  byModel: AiUsageStatsReport['byModel'];
  byStage: AiUsageStatsReport['byStage'];
  byOperation: AiUsageStatsReport['byOperation'];
  recentRecords: AiUsageRecord[];
}

const DEFAULT_TPD_ASSUMPTIONS: Record<string, number> = {
  'openai/gpt-oss-120b': 200_000,
  'openai/gpt-oss-20b': 200_000,
};

const companyLedgers = new Map<string, DailyCompanyLedger>();
const observedHeadersByModel = new Map<string, ObservedRateLimitSnapshot>();

function getUtcDateKey(): string {
  return new Date().toISOString().slice(0, 10);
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
    inputTokensToday: 0,
    outputTokensToday: 0,
    totalTokensToday: 0,
    retriesToday: 0,
    rateLimits429Today: 0,
    disconnectRecoveries499Today: 0,
    idempotencyCacheHitsToday: 0,
    byModel: {},
    byStage: {},
    byOperation: {},
    recentRecords: [],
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
  model: string;
  operation?: string;
  isRetry?: boolean;
  is429?: boolean;
}): void {
  const ledger = getOrCreateLedger(params.companyId || 'local');
  if (params.isRetry) ledger.retriesToday += 1;
  if (params.is429) ledger.rateLimits429Today += 1;

  const modelEntry = (ledger.byModel[params.model] ||= {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    retries: 0,
    rateLimits429: 0,
  });
  if (params.isRetry) modelEntry.retries += 1;
  if (params.is429) modelEntry.rateLimits429 += 1;
}

export function recordIdempotencyCacheHit(companyId?: string): void {
  const ledger = getOrCreateLedger(companyId || 'local');
  ledger.idempotencyCacheHitsToday += 1;
}

export function recordDisconnectRecovery499(companyId?: string): void {
  const ledger = getOrCreateLedger(companyId || 'local');
  ledger.disconnectRecoveries499Today += 1;
}

export function recordAiCallSuccess(params: {
  companyId?: string;
  userId?: string | null;
  provider: string;
  model: string;
  operation?: string;
  inputTokens?: number;
  outputTokens?: number;
}): void {
  const companyId = params.companyId || 'local';
  const ledger = getOrCreateLedger(companyId);
  const inputTokens = Math.max(0, Math.round(params.inputTokens || 0));
  const outputTokens = Math.max(0, Math.round(params.outputTokens || 0));
  const total = inputTokens + outputTokens;
  const opKey = params.operation || 'general';
  const policy = getOperationRoutingPolicy(opKey);

  ledger.requestsToday += 1;
  ledger.inputTokensToday += inputTokens;
  ledger.outputTokensToday += outputTokens;
  ledger.totalTokensToday += total;

  const mBucket = (ledger.byModel[params.model] ||= {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    retries: 0,
    rateLimits429: 0,
  });
  mBucket.requests += 1;
  mBucket.inputTokens += inputTokens;
  mBucket.outputTokens += outputTokens;
  mBucket.totalTokens += total;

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
    estimatedCost: 0,
    createdAt: new Date().toISOString(),
  });
  if (ledger.recentRecords.length > 40) {
    ledger.recentRecords.length = 40;
  }
}

export function getAiUsageStats(
  companyId?: string,
  thresholds?: { warningPercent?: number; elevatedPercent?: number; criticalPercent?: number }
): AiUsageStatsReport {
  const cid = companyId || 'local';
  const ledger = getOrCreateLedger(cid);
  const warnPct = thresholds?.warningPercent ?? 70;
  const elevPct = thresholds?.elevatedPercent ?? 85;
  const critPct = thresholds?.criticalPercent ?? 95;

  const observedHeaders = Array.from(observedHeadersByModel.values());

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
      const assumed = DEFAULT_TPD_ASSUMPTIONS[model] || 200_000;
      const pct = Math.round((stats.totalTokens / assumed) * 100);
      return Math.max(maxPct, pct);
    }, 0);
    utilizationPercent = Math.min(100, highestModelTokens);
    utilizationBasis = 'estimated';
  }

  let currentLevel: AiUsageStatsReport['thresholds']['currentLevel'] = 'ok';
  const alerts: string[] = [];

  if (utilizationPercent !== null) {
    if (utilizationPercent >= critPct) {
      currentLevel = 'critical_95';
      alerts.push(
        `CRITICAL (${utilizationPercent}% ${utilizationBasis === 'header_reported' ? 'Groq-reported' : 'estimated'} daily quota): Pause broad generations and use deterministic fixes or manual edits.`
      );
    } else if (utilizationPercent >= elevPct) {
      currentLevel = 'elevated_85';
      alerts.push(
        `Elevated usage (${utilizationPercent}% ${utilizationPercent >= elevPct ? 'threshold' : ''}): Targeted single-item repairs recommended.`
      );
    } else if (utilizationPercent >= warnPct) {
      currentLevel = 'warning_70';
      alerts.push(
        `Warning (${utilizationPercent}% of daily reference budget reached): Prefer 20B routine routing and targeted patches.`
      );
    }
  }

  return {
    companyId: cid,
    dateKey: ledger.dateKey,
    requestsToday: ledger.requestsToday,
    inputTokensToday: ledger.inputTokensToday,
    outputTokensToday: ledger.outputTokensToday,
    totalTokensToday: ledger.totalTokensToday,
    retriesToday: ledger.retriesToday,
    rateLimits429Today: ledger.rateLimits429Today,
    disconnectRecoveries499Today: ledger.disconnectRecoveries499Today,
    idempotencyCacheHitsToday: ledger.idempotencyCacheHitsToday,
    byModel: ledger.byModel,
    byStage: ledger.byStage,
    byOperation: ledger.byOperation,
    observedHeaders,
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
      rateLimitRemaining: observedHeaders.length > 0 ? 'header_reported' : 'unavailable',
      tpdPercent: utilizationBasis,
    },
    recentRecords: ledger.recentRecords,
  };
}

export function clearUsageTelemetryForTest(): void {
  companyLedgers.clear();
  observedHeadersByModel.clear();
}
