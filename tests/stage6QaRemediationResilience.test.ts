import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { AiConcurrencyManager } from '../src/server/ai/concurrencyManager.js';
import { aiRouter, AIUnavailableError } from '../src/server/ai/aiRouter.js';
import { BackupProviderError } from '../src/server/ai/backupProvider.js';
import { clearGeminiCooldownsForTest } from '../src/server/ai/geminiProvider.js';
import {
  clearGroqCooldownsForTest,
  GroqRateLimitError,
  groqProvider,
} from '../src/server/ai/groqProvider.js';
import { clearIdempotencyCacheForTest } from '../src/server/ai/idempotencyCache.js';
import {
  clearUsageTelemetryForTest,
  getAiUsageStats,
} from '../src/server/ai/usageTelemetry.js';
import type { CourseProject } from '../src/types.js';
import {
  apiFetchWithAiBackup,
  clearActiveAiOperationsForTest,
} from '../src/utils/apiClient.js';
import { runStructuralAndConsistencyAudit } from '../src/utils/courseValidation.js';
import {
  buildSampleCourseProject,
  buildSampleQAReport,
  COMPANY_A_ID,
  createInMemoryTenantEnv,
} from './helpers/testFixtures.js';

const mockGroqCreate = vi.fn();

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

function buildLongValidExplanation(topic: string): string {
  const paragraphs = [
    `## Operational Foundations for ${topic}\n\nIn South African workplaces governed by the Protection of Personal Information Act 4 of 2013 (POPIA) [Source 1], managers must turn statutory rules into daily controls. Section 11 lists six lawful justifications for processing personal information [Source 1]. These include consent, contractual necessity, legal obligation, data subject interest, public law duty, and legitimate interest. Relying only on consent creates operational risk because consent may be withdrawn at any time. Consent must also remain voluntary, specific, and informed. Teams therefore document the exact lawful basis inside their processing register before collecting identity numbers, payroll details, health records, or contact logs.`,
    `## Applying Section 19 Security Safeguards\n\nSection 19 requires responsible parties to protect personal information integrity and confidentiality. Organisations must implement reasonable technical and organisational safeguards across every department. Practical controls include role-based access control, multi-factor authentication, encrypted storage, and structured incident drills. Written vendor operator agreements under Section 21 are equally essential. Whenever payroll, recruitment, or cloud vendors process records on behalf of the organisation, contracts must define security controls, breach notice timelines, and data disposal duties. Quarterly access reviews also prevent privilege creep when staff transfer roles or leave the company.`,
    `## Data Minimisation, Retention, and Cross-Functional Governance\n\nSection 10 states that personal information must be adequate, relevant, and not excessive for its documented purpose. Line managers should audit spreadsheets, intake forms, and service scripts each quarter. Legacy identity fields that lack a clear operational purpose must be removed promptly. Retention schedules under Section 14 govern how long records remain active. Once a statutory or contractual retention period ends, paper archives and digital backups must be destroyed or irreversibly de-identified. Structured handoffs across HR, IT Security, Procurement, and Legal prevent ungoverned shadow spreadsheets.`,
    `## Incident Escalation and Practical Accountability\n\nUnauthorised disclosures, misdirected emails, or lost laptops require rapid action. Managers must escalate suspected compromises immediately to the Information Officer under Section 22. Early escalation enables timely notice to affected data subjects and the Information Regulator. Teams should maintain concise evidence logs recording discovery times, affected categories, containment steps, vendor confirmations, and root-cause actions. Accurate logs demonstrate operational accountability during internal audits and regulatory reviews. *Educational Guidance Disclaimer: Regulatory and legislative discussions in this programme are provided for educational purposes only, not legal advice; organisations should consult qualified legal counsel for formal compliance sign-off.*`,
  ];
  return paragraphs.join('\n\n');
}

/**
 * Produces a clean baseline project that passes deterministic structural checks
 * cleanly so tests can inject targeted defects without noisy unrelated findings.
 */
function buildCleanBaselineProject(): CourseProject {
  const project = buildSampleCourseProject();
  project.content.courseIntroduction = {
    whyThisMatters:
      'Consistent POPIA governance prevents unauthorised personal information disclosures and regulatory penalties across operational teams.',
    intendedLearners:
      'Line managers, team leads, HR coordinators, and operations supervisors across South African organisations.',
    prerequisitesSummary:
      'Basic workplace induction and familiarity with internal departmental data workflows.',
    outcomesOverview:
      'Learners will evaluate workplace data workflows against POPIA Section 11 lawful justifications and apply Section 19 security safeguards.',
    structureRoadmap:
      'Module 1 moves from lawful processing foundations through workplace case studies, decision scenarios, and applied competency assessments.',
    assessmentOverview:
      'Balanced 40% knowledge evaluation and 60% practical application (total 100%) with a 70% minimum pass threshold.',
    editStatus: 'human_edited',
  };
  const mod = project.content.modules[0];
  mod.introduction =
    'This module prepares line managers to apply lawful processing rules under POPIA Section 11 in daily operations. It also covers workplace technical and organisational security safeguards under Sections 19–22. *Educational Guidance Disclaimer: Regulatory and legislative discussions in this programme are provided for educational purposes only, not legal advice; organisations should consult qualified legal counsel for formal compliance sign-off.*';
  mod.summary =
    'You have applied lawful justification mapping, vendor operator governance, and incident escalation safeguards across operational workflows.';
  mod.lessons = [
    {
      ...mod.lessons[0],
      id: 'lesson-1',
      lessonPlanId: 'lesson-1',
      title: 'Applying Lawful Processing Beyond Consent',
      durationMinutes: 60,
      explanation: buildLongValidExplanation('Lawful Processing Beyond Consent'),
      workedExamples: [
        'Worked Example 1: HR Payroll Onboarding — Instead of relying on blanket consent, the HR Coordinator records contractual necessity under Section 11(1)(b) and statutory tax obligation under Section 11(1)(c) in the processing register, applying role-based encryption for banking details.',
      ],
      practicalApplication:
        'Audit one active departmental spreadsheet containing customer or employee records, classify its Section 11 lawful basis, verify minimum-privilege access, and log remediation dates with the Information Officer.',
      guidedActivity:
        'Step 1: List every personal information field collected in your team workflow. Step 2: Map each field to a valid Section 11 justification. Step 3: Verify two technical safeguards and one organisational control under Section 19.',
      editStatus: 'human_edited',
      needsAuthoring: false,
    },
  ];
  mod.workplaceCaseStudies = [
    {
      id: 'cs-1',
      title: 'Regional Onboarding Spreadsheet Exposure',
      background:
        'Illustrative hypothetical scenario (not empirical data): A regional operations branch emailed an unencrypted onboarding spreadsheet containing staff identity numbers and banking details to an external training vendor without a signed Section 21 operator contract.',
      stakeholders: ['Operations Manager', 'Information Officer', 'External Vendor'],
      dataPoints: ['42 staff records', 'Unencrypted CSV attachment'],
      analysisQuestions: [
        'Which Section 19 technical and organisational safeguards failed?',
        'What immediate Section 22 escalation actions must the Operations Manager initiate?',
      ],
      facilitatorNotes:
        'Facilitator guidance: Probe learners on distinguishing contractual necessity from consent, and verify they include vendor containment before root-cause remediation.',
    },
  ];
  mod.scenarios = [
    {
      id: 'sc-1',
      title: 'Urgent Vendor Data Request',
      contextType: 'Workplace',
      role: 'Operations Manager',
      objective: 'Verify lawful basis and safeguards before releasing employee records.',
      constraints: 'Vendor requests urgent turnaround within two hours.',
      situation:
        'A newly appointed logistics contractor requests a full list of shift staff ID numbers and home addresses via standard email to issue warehouse access cards.',
      challenge:
        'Releasing raw records over unencrypted email violates Section 19 safeguards and lacks a signed Section 21 operator agreement.',
      decisionPrompt:
        'What sequence of actions should you take before transferring any personal information?',
      decisionOptions: [
        'Verify minimum required fields, confirm a signed operator agreement, and transfer via an encrypted portal.',
        'Email the spreadsheet immediately and ask the vendor to delete it later.',
      ],
      recommendedAction:
        'Minimise data fields to only what is necessary for access control, verify the Section 21 operator contract with the Information Officer, and use encrypted transmission.',
      commonMistakes: ['Sending excessive fields such as home addresses when only staff numbers are required.'],
      modelDebrief:
        'Data minimisation under Section 10 and operator controls under Section 21 protect the organisation without blocking operational delivery when planned upfront.',
      keyTakeaway: 'Never bypass Section 19 safeguards or operator agreements for operational urgency.',
    },
  ];
  mod.knowledgeChecks = [
    {
      id: 'kc-1',
      question:
        'When an employer processes employee banking details to pay monthly salaries, which POPIA Section 11 justification is most appropriate?',
      options: [
        'Processing is necessary to carry out actions for the conclusion or performance of a contract to which the data subject is party.',
        'Processing relies solely on verbal consent that can be withdrawn before payroll runs.',
        'Processing is unrestricted because employee data is exempt from POPIA safeguards.',
        'Processing requires prior written permission from the Information Regulator for every employee.',
      ],
      correctIndex: 0,
      explanation:
        'Section 11(1)(b) covers contractual necessity for payroll administration, avoiding the fragility of revocable consent.',
      outcomeCode: 'CLO-1',
    },
  ];

  // Clean Stage 4 assessments: 1 MCQ (40%) + 1 Practical Task (60%) = 100%, 60 min total
  project.assessments.knowledgeWeightPercent = 40;
  project.assessments.practicalWeightPercent = 60;
  project.assessments.passRequirementPercent = 70;
  project.assessments.strategySummary =
    'Balanced assessment strategy combining 40% knowledge evaluation and 60% practical application (total 100%), with a minimum pass threshold of 70%.';
  project.assessments.items = [
    {
      id: 'ass-1',
      moduleId: 'mod-1',
      title: 'Lawful Justification Selection',
      type: 'mcq',
      assessmentDomain: 'knowledge',
      classification: 'formative',
      outcomeIds: ['clo-1', 'mlo-1'],
      weightingPercent: 40,
      durationMinutes: 20,
      objective: 'Identify the correct Section 11 lawful justification for employee payroll processing.',
      instructions: 'Select the single best answer based on POPIA Section 11.',
      promptOrQuestion:
        'Which lawful justification under POPIA Section 11 best supports collecting employee tax and banking details during employment onboarding?',
      options: [
        'Contractual necessity and compliance with a statutory obligation imposed by law.',
        'Verbal consent collected casually during the job interview without written records.',
        'Publicly available personal information published on social media profiles.',
        'Historical research exemption for commercial marketing campaigns.',
      ],
      correctIndices: [0],
      modelAnswer: 'Contractual necessity and compliance with a statutory obligation imposed by law.',
      explanation:
        'Section 11(1)(b) and 11(1)(c) authorize processing required for employment contract performance and tax legislation.',
      feedbackCorrect: 'Correct — contractual necessity and legal obligation avoid revocable consent gaps.',
      feedbackIncorrect: 'Review Section 11(1)(b) and 11(1)(c) rather than relying on informal consent or exemptions.',
      markingGuide: 'Award full marks for selecting option 0; zero marks for distractors.',
      rubric: [],
      approvalStatus: 'approved',
      needsAiRepair: false,
    },
    {
      id: 'ass-2',
      moduleId: 'mod-1',
      title: 'Departmental POPIA Safeguards Audit',
      type: 'practical_task',
      assessmentDomain: 'practical',
      classification: 'summative',
      outcomeIds: ['clo-1', 'mlo-1'],
      weightingPercent: 60,
      durationMinutes: 40,
      objective: 'Produce an operational POPIA Section 11 and Section 19 risk audit for a workplace data workflow.',
      instructions:
        'Review your departmental spreadsheet or intake workflow and submit a completed safeguard audit checklist with escalation actions.',
      promptOrQuestion:
        'Audit an operational employee or customer data workflow in your department, document its lawful justification under Section 11, specify three Section 19 safeguards, and outline Section 22 breach escalation steps.',
      modelAnswer:
        'A competent submission classifies every personal data field under Section 11, identifies access control, encryption, and vendor operator agreement controls under Section 19, and defines immediate Information Officer escalation under Section 22.',
      explanation: 'Demonstrates applied workplace governance aligned to NQF Level 5 outcomes.',
      feedbackCorrect: 'Strong operational audit covering lawful basis, safeguards, and escalation.',
      feedbackIncorrect: 'Ensure all three Section 19 safeguards and Section 22 escalation timelines are explicitly documented.',
      markingGuide: 'Evaluate against the four-criterion workplace rubric below; minimum 70% required.',
      rubric: [
        {
          criterion: 'Lawful Basis Classification (Section 11)',
          weightPercent: 30,
          competentStandard: 'Accurately assigns statutory justification for every personal information category.',
          notYetCompetentIndicator: 'Defaults to consent without evaluating contractual or legal obligations.',
        },
        {
          criterion: 'Technical & Organisational Safeguards (Section 19)',
          weightPercent: 35,
          competentStandard: 'Defines concrete encryption, access control, and operator agreement controls.',
          notYetCompetentIndicator: 'Lists vague security statements without operational owners.',
        },
        {
          criterion: 'Breach Escalation Readiness (Section 22)',
          weightPercent: 20,
          competentStandard: 'Documents clear Information Officer escalation and notification workflow.',
          notYetCompetentIndicator: 'Omits escalation timelines or Information Officer notification.',
        },
        {
          criterion: 'Workplace Clarity & Evidence Trail',
          weightPercent: 15,
          competentStandard: 'Presents actionable review dates and accountable roles cleanly.',
          notYetCompetentIndicator: 'Incomplete or ambiguous action log.',
        },
      ],
      approvalStatus: 'approved',
      needsAiRepair: false,
    },
  ];

  project.latestQA = buildSampleQAReport({ weightedScore: 86, verdict: 'PASS' });
  return project;
}

function buildTestApp(opts?: {
  maxPerUser?: number;
  maxPerCompany?: number;
  qaRouteDeadlineMs?: number;
}) {
  const env = createInMemoryTenantEnv();
  const manager = new AiConcurrencyManager({
    maxPerUser: opts?.maxPerUser ?? 2,
    maxPerCompany: opts?.maxPerCompany ?? 5,
    leaseMs: 65_000,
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

describe('Stage 6 QA Remediation Resilience, Deterministic-First & Failover (10 Required Scenarios)', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    mockGroqCreate.mockReset();
    clearIdempotencyCacheForTest();
    clearUsageTelemetryForTest();
    clearGeminiCooldownsForTest();
    clearGroqCooldownsForTest();
    clearActiveAiOperationsForTest();
    aiRouter.setBackupAdaptersForTest(null);
    process.env.NODE_ENV = 'test';
    process.env.GEMINI_API_KEY = 'AIzaTestGeminiRemediationKey12345';
    process.env.GROQ_API_KEY = 'gsk_test_remediation_primary_key_1';
    delete process.env.GROQ_API_KEY_2;
    delete process.env.GROQ_API_KEY_3;
    delete process.env.GROQ_API_KEYS;
    delete process.env.OPENAI_API_KEY;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    aiRouter.setBackupAdaptersForTest(null);
    clearActiveAiOperationsForTest();
    process.env = { ...savedEnv };
  });

  it('Baseline sanity check: clean project produces 0 structural blocking errors and 0 warnings', () => {
    const audit = runStructuralAndConsistencyAudit(buildCleanBaselineProject());
    expect(audit.blockingErrors).toEqual([]);
    expect(audit.warnings).toEqual([]);
  });

  it('Scenario 1: Gemini timeout followed by successful Groq failover (no Gemini<->Groq loop)', async () => {
    const { app, manager } = buildTestApp();
    const project = buildCleanBaselineProject();
    // Inject a single placeholder defect in Lesson 1 so exactly 1 AI item repair is needed
    project.content.modules[0].lessons[0].explanation =
      'Short stub {{TODO_INSERT_CONTENT}} for lawful processing.';

    let geminiCalls = 0;
    let groqCalls = 0;

    vi.spyOn(aiRouter.getAdapter('gemini'), 'execute').mockImplementation(async () => {
      geminiCalls++;
      throw new BackupProviderError({
        provider: 'gemini',
        message: 'Gemini request timed out after 18s.',
        status: 504,
        code: 'AI_PROVIDER_TIMEOUT',
        retryable: true,
        errorCategory: 'timeout',
      });
    });
    vi.spyOn(aiRouter.getAdapter('groq'), 'execute').mockImplementation(async () => {
      groqCalls++;
      return {
        text: JSON.stringify({
          explanation: buildLongValidExplanation('Repaired Lawful Processing via Groq Failover'),
          practicalApplication: project.content.modules[0].lessons[0].practicalApplication,
          guidedActivity: project.content.modules[0].lessons[0].guidedActivity,
          workedExamples: project.content.modules[0].lessons[0].workedExamples,
          appliedFix: 'Replaced placeholder stub with full POPIA Section 11 & 19 lesson.',
        }),
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        failoverUsed: false,
        durationMs: 120,
        usage: { inputTokens: 420, outputTokens: 610 },
      };
    });

    const res = await request(app)
      .post('/api/v2/qa/remediate')
      .set('Authorization', 'Bearer token-author-a')
      .set('x-company-id', COMPANY_A_ID)
      .send({ project });

    expect(res.status).toBe(200);
    expect(geminiCalls).toBe(1);
    expect(groqCalls).toBe(1);
    expect(res.body.remediationReport.status).toBe('completed');
    expect(res.body.remediationReport.aiRepairsCompleted).toBe(1);
    expect(res.body.remediationReport.aiRepairsFailed).toBe(0);
    expect(res.body.remediationReport.repairedItems.some((i: any) => i.provider === 'groq')).toBe(true);
    expect(res.body.updatedProject.content.modules[0].lessons[0].explanation).not.toContain('{{TODO');
    expect(manager.getSnapshot().companyActive).toBe(0);
    expect(manager.getSnapshot().qaLocksActive).toBe(0);
  });

  it('Scenario 2: Groq shared org daily quota exhaustion distinguishes daily quota, respects real Retry-After, and skips shared-quota fallback models', async () => {
    // Account/org-wide daily quota exhaustion (no single model exemption -> shared across all models in org)
    const dailyQuotaErr: any = new Error(
      'Rate limit reached in organization `org_shared_exhausted` on tokens per day (TPD): Limit 200000, Used 200000, Requested 900. Please try again in 30m0s.'
    );
    dailyQuotaErr.status = 429;
    dailyQuotaErr.headers = {
      'retry-after': '1800',
      'x-ratelimit-remaining-tokens-day': '0',
    };
    mockGroqCreate.mockRejectedValue(dailyQuotaErr);

    let caughtErr: any;
    try {
      await groqProvider.execute({
        provider: 'groq',
        prompt: 'Repair single lesson',
        model: 'openai/gpt-oss-120b',
        maxTokens: 900,
        timeoutMs: 10_000,
      });
    } catch (e) {
      caughtErr = e;
    }

    expect(caughtErr).toBeInstanceOf(GroqRateLimitError);
    expect(caughtErr.code).toBe('AI_DAILY_QUOTA_EXHAUSTED');
    expect(caughtErr.errorCategory).toBe('daily_quota_exhausted');
    expect(caughtErr.retryAfterSeconds).toBeGreaterThanOrEqual(1700);
    // CRITICAL: Must NOT hammer secondary or HIGH_TPM fallback models sharing the exhausted org quota
    expect(mockGroqCreate).toHaveBeenCalledTimes(1);

    // 2nd immediate Groq call on another model must short-circuit with 0 additional SDK calls!
    await expect(
      groqProvider.execute({
        provider: 'groq',
        prompt: 'Second call while shared daily quota exhausted',
        model: 'openai/gpt-oss-20b',
        maxTokens: 900,
        timeoutMs: 10_000,
      })
    ).rejects.toMatchObject({
      code: 'AI_DAILY_QUOTA_EXHAUSTED',
      errorCategory: 'daily_quota_exhausted',
    });
    expect(mockGroqCreate).toHaveBeenCalledTimes(1);
  });

  it('Scenario 3: Both providers unavailable returns structured 429 (never raw 502) listing unresolved items', async () => {
    const { app } = buildTestApp();
    const project = buildCleanBaselineProject();
    project.content.modules[0].lessons[0].explanation =
      'Brief stub {{INSERT_POLICY_DETAILS}} awaiting authoring.';

    vi.spyOn(aiRouter.getAdapter('gemini'), 'execute').mockRejectedValue(
      new BackupProviderError({
        provider: 'gemini',
        message: 'Gemini request timed out after 18s.',
        status: 504,
        code: 'AI_PROVIDER_TIMEOUT',
        retryable: true,
        errorCategory: 'timeout',
      })
    );
    vi.spyOn(aiRouter.getAdapter('groq'), 'execute').mockRejectedValue(
      new GroqRateLimitError(
        'Groq Cloud daily token quota reached. Please retry in ~30m.',
        1800,
        true,
        true
      )
    );

    const res = await request(app)
      .post('/api/v2/qa/remediate')
      .set('Authorization', 'Bearer token-author-a')
      .set('x-company-id', COMPANY_A_ID)
      .send({ project });

    expect(res.status).toBe(429);
    expect(res.status).not.toBe(502);
    expect(res.headers['retry-after']).toBeDefined();
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1700);
    expect(res.body.backupAlreadyAttempted).toBe(true);
    expect(res.body.preservedExistingContent).toBe(true);
    expect(res.body.remediationReport.status).toBe('provider_unavailable');
    expect(res.body.remediationReport.preservedExistingContent).toBe(true);
    expect(res.body.remediationReport.failedItems).toHaveLength(1);
    expect(res.body.remediationReport.failedItems[0].itemId).toBe('lesson:1:lesson-1');
    expect(res.body.remediationReport.providerFailure.bothProvidersUnavailable).toBe(true);
    expect(res.body.remediationReport.providerFailure.primaryCategory).toBe('timeout');
    expect(res.body.remediationReport.providerFailure.backupCategory).toBe('daily_quota_exhausted');
  });

  it('Scenario 4: Deterministic remediation without AI consumes 0 AI tokens and repairs structural/compliance defects', async () => {
    const { app } = buildTestApp();
    const project = buildCleanBaselineProject();

    // Inject ONLY deterministic defects (vague verb, bad weights, duration mismatch, wrong PEPUDA title, missing legal disclaimer)
    project.outcomes.courseOutcomes[0].statement =
      'Understand workplace data workflows against POPIA rules.';
    project.outcomes.courseOutcomes[0].actionVerb = 'Understand';
    project.assessments.items[0].weightingPercent = 25;
    project.assessments.items[1].weightingPercent = 50;
    project.content.modules[0].lessons[0].durationMinutes = 15;
    project.curriculum.modules[0].lessons[0].durationMinutes = 15;
    project.content.modules[0].introduction =
      'This module covers POPIA and the Promotion of Equality and Prevention of Unfair Discrimination Act 12 of 2005 for managers.';
    project.content.modules[0].lessons[0].explanation =
      project.content.modules[0].lessons[0].explanation.replace(
        /\*Educational Guidance Disclaimer:[\s\S]*?\*/g,
        ''
      );

    const executeSpy = vi.spyOn(aiRouter, 'execute');

    const res = await request(app)
      .post('/api/v2/qa/remediate')
      .set('Authorization', 'Bearer token-author-a')
      .set('x-company-id', COMPANY_A_ID)
      .send({ project });

    expect(res.status).toBe(200);
    expect(executeSpy).toHaveBeenCalledTimes(0);
    expect(res.body.remediationReport.deterministicOnly).toBe(true);
    expect(res.body.remediationReport.aiRepairsAttempted).toBe(0);
    expect(res.body.remediationReport.deterministicRepairsCompleted).toBeGreaterThanOrEqual(4);

    const updated: CourseProject = res.body.updatedProject;
    expect(updated.outcomes.courseOutcomes[0].statement).toContain('Explain');
    const weightSum = updated.assessments.items.reduce((s, it) => s + it.weightingPercent, 0);
    expect(weightSum).toBe(100);
    expect(updated.content.modules[0].introduction).toContain(
      'Promotion of Equality and Prevention of Unfair Discrimination Act 4 of 2000'
    );
    expect(updated.content.modules[0].introduction).toMatch(/educational purposes only, not legal advice/i);
  });

  it('Scenario 5 & 6: Partial remediation preserves deterministic + Item 1 fixes, then targeted retry repairs ONLY failed Item 2', async () => {
    const { app } = buildTestApp();
    const project = buildCleanBaselineProject();

    // Add a deterministic defect + TWO failing Stage 5 lessons
    project.outcomes.courseOutcomes[0].statement = 'Understand POPIA workplace obligations.';
    project.outcomes.courseOutcomes[0].actionVerb = 'Understand';

    const lesson2Original = 'Short draft {{TODO_LESSON_2}} awaiting expansion.';
    project.curriculum.modules[0].lessons[0].durationMinutes = 30;
    project.curriculum.modules[0].lessons.push({
      id: 'lesson-2',
      title: 'Managing Security Incidents Under Section 22',
      durationMinutes: 30,
      purpose: 'Escalate and document personal information security compromises.',
      keyTerms: ['Information Officer', 'Section 22'],
      outcomeIds: ['clo-1', 'mlo-1'],
    });
    project.content.modules[0].lessons[0].durationMinutes = 30;
    project.content.modules[0].lessons[0].explanation =
      'Short draft {{TODO_LESSON_1}} awaiting expansion.';
    project.content.modules[0].lessons.push({
      ...project.content.modules[0].lessons[0],
      id: 'lesson-2',
      lessonPlanId: 'lesson-2',
      title: 'Managing Security Incidents Under Section 22',
      durationMinutes: 30,
      explanation: lesson2Original,
    });

    let callCount = 0;
    const executeSpy = vi.spyOn(aiRouter, 'execute').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        return {
          text: JSON.stringify({
            explanation: buildLongValidExplanation('Repaired Lesson 1 Lawful Processing'),
            practicalApplication: project.content.modules[0].lessons[0].practicalApplication,
            guidedActivity: project.content.modules[0].lessons[0].guidedActivity,
            workedExamples: project.content.modules[0].lessons[0].workedExamples,
            appliedFix: 'Replaced Lesson 1 placeholder with complete POPIA content.',
          }),
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          failoverUsed: false,
          durationMs: 120,
        };
      }
      throw new AIUnavailableError({
        message: 'Both Gemini and Groq unavailable on item 2.',
        primaryError: 'Gemini request timed out.',
        backupError: 'Groq rate limit reached.',
        primaryProvider: 'gemini',
        primaryCategory: 'timeout',
        primaryCode: 'AI_PROVIDER_TIMEOUT',
        backupProvider: 'groq',
        backupCategory: 'rate_limited',
        backupCode: 'AI_PROVIDER_RATE_LIMIT',
        failoverAttempts: 1,
        retryAfterSeconds: 25,
        status: 429,
      });
    });

    // Run 1: Partial remediation
    const firstRes = await request(app)
      .post('/api/v2/qa/remediate')
      .set('Authorization', 'Bearer token-author-a')
      .set('x-company-id', COMPANY_A_ID)
      .send({ project });

    expect(firstRes.status).toBe(200);
    expect(firstRes.body.remediationReport.status).toBe('partial');
    expect(firstRes.body.remediationReport.partial).toBe(true);
    expect(firstRes.body.remediationReport.deterministicRepairsCompleted).toBeGreaterThanOrEqual(1);
    expect(firstRes.body.remediationReport.aiRepairsCompleted).toBe(1);
    expect(firstRes.body.remediationReport.aiRepairsFailed).toBe(1);
    expect(firstRes.body.remediationReport.failedItems).toHaveLength(1);

    const partialProject: CourseProject = firstRes.body.updatedProject;
    const failedItemId = firstRes.body.remediationReport.failedItems[0].itemId;
    expect(failedItemId).toBe('lesson:1:lesson-2');
    // Deterministic + Lesson 1 fixes are preserved; Lesson 2 remains untouched
    expect(partialProject.outcomes.courseOutcomes[0].statement).toContain('Explain');
    expect(partialProject.content.modules[0].lessons[0].explanation).toContain('Repaired Lesson 1');
    expect(partialProject.content.modules[0].lessons[1].explanation).toBe(lesson2Original);

    // Run 2 (Scenario 6): Retry ONLY the failed item ID
    executeSpy.mockClear();
    executeSpy.mockResolvedValueOnce({
      text: JSON.stringify({
        explanation: buildLongValidExplanation('Repaired Lesson 2 Incident Escalation'),
        practicalApplication: partialProject.content.modules[0].lessons[1].practicalApplication,
        guidedActivity: partialProject.content.modules[0].lessons[1].guidedActivity,
        workedExamples: partialProject.content.modules[0].lessons[1].workedExamples,
        appliedFix: 'Completed Lesson 2 incident escalation content.',
      }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      failoverUsed: false,
      durationMs: 120,
    });

    const retryRes = await request(app)
      .post('/api/v2/qa/remediate')
      .set('Authorization', 'Bearer token-author-a')
      .set('x-company-id', COMPANY_A_ID)
      .send({ project: partialProject, targetItemIds: [failedItemId] });

    expect(retryRes.status).toBe(200);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(retryRes.body.remediationReport.targetedRetry).toBe(true);
    expect(retryRes.body.remediationReport.status).toBe('completed');
    expect(retryRes.body.remediationReport.aiRepairsCompleted).toBe(1);
    expect(retryRes.body.remediationReport.failedItems).toHaveLength(0);
    expect(retryRes.body.updatedProject.content.modules[0].lessons[0].explanation).toContain('Repaired Lesson 1');
    expect(retryRes.body.updatedProject.content.modules[0].lessons[1].explanation).toContain('Repaired Lesson 2');
  });

  it('Scenario 7: Prevents duplicate AI calls (concurrent dedup lock, short-circuit after provider failure, and single client fetch)', async () => {
    const { app, manager } = buildTestApp({ maxPerUser: 2, maxPerCompany: 5 });
    const project = buildCleanBaselineProject();
    // Add 3 failing lessons to test short-circuiting + concurrent duplicate request blocking
    project.curriculum.modules[0].lessons[0].durationMinutes = 20;
    project.curriculum.modules[0].lessons.push(
      { ...project.curriculum.modules[0].lessons[0], id: 'lesson-2', title: 'Lesson Two', durationMinutes: 20 },
      { ...project.curriculum.modules[0].lessons[0], id: 'lesson-3', title: 'Lesson Three', durationMinutes: 20 }
    );
    project.content.modules[0].lessons[0].durationMinutes = 20;
    project.content.modules[0].lessons[0].explanation = 'Stub {{TODO_1}}';
    project.content.modules[0].lessons.push(
      { ...project.content.modules[0].lessons[0], id: 'lesson-2', lessonPlanId: 'lesson-2', title: 'Lesson Two', explanation: 'Stub {{TODO_2}}' },
      { ...project.content.modules[0].lessons[0], id: 'lesson-3', lessonPlanId: 'lesson-3', title: 'Lesson Three', explanation: 'Stub {{TODO_3}}' }
    );

    const started = createGate();
    const release = createGate();
    const executeSpy = vi.spyOn(aiRouter, 'execute').mockImplementation(async () => {
      started.release();
      await release.promise;
      throw new AIUnavailableError({
        message: 'Both providers unavailable.',
        primaryError: 'Gemini timed out.',
        backupError: 'Groq daily quota exhausted.',
        primaryProvider: 'gemini',
        primaryCategory: 'timeout',
        backupProvider: 'groq',
        backupCategory: 'daily_quota_exhausted',
        retryAfterSeconds: 900,
        failoverAttempts: 1,
        status: 429,
      });
    });

    // Note: attach .then() immediately so supertest dispatches req1 over the socket right away
    const req1Promise = request(app)
      .post('/api/v2/qa/remediate')
      .set('Authorization', 'Bearer token-author-a')
      .set('x-company-id', COMPANY_A_ID)
      .send({ project })
      .then(r => r);

    await started.promise;

    // Concurrent duplicate request for same course should be blocked immediately without consuming a 2nd concurrency slot
    const req2 = await request(app)
      .post('/api/v2/qa/remediate')
      .set('Authorization', 'Bearer token-author-a')
      .set('x-company-id', COMPANY_A_ID)
      .send({ project });

    expect(req2.status).toBe(429);
    expect(req2.body.scope).toBe('qa_remediate_duplicate');

    release.release();
    const res1 = await req1Promise;

    expect(res1.status).toBe(429);
    // CRITICAL: Item 1 hit AIUnavailableError -> Items 2 & 3 were short-circuited (only 1 AI call total, not 3!)
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(res1.body.remediationReport.failedItems).toHaveLength(3);
    expect(manager.getSnapshot().companyActive).toBe(0);
    expect(manager.getSnapshot().qaLocksActive).toBe(0);

    // Client apiFetchWithAiBackup must NOT fire a 2nd backup retry when remediationReport/backupAlreadyAttempted is present
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify(res1.body), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '900' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const clientRes = await apiFetchWithAiBackup(
      '/api/v2/qa/remediate',
      { project },
      { fetchImpl: fetchMock }
    );
    expect(clientRes.res.ok).toBe(false);
    expect(clientRes.usedBackupModel).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('Scenario 8: Preserves existing course content on provider failure AND rejects AI responses containing banned placeholders', async () => {
    const { app } = buildTestApp();
    const project = buildCleanBaselineProject();
    const originalLesson1Explanation = `${buildLongValidExplanation('Lawful Processing')} {{NEEDS_MINOR_FIX}}`;
    project.content.modules[0].lessons[0].explanation = originalLesson1Explanation;
    const originalLatestQA = JSON.parse(JSON.stringify(project.latestQA));

    // Mock AI returning a banned placeholder patch
    vi.spyOn(aiRouter, 'execute').mockResolvedValueOnce({
      text: JSON.stringify({
        explanation: 'Placeholder output: [INSERT CONTENT HERE] {{TODO}} TBD',
        practicalApplication: 'TODO',
        guidedActivity: '[INSERT ACTIVITY]',
        workedExamples: ['TBD'],
      }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      failoverUsed: false,
      durationMs: 120,
    });

    const res = await request(app)
      .post('/api/v2/qa/remediate')
      .set('Authorization', 'Bearer token-author-a')
      .set('x-company-id', COMPANY_A_ID)
      .send({ project });

    expect(res.status).not.toBe(502);
    expect(res.body.remediationReport.preservedExistingContent).toBe(true);
    expect(res.body.remediationReport.aiRepairsCompleted).toBe(0);
    expect(res.body.remediationReport.aiRepairsFailed).toBe(1);
    expect(res.body.updatedProject.content.modules[0].lessons[0].explanation).toBe(
      originalLesson1Explanation
    );
    expect(res.body.updatedProject.latestQA).toEqual(originalLatestQA);
  });

  it('Scenario 9: Releases concurrency & QA deduplication locks reliably across success, partial, provider failure, and timeout', async () => {
    const { app, manager } = buildTestApp({ maxPerUser: 1, maxPerCompany: 2, qaRouteDeadlineMs: 120 });
    const project = buildCleanBaselineProject();
    project.content.modules[0].lessons[0].explanation = 'Stub {{TODO_TIMEOUT}}';

    vi.spyOn(aiRouter, 'execute').mockImplementationOnce(
      () =>
        new Promise(resolve => {
          setTimeout(
            () =>
              resolve({
                text: '{}',
                provider: 'gemini',
                model: 'gemini-2.5-flash',
                failoverUsed: false,
                durationMs: 400,
              }),
            400
          );
        })
    );

    const timeoutRes = await request(app)
      .post('/api/v2/qa/remediate')
      .set('Authorization', 'Bearer token-author-a')
      .set('x-company-id', COMPANY_A_ID)
      .send({ project });

    expect(timeoutRes.status).toBe(504);
    expect(manager.getSnapshot().companyActive).toBe(0);
    expect(manager.getSnapshot().qaLocksActive).toBe(0);

    // Subsequent deterministic request on the same user (maxPerUser: 1) must succeed immediately, proving no leaked lock
    const cleanProject = buildCleanBaselineProject();
    const nextRes = await request(app)
      .post('/api/v2/qa/remediate')
      .set('Authorization', 'Bearer token-author-a')
      .set('x-company-id', COMPANY_A_ID)
      .send({ project: cleanProject });

    expect(nextRes.status).toBe(200);
    expect(manager.getSnapshot().companyActive).toBe(0);
    expect(manager.getSnapshot().qaLocksActive).toBe(0);
  });

  it('Scenario 10: Structured HTTP 429/503/504 responses (never raw 502) and non-sensitive remediation telemetry without API key leaks', async () => {
    const { app } = buildTestApp();
    const project = buildCleanBaselineProject();
    project.content.modules[0].lessons[0].explanation = 'Stub {{TODO_TELEMETRY}}';

    // Case A: Both providers time out -> structured HTTP 504 (never 502)
    vi.spyOn(aiRouter, 'execute').mockRejectedValueOnce(
      new AIUnavailableError({
        message: 'Both providers timed out.',
        primaryError: 'Gemini timed out.',
        backupError: 'Groq timed out.',
        primaryProvider: 'gemini',
        primaryCategory: 'timeout',
        primaryCode: 'AI_PROVIDER_TIMEOUT',
        backupProvider: 'groq',
        backupCategory: 'timeout',
        backupCode: 'AI_PROVIDER_TIMEOUT',
        failoverAttempts: 1,
        status: 504,
      })
    );

    const timeoutRes = await request(app)
      .post('/api/v2/qa/remediate')
      .set('Authorization', 'Bearer token-author-a')
      .set('x-company-id', COMPANY_A_ID)
      .send({ project });

    expect(timeoutRes.status).toBe(504);
    expect(timeoutRes.status).not.toBe(502);
    expect(timeoutRes.body.remediationReport.status).toBe('provider_unavailable');

    // Case B: Auth/outage failure -> structured HTTP 503 (never 502)
    vi.spyOn(aiRouter, 'execute').mockRejectedValueOnce(
      new AIUnavailableError({
        message: 'Provider outage.',
        primaryError: 'Invalid Gemini key AIzaTestGeminiRemediationKey12345.',
        backupError: 'Groq outage with gsk_test_remediation_primary_key_1.',
        primaryProvider: 'gemini',
        primaryCategory: 'auth_failed',
        primaryCode: 'AI_PROVIDER_AUTH_FAILED',
        backupProvider: 'groq',
        backupCategory: 'network_or_transient',
        backupCode: 'AI_PROVIDER_UNAVAILABLE',
        failoverAttempts: 1,
        status: 503,
      })
    );

    const outageRes = await request(app)
      .post('/api/v2/qa/remediate')
      .set('Authorization', 'Bearer token-author-a')
      .set('x-company-id', COMPANY_A_ID)
      .send({ project });

    expect(outageRes.status).toBe(503);
    expect(outageRes.status).not.toBe(502);
    expect(outageRes.body.remediationReport.status).toBe('provider_unavailable');
    // Verify secrets are redacted from response body too
    const respStr = JSON.stringify(outageRes.body);
    expect(respStr).not.toContain('AIzaTestGeminiRemediationKey12345');
    expect(respStr).not.toContain('gsk_test_remediation_primary_key_1');

    // Verify telemetry counters & zero key leakage
    const stats = getAiUsageStats(COMPANY_A_ID);
    expect(stats.remediationTelemetry).toBeDefined();
    expect(stats.remediationTelemetry!.aiRepairsFailedToday).toBeGreaterThanOrEqual(2);
    expect(stats.remediationTelemetry!.partialRemediationsToday).toBeGreaterThanOrEqual(2);
    const serialized = JSON.stringify(stats);
    expect(serialized).not.toContain('AIzaTestGeminiRemediationKey12345');
    expect(serialized).not.toContain('gsk_test_remediation_primary_key_1');
  });
});
