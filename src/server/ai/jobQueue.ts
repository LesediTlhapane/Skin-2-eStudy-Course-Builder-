import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AIProvider } from '../../types.js';
import type { AIRequest } from './types.js';
import { getOperationRoutingPolicy } from './taskRouting.js';
import { getSupabaseAdminClient, isValidUuid } from '../supabaseAdmin.js';
import { recordStaleLockRecovery } from './usageTelemetry.js';

export const N8N_QUEUE_OPERATIONS = ['brief.analyse', 'copilot.chat'] as const;
export type N8nQueueOperation = (typeof N8N_QUEUE_OPERATIONS)[number];
export type AiJobStatus = 'queued' | 'processing' | 'completed' | 'failed';

export interface AiJobRow {
  id: string;
  company_id: string;
  user_id: string;
  course_id: string | null;
  operation: N8nQueueOperation;
  idempotency_key: string | null;
  stage: string | null;
  prompt: string;
  system_instruction: string | null;
  response_format: 'text' | 'json';
  provider_override: 'groq' | 'gemini' | null;
  gemini_allowed: boolean;
  groq_model: string | null;
  gemini_model: string | null;
  max_tokens: number;
  status: AiJobStatus;
  result_text: string | null;
  provider: string | null;
  model: string | null;
  usage: Record<string, unknown> | null;
  error_message: string | null;
  attempts: number;
  max_attempts: number;
  worker_id: string | null;
  locked_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AiJobInsert {
  company_id: string | null;
  user_id: string | null;
  course_id: string | null;
  operation: N8nQueueOperation;
  stage: string | null;
  prompt: string;
  system_instruction: string | null;
  response_format: 'text' | 'json';
  provider_override: 'groq' | 'gemini' | null;
  gemini_allowed: boolean;
  groq_model: string | null;
  gemini_model: string | null;
  max_tokens: number;
}

export interface AiJobRepositoryInsert extends AiJobInsert {
  idempotency_key: string;
}

export interface AiJobIdempotencyLookup {
  id: string;
  company_id: string | null;
  user_id: string | null;
  course_id: string | null;
  operation: N8nQueueOperation;
  idempotency_key: string | null;
  stage: string | null;
  prompt: string;
  system_instruction: string | null;
  response_format: 'text' | 'json';
  provider_override: 'groq' | 'gemini' | null;
  gemini_allowed: boolean;
  groq_model: string | null;
  gemini_model: string | null;
  max_tokens: number;
  status: AiJobStatus;
}

export interface AiJobRepository {
  assertIdempotencyReady(): Promise<void>;
  insert(input: AiJobRepositoryInsert): Promise<{ id: string; status: AiJobStatus }>;
  findByIdempotencyScope(params: {
    companyId: string | null;
    userId: string | null;
    operation: N8nQueueOperation;
    idempotencyKey: string;
  }): Promise<AiJobIdempotencyLookup | null>;
  findOwned(params: {
    id: string;
    companyId: string;
    userId: string;
  }): Promise<AiJobRow | null>;
  recoverExpired(maxAttempts: number): Promise<number>;
  resolveCourseId(companyId: string, courseId: string): Promise<string | null>;
}

export class AiJobQueueError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 400, code = 'AI_JOB_INVALID_REQUEST') {
    super(message);
    this.name = 'AiJobQueueError';
    this.status = status;
    this.code = code;
  }
}

function getErrorCode(error: unknown): string {
  return String((error as { code?: unknown } | null)?.code || '');
}

function isMissingIdempotencyColumn(error: unknown): boolean {
  const code = getErrorCode(error);
  const message = String((error as { message?: unknown } | null)?.message || '');
  return (
    (code === '42703' || code === 'PGRST204' || /does not exist|schema cache/i.test(message)) &&
    /idempotency_key/i.test(message)
  );
}

function throwIdempotencyMigrationRequired(): never {
  throw new AiJobQueueError(
    'Queued AI jobs require the idempotency database migration. Apply supabase/proposals/ai_job_idempotency.sql, then retry.',
    503,
    'AI_JOB_IDEMPOTENCY_MIGRATION_REQUIRED'
  );
}

export class AiJobQueuedError extends Error {
  readonly jobId: string;
  readonly status: AiJobStatus;

  constructor(jobId: string, status: AiJobStatus) {
    super('AI task was accepted for asynchronous processing.');
    this.name = 'AiJobQueuedError';
    this.jobId = jobId;
    this.status = status;
  }
}

export interface AiJobCaptureContext {
  companyId: string;
  userId: string;
  courseId: string | null;
  stage: string | null;
  operation: N8nQueueOperation;
  idempotencyKey: string;
  requestFingerprint: string;
  queue: AiJobQueueService;
}

const captureContext = new AsyncLocalStorage<AiJobCaptureContext>();
const DEFAULT_MAX_ATTEMPTS = 2;
const LOCK_TIMEOUT_MS = 4 * 60_000;
const IDEMPOTENCY_TTL_MS = 30 * 60_000;

function executionModeValue(): string {
  return String(process.env.AI_EXECUTION_MODE || 'legacy').trim().toLowerCase();
}

export function getAiExecutionMode(): 'legacy' | 'n8n' {
  const value = executionModeValue();
  if (value !== 'legacy' && value !== 'n8n') {
    throw new AiJobQueueError(
      'AI_EXECUTION_MODE must be either "legacy" or "n8n".',
      500,
      'AI_EXECUTION_MODE_INVALID'
    );
  }
  return value;
}

export function withAiJobCapture<T>(
  context: AiJobCaptureContext,
  callback: () => Promise<T>
): Promise<T> {
  return captureContext.run(context, callback);
}

export async function enqueueCapturedAiRequest(request: AIRequest): Promise<void> {
  const context = captureContext.getStore();
  if (!context || getAiExecutionMode() !== 'n8n') return;
  if (
    !request.operation ||
    request.operation !== context.operation ||
    !N8N_QUEUE_OPERATIONS.includes(request.operation as N8nQueueOperation)
  ) {
    return;
  }

  const provider = request.provider;
  if (provider !== 'groq' && provider !== 'gemini') return;
  if (!request.prompt.trim()) {
    throw new AiJobQueueError('AI prompt must not be empty.');
  }

  const policy = getOperationRoutingPolicy(context.operation);
  const maxTokens = Number(request.maxTokens || policy.maxTokens);
  if (!Number.isInteger(maxTokens) || maxTokens < 256 || maxTokens > 12000) {
    throw new AiJobQueueError('AI token limit must be between 256 and 12000.');
  }
  const groqModel =
    provider === 'groq' ? request.model || policy.groqModel : policy.groqModel;
  const geminiModel =
    provider === 'gemini' ? request.model || policy.geminiModel : policy.geminiModel;
  const result = await context.queue.enqueue(
    {
      company_id: context.companyId,
      user_id: context.userId,
      course_id: context.courseId,
      operation: context.operation,
      stage: context.stage || policy.stage,
      prompt: request.prompt,
      system_instruction: request.systemInstruction || null,
      response_format: request.responseFormat || 'text',
      provider_override: provider,
      gemini_allowed: true,
      groq_model: groqModel,
      gemini_model: geminiModel,
      max_tokens: maxTokens,
    },
    context.idempotencyKey,
    context.requestFingerprint
  );
  throw new AiJobQueuedError(result.id, result.status);
}

function safeErrorMessage(value: unknown): string {
  const message = String(value || '').trim();
  if (!message) return 'The AI worker could not complete this job.';
  return message
    .replace(/gsk_[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/AIza[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/AQ\.[A-Za-z0-9_-]{12,}/g, '[redacted-key]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
    .slice(0, 280);
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map(key => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
    .join(',')}}`;
}

function hasSameJobContent(
  existing: AiJobIdempotencyLookup,
  requested: AiJobRepositoryInsert
): boolean {
  return (
    existing.company_id === requested.company_id &&
    existing.user_id === requested.user_id &&
    existing.course_id === requested.course_id &&
    existing.operation === requested.operation &&
    existing.stage === requested.stage &&
    existing.prompt === requested.prompt &&
    existing.system_instruction === requested.system_instruction &&
    existing.response_format === requested.response_format &&
    existing.provider_override === requested.provider_override &&
    existing.gemini_allowed === requested.gemini_allowed &&
    existing.groq_model === requested.groq_model &&
    existing.gemini_model === requested.gemini_model &&
    existing.max_tokens === requested.max_tokens
  );
}

export function createAiJobRequestFingerprint(value: unknown): string {
  return createHash('sha256').update(stableSerialize(value)).digest('hex');
}

export function createSupabaseAiJobRepository(): AiJobRepository {
  return {
    async assertIdempotencyReady() {
      const { data, error } = await getSupabaseAdminClient().rpc(
        'estudy_ai_job_idempotency_ready'
      );
      if (error) {
        if (getErrorCode(error) === 'PGRST202') throwIdempotencyMigrationRequired();
        throw new Error(error.message);
      }
      if (data !== true) throwIdempotencyMigrationRequired();
    },
    async insert(input) {
      const { data, error } = await getSupabaseAdminClient()
        .from('estudy_ai_jobs')
        .insert(input)
        .select('id,status')
        .single();
      if (error && isMissingIdempotencyColumn(error)) throwIdempotencyMigrationRequired();
      if (error || !data?.id || !data?.status) {
        throw new Error(error?.message || 'Supabase did not return the created AI job.');
      }
      if (!['queued', 'processing', 'completed', 'failed'].includes(data.status)) {
        throw new Error('Supabase returned an unrecognized AI job status.');
      }
      return { id: String(data.id), status: data.status as AiJobStatus };
    },
    async findByIdempotencyScope({ companyId, userId, operation, idempotencyKey }) {
      let query = getSupabaseAdminClient()
        .from('estudy_ai_jobs')
        .select(
          'id,company_id,user_id,course_id,operation,idempotency_key,stage,prompt,system_instruction,response_format,provider_override,gemini_allowed,groq_model,gemini_model,max_tokens,status'
        );
      query = companyId === null
        ? query.is('company_id', null)
        : query.eq('company_id', companyId);
      query = userId === null ? query.is('user_id', null) : query.eq('user_id', userId);
      const { data, error } = await query
        .eq('operation', operation)
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle();
      if (error && isMissingIdempotencyColumn(error)) throwIdempotencyMigrationRequired();
      if (error) throw new Error(error.message);
      return (data as AiJobIdempotencyLookup | null) || null;
    },
    async findOwned({ id, companyId, userId }) {
      const { data, error } = await getSupabaseAdminClient()
        .from('estudy_ai_jobs')
        .select(
          'id,company_id,user_id,course_id,operation,stage,status,result_text,provider,model,provider_override,groq_model,gemini_model,usage,error_message,attempts,max_attempts,locked_at,created_at,completed_at,updated_at'
        )
        .eq('id', id)
        .eq('company_id', companyId)
        .eq('user_id', userId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return (data as AiJobRow | null) || null;
    },
    async recoverExpired(maxAttempts) {
      const { data, error } = await getSupabaseAdminClient().rpc(
        'requeue_expired_estudy_ai_jobs',
        { p_max_attempts: maxAttempts }
      );
      if (error) throw new Error(error.message);
      const recovered = Number(data);
      if (!Number.isInteger(recovered) || recovered < 0) {
        throw new Error('Supabase returned an invalid expired-job recovery count.');
      }
      return recovered;
    },
    async resolveCourseId(companyId, courseId) {
      const admin = getSupabaseAdminClient();
      const isUuid = isValidUuid(courseId);
      const lookup = (companyScoped: boolean) => {
        let query = admin.from('courses').select('id');
        if (companyScoped) query = query.eq('company_id', companyId);
        if (isUuid) query = query.eq('id', courseId);
        else query = query.eq('local_source_id', courseId);
        return query.limit(1).maybeSingle();
      };

      const owned = await lookup(true);
      if (owned.error) throw new Error(owned.error.message);
      if (owned.data?.id) return String(owned.data.id);

      const elsewhere = await lookup(false);
      if (elsewhere.error) throw new Error(elsewhere.error.message);
      if (elsewhere.data?.id) {
        throw new AiJobQueueError(
          'The requested course is not available in the active company.',
          404,
          'AI_JOB_COURSE_NOT_FOUND'
        );
      }
      return null;
    },
  };
}

interface IdempotencyEntry {
  fingerprint: string;
  expiresAt: number;
  promise: Promise<{ id: string; status: AiJobStatus }>;
}

export class AiJobQueueService {
  private readonly idempotencyEntries = new Map<string, IdempotencyEntry>();
  private readonly repository: AiJobRepository;
  private readonly telemetryRecordedJobIds = new Set<string>();

  constructor(repository: AiJobRepository = createSupabaseAiJobRepository()) {
    this.repository = repository;
  }

  async resolveCourseId(companyId: string, courseId: string | null): Promise<string | null> {
    if (!courseId) return null;
    return this.repository.resolveCourseId(companyId, courseId);
  }

  async enqueue(
    input: AiJobInsert,
    idempotencyKey: string,
    requestFingerprint?: string
  ): Promise<{ id: string; status: AiJobStatus }> {
    const key = String(idempotencyKey || '').trim();
    if (!key) throw new AiJobQueueError('An idempotency key is required.');
    if (key.length > 200) {
      throw new AiJobQueueError('The idempotency key must be 200 characters or fewer.');
    }

    const fingerprint =
      requestFingerprint ||
      createHash('sha256').update(stableSerialize(input)).digest('hex');
    const scopedKey = JSON.stringify([
      input.company_id,
      input.user_id,
      input.operation,
      key,
    ]);
    const now = Date.now();
    for (const [entryKey, entry] of this.idempotencyEntries) {
      if (entry.expiresAt <= now) this.idempotencyEntries.delete(entryKey);
    }

    const existing = this.idempotencyEntries.get(scopedKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new AiJobQueueError(
          'This idempotency key was already used for a different AI request.',
          409,
          'AI_JOB_IDEMPOTENCY_CONFLICT'
        );
      }
      return existing.promise;
    }

    const insertInput: AiJobRepositoryInsert = { ...input, idempotency_key: key };
    const promise = (async () => {
      try {
        await this.repository.assertIdempotencyReady();
        return await this.repository.insert(insertInput);
      } catch (error) {
        if (isMissingIdempotencyColumn(error)) throwIdempotencyMigrationRequired();
        if (getErrorCode(error) !== '23505') throw error;
        const existing = await this.repository.findByIdempotencyScope({
          companyId: input.company_id,
          userId: input.user_id,
          operation: input.operation,
          idempotencyKey: key,
        });
        if (
          !existing ||
          existing.company_id !== input.company_id ||
          existing.user_id !== input.user_id ||
          existing.operation !== input.operation ||
          existing.idempotency_key !== key
        ) {
          throw new Error('Could not safely resolve the duplicate AI job submission.', {
            cause: error,
          });
        }
        if (!hasSameJobContent(existing, insertInput)) {
          throw new AiJobQueueError(
            'This idempotency key was already used for a different AI request.',
            409,
            'AI_JOB_IDEMPOTENCY_CONFLICT'
          );
        }
        return { id: existing.id, status: existing.status };
      }
    })();
    this.idempotencyEntries.set(scopedKey, {
      fingerprint,
      expiresAt: now + IDEMPOTENCY_TTL_MS,
      promise,
    });
    try {
      return await promise;
    } catch (error) {
      this.idempotencyEntries.delete(scopedKey);
      throw error;
    }
  }

  async findOwned(params: {
    id: string;
    companyId: string;
    userId: string;
  }): Promise<AiJobRow | null> {
    let row = await this.repository.findOwned(params);
    if (
      row?.status === 'processing' &&
      row.locked_at &&
      Date.now() - Date.parse(row.locked_at) >= LOCK_TIMEOUT_MS
    ) {
      const recoveredCount = await this.repository.recoverExpired(DEFAULT_MAX_ATTEMPTS);
      if (recoveredCount > 0) recordStaleLockRecovery(params.companyId);
      row = await this.repository.findOwned(params);
    }
    return row;
  }

  markTelemetryRecorded(jobId: string): boolean {
    if (this.telemetryRecordedJobIds.has(jobId)) return false;
    this.telemetryRecordedJobIds.add(jobId);
    return true;
  }

  static safeErrorMessage(value: unknown): string {
    return safeErrorMessage(value);
  }
}

export type { AIProvider };
