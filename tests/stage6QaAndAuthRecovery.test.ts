import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_QA_WEIGHTS } from '../src/data/templates.js';
import {
  bootstrapSupabaseSession,
  clearCorruptSupabaseStorage,
  clearLocalSupabaseSession,
  isInvalidRefreshTokenError,
  type StorageLike,
} from '../src/lib/supabaseClient.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import {
  clearGroqCooldownsForTest,
  getGroqApiKeys,
  groqProvider,
} from '../src/server/ai/groqProvider.js';
import { getBackupModelForProvider } from '../src/server/ai/modelRegistry.js';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import {
  apiFetchWithAiBackup,
  classifyAiFailure,
  formatAiErrorMessage,
} from '../src/utils/apiClient.js';
import {
  buildSampleCourseProject,
  buildSampleQAReport,
  COMPANY_A_ID,
  createInMemoryTenantEnv,
} from './helpers/testFixtures.js';

const mockCreate = vi.fn();

vi.mock('groq-sdk', () => {
  return {
    default: class MockGroq {
      private apiKey: string;
      constructor(opts: { apiKey: string }) {
        this.apiKey = opts?.apiKey || '';
      }
      chat = {
        completions: {
          create: (args: any) => mockCreate({ ...args, __apiKey: this.apiKey }),
        },
      };
    },
  };
});

function buildMockQaJson(score = 84) {
  return JSON.stringify({
    dimensions: DEFAULT_QA_WEIGHTS.map(w => ({
      id: w.id,
      label: w.label,
      weight: w.weight,
      score,
      findings: ['Verified structure'],
      supportingEvidence: ['Clear module progression'],
      weaknesses: [],
      affectedSections: ['Module 1'],
      recommendedCorrections: [],
    })),
    aiAdditionalCriticalFailures: [],
    verdictExplanation: 'Balanced QA audit completed.',
  });
}

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    get length() {
      return store.size;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
  };
}

describe('Stage 6 QA Rate-Limiting, Backup Failover & Supabase Auth Recovery', () => {
  const envBackup = { ...process.env };

  beforeEach(() => {
    mockCreate.mockReset();
    clearGroqCooldownsForTest();
    process.env.NODE_ENV = 'test';
    process.env.GROQ_API_KEY = 'gsk_primary_valid_test_key_001';
    delete process.env.GROQ_API_KEY_2;
    delete process.env.GROQ_BACKUP_API_KEY;
    delete process.env.GROQ_API_KEY_BACKUP;
    delete process.env.GROQ_API_KEYS;
    delete process.env.GROQ_BACKUP_MODEL;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...envBackup };
  });

  function buildTestApp(options?: { aiConcurrency?: { maxPerUser?: number; maxPerCompany?: number } }) {
    const env = createInMemoryTenantEnv();
    const app = express();
    app.use(express.json({ limit: '4mb' }));
    app.use(
      '/api',
      createApiRouter({
        rateLimitStore: new MemoryRateLimitStore(),
        aiConcurrency: options?.aiConcurrency,
        tenantDeps: {
          authVerifier: env.authVerifier,
          service: env.service,
          isConfiguredFn: () => true,
        },
      })
    );
    return { app, env };
  }

  it('1. Primary model success evaluates all 12 QA dimensions with compacted token budget', async () => {
    const { app } = buildTestApp();
    const project = buildSampleCourseProject();
    // Pad lesson explanation to verify QA input prompt stays compacted rather than sending unbounded text
    project.content.modules[0].lessons[0].explanation = 'Lawful POPIA governance explanation. '.repeat(80);

    let capturedArgs: any = null;
    mockCreate.mockImplementationOnce(async (args: any) => {
      capturedArgs = args;
      return {
        choices: [{ message: { content: buildMockQaJson(88) } }],
        usage: { prompt_tokens: 1450, completion_tokens: 720 },
      };
    });

    const res = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project,
        weights: DEFAULT_QA_WEIGHTS,
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.report.dimensions).toHaveLength(12);
    expect(capturedArgs.model).toBe('openai/gpt-oss-120b');
    expect(capturedArgs.max_tokens).toBeLessThanOrEqual(2000);
    // Compacted lesson excerpt keeps serialized user prompt lean
    const userMsg = String(capturedArgs.messages.find((m: any) => m.role === 'user')?.content || '');
    expect(userMsg.length).toBeLessThan(8500);
  });

  it('2. Primary model rate limit fails over cleanly to a distinct backup model & loads all backup env keys', async () => {
    process.env.GROQ_API_KEY = 'gsk_primary_key_alpha_12345';
    process.env.GROQ_API_KEY_2 = 'gsk_second_key_beta_12345';
    process.env.GROQ_BACKUP_API_KEY = 'gsk_backup_key_gamma_12345';
    process.env.GROQ_API_KEY_BACKUP = 'gsk_backup_alias_delta_1234';
    process.env.GROQ_API_KEYS = 'gsk_primary_key_alpha_12345, gsk_pool_key_epsilon_1234';
    expect(getGroqApiKeys()).toEqual([
      'gsk_primary_key_alpha_12345',
      'gsk_second_key_beta_12345',
      'gsk_backup_key_gamma_12345',
      'gsk_backup_alias_delta_1234',
      'gsk_pool_key_epsilon_1234',
    ]);

    // Verify getBackupModelForProvider / aiRouter never pick the exact same model as the failed primary
    expect(getBackupModelForProvider('groq', 'llama-3.3-70b-versatile')).toBe(
      'openai/gpt-oss-20b'
    );

    const { app } = buildTestApp();
    const project = buildSampleCourseProject();

    const calledModels: string[] = [];
    mockCreate.mockImplementation(async (args: any) => {
      calledModels.push(args.model);
      if (args.model === 'llama-3.3-70b-versatile') {
        const err: any = new Error('429 Rate limit reached for llama-3.3-70b-versatile. Please try again in 20s.');
        err.status = 429;
        throw err;
      }
      return {
        choices: [{ message: { content: buildMockQaJson(85) } }],
        usage: { prompt_tokens: 1300, completion_tokens: 680 },
      };
    });

    const res = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project,
        weights: DEFAULT_QA_WEIGHTS,
        provider: 'groq',
        model: 'llama-3.3-70b-versatile',
        useBackupModel: true,
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(calledModels[0]).toBe('openai/gpt-oss-20b');
    expect(calledModels).not.toContain('llama-3.3-70b-versatile');
  });

  it('3. All models rate-limited avoids blind Retry-After retries, excludes 404 models, and stops duplicate client failover', async () => {
    const { app } = buildTestApp();
    const project = buildSampleCourseProject();

    const hitCounts = new Map<string, number>();
    mockCreate.mockImplementation(async (args: any) => {
      hitCounts.set(args.model, (hitCounts.get(args.model) || 0) + 1);
      if (args.model === 'qwen/qwen3-32b') {
        const notFound: any = new Error('model_decommissioned: qwen/qwen3-32b does not exist');
        notFound.status = 404;
        throw notFound;
      }
      const err: any = new Error(`429 Rate limit reached for ${args.model}. Please try again in 22s.`);
      err.status = 429;
      throw err;
    });

    const apiRes = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project,
        weights: DEFAULT_QA_WEIGHTS,
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
      });

    expect(apiRes.status).toBe(429);
    expect(apiRes.body.code).toBe('AI_PROVIDER_RATE_LIMIT');
    expect(apiRes.body.providerRetryAfterSeconds).toBe(22);
    expect(apiRes.body.backupAlreadyAttempted).toBe(true);
    // Each model was called at most once because Retry-After (22s) exceeded immediate retry budget
    for (const count of hitCounts.values()) {
      expect(count).toBe(1);
    }

    // Frontend wrapper apiFetchWithAiBackup must NOT fire a redundant useBackupModel: true HTTP request!
    const clientFetchCalls: any[] = [];
    const clientRes = await apiFetchWithAiBackup<any>(
      '/api/v2/qa/evaluate',
      { project, weights: DEFAULT_QA_WEIGHTS },
      {
        retryDelayMs: 0,
        fetchImpl: async () => {
          clientFetchCalls.push(1);
          return new Response(JSON.stringify(apiRes.body), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '22' },
          });
        },
      }
    );

    expect(clientFetchCalls).toHaveLength(1);
    expect(clientRes.usedBackupModel).toBe(false);
    expect(classifyAiFailure(clientRes.res, clientRes.data)).toBe('provider_capacity');
    expect(formatAiErrorMessage(clientRes.res, clientRes.data, clientRes.usedBackupModel)).toMatch(
      /existing (?:course|saved QA\/content) (?:content was|were) preserved/i
    );

    // First call with qwen/qwen3-32b caches 404-unavailable; subsequent call must NOT re-call qwen/qwen3-32b
    await expect(
      groqProvider.execute({
        provider: 'groq',
        model: 'qwen/qwen3-32b',
        prompt: 'First call detects 404',
        timeoutMs: 12000,
      })
    ).rejects.toThrow(/rate limit/i);
    const callsAfterFirst = hitCounts.get('qwen/qwen3-32b') || 0;
    expect(callsAfterFirst).toBe(1);

    await expect(
      groqProvider.execute({
        provider: 'groq',
        model: 'qwen/qwen3-32b',
        prompt: 'Check unavailable cache',
        timeoutMs: 12000,
      })
    ).rejects.toThrow(/rate limit/i);
    expect(hitCounts.get('qwen/qwen3-32b')).toBe(callsAfterFirst);
  });

  it('4. Invalid API keys fail over to valid secondary key or return sanitized 502 AI_PROVIDER_AUTH_FAILED', async () => {
    process.env.GROQ_API_KEY = 'gsk_dead_invalid_key_11111';
    process.env.GROQ_BACKUP_API_KEY = 'gsk_live_valid_backup_22222';

    mockCreate.mockImplementation(async (args: any) => {
      if (args.__apiKey === 'gsk_dead_invalid_key_11111') {
        const authErr: any = new Error('401 Invalid API Key: gsk_dead_invalid_key_11111');
        authErr.status = 401;
        throw authErr;
      }
      return {
        choices: [{ message: { content: buildMockQaJson(83) } }],
      };
    });

    const recovered = await groqProvider.execute({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      prompt: 'Audit course',
      responseFormat: 'json',
      timeoutMs: 12000,
    });
    expect(recovered.failoverUsed).toBe(true);

    // Now test ALL keys invalid through the Express QA endpoint
    clearGroqCooldownsForTest();
    process.env.GROQ_API_KEY = 'gsk_secret_broken_key_99999';
    delete process.env.GROQ_BACKUP_API_KEY;
    mockCreate.mockRejectedValue(
      Object.assign(new Error('401 Invalid API Key gsk_secret_broken_key_99999'), { status: 401 })
    );

    const { app } = buildTestApp();
    const project = buildSampleCourseProject();
    const res = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('AI_PROVIDER_AUTH_FAILED');
    expect(JSON.stringify(res.body)).not.toContain('gsk_secret_broken_key_99999');
    expect(classifyAiFailure({ status: res.status } as Response, res.body)).toBe('ai_provider_auth');

    // apiFetchWithAiBackup must NOT perform backup retry on AI_PROVIDER_AUTH_FAILED
    let fetchCount = 0;
    const backupCheck = await apiFetchWithAiBackup<any>(
      '/api/v2/qa/evaluate',
      { project, weights: DEFAULT_QA_WEIGHTS },
      {
        retryDelayMs: 0,
        fetchImpl: async () => {
          fetchCount++;
          return new Response(JSON.stringify(res.body), {
            status: 502,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }
    );
    expect(fetchCount).toBe(1);
    expect(backupCheck.usedBackupModel).toBe(false);
    expect(backupCheck.failureCategory).toBe('ai_provider_auth');
  });

  it('5. Duplicate simultaneous QA submissions for the same course are blocked without invoking AI twice', async () => {
    const { app } = buildTestApp({ aiConcurrency: { maxPerUser: 3, maxPerCompany: 5 } });
    const project = buildSampleCourseProject();

    let releaseFirst!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    const spy = vi.spyOn(aiRouter, 'execute').mockImplementation(async () => {
      markStarted();
      await gate;
      return {
        text: buildMockQaJson(86),
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        durationMs: 20,
      };
    });

    const firstReq = (async () =>
      request(app)
        .post('/api/v2/qa/evaluate')
        .set('Authorization', 'Bearer token-author-a')
        .set('X-Company-Id', COMPANY_A_ID)
        .send({ project, weights: DEFAULT_QA_WEIGHTS }))();

    await started;

    const dupReq = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(dupReq.status).toBe(429);
    expect(dupReq.body.code).toBe('AI_CONCURRENCY_LIMIT');
    expect(dupReq.body.scope).toBe('qa_duplicate');
    expect(spy).toHaveBeenCalledTimes(1);

    releaseFirst();
    const firstDone = await firstReq;
    expect(firstDone.status).toBe(200);
  });

  it('6. Enforces concurrent AI request limits and distinguishes concurrency/app/provider 429 limits', async () => {
    const { app } = buildTestApp({ aiConcurrency: { maxPerUser: 1, maxPerCompany: 2 } });
    const project = buildSampleCourseProject();

    let releaseFirst!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    vi.spyOn(aiRouter, 'execute').mockImplementation(async () => {
      markStarted();
      await gate;
      return {
        text: buildMockQaJson(80),
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        durationMs: 15,
      };
    });

    const briefReq = (async () =>
      request(app)
        .post('/api/v2/brief/analyse')
        .set('Authorization', 'Bearer token-author-a')
        .set('X-Company-Id', COMPANY_A_ID)
        .send({ brief: project.brief, sources: project.sources }))();

    await started;

    // Different endpoint (/v2/qa/evaluate) by same user is blocked cleanly at maxPerUser=1
    const concurrentQa = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(concurrentQa.status).toBe(429);
    expect(concurrentQa.body.code).toBe('AI_CONCURRENCY_LIMIT');
    expect(concurrentQa.body.scope).toBe('user');
    expect(classifyAiFailure({ status: 429 } as Response, concurrentQa.body)).toBe('concurrency_limit');
    expect(
      classifyAiFailure(
        { status: 429 } as Response,
        { code: 'APP_RATE_LIMIT', retryAfterSeconds: 12 }
      )
    ).toBe('app_rate_limit');

    releaseFirst();
    const firstRes = await briefReq;
    expect(firstRes.status).toBe(200);
  });

  it('7. Preserves existing course content and prior QA report cleanly when QA evaluation fails', async () => {
    const { app, env } = buildTestApp();
    const priorQa = buildSampleQAReport({ id: 'qa-existing-preserved', weightedScore: 89 });
    const existingCourse = buildSampleCourseProject({
      id: 'course-preserve-1',
      latestQA: priorQa,
      qaHistory: [priorQa],
    });
    await env.service.saveCourse(COMPANY_A_ID, 'user-author-a', existingCourse);

    vi.spyOn(aiRouter, 'execute').mockRejectedValueOnce(
      Object.assign(new Error('Groq Cloud rate limit reached.'), {
        name: 'GroqRateLimitError',
        status: 429,
        retryAfterSeconds: 10,
        backupAlreadyAttempted: true,
      })
    );

    const failRes = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project: existingCourse, weights: DEFAULT_QA_WEIGHTS });

    expect(failRes.status).toBe(429);
    expect(failRes.body.success).toBe(false);

    // Persisted course and latestQA remain untouched
    const stored = await env.service.getCourse?.(COMPANY_A_ID, 'course-preserve-1');
    expect(stored?.latestQA?.id).toBe('qa-existing-preserved');
    expect(stored?.latestQA?.weightedScore).toBe(89);
    expect(stored?.qaHistory).toHaveLength(1);
    expect(stored?.content.modules[0].lessons[0].explanation).toBe(
      existingCourse.content.modules[0].lessons[0].explanation
    );
  });

  it('8. Handles invalid/expired/revoked Supabase refresh tokens cleanly without infinite retry loops', async () => {
    expect(isInvalidRefreshTokenError({ message: 'Invalid Refresh Token: Refresh Token Not Found', status: 400 })).toBe(true);
    expect(isInvalidRefreshTokenError({ message: 'Invalid Refresh Token: Already Used', status: 400 })).toBe(true);
    expect(isInvalidRefreshTokenError({ code: 'invalid_grant' })).toBe(true);
    expect(isInvalidRefreshTokenError({ message: 'Network timeout fetching resource' })).toBe(false);

    const storage = createMemoryStorage({
      'sb-xyzproj-auth-token': '{"refresh_token":"dead_tok"}',
      'sb-xyzproj-auth-token-code-verifier': 'abc',
      'estudy_active_company_id': COMPANY_A_ID,
      'estudy_v2_draft_backup': 'keep-this-draft',
    });

    let activeCompanyCleared = false;
    const signOutSpy = vi.fn(async () => ({ error: null }));
    const loadTenantSpy = vi.fn(async () => {});

    const invalidTokenResult = await bootstrapSupabaseSession({
      client: {
        auth: {
          getSession: async () => ({
            data: { session: null },
            error: { message: 'Invalid Refresh Token: Refresh Token Not Found', status: 400 },
          }),
          signOut: signOutSpy,
        },
      },
      storage,
      clearActiveCompanyStorage: () => {
        activeCompanyCleared = true;
        storage.removeItem('estudy_active_company_id');
      },
      loadTenantContext: loadTenantSpy,
    });

    expect(invalidTokenResult.status).toBe('cleared_invalid_session');
    expect(invalidTokenResult.session).toBeNull();
    expect(signOutSpy).toHaveBeenCalledWith({ scope: 'local' });
    expect(loadTenantSpy).not.toHaveBeenCalled();
    expect(activeCompanyCleared).toBe(true);
    expect(storage.store.has('sb-xyzproj-auth-token')).toBe(false);
    expect(storage.store.has('sb-xyzproj-auth-token-code-verifier')).toBe(false);
    // Unrelated local course draft must remain intact
    expect(storage.store.get('estudy_v2_draft_backup')).toBe('keep-this-draft');

    // Also test 401 from /api/v2/tenant/me clearing stale local session cleanly
    const signOutOn401Spy = vi.fn(async () => ({ error: null }));
    const storage2 = createMemoryStorage({
      'sb-xyzproj-auth-token': '{"access_token":"expired_jwt"}',
    });
    const rejectedJwtResult = await bootstrapSupabaseSession({
      client: {
        auth: {
          getSession: async () => ({
            data: { session: { access_token: 'expired_jwt' } as any },
            error: null,
          }),
          signOut: signOutOn401Spy,
        },
      },
      storage: storage2,
      loadTenantContext: async () => {
        const err: any = new Error('Invalid or expired authentication session.');
        err.status = 401;
        throw err;
      },
    });
    expect(rejectedJwtResult.status).toBe('cleared_invalid_session');
    expect(rejectedJwtResult.session).toBeNull();
    expect(signOutOn401Spy).toHaveBeenCalledWith({ scope: 'local' });
    expect(storage2.store.has('sb-xyzproj-auth-token')).toBe(false);

    // Direct helper cleanup check preserves unrelated keys
    const removed = clearCorruptSupabaseStorage(
      createMemoryStorage({
        'supabase.auth.token': 'stale',
        'other_key': 'preserve',
      })
    );
    expect(removed).toEqual(['supabase.auth.token']);
    await clearLocalSupabaseSession({
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        signOut: async () => {
          throw new Error('offline');
        },
      },
    }, createMemoryStorage({ 'sb-test-auth-token': 'x' }));
  });

  it('9. Restores valid Supabase session and tenant workspace permissions cleanly', async () => {
    const { app } = buildTestApp();
    const storage = createMemoryStorage({
      'sb-validproj-auth-token': '{"access_token":"token-dual-gov-a","refresh_token":"valid_ref"}',
    });
    const signOutSpy = vi.fn(async () => ({ error: null }));

    let restoredTenantBody: any = null;
    const result = await bootstrapSupabaseSession({
      client: {
        auth: {
          getSession: async () => ({
            data: {
              session: {
                access_token: 'token-dual-gov-a',
                user: { id: 'user-dual-gov-a', email: 'dual@acme.test' },
              } as any,
            },
            error: null,
          }),
          signOut: signOutSpy,
        },
      },
      storage,
      loadTenantContext: async token => {
        const meRes = await request(app)
          .get('/api/v2/tenant/me')
          .set('Authorization', `Bearer ${token}`);
        expect(meRes.status).toBe(200);
        restoredTenantBody = meRes.body;
      },
    });

    expect(result.status).toBe('restored');
    expect(result.session?.access_token).toBe('token-dual-gov-a');
    expect(signOutSpy).not.toHaveBeenCalled();
    expect(storage.store.has('sb-validproj-auth-token')).toBe(true);
    expect(restoredTenantBody.activeCompany.id).toBe(COMPANY_A_ID);
    expect(restoredTenantBody.activeRole).toBe('reviewer');
    expect(restoredTenantBody.activeGovernanceRoles).toEqual([
      'sme',
      'instructional_designer',
    ]);
  });
});
