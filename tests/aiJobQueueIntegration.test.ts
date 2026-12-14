import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import {
  AiJobQueueService,
  AiJobQueuedError,
  enqueueCapturedAiRequest,
  withAiJobCapture,
  type AiJobInsert,
  type AiJobIdempotencyLookup,
  type AiJobRepository,
  type AiJobRepositoryInsert,
  type AiJobRow,
} from '../src/server/ai/jobQueue.js';
import {
  COMPANY_A_ID,
  COMPANY_B_ID,
  createInMemoryTenantEnv,
} from './helpers/testFixtures.js';

vi.mock('groq-sdk', () => ({
  default: class MockGroq {
    chat = {
      completions: {
        create: async () => {
          throw new Error('The provider must not be called for a queued request.');
        },
      },
    };
  },
}));

const JOB_ID = '33333333-3333-4333-8333-333333333333';
const USER_A_ID = 'user-author-a';

class FakeAiJobRepository implements AiJobRepository {
  inserts: AiJobRepositoryInsert[] = [];
  jobs = new Map<string, AiJobRow>();
  jobsByIdempotencyScope = new Map<string, AiJobIdempotencyLookup>();
  recoveries = 0;
  readinessChecks = 0;
  courseId: string | null = null;
  missingIdempotencyColumn = false;
  missingUniqueIndex = false;

  async assertIdempotencyReady() {
    this.readinessChecks += 1;
    if (this.missingUniqueIndex) {
      throw Object.assign(new Error('The idempotency unique index is not ready.'), {
        status: 503,
        code: 'AI_JOB_IDEMPOTENCY_MIGRATION_REQUIRED',
      });
    }
  }

  async insert(input: AiJobRepositoryInsert) {
    if (this.missingIdempotencyColumn) {
      throw Object.assign(new Error("column 'idempotency_key' does not exist"), {
        code: '42703',
      });
    }
    const scope = JSON.stringify([
      input.company_id,
      input.user_id,
      input.operation,
      input.idempotency_key,
    ]);
    if (this.jobsByIdempotencyScope.has(scope)) {
      throw Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
      });
    }
    const id = this.inserts.length ? `${JOB_ID}-${this.inserts.length}` : JOB_ID;
    this.inserts.push(input);
    const row = buildJob({
      ...input,
      company_id: input.company_id || '',
      user_id: input.user_id || '',
      id,
    });
    this.jobs.set(id, row);
    this.jobsByIdempotencyScope.set(scope, {
      id: row.id,
      company_id: input.company_id,
      user_id: input.user_id,
      course_id: row.course_id,
      operation: row.operation,
      idempotency_key: row.idempotency_key,
      stage: row.stage,
      prompt: row.prompt,
      system_instruction: row.system_instruction,
      response_format: row.response_format,
      provider_override: row.provider_override,
      gemini_allowed: row.gemini_allowed,
      groq_model: row.groq_model,
      gemini_model: row.gemini_model,
      max_tokens: row.max_tokens,
      status: row.status,
    });
    return { id, status: 'queued' as const };
  }

  async findByIdempotencyScope({
    companyId,
    userId,
    operation,
    idempotencyKey,
  }: {
    companyId: string | null;
    userId: string | null;
    operation: AiJobRepositoryInsert['operation'];
    idempotencyKey: string;
  }) {
    return (
      this.jobsByIdempotencyScope.get(
        JSON.stringify([companyId, userId, operation, idempotencyKey])
      ) || null
    );
  }

  async findOwned({ id, companyId, userId }: { id: string; companyId: string; userId: string }) {
    const row = this.jobs.get(id);
    if (!row || row.company_id !== companyId || row.user_id !== userId) return null;
    return row;
  }

  async recoverExpired() {
    this.recoveries += 1;
    return 1;
  }

  async resolveCourseId() {
    return this.courseId;
  }
}

function buildJob(overrides: Partial<AiJobRow> = {}): AiJobRow {
  return {
    id: JOB_ID,
    company_id: COMPANY_A_ID,
    user_id: USER_A_ID,
    course_id: null,
    operation: 'brief.analyse',
    idempotency_key: null,
    stage: 'Stage 1',
    prompt: 'Analyze the course brief.',
    system_instruction: null,
    response_format: 'json',
    provider_override: 'groq',
    gemini_allowed: true,
    groq_model: 'openai/gpt-oss-20b',
    gemini_model: 'gemini-3.8-flash',
    max_tokens: 1800,
    status: 'queued',
    result_text: null,
    provider: null,
    model: null,
    usage: {},
    error_message: null,
    attempts: 0,
    max_attempts: 2,
    worker_id: null,
    locked_at: null,
    started_at: null,
    completed_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function createTestApp(queue: AiJobQueueService) {
  const env = createInMemoryTenantEnv();
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use(
    '/api',
    createApiRouter({
      rateLimitMaxPerMin: 100,
      rateLimitStore: new MemoryRateLimitStore(),
      aiJobQueue: queue,
      tenantDeps: {
        authVerifier: env.authVerifier,
        service: env.service,
        isConfiguredFn: () => true,
      },
    })
  );
  return app;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Supabase AI job queue integration', () => {
  it('inserts a queued job once for a repeated in-process idempotency key', async () => {
    const repository = new FakeAiJobRepository();
    const queue = new AiJobQueueService(repository);
    const input: AiJobInsert = {
      company_id: COMPANY_A_ID,
      user_id: USER_A_ID,
      course_id: null,
      operation: 'brief.analyse',
      stage: 'Stage 1',
      prompt: 'Analyze this brief.',
      system_instruction: 'Return JSON.',
      response_format: 'json',
      provider_override: 'groq',
      gemini_allowed: true,
      groq_model: 'openai/gpt-oss-20b',
      gemini_model: 'gemini-3.8-flash',
      max_tokens: 1800,
    };

    const first = await queue.enqueue(input, 'stable-request-key');
    const retry = await queue.enqueue(input, 'stable-request-key');

    expect(first).toEqual(retry);
    expect(repository.inserts).toHaveLength(1);
    expect(repository.inserts[0].course_id).toBeNull();
    expect(repository.inserts[0].idempotency_key).toBe('stable-request-key');
  });

  it('retrieves one durable job for concurrent submissions after a unique-key conflict', async () => {
    const repository = new FakeAiJobRepository();
    const input: AiJobInsert = {
      company_id: COMPANY_A_ID,
      user_id: USER_A_ID,
      course_id: null,
      operation: 'brief.analyse',
      stage: 'Stage 1',
      prompt: 'Analyze this brief.',
      system_instruction: 'Return JSON.',
      response_format: 'json',
      provider_override: 'groq',
      gemini_allowed: true,
      groq_model: 'openai/gpt-oss-20b',
      gemini_model: 'gemini-3.8-flash',
      max_tokens: 1800,
    };

    const [original, recovered] = await Promise.all([
      new AiJobQueueService(repository).enqueue(input, 'durable-key'),
      new AiJobQueueService(repository).enqueue(input, 'durable-key'),
    ]);

    expect(recovered).toEqual(original);
    expect(repository.inserts).toHaveLength(1);
  });

  it('keeps duplicate-key retrieval isolated by both tenant and user', async () => {
    const repository = new FakeAiJobRepository();
    const base: AiJobInsert = {
      company_id: COMPANY_A_ID,
      user_id: USER_A_ID,
      course_id: null,
      operation: 'brief.analyse',
      stage: 'Stage 1',
      prompt: 'Analyze this brief.',
      system_instruction: 'Return JSON.',
      response_format: 'json',
      provider_override: 'groq',
      gemini_allowed: true,
      groq_model: null,
      gemini_model: null,
      max_tokens: 1800,
    };

    const tenantAUserA = await new AiJobQueueService(repository).enqueue(base, 'shared-key');
    const tenantAUserB = await new AiJobQueueService(repository).enqueue(
      { ...base, user_id: 'user-author-b' },
      'shared-key'
    );
    const tenantBUserA = await new AiJobQueueService(repository).enqueue(
      { ...base, company_id: COMPANY_B_ID },
      'shared-key'
    );

    expect(new Set([tenantAUserA.id, tenantAUserB.id, tenantBUserA.id]).size).toBe(3);
    expect(repository.inserts).toHaveLength(3);
  });

  it('matches nullable tenant and user scopes without treating null as an empty string', async () => {
    const repository = new FakeAiJobRepository();
    const input: AiJobInsert = {
      company_id: null,
      user_id: null,
      course_id: null,
      operation: 'brief.analyse',
      stage: 'Stage 1',
      prompt: 'Analyze this brief.',
      system_instruction: null,
      response_format: 'json',
      provider_override: 'groq',
      gemini_allowed: true,
      groq_model: null,
      gemini_model: null,
      max_tokens: 1800,
    };

    const first = await new AiJobQueueService(repository).enqueue(input, 'null-scope-key');
    const retry = await new AiJobQueueService(repository).enqueue(input, 'null-scope-key');

    expect(retry).toEqual(first);
    expect(repository.inserts).toHaveLength(1);
  });

  it('keeps NULL and empty-string scopes distinct', async () => {
    const repository = new FakeAiJobRepository();
    const base: AiJobInsert = {
      company_id: null,
      user_id: null,
      course_id: null,
      operation: 'brief.analyse',
      stage: 'Stage 1',
      prompt: 'Analyze this brief.',
      system_instruction: null,
      response_format: 'json',
      provider_override: 'groq',
      gemini_allowed: true,
      groq_model: null,
      gemini_model: null,
      max_tokens: 1800,
    };

    await new AiJobQueueService(repository).enqueue(base, 'null-empty-scope-key');
    await new AiJobQueueService(repository).enqueue(
      { ...base, company_id: '', user_id: '' },
      'null-empty-scope-key'
    );

    expect(repository.inserts).toHaveLength(2);
  });

  it('returns an actionable error when the idempotency migration is missing', async () => {
    const repository = new FakeAiJobRepository();
    repository.missingIdempotencyColumn = true;
    const queue = new AiJobQueueService(repository);

    await expect(
      queue.enqueue(
        {
          company_id: COMPANY_A_ID,
          user_id: USER_A_ID,
          course_id: null,
          operation: 'brief.analyse',
          stage: 'Stage 1',
          prompt: 'Analyze this brief.',
          system_instruction: null,
          response_format: 'json',
          provider_override: 'groq',
          gemini_allowed: true,
          groq_model: null,
          gemini_model: null,
          max_tokens: 1800,
        },
        'not-migrated-key'
      )
    ).rejects.toMatchObject({
      code: 'AI_JOB_IDEMPOTENCY_MIGRATION_REQUIRED',
      status: 503,
    });
    expect(repository.inserts).toHaveLength(0);
  });

  it('refuses to insert when the durable unique index is missing', async () => {
    const repository = new FakeAiJobRepository();
    repository.missingUniqueIndex = true;
    const queue = new AiJobQueueService(repository);

    await expect(
      queue.enqueue(
        {
          company_id: COMPANY_A_ID,
          user_id: USER_A_ID,
          course_id: null,
          operation: 'brief.analyse',
          stage: 'Stage 1',
          prompt: 'Analyze this brief.',
          system_instruction: null,
          response_format: 'json',
          provider_override: 'groq',
          gemini_allowed: true,
          groq_model: null,
          gemini_model: null,
          max_tokens: 1800,
        },
        'missing-index-key'
      )
    ).rejects.toMatchObject({
      code: 'AI_JOB_IDEMPOTENCY_MIGRATION_REQUIRED',
      status: 503,
    });

    expect(repository.readinessChecks).toBe(1);
    expect(repository.inserts).toHaveLength(0);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const repository = new FakeAiJobRepository();
    const input: AiJobInsert = {
      company_id: COMPANY_A_ID,
      user_id: USER_A_ID,
      course_id: null,
      operation: 'brief.analyse',
      stage: 'Stage 1',
      prompt: 'First prompt.',
      system_instruction: null,
      response_format: 'json',
      provider_override: 'groq',
      gemini_allowed: true,
      groq_model: null,
      gemini_model: null,
      max_tokens: 1800,
    };
    await new AiJobQueueService(repository).enqueue(input, 'same-key');

    await expect(
      new AiJobQueueService(repository).enqueue({ ...input, prompt: 'Changed prompt.' }, 'same-key')
    ).rejects.toMatchObject({ code: 'AI_JOB_IDEMPOTENCY_CONFLICT', status: 409 });
  });

  it('captures only approved requests when n8n mode is enabled', async () => {
    vi.stubEnv('AI_EXECUTION_MODE', 'n8n');
    const repository = new FakeAiJobRepository();
    const queue = new AiJobQueueService(repository);
    const context = {
      companyId: COMPANY_A_ID,
      userId: USER_A_ID,
      courseId: null,
      stage: 'Stage 1',
      operation: 'brief.analyse' as const,
      idempotencyKey: 'capture-key',
      requestFingerprint: 'same-request-fingerprint',
      queue,
    };

    await expect(
      withAiJobCapture(context, () =>
        enqueueCapturedAiRequest({
          operation: 'brief.analyse',
          provider: 'groq',
          model: 'openai/gpt-oss-20b',
          prompt: 'Exact task prompt.',
          systemInstruction: 'Return JSON.',
          responseFormat: 'json',
          maxTokens: 1800,
        })
      )
    ).rejects.toBeInstanceOf(AiJobQueuedError);
    expect(repository.inserts[0]).toMatchObject({
      course_id: null,
      operation: 'brief.analyse',
      prompt: 'Exact task prompt.',
      provider_override: 'groq',
      max_tokens: 1800,
    });

    await withAiJobCapture(context, () =>
      enqueueCapturedAiRequest({
        operation: 'curriculum.propose',
        provider: 'groq',
        prompt: 'Unsupported operation prompt.',
      })
    );
    expect(repository.inserts).toHaveLength(1);
  });

  it('keeps router requests in legacy mode outside explicit queue capture', async () => {
    vi.stubEnv('AI_EXECUTION_MODE', 'legacy');
    const repository = new FakeAiJobRepository();
    const queue = new AiJobQueueService(repository);
    await withAiJobCapture(
      {
        companyId: COMPANY_A_ID,
        userId: USER_A_ID,
        courseId: null,
        stage: 'Stage 1',
        operation: 'brief.analyse',
        idempotencyKey: 'legacy-key',
        requestFingerprint: 'legacy-fingerprint',
        queue,
      },
      () =>
        enqueueCapturedAiRequest({
          operation: 'brief.analyse',
          provider: 'groq',
          prompt: 'Legacy prompt.',
        })
    );
    expect(repository.inserts).toHaveLength(0);
  });

  it('returns completed results only to the owning company user', async () => {
    const repository = new FakeAiJobRepository();
    repository.jobs.set(
      JOB_ID,
      buildJob({
        status: 'completed',
        result_text: JSON.stringify({
          analysedAt: '2026-12-14T00:00:00.000Z',
          summary: 'Brief checked.',
          missingInformation: [],
          contradictions: [],
          recommendedClarifications: [],
          extractedTopics: [],
        }),
        provider: 'groq',
        model: 'openai/gpt-oss-20b',
        usage: { input_tokens: 80, output_tokens: 40 },
        completed_at: new Date().toISOString(),
      })
    );
    const app = createTestApp(new AiJobQueueService(repository));
    const owned = await request(app)
      .get(`/api/v2/ai/jobs/${JOB_ID}`)
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID);
    const crossTenant = await request(app)
      .get(`/api/v2/ai/jobs/${JOB_ID}`)
      .set('Authorization', 'Bearer token-admin-b')
      .set('X-Company-Id', COMPANY_B_ID);

    expect(owned.status).toBe(200);
    expect(owned.body.status).toBe('completed');
    expect(owned.body.result.summary).toBe('Brief checked.');
    expect(owned.body.result_text).toContain('Brief checked.');
    expect(crossTenant.status).toBe(404);
  });

  it('returns safe failed-job status and errors', async () => {
    const repository = new FakeAiJobRepository();
    repository.jobs.set(
      JOB_ID,
      buildJob({
        status: 'failed',
        error_message: 'Provider failed with key gsk_1234567890abcdef.',
        attempts: 2,
        max_attempts: 2,
      })
    );
    const app = createTestApp(new AiJobQueueService(repository));
    const response = await request(app)
      .get(`/api/v2/ai/jobs/${JOB_ID}`)
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID);

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('failed');
    expect(response.body.error).not.toContain('gsk_');
    expect(response.body.attempts).toBe(2);
  });

  it('rejects unsupported queued operations', async () => {
    vi.stubEnv('AI_EXECUTION_MODE', 'n8n');
    const app = createTestApp(new AiJobQueueService(new FakeAiJobRepository()));
    const response = await request(app)
      .post('/api/v2/ai/jobs')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ operation: 'curriculum.propose', input: {} });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('AI_JOB_OPERATION_NOT_ALLOWED');
  });

  it('creates an approved job through POST /ai/jobs without calling a provider', async () => {
    vi.stubEnv('AI_EXECUTION_MODE', 'n8n');
    vi.stubEnv('GROQ_API_KEY', 'gsk_test_queue_integration_key_123456789');
    const repository = new FakeAiJobRepository();
    const app = createTestApp(new AiJobQueueService(repository));
    const response = await request(app)
      .post('/api/v2/ai/jobs')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .set('X-Idempotency-Key', 'route-job-key')
      .send({
        operation: 'brief.analyse',
        courseId: 'unsaved-course-1',
        input: {
          brief: { title: 'Queue test brief' },
          sources: [],
          provider: 'groq',
          model: 'openai/gpt-oss-20b',
        },
      });

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ success: true, jobId: JOB_ID, status: 'queued' });
    expect(repository.inserts).toHaveLength(1);
    expect(repository.inserts[0]).toMatchObject({
      company_id: COMPANY_A_ID,
      user_id: 'user-author-a',
      course_id: null,
      operation: 'brief.analyse',
      response_format: 'json',
    });
    expect(repository.inserts[0].prompt).toContain('Queue test brief');
  });

  it('queues an approved operation when the provider is resolved from routing policy', async () => {
    vi.stubEnv('AI_EXECUTION_MODE', 'n8n');
    vi.stubEnv('GROQ_API_KEY', 'gsk_test_queue_integration_key_123456789');
    const repository = new FakeAiJobRepository();
    const app = createTestApp(new AiJobQueueService(repository));
    const response = await request(app)
      .post('/api/v2/ai/jobs')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .set('X-Idempotency-Key', 'policy-provider-key')
      .send({
        operation: 'brief.analyse',
        input: {
          brief: { title: 'Routing policy provider test' },
          sources: [],
        },
      });

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ success: true, jobId: JOB_ID, status: 'queued' });
    expect(repository.inserts[0].provider_override).toBe('groq');
  });

  it('runs expired-lock recovery when an owned processing job passes the four-minute lease', async () => {
    const repository = new FakeAiJobRepository();
    repository.jobs.set(
      JOB_ID,
      buildJob({
        status: 'processing',
        locked_at: new Date(Date.now() - 5 * 60_000).toISOString(),
      })
    );
    const queue = new AiJobQueueService(repository);

    await queue.findOwned({ id: JOB_ID, companyId: COMPANY_A_ID, userId: USER_A_ID });
    expect(repository.recoveries).toBe(1);
  });
});
