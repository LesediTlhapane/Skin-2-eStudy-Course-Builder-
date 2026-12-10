import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import { regenerateComponentWithAI } from '../src/server/ai/stageTasks.js';
import {
  applyRegeneratedStage5ItemToProject,
  applyStage5QuickFix,
  classifyStage5IssueAction,
  getRemainingBlockersForStage5Target,
} from '../src/utils/stage5QuickFixes.js';
import { runStructuralAndConsistencyAudit } from '../src/utils/courseValidation.js';
import {
  buildSampleCourseProject,
  COMPANY_A_ID,
  createInMemoryTenantEnv,
} from './helpers/testFixtures.js';

function makeLongUniqueExplanation(seed: string, targetWords = 410): string {
  const sections = [
    `### Why This Matters\nIn South African workplace operations, ${seed} governs how frontline practitioners evaluate risk, verify evidence, and document operational decisions before sign-off. Without disciplined diagnostic thresholds, teams overlook subtle compliance defects and propagate avoidable errors into production workflows.`,
    `### Core Framework & Mechanics\nEffective delivery combines structured root-cause analysis with documented verification gates. Practitioners inspect incoming inputs, cross-check regulatory obligations against approved internal procedures, classify residual risk severity, and assign clear accountability for remediation before advancing to the next milestone.`,
    `### Step-by-Step Protocol\nFirst, assemble the authoritative records and verify timestamps, ownership, and scope boundaries. Second, isolate every variance against baseline standards and test whether corrective controls address the underlying cause rather than surface symptoms. Third, record the rationale, capture reviewer sign-off, and archive audit evidence cleanly.`,
    `### What Fails in Practice\nTeams frequently rush directly to drafting outputs without confirming source integrity, copy boilerplate templates across unrelated units, or omit escalation checkpoints when deadlines tighten. Building mandatory peer checks and explicit refusal criteria prevents recurring defects.`,
  ];
  const base = sections.join('\n\n');
  const words = base.split(/\s+/).filter(Boolean);
  let idx = 1;
  const extras: string[] = [];
  while (words.length + extras.join(' ').split(/\s+/).filter(Boolean).length < targetWords) {
    extras.push(
      `Checkpoint ${idx} requires verifying operational control ${idx} for ${seed} by comparing primary records, documenting decision trade-offs, confirming stakeholder ownership, and recording measurable acceptance evidence before progressing.`
    );
    idx++;
  }
  return `${base}\n\n${extras.join(' ')}`;
}

describe('Critical Blocker Regeneration & Clearing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('retries short lesson regeneration when ensureBlockerClearance is true and clears needsAuthoring across content and curriculum', async () => {
    const project = buildSampleCourseProject();
    const mod = project.content.modules[0];
    const lesson = mod.lessons[0];
    lesson.explanation = 'Short unauthored stub lesson body.';
    lesson.needsAuthoring = true;
    lesson.needsAuthoringReason = 'Imported stub';
    lesson.keyTerminology = [
      { term: 'Zero Trust', definition: 'Placeholder', needsAuthoring: true },
    ];
    project.curriculum.modules[0].lessons[0].needsAuthoring = true;
    project.curriculum.modules[0].lessons[0].needsAuthoringReason = 'Imported stub';

    const beforeBlockers = getRemainingBlockersForStage5Target(project, {
      targetType: 'lesson',
      moduleId: mod.moduleId,
      targetId: lesson.id,
    });
    expect(beforeBlockers.some(b => b.id.startsWith('blk-short-lesson-'))).toBe(true);
    expect(beforeBlockers.some(b => b.id.startsWith('blk-generic-term-'))).toBe(true);

    let callCount = 0;
    const prompts: string[] = [];
    vi.spyOn(aiRouter, 'execute').mockImplementation(async (params: any) => {
      callCount++;
      prompts.push(String(params.prompt || ''));
      if (callCount === 1) {
        // Attempt 1 returns too-short explanation (< 350 words)
        return {
          text: JSON.stringify({
            id: lesson.id,
            title: lesson.title,
            durationMinutes: 35,
            explanation: 'Still far too short explanation under 350 words.',
            keyTerminology: [
              {
                term: 'Zero Trust Architecture',
                definition:
                  'Security model requiring continuous verification of every user, device, and request regardless of network location.',
              },
            ],
            workedExamples: [
              'Worked Example 1: Evaluating an inbound contractor VPN request by validating device posture, least-privilege role scope, and time-bound approval tokens.',
              'Worked Example 2: Comparing an unverified flat-network credential grant against segmented micro-perimeter enforcement during incident containment.',
            ],
            practicalApplication:
              'Within 48 hours, audit one production access workflow in your department and map three explicit verification gates.',
            guidedActivity:
              'Complete the 15-minute access-control review worksheet and verify your deliverable against the four-point peer self-check rubric.',
            sourceClaims: [],
          }),
          provider: 'gemini',
          model: 'gemini-2.5-flash',
        } as any;
      }

      // Attempt 2 expands explanation >= 350 words and includes one stray short glossary term that should be cleaned
      return {
        text: JSON.stringify({
          id: lesson.id,
          title: lesson.title,
          durationMinutes: 35,
          explanation: makeLongUniqueExplanation('zero trust identity governance', 420),
          keyTerminology: [
            {
              term: 'Zero Trust Architecture',
              definition:
                'Security model requiring continuous verification of every user, device, and request regardless of network location.',
            },
            {
              term: 'MFA',
              definition: 'Short',
            },
          ],
          workedExamples: [
            'Worked Example 1: Auditing an external vendor remote access session by checking MFA token freshness, device compliance attestation, and scoped session duration before approval.',
            'Worked Example 2: Contrasting a legacy perimeter firewall exception with an identity-aware proxy rule that revokes access immediately upon anomalous privilege escalation.',
          ],
          practicalApplication:
            'Over the next two working days, inspect one privileged workflow in your team and document three concrete identity verification checkpoints.',
          guidedActivity:
            'Draft a one-page privilege review memo for your supervisor and validate your deliverable using the peer review checklist.',
          sourceClaims: [],
        }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
      } as any;
    });

    const result = await regenerateComponentWithAI({
      project,
      targetType: 'lesson',
      moduleId: mod.moduleId,
      targetId: lesson.id,
      instruction: 'Clear short lesson and generic term blockers',
      ensureBlockerClearance: true,
    });

    expect(callCount).toBe(2);
    expect(prompts[0]).toContain('CRITICAL BLOCKERS CURRENTLY FAILING ON THIS ITEM');
    expect(prompts[1]).toContain('PREVIOUS REGENERATION STILL FAILED CRITICAL BLOCKER VALIDATION');
    expect(result.clearedBlockers).toBe(true);
    expect(result.remainingItemBlockers).toEqual([]);

    const nextProject = applyRegeneratedStage5ItemToProject(project, {
      targetType: 'lesson',
      moduleId: mod.moduleId,
      targetId: lesson.id,
      updatedItem: result.updatedItem,
    });

    const updatedLesson = nextProject.content.modules[0].lessons[0];
    expect(updatedLesson.needsAuthoring).toBe(false);
    expect(updatedLesson.needsAuthoringReason).toBeUndefined();
    expect(updatedLesson.keyTerminology.every(k => k.needsAuthoring === false)).toBe(true);
    expect(updatedLesson.keyTerminology.some(k => k.term === 'MFA')).toBe(false);
    expect(nextProject.curriculum.modules[0].lessons[0].needsAuthoring).toBe(false);

    const afterBlockers = getRemainingBlockersForStage5Target(nextProject, {
      targetType: 'lesson',
      moduleId: mod.moduleId,
      targetId: lesson.id,
    });
    expect(afterBlockers).toEqual([]);
  });

  it('coerces scenario aliases and clears blk-incomplete-scenario and blk-incomplete-case-study', async () => {
    const project = buildSampleCourseProject();
    const mod = project.content.modules[0];
    const sc = mod.scenarios[0];
    sc.situation = 'Short';
    sc.decisionPrompt = 'Act?';
    sc.modelDebrief = 'Short';
    sc.commonMistakes = [];
    sc.needsAuthoring = true;
    sc.needsAuthoringReason = 'Incomplete stub';

    if (!mod.workplaceCaseStudies || mod.workplaceCaseStudies.length === 0) {
      mod.workplaceCaseStudies = [
        {
          id: 'cs-1-1',
          title: 'Johannesburg Logistics Access Control Failure',
          background: 'Too short background.',
          analysisQuestions: [],
          facilitatorNotes: '',
          needsAuthoring: true,
          needsAuthoringReason: 'Incomplete stub',
        },
      ];
    }
    const cs = mod.workplaceCaseStudies[0];
    cs.background = 'Too short background.';
    cs.needsAuthoring = true;
    cs.needsAuthoringReason = 'Incomplete stub';

    expect(
      getRemainingBlockersForStage5Target(project, {
        targetType: 'scenario',
        moduleId: mod.moduleId,
        targetId: sc.id,
      }).some(b => b.id.startsWith('blk-incomplete-scenario-'))
    ).toBe(true);

    vi.spyOn(aiRouter, 'execute')
      .mockResolvedValueOnce({
        text: JSON.stringify({
          id: sc.id,
          title: sc.title,
          contextType: 'Workplace',
          situation:
            'During a Friday evening deployment window, a junior analyst discovers an unencrypted customer export sitting in a shared cloud bucket with public read access enabled.',
          challenge: 'Marketing insists the file remain accessible until Monday morning for a campaign import.',
          decisionPrompt:
            'Which containment, escalation, and documentation sequence should the analyst execute immediately?',
          modelDebrief:
            'Immediately revoke public read access, preserve access logs for incident triage, notify the Information Officer under POPIA breach protocols, and provide a secure encrypted transfer channel.',
          pitfalls: [
            'Leaving public access open over the weekend to avoid delaying marketing work.',
            'Deleting the bucket without preserving audit logs needed for breach assessment.',
          ],
          keyTakeaway: 'Containment and evidence preservation always precede commercial convenience.',
        }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
      } as any)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          id: cs.id,
          title: cs.title,
          context:
            'A Johannesburg logistics operator processing 18,000 daily parcel dispatches migrated its warehouse scanning workflow to cloud tablets without updating access revocation procedures for seasonal contractors, leading to unauthorized dashboard exports during peak retail season.',
          analysisQuestions: [
            'Which identity lifecycle controls failed during seasonal onboarding and offboarding?',
            'How should the operations manager sequence containment and POPIA notification?',
          ],
          facilitatorNotes:
            'Guide learners to map automated account expiry, least-privilege API tokens, and documented incident escalation timelines.',
        }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
      } as any);

    const scResult = await regenerateComponentWithAI({
      project,
      targetType: 'scenario',
      moduleId: mod.moduleId,
      targetId: sc.id,
      ensureBlockerClearance: true,
    });
    expect(scResult.clearedBlockers).toBe(true);

    const afterScProject = applyRegeneratedStage5ItemToProject(project, {
      targetType: 'scenario',
      moduleId: mod.moduleId,
      targetId: sc.id,
      updatedItem: scResult.updatedItem,
    });
    expect(
      getRemainingBlockersForStage5Target(afterScProject, {
        targetType: 'scenario',
        moduleId: mod.moduleId,
        targetId: sc.id,
      })
    ).toEqual([]);

    const csResult = await regenerateComponentWithAI({
      project: afterScProject,
      targetType: 'case_study',
      moduleId: mod.moduleId,
      targetId: cs.id,
      ensureBlockerClearance: true,
    });
    expect(csResult.clearedBlockers).toBe(true);

    const afterCsProject = applyRegeneratedStage5ItemToProject(afterScProject, {
      targetType: 'case_study',
      moduleId: mod.moduleId,
      targetId: cs.id,
      updatedItem: csResult.updatedItem,
    });
    expect(
      getRemainingBlockersForStage5Target(afterCsProject, {
        targetType: 'case_study',
        moduleId: mod.moduleId,
        targetId: cs.id,
      })
    ).toEqual([]);
  });

  it('bypasses stale idempotency cache when forceRegenerate is true on POST /api/v2/content/regenerate', async () => {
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
    const mod = project.content.modules[0];
    if (!mod.workplaceCaseStudies || mod.workplaceCaseStudies.length === 0) {
      mod.workplaceCaseStudies = [
        {
          id: 'cs-1-1',
          title: 'Regional Clinic Consent Audit',
          background: 'Short draft.',
          analysisQuestions: [],
          facilitatorNotes: '',
          needsAuthoring: true,
        },
      ];
    }
    const cs = mod.workplaceCaseStudies[0];
    let execCount = 0;

    vi.spyOn(aiRouter, 'execute').mockImplementation(async () => {
      execCount++;
      return {
        text: JSON.stringify({
          id: cs.id,
          title: `Case Study Pass ${execCount}`,
          background:
            'A South African regional clinic digitized patient intake forms across four branches and discovered recurring consent mismatches requiring structured verification checkpoints, staff retraining, and documented audit trails.',
          analysisQuestions: ['What root cause created the intake consent mismatch?'],
          facilitatorNotes: 'Emphasize POPIA consent verification before processing.',
        }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
      } as any;
    });

    const payload = {
      project,
      targetType: 'case_study',
      moduleId: mod.moduleId,
      targetId: cs.id,
      instruction: 'Expand case study',
      forceRegenerate: true,
      ensureBlockerClearance: true,
    };

    const res1 = await request(app)
      .post('/api/v2/content/regenerate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send(payload);
    const res2 = await request(app)
      .post('/api/v2/content/regenerate')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send(payload);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(execCount).toBe(2);
    expect(res1.body.updatedItem.title).toBe('Case Study Pass 1');
    expect(res2.body.updatedItem.title).toBe('Case Study Pass 2');
  });

  it('classifies and deterministically clears Stage 5 NQF contradiction, accreditation contradiction, and regulated unsupported claim blockers', () => {
    const project = buildSampleCourseProject();
    project.brief.saCompliance = {
      ...project.brief.saCompliance,
      enabled: true,
      nqfLevel: 'NQF Level 5',
      saqaRelevant: false,
      qctoRelevant: false,
      setaName: '',
      popiaRelevant: true,
    };
    project.content.modules[0].lessons[0].explanation =
      `${makeLongUniqueExplanation('regulatory governance', 380)} This programme is formally accredited at NQF Level 7 for senior managers.`;
    project.content.modules[0].lessons[0].sourceClaims = [
      {
        id: 'clm-unsup-1',
        claim: 'Unverified regulatory penalty claim',
        sourceTitle: '',
        status: 'UNSUPPORTED',
      },
    ];

    const initialAudit = runStructuralAndConsistencyAudit(project);
    const nqfBlocker = initialAudit.blockingErrors.find(
      b => b.id === 'blk-nqf-level-contradiction-stage-5'
    );
    const accBlocker = initialAudit.blockingErrors.find(
      b => b.id === 'blk-accreditation-contradiction-stage-5'
    );
    const unsupBlocker = initialAudit.blockingErrors.find(
      b => b.id === 'blk-unsupported-regulated'
    );

    expect(nqfBlocker).toBeDefined();
    expect(accBlocker).toBeDefined();
    expect(unsupBlocker).toBeDefined();

    expect(classifyStage5IssueAction(nqfBlocker!, project).kind).toBe('quick_fix');
    expect(classifyStage5IssueAction(accBlocker!, project).kind).toBe('quick_fix');
    expect(classifyStage5IssueAction(unsupBlocker!, project).kind).toBe('quick_fix');

    let working = project;
    for (const issue of [nqfBlocker!, accBlocker!, unsupBlocker!]) {
      const res = applyStage5QuickFix(working, issue);
      expect(res.applied).toBe(true);
      working = res.nextProject;
    }

    const afterAudit = runStructuralAndConsistencyAudit(working);
    expect(
      afterAudit.blockingErrors.some(b =>
        [
          'blk-nqf-level-contradiction-stage-5',
          'blk-accreditation-contradiction-stage-5',
          'blk-unsupported-regulated',
        ].includes(b.id)
      )
    ).toBe(false);
  });
});
