import type {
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
    const lower = text.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    origToNew.set(origIdx, options.length);
    options.push(text);
  });

  const fallbackOptions = [
    'Apply the verified standard operating procedure',
    'Escalate to the designated compliance supervisor',
    'Document evidence before taking corrective action',
    'Review regulatory requirements and team controls',
  ];
  const genericPlaceholders = ['Option A', 'Option B', 'Option C', 'Option D'];
  const candidates = options.length === 0 ? genericPlaceholders : [...genericPlaceholders, ...fallbackOptions];
  let cursor = 0;
  while (options.length < 4 && cursor < candidates.length) {
    const candidate = candidates[cursor++];
    const lower = candidate.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      options.push(candidate);
    }
  }

  const mappedKeys = rawKeys
    .map(k => (Number.isInteger(k) ? origToNew.get(k) : undefined))
    .filter((k): k is number => typeof k === 'number' && k >= 0 && k < options.length);

  let correctIndices = Array.from(new Set(mappedKeys)).sort((a, b) => a - b);
  if (correctIndices.length === 0) {
    correctIndices = [0];
  } else if (item.type === 'mcq' && correctIndices.length > 1) {
    correctIndices = [correctIndices[0]];
  }

  return {
    ...item,
    options,
    correctIndices,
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
        it => it.moduleId === out.moduleId && it.assessmentDomain === 'practical'
      );
      if (idx >= 0) return idx;
    }
    const modIdx = items.findIndex(it => it.moduleId === out.moduleId);
    if (modIdx >= 0) return modIdx;
  }

  if (prefersPractical) {
    const practicalIdx = items.findIndex(it => it.assessmentDomain === 'practical');
    if (practicalIdx >= 0) return practicalIdx;
  }

  return fallbackCursor % items.length;
}

export function autoFixStage4Assessments(
  project: CourseProject,
  options?: {
    createStarterIfEmpty?: boolean;
    rebalanceWeights?: boolean;
  }
): CourseProject {
  const courseOutcomes = project.outcomes?.courseOutcomes || [];
  const moduleOutcomes = project.outcomes?.moduleOutcomes || [];
  const allOutcomes = [...courseOutcomes, ...moduleOutcomes];
  const validOutcomeIds = new Set(allOutcomes.map(o => o.id));
  const courseOutcomeIds = courseOutcomes.map(c => c.id);

  // 1. Repair curriculum modules & lessons so no outcome can remain untaught
  let nextCurriculumModules = (project.curriculum?.modules || []).map(pm => ({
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

  nextCurriculumModules = nextCurriculumModules.map((pm, modIdx) => {
    const modSpecificMos = moduleOutcomes.filter(mo => mo.moduleId === pm.id);
    const assignedMos =
      modIdx === 0 ? [...modSpecificMos, ...orphanedModuleOutcomes] : modSpecificMos;
    const assignedMoIds = assignedMos.map(m => m.id);
    const fallbackIds = Array.from(
      new Set(
        assignedMoIds.length > 0
          ? [...assignedMoIds, ...courseOutcomeIds]
          : courseOutcomeIds.length > 0
          ? courseOutcomeIds
          : allOutcomes.map(o => o.id)
      )
    );

    let nextLessons = pm.lessons.map(pl => {
      const cleaned = Array.isArray(pl.outcomeIds)
        ? pl.outcomeIds.filter(id => validOutcomeIds.has(id))
        : [];
      return {
        ...pl,
        outcomeIds: cleaned.length > 0 ? cleaned : fallbackIds,
      };
    });

    if (nextLessons.length === 0 && fallbackIds.length > 0) {
      nextLessons = [
        {
          id: generateUniqueId('lesson'),
          title: `${pm.title} — Core Learning Activity`,
          durationMinutes: 30,
          purpose: 'Core learning activity supporting module learning outcomes.',
          keyTerms: [],
          outcomeIds: fallbackIds,
        },
      ];
    }

    // Ensure every outcome assigned to this module is taught by at least one lesson in the module
    if (nextLessons.length > 0) {
      const coveredInMod = new Set(nextLessons.flatMap(l => l.outcomeIds || []));
      const missingInMod = assignedMoIds.filter(id => !coveredInMod.has(id));
      if (missingInMod.length > 0) {
        nextLessons[0] = {
          ...nextLessons[0],
          outcomeIds: Array.from(new Set([...(nextLessons[0].outcomeIds || []), ...missingInMod])),
        };
      }
    }

    return {
      ...pm,
      lessons: nextLessons,
    };
  });

  // Ensure every course-level outcome is linked to at least one planned lesson if lessons exist
  if (nextCurriculumModules.length > 0 && nextCurriculumModules[0].lessons.length > 0) {
    const allPlannedLinked = new Set(
      nextCurriculumModules.flatMap(m => m.lessons.flatMap(l => l.outcomeIds || []))
    );
    const missingCourseIds = courseOutcomeIds.filter(id => !allPlannedLinked.has(id));
    if (missingCourseIds.length > 0) {
      nextCurriculumModules[0].lessons[0] = {
        ...nextCurriculumModules[0].lessons[0],
        outcomeIds: Array.from(
          new Set([...(nextCurriculumModules[0].lessons[0].outcomeIds || []), ...missingCourseIds])
        ),
      };
    }
  }

  // 2. Sync Stage 5 content.modules so generated lessons do NOT mask curriculum.modules links
  const nextContentModules = (project.content?.modules || []).map(gm => {
    const matchingPm =
      nextCurriculumModules.find(pm => pm.id === gm.moduleId) || nextCurriculumModules[0];
    const pmLessons = matchingPm?.lessons || [];
    const fallbackModIds = Array.from(
      new Set([
        ...pmLessons.flatMap(l => l.outcomeIds || []),
        ...courseOutcomeIds,
      ])
    ).filter(id => validOutcomeIds.has(id));

    const nextGenLessons = (gm.lessons || []).map(gl => {
      const cleanedGl = Array.isArray(gl.outcomeIds)
        ? gl.outcomeIds.filter(id => validOutcomeIds.has(id))
        : [];
      const matchingPl =
        pmLessons.find(pl => gl.lessonPlanId && pl.id === gl.lessonPlanId) ||
        pmLessons.find(pl => normalizeTitleKey(pl.title) && normalizeTitleKey(pl.title) === normalizeTitleKey(gl.title));
      const merged = Array.from(
        new Set([
          ...cleanedGl,
          ...(matchingPl?.outcomeIds || []),
        ])
      ).filter(id => validOutcomeIds.has(id));

      return {
        ...gl,
        outcomeIds: merged.length > 0 ? merged : fallbackModIds,
      };
    });

    return {
      ...gm,
      lessons: nextGenLessons,
    };
  });

  // 3. Repair assessment items: strip stale outcome IDs, fix broken MCQ/multi_response keys,
  // ensure every outcome has at least one mapped assessment, and ensure every item maps to an outcome.
  let nextItems: AssessmentItem[] = (project.assessments?.items || []).map(item => {
    const cleanedOutcomeIds = Array.isArray(item.outcomeIds)
      ? Array.from(new Set(item.outcomeIds.filter(id => validOutcomeIds.has(id))))
      : [];
    const fixedChoice = repairChoiceOptionsAndKey(item);
    return {
      ...fixedChoice,
      outcomeIds: cleanedOutcomeIds,
    };
  });

  if (nextItems.length === 0 && options?.createStarterIfEmpty && allOutcomes.length > 0) {
    nextItems = buildStarterAssessments({
      ...project,
      curriculum: {
        ...project.curriculum,
        modules: nextCurriculumModules,
      },
    });
  }

  if (nextItems.length > 0 && allOutcomes.length > 0) {
    let cursor = 0;
    for (const out of allOutcomes) {
      const alreadyAssessed = nextItems.some(
        it => Array.isArray(it.outcomeIds) && it.outcomeIds.includes(out.id)
      );
      if (!alreadyAssessed) {
        const idx = pickBestItemIndexForOutcome(out, nextItems, cursor++);
        if (idx >= 0) {
          nextItems[idx] = {
            ...nextItems[idx],
            outcomeIds: Array.from(new Set([...(nextItems[idx].outcomeIds || []), out.id])),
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
    approval: { approved: false },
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
