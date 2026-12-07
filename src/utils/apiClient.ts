import type { CourseProject, SourceDocument } from '../types';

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
  | 'rate_limit_store_unavailable'
  | 'auth_service_unavailable'
  | 'concurrency_limit'
  | 'app_rate_limit'
  | 'invalid_model_config'
  | 'model_unavailable'
  | 'ai_provider_auth'
  | 'both_providers_unavailable'
  | 'provider_capacity'
  | 'timeout'
  | 'auth_or_permission'
  | 'validation_or_conflict'
  | 'unknown';

export function classifyAiFailure(
  res: Response | null,
  data: any
): AiFailureCategory {
  const code = String(data?.code || '').trim().toUpperCase();
  if (code === 'RATE_LIMIT_UNAVAILABLE') return 'rate_limit_store_unavailable';
  if (code === 'AUTH_SERVICE_UNAVAILABLE') return 'auth_service_unavailable';
  if (code === 'AI_CONCURRENCY_LIMIT') return 'concurrency_limit';
  if (code === 'AI_INVALID_MODEL_CONFIG') return 'invalid_model_config';
  if (code === 'AI_MODEL_UNAVAILABLE') return 'model_unavailable';
  if (code === 'AI_PROVIDER_AUTH_FAILED') return 'ai_provider_auth';
  if (code === 'AI_BOTH_PROVIDERS_UNAVAILABLE') return 'both_providers_unavailable';
  if (code === 'AI_SERVER_TIMEOUT') return 'timeout';
  if (code === 'APP_RATE_LIMIT') return 'app_rate_limit';
  if (code === 'AI_PROVIDER_RATE_LIMIT') return 'provider_capacity';
  if (!res) return 'provider_capacity';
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
      : `Invalid AI model configuration. Select a supported model (openai/gpt-oss-120b or openai/gpt-oss-20b) before retrying.${partialSuffix}`;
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
  if (category === 'both_providers_unavailable') {
    return rawError
      ? `Primary and backup AI providers are currently unavailable: ${rawError} Retry is available shortly.${partialSuffix}`
      : `Both primary and backup AI providers are currently unavailable. Please retry shortly.${partialSuffix}`;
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
    const waitNote = Number.isFinite(waitSec) && waitSec > 0 ? ` Retry available in ~${waitSec}s.` : ' Please retry briefly.';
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
  }
): Promise<{
  res: Response;
  data: T;
  usedBackupModel: boolean;
  failureCategory?: AiFailureCategory;
}> {
  const fetcher = options?.fetchImpl || apiFetch;

  let firstRes: Response | null = null;
  let firstData: any = null;
  let firstNetworkErr: any = null;

  try {
    firstRes = await fetcher(input, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    firstData = await parseApiJson<T>(firstRes);
    if (firstRes.ok && firstData?.success) {
      return { res: firstRes, data: firstData as T, usedBackupModel: false };
    }
  } catch (err) {
    firstNetworkErr = err;
  }

  const isGatewayOpaque504 =
    firstRes?.status === 504 && (!firstData || !firstData?.code);

  const failureCategory = firstNetworkErr
    ? firstRes?.status === 504
      ? 'timeout'
      : 'provider_capacity'
    : classifyAiFailure(firstRes, firstData);

  const serverAlreadyExhaustedBackup = Boolean(firstData?.backupAlreadyAttempted);
  const retryWaitTooLong =
    firstRes?.status === 429 && Number(firstData?.providerRetryAfterSeconds || 0) > 15;

  // Never trigger backup model failover when:
  // - Infra gates (rate limiter, auth outage, concurrency gate, bad API key, invalid/unavailable model config, validation/409) rejected the call
  // - The server already exhausted both primary and backup models/providers within this request
  // - The reverse proxy already killed the request at its 60s gateway ceiling (opaque 504 without JSON code)
  // - The provider Retry-After exceeds immediate retry budget (>15s)
  const shouldFailoverToBackupModel =
    !serverAlreadyExhaustedBackup &&
    !isGatewayOpaque504 &&
    !retryWaitTooLong &&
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
        error:
          'Request timed out at the server gateway (HTTP 504). Try running with a smaller batch or switching to Gemini 4 Hydrogen in the AI model selector.',
      } as T,
      usedBackupModel: false,
      failureCategory: 'timeout',
    };
  }

  const waitMs =
    typeof options?.retryDelayMs === 'number'
      ? Math.max(0, options.retryDelayMs)
      : parseRetryAfterWaitMs(firstRes, firstData);
  if (waitMs > 0) {
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }

  options?.onBackupFailover?.();

  const backupRes = await fetcher(input, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...payload,
      useBackupModel: true,
    }),
  });
  const backupData = await parseApiJson<T>(backupRes);
  return {
    res: backupRes,
    data: backupData,
    usedBackupModel: true,
    failureCategory: backupRes.ok ? undefined : classifyAiFailure(backupRes, backupData),
  };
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
    throw new Error(
      `API endpoint returned HTTP ${res.status} non-JSON response ("${preview}"). Verify backend API routes are running.`
    );
  }
}
