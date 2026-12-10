import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_QA_WEIGHTS } from '../src/data/templates.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import { clearGroqCooldownsForTest } from '../src/server/ai/groqProvider.js';
import { clearIdempotencyCacheForTest } from '../src/server/ai/idempotencyCache.js';
import {
  DEPRECATED_GROQ_MODELS,
  PRIMARY_GROQ_MODEL,
  SECONDARY_GROQ_MODEL,
  getBackupModelForProvider,
  getDefaultModelForProvider,
  getRegisteredModels,
} from '../src/server/ai/modelRegistry.js';
import type { AIProviderAdapter } from '../src/server/ai/types.js';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { classifyAiFailure, formatAiErrorMessage } from '../src/utils/apiClient.js';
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
          create: (args: any, opts?: any) => mockCreate({ ...args, __apiKey: this.apiKey, __signal: opts?.signal }),
        },
      };
    },
  };
});

function buildDimensionsJson(dimensionIds: string[], score = 86, summaryText = 'Evaluated cleanly.') {
  const weightsById = new Map(DEFAULT_QA_WEIGHTS.map(w => [w.id as string, w]));
  return JSON.stringify({
    dimensions: dimensionIds.map(id => {
      const meta = weightsById.get(id);
      return {
        id,
        label: meta?.label || id,
        weight: meta?.weight || 8,
        score,
        findings: [`Verified ${id}`],
        supportingEvidence: ['Aligned outcomes and content'],
        weaknesses: [],
        affectedSections: ['Module 1'],
        recommendedCorrections: [],
      };
    }),
    aiAdditionalCriticalFailures: [],
    verdictExplanation: summaryText,
    batchSummary: summaryText,
  });
}

describe('Stage 6 QA Stabilisation — 10 Required Production Scenarios', () => {
  const envBackup = { ...process.env };

  beforeEach(() => {
    mockCreate.mockReset();
    clearGroqCooldownsForTest();
    aiRouter.setBackupAdaptersForTest(null);
    process.env.NODE_ENV = 'test';
    process.env.GROQ_API_KEY = 'gsk_primary_stabilisation_key_12345';
    delete process.env.GROQ_API_KEY_2;
    delete process.env.GROQ_BACKUP_API_KEY;
    delete process.env.GROQ_API_KEY_BACKUP;
    delete process.env.GROQ_API_KEYS;
    delete process.env.GROQ_PRIMARY_MODEL;
    delete process.env.GROQ_BACKUP_MODEL;
    delete process.env.GROQ_SECONDARY_MODEL;
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENAI_API_KEY;
  });

  afterEach(() => {
    aiRouter.setBackupAdaptersForTest(null);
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

  it('Scenario 1: Successful openai/gpt-oss-120b evaluation & centralised Primary/Secondary config (no deprecated llama-3.1-8b-instant)', async () => {
    expect(PRIMARY_GROQ_MODEL).toBe('openai/gpt-oss-120b');
    expect(SECONDARY_GROQ_MODEL).toBe('openai/gpt-oss-20b');
    expect(getDefaultModelForProvider('groq')).toBe('openai/gpt-oss-120b');
    expect(getBackupModelForProvider('groq', 'openai/gpt-oss-120b')).toBe('openai/gpt-oss-20b');
    expect(DEPRECATED_GROQ_MODELS.has('llama-3.1-8b-instant')).toBe(true);
    expect(getRegisteredModels('groq').map(m => m.id)).not.toContain('llama-3.1-8b-instant');

    const { app } = buildTestApp();
    const project = buildSampleCourseProject();

    mockCreate.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: buildDimensionsJson(DEFAULT_QA_WEIGHTS.map(w => w.id), 89),
          },
        },
      ],
      usage: { prompt_tokens: 1400, completion_tokens: 750 },
    });

    const res = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project,
        weights: DEFAULT_QA_WEIGHTS,
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.report.dimensions).toHaveLength(12);
    expect(res.body.report.evaluationMetadata.model).toBe('openai/gpt-oss-120b');
    expect(res.body.report.evaluationMetadata.provider).toBe('groq');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0].model).toBe('openai/gpt-oss-120b');
  });

  it('Scenario 2: Primary model unavailable (404 model_not_found) is NEVER retried and switches cleanly to openai/gpt-oss-20b (or fails with AI_MODEL_UNAVAILABLE if both 404)', async () => {
    const { app } = buildTestApp();
    const project = buildSampleCourseProject();

    const calledModels: string[] = [];
    mockCreate.mockImplementation(async (args: any) => {
      calledModels.push(args.model);
      if (args.model === 'openai/gpt-oss-120b') {
        const err: any = new Error('model_not_found: openai/gpt-oss-120b does not exist');
        err.status = 404;
        throw err;
      }
      return {
        choices: [{ message: { content: buildDimensionsJson(DEFAULT_QA_WEIGHTS.map(w => w.id), 85) } }],
        usage: { prompt_tokens: 1200, completion_tokens: 680 },
      };
    });

    const recoveredRes = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(recoveredRes.status).toBe(200);
    expect(recoveredRes.body.report.evaluationMetadata.model).toBe('openai/gpt-oss-20b');
    expect(recoveredRes.body.report.evaluationMetadata.failoverUsed).toBe(true);
    expect(calledModels).toEqual(['openai/gpt-oss-120b', 'openai/gpt-oss-20b']);

    // Now simulate BOTH 120b and 20b returning 404
    clearGroqCooldownsForTest();
    clearIdempotencyCacheForTest();
    mockCreate.mockReset();
    const callsBoth404: string[] = [];
    mockCreate.mockImplementation(async (args: any) => {
      callsBoth404.push(args.model);
      const err: any = new Error(`404 model_not_found: ${args.model}`);
      err.status = 404;
      throw err;
    });

    const unavailableRes = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(unavailableRes.status).toBe(502);
    expect(unavailableRes.body.code).toBe('AI_MODEL_UNAVAILABLE');
    expect(unavailableRes.body.retryable).toBe(false);
    expect(callsBoth404).toEqual(['openai/gpt-oss-120b', 'openai/gpt-oss-20b']);
    expect(classifyAiFailure({ status: unavailableRes.status } as Response, unavailableRes.body)).toBe(
      'model_unavailable'
    );
  });

  it('Scenario 3: Primary model rate limited (429) respects Retry-After, avoids flooding, and surfaces partial deterministic QA', async () => {
    const { app } = buildTestApp();
    const project = buildSampleCourseProject();

    mockCreate.mockImplementation(async (args: any) => {
      const err: any = new Error(
        `429 rate_limit_exceeded for organization org_123 on ${args.model}. Please try again in 14s.`
      );
      err.status = 429;
      throw err;
    });

    const res = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('14');
    expect(res.body.code).toBe('AI_PROVIDER_RATE_LIMIT');
    expect(res.body.providerRetryAfterSeconds).toBe(14);
    expect(res.body.retryable).toBe(true);
    // Org/account-wide rate limit on single key stops immediately after 1 call without flooding
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(res.body.partialResult?.isPartialDeterministicOnly).toBe(true);
    expect(res.body.partialResult?.aiEvaluationCompleted).toBe(false);
  });

  it('Scenario 4: Independent backup provider completes full 12-dimension evaluation when Groq fails/saturates', async () => {
    const { app } = buildTestApp();
    const project = buildSampleCourseProject();

    mockCreate.mockRejectedValue(
      Object.assign(new Error('429 rate_limit_exceeded on Groq account. Please try again in 25s.'), {
        status: 429,
      })
    );

    const backupExecute = vi.fn(async () => ({
      text: buildDimensionsJson(DEFAULT_QA_WEIGHTS.map(w => w.id), 87, 'Completed by independent Gemini backup.'),
      provider: 'gemini' as const,
      model: 'gemini-2.5-flash',
      failoverUsed: true,
      durationMs: 140,
    }));

    const mockBackupAdapter: AIProviderAdapter = {
      provider: 'gemini',
      name: 'Google Gemini (Backup)',
      isConfigured: () => true,
      getKeyCount: () => 1,
      execute: backupExecute,
    };
    aiRouter.setBackupAdaptersForTest([mockBackupAdapter]);

    const res = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(backupExecute).toHaveBeenCalledTimes(1);
    expect(res.body.report.dimensions).toHaveLength(12);
    expect(res.body.report.evaluationMetadata.provider).toBe('gemini');
    expect(res.body.report.evaluationMetadata.failoverUsed).toBe(true);
  });

  it('Scenario 5: Both providers unavailable returns structured AI_BOTH_PROVIDERS_UNAVAILABLE JSON & partial deterministic checks', async () => {
    const { app } = buildTestApp();
    const project = buildSampleCourseProject();

    mockCreate.mockRejectedValue(
      Object.assign(new Error('503 Service Unavailable from Groq Cloud'), { status: 503 })
    );

    const failingBackup: AIProviderAdapter = {
      provider: 'gemini',
      name: 'Google Gemini (Backup)',
      isConfigured: () => true,
      getKeyCount: () => 1,
      execute: vi.fn(async () => {
        throw Object.assign(new Error('Gemini backup service temporarily unavailable'), { status: 503 });
      }),
    };
    aiRouter.setBackupAdaptersForTest([failingBackup]);

    const res = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(res.status).toBe(502);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('AI_BOTH_PROVIDERS_UNAVAILABLE');
    expect(res.body.backupAlreadyAttempted).toBe(true);
    expect(res.body.retryable).toBe(true);
    expect(res.body.partialResult?.isPartialDeterministicOnly).toBe(true);
    expect(
      formatAiErrorMessage({ status: res.status } as Response, res.body, false)
    ).toMatch(/primary and backup AI providers are currently unavailable/i);
  });

  it('Scenario 6: Server timeout (504) classifies as AI_SERVER_TIMEOUT JSON (never HTML) and returns partial deterministic QA', async () => {
    const { app } = buildTestApp();
    const project = buildSampleCourseProject();

    mockCreate.mockRejectedValue(
      Object.assign(new Error('Gateway timeout waiting for Groq upstream'), { status: 504 })
    );

    const res = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(res.status).toBe(504);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('AI_SERVER_TIMEOUT');
    expect(res.body.retryable).toBe(true);
    expect(res.body.backupAlreadyAttempted).toBe(true);
    expect(res.body.partialResult?.isPartialDeterministicOnly).toBe(true);
    expect(classifyAiFailure({ status: 504 } as Response, res.body)).toBe('timeout');
  });

  it('Scenario 7: Invalid or deprecated model configuration fails cleanly with 400 AI_INVALID_MODEL_CONFIG without retrying API', async () => {
    const { app } = buildTestApp();
    const project = buildSampleCourseProject();

    // Case A: deprecated llama-3.1-8b-instant requested explicitly
    const resDeprecated = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project,
        weights: DEFAULT_QA_WEIGHTS,
        model: 'llama-3.1-8b-instant',
      });

    expect(resDeprecated.status).toBe(400);
    expect(resDeprecated.body.code).toBe('AI_INVALID_MODEL_CONFIG');
    expect(resDeprecated.body.retryable).toBe(false);
    expect(mockCreate).not.toHaveBeenCalled();

    // Case B: misconfigured GROQ_PRIMARY_MODEL env var (invalid model name still fails 400)
    process.env.GROQ_PRIMARY_MODEL = 'unknown/nonexistent-model';
    const resInvalidEnv = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project,
        weights: DEFAULT_QA_WEIGHTS,
      });

    expect(resInvalidEnv.status).toBe(400);
    expect(resInvalidEnv.body.code).toBe('AI_INVALID_MODEL_CONFIG');
    expect(mockCreate).not.toHaveBeenCalled();
    expect(classifyAiFailure({ status: 400 } as Response, resInvalidEnv.body)).toBe(
      'invalid_model_config'
    );

    // Case C: API key accidentally pasted into GROQ_PRIMARY_MODEL / GROQ_BACKUP_MODEL recovers safely to primary/secondary model
    process.env.GROQ_PRIMARY_MODEL = 'gsk_accidental_key_in_primary_model_12345';
    process.env.GROQ_BACKUP_MODEL = 'gsk_accidental_key_in_backup_model_67890';
    mockCreate.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: buildDimensionsJson(DEFAULT_QA_WEIGHTS.map(w => w.id), 87),
          },
        },
      ],
      usage: { prompt_tokens: 1200, completion_tokens: 650 },
    });

    const resKeyInModelEnv = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project,
        weights: DEFAULT_QA_WEIGHTS,
      });

    expect(resKeyInModelEnv.status).toBe(200);
    expect(resKeyInModelEnv.body.success).toBe(true);
    expect(resKeyInModelEnv.body.report.evaluationMetadata.model).toBe('openai/gpt-oss-120b');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0].model).toBe('openai/gpt-oss-120b');
  });

  it('Scenario 8: Repeated evaluation button clicks are deduplicated server-side without invoking AI twice', async () => {
    const { app } = buildTestApp({ aiConcurrency: { maxPerUser: 4, maxPerCompany: 8 } });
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
        text: buildDimensionsJson(DEFAULT_QA_WEIGHTS.map(w => w.id), 88),
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        durationMs: 20,
      };
    });

    const first = (async () =>
      request(app)
        .post('/api/v2/qa/evaluate')
        .set('Authorization', 'Bearer token-author-a')
        .set('X-Company-Id', COMPANY_A_ID)
        .send({ project, weights: DEFAULT_QA_WEIGHTS }))();

    await started;

    const second = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(second.status).toBe(429);
    expect(second.body.code).toBe('AI_CONCURRENCY_LIMIT');
    expect(second.body.scope).toBe('qa_duplicate');
    expect(spy).toHaveBeenCalledTimes(1);

    releaseFirst();
    const firstDone = await first;
    expect(firstDone.status).toBe(200);
  });

  it('Scenario 9: Partial deterministic QA checks run cleanly without fabricating AI scores or passing unevaluated courses', async () => {
    const { app } = buildTestApp();
    const project = buildSampleCourseProject();
    // Introduce a deterministic failure so partial audit captures real blockers
    project.outcomes.courseOutcomes[0].actionVerb = 'Understand';

    mockCreate.mockRejectedValue(
      Object.assign(new Error('504 Gateway timeout'), { status: 504 })
    );

    const res = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, weights: DEFAULT_QA_WEIGHTS });

    expect(res.status).toBe(504);
    expect(res.body.success).toBe(false);
    expect(res.body.report).toBeUndefined();

    const partial = res.body.partialResult;
    expect(partial).toBeDefined();
    expect(partial.isPartialDeterministicOnly).toBe(true);
    expect(partial.aiEvaluationCompleted).toBe(false);
    expect(partial.dimensions).toBeUndefined();
    expect(partial.weightedScore).toBeUndefined();
    expect(partial.verdict).toBeUndefined();
    expect(partial.statusLabel).toContain('INCOMPLETE');
    expect(typeof partial.alignmentScorePercent).toBe('number');
    expect(typeof partial.accessibilityAudit.scorePercent).toBe('number');
    expect(partial.durationValidation).toBeDefined();
    expect(partial.assessmentValidation).toBeDefined();
  });

  it('Scenario 10: Full 12-dimension QA evaluation (including 2x6 batched mode on large courses) preserves content, QA history, and saved projects', async () => {
    const { app, env } = buildTestApp();
    const priorQa = buildSampleQAReport({ id: 'qa-history-1', weightedScore: 84 });
    const baseProject = buildSampleCourseProject({
      id: 'course-full-batch-1',
      latestQA: priorQa,
      qaHistory: [priorQa],
    });

    // Expand lessons beyond compact threshold (> 4 lessons) to verify 2x6 batched evaluation keeps all 12 dimensions
    const baseLesson = baseProject.content.modules[0].lessons[0];
    baseProject.content.modules[0].lessons = [
      { ...baseLesson, id: 'l-1', title: 'Lesson 1: POPIA Foundations', explanation: 'Section 11 accountability and lawful processing explanations with worked compliance review steps. '.repeat(8) },
      { ...baseLesson, id: 'l-2', title: 'Lesson 2: Section 19 Safeguards', explanation: 'Technical and organisational security safeguards for South African records management. '.repeat(8) },
      { ...baseLesson, id: 'l-3', title: 'Lesson 3: Operator Contracts', explanation: 'Written operator agreements under Section 21 with breach reporting timelines. '.repeat(8) },
      { ...baseLesson, id: 'l-4', title: 'Lesson 4: Cross-Border Transfers', explanation: 'Section 72 adequacy and binding corporate rules in practice. '.repeat(8) },
      { ...baseLesson, id: 'l-5', title: 'Lesson 5: Incident Response', explanation: 'Section 22 notification workflows to the Information Regulator. '.repeat(8) },
    ];
    await env.service.saveCourse(COMPANY_A_ID, 'user-author-a', baseProject);

    // 1. Failed QA attempt must leave saved project, latestQA, qaHistory, and content 100% intact
    mockCreate.mockRejectedValue(
      Object.assign(new Error('429 rate_limit_exceeded org limit. Try again in 18s.'), { status: 429 })
    );
    const failedAttempt = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project: baseProject, weights: DEFAULT_QA_WEIGHTS });
    expect(failedAttempt.status).toBe(429);
    expect(failedAttempt.body.preservedExistingQA).toBe(true);

    const savedAfterFailure = await env.service.getCourse?.(COMPANY_A_ID, 'course-full-batch-1');
    expect(savedAfterFailure?.latestQA?.id).toBe('qa-history-1');
    expect(savedAfterFailure?.qaHistory).toHaveLength(1);
    expect(savedAfterFailure?.content.modules[0].lessons).toHaveLength(5);

    // 2. Full 12-dimension 2x6 batched QA evaluation succeeds and preserves exact scoring weights
    clearGroqCooldownsForTest();
    mockCreate.mockReset();
    mockCreate
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: buildDimensionsJson(
                DEFAULT_QA_WEIGHTS.slice(0, 6).map(w => w.id),
                88,
                'Batch 1 audit passed.'
              ),
            },
          },
        ],
        usage: { prompt_tokens: 1300, completion_tokens: 650 },
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: buildDimensionsJson(
                DEFAULT_QA_WEIGHTS.slice(6).map(w => w.id),
                86,
                'Batch 2 audit passed.'
              ),
            },
          },
        ],
        usage: { prompt_tokens: 1350, completion_tokens: 640 },
      });

    const fullRes = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project: baseProject, weights: DEFAULT_QA_WEIGHTS });

    expect(fullRes.status).toBe(200);
    expect(fullRes.body.success).toBe(true);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    const report = fullRes.body.report;
    expect(report.evaluationMetadata.evaluationMode).toBe('batched_2x6');
    expect(report.dimensions).toHaveLength(12);
    expect(report.dimensions.map((d: any) => d.id)).toEqual(DEFAULT_QA_WEIGHTS.map(w => w.id));
    expect(report.weightedScore).toBeGreaterThan(0);
    expect(['PASS', 'PASS WITH RECOMMENDATIONS', 'REVISION REQUIRED', 'FAIL']).toContain(
      report.verdict
    );

    // Saved project and prior qaHistory in repository remain untouched until client explicitly saves updated history
    const savedAfterSuccess = await env.service.getCourse?.(COMPANY_A_ID, 'course-full-batch-1');
    expect(savedAfterSuccess?.latestQA?.id).toBe('qa-history-1');
    expect(savedAfterSuccess?.qaHistory).toHaveLength(1);
    expect(savedAfterSuccess?.content.modules[0].lessons).toHaveLength(5);
  });

  it('Scenario 11: Primary timeout switches immediately to secondary model with low reasoning effort and sticky 2x6 batch failover', async () => {
    const { app } = buildTestApp();
    const baseProject = buildSampleCourseProject({ id: 'course-timeout-failover-1' });
    const baseLesson = baseProject.content.modules[0].lessons[0];
    baseProject.content.modules[0].lessons = [
      { ...baseLesson, id: 'l-1', title: 'Lesson 1', explanation: 'POPIA lawful processing module content. '.repeat(6) },
      { ...baseLesson, id: 'l-2', title: 'Lesson 2', explanation: 'POPIA security safeguards module content. '.repeat(6) },
      { ...baseLesson, id: 'l-3', title: 'Lesson 3', explanation: 'Operator contract rules module content. '.repeat(6) },
      { ...baseLesson, id: 'l-4', title: 'Lesson 4', explanation: 'Cross-border transfers module content. '.repeat(6) },
      { ...baseLesson, id: 'l-5', title: 'Lesson 5', explanation: 'Incident response module content. '.repeat(6) },
    ];

    const observedCalls: Array<{ model: string; reasoning_effort?: string }> = [];
    let batch2Started = false;
    mockCreate.mockImplementation(async (args: any) => {
      observedCalls.push({ model: args.model, reasoning_effort: args.reasoning_effort });
      if (args.model === 'openai/gpt-oss-120b') {
        const timeoutErr: any = new Error('Groq request timed out after 15s');
        timeoutErr.status = 504;
        throw timeoutErr;
      }
      if (!batch2Started) {
        batch2Started = true;
        return {
          choices: [
            {
              message: {
                content: buildDimensionsJson(
                  DEFAULT_QA_WEIGHTS.slice(0, 6).map(w => w.id),
                  86,
                  'Batch 1 completed via secondary model.'
                ),
              },
            },
          ],
          usage: { prompt_tokens: 1200, completion_tokens: 550 },
        };
      }
      return {
        choices: [
          {
            message: {
              content: buildDimensionsJson(
                DEFAULT_QA_WEIGHTS.slice(6).map(w => w.id),
                85,
                'Batch 2 completed via secondary model.'
              ),
            },
          },
        ],
        usage: { prompt_tokens: 1200, completion_tokens: 540 },
      };
    });

    const res = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project: baseProject, weights: DEFAULT_QA_WEIGHTS });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.report.evaluationMetadata.model).toBe('openai/gpt-oss-20b');
    expect(res.body.report.evaluationMetadata.failoverUsed).toBe(true);
    // Primary timed out once -> switched straight to 20b -> Batch 2 reused 20b directly (never retried timed-out 120b)
    expect(observedCalls.map(c => c.model)).toEqual([
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'openai/gpt-oss-20b',
    ]);
    expect(observedCalls.every(c => c.reasoning_effort === 'low')).toBe(true);
  });
});
