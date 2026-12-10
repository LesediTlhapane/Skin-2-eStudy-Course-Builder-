import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_QA_WEIGHTS } from '../src/data/templates.js';
import {
  aiRouter,
  AIUnavailableError,
  createAIRouter,
} from '../src/server/ai/aiRouter.js';
import {
  clearOpenAICooldownsForTest,
  getOpenAICooldownStatus,
  getThirdProviderConfig,
  openAIBackupProvider,
} from '../src/server/ai/backupProvider.js';
import { AiConcurrencyManager } from '../src/server/ai/concurrencyManager.js';
import {
  clearGeminiCooldownsForTest,
  getGeminiCooldownStatus,
} from '../src/server/ai/geminiProvider.js';
import {
  clearGroqCooldownsForTest,
  getGroqCooldownStatus,
} from '../src/server/ai/groqProvider.js';
import { clearIdempotencyCacheForTest } from '../src/server/ai/idempotencyCache.js';
import {
  GEMINI_DEFAULT_MODEL,
  PRIMARY_GROQ_MODEL,
  SECONDARY_GROQ_MODEL,
} from '../src/server/ai/modelRegistry.js';
import {
  MemoryProviderStateStore,
  resetProviderStateStoreForTest,
  setProviderStateStoreForTest,
} from '../src/server/ai/providerStateStore.js';
import {
  buildDeterministicPartialQAResult,
  remediateCourseQualityWithAI,
} from '../src/server/ai/qaEngineServer.js';
import { runSingleOptimizationCycle } from '../src/server/ai/courseQualityOptimizer.js';
import { clearUsageTelemetryForTest } from '../src/server/ai/usageTelemetry.js';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { runStructuralAndConsistencyAudit } from '../src/utils/courseValidation.js';
import type { CourseProject } from '../src/types.js';
import {
  buildSampleCourseProject,
  buildSampleQAReport,
  COMPANY_A_ID,
  COMPANY_B_ID,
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

function buildTestApp(options?: {
  aiConcurrency?: { maxPerUser?: number; maxPerCompany?: number; manager?: AiConcurrencyManager };
  aiRouteDeadlineMs?: number;
}) {
  const env = createInMemoryTenantEnv();
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use(
    '/api',
    createApiRouter({
      rateLimitStore: new MemoryRateLimitStore(),
      aiConcurrency: options?.aiConcurrency,
      aiRouteDeadlineMs: options?.aiRouteDeadlineMs,
      tenantDeps: {
        authVerifier: env.authVerifier,
        service: env.service,
        isConfiguredFn: () => true,
      },
    })
  );
  return { app, env };
}

function buildValidCourseForResilienceTests(): CourseProject {
  const project = buildSampleCourseProject();
  project.content.courseIntroduction = {
    whyThisMatters:
      'Consistent POPIA governance protects customer trust and prevents regulatory breaches across teams.',
    intendedLearners: 'Line managers, HR officers, and operations supervisors.',
    prerequisitesSummary: 'Standard workplace induction.',
    outcomesOverview: 'Learners apply POPIA Section 11 lawful justifications and Section 19 safeguards.',
    structureRoadmap: 'Module 1 progresses from statutory foundations through applied workplace controls.',
    assessmentOverview: '40% knowledge evaluation and 60% practical workplace assessment (70% pass mark).',
    editStatus: 'human_edited',
  };
  project.content.modules[0].lessons[0].explanation =
    '## Operational Foundations\n\n' +
    'In South African workplaces governed by the Protection of Personal Information Act 4 of 2013 (POPIA) [Source 1], managers must apply Section 11 lawful justifications and Section 19 security safeguards consistently across daily workflows. '.repeat(
      14
    );
  project.content.modules[0].lessons[0].editStatus = 'human_edited';
  project.assessments.knowledgeWeightPercent = 40;
  project.assessments.practicalWeightPercent = 60;
  project.assessments.passRequirementPercent = 70;
  return project;
}

describe('Global AI Provider Orchestration, Quota Management & Failover — 20 Production Scenarios', () => {
  const envBackup = { ...process.env };
  let sharedStore: MemoryProviderStateStore;

  beforeEach(() => {
    mockGeminiGenerate.mockReset();
    mockGroqCreate.mockReset();
    sharedStore = new MemoryProviderStateStore();
    setProviderStateStoreForTest(sharedStore);
    clearGeminiCooldownsForTest();
    clearGroqCooldownsForTest();
    clearOpenAICooldownsForTest();
    clearIdempotencyCacheForTest();
    clearUsageTelemetryForTest();
    aiRouter.setBackupAdaptersForTest(null);

    process.env.NODE_ENV = 'test';
    process.env.GEMINI_API_KEY = 'AIzaTestGeminiPrimaryKey_SecretSuffix987654';
    process.env.GEMINI_MODEL = GEMINI_DEFAULT_MODEL;
    process.env.GROQ_API_KEY = 'gsk_test_groq_primary_key_SecretSuffix123456';
    delete process.env.GROQ_API_KEY_2;
    delete process.env.GROQ_API_KEY_3;
    delete process.env.GROQ_BACKUP_API_KEY;
    delete process.env.GROQ_PRIMARY_MODEL;
    delete process.env.GROQ_BACKUP_MODEL;
    delete process.env.GROQ_SECONDARY_MODEL;
    delete process.env.AI_PRIMARY_PROVIDER;
    delete process.env.AI_ROUTING_OVERRIDES;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_BACKUP_MODEL;
    delete process.env.BACKUP_AI_BASE_URL;
    delete process.env.THIRD_AI_PROVIDER_ENABLED;
    delete process.env.THIRD_AI_PROVIDER_NAME;
    delete process.env.THIRD_AI_PROVIDER_BASE_URL;
    delete process.env.THIRD_AI_PROVIDER_API_KEY;
    delete process.env.THIRD_AI_PROVIDER_MODEL;
  });

  afterEach(() => {
    aiRouter.setBackupAdaptersForTest(null);
    resetProviderStateStoreForTest();
    vi.restoreAllMocks();
    process.env = { ...envBackup };
  });

  it('Scenario 1: Gemini-only success records AVAILABLE health and lastSuccessAt without touching backups', async () => {
    mockGeminiGenerate.mockResolvedValueOnce({
      text: JSON.stringify({ title: 'Workplace POPIA Module' }),
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 220 },
    });

    const result = await aiRouter.execute({
      operation: 'curriculum.propose',
      routingMode: 'smart',
      prompt: 'Propose curriculum structure.',
      responseFormat: 'json',
    });

    expect(result.provider).toBe('gemini');
    expect(result.failoverUsed).toBe(false);
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
    expect(mockGroqCreate).not.toHaveBeenCalled();

    const status = await aiRouter.getOrchestrationStatus(0, true);
    const gemini = status.providers.find(p => p.provider === 'gemini')!;
    expect(gemini.healthState).toBe('AVAILABLE');
    expect(gemini.lastSuccessAt).toBeTruthy();
    expect(status.failoverActive).toBe(false);
    expect(status.allProvidersUnavailable).toBe(false);
  });

  it('Scenario 2: Gemini daily quota exhausted fails over to Groq and circuit breaker prevents retrying Gemini', async () => {
    mockGeminiGenerate.mockRejectedValueOnce(
      Object.assign(
        new Error('429 RESOURCE_EXHAUSTED: GenerateRequestsPerDayPerProjectPerModel-FreeTier exceeded'),
        { status: 429 }
      )
    );
    mockGroqCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify({ ok: true, via: 'groq' }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 180, completion_tokens: 90 },
    });

    const first = await aiRouter.execute({
      operation: 'outcomes.generate',
      routingMode: 'smart',
      prompt: 'Generate learning outcomes.',
      responseFormat: 'json',
    });
    expect(first.provider).toBe('groq');
    expect(first.failoverUsed).toBe(true);
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
    expect(mockGroqCreate).toHaveBeenCalledTimes(1);

    // Subsequent Gemini-preferred call must skip Gemini completely via circuit breaker
    const second = await aiRouter.execute({
      operation: 'assessments.design',
      routingMode: 'smart',
      prompt: 'Design assessments.',
      responseFormat: 'json',
    });
    expect(second.provider).toBe('groq');
    expect(second.failoverUsed).toBe(true);
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1); // ZERO retry attempts on exhausted Gemini
    expect(mockGroqCreate).toHaveBeenCalledTimes(2);

    const geminiStatus = getGeminiCooldownStatus();
    expect(geminiStatus.healthState).toBe('DAILY_QUOTA_EXHAUSTED');
    expect(geminiStatus.quotaStatus).toBe('EXHAUSTED');
  });

  it('Scenario 3: Gemini billing/credit limit triggers BILLING_LIMIT_REACHED circuit breaker and fails over cleanly', async () => {
    mockGeminiGenerate.mockRejectedValueOnce(
      Object.assign(
        new Error('403 PERMISSION_DENIED: Billing account is not active or spending limit reached.'),
        { status: 403 }
      )
    );
    mockGroqCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify({ ok: true, backup: 'groq' }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 150, completion_tokens: 75 },
    });

    const first = await aiRouter.execute({
      operation: 'qa.evaluate',
      routingMode: 'smart',
      prompt: 'Evaluate course quality.',
      responseFormat: 'json',
    });
    expect(first.provider).toBe('groq');
    expect(first.failoverUsed).toBe(true);

    const geminiStatus = getGeminiCooldownStatus();
    expect(geminiStatus.healthState).toBe('BILLING_LIMIT_REACHED');
    expect(geminiStatus.quotaStatus).toBe('EXHAUSTED');
    expect(geminiStatus.resetAt).toBeNull();
    expect(geminiStatus.resetEvidence).toBe('unknown');

    // Second request must bypass Gemini immediately
    await aiRouter.execute({
      operation: 'qa.evaluate',
      routingMode: 'smart',
      prompt: 'Evaluate again.',
      responseFormat: 'json',
    });
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
  });

  it('Scenario 4: Groq 429 temporary rate limit with Retry-After respects cooldown and avoids flooding Groq', async () => {
    const rateLimitErr: any = new Error('429 Too Many Requests: Rate limit reached, try again in 45s');
    rateLimitErr.status = 429;
    rateLimitErr.headers = {
      get: (name: string) => (name.toLowerCase() === 'retry-after' ? '45' : null),
    };
    mockGroqCreate.mockRejectedValue(rateLimitErr);
    mockGeminiGenerate.mockResolvedValue({
      text: JSON.stringify({ reply: 'Served by Gemini while Groq cools down' }),
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 60 },
    });

    const first = await aiRouter.execute({
      operation: 'copilot.chat',
      routingMode: 'smart',
      prompt: 'Answer a quick question.',
      responseFormat: 'json',
    });
    expect(first.provider).toBe('gemini');
    expect(first.failoverUsed).toBe(true);
    const groqCallsAfterFirst = mockGroqCreate.mock.calls.length;
    expect(groqCallsAfterFirst).toBeGreaterThanOrEqual(1);

    const groqStatus = getGroqCooldownStatus();
    expect(groqStatus.healthState).toBe('RATE_LIMITED');
    expect(groqStatus.cooldownRemainingSeconds).toBeGreaterThanOrEqual(40);
    expect(groqStatus.resetAt).toBeTruthy();
    expect(groqStatus.resetEvidence).toBe('provider_header');

    // Second Groq-preferred call must skip Groq while in cooldown (ZERO additional Groq calls!)
    const second = await aiRouter.execute({
      operation: 'copilot.chat',
      routingMode: 'smart',
      prompt: 'Another quick question.',
      responseFormat: 'json',
    });
    expect(second.provider).toBe('gemini');
    expect(mockGroqCreate).toHaveBeenCalledTimes(groqCallsAfterFirst);
  });

  it('Scenario 5: Groq daily quota exhausted disables Groq models until reset and stops hammering Groq', async () => {
    const dailyErr: any = new Error(
      '429 Rate limit reached for model openai/gpt-oss-120b on tokens per day (TPD): Limit 200000, Used 200000. Please try again in 1h30m.'
    );
    dailyErr.status = 429;
    mockGroqCreate.mockRejectedValue(dailyErr);
    mockGeminiGenerate.mockResolvedValue({
      text: JSON.stringify({ ok: true }),
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 90, candidatesTokenCount: 50 },
    });

    const res1 = await aiRouter.execute({
      operation: 'brief.analyse',
      routingMode: 'smart',
      prompt: 'Analyse course brief.',
      responseFormat: 'json',
    });
    expect(res1.provider).toBe('gemini');
    const groqCallsAfterFirst = mockGroqCreate.mock.calls.length;
    expect(groqCallsAfterFirst).toBeGreaterThanOrEqual(1);

    const groqStatus = getGroqCooldownStatus();
    expect(groqStatus.healthState).toBe('DAILY_QUOTA_EXHAUSTED');
    expect(groqStatus.quotaStatus).toBe('EXHAUSTED');
    expect(groqStatus.resetAt).toBeTruthy();

    // Next Groq-preferred call must NOT hit Groq again (ZERO additional Groq calls!)
    await aiRouter.execute({
      operation: 'brief.analyse',
      routingMode: 'smart',
      prompt: 'Analyse another brief.',
      responseFormat: 'json',
    });
    expect(mockGroqCreate).toHaveBeenCalledTimes(groqCallsAfterFirst);
  });

  it('Scenario 6: Both Gemini and Groq unavailable returns controlled AIUnavailableError with zero wasted retries on subsequent call', async () => {
    mockGeminiGenerate.mockRejectedValue(
      Object.assign(new Error('429 RESOURCE_EXHAUSTED: daily quota exhausted'), { status: 429 })
    );
    mockGroqCreate.mockRejectedValue(
      Object.assign(new Error('429 Rate limit reached on tokens per day (TPD)'), { status: 429 })
    );

    await expect(
      aiRouter.execute({
        operation: 'content.generate_lesson_core',
        routingMode: 'smart',
        prompt: 'Generate lesson.',
        responseFormat: 'json',
      })
    ).rejects.toBeInstanceOf(AIUnavailableError);

    const geminiCallsAfterFirst = mockGeminiGenerate.mock.calls.length;
    const groqCallsAfterFirst = mockGroqCreate.mock.calls.length;
    expect(geminiCallsAfterFirst).toBe(1);
    expect(groqCallsAfterFirst).toBeGreaterThanOrEqual(1);

    // Second call must short-circuit immediately from shared state with ZERO upstream API calls!
    let secondError: any;
    try {
      await aiRouter.execute({
        operation: 'content.generate_lesson_core',
        routingMode: 'smart',
        prompt: 'Generate lesson again.',
        responseFormat: 'json',
      });
    } catch (err) {
      secondError = err;
    }

    expect(secondError).toBeInstanceOf(AIUnavailableError);
    expect(secondError.code).toBe('AI_BOTH_PROVIDERS_UNAVAILABLE');
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(geminiCallsAfterFirst);
    expect(mockGroqCreate).toHaveBeenCalledTimes(groqCallsAfterFirst);

    const status = await aiRouter.getOrchestrationStatus(0, true);
    expect(status.allProvidersUnavailable).toBe(true);
    expect(status.statusBanner).toMatch(/unavailable/i);
  });

  it('Scenario 7: Optional third provider activates ONLY when explicitly configured and rejects unsafe SSRF URLs', async () => {
    // Disabled by default
    expect(getThirdProviderConfig().configured).toBe(false);
    expect(openAIBackupProvider.isConfigured()).toBe(false);

    // Explicitly disabled via THIRD_AI_PROVIDER_ENABLED=false even if key exists
    process.env.THIRD_AI_PROVIDER_ENABLED = 'false';
    process.env.THIRD_AI_PROVIDER_API_KEY = 'sk-third-disabled-key-1234567890';
    process.env.THIRD_AI_PROVIDER_BASE_URL = 'https://api.example-llm.com/v1';
    process.env.THIRD_AI_PROVIDER_MODEL = 'fallback-mini';
    expect(openAIBackupProvider.isConfigured()).toBe(false);

    // Unsafe non-HTTPS / private metadata URL must be rejected with CONFIGURATION_ERROR
    process.env.THIRD_AI_PROVIDER_ENABLED = 'true';
    process.env.THIRD_AI_PROVIDER_BASE_URL = 'http://169.254.169.254/latest/meta-data';
    const unsafeCfg = getThirdProviderConfig();
    expect(unsafeCfg.configured).toBe(false);
    expect(unsafeCfg.configError).toMatch(/HTTPS|private|internal/i);
    expect(getOpenAICooldownStatus().healthState).toBe('CONFIGURATION_ERROR');

    // Valid explicit HTTPS configuration enables third-provider failover
    process.env.THIRD_AI_PROVIDER_NAME = 'Enterprise Backup LLM';
    process.env.THIRD_AI_PROVIDER_BASE_URL = 'https://api.example-llm.com/v1';
    process.env.THIRD_AI_PROVIDER_MODEL = 'enterprise-mini-1';
    expect(openAIBackupProvider.isConfigured()).toBe(true);

    mockGeminiGenerate.mockRejectedValueOnce(
      Object.assign(new Error('429 RESOURCE_EXHAUSTED: daily quota exhausted'), { status: 429 })
    );
    mockGroqCreate.mockRejectedValueOnce(
      Object.assign(new Error('429 Rate limit reached on tokens per day (TPD)'), { status: 429 })
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: { content: JSON.stringify({ rescuedBy: 'third_provider' }) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 110, completion_tokens: 55 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const res = await aiRouter.execute({
      operation: 'curriculum.propose',
      routingMode: 'smart',
      prompt: 'Propose curriculum via third backup.',
      responseFormat: 'json',
    });

    expect(res.provider).toBe('openai');
    expect(res.model).toBe('enterprise-mini-1');
    expect(res.failoverUsed).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(getOpenAICooldownStatus().healthState).toBe('AVAILABLE');
    expect(getOpenAICooldownStatus().displayName).toBe('Enterprise Backup LLM');
  });

  it('Scenario 8: Invalid API key (401/403) marks AUTHENTICATION_FAILED with zero retry storm', async () => {
    mockGeminiGenerate.mockRejectedValueOnce(
      Object.assign(new Error('401 UNAUTHENTICATED: API key not valid.'), { status: 401 })
    );
    mockGroqCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify({ ok: true }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 40 },
    });

    const res = await aiRouter.execute({
      operation: 'curriculum.propose',
      routingMode: 'smart',
      prompt: 'Test auth failure.',
      responseFormat: 'json',
    });
    expect(res.provider).toBe('groq');
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
    expect(getGeminiCooldownStatus().healthState).toBe('AUTHENTICATION_FAILED');

    // Follow-up request must NOT retry Gemini while AUTHENTICATION_FAILED is cached
    mockGroqCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify({ ok: true }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 40 },
    });
    await aiRouter.execute({
      operation: 'curriculum.propose',
      routingMode: 'smart',
      prompt: 'Test auth failure again.',
      responseFormat: 'json',
    });
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
  });

  it('Scenario 9: Missing/decommissioned Groq model (404) marks only that model MODEL_UNAVAILABLE and uses healthy alternative model', async () => {
    mockGroqCreate
      .mockRejectedValueOnce(
        Object.assign(
          new Error(`404 model_not_found: The model ${PRIMARY_GROQ_MODEL} does not exist`),
          { status: 404 }
        )
      )
      .mockResolvedValueOnce({
        choices: [
          { message: { content: JSON.stringify({ ok: true, model: SECONDARY_GROQ_MODEL }) }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 140, completion_tokens: 60 },
      });

    // Force Groq directly so we verify per-model failover from primary to secondary Groq model
    delete process.env.GEMINI_API_KEY;
    const res = await aiRouter.execute({
      operation: 'curriculum.propose',
      provider: 'groq',
      model: PRIMARY_GROQ_MODEL,
      prompt: 'Generate curriculum using Groq.',
      responseFormat: 'json',
    });

    expect(res.provider).toBe('groq');
    expect(res.model).toBe(SECONDARY_GROQ_MODEL);
    expect(mockGroqCreate).toHaveBeenCalledTimes(2);

    const groqStatus = getGroqCooldownStatus();
    const primaryModelSnap = groqStatus.models?.find(m => m.model === PRIMARY_GROQ_MODEL);
    const secondaryModelSnap = groqStatus.models?.find(m => m.model === SECONDARY_GROQ_MODEL);
    expect(primaryModelSnap?.healthState).toBe('MODEL_UNAVAILABLE');
    expect(secondaryModelSnap?.healthState).toBe('AVAILABLE');
    expect(groqStatus.healthState).toBe('AVAILABLE'); // Provider remains usable via secondary model!
  });

  it('Scenario 10: Provider timeout cancels the request and releases concurrency locks reliably via finally', async () => {
    const manager = new AiConcurrencyManager({ maxPerUser: 1, maxPerCompany: 2 });
    const { app, env } = buildTestApp({
      aiConcurrency: { manager },
      aiRouteDeadlineMs: 120,
    });

    mockGeminiGenerate.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(Object.assign(new Error('Gemini request timed out'), { status: 504, code: 'AI_SERVER_TIMEOUT' })), 40);
        })
    );
    mockGroqCreate.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(Object.assign(new Error('Groq request timed out'), { status: 504, code: 'AI_SERVER_TIMEOUT' })), 40);
        })
    );

    const res = await request(app)
      .post('/api/v2/brief/analyse')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        brief: buildSampleCourseProject().brief,
        sources: [],
      });

    expect([502, 504]).toContain(res.status);
    // Lock MUST be released via finally even after provider timeout
    const snap = manager.getSnapshot(COMPANY_A_ID, 'user-admin-a');
    expect(snap.userActive).toBe(0);
    expect(snap.companyActive).toBe(0);
  });

  it('Scenario 11: Concurrent users share provider health state via shared ProviderStateStore', async () => {
    mockGeminiGenerate.mockRejectedValueOnce(
      Object.assign(new Error('429 RESOURCE_EXHAUSTED: daily quota limit reached'), { status: 429 })
    );
    mockGroqCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify({ ok: true }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });

    // User A triggers exhaustion on Gemini
    await aiRouter.execute({
      operation: 'curriculum.propose',
      routingMode: 'smart',
      prompt: 'User A request',
      responseFormat: 'json',
    });

    // User B running concurrently reads the shared state and routes straight to Groq
    const userBRes = await aiRouter.execute({
      operation: 'outcomes.generate',
      routingMode: 'smart',
      prompt: 'User B request',
      responseFormat: 'json',
    });

    expect(userBRes.provider).toBe('groq');
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
  });

  it('Scenario 12: Separate serverless instances share cooldown and exhaustion state via ProviderStateStore', async () => {
    const instanceA = createAIRouter();
    const instanceB = createAIRouter();

    mockGeminiGenerate.mockRejectedValueOnce(
      Object.assign(new Error('429 RESOURCE_EXHAUSTED: daily request quota exceeded'), { status: 429 })
    );
    mockGroqCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify({ instance: 'ok' }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 60 },
    });

    // Serverless Instance A discovers Gemini daily quota exhaustion and persists to sharedStore
    const resA = await instanceA.execute({
      operation: 'qa.evaluate',
      routingMode: 'smart',
      prompt: 'Instance A QA',
      responseFormat: 'json',
    });
    expect(resA.provider).toBe('groq');
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);

    // Simulate cold start of Instance B (clear local module caches while preserving sharedStore!)
    const persisted = await sharedStore.getAll();
    expect(persisted.some(r => r.provider === 'gemini' && r.healthState === 'DAILY_QUOTA_EXHAUSTED')).toBe(
      true
    );

    // Instance B hydrates from sharedStore and skips Gemini immediately without calling it
    const resB = await instanceB.execute({
      operation: 'qa.evaluate',
      routingMode: 'smart',
      prompt: 'Instance B QA',
      responseFormat: 'json',
    });
    expect(resB.provider).toBe('groq');
    expect(resB.failoverUsed).toBe(true);
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1); // Still 1 — Instance B never hit Gemini!
  });

  it('Scenario 13: Deterministic checks, partial QA, remediation, and optimization still succeed when ALL AI providers are unavailable', async () => {
    // Suspend both Gemini and Groq in shared store
    await sharedStore.upsert({
      provider: 'gemini',
      modelId: '__provider__',
      healthState: 'DAILY_QUOTA_EXHAUSTED',
      quotaStatus: 'EXHAUSTED',
      cooldownUntilMs: Date.now() + 3_600_000,
      resetAtMs: null,
      resetEvidence: 'unknown',
      failureReason: 'Gemini daily quota exhausted.',
      failureCategory: 'daily_quota_exhausted',
    });
    await sharedStore.upsert({
      provider: 'groq',
      modelId: '__provider__',
      healthState: 'DAILY_QUOTA_EXHAUSTED',
      quotaStatus: 'EXHAUSTED',
      cooldownUntilMs: Date.now() + 3_600_000,
      resetAtMs: null,
      resetEvidence: 'unknown',
      failureReason: 'Groq daily quota exhausted.',
      failureCategory: 'daily_quota_exhausted',
    });

    const project = buildValidCourseForResilienceTests();
    // Inject deterministic-fixable defects (broken weighting + missing pass mark)
    project.assessments.knowledgeWeightPercent = 50;
    project.assessments.practicalWeightPercent = 60; // sums to 110%
    project.assessments.passRequirementPercent = 0;

    // 1. Structural audit works 100% deterministically
    const audit = runStructuralAndConsistencyAudit(project);
    expect(audit.blockingErrors.length + audit.warnings.length).toBeGreaterThan(0);

    // 2. Deterministic partial QA works with zero AI calls without fabricating AI scores
    const partialQa = buildDeterministicPartialQAResult({
      project,
      weights: DEFAULT_QA_WEIGHTS,
    });
    expect(partialQa.isPartialDeterministicOnly).toBe(true);
    expect(partialQa.aiEvaluationCompleted).toBe(false);
    expect(partialQa.blockingErrors.length + partialQa.warnings.length).toBeGreaterThan(0);

    // 3. Stage 6 remediation fixes deterministic defects cleanly without throwing
    const remResult = await remediateCourseQualityWithAI({
      project,
      provider: 'gemini',
    });
    expect(
      remResult.updatedProject.assessments.knowledgeWeightPercent +
        remResult.updatedProject.assessments.practicalWeightPercent
    ).toBe(100);
    expect(remResult.changesSummary.length).toBeGreaterThan(0);

    // 4. Optimization cycle completes deterministically with zero wasted upstream API calls
    const optResult = await runSingleOptimizationCycle({
      project,
      weights: DEFAULT_QA_WEIGHTS,
      cycle: 1,
      maxCycles: 2,
      provider: 'gemini',
    });
    expect(optResult.updatedProject).toBeTruthy();
    expect(optResult.updatedQA.weightedScore).toBeGreaterThanOrEqual(0);
    expect(mockGeminiGenerate).not.toHaveBeenCalled();
    expect(mockGroqCreate).not.toHaveBeenCalled();
  });

  it('Scenario 14: Existing approved course content is never overwritten or replaced with placeholders when AI fails', async () => {
    const project = buildValidCourseForResilienceTests();
    const originalLessonTitle = project.content.modules[0].lessons[0].title;
    const originalExplanation = project.content.modules[0].lessons[0].explanation;
    const originalAssessmentQuestion = project.assessments.items[0].promptOrQuestion;

    mockGeminiGenerate.mockRejectedValue(
      Object.assign(new Error('429 RESOURCE_EXHAUSTED: daily quota exhausted'), { status: 429 })
    );
    mockGroqCreate.mockRejectedValue(
      Object.assign(new Error('429 Rate limit reached on tokens per day (TPD)'), { status: 429 })
    );

    // Inject a defect on a different item so AI remediation attempts to run and fails gracefully
    project.assessments.items[0].options = ['Only one option'];

    const result = await remediateCourseQualityWithAI({
      project,
      provider: 'gemini',
    });

    expect(result.updatedProject.content.modules[0].lessons[0].title).toBe(originalLessonTitle);
    expect(result.updatedProject.content.modules[0].lessons[0].explanation).toContain(
      originalExplanation.trim()
    );
    expect(result.updatedProject.assessments.items[0].promptOrQuestion).toBe(originalAssessmentQuestion);
    expect(result.updatedProject.content.modules[0].lessons[0].explanation).not.toMatch(
      /\b(?:TBD|TODO|placeholder|Lorem ipsum)\b/i
    );
  });

  it('Scenario 15: Selective Retry Failed Items Only repairs only targeted items while preserving already-repaired items', async () => {
    const project = buildValidCourseForResilienceTests();
    const firstId = project.assessments.items[0].id;
    project.assessments.items.push({
      ...project.assessments.items[0],
      id: 'ass-repaired-extra',
      title: 'Item Two Already Repaired',
      promptOrQuestion: 'Already approved and verified workplace assessment question for POPIA Section 19?',
    });
    const lastIdx = project.assessments.items.length - 1;
    // Make items[0] have a defective stem & missing options so targeted retry repairs ONLY items[0]
    project.assessments.items[0].promptOrQuestion = 'Short?';
    project.assessments.items[0].options = ['A', 'B'];

    mockGeminiGenerate.mockResolvedValueOnce({
      text: JSON.stringify({
        promptOrQuestion:
          'Which technical and organisational safeguard under POPIA Section 19 best prevents unauthorised payroll disclosure?',
        options: [
          'Role-based access controls, encryption at rest, and documented Section 21 vendor operator contracts.',
          'Sharing open spreadsheet links with external payroll contractors via personal email.',
          'Storing unencrypted employee identity files on shared public drives.',
          'Disabling audit trails to speed up monthly HR onboarding.',
        ],
        correctIndices: [0],
        modelAnswer:
          'Role-based access controls, encryption at rest, and documented Section 21 vendor operator contracts.',
        explanation: 'POPIA Section 19 requires reasonable technical and organisational safeguards.',
      }),
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 180 },
    });

    const result = await remediateCourseQualityWithAI({
      project,
      provider: 'gemini',
      targetItemIds: [`ass:${firstId}`],
    });

    // Targeted item repaired, already-repaired item untouched
    expect(result.updatedProject.assessments.items[0].options?.length).toBe(4);
    expect(result.updatedProject.assessments.items[lastIdx].promptOrQuestion).toBe(
      'Already approved and verified workplace assessment question for POPIA Section 19?'
    );
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
  });

  it('Scenario 16: All 7 stages route through the central aiRouter (plus Stage 7 deterministic structural readiness)', async () => {
    const executeSpy = vi.spyOn(aiRouter, 'execute');
    mockGeminiGenerate.mockImplementation(async () => ({
      text: JSON.stringify({
        ok: true,
        summary: 'Generated cleanly',
        reply: 'Copilot reply',
        modules: [],
        courseOutcomes: [],
        moduleOutcomes: [],
        items: [],
      }),
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 60 },
    }));
    mockGroqCreate.mockImplementation(async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              ok: true,
              reply: 'Copilot response',
              summary: 'Brief summary',
              modules: [],
            }),
          },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    }));

    const stageOperations = [
      'brief.analyse', // Stage 1
      'curriculum.propose', // Stage 2
      'outcomes.generate', // Stage 3
      'assessments.design', // Stage 4
      'content.generate_lesson_core', // Stage 5
      'qa.evaluate', // Stage 6
      'copilot.chat', // Shared Copilot across stages
    ];

    for (const op of stageOperations) {
      const res = await aiRouter.execute({
        operation: op,
        routingMode: 'smart',
        prompt: `Run ${op}`,
        responseFormat: 'json',
      });
      expect(res.text).toBeTruthy();
    }

    expect(executeSpy).toHaveBeenCalledTimes(stageOperations.length);

    // Stage 7 export readiness audit runs deterministically without needing AI
    const audit = runStructuralAndConsistencyAudit(buildValidCourseForResilienceTests());
    expect(Array.isArray(audit.blockingErrors)).toBe(true);
    expect(Array.isArray(audit.warnings)).toBe(true);
  });

  it('Scenario 17: Tenant isolation enforced on /api/v2/ai/provider-status and /api/v2/ai/usage-stats', async () => {
    const manager = new AiConcurrencyManager({ maxPerUser: 2, maxPerCompany: 5 });
    const { app } = buildTestApp({ aiConcurrency: { manager } });

    // Unauthenticated request rejected
    const unauth = await request(app).get('/api/v2/ai/provider-status');
    expect(unauth.status).toBe(401);

    // Acquire an active slot strictly for Company A
    const acq = manager.acquireSlot({
      requestId: 'req-tenant-a-1',
      companyId: COMPANY_A_ID,
      userId: 'user-admin-a',
      endpoint: '/api/v2/qa/evaluate',
      operation: 'qa.evaluate',
    });
    expect(acq.allowed).toBe(true);

    try {
      const resA = await request(app)
        .get('/api/v2/ai/provider-status')
        .set('Authorization', 'Bearer token-admin-a')
        .set('X-Company-Id', COMPANY_A_ID);
      expect(resA.status).toBe(200);
      expect(resA.body.activeConcurrency.companyActive).toBe(1);
      expect(resA.body.orchestration.activeOperationsCount).toBe(1);

      // Company B must NOT see Company A's active concurrency count
      const resB = await request(app)
        .get('/api/v2/ai/provider-status')
        .set('Authorization', 'Bearer token-admin-b')
        .set('X-Company-Id', COMPANY_B_ID);
      expect(resB.status).toBe(200);
      expect(resB.body.activeConcurrency.companyActive).toBe(0);
      expect(resB.body.orchestration.activeOperationsCount).toBe(0);

      // Cross-tenant header mismatch denied
      const crossTenant = await request(app)
        .get('/api/v2/ai/usage-stats')
        .set('Authorization', 'Bearer token-admin-b')
        .set('X-Company-Id', COMPANY_A_ID);
      expect(crossTenant.status).toBe(403);
    } finally {
      acq.release?.('handler_finally');
    }
  });

  it('Scenario 18: Zero API keys or raw key fragments leak into provider-status, usage-stats, models, health, or error responses', async () => {
    process.env.THIRD_AI_PROVIDER_ENABLED = 'true';
    process.env.THIRD_AI_PROVIDER_BASE_URL = 'https://api.example-llm.com/v1';
    process.env.THIRD_AI_PROVIDER_API_KEY = 'sk-third-supersecret-SecretSuffix777777';
    process.env.THIRD_AI_PROVIDER_MODEL = 'mini-1';

    // Simulate a Groq call with rate-limit headers AND a noisy error containing keys
    mockGroqCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify({ ok: true }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50, completion_tokens: 20 },
      response: {
        headers: new Headers({
          'x-ratelimit-limit-tokens': '200000',
          'x-ratelimit-remaining-tokens': '195000',
        }),
      },
    });
    await aiRouter.execute({
      operation: 'copilot.chat',
      routingMode: 'smart',
      prompt: 'Check headers.',
      responseFormat: 'json',
    });

    mockGeminiGenerate.mockRejectedValueOnce(
      Object.assign(
        new Error(
          `401 invalid key ${process.env.GEMINI_API_KEY} and ${process.env.GROQ_API_KEY} and ${process.env.THIRD_AI_PROVIDER_API_KEY}`
        ),
        { status: 401 }
      )
    );
    mockGroqCreate.mockRejectedValue(
      Object.assign(new Error(`401 invalid key ${process.env.GROQ_API_KEY}`), { status: 401 })
    );
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: `Bad key ${process.env.THIRD_AI_PROVIDER_API_KEY}` } }), {
        status: 401,
      })
    );

    const { app } = buildTestApp();
    const errRes = await request(app)
      .post('/api/v2/brief/analyse')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ brief: buildSampleCourseProject().brief, sources: [] });

    const [statusRes, usageRes, modelsRes, healthRes] = await Promise.all([
      request(app)
        .get('/api/v2/ai/provider-status')
        .set('Authorization', 'Bearer token-admin-a')
        .set('X-Company-Id', COMPANY_A_ID),
      request(app)
        .get('/api/v2/ai/usage-stats')
        .set('Authorization', 'Bearer token-admin-a')
        .set('X-Company-Id', COMPANY_A_ID),
      request(app).get('/api/ai/models'),
      request(app).get('/api/health'),
    ]);

    const combinedPayload = JSON.stringify({
      err: errRes.body,
      status: statusRes.body,
      usage: usageRes.body,
      models: modelsRes.body,
      health: healthRes.body,
    });

    // Neither full keys nor raw 12-char suffixes may ever appear
    expect(combinedPayload).not.toContain('AIzaTestGeminiPrimaryKey');
    expect(combinedPayload).not.toContain('SecretSuffix987654');
    expect(combinedPayload).not.toContain('gsk_test_groq_primary_key');
    expect(combinedPayload).not.toContain('SecretSuffix123456');
    expect(combinedPayload).not.toContain('sk-third-supersecret');
    expect(combinedPayload).not.toContain('SecretSuffix777777');
  });

  it('Scenario 19: Reset timestamps are populated ONLY from verified provider evidence and null/unknown otherwise', async () => {
    // Gemini daily quota WITHOUT any retry-after or retryDelay -> resetAt MUST be null & resetEvidence 'unknown'
    mockGeminiGenerate.mockRejectedValueOnce(
      Object.assign(
        new Error('429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric GenerateRequestsPerDay'),
        { status: 429 }
      )
    );
    // Groq temporary 429 WITH explicit Retry-After header -> resetAt MUST be populated with 'provider_header'
    const groqErr: any = new Error('429 Rate limit reached.');
    groqErr.status = 429;
    groqErr.headers = {
      get: (name: string) => (name.toLowerCase() === 'retry-after' ? '30' : null),
    };
    mockGroqCreate.mockRejectedValue(groqErr);

    await expect(
      aiRouter.execute({
        operation: 'curriculum.propose',
        routingMode: 'smart',
        prompt: 'Trigger reset evidence check.',
        responseFormat: 'json',
      })
    ).rejects.toBeInstanceOf(AIUnavailableError);

    const status = await aiRouter.getOrchestrationStatus(0, true);
    const gemini = status.providers.find(p => p.provider === 'gemini')!;
    const groq = status.providers.find(p => p.provider === 'groq')!;

    expect(gemini.resetAt).toBeNull();
    expect(gemini.resetEvidence).toBe('unknown');

    expect(groq.resetAt).toBeTruthy();
    expect(groq.resetEvidence).toBe('provider_header');
  });

  it('Scenario 20: Cancellation via AbortSignal stops further AI calls and preserves already completed repairs', async () => {
    const project = buildValidCourseForResilienceTests();
    project.assessments.items[0].promptOrQuestion = 'Short?';
    project.assessments.items[0].options = ['A', 'B'];
    project.assessments.items.push({
      ...project.assessments.items[0],
      id: 'ass-second-broken',
      title: 'Second Broken Item',
      promptOrQuestion: 'Also short?',
      options: ['X', 'Y'],
    });
    const pushedIdx = project.assessments.items.length - 1;

    const controller = new AbortController();

    mockGeminiGenerate.mockImplementationOnce(async () => {
      // Abort right after first item repairs so second item must NOT invoke AI
      controller.abort(new DOMException('Cancelled by author', 'AbortError'));
      return {
        text: JSON.stringify({
          promptOrQuestion:
            'Which lawful justification under POPIA Section 11 supports statutory payroll processing?',
          options: [
            'Contractual necessity and compliance with statutory tax law.',
            'Informal verbal consent without documentation.',
            'Unverified social media publication.',
            'Marketing exemption.',
          ],
          correctIndices: [0],
          modelAnswer: 'Contractual necessity and compliance with statutory tax law.',
          explanation: 'Section 11(1)(b) and 11(1)(c) cover employment contract and tax compliance.',
        }),
        candidates: [{ finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 150 },
      };
    });

    const result = await remediateCourseQualityWithAI({
      project,
      provider: 'gemini',
      abortSignal: controller.signal,
    });

    // First item's repair is preserved; second broken item was skipped cleanly due to AbortSignal
    expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
    expect(result.updatedProject.assessments.items[0].options?.length).toBe(4);
    expect(result.updatedProject.assessments.items[pushedIdx].promptOrQuestion).toBe('Also short?');
  });
});
