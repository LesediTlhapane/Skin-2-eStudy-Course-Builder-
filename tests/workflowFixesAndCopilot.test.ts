import { describe, expect, it } from 'vitest';
import type { CourseProject, LearningOutcome } from '../src/types.js';
import {
  cleanOutcomeForGovernance,
  computeFullAlignmentReport,
  detectOutcomeGrammarIssues,
} from '../src/utils/alignmentHelpers.js';
import { applyCopilotProposal } from '../src/utils/copilotApply.js';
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
import { buildSampleCourseProject } from './helpers/testFixtures.js';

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
      // Authored lessons/items should have zero non-stub flags; only the unauthored stub warning (-4%) remains
      const nonStubFlags = report.flags.filter(f => !f.message.includes('Stub Lesson'));
      expect(nonStubFlags).toEqual([]);
      expect(report.scorePercent).toBe(96);

      // Synthetic coverage check cleaned
      expect(fixed.curriculum.coverageChecks[0].notes).not.toMatch(/imported directly/i);

      // Broken MCQ fixed
      const repairedMcq = fixed.assessments.items.find(it => it.type === 'mcq')!;
      expect(repairedMcq.options?.length).toBeGreaterThanOrEqual(4);
      expect(repairedMcq.options?.some(o => /all of the above/i.test(o))).toBe(false);
      expect(repairedMcq.modelAnswer.trim().length).toBeGreaterThan(0);
      expect(repairedMcq.markingGuide.trim().length).toBeGreaterThan(0);

      // Practical task scaffolded for higher-order Bloom outcomes
      const practicalItem = fixed.assessments.items.find(it => it.assessmentDomain === 'practical');
      expect(practicalItem).toBeDefined();
      expect(practicalItem!.rubric.reduce((s, r) => s + r.weightPercent, 0)).toBe(100);

      // Stub preserved untouched with needsAuthoring: true
      const stubPlan = fixed.curriculum.modules[0].lessons.find(l => l.id === stubLessonId)!;
      const stubGen = fixed.content.modules[0].lessons.find(l => l.lessonPlanId === stubLessonId)!;
      expect(stubPlan.needsAuthoring).toBe(true);
      expect(stubGen.needsAuthoring).toBe(true);

      // Once stub is expanded/authored (needsAuthoring: false), auto-align reaches 100% with zero flags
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

    it('fixSingleAlignmentFlag repairs a single weak_distractors item cleanly', () => {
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
      expect(repaired.options?.length).toBe(4);
      expect(repaired.options?.some(o => /all of the above/i.test(o))).toBe(false);
      expect(repaired.correctIndices).toEqual([0]);
      expect(repaired.modelAnswer.length).toBeGreaterThan(10);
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

      // Verify legal disclaimer, module summary, and KC were repaired
      const fixedMod = batchResult.nextProject.content.modules[0];
      expect(fixedMod.introduction).toContain('educational purposes only');
      expect(fixedMod.summary.trim().length).toBeGreaterThan(0);
      expect(fixedMod.learningObjectives.length).toBeGreaterThan(0);
      const fixedKc = fixedMod.knowledgeChecks.find(k => k.id === 'kc-broken')!;
      expect(fixedKc.options.length).toBe(4);
      expect(fixedKc.correctIndex).toBeGreaterThanOrEqual(0);
      expect(fixedKc.correctIndex).toBeLessThan(fixedKc.options.length);
      expect(fixedKc.explanation.trim().length).toBeGreaterThan(0);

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
});
