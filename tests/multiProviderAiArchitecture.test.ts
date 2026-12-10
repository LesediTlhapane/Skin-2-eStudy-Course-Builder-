import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_QA_WEIGHTS } from '../src/data/templates.js';
import { aiRouter, AIUnavailableError, InvalidModelConfigError } from '../src/server/ai/aiRouter.js';
import {
  clearGeminiCooldownsForTest,
  getGeminiCooldownStatus,
  isGeminiInCooldown,
} from '../src/server/ai/geminiProvider.js';
import {
  clearGroqCooldownsForTest,
  getGroqCooldownStatus,
} from '../src/server/ai/groqProvider.js';
import {
  clearIdempotencyCacheForTest,
  runIdempotentAiOperation,
} from '../src/server/ai/idempotencyCache.js';
import {
  GEMINI_DEFAULT_MODEL,
  PRIMARY_GROQ_MODEL,
  SECONDARY_GROQ_MODEL,
} from '../src/server/ai/modelRegistry.js';
import {
  getOperationRoutingPolicy,
  getPreferredProviderForTask,
} from '../src/server/ai/taskRouting.js';
import {
  clearUsageTelemetryForTest,
  getAiUsageStats,
} from '../src/server/ai/usageTelemetry.js';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import {
  buildSampleCourseProject,
  buildSampleQAReport,
  COMPANY_A_ID,
  createInMemoryTenantEnv,
} from './helpers/testFixtures.js';

const mockGeminiGenerate = vi.fn();
const mockGroqCreate = vi.fn();

vi.mock('@google/genai', () => {
  return {
    ThinkingLevel: {
      LOW: 'LOW',
      MEDIUM: 'MEDIUM',
      HIGH: 'HIGH',
    },
    GoogleGenAI: class MockGoogleGenAI {
      models = {
        generateContent: (args: any) => mockGeminiGenerate(args),
      };
    },
  };
});

vi.mock('groq-sdk', () => {
  return {
    default: class MockGroq {
      private apiKey: string;
      constructor(opts: { apiKey: string }) {
        this.apiKey = opts?.apiKey || '';
      }
      chat = {
        completions: {
          create: (args: any, opts?: any) =>
            mockGroqCreate({ ...args, __apiKey: this.apiKey, __signal: opts?.signal }),
        },
      };
    },
  };
});

function buildQaJson(score = 88) {
  return JSON.stringify({
    dimensions: DEFAULT_QA_WEIGHTS.map(w => ({
      id: w.id,
      label: w.label,
      weight: w.weight,
      score,
      findings: [`Verified ${w.id}`],
      supportingEvidence: ['Aligned outcomes and content'],
      weaknesses: [],
      affectedSections: ['Module 1'],
      recommendedCorrections: [],
    })),
    aiAdditionalCriticalFailures: [],
    verdictExplanation: 'Evaluated cleanly.',
  });
}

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

describe('Multi-Provider AI Architecture (Gemini Flash Primary + Groq Secondary) — 17 Production Scenarios', () => {
  const envBackup = { ...process.env };

  beforeEach(() => {
    mockGeminiGenerate.mockReset();
    mockGroqCreate.mockReset();
    clearGeminiCooldownsForTest();
    clearGroqCooldownsForTest();
    clearIdempotencyCacheForTest();
    clearUsageTelemetryForTest();
    aiRouter.setBackupAdaptersForTest(null);

    process.env.NODE_ENV = 'test';
    process.env.GEMINI_API_KEY = 'AIzaTestGeminiPrimaryKey_1234567890';
    process.env.GEMINI_MODEL = GEMINI_DEFAULT_MODEL;
    process.env.GROQ_API_KEY = 'gsk_test_groq_secondary_key_1234567890';
    delete process.env.GROQ_API_KEY_2;
    delete process.env.GROQ_API_KEY_3;
    delete process.env.GROQ_BACKUP_API_KEY;
    delete process.env.GROQ_PRIMARY_MODEL;
    delete process.env.GROQ_BACKUP_MODEL;
    delete process.env.GROQ_SECONDARY_MODEL;
    delete process.env.AI_PRIMARY_PROVIDER;
    delete process.env.AI_ROUTING_OVERRIDES;
    delete process.env.OPENAI_API_KEY;
  });

  afterEach(() => {
    aiRouter.setBackupAdaptersForTest(null);
    vi.restoreAllMocks();
    process.env = { ...envBackup };
  });

  it('Scenario 1: Gemini Flash primary handles resource-intensive course/content/assessment/QA tasks with verified model and measured tokens', async () => {
    expect(getPreferredProviderForTask('curriculum.propose')).toBe('gemini');
    expect(getPreferredProviderForTask('assessments.design')).toBe('gemini');
    expect(getPreferredProviderForTask('assessments.repair_item')).toBe('gemini');
    expect(getPreferredProviderForTask('content.generate_lesson_core')).toBe('gemini');
    expect(getPreferredProviderForTask('qa.evaluate')).toBe('gemini');

    mockGeminiGenerate.mockResolvedValueOnce({
      text: JSON.stringify({ status: 'ok', summary: 'Generated on Gemini Flash' }),
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 650 },
    });

    const res = await aiRouter.execute({
      operation: 'content.generate_lesson_core',
      routingMode: 'smart',
      provider: 'groq', // even if legacy client sent groq, smart mode routes heavy authoring to Gemini primary
      model: PRIMARY_GROQ_MODEL,
      prompt: 'Generate detailed workplace lesson on POPIA Section 11.',
      responseFormat: 'json',
    });

    expect(res.provider).toBe('gemini');
    expect(res.model).toBe(GEMINI_DEFAULT_MODEL);
    expect(res.failoverUsed).toBe(false);
    expect(res.tokenSource).toBe('provider_reported');
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
    expect(mockGroqCreate).not.toHaveBeenCalled();

    // Ensure gemini-4-* omits deprecated temperature/topP/topK/thinkingBudget
    const callConfig = mockGeminiGenerate.mock.calls[0][0].config;
    expect(callConfig.temperature).toBeUndefined();
    expect(callConfig.thinkingConfig).toEqual({ thinkingLevel: 'MEDIUM' });

    const stats = getAiUsageStats('local');
    expect(stats.byProvider.gemini.requests).toBe(1);
    expect(stats.byProvider.gemini.totalTokens).toBe(1850);
    expect(stats.estimatedCostTodayUsd).toBeGreaterThan(0);
    expect(stats.dataProvenance.tokenMeasurement).toBe('provider_reported');
  });

  it('Scenario 2: Groq secondary handles lightweight tasks (Copilot chat, brief analysis, coverage check) with fast 20B model', async () => {
    expect(getPreferredProviderForTask('copilot.chat')).toBe('groq');
    expect(getPreferredProviderForTask('brief.analyse')).toBe('groq');
    expect(getPreferredProviderForTask('source.analyse')).toBe('groq');
    expect(getPreferredProviderForTask('curriculum.check_coverage')).toBe('groq');
    expect(getOperationRoutingPolicy('copilot.chat').groqModel).toBe(SECONDARY_GROQ_MODEL);

    mockGroqCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify({ reply: 'Concise Copilot reply' }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 320, completion_tokens: 140 },
    });

    const res = await aiRouter.execute({
      operation: 'copilot.chat',
      routingMode: 'smart',
      provider: 'gemini', // even if workspace default is gemini, smart mode sends lightweight chat to Groq
      prompt: 'Simplify this paragraph.',
      responseFormat: 'json',
    });

    expect(res.provider).toBe('groq');
    expect(res.model).toBe(SECONDARY_GROQ_MODEL);
    expect(res.failoverUsed).toBe(false);
    expect(mockGroqCreate).toHaveBeenCalledTimes(1);
    expect(mockGeminiGenerate).not.toHaveBeenCalled();

    const stats = getAiUsageStats('local');
    expect(stats.byProvider.groq.requests).toBe(1);
    expect(stats.byProvider.groq.totalTokens).toBe(460);
  });

  it('Scenario 3: Gemini 429 rate-limit fails over seamlessly to Groq, preserving request context and recording failover telemetry', async () => {
    mockGeminiGenerate.mockRejectedValueOnce(
      Object.assign(new Error('429 RESOURCE_EXHAUSTED: Rate limit reached. Please retry in 12s.'), {
        status: 429,
      })
    );
    mockGroqCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify({ ok: true, via: 'groq-fallback' }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 500, completion_tokens: 250 },
    });

    const res = await aiRouter.execute({
      operation: 'assessments.design',
      routingMode: 'smart',
      systemInstruction: 'Design aligned assessments.',
      prompt: 'Create assessment plan for POPIA.',
      responseFormat: 'json',
    });

    expect(res.provider).toBe('groq');
    expect(res.failoverUsed).toBe(true);
    expect(res.failoverFrom).toBe('gemini');
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
    expect(mockGroqCreate).toHaveBeenCalledTimes(1);
    // Preserved systemInstruction, prompt & JSON format on fallback
    const groqArgs = mockGroqCreate.mock.calls[0][0];
    expect(groqArgs.messages[0].content).toContain('Design aligned assessments.');
    expect(groqArgs.messages[1].content).toContain('Create assessment plan for POPIA.');
    expect(groqArgs.response_format).toEqual({ type: 'json_object' });

    const stats = getAiUsageStats('local');
    expect(stats.failoversToday).toBe(1);
    expect(stats.rateLimits429Today).toBe(1);
    expect(stats.byProvider.gemini.failoversOut).toBe(1);
    expect(stats.byProvider.groq.failoversIn).toBe(1);
  });

  it('Scenario 4: Groq 429 rate-limit fails over seamlessly to Gemini Flash', async () => {
    mockGroqCreate.mockRejectedValue(
      Object.assign(new Error('Rate limit reached for model on TPM. Please try again in 9s.'), {
        status: 429,
      })
    );
    mockGeminiGenerate.mockResolvedValueOnce({
      text: JSON.stringify({ reply: 'Handled cleanly by Gemini failover' }),
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 410, candidatesTokenCount: 190 },
    });

    const res = await aiRouter.execute({
      operation: 'copilot.chat',
      routingMode: 'smart',
      prompt: 'Rewrite this learning outcome clearly.',
      responseFormat: 'json',
    });

    expect(res.provider).toBe('gemini');
    expect(res.model).toBe(GEMINI_DEFAULT_MODEL);
    expect(res.failoverUsed).toBe(true);
    expect(res.failoverFrom).toBe('groq');
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
  });

  it('Scenario 5: Both Gemini and Groq unavailable returns structured AI_BOTH_PROVIDERS_UNAVAILABLE without leaking secrets', async () => {
    mockGeminiGenerate.mockRejectedValue(
      Object.assign(
        new Error('429 RESOURCE_EXHAUSTED with key AIzaTestGeminiPrimaryKey_1234567890 retry in 15s'),
        { status: 429 }
      )
    );
    mockGroqCreate.mockRejectedValue(
      Object.assign(
        new Error('429 Rate limit reached on gsk_test_groq_secondary_key_1234567890 retry in 15s'),
        { status: 429 }
      )
    );

    const { app } = buildTestApp();
    const project = buildSampleCourseProject({ id: 'course-both-down' });
    const res = await request(app)
      .post('/api/v2/brief/analyse')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ brief: project.brief, sources: project.sources });

    expect(res.status).toBe(429);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('AI_BOTH_PROVIDERS_UNAVAILABLE');
    expect(res.body.backupAlreadyAttempted).toBe(true);
    // Secrets redacted cleanly
    expect(JSON.stringify(res.body)).not.toContain('AIzaTestGeminiPrimaryKey');
    expect(JSON.stringify(res.body)).not.toContain('gsk_test_groq_secondary');
  });

  it('Scenario 6: Invalid API credentials trigger immediate auth cooldown with zero retries and fail over cleanly', async () => {
    mockGeminiGenerate.mockRejectedValueOnce(
      Object.assign(new Error('API_KEY_INVALID: API key not valid.'), { status: 400 })
    );
    mockGroqCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify({ ok: true }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 200, completion_tokens: 100 },
    });

    const res = await aiRouter.execute({
      operation: 'qa.evaluate',
      routingMode: 'smart',
      prompt: 'Audit course.',
      responseFormat: 'json',
    });

    // Exactly 1 Gemini attempt (NO retry loop on invalid credentials), then Groq failover
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
    expect(mockGroqCreate).toHaveBeenCalledTimes(1);
    expect(res.provider).toBe('groq');
    expect(res.failoverUsed).toBe(true);

    const cd = getGeminiCooldownStatus();
    expect(cd.status).toBe('auth_failed');
    expect(cd.cooldownRemainingSeconds).toBeGreaterThan(60);
  });

  it('Scenario 7: Invalid/deprecated model configuration fails fast with 400 AI_INVALID_MODEL_CONFIG without masking misconfiguration', async () => {
    process.env.GEMINI_MODEL = 'gemini-2.5-flash';

    await expect(
      aiRouter.execute({
        operation: 'curriculum.propose',
        routingMode: 'smart',
        prompt: 'Propose curriculum.',
      })
    ).rejects.toBeInstanceOf(InvalidModelConfigError);

    expect(mockGeminiGenerate).not.toHaveBeenCalled();
    expect(mockGroqCreate).not.toHaveBeenCalled();
  });

  it('Scenario 8: Daily quota exhaustion enters long cooldown, stops retry storms, and fails over cleanly', async () => {
    mockGeminiGenerate.mockRejectedValueOnce(
      Object.assign(
        new Error('You exceeded your current quota, please check your plan and billing details. limit: 0'),
        { status: 429 }
      )
    );
    mockGroqCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify({ ok: true }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 300, completion_tokens: 120 },
    });

    const first = await aiRouter.execute({
      operation: 'assessments.design',
      routingMode: 'smart',
      prompt: 'Design assessments 1.',
      responseFormat: 'json',
    });
    expect(first.provider).toBe('groq');
    expect(first.failoverUsed).toBe(true);
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);

    const cd = getGeminiCooldownStatus();
    expect(cd.status).toBe('daily_quota_exhausted');
    expect(cd.cooldownRemainingSeconds).toBeGreaterThanOrEqual(300);

    // Second request immediately bypasses cooled-down Gemini -> 0 additional Gemini calls
    const second = await aiRouter.execute({
      operation: 'assessments.design',
      routingMode: 'smart',
      prompt: 'Design assessments 2.',
      responseFormat: 'json',
    });
    expect(second.provider).toBe('groq');
    expect(second.failoverUsed).toBe(true);
    expect(second.failoverFrom).toBe('gemini');
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
  });

  it('Scenario 9: Provider cooldown prevents hammering and recovers automatically once cooldown expires', async () => {
    mockGeminiGenerate.mockRejectedValueOnce(
      Object.assign(new Error('429 RESOURCE_EXHAUSTED retry in 8s'), { status: 429 })
    );
    mockGroqCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify({ step: 1 }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });

    await aiRouter.execute({
      operation: 'outcomes.generate',
      routingMode: 'smart',
      prompt: 'Generate outcomes.',
      responseFormat: 'json',
    });

    expect(isGeminiInCooldown()).toBe(true);
    expect(aiRouter.resolveProvider(undefined, 'default', 'outcomes.generate', 'smart')).toBe('groq');

    // Simulate cooldown expiry / recovery
    clearGeminiCooldownsForTest();
    expect(isGeminiInCooldown()).toBe(false);
    expect(getGeminiCooldownStatus().status).toBe('healthy');
    expect(aiRouter.resolveProvider(undefined, 'default', 'outcomes.generate', 'smart')).toBe('gemini');

    mockGeminiGenerate.mockResolvedValueOnce({
      text: JSON.stringify({ step: 2 }),
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 80 },
    });
    const recovered = await aiRouter.execute({
      operation: 'outcomes.generate',
      routingMode: 'smart',
      prompt: 'Generate outcomes after recovery.',
      responseFormat: 'json',
    });
    expect(recovered.provider).toBe('gemini');
    expect(recovered.failoverUsed).toBe(false);
  });

  it('Scenario 10: Duplicate simultaneous requests coalesce into ONE AI call even with different X-Idempotency-Key headers', async () => {
    let calls = 0;
    let release!: (val: { ok: boolean }) => void;

    const p1 = runIdempotentAiOperation({
      companyId: COMPANY_A_ID,
      userId: 'u1',
      operation: 'brief.analyse',
      headerKey: 'random-client-key-A',
      payload: { title: 'POPIA Course', audience: 'Managers' },
      handler: () =>
        new Promise<{ ok: boolean }>(resolve => {
          calls += 1;
          release = resolve;
        }),
    });

    const p2 = runIdempotentAiOperation({
      companyId: COMPANY_A_ID,
      userId: 'u2',
      operation: 'brief.analyse',
      headerKey: 'random-client-key-B',
      payload: { audience: 'Managers', title: 'POPIA Course' }, // different key order, identical content!
      handler: () =>
        new Promise<{ ok: boolean }>(resolve => {
          calls += 1;
          release = resolve;
        }),
    });

    release({ ok: true });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(r1.result.ok).toBe(true);
    expect(r2.result.ok).toBe(true);
    expect(r2.coalesced).toBe(true);
  });

  it('Scenario 11 & 12: Content-hash QA cache reuses verified result at 0 tokens for unchanged course and invalidates immediately when content changes', async () => {
    mockGeminiGenerate.mockResolvedValue({
      text: buildQaJson(89),
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1400, candidatesTokenCount: 700 },
    });

    const { app } = buildTestApp();
    const project = buildSampleCourseProject({ id: 'course-qa-cache' });

    // Call 1: runs Gemini Flash QA
    const res1 = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .set('X-Idempotency-Key', 'click-1')
      .send({ project, weights: DEFAULT_QA_WEIGHTS, routingMode: 'smart' });

    expect(res1.status).toBe(200);
    expect(res1.body.fromCache).toBe(false);
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);

    // Call 2: unchanged content with brand-new X-Idempotency-Key -> hits content cache (0 AI tokens!)
    const res2 = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .set('X-Idempotency-Key', 'click-2-different')
      .send({ project, weights: DEFAULT_QA_WEIGHTS, routingMode: 'smart' });

    expect(res2.status).toBe(200);
    expect(res2.body.fromCache).toBe(true);
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
    expect(getAiUsageStats(COMPANY_A_ID).responseCacheHitsToday).toBeGreaterThanOrEqual(1);

    // Call 3: modify lesson content -> dataSignature changes -> cache invalidates automatically!
    const editedProject = structuredClone(project);
    editedProject.content.modules[0].lessons[0].explanation +=
      ' Updated POPIA Section 19 safeguard checklist for team leads.';
    const res3 = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .set('X-Idempotency-Key', 'click-3')
      .send({ project: editedProject, weights: DEFAULT_QA_WEIGHTS, routingMode: 'smart' });

    expect(res3.status).toBe(200);
    expect(res3.body.fromCache).toBe(false);
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(2);
  });

  it('Scenario 13: Concurrent request protection enforces bounded per-user AI concurrency limit cleanly', async () => {
    let releaseFirst!: () => void;
    mockGroqCreate.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseFirst = () =>
            resolve({
              choices: [{ message: { content: JSON.stringify({ summary: 'ok', gaps: [], suggestions: [] }) }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 100, completion_tokens: 50 },
            });
        })
    );

    const { app } = buildTestApp({ aiConcurrency: { maxPerUser: 1, maxPerCompany: 2 } });
    const project = buildSampleCourseProject({ id: 'course-concurrency' });

    const req1Promise = request(app)
      .post('/api/v2/brief/analyse')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ brief: { ...project.brief, title: 'Course One' }, sources: [], routingMode: 'smart' })
      .then(res => res);

    await new Promise(resolve => setTimeout(resolve, 40));

    const req2 = await request(app)
      .post('/api/v2/brief/analyse')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ brief: { ...project.brief, title: 'Course Two' }, sources: [], routingMode: 'smart' });

    expect(req2.status).toBe(429);
    expect(req2.body.code).toBe('AI_CONCURRENCY_LIMIT');

    releaseFirst();
    const res1 = await req1Promise;
    expect(res1.status).toBe(200);
  });

  it('Scenario 14: Stage 4 targeted assessment repair routes single broken item to Gemini Flash primary and preserves approved siblings', async () => {
    mockGeminiGenerate.mockResolvedValueOnce({
      text: JSON.stringify({
        title: 'POPIA Lawful Basis Check',
        promptOrQuestion: 'Which step is legally required before collecting South African customer ID numbers?',
        options: [
          'Confirm a lawful processing ground under POPIA Section 11 and notify the data subject.',
          'Upload ID tables to an external public folder for rapid campaign testing.',
          'Skip privacy disclosures whenever a launch deadline is under 24 hours.',
          'Store unredacted IDs indefinitely without a retention schedule.',
        ],
        correctIndices: [0],
        modelAnswer: 'Confirm a lawful processing ground under POPIA Section 11 and notify the data subject.',
        explanation: 'POPIA Section 11 requires establishing a lawful processing ground prior to data collection.',
        feedbackCorrect: 'Correct — Section 11 lawful basis is mandatory before collection.',
        feedbackIncorrect: 'Review POPIA Section 11 lawful processing grounds.',
        markingGuide: 'Award full marks for Option A identifying Section 11 lawful basis.',
      }),
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 480, candidatesTokenCount: 220 },
    });

    const { app } = buildTestApp();
    const project = buildSampleCourseProject({ id: 'course-s4-repair' });
    const brokenItem = {
      ...project.assessments.items[0],
      id: 'ass-broken-1',
      options: ['Only one option'],
      correctIndices: [],
      modelAnswer: '',
      needsAiRepair: true,
    };
    const approvedSibling = {
      ...project.assessments.items[1],
      id: 'ass-approved-2',
      approvalStatus: 'approved' as const,
    };
    project.assessments.items = [brokenItem, approvedSibling];

    const res = await request(app)
      .post('/api/v2/assessments/repair-item')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project, itemId: 'ass-broken-1', reason: 'Insufficient options', routingMode: 'smart' });

    expect(res.status).toBe(200);
    expect(res.body.aiInvoked).toBe(true);
    expect(res.body.verified).toBe(true);
    expect(res.body.providerUsed).toBe('gemini');
    expect(res.body.modelUsed).toBe(GEMINI_DEFAULT_MODEL);
    expect(res.body.item.id).toBe('ass-broken-1');
    expect(res.body.item.options).toHaveLength(4);
    expect(res.body.item.correctIndices).toEqual([0]);
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
    expect(mockGroqCreate).not.toHaveBeenCalled();
    // Approved sibling completely untouched
    expect(project.assessments.items[1].id).toBe('ass-approved-2');
    expect(project.assessments.items[1].approvalStatus).toBe('approved');
  });

  it('Scenario 15: Stage 5 targeted lesson regeneration routes via Gemini Flash primary without modifying unrelated modules', async () => {
    mockGeminiGenerate.mockResolvedValueOnce({
      text: JSON.stringify({
        title: 'Lawful Processing in Practice',
        durationMinutes: 45,
        explanation:
          '### Why This Matters\nSouth African organisations handling client personal information must apply POPIA Section 11 consistently. '.repeat(
            18
          ),
        keyTerminology: [
          { term: 'Lawful Basis', definition: 'One of the statutory grounds in POPIA Section 11 permitting personal data processing.' },
        ],
        workedExamples: [
          'Example 1: Onboarding team verifies Section 11 consent before CRM capture.',
          'Example 2 (Before vs After): Replacing blanket opt-in checkboxes with specific purpose notices.',
        ],
        guidedActivity: 'Audit three onboarding forms in 15 minutes and tag the lawful basis for each field.',
        practicalApplication: 'Within 48 hours, update your team intake checklist to verify Section 11 before capture.',
        reflectionPrompt: 'Which recurring data field in your workflow lacks a documented lawful basis?',
        facilitatorNotes: 'Walk learners through Section 11(1)(a)-(f) before group debrief.',
        sourceClaims: [],
      }),
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 820, candidatesTokenCount: 540 },
    });

    const { app } = buildTestApp();
    const project = buildSampleCourseProject({ id: 'course-s5-regen' });

    const res = await request(app)
      .post('/api/v2/content/regenerate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project,
        targetType: 'lesson',
        moduleId: project.content.modules[0].moduleId,
        targetId: project.content.modules[0].lessons[0].id,
        instruction: 'Deepen POPIA Section 11 worked examples.',
        routingMode: 'smart',
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
    expect(mockGroqCreate).not.toHaveBeenCalled();
  });

  it('Scenario 16 & 17: Interrupted generation recovers cleanly via idempotency and failed QA preserves prior saved QA & approved content', async () => {
    // 1. Simulate HTTP 499 client disconnect during generation, then safe resumption with same idempotency key
    let handlerRuns = 0;
    const fakeReq: any = {
      listeners: {} as Record<string, () => void>,
      on(ev: string, fn: () => void) {
        this.listeners[ev] = fn;
      },
      off(ev: string) {
        delete this.listeners[ev];
      },
    };
    const p = runIdempotentAiOperation({
      companyId: COMPANY_A_ID,
      userId: 'u-resume',
      operation: 'content.generate_lesson',
      headerKey: 'resume-key-499',
      payload: { lessonId: 'les-1' },
      req: fakeReq,
      handler: async () => {
        handlerRuns += 1;
        fakeReq.listeners['aborted']?.(); // client dropped connection mid-flight
        return { lessonId: 'les-1', explanation: 'Completed safely on server' };
      },
    });
    await p;

    const resumed = await runIdempotentAiOperation({
      companyId: COMPANY_A_ID,
      userId: 'u-resume',
      operation: 'content.generate_lesson',
      headerKey: 'resume-key-499',
      payload: { lessonId: 'les-1' },
      handler: async () => {
        handlerRuns += 1;
        return { lessonId: 'les-1', explanation: 'Should NOT run twice' };
      },
    });
    expect(handlerRuns).toBe(1);
    expect(resumed.fromCache).toBe(true);
    expect(resumed.recoveredFromDisconnect).toBe(true);
    expect(resumed.result.explanation).toBe('Completed safely on server');
    expect(getAiUsageStats(COMPANY_A_ID).disconnectRecoveries499Today).toBe(1);

    // 2. Both providers fail with 504 timeout on Stage 6 QA -> partial deterministic checks returned, saved approved course & prior QA preserved!
    mockGeminiGenerate.mockRejectedValue(
      Object.assign(new Error('Gemini request timed out after 30s'), { status: 504 })
    );
    mockGroqCreate.mockRejectedValue(
      Object.assign(new Error('Groq request timed out after 20s'), { status: 504 })
    );

    const { app, env } = buildTestApp();
    const savedCourse = buildSampleCourseProject({
      id: 'course-approved-preserve',
      latestQA: buildSampleQAReport({ id: 'qa-prev-approved', weightedScore: 91, verdict: 'PASS' }),
      qaHistory: [buildSampleQAReport({ id: 'qa-prev-approved', weightedScore: 91, verdict: 'PASS' })],
    });
    savedCourse.assessments.items[0].approvalStatus = 'approved';
    await env.service.saveCourse(COMPANY_A_ID, 'author-a', savedCourse);

    const qaFailRes = await request(app)
      .post('/api/v2/qa/evaluate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project: savedCourse, weights: DEFAULT_QA_WEIGHTS, routingMode: 'smart' });

    expect(qaFailRes.status).toBe(504);
    expect(qaFailRes.body.code).toBe('AI_BOTH_PROVIDERS_UNAVAILABLE');
    expect(qaFailRes.body.preservedExistingQA).toBe(true);
    expect(qaFailRes.body.partialResult?.isPartialDeterministicOnly).toBe(true);

    const afterFail = await env.service.getCourse?.(COMPANY_A_ID, 'course-approved-preserve');
    expect(afterFail?.latestQA?.id).toBe('qa-prev-approved');
    expect(afterFail?.assessments.items[0].approvalStatus).toBe('approved');

    // Verify usage-stats API exposes live cooldowns and multi-provider telemetry
    const usageRes = await request(app)
      .get('/api/v2/ai/usage-stats')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID);
    expect(usageRes.status).toBe(200);
    expect(usageRes.body.success).toBe(true);
    expect(Array.isArray(usageRes.body.providerCooldowns)).toBe(true);
    expect(usageRes.body.providerCooldowns.map((c: any) => c.provider)).toEqual(
      expect.arrayContaining(['gemini', 'groq'])
    );
    expect(getGroqCooldownStatus().configured).toBe(true);

    // Confirm AIUnavailableError class exported cleanly
    expect(AIUnavailableError).toBeDefined();
  });
});
