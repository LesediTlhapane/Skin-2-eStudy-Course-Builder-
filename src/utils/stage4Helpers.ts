import type {
  AlignmentFlag,
  AssessmentItem,
  AssessmentPlan,
  AssessmentRubricCriterion,
  CourseProject,
  LearningOutcome,
} from '../types.js';
import { rebalanceWeightsToTarget } from './aiOutputValidation.js';
import { computeFullAlignmentReport } from './alignmentHelpers.js';
import { computeUpstreamStageSignatures } from './courseValidation.js';
import { generateUniqueId } from './id.js';

const HIGHER_ORDER_BLOOM = new Set(['Apply', 'Analyze', 'Evaluate', 'Create']);

function normalizeTitleKey(value: string | undefined): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const GIVEAWAY_OPTION_REGEX =
  /\b(all of the above|none of the above|all the above|none the above)\b/i;

const PLACEHOLDER_OPTION_REGEX =
  /^(?:option\s+[a-d]|apply the verified standard operating procedure|escalate to the designated compliance supervisor|document evidence before taking corrective action|review regulatory requirements and team controls)$/i;

export function inferChoiceIndicesFromModelAnswer(
  options: string[],
  modelAnswer?: string,
  explanation?: string
): number[] {
  if (!Array.isArray(options) || options.length === 0) return [];
  const combined = `${modelAnswer || ''} ${explanation || ''}`.trim();
  if (!combined) return [];

  // 1. Exact text match of an option inside modelAnswer
  const normCombined = combined.toLowerCase();
  const matchedIndices: number[] = [];
  options.forEach((opt, idx) => {
    const cleanOpt = String(opt || '').trim().toLowerCase();
    if (cleanOpt.length >= 6 && normCombined.includes(cleanOpt)) {
      matchedIndices.push(idx);
    }
  });
  if (matchedIndices.length === 1) {
    return matchedIndices;
  }

  // 2. Explicit letter reference ONLY when multiple options match nothing cleanly
  const letterMatch = combined.match(
    /\b(?:option|choice|answer)\s*[:#-]?\s*([A-F])\b(?:\s+is\s+(?:the\s+)?correct|\b)/i
  );
  if (letterMatch) {
    const idx = letterMatch[1].toUpperCase().charCodeAt(0) - 65;
    if (idx >= 0 && idx < options.length) {
      return [idx];
    }
  }

  return [];
}

export function repairChoiceOptionsAndKey(item: AssessmentItem): AssessmentItem {
  if (item.type !== 'mcq' && item.type !== 'multi_response') {
    return item;
  }

  const rawOptions = Array.isArray(item.options) ? item.options : [];
  const rawKeys = Array.isArray(item.correctIndices) ? item.correctIndices : [];
  const seen = new Set<string>();
  const options: string[] = [];
  const origToNew = new Map<number, number>();

  rawOptions.forEach((rawOpt, origIdx) => {
    const text = String(rawOpt ?? '').trim();
    if (!text) return;
    if (GIVEAWAY_OPTION_REGEX.test(text)) return;
    if (PLACEHOLDER_OPTION_REGEX.test(text)) return;
    const lower = text.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    origToNew.set(origIdx, options.length);
    options.push(text);
  });

  const mappedKeys = rawKeys
    .map(k => (Number.isInteger(k) ? origToNew.get(k) : undefined))
    .filter((k): k is number => typeof k === 'number' && k >= 0 && k < options.length);

  let correctIndices = Array.from(new Set(mappedKeys)).sort((a, b) => a - b);
  if (correctIndices.length === 0 && options.length >= 2) {
    correctIndices = inferChoiceIndicesFromModelAnswer(
      options,
      item.modelAnswer,
      item.explanation
    );
  }
  if (item.type === 'mcq' && correctIndices.length > 1) {
    correctIndices = [correctIndices[0]];
  }

  const missingRealDistractors = options.length < 2 || options.length < 4;
  const missingValidKey = correctIndices.length === 0;
  const needsAiRepair = options.length < 2 || missingValidKey || missingRealDistractors;

  const reasons: string[] = [];
  if (options.length < 2) reasons.push('fewer than 2 valid options');
  else if (options.length < 4) reasons.push(`only ${options.length}/4 authentic distractors`);
  if (missingValidKey) reasons.push('no verifiable answer key');

  return {
    ...item,
    options,
    correctIndices,
    needsAiRepair,
    repairReason: needsAiRepair ? reasons.join('; ') : undefined,
  };
}

export function rebalanceRubricWeights(
  rubric: AssessmentRubricCriterion[] | undefined
): AssessmentRubricCriterion[] {
  const list = Array.isArray(rubric) ? rubric : [];
  if (list.length === 0) return [];
  const balanced = rebalanceWeightsToTarget(
    list.map(r => Number(r.weightPercent) || 0),
    100
  );
  return list.map((r, idx) => ({
    ...r,
    weightPercent: balanced[idx],
  }));
}

export function hasStage4WeightMismatch(assessments: AssessmentPlan): boolean {
  const items = Array.isArray(assessments.items) ? assessments.items : [];
  const declaredK = Number(assessments.knowledgeWeightPercent);
  const declaredP = Number(assessments.practicalWeightPercent);
  const passReq = Number(assessments.passRequirementPercent);

  if (!Number.isFinite(passReq) || passReq < 1 || passReq > 100) {
    return true;
  }
  if (!Number.isFinite(declaredK) || !Number.isFinite(declaredP) || declaredK + declaredP !== 100) {
    return true;
  }
  if (items.length === 0) {
    return false;
  }

  const actualK = items
    .filter(it => it.assessmentDomain === 'knowledge')
    .reduce((s, it) => s + (Number(it.weightingPercent) || 0), 0);
  const actualP = items
    .filter(it => it.assessmentDomain === 'practical')
    .reduce((s, it) => s + (Number(it.weightingPercent) || 0), 0);
  const totalItemsW = actualK + actualP;

  return (
    Math.round(totalItemsW * 10) / 10 !== 100 ||
    Math.round(actualK * 10) / 10 !== declaredK ||
    Math.round(actualP * 10) / 10 !== declaredP
  );
}

export function rebalanceStage4Weights(assessments: AssessmentPlan): AssessmentPlan {
  const rawPass = Number(assessments.passRequirementPercent);
  const passRequirementPercent =
    Number.isFinite(rawPass) && rawPass >= 1 && rawPass <= 100 ? Math.round(rawPass) : 70;

  const items = (Array.isArray(assessments.items) ? assessments.items : []).map(it => ({
    ...it,
    weightingPercent: Number.isFinite(Number(it.weightingPercent))
      ? Math.max(0, Math.round(Number(it.weightingPercent)))
      : 10,
  }));

  let knowledgeWeightPercent = Number(assessments.knowledgeWeightPercent);
  let practicalWeightPercent = Number(assessments.practicalWeightPercent);

  if (items.length === 0) {
    if (!Number.isFinite(knowledgeWeightPercent) || knowledgeWeightPercent < 0 || knowledgeWeightPercent > 100) {
      knowledgeWeightPercent = 40;
    } else {
      knowledgeWeightPercent = Math.round(knowledgeWeightPercent);
    }
    practicalWeightPercent = 100 - knowledgeWeightPercent;
  } else {
    const kItems = items.filter(it => it.assessmentDomain === 'knowledge');
    const pItems = items.filter(it => it.assessmentDomain === 'practical');

    if (kItems.length > 0 && pItems.length > 0) {
      const minK = Math.min(99, kItems.length);
      const minP = Math.min(99, pItems.length);
      if (
        !Number.isFinite(knowledgeWeightPercent) ||
        !Number.isFinite(practicalWeightPercent) ||
        knowledgeWeightPercent + practicalWeightPercent !== 100 ||
        knowledgeWeightPercent < minK ||
        practicalWeightPercent < minP
      ) {
        const rawSum =
          (Number.isFinite(knowledgeWeightPercent) && knowledgeWeightPercent > 0 ? knowledgeWeightPercent : 40) +
          (Number.isFinite(practicalWeightPercent) && practicalWeightPercent > 0 ? practicalWeightPercent : 60);
        const preferredK =
          Number.isFinite(knowledgeWeightPercent) && knowledgeWeightPercent > 0 && rawSum > 0
            ? Math.round((knowledgeWeightPercent / rawSum) * 100)
            : 40;
        knowledgeWeightPercent = Math.max(minK, Math.min(100 - minP, preferredK));
        practicalWeightPercent = 100 - knowledgeWeightPercent;
      }

      const kBalanced = rebalanceWeightsToTarget(
        kItems.map(it => it.weightingPercent),
        knowledgeWeightPercent
      );
      const pBalanced = rebalanceWeightsToTarget(
        pItems.map(it => it.weightingPercent),
        practicalWeightPercent
      );
      kItems.forEach((it, idx) => {
        it.weightingPercent = kBalanced[idx];
      });
      pItems.forEach((it, idx) => {
        it.weightingPercent = pBalanced[idx];
      });
    } else if (kItems.length > 0) {
      knowledgeWeightPercent = 100;
      practicalWeightPercent = 0;
      const kBalanced = rebalanceWeightsToTarget(
        kItems.map(it => it.weightingPercent),
        100
      );
      kItems.forEach((it, idx) => {
        it.weightingPercent = kBalanced[idx];
      });
    } else if (pItems.length > 0) {
      knowledgeWeightPercent = 0;
      practicalWeightPercent = 100;
      const pBalanced = rebalanceWeightsToTarget(
        pItems.map(it => it.weightingPercent),
        100
      );
      pItems.forEach((it, idx) => {
        it.weightingPercent = pBalanced[idx];
      });
    }
  }

  const rawSummary = String(assessments.strategySummary || '').trim();
  const strategySummary = rawSummary
    ? rawSummary.replace(
        /pass\s*(?:mark|requirement|threshold)?\s*(?:of|is|:)?\s*\d{1,3}%/i,
        `pass mark of ${passRequirementPercent}%`
      )
    : `Balanced assessment strategy combining ${knowledgeWeightPercent}% knowledge evaluation and ${practicalWeightPercent}% practical application (total 100%), with a pass threshold of ${passRequirementPercent}%.`;

  return {
    ...assessments,
    strategySummary,
    passRequirementPercent,
    knowledgeWeightPercent,
    practicalWeightPercent,
    items,
  };
}

export function buildStarterAssessments(project: CourseProject): AssessmentItem[] {
  const courseOutcomes = project.outcomes?.courseOutcomes || [];
  const moduleOutcomes = project.outcomes?.moduleOutcomes || [];
  const allOutcomes = [...courseOutcomes, ...moduleOutcomes];
  const firstModuleId = project.curriculum?.modules?.[0]?.id;
  const allIds = allOutcomes.map(o => o.id);
  const knowledgeIds = allIds.length > 1 ? allIds.slice(0, Math.ceil(allIds.length / 2)) : allIds;
  const practicalIds = allIds;

  return [
    {
      id: generateUniqueId('assess'),
      ...(firstModuleId ? { moduleId: firstModuleId } : {}),
      title: 'Knowledge Check: Core Principles & Workplace Decisions',
      type: 'mcq',
      assessmentDomain: 'knowledge',
      classification: 'formative',
      outcomeIds: knowledgeIds,
      weightingPercent: 40,
      durationMinutes: 20,
      objective: 'Verify foundational comprehension and workplace decision accuracy across target outcomes.',
      instructions: 'Select the best response for the workplace scenario below.',
      promptOrQuestion: `In applying ${project.brief?.title || 'this programme'} within your workplace, which immediate action best aligns with verified standards and operational controls?`,
      options: [
        'Verify applicable requirements, apply documented controls, and confirm accuracy before proceeding',
        'Bypass verification steps whenever deadlines feel urgent',
        'Rely solely on informal assumptions without recording decisions',
        'Defer all operational checks indefinitely without escalation',
      ],
      correctIndices: [0],
      modelAnswer:
        'Option A is correct because verified workplace execution requires checking requirements, applying controls, and documenting accuracy before proceeding.',
      explanation:
        'Assesses foundational operational judgment and contrasts compliant execution against common workplace shortcuts.',
      feedbackCorrect:
        'Correct — verifying requirements and documenting controls ensures consistent, compliant workplace performance.',
      feedbackIncorrect:
        'Review the core principles in Module 1 and ensure controls are verified before action.',
      markingGuide: 'Award full marks when Option A is selected and rationale aligns with documented workplace standards.',
      rubric: [],
    },
    {
      id: generateUniqueId('assess'),
      ...(firstModuleId ? { moduleId: firstModuleId } : {}),
      title: 'Summative Practical Workplace Application Task',
      type: 'practical_task',
      assessmentDomain: 'practical',
      classification: 'summative',
      outcomeIds: practicalIds,
      weightingPercent: 60,
      durationMinutes: 40,
      objective: 'Demonstrate applied workplace competence across the programme learning outcomes.',
      instructions: 'Complete the structured workplace task below using documented evidence from your operational context.',
      promptOrQuestion: `Analyse a realistic workplace challenge related to ${project.brief?.title || 'the course topic'}, apply the core methodology taught across the modules, and produce an actionable implementation summary with risk and quality controls.`,
      modelAnswer:
        'A complete submission diagnoses root causes, applies structured course practices step by step, addresses governance/safety constraints, and defines measurable verification checks.',
      explanation:
        'Evaluates transfer of learning to authentic workplace execution across higher-order cognitive and practical outcomes.',
      feedbackCorrect:
        'Strong practical execution — your response integrates accurate analysis, structured methodology, and clear verification controls.',
      feedbackIncorrect:
        'Expand your response to clearly connect root-cause analysis, step-by-step execution, and measurable quality/compliance checks.',
      markingGuide:
        'Assess candidate evidence against the 3-criterion weighted rubric below (minimum pass threshold required).',
      rubric: [
        {
          criterion: 'Diagnostic & Contextual Accuracy',
          weightPercent: 35,
          competentStandard: 'Accurately identifies workplace requirements, risks, and constraints.',
          notYetCompetentIndicator: 'Misidentifies key requirements or omits critical contextual constraints.',
        },
        {
          criterion: 'Practical Method Execution',
          weightPercent: 40,
          competentStandard: 'Applies structured procedures cleanly with verifiable, practical steps.',
          notYetCompetentIndicator: 'Steps are vague, incomplete, or inconsistent with course standards.',
        },
        {
          criterion: 'Governance, Ethics & Quality Controls',
          weightPercent: 25,
          competentStandard: 'Embeds accountability, documentation, and safety/compliance checks.',
          notYetCompetentIndicator: 'Omits oversight, documentation, or regulatory safeguards.',
        },
      ],
    },
  ];
}

const PRACTICAL_ITEM_TYPES = new Set([
  'practical_task',
  'competency_demo',
  'case_study',
  'branching_scenario',
  'problem_solving',
]);

function isPracticalItem(item: AssessmentItem): boolean {
  return item.assessmentDomain === 'practical' || PRACTICAL_ITEM_TYPES.has(item.type);
}

function buildDefaultPracticalRubric(): AssessmentRubricCriterion[] {
  return [
    {
      criterion: 'Diagnostic & Contextual Accuracy',
      weightPercent: 25,
      competentStandard: 'Accurately identifies workplace requirements, risks, and constraints.',
      notYetCompetentIndicator: 'Misidentifies key requirements or omits critical contextual constraints.',
    },
    {
      criterion: 'Practical Method Execution',
      weightPercent: 25,
      competentStandard: 'Applies structured procedures cleanly with verifiable, practical steps.',
      notYetCompetentIndicator: 'Steps are vague, incomplete, or inconsistent with course standards.',
    },
    {
      criterion: 'Verification & Error Handling',
      weightPercent: 25,
      competentStandard: 'Applies documented verification checks and escalates or corrects errors systematically.',
      notYetCompetentIndicator: 'Skips verification checks or fails to address exceptions.',
    },
    {
      criterion: 'Governance, Ethics & Compliance',
      weightPercent: 25,
      competentStandard: 'Embeds accountability, documentation, and regulatory/POPIA safeguards.',
      notYetCompetentIndicator: 'Omits oversight, documentation, or regulatory safeguards.',
    },
  ];
}

function ensureItemEvidenceAndRubric(item: AssessmentItem): AssessmentItem {
  const next = { ...item };
  const isChoice = next.type === 'mcq' || next.type === 'multi_response';

  if (!next.modelAnswer || !next.modelAnswer.trim()) {
    if (
      isChoice &&
      Array.isArray(next.options) &&
      next.options.length >= 2 &&
      Array.isArray(next.correctIndices) &&
      next.correctIndices.length > 0
    ) {
      const selected = next.correctIndices
        .map(idx => next.options?.[idx])
        .filter((val): val is string => Boolean(val));
      if (selected.length > 0) {
        next.modelAnswer = `Correct response: ${selected.join('; ')}.${
          next.explanation?.trim() ? ` ${next.explanation.trim()}` : ''
        }`;
      }
    } else if (!isChoice && next.markingGuide?.trim()) {
      next.modelAnswer = next.markingGuide.trim();
    }
  }

  if (!next.markingGuide || !next.markingGuide.trim()) {
    if (isChoice && Array.isArray(next.correctIndices) && next.correctIndices.length > 0) {
      const letters = next.correctIndices
        .map(idx => String.fromCharCode(65 + idx))
        .join(', ');
      next.markingGuide = `Award full marks when Option ${letters} is selected.`;
    } else if (!isChoice && Array.isArray(next.rubric) && next.rubric.length > 0) {
      next.markingGuide =
        'Evaluate candidate submission against the 100%-weighted rubric criteria below.';
    }
  }

  if (isPracticalItem(next)) {
    const existingRubric = Array.isArray(next.rubric) ? next.rubric : [];
    if (existingRubric.length === 0) {
      next.rubric = buildDefaultPracticalRubric();
    } else {
      const total = existingRubric.reduce((s, r) => s + (Number(r.weightPercent) || 0), 0);
      if (Math.round(total) !== 100) {
        next.rubric = rebalanceRubricWeights(existingRubric);
      }
    }
  }

  return next;
}

function generateDistinctOutcomeSubsets(
  preferredIds: string[],
  globalPoolIds: string[],
  countNeeded: number
): string[][] {
  const uniquePreferred = Array.from(new Set(preferredIds.filter(Boolean)));
  const uniqueGlobal = Array.from(new Set([...uniquePreferred, ...globalPoolIds.filter(Boolean)]));
  if (uniqueGlobal.length === 0) return Array.from({ length: countNeeded }, () => []);

  const candidates: string[][] = [];
  const seen = new Set<string>();
  const pushCandidate = (ids: string[]) => {
    const clean = Array.from(new Set(ids.filter(Boolean)));
    if (clean.length === 0) return;
    const key = [...clean].sort().join('|');
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(clean);
    }
  };

  // 1. Singletons prioritizing module-specific outcomes first
  for (const id of uniqueGlobal) pushCandidate([id]);
  // 2. Pairs prioritizing preferred module outcomes paired with other outcomes
  for (let i = 0; i < uniqueGlobal.length; i++) {
    for (let j = i + 1; j < uniqueGlobal.length; j++) {
      pushCandidate([uniqueGlobal[i], uniqueGlobal[j]]);
      if (candidates.length >= Math.max(countNeeded * 2, 24)) break;
    }
    if (candidates.length >= Math.max(countNeeded * 2, 24)) break;
  }
  // 3. Triples if needed for very large courses
  if (candidates.length < countNeeded && uniqueGlobal.length >= 3) {
    for (let i = 0; i < uniqueGlobal.length; i++) {
      for (let j = i + 1; j < uniqueGlobal.length; j++) {
        for (let k = j + 1; k < uniqueGlobal.length; k++) {
          pushCandidate([uniqueGlobal[i], uniqueGlobal[j], uniqueGlobal[k]]);
          if (candidates.length >= countNeeded * 2) break;
        }
        if (candidates.length >= countNeeded * 2) break;
      }
      if (candidates.length >= countNeeded * 2) break;
    }
  }

  const out: string[][] = [];
  for (let i = 0; i < countNeeded; i++) {
    out.push(candidates[i % candidates.length]);
  }
  return out;
}

function cleanSyntheticCoverageChecks(
  coverageChecks: CourseProject['curriculum']['coverageChecks'],
  modules: CourseProject['curriculum']['modules']
): CourseProject['curriculum']['coverageChecks'] {
  if (!Array.isArray(coverageChecks)) return [];
  return coverageChecks.map((cov, idx) => {
    const covText = `${cov.notes || ''} ${cov.mappedLocation || ''}`;
    const isSyntheticMarker =
      /mapped\s*[–-]\s*imported directly/i.test(covText) ||
      /imported directly from uploaded word template/i.test(covText);
    if (!isSyntheticMarker) return cov;

    const topicLower = String(cov.originalTopic || '').toLowerCase();
    const matchedMod =
      modules.find(m =>
        topicLower &&
        (m.title.toLowerCase().includes(topicLower.slice(0, 18)) ||
          m.topics.some(
            t =>
              t.title.toLowerCase().includes(topicLower.slice(0, 18)) ||
              t.subtopics.some(st => st.toLowerCase().includes(topicLower.slice(0, 18)))
          ) ||
          m.lessons.some(l => l.title.toLowerCase().includes(topicLower.slice(0, 18))))
      ) || modules[idx % Math.max(1, modules.length)];

    if (!matchedMod) {
      return {
        ...cov,
        status: 'mapped' as const,
        mappedLocation: 'Curriculum Plan Verified',
        notes: `Verified curriculum alignment for "${cov.originalTopic || 'topic'}".`,
      };
    }

    const firstLesson = matchedMod.lessons?.[0];
    return {
      ...cov,
      status: 'mapped' as const,
      mappedLocation: firstLesson
        ? `Module ${matchedMod.order}: ${matchedMod.title} — ${firstLesson.title}`
        : `Module ${matchedMod.order}: ${matchedMod.title}`,
      notes: `Aligned to Module ${matchedMod.order} (${matchedMod.title}) curriculum outcomes and lesson plan.`,
    };
  });
}

function pickBestItemIndexForOutcome(
  out: LearningOutcome,
  items: AssessmentItem[],
  fallbackCursor: number
): number {
  if (items.length === 0) return -1;
  const prefersPractical = HIGHER_ORDER_BLOOM.has(out.bloomLevel);

  if (out.moduleId) {
    if (prefersPractical) {
      const idx = items.findIndex(
        it => it.moduleId === out.moduleId && isPracticalItem(it)
      );
      if (idx >= 0) return idx;
    }
    const modIdx = items.findIndex(it => it.moduleId === out.moduleId);
    if (modIdx >= 0) return modIdx;
  }

  if (prefersPractical) {
    const practicalIdx = items.findIndex(it => isPracticalItem(it));
    if (practicalIdx >= 0) return practicalIdx;
  }

  return fallbackCursor % items.length;
}

function isNotApplicableModuleLabel(title?: string, purpose?: string): boolean {
  const isNa = (val?: string) => {
    const clean = String(val || '').trim().toLowerCase().replace(/[.:\s]+$/, '');
    return clean === 'not applicable' || clean === 'n/a' || clean === 'na' || clean === 'none';
  };
  return isNa(title) || (Boolean(purpose?.trim()) && isNa(purpose));
}

export function autoFixStage4Assessments(
  project: CourseProject,
  options?: {
    createStarterIfEmpty?: boolean;
    rebalanceWeights?: boolean;
    alignTo100?: boolean;
  }
): CourseProject {
  const alignTo100 = Boolean(options?.alignTo100);
  const courseOutcomes = project.outcomes?.courseOutcomes || [];
  const moduleOutcomes = project.outcomes?.moduleOutcomes || [];
  const allOutcomes = [...courseOutcomes, ...moduleOutcomes];
  const validOutcomeIds = new Set(allOutcomes.map(o => o.id));
  const courseOutcomeIds = courseOutcomes.map(c => c.id);
  const allOutcomeIds = allOutcomes.map(o => o.id);

  // Build quick lookup of Stage 5 stub vs authored lessons so we never falsify real stubs,
  // while clearing stale curriculum pl.needsAuthoring when Stage 5 content is already authored.
  const stubLessonPlanIds = new Set<string>();
  const stubLessonTitleKeys = new Set<string>();
  const authoredLessonPlanIds = new Set<string>();
  const authoredLessonTitleKeys = new Set<string>();

  for (const cm of project.content?.modules || []) {
    if (isNotApplicableModuleLabel(cm.title)) continue;
    for (const gl of cm.lessons || []) {
      const titleKey = normalizeTitleKey(gl.title);
      if (gl.needsAuthoring) {
        if (gl.lessonPlanId) stubLessonPlanIds.add(gl.lessonPlanId);
        if (gl.id) stubLessonPlanIds.add(gl.id);
        if (titleKey) stubLessonTitleKeys.add(titleKey);
      } else if (String(gl.explanation || '').trim().length >= 80) {
        if (gl.lessonPlanId) authoredLessonPlanIds.add(gl.lessonPlanId);
        if (titleKey) authoredLessonTitleKeys.add(titleKey);
      }
    }
  }

  // 1. Repair curriculum modules (dropping empty Not Applicable modules) & lessons so no outcome stays untaught
  let nextCurriculumModules = (project.curriculum?.modules || [])
    .filter(pm => !isNotApplicableModuleLabel(pm.title, pm.purpose))
    .map(pm => ({
      ...pm,
      lessons: Array.isArray(pm.lessons) ? pm.lessons.map(l => ({ ...l })) : [],
    }));

  if (nextCurriculumModules.length === 0 && allOutcomes.length > 0) {
    nextCurriculumModules = [
      {
        id: generateUniqueId('mod'),
        order: 1,
        title: project.brief?.title ? `${project.brief.title} — Core Module` : 'Module 1: Core Foundations',
        purpose: 'Foundational module supporting programme learning outcomes.',
        objectives: ['Apply core foundational principles in workplace contexts.'],
        competencies: ['Foundational Operational Execution'],
        topics: [],
        lessons: [],
      },
    ];
  }

  const validModuleIds = new Set(nextCurriculumModules.map(m => m.id));
  const orphanedModuleOutcomes = moduleOutcomes.filter(
    mo => !mo.moduleId || !validModuleIds.has(mo.moduleId)
  );

  // Track global lesson signature counts across the course to prevent boilerplate (>3 identical sets)
  const usedSignatures = new Map<string, number>();

  const isPlannedLessonStub = (pl: { id: string; title: string; needsAuthoring?: boolean }) => {
    const titleKey = normalizeTitleKey(pl.title);
    if (stubLessonPlanIds.has(pl.id) || (titleKey && stubLessonTitleKeys.has(titleKey))) {
      return true;
    }
    const confirmedAuthoredInContent =
      authoredLessonPlanIds.has(pl.id) || (titleKey && authoredLessonTitleKeys.has(titleKey));
    if (confirmedAuthoredInContent) {
      return false;
    }
    return Boolean(pl.needsAuthoring);
  };

  nextCurriculumModules = nextCurriculumModules.map((pm, modIdx) => {
    const modSpecificMos = moduleOutcomes.filter(mo => mo.moduleId === pm.id);
    const assignedMos =
      modIdx === 0 ? [...modSpecificMos, ...orphanedModuleOutcomes] : modSpecificMos;
    const assignedMoIds = assignedMos.map(m => m.id);
    const preferredPool = Array.from(
      new Set(assignedMoIds.length > 0 ? [...assignedMoIds, ...courseOutcomeIds] : courseOutcomeIds)
    );
    const candidateSubsets = generateDistinctOutcomeSubsets(
      preferredPool,
      allOutcomeIds,
      Math.max(pm.lessons.length, 4)
    );
    let subsetCursor = 0;

    const pickNonBoilerplateSubset = (): string[] => {
      for (let attempt = 0; attempt < candidateSubsets.length; attempt++) {
        const sub = candidateSubsets[(subsetCursor + attempt) % candidateSubsets.length];
        const sig = [...sub].sort().join('|');
        if ((usedSignatures.get(sig) || 0) < 2) {
          subsetCursor = (subsetCursor + attempt + 1) % candidateSubsets.length;
          usedSignatures.set(sig, (usedSignatures.get(sig) || 0) + 1);
          return sub;
        }
      }
      const fallbackSub = candidateSubsets[subsetCursor % candidateSubsets.length] || preferredPool;
      subsetCursor++;
      const sig = [...fallbackSub].sort().join('|');
      usedSignatures.set(sig, (usedSignatures.get(sig) || 0) + 1);
      return fallbackSub;
    };

    let nextLessons = pm.lessons.map(pl => {
      const isStub = isPlannedLessonStub(pl);
      if (isStub) {
        return { ...pl };
      }
      const basePl =
        pl.needsAuthoring &&
        (authoredLessonPlanIds.has(pl.id) ||
          (normalizeTitleKey(pl.title) && authoredLessonTitleKeys.has(normalizeTitleKey(pl.title))))
          ? { ...pl, needsAuthoring: false, needsAuthoringReason: undefined }
          : { ...pl };

      const cleaned = Array.isArray(basePl.outcomeIds)
        ? Array.from(new Set(basePl.outcomeIds.filter(id => validOutcomeIds.has(id))))
        : [];
      if (cleaned.length > 0) {
        const sig = [...cleaned].sort().join('|');
        const currentSigCount = usedSignatures.get(sig) || 0;
        if (currentSigCount < 3 || allOutcomeIds.length <= 1) {
          usedSignatures.set(sig, currentSigCount + 1);
          return { ...basePl, outcomeIds: cleaned };
        }
        // Existing mapping exceeds boilerplate threshold (>3 identical signatures) -> diversify
        return { ...basePl, outcomeIds: pickNonBoilerplateSubset() };
      }
      return {
        ...basePl,
        outcomeIds: pickNonBoilerplateSubset(),
      };
    });

    if (nextLessons.length === 0 && (preferredPool.length > 0 || allOutcomeIds.length > 0)) {
      nextLessons = [
        {
          id: generateUniqueId('lesson'),
          title: `${pm.title} — Core Learning Activity`,
          durationMinutes: 30,
          purpose: 'Core learning activity supporting module learning outcomes.',
          keyTerms: [],
          outcomeIds: pickNonBoilerplateSubset(),
        },
      ];
    }

    // Ensure every outcome assigned to this module is taught by at least one authored lesson in the module
    const authoredLessons = nextLessons.filter(l => !isPlannedLessonStub(l));
    if (authoredLessons.length > 0) {
      const coveredInMod = new Set(authoredLessons.flatMap(l => l.outcomeIds || []));
      const missingInMod = assignedMoIds.filter(id => !coveredInMod.has(id));
      if (missingInMod.length > 0) {
        let distributeIdx = 0;
        for (const missingId of missingInMod) {
          const targetLesson = authoredLessons[distributeIdx % authoredLessons.length];
          targetLesson.outcomeIds = Array.from(
            new Set([...(targetLesson.outcomeIds || []), missingId])
          );
          distributeIdx++;
        }
      }
    }

    return {
      ...pm,
      lessons: nextLessons,
    };
  });

  // Ensure every course-level outcome is linked to at least one authored lesson if authored lessons exist
  const allAuthoredLessons: Array<{ modIdx: number; lessonIdx: number }> = [];
  nextCurriculumModules.forEach((m, modIdx) => {
    m.lessons.forEach((l, lessonIdx) => {
      if (!isPlannedLessonStub(l)) {
        allAuthoredLessons.push({ modIdx, lessonIdx });
      }
    });
  });

  if (allAuthoredLessons.length > 0) {
    const allPlannedLinked = new Set(
      allAuthoredLessons.flatMap(({ modIdx, lessonIdx }) =>
        nextCurriculumModules[modIdx].lessons[lessonIdx].outcomeIds || []
      )
    );
    const missingCourseIds = courseOutcomeIds.filter(id => !allPlannedLinked.has(id));
    missingCourseIds.forEach((cid, idx) => {
      const loc = allAuthoredLessons[idx % allAuthoredLessons.length];
      const target = nextCurriculumModules[loc.modIdx].lessons[loc.lessonIdx];
      nextCurriculumModules[loc.modIdx].lessons[loc.lessonIdx] = {
        ...target,
        outcomeIds: Array.from(new Set([...(target.outcomeIds || []), cid])),
      };
    });
  }

  // Re-check for any boilerplate collisions introduced by missingInMod merging when >=2 outcomes exist
  if (allOutcomeIds.length >= 2) {
    const sigBuckets = new Map<string, Array<{ modIdx: number; lessonIdx: number }>>();
    nextCurriculumModules.forEach((m, modIdx) => {
      m.lessons.forEach((l, lessonIdx) => {
        if (isPlannedLessonStub(l)) return;
        const ids = (l.outcomeIds || []).filter(id => validOutcomeIds.has(id));
        if (ids.length === 0) return;
        const sig = [...ids].sort().join('|');
        const list = sigBuckets.get(sig) || [];
        list.push({ modIdx, lessonIdx });
        sigBuckets.set(sig, list);
      });
    });

    for (const [oldSig, refs] of sigBuckets.entries()) {
      if (refs.length > 3) {
        const distinctPool = generateDistinctOutcomeSubsets(
          allOutcomeIds,
          allOutcomeIds,
          refs.length + 4
        );
        for (let i = 3; i < refs.length; i++) {
          const { modIdx, lessonIdx } = refs[i];
          const target = nextCurriculumModules[modIdx].lessons[lessonIdx];
          const baseIds = target.outcomeIds || [];
          const extra = allOutcomeIds.find(id => !baseIds.includes(id));
          let replaced = false;
          if (extra) {
            const candidate = [...baseIds, extra];
            const newSig = [...candidate].sort().join('|');
            if ((sigBuckets.get(newSig)?.length || 0) < 3) {
              target.outcomeIds = candidate;
              sigBuckets.set(newSig, [...(sigBuckets.get(newSig) || []), { modIdx, lessonIdx }]);
              replaced = true;
            }
          }
          if (!replaced) {
            const otherLessonsInMod = nextCurriculumModules[modIdx].lessons.filter(
              (_, lIdx) => lIdx !== lessonIdx
            );
            const coveredBySiblings = new Set(otherLessonsInMod.flatMap(s => s.outcomeIds || []));
            const alt = distinctPool.find(sub => {
              const sSig = [...sub].sort().join('|');
              if (sSig === oldSig || (sigBuckets.get(sSig)?.length || 0) >= 3) return false;
              const modMissingIfChanged = baseIds.filter(
                id => !sub.includes(id) && !coveredBySiblings.has(id)
              );
              return modMissingIfChanged.length === 0;
            });
            if (alt) {
              const altSig = [...alt].sort().join('|');
              target.outcomeIds = alt;
              sigBuckets.set(altSig, [...(sigBuckets.get(altSig) || []), { modIdx, lessonIdx }]);
            }
          }
        }
      }
    }
  }

  const nextCoverageChecks = cleanSyntheticCoverageChecks(
    project.curriculum?.coverageChecks,
    nextCurriculumModules
  );

  // 2. Sync Stage 5 content.modules so moduleId/lessonPlanId links & outcomes mirror curriculum.modules cleanly
  const contentSignatures = new Map<string, number>();
  const nextContentModules = (project.content?.modules || [])
    .filter(gm => !isNotApplicableModuleLabel(gm.title))
    .map(gm => {
      const matchingPm =
        nextCurriculumModules.find(pm => pm.id === gm.moduleId) ||
        nextCurriculumModules.find(pm => pm.order === gm.moduleNumber) ||
        nextCurriculumModules.find(
          pm => normalizeTitleKey(pm.title) && normalizeTitleKey(pm.title) === normalizeTitleKey(gm.title)
        ) ||
        nextCurriculumModules[0];
      const pmLessons = matchingPm?.lessons || [];
      const fallbackModIds = Array.from(
        new Set([...pmLessons.flatMap(l => l.outcomeIds || []), ...courseOutcomeIds])
      ).filter(id => validOutcomeIds.has(id));
      const extraSubsets = generateDistinctOutcomeSubsets(
        fallbackModIds,
        allOutcomeIds,
        Math.max((gm.lessons || []).length, 4)
      );
      let extraCursor = 0;

      const nextGenLessons = (gm.lessons || []).map(gl => {
        const matchingPl =
          pmLessons.find(pl => gl.lessonPlanId && pl.id === gl.lessonPlanId) ||
          pmLessons.find(
            pl => normalizeTitleKey(pl.title) && normalizeTitleKey(pl.title) === normalizeTitleKey(gl.title)
          );
        const repairedPlanId = matchingPl?.id || gl.lessonPlanId;

        if (gl.needsAuthoring) {
          return {
            ...gl,
            ...(repairedPlanId ? { lessonPlanId: repairedPlanId } : {}),
          };
        }

        const cleanedGl = Array.isArray(gl.outcomeIds)
          ? Array.from(new Set(gl.outcomeIds.filter(id => validOutcomeIds.has(id))))
          : [];
        const plannedIds = (matchingPl?.outcomeIds || []).filter(id => validOutcomeIds.has(id));

        let chosen =
          plannedIds.length > 0
            ? plannedIds
            : cleanedGl.length > 0
            ? cleanedGl
            : extraSubsets[extraCursor++ % extraSubsets.length] || fallbackModIds;
        if (cleanedGl.length > 0 && plannedIds.length > 0) {
          const glSig = [...cleanedGl].sort().join('|');
          if ((contentSignatures.get(glSig) || 0) < 3 && !alignTo100) {
            chosen = Array.from(new Set([...cleanedGl, ...plannedIds]));
          } else {
            chosen = plannedIds;
          }
        }
        const finalSig = [...chosen].sort().join('|');
        contentSignatures.set(finalSig, (contentSignatures.get(finalSig) || 0) + 1);

        return {
          ...gl,
          ...(repairedPlanId ? { lessonPlanId: repairedPlanId } : {}),
          outcomeIds: chosen,
        };
      });

      return {
        ...gm,
        ...(matchingPm ? { moduleId: matchingPm.id } : {}),
        lessons: nextGenLessons,
      };
    });

  // 3. Repair assessment items deterministically without regenerating or discarding approved items:
  // strip stale outcome IDs, deduplicate/clean MCQ options & keys (without synthetic padding),
  // rebalance rubrics, and map outcomes.
  let nextItems: AssessmentItem[] = (project.assessments?.items || []).map(item => {
    const cleanedOutcomeIds = Array.isArray(item.outcomeIds)
      ? Array.from(new Set(item.outcomeIds.filter(id => validOutcomeIds.has(id))))
      : [];
    const fixedChoice = repairChoiceOptionsAndKey(item);
    return ensureItemEvidenceAndRubric({
      ...fixedChoice,
      outcomeIds: cleanedOutcomeIds,
    });
  });

  if (
    nextItems.length === 0 &&
    (options?.createStarterIfEmpty || alignTo100) &&
    allOutcomes.length > 0
  ) {
    nextItems = buildStarterAssessments({
      ...project,
      curriculum: {
        ...project.curriculum,
        modules: nextCurriculumModules,
      },
    }).map(ensureItemEvidenceAndRubric);
  }

  // If alignTo100 and any higher-order outcome exists without any practical item at all, scaffold a practical task
  const hasAnyHigherOrder = allOutcomes.some(o => HIGHER_ORDER_BLOOM.has(o.bloomLevel));
  if (
    alignTo100 &&
    hasAnyHigherOrder &&
    nextItems.length > 0 &&
    !nextItems.some(isPracticalItem)
  ) {
    const starterPractical = buildStarterAssessments({
      ...project,
      curriculum: { ...project.curriculum, modules: nextCurriculumModules },
    })[1];
    if (starterPractical) {
      nextItems.push(
        ensureItemEvidenceAndRubric({
          ...starterPractical,
          outcomeIds: allOutcomes
            .filter(o => HIGHER_ORDER_BLOOM.has(o.bloomLevel))
            .map(o => o.id),
        })
      );
    }
  }

  if (nextItems.length > 0 && allOutcomes.length > 0) {
    let cursor = 0;
    for (const out of allOutcomes) {
      const mapped = nextItems.filter(
        it => Array.isArray(it.outcomeIds) && it.outcomeIds.includes(out.id)
      );
      if (mapped.length === 0) {
        const idx = pickBestItemIndexForOutcome(out, nextItems, cursor++);
        if (idx >= 0) {
          nextItems[idx] = {
            ...nextItems[idx],
            outcomeIds: Array.from(new Set([...(nextItems[idx].outcomeIds || []), out.id])),
          };
        }
      } else if (
        HIGHER_ORDER_BLOOM.has(out.bloomLevel) &&
        !mapped.some(isPracticalItem)
      ) {
        const practicalIdx =
          (out.moduleId &&
            nextItems.findIndex(it => it.moduleId === out.moduleId && isPracticalItem(it))) ||
          -1;
        const resolvedIdx =
          practicalIdx >= 0 ? practicalIdx : nextItems.findIndex(it => isPracticalItem(it));
        if (resolvedIdx >= 0) {
          nextItems[resolvedIdx] = {
            ...nextItems[resolvedIdx],
            outcomeIds: Array.from(
              new Set([...(nextItems[resolvedIdx].outcomeIds || []), out.id])
            ),
          };
        }
      }
    }

    // Ensure no assessment item remains completely unmapped
    nextItems = nextItems.map(item => {
      if (item.outcomeIds.length > 0) return item;
      const modMatch =
        (item.moduleId && allOutcomes.find(o => o.moduleId === item.moduleId)) || allOutcomes[0];
      return {
        ...item,
        outcomeIds: modMatch ? [modMatch.id] : [],
      };
    });
  }

  let nextAssessments: AssessmentPlan = {
    ...project.assessments,
    items: nextItems,
    approval: project.assessments?.approval || { approved: false },
  };

  if ((options?.rebalanceWeights ?? true) && hasStage4WeightMismatch(nextAssessments)) {
    nextAssessments = rebalanceStage4Weights(nextAssessments);
  }

  const sigs = computeUpstreamStageSignatures(project);
  const updatedProject: CourseProject = {
    ...project,
    curriculum: {
      ...project.curriculum,
      modules: nextCurriculumModules,
      coverageChecks: nextCoverageChecks,
    },
    content: {
      ...project.content,
      modules: nextContentModules,
    },
    assessments: {
      ...nextAssessments,
      upstreamOutcomesSignature: sigs.outcomesSignature,
    },
  };

  const report = computeFullAlignmentReport(updatedProject);
  updatedProject.assessments.alignmentFlags = report.flags;
  updatedProject.assessments.alignmentScorePercent = report.scorePercent;

  return updatedProject;
}

export function repairSingleAssessmentItemDeterministic(
  item: AssessmentItem,
  allOutcomes: LearningOutcome[]
): AssessmentItem {
  const validOutcomeIds = new Set(allOutcomes.map(o => o.id));
  const cleanedIds = (Array.isArray(item.outcomeIds) ? item.outcomeIds : []).filter(id =>
    validOutcomeIds.has(id)
  );
  const fallbackId =
    (item.moduleId && allOutcomes.find(o => o.moduleId === item.moduleId)?.id) ||
    allOutcomes[0]?.id;

  const repairedChoice = repairChoiceOptionsAndKey(item);
  const repairedEvidence = ensureItemEvidenceAndRubric({
    ...repairedChoice,
    outcomeIds: cleanedIds.length > 0 ? cleanedIds : fallbackId ? [fallbackId] : [],
  });
  return {
    ...repairedEvidence,
    durationMinutes:
      Number.isFinite(Number(repairedEvidence.durationMinutes)) &&
      Number(repairedEvidence.durationMinutes) > 0
        ? Math.round(Number(repairedEvidence.durationMinutes))
        : 15,
  };
}

export function fixSingleAlignmentFlag(
  project: CourseProject,
  flag: AlignmentFlag
): CourseProject {
  const allOutcomes = [
    ...(project.outcomes?.courseOutcomes || []),
    ...(project.outcomes?.moduleOutcomes || []),
  ];

  // 1. Surgical item-level fixes: touch ONLY the single targeted item (never sibling/approved items)
  if (
    flag.category === 'ambiguous_item' ||
    flag.category === 'weak_distractors' ||
    flag.category === 'missing_evidence' ||
    flag.category === 'uncovered_assessment' ||
    flag.category === 'answer_key_mismatch' ||
    flag.category === 'duplicate_question'
  ) {
    const nextItems = (project.assessments?.items || []).map(it => {
      if (flag.targetId && it.id !== flag.targetId) return it;
      return repairSingleAssessmentItemDeterministic(it, allOutcomes);
    });

    const nextProj: CourseProject = {
      ...project,
      assessments: {
        ...project.assessments,
        items: nextItems,
      },
    };
    const report = computeFullAlignmentReport(nextProj);
    nextProj.assessments.alignmentFlags = report.flags;
    nextProj.assessments.alignmentScorePercent = report.scorePercent;
    return nextProj;
  }

  // 2. Surgical outcome-level fixes: attach ONLY the single unassessed/recall outcome cleanly
  if (
    flag.category === 'unassessed_outcome' ||
    flag.category === 'recall_when_practical_expected' ||
    flag.category === 'insufficient_competence_evidence'
  ) {
    const targetOutcome = allOutcomes.find(o => o.id === flag.targetId);
    if (targetOutcome && (project.assessments?.items?.length || 0) > 0) {
      const nextItems = project.assessments.items.map(it => ({ ...it }));
      if (flag.category === 'insufficient_competence_evidence') {
        for (let i = 0; i < nextItems.length; i++) {
          if (
            nextItems[i].outcomeIds.includes(targetOutcome.id) &&
            isPracticalItem(nextItems[i])
          ) {
            nextItems[i] = ensureItemEvidenceAndRubric(nextItems[i]);
          }
        }
      } else {
        const idx = pickBestItemIndexForOutcome(targetOutcome, nextItems, 0);
        if (idx >= 0) {
          nextItems[idx] = {
            ...nextItems[idx],
            outcomeIds: Array.from(
              new Set([...(nextItems[idx].outcomeIds || []), targetOutcome.id])
            ),
          };
        }
      }
      const nextProj: CourseProject = {
        ...project,
        assessments: {
          ...project.assessments,
          items: nextItems,
        },
      };
      const report = computeFullAlignmentReport(nextProj);
      nextProj.assessments.alignmentFlags = report.flags;
      nextProj.assessments.alignmentScorePercent = report.scorePercent;
      return nextProj;
    }
  }

  // 3. Surgical coverage-check cleanup without touching assessments
  if (flag.category === 'unverified_import_mapping') {
    const nextCoverage = cleanSyntheticCoverageChecks(
      project.curriculum?.coverageChecks || [],
      project.curriculum?.modules || []
    );
    const nextProj: CourseProject = {
      ...project,
      curriculum: {
        ...project.curriculum,
        coverageChecks: nextCoverage,
      },
    };
    const report = computeFullAlignmentReport(nextProj);
    nextProj.assessments = {
      ...nextProj.assessments,
      alignmentFlags: report.flags,
      alignmentScorePercent: report.scorePercent,
    };
    return nextProj;
  }

  return autoFixStage4Assessments(project, {
    createStarterIfEmpty: true,
    rebalanceWeights: true,
    alignTo100: true,
  });
}


