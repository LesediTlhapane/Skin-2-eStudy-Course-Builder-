import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { AiConcurrencyManager } from '../src/server/ai/concurrencyManager.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import { clearGeminiCooldownsForTest } from '../src/server/ai/geminiProvider.js';
import { clearGroqCooldownsForTest } from '../src/server/ai/groqProvider.js';
import { clearIdempotencyCacheForTest } from '../src/server/ai/idempotencyCache.js';
import {
  clearUsageTelemetryForTest,
  getAiUsageStats,
} from '../src/server/ai/usageTelemetry.js';
import { DEFAULT_QA_WEIGHTS } from '../src/data/templates.js';
import {
  apiFetchWithAiBackup,
  cancelActiveAiOperation,
  clearActiveAiOperationsForTest,
  isActiveAiOperation,
} from '../src/utils/apiClient.js';
import {
  buildSampleCourseProject,
  COMPANY_A_ID,
  createInMemoryTenantEnv,
} from './helpers/testFixtures.js';

function buildMockQaJson(score = 88): string {
  return JSON.stringify({
    dimensions: DEFAULT_QA_WEIGHTS.map(w => ({
      id: w.id,
      label: w.label,
      weight: w.weight,
      score,
      findings: ['Verified aligned'],
      supportingEvidence: ['Clear structure'],
      weaknesses: [],
      affectedSections: [],
      recommendedCorrections: [],
    })),
    aiAdditionalCriticalFailures: [],
    verdictExplanation: 'Meets all eStudy QA criteria.',
  });
}

function buildTestApp(opts?: {
  maxPerUser?: number;
  maxPerCompany?: number;
  leaseMs?: number;
  now?: () => number;
  qaRouteDeadlineMs?: number;
  aiRouteDeadlineMs?: number;
}) {
  const env = createInMemoryTenantEnv();
  const manager = new AiConcurrencyManager({
    maxPerUser: opts?.maxPerUser ?? 2,
    maxPerCompany: opts?.maxPerCompany ?? 5,
    leaseMs: opts?.leaseMs ?? 65_000,
    now: opts?.now,
  });
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use(
    '/api',
    createApiRouter({
      rateLimitMaxPerMin: 200,
      rateLimitStore: new MemoryRateLimitStore(),
      tenantDeps: {
        authVerifier: env.authVerifier,
        service: env.service,
        isConfiguredFn: () => true,
      },
      aiConcurrency: { manager },
      qaRouteDeadlineMs: opts?.qaRouteDeadlineMs,
      aiRouteDeadlineMs: opts?.aiRouteDeadlineMs,
    })
  );
  return { app, env, manager };
}

function createGate() {
  let resolveGate!: () => void;
  const promise = new Promise<void>(resolve => {
    resolveGate = resolve;
  });
  return { promise, release: () => resolveGate() };
}

describe('AI Concurrency, Stage 6 QA Deduplication, Failover & 504 Recovery (10 Production Scenarios)', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    clearIdempotencyCacheForTest();
    clearUsageTelemetryForTest();
    clearGeminiCooldownsForTest();
    clearGroqCooldownsForTest();
    clearActiveAiOperationsForTest();
    aiRouter.setBackupAdaptersForTest(null);
    process.env.GROQ_API_KEY = 'gsk_test_concurrency_key_1';
    process.env.GEMINI_API_KEY = 'AIzaTestGeminiConcurrencyKey123456';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    aiRouter.setBackupAdaptersForTest(null);
    clearActiveAiOperationsForTest();
    process.env = { ...savedEnv };
  });

  it('1 & 2 & 3. Allows two simultaneous requests, blocks a 3rd with 429 AI_CONCURRENCY_LIMIT, and releases locks cleanly after success', async () => {
    const { app, manager } = buildTestApp({ maxPerUser: 2, maxPerCompany: 5 });
    const project = buildSampleCourseProject();
    const gate1 = createGate();
    const gate2 = createGate();
    const started1 = createGate();
    const started2 = createGate();

    let callIdx = 0;
    vi.spyOn(aiRouter, 'execute').mockImplementation(async () => {
      const idx = ++callIdx;
      if (idx === 1) {
        started1.release();
        await gate1.promise;
      } else {
        started2.release();
        await gate2.promise;
      }
      return {
        text: JSON.stringify({
          summary: `Brief analysis #${idx}`,
          gaps: [],
          assumptions: [],
          recommendations: [],
        }),
        provider: 'groq',
        model: 'openai/gpt-oss-20b',
        durationMs: 25,
      };
    });

    // Two simultaneous requests from same user -> both acquire slots under limit=2
    const req1 = (async () =>
      request(app)
        .post('/api/v2/brief/analyse')
        .set('Authorization', 'Bearer token-author-a')
        .set('X-Company-Id', COMPANY_A_ID)
        .send({ brief: { ...project.brief, title: 'Course One' }, sources: [] }))();

    await started1.promise;

    const req2 = (async () =>
      request(app)
        .post('/api/v2/brief/analyse')
        .set('Authorization', 'Bearer token-author-a')
        .set('X-Company-Id', COMPANY_A_ID)
        .send({ brief: { ...project.brief, title: 'Course Two' }, sources: [] }))();

    await started2.promise;

    const midSnapshot = manager.getSnapshot(COMPANY_A_ID, 'user-author-a');
    expect(midSnapshot.userActive).toBe(2);
    expect(midSnapshot.companyActive).toBe(2);

    // Third simultaneous request from same user -> 429 AI_CONCURRENCY_LIMIT (scope: 'user')
    const req3 = await request(app)
      .post('/api/v2/brief/analyse')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ brief: { ...project.brief, title: 'Course Three' }, sources: [] });

    expect(req3.status).toBe(429);
    expect(req3.body.code).toBe('AI_CONCURRENCY_LIMIT');
    expect(req3.body.scope).toBe('user');
    expect(req3.body.activeCount).toBe(2);
    expect(req3.body.limit).toBe(2);
    expect(req3.body.requestId).toMatch(/^ai-/);

    // Complete first two requests -> both succeed and locks are fully released
    gate1.release();
    gate2.release();
    const [res1, res2] = await Promise.all([req1, req2]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    const afterSnapshot = manager.getSnapshot(COMPANY_A_ID, 'user-author-a');
    expect(afterSnapshot.userActive).toBe(0);
    expect(afterSnapshot.companyActive).toBe(0);

    // Next request succeeds immediately after release
    const req4 = await request(app)
      .post('/api/v2/brief/analyse')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ brief: { ...project.brief, title: 'Course Four' }, sources: [] });
    expect(req4.status).toBe(200);

    // Verify diagnostic telemetry captured lock_acquired, lock_rejected, lock_released without secrets
    const stats = getAiUsageStats(COMPANY_A_ID);
    const events = (stats.recentDiagnostics || []).map(d => d.event);
    expect(events).toContain('lock_acquired');
    expect(events).toContain('lock_rejected');
    expect(events).toContain('lock_released');
  });

  it('4. Releases concurrency lock reliably via finally after provider failure', async () => {
    const { app, manager } = buildTestApp({ maxPerUser: 1, maxPerCompany: 2 });
    const project = buildSampleCourseProject();

    const spy = vi
      .spyOn(aiRouter, 'execute')
      .mockRejectedValueOnce(Object.assign(new Error('Upstream 503 outage'), { status: 503 }))
      .mockResolvedValueOnce({
        text: JSON.stringify({
          summary: 'Recovered analysis',
          gaps: [],
          assumptions: [],
          recommendations: [],
        }),
        provider: 'groq',
        model: 'openai/gpt-oss-20b',
        durationMs: 12,
      });

    const failedRes = await request(app)
      .post('/api/v2/brief/analyse')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ brief: project.brief, sources: [] });

    expect(failedRes.status).toBe(503);
    expect(failedRes.body.requestId).toMatch(/^ai-/);
    expect(manager.getSnapshot(COMPANY_A_ID, 'user-author-a').userActive).toBe(0);

    // Immediate retry succeeds because failed request released its lock
    const retryRes = await request(app)
      .post('/api/v2/brief/analyse')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ brief: project.brief, sources: [] });

    expect(retryRes.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(manager.getSnapshot(COMPANY_A_ID, 'user-author-a').userActive).toBe(0);
  });

  it('5. Recovers automatically from stale/orphaned concurrency and QA locks after lease TTL expiry', () => {
    let fakeNow = 1_700_000_000_000;
    const manager = new AiConcurrencyManager({
      maxPerUser: 2,
      maxPerCompany: 5,
      leaseMs: 30_000,
      now: () => fakeNow,
    });

    // Simulate two serverless invocations that froze/crashed without invoking release()
    const slot1 = manager.acquireSlot({
      companyId: COMPANY_A_ID,
      userId: 'user-author-a',
      endpoint: '/v2/qa/evaluate',
      operation: 'qa.evaluate',
    });
    const slot2 = manager.acquireSlot({
      companyId: COMPANY_A_ID,
      userId: 'user-author-a',
      endpoint: '/v2/content/generate-lesson',
      operation: 'content.generate_lesson',
    });
    const qaLock = manager.acquireQaLock({
      qaKey: `${COMPANY_A_ID}:user-author-a:course-1`,
      requestId: slot1.requestId,
      companyId: COMPANY_A_ID,
      userId: 'user-author-a',
      courseId: 'course-1',
    });

    expect(slot1.allowed).toBe(true);
    expect(slot2.allowed).toBe(true);
    expect(qaLock.allowed).toBe(true);

    // Before lease expiry, user is blocked at 2/2 and QA lock is active
    const blockedBeforeExpiry = manager.acquireSlot({
      companyId: COMPANY_A_ID,
      userId: 'user-author-a',
      endpoint: '/v2/qa/evaluate',
      operation: 'qa.evaluate',
    });
    expect(blockedBeforeExpiry.allowed).toBe(false);
    expect(manager.hasActiveQaLock(`${COMPANY_A_ID}:user-author-a:course-1`)).toBe(true);

    // Advance clock past lease TTL -> stale locks auto-evicted and recovered
    fakeNow += 31_000;

    expect(manager.hasActiveQaLock(`${COMPANY_A_ID}:user-author-a:course-1`)).toBe(false);
    const recoveredSlot = manager.acquireSlot({
      companyId: COMPANY_A_ID,
      userId: 'user-author-a',
      endpoint: '/v2/qa/evaluate',
      operation: 'qa.evaluate',
    });
    expect(recoveredSlot.allowed).toBe(true);
    expect(recoveredSlot.userActiveCount).toBe(1);
    recoveredSlot.release?.('handler_finally');

    const stats = getAiUsageStats(COMPANY_A_ID);
    expect(stats.staleLocksRecoveredToday).toBeGreaterThanOrEqual(2);
    expect((stats.recentDiagnostics || []).some(e => e.event === 'lock_lease_expired')).toBe(true);
  });

  it('6. Rejects duplicate QA submissions cleanly without consuming extra concurrency slots and deduplicates on the client', async () => {
    const { app, manager } = buildTestApp({ maxPerUser: 2, maxPerCompany: 5 });
    const project = buildSampleCourseProject();
    const started = createGate();
    const gate = createGate();

    const spy = vi.spyOn(aiRouter, 'execute').mockImplementation(async () => {
      started.release();
      await gate.promise;
      return {
        text: buildMockQaJson(90),
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        durationMs: 30,
      };
    });

    const firstQa = (async () =>
      request(app)
        .post('/api/v2/qa/evaluate')
        .set('Authorization', 'Bearer token-author-a')
        .set('X-Company-Id', COMPANY_A_ID)
        .send({ project, weights: DEFAULT_QA_WEIGHTS }))();

    await started.promise;

    // Duplicate QA for same course is blocked with scope: 'qa_duplicate' and leaves userActive at 1 (not 2)
    const dupQa = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(dupQa.status).toBe(429);
    expect(dupQa.body.code).toBe('AI_CONCURRENCY_LIMIT');
    expect(dupQa.body.scope).toBe('qa_duplicate');
    expect(manager.getSnapshot(COMPANY_A_ID, 'user-author-a').userActive).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);

    gate.release();
    const firstDone = await firstQa;
    expect(firstDone.status).toBe(200);
    expect(manager.getSnapshot(COMPANY_A_ID, 'user-author-a').userActive).toBe(0);
    expect(manager.getSnapshot(COMPANY_A_ID, 'user-author-a').qaLocksActive).toBe(0);

    // Client-side operationKey deduplication prevents duplicate network requests while QA is active
    const clientGate = createGate();
    let fetchCalls = 0;
    const mockFetch = vi.fn(async () => {
      fetchCalls += 1;
      await clientGate.promise;
      return new Response(JSON.stringify({ success: true, report: { id: 'qa-ok' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const c1 = apiFetchWithAiBackup('/api/v2/qa/evaluate', { project }, {
      fetchImpl: mockFetch,
      operationKey: 'qa.evaluate:course-1',
    });
    expect(isActiveAiOperation('qa.evaluate:course-1')).toBe(true);

    const c2 = await apiFetchWithAiBackup('/api/v2/qa/evaluate', { project }, {
      fetchImpl: mockFetch,
      operationKey: 'qa.evaluate:course-1',
    });
    expect(c2.failureCategory).toBe('concurrency_limit');
    expect(fetchCalls).toBe(1);

    clientGate.release();
    const c1Res = await c1;
    expect(c1Res.res.ok).toBe(true);
    expect(isActiveAiOperation('qa.evaluate:course-1')).toBe(false);
  });

  it('7. Allows QA evaluation while another AI generation is running under default limit=2 and blocks a 3rd', async () => {
    const { app, manager } = buildTestApp({ maxPerUser: 2, maxPerCompany: 5 });
    const project = buildSampleCourseProject();
    const genStarted = createGate();
    const genGate = createGate();
    const qaStarted = createGate();
    const qaGate = createGate();

    vi.spyOn(aiRouter, 'execute').mockImplementation(async req => {
      if (req.operation === 'qa.evaluate') {
        qaStarted.release();
        await qaGate.promise;
        return {
          text: buildMockQaJson(87),
          provider: 'gemini',
          model: 'gemini-3.8-flash',
          durationMs: 25,
        };
      }
      genStarted.release();
      await genGate.promise;
      return {
        text: JSON.stringify({
          summary: 'Brief ok',
          gaps: [],
          assumptions: [],
          recommendations: [],
        }),
        provider: 'groq',
        model: 'openai/gpt-oss-20b',
        durationMs: 20,
      };
    });

    const genReq = (async () =>
      request(app)
        .post('/api/v2/brief/analyse')
        .set('Authorization', 'Bearer token-author-a')
        .set('X-Company-Id', COMPANY_A_ID)
        .send({ brief: project.brief, sources: [] }))();

    await genStarted.promise;

    const qaReq = (async () =>
      request(app)
        .post('/api/v2/qa/evaluate')
        .set('Authorization', 'Bearer token-author-a')
        .set('X-Company-Id', COMPANY_A_ID)
        .send({ project, weights: DEFAULT_QA_WEIGHTS }))();

    await qaStarted.promise;
    expect(manager.getSnapshot(COMPANY_A_ID, 'user-author-a').userActive).toBe(2);

    // A 3rd simultaneous request is cleanly rejected with 429
    const thirdReq = await request(app)
      .post('/api/v2/curriculum/check-coverage')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ brief: project.brief, sources: [], curriculum: project.curriculum });
    expect(thirdReq.status).toBe(429);
    expect(thirdReq.body.code).toBe('AI_CONCURRENCY_LIMIT');

    genGate.release();
    qaGate.release();
    const [genRes, qaRes] = await Promise.all([genReq, qaReq]);
    expect(genRes.status).toBe(200);
    expect(qaRes.status).toBe(200);
    expect(manager.getSnapshot(COMPANY_A_ID, 'user-author-a').userActive).toBe(0);
  });

  it('8. Supports clean frontend cancellation via AbortController/cancelActiveAiOperation without firing backup retries and allows immediate retry', async () => {
    let fetchCount = 0;
    const mockFetch = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted.');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ success: true, report: { id: 'qa-after-cancel' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    });

    const pending = apiFetchWithAiBackup(
      '/api/v2/qa/evaluate',
      { project: { id: 'course-cancel' } },
      {
        fetchImpl: mockFetch,
        operationKey: 'qa.evaluate:course-cancel',
        retryDelayMs: 0,
      }
    );

    expect(isActiveAiOperation('qa.evaluate:course-cancel')).toBe(true);
    const cancelled = cancelActiveAiOperation('qa.evaluate:course-cancel');
    expect(cancelled).toBe(true);

    const cancelResult = await pending;
    expect(cancelResult.failureCategory).toBe('cancelled');
    expect(cancelResult.usedBackupModel).toBe(false);
    expect(fetchCount).toBe(1); // Must NOT trigger backup retry on cancel
    expect(isActiveAiOperation('qa.evaluate:course-cancel')).toBe(false);

    // Immediate retry without refreshing page succeeds cleanly
    const retryResult = await apiFetchWithAiBackup(
      '/api/v2/qa/evaluate',
      { project: { id: 'course-cancel' } },
      {
        fetchImpl: mockFetch,
        operationKey: 'qa.evaluate:course-cancel',
        retryDelayMs: 0,
      }
    );
    expect(retryResult.res.ok).toBe(true);
    expect((retryResult.data as any).report.id).toBe('qa-after-cancel');
    expect(fetchCount).toBe(2);
  });

  it('9. Fails over cleanly from Gemini primary timeout/failure to Groq secondary within budget and records failover diagnostics', async () => {
    const geminiAdapter = aiRouter.getAdapter('gemini');
    const groqAdapter = aiRouter.getAdapter('groq');

    let geminiObservedTimeoutMs = 0;
    vi.spyOn(geminiAdapter, 'isConfigured').mockReturnValue(true);
    vi.spyOn(groqAdapter, 'isConfigured').mockReturnValue(true);
    vi.spyOn(geminiAdapter, 'execute').mockImplementation(async req => {
      geminiObservedTimeoutMs = req.timeoutMs || 0;
      throw Object.assign(new Error('Gemini request timed out after 28s.'), {
        status: 504,
        code: 'AI_SERVER_TIMEOUT',
        retryable: true,
      });
    });
    const groqSpy = vi.spyOn(groqAdapter, 'execute').mockResolvedValue({
      text: buildMockQaJson(89),
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      durationMs: 40,
      usage: { inputTokens: 600, outputTokens: 350 },
    });

    const { app } = buildTestApp();
    const project = buildSampleCourseProject();

    const res = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS, routingMode: 'smart' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    // Primary Gemini timeout was bounded well below 48s so Groq failover had guaranteed budget
    expect(geminiObservedTimeoutMs).toBeGreaterThan(0);
    expect(geminiObservedTimeoutMs).toBeLessThanOrEqual(32_000);
    expect(groqSpy).toHaveBeenCalledTimes(1);
    expect(res.body.report.evaluationMetadata.provider).toBe('groq');
    expect(res.body.report.evaluationMetadata.failoverUsed).toBe(true);

    const stats = getAiUsageStats(COMPANY_A_ID);
    expect(stats.failoversToday).toBeGreaterThanOrEqual(1);
    expect((stats.recentDiagnostics || []).some(e => e.event === 'provider_failover')).toBe(true);
  });

  it('10. Returns structured JSON HTTP 504 with partial deterministic QA, releases locks immediately, and recovers on next retry', async () => {
    const { app, manager } = buildTestApp({
      maxPerUser: 1,
      maxPerCompany: 2,
      qaRouteDeadlineMs: 80, // Fast route deadline to verify structured 504 + lock recovery
    });
    const project = buildSampleCourseProject();

    let attempt = 0;
    vi.spyOn(aiRouter, 'execute').mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        // Hang longer than the route deadline
        await new Promise(resolve => setTimeout(resolve, 400));
      }
      return {
        text: buildMockQaJson(91),
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        durationMs: 15,
      };
    });

    const timeoutRes = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(timeoutRes.status).toBe(504);
    expect(timeoutRes.headers['content-type']).toContain('application/json');
    expect(timeoutRes.body.success).toBe(false);
    expect(timeoutRes.body.code).toBe('AI_SERVER_TIMEOUT');
    expect(timeoutRes.body.retryable).toBe(true);
    expect(timeoutRes.body.requestId).toMatch(/^ai-/);
    expect(timeoutRes.body.partialResult?.isPartialDeterministicOnly).toBe(true);

    // Locks MUST already be released right after 504 so user is NOT stuck at 429
    const snapAfter504 = manager.getSnapshot(COMPANY_A_ID, 'user-author-a');
    expect(snapAfter504.userActive).toBe(0);
    expect(snapAfter504.qaLocksActive).toBe(0);

    // Immediate retry succeeds cleanly with HTTP 200
    const retryRes = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(retryRes.status).toBe(200);
    expect(retryRes.body.success).toBe(true);
    expect(retryRes.body.report).toBeDefined();
    expect(manager.getSnapshot(COMPANY_A_ID, 'user-author-a').userActive).toBe(0);

    const stats = getAiUsageStats(COMPANY_A_ID);
    expect((stats.recentDiagnostics || []).some(e => e.event === 'timeout')).toBe(true);
  });
});
