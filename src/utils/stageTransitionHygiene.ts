import type { BloomLevel, CourseProject, LearningOutcome, WorkflowStage } from '../types.js';
import {
  cleanOutcomeForGovernance,
  computeFullAlignmentReport,
} from './alignmentHelpers.js';
import { computeUpstreamStageSignatures } from './courseValidation.js';
import {
  autoFixStage4Assessments,
  repairSingleAssessmentItemDeterministic,
} from './stage4Helpers.js';
import { applyAllSafeStage5QuickFixes } from './stage5QuickFixes.js';

const VAGUE_OUTCOME_VERB_RE =
  /\b(understand|know about|know how|know|learn about|learn|be aware of|be familiar with|appreciate|familiarise with|familiarize with)\b/i;

const BLOOM_REPLACEMENT_VERB: Record<BloomLevel, string> = {
  Remember: 'Identify',
  Understand: 'Explain',
  Apply: 'Demonstrate',
  Analyze: 'Analyse',
  Evaluate: 'Evaluate',
  Create: 'Design',
};

function cleanStage3OutcomeList(list: LearningOutcome[], domainHint?: string): LearningOutcome[] {
  return (list || []).map(o => {
    let statement = String(o.statement || '').trim();
    let actionVerb = String(o.actionVerb || '').trim();
    if (VAGUE_OUTCOME_VERB_RE.test(statement)) {
      const replacement = BLOOM_REPLACEMENT_VERB[o.bloomLevel] || 'Demonstrate';
      statement = statement.replace(VAGUE_OUTCOME_VERB_RE, match => {
        const isStart = statement.trimStart().toLowerCase().startsWith(match.toLowerCase());
        return isStart ? replacement : replacement.toLowerCase();
      });
      actionVerb = replacement;
    }
    const candidate: LearningOutcome = {
      ...o,
      statement,
      actionVerb: actionVerb || BLOOM_REPLACEMENT_VERB[o.bloomLevel] || 'Demonstrate',
    };
    const cleaned = cleanOutcomeForGovernance(candidate, domainHint);
    return cleaned || candidate;
  });
}

/**
 * Deterministic zero-token pre-transition hygiene applied as authors approve Stages 2–5.
 * Prevents obvious mechanical, alignment, weighting, accessibility, and compliance flaws
 * from propagating downstream into Stage 6 QA — while preserving all authored content and
 * NEVER fabricating sources or auto-verifying evidence.
 */
export function applyStageTransitionHygiene(
  project: CourseProject,
  completingStage: WorkflowStage
): CourseProject {
  let working: CourseProject = JSON.parse(JSON.stringify(project));

  // Stage 2 -> Stage 3: normalise module numbering & ensure positive lesson durations
  if (completingStage === 2 && Array.isArray(working.curriculum?.modules)) {
    working.curriculum.modules = working.curriculum.modules.map((mod, idx) => ({
      ...mod,
      order: idx + 1,
      lessons: (mod.lessons || []).map(l => ({
        ...l,
        durationMinutes:
          Number.isFinite(Number(l.durationMinutes)) && Number(l.durationMinutes) >= 5
            ? Math.min(480, Math.round(Number(l.durationMinutes)))
            : 30,
      })),
    }));
    return working;
  }

  // Stage 3 -> Stage 4: upgrade vague verbs to measurable Bloom verbs & clean outcome syntax
  if (completingStage === 3 && working.outcomes) {
    working.outcomes = {
      ...working.outcomes,
      courseOutcomes: cleanStage3OutcomeList(
        working.outcomes.courseOutcomes || [],
        working.brief?.industryDomain
      ),
      moduleOutcomes: cleanStage3OutcomeList(
        working.outcomes.moduleOutcomes || [],
        working.brief?.industryDomain
      ),
    };
    return working;
  }

  // Stage 4 -> Stage 5: fix assessment item keys/options/rubrics, rebalance weights to 100%, reconcile alignment
  if (completingStage === 4 && working.assessments) {
    const allOutcomes = [
      ...(working.outcomes?.courseOutcomes || []),
      ...(working.outcomes?.moduleOutcomes || []),
    ];
    const items = (working.assessments.items || []).map(it =>
      repairSingleAssessmentItemDeterministic(it, allOutcomes)
    );
    working.assessments = {
      ...working.assessments,
      items,
    };
    const totalWeight = items.reduce((s, it) => s + (Number(it.weightingPercent) || 0), 0);
    const align = computeFullAlignmentReport(working);
    if (items.length > 0 && (Math.abs(totalWeight - 100) > 0.5 || align.scorePercent < 100)) {
      working = autoFixStage4Assessments(working, {
        createStarterIfEmpty: false,
        rebalanceWeights: Math.abs(totalWeight - 100) > 0.5,
        alignTo100: align.scorePercent < 100,
      });
    }
    const sigs = computeUpstreamStageSignatures(working);
    working.assessments.upstreamOutcomesSignature = sigs.outcomesSignature;
    return working;
  }

  // Stage 5 -> Stage 6: apply all safe deterministic Stage 5 quick fixes (tables, alt text, disclaimers, duration, NQF, orientation)
  if (completingStage === 5 && working.content) {
    const quick = applyAllSafeStage5QuickFixes(working);
    working = quick.nextProject;
    const sigs = computeUpstreamStageSignatures(working);
    working.content = {
      ...working.content,
      upstreamCurriculumSignature: sigs.curriculumSignature,
      upstreamOutcomesSignature: sigs.outcomesSignature,
    };
    return working;
  }

  return working;
}
