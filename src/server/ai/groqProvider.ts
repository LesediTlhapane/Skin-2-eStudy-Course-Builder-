import Groq from 'groq-sdk';
import type { AIProviderAdapter, AIRequest, AIResponse } from './types.js';

const PLACEHOLDER_KEYS = new Set([
  'MY_GROQ_API_KEY',
  'MY_SECOND_GROQ_API_KEY',
  'MY_BACKUP_GROQ_API_KEY',
  'YOUR_GROQ_API_KEY',
]);

export function getGroqApiKeys(): string[] {
  const rawSources = [
    process.env.GROQ_API_KEY,
    process.env.GROQ_API_KEY_2,
    process.env.GROQ_BACKUP_API_KEY,
    process.env.GROQ_API_KEY_BACKUP,
    process.env.GROQ_API_KEYS,
  ];
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawSources) {
    if (!raw || typeof raw !== 'string') continue;
    const parts = raw
      .split(/[,;\s]+/)
      .map(s => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      if (part.length > 10 && !PLACEHOLDER_KEYS.has(part) && !seen.has(part)) {
        seen.add(part);
        keys.push(part);
      }
    }
  }
  return keys;
}

export const GROQ_BACKUP_MODELS = [
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'llama-3.3-70b-versatile',
  'openai/gpt-oss-20b',
  'qwen/qwen3-32b',
  'llama-3.1-8b-instant',
];

const GROQ_FALLBACK_ORDER = [
  'openai/gpt-oss-120b',
  ...GROQ_BACKUP_MODELS,
];

export class GroqRateLimitError extends Error {
  status = 429;
  retryAfterSeconds: number;
  backupAlreadyAttempted: boolean;
  constructor(message: string, retryAfterSeconds = 6, backupAlreadyAttempted = false) {
    super(message);
    this.name = 'GroqRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
    this.backupAlreadyAttempted = backupAlreadyAttempted;
  }
}

export class GroqAuthError extends Error {
  status = 502;
  code = 'AI_PROVIDER_AUTH_FAILED';
  constructor(message = 'Groq API authentication failed. Please check configured Groq API keys.') {
    super(message);
    this.name = 'GroqAuthError';
  }
}

const INVALID_KEY_TTL_MS = 5 * 60_000;
const UNAVAILABLE_MODEL_TTL_MS = 10 * 60_000;

// Tracks temporary 429 cooldown windows per (apiKey + model), invalid API keys, and 404/decommissioned models
const modelKeyCooldowns = new Map<string, number>();
const invalidKeyCooldowns = new Map<string, number>();
const unavailableModelCooldowns = new Map<string, number>();

export function clearGroqCooldownsForTest(): void {
  modelKeyCooldowns.clear();
  invalidKeyCooldowns.clear();
  unavailableModelCooldowns.clear();
}

function keyFingerprint(apiKey: string): string {
  return apiKey.slice(-12);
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
  const until = unavailableModelCooldowns.get(model) || 0;
  if (until <= Date.now()) {
    if (until > 0) unavailableModelCooldowns.delete(model);
    return false;
  }
  return true;
}

function markModelUnavailable(model: string): void {
  unavailableModelCooldowns.set(model, Date.now() + UNAVAILABLE_MODEL_TTL_MS);
}

function getCooldownRemainingMs(apiKey: string, model: string): number {
  const key = cooldownKey(apiKey, model);
  const until = modelKeyCooldowns.get(key) || 0;
  const rem = until - Date.now();
  if (rem <= 0) {
    if (until > 0) modelKeyCooldowns.delete(key);
    return 0;
  }
  return rem;
}

function setModelKeyCooldown(apiKey: string, model: string, waitMs: number): void {
  const clamped = Math.min(Math.max(waitMs, 3500), 60000);
  modelKeyCooldowns.set(cooldownKey(apiKey, model), Date.now() + clamped);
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
  return (
    status === 413 ||
    msg.includes('413') ||
    msg.includes('request too large') ||
    msg.includes('reduce your message') ||
    (msg.includes('requested') && msg.includes('limit') && msg.includes('tpm'))
  );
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
    msg.includes('tpm') ||
    msg.includes('tokens per minute') ||
    msg.includes('quota')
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

function isRetryableTransient(err: any): boolean {
  const status = err?.status || err?.statusCode;
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('econnreset') ||
    msg.includes('service unavailable')
  );
}

function parseRetryDelayMs(err: any): number {
  const headerVal =
    err?.headers?.get?.('retry-after') ??
    err?.headers?.['retry-after'] ??
    err?.headers?.['retry-after-ms'];
  if (headerVal) {
    const num = Number(headerVal);
    if (!Number.isNaN(num) && num > 0) {
      return num > 100 ? num : num * 1000;
    }
  }
  const msg = String(err?.message || '');
  const match = msg.match(/try again in\s+([\d.]+)\s*(ms|s)\b/i);
  if (match) {
    const val = Number(match[1]);
    if (!Number.isNaN(val)) {
      return match[2].toLowerCase() === 'ms' ? val : val * 1000;
    }
  }
  return 0;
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
    const apiKeys = getGroqApiKeys();
    if (apiKeys.length === 0) {
      throw new GroqAuthError('GROQ_API_KEY is not configured in environment secrets.');
    }

    const activeKeys = apiKeys.filter(k => !isKeyMarkedInvalid(k));
    if (activeKeys.length === 0) {
      throw new GroqAuthError('Groq API authentication failed. Please check GROQ_API_KEY.');
    }

    const startTime = Date.now();
    // Cap overall invocation under 45s so Vercel serverless functions return clean JSON before 60s 504
    const totalBudgetMs = Math.min(Math.max(request.timeoutMs || 45000, 10000), 48000);
    const deadline = startTime + totalBudgetMs;

    const primaryModel = request.model?.trim() || 'openai/gpt-oss-120b';
    const envBackupModel = String(process.env.GROQ_BACKUP_MODEL || '').trim();
    const rawBackupList = [
      ...(envBackupModel ? [envBackupModel] : []),
      ...GROQ_BACKUP_MODELS,
    ];

    const excludedPrimary = request.failedPrimaryModel?.trim();
    const candidateModels = Array.from(
      new Set(
        request.preferBackupModel
          ? [
              primaryModel,
              ...rawBackupList,
              ...GROQ_FALLBACK_ORDER,
            ].filter(m => !excludedPrimary || m !== excludedPrimary)
          : [primaryModel, ...rawBackupList, ...GROQ_FALLBACK_ORDER]
      )
    );
    const modelsToTry = candidateModels.filter(m => !isModelMarkedUnavailable(m));
    const effectiveModelsToTry =
      modelsToTry.length > 0
        ? modelsToTry
        : candidateModels.slice(0, 1);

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

    // Never default to 8192 unless explicitly requested; reserving 8192 tokens blows 6K-8K TPM limits immediately
    const requestedMaxTokens = Math.min(Math.max(request.maxTokens || 3200, 256), 8192);

    let lastError: any = null;
    let sawRateLimit = false;
    let sawAuthError = false;
    let minSuggestedWaitMs = Number.POSITIVE_INFINITY;
    const triedModels = new Set<string>();

    const runCall = async (
      apiKey: string,
      model: string,
      useJsonMode: boolean,
      attemptTimeoutMs: number,
      isBackupAttempt: boolean,
      maxTokensOverride?: number
    ): Promise<AIResponse> => {
      triedModels.add(model);
      const groq = new Groq({ apiKey });
      const callPromise = groq.chat.completions.create({
        model,
        messages,
        temperature: typeof request.temperature === 'number' ? request.temperature : 0.25,
        max_tokens: maxTokensOverride ?? requestedMaxTokens,
        ...(useJsonMode && request.responseFormat === 'json'
          ? { response_format: { type: 'json_object' } }
          : {}),
      });
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`Groq request timed out after ${Math.round(attemptTimeoutMs / 1000)}s`)),
          attemptTimeoutMs
        )
      );
      const completion = await Promise.race([callPromise, timeoutPromise]);
      const text = completion.choices?.[0]?.message?.content || '';
      if (!text.trim()) {
        throw new Error('Groq returned an empty response.');
      }
      return {
        text,
        provider: 'groq' as const,
        model,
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
    };

    const deadKeys = new Set<string>();
    const unavailableModels = new Set<string>();

    // Build ordered (model, key) candidate pairs, prioritizing pairs NOT currently in 429 cooldown
    const allPairs: Array<{ model: string; apiKey: string; mIdx: number; kIdx: number }> = [];
    for (let mIdx = 0; mIdx < effectiveModelsToTry.length; mIdx++) {
      for (let kIdx = 0; kIdx < orderedKeys.length; kIdx++) {
        allPairs.push({ model: effectiveModelsToTry[mIdx], apiKey: orderedKeys[kIdx], mIdx, kIdx });
      }
    }

    const readyPairs = allPairs.filter(p => getCooldownRemainingMs(p.apiKey, p.model) === 0);
    const cooledPairs = allPairs
      .filter(p => getCooldownRemainingMs(p.apiKey, p.model) > 0)
      .sort(
        (a, b) =>
          getCooldownRemainingMs(a.apiKey, a.model) - getCooldownRemainingMs(b.apiKey, b.model)
      );

    // If every pair is already in short cooldown from an earlier call, ONLY wait when Retry-After fits comfortably in budget
    if (readyPairs.length === 0 && cooledPairs.length > 0) {
      const soonestCooldownMs = getCooldownRemainingMs(cooledPairs[0].apiKey, cooledPairs[0].model);
      const rem = deadline - Date.now();
      if (soonestCooldownMs > 0 && soonestCooldownMs <= 8000 && rem > soonestCooldownMs + 5000) {
        await new Promise(resolve => setTimeout(resolve, soonestCooldownMs + 200));
      } else if (soonestCooldownMs > 8000 || rem <= soonestCooldownMs + 5000) {
        const retrySec = Math.min(Math.max(Math.ceil(soonestCooldownMs / 1000), 3), 30);
        throw new GroqRateLimitError(
          `Groq Cloud rate limit active across available models. Please retry in ${retrySec}s.`,
          retrySec,
          true
        );
      }
    }

    const executionPairs = readyPairs.length > 0 ? readyPairs : cooledPairs.slice(0, 2);

    for (let idx = 0; idx < executionPairs.length; idx++) {
      const { model, apiKey, kIdx } = executionPairs[idx];
      if (deadKeys.has(apiKey) || unavailableModels.has(model)) continue;

      const remaining = deadline - Date.now();
      if (remaining < 3500) break;

      const hasRemainingCandidates = idx < executionPairs.length - 1;
      const maxPerAttempt = hasRemainingCandidates ? 15000 : 22000;
      const perModelTimeout = Math.min(maxPerAttempt, remaining - 500);
      const isBackupAttempt =
        Boolean(request.preferBackupModel) || model !== primaryModel || kIdx > 0;
      const effectiveMaxTokens =
        sawRateLimit && requestedMaxTokens > 2200
          ? Math.min(requestedMaxTokens, 2200)
          : requestedMaxTokens;

      try {
        return await runCall(apiKey, model, true, perModelTimeout, isBackupAttempt, effectiveMaxTokens);
      } catch (err: any) {
        lastError = err;
        if (isAuthFailureError(err)) {
          sawAuthError = true;
          deadKeys.add(apiKey);
          markKeyInvalid(apiKey);
          continue;
        }

        // If strict JSON mode rejected, retry once without response_format
        if (isJsonValidationError(err)) {
          const remAfter = deadline - Date.now();
          if (remAfter > 4000) {
            try {
              return await runCall(
                apiKey,
                model,
                false,
                Math.min(15000, remAfter - 500),
                isBackupAttempt,
                effectiveMaxTokens
              );
            } catch (err2: any) {
              lastError = err2;
              if (isAuthFailureError(err2)) {
                sawAuthError = true;
                deadKeys.add(apiKey);
                markKeyInvalid(apiKey);
              }
            }
          }
          continue;
        }

        if (isModelUnavailableError(err)) {
          unavailableModels.add(model);
          markModelUnavailable(model);
          continue;
        }

        // If 413 / per-request TPM exceeded, retry immediately once with slimmer max_tokens before failing over
        let activeErr: any = err;
        if (isRequestTooLargeError(activeErr) && effectiveMaxTokens > 1600) {
          const remCompact = deadline - Date.now();
          if (remCompact > 4500) {
            try {
              return await runCall(
                apiKey,
                model,
                true,
                Math.min(15000, remCompact - 500),
                isBackupAttempt,
                Math.max(1000, Math.min(1600, Math.floor(effectiveMaxTokens * 0.55)))
              );
            } catch (compactErr: any) {
              lastError = compactErr;
              activeErr = compactErr;
            }
          }
        }

        if (isRateLimitOrSizeError(activeErr)) {
          sawRateLimit = true;
          const waitHint = parseRetryDelayMs(activeErr);
          if (waitHint > 0) {
            minSuggestedWaitMs = Math.min(minSuggestedWaitMs, waitHint);
          }
          setModelKeyCooldown(apiKey, model, waitHint || 6500);
          continue;
        }

        if (isRetryableTransient(activeErr)) {
          const remRetry = deadline - Date.now();
          if (remRetry > 5000 && !hasRemainingCandidates) {
            await new Promise(resolve => setTimeout(resolve, 600));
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
            }
          }
          continue;
        }
      }
    }

    // Controlled second-pass retry ONLY when provider gave a short Retry-After <= 8s that fits comfortably within deadline
    const liveKeys = orderedKeys.filter(k => !deadKeys.has(k));
    const liveBackupModels = rawBackupList.filter(
      m => !unavailableModels.has(m) && !isModelMarkedUnavailable(m)
    );
    if (
      sawRateLimit &&
      liveKeys.length > 0 &&
      liveBackupModels.length > 0 &&
      Number.isFinite(minSuggestedWaitMs) &&
      minSuggestedWaitMs <= 8000
    ) {
      const waitMs = Math.max(minSuggestedWaitMs + 250, 2000);
      const remaining = deadline - Date.now();
      if (remaining > waitMs + 5000) {
        await new Promise(resolve => setTimeout(resolve, waitMs));
        const compactRetryMaxTokens = Math.min(requestedMaxTokens, 1800);
        for (const fallbackModel of liveBackupModels.slice(0, 2)) {
          const key = liveKeys[0];
          const rem = deadline - Date.now();
          if (rem < 4000) break;
          try {
            return await runCall(
              key,
              fallbackModel,
              true,
              Math.min(15000, rem - 300),
              true,
              compactRetryMaxTokens
            );
          } catch (retryErr: any) {
            lastError = retryErr;
            if (isAuthFailureError(retryErr)) {
              deadKeys.add(key);
              markKeyInvalid(key);
            } else if (isModelUnavailableError(retryErr)) {
              unavailableModels.add(fallbackModel);
              markModelUnavailable(fallbackModel);
            } else if (isRateLimitOrSizeError(retryErr)) {
              const retryHint = parseRetryDelayMs(retryErr);
              if (retryHint > 0) {
                minSuggestedWaitMs = Math.min(minSuggestedWaitMs, retryHint);
              }
              setModelKeyCooldown(key, fallbackModel, retryHint || 10000);
            }
          }
        }
      }
    }

    const msg = lastError?.message || 'Unknown Groq API error';
    if (deadKeys.size >= orderedKeys.length || (sawAuthError && !sawRateLimit)) {
      throw new GroqAuthError('Groq API authentication failed. Please check GROQ_API_KEY.');
    }
    if (sawRateLimit || isRateLimitOrSizeError(lastError)) {
      const retryAfterSec = Number.isFinite(minSuggestedWaitMs)
        ? Math.min(Math.max(Math.ceil(minSuggestedWaitMs / 1000), 3), 30)
        : 6;
      const backupAlreadyAttempted = triedModels.size > 1 || Boolean(request.preferBackupModel);
      throw new GroqRateLimitError(
        backupAlreadyAttempted
          ? `Groq Cloud rate limit reached across primary and backup models. Please retry in ${retryAfterSec}s.`
          : `Groq Cloud rate limit reached. Please retry in ${retryAfterSec}s.`,
        retryAfterSec,
        backupAlreadyAttempted
      );
    }
    throw new Error(`Groq error: ${msg}`);
  }
}

export const groqProvider = new GroqProvider();
