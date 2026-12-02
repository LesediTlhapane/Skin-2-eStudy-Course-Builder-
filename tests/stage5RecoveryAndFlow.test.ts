import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import { aiUsageContextStorage } from '../src/server/supabaseAdmin.js';
import { normalizeProjectSchema } from '../src/hooks/useV2Store.js';
import {
  analyzeStage5Completion,
  createManualLessonDraft,
  findMissingPlannedLessons,
  relinkOrphanedContentModules,
} from '../src/utils/stage5Helpers.js';
import {
  buildSampleCourseProject,
  COMPANY_A_ID,
  createInMemoryTenantEnv,
} from './helpers/testFixtures.js';

describe('Stage 5 Recovery, Schema Normalization & Selective Regeneration Bounds', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('analyzeStage5Completion detects complete, partial, missing, and orphaned modules accurately', () => {
    const project = buildSampleCourseProject();
    const m1 = project.curriculum.modules[0];
    const m2 = {
      ...m1,
      id: 'mod-2',
      order: 2,
      title: 'Incident Escalation & Recovery',
      lessons: [
        { id: 'les-2-1', title: 'Triage Protocol', durationMinutes: 30, purpose: 'First triage', keyTerms: ['Triage'] },
        { id: 'les-2-2', title: 'Post-Incident Review', durationMinutes: 30, purpose: 'RCA', keyTerms: ['RCA'] },
      ],
    };
    const m3 = {
      ...m1,
      id: 'mod-3',
      order: 3,
      title: 'Governance & Audit Readiness',
      lessons: [
        { id: 'les-3-1', title: 'Audit Evidence', durationMinutes: 25, purpose: 'Logs', keyTerms: ['Evidence'] },
      ],
    };

    const plannedModules = [m1, m2, m3];

    // Simulate: M1 complete, M2 missing, M3 missing, plus an orphaned module matching M2 by order/title
    const orphanM2 = {
      ...project.content.modules[0],
      id: 'cmod-orphan-2',
      moduleId: 'old-mod-2-id',
      moduleNumber: 2,
      title: 'Incident Escalation & Recovery',
      lessons: [
        {
          ...project.content.modules[0].lessons[0],
          id: 'c-les-orphan-1',
          lessonPlanId: 'old-les-2-1',
          title: 'Triage Protocol',
        },
      ],
    };

    const report = analyzeStage5Completion(plannedModules, [
      project.content.modules[0],
      orphanM2,
    ]);

    expect(report.completeCount).toBe(1);
    expect(report.remainingCount).toBe(2);
    expect(report.allComplete).toBe(false);
    expect(report.orphanedModules).toHaveLength(1);
    expect(report.orphanedModules[0].moduleId).toBe('old-mod-2-id');
    expect(report.relinkableCount).toBe(1);
    expect(report.incompleteLabels).toEqual([
      'M2: Incident Escalation & Recovery (not generated)',
      'M3: Governance & Audit Readiness (not generated)',
    ]);

    // Also verify partial detection when generated module matches ID but lacks lessons
    const partialReport = analyzeStage5Completion(
      [m2],
      [{ ...orphanM2, moduleId: 'mod-2' }]
    );
    expect(partialReport.allComplete).toBe(false);
    expect(partialReport.moduleStatuses[0].status).toBe('partial');
    expect(partialReport.incompleteLabels).toEqual([
      'M2: Incident Escalation & Recovery (1/2 lessons)',
    ]);
  });

  it('relinkOrphanedContentModules re-binds orphaned moduleIds and lessonPlanIds so Stage 5 unlocks', () => {
    const base = buildSampleCourseProject();
    // Simulate Stage 2 regenerating module IDs while Stage 5 still holds old moduleId/lessonPlanId
    const staleContentMod = {
      ...base.content.modules[0],
      moduleId: 'stale-mod-1',
      moduleNumber: 1,
      title: base.curriculum.modules[0].title,
      lessons: base.content.modules[0].lessons.map(l => ({
        ...l,
        lessonPlanId: 'stale-lesson-plan-1',
      })),
    };

    const brokenProject = {
      ...base,
      content: {
        ...base.content,
        modules: [staleContentMod],
      },
    };

    expect(analyzeStage5Completion(brokenProject.curriculum.modules, brokenProject.content.modules).allComplete).toBe(
      false
    );

    const recovered = relinkOrphanedContentModules(brokenProject, { dropUnmatched: true });
    const afterReport = analyzeStage5Completion(
      recovered.curriculum.modules,
      recovered.content.modules
    );

    expect(afterReport.allComplete).toBe(true);
    expect(afterReport.orphanedModules).toHaveLength(0);
    expect(recovered.content.modules[0].moduleId).toBe(base.curriculum.modules[0].id);
    expect(recovered.content.modules[0].lessons[0].lessonPlanId).toBe(
      base.curriculum.modules[0].lessons[0].id
    );
  });

  it('findMissingPlannedLessons and createManualLessonDraft fill partial modules without AI', () => {
    const project = buildSampleCourseProject();
    const modPlan = {
      ...project.curriculum.modules[0],
      lessons: [
        project.curriculum.modules[0].lessons[0],
        {
          id: 'les-2',
          title: 'Escalation Matrix',
          durationMinutes: 40,
          purpose: 'Define severity tiers and response SLAs.',
          keyTerms: ['SLA', 'Severity'],
        },
      ],
    };

    const existingMod = project.content.modules[0]; // only has lesson 1
    const missing = findMissingPlannedLessons(modPlan, existingMod);
    expect(missing).toHaveLength(1);
    expect(missing[0].id).toBe('les-2');

    const draft = createManualLessonDraft(modPlan, missing[0], 1, ['mlo-1']);
    expect(draft.lessonPlanId).toBe('les-2');
    expect(draft.title).toBe('Escalation Matrix');
    expect(draft.durationMinutes).toBe(40);
    expect(draft.editStatus).toBe('human_edited');
    expect(draft.keyTerminology).toEqual([
      { term: 'SLA', definition: '' },
      { term: 'Severity', definition: '' },
    ]);

    const completedMod = {
      ...existingMod,
      lessons: [...existingMod.lessons, draft],
    };
    const report = analyzeStage5Completion([modPlan], [completedMod]);
    expect(report.allComplete).toBe(true);
  });

  it('normalizeProjectSchema safely populates missing nested arrays in curriculum and content modules', () => {
    const base = buildSampleCourseProject();
    const partialRaw: any = {
      ...base,
      curriculum: {
        ...base.curriculum,
        modules: [
          {
            id: 'm1',
            order: 1,
            title: 'Legacy Module',
            purpose: 'Verify defaults',
            // omitted objectives, competencies, topics, lessons
          },
        ],
      },
      content: {
        ...base.content,
        modules: [
          {
            id: 'cm1',
            moduleId: 'm1',
            moduleNumber: 1,
            title: 'Legacy Module',
            introduction: 'Intro',
            summary: 'Summary',
            editStatus: 'ai_draft',
            // omitted learningObjectives, furtherLearningResources, scenarios
            lessons: [
              {
                id: 'l1',
                title: 'Lesson 1',
                durationMinutes: 25,
                explanation: 'Body',
                practicalApplication: '',
                guidedActivity: '',
                editStatus: 'ai_draft',
                // omitted keyTerminology, workedExamples, sourceClaims
              },
            ],
            workplaceCaseStudies: [
              {
                id: 'cs1',
                title: 'Case',
                background: 'Context',
                facilitatorNotes: 'Notes',
                // omitted analysisQuestions
              },
            ],
            knowledgeChecks: [
              {
                id: 'kc1',
                question: 'Q1?',
                correctIndex: 0,
                explanation: 'Because',
                outcomeCode: 'MLO-1',
                // omitted options
              },
            ],
          },
        ],
      },
    };

    const normalized = normalizeProjectSchema(partialRaw);

    expect(normalized.curriculum.modules[0].objectives).toEqual([]);
    expect(normalized.curriculum.modules[0].competencies).toEqual([]);
    expect(normalized.curriculum.modules[0].topics).toEqual([]);
    expect(normalized.curriculum.modules[0].lessons).toEqual([]);

    const mod = normalized.content.modules[0];
    expect(mod.learningObjectives).toEqual([]);
    expect(mod.furtherLearningResources).toEqual([]);
    expect(mod.scenarios).toEqual([]);
    expect(mod.lessons[0].keyTerminology).toEqual([]);
    expect(mod.lessons[0].workedExamples).toEqual([]);
    expect(mod.lessons[0].sourceClaims).toEqual([]);
    expect(mod.lessons[0].outcomeIds).toBeUndefined();
    expect(mod.workplaceCaseStudies[0].analysisQuestions).toEqual([]);
    expect(mod.knowledgeChecks[0].options).toEqual([]);
  });

  it('POST /api/v2/content/regenerate enforces bounded maxTokens and supports useBackupModel failover', async () => {
    const env = createInMemoryTenantEnv();
    const app = express();
    app.use(express.json({ limit: '4mb' }));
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

    const project = buildSampleCourseProject();
    const capturedCalls: Array<{ maxTokens?: number; timeoutMs?: number; preferBackupModel?: boolean }> = [];

    vi.spyOn(aiRouter, 'execute').mockImplementation(async (params: any) => {
      const usageCtx = aiUsageContextStorage.getStore();
      capturedCalls.push({
        maxTokens: params.maxTokens,
        timeoutMs: params.timeoutMs,
        preferBackupModel: usageCtx?.preferBackupModel,
      });
      return {
        text: JSON.stringify({
          id: project.content.modules[0].lessons[0].id,
          title: 'Refined Lesson Title',
          durationMinutes: 35,
          explanation: 'Detailed technical explanation with verifiable workplace practice steps.',
          keyTerminology: [{ term: 'SLA', definition: 'Service Level Agreement' }],
          workedExamples: ['Worked Example 1: Apply operational standard step by step.'],
          practicalApplication: 'Apply checklist on shift.',
          guidedActivity: 'Complete peer audit.',
          sourceClaims: [],
        }),
        provider: 'groq',
        model: usageCtx?.preferBackupModel ? 'openai/gpt-oss-20b' : 'llama-3.3-70b-versatile',
      } as any;
    });

    // 1) Direct lesson regeneration — verifies maxTokens <= 2400
    const resLesson = await request(app)
      .post('/api/v2/content/regenerate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project,
        targetType: 'lesson',
        moduleId: project.curriculum.modules[0].id,
        targetId: project.content.modules[0].lessons[0].id,
        instruction: 'Improve clarity',
        provider: 'groq',
      });

    expect(resLesson.body.error).toBeUndefined();
    expect(resLesson.status).toBe(200);
    expect(resLesson.body.success).toBe(true);
    expect(resLesson.body.updatedItem.title).toBe('Refined Lesson Title');
    expect(capturedCalls[0].maxTokens).toBeLessThanOrEqual(2400);
    expect(capturedCalls[0].timeoutMs).toBeLessThanOrEqual(32000);
    expect(capturedCalls[0].preferBackupModel).toBe(false);

    // 2) Scenario regeneration with backup model failover — verifies maxTokens <= 1200 & preferBackupModel: true
    vi.mocked(aiRouter.execute).mockImplementationOnce(async (params: any) => {
      const usageCtx = aiUsageContextStorage.getStore();
      capturedCalls.push({
        maxTokens: params.maxTokens,
        timeoutMs: params.timeoutMs,
        preferBackupModel: usageCtx?.preferBackupModel,
      });
      return {
        text: JSON.stringify({
          id: project.content.modules[0].scenarios[0].id,
          title: 'Refined Scenario',
          contextType: 'Workplace',
          situation: 'Operator detects sensor drift.',
          challenge: 'Production deadline conflicts with calibration hold.',
          decisionPrompt: 'What step should be taken next?',
          modelDebrief: 'Enforce calibration hold and log escalation.',
          keyTakeaway: 'Compliance overrides throughput pressure.',
        }),
        provider: 'groq',
        model: 'openai/gpt-oss-20b',
      } as any;
    });

    const resScenarioBackup = await request(app)
      .post('/api/v2/content/regenerate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project,
        targetType: 'scenario',
        moduleId: project.curriculum.modules[0].id,
        targetId: project.content.modules[0].scenarios[0].id,
        instruction: 'Sharpen decision prompt',
        provider: 'groq',
        useBackupModel: true,
      });

    expect(resScenarioBackup.status).toBe(200);
    expect(resScenarioBackup.body.success).toBe(true);
    expect(resScenarioBackup.body.updatedItem.title).toBe('Refined Scenario');
    expect(capturedCalls[1].maxTokens).toBeLessThanOrEqual(1200);
    expect(capturedCalls[1].preferBackupModel).toBe(true);
  });
});
