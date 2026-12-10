import type {
  AIProvider,
  AiProviderErrorCategory,
  AiProviderHealthState,
  AiProviderQuotaStatus,
  ModelHealthSnapshot,
  ProviderCooldownStatus,
} from '../../types.js';
import { getSupabaseAdminClient, isSupabaseServerConfigured } from '../supabaseAdmin.js';

export const PROVIDER_SCOPE_MODEL = '__provider__';

export interface ProviderStateRecord {
  stateKey: string;
  provider: AIProvider;
  modelId: string; // '__provider__' for provider-wide state, or concrete model ID
  healthState: AiProviderHealthState;
  quotaStatus: AiProviderQuotaStatus;
  cooldownUntilMs: number | null;
  /** Strictly evidence-backed reset timestamp from provider headers/errors; null means UNKNOWN */
  resetAtMs: number | null;
  resetEvidence: 'provider_header' | 'provider_error' | 'unknown';
  lastSuccessAtMs: number | null;
  lastFailureAtMs: number | null;
  lastFailureReason: string | null;
  lastFailureCategory: AiProviderErrorCategory | null;
  requestsRemaining: number | null;
  requestsLimit: number | null;
  tokensRemaining: number | null;
  tokensLimit: number | null;
  consecutiveFailures: number;
  updatedAtMs: number;
}

export interface ProviderStateUpdateInput {
  provider: AIProvider;
  modelId?: string;
  healthState: AiProviderHealthState;
  quotaStatus?: AiProviderQuotaStatus;
  cooldownMs?: number | null;
  cooldownUntilMs?: number | null;
  /** ONLY pass when backed by real provider Retry-After / reset headers / error payload; omit or pass null otherwise */
  resetAtMs?: number | null;
  resetEvidence?: 'provider_header' | 'provider_error' | 'unknown';
  isSuccess?: boolean;
  failureReason?: string | null;
  failureCategory?: AiProviderErrorCategory | null;
  requestsRemaining?: number | null;
  requestsLimit?: number | null;
  tokensRemaining?: number | null;
  tokensLimit?: number | null;
}

export interface ProviderStateStore {
  readonly mode: 'supabase' | 'memory' | 'custom';
  getAll(forceRefresh?: boolean): Promise<ProviderStateRecord[]>;
  getAllSync(): ProviderStateRecord[];
  getStateSync(provider: AIProvider, modelId?: string): ProviderStateRecord | null;
  upsert(input: ProviderStateUpdateInput): Promise<ProviderStateRecord>;
  upsertSync(input: ProviderStateUpdateInput): ProviderStateRecord;
  clearForTest(): void;
}

export function sanitizeProviderStateText(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/gsk_[A-Za-z0-9_-]{6,}/g, '[redacted-key]')
    .replace(/AIza[A-Za-z0-9_-]{6,}/g, '[redacted-key]')
    .replace(/AQ\.[A-Za-z0-9_-]{10,}/g, '[redacted-key]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/sb_[A-Za-z0-9_-]{6,}/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  return cleaned || null;
}

export function makeProviderStateKey(provider: AIProvider, modelId = PROVIDER_SCOPE_MODEL): string {
  const normalizedModel = String(modelId || '').trim() || PROVIDER_SCOPE_MODEL;
  return `${provider}::${normalizedModel}`;
}

export function mapHealthStateToLegacyStatus(
  healthState: AiProviderHealthState,
  configured: boolean
): ProviderCooldownStatus['status'] {
  if (!configured) return 'unconfigured';
  switch (healthState) {
    case 'AVAILABLE':
      return 'healthy';
    case 'RATE_LIMITED':
      return 'rate_limited';
    case 'DAILY_QUOTA_EXHAUSTED':
      return 'daily_quota_exhausted';
    case 'BILLING_LIMIT_REACHED':
      return 'billing_limit_reached';
    case 'AUTHENTICATION_FAILED':
      return 'auth_failed';
    case 'MODEL_UNAVAILABLE':
      return 'model_unavailable';
    case 'TEMPORARILY_UNAVAILABLE':
      return 'temporarily_unavailable';
    case 'CONFIGURATION_ERROR':
      return 'configuration_error';
  }
}

export function isRecordBlockingAvailability(
  record: ProviderStateRecord | null | undefined,
  nowMs = Date.now()
): boolean {
  if (!record) return false;
  if (record.healthState === 'AVAILABLE') return false;
  if (record.healthState === 'CONFIGURATION_ERROR' || record.healthState === 'AUTHENTICATION_FAILED') {
    if (record.cooldownUntilMs && record.cooldownUntilMs <= nowMs) return false;
    return true;
  }
  if (
    record.healthState === 'BILLING_LIMIT_REACHED' ||
    record.healthState === 'DAILY_QUOTA_EXHAUSTED' ||
    record.healthState === 'RATE_LIMITED' ||
    record.healthState === 'MODEL_UNAVAILABLE' ||
    record.healthState === 'TEMPORARILY_UNAVAILABLE'
  ) {
    if (record.cooldownUntilMs === null) {
      // Explicit indefinite block (e.g. billing exhausted without reset timestamp)
      return (
        record.healthState === 'BILLING_LIMIT_REACHED' ||
        record.healthState === 'DAILY_QUOTA_EXHAUSTED'
      );
    }
    return record.cooldownUntilMs > nowMs;
  }
  return false;
}

export function getEffectiveHealthState(
  record: ProviderStateRecord | null | undefined,
  configured: boolean,
  nowMs = Date.now()
): AiProviderHealthState {
  if (!configured) return 'CONFIGURATION_ERROR';
  if (!record) return 'AVAILABLE';
  if (record.healthState === 'AVAILABLE') return 'AVAILABLE';
  if (record.cooldownUntilMs !== null && record.cooldownUntilMs <= nowMs) {
    return 'AVAILABLE';
  }
  return record.healthState;
}

export function buildModelHealthSnapshot(
  record: ProviderStateRecord,
  nowMs = Date.now()
): ModelHealthSnapshot {
  const effectiveState = getEffectiveHealthState(record, true, nowMs);
  const remMs =
    effectiveState !== 'AVAILABLE' && record.cooldownUntilMs && record.cooldownUntilMs > nowMs
      ? record.cooldownUntilMs - nowMs
      : 0;
  const resetStillValid =
    record.resetAtMs !== null && record.resetAtMs > nowMs && record.resetEvidence !== 'unknown';
  return {
    model: record.modelId,
    healthState: effectiveState,
    cooldownUntil: remMs > 0 && record.cooldownUntilMs ? new Date(record.cooldownUntilMs).toISOString() : null,
    cooldownRemainingSeconds: remMs > 0 ? Math.max(1, Math.ceil(remMs / 1000)) : 0,
    resetAt: resetStillValid && record.resetAtMs ? new Date(record.resetAtMs).toISOString() : null,
    resetEvidence: resetStillValid ? record.resetEvidence : 'unknown',
    lastSuccessAt: record.lastSuccessAtMs ? new Date(record.lastSuccessAtMs).toISOString() : null,
    lastFailureAt: record.lastFailureAtMs ? new Date(record.lastFailureAtMs).toISOString() : null,
    lastFailureReason: record.lastFailureReason,
  };
}

function mergeRecord(
  existing: ProviderStateRecord | undefined,
  input: ProviderStateUpdateInput,
  nowMs: number
): ProviderStateRecord {
  const modelId = String(input.modelId || '').trim() || PROVIDER_SCOPE_MODEL;
  const stateKey = makeProviderStateKey(input.provider, modelId);
  const isSuccess = Boolean(input.isSuccess || input.healthState === 'AVAILABLE');

  const computedCooldownUntil = isSuccess
    ? null
    : typeof input.cooldownUntilMs === 'number'
    ? input.cooldownUntilMs
    : typeof input.cooldownMs === 'number' && input.cooldownMs > 0
    ? nowMs + input.cooldownMs
    : input.cooldownUntilMs === null
    ? null
    : existing?.cooldownUntilMs ?? null;

  const mergedCooldownUntil =
    !isSuccess &&
    existing?.cooldownUntilMs &&
    computedCooldownUntil &&
    existing.cooldownUntilMs > computedCooldownUntil
      ? existing.cooldownUntilMs
      : computedCooldownUntil;

  // Strictly preserve evidence-backed reset timestamps ONLY; never synthesize one
  const hasExplicitReset =
    typeof input.resetAtMs === 'number' &&
    Number.isFinite(input.resetAtMs) &&
    input.resetAtMs > nowMs &&
    input.resetEvidence &&
    input.resetEvidence !== 'unknown';

  const resetAtMs = isSuccess
    ? hasExplicitReset
      ? input.resetAtMs!
      : null
    : hasExplicitReset
    ? input.resetAtMs!
    : existing?.resetAtMs && existing.resetAtMs > nowMs && existing.resetEvidence !== 'unknown'
    ? existing.resetAtMs
    : null;

  const resetEvidence: ProviderStateRecord['resetEvidence'] = resetAtMs
    ? hasExplicitReset
      ? input.resetEvidence!
      : existing?.resetEvidence || 'unknown'
    : 'unknown';

  const quotaStatus: AiProviderQuotaStatus =
    input.quotaStatus ??
    (isSuccess
      ? 'AVAILABLE'
      : input.healthState === 'DAILY_QUOTA_EXHAUSTED' ||
        input.healthState === 'BILLING_LIMIT_REACHED'
      ? 'EXHAUSTED'
      : existing?.quotaStatus || 'UNKNOWN');

  return {
    stateKey,
    provider: input.provider,
    modelId,
    healthState: isSuccess ? 'AVAILABLE' : input.healthState,
    quotaStatus,
    cooldownUntilMs: mergedCooldownUntil,
    resetAtMs,
    resetEvidence,
    lastSuccessAtMs: isSuccess ? nowMs : existing?.lastSuccessAtMs ?? null,
    lastFailureAtMs: isSuccess ? existing?.lastFailureAtMs ?? null : nowMs,
    lastFailureReason: isSuccess
      ? existing?.lastFailureReason ?? null
      : sanitizeProviderStateText(input.failureReason),
    lastFailureCategory: isSuccess
      ? existing?.lastFailureCategory ?? null
      : input.failureCategory ?? existing?.lastFailureCategory ?? null,
    requestsRemaining:
      input.requestsRemaining !== undefined
        ? input.requestsRemaining
        : existing?.requestsRemaining ?? null,
    requestsLimit:
      input.requestsLimit !== undefined ? input.requestsLimit : existing?.requestsLimit ?? null,
    tokensRemaining:
      input.tokensRemaining !== undefined ? input.tokensRemaining : existing?.tokensRemaining ?? null,
    tokensLimit:
      input.tokensLimit !== undefined ? input.tokensLimit : existing?.tokensLimit ?? null,
    consecutiveFailures: isSuccess ? 0 : (existing?.consecutiveFailures ?? 0) + 1,
    updatedAtMs: nowMs,
  };
}

export class MemoryProviderStateStore implements ProviderStateStore {
  public readonly mode: 'memory' | 'custom' = 'memory';
  private readonly records = new Map<string, ProviderStateRecord>();
  private readonly now: () => number;

  constructor(options?: { now?: () => number; mode?: 'memory' | 'custom' }) {
    this.now = options?.now || (() => Date.now());
    if (options?.mode) {
      this.mode = options.mode;
    }
  }

  public async getAll(): Promise<ProviderStateRecord[]> {
    return this.getAllSync();
  }

  public getAllSync(): ProviderStateRecord[] {
    return Array.from(this.records.values());
  }

  public getStateSync(
    provider: AIProvider,
    modelId = PROVIDER_SCOPE_MODEL
  ): ProviderStateRecord | null {
    return this.records.get(makeProviderStateKey(provider, modelId)) || null;
  }

  public upsertSync(input: ProviderStateUpdateInput): ProviderStateRecord {
    const modelId = String(input.modelId || '').trim() || PROVIDER_SCOPE_MODEL;
    const key = makeProviderStateKey(input.provider, modelId);
    const existing = this.records.get(key);
    const next = mergeRecord(existing, input, this.now());
    this.records.set(key, next);
    return next;
  }

  public async upsert(input: ProviderStateUpdateInput): Promise<ProviderStateRecord> {
    return this.upsertSync(input);
  }

  public clearForTest(): void {
    this.records.clear();
  }
}

export interface SupabaseProviderStateStoreOptions {
  cacheTtlMs?: number;
  getAdminClient?: () => {
    rpc: (
      fn: string,
      params?: Record<string, unknown>
    ) => PromiseLike<{ data: any; error: { code?: string; message?: string } | null }>;
  };
  fallback?: MemoryProviderStateStore;
}

function rowToRecord(row: any): ProviderStateRecord | null {
  if (!row || !row.state_key || !row.provider) return null;
  const parseTs = (v: any): number | null => {
    if (!v) return null;
    const parsed = Date.parse(String(v));
    return Number.isFinite(parsed) ? parsed : null;
  };
  const parseOptInt = (v: any): number | null => {
    if (v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n) : null;
  };
  return {
    stateKey: String(row.state_key),
    provider: row.provider as AIProvider,
    modelId: String(row.model_id || PROVIDER_SCOPE_MODEL),
    healthState: (row.health_state || 'AVAILABLE') as AiProviderHealthState,
    quotaStatus: (row.quota_status || 'UNKNOWN') as AiProviderQuotaStatus,
    cooldownUntilMs: parseTs(row.cooldown_until),
    resetAtMs: parseTs(row.reset_at),
    resetEvidence:
      row.reset_evidence === 'provider_header' || row.reset_evidence === 'provider_error'
        ? row.reset_evidence
        : 'unknown',
    lastSuccessAtMs: parseTs(row.last_success_at),
    lastFailureAtMs: parseTs(row.last_failure_at),
    lastFailureReason: sanitizeProviderStateText(row.last_failure_reason),
    lastFailureCategory: (row.last_failure_category || null) as AiProviderErrorCategory | null,
    requestsRemaining: parseOptInt(row.requests_remaining),
    requestsLimit: parseOptInt(row.requests_limit),
    tokensRemaining: parseOptInt(row.tokens_remaining),
    tokensLimit: parseOptInt(row.tokens_limit),
    consecutiveFailures: Math.max(0, Number(row.consecutive_failures || 0)),
    updatedAtMs: parseTs(row.updated_at) ?? Date.now(),
  };
}

export class SupabaseProviderStateStore implements ProviderStateStore {
  public readonly mode = 'supabase' as const;
  private readonly cacheTtlMs: number;
  private readonly getAdminClient: NonNullable<SupabaseProviderStateStoreOptions['getAdminClient']>;
  private readonly localCache: MemoryProviderStateStore;
  private lastHydratedAtMs = 0;
  private rpcUnavailableUntilMs = 0;
  private warnedFallback = false;

  constructor(options?: SupabaseProviderStateStoreOptions) {
    this.cacheTtlMs = Math.max(500, options?.cacheTtlMs ?? 3000);
    this.getAdminClient = options?.getAdminClient || (() => getSupabaseAdminClient());
    this.localCache = options?.fallback || new MemoryProviderStateStore();
  }

  private handleRpcError(err: { code?: string; message?: string } | null, op: string): void {
    const code = String(err?.code || '');
    // PGRST202 / 42883 => migration 007_ai_provider_state.sql not yet applied
    if (code === 'PGRST202' || code === '42883' || code === '42P01') {
      this.rpcUnavailableUntilMs = Date.now() + 5 * 60_000;
    } else {
      this.rpcUnavailableUntilMs = Date.now() + 15_000;
    }
    if (!this.warnedFallback && process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      this.warnedFallback = true;
      console.warn(
        `[providerStateStore] Supabase ${op} RPC unavailable (${code || err?.message || 'unknown'}); using in-process fallback until migration 007_ai_provider_state.sql is applied.`
      );
    }
  }

  public async getAll(forceRefresh = false): Promise<ProviderStateRecord[]> {
    const now = Date.now();
    if (
      !forceRefresh &&
      now < this.rpcUnavailableUntilMs
    ) {
      return this.localCache.getAllSync();
    }
    if (
      !forceRefresh &&
      this.lastHydratedAtMs > 0 &&
      now - this.lastHydratedAtMs < this.cacheTtlMs
    ) {
      return this.localCache.getAllSync();
    }

    try {
      const admin = this.getAdminClient();
      const { data, error } = await admin.rpc('get_ai_provider_states');
      if (error) {
        this.handleRpcError(error, 'get_ai_provider_states');
        return this.localCache.getAllSync();
      }
      this.rpcUnavailableUntilMs = 0;
      this.lastHydratedAtMs = Date.now();
      const rows = Array.isArray(data) ? data : [];
      for (const row of rows) {
        const rec = rowToRecord(row);
        if (rec) {
          // Hydrate into local cache while keeping the freshest timestamp
          const existing = this.localCache.getStateSync(rec.provider, rec.modelId);
          if (!existing || rec.updatedAtMs >= existing.updatedAtMs) {
            this.localCache.upsertSync({
              provider: rec.provider,
              modelId: rec.modelId,
              healthState: rec.healthState,
              quotaStatus: rec.quotaStatus,
              cooldownUntilMs: rec.cooldownUntilMs,
              resetAtMs: rec.resetAtMs,
              resetEvidence: rec.resetEvidence,
              isSuccess: rec.healthState === 'AVAILABLE' && rec.consecutiveFailures === 0,
              failureReason: rec.lastFailureReason,
              failureCategory: rec.lastFailureCategory,
              requestsRemaining: rec.requestsRemaining,
              requestsLimit: rec.requestsLimit,
              tokensRemaining: rec.tokensRemaining,
              tokensLimit: rec.tokensLimit,
            });
          }
        }
      }
      return this.localCache.getAllSync();
    } catch (err: any) {
      this.handleRpcError({ message: String(err?.message || 'runtime_error') }, 'get_ai_provider_states');
      return this.localCache.getAllSync();
    }
  }

  public getAllSync(): ProviderStateRecord[] {
    return this.localCache.getAllSync();
  }

  public getStateSync(
    provider: AIProvider,
    modelId = PROVIDER_SCOPE_MODEL
  ): ProviderStateRecord | null {
    return this.localCache.getStateSync(provider, modelId);
  }

  public upsertSync(input: ProviderStateUpdateInput): ProviderStateRecord {
    const local = this.localCache.upsertSync(input);
    // Fire-and-forget write-through to Supabase for sync callers
    if (Date.now() >= this.rpcUnavailableUntilMs) {
      void this.persistToSupabase(local);
    }
    return local;
  }

  public async upsert(input: ProviderStateUpdateInput): Promise<ProviderStateRecord> {
    const local = this.localCache.upsertSync(input);
    if (Date.now() < this.rpcUnavailableUntilMs) {
      return local;
    }
    await this.persistToSupabase(local);
    return local;
  }

  private async persistToSupabase(rec: ProviderStateRecord): Promise<void> {
    try {
      const admin = this.getAdminClient();
      const { error } = await admin.rpc('upsert_ai_provider_state', {
        p_state_key: rec.stateKey,
        p_provider: rec.provider,
        p_model_id: rec.modelId,
        p_health_state: rec.healthState,
        p_quota_status: rec.quotaStatus,
        p_cooldown_until: rec.cooldownUntilMs ? new Date(rec.cooldownUntilMs).toISOString() : null,
        p_reset_at: rec.resetAtMs ? new Date(rec.resetAtMs).toISOString() : null,
        p_reset_evidence: rec.resetEvidence,
        p_is_success: rec.healthState === 'AVAILABLE' && rec.consecutiveFailures === 0,
        p_failure_reason: rec.lastFailureReason,
        p_failure_category: rec.lastFailureCategory,
        p_requests_remaining: rec.requestsRemaining,
        p_requests_limit: rec.requestsLimit,
        p_tokens_remaining: rec.tokensRemaining,
        p_tokens_limit: rec.tokensLimit,
      });
      if (error) {
        this.handleRpcError(error, 'upsert_ai_provider_state');
      } else {
        this.rpcUnavailableUntilMs = 0;
      }
    } catch (err: any) {
      this.handleRpcError({ message: String(err?.message || 'runtime_error') }, 'upsert_ai_provider_state');
    }
  }

  public clearForTest(): void {
    this.localCache.clearForTest();
    this.lastHydratedAtMs = 0;
    this.rpcUnavailableUntilMs = 0;
    this.warnedFallback = false;
  }
}

let activeProviderStateStore: ProviderStateStore | null = null;

export function getProviderStateStore(): ProviderStateStore {
  if (!activeProviderStateStore) {
    if (
      isSupabaseServerConfigured() &&
      process.env.NODE_ENV !== 'test' &&
      !process.env.VITEST
    ) {
      activeProviderStateStore = new SupabaseProviderStateStore();
    } else {
      activeProviderStateStore = new MemoryProviderStateStore();
    }
  }
  return activeProviderStateStore;
}

export function setProviderStateStoreForTest(store: ProviderStateStore | null): void {
  activeProviderStateStore = store;
}

export function resetProviderStateStoreForTest(): void {
  activeProviderStateStore?.clearForTest();
  activeProviderStateStore = null;
}
