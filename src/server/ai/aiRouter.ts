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
} from './groqProvider.js';
import {
  InvalidModelConfigError,
  getBackupModelForProvider,
  getDefaultModelForProvider,
  validateModelSelection,
} from './modelRegistry.js';
import { aiUsageContextStorage, recordAiUsage } from '../supabaseAdmin.js';
import { resolveRoutedRequestParams } from './taskRouting.js';
import { recordAiCallSuccess } from './usageTelemetry.js';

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
  return normalized === 'LENGTH' || normalized === 'MAX_TOKENS' || normalized === 'MAX_OUTPUT_TOKENS';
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

  public getConfiguredIndependentBackupAdapters(excludeProvider: AIProvider): AIProviderAdapter[] {
    const candidates = this.backupAdaptersOverride ?? [
      this.adapters.get('gemini')!,
      this.adapters.get('groq')!,
      this.adapters.get('openai')!,
    ];
    return candidates.filter(a => a && a.provider !== excludeProvider && a.isConfigured());
  }

  public resolveProvider(
    requested?: AIProvider,
    taskCategory?: AIRequest['taskCategory']
  ): AIProvider {
    if (requested && this.adapters.has(requested) && this.adapters.get(requested)!.isConfigured()) {
      return requested;
    }
    if (
      !requested &&
      (taskCategory === 'long_form_content' || taskCategory === 'qa') &&
      this.adapters.get('gemini')?.isConfigured() &&
      !isGeminiInCooldown()
    ) {
      return 'gemini';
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

    // Attempt 1: If Groq truncated and Gemini is configured, escalate to Gemini with expanded token/timeout budget
    const geminiAdapter = this.adapters.get('gemini');
    if (provider !== 'gemini' && geminiAdapter?.isConfigured() && !request.preferBackupModel) {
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

    // Attempt 2: Continuation/expanded-budget retry on the working model (avoid re-calling a cooled-down primary)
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
    const overallDeadlineMs = Math.min(
      Math.max(request.timeoutMs ? request.timeoutMs + 18000 : 48000, 15000),
      49000
    );
    const usageCtx = aiUsageContextStorage.getStore();
    const operation = request.operation || usageCtx?.operation;
    const preferBackupModel = Boolean(request.preferBackupModel || usageCtx?.preferBackupModel);
    const provider = this.resolveProvider(request.provider, request.taskCategory);
    const adapter = this.getAdapter(provider);

    const routed = resolveRoutedRequestParams({
      operation,
      provider,
      requestedModel: request.model,
      routingMode: request.routingMode ?? usageCtx?.routingMode,
      maxTokens: request.maxTokens,
      reasoningEffort: request.reasoningEffort,
    });

    // Validate model config up front — invalid/deprecated model configs fail fast cleanly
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
      maxTokens: routed.maxTokens,
      reasoningEffort: routed.reasoningEffort,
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
          const geminiReady = Boolean(this.adapters.get('gemini')?.isConfigured() && !isGeminiInCooldown());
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

      this.recordTelemetry(usageCtx, response, operation);
      return response;
    } catch (primaryErr: any) {
      // Never swallow or fail over explicit invalid model configuration errors
      if (primaryErr instanceof InvalidModelConfigError || primaryErr?.code === 'AI_INVALID_MODEL_CONFIG') {
        throw primaryErr;
      }

      // Check genuinely independent configured backup providers (Gemini / OpenAI)
      const independentBackups = this.getConfiguredIndependentBackupAdapters(provider);
      const remainingBackupMs = overallDeadlineMs - (Date.now() - startMs);
      if (independentBackups.length === 0 || remainingBackupMs < 5000) {
        throw primaryErr;
      }

      let lastBackupErr: any = null;
      for (const backupAdapter of independentBackups) {
        const budgetNow = overallDeadlineMs - (Date.now() - startMs);
        if (budgetNow < 4000) break;
        try {
          const backupResponse = await backupAdapter.execute({
            ...request,
            provider: backupAdapter.provider,
            model: undefined,
            preferBackupModel: backupAdapter.provider !== 'groq',
            maxTokens:
              backupAdapter.provider === 'groq'
                ? Math.min(request.maxTokens || 3200, 3200)
                : request.maxTokens,
            timeoutMs:
              backupAdapter.provider === 'gemini'
                ? Math.min(Math.max(request.timeoutMs || 28000, 12000), Math.max(8000, budgetNow))
                : Math.min(request.timeoutMs || 20000, Math.max(6000, budgetNow)),
          });
          const enriched: AIResponse = {
            ...backupResponse,
            failoverUsed: true,
          };
          this.recordTelemetry(usageCtx, enriched, operation);
          return enriched;
        } catch (backupErr: any) {
          lastBackupErr = backupErr;
        }
      }

      const bothTimedOut =
        (primaryErr instanceof GroqTimeoutError || primaryErr?.status === 504) &&
        (lastBackupErr?.status === 504 || /timeout|timed out/i.test(String(lastBackupErr?.message || '')));
      const bothRateLimited =
        (primaryErr instanceof GroqRateLimitError || primaryErr?.status === 429) &&
        lastBackupErr?.status === 429;

      throw new AIUnavailableError({
        status: bothTimedOut ? 504 : bothRateLimited ? 429 : 502,
        retryable: true,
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

export { GroqAuthError, GroqModelUnavailableError, GroqRateLimitError, GroqTimeoutError, InvalidModelConfigError };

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
