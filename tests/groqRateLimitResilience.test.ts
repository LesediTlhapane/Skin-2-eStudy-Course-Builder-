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

  it('escalates to separate-quota Groq fallback model (qwen/qwen3.8-27b) even on per-model organization TPD limits', async () => {
    const { groqProvider } = await import('../src/server/ai/groqProvider.js');

    const triedModels: string[] = [];
    mockCreate.mockImplementation(async (args: any) => {
      triedModels.push(args.model);
      if (args.model === 'openai/gpt-oss-120b' || args.model === 'openai/gpt-oss-20b') {
        const err: any = new Error(
          `429 {"error":{"message":"Rate limit reached for model \`${args.model}\` in organization \`org_01m5c3wbr0exp953wk2z0znp0n\` service tier \`on_demand\` on tokens per day (TPD): Limit 200000, Used 199781, Requested 1286. Please try again in 7m40.944s."}}`
        );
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
      'qwen/qwen3.8-27b',
    ]);
    expect(res.model).toBe('qwen/qwen3.8-27b');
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

  it('parses Retry-After > 100s as seconds (not ms), caches cooled models across consecutive calls, and reports true minute-scale resets', async () => {
    const { groqProvider } = await import('../src/server/ai/groqProvider.js');

    const callLog: string[] = [];
    mockCreate.mockImplementation(async (args: any) => {
      callLog.push(args.model);
      const err: any = new Error(
        `429 {"error":{"message":"Rate limit reached for model \`${args.model}\` in organization \`org_01m5\` on tokens per day (TPD): Limit 200000, Used 199500, Requested 1500. Please try again in 9m22s."}}`
      );
      err.status = 429;
      // HTTP Retry-After = 562 seconds (> 100!) must NEVER be treated as 562ms -> 3s!
      err.headers = { get: (k: string) => (k.toLowerCase() === 'retry-after' ? '562' : null) };
      throw err;
    });

    await expect(
      groqProvider.execute({
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        prompt: 'Generate assessment strategy',
        responseFormat: 'json',
        timeoutMs: 15000,
      })
    ).rejects.toMatchObject({
      name: 'GroqRateLimitError',
      retryAfterSeconds: 562,
      message: expect.stringMatching(/daily token quota reached.*resets in ~10m/i),
    });

    expect(callLog).toEqual([
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'qwen/qwen3.8-27b',
      'meta-llama/llama-4-scout-17b-16e-instruct',
      'llama-3.3-70b-versatile',
    ]);

    // Immediate subsequent call must honor the 562s cooldown WITHOUT re-hitting Groq endpoints
    callLog.length = 0;
    await expect(
      groqProvider.execute({
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        prompt: 'Second immediate call',
        responseFormat: 'json',
        timeoutMs: 15000,
      })
    ).rejects.toMatchObject({
      name: 'GroqRateLimitError',
      message: expect.stringMatching(/daily token quota reached.*resets in ~10m/i),
    });
    expect(callLog).toEqual([]);
  });

  it('caches observed OTPM ceiling across calls/keys so qwen/qwen3.8-27b sends bounded max_tokens immediately without wasting quota', async () => {
    process.env.GROQ_API_KEY = 'gsk_test_primary_key_111111';
    process.env.GROQ_API_KEY_2 = 'gsk_test_secondary_key_222222';
    const { groqProvider } = await import('../src/server/ai/groqProvider.js');

    const seenMaxTokens: Array<{ model: string; maxTokens: number }> = [];
    mockCreate.mockImplementation(async (args: any) => {
      seenMaxTokens.push({ model: args.model, maxTokens: args.max_tokens });
      if (args.model === 'qwen/qwen3.8-27b' && args.max_tokens > 920) {
        const err: any = new Error(
          '429 Request too large for model `qwen/qwen3.8-27b` on output tokens per minute (OTPM): Limit 1000, Requested 1210.'
        );
        err.status = 429;
        throw err;
      }
      return {
        choices: [{ message: { content: JSON.stringify({ ok: true, model: args.model }) } }],
        usage: { prompt_tokens: 400, completion_tokens: 300 },
      };
    });

    const first = await groqProvider.execute({
      provider: 'groq',
      model: 'qwen/qwen3.8-27b',
      prompt: 'Author short section',
      responseFormat: 'json',
      maxTokens: 2400,
      timeoutMs: 15000,
    });
    expect(first.model).toBe('qwen/qwen3.8-27b');
    expect(seenMaxTokens[0].maxTokens).toBe(2400);
    expect(seenMaxTokens[1].maxTokens).toBe(900);

    // Next call must start straight at 900 without probing > 920 again
    seenMaxTokens.length = 0;
    await groqProvider.execute({
      provider: 'groq',
      model: 'qwen/qwen3.8-27b',
      prompt: 'Author another short section',
      responseFormat: 'json',
      maxTokens: 2400,
      timeoutMs: 15000,
    });
    expect(seenMaxTokens).toEqual([{ model: 'qwen/qwen3.8-27b', maxTokens: 900 }]);

    delete process.env.GROQ_API_KEY_2;
  });

  it('shares model TPD cooldown across keys belonging to the same Groq organization and avoids redundant valid-JSON continuation calls', async () => {
    process.env.GROQ_API_KEY = 'gsk_org_key_alpha_11111111';
    process.env.GROQ_API_KEY_2 = 'gsk_org_key_beta_22222222';
    delete process.env.GEMINI_API_KEY;
    const { groqProvider } = await import('../src/server/ai/groqProvider.js');

    let calls = 0;
    mockCreate.mockImplementation(async (args: any) => {
      calls++;
      if (args.model === 'openai/gpt-oss-120b' || args.model === 'openai/gpt-oss-20b') {
        const err: any = new Error(
          `429 Rate limit reached for model \`${args.model}\` in organization \`org_01m5c3wbr0exp953wk2z0znp0n\` service tier \`on_demand\` on tokens per day (TPD): Limit 200000, Used 198496, Requested 2422. Please try again in 6m36.576s.`
        );
        err.status = 429;
        throw err;
      }
      return {
        choices: [
          {
            message: { content: JSON.stringify({ items: [{ id: 'a1' }] }) },
            finish_reason: 'length',
          },
        ],
      };
    });

    // Should fail over cleanly and NOT trigger duplicate recoverTruncatedResponse when JSON already parses
    const res = await aiRouter.execute({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      prompt: 'Generate compact assessments',
      responseFormat: 'json',
      maxTokens: 3200,
      timeoutMs: 15000,
    });

    expect(res.model).toBe('qwen/qwen3.8-27b');
    expect(JSON.parse(res.text)).toEqual({ items: [{ id: 'a1' }] });
    // Even if finish_reason === 'length', valid JSON without Gemini must NOT re-trigger continuation,
    // and (20b, k2) is skipped immediately once k1 & k2 are known to share org_01m5c3...
    const callsAfterFirst = calls;
    expect(callsAfterFirst).toBe(4); // 120b(k1,k2) + 20b(k1) + qwen(k1)

    // Second call skips ALL org-cooled 120b & 20b pairs immediately and goes straight to qwen (1 call!)
    await aiRouter.execute({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      prompt: 'Second call skips org-cooled pairs',
      responseFormat: 'json',
      maxTokens: 3200,
      timeoutMs: 15000,
    });
    expect(calls - callsAfterFirst).toBe(1);

    delete process.env.GROQ_API_KEY_2;
  });

  it('does not waste a duplicate same-model retry on accumulated-usage 429 TPM errors and caps qwen fallback max_tokens', async () => {
    const { groqProvider } = await import('../src/server/ai/groqProvider.js');
    const calls: Array<{ model: string; maxTokens: number }> = [];

    mockCreate.mockImplementation(async (args: any) => {
      calls.push({ model: args.model, maxTokens: args.max_tokens });
      if (args.model === 'openai/gpt-oss-20b' || args.model === 'openai/gpt-oss-120b') {
        const err: any = new Error(
          `429 Rate limit reached for model \`${args.model}\` on tokens per minute (TPM): Limit 8000, Used 6200, Requested 2400. Please try again in 28s.`
        );
        err.status = 429;
        throw err;
      }
      return {
        choices: [{ message: { content: JSON.stringify({ reply: 'Fixed cleanly', proposedChanges: [] }) } }],
      };
    });

    const res = await groqProvider.execute({
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      prompt: 'Fix critical blockers for module 1',
      responseFormat: 'json',
      maxTokens: 2400,
      timeoutMs: 15000,
    });

    expect(res.model).toBe('qwen/qwen3.8-27b');
    // Exactly 1 attempt per exhausted model (no wasted shrink-retry on Used > 0 TPM 429!)
    expect(calls.filter(c => c.model === 'openai/gpt-oss-20b')).toHaveLength(1);
    expect(calls.filter(c => c.model === 'openai/gpt-oss-120b')).toHaveLength(1);
    const qwenCall = calls.find(c => c.model === 'qwen/qwen3.8-27b');
    expect(qwenCall).toBeDefined();
    expect(qwenCall!.maxTokens).toBeLessThanOrEqual(2200);
  });

  it('fails over in strict order from GROQ_API_KEY -> GROQ_API_KEY_2 -> GROQ_API_KEY_3 when the first two keys hit rate limits', async () => {
    process.env.GROQ_API_KEY = 'gsk_key_one_111111111111';
    process.env.GROQ_API_KEY_2 = 'gsk_key_two_222222222222';
    process.env.GROQ_API_KEY_3 = 'gsk_key_three_3333333333';

    const { getGroqApiKeys, groqProvider } = await import('../src/server/ai/groqProvider.js');
    expect(getGroqApiKeys()).toEqual([
      'gsk_key_one_111111111111',
      'gsk_key_two_222222222222',
      'gsk_key_three_3333333333',
    ]);

    let attempt = 0;
    mockCreate.mockImplementation(async () => {
      attempt++;
      if (attempt <= 2) {
        const err: any = new Error(
          `429 Rate limit reached on key ${attempt}. Please try again in 30s.`
        );
        err.status = 429;
        throw err;
      }
      return {
        choices: [{ message: { content: JSON.stringify({ servedByKey: 3 }) } }],
      };
    });

    try {
      const res = await groqProvider.execute({
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        prompt: 'Test 3rd key failover',
        responseFormat: 'json',
        timeoutMs: 15000,
      });

      expect(attempt).toBe(3);
      expect(res.model).toBe('openai/gpt-oss-120b');
      expect(res.failoverUsed).toBe(true);
      expect(JSON.parse(res.text)).toEqual({ servedByKey: 3 });
    } finally {
      delete process.env.GROQ_API_KEY_2;
      delete process.env.GROQ_API_KEY_3;
    }
  });
});
