import { describe, expect, it } from 'vitest';
import type { AssessmentItem } from '../src/types.js';
import { computeFullAlignmentReport } from '../src/utils/alignmentHelpers.js';
import {
  autoFixStage4Assessments,
  hasStage4WeightMismatch,
  rebalanceRubricWeights,
  rebalanceStage4Weights,
  repairChoiceOptionsAndKey,
} from '../src/utils/stage4Helpers.js';
import { computeAssessmentValidation } from '../src/utils/validationChecks.js';
import { buildSampleCourseProject } from './helpers/testFixtures.js';

function makeTestItem(overrides: Partial<AssessmentItem>): AssessmentItem {
  return {
    id: 'assess-test',
    title: 'Test Assessment',
    type: 'mcq',
    assessmentDomain: 'knowledge',
    classification: 'formative',
    outcomeIds: ['clo-1'],
    weightingPercent: 50,
    objective: 'Verify workplace understanding.',
    instructions: 'Complete the task below.',
    promptOrQuestion: 'Which option applies best?',
    modelAnswer: 'Option A',
    explanation: 'Explains why Option A applies.',
    feedbackCorrect: 'Correct.',
    feedbackIncorrect: 'Review the module material.',
    markingGuide: 'Award marks for Option A.',
    rubric: [],
    ...overrides,
  };
}

describe('Stage 4 Assessment Repair & 3-Way Alignment Resolution', () => {
  it('resolves stale deleted outcome refs, Stage 5 content masking, empty-lesson modules, broken MCQ keys, and weight mismatches in one pass', () => {
    const project = buildSampleCourseProject();

    // Add a second module with 0 planned lessons and an orphaned module outcome whose moduleId was deleted
    project.curriculum.modules.push({
      id: 'mod-2',
      order: 2,
      title: 'Incident Response',
      purpose: 'Handle privacy breaches',
      objectives: ['Execute incident notification protocols'],
      competencies: ['Breach Containment'],
      topics: [],
      lessons: [],
    });
    project.outcomes.moduleOutcomes.push(
      {
        id: 'mo-2',
        code: 'MLO-2',
        scope: 'module',
        moduleId: 'mod-2',
        actionVerb: 'Execute',
        bloomLevel: 'Apply',
        statement: 'Execute breach reporting within regulatory timelines.',
        workplacePerformance: 'Completes breach notification checklist.',
      },
      {
        id: 'mo-orphan',
        code: 'MLO-3',
        scope: 'module',
        moduleId: 'mod-deleted-99',
        actionVerb: 'Evaluate',
        bloomLevel: 'Evaluate',
        statement: 'Evaluate vendor safeguard compliance.',
        workplacePerformance: 'Audits supplier controls.',
      }
    );

    // Mask planned lesson links via empty Stage 5 content.modules lesson outcomeIds
    project.content.modules[0].lessons[0].outcomeIds = [];

    // Inject stale deleted outcome ID, broken MCQ options & out-of-range answer key, and mismatched weights
    project.assessments.knowledgeWeightPercent = 65;
    project.assessments.practicalWeightPercent = 65; // 130% invalid
    project.assessments.items = [
      makeTestItem({
        id: 'assess-broken-mcq',
        moduleId: 'mod-1',
        title: 'Broken MCQ Check',
        type: 'mcq',
        assessmentDomain: 'knowledge',
        classification: 'formative',
        outcomeIds: ['deleted-outcome-id'],
        weightingPercent: 15,
        promptOrQuestion: 'Which step applies first?',
        options: ['Only one option'],
        correctIndices: [4], // out of bounds
        modelAnswer: 'Option A',
      }),
      makeTestItem({
        id: 'assess-practical',
        moduleId: 'mod-2',
        title: 'Practical Breach Audit',
        type: 'practical_task',
        assessmentDomain: 'practical',
        classification: 'summative',
        outcomeIds: [],
        weightingPercent: 25,
        promptOrQuestion: 'Draft an incident response checklist.',
        modelAnswer: 'Include containment, notification, and remediation steps.',
      }),
    ];

    const brokenReport = computeFullAlignmentReport(project);
    const brokenCriticals = brokenReport.flags.filter(f => f.severity === 'critical');
    expect(brokenCriticals.some(f => f.id === 'flag-invalid-ref-assess-broken-mcq')).toBe(true);
    expect(brokenCriticals.some(f => f.id === 'flag-key-assess-broken-mcq')).toBe(true);
    expect(brokenCriticals.some(f => f.category === 'untaught_outcome')).toBe(true);
    expect(brokenCriticals.some(f => f.category === 'unassessed_outcome')).toBe(true);
    expect(hasStage4WeightMismatch(project.assessments)).toBe(true);

    const fixed = autoFixStage4Assessments(project);
    const fixedReport = computeFullAlignmentReport(fixed);
    const fixedCriticals = fixedReport.flags.filter(f => f.severity === 'critical');

    // Structural issues (deleted outcome refs, untaught/unassessed outcomes, weight mismatch, Stage 5 masking) are resolved deterministically
    expect(fixedCriticals.some(f => f.id === 'flag-invalid-ref-assess-broken-mcq')).toBe(false);
    expect(fixedCriticals.some(f => f.category === 'untaught_outcome')).toBe(false);
    expect(fixedCriticals.some(f => f.category === 'unassessed_outcome')).toBe(false);
    expect(fixed.assessments.items[0].outcomeIds).not.toContain('deleted-outcome-id');
    // Requirement H: 1-option MCQ is NOT padded with synthetic filler options or blind [0] key; flagged for targeted AI item repair
    expect(fixed.assessments.items[0].options).toEqual(['Only one option']);
    expect(fixed.assessments.items[0].needsAiRepair).toBe(true);
    expect(fixedCriticals.some(f => f.id === 'flag-key-assess-broken-mcq' && f.repairStrategy === 'ai_item_repair')).toBe(true);
    expect(fixed.curriculum.modules[1].lessons.length).toBeGreaterThan(0);
    expect(fixed.content.modules[0].lessons[0].outcomeIds?.length).toBeGreaterThan(0);
    expect(hasStage4WeightMismatch(fixed.assessments)).toBe(false);
  });

  it('creates balanced starter assessments when items array is empty and createStarterIfEmpty is true', () => {
    const project = buildSampleCourseProject();
    project.assessments.items = [];

    const fixed = autoFixStage4Assessments(project, {
      createStarterIfEmpty: true,
      rebalanceWeights: true,
    });

    expect(fixed.assessments.items.length).toBeGreaterThanOrEqual(2);
    const report = computeFullAlignmentReport(fixed);
    expect(report.flags.filter(f => f.severity === 'critical')).toEqual([]);
    expect(computeAssessmentValidation(fixed).status).toBe('aligned');
  });

  it('repairs duplicate/empty choice options while remapping valid correctIndices and rebalances rubric criteria to 100%', () => {
    const repaired = repairChoiceOptionsAndKey(
      makeTestItem({
        id: 'q1',
        title: 'Choice Item',
        type: 'multi_response',
        assessmentDomain: 'knowledge',
        classification: 'formative',
        outcomeIds: ['clo-1'],
        weightingPercent: 20,
        promptOrQuestion: 'Select valid steps.',
        options: ['  ', 'Alpha', 'alpha', 'Beta', 'Gamma'],
        correctIndices: [2, 3, 99],
        modelAnswer: 'Alpha and Beta',
      })
    );

    // Requirement H: deduplicates empty/duplicate options without padding synthetic 4th filler option
    expect(repaired.options).toEqual(['Alpha', 'Beta', 'Gamma']);
    // Original index 2 ('alpha' deduped) was skipped, index 3 ('Beta') remapped to 1, index 99 dropped
    expect(repaired.correctIndices).toEqual([1]);

    const balancedRubric = rebalanceRubricWeights([
      {
        criterion: 'C1',
        weightPercent: 10,
        competentStandard: 'Good',
        notYetCompetentIndicator: 'Weak',
      },
      {
        criterion: 'C2',
        weightPercent: 10,
        competentStandard: 'Good',
        notYetCompetentIndicator: 'Weak',
      },
      {
        criterion: 'C3',
        weightPercent: 10,
        competentStandard: 'Good',
        notYetCompetentIndicator: 'Weak',
      },
    ]);
    expect(balancedRubric.reduce((s, r) => s + r.weightPercent, 0)).toBe(100);

    const balancedPlan = rebalanceStage4Weights({
      strategySummary: 'Includes pass mark of 55%.',
      passRequirementPercent: 75,
      knowledgeWeightPercent: 10,
      practicalWeightPercent: 10,
      items: [
        makeTestItem({
          id: 'k1',
          title: 'K1',
          type: 'mcq',
          assessmentDomain: 'knowledge',
          classification: 'formative',
          outcomeIds: ['clo-1'],
          weightingPercent: 0,
          promptOrQuestion: 'Q1',
          options: ['A', 'B'],
          correctIndices: [0],
          modelAnswer: 'A',
        }),
        makeTestItem({
          id: 'p1',
          title: 'P1',
          type: 'practical_task',
          assessmentDomain: 'practical',
          classification: 'summative',
          outcomeIds: ['clo-1'],
          weightingPercent: 5,
          promptOrQuestion: 'Task 1',
          modelAnswer: 'Done',
        }),
      ],
      alignmentFlags: [],
      approval: { approved: false },
    });

    expect(balancedPlan.knowledgeWeightPercent + balancedPlan.practicalWeightPercent).toBe(100);
    expect(balancedPlan.items.reduce((s, i) => s + i.weightingPercent, 0)).toBe(100);
    expect(balancedPlan.strategySummary).toContain('75%');
  });
});
