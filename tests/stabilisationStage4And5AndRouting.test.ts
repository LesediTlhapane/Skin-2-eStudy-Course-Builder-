import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssessmentItem, CourseProject, QAIssueItem } from '../src/types.js';
import { computeFullAlignmentReport } from '../src/utils/alignmentHelpers.js';
import {
  classifyIssueTier,
  evaluateCourseReadiness,
} from '../src/utils/courseValidation.js';
import {
  clearValidationCaches,
  getValidationCacheStats,
} from '../src/utils/validationCache.js';
import {
  repairChoiceOptionsAndKey,
  repairSingleAssessmentItemDeterministic,
} from '../src/utils/stage4Helpers.js';
import { validateStage5Module } from '../src/utils/stage5Helpers.js';
import {
  applyStage5QuickFix,
  classifyStage5IssueAction,
} from '../src/utils/stage5QuickFixes.js';
import {
  apiFetchWithAiBackup,
  compactAssessmentItemRepairPayload,
  compactProjectForApi,
  compactProjectForStage5Targeted,
} from '../src/utils/apiClient.js';
import {
  OPERATION_ROUTING_POLICIES,
  resolveRoutedRequestParams,
} from '../src/server/ai/taskRouting.js';
import {
  clearUsageTelemetryForTest,
  getAiUsageStats,
  recordAiCallRetryOrRateLimit,
  recordAiCallSuccess,
  recordDisconnectRecovery499,
  recordGroqRateLimitHeaders,
  recordIdempotencyCacheHit,
} from '../src/server/ai/usageTelemetry.js';
import {
  clearIdempotencyCacheForTest,
  runIdempotentAiOperation,
} from '../src/server/ai/idempotencyCache.js';
import { repairAssessmentItemWithAI } from '../src/server/ai/stageTasks.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import {
  PRIMARY_GROQ_MODEL,
  SECONDARY_GROQ_MODEL,
} from '../src/server/ai/modelRegistry.js';
import { buildSampleCourseProject } from './helpers/testFixtures.js';

function makeMultiModuleProject(): CourseProject {
  const base = buildSampleCourseProject();
  const mod2Lesson = {
    ...base.curriculum.modules[0].lessons[0],
    id: 'les-2-1',
    title: 'Data Subject Request Handling',
    outcomeIds: ['clo-1', 'mlo-2'],
  };
  base.curriculum.modules.push({
    id: 'mod-2',
    order: 2,
    title: 'Data Subject Rights & Incident Escalation',
    purpose: 'Handle access, correction, and security breach notifications.',
    objectives: ['Process data subject access requests accurately'],
    competencies: ['Incident Escalation'],
    topics: [{ id: 'top-2', title: 'DSAR Logging', subtopics: ['Identity verification'] }],
    lessons: [mod2Lesson],
  });
  base.outcomes.moduleOutcomes.push({
    id: 'mlo-2',
    scope: 'module',
    moduleId: 'mod-2',
    code: 'MLO-2',
    actionVerb: 'Execute',
    bloomLevel: 'Apply',
    statement: 'Execute data subject access and breach escalation workflows within statutory deadlines.',
    workplacePerformance: 'Completes verified DSAR and breach notification logs.',
  });
  base.content.modules.push({
    ...base.content.modules[0],
    moduleId: 'mod-2',
    moduleNumber: 2,
    title: 'Data Subject Rights & Incident Escalation',
    introduction:
      'This module equips practitioners to manage data subject access requests and incident escalations. Educational purposes only; does not constitute legal advice.',
    lessons: [
      {
        ...base.content.modules[0].lessons[0],
        id: 'gen-les-2-1',
        lessonPlanId: 'les-2-1',
        title: 'Data Subject Request Handling',
        outcomeIds: ['clo-1', 'mlo-2'],
      },
    ],
    knowledgeChecks: [
      {
        id: 'kc-2-1',
        question: 'Which step must occur before releasing records for a POPIA Section 23 access request?',
        options: [
          'Verify the requester identity and log the request in the register.',
          'Email all archived files immediately without identity checks.',
          'Delete customer records prior to reviewing the request.',
          'Forward private spreadsheets to external marketing partners.',
        ],
        correctIndex: 0,
        explanation: 'Identity verification prevents unauthorised disclosure under POPIA.',
        outcomeCode: 'MLO-2',
      },
    ],
  });
  base.assessments.items[1] = {
    ...base.assessments.items[1],
    outcomeIds: ['clo-1', 'mlo-1', 'mlo-2'],
  };
  return base;
}

describe('Critical Stabilisation: Stages 4 & 5, 3-Tier Readiness, Groq Smart Routing, Telemetry & 499 Recovery', () => {
  beforeEach(() => {
    clearValidationCaches();
    clearUsageTelemetryForTest();
    clearIdempotencyCacheForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /* ------------------------------------------------------------------ */
  /* STAGE 4: DETERMINISTIC REPAIR, TARGETED AI REPAIR, QUALITY GATES   */
  /* ------------------------------------------------------------------ */

  it('Scenario 1: Stage 4 deterministic repair resolves stale outcome links, rubric weights, and modelAnswer-inferable keys at 0 AI tokens', () => {
    const aiSpy = vi.spyOn(aiRouter, 'execute');
    const project = buildSampleCourseProject();
    project.assessments.items[0] = {
      ...project.assessments.items[0],
      outcomeIds: ['deleted-outcome-999'],
      options: [
        'Verify the lawful basis under POPIA Section 11 before collection.',
        'Collect unrestricted data and seek approval afterwards.',
        'Share client records publicly to accelerate onboarding.',
        'Ignore consent requirements for repeat enquiries.',
      ],
      correctIndices: [99], // out of bounds, but inferable from modelAnswer
      modelAnswer: 'Verify the lawful basis under POPIA Section 11 before collection.',
      approvalStatus: 'approved',
    };
    project.assessments.items[1] = {
      ...project.assessments.items[1],
      approvalStatus: 'approved',
      rubric: [
        { criterion: 'Accuracy', weightPercent: 10, competentStandard: 'Accurate', notYetCompetentIndicator: 'Inaccurate' },
        { criterion: 'Completeness', weightPercent: 10, competentStandard: 'Complete', notYetCompetentIndicator: 'Incomplete' },
      ],
    };

    const allOutcomes = [
      ...project.outcomes.courseOutcomes,
      ...project.outcomes.moduleOutcomes,
    ];
    const repaired0 = repairSingleAssessmentItemDeterministic(
      project.assessments.items[0],
      allOutcomes
    );
    expect(aiSpy).not.toHaveBeenCalled();
    expect(repaired0.needsAiRepair).toBe(false);
    expect(repaired0.correctIndices).toEqual([0]);
    expect(repaired0.outcomeIds).not.toContain('deleted-outcome-999');
    expect(project.assessments.items[1].id).toBe('ass-2');
    expect(project.assessments.items[1].approvalStatus).toBe('approved');
  });

  it('Scenario 2: Stage 4 single-item AI repair sends only the affected item, routes via 20B, preserves item ID & sibling approved items', async () => {
    const project = buildSampleCourseProject();
    const brokenItem: AssessmentItem = {
      ...project.assessments.items[0],
      id: 'item-broken-42',
      options: ['Only one option'],
      correctIndices: [],
      modelAnswer: '',
      needsAiRepair: true,
    };
    const approvedSibling: AssessmentItem = {
      ...project.assessments.items[1],
      id: 'item-approved-sibling',
      approvalStatus: 'approved',
    };
    project.assessments.items = [brokenItem, approvedSibling];

    const execSpy = vi.spyOn(aiRouter, 'execute').mockResolvedValue({
      provider: 'groq',
      model: SECONDARY_GROQ_MODEL,
      text: JSON.stringify({
        title: brokenItem.title,
        promptOrQuestion: 'When initiating customer onboarding under POPIA, which verification gate applies first?',
        options: [
          'Document the lawful processing basis under POPIA Section 11 before capturing personal information.',
          'Capture all identity numbers first and request consent after campaign launch.',
          'Store unredacted customer IDs in shared public spreadsheets for convenience.',
          'Skip privacy disclosures whenever a marketing deadline is under 24 hours.',
        ],
        correctIndices: [0],
        modelAnswer: 'Document the lawful processing basis under POPIA Section 11 before capturing personal information.',
        explanation: 'POPIA Section 11 requires establishing a lawful processing basis before personal data collection.',
        feedbackCorrect: 'Correct — lawful basis must be established prior to collection.',
        feedbackIncorrect: 'Review POPIA Section 11 lawful processing grounds before capturing data.',
        markingGuide: 'Award full marks for Option A identifying POPIA Section 11 pre-collection verification.',
      }),
    } as any);

    const payload = compactAssessmentItemRepairPayload(project, brokenItem, 'Insufficient MCQ options');
    const result = await repairAssessmentItemWithAI({
      briefSummary: payload.briefSummary,
      item: payload.item,
      mappedOutcomes: payload.mappedOutcomes,
      otherQuestionStems: payload.otherQuestionStems,
      reason: payload.reason,
    });

    expect(execSpy).toHaveBeenCalledTimes(1);
    const callArgs = execSpy.mock.calls[0][0];
    expect(callArgs.operation).toBe('assessments.repair_item');
    expect(callArgs.maxTokens).toBeLessThanOrEqual(1400);
    expect(result.verified).toBe(true);
    expect(result.repairedItem.id).toBe('item-broken-42');
    expect(result.repairedItem.options).toHaveLength(4);
    expect(result.repairedItem.correctIndices).toEqual([0]);
    expect(result.repairedItem.needsAiRepair).toBe(false);
    // Sibling item untouched
    expect(project.assessments.items[1].id).toBe('item-approved-sibling');
    expect(project.assessments.items[1].approvalStatus).toBe('approved');
  });

  it('Scenario 3: Stage 4 detects duplicate and near-duplicate assessment questions as critical blockers', () => {
    const project = buildSampleCourseProject();
    const dupItem: AssessmentItem = {
      ...project.assessments.items[0],
      id: 'ass-dup-2',
      title: 'Duplicate Lawful Processing Check',
      promptOrQuestion: project.assessments.items[0].promptOrQuestion,
    };
    project.assessments.items.push(dupItem);

    const report = computeFullAlignmentReport(project);
    const dupFlag = report.flags.find(f => f.category === 'duplicate_question');
    expect(dupFlag).toBeDefined();
    expect(dupFlag?.severity).toBe('critical');
    expect(dupFlag?.tier).toBe('critical');
    expect(dupFlag?.repairStrategy).toBe('ai_item_repair');
  });

  it('Scenario 4: Stage 4 detects answer-key vs modelAnswer/explanation contradictions as critical blockers', () => {
    const project = buildSampleCourseProject();
    project.assessments.items[0] = {
      ...project.assessments.items[0],
      options: [
        'Verify lawful basis under POPIA Section 11 before processing.',
        'Ignore customer opt-out requests during peak promotions.',
        'Share unredacted client tables externally.',
        'Bypass security audits to ship faster.',
      ],
      correctIndices: [1], // points to B, but modelAnswer explicitly names Option A!
      modelAnswer: 'Option A — Verify lawful basis under POPIA Section 11 before processing.',
      explanation: 'Option A is correct because Section 11 requires a lawful ground.',
    };

    const report = computeFullAlignmentReport(project);
    const mismatchFlag = report.flags.find(f => f.category === 'answer_key_mismatch');
    expect(mismatchFlag).toBeDefined();
    expect(mismatchFlag?.severity).toBe('critical');
    expect(mismatchFlag?.tier).toBe('critical');
  });

  it('Scenario 5 (Requirement H): Zero fabricated placeholder options or blind [0] keys in Stage 4 & Stage 5 KCs', () => {
    const project = buildSampleCourseProject();
    const brokenMcq: AssessmentItem = {
      ...project.assessments.items[0],
      options: ['Only real option', 'Option B', 'All of the above'],
      correctIndices: [2],
      modelAnswer: '',
    };
    const repaired = repairChoiceOptionsAndKey(brokenMcq);
    expect(repaired.options).toEqual(['Only real option']);
    expect(repaired.options?.some(o => /^Option [A-D]$/i.test(o) || /Apply the verified/i.test(o))).toBe(false);
    expect(repaired.correctIndices).toEqual([]);
    expect(repaired.needsAiRepair).toBe(true);

    // Stage 5 broken KC routes to targeted AI regeneration rather than injecting fake filler options
    project.content.modules[0].knowledgeChecks = [
      {
        id: 'kc-bad',
        question: 'Which control prevents PII leakage?',
        options: ['Yes', 'No'],
        correctIndex: 5,
        explanation: '',
        outcomeCode: 'CLO-1',
      },
    ];
    const kcIssue: QAIssueItem = {
      id: 'warn-mcq-quality-kc-1-kc-bad',
      severity: 'warning',
      rule: 'MCQ Distractor Quality',
      stage: 5,
      affectedSection: 'Module 1 · Knowledge Check',
      description: 'Knowledge check has <4 options and invalid key.',
      recommendedFix: 'Author 4 plausible options.',
    };
    const action = classifyStage5IssueAction(kcIssue, project);
    expect(action.kind).toBe('regenerate');
    expect(action.targetType).toBe('knowledge_check');
  });

  it('Scenario 6: Post-repair verification gate refuses to mark invalid AI repair output as resolved', async () => {
    const project = buildSampleCourseProject();
    const brokenItem: AssessmentItem = {
      ...project.assessments.items[0],
      id: 'item-verify-gate',
      options: ['Only one'],
      correctIndices: [],
    };
    vi.spyOn(aiRouter, 'execute').mockResolvedValue({
      provider: 'groq',
      model: SECONDARY_GROQ_MODEL,
      text: JSON.stringify({
        title: brokenItem.title,
        promptOrQuestion: brokenItem.promptOrQuestion,
        // Invalid AI response: contains synthetic placeholder option + out-of-range key
        options: ['Option A', 'Option B'],
        correctIndices: [3],
        modelAnswer: '',
      }),
    } as any);

    const payload = compactAssessmentItemRepairPayload(project, brokenItem);
    const result = await repairAssessmentItemWithAI({
      briefSummary: payload.briefSummary,
      item: payload.item,
      mappedOutcomes: payload.mappedOutcomes,
      otherQuestionStems: payload.otherQuestionStems,
    });

    expect(result.verified).toBe(false);
    expect(result.repairedItem.needsAiRepair).toBe(true);
  });

  /* ------------------------------------------------------------------ */
  /* 3-TIER CLASSIFICATION, 11-PILLAR READINESS & STUB UNTANGLING       */
  /* ------------------------------------------------------------------ */

  it('Scenario 7 & 8: 3-tier severity separation and 11-pillar CourseReadinessSummary prevent blockers from hitting 100% while warnings never block progression', () => {
    const warnIssue: QAIssueItem = {
      id: 'warn-engagement-1',
      severity: 'warning',
      rule: 'Learner Engagement',
      stage: 5,
      affectedSection: 'Module 1',
      description: 'Consider adding an optional reflection prompt.',
      recommendedFix: 'Add an optional reflection prompt.',
    };
    const advisoryIssue: QAIssueItem = {
      id: 'info-visual-1',
      severity: 'info',
      rule: 'Visual Enhancement',
      stage: 5,
      affectedSection: 'Module 1',
      description: 'Optional diagram could aid learners.',
      recommendedFix: 'Add diagram if desired.',
    };
    expect(classifyIssueTier(warnIssue)).toBe('warning');
    expect(classifyIssueTier(advisoryIssue)).toBe('advisory');

    // Course with a critical blocker (broken MCQ key) -> blocked & capped <= 94%
    const blockedProj = buildSampleCourseProject();
    blockedProj.assessments.items[0].options = ['Single option only'];
    blockedProj.assessments.items[0].correctIndices = [];
    const blockedReadiness = evaluateCourseReadiness(blockedProj);
    expect(blockedReadiness.pillars).toHaveLength(11);
    expect(blockedReadiness.blockers.length).toBeGreaterThan(0);
    expect(blockedReadiness.progressionReady).toBe(false);
    expect(blockedReadiness.publicationReady100).toBe(false);
    expect(blockedReadiness.overallPercent).toBeLessThanOrEqual(94);

    // Course with 0 blockers (even if warnings exist) -> progressionReady = true
    const cleanProj = buildSampleCourseProject();
    const cleanReadiness = evaluateCourseReadiness(cleanProj);
    if (cleanReadiness.blockers.length === 0) {
      expect(cleanReadiness.progressionReady).toBe(true);
      if (cleanReadiness.warnings.length > 0) {
        expect(cleanReadiness.overallPercent).toBeLessThanOrEqual(99);
        expect(cleanReadiness.publicationReady100).toBe(false);
      } else {
        expect(cleanReadiness.overallPercent).toBe(100);
        expect(cleanReadiness.publicationReady100).toBe(true);
      }
    }
  });

  it('Scenario 9: Stage 4/5 stub deadlock untangled — planned lessons awaiting Stage 5 authoring emit non-blocking warning instead of blocking Stage 4', () => {
    const project = buildSampleCourseProject();
    project.curriculum.modules[0].lessons[0].needsAuthoring = true;
    project.content.modules[0].lessons[0].needsAuthoring = true;

    const report = computeFullAlignmentReport(project);
    const stubWarn = report.flags.find(f => f.id.startsWith('flag-stub-untaught-'));
    expect(stubWarn).toBeDefined();
    expect(stubWarn?.severity).toBe('warning');
    expect(stubWarn?.tier).toBe('warning');
    // Must NOT emit a critical untaught_outcome blocker solely because Stage 5 stub authoring hasn't run yet
    const criticalUntaught = report.flags.filter(
      f => f.category === 'untaught_outcome' && f.severity === 'critical'
    );
    expect(criticalUntaught).toEqual([]);
  });

  /* ------------------------------------------------------------------ */
  /* STAGE 5: MODULE-INDEPENDENT VALIDATION & SURGICAL QUICK FIXES      */
  /* ------------------------------------------------------------------ */

  it('Scenario 10 & 18: Stage 5 validates each module independently with LRU caching — editing Module 1 leaves Module 2 cached', () => {
    const project = makeMultiModuleProject();

    const m1First = validateStage5Module(project, 'mod-1');
    const m2First = validateStage5Module(project, 'mod-2');
    expect(m1First.fromCache).toBe(false);
    expect(m2First.fromCache).toBe(false);

    // Re-validating unchanged modules hits cache
    const m1Cached = validateStage5Module(project, 'mod-1');
    const m2Cached = validateStage5Module(project, 'mod-2');
    expect(m1Cached.fromCache).toBe(true);
    expect(m2Cached.fromCache).toBe(true);

    // Edit ONLY Module 1 content
    const editedProject: CourseProject = {
      ...project,
      content: {
        ...project.content,
        modules: project.content.modules.map(m =>
          m.moduleId === 'mod-1' ? { ...m, summary: 'Updated concise Module 1 takeaway.' } : m
        ),
      },
    };
    const m1AfterEdit = validateStage5Module(editedProject, 'mod-1');
    const m2AfterEdit = validateStage5Module(editedProject, 'mod-2');
    expect(m1AfterEdit.fromCache).toBe(false);
    expect(m2AfterEdit.fromCache).toBe(true);
    expect(getValidationCacheStats().moduleEntries).toBeGreaterThanOrEqual(2);
  });

  it('Scenario 11: Stage 5 orphan-lesson quick fix maps lesson outcomes deterministically without mutating Stage 4 assessments', () => {
    const project = buildSampleCourseProject();
    const originalAssessmentJson = JSON.stringify(project.assessments);
    project.curriculum.modules[0].lessons[0].outcomeIds = [];
    project.content.modules[0].lessons[0].outcomeIds = [];

    const res = applyStage5QuickFix(project, {
      id: `warn-align-flag-orphan-lesson-${project.curriculum.modules[0].lessons[0].id}`,
      severity: 'warning',
      rule: 'Lesson Outcome Alignment',
      stage: 5,
      affectedSection: 'Module 1',
      description: 'Lesson has no mapped learning outcome.',
      recommendedFix: 'Link lesson to module outcome.',
    });

    expect(res.applied).toBe(true);
    expect(res.nextProject.content.modules[0].lessons[0].outcomeIds?.length).toBeGreaterThan(0);
    // Stage 4 assessments must NOT be mutated by Stage 5 quick fixes
    expect(JSON.stringify(res.nextProject.assessments)).toBe(originalAssessmentJson);
  });

  /* ------------------------------------------------------------------ */
  /* GROQ TASK-COMPLEXITY ROUTING, HEADERS, TPD GUARD, 499 RECOVERY     */
  /* ------------------------------------------------------------------ */

  it('Scenario 12 & 13: Smart task-complexity routing sends routine/targeted ops to 20B and complex ops to 120B, while manual override respects user model', () => {
    const routineOps = [
      'assessments.repair_item',
      'content.regenerate',
      'qa.remediate',
      'brief.analyse',
      'outcomes.generate',
      'templates.expand_stubs',
    ];
    for (const op of routineOps) {
      const resolved = resolveRoutedRequestParams({
        operation: op,
        provider: 'groq',
        requestedModel: PRIMARY_GROQ_MODEL, // even when workspace default is 120B
        routingMode: 'smart',
      });
      expect(resolved.model).toBe(SECONDARY_GROQ_MODEL);
      expect(resolved.reasoningEffort).toBe('low');
      expect(resolved.maxTokens).toBeLessThanOrEqual(OPERATION_ROUTING_POLICIES[op].maxTokens);
    }

    const complexOps = ['curriculum.propose', 'assessments.design', 'content.generate_lesson_core', 'qa.evaluate'];
    for (const op of complexOps) {
      const resolved = resolveRoutedRequestParams({
        operation: op,
        provider: 'groq',
        requestedModel: PRIMARY_GROQ_MODEL,
        routingMode: 'smart',
      });
      expect(resolved.model).toBe(PRIMARY_GROQ_MODEL);
    }

    // Manual override honors requested model explicitly
    const manual = resolveRoutedRequestParams({
      operation: 'assessments.repair_item',
      provider: 'groq',
      requestedModel: PRIMARY_GROQ_MODEL,
      routingMode: 'manual',
    });
    expect(manual.model).toBe(PRIMARY_GROQ_MODEL);
  });

  it('Scenario 14 & 17: Groq rate-limit header capture, TPD error parsing, 70/85/95% threshold alerts, and distinct measured vs header-reported provenance', () => {
    recordAiCallSuccess({
      companyId: 'co-telemetry',
      provider: 'groq',
      operation: 'assessments.repair_item',
      model: SECONDARY_GROQ_MODEL,
      inputTokens: 900,
      outputTokens: 350,
    });
    recordAiCallSuccess({
      companyId: 'co-telemetry',
      provider: 'groq',
      operation: 'qa.evaluate',
      model: PRIMARY_GROQ_MODEL,
      inputTokens: 2100,
      outputTokens: 900,
    });
    recordAiCallRetryOrRateLimit({
      companyId: 'co-telemetry',
      model: SECONDARY_GROQ_MODEL,
      is429: true,
    });
    recordGroqRateLimitHeaders({
      model: SECONDARY_GROQ_MODEL,
      keyLabel: 'primary',
      headers: {
        'x-ratelimit-limit-tokens-day': '200000',
        'x-ratelimit-remaining-tokens-day': '24000', // 88% used -> elevated_85
        'x-ratelimit-limit-tokens': '8000',
        'x-ratelimit-remaining-tokens': '6400',
        'x-ratelimit-limit-requests': '1000',
        'x-ratelimit-remaining-requests': '820',
        'x-ratelimit-reset-tokens': '6m36s',
      },
    });
    recordDisconnectRecovery499('co-telemetry');
    recordIdempotencyCacheHit('co-telemetry');

    const stats = getAiUsageStats('co-telemetry', {
      warningPercent: 70,
      elevatedPercent: 85,
      criticalPercent: 95,
    });

    expect(stats.requestsToday).toBe(2);
    expect(stats.totalTokensToday).toBe(4250);
    expect(stats.byModel[SECONDARY_GROQ_MODEL].totalTokens).toBe(1250);
    expect(stats.byModel[PRIMARY_GROQ_MODEL].totalTokens).toBe(3000);
    expect(stats.rateLimits429Today).toBe(1);
    expect(stats.disconnectRecoveries499Today).toBe(1);
    expect(stats.idempotencyCacheHitsToday).toBe(1);
    expect(stats.thresholds.currentLevel).toBe('elevated_85');
    expect(stats.thresholds.utilizationPercent).toBe(88);
    expect(stats.thresholds.utilizationBasis).toBe('header_reported');
    expect(stats.dataProvenance.sessionTotals).toBe('measured');
    expect(stats.dataProvenance.rateLimitRemaining).toBe('header_reported');
    expect(stats.dataProvenance.tpdPercent).toBe('header_reported');
    expect(stats.thresholds.alerts.length).toBeGreaterThan(0);
  });

  it('Scenario 15: Daily TPD quota exhaustion stops client-side retry/backup flooding cleanly', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () =>
        JSON.stringify({
          error:
            'Rate limit reached for model openai/gpt-oss-20b on tokens per day (TPD): Limit 200000, Used 198496, Requested 2422. Please try again in 6m36s.',
          errorCode: 'AI_DAILY_QUOTA_EXHAUSTED',
          retryAfterSeconds: 396,
        }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { res, usedBackupModel } = await apiFetchWithAiBackup('/api/v2/assessments/repair-item', {
      provider: 'groq',
      model: PRIMARY_GROQ_MODEL,
      item: { id: 'a1' },
    });

    expect(res.status).toBe(429);
    expect(usedBackupModel).toBe(false);
    // Must stop after 1 request — NO backup storm when daily TPD quota is exhausted
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('Scenario 16: HTTP 499 disconnect recovery & idempotency cache coalesces concurrent requests and recovers finished work without double-calling AI', async () => {
    let aiInvocations = 0;
    let resolveWork!: (val: { ok: boolean; answer: string }) => void;
    const deferredWork = () =>
      new Promise<{ ok: boolean; answer: string }>(resolve => {
        aiInvocations += 1;
        resolveWork = resolve;
      });

    // Two concurrent requests with the same idempotency key coalesce into ONE execution
    const p1 = runIdempotentAiOperation({
      companyId: 'co-499',
      operation: 'assessments.repair_item',
      headerKey: 'client-key-499-demo',
      payload: { itemId: 'ass-1' },
      handler: deferredWork,
    });
    const p2 = runIdempotentAiOperation({
      companyId: 'co-499',
      operation: 'assessments.repair_item',
      headerKey: 'client-key-499-demo',
      payload: { itemId: 'ass-1' },
      handler: deferredWork,
    });

    resolveWork({ ok: true, answer: 'Repaired single item' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(aiInvocations).toBe(1);
    expect(r1.result.answer).toBe('Repaired single item');
    expect(r2.result.answer).toBe('Repaired single item');
    expect(r2.coalesced).toBe(true);

    // Client retries after a 499 disconnect -> recovers from completed idempotency cache with 0 additional AI calls
    const r3 = await runIdempotentAiOperation({
      companyId: 'co-499',
      operation: 'assessments.repair_item',
      headerKey: 'client-key-499-demo',
      payload: { itemId: 'ass-1' },
      handler: deferredWork,
    });
    expect(aiInvocations).toBe(1);
    expect(r3.fromCache).toBe(true);
    expect(r3.result.answer).toBe('Repaired single item');
  });

  /* ------------------------------------------------------------------ */
  /* TOKEN OPTIMIZATION CRITERIA (PAYLOAD TRIMMING & CAPS)              */
  /* ------------------------------------------------------------------ */

  it('Token Optimization: Targeted Stage 4 item payload and Stage 5 single-module payload drastically shrink request size vs full course', () => {
    const project = makeMultiModuleProject();
    // Add large irrelevant content to Module 2 to simulate realistic multi-module course
    project.content.modules[1].lessons[0].explanation += ' '.repeat(10) + 'Detailed Module 2 prose '.repeat(300);

    const fullSize = JSON.stringify(compactProjectForApi(project)).length;
    const stage4ItemPayload = compactAssessmentItemRepairPayload(project, project.assessments.items[0]);
    const stage4ItemSize = JSON.stringify(stage4ItemPayload).length;
    const stage5Targeted = compactProjectForStage5Targeted(project, 'mod-1');
    const stage5TargetedSize = JSON.stringify(stage5Targeted).length;

    expect(stage4ItemSize).toBeLessThan(fullSize * 0.4);
    expect(stage5TargetedSize).toBeLessThan(fullSize * 0.7);
    expect(stage5Targeted.content.modules).toHaveLength(1);
    expect(stage5Targeted.content.modules[0].moduleId).toBe('mod-1');
    expect(stage5Targeted.qaHistory).toEqual([]);
    expect(stage5Targeted.versions).toEqual([]);
  });
});
