import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CourseProject, LearningOutcome, TemplateImportExpansionStub } from '../src/types.js';
import {
  cleanOutcomeForGovernance,
  computeFullAlignmentReport,
  detectOutcomeGrammarIssues,
} from '../src/utils/alignmentHelpers.js';
import { apiFetchWithAiBackup, formatAiErrorMessage } from '../src/utils/apiClient.js';
import {
  applyCopilotProposal,
  buildLocalBlockerActionProposals,
  isBlockerFixPrompt,
  runLocalDeterministicBlockerFix,
} from '../src/utils/copilotApply.js';
import { processCopilotChatWithAI } from '../src/server/ai/stageTasks.js';
import {
  autoFixStage4Assessments,
  fixSingleAlignmentFlag,
} from '../src/utils/stage4Helpers.js';
import {
  applyAllSafeStage5QuickFixes,
  applyStage5QuickFix,
  classifyStage5IssueAction,
  getStage5AuditIssues,
} from '../src/utils/stage5QuickFixes.js';
import {
  buildStubExpansionBatches,
  collectProjectExpansionStubs,
  expandStubsInBatches,
  mergeExpandedBatchIntoProject,
} from '../src/utils/stubExpansionClient.js';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import {
  clearGeminiCooldownsForTest,
  parseGeminiErrorDetails,
} from '../src/server/ai/geminiProvider.js';
import { groqProvider } from '../src/server/ai/groqProvider.js';
import {
  buildSampleCourseProject,
  COMPANY_A_ID,
  createInMemoryTenantEnv,
} from './helpers/testFixtures.js';

describe('Workflow Fixes & Copilot Proposals', () => {
  describe('Stage 3: cleanOutcomeForGovernance', () => {
    it('normalises lowercase/camelCase acronyms, trims dangling endings, removes Not Applicable, and clears all grammar advisories', () => {
      const outcomes: LearningOutcome[] = [
        {
          id: 'co-1',
          scope: 'course',
          code: 'CO1',
          actionVerb: 'apply',
          bloomLevel: 'Apply',
          statement: 'apply ai and llm workflows for',
          workplacePerformance: '',
        },
        {
          id: 'co-2',
          scope: 'course',
          code: 'CO2',
          actionVerb: 'evaluate',
          bloomLevel: 'Evaluate',
          statement: 'evaluate pOPIA and nqf governance',
          workplacePerformance: 'Produces documented audit records',
        },
        {
          id: 'co-3',
          scope: 'course',
          code: 'CO3',
          actionVerb: 'verify',
          bloomLevel: 'Analyze',
          statement: 'verify saqa, qcto, seta and cpa compliance',
          workplacePerformance: '',
        },
        {
          id: 'co-4',
          scope: 'course',
          code: 'CO4',
          actionVerb: 'audit',
          bloomLevel: 'Evaluate',
          statement: 'audit smes using gdpr, iso and roi kpis in',
          workplacePerformance: '',
        },
        {
          id: 'co-5',
          scope: 'course',
          code: 'CO5',
          actionVerb: 'n/a',
          bloomLevel: 'Remember',
          statement: 'Not Applicable',
          workplacePerformance: '',
        },
        {
          id: 'co-6',
          scope: 'course',
          code: 'CO6',
          actionVerb: 'deploy',
          bloomLevel: 'Apply',
          statement: 'deploy lms modules.',
          workplacePerformance: '',
        },
      ];

      const cleaned = outcomes
        .map(o => cleanOutcomeForGovernance(o, 'AI Marketing Governance'))
        .filter((o): o is LearningOutcome => o !== null);

      expect(cleaned).toHaveLength(5);
      expect(cleaned.some(o => o.code === 'CO5')).toBe(false);

      for (const item of cleaned) {
        expect(detectOutcomeGrammarIssues(item)).toBeUndefined();
      }

      const co1 = cleaned.find(o => o.code === 'CO1')!;
      expect(co1.statement).toContain('AI');
      expect(co1.statement).toContain('LLM');
      expect(co1.statement).not.toMatch(/\bfor\.?$/i);

      const co2 = cleaned.find(o => o.code === 'CO2')!;
      expect(co2.statement).toContain('POPIA');
      expect(co2.statement).toContain('NQF');

      const co3 = cleaned.find(o => o.code === 'CO3')!;
      expect(co3.statement).toContain('SAQA');
      expect(co3.statement).toContain('QCTO');
      expect(co3.statement).toContain('SETA');
      expect(co3.statement).toContain('CPA');
    });
  });

  describe('Stage 4: autoFixStage4Assessments & fixSingleAlignmentFlag', () => {
    it('repairs synthetic coverage checks, boilerplate lesson mappings, broken MCQs, higher-order practical coverage, and weight mismatches to reach 100%', () => {
      const base = buildSampleCourseProject();
      const modId = base.curriculum.modules[0].id;
      const stubLessonId = 'lesson-stub';

      const project: CourseProject = {
        ...base,
        curriculum: {
          ...base.curriculum,
          coverageChecks: [
            {
              id: 'cov-syn',
              originalTopic: 'Lawful processing conditions',
              status: 'mapped',
              mappedModuleId: modId,
              mappedLocation: 'MAPPED – imported directly',
              notes: 'Imported directly from uploaded Word template.',
            },
          ],
          modules: [
            {
              ...base.curriculum.modules[0],
              lessons: [
                {
                  id: 'l-1',
                  title: 'Lesson One',
                  durationMinutes: 20,
                  purpose: 'First lesson',
                  keyTerms: ['POPIA'],
                  outcomeIds: ['clo-1', 'mlo-1'],
                },
                {
                  id: 'l-2',
                  title: 'Lesson Two',
                  durationMinutes: 20,
                  purpose: 'Second lesson',
                  keyTerms: ['Consent'],
                  outcomeIds: ['clo-1', 'mlo-1'],
                },
                {
                  id: 'l-3',
                  title: 'Lesson Three',
                  durationMinutes: 20,
                  purpose: 'Third lesson',
                  keyTerms: ['Contract'],
                  outcomeIds: ['clo-1', 'mlo-1'],
                },
                {
                  id: 'l-4',
                  title: 'Lesson Four',
                  durationMinutes: 20,
                  purpose: 'Fourth lesson',
                  keyTerms: ['Safeguards'],
                  outcomeIds: ['clo-1', 'mlo-1'],
                },
                {
                  id: 'l-5',
                  title: 'Lesson Five',
                  durationMinutes: 20,
                  purpose: 'Fifth lesson',
                  keyTerms: ['Breach'],
                  outcomeIds: ['clo-1', 'mlo-1'],
                },
                {
                  id: stubLessonId,
                  title: 'Stub Lesson Requiring Authoring',
                  durationMinutes: 30,
                  purpose: '',
                  keyTerms: [],
                  outcomeIds: [],
                  needsAuthoring: true,
                },
              ],
            },
          ],
        },
        content: {
          ...base.content,
          modules: [
            {
              ...base.content.modules[0],
              lessons: [
                ...base.content.modules[0].lessons,
                {
                  id: 'gl-stub',
                  lessonPlanId: stubLessonId,
                  outcomeIds: [],
                  title: 'Stub Lesson Requiring Authoring',
                  durationMinutes: 30,
                  explanation: '',
                  keyTerminology: [],
                  workedExamples: [],
                  practicalApplication: '',
                  guidedActivity: '',
                  sourceClaims: [],
                  editStatus: 'ai_draft' as const,
                  needsAuthoring: true,
                },
              ],
            },
          ],
        },
        assessments: {
          ...base.assessments,
          knowledgeWeightPercent: 40,
          practicalWeightPercent: 60,
          items: [
            {
              ...base.assessments.items[0],
              outcomeIds: ['clo-1', 'mlo-1'],
              weightingPercent: 100,
              options: ['Valid check', 'Valid check', 'All of the above'],
              correctIndices: [2],
              modelAnswer: '',
              markingGuide: '',
            },
          ],
        },
      };

      const fixed = autoFixStage4Assessments(project, {
        createStarterIfEmpty: true,
        rebalanceWeights: true,
        alignTo100: true,
      });

      const report = computeFullAlignmentReport(fixed);
      // Synthetic coverage check cleaned
      expect(fixed.curriculum.coverageChecks[0].notes).not.toMatch(/imported directly/i);

      // Broken MCQ had duplicate + 'All of the above' stripped without fabricating fake filler distractors (Requirement H)
      const repairedMcq = fixed.assessments.items.find(it => it.type === 'mcq')!;
      expect(repairedMcq.options?.some(o => /all of the above/i.test(o))).toBe(false);
      expect(repairedMcq.needsAiRepair).toBe(true);
      expect(
        report.flags.some(
          f => f.targetId === repairedMcq.id && f.repairStrategy === 'ai_item_repair'
        )
      ).toBe(true);

      // Practical task scaffolded for higher-order Bloom outcomes
      const practicalItem = fixed.assessments.items.find(it => it.assessmentDomain === 'practical');
      expect(practicalItem).toBeDefined();
      expect(practicalItem!.rubric.reduce((s, r) => s + r.weightPercent, 0)).toBe(100);

      // Stub preserved untouched with needsAuthoring: true
      const stubPlan = fixed.curriculum.modules[0].lessons.find(l => l.id === stubLessonId)!;
      const stubGen = fixed.content.modules[0].lessons.find(l => l.lessonPlanId === stubLessonId)!;
      expect(stubPlan.needsAuthoring).toBe(true);
      expect(stubGen.needsAuthoring).toBe(true);

      // Once stub is authored and MCQ is genuinely repaired with 4 valid options + key + model answer, alignment reaches 100%
      const authoredProject: CourseProject = {
        ...fixed,
        curriculum: {
          ...fixed.curriculum,
          modules: fixed.curriculum.modules.map(m => ({
            ...m,
            lessons: m.lessons.map(l => ({ ...l, needsAuthoring: false })),
          })),
        },
        content: {
          ...fixed.content,
          modules: fixed.content.modules.map(m => ({
            ...m,
            lessons: m.lessons.map(l => ({ ...l, needsAuthoring: false })),
          })),
        },
        assessments: {
          ...fixed.assessments,
          items: fixed.assessments.items.map(it =>
            it.id === repairedMcq.id
              ? {
                  ...it,
                  options: [
                    'Document the POPIA Section 11 lawful basis before processing personal data.',
                    'Collect customer IDs first and request retrospective consent after launch.',
                    'Share unredacted client tables with third-party AI vendors without a contract.',
                    'Bypass Information Officer review for urgent quarterly promotional campaigns.',
                  ],
                  correctIndices: [0],
                  modelAnswer: 'Document the POPIA Section 11 lawful basis before processing personal data.',
                  markingGuide: 'Award full marks when Option A is selected and linked to POPIA Section 11.',
                  needsAiRepair: false,
                  repairReason: undefined,
                }
              : it
          ),
        },
      };
      const aligned100 = autoFixStage4Assessments(authoredProject, {
        createStarterIfEmpty: true,
        rebalanceWeights: true,
        alignTo100: true,
      });
      const report100 = computeFullAlignmentReport(aligned100);
      expect(report100.flags).toEqual([]);
      expect(report100.scorePercent).toBe(100);
    });

    it('fixSingleAlignmentFlag strips giveaway/duplicate options without fabricating fake distractors (Requirement H)', () => {
      const base = buildSampleCourseProject();
      const targetItem = {
        ...base.assessments.items[0],
        options: ['Only choice', 'Only choice', 'All of the above'],
        correctIndices: [2],
        modelAnswer: '',
        markingGuide: '',
      };
      const proj: CourseProject = {
        ...base,
        assessments: {
          ...base.assessments,
          items: [targetItem, base.assessments.items[1]],
        },
      };

      const fixed = fixSingleAlignmentFlag(proj, {
        id: `flag-weak-${targetItem.id}`,
        severity: 'warning',
        category: 'weak_distractors',
        message: 'MCQ has duplicate/giveaway options.',
        targetId: targetItem.id,
      });

      const repaired = fixed.assessments.items.find(it => it.id === targetItem.id)!;
      expect(repaired.options).toEqual(['Only choice']);
      expect(repaired.options?.some(o => /all of the above/i.test(o))).toBe(false);
      expect(repaired.needsAiRepair).toBe(true);
    });
  });

  describe('Stage 5: Quick Fixes & Issue Classification', () => {
    it('detects and batch-fixes deterministic Stage 5 warnings while classifying intro & thin lessons appropriately', () => {
      const base = buildSampleCourseProject();
      const mod = base.content.modules[0];
      const lessonWithoutDisclaimer = {
        ...mod.lessons[0],
        explanation:
          mod.lessons[0].explanation
            .replace(/provided for educational purposes only[^.]*\./gi, '')
            .trim(),
        workedExamples: [
          'Marketing teams saved 42% ROI on email triage automation across 6 campaigns.',
        ],
      };

      const project: CourseProject = {
        ...base,
        content: {
          ...base.content,
          courseIntroduction: undefined,
          modules: [
            {
              ...mod,
              introduction: 'Short intro mentioning POPIA Section 11 without any disclaimer.',
              summary: '',
              learningObjectives: [],
              lessons: [lessonWithoutDisclaimer],
              knowledgeChecks: [
                {
                  id: 'kc-broken',
                  question: 'Which approach complies with POPIA Section 11?',
                  options: ['Yes', 'No', 'All of the above'],
                  correctIndex: 9,
                  explanation: '',
                  outcomeCode: 'CLO-1',
                },
              ],
            },
          ],
        },
      };

      const issuesBefore = getStage5AuditIssues(project);
      expect(issuesBefore.length).toBeGreaterThan(0);

      const introIssue = issuesBefore.find(i => i.id === 'warn-missing-course-intro');
      if (introIssue) {
        expect(classifyStage5IssueAction(introIssue, project).kind).toBe('draft_intro');
      }

      // Check thin-lesson classification
      const thinProject: CourseProject = {
        ...project,
        content: {
          ...project.content,
          modules: [
            {
              ...project.content.modules[0],
              lessons: [
                {
                  ...lessonWithoutDisclaimer,
                  explanation: 'Too short lesson prose under 50 words.',
                },
              ],
            },
          ],
        },
      };
      const thinIssues = getStage5AuditIssues(thinProject);
      const shortIssue = thinIssues.find(i => i.id.startsWith('blk-short-lesson-'));
      expect(shortIssue).toBeDefined();
      expect(classifyStage5IssueAction(shortIssue!, thinProject).kind).toBe('regenerate');

      // Apply batch safe fixes on full-length project
      const batchResult = applyAllSafeStage5QuickFixes(project);
      expect(batchResult.fixedCount).toBeGreaterThanOrEqual(4);

      const issuesAfter = getStage5AuditIssues(batchResult.nextProject);
      const remainingSafeCount = issuesAfter.filter(
        i => classifyStage5IssueAction(i, batchResult.nextProject).isSafeBatchFix
      ).length;
      expect(remainingSafeCount).toBe(0);

      // Verify legal disclaimer, module summary, and learning objectives were repaired deterministically,
      // while the broken Yes/No/All-of-the-above KC was NOT padded with fake filler (routed to targeted AI regen)
      const fixedMod = batchResult.nextProject.content.modules[0];
      expect(fixedMod.introduction).toContain('educational purposes only');
      expect(fixedMod.summary.trim().length).toBeGreaterThan(0);
      expect(fixedMod.learningObjectives.length).toBeGreaterThan(0);
      const kcIssue = issuesAfter.find(i => i.id.includes('kc-broken') || i.id.includes('mcq-quality-kc'));
      if (kcIssue) {
        expect(classifyStage5IssueAction(kcIssue, batchResult.nextProject).kind).toBe('regenerate');
      }

      // Verify single quick fix on inline citation works cleanly when sources exist
      const modNoCitation = {
        ...batchResult.nextProject.content.modules[0],
        lessons: [
          {
            ...batchResult.nextProject.content.modules[0].lessons[0],
            explanation: 'Lesson explanation without bracketed source markers.',
          },
        ],
      };
      const projNoCit: CourseProject = {
        ...batchResult.nextProject,
        content: { ...batchResult.nextProject.content, modules: [modNoCitation] },
      };
      const citRes = applyStage5QuickFix(projNoCit, {
        id: 'warn-missing-inline-citations',
        severity: 'warning',
        rule: 'Source Citations',
        stage: 5,
        affectedSection: 'Module 1',
        description: 'Missing inline citations.',
        recommendedFix: 'Add [Source 1].',
      });
      expect(citRes.applied).toBe(true);
      expect(citRes.nextProject.content.modules[0].lessons[0].explanation).toContain('[Source 1]');
    });
  });

  describe('Copilot: applyCopilotProposal flexible matching & field normalization', () => {
    it('applies outcome edits by CO1 short code, course-intro edits, lesson aliases, scenario aliases, case study aliases, and KC order fallbacks', () => {
      const base = buildSampleCourseProject();
      const proj: CourseProject = {
        ...base,
        outcomes: {
          ...base.outcomes,
          courseOutcomes: [
            {
              ...base.outcomes.courseOutcomes[0],
              code: 'CO-1',
            },
          ],
        },
        content: {
          ...base.content,
          modules: [
            {
              ...base.content.modules[0],
              workplaceCaseStudies: [
                {
                  id: 'cs-1',
                  title: 'Retail Loyalty Opt-In Audit',
                  background: 'A retail team plans an automated email campaign.',
                  stakeholders: ['Marketing Lead'],
                  dataPoints: ['Opt-in database audit'],
                  analysisQuestions: ['What POPIA rule applies?'],
                  facilitatorNotes: '',
                },
              ],
            },
          ],
        },
      };

      // 1. Outcome with short code CO1 matching CO-1
      const outRes = applyCopilotProposal(proj, {
        id: 'prop-out',
        title: 'Refine CO1 outcome wording',
        rationale: 'Clearer measurable standard.',
        targetType: 'outcome',
        targetId: 'CO1',
        stageHint: 3,
        beforePreview: '',
        afterPreview: 'Evaluate marketing workflows against POPIA Section 11 and Section 69 controls.',
        patchPayload: {
          statement: 'Evaluate marketing workflows against POPIA Section 11 and Section 69 controls.',
        },
        status: 'pending',
      });
      expect(outRes.applied).toBe(true);
      expect(outRes.nextProject.outcomes.courseOutcomes[0].statement).toContain('Section 69');

      // 2. Course Introduction edit
      const introRes = applyCopilotProposal(outRes.nextProject, {
        id: 'prop-intro',
        title: 'Update Course Introduction',
        rationale: 'Add learner value proposition.',
        targetType: 'module_content',
        targetId: 'course-intro',
        stageHint: 5,
        beforePreview: '',
        afterPreview: 'Updated intro rationale.',
        patchPayload: {
          whyThisMatters: 'Direct compliance prevents costly regulatory breaches.',
          outcomesOverview: 'Learners master lawful processing and operational safeguards.',
        },
        status: 'pending',
      });
      expect(introRes.applied).toBe(true);
      expect(introRes.nextProject.content.courseIntroduction?.whyThisMatters).toContain('Direct compliance');
      expect(introRes.nextProject.content.courseIntroduction?.outcomesOverview).toContain('Learners master');

      // 3. Lesson alias: "Lesson 1" + workedExample string -> workedExamples[]
      const lesRes = applyCopilotProposal(introRes.nextProject, {
        id: 'prop-les',
        title: 'Add worked example to Lesson 1',
        rationale: 'Improve clarity.',
        targetType: 'lesson',
        targetId: 'Lesson 1',
        moduleNumber: 1,
        stageHint: 5,
        beforePreview: '',
        afterPreview: '',
        patchPayload: {
          workedExample: '1. Audit CRM consent flags.\n2. Document Section 11(1)(f) test.',
        },
        status: 'pending',
      });
      expect(lesRes.applied).toBe(true);
      expect(lesRes.nextProject.content.modules[0].lessons[0].workedExamples).toEqual([
        'Audit CRM consent flags.',
        'Document Section 11(1)(f) test.',
      ]);

      // 4. Scenario alias: debrief -> modelDebrief & decisionOptions string -> array
      const scRes = applyCopilotProposal(lesRes.nextProject, {
        id: 'prop-sc',
        title: 'Enhance Scenario 1 debrief',
        rationale: 'Add debrief and choices.',
        targetType: 'scenario',
        targetId: 'Scenario 1',
        moduleNumber: 1,
        stageHint: 5,
        beforePreview: '',
        afterPreview: '',
        patchPayload: {
          debrief: 'Escalate immediately to the Information Officer within 2 hours.',
          decisionOptions: '- Contain the leak\n- Ignore and wait for audit',
        },
        status: 'pending',
      });
      expect(scRes.applied).toBe(true);
      expect(scRes.nextProject.content.modules[0].scenarios[0].modelDebrief).toContain('Information Officer');
      expect(scRes.nextProject.content.modules[0].scenarios[0].decisionOptions).toEqual([
        'Contain the leak',
        'Ignore and wait for audit',
      ]);

      // 5. Case Study alias: notes -> facilitatorNotes & questions string -> analysisQuestions[]
      const csRes = applyCopilotProposal(scRes.nextProject, {
        id: 'prop-cs',
        title: 'Add facilitator guide to Case Study 1',
        rationale: 'Separate debrief notes.',
        targetType: 'case_study',
        targetId: 'Case Study 1',
        moduleNumber: 1,
        stageHint: 5,
        beforePreview: '',
        afterPreview: '',
        patchPayload: {
          notes: 'Prompt learners to cite Section 69 opt-in rules.',
          questions: '1. Does Section 69 apply?\n2. What record is required?',
        },
        status: 'pending',
      });
      expect(csRes.applied).toBe(true);
      expect(csRes.nextProject.content.modules[0].workplaceCaseStudies[0].facilitatorNotes).toContain(
        'Section 69'
      );
      expect(csRes.nextProject.content.modules[0].workplaceCaseStudies[0].analysisQuestions).toEqual([
        'Does Section 69 apply?',
        'What record is required?',
      ]);

      // 6. Knowledge Check alias: "KC 1" + answerIndex + rationale
      const kcRes = applyCopilotProposal(csRes.nextProject, {
        id: 'prop-kc',
        title: 'Improve KC 1',
        rationale: 'Upgrade distractors and rationale.',
        targetType: 'knowledge_check',
        targetId: 'KC 1',
        moduleNumber: 1,
        stageHint: 5,
        beforePreview: '',
        afterPreview: '',
        patchPayload: {
          options: ['Consent only', 'Six lawful grounds under Section 11', 'No law applies', 'Ad-hoc only'],
          answerIndex: 1,
          rationale: 'Section 11(1)(a)-(f) defines six distinct lawful bases.',
        },
        status: 'pending',
      });
      expect(kcRes.applied).toBe(true);
      const updatedKc = kcRes.nextProject.content.modules[0].knowledgeChecks[0];
      expect(updatedKc.correctIndex).toBe(1);
      expect(updatedKc.options).toHaveLength(4);
      expect(updatedKc.explanation).toContain('Section 11(1)(a)-(f)');
    });
  });

  describe('Stage 4 Edge Cases, Chunked Stub Expansion & 504 Resilience', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('clears stale pl.needsAuthoring when Stage 5 content is authored, drops Not Applicable modules, repairs mismatched IDs, and deduplicates 5 lessons mapped to all outcomes', () => {
      const base = buildSampleCourseProject();
      const modId = base.curriculum.modules[0].id;
      const longBody = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');

      const project: CourseProject = {
        ...base,
        curriculum: {
          ...base.curriculum,
          modules: [
            {
              ...base.curriculum.modules[0],
              lessons: [
                {
                  id: 'les-1',
                  title: 'Marketing Lawful Grounds',
                  durationMinutes: 30,
                  purpose: 'Lawful grounds',
                  keyTerms: ['POPIA'],
                  outcomeIds: ['clo-1', 'mlo-1'],
                  needsAuthoring: true, // Stale flag even though Stage 5 has authored body
                },
                {
                  id: 'les-2',
                  title: 'Direct Marketing Opt-In',
                  durationMinutes: 30,
                  purpose: 'Section 69 rules',
                  keyTerms: ['Opt-in'],
                  outcomeIds: ['clo-1', 'mlo-1'],
                },
                {
                  id: 'les-3',
                  title: 'Disclosure & Attribution',
                  durationMinutes: 30,
                  purpose: 'Disclosure',
                  keyTerms: ['ARB'],
                  outcomeIds: ['clo-1', 'mlo-1'],
                },
                {
                  id: 'les-4',
                  title: 'Prompt Injection Safeguards',
                  durationMinutes: 30,
                  purpose: 'Security',
                  keyTerms: ['Prompt'],
                  outcomeIds: ['clo-1', 'mlo-1'],
                },
                {
                  id: 'les-5',
                  title: 'Audit Trail Sign-Off',
                  durationMinutes: 30,
                  purpose: 'Governance',
                  keyTerms: ['Audit'],
                  outcomeIds: ['clo-1', 'mlo-1'],
                },
              ],
            },
            {
              id: 'mod-na',
              order: 2,
              title: 'Not Applicable',
              purpose: 'Not Applicable',
              objectives: [],
              competencies: [],
              topics: [],
              lessons: [],
            },
          ],
        },
        content: {
          ...base.content,
          modules: [
            {
              ...base.content.modules[0],
              moduleId: 'stale-wrong-mod-id',
              moduleNumber: 1,
              lessons: [
                {
                  ...base.content.modules[0].lessons[0],
                  id: 'gl-1',
                  lessonPlanId: undefined, // Missing plan link -> should match by title
                  title: 'Marketing Lawful Grounds',
                  explanation: longBody,
                  needsAuthoring: false,
                },
              ],
            },
            {
              ...base.content.modules[0],
              id: 'cm-na',
              moduleId: 'mod-na',
              moduleNumber: 2,
              title: 'Not Applicable',
              lessons: [],
            },
          ],
        },
      };

      const fixed = autoFixStage4Assessments(project, {
        createStarterIfEmpty: true,
        rebalanceWeights: true,
        alignTo100: true,
      });

      expect(fixed.curriculum.modules).toHaveLength(1);
      expect(fixed.content.modules).toHaveLength(1);
      expect(fixed.content.modules[0].moduleId).toBe(modId);
      expect(fixed.content.modules[0].lessons[0].lessonPlanId).toBe('les-1');
      expect(fixed.curriculum.modules[0].lessons[0].needsAuthoring).toBe(false);

      const report = computeFullAlignmentReport(fixed);
      expect(report.flags).toEqual([]);
      expect(report.scorePercent).toBe(100);
    });

    it('builds single-lesson / small-group batches, collects curriculum-only stubs, merges per-batch deltas, and reaches 100% alignment', async () => {
      const base = buildSampleCourseProject();
      const modId = base.curriculum.modules[0].id;

      const projectWithStubs: CourseProject = {
        ...base,
        curriculum: {
          ...base.curriculum,
          modules: [
            {
              ...base.curriculum.modules[0],
              lessons: [
                {
                  ...base.curriculum.modules[0].lessons[0],
                  id: 'les-stub-a',
                  title: 'Section 69 Direct Marketing Controls',
                  outcomeIds: [],
                  needsAuthoring: true,
                },
                {
                  ...base.curriculum.modules[0].lessons[0],
                  id: 'les-stub-b',
                  title: 'AI Copy Verification Workflow',
                  outcomeIds: [],
                  needsAuthoring: true,
                },
              ],
            },
          ],
        },
        content: {
          ...base.content,
          modules: [], // Curriculum-only stub state (Stage 5 not generated yet)
        },
      };

      const collected = collectProjectExpansionStubs(projectWithStubs);
      expect(collected).toHaveLength(2);
      expect(collected.every(s => s.targetType === 'lesson')).toBe(true);

      const queue: TemplateImportExpansionStub[] = [
        {
          targetType: 'key_term',
          moduleId: modId,
          moduleOrder: 1,
          targetId: 't1',
          title: 'POPIA s69',
          reason: 'Stub',
          templateFieldContext: 'Direct marketing',
        },
        collected[0],
        collected[1],
        {
          targetType: 'scenario',
          moduleId: modId,
          moduleOrder: 1,
          targetId: 'sc1',
          title: 'Campaign Check',
          reason: 'Stub',
          templateFieldContext: 'Direct marketing',
        },
      ];
      const batches = buildStubExpansionBatches(queue);
      // Lessons must come first, 1 per batch!
      expect(batches[0]).toHaveLength(1);
      expect(batches[0][0].targetType).toBe('lesson');
      expect(batches[1]).toHaveLength(1);
      expect(batches[1][0].targetType).toBe('lesson');
      expect(batches[2][0].targetType).toBe('scenario');
      expect(batches[3][0].targetType).toBe('key_term');

      const longProse = Array.from({ length: 120 }, (_, i) => `authoredToken${i}`).join(' ');
      let callCount = 0;
      const appliedSnapshots: CourseProject[] = [];
      let liveProject = projectWithStubs;

      const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        callCount++;
        const body = JSON.parse(String(init?.body || '{}'));
        const stub = body.expansionQueue[0] as TemplateImportExpansionStub;
        return new Response(
          JSON.stringify({
            success: true,
            expandedCount: 1,
            remainingNeedsAuthoring: [],
            clearedLessonPlanIds: [stub.targetId],
            errors: [],
            updatedContent: {
              ...liveProject.content,
              modules: [
                {
                  id: `cm-${modId}`,
                  moduleId: modId,
                  moduleNumber: 1,
                  title: base.curriculum.modules[0].title,
                  introduction: 'Module intro',
                  learningObjectives: ['CO1'],
                  lessons: [
                    {
                      id: `gl-${stub.targetId}`,
                      lessonPlanId: stub.targetId,
                      title: stub.title,
                      durationMinutes: 30,
                      explanation: longProse,
                      keyTerminology: [],
                      workedExamples: ['Example walkthrough'],
                      practicalApplication: 'Practice step',
                      guidedActivity: 'Guided task',
                      sourceClaims: [],
                      editStatus: 'ai_draft',
                      needsAuthoring: false,
                    },
                  ],
                  workplaceCaseStudies: [],
                  scenarios: [],
                  knowledgeChecks: [],
                  summary: 'Summary',
                  furtherLearningResources: [],
                  editStatus: 'ai_draft',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const res = await expandStubsInBatches({
        project: projectWithStubs,
        queue: collected,
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        autoFixStage4: true,
        fetchImpl: mockFetch,
        onBatchApplied: updater => {
          liveProject = updater(liveProject);
          appliedSnapshots.push(liveProject);
        },
      });

      expect(callCount).toBe(2);
      expect(res.totalExpanded).toBe(2);
      expect(res.errors).toEqual([]);
      expect(appliedSnapshots).toHaveLength(2);
      expect(liveProject.content.modules[0].lessons).toHaveLength(2);
      expect(liveProject.curriculum.modules[0].lessons.every(l => !l.needsAuthoring)).toBe(true);

      const finalReport = computeFullAlignmentReport(liveProject);
      expect(finalReport.flags).toEqual([]);
      expect(finalReport.scorePercent).toBe(100);

      // Ensure mergeExpandedBatchIntoProject preserves untouched sibling lessons
      const siblingPreserved = mergeExpandedBatchIntoProject(
        liveProject,
        {
          ...liveProject.content,
          modules: [
            {
              ...liveProject.content.modules[0],
              lessons: [
                {
                  ...liveProject.content.modules[0].lessons[0],
                  explanation: `${longProse} UPDATED`,
                },
              ],
            },
          ],
        },
        [collected[0]],
        [collected[0].targetId]
      );
      expect(siblingPreserved.content.modules[0].lessons).toHaveLength(2);
      expect(siblingPreserved.content.modules[0].lessons[0].explanation).toContain('UPDATED');
    });

    it('prevents double 60s hang on opaque gateway 504 responses and propagates expand-stubs total failures cleanly', async () => {
      // 1. Opaque gateway 504 should NOT fire a backup failover request
      const gwFetch = vi.fn(async () => new Response('<html>504 Gateway Time-out</html>', { status: 504 }));
      const out = await apiFetchWithAiBackup(
        '/api/v2/templates/expand-stubs',
        { test: true },
        { fetchImpl: gwFetch, retryDelayMs: 0 }
      );
      expect(gwFetch).toHaveBeenCalledTimes(1);
      expect(out.res.status).toBe(504);
      expect(out.data.code).toBe('AI_SERVER_TIMEOUT');
      expect(out.usedBackupModel).toBe(false);

      // 2. /api/v2/templates/expand-stubs returns error status (not fake 200) when 0 stubs expand due to AI failure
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

      const project = buildSampleCourseProject();
      const modId = project.curriculum.modules[0].id;
      const err: any = new Error('Gateway timeout');
      err.status = 504;
      err.code = 'AI_SERVER_TIMEOUT';
      vi.spyOn(aiRouter, 'execute').mockRejectedValue(err);

      const failRes = await request(app)
        .post('/api/v2/templates/expand-stubs')
        .set('Authorization', 'Bearer token-author-a')
        .set('X-Company-Id', COMPANY_A_ID)
        .send({
          project: {
            ...project,
            content: { ...project.content, modules: [] },
          },
          expansionQueue: [
            {
              targetType: 'lesson',
              moduleId: modId,
              moduleOrder: 1,
              targetId: project.curriculum.modules[0].lessons[0].id,
              title: project.curriculum.modules[0].lessons[0].title,
              reason: 'Stub',
              templateFieldContext: 'Context',
            },
          ],
        });

      expect(failRes.status).toBe(504);
      expect(failRes.body.success).toBe(false);
      expect(failRes.body.code).toBe('AI_SERVER_TIMEOUT');
    });

    it('sanitizes Gemini 429 quota JSON payloads and fails over automatically from Gemini to Groq backup', async () => {
      clearGeminiCooldownsForTest();
      const rawGoogle429 =
        '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. To monitor your current usage, head to: https://ai.dev/rate-limit.\\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0. Please retry in 6.2s.","status":"RESOURCE_EXHAUSTED"}}';

      const parsed = parseGeminiErrorDetails(rawGoogle429);
      expect(parsed.isQuotaBillingExhausted).toBe(true);
      expect(parsed.cleanMessage).not.toContain('{"error"');
      expect(parsed.cleanMessage).toContain('Google Gemini API quota exceeded');
      expect(parsed.retryAfterSeconds).toBe(20);

      // Client formatter must also strip raw JSON blobs if ever returned
      const formatted = formatAiErrorMessage(
        { status: 429 } as Response,
        { code: 'AI_PROVIDER_RATE_LIMIT', error: rawGoogle429, providerRetryAfterSeconds: 6 },
        false
      );
      expect(formatted).not.toContain('{"error"');
      expect(formatted).toContain('You exceeded your current quota');

      // When Gemini is selected/active and fails with 429, aiRouter must fail over to Groq!
      const prevEnv = { ...process.env };
      try {
        process.env.GEMINI_API_KEY = 'AIza_test_gemini_quota_key_123456';
        process.env.GROQ_API_KEY = 'gsk_test_groq_backup_key_123456';

        const geminiAdapter = aiRouter.getAdapter('gemini');
        vi.spyOn(geminiAdapter, 'execute').mockRejectedValueOnce(
          Object.assign(new Error(parsed.cleanMessage), {
            status: 429,
            code: 'BACKUP_PROVIDER_RATE_LIMIT',
            retryAfterSeconds: 20,
          })
        );
        const groqSpy = vi.spyOn(groqProvider, 'execute').mockResolvedValueOnce({
          text: JSON.stringify({ recoveredByGroq: true }),
          provider: 'groq',
          model: 'openai/gpt-oss-120b',
          failoverUsed: false,
          durationMs: 42,
        });

        const backupsForGemini = aiRouter.getConfiguredIndependentBackupAdapters('gemini');
        expect(backupsForGemini.map(b => b.provider)).toContain('groq');

        const res = await aiRouter.execute({
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          prompt: 'Design assessments cleanly.',
          responseFormat: 'json',
          maxTokens: 8192,
        });

        expect(res.provider).toBe('groq');
        expect(res.failoverUsed).toBe(true);
        expect(JSON.parse(res.text)).toEqual({ recoveredByGroq: true });
        expect(groqSpy).toHaveBeenCalledTimes(1);
        expect(groqSpy.mock.calls[0][0].maxTokens).toBeLessThanOrEqual(3200);
      } finally {
        clearGeminiCooldownsForTest();
        process.env = prevEnv;
      }
    });

    it('resolves deterministic blockers locally with 0 AI tokens and keeps Copilot blocker prompts compact using real client auditFindings', async () => {
      expect(isBlockerFixPrompt('please fix all critical blockers')).toBe(true);
      expect(isBlockerFixPrompt('Fix failing QA issues')).toBe(true);
      expect(isBlockerFixPrompt('Explain Bloom taxonomy levels')).toBe(false);

      const project = buildSampleCourseProject();
      // Introduce a Stage 4 weight mismatch (deterministic) + short Stage 5 lesson (AI-needed)
      project.assessments.knowledgeWeightPercent = 90;
      project.assessments.practicalWeightPercent = 90;
      project.content.modules[0].lessons[0].explanation = 'Too short explanation.';

      const det = runLocalDeterministicBlockerFix(project);
      expect(det.changed).toBe(true);
      expect(
        det.nextProject.assessments.knowledgeWeightPercent +
          det.nextProject.assessments.practicalWeightPercent
      ).toBe(100);
      expect(det.remainingBlockers.some(b => b.id.startsWith('blk-short-lesson-'))).toBe(true);

      const actionCards = buildLocalBlockerActionProposals(det.nextProject, det.remainingBlockers);
      expect(actionCards.length).toBeGreaterThan(0);
      expect(actionCards[0].patchPayload._actionOnly).toBe(true);
      expect(actionCards[0].stageHint).toBe(5);
      expect(actionCards[0].targetId).toBe(project.content.modules[0].lessons[0].id);

      // Verify processCopilotChatWithAI respects client auditFindings (not false blockers from compacted lessons) and stays compact
      const executeSpy = vi.spyOn(aiRouter, 'execute').mockResolvedValueOnce({
        text: JSON.stringify({
          reply: 'Targeted fix prepared.',
          proposedChanges: [],
        }),
        provider: 'groq',
        model: 'openai/gpt-oss-20b',
        failoverUsed: false,
        durationMs: 25,
      });

      await processCopilotChatWithAI({
        project: det.nextProject,
        messages: [{ role: 'user', content: 'please fix all critical blockers' }],
        userMessage: 'please fix all critical blockers',
        auditFindings: {
          blockingErrors: [
            {
              id: 'blk-custom-1',
              stage: 5,
              moduleNumber: 1,
              lessonId: project.content.modules[0].lessons[0].id,
              rule: 'Short Lesson',
              affectedSection: 'Module 1 · Lesson 1',
              description: 'Lesson below 350 words',
              recommendedFix: 'Expand lesson explanation to >= 350 words.',
            },
          ],
          warnings: [],
        },
      });

      expect(executeSpy).toHaveBeenCalledTimes(1);
      const sentReq = executeSpy.mock.calls[0][0];
      expect(sentReq.prompt).toContain('blk-custom-1');
      expect(sentReq.prompt.length).toBeLessThan(6500);
      expect(sentReq.maxTokens).toBeLessThanOrEqual(1500);
    });
  });
});
