import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyAiFailure } from '../src/utils/apiClient.js';
import { expandStubsInBatches } from '../src/utils/stubExpansionClient.js';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import {
  analyseCourseBriefWithAI,
  designAssessmentsWithAI,
} from '../src/server/ai/stageTasks.js';
import {
  buildSampleCourseProject,
  COMPANY_A_ID,
  createInMemoryTenantEnv,
} from './helpers/testFixtures.js';

const mockCreate = vi.fn();

vi.mock('groq-sdk', () => {
  return {
    default: class MockGroq {
      chat = {
        completions: {
          create: mockCreate,
        },
      };
    },
  };
});

describe('Groq Cloud Rate-Limit Resilience, Cooldowns & Retry-After Propagation', () => {
  const prevGroqKey = process.env.GROQ_API_KEY;

  beforeEach(async () => {
    mockCreate.mockReset();
    process.env.GROQ_API_KEY = 'gsk_test_primary_key_123456';
    const { clearGroqCooldownsForTest } = await import('../src/server/ai/groqProvider.js');
    clearGroqCooldownsForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevGroqKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevGroqKey;
  });

  it('skips rate-limited primary model using cooldown tracking and succeeds on high-TPM backup model', async () => {
    const { groqProvider } = await import('../src/server/ai/groqProvider.js');

    const triedModels: string[] = [];
    mockCreate.mockImplementation(async (args: any) => {
      triedModels.push(args.model);
      if (args.model === 'openai/gpt-oss-120b') {
        const err: any = new Error('429 Rate limit reached for model openai/gpt-oss-120b. Please try again in 15s.');
        err.status = 429;
        throw err;
      }
      return {
        choices: [{ message: { content: JSON.stringify({ ok: true, usedModel: args.model }) } }],
        usage: { prompt_tokens: 400, completion_tokens: 120 },
      };
    });

    const firstRes = await groqProvider.execute({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      prompt: 'Generate test output',
      responseFormat: 'json',
      timeoutMs: 15000,
    });

    expect(firstRes.failoverUsed).toBe(true);
    expect(firstRes.model).toBe('openai/gpt-oss-20b');
    expect(triedModels).toEqual([
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
    ]);

    // Second request without preferBackupModel should skip cooled-down primary completely!
    triedModels.length = 0;
    const secondRes = await groqProvider.execute({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      prompt: 'Second request while primary cooled down',
      responseFormat: 'json',
      timeoutMs: 15000,
    });

    expect(secondRes.model).toBe('openai/gpt-oss-20b');
    expect(triedModels).toEqual(['openai/gpt-oss-20b']);
  });

  it('caps default max_tokens to 3200 and shrinks max_tokens immediately on 413 TPM size errors', async () => {
    const { groqProvider } = await import('../src/server/ai/groqProvider.js');

    const observedMaxTokens: number[] = [];
    mockCreate.mockImplementation(async (args: any) => {
      observedMaxTokens.push(args.max_tokens);
      if (observedMaxTokens.length === 1) {
        const err: any = new Error('413 Request too large for model: Requested 4800, Limit 4000 TPM');
        err.status = 413;
        throw err;
      }
      return {
        choices: [{ message: { content: JSON.stringify({ recovered: true }) } }],
      };
    });

    const res = await groqProvider.execute({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      prompt: 'Test 413 compaction',
      responseFormat: 'json',
      timeoutMs: 15000,
    });

    expect(JSON.parse(res.text)).toEqual({ recovered: true });
    expect(observedMaxTokens[0]).toBe(3200);
    expect(observedMaxTokens[1]).toBeLessThanOrEqual(1800);
  });

  it('returns 429 AI_PROVIDER_RATE_LIMIT with Retry-After and providerRetryAfterSeconds when all Groq models saturate', async () => {
    const env = createInMemoryTenantEnv();
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use(
      '/api',
      createApiRouter({
        rateLimitStore: new MemoryRateLimitStore(),
        tenantDeps: {
          authVerifier: env.authVerifier,
          service: env.service,
          isConfiguredFn: () => true,
        },
      })
    );

    const { GroqRateLimitError } = await import('../src/server/ai/groqProvider.js');
    vi.spyOn(aiRouter, 'execute').mockRejectedValueOnce(
      new GroqRateLimitError('Groq Cloud rate limit reached. Please retry in 9s.', 9)
    );

    const project = buildSampleCourseProject();
    const res = await request(app)
      .post('/api/v2/brief/analyse')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        brief: project.brief,
        sources: project.sources,
      });

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('9');
    expect(res.body.code).toBe('AI_PROVIDER_RATE_LIMIT');
    expect(res.body.providerRetryAfterSeconds).toBe(9);
    // Must classify as provider_capacity so apiFetchWithAiBackup triggers backup failover cleanly
    expect(
      classifyAiFailure({ status: res.status } as Response, res.body)
    ).toBe('provider_capacity');
  });

  it('stageTasks brief analysis and assessment design pass bounded maxTokens <= 3200', async () => {
    const project = buildSampleCourseProject();
    const captured: Array<{ maxTokens?: number; timeoutMs?: number }> = [];

    vi.spyOn(aiRouter, 'execute').mockImplementation(async (params: any) => {
      captured.push({ maxTokens: params.maxTokens, timeoutMs: params.timeoutMs });
      if (captured.length === 1) {
        return {
          text: JSON.stringify({
            analysedAt: new Date().toISOString(),
            summary: 'Ok',
            missingInformation: [],
            contradictions: [],
            recommendedClarifications: [],
            extractedTopics: ['Lawful processing'],
          }),
          provider: 'groq',
          model: 'openai/gpt-oss-120b',
        } as any;
      }
      return {
        text: JSON.stringify({
          strategySummary: '50% knowledge / 50% practical, pass mark 70% proposed.',
          passRequirementPercent: 70,
          knowledgeWeightPercent: 50,
          practicalWeightPercent: 50,
          items: project.assessments.items,
        }),
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
      } as any;
    });

    await analyseCourseBriefWithAI({ brief: project.brief, sources: project.sources });
    await designAssessmentsWithAI({
      brief: project.brief,
      curriculum: project.curriculum,
      outcomes: project.outcomes,
    });

    expect(captured).toHaveLength(2);
    expect(captured[0].maxTokens).toBeLessThanOrEqual(2000);
    expect(captured[1].maxTokens).toBeLessThanOrEqual(3200);
  });

  it('escalates to high-TPM Groq fallback model (llama-4-scout) when both 120b and 20b hit 429 TPM rate limits', async () => {
    const { groqProvider } = await import('../src/server/ai/groqProvider.js');

    const triedModels: string[] = [];
    mockCreate.mockImplementation(async (args: any) => {
      triedModels.push(args.model);
      if (args.model === 'openai/gpt-oss-120b' || args.model === 'openai/gpt-oss-20b') {
        const err: any = new Error(`429 Rate limit reached for ${args.model}. Please try again in 12s.`);
        err.status = 429;
        throw err;
      }
      return {
        choices: [{ message: { content: JSON.stringify({ recoveredWithHighTpm: true, model: args.model }) } }],
        usage: { prompt_tokens: 450, completion_tokens: 180 },
      };
    });

    const res = await groqProvider.execute({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      prompt: 'Generate lesson content',
      responseFormat: 'json',
      maxTokens: 6000,
      timeoutMs: 20000,
    });

    expect(triedModels).toEqual([
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'meta-llama/llama-4-scout-17b-16e-instruct',
    ]);
    expect(res.model).toBe('meta-llama/llama-4-scout-17b-16e-instruct');
    expect(res.failoverUsed).toBe(true);
    expect(JSON.parse(res.text).recoveredWithHighTpm).toBe(true);
  });

  it('automatically waits out brief (<= 6.5s) rate-limit windows across models and succeeds on retry', async () => {
    const { groqProvider } = await import('../src/server/ai/groqProvider.js');

    let attempts = 0;
    mockCreate.mockImplementation(async (args: any) => {
      attempts++;
      if (attempts <= 4) {
        const err: any = new Error(`429 Rate limit reached for ${args.model}. Please try again in 950ms.`);
        err.status = 429;
        throw err;
      }
      return {
        choices: [{ message: { content: JSON.stringify({ recoveredAfterBriefWait: true }) } }],
      };
    });

    const res = await groqProvider.execute({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      prompt: 'Generate assessment strategy',
      responseFormat: 'json',
      timeoutMs: 18000,
    });

    expect(attempts).toBe(5);
    expect(JSON.parse(res.text)).toEqual({ recoveredAfterBriefWait: true });
  });

  it('expandStubsInBatches retries a batch automatically after brief 429 providerRetryAfterSeconds instead of aborting', async () => {
    const project = buildSampleCourseProject();
    const mod = project.curriculum.modules[0];
    const lesson = mod.lessons[0];
    let batchCalls = 0;

    const mockFetch = vi.fn(async () => {
      batchCalls++;
      if (batchCalls === 1) {
        return new Response(
          JSON.stringify({
            success: false,
            code: 'AI_PROVIDER_RATE_LIMIT',
            providerRetryAfterSeconds: 3,
            backupAlreadyAttempted: true,
            error: 'Groq Cloud rate limit reached across primary and secondary models. Please retry in 3s.',
          }),
          { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '3' } }
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          expandedCount: 1,
          clearedLessonPlanIds: [lesson.id],
          updatedContent: {
            modules: [
              {
                moduleId: mod.id,
                moduleNumber: 1,
                title: mod.title,
                lessons: [
                  {
                    ...project.content.modules[0].lessons[0],
                    lessonPlanId: lesson.id,
                    needsAuthoring: false,
                  },
                ],
                workplaceCaseStudies: [],
                scenarios: [],
                knowledgeChecks: [],
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const result = await expandStubsInBatches({
      project,
      queue: [
        {
          targetType: 'lesson',
          moduleId: mod.id,
          moduleOrder: 1,
          targetId: lesson.id,
          title: lesson.title,
          reason: 'Stub',
          templateFieldContext: 'Context',
        },
      ],
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      fetchImpl: mockFetch,
    });

    expect(batchCalls).toBe(2);
    expect(result.totalExpanded).toBe(1);
    expect(result.errors).toEqual([]);
  });
});
