import type {
  AiProviderOrchestrationStatus,
  AiUsageStatsReport,
  AssessmentItem,
  CourseProject,
  SourceDocument,
} from '../types';

let authGetters: {
  getAccessToken: () => string | null;
  getCompanyId: () => string | null;
} = {
  getAccessToken: () => null,
  getCompanyId: () => null,
};

export function setApiAuthContext(getters: {
  getAccessToken: () => string | null;
  getCompanyId: () => string | null;
}): void {
  authGetters = getters;
}

export function buildTenantHeaders(extraHeaders?: HeadersInit): Headers {
  const headers = new Headers(extraHeaders || {});
  const token = authGetters.getAccessToken();
  const companyId = authGetters.getCompanyId();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (companyId && !headers.has('X-Company-Id')) {
    headers.set('X-Company-Id', companyId);
  }
  return headers;
}

export async function apiFetch(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  const headers = buildTenantHeaders(init.headers);
  return fetch(input, {
    ...init,
    headers,
  });
}

export async function getAiExecutionMode(
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = apiFetch
): Promise<'legacy' | 'n8n'> {
  const response = await fetchImpl('/api/v2/ai/execution-mode');
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.success) {
    throw new Error(data?.error || 'Could not determine the AI execution mode.');
  }
  if (data.executionMode !== 'legacy' && data.executionMode !== 'n8n') {
    throw new Error('The server returned an invalid AI execution mode.');
  }
  return data.executionMode;
}

function waitForAiJobPoll(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new DOMException('Request cancelled.', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(signal?.reason || new DOMException('Request cancelled.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createAiJobIdempotencyKey(): string {
  const secureCrypto = globalThis.crypto;
  if (!secureCrypto?.getRandomValues) {
    throw new Error('Secure randomness is unavailable; the AI job was not submitted.');
  }
  if (typeof secureCrypto.randomUUID === 'function') {
    return `ai-${secureCrypto.randomUUID()}`;
  }
  const bytes = secureCrypto.getRandomValues(new Uint8Array(32));
  const randomPart = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return `ai-${randomPart}`;
}

async function fetchAiJobJson(
  input: RequestInfo | URL,
  init: RequestInit,
  signal?: AbortSignal,
  fetcher: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = apiFetch
): Promise<{ response: Response; data: any }> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(new Error('AI job request timed out.')), 20_000);
  try {
    const response = await fetcher(input, { ...init, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function submitAiJobAndWait<T = any>(
  params: {
    operation: 'brief.analyse' | 'copilot.chat';
    input: Record<string, any>;
    courseId?: string | null;
  },
  options?: {
    fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    signal?: AbortSignal;
    pollIntervalMs?: number;
    maxWaitMs?: number;
    idempotencyKey?: string;
    operationKey?: string;
    onPending?: () => void;
  }
): Promise<{ result: T; jobId?: string; provider?: string; model?: string }> {
  const fetcher = options?.fetchImpl || apiFetch;
  const operationKey = options?.operationKey?.trim() || '';
  if (operationKey && activeFrontendAiOps.has(operationKey)) {
    throw new Error('This AI operation is already in progress. Please wait before retrying.');
  }
  const internalController = new AbortController();
  const onExternalAbort = () => internalController.abort(options?.signal?.reason);
  if (options?.signal?.aborted) onExternalAbort();
  else options?.signal?.addEventListener('abort', onExternalAbort, { once: true });
  if (operationKey) {
    activeFrontendAiOps.set(operationKey, {
      key: operationKey,
      controller: internalController,
      startedAt: Date.now(),
    });
    notifyActiveAiOpListeners();
  }
  const signal = internalController.signal;
  try {
    const body = JSON.stringify({
      operation: params.operation,
      input: params.input,
      ...(params.courseId ? { courseId: params.courseId } : {}),
    });
    const idempotencyKey =
      options?.idempotencyKey ||
      createAiJobIdempotencyKey();

    let created: { response: Response; data: any } | null = null;
    let createNetworkError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        created = await fetchAiJobJson(
          '/api/v2/ai/jobs',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Idempotency-Key': idempotencyKey,
            },
            body,
          },
          signal,
          fetcher
        );
        if (created.response.ok || created.response.status < 500) break;
      } catch (error) {
        createNetworkError = error;
        if (signal.aborted) throw error;
        if (attempt === 0) await waitForAiJobPoll(500, signal);
      }
    }
    if (!created) {
      throw new Error(
        createNetworkError instanceof Error
          ? createNetworkError.message
          : 'Could not submit the AI job.'
      );
    }
    if (!created.response.ok || !created.data?.success) {
      throw new Error(created.data?.error || 'Could not submit the AI job.');
    }
    if (created.data.status === 'completed' && created.data.result !== undefined) {
      return {
        result: created.data.result,
        provider: created.data.provider,
        model: created.data.model,
      };
    }

    const jobId = String(created.data.jobId || '');
    if (
      !jobId ||
      !['queued', 'processing', 'completed', 'failed'].includes(created.data.status)
    ) {
      throw new Error('The server returned an invalid AI job response.');
    }

    const startedAt = Date.now();
    const maxWaitMs = options?.maxWaitMs ?? 8 * 60_000;
    const pollIntervalMs = options?.pollIntervalMs ?? 2000;
    let consecutiveNetworkErrors = 0;
    options?.onPending?.();
    while (Date.now() - startedAt < maxWaitMs) {
      await waitForAiJobPoll(pollIntervalMs, signal);
      try {
        const { response, data } = await fetchAiJobJson(
          `/api/v2/ai/jobs/${encodeURIComponent(jobId)}`,
          { method: 'GET' },
          signal,
          fetcher
        );
        if (!response.ok || !data?.success) {
          if (
            (response.status === 429 || response.status >= 500) &&
            consecutiveNetworkErrors < 3
          ) {
            consecutiveNetworkErrors += 1;
            await waitForAiJobPoll(parseRetryAfterWaitMs(response, data), signal);
            continue;
          }
          throw new Error(data?.error || 'Could not retrieve AI job status.');
        }
        consecutiveNetworkErrors = 0;
        if (data.status === 'completed') {
          if (data.result === undefined) {
            throw new Error('The completed AI job did not include a usable result.');
          }
          return { result: data.result, jobId, provider: data.provider, model: data.model };
        }
        if (data.status === 'failed') {
          throw new Error(data.error || 'The AI worker could not complete this job.');
        }
        if (data.status !== 'queued' && data.status !== 'processing') {
          throw new Error('The server returned an unrecognized AI job status.');
        }
      } catch (error: any) {
        if (signal.aborted) throw error;
        const transient =
          error instanceof TypeError ||
          error?.name === 'AbortError' ||
          /fetch failed|timed out|network/i.test(String(error?.message || ''));
        if (transient && consecutiveNetworkErrors < 3) {
          consecutiveNetworkErrors += 1;
          continue;
        }
        throw error;
      }
    }
    const pendingError = new Error(
      `AI job ${jobId} is still pending. Do not resubmit it; its result can be checked again later.`
    ) as Error & { jobId: string };
    pendingError.jobId = jobId;
    throw pendingError;
  } finally {
    options?.signal?.removeEventListener('abort', onExternalAbort);
    if (operationKey) {
      activeFrontendAiOps.delete(operationKey);
      notifyActiveAiOpListeners();
    }
  }
}

function parseRetryAfterWaitMs(res: Response | null, data?: any): number {
  const bodyRetry = Number(data?.providerRetryAfterSeconds);
  if (Number.isFinite(bodyRetry) && bodyRetry > 0) {
    return Math.min(Math.max(bodyRetry * 1000, 1500), 12000);
  }
  const raw = res?.headers?.get?.('retry-after');
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.max(seconds * 1000, 1500), 12000);
    }
  }
  return res?.status === 429 ? 4000 : 1500;
}

export type AiFailureCategory =
  | 'cancelled'
  | 'rate_limit_store_unavailable'
  | 'auth_service_unavailable'
  | 'concurrency_limit'
  | 'app_rate_limit'
  | 'invalid_model_config'
  | 'configuration_error'
  | 'model_unavailable'
  | 'ai_provider_auth'
  | 'billing_limit_reached'
  | 'both_providers_unavailable'
  | 'provider_capacity'
  | 'timeout'
  | 'auth_or_permission'
  | 'validation_or_conflict'
  | 'unknown';

interface ActiveFrontendAiOperation {
  key: string;
  controller: AbortController;
  startedAt: number;
}

const activeFrontendAiOps = new Map<string, ActiveFrontendAiOperation>();
const activeAiOpListeners = new Set<() => void>();

function notifyActiveAiOpListeners(): void {
  for (const listener of activeAiOpListeners) {
    try {
      listener();
    } catch {
      /* ignore listener errors */
    }
  }
}

export function isActiveAiOperation(key: string): boolean {
  return activeFrontendAiOps.has(key);
}

export function getActiveAiOperationKeys(): string[] {
  return Array.from(activeFrontendAiOps.keys());
}

export function cancelActiveAiOperation(key: string): boolean {
  const existing = activeFrontendAiOps.get(key);
  if (!existing) return false;
  activeFrontendAiOps.delete(key);
  try {
    existing.controller.abort(new DOMException('AI request cancelled by user.', 'AbortError'));
  } catch {
    existing.controller.abort();
  }
  notifyActiveAiOpListeners();
  return true;
}

export function subscribeActiveAiOperations(listener: () => void): () => void {
  activeAiOpListeners.add(listener);
  return () => {
    activeAiOpListeners.delete(listener);
  };
}

export function clearActiveAiOperationsForTest(): void {
  for (const op of activeFrontendAiOps.values()) {
    try {
      op.controller.abort();
    } catch {
      /* ignore */
    }
  }
  activeFrontendAiOps.clear();
  notifyActiveAiOpListeners();
}

function isAbortError(err: any, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err) return false;
  return (
    err.name === 'AbortError' ||
    err.code === 'ABORT_ERR' ||
    /aborted|cancelled|canceled/i.test(String(err.message || ''))
  );
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function classifyAiFailure(
  res: Response | null,
  data: any
): AiFailureCategory {
  const code = String(data?.code || '').trim().toUpperCase();
  if (code === 'AI_REQUEST_CANCELLED') return 'cancelled';
  if (code === 'RATE_LIMIT_UNAVAILABLE') return 'rate_limit_store_unavailable';
  if (code === 'AUTH_SERVICE_UNAVAILABLE') return 'auth_service_unavailable';
  if (code === 'AI_CONCURRENCY_LIMIT') return 'concurrency_limit';
  if (code === 'AI_INVALID_MODEL_CONFIG') return 'invalid_model_config';
  if (code === 'AI_PROVIDER_CONFIG_ERROR') return 'configuration_error';
  if (code === 'AI_MODEL_UNAVAILABLE') return 'model_unavailable';
  if (code === 'AI_PROVIDER_AUTH_FAILED') return 'ai_provider_auth';
  if (code === 'AI_BILLING_LIMIT_REACHED') return 'billing_limit_reached';
  if (code === 'AI_BOTH_PROVIDERS_UNAVAILABLE') return 'both_providers_unavailable';
  if (code === 'AI_SERVER_TIMEOUT') return 'timeout';
  if (code === 'APP_RATE_LIMIT') return 'app_rate_limit';
  if (code === 'AI_PROVIDER_RATE_LIMIT' || code === 'AI_DAILY_QUOTA_EXHAUSTED') {
    return 'provider_capacity';
  }
  if (!res) return 'provider_capacity';
  if (res.status === 499) return 'cancelled';
  if (res.status === 401 || res.status === 403) return 'auth_or_permission';
  if (res.status === 400 || res.status === 404 || res.status === 409 || res.status === 413) {
    return 'validation_or_conflict';
  }
  if (res.status === 504) return 'timeout';
  if (res.status === 429) {
    return data?.retryAfterSeconds ? 'app_rate_limit' : 'provider_capacity';
  }
  if (res.status === 502 || res.status === 503) return 'provider_capacity';
  return 'unknown';
}

export function formatAiErrorMessage(
  res: Response | null,
  data: any,
  usedBackupModel: boolean,
  fallback = 'AI generation failed. Your existing course content was preserved.'
): string {
  const category = classifyAiFailure(res, data);
  const rawError = String(data?.error || '').trim();
  const hasPartial = Boolean(data?.partialResult);
  const partialSuffix = hasPartial
    ? ' Deterministic checks still ran and existing saved QA/content were preserved.'
    : ' Existing course content was preserved.';

  if (category === 'cancelled') {
    return 'AI request cancelled. Existing course content was preserved — you can retry whenever ready.';
  }
  if (category === 'rate_limit_store_unavailable') {
    return (
      rawError ||
      'Request rate-limit verification is temporarily unavailable. Your course content was not modified — please retry shortly.'
    );
  }
  if (category === 'auth_service_unavailable') {
    return (
      rawError ||
      'Authentication verification is temporarily unavailable. Your course content is safe — please retry shortly.'
    );
  }
  if (category === 'invalid_model_config') {
    return rawError
      ? `Invalid AI model configuration: ${rawError}${partialSuffix}`
      : `Invalid AI model configuration. Select a supported model before retrying.${partialSuffix}`;
  }
  if (category === 'configuration_error') {
    return rawError
      ? `AI provider configuration error: ${rawError}${partialSuffix}`
      : `AI provider configuration is invalid or incomplete. Check server environment variables.${partialSuffix}`;
  }
  if (category === 'model_unavailable') {
    return rawError
      ? `AI model unavailable: ${rawError}${partialSuffix}`
      : `Configured AI model is unavailable.${partialSuffix}`;
  }
  if (category === 'ai_provider_auth') {
    return (
      rawError ||
      `AI provider authentication failed. Verify configured server API keys.${partialSuffix}`
    );
  }
  if (category === 'billing_limit_reached') {
    return rawError
      ? `AI provider billing or credit limit reached: ${rawError}${partialSuffix}`
      : `AI provider billing or credit limit has been reached. Update provider billing or enable a healthy backup provider.${partialSuffix}`;
  }
  if (category === 'both_providers_unavailable') {
    const waitSec = Number(data?.providerRetryAfterSeconds);
    const waitNote =
      Number.isFinite(waitSec) && waitSec > 0
        ? waitSec >= 60
          ? ` Next verified retry window in ~${Math.ceil(waitSec / 60)}m.`
          : ` Next verified retry window in ~${Math.ceil(waitSec)}s.`
        : ' Reset time is currently unknown — deterministic editing, validation, and export remain available, and you can retry failed items once a provider recovers.';
    return rawError
      ? `Primary and backup AI providers are currently unavailable: ${rawError}${waitNote}${partialSuffix}`
      : `Primary and backup AI providers are currently unavailable.${waitNote}${partialSuffix}`;
  }
  if (category === 'concurrency_limit') {
    return (
      rawError ||
      'An AI generation request is already in progress. Please wait for it to finish before retrying.'
    );
  }
  if (category === 'app_rate_limit') {
    return (
      rawError ||
      `Application request rate limit reached. Please wait ${data?.retryAfterSeconds || 10}s and retry.${partialSuffix}`
    );
  }
  if (category === 'provider_capacity') {
    let cleanRawError = rawError;
    if (cleanRawError.startsWith('{') || cleanRawError.includes('"error":{')) {
      const msgMatch = cleanRawError.match(/"message"\s*:\s*"([^"]+)"/);
      cleanRawError = msgMatch?.[1]
        ? msgMatch[1].replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim()
        : 'AI provider quota or rate limit exceeded. Switch models or retry shortly.';
    }
    const waitSec = Number(data?.providerRetryAfterSeconds);
    const alreadyHasTiming = /\b(?:resets in|retry in)\s+~?\d+\s*[ms]/i.test(cleanRawError);
    const waitNote = alreadyHasTiming
      ? ''
      : Number.isFinite(waitSec) && waitSec > 0
      ? waitSec >= 60
        ? ` Retry available in ~${Math.ceil(waitSec / 60)}m.`
        : ` Retry available in ~${Math.ceil(waitSec)}s.`
      : ' Please retry briefly.';
    return cleanRawError
      ? `Provider rate limit or capacity reached: ${cleanRawError}${waitNote}${partialSuffix}`
      : `AI provider capacity reached.${waitNote}${partialSuffix}`;
  }
  if (category === 'timeout') {
    return usedBackupModel || data?.backupAlreadyAttempted
      ? `Server timeout: primary and backup AI evaluations exceeded the request time limit. You can safely retry.${partialSuffix}`
      : `Server timeout: the AI request exceeded the execution window. You can safely retry.${partialSuffix}`;
  }
  if ((usedBackupModel || data?.backupAlreadyAttempted) && (!res || !res.ok)) {
    return rawError
      ? `${rawError}${partialSuffix}`
      : `Primary and backup AI models reached capacity.${partialSuffix}`;
  }
  return rawError || fallback;
}

export async function apiFetchWithAiBackup<T = any>(
  input: RequestInfo | URL,
  payload: Record<string, any>,
  options?: {
    onBackupFailover?: () => void;
    fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    retryDelayMs?: number;
    idempotencyKey?: string;
    signal?: AbortSignal;
    operationKey?: string;
  }
): Promise<{
  res: Response;
  data: T;
  usedBackupModel: boolean;
  failureCategory?: AiFailureCategory;
}> {
  const fetcher = options?.fetchImpl || apiFetch;
  const idempotencyKey =
    options?.idempotencyKey ||
    `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;

  const opKey = options?.operationKey?.trim() || '';
  if (opKey && activeFrontendAiOps.has(opKey)) {
    return {
      res: new Response(null, { status: 429, statusText: 'Too Many Requests' }),
      data: {
        success: false,
        code: 'AI_CONCURRENCY_LIMIT',
        scope: 'client_duplicate',
        error: 'This AI operation is already in progress. Please wait for it to finish or cancel it before retrying.',
      } as T,
      usedBackupModel: false,
      failureCategory: 'concurrency_limit',
    };
  }

  const internalController = new AbortController();
  const externalSignal = options?.signal;
  const onExternalAbort = () => internalController.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      internalController.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (opKey) {
    activeFrontendAiOps.set(opKey, {
      key: opKey,
      controller: internalController,
      startedAt: Date.now(),
    });
    notifyActiveAiOpListeners();
  }

  const makeCancelledResult = () => ({
    res: new Response(null, { status: 499, statusText: 'Client Cancelled' }),
    data: {
      success: false,
      code: 'AI_REQUEST_CANCELLED',
      error: 'AI request cancelled. Existing course content was preserved — you can retry whenever ready.',
    } as T,
    usedBackupModel: false,
    failureCategory: 'cancelled' as AiFailureCategory,
  });

  try {
    if (internalController.signal.aborted) {
      return makeCancelledResult();
    }

    let firstRes: Response | null = null;
    let firstData: any = null;
    let firstNetworkErr: any = null;

    const effectivePayload: Record<string, any> = {
      ...payload,
      routingMode: payload?.routingMode || 'smart',
    };

    try {
      firstRes = await fetcher(input, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(effectivePayload),
        signal: internalController.signal,
      });
      firstData = await parseApiJson<T>(firstRes);
      if (firstRes.ok && firstData?.success) {
        return { res: firstRes, data: firstData as T, usedBackupModel: false };
      }
    } catch (err) {
      if (isAbortError(err, internalController.signal)) {
        return makeCancelledResult();
      }
      firstNetworkErr = err;
    }

    if (internalController.signal.aborted) {
      return makeCancelledResult();
    }

    const isHtmlFallbackErr =
      Boolean(firstNetworkErr?.isHtmlFallback) && firstRes?.status === 200;
    const isGatewayOpaque504 =
      firstRes?.status === 504 && (!firstData || !firstData?.code);

    const failureCategory = firstNetworkErr
      ? firstRes?.status === 504
        ? 'timeout'
        : isHtmlFallbackErr
        ? 'unknown'
        : 'provider_capacity'
      : classifyAiFailure(firstRes, firstData);

    const responseCode = String(firstData?.code || firstData?.errorCode || '')
      .trim()
      .toUpperCase();
    const serverAlreadyExhaustedBackup =
      Boolean(firstData?.backupAlreadyAttempted) ||
      Boolean(firstData?.remediationReport) ||
      responseCode === 'AI_BOTH_PROVIDERS_UNAVAILABLE' ||
      responseCode === 'AI_BILLING_LIMIT_REACHED' ||
      responseCode === 'AI_PROVIDER_CONFIG_ERROR';
    const retryWaitTooLong =
      firstRes?.status === 429 && Number(firstData?.providerRetryAfterSeconds || 0) > 15;
    const isDailyQuotaExhausted =
      (firstRes?.status === 429 || firstRes?.status === 503) &&
      (responseCode === 'AI_DAILY_QUOTA_EXHAUSTED' ||
        responseCode === 'AI_BILLING_LIMIT_REACHED' ||
        /\b(?:tokens\s+per\s+day|TPD|daily\s+(?:token\s+)?quota|billing\s+limit|credit\s+balance)\b/i.test(
          String(firstData?.error || '')
        ));

    // If a transient non-JSON HTML response was received (e.g., dev server mid-restart),
    // perform one brief same-model retry before surfacing a clear non-JSON error.
    if (isHtmlFallbackErr) {
      const retryWait =
        typeof options?.retryDelayMs === 'number' ? Math.max(0, options.retryDelayMs) : 1200;
      const proceeded = await abortableSleep(retryWait, internalController.signal);
      if (!proceeded) return makeCancelledResult();
      try {
        const retryRes = await fetcher(input, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Idempotency-Key': idempotencyKey,
          },
          body: JSON.stringify(effectivePayload),
          signal: internalController.signal,
        });
        const retryData = await parseApiJson<T>(retryRes);
        return {
          res: retryRes,
          data: retryData,
          usedBackupModel: false,
          failureCategory: retryRes.ok ? undefined : classifyAiFailure(retryRes, retryData),
        };
      } catch (err) {
        if (isAbortError(err, internalController.signal)) return makeCancelledResult();
        throw err;
      }
    }

    // Never trigger backup model failover when:
    // - Infra gates (rate limiter, auth outage, concurrency gate, bad API key, invalid/unavailable model config, validation/409) rejected the call
    // - The server already exhausted both primary and backup models/providers within this request
    // - The reverse proxy already killed the request at its 60s gateway ceiling (opaque 504 without JSON code)
    // - Daily organization token quota (TPD) is exhausted or provider Retry-After exceeds immediate retry budget (>15s)
    const shouldFailoverToBackupModel =
      !serverAlreadyExhaustedBackup &&
      !isGatewayOpaque504 &&
      !retryWaitTooLong &&
      !isDailyQuotaExhausted &&
      (Boolean(firstNetworkErr) ||
        failureCategory === 'provider_capacity' ||
        failureCategory === 'timeout');

    if (!firstNetworkErr && !shouldFailoverToBackupModel) {
      return {
        res: firstRes!,
        data: firstData as T,
        usedBackupModel: false,
        failureCategory,
      };
    }

    if (isGatewayOpaque504 && firstRes) {
      return {
        res: firstRes,
        data: {
          success: false,
          code: 'AI_SERVER_TIMEOUT',
          retryable: true,
          backupAlreadyAttempted: true,
          error:
            'Request timed out at the server gateway (HTTP 504). Existing course content was preserved — please wait a few seconds and retry.',
        } as T,
        usedBackupModel: false,
        failureCategory: 'timeout',
      };
    }

    const waitMs =
      typeof options?.retryDelayMs === 'number'
        ? Math.max(0, options.retryDelayMs)
        : parseRetryAfterWaitMs(firstRes, firstData);
    const proceeded = await abortableSleep(waitMs, internalController.signal);
    if (!proceeded) return makeCancelledResult();

    options?.onBackupFailover?.();

    try {
      const backupRes = await fetcher(input, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Key': `${idempotencyKey}:backup`,
        },
        body: JSON.stringify({
          ...effectivePayload,
          useBackupModel: true,
        }),
        signal: internalController.signal,
      });
      const backupData = await parseApiJson<T>(backupRes);
      return {
        res: backupRes,
        data: backupData,
        usedBackupModel: true,
        failureCategory: backupRes.ok ? undefined : classifyAiFailure(backupRes, backupData),
      };
    } catch (err) {
      if (isAbortError(err, internalController.signal)) return makeCancelledResult();
      throw err;
    }
  } finally {
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
    if (opKey) {
      const current = activeFrontendAiOps.get(opKey);
      if (current && current.controller === internalController) {
        activeFrontendAiOps.delete(opKey);
        notifyActiveAiOpListeners();
      }
    }
  }
}

export function compactSourcesForApi(sources: SourceDocument[] = []): SourceDocument[] {
  return sources.map((s, idx) => ({
    ...s,
    extractedText: idx < 6 ? (s.extractedText || s.summary || '').slice(0, 2000) : '',
  }));
}

export function compactProjectForApi(
  project: CourseProject,
  options?: { onlyModuleId?: string; focusModuleId?: string; includeLessonText?: boolean }
): CourseProject {
  const includeLessonText = options?.includeLessonText ?? true;
  const contentModules = Array.isArray(project?.content?.modules)
    ? project.content.modules
    : [];
  const filteredContentModules = options?.onlyModuleId
    ? contentModules.filter(m => m.moduleId === options.onlyModuleId)
    : contentModules;

  return {
    ...project,
    versions: [],
    qaHistory: [],
    sources: compactSourcesForApi(Array.isArray(project?.sources) ? project.sources : []),
    content: {
      ...(project?.content || { modules: [], generationHistory: [], approval: { approved: false } }),
      generationHistory: [],
      modules: filteredContentModules.map(m => {
        const keepFull = includeLessonText || options?.focusModuleId === m.moduleId;
        return {
          ...m,
          lessons: keepFull
            ? Array.isArray(m.lessons)
              ? m.lessons
              : []
            : (Array.isArray(m.lessons) ? m.lessons : []).map(l => ({
                ...l,
                explanation: String(l.explanation || '').slice(0, 420),
              })),
        };
      }),
    },
  };
}

/**
 * Targeted Stage 5 payload compaction: retains ONLY the targeted module's full content
 * plus minimal curriculum/outcome/source metadata to avoid transmitting unrelated modules.
 */
export function compactProjectForStage5Targeted(
  project: CourseProject,
  moduleId: string
): CourseProject {
  return {
    ...compactProjectForApi(project, {
      onlyModuleId: moduleId,
      focusModuleId: moduleId,
      includeLessonText: true,
    }),
    sources: (project.sources || []).slice(0, 4).map(s => ({
      ...s,
      extractedText: (s.summary || s.extractedText || '').slice(0, 800),
    })),
    assessments: {
      ...project.assessments,
      items: (project.assessments?.items || [])
        .filter(it => !it.moduleId || it.moduleId === moduleId)
        .slice(0, 8),
      alignmentFlags: [],
    },
  };
}

/**
 * Targeted Stage 4 single-item repair payload: strips the entire course and unrelated
 * assessment items, transmitting ONLY the item being repaired, its mapped outcomes, and brief metadata.
 */
export function compactAssessmentItemRepairPayload(
  project: CourseProject,
  item: AssessmentItem,
  reason?: string
): {
  item: AssessmentItem;
  mappedOutcomes: Array<{ id: string; code: string; statement: string; bloomLevel?: string }>;
  briefSummary: {
    title: string;
    industryDomain: string;
    targetAudience: string;
    targetJobRoles?: string;
    experienceLevel: string;
    aiIntegrationMode?: string;
  };
  otherQuestionStems: string[];
  reason?: string;
} {
  const allOutcomes = [
    ...(project.outcomes?.courseOutcomes || []),
    ...(project.outcomes?.moduleOutcomes || []),
  ];
  const mapped = allOutcomes
    .filter(
      o =>
        (Array.isArray(item.outcomeIds) && item.outcomeIds.includes(o.id)) ||
        (item.moduleId && o.moduleId === item.moduleId)
    )
    .slice(0, 6)
    .map(o => ({
      id: o.id,
      code: o.code,
      statement: o.statement,
      bloomLevel: o.bloomLevel,
    }));

  const otherQuestionStems = (project.assessments?.items || [])
    .filter(it => it.id !== item.id)
    .map(it => String(it.promptOrQuestion || it.title || '').trim())
    .filter(Boolean)
    .slice(0, 10)
    .map(s => s.slice(0, 140));

  return {
    item,
    mappedOutcomes: mapped,
    briefSummary: {
      title: project.brief?.title || 'Course Programme',
      industryDomain: project.brief?.industryDomain || 'General Workplace',
      targetAudience: project.brief?.targetAudience || 'Practitioners',
      targetJobRoles: project.brief?.targetJobRoles || '',
      experienceLevel: project.brief?.experienceLevel || 'Intermediate',
      aiIntegrationMode: project.brief?.aiIntegrationMode || 'optional',
    },
    otherQuestionStems,
    ...(reason ? { reason } : {}),
  };
}

export async function fetchAiUsageStats(thresholds?: {
  warningPercent?: number;
  elevatedPercent?: number;
  criticalPercent?: number;
  refresh?: boolean;
}): Promise<AiUsageStatsReport | null> {
  try {
    const params = new URLSearchParams();
    if (thresholds?.warningPercent) params.set('warningPercent', String(thresholds.warningPercent));
    if (thresholds?.elevatedPercent) params.set('elevatedPercent', String(thresholds.elevatedPercent));
    if (thresholds?.criticalPercent) params.set('criticalPercent', String(thresholds.criticalPercent));
    if (thresholds?.refresh) params.set('refresh', '1');
    const qs = params.toString();
    const res = await apiFetch(`/api/v2/ai/usage-stats${qs ? `?${qs}` : ''}`);
    if (!res.ok) return null;
    const data = await parseApiJson<any>(res);
    return data?.success ? (data as AiUsageStatsReport) : null;
  } catch {
    return null;
  }
}

export async function fetchAiProviderStatus(
  refresh = false
): Promise<AiProviderOrchestrationStatus | null> {
  try {
    const res = await apiFetch(`/api/v2/ai/provider-status${refresh ? '?refresh=1' : ''}`);
    if (!res.ok) return null;
    const data = await parseApiJson<any>(res);
    return data?.success && data?.orchestration
      ? (data.orchestration as AiProviderOrchestrationStatus)
      : null;
  } catch {
    return null;
  }
}

export function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return text.length * 2;
}

export function compactProjectForCloudPayload(
  project: CourseProject,
  maxBytes = 2_800_000
): { project: CourseProject; trimmed: boolean } {
  const fits = (candidate: CourseProject) =>
    utf8ByteLength(JSON.stringify({ project: candidate })) <= maxBytes;

  if (fits(project)) {
    return { project, trimmed: false };
  }

  let candidate: CourseProject = {
    ...project,
    versions: Array.isArray(project.versions) ? project.versions.slice(0, 3) : [],
  };
  if (fits(candidate)) return { project: candidate, trimmed: true };

  candidate = {
    ...candidate,
    versions: [],
    content: {
      ...candidate.content,
      generationHistory: [],
    },
  };
  if (fits(candidate)) return { project: candidate, trimmed: true };

  candidate = {
    ...candidate,
    qaHistory: Array.isArray(candidate.qaHistory) ? candidate.qaHistory.slice(0, 2) : [],
  };
  if (fits(candidate)) return { project: candidate, trimmed: true };

  for (const limit of [50_000, 12_000, 3_000, 500]) {
    candidate = {
      ...candidate,
      sources: (candidate.sources || []).map(s => ({
        ...s,
        extractedText:
          typeof s.extractedText === 'string' && s.extractedText.length > limit
            ? s.extractedText.slice(0, limit)
            : s.extractedText,
      })),
    };
    if (fits(candidate)) return { project: candidate, trimmed: true };
  }

  candidate = {
    ...candidate,
    qaHistory: [],
    sources: (candidate.sources || []).map(s => ({
      ...s,
      extractedText: (s.extractedText || s.summary || '').slice(0, 250),
    })),
  };
  if (fits(candidate)) return { project: candidate, trimmed: true };

  // Strip source extractedText completely if still over cap
  candidate = {
    ...candidate,
    sources: (candidate.sources || []).map(s => ({
      ...s,
      extractedText: '',
    })),
  };
  if (fits(candidate)) return { project: candidate, trimmed: true };

  // Trim secondary content fields (sourceClaims excerpts & lengthy module worked examples) as last resort
  candidate = {
    ...candidate,
    content: {
      ...candidate.content,
      modules: (candidate.content?.modules || []).map(m => ({
        ...m,
        lessons: (m.lessons || []).map(l => ({
          ...l,
          sourceClaims: (l.sourceClaims || []).slice(0, 5),
        })),
      })),
    },
  };

  return { project: candidate, trimmed: true };
}

export async function parseApiJson<T = any>(res: Response): Promise<T> {
  const rawText = await res.text();
  const trimmed = rawText.trim();
  if (!trimmed) {
    if (!res.ok) {
      throw new Error(`Request failed with HTTP ${res.status} (${res.statusText || 'Empty response'}).`);
    }
    return {} as T;
  }

  try {
    return JSON.parse(trimmed) as T;
  } catch {
    if (res.status === 413) {
      throw new Error(
        'Request payload exceeded Vercel 4.5 MB limit (HTTP 413). Large attachments or version history are trimmed automatically — please retry.'
      );
    }
    const preview = trimmed.replace(/\s+/g, ' ').slice(0, 140);
    let pathLabel = '';
    try {
      if (res.url) {
        const parsed = new URL(res.url, 'http://localhost');
        pathLabel = ` (${parsed.pathname})`;
      }
    } catch {
      pathLabel = '';
    }
    const err = new Error(
      `API endpoint${pathLabel} returned HTTP ${res.status} non-JSON response ("${preview}"). Verify backend API routes are running.`
    );
    if (/^<!doctype\s+html|<html[\s>]/i.test(trimmed)) {
      (err as any).isHtmlFallback = true;
    }
    throw err;
  }
}
