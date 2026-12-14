import express from 'express';
import {
  GEMINI_DEFAULT_MODEL,
  PRIMARY_GROQ_MODEL,
  SECONDARY_GROQ_MODEL,
  aiRouter,
  checkKeysConfigured,
  getThirdProviderConfig,
  getBackupModelForProvider,
  getDefaultModelForProvider,
  getRegisteredModels,
  extractUploadedDocumentText,
  analyseSourceDocumentWithAI,
  diagnoseExistingCourseWithAI,
  analyseCourseBriefWithAI,
  proposeCurriculumWithAI,
  auditCurriculumCoverageWithAI,
  generateOutcomesWithAI,
  designAssessmentsWithAI,
  repairAssessmentItemWithAI,
  generateModuleCaseStudiesWithAI,
  generateModuleScenariosWithAI,
  generateModuleKnowledgeChecksWithAI,
  generateLessonCoreWithAI,
  generateLessonPracticeWithAI,
  generateModuleContentWithAI,
  generateModuleScaffoldWithAI,
  generateSingleLessonWithAI,
  generateCourseIntroductionWithAI,
  regenerateComponentWithAI,
  expandTemplateStubsWithAI,
  processCopilotChatWithAI,
  parseCopilotChatResult,
  draftCourseFromCopilotPromptWithAI,
  extractTemplateFromDocumentWithAI,
  generateOrRefineTemplateWithCopilotAI,
  buildDeterministicPartialQAResult,
  evaluateCourseQAWithAI,
  remediateCourseQualityWithAI,
  runSingleOptimizationCycle,
  parseFilledTemplateTextDeterministically,
  parseFilledCourseBriefWithAI,
} from './ai/index.js';
import {
  createTenantAuthMiddleware,
  requireCompanyRole,
  type AuthenticatedRequest,
} from './authMiddleware.js';
import {
  aiUsageContextStorage,
  getSupabaseAdminClient,
  isSupabaseServerConfigured,
  isValidUuid,
  recordAiUsage,
} from './supabaseAdmin.js';
import {
  attachTenantRoutes,
  defaultTenantService,
  type TenantRouterDependencies,
} from './tenantRoutes.js';
import { runIdempotentAiOperation } from './ai/idempotencyCache.js';
import {
  getAiUsageStats,
  recordAiCallFailure,
  recordAiDiagnosticEvent,
} from './ai/usageTelemetry.js';
import {
  AiConcurrencyManager,
  generateAiRequestId,
} from './ai/concurrencyManager.js';
import { resolveGeminiModel } from './ai/modelRegistry.js';
import { repairSingleAssessmentItemDeterministic } from '../utils/stage4Helpers.js';
import { computeStemSimilarity, detectAnswerKeyContradiction } from '../utils/alignmentHelpers.js';
import { runStructuralAndConsistencyAudit } from '../utils/courseValidation.js';
import {
  AiJobQueueError,
  AiJobQueueService,
  AiJobQueuedError,
  createAiJobRequestFingerprint,
  getAiExecutionMode,
  withAiJobCapture,
  type N8nQueueOperation,
} from './ai/jobQueue.js';
import { recordAiCallSuccess } from './ai/usageTelemetry.js';
import { extractAndParseJSON } from './ai/index.js';

interface AiAuthenticatedRequest extends AuthenticatedRequest {
  aiRequestId?: string;
  aiRequestStartedAt?: number;
  aiRouteDeadlineMs?: number;
  aiAbortController?: AbortController;
  aiReleaseLock?: (
    reason:
      | 'handler_finally'
      | 'response_finish'
      | 'client_close'
      | 'route_error'
      | 'qa_duplicate_reject'
      | 'timeout'
  ) => void;
}

const ALLOWED_UPLOAD_EXTENSIONS = ['.pdf', '.docx', '.txt', '.md', '.csv', '.json'];

export function sanitizeErrorMessage(err: any, fallback = 'Request processing failed.'): string {
  const raw = String(err?.message || err || '').trim();
  if (!raw) return fallback;
  return raw
    .replace(/gsk_[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/AIza[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/AQ\.[A-Za-z0-9_-]{12,}/g, '[redacted-key]')
    .replace(/sb_[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/\s+at\s+[^\n]+/g, '')
    .replace(/\n+/g, ' ')
    .slice(0, 280)
    .trim() || fallback;
}

function resolveErrorStatus(err: any): number {
  if (typeof err?.status === 'number' && err.status >= 400 && err.status <= 599) {
    return err.status;
  }
  const code = String(err?.code || '').trim().toUpperCase();
  if (code === 'AI_INVALID_MODEL_CONFIG') return 400;
  if (code === 'AI_SERVER_TIMEOUT') return 504;
  if (code === 'AI_BILLING_LIMIT_REACHED' || code === 'AI_DAILY_QUOTA_EXHAUSTED') return 429;
  if (
    code === 'AI_MODEL_UNAVAILABLE' ||
    code === 'AI_PROVIDER_AUTH_FAILED' ||
    code === 'AI_PROVIDER_CONFIG_ERROR'
  ) {
    return 502;
  }
  const msg = String(err?.message || '').toLowerCase();
  if (msg.includes('exceeds the 4.5 mb') || msg.includes('payload too large')) return 413;
  if (msg.includes('missing') || msg.includes('invalid request') || msg.includes('unsupported file')) return 400;
  if (msg.includes('429') || msg.includes('rate limit') || msg.includes('quota') || msg.includes('tpm')) return 429;
  if (msg.includes('timed out') || msg.includes('timeout')) return 504;
  if (msg.includes('503') || msg.includes('overloaded') || msg.includes('temporarily unavailable')) return 503;
  if (msg.includes('401') || msg.includes('403') || msg.includes('authentication') || msg.includes('api key')) return 502;
  return 502;
}

function sendAiError(
  res: express.Response,
  err: any,
  fallbackMessage: string,
  extraPayload?: Record<string, any>
) {
  const status = resolveErrorStatus(err);
  const code = String(err?.code || '').trim().toUpperCase();
  const headerReqId = res.getHeader('X-AI-Request-Id');
  const requestId =
    typeof headerReqId === 'string' && headerReqId.trim() ? headerReqId.trim() : undefined;
  const extra = {
    ...(requestId ? { requestId } : {}),
    ...(extraPayload || {}),
  };

  if (err?.name === 'InvalidModelConfigError' || code === 'AI_INVALID_MODEL_CONFIG') {
    return res.status(400).json({
      success: false,
      code: 'AI_INVALID_MODEL_CONFIG',
      retryable: false,
      backupAlreadyAttempted: false,
      error: sanitizeErrorMessage(err, 'Invalid AI model configuration.'),
      ...extra,
    });
  }

  if (code === 'AI_PROVIDER_CONFIG_ERROR') {
    return res.status(502).json({
      success: false,
      code: 'AI_PROVIDER_CONFIG_ERROR',
      retryable: false,
      backupAlreadyAttempted: Boolean(err?.backupAlreadyAttempted ?? true),
      error: sanitizeErrorMessage(err, 'AI provider configuration is invalid or incomplete.'),
      ...extra,
    });
  }

  if (err?.name === 'GroqModelUnavailableError' || code === 'AI_MODEL_UNAVAILABLE') {
    return res.status(502).json({
      success: false,
      code: 'AI_MODEL_UNAVAILABLE',
      retryable: false,
      backupAlreadyAttempted: Boolean(err?.backupAlreadyAttempted ?? true),
      error: sanitizeErrorMessage(err, 'Configured AI model is unavailable.'),
      ...extra,
    });
  }

  if (err?.name === 'GroqAuthError' || code === 'AI_PROVIDER_AUTH_FAILED') {
    return res.status(502).json({
      success: false,
      code: 'AI_PROVIDER_AUTH_FAILED',
      retryable: false,
      error: sanitizeErrorMessage(err, 'AI provider authentication failed. Please check configured server API keys.'),
      ...extra,
    });
  }

  if (err?.name === 'AIUnavailableError' || code === 'AI_BOTH_PROVIDERS_UNAVAILABLE') {
    const retryAfter =
      typeof err?.retryAfterSeconds === 'number' && err.retryAfterSeconds > 0
        ? Math.min(Math.round(err.retryAfterSeconds), 86400)
        : undefined;
    if (retryAfter) {
      res.setHeader('Retry-After', String(retryAfter));
    }
    return res.status(status).json({
      success: false,
      code: 'AI_BOTH_PROVIDERS_UNAVAILABLE',
      retryable: Boolean(err?.retryable ?? false),
      backupAlreadyAttempted: true,
      ...(retryAfter ? { providerRetryAfterSeconds: retryAfter } : {}),
      ...(err?.primaryProvider || err?.backupProvider
        ? {
            providerFailure: {
              primaryProvider: err.primaryProvider,
              primaryCategory: err.primaryCategory,
              primaryCode: err.primaryCode,
              primaryMessage: err.primaryError,
              backupProvider: err.backupProvider,
              backupCategory: err.backupCategory,
              backupCode: err.backupCode,
              backupMessage: err.backupError,
              failoverAttempts: err.failoverAttempts ?? 1,
              retryAfterSeconds: retryAfter,
              bothProvidersUnavailable: true,
            },
          }
        : {}),
      error: sanitizeErrorMessage(err, 'All configured AI providers are currently unavailable. Existing course content was preserved.'),
      ...extra,
    });
  }

  if (status === 504 || err?.name === 'GroqTimeoutError' || code === 'AI_SERVER_TIMEOUT') {
    return res.status(504).json({
      success: false,
      code: 'AI_SERVER_TIMEOUT',
      retryable: true,
      backupAlreadyAttempted: Boolean(err?.backupAlreadyAttempted ?? true),
      error: sanitizeErrorMessage(err, 'AI evaluation timed out before completion.'),
      ...extra,
    });
  }

  if (code === 'AI_BILLING_LIMIT_REACHED') {
    return res.status(429).json({
      success: false,
      code: 'AI_BILLING_LIMIT_REACHED',
      retryable: false,
      backupAlreadyAttempted: Boolean(err?.backupAlreadyAttempted ?? true),
      error: sanitizeErrorMessage(
        err,
        'AI provider billing or credit limit has been reached. Existing course content was preserved.'
      ),
      ...extra,
    });
  }

  const retryAfterRaw = Number(err?.retryAfterSeconds);
  if (
    status === 429 ||
    err?.name === 'GroqRateLimitError' ||
    code === 'AI_PROVIDER_RATE_LIMIT' ||
    code === 'AI_DAILY_QUOTA_EXHAUSTED'
  ) {
    const isDailyQuota = code === 'AI_DAILY_QUOTA_EXHAUSTED';
    const hasVerifiedRetryAfter = Number.isFinite(retryAfterRaw) && retryAfterRaw > 0;
    const providerRetryAfterSeconds = hasVerifiedRetryAfter
      ? Math.min(Math.max(Math.round(retryAfterRaw), 2), 86400)
      : undefined;
    if (providerRetryAfterSeconds) {
      res.setHeader('Retry-After', String(providerRetryAfterSeconds));
    }
    return res.status(429).json({
      success: false,
      code: isDailyQuota ? 'AI_DAILY_QUOTA_EXHAUSTED' : 'AI_PROVIDER_RATE_LIMIT',
      retryable: !isDailyQuota,
      ...(providerRetryAfterSeconds ? { providerRetryAfterSeconds } : {}),
      backupAlreadyAttempted: Boolean(err?.backupAlreadyAttempted ?? isDailyQuota),
      error: sanitizeErrorMessage(err, fallbackMessage),
      ...extra,
    });
  }

  return res.status(status).json({
    success: false,
    ...(code ? { code } : {}),
    retryable: Boolean(err?.retryable ?? (status >= 500 || status === 429)),
    backupAlreadyAttempted: Boolean(err?.backupAlreadyAttempted),
    error: sanitizeErrorMessage(err, fallbackMessage),
    ...extra,
  });
}

function validateUploadPayload(body: any): { error?: string } {
  const { fileName, base64Data, rawText } = body || {};
  if (fileName && typeof fileName !== 'string') {
    return { error: 'Invalid request: fileName must be a string.' };
  }
  if (base64Data !== undefined) {
    if (typeof base64Data !== 'string') {
      return { error: 'Invalid request: base64Data must be a base64 string.' };
    }
    if (fileName) {
      const lower = String(fileName).toLowerCase();
      const dotIdx = lower.lastIndexOf('.');
      const ext = dotIdx >= 0 ? lower.slice(dotIdx) : '';
      if (ext && !ALLOWED_UPLOAD_EXTENSIONS.includes(ext)) {
        return {
          error: `Unsupported file type (${ext}). Allowed formats: ${ALLOWED_UPLOAD_EXTENSIONS.join(', ')}.`,
        };
      }
    }
    const compact = base64Data.replace(/\s+/g, '');
    if (compact.length > 6_200_000) {
      return { error: 'Uploaded file exceeds the 4.5 MB limit.' };
    }
    if (compact.length > 0 && !/^[A-Za-z0-9+/=]+$/.test(compact)) {
      return { error: 'Invalid request: base64Data contains invalid characters.' };
    }
  }
  if (rawText !== undefined && typeof rawText === 'string' && rawText.length > 250_000) {
    return { error: 'Invalid request: Pasted text exceeds 250,000 character limit.' };
  }
  return {};
}

export interface RateLimitConsumeResult {
  allowed: boolean;
  count: number;
  retryAfterSeconds: number;
}

export interface RateLimitStore {
  consume(key: string, maxRequests: number, windowMs: number): Promise<RateLimitConsumeResult>;
}

export function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production';
}

export class RateLimitStoreUnavailableError extends Error {
  constructor(
    message = 'Distributed rate limit store unavailable.',
    public readonly storeName: string = 'shared_store'
  ) {
    super(message);
    this.name = 'RateLimitStoreUnavailableError';
  }
}

function logRateLimitFailure(details: {
  store: string;
  reason: string;
  statusCode?: number;
  errorCode?: string;
}): void {
  console.error(
    JSON.stringify({
      level: 'error',
      component: 'rate_limiter',
      timestamp: new Date().toISOString(),
      store: details.store,
      reason: details.reason,
      ...(typeof details.statusCode === 'number' ? { statusCode: details.statusCode } : {}),
      ...(details.errorCode ? { errorCode: details.errorCode } : {}),
    })
  );
}

export class MemoryRateLimitStore implements RateLimitStore {
  private buckets = new Map<string, number[]>();

  async consume(
    key: string,
    maxRequests: number,
    windowMs: number
  ): Promise<RateLimitConsumeResult> {
    const now = Date.now();
    const cutoff = now - windowMs;
    const timestamps = (this.buckets.get(key) || []).filter(t => t > cutoff);

    if (timestamps.length >= maxRequests) {
      const oldest = timestamps[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return { allowed: false, count: timestamps.length, retryAfterSeconds };
    }

    timestamps.push(now);
    this.buckets.set(key, timestamps);
    if (this.buckets.size > 1000) {
      for (const [k, list] of this.buckets.entries()) {
        if (list.every(t => t <= cutoff)) this.buckets.delete(k);
      }
    }
    return {
      allowed: true,
      count: timestamps.length,
      retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
    };
  }
}

export interface SharedRateLimitStoreOptions {
  failClosed?: boolean;
  fallback?: RateLimitStore;
  getAdminClient?: () => {
    rpc: (
      fn: string,
      params?: Record<string, unknown>
    ) => PromiseLike<{ data: any; error: { code?: string; message?: string } | null }>;
  };
}

function normalizeStoreOptions(
  arg?: RateLimitStore | SharedRateLimitStoreOptions
): {
  failClosed: boolean;
  fallback?: RateLimitStore;
  getAdminClient?: SharedRateLimitStoreOptions['getAdminClient'];
} {
  if (!arg) {
    return { failClosed: isProductionRuntime() };
  }
  if (typeof (arg as RateLimitStore).consume === 'function') {
    return {
      failClosed: isProductionRuntime(),
      fallback: arg as RateLimitStore,
    };
  }
  const opts = arg as SharedRateLimitStoreOptions;
  return {
    failClosed: opts.failClosed ?? isProductionRuntime(),
    fallback: opts.fallback,
    getAdminClient: opts.getAdminClient,
  };
}

export class SupabaseRateLimitStore implements RateLimitStore {
  private warnedFallback = false;
  private rpcUnavailableUntil = 0;
  private readonly failClosed: boolean;
  private readonly fallback: RateLimitStore;
  private readonly getAdminClient: NonNullable<SharedRateLimitStoreOptions['getAdminClient']>;

  constructor(storeOptions?: RateLimitStore | SharedRateLimitStoreOptions) {
    const normalized = normalizeStoreOptions(storeOptions);
    this.failClosed = normalized.failClosed;
    this.fallback = normalized.fallback || new MemoryRateLimitStore();
    this.getAdminClient = normalized.getAdminClient || (() => getSupabaseAdminClient());
  }

  private async handleStoreError(
    reason: string,
    key: string,
    maxRequests: number,
    windowMs: number,
    errorCode?: string
  ): Promise<RateLimitConsumeResult> {
    if (this.failClosed) {
      logRateLimitFailure({ store: 'supabase_rpc', reason, errorCode });
      throw new RateLimitStoreUnavailableError(
        'Distributed rate limit store unavailable.',
        'supabase_rpc'
      );
    }
    if (errorCode === 'PGRST202') {
      // Migration 004_rate_limits.sql not yet applied or schema cache pending: avoid hitting RPC on every dev request
      this.rpcUnavailableUntil = Date.now() + 5 * 60_000;
    }
    if (!this.warnedFallback) {
      this.warnedFallback = true;
      const hint =
        errorCode === 'PGRST202'
          ? 'Apply supabase/migrations/004_rate_limits.sql to enable distributed Supabase rate limiting.'
          : `errorCode=${errorCode || reason}`;
      console.warn(
        `Supabase consume_rate_limit RPC unavailable in non-production (${hint}); falling back to local memory store.`
      );
    }
    return this.fallback.consume(key, maxRequests, windowMs);
  }

  async consume(
    key: string,
    maxRequests: number,
    windowMs: number
  ): Promise<RateLimitConsumeResult> {
    if (!this.failClosed && Date.now() < this.rpcUnavailableUntil) {
      return this.fallback.consume(key, maxRequests, windowMs);
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const admin = this.getAdminClient();
        const { data, error } = await admin.rpc('consume_rate_limit', {
          p_key: key,
          p_max_requests: Math.max(1, Math.round(maxRequests)),
          p_window_ms: Math.max(1000, Math.round(windowMs)),
        });
        if (error) {
          // Do not retry schema-missing errors (PGRST202); fail over/closed immediately
          if (attempt === 0 && error.code !== 'PGRST202' && /timeout|502|503|504|temporarily|connection/i.test(String(error.message || ''))) {
            await new Promise(resolve => setTimeout(resolve, 150));
            continue;
          }
          return this.handleStoreError('rpc_error', key, maxRequests, windowMs, error.code || 'rpc_error');
        }
        this.rpcUnavailableUntil = 0;
        const row = Array.isArray(data) ? data[0] : data;
        if (!row) {
          return this.handleStoreError('empty_rpc_result', key, maxRequests, windowMs);
        }
        return {
          allowed: Boolean(row.allowed),
          count: Number(row.current_count || 1),
          retryAfterSeconds: Math.max(1, Number(row.retry_after_seconds || 1)),
        };
      } catch {
        if (attempt === 0) {
          await new Promise(resolve => setTimeout(resolve, 150));
          continue;
        }
        return this.handleStoreError('runtime_error', key, maxRequests, windowMs);
      }
    }

    return this.handleStoreError('runtime_error', key, maxRequests, windowMs);
  }
}

export function validateRateLimitConfiguration(options?: {
  injectedStore?: RateLimitStore;
}): { mode: 'supabase' | 'memory' | 'custom'; production: boolean } {
  const production = isProductionRuntime();
  const explicitMode = String(process.env.RATE_LIMIT_STORE || '').trim().toLowerCase();

  if (production && explicitMode === 'memory') {
    logRateLimitFailure({
      store: 'startup',
      reason: 'memory_store_explicitly_rejected_in_production',
    });
    throw new Error('MemoryRateLimitStore is not permitted in production.');
  }

  if (options?.injectedStore) {
    if (production && options.injectedStore instanceof MemoryRateLimitStore) {
      logRateLimitFailure({
        store: 'startup',
        reason: 'memory_store_rejected_in_production',
      });
      throw new Error('MemoryRateLimitStore is not permitted in production.');
    }
    return { mode: 'custom', production };
  }

  if (isSupabaseServerConfigured()) {
    return { mode: 'supabase', production };
  }

  if (production) {
    logRateLimitFailure({ store: 'startup', reason: 'supabase_rate_limit_store_not_configured' });
    throw new Error(
      'Production rate limiting requires Supabase PostgreSQL: configure SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY, and apply supabase/migrations/004_rate_limits.sql.'
    );
  }

  return { mode: 'memory', production };
}

export function resolveDefaultRateLimitStore(): RateLimitStore {
  const config = validateRateLimitConfiguration();
  const failClosed = config.production;

  if (config.mode === 'supabase') {
    return new SupabaseRateLimitStore({ failClosed });
  }
  return new MemoryRateLimitStore();
}

function normalizeClientIp(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return 'local';
  return trimmed.replace(/^::ffff:/i, '');
}

export function resolveTrustedClientIp(req: express.Request): string {
  const trustProxy =
    Boolean(typeof req.app?.get === 'function' && req.app.get('trust proxy')) ||
    process.env.VERCEL === '1';

  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    const firstFwd = Array.isArray(fwd)
      ? fwd[0]
      : String(fwd || '')
          .split(',')[0]
          .trim();
    if (firstFwd) {
      return normalizeClientIp(firstFwd);
    }
  }

  return normalizeClientIp(req.ip || req.socket?.remoteAddress || 'local');
}

export function buildRateLimitKey(req: express.Request): string {
  const clientIp = resolveTrustedClientIp(req);
  const reqPath = String(req.path || req.originalUrl || '');
  const authReq = req as AuthenticatedRequest;

  if (reqPath.startsWith('/auth/') || reqPath.startsWith('/v2/auth/')) {
    return `v2:auth:ip:${clientIp}`;
  }

  // Only trust server-verified identity for tenant/user rate-limit buckets.
  // Unverified Authorization headers must NEVER carve out separate bypass buckets.
  if (authReq.tenantAuth) {
    return `v2:tenant:${authReq.tenantAuth.companyId.toLowerCase()}:user:${authReq.tenantAuth.userId}`;
  }
  if (authReq.userSession) {
    return `v2:user:${authReq.userSession.userId}`;
  }

  return `v2:ip:${clientIp}`;
}

async function enforceRateLimitBucket(
  store: RateLimitStore,
  key: string,
  maxRequests: number,
  windowMs: number,
  res: express.Response
): Promise<'allowed' | 'blocked' | 'unavailable'> {
  try {
    const result = await store.consume(key, maxRequests, windowMs);
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      res.status(429).json({
        success: false,
        code: 'APP_RATE_LIMIT',
        error: `Too many requests (${maxRequests}/min limit). Please wait ${result.retryAfterSeconds}s and retry.`,
        retryAfterSeconds: result.retryAfterSeconds,
      });
      return 'blocked';
    }
    return 'allowed';
  } catch (err) {
    const storeName =
      err instanceof RateLimitStoreUnavailableError ? err.storeName : 'rate_limit_store';
    logRateLimitFailure({
      store: storeName,
      reason: 'rate_limit_enforcement_unavailable',
      statusCode: 503,
    });
    if (isProductionRuntime() || err instanceof RateLimitStoreUnavailableError) {
      res.status(503).json({
        success: false,
        code: 'RATE_LIMIT_UNAVAILABLE',
        error:
          'Service temporarily unavailable while verifying request rate limits. Please retry shortly.',
      });
      return 'unavailable';
    }
    return 'allowed';
  }
}

export function resolveConfiguredRateLimitMax(explicitMax?: number): number {
  const envMax = Number(
    process.env.RATE_LIMIT_MAX_PER_MIN || process.env.RATE_LIMIT_MAX_PER_LIMIT
  );
  return (
    explicitMax ||
    Math.max(5, Number.isFinite(envMax) && envMax > 0 ? Math.round(envMax) : 60)
  );
}

export function createRateLimiter(options?: {
  maxRequests?: number;
  windowMs?: number;
  store?: RateLimitStore;
}) {
  validateRateLimitConfiguration({ injectedStore: options?.store });
  const maxRequests = resolveConfiguredRateLimitMax(options?.maxRequests);
  const windowMs = options?.windowMs || 60_000;
  const store = options?.store || resolveDefaultRateLimitStore();
  if (isProductionRuntime() && store instanceof MemoryRateLimitStore) {
    throw new Error('MemoryRateLimitStore is not permitted in production.');
  }

  return async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const key = buildRateLimitKey(req);
    const hasBearerHeader = String(req.headers.authorization || '').trim().toLowerCase().startsWith('bearer ');
    const isAuthPath = key.startsWith('v2:auth:ip:');

    // Pre-auth IP ceiling allows corporate NAT sharing for Bearer-authenticated requests
    // (exact per-user/per-tenant limits are enforced post-auth via verified session identity).
    const preAuthLimit =
      !isAuthPath && hasBearerHeader ? Math.max(maxRequests * 5, maxRequests + 20) : maxRequests;
    const preAuthKey = !isAuthPath && hasBearerHeader ? `v2:nat:${key}` : key;

    const status = await enforceRateLimitBucket(store, preAuthKey, preAuthLimit, windowMs, res);
    if (status === 'allowed') {
      return next();
    }
    return;
  };
}

export function createPostAuthRateLimiter(options?: {
  maxRequests?: number;
  windowMs?: number;
  store?: RateLimitStore;
}) {
  const maxRequests = resolveConfiguredRateLimitMax(options?.maxRequests);
  const windowMs = options?.windowMs || 60_000;
  const store = options?.store || resolveDefaultRateLimitStore();

  return async (req: AuthenticatedRequest, res: express.Response, next: express.NextFunction) => {
    if (!req.tenantAuth && !req.userSession) {
      return next();
    }
    const key = buildRateLimitKey(req);
    const status = await enforceRateLimitBucket(store, key, maxRequests, windowMs, res);
    if (status === 'allowed') {
      return next();
    }
    return;
  };
}

export function createAiConcurrencyLimiter(options?: {
  maxPerUser?: number;
  maxPerCompany?: number;
  leaseMs?: number;
  manager?: AiConcurrencyManager;
  now?: () => number;
  routeDeadlineMs?: number;
}) {
  const manager =
    options?.manager ||
    new AiConcurrencyManager({
      maxPerUser: options?.maxPerUser,
      maxPerCompany: options?.maxPerCompany,
      leaseMs: options?.leaseMs,
      now: options?.now,
    });

  return (req: AiAuthenticatedRequest, res: express.Response, next: express.NextFunction) => {
    const requestId = generateAiRequestId();
    const startedAt = Date.now();
    req.aiRequestId = requestId;
    req.aiRequestStartedAt = startedAt;
    if (typeof options?.routeDeadlineMs === 'number' && options.routeDeadlineMs > 0) {
      req.aiRouteDeadlineMs = options.routeDeadlineMs;
    }
    req.aiAbortController = new AbortController();
    res.setHeader('X-AI-Request-Id', requestId);

    const auth = req.tenantAuth;
    if (!auth) {
      return next();
    }

    const endpoint = String(req.path || req.originalUrl || '/v2/ai');
    const operation = endpoint.replace(/^\/v2\//, '').replace(/\//g, '.');

    // For Stage 6 QA & remediation, detect duplicate in-flight work for the same course BEFORE consuming a second user slot
    if (
      (endpoint === '/v2/qa/evaluate' || endpoint === '/v2/qa/remediate') &&
      req.body?.project &&
      typeof req.body.project === 'object'
    ) {
      const courseId = String(req.body.project.id || 'default');
      const lockKey =
        endpoint === '/v2/qa/remediate'
          ? `remediate:${auth.companyId}:${auth.userId}:${courseId}`
          : `${auth.companyId}:${auth.userId}:${courseId}`;
      if (manager.hasActiveQaLock(lockKey)) {
        res.setHeader('Retry-After', '5');
        return res.status(429).json({
          success: false,
          code: 'AI_CONCURRENCY_LIMIT',
          scope: endpoint === '/v2/qa/remediate' ? 'qa_remediate_duplicate' : 'qa_duplicate',
          requestId,
          retryAfterSeconds: 5,
          error:
            endpoint === '/v2/qa/remediate'
              ? 'A Quality Assurance remediation is already running for this course. Please wait for it to finish.'
              : 'A Quality Assurance evaluation is already in progress for this course. Please wait for it to finish.',
        });
      }
    }

    const acquired = manager.acquireSlot({
      requestId,
      companyId: auth.companyId,
      userId: auth.userId,
      endpoint,
      operation,
    });

    if (!acquired.allowed) {
      res.setHeader('Retry-After', '5');
      if (acquired.scope === 'user') {
        return res.status(429).json({
          success: false,
          code: 'AI_CONCURRENCY_LIMIT',
          scope: 'user',
          requestId,
          activeCount: acquired.userActiveCount,
          limit: acquired.limit,
          retryAfterSeconds: 5,
          error: `Too many concurrent AI requests for your user account (limit: ${acquired.limit}). Please wait for an active generation to finish and retry.`,
        });
      }
      return res.status(429).json({
        success: false,
        code: 'AI_CONCURRENCY_LIMIT',
        scope: 'company',
        requestId,
        activeCount: acquired.companyActiveCount,
        limit: acquired.limit,
        retryAfterSeconds: 5,
        error: `Your workspace has reached the concurrent AI generation limit (${acquired.limit} active jobs). Please retry in a few seconds.`,
      });
    }

    const release = acquired.release!;
    req.aiReleaseLock = release;

    res.once('finish', () => {
      release('response_finish');
    });
    res.once('close', () => {
      if (!res.writableEnded) {
        recordAiDiagnosticEvent({
          requestId,
          companyId: auth.companyId,
          userId: auth.userId,
          event: 'client_cancelled',
          endpoint,
          operation,
          startedAt: new Date(startedAt).toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: Math.max(0, Date.now() - startedAt),
          reason: 'Client closed connection before response completed',
        });
        req.aiAbortController?.abort(new Error('Client disconnected or cancelled request.'));
      }
      release('client_close');
    });

    return next();
  };
}

const DEFAULT_AI_ROUTE_DEADLINE_MS = 50_000;

async function runWithAiTelemetry<T>(
  req: AiAuthenticatedRequest,
  operation: string,
  fn: () => Promise<T>,
  options?: { deadlineMs?: number }
): Promise<T> {
  const auth = req.tenantAuth;
  const preferBackupModel = Boolean(req.body?.useBackupModel);
  const rawRoutingMode = req.body?.routingMode;
  const routingMode =
    rawRoutingMode === 'manual' || rawRoutingMode === 'smart' ? rawRoutingMode : undefined;
  const requestId = req.aiRequestId || generateAiRequestId();
  const endpoint = String(req.path || req.originalUrl || '');
  const startedAt = req.aiRequestStartedAt || Date.now();
  const controller = req.aiAbortController || new AbortController();
  const deadlineMs =
    typeof options?.deadlineMs === 'number' && options.deadlineMs > 0
      ? options.deadlineMs
      : typeof req.aiRouteDeadlineMs === 'number' && req.aiRouteDeadlineMs > 0
      ? req.aiRouteDeadlineMs
      : DEFAULT_AI_ROUTE_DEADLINE_MS;

  let deadlineHandle: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;

  const executeBody = () =>
    aiUsageContextStorage.run(
      {
        companyId: auth?.companyId || '',
        userId: auth?.userId,
        operation,
        requestId,
        endpoint,
        abortSignal: controller.signal,
        preferBackupModel,
        ...(routingMode ? { routingMode } : {}),
      },
      async () => {
        const timeoutPromise = new Promise<never>((_, reject) => {
          deadlineHandle = setTimeout(() => {
            timedOut = true;
            const elapsedMs = Date.now() - startedAt;
            recordAiDiagnosticEvent({
              requestId,
              companyId: auth?.companyId || 'local',
              userId: auth?.userId,
              event: 'timeout',
              endpoint,
              operation,
              startedAt: new Date(startedAt).toISOString(),
              completedAt: new Date().toISOString(),
              durationMs: elapsedMs,
              code: 'AI_SERVER_TIMEOUT',
              reason: `Route execution budget (${Math.round(deadlineMs / 1000)}s) reached before Vercel gateway limit`,
            });
            const err: any = new Error(
              `AI request reached the server execution budget (${Math.round(deadlineMs / 1000)}s). Existing course content was preserved — you can safely retry.`
            );
            err.status = 504;
            err.code = 'AI_SERVER_TIMEOUT';
            err.retryable = true;
            err.backupAlreadyAttempted = true;
            controller.abort(err);
            reject(err);
          }, deadlineMs);
        });

        try {
          const result = await Promise.race([fn(), timeoutPromise]);
          recordAiDiagnosticEvent({
            requestId,
            companyId: auth?.companyId || 'local',
            userId: auth?.userId,
            event: 'request_completed',
            endpoint,
            operation,
            startedAt: new Date(startedAt).toISOString(),
            completedAt: new Date().toISOString(),
            durationMs: Math.max(0, Date.now() - startedAt),
          });
          return result;
        } catch (err: any) {
          if (!timedOut) {
            recordAiDiagnosticEvent({
              requestId,
              companyId: auth?.companyId || 'local',
              userId: auth?.userId,
              event: 'request_failed',
              endpoint,
              operation,
              startedAt: new Date(startedAt).toISOString(),
              completedAt: new Date().toISOString(),
              durationMs: Math.max(0, Date.now() - startedAt),
              code: String(err?.code || resolveErrorStatus(err)),
              reason: sanitizeErrorMessage(err, 'AI request failed.'),
            });
          }
          throw err;
        } finally {
          if (deadlineHandle) clearTimeout(deadlineHandle);
          req.aiReleaseLock?.(timedOut ? 'timeout' : 'handler_finally');
        }
      }
    );

  return executeBody();
}

export function createApiRouter(options?: {
  rateLimitMaxPerMin?: number;
  rateLimitStore?: RateLimitStore;
  tenantDeps?: TenantRouterDependencies;
  aiConcurrency?: {
    maxPerUser?: number;
    maxPerCompany?: number;
    leaseMs?: number;
    manager?: AiConcurrencyManager;
    now?: () => number;
  };
  qaRouteDeadlineMs?: number;
  aiRouteDeadlineMs?: number;
  aiJobQueue?: AiJobQueueService;
}): express.Router {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get('/health', (_req, res) => {
    const keys = checkKeysConfigured();
    res.json({
      status: 'ok',
      service: 'eStudy Master Course Builder V2',
      version: '2.0',
      hasGroqKey: keys.groq,
      hasIndependentBackup: keys.hasIndependentBackup,
      supabaseConfigured: options?.tenantDeps?.isConfiguredFn
        ? options.tenantDeps.isConfiguredFn()
        : isSupabaseServerConfigured(),
      providers: [
        'groq',
        ...(keys.gemini ? ['gemini'] : []),
        ...(keys.openai ? ['openai'] : []),
      ],
    });
  });

  const routerCacheScope = `rtr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  router.get('/ai/models', (_req, res) => {
    const keys = checkKeysConfigured();
    let primaryModel: string;
    let secondaryModel: string;
    let geminiModel: string;
    try {
      primaryModel = getDefaultModelForProvider('groq');
      secondaryModel = getBackupModelForProvider('groq');
    } catch {
      primaryModel = PRIMARY_GROQ_MODEL;
      secondaryModel = SECONDARY_GROQ_MODEL;
    }
    try {
      geminiModel = resolveGeminiModel();
    } catch {
      geminiModel = GEMINI_DEFAULT_MODEL;
    }
    const thirdCfg = getThirdProviderConfig();
    const geminiConfigured = Boolean(keys.gemini);
    const models = [
      ...(geminiConfigured ? getRegisteredModels('gemini') : []),
      ...getRegisteredModels('groq'),
    ];
    res.json({
      providers: [
        ...(geminiConfigured
          ? [{ id: 'gemini', name: 'Google Gemini Flash (Primary)', isConfigured: true, keyCount: 1 }]
          : []),
        { id: 'groq', name: 'Groq Cloud (Secondary & Lightweight)', isConfigured: keys.groq, keyCount: keys.groqKeyCount },
        ...(keys.openai
          ? [{ id: 'openai', name: `${thirdCfg.displayName} (Optional Fallback)`, isConfigured: true, keyCount: 1 }]
          : []),
      ],
      models,
      keysConfigured: keys,
      defaultProvider: geminiConfigured ? 'gemini' : 'groq',
      recommendedLongFormProvider: geminiConfigured ? 'gemini' : 'groq',
      recommendedLongFormModel: geminiConfigured ? geminiModel : primaryModel,
      geminiModel,
      primaryModel,
      secondaryModel,
      backupModel: secondaryModel,
    });
  });

  validateRateLimitConfiguration({ injectedStore: options?.rateLimitStore });
  const sharedRateLimitStore = options?.rateLimitStore || resolveDefaultRateLimitStore();

  router.use(
    '/v2',
    createRateLimiter({
      maxRequests: options?.rateLimitMaxPerMin,
      store: sharedRateLimitStore,
    })
  );

  const postAuthRateLimit = createPostAuthRateLimiter({
    maxRequests: options?.rateLimitMaxPerMin,
    store: sharedRateLimitStore,
  });

  // Attach multi-tenant onboarding, workspace, RBAC, storage, and persistence routes
  attachTenantRoutes(router, {
    ...options?.tenantDeps,
    postAuthRateLimit,
  });

  const baseTenantAuth = createTenantAuthMiddleware(options?.tenantDeps?.authVerifier);
  const requireTenantAuth: express.RequestHandler = (req, res, next) => {
    baseTenantAuth(req, res, (err?: any) => {
      if (err) return next(err);
      return postAuthRateLimit(req as AuthenticatedRequest, res, next);
    });
  };
  const requireEditorRole = requireCompanyRole(['company_admin', 'author', 'reviewer']);
  const requireAuthorOrAdminRole = requireCompanyRole(['company_admin', 'author']);
  const concurrencyManager =
    options?.aiConcurrency?.manager ||
    new AiConcurrencyManager({
      maxPerUser: options?.aiConcurrency?.maxPerUser,
      maxPerCompany: options?.aiConcurrency?.maxPerCompany,
      leaseMs: options?.aiConcurrency?.leaseMs,
      now: options?.aiConcurrency?.now,
    });
  const requireAiConcurrencySlot = createAiConcurrencyLimiter({
    manager: concurrencyManager,
    routeDeadlineMs: options?.aiRouteDeadlineMs,
  });
  const aiJobQueue = options?.aiJobQueue || new AiJobQueueService();

  router.get('/v2/ai/execution-mode', requireTenantAuth, (_req, res) => {
    try {
      return res.json({ success: true, executionMode: getAiExecutionMode() });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        code: err?.code || 'AI_EXECUTION_MODE_INVALID',
        error: sanitizeErrorMessage(err, 'AI execution mode is misconfigured.'),
      });
    }
  });

  router.post(
    '/v2/ai/jobs',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AiAuthenticatedRequest, res) => {
      try {
        if (getAiExecutionMode() !== 'n8n') {
          return res.status(409).json({
            success: false,
            code: 'AI_JOB_QUEUE_DISABLED',
            error: 'Asynchronous AI jobs are disabled while AI_EXECUTION_MODE is legacy.',
          });
        }

        const body = req.body || {};
        const operation = String(body.operation || '') as N8nQueueOperation;
        if (operation !== 'brief.analyse' && operation !== 'copilot.chat') {
          return res.status(400).json({
            success: false,
            code: 'AI_JOB_OPERATION_NOT_ALLOWED',
            error: 'This AI operation is not enabled for asynchronous processing.',
          });
        }
        const input = body.input && typeof body.input === 'object' ? body.input : null;
        if (!input) {
          return res.status(400).json({
            success: false,
            code: 'AI_JOB_INVALID_REQUEST',
            error: 'Missing AI task input.',
          });
        }
        if (
          input.provider !== undefined &&
          input.provider !== 'groq' &&
          input.provider !== 'gemini'
        ) {
          return res.status(400).json({
            success: false,
            code: 'AI_JOB_PROVIDER_NOT_SUPPORTED',
            error: 'The n8n worker supports Groq and Gemini jobs only.',
          });
        }
        if (input.model !== undefined && (typeof input.model !== 'string' || input.model.length > 200)) {
          return res.status(400).json({
            success: false,
            code: 'AI_JOB_INVALID_MODEL',
            error: 'Invalid AI model selection.',
          });
        }

        if (operation === 'brief.analyse' && (!input.brief || typeof input.brief !== 'object')) {
          return res.status(400).json({
            success: false,
            code: 'AI_JOB_INVALID_REQUEST',
            error: 'Missing course brief.',
          });
        }
        if (
          operation === 'copilot.chat' &&
          (!input.project ||
            typeof input.project !== 'object' ||
            !String(input.userMessage || '').trim() ||
            String(input.userMessage).length > 8000)
        ) {
          return res.status(400).json({
            success: false,
            code: 'AI_JOB_INVALID_REQUEST',
            error: 'Missing project or valid user message.',
          });
        }

        const courseParam = String(
          body.courseId || (operation === 'copilot.chat' ? input.project?.id : '')
        ).trim();
        if (courseParam.length > 200) {
          return res.status(400).json({
            success: false,
            code: 'AI_JOB_INVALID_COURSE',
            error: 'Invalid course identifier.',
          });
        }
        if (
          input.project?.companyId &&
          String(input.project.companyId) !== String(req.tenantAuth?.companyId)
        ) {
          return res.status(404).json({
            success: false,
            code: 'AI_JOB_COURSE_NOT_FOUND',
            error: 'The requested course is not available in the active company.',
          });
        }

        const companyId = String(req.tenantAuth?.companyId || '');
        const userId = String(req.tenantAuth?.userId || '');
        const courseId = await aiJobQueue.resolveCourseId(companyId, courseParam || null);
        const activeStage = Number(input.project?.currentStage);
        const stage =
          operation === 'brief.analyse'
            ? 'Stage 1'
            : Number.isInteger(activeStage) && activeStage >= 1 && activeStage <= 7
            ? `Stage ${activeStage}`
            : 'Copilot';
        const headerKey = String(
          req.headers['x-idempotency-key'] || req.headers['idempotency-key'] || ''
        ).trim();
        if (!headerKey || headerKey.length > 200) {
          return res.status(400).json({
            success: false,
            code: 'AI_JOB_IDEMPOTENCY_KEY_REQUIRED',
            error: 'A valid X-Idempotency-Key header is required for queued AI submissions.',
          });
        }
        const idempotencyKey = headerKey;

        const outcome = await withAiJobCapture(
          {
            companyId,
            userId,
            courseId,
            stage,
            operation,
            idempotencyKey,
            requestFingerprint: createAiJobRequestFingerprint({
              operation,
              input,
              courseId,
            }),
            queue: aiJobQueue,
          },
          () =>
            runWithAiTelemetry(req, operation, async () => {
              try {
                let taskResult: unknown;
                if (operation === 'brief.analyse') {
                  taskResult = await analyseCourseBriefWithAI({
                    brief: input.brief,
                    sources: Array.isArray(input.sources) ? input.sources : [],
                    provider: input.provider,
                    model: input.model,
                  });
                } else {
                  taskResult = await processCopilotChatWithAI({
                    project: input.project,
                    messages: Array.isArray(input.messages) ? input.messages : [],
                    userMessage: String(input.userMessage).slice(0, 8000),
                    selectedTextContext: input.selectedTextContext,
                    activeModuleId: input.activeModuleId,
                    auditFindings: input.auditFindings,
                    provider: input.provider,
                    model: input.model,
                  });
                }
                return { kind: 'completed' as const, result: taskResult };
              } catch (err) {
                if (err instanceof AiJobQueuedError) {
                  return {
                    kind: 'queued' as const,
                    jobId: err.jobId,
                    status: err.status,
                  };
                }
                throw err;
              }
            })
        );

        if (outcome.kind === 'queued') {
          return res.status(202).json({
            success: true,
            jobId: outcome.jobId,
            status: outcome.status,
          });
        }
        return res.json({
          success: true,
          status: 'completed',
          executionMode: 'legacy_fallback',
          result: outcome.result,
        });
      } catch (err: any) {
        if (err instanceof AiJobQueueError) {
          return res.status(err.status).json({
            success: false,
            code: err.code,
            error: sanitizeErrorMessage(err),
          });
        }
        return sendAiError(res, err, 'Could not submit AI job.');
      }
    }
  );

  router.get(
    '/v2/ai/jobs/:jobId',
    requireTenantAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const jobId = String(req.params.jobId || '');
        if (!isValidUuid(jobId)) {
          return res.status(404).json({
            success: false,
            code: 'AI_JOB_NOT_FOUND',
            error: 'AI job not found.',
          });
        }
        const row = await aiJobQueue.findOwned({
          id: jobId,
          companyId: String(req.tenantAuth?.companyId || ''),
          userId: String(req.tenantAuth?.userId || ''),
        });
        if (!row) {
          return res.status(404).json({
            success: false,
            code: 'AI_JOB_NOT_FOUND',
            error: 'AI job not found.',
          });
        }
        if (!['queued', 'processing', 'completed', 'failed'].includes(row.status)) {
          return res.status(500).json({
            success: false,
            code: 'AI_JOB_STATUS_INVALID',
            error: 'The AI job has an unrecognized status.',
          });
        }

        if (row.status === 'failed') {
          if (aiJobQueue.markTelemetryRecorded(row.id)) {
            const failedProvider = row.provider || row.provider_override || 'n8n';
            const failedModel =
              row.model ||
              (failedProvider === 'gemini' ? row.gemini_model : row.groq_model) ||
              'unknown';
            recordAiCallFailure({
              companyId: row.company_id,
              provider: failedProvider,
              model: failedModel,
              operation: row.operation,
            });
          }
          return res.json({
            success: true,
            jobId: row.id,
            status: row.status,
            error: AiJobQueueService.safeErrorMessage(row.error_message),
            attempts: row.attempts,
            maxAttempts: row.max_attempts,
          });
        }
        if (row.status !== 'completed') {
          return res.json({ success: true, jobId: row.id, status: row.status });
        }
        if (!row.result_text) {
          return res.status(502).json({
            success: false,
            code: 'AI_JOB_RESULT_MISSING',
            error: 'The AI worker marked this job complete without returning a result.',
          });
        }

        let parsedResult: unknown;
        if (row.operation === 'brief.analyse') {
          parsedResult = extractAndParseJSON(row.result_text);
        } else if (row.operation === 'copilot.chat') {
          const stageNumber = Number(String(row.stage || '').match(/\d+/)?.[0]);
          parsedResult = parseCopilotChatResult(
            row.result_text,
            (stageNumber >= 1 && stageNumber <= 7 ? stageNumber : 1) as 1 | 2 | 3 | 4 | 5 | 6 | 7
          );
        } else {
          return res.status(500).json({
            success: false,
            code: 'AI_JOB_OPERATION_INVALID',
            error: 'The completed AI job uses an unsupported operation.',
          });
        }

        if (row.provider && row.model && aiJobQueue.markTelemetryRecorded(row.id)) {
          const usage = row.usage || {};
          const inputTokens = Number(usage.input_tokens ?? usage.inputTokens);
          const outputTokens = Number(usage.output_tokens ?? usage.outputTokens);
          recordAiCallSuccess({
            companyId: row.company_id,
            userId: row.user_id,
            provider: row.provider,
            model: row.model,
            operation: row.operation,
            inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
            outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
            tokenSource:
              Number.isFinite(inputTokens) || Number.isFinite(outputTokens)
                ? 'provider_reported'
                : 'estimated',
          });
          void recordAiUsage({
            companyId: row.company_id,
            userId: row.user_id,
            provider: row.provider,
            model: row.model,
            operation: row.operation,
            inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
            outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
          });
        }

        return res.json({
          success: true,
          jobId: row.id,
          status: row.status,
          result_text: row.result_text,
          result: parsedResult,
          provider: row.provider,
          model: row.model,
          usage: row.usage || {},
        });
      } catch (err: any) {
        if (err instanceof AiJobQueueError) {
          return res.status(err.status).json({
            success: false,
            code: err.code,
            error: sanitizeErrorMessage(err),
          });
        }
        if (String(err?.message || '').includes('JSON')) {
          return res.status(502).json({
            success: false,
            code: 'AI_JOB_RESULT_INVALID',
            error: 'The AI worker returned a result that could not be parsed.',
          });
        }
        return res.status(503).json({
          success: false,
          code: 'AI_JOB_STATUS_UNAVAILABLE',
          error: sanitizeErrorMessage(err, 'Could not retrieve AI job status.'),
        });
      }
    }
  );

  router.get('/v2/ai/provider-status', requireTenantAuth, async (req: AuthenticatedRequest, res) => {
    const activeConcurrency = concurrencyManager.getSnapshot(
      req.tenantAuth?.companyId,
      req.tenantAuth?.userId
    );
    const forceRefresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
    const orchestration = await aiRouter.getOrchestrationStatus(
      activeConcurrency.companyActive,
      forceRefresh
    );
    return res.json({
      success: true,
      orchestration,
      activeConcurrency,
    });
  });

  router.get('/v2/ai/usage-stats', requireTenantAuth, async (req: AuthenticatedRequest, res) => {
    const warnPct = Number(req.query?.warningPercent);
    const elevPct = Number(req.query?.elevatedPercent);
    const critPct = Number(req.query?.criticalPercent);
    const activeConcurrency = concurrencyManager.getSnapshot(
      req.tenantAuth?.companyId,
      req.tenantAuth?.userId
    );
    const providerOrchestration = await aiRouter.getOrchestrationStatus(
      activeConcurrency.companyActive,
      req.query?.refresh === '1' || req.query?.refresh === 'true'
    );
    const report = getAiUsageStats(req.tenantAuth?.companyId, {
      ...(Number.isFinite(warnPct) && warnPct > 0 ? { warningPercent: warnPct } : {}),
      ...(Number.isFinite(elevPct) && elevPct > 0 ? { elevatedPercent: elevPct } : {}),
      ...(Number.isFinite(critPct) && critPct > 0 ? { criticalPercent: critPct } : {}),
      activeConcurrency,
      providerOrchestration,
    });
    return res.json({ success: true, ...report });
  });

  // Tenant-authenticated AI authoring, QA, Copilot, Source analysis, and Template round-trip endpoints
  router.post(
    '/v2/sources/analyse',
    requireTenantAuth,
    requireAuthorOrAdminRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { fileName, mimeType, base64Data, rawText, existingSources, provider, model } = req.body || {};
        if (!fileName && !rawText && !base64Data) {
          return res.status(400).json({ success: false, error: 'Missing document file or text.' });
        }
        const uploadCheck = validateUploadPayload(req.body);
        if (uploadCheck.error) {
          return res.status(400).json({ success: false, error: uploadCheck.error });
        }
        const extractedText = extractUploadedDocumentText({
          fileName: fileName || 'document.txt',
          mimeType,
          base64Data,
          rawText,
        });
        if (!extractedText || extractedText.length < 20) {
          return res.status(400).json({
            success: false,
            error: 'Could not extract readable text from this file. Try pasting text or uploading a text-based PDF/DOCX.',
          });
        }
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'sources.analyse',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: { fileName, extractedText, existingSources, provider, model },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'sources.analyse', () =>
              analyseSourceDocumentWithAI({
                fileName: fileName || 'Source Document',
                extractedText,
                existingSources,
                provider,
                model,
              })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, extractedText, ...idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Source analysis failed.');
      }
    }
  );

  router.post(
    '/v2/improve/diagnose',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { fileName, mimeType, base64Data, rawText, provider, model } = req.body || {};
        const uploadCheck = validateUploadPayload(req.body);
        if (uploadCheck.error) {
          return res.status(400).json({ success: false, error: uploadCheck.error });
        }
        const extractedText = extractUploadedDocumentText({
          fileName: fileName || 'existing-course.txt',
          mimeType,
          base64Data,
          rawText,
        });
        if (!extractedText || extractedText.length < 30) {
          return res.status(400).json({
            success: false,
            error: 'Could not extract readable course content. Please upload a DOCX/PDF/TXT or paste the course text.',
          });
        }
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'improve.diagnose',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: { fileName, extractedText, provider, model },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'improve.diagnose', () =>
              diagnoseExistingCourseWithAI({
                fileName: fileName || 'Existing Course',
                extractedText,
                provider,
                model,
              })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, extractedText, ...idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Course diagnosis failed.');
      }
    }
  );

  router.post(
    '/v2/templates/extract',
    requireTenantAuth,
    requireAuthorOrAdminRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { fileName, mimeType, base64Data, rawText, provider, model } = req.body || {};
        const uploadCheck = validateUploadPayload(req.body);
        if (uploadCheck.error) {
          return res.status(400).json({ success: false, error: uploadCheck.error });
        }
        const extractedText = extractUploadedDocumentText({
          fileName: fileName || 'template.txt',
          mimeType,
          base64Data,
          rawText,
        });
        if (!extractedText || extractedText.length < 20) {
          return res.status(400).json({ success: false, error: 'Could not extract text from uploaded template.' });
        }
        const template = await runWithAiTelemetry(req, 'templates.extract', () =>
          extractTemplateFromDocumentWithAI({
            fileName: fileName || 'Uploaded Template',
            extractedText,
            provider,
            model,
          })
        );
        return res.json({ success: true, template });
      } catch (err: any) {
        return sendAiError(res, err, 'Template extraction failed.');
      }
    }
  );

  router.post(
    '/v2/templates/parse-filled',
    requireTenantAuth,
    requireAuthorOrAdminRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { fileName, mimeType, base64Data, rawText, template, provider, model } = req.body || {};
        if (!fileName && !rawText && !base64Data) {
          return res.status(400).json({ success: false, error: 'Missing filled template document or text.' });
        }
        const uploadCheck = validateUploadPayload(req.body);
        if (uploadCheck.error) {
          return res.status(400).json({ success: false, error: uploadCheck.error });
        }
        const extractedText = extractUploadedDocumentText({
          fileName: fileName || 'filled-template.docx',
          mimeType,
          base64Data,
          rawText,
        });
        if (!extractedText || extractedText.length < 15) {
          return res.status(400).json({
            success: false,
            error: 'Could not extract readable text from this Word document. Please verify it is a valid .docx, .pdf, or .txt file.',
          });
        }

        const deterministic = parseFilledTemplateTextDeterministically(extractedText, template);
        if (deterministic.populatedCount >= 2 || deterministic.suggestedModules.length > 0) {
          return res.json({
            success: true,
            extractedText,
            ...deterministic,
          });
        }

        const aiParsed = await runWithAiTelemetry(req, 'templates.parse_filled', () =>
          parseFilledCourseBriefWithAI({
            fileName: fileName || 'Filled Template',
            extractedText,
            template,
            provider,
            model,
          })
        );
        return res.json({
          success: true,
          extractedText,
          ...aiParsed,
          brief: { ...deterministic.brief, ...aiParsed.brief },
          templateFieldValues: {
            ...deterministic.templateFieldValues,
            ...aiParsed.templateFieldValues,
          },
          sources: aiParsed.sources.length > 0 ? aiParsed.sources : deterministic.sources,
          suggestedModules:
            aiParsed.suggestedModules.length > 0
              ? aiParsed.suggestedModules
              : deterministic.suggestedModules,
          outcomes:
            aiParsed.outcomes?.courseOutcomes?.length || aiParsed.outcomes?.moduleOutcomes?.length
              ? aiParsed.outcomes
              : deterministic.outcomes,
          assessments:
            aiParsed.assessments?.items?.length || aiParsed.assessments?.strategySummary
              ? aiParsed.assessments
              : deterministic.assessments,
          content: aiParsed.content?.modules?.length ? aiParsed.content : deterministic.content,
          matchedTemplateId: aiParsed.matchedTemplateId || deterministic.matchedTemplateId,
          matchedTemplateName: aiParsed.matchedTemplateName || deterministic.matchedTemplateName,
        });
      } catch (err: any) {
        return sendAiError(res, err, 'Could not parse filled template document.');
      }
    }
  );

  router.post(
    '/v2/templates/expand-stubs',
    requireTenantAuth,
    requireAuthorOrAdminRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { project, expansionQueue, provider, model } = req.body || {};
        if (!project || typeof project !== 'object' || !Array.isArray(expansionQueue)) {
          return res.status(400).json({
            success: false,
            error: 'Missing project payload or expansionQueue array.',
          });
        }
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'templates.expand_stubs',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: { expansionQueue, provider, model, projectId: project?.id, updatedAt: project?.updatedAt },
          req,
          shouldCache: r => r.expandedCount > 0,
          handler: () =>
            runWithAiTelemetry(req, 'templates.expand_stubs', () =>
              expandTemplateStubsWithAI({
                project,
                expansionQueue,
                provider,
                model,
              })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        const { lastError, ...publicResult } = idemp.result;
        if (expansionQueue.length > 0 && publicResult.expandedCount === 0 && lastError) {
          return sendAiError(
            res,
            lastError,
            publicResult.errors?.[0] || 'Could not expand imported template stubs.',
            {
              expandedCount: 0,
              remainingNeedsAuthoring: publicResult.remainingNeedsAuthoring,
              clearedLessonPlanIds: publicResult.clearedLessonPlanIds,
              errors: publicResult.errors,
            }
          );
        }
        return res.json({ success: true, ...publicResult });
      } catch (err: any) {
        return sendAiError(res, err, 'Could not expand imported template stubs.');
      }
    }
  );

  router.post(
    '/v2/brief/analyse',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { brief, sources, provider, model } = req.body || {};
        if (!brief || typeof brief !== 'object') {
          return res.status(400).json({ success: false, error: 'Missing course brief.' });
        }
        if (getAiExecutionMode() === 'n8n' && provider !== 'openai') {
          return res.status(409).json({
            success: false,
            code: 'AI_JOB_ENDPOINT_REQUIRED',
            error: 'This operation is queued in n8n mode. Submit it through /v2/ai/jobs.',
          });
        }
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'brief.analyse',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: { brief, sources: Array.isArray(sources) ? sources : [], provider, model },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'brief.analyse', () =>
              analyseCourseBriefWithAI({ brief, sources: Array.isArray(sources) ? sources : [], provider, model })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, analysis: idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Brief analysis failed.');
      }
    }
  );

  router.post(
    '/v2/curriculum/propose',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { brief, sources, desiredModuleCount, existingModules, provider, model } = req.body || {};
        if (!brief || typeof brief !== 'object') {
          return res.status(400).json({ success: false, error: 'Missing course brief.' });
        }
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'curriculum.propose',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: { brief, sources: Array.isArray(sources) ? sources : [], desiredModuleCount, existingModules, provider, model },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'curriculum.propose', () =>
              proposeCurriculumWithAI({
                brief,
                sources: Array.isArray(sources) ? sources : [],
                desiredModuleCount,
                existingModules,
                provider,
                model,
              })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, curriculum: idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Curriculum proposal failed.');
      }
    }
  );

  router.post(
    '/v2/curriculum/check-coverage',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { brief, sources, curriculum, provider, model } = req.body || {};
        if (!brief || !curriculum) return res.status(400).json({ success: false, error: 'Missing brief or curriculum.' });
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'curriculum.check_coverage',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: { brief, sources: Array.isArray(sources) ? sources : [], curriculum, provider, model },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'curriculum.check_coverage', () =>
              auditCurriculumCoverageWithAI({
                brief,
                sources: Array.isArray(sources) ? sources : [],
                curriculum,
                provider,
                model,
              })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, ...idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Coverage check failed.');
      }
    }
  );

  router.post(
    '/v2/outcomes/generate',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { brief, curriculum, provider, model } = req.body || {};
        if (!brief || !curriculum) return res.status(400).json({ success: false, error: 'Missing brief or curriculum.' });
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'outcomes.generate',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: { brief, curriculum, provider, model },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'outcomes.generate', () =>
              generateOutcomesWithAI({ brief, curriculum, provider, model })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, outcomes: idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Outcome generation failed.');
      }
    }
  );

  router.post(
    '/v2/assessments/design',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { brief, curriculum, outcomes, provider, model } = req.body || {};
        if (!brief || !curriculum || !outcomes) {
          return res.status(400).json({ success: false, error: 'Missing brief, curriculum, or outcomes.' });
        }
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'assessments.design',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: { brief, curriculum, outcomes, provider, model },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'assessments.design', () =>
              designAssessmentsWithAI({
                brief,
                curriculum,
                outcomes,
                provider,
                model,
                enforceStrategyContract: true,
              })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, ...idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Assessment design failed.');
      }
    }
  );

  router.post(
    '/v2/assessments/repair-item',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const {
          project,
          item: directItem,
          itemId,
          mappedOutcomes: directOutcomes,
          briefSummary: directBriefSummary,
          reason,
          otherQuestionStems: directOtherStems,
          provider,
          model,
          routingMode,
        } = req.body || {};

        const targetItem =
          directItem ||
          (project?.assessments?.items || []).find((it: any) => it.id === itemId);
        if (!targetItem || !targetItem.id) {
          return res.status(400).json({ success: false, error: 'Missing assessment item to repair.' });
        }

        const allOutcomes = Array.isArray(directOutcomes)
          ? directOutcomes
          : [
              ...(project?.outcomes?.courseOutcomes || []),
              ...(project?.outcomes?.moduleOutcomes || []),
            ].filter(
              (o: any) =>
                !Array.isArray(targetItem.outcomeIds) ||
                targetItem.outcomeIds.length === 0 ||
                targetItem.outcomeIds.includes(o.id)
            );

        const otherStems: string[] = Array.isArray(directOtherStems)
          ? directOtherStems
          : (project?.assessments?.items || [])
              .filter((it: any) => it.id !== targetItem.id)
              .map((it: any) => String(it.promptOrQuestion || it.title || '').trim())
              .filter(Boolean);

        // Step A: Try deterministic TypeScript repair FIRST (0 tokens)
        const deterministicRepaired = repairSingleAssessmentItemDeterministic(targetItem, allOutcomes);
        const isChoice =
          deterministicRepaired.type === 'mcq' || deterministicRepaired.type === 'multi_response';
        const keyMismatch = isChoice ? detectAnswerKeyContradiction(deterministicRepaired) : null;
        const duplicateHit = otherStems.some(
          s => computeStemSimilarity(s, deterministicRepaired.promptOrQuestion || deterministicRepaired.title) >= 0.78
        );
        const practicalIncomplete =
          !isChoice &&
          (String(deterministicRepaired.modelAnswer || '').trim().length < 8 ||
            String(deterministicRepaired.markingGuide || '').trim().length < 6 ||
            !Array.isArray(deterministicRepaired.rubric) ||
            deterministicRepaired.rubric.length === 0);

        const forceAi = /duplicate|contradict|rewrit|ai_repair/i.test(String(reason || ''));
        const deterministicResolved =
          !deterministicRepaired.needsAiRepair &&
          !keyMismatch &&
          !duplicateHit &&
          !practicalIncomplete &&
          !forceAi;

        if (deterministicResolved) {
          return res.json({
            success: true,
            item: deterministicRepaired,
            deterministicOnly: true,
            aiInvoked: false,
            verified: true,
          });
        }

        const briefSummary = directBriefSummary || {
          title: project?.brief?.title || 'Course Programme',
          industryDomain: project?.brief?.industryDomain || 'General Workplace',
          targetAudience: project?.brief?.targetAudience || 'Practitioners',
          targetJobRoles: project?.brief?.targetJobRoles || '',
          experienceLevel: project?.brief?.experienceLevel || 'Intermediate',
          aiIntegrationMode: project?.brief?.aiIntegrationMode || 'optional',
        };

        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'assessments.repair_item',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: { item: deterministicRepaired, mappedOutcomes: allOutcomes, reason, provider, model },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'assessments.repair_item', () =>
              repairAssessmentItemWithAI({
                item: deterministicRepaired,
                mappedOutcomes: allOutcomes,
                briefSummary,
                reason:
                  reason ||
                  keyMismatch ||
                  (duplicateHit ? 'Avoid duplicating another question stem.' : deterministicRepaired.repairReason),
                otherQuestionStems: otherStems,
                provider,
                model,
                routingMode,
              })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({
          success: true,
          item: idemp.result.repairedItem,
          deterministicOnly: false,
          aiInvoked: true,
          verified: idemp.result.verified,
          modelUsed: idemp.result.modelUsed,
          providerUsed: idemp.result.providerUsed,
        });
      } catch (err: any) {
        return sendAiError(res, err, 'Targeted assessment item repair failed.');
      }
    }
  );

  router.post(
    '/v2/content/generate-module',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const {
          brief,
          modulePlan,
          allModules,
          outcomes,
          assessments,
          sources,
          previousModuleSummaries,
          provider,
          model,
        } = req.body || {};
        if (!brief || !modulePlan) {
          return res.status(400).json({ success: false, error: 'Missing brief or module plan.' });
        }
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'content.generate_module',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: { brief, modulePlan, outcomes, assessments, sources, previousModuleSummaries, provider, model },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'content.generate_module', () =>
              generateModuleContentWithAI({
                brief,
                modulePlan,
                allModules: allModules || [modulePlan],
                outcomes,
                assessments: assessments || [],
                sources: sources || [],
                previousModuleSummaries: Array.isArray(previousModuleSummaries)
                  ? previousModuleSummaries
                  : undefined,
                provider,
                model,
              })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, moduleContent: idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Module content generation failed.');
      }
    }
  );

  router.post(
    '/v2/content/generate-module-scaffold',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const {
          brief,
          modulePlan,
          allModules,
          outcomes,
          assessments,
          sources,
          previousModuleSummaries,
          provider,
          model,
        } = req.body || {};
        if (!brief || !modulePlan) {
          return res.status(400).json({ success: false, error: 'Missing brief or module plan.' });
        }
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'content.generate_module_scaffold',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: { brief, modulePlan, outcomes, assessments, sources, previousModuleSummaries, provider, model },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'content.generate_module_scaffold', () =>
              generateModuleScaffoldWithAI({
                brief,
                modulePlan,
                allModules: allModules || [modulePlan],
                outcomes: outcomes || { courseOutcomes: [], moduleOutcomes: [], durationRealismNote: '', nqfSummaryNote: '', approval: { approved: false } },
                assessments: assessments || [],
                sources: sources || [],
                previousModuleSummaries: Array.isArray(previousModuleSummaries)
                  ? previousModuleSummaries
                  : undefined,
                provider,
                model,
              })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, moduleContent: idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Module overview generation failed.');
      }
    }
  );

  router.post(
    '/v2/content/generate-lesson',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const {
          brief,
          modulePlan,
          lessonPlan,
          lessonIndex,
          outcomes,
          sources,
          previousLessonSummaries,
          enforceQualityContract,
          provider,
          model,
        } = req.body || {};
        if (!brief || !modulePlan || !lessonPlan) {
          return res.status(400).json({ success: false, error: 'Missing brief, module plan, or lesson plan.' });
        }
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'content.generate_lesson',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: {
            brief,
            modulePlan,
            lessonPlan,
            lessonIndex,
            outcomes,
            sources,
            previousLessonSummaries,
            enforceQualityContract,
            provider,
            model,
          },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'content.generate_lesson', () =>
              generateSingleLessonWithAI({
                brief,
                modulePlan,
                lessonPlan,
                lessonIndex: Number(lessonIndex) || 0,
                outcomes: outcomes || { courseOutcomes: [], moduleOutcomes: [], durationRealismNote: '', nqfSummaryNote: '', approval: { approved: false } },
                sources: sources || [],
                previousLessonSummaries: Array.isArray(previousLessonSummaries)
                  ? previousLessonSummaries
                  : undefined,
                enforceQualityContract: Boolean(enforceQualityContract),
                provider,
                model,
              })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, lesson: idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Lesson generation failed.');
      }
    }
  );

  router.post(
    '/v2/content/generate-part',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const {
          partType,
          brief,
          modulePlan,
          allModules,
          lessonPlan,
          lessonIndex,
          coreLesson,
          outcomes,
          assessments,
          sources,
          previousModuleSummaries,
          previousLessonSummaries,
          provider,
          model,
        } = req.body || {};
        if (!partType || !brief || !modulePlan) {
          return res.status(400).json({ success: false, error: 'Missing partType, brief, or modulePlan.' });
        }
        const safeOutcomes = outcomes || {
          courseOutcomes: [],
          moduleOutcomes: [],
          durationRealismNote: '',
          nqfSummaryNote: '',
          approval: { approved: false },
        };
        const partOp = `content.part.${String(partType)}`;
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: partOp,
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: {
            partType,
            brief,
            modulePlan,
            lessonPlan,
            lessonIndex,
            coreLesson,
            outcomes: safeOutcomes,
            assessments,
            sources,
            previousModuleSummaries,
            previousLessonSummaries,
            provider,
            model,
          },
          req,
          handler: () =>
            runWithAiTelemetry(req, partOp, async () => {
              switch (partType) {
                case 'overview_case_studies':
                  return generateModuleCaseStudiesWithAI({
                    brief,
                    modulePlan,
                    allModules: allModules || [modulePlan],
                    outcomes: safeOutcomes,
                    assessments: assessments || [],
                    sources: sources || [],
                    previousModuleSummaries,
                    provider,
                    model,
                  });
                case 'scenarios':
                  return {
                    scenarios: await generateModuleScenariosWithAI({
                      brief,
                      modulePlan,
                      outcomes: safeOutcomes,
                      sources: sources || [],
                      previousModuleSummaries,
                      provider,
                      model,
                    }),
                  };
                case 'knowledge_checks':
                  return {
                    knowledgeChecks: await generateModuleKnowledgeChecksWithAI({
                      brief,
                      modulePlan,
                      outcomes: safeOutcomes,
                      sources: sources || [],
                      provider,
                      model,
                    }),
                  };
                case 'lesson_core':
                  if (!lessonPlan) throw new Error('Missing lessonPlan for lesson_core.');
                  return (
                    await generateLessonCoreWithAI({
                      brief,
                      modulePlan,
                      lessonPlan,
                      lessonIndex: Number(lessonIndex) || 0,
                      outcomes: safeOutcomes,
                      sources: sources || [],
                      previousLessonSummaries,
                      provider,
                      model,
                    })
                  ).parsed;
                case 'lesson_practice':
                  if (!lessonPlan || !coreLesson) {
                    throw new Error('Missing lessonPlan or coreLesson for lesson_practice.');
                  }
                  return generateLessonPracticeWithAI({
                    brief,
                    modulePlan,
                    lessonPlan,
                    lessonIndex: Number(lessonIndex) || 0,
                    coreLesson,
                    sources: sources || [],
                    previousLessonSummaries,
                    provider,
                    model,
                  });
                default:
                  throw new Error(`Unsupported partType: ${String(partType)}`);
              }
            }),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, partType, result: idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Focused content part generation failed.');
      }
    }
  );

  router.post(
    '/v2/content/generate-course-intro',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { project, provider, model } = req.body || {};
        if (!project || typeof project !== 'object' || !project.brief) {
          return res.status(400).json({ success: false, error: 'Missing project payload.' });
        }
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'content.generate_course_intro',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: {
            brief: project.brief,
            curriculum: project.curriculum,
            outcomes: project.outcomes,
            assessments: project.assessments,
            provider,
            model,
          },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'content.generate_course_intro', () =>
              generateCourseIntroductionWithAI({ project, provider, model })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, courseIntroduction: idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Course introduction generation failed.');
      }
    }
  );

  router.post(
    '/v2/content/regenerate',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const {
          project,
          targetType,
          moduleId,
          targetId,
          instruction,
          provider,
          model,
          ensureBlockerClearance,
        } = req.body || {};
        if (!project || !targetType || !moduleId) {
          return res.status(400).json({ success: false, error: 'Missing project, targetType, or moduleId.' });
        }
        const targetMod = (project?.content?.modules || []).find((m: any) => m.moduleId === moduleId);
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'content.regenerate',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(req.body?.forceRegenerate || req.body?.bypassCache),
          payload: {
            projectId: project?.id,
            updatedAt: project?.updatedAt,
            targetType,
            moduleId,
            targetId,
            instruction,
            targetMod,
            provider,
            model,
          },
          req,
          handler: () =>
            runWithAiTelemetry(req, 'content.regenerate', () =>
              regenerateComponentWithAI({
                project,
                targetType,
                moduleId,
                targetId,
                instruction,
                ensureBlockerClearance: Boolean(ensureBlockerClearance),
                provider,
                model,
              })
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({ success: true, ...idemp.result });
      } catch (err: any) {
        return sendAiError(res, err, 'Selective regeneration failed.');
      }
    }
  );

  router.post(
    '/v2/qa/evaluate',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AiAuthenticatedRequest, res) => {
      const { project, weights, provider, model, forceRegenerate, bypassCache } = req.body || {};
      if (!project || typeof project !== 'object' || !Array.isArray(weights) || weights.length === 0) {
        req.aiReleaseLock?.('route_error');
        return res.status(400).json({ success: false, error: 'Missing project or weights array.' });
      }
      const qaKey = req.tenantAuth
        ? `${req.tenantAuth.companyId}:${req.tenantAuth.userId}:${String(project.id || 'default')}`
        : null;

      let releaseQaLock:
        | ((reason: 'handler_finally' | 'response_finish' | 'client_close' | 'timeout') => void)
        | undefined;
      if (qaKey && req.tenantAuth) {
        const qaLock = concurrencyManager.acquireQaLock({
          qaKey,
          requestId: req.aiRequestId || generateAiRequestId(),
          companyId: req.tenantAuth.companyId,
          userId: req.tenantAuth.userId,
          courseId: String(project.id || 'default'),
        });
        if (!qaLock.allowed) {
          req.aiReleaseLock?.('qa_duplicate_reject');
          res.setHeader('Retry-After', '5');
          return res.status(429).json({
            success: false,
            code: 'AI_CONCURRENCY_LIMIT',
            scope: 'qa_duplicate',
            requestId: req.aiRequestId,
            retryAfterSeconds: 5,
            error:
              'A Quality Assurance evaluation is already in progress for this course. Please wait for it to finish.',
          });
        }
        releaseQaLock = qaLock.release;
        res.once('close', () => releaseQaLock?.('client_close'));
      }

      try {
        // Strictly below Vercel's 60s maxDuration so structured JSON + partial deterministic QA ALWAYS returns instead of raw HTML 504
        const QA_ROUTE_DEADLINE_MS = options?.qaRouteDeadlineMs || 50_000;
        const preAudit = runStructuralAndConsistencyAudit(project);
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'qa.evaluate',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(forceRegenerate || bypassCache),
          payload: {
            projectId: project.id,
            dataSignature: preAudit.dataSignature,
            weights,
            routingMode: req.body?.routingMode || 'smart',
            ...(req.body?.routingMode === 'manual' ? { provider, model } : {}),
          },
          req,
          handler: () =>
            runWithAiTelemetry(
              req,
              'qa.evaluate',
              () => evaluateCourseQAWithAI({ project, weights, provider, model }),
              { deadlineMs: QA_ROUTE_DEADLINE_MS }
            ),
        });
        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }
        return res.json({
          success: true,
          report: idemp.result,
          fromCache: idemp.fromCache,
          ...(req.aiRequestId ? { requestId: req.aiRequestId } : {}),
        });
      } catch (err: any) {
        let partialResult: ReturnType<typeof buildDeterministicPartialQAResult> | undefined;
        try {
          partialResult = buildDeterministicPartialQAResult({
            project,
            weights,
            failureCode: String(
              err?.code || (resolveErrorStatus(err) === 504 ? 'AI_SERVER_TIMEOUT' : 'AI_UNAVAILABLE')
            ),
            failureMessage: sanitizeErrorMessage(err, 'QA evaluation failed.'),
            retryable: Boolean(
              err?.retryable ??
                (resolveErrorStatus(err) === 429 ||
                  resolveErrorStatus(err) === 504 ||
                  resolveErrorStatus(err) >= 500)
            ),
            retryAfterSeconds:
              typeof err?.retryAfterSeconds === 'number' ? err.retryAfterSeconds : undefined,
          });
        } catch {
          partialResult = undefined;
        }
        return sendAiError(res, err, 'QA evaluation failed.', {
          ...(partialResult ? { partialResult } : {}),
          preservedExistingQA: Boolean(project?.latestQA),
        });
      } finally {
        releaseQaLock?.('handler_finally');
        req.aiReleaseLock?.('handler_finally');
      }
    }
  );

  router.post(
    '/v2/qa/remediate',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AiAuthenticatedRequest, res) => {
      const { project, provider, model, targetItemIds, forceRegenerate, bypassCache } = req.body || {};
      if (!project || typeof project !== 'object') {
        req.aiReleaseLock?.('route_error');
        return res.status(400).json({ success: false, error: 'Missing project payload.' });
      }

      const sanitizedTargetItemIds = Array.isArray(targetItemIds)
        ? targetItemIds
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 120)
            .map(v => v.trim())
            .slice(0, 50)
        : undefined;

      const remediateKey = req.tenantAuth
        ? `remediate:${req.tenantAuth.companyId}:${req.tenantAuth.userId}:${String(project.id || 'default')}`
        : null;

      let releaseRemediateLock:
        | ((reason: 'handler_finally' | 'response_finish' | 'client_close' | 'timeout') => void)
        | undefined;

      if (remediateKey && req.tenantAuth) {
        const remLock = concurrencyManager.acquireQaLock({
          qaKey: remediateKey,
          requestId: req.aiRequestId || generateAiRequestId(),
          companyId: req.tenantAuth.companyId,
          userId: req.tenantAuth.userId,
          courseId: String(project.id || 'default'),
          endpoint: '/v2/qa/remediate',
          operation: 'qa.remediate',
        });
        if (!remLock.allowed) {
          req.aiReleaseLock?.('qa_duplicate_reject');
          res.setHeader('Retry-After', '5');
          return res.status(429).json({
            success: false,
            code: 'AI_CONCURRENCY_LIMIT',
            scope: 'qa_remediate_duplicate',
            requestId: req.aiRequestId,
            retryAfterSeconds: 5,
            error:
              'A Quality Assurance remediation is already running for this course. Please wait for it to finish.',
          });
        }
        releaseRemediateLock = remLock.release;
        res.once('close', () => releaseRemediateLock?.('client_close'));
      }

      try {
        const QA_ROUTE_DEADLINE_MS = options?.qaRouteDeadlineMs || 50_000;
        const preAudit = runStructuralAndConsistencyAudit(project);
        const idemp = await runIdempotentAiOperation({
          companyId: req.tenantAuth?.companyId,
          userId: req.tenantAuth?.userId,
          operation: 'qa.remediate',
          cacheScope: routerCacheScope,
          headerKey: String(req.headers['x-idempotency-key'] || ''),
          bypassCache: Boolean(forceRegenerate || bypassCache || (sanitizedTargetItemIds && sanitizedTargetItemIds.length > 0)),
          payload: {
            projectId: project?.id,
            dataSignature: preAudit.dataSignature,
            targetItemIds: sanitizedTargetItemIds,
            routingMode: req.body?.routingMode || 'smart',
            ...(req.body?.routingMode === 'manual' ? { provider, model } : {}),
          },
          req,
          shouldCache: result =>
            !result.remediationReport?.partial &&
            result.remediationReport?.status !== 'provider_unavailable',
          handler: () =>
            runWithAiTelemetry(
              req,
              'qa.remediate',
              () =>
                remediateCourseQualityWithAI({
                  project,
                  provider,
                  model,
                  targetItemIds: sanitizedTargetItemIds,
                  deadlineMs: Math.max(8_000, QA_ROUTE_DEADLINE_MS - 4_000),
                }),
              { deadlineMs: QA_ROUTE_DEADLINE_MS }
            ),
        });

        if (idemp.fromCache || idemp.recoveredFromDisconnect) {
          res.setHeader('X-Idempotency-Recovered', 'true');
        }

        const report = idemp.result.remediationReport;
        if (report?.status === 'provider_unavailable') {
          const pf = report.providerFailure;
          const retryAfter =
            typeof pf?.retryAfterSeconds === 'number' && pf.retryAfterSeconds > 0
              ? Math.min(Math.round(pf.retryAfterSeconds), 3600)
              : undefined;
          if (retryAfter) {
            res.setHeader('Retry-After', String(retryAfter));
          }
          const isDailyQuota =
            pf?.primaryCategory === 'daily_quota_exhausted' ||
            pf?.backupCategory === 'daily_quota_exhausted';
          const isRateLimited =
            isDailyQuota ||
            pf?.primaryCategory === 'rate_limited' ||
            pf?.backupCategory === 'rate_limited';
          const isTimeoutOnly =
            pf?.primaryCategory === 'timeout' &&
            (!pf?.backupCategory || pf.backupCategory === 'timeout');
          // Return structured 429 / 504 / 503 instead of raw 502 so clients render exact unresolved items & retry actions
          const httpStatus = isRateLimited ? 429 : isTimeoutOnly ? 504 : 503;
          return res.status(httpStatus).json({
            success: false,
            code: isDailyQuota
              ? 'AI_DAILY_QUOTA_EXHAUSTED'
              : isRateLimited
              ? 'AI_PROVIDER_RATE_LIMIT'
              : isTimeoutOnly
              ? 'AI_SERVER_TIMEOUT'
              : 'AI_BOTH_PROVIDERS_UNAVAILABLE',
            error:
              pf?.summary ||
              'Both primary and backup AI providers were unavailable. All existing course content was preserved.',
            retryable: report.failedItems.some(i => i.retryable !== false),
            ...(retryAfter ? { providerRetryAfterSeconds: retryAfter } : {}),
            backupAlreadyAttempted: true,
            preservedExistingContent: true,
            updatedProject: idemp.result.updatedProject,
            changesSummary: idemp.result.changesSummary,
            remediationReport: report,
            failedItems: report.failedItems,
            providerFailure: pf,
            ...(req.aiRequestId ? { requestId: req.aiRequestId } : {}),
          });
        }

        return res.json({
          success: true,
          ...idemp.result,
          preservedExistingContent: true,
          backupAlreadyAttempted: Boolean(report?.providerFailure?.bothProvidersUnavailable),
          ...(req.aiRequestId ? { requestId: req.aiRequestId } : {}),
        });
      } catch (err: any) {
        return sendAiError(res, err, 'Guided QA remediation failed.', {
          preservedExistingContent: true,
        });
      } finally {
        releaseRemediateLock?.('handler_finally');
        req.aiReleaseLock?.('handler_finally');
      }
    }
  );

  // ---- STAGE 6 ONE-CLICK COURSE QUALITY OPTIMISATION TO 100% (BOUNDED CYCLE) ----
  router.post(
    '/v2/qa/optimize',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AiAuthenticatedRequest, res) => {
      const {
        project,
        weights,
        provider,
        model,
        cycle,
        maxCycles,
        targetItemIds,
        previousReport,
      } = req.body || {};

      if (!project || typeof project !== 'object') {
        req.aiReleaseLock?.('route_error');
        return res.status(400).json({ success: false, error: 'Missing project payload.' });
      }

      // Enforce strict multi-tenant boundary: reject payloads belonging to another company
      if (
        req.tenantAuth?.companyId &&
        project.companyId &&
        String(project.companyId) !== String(req.tenantAuth.companyId)
      ) {
        req.aiReleaseLock?.('route_error');
        return res.status(403).json({
          success: false,
          code: 'TENANT_ISOLATION_VIOLATION',
          error: 'You do not have permission to optimise a course belonging to another organisation.',
        });
      }

      const sanitizedTargetItemIds = Array.isArray(targetItemIds)
        ? targetItemIds
            .map((id: any) => String(id || '').trim())
            .filter(Boolean)
            .slice(0, 30)
        : undefined;

      const optimizeKey = req.tenantAuth
        ? `optimize:${req.tenantAuth.companyId}:${req.tenantAuth.userId}:${String(project.id || 'default')}`
        : null;

      let releaseOptimizeLock:
        | ((reason: 'handler_finally' | 'response_finish' | 'client_close' | 'timeout') => void)
        | undefined;

      if (optimizeKey && req.tenantAuth) {
        const optLock = concurrencyManager.acquireQaLock({
          qaKey: optimizeKey,
          requestId: req.aiRequestId || generateAiRequestId(),
          companyId: req.tenantAuth.companyId,
          userId: req.tenantAuth.userId,
          courseId: String(project.id || 'default'),
          endpoint: '/v2/qa/optimize',
          operation: 'qa.optimize',
        });
        if (!optLock.allowed) {
          req.aiReleaseLock?.('qa_duplicate_reject');
          res.setHeader('Retry-After', '5');
          return res.status(429).json({
            success: false,
            code: 'AI_CONCURRENCY_LIMIT',
            scope: 'qa_optimize_duplicate',
            requestId: req.aiRequestId,
            retryAfterSeconds: 5,
            error:
              'A course quality optimisation cycle is already running for this course. Please wait for it to finish.',
          });
        }
        releaseOptimizeLock = optLock.release;
        res.once('close', () => releaseOptimizeLock?.('client_close'));
      }

      try {
        const QA_ROUTE_DEADLINE_MS = options?.qaRouteDeadlineMs || 50_000;
        const result = await runWithAiTelemetry(
          req,
          'qa.optimize',
          () =>
            runSingleOptimizationCycle({
              project,
              weights,
              provider,
              model,
              cycle: Number(cycle || 1),
              maxCycles: Number(maxCycles || 3),
              targetItemIds: sanitizedTargetItemIds,
              previousReport: previousReport || null,
              deadlineMs: Math.max(12_000, QA_ROUTE_DEADLINE_MS - 4_000),
              abortSignal: req.aiAbortController?.signal,
            }),
          { deadlineMs: QA_ROUTE_DEADLINE_MS }
        );

        return res.json({
          success: true,
          updatedProject: result.updatedProject,
          updatedQA: result.updatedQA,
          report: result.report,
          preservedExistingContent: true,
          ...(req.aiRequestId ? { requestId: req.aiRequestId } : {}),
        });
      } catch (err: any) {
        return sendAiError(res, err, 'Course quality optimisation failed.', {
          preservedExistingContent: true,
        });
      } finally {
        releaseOptimizeLock?.('handler_finally');
        req.aiReleaseLock?.('handler_finally');
      }
    }
  );

  router.post(
    '/v2/copilot/chat',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const {
          project,
          messages,
          userMessage,
          selectedTextContext,
          activeModuleId,
          auditFindings,
          provider,
          model,
        } = req.body || {};
        if (!project || typeof project !== 'object' || !userMessage || !String(userMessage).trim()) {
          return res.status(400).json({ success: false, error: 'Missing project or userMessage.' });
        }
        if (getAiExecutionMode() === 'n8n' && provider !== 'openai') {
          return res.status(409).json({
            success: false,
            code: 'AI_JOB_ENDPOINT_REQUIRED',
            error: 'This operation is queued in n8n mode. Submit it through /v2/ai/jobs.',
          });
        }
        const result = await runWithAiTelemetry(req, 'copilot.chat', () =>
          processCopilotChatWithAI({
            project,
            messages: Array.isArray(messages) ? messages : [],
            userMessage: String(userMessage).slice(0, 8000),
            selectedTextContext,
            activeModuleId,
            auditFindings,
            provider,
            model,
          })
        );
        return res.json({ success: true, ...result });
      } catch (err: any) {
        return sendAiError(res, err, 'Copilot chat failed.');
      }
    }
  );

  router.post(
    '/v2/copilot/draft-course',
    requireTenantAuth,
    requireEditorRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { prompt, template, currentBrief, currentModules, messages, provider, model } = req.body || {};
        if (!prompt || !String(prompt).trim()) {
          return res.status(400).json({ success: false, error: 'Missing prompt describing the course.' });
        }
        const result = await runWithAiTelemetry(req, 'copilot.draft_course', () =>
          draftCourseFromCopilotPromptWithAI({
            prompt: String(prompt).trim().slice(0, 8000),
            template,
            currentBrief,
            currentModules,
            messages,
            provider,
            model,
          })
        );
        return res.json({ success: true, ...result });
      } catch (err: any) {
        return sendAiError(res, err, 'Copilot draft failed.');
      }
    }
  );

  router.post(
    '/v2/templates/copilot-draft',
    requireTenantAuth,
    requireAuthorOrAdminRole,
    requireAiConcurrencySlot,
    async (req: AuthenticatedRequest, res) => {
      try {
        const { prompt, currentTemplate, messages, provider, model } = req.body || {};
        if (!prompt || !String(prompt).trim()) {
          return res.status(400).json({ success: false, error: 'Please describe the template you want to create.' });
        }
        const result = await runWithAiTelemetry(req, 'templates.copilot_draft', () =>
          generateOrRefineTemplateWithCopilotAI({
            prompt: String(prompt).trim().slice(0, 8000),
            currentTemplate: currentTemplate || null,
            messages: Array.isArray(messages) ? messages : [],
            provider,
            model,
          })
        );
        return res.json({ success: true, ...result });
      } catch (err: any) {
        return sendAiError(res, err, 'Template Copilot failed.');
      }
    }
  );

  router.use((_req, res) => {
    res.status(404).json({ success: false, error: 'API route not found.' });
  });

  return router;
}
