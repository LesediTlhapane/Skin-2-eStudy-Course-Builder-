import type { AIProvider } from '../../types.js';
import type { AIProviderAdapter, AIRequest, AIResponse } from './types.js';
import { geminiBackupProvider, openaiBackupProvider } from './backupProvider.js';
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
      this.adapters.get('openai')!,
    ];
    return candidates.filter(a => a && a.provider !== excludeProvider && a.isConfigured());
  }

  public resolveProvider(requested?: AIProvider): AIProvider {
    if (requested && this.adapters.has(requested) && this.adapters.get(requested)!.isConfigured()) {
      return requested;
    }
    return 'groq';
  }

  private recordTelemetry(usageCtx: ReturnType<typeof aiUsageContextStorage.getStore>, response: AIResponse) {
    if (usageCtx?.companyId) {
      void recordAiUsage({
        companyId: usageCtx.companyId,
        userId: usageCtx.userId,
        provider: response.provider,
        model: response.model,
        operation: usageCtx.operation,
        inputTokens: response.usage?.inputTokens,
        outputTokens: response.usage?.outputTokens,
      });
    }
  }

  public async execute(request: AIRequest): Promise<AIResponse> {
    const usageCtx = aiUsageContextStorage.getStore();
    const preferBackupModel = Boolean(request.preferBackupModel || usageCtx?.preferBackupModel);
    const provider = this.resolveProvider(request.provider);
    const adapter = this.getAdapter(provider);

    // Validate model config up front — invalid/deprecated model configs fail fast cleanly
    const validatedPrimaryModel =
      provider === 'groq'
        ? validateModelSelection('groq', request.model)
        : request.model?.trim() || getDefaultModelForProvider(provider);

    const model =
      provider === 'groq' && preferBackupModel
        ? getBackupModelForProvider(provider, validatedPrimaryModel)
        : validatedPrimaryModel;

    try {
      const response = await adapter.execute({
        ...request,
        preferBackupModel,
        failedPrimaryModel: preferBackupModel ? validatedPrimaryModel : request.failedPrimaryModel,
        provider,
        model,
      });
      this.recordTelemetry(usageCtx, response);
      return response;
    } catch (primaryErr: any) {
      // Never swallow or fail over explicit invalid model configuration errors
      if (primaryErr instanceof InvalidModelConfigError || primaryErr?.code === 'AI_INVALID_MODEL_CONFIG') {
        throw primaryErr;
      }

      // Check genuinely independent configured backup providers (Gemini / OpenAI)
      const independentBackups = this.getConfiguredIndependentBackupAdapters(provider);
      if (independentBackups.length === 0) {
        throw primaryErr;
      }

      let lastBackupErr: any = null;
      for (const backupAdapter of independentBackups) {
        try {
          const backupResponse = await backupAdapter.execute({
            ...request,
            provider: backupAdapter.provider,
            model: undefined,
            preferBackupModel: true,
            timeoutMs: Math.min(request.timeoutMs || 20000, 24000),
          });
          const enriched: AIResponse = {
            ...backupResponse,
            failoverUsed: true,
          };
          this.recordTelemetry(usageCtx, enriched);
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
