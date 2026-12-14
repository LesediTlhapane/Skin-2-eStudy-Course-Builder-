import type {
  AIProvider,
  AiProviderErrorCategory,
  AiProviderOrchestrationStatus,
  ProviderCooldownStatus,
} from '../../types.js';
import type { AIProviderAdapter, AIRequest, AIResponse } from './types.js';
import {
  geminiBackupProvider,
  getOpenAICooldownStatus,
  isOpenAIInCooldown,
  openaiBackupProvider,
} from './backupProvider.js';
import { getGeminiCooldownStatus, isGeminiInCooldown } from './geminiProvider.js';
import {
  groqProvider,
  GroqAuthError,
  GroqModelUnavailableError,
  GroqRateLimitError,
  GroqTimeoutError,
  getGroqCooldownStatus,
  isGroqFullyCooledDown,
} from './groqProvider.js';
import {
  InvalidModelConfigError,
  getBackupModelForProvider,
  getDefaultModelForProvider,
  validateModelSelection,
} from './modelRegistry.js';
import { aiUsageContextStorage, recordAiUsage } from '../supabaseAdmin.js';
import { enqueueCapturedAiRequest } from './jobQueue.js';
import { getProviderStateStore } from './providerStateStore.js';
import {
  getPreferredProviderForTask,
  resolveRoutedRequestParams,
} from './taskRouting.js';
import {
  recordAiCallFailure,
  recordAiCallSuccess,
  recordAiDiagnosticEvent,
  recordAiFailover,
} from './usageTelemetry.js';

function redactSecrets(text: string): string {
  return String(text || '')
    .replace(/gsk_[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/AIza[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/AQ\.[A-Za-z0-9_-]{12,}/g, '[redacted-key]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/sb_[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{10,}/gi, 'Bearer [redacted]');
}

export function classifyProviderError(err: any): {
  category: AiProviderErrorCategory;
  code: string;
  retryable: boolean;
  retryAfterSeconds?: number;
  resetEvidence?: 'provider_header' | 'provider_error' | 'unknown';
  message: string;
} {
  const message = redactSecrets(String(err?.message || 'AI provider unavailable.'));
  const code = String(err?.code || 'AI_GENERATION_FAILED');
  const retryAfterSeconds =
    typeof err?.retryAfterSeconds === 'number' && err.retryAfterSeconds > 0
      ? Math.round(err.retryAfterSeconds)
      : undefined;
  const resetEvidence =
    err?.resetEvidence === 'provider_header' || err?.resetEvidence === 'provider_error'
      ? err.resetEvidence
      : 'unknown';

  if (err?.errorCategory) {
    return {
      category: err.errorCategory as AiProviderErrorCategory,
      code,
      retryable: err?.retryable !== false,
      retryAfterSeconds,
      resetEvidence,
      message,
    };
  }

  if (err instanceof InvalidModelConfigError || code === 'AI_INVALID_MODEL_CONFIG') {
    return {
      category: 'invalid_config',
      code: 'AI_INVALID_MODEL_CONFIG',
      retryable: false,
      message,
    };
  }
  if (
    code === 'AI_PROVIDER_CONFIG_ERROR' ||
    code === 'BACKUP_PROVIDER_NOT_CONFIGURED' ||
    /not configured|missing.*api[_\s]?key/i.test(message)
  ) {
    return {
      category: 'configuration_error',
      code: 'AI_PROVIDER_CONFIG_ERROR',
      retryable: false,
      message,
    };
  }
  if (
    err instanceof GroqTimeoutError ||
    code === 'AI_SERVER_TIMEOUT' ||
    err?.status === 504 ||
    /timed out|timeout|aborted/i.test(message)
  ) {
    return {
      category: 'timeout',
      code: 'AI_SERVER_TIMEOUT',
      retryable: true,
      retryAfterSeconds,
      resetEvidence,
      message,
    };
  }
  if (
    code === 'AI_BILLING_LIMIT_REACHED' ||
    err?.status === 402 ||
    /billing\s+(?:account|limit|disabled|not\s+enabled|quota|exceeded)|payment\s+required|insufficient\s+credits?|credit\s+balance|plan and billing|billing_hard_limit/i.test(
      message
    )
  ) {
    return {
      category: 'billing_limit_reached',
      code: 'AI_BILLING_LIMIT_REACHED',
      retryable: false,
      retryAfterSeconds,
      resetEvidence,
      message,
    };
  }
  if (
    code === 'AI_DAILY_QUOTA_EXHAUSTED' ||
    /daily\s+(?:token|request|limit|quota)|tokens\s+per\s+day|requests\s+per\s+day|\bTPD\b|\bRPD\b/i.test(
      message
    )
  ) {
    return {
      category: 'daily_quota_exhausted',
      code: 'AI_DAILY_QUOTA_EXHAUSTED',
      retryable: false,
      retryAfterSeconds,
      resetEvidence,
      message,
    };
  }
  if (
    err instanceof GroqRateLimitError ||
    code === 'AI_PROVIDER_RATE_LIMIT' ||
    code === 'BACKUP_PROVIDER_RATE_LIMIT' ||
    err?.status === 429 ||
    /rate limit|too many requests|quota/i.test(message)
  ) {
    return {
      category: 'rate_limited',
      code: 'AI_PROVIDER_RATE_LIMIT',
      retryable: true,
      retryAfterSeconds,
      resetEvidence,
      message,
    };
  }
  if (
    err instanceof GroqAuthError ||
    code === 'AI_PROVIDER_AUTH_FAILED' ||
    code === 'BACKUP_PROVIDER_AUTH_FAILED' ||
    err?.status === 401 ||
    err?.status === 403 ||
    /auth|invalid api key|unauthorized|permission[_\s]?denied/i.test(message)
  ) {
    return {
      category: 'auth_failed',
      code: 'AI_PROVIDER_AUTH_FAILED',
      retryable: false,
      message,
    };
  }
  if (
    err instanceof GroqModelUnavailableError ||
    code === 'AI_MODEL_UNAVAILABLE' ||
    err?.status === 404 ||
    /model.*unavailable|model_not_found|decommissioned|not found for api version/i.test(message)
  ) {
    return {
      category: 'model_unavailable',
      code: 'AI_MODEL_UNAVAILABLE',
      retryable: false,
      message,
    };
  }
  return {
    category: 'network_or_transient',
    code,
    retryable: err?.retryable !== false,
    retryAfterSeconds,
    resetEvidence,
    message,
  };
}

export class AIUnavailableError extends Error {
  status: number;
  code = 'AI_BOTH_PROVIDERS_UNAVAILABLE';
  retryable: boolean;
  backupAlreadyAttempted = true;
  allProvidersUnavailable = true;
  primaryError: string;
  backupError: string;
  primaryProvider?: AIProvider;
  primaryCategory?: AiProviderErrorCategory;
  primaryCode?: string;
  backupProvider?: AIProvider;
  backupCategory?: AiProviderErrorCategory;
  backupCode?: string;
  failoverAttempts: number;
  retryAfterSeconds?: number;

  constructor(params: {
    message: string;
    status?: number;
    retryable?: boolean;
    primaryError: string;
    backupError: string;
    primaryProvider?: AIProvider;
    primaryCategory?: AiProviderErrorCategory;
    primaryCode?: string;
    backupProvider?: AIProvider;
    backupCategory?: AiProviderErrorCategory;
    backupCode?: string;
    failoverAttempts?: number;
    retryAfterSeconds?: number;
  }) {
    super(redactSecrets(params.message));
    this.name = 'AIUnavailableError';
    this.status = params.status ?? 502;
    this.retryable = params.retryable ?? true;
    this.primaryError = redactSecrets(params.primaryError);
    this.backupError = redactSecrets(params.backupError);
    this.primaryProvider = params.primaryProvider;
    this.primaryCategory = params.primaryCategory;
    this.primaryCode = params.primaryCode;
    this.backupProvider = params.backupProvider;
    this.backupCategory = params.backupCategory;
    this.backupCode = params.backupCode;
    this.failoverAttempts = params.failoverAttempts ?? 1;
    this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

export function isFinishReasonTruncated(finishReason?: string | null): boolean {
  const normalized = String(finishReason || '').trim().toUpperCase();
  return (
    normalized === 'LENGTH' ||
    normalized === 'MAX_TOKENS' ||
    normalized === 'MAX_OUTPUT_TOKENS'
  );
}

function synthesizeErrorFromProviderStatus(
  provider: AIProvider,
  cd: ProviderCooldownStatus
): Record<string, any> {
  const health = cd.healthState || 'RATE_LIMITED';
  const hasResetEvidence = Boolean(cd.resetAt && cd.resetEvidence && cd.resetEvidence !== 'unknown');
  const retryAfterSeconds = hasResetEvidence && cd.cooldownRemainingSeconds > 0
    ? cd.cooldownRemainingSeconds
    : health === 'RATE_LIMITED' && cd.cooldownRemainingSeconds > 0
    ? cd.cooldownRemainingSeconds
    : undefined;

  if (health === 'BILLING_LIMIT_REACHED') {
    return {
      status: 429,
      code: 'AI_BILLING_LIMIT_REACHED',
      errorCategory: 'billing_limit_reached' as AiProviderErrorCategory,
      retryable: false,
      retryAfterSeconds,
      resetEvidence: cd.resetEvidence || 'unknown',
      message: cd.message || `${provider} billing limit reached; provider suspended.`,
    };
  }
  if (health === 'DAILY_QUOTA_EXHAUSTED') {
    return {
      status: 429,
      code: 'AI_DAILY_QUOTA_EXHAUSTED',
      errorCategory: 'daily_quota_exhausted' as AiProviderErrorCategory,
      retryable: false,
      retryAfterSeconds,
      resetEvidence: cd.resetEvidence || 'unknown',
      message: cd.message || `${provider} daily quota exhausted; provider suspended.`,
    };
  }
  if (health === 'AUTHENTICATION_FAILED') {
    return {
      status: 401,
      code: 'AI_PROVIDER_AUTH_FAILED',
      errorCategory: 'auth_failed' as AiProviderErrorCategory,
      retryable: false,
      message: cd.message || `${provider} API authentication failed.`,
    };
  }
  if (health === 'MODEL_UNAVAILABLE') {
    return {
      status: 502,
      code: 'AI_MODEL_UNAVAILABLE',
      errorCategory: 'model_unavailable' as AiProviderErrorCategory,
      retryable: false,
      message: cd.message || `${provider} configured model is unavailable.`,
    };
  }
  if (health === 'CONFIGURATION_ERROR') {
    return {
      status: 502,
      code: 'AI_PROVIDER_CONFIG_ERROR',
      errorCategory: 'configuration_error' as AiProviderErrorCategory,
      retryable: false,
      message: cd.message || `${provider} is not configured.`,
    };
  }
  return {
    status: 429,
    code: 'AI_PROVIDER_RATE_LIMIT',
    errorCategory: 'rate_limited' as AiProviderErrorCategory,
    retryable: true,
    retryAfterSeconds,
    resetEvidence: cd.resetEvidence || 'unknown',
    message:
      cd.message ||
      `${provider} is in active cooldown${retryAfterSeconds ? ` (${retryAfterSeconds}s remaining)` : ''}.`,
  };
}

export class AIRouter {
  private adapters: Map<AIProvider, AIProviderAdapter> = new Map();
  private backupAdaptersOverride: AIProviderAdapter[] | null = null;

  constructor() {
    this.adapters.set('groq', groqProvider);
    this.adapters.set('gemini', geminiBackupProvider);
    this.adapters.set('openai', openaiBackupProvider);
  }

  public getAdapter(provider: AIProvider): AIProviderAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new Error(`Unsupported AI provider: ${provider}`);
    }
    return adapter;
  }

  public setBackupAdaptersForTest(adapters: AIProviderAdapter[] | null): void {
    this.backupAdaptersOverride = adapters;
  }

  public getProviderStatus(provider: AIProvider): ProviderCooldownStatus {
    if (provider === 'gemini') return getGeminiCooldownStatus();
    if (provider === 'groq') return getGroqCooldownStatus();
    return getOpenAICooldownStatus();
  }

  private isProviderInCooldown(provider: AIProvider): boolean {
    if (provider === 'gemini') return isGeminiInCooldown();
    if (provider === 'groq') return isGroqFullyCooledDown();
    if (provider === 'openai') return isOpenAIInCooldown();
    return false;
  }

  public getConfiguredIndependentBackupAdapters(excludeProvider: AIProvider): AIProviderAdapter[] {
    const candidates =
      this.backupAdaptersOverride ??
      (excludeProvider === 'gemini'
        ? [this.adapters.get('groq')!, this.adapters.get('openai')!]
        : excludeProvider === 'groq'
        ? [this.adapters.get('gemini')!, this.adapters.get('openai')!]
        : [this.adapters.get('gemini')!, this.adapters.get('groq')!]);
    return candidates.filter(a => a && a.provider !== excludeProvider && a.isConfigured());
  }

  public getOrchestrationStatusSync(activeOperationsCount = 0): AiProviderOrchestrationStatus {
    const store = getProviderStateStore();
    const gemini = getGeminiCooldownStatus();
    const groq = getGroqCooldownStatus();
    const third = getOpenAICooldownStatus();

    const providers: ProviderCooldownStatus[] = [
      gemini,
      groq,
      ...(third.configured ? [third] : []),
    ];

    const configuredProviders = providers.filter(p => p.configured);
    const healthyProviders = configuredProviders.filter(p => p.healthState === 'AVAILABLE');
    const allProvidersUnavailable =
      configuredProviders.length === 0 || healthyProviders.length === 0;

    const primaryHealthy = gemini.configured && gemini.healthState === 'AVAILABLE';
    const secondaryHealthy = groq.configured && groq.healthState === 'AVAILABLE';
    const tertiaryHealthy = third.configured && third.healthState === 'AVAILABLE';

    const failoverActive =
      !primaryHealthy && (secondaryHealthy || tertiaryHealthy);
    const activePrimaryProvider: AIProvider | null = primaryHealthy
      ? 'gemini'
      : secondaryHealthy
      ? 'groq'
      : tertiaryHealthy
      ? 'openai'
      : null;

    let failoverSummary = 'Primary provider active (Google Gemini Flash).';
    let statusBanner =
      'All configured AI providers are available. Smart routing uses Google Gemini Flash for primary authoring/QA and Groq Cloud for lightweight tasks and failover.';

    if (allProvidersUnavailable) {
      failoverSummary = 'All configured AI providers are currently unavailable.';
      statusBanner =
        'All configured AI providers are currently unavailable. Deterministic validation, alignment checks, and deterministic QA repairs remain available, and all existing course content is preserved.';
    } else if (failoverActive) {
      const activeName =
        activePrimaryProvider === 'groq'
          ? 'Groq Cloud (Secondary)'
          : third.displayName || 'Configured Third Provider';
      const primaryReason =
        gemini.healthState === 'BILLING_LIMIT_REACHED'
          ? 'billing limit reached'
          : gemini.healthState === 'DAILY_QUOTA_EXHAUSTED'
          ? 'daily quota exhausted'
          : gemini.healthState === 'AUTHENTICATION_FAILED'
          ? 'authentication failed'
          : gemini.healthState === 'RATE_LIMITED'
          ? 'temporary rate limit cooldown'
          : !gemini.configured
          ? 'not configured'
          : 'unavailable';
      failoverSummary = `Failover active: ${activeName} is handling requests while Google Gemini Flash is suspended (${primaryReason}).`;
      statusBanner = `Primary provider quota/availability is currently degraded (${primaryReason}); ${activeName} is automatically handling requests.`;
    } else if (gemini.configured && groq.configured && !secondaryHealthy) {
      const secReason = (groq.healthState || 'UNAVAILABLE').toLowerCase().replace(/_/g, ' ');
      failoverSummary = `Primary active (Google Gemini Flash); Groq secondary suspended (${secReason}).`;
      statusBanner = `Google Gemini Flash is healthy and handling requests. Groq secondary provider is temporarily suspended (${secReason}).`;
    }

    return {
      stateStoreMode: store.mode,
      failoverActive,
      activePrimaryProvider,
      failoverSummary,
      statusBanner,
      allProvidersUnavailable,
      deterministicModeAvailable: true,
      activeOperationsCount: Math.max(0, Math.round(activeOperationsCount)),
      providers,
      checkedAt: new Date().toISOString(),
    };
  }

  public async getOrchestrationStatus(
    activeOperationsCount = 0,
    forceRefresh = false
  ): Promise<AiProviderOrchestrationStatus> {
    await getProviderStateStore().getAll(forceRefresh);
    return this.getOrchestrationStatusSync(activeOperationsCount);
  }

  /**
   * Resolves the active primary provider using centralised task-based routing and shared provider health:
   * - `routingMode === 'manual'` with an explicit configured `requested` provider honors manual choice.
   * - `routingMode === 'smart'` (or omitted `requested`) routes via `taskRouting.ts`, automatically
   *   bypassing any provider in active cooldown/exhaustion/billing/auth block in the shared state store.
   * - Falls through to optional configured third provider (`openai`) if both Gemini and Groq are blocked.
   */
  public resolveProvider(
    requested?: AIProvider,
    taskCategory?: AIRequest['taskCategory'],
    operation?: string,
    routingMode?: AIRequest['routingMode']
  ): AIProvider {
    const isConfigured = (p: AIProvider) => Boolean(this.adapters.get(p)?.isConfigured());

    if (routingMode === 'manual' && requested && isConfigured(requested)) {
      return requested;
    }

    if (requested && routingMode !== 'smart' && isConfigured(requested)) {
      return requested;
    }

    const preferred = getPreferredProviderForTask(operation, taskCategory);
    const secondary: AIProvider = preferred === 'gemini' ? 'groq' : 'gemini';

    if (isConfigured(preferred) && !this.isProviderInCooldown(preferred)) {
      return preferred;
    }
    if (isConfigured(secondary) && !this.isProviderInCooldown(secondary)) {
      return secondary;
    }
    if (isConfigured('openai') && !this.isProviderInCooldown('openai')) {
      return 'openai';
    }
    if (isConfigured(preferred)) {
      return preferred;
    }
    if (isConfigured(secondary)) {
      return secondary;
    }
    if (isConfigured('openai')) {
      return 'openai';
    }
    return 'groq';
  }

  private recordTelemetry(
    usageCtx: ReturnType<typeof aiUsageContextStorage.getStore>,
    response: AIResponse,
    operationOverride?: string
  ) {
    const operation = operationOverride || usageCtx?.operation || 'general';
    recordAiCallSuccess({
      companyId: usageCtx?.companyId || 'local',
      userId: usageCtx?.userId || null,
      provider: response.provider,
      model: response.model,
      operation,
      inputTokens: response.usage?.inputTokens,
      outputTokens: response.usage?.outputTokens,
      tokenSource: response.tokenSource || 'provider_reported',
    });
    if (usageCtx?.companyId) {
      void recordAiUsage({
        companyId: usageCtx.companyId,
        userId: usageCtx.userId,
        provider: response.provider,
        model: response.model,
        operation,
        inputTokens: response.usage?.inputTokens,
        outputTokens: response.usage?.outputTokens,
      });
    }
  }

  private async recoverTruncatedResponse(
    adapter: AIProviderAdapter,
    provider: AIProvider,
    model: string,
    request: AIRequest,
    initialResponse: AIResponse,
    remainingBudgetMs: number
  ): Promise<AIResponse> {
    if (remainingBudgetMs < 8000) {
      return initialResponse;
    }

    const geminiAdapter = this.adapters.get('gemini');
    if (
      provider !== 'gemini' &&
      geminiAdapter?.isConfigured() &&
      !isGeminiInCooldown() &&
      !request.preferBackupModel
    ) {
      try {
        return await geminiAdapter.execute({
          ...request,
          provider: 'gemini',
          model: getDefaultModelForProvider('gemini'),
          maxTokens: Math.max(request.maxTokens || 8192, 16384),
          timeoutMs: Math.min(Math.max(request.timeoutMs || 28000, 15000), remainingBudgetMs),
          preferBackupModel: false,
        });
      } catch {
        // Fall through to continuation on same adapter if enough budget remains
      }
    }

    const targetModel = initialResponse.model || model;
    const expandedTokens =
      provider === 'gemini'
        ? Math.min(Math.max((request.maxTokens || 8192) * 2, 16384), 32768)
        : Math.min(Math.max((request.maxTokens || 3200) * 2, 6000), 8192);

    const continuationPrompt =
      request.responseFormat === 'json'
        ? `${request.prompt}\n\nIMPORTANT: The previous output was truncated before finishing cleanly. Return the COMPLETE, unabbreviated, valid JSON object from start to finish without omitting any closing braces or required fields.`
        : `${request.prompt}\n\n[Continue cleanly from where the previous output stopped without repeating earlier paragraphs:]\n${initialResponse.text.slice(-500)}`;

    const cont = await adapter.execute({
      ...request,
      provider,
      model: targetModel,
      prompt: continuationPrompt,
      maxTokens: expandedTokens,
      timeoutMs: Math.min(
        Math.max(request.timeoutMs || 28000, provider === 'gemini' ? 35000 : 28000),
        Math.max(8000, remainingBudgetMs)
      ),
    });

    if (request.responseFormat !== 'json') {
      return {
        ...cont,
        text: `${initialResponse.text}\n${cont.text}`.trim(),
      };
    }
    return cont;
  }

  public async execute(request: AIRequest): Promise<AIResponse> {
    const startMs = Date.now();
    // Hydrate latest shared serverless provider health/cooldowns BEFORE making routing decisions
    await getProviderStateStore().getAll();

    const usageCtx = aiUsageContextStorage.getStore();
    const operation = request.operation || usageCtx?.operation;
    const routingMode = request.routingMode ?? usageCtx?.routingMode;
    const preferBackupModel = Boolean(request.preferBackupModel || usageCtx?.preferBackupModel);

    const preferredByPolicy = getPreferredProviderForTask(operation, request.taskCategory);
    const provider = this.resolveProvider(
      request.provider,
      request.taskCategory,
      operation,
      routingMode
    );
    const preemptiveFailoverFrom =
      (routingMode === 'smart' || !request.provider) &&
      preferredByPolicy !== provider &&
      this.adapters.get(preferredByPolicy)?.isConfigured() &&
      this.isProviderInCooldown(preferredByPolicy)
        ? preferredByPolicy
        : undefined;

    const overallDeadlineMs =
      provider === 'gemini'
        ? Math.min(Math.max(request.timeoutMs ? request.timeoutMs + 14000 : 48000, 18000), 48000)
        : Math.min(Math.max(request.timeoutMs ? request.timeoutMs + 14000 : 46000, 15000), 48000);

    const configuredBackups = this.getConfiguredIndependentBackupAdapters(provider);
    const hasIndependentBackups = configuredBackups.length > 0;

    // Fast-fail circuit breaker: if the selected primary AND every configured backup are already in cooldown/exhaustion,
    // stop immediately with structured recovery state and ZERO wasted upstream provider calls!
    if (
      this.adapters.get(provider)?.isConfigured() &&
      this.isProviderInCooldown(provider) &&
      hasIndependentBackups &&
      configuredBackups.every(b => this.isProviderInCooldown(b.provider))
    ) {
      const primaryStatus = this.getProviderStatus(provider);
      const firstBackup = configuredBackups[0];
      const backupStatus = this.getProviderStatus(firstBackup.provider);
      const primaryInfo = classifyProviderError(
        synthesizeErrorFromProviderStatus(provider, primaryStatus)
      );
      const backupInfo = classifyProviderError(
        synthesizeErrorFromProviderStatus(firstBackup.provider, backupStatus)
      );
      const retryCandidates = [primaryInfo.retryAfterSeconds, backupInfo.retryAfterSeconds].filter(
        (v): v is number => typeof v === 'number' && v > 0
      );
      const effectiveRetryAfterSeconds =
        retryCandidates.length > 0 ? Math.min(...retryCandidates) : undefined;
      const bothRateOrQuota =
        (primaryInfo.category === 'rate_limited' ||
          primaryInfo.category === 'daily_quota_exhausted' ||
          primaryInfo.category === 'billing_limit_reached') &&
        (backupInfo.category === 'rate_limited' ||
          backupInfo.category === 'daily_quota_exhausted' ||
          backupInfo.category === 'billing_limit_reached');

      throw new AIUnavailableError({
        status: bothRateOrQuota ? 429 : 502,
        retryable: primaryInfo.retryable || backupInfo.retryable,
        primaryError: primaryInfo.message,
        backupError: backupInfo.message,
        primaryProvider: provider,
        primaryCategory: primaryInfo.category,
        primaryCode: primaryInfo.code,
        backupProvider: firstBackup.provider,
        backupCategory: backupInfo.category,
        backupCode: backupInfo.code,
        failoverAttempts: 0,
        retryAfterSeconds: effectiveRetryAfterSeconds,
        message: `All configured AI providers are currently suspended (${provider}: ${primaryInfo.category}; ${firstBackup.provider}: ${backupInfo.category}). No unnecessary provider calls were sent.`,
      });
    }

    const primaryTimeoutMs = hasIndependentBackups
      ? Math.min(
          request.timeoutMs || (provider === 'gemini' ? 28000 : 24000),
          Math.max(12000, overallDeadlineMs - 16000)
        )
      : Math.min(request.timeoutMs || 30000, overallDeadlineMs - 2000);

    const adapter = this.getAdapter(provider);

    const routed = resolveRoutedRequestParams({
      operation,
      provider,
      requestedModel: request.model,
      routingMode,
      maxTokens: request.maxTokens,
      reasoningEffort: request.reasoningEffort,
      thinkingLevel: request.thinkingLevel,
    });

    const validatedPrimaryModel =
      provider === 'groq' || provider === 'gemini'
        ? validateModelSelection(provider, routed.model)
        : routed.model?.trim() || undefined;

    const model =
      provider === 'groq' && preferBackupModel && validatedPrimaryModel
        ? getBackupModelForProvider(provider, validatedPrimaryModel)
        : validatedPrimaryModel;

    const effectiveRequest: AIRequest = {
      ...request,
      operation,
      routingMode,
      maxTokens: routed.maxTokens,
      reasoningEffort: routed.reasoningEffort,
      thinkingLevel: routed.thinkingLevel,
      timeoutMs: primaryTimeoutMs,
      preferBackupModel,
      failedPrimaryModel: preferBackupModel ? validatedPrimaryModel : request.failedPrimaryModel,
      provider,
      model,
    };

    await enqueueCapturedAiRequest(effectiveRequest);

    try {
      let response = await adapter.execute(effectiveRequest);

      if (isFinishReasonTruncated(response.finishReason)) {
        let alreadyValidJsonOnConstrainedModel = false;
        if (request.responseFormat === 'json' && provider === 'groq') {
          const geminiReady = Boolean(
            this.adapters.get('gemini')?.isConfigured() && !isGeminiInCooldown()
          );
          if (!geminiReady) {
            try {
              extractAndParseJSON(response.text);
              alreadyValidJsonOnConstrainedModel = true;
            } catch {
              alreadyValidJsonOnConstrainedModel = false;
            }
          }
        }
        const remainingForRecovery = overallDeadlineMs - (Date.now() - startMs);
        if (!alreadyValidJsonOnConstrainedModel && remainingForRecovery >= 8000) {
          try {
            response = await this.recoverTruncatedResponse(
              adapter,
              provider,
              model || response.model,
              effectiveRequest,
              response,
              remainingForRecovery
            );
          } catch {
            // Preserve initial response if continuation retry hits transient limit
          }
        }
      }

      if (preemptiveFailoverFrom) {
        recordAiFailover({
          companyId: usageCtx?.companyId,
          fromProvider: preemptiveFailoverFrom,
          toProvider: response.provider,
          operation,
        });
        if (usageCtx?.requestId) {
          recordAiDiagnosticEvent({
            requestId: usageCtx.requestId,
            companyId: usageCtx.companyId,
            userId: usageCtx.userId,
            event: 'provider_failover',
            endpoint: usageCtx.endpoint,
            operation,
            provider: response.provider,
            model: response.model,
            durationMs: Date.now() - startMs,
            reason: `Preemptive failover from ${preemptiveFailoverFrom} (suspended/in cooldown) to ${response.provider}`,
          });
        }
        response = {
          ...response,
          failoverUsed: true,
          failoverFrom: preemptiveFailoverFrom,
        };
      }

      this.recordTelemetry(usageCtx, response, operation);
      return response;
    } catch (primaryErr: any) {
      // Never swallow or fail over explicit invalid model configuration errors
      if (
        primaryErr instanceof InvalidModelConfigError ||
        primaryErr?.code === 'AI_INVALID_MODEL_CONFIG'
      ) {
        recordAiCallFailure({
          companyId: usageCtx?.companyId,
          provider,
          model,
          operation,
        });
        throw primaryErr;
      }

      recordAiCallFailure({
        companyId: usageCtx?.companyId,
        provider,
        model,
        operation,
        is429: primaryErr?.status === 429,
      });

      if (usageCtx?.abortSignal?.aborted) {
        throw primaryErr;
      }
      const attemptedProviders = new Set<AIProvider>([provider]);
      const independentBackups = this.getConfiguredIndependentBackupAdapters(provider).filter(
        b => !attemptedProviders.has(b.provider)
      );
      const remainingBackupMs = overallDeadlineMs - (Date.now() - startMs);
      if (independentBackups.length === 0 || remainingBackupMs < 4000) {
        throw primaryErr;
      }

      let lastBackupErr: any = null;
      let lastBackupProvider: AIProvider | undefined;
      let failoverAttempts = 0;

      for (const backupAdapter of independentBackups) {
        if (usageCtx?.abortSignal?.aborted) break;
        if (attemptedProviders.has(backupAdapter.provider)) continue;
        attemptedProviders.add(backupAdapter.provider);

        // Check shared health/cooldown BEFORE calling ANY backup provider — never send requests to suspended providers
        if (this.isProviderInCooldown(backupAdapter.provider)) {
          const cd = this.getProviderStatus(backupAdapter.provider);
          lastBackupProvider = backupAdapter.provider;
          lastBackupErr = synthesizeErrorFromProviderStatus(backupAdapter.provider, cd);
          continue;
        }

        const budgetNow = overallDeadlineMs - (Date.now() - startMs);
        if (budgetNow < 3500) break;
        failoverAttempts += 1;
        lastBackupProvider = backupAdapter.provider;

        try {
          const backupRouted = resolveRoutedRequestParams({
            operation,
            provider: backupAdapter.provider,
            requestedModel: undefined,
            routingMode: 'smart',
            maxTokens: request.maxTokens,
            reasoningEffort: request.reasoningEffort,
            thinkingLevel: request.thinkingLevel,
          });
          const backupModel =
            backupAdapter.provider === 'groq' || backupAdapter.provider === 'gemini'
              ? validateModelSelection(backupAdapter.provider, backupRouted.model)
              : undefined;

          const backupResponse = await backupAdapter.execute({
            ...request,
            operation,
            provider: backupAdapter.provider,
            model: backupModel,
            preferBackupModel: backupAdapter.provider !== 'groq',
            maxTokens:
              backupAdapter.provider === 'groq'
                ? Math.min(backupRouted.maxTokens || request.maxTokens || 3200, 3200)
                : backupRouted.maxTokens || request.maxTokens,
            reasoningEffort: backupRouted.reasoningEffort,
            thinkingLevel: backupRouted.thinkingLevel,
            timeoutMs:
              backupAdapter.provider === 'gemini'
                ? Math.min(Math.max(request.timeoutMs || 26000, 10000), Math.max(6000, budgetNow))
                : Math.min(request.timeoutMs || 20000, Math.max(6000, budgetNow)),
          });

          recordAiFailover({
            companyId: usageCtx?.companyId,
            fromProvider: provider,
            toProvider: backupAdapter.provider,
            operation,
          });
          if (usageCtx?.requestId) {
            recordAiDiagnosticEvent({
              requestId: usageCtx.requestId,
              companyId: usageCtx.companyId,
              userId: usageCtx.userId,
              event: 'provider_failover',
              endpoint: usageCtx.endpoint,
              operation,
              provider: backupResponse.provider,
              model: backupResponse.model,
              durationMs: Date.now() - startMs,
              failoverAttempts,
              reason: `Reactive failover from ${provider} to ${backupAdapter.provider}`,
            });
          }

          const enriched: AIResponse = {
            ...backupResponse,
            failoverUsed: true,
            failoverFrom: provider,
          };
          this.recordTelemetry(usageCtx, enriched, operation);
          return enriched;
        } catch (backupErr: any) {
          recordAiCallFailure({
            companyId: usageCtx?.companyId,
            provider: backupAdapter.provider,
            operation,
            is429: backupErr?.status === 429,
          });
          lastBackupErr = backupErr;
        }
      }

      const primaryInfo = classifyProviderError(primaryErr);
      const backupInfo = classifyProviderError(lastBackupErr);

      const bothTimedOut =
        primaryInfo.category === 'timeout' && backupInfo.category === 'timeout';
      const bothRateLimited =
        (primaryInfo.category === 'rate_limited' ||
          primaryInfo.category === 'daily_quota_exhausted' ||
          primaryInfo.category === 'billing_limit_reached') &&
        (backupInfo.category === 'rate_limited' ||
          backupInfo.category === 'daily_quota_exhausted' ||
          backupInfo.category === 'billing_limit_reached');
      const bothNonRetryable = !primaryInfo.retryable && !backupInfo.retryable;

      // Respect real provider Retry-After ONLY — never invent arbitrary wait windows
      const retryCandidates = [primaryInfo.retryAfterSeconds, backupInfo.retryAfterSeconds].filter(
        (v): v is number => typeof v === 'number' && v > 0
      );
      const effectiveRetryAfterSeconds =
        retryCandidates.length > 0 ? Math.min(...retryCandidates) : undefined;

      if (usageCtx?.requestId) {
        recordAiDiagnosticEvent({
          requestId: usageCtx.requestId,
          companyId: usageCtx.companyId,
          userId: usageCtx.userId,
          event: 'provider_error',
          endpoint: usageCtx.endpoint,
          operation,
          provider,
          model,
          durationMs: Date.now() - startMs,
          code: 'AI_BOTH_PROVIDERS_UNAVAILABLE',
          errorCategory:
            backupInfo.category === 'billing_limit_reached' ||
            primaryInfo.category === 'billing_limit_reached'
              ? 'billing_limit_reached'
              : backupInfo.category === 'daily_quota_exhausted' ||
                primaryInfo.category === 'daily_quota_exhausted'
              ? 'daily_quota_exhausted'
              : primaryInfo.category,
          retryAfterSeconds: effectiveRetryAfterSeconds,
          failoverAttempts,
          reason: `Primary (${provider}: ${primaryInfo.category}) and backup (${lastBackupProvider || 'backup'}: ${backupInfo.category}) unavailable`,
        });
      }

      throw new AIUnavailableError({
        status: bothTimedOut ? 504 : bothRateLimited ? 429 : 502,
        retryable: !bothNonRetryable,
        primaryError: primaryInfo.message,
        backupError: backupInfo.message,
        primaryProvider: provider,
        primaryCategory: primaryInfo.category,
        primaryCode: primaryInfo.code,
        backupProvider: lastBackupProvider,
        backupCategory: backupInfo.category,
        backupCode: backupInfo.code,
        failoverAttempts,
        retryAfterSeconds: effectiveRetryAfterSeconds,
        message: `Both primary (${provider}) and backup (${lastBackupProvider || 'backup'}) AI providers failed: Primary: ${primaryInfo.message}. Backup: ${backupInfo.message}.`,
      });
    }
  }
}

export function createAIRouter(): AIRouter {
  return new AIRouter();
}

export const aiRouter = new AIRouter();

export {
  GroqAuthError,
  GroqModelUnavailableError,
  GroqRateLimitError,
  GroqTimeoutError,
  InvalidModelConfigError,
};

export function extractAndParseJSON<T = any>(rawText: string): T {
  const cleaned = rawText
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  const tryParse = (candidate: string): T => {
    try {
      return JSON.parse(candidate) as T;
    } catch {
      const noTrailingCommas = candidate.replace(/,\s*([}\]])/g, '$1');
      return JSON.parse(noTrailingCommas) as T;
    }
  };

  try {
    return tryParse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const firstBracket = cleaned.indexOf('[');
    let start = -1;
    let end = -1;
    if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
      start = firstBrace;
      end = cleaned.lastIndexOf('}');
    } else if (firstBracket !== -1) {
      start = firstBracket;
      end = cleaned.lastIndexOf(']');
    }
    if (start !== -1 && end > start) {
      const slice = cleaned.slice(start, end + 1);
      try {
        return tryParse(slice);
      } catch {
        // fall through to clear error
      }
    }
    throw new Error('AI response did not contain valid JSON.');
  }
}
