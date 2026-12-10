import type { AIProvider } from '../../types.js';
import type { AIProviderAdapter, AIRequest, AIResponse } from './types.js';
import { geminiBackupProvider, openaiBackupProvider } from './backupProvider.js';
import { isGeminiInCooldown } from './geminiProvider.js';
import {
  groqProvider,
  GroqAuthError,
  GroqModelUnavailableError,
  GroqRateLimitError,
  GroqTimeoutError,
  isGroqFullyCooledDown,
} from './groqProvider.js';
import {
  InvalidModelConfigError,
  getBackupModelForProvider,
  getDefaultModelForProvider,
  validateModelSelection,
} from './modelRegistry.js';
import { aiUsageContextStorage, recordAiUsage } from '../supabaseAdmin.js';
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

export class AIUnavailableError extends Error {
  status: number;
  code = 'AI_BOTH_PROVIDERS_UNAVAILABLE';
  retryable: boolean;
  backupAlreadyAttempted = true;
  primaryError: string;
  backupError: string;

  constructor(params: {
    message: string;
    status?: number;
    retryable?: boolean;
    primaryError: string;
    backupError: string;
  }) {
    super(params.message);
    this.name = 'AIUnavailableError';
    this.status = params.status ?? 502;
    this.retryable = params.retryable ?? true;
    this.primaryError = params.primaryError;
    this.backupError = params.backupError;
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

class AIRouter {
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

  private isProviderInCooldown(provider: AIProvider): boolean {
    if (provider === 'gemini') return isGeminiInCooldown();
    if (provider === 'groq') return isGroqFullyCooledDown();
    return false;
  }

  public getConfiguredIndependentBackupAdapters(excludeProvider: AIProvider): AIProviderAdapter[] {
    const candidates =
      this.backupAdaptersOverride ??
      (excludeProvider === 'gemini'
        ? [this.adapters.get('groq')!, this.adapters.get('openai')!]
        : [this.adapters.get('gemini')!, this.adapters.get('groq')!, this.adapters.get('openai')!]);
    return candidates.filter(a => a && a.provider !== excludeProvider && a.isConfigured());
  }

  /**
   * Resolves the active primary provider using centralised task-based routing:
   * - `routingMode === 'manual'` with an explicit configured `requested` provider honors manual choice.
   * - `routingMode === 'smart'` (or omitted `requested`) routes via `taskRouting.ts`:
   *   Gemini Flash primary for heavy course/assessment/content/QA tasks, Groq primary for lightweight tasks,
   *   automatically falling over to the healthy secondary provider if the preferred one is unconfigured or in cooldown.
   * - Explicit `requested` without `routingMode` (direct API / test calls) honors `requested` when configured.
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
    if (isConfigured(preferred)) {
      return preferred;
    }
    if (isConfigured(secondary)) {
      return secondary;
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

    // Attempt 1: If Groq truncated and Gemini is configured & healthy, escalate to Gemini with expanded token/timeout budget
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

    // Attempt 2: Continuation/expanded-budget retry on the working model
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
    const usageCtx = aiUsageContextStorage.getStore();
    const operation = request.operation || usageCtx?.operation;
    const routingMode = request.routingMode ?? usageCtx?.routingMode;
    const preferBackupModel = Boolean(request.preferBackupModel || usageCtx?.preferBackupModel);

    // Track whether smart routing pre-emptively bypassed a cooled-down preferred provider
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

    const hasIndependentBackups =
      this.getConfiguredIndependentBackupAdapters(provider).length > 0;
    // When an independent secondary provider is configured, reserve >=16s of the 48s budget
    // so Gemini timing out cannot starve Groq failover and trigger a 60s Vercel 504.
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

    // Validate model config up front — invalid/deprecated model configs fail fast cleanly (400)
    const validatedPrimaryModel =
      provider === 'groq' || provider === 'gemini'
        ? validateModelSelection(provider, routed.model)
        : routed.model?.trim() || getDefaultModelForProvider(provider);

    const model =
      provider === 'groq' && preferBackupModel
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
              model,
              effectiveRequest,
              response,
              remainingForRecovery
            );
          } catch {
            // Preserve initial response if continuation retry hits transient limit; caller validates JSON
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
            reason: `Preemptive failover from ${preemptiveFailoverFrom} (in cooldown) to ${response.provider}`,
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

      // Automatic failover to configured independent secondary provider (Gemini <-> Groq <-> OpenAI)
      if (usageCtx?.abortSignal?.aborted) {
        throw primaryErr;
      }
      const independentBackups = this.getConfiguredIndependentBackupAdapters(provider);
      const remainingBackupMs = overallDeadlineMs - (Date.now() - startMs);
      if (independentBackups.length === 0 || remainingBackupMs < 4000) {
        throw primaryErr;
      }

      let lastBackupErr: any = null;
      for (const backupAdapter of independentBackups) {
        if (usageCtx?.abortSignal?.aborted) break;
        const budgetNow = overallDeadlineMs - (Date.now() - startMs);
        if (budgetNow < 3500) break;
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

      const bothTimedOut =
        (primaryErr instanceof GroqTimeoutError || primaryErr?.status === 504) &&
        (lastBackupErr?.status === 504 ||
          /timeout|timed out/i.test(String(lastBackupErr?.message || '')));
      const bothRateLimited =
        (primaryErr instanceof GroqRateLimitError || primaryErr?.status === 429) &&
        lastBackupErr?.status === 429;
      const bothAuthFailed =
        (primaryErr?.code === 'AI_PROVIDER_AUTH_FAILED' ||
          primaryErr?.status === 401 ||
          primaryErr instanceof GroqAuthError) &&
        (lastBackupErr?.code === 'AI_PROVIDER_AUTH_FAILED' ||
          lastBackupErr?.status === 401 ||
          lastBackupErr instanceof GroqAuthError);

      throw new AIUnavailableError({
        status: bothTimedOut ? 504 : bothRateLimited ? 429 : 502,
        retryable: !bothAuthFailed,
        primaryError: String(primaryErr?.message || 'Primary AI provider unavailable.'),
        backupError: String(lastBackupErr?.message || 'Backup AI provider unavailable.'),
        message: `Both primary (${provider}) and backup AI providers failed: Primary: ${String(
          primaryErr?.message || 'unavailable'
        )}. Backup: ${String(lastBackupErr?.message || 'unavailable')}.`,
      });
    }
  }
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
