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

export { getGroqApiKeys };

export const GROQ_BACKUP_MODELS = [SECONDARY_GROQ_MODEL];

export class GroqRateLimitError extends Error {
  status = 429;
  code = 'AI_PROVIDER_RATE_LIMIT';
  retryAfterSeconds: number;
  backupAlreadyAttempted: boolean;
  retryable = true;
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
  retryable = false;
  constructor(message = 'Groq API authentication failed. Please check configured Groq API keys.') {
    super(message);
    this.name = 'GroqAuthError';
  }
}

export class GroqModelUnavailableError extends Error {
  status = 502;
  code = 'AI_MODEL_UNAVAILABLE';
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
  if (isDeprecatedModelId(model)) return true;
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

function setModelKeyCooldown(
  apiKey: string,
  model: string,
  waitMs: number,
  explicitHint = false
): void {
  const minMs = explicitHint ? 900 : 3500;
  const clamped = Math.min(Math.max(waitMs, minMs), 60000);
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
    msg.includes('rate_limit_exceeded') ||
    msg.includes('tpm') ||
    msg.includes('tokens per minute') ||
    msg.includes('quota')
  );
}

function isAccountWideRateLimit(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('organization') ||
    msg.includes('org_') ||
    /\borg\s+(?:rate|limit|quota)\b/.test(msg) ||
    msg.includes('account limit') ||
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

    const startTime = Date.now();
    // Bounded invocation budget so serverless handlers return structured JSON well before 60s proxy timeouts
    const totalBudgetMs = Math.min(Math.max(request.timeoutMs || 28000, 8000), 45000);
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

    // Never default to 8192 unless explicitly requested; reserving 8192 tokens blows 6K-8K TPM limits immediately
    const requestedMaxTokens = Math.min(Math.max(request.maxTokens || 3200, 256), 8192);

    let lastError: any = null;
    let sawRateLimit = false;
    let sawAccountWideRateLimit = false;
    let sawAuthError = false;
    let sawTimeoutError = false;
    let sawModelUnavailableError = false;
    let minSuggestedWaitMs = Number.POSITIVE_INFINITY;
    const triedModels = new Set<string>();
    const deadKeys = new Set<string>();
    const unavailableModels = new Set<string>();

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
      const controller = new AbortController();
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const isGptOssModel = model.startsWith('openai/gpt-oss-');
      const gptOssReasoningEffort: 'low' | 'medium' | 'high' =
        request.reasoningEffort === 'medium' || request.reasoningEffort === 'high'
          ? request.reasoningEffort
          : 'low';
      const callPromise = groq.chat.completions.create(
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
          throw new Error('Groq returned an empty response.');
        }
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

    // If every primary/secondary pair is already in cooldown, check ready high-TPM pairs or wait brief cooldowns (<= 6.5s)
    let executionPairs = readyPairs;
    if (readyPairs.length === 0) {
      if (readyHighTpmPairs.length > 0 && cooledPairs.length > 0 && !isModelMarkedUnavailable(primaryModel)) {
        // Avoid bypassing explicit 404/unavailable tests when a non-standard model like qwen was requested explicitly
        const explicitNonStandardReady = modelsToTry[0] !== primaryModel || isDeprecatedModelId(primaryModel);
        if (!explicitNonStandardReady) {
          executionPairs = readyHighTpmPairs;
        }
      }
      if (executionPairs.length === 0 && cooledPairs.length > 0) {
        const soonestCooldownMs = getCooldownRemainingMs(cooledPairs[0].apiKey, cooledPairs[0].model);
        const rem = deadline - Date.now();
        if (soonestCooldownMs > 0 && soonestCooldownMs <= 6500 && rem > soonestCooldownMs + 4500) {
          await new Promise(resolve => setTimeout(resolve, soonestCooldownMs + 250));
          executionPairs = cooledPairs.slice(0, 1);
        } else {
          const retrySec = Math.min(Math.max(Math.ceil(soonestCooldownMs / 1000), 3), 30);
          throw new GroqRateLimitError(
            `Groq Cloud rate limit active across available models. Please retry in ${retrySec}s.`,
            retrySec,
            true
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
        if (deadKeys.has(apiKey) || unavailableModels.has(model)) continue;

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
        const baseMaxTokens = maxTokensCap
          ? Math.min(requestedMaxTokens, maxTokensCap)
          : requestedMaxTokens;
        const effectiveMaxTokens =
          sawRateLimit && baseMaxTokens > 2200
            ? Math.min(baseMaxTokens, 2200)
            : baseMaxTokens;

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

          // 4. 413 / per-request TPM exceeded: shrink max_tokens once immediately
          let activeErr: any = err;
          if (isRequestTooLargeError(activeErr) && effectiveMaxTokens > 1500) {
            const remCompact = deadline - Date.now();
            if (remCompact > 4500) {
              try {
                return await runCall(
                  apiKey,
                  model,
                  true,
                  Math.min(12000, remCompact - 500),
                  isBackupAttempt,
                  Math.max(1000, Math.min(1500, Math.floor(effectiveMaxTokens * 0.55)))
                );
              } catch (compactErr: any) {
                lastError = compactErr;
                activeErr = compactErr;
              }
            }
          }

          // 5. 429 Rate limit: respect Retry-After and avoid flooding the same account across multiple retries
          if (isRateLimitOrSizeError(activeErr)) {
            sawRateLimit = true;
            const waitHint = parseRetryDelayMs(activeErr);
            if (waitHint > 0) {
              minSuggestedWaitMs = Math.min(minSuggestedWaitMs, waitHint);
            }
            setModelKeyCooldown(apiKey, model, waitHint || 6500, waitHint > 0);
            // Do not treat another model on the exact same account as a fallback when error explicitly flags org/account limit
            if (isAccountWideRateLimit(activeErr)) {
              sawAccountWideRateLimit = true;
              if (orderedKeys.length <= 1) {
                break;
              }
            }
            continue;
          }

          // 6. 502 / 503 / 504 / Timeout: switch immediately on timeout when other models/keys remain; bounded backoff for fast 502/503s
          if (isRetryableTransient(activeErr)) {
            const timedOut = isTimeoutError(activeErr);
            if (timedOut) {
              sawTimeoutError = true;
              if (hasRemainingCandidates) {
                continue;
              }
            }
            if (transientRetriesUsed < 2) {
              const backoffMs = 450 * Math.pow(2, transientRetriesUsed);
              const remRetry = deadline - Date.now();
              const minBudgetForRetry = timedOut ? 9000 : 5000;
              if (remRetry > backoffMs + minBudgetForRetry) {
                transientRetriesUsed++;
                await new Promise(resolve => setTimeout(resolve, backoffMs));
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
                    if (waitHint2 > 0) minSuggestedWaitMs = Math.min(minSuggestedWaitMs, waitHint2);
                    setModelKeyCooldown(apiKey, model, waitHint2 || 6500, waitHint2 > 0);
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

    const primaryLoopResult = await runExecutionLoop(executionPairs);
    if (primaryLoopResult) return primaryLoopResult;

    // 7. If primary/secondary hit per-model 429/413 TPM limits (not 404, not org-wide), try higher-TPM Groq models
    if (
      sawRateLimit &&
      !sawAccountWideRateLimit &&
      deadKeys.size < orderedKeys.length &&
      deadline - Date.now() >= 4500
    ) {
      const untriedHighTpmPairs = readyHighTpmPairs.filter(
        p => !triedModels.has(p.model) && !deadKeys.has(p.apiKey) && !unavailableModels.has(p.model)
      );
      if (untriedHighTpmPairs.length > 0) {
        const highTpmResult = await runExecutionLoop(untriedHighTpmPairs, 2600);
        if (highTpmResult) return highTpmResult;
      }
    }

    // 8. If all Groq models hit a BRIEF rate limit (<= 6.5s, e.g. "retry in 3s") and budget remains, wait once and retry cleanly
    if (
      sawRateLimit &&
      !sawAccountWideRateLimit &&
      deadKeys.size < orderedKeys.length
    ) {
      const candidatePool = [
        ...executionPairs,
        ...readyHighTpmPairs,
      ].filter(p => !deadKeys.has(p.apiKey) && !unavailableModels.has(p.model));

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
        Number.isFinite(briefWaitMs) &&
        briefWaitMs > 0 &&
        briefWaitMs <= 6500 &&
        remBudget > briefWaitMs + 5000
      ) {
        await new Promise(resolve => setTimeout(resolve, Math.min(briefWaitMs + 300, 6800)));
        const remAfterWait = deadline - Date.now();
        if (remAfterWait >= 4500) {
          try {
            return await runCall(
              soonestPoolPair.apiKey,
              soonestPoolPair.model,
              true,
              Math.min(20000, remAfterWait - 400),
              true,
              Math.min(requestedMaxTokens, 2000)
            );
          } catch (retryErr: any) {
            lastError = retryErr;
            if (isRateLimitOrSizeError(retryErr)) {
              const waitHint3 = parseRetryDelayMs(retryErr);
              if (waitHint3 > 0) minSuggestedWaitMs = Math.min(minSuggestedWaitMs, waitHint3);
              setModelKeyCooldown(
                soonestPoolPair.apiKey,
                soonestPoolPair.model,
                waitHint3 || 6500,
                waitHint3 > 0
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

    if (deadKeys.size >= orderedKeys.length || (sawAuthError && !sawRateLimit && !sawTimeoutError)) {
      throw new GroqAuthError('Groq API authentication failed. Please check GROQ_API_KEY.');
    }

    if (unavailableModels.size >= modelsToTry.length) {
      throw new GroqModelUnavailableError(
        `Configured Groq model(s) unavailable (${Array.from(unavailableModels).join(', ') || primaryModel}). Check model configuration.`,
        Array.from(unavailableModels),
        backupAlreadyAttempted
      );
    }

    if (sawRateLimit || isRateLimitOrSizeError(lastError) || (sawModelUnavailableError && cooledPairs.length > 0)) {
      const soonestCooledMs =
        cooledPairs.length > 0
          ? getCooldownRemainingMs(cooledPairs[0].apiKey, cooledPairs[0].model)
          : Number.POSITIVE_INFINITY;
      const effectiveWaitMs = Math.min(minSuggestedWaitMs, soonestCooledMs);
      const retryAfterSec = Number.isFinite(effectiveWaitMs) && effectiveWaitMs > 0
        ? Math.min(Math.max(Math.ceil(effectiveWaitMs / 1000), 3), 30)
        : 6;
      throw new GroqRateLimitError(
        backupAlreadyAttempted
          ? `Groq Cloud rate limit reached across primary and secondary models. Please retry in ${retryAfterSec}s.`
          : `Groq Cloud rate limit reached. Please retry in ${retryAfterSec}s.`,
        retryAfterSec,
        backupAlreadyAttempted
      );
    }

    if (sawModelUnavailableError && !sawTimeoutError) {
      throw new GroqModelUnavailableError(
        `Configured Groq model(s) unavailable (${Array.from(unavailableModels).join(', ') || primaryModel}). Check model configuration.`,
        Array.from(unavailableModels),
        backupAlreadyAttempted
      );
    }

    if (sawTimeoutError || isTimeoutError(lastError)) {
      throw new GroqTimeoutError(
        `Groq AI request timed out (${msg}).`,
        backupAlreadyAttempted
      );
    }

    throw new Error(`Groq error: ${msg}`);
  }
}

export const groqProvider = new GroqProvider();
