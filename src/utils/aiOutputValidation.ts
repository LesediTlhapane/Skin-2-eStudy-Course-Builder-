import type {
  AssessmentItem,
  AssessmentItemType,
  AssessmentRubricCriterion,
  BloomLevel,
  ContentClaimReference,
  CourseBrief,
  CourseIntroduction,
  CourseProject,
  CoverageStatus,
  CurriculumArchitecture,
  CurriculumModulePlan,
  GeneratedCaseStudyContent,
  GeneratedLessonContent,
  GeneratedModuleContent,
  GeneratedScenarioContent,
  LearningOutcome,
  LearningOutcomesPlan,
  ModuleKnowledgeCheckItem,
  SourceVerificationStatus,
} from '../types.js';
import {
  detectVagueOutcomeWarning,
  sanitizeOutcomeStatement,
} from './alignmentHelpers.js';
import { generateUniqueId } from './id.js';

const VALID_BLOOM_LEVELS: BloomLevel[] = [
  'Remember',
  'Understand',
  'Apply',
  'Analyze',
  'Evaluate',
  'Create',
];

const VALID_COVERAGE_STATUSES = new Set<CoverageStatus>([
  'mapped',
  'omitted',
  'generalised',
  'clarification_needed',
  'recommended',
]);

const VALID_ASSESSMENT_TYPES = new Set<AssessmentItemType>([
  'mcq',
  'multi_response',
  'matching',
  'sequencing',
  'short_answer',
  'case_study',
  'branching_scenario',
  'problem_solving',
  'practical_task',
  'competency_demo',
  'reflection',
]);

const PRACTICAL_DOMAIN_TYPES = new Set<AssessmentItemType>([
  'practical_task',
  'competency_demo',
  'case_study',
  'branching_scenario',
  'problem_solving',
]);

function cleanStr(val: unknown, fallback = ''): string {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function cleanStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.map(v => String(v ?? '').trim()).filter(Boolean);
}

function normalizeBloomLevel(val: unknown): BloomLevel {
  const raw = String(val || '').trim().toLowerCase();
  const matched = VALID_BLOOM_LEVELS.find(b => b.toLowerCase() === raw);
  return matched || 'Apply';
}

function normalizeClaimStatus(val: unknown): SourceVerificationStatus {
  const up = String(val || '').trim().toUpperCase();
  if (up === 'VERIFIED' || up === 'UNSUPPORTED' || up === 'NEEDS REVIEW') {
    return up;
  }
  return 'NEEDS REVIEW';
}

function isNotApplicableText(val: unknown): boolean {
  const s = cleanStr(val);
  if (!s) return false;
  return /^(?:not\s+applicable|n\/a|none\s+applicable)(?:[\s.:;—–-].*)?$/i.test(s);
}

/**
 * Ensures Stage 2 AI curriculum proposals have clean sequential module numbering,
 * positive lesson durations, valid topics/lessons arrays, and safe coverageChecks/conflicts.
 */
export function normalizeCurriculumProposal(
  raw: any,
  brief: CourseBrief
): CurriculumArchitecture {
  const rawModules = Array.isArray(raw?.modules) ? raw.modules : [];
  const allowedQcto = new Set([
    'Knowledge Module',
    'Practical Skill Module',
    'Work Experience Module',
    'Standard Module',
  ]);

  const modules: CurriculumModulePlan[] = rawModules
    .filter((m: any) => {
      if (!m || typeof m !== 'object') return false;
      if (isNotApplicableText(m.title) || isNotApplicableText(m.purpose)) return false;
      const comps = cleanStringArray(m.competencies);
      if (comps.length > 0 && comps.every(isNotApplicableText)) return false;
      return true;
    })
    .map((m: any, idx: number) => {
      const modId = cleanStr(m.id) || generateUniqueId(`mod-${idx + 1}`);
      const qctoRaw = cleanStr(m.qctoModuleType, 'Standard Module');
      const qctoModuleType = (
        brief.saCompliance?.qctoModulePattern && allowedQcto.has(qctoRaw)
          ? qctoRaw
          : 'Standard Module'
      ) as CurriculumModulePlan['qctoModuleType'];

      const rawTopics = Array.isArray(m.topics) ? m.topics : [];
      const topics = rawTopics
        .filter((t: any) => t && (cleanStr(t.title) || Array.isArray(t.subtopics)))
        .map((t: any, tIdx: number) => ({
          id: cleanStr(t.id) || `top-${idx + 1}-${tIdx + 1}`,
          title: cleanStr(t.title, `Topic ${idx + 1}.${tIdx + 1}`),
          subtopics: cleanStringArray(t.subtopics),
        }));

      const rawLessons = Array.isArray(m.lessons) ? m.lessons : [];
      const lessons = rawLessons
        .filter((l: any) => l && typeof l === 'object')
        .map((l: any, lIdx: number) => {
          const parsedMin = Number(l.durationMinutes);
          const durationMinutes =
            Number.isFinite(parsedMin) && parsedMin > 0
              ? Math.min(240, Math.max(10, Math.round(parsedMin)))
              : 35;
          return {
            id: cleanStr(l.id) || `les-${idx + 1}-${lIdx + 1}`,
            title: cleanStr(l.title, `Lesson ${idx + 1}.${lIdx + 1}`),
            durationMinutes,
            purpose: cleanStr(l.purpose, `Develop capability on ${cleanStr(m.title, 'module concepts')}.`),
            keyTerms: cleanStringArray(l.keyTerms),
            ...(Array.isArray(l.outcomeIds) ? { outcomeIds: cleanStringArray(l.outcomeIds) } : {}),
          };
        });

      return {
        id: modId,
        order: idx + 1,
        title: cleanStr(m.title, `Module ${idx + 1}`),
        qctoModuleType,
        purpose: cleanStr(m.purpose, `Build structured competence in Module ${idx + 1}.`),
        objectives: cleanStringArray(m.objectives),
        competencies: cleanStringArray(m.competencies),
        topics:
          topics.length > 0
            ? topics
            : [{ id: `top-${idx + 1}-1`, title: cleanStr(m.title, `Module ${idx + 1} Core Topic`), subtopics: [] }],
        lessons:
          lessons.length > 0
            ? lessons
            : [
                {
                  id: `les-${idx + 1}-1`,
                  title: `${cleanStr(m.title, `Module ${idx + 1}`)} Foundations`,
                  durationMinutes: 35,
                  purpose: cleanStr(m.purpose, 'Core concept introduction and workplace application.'),
                  keyTerms: [],
                },
              ],
      };
    });

  const validModIds = new Set(modules.map(m => m.id));
  const rawCoverage = Array.isArray(raw?.coverageChecks) ? raw.coverageChecks : [];
  const coverageChecks = rawCoverage
    .filter((c: any) => c && cleanStr(c.originalTopic))
    .map((c: any, idx: number) => {
      const statusRaw = cleanStr(c.status, 'mapped') as CoverageStatus;
      const status = VALID_COVERAGE_STATUSES.has(statusRaw) ? statusRaw : 'mapped';
      const mappedModuleId = cleanStr(c.mappedModuleId);
      return {
        id: cleanStr(c.id) || `cov-${idx + 1}`,
        originalTopic: cleanStr(c.originalTopic),
        status,
        mappedModuleId: validModIds.has(mappedModuleId) ? mappedModuleId : undefined,
        mappedLocation: cleanStr(c.mappedLocation, status === 'omitted' ? 'Not mapped' : 'Module 1'),
        notes: cleanStr(c.notes),
      };
    });

  const rawConflicts = Array.isArray(raw?.conflicts) ? raw.conflicts : [];
  const conflicts = rawConflicts
    .filter((c: any) => c && cleanStr(c.description))
    .map((c: any, idx: number) => ({
      id: cleanStr(c.id) || `conf-${idx + 1}`,
      description: cleanStr(c.description),
      resolved: Boolean(c.resolved),
      ...(cleanStr(c.decision) ? { decision: cleanStr(c.decision) } : {}),
    }));

  return {
    rationale: cleanStr(raw?.rationale),
    modules,
    coverageChecks,
    conflicts,
    approval: { approved: false },
  };
}

/**
 * Ensures Stage 3 learning outcomes have unique codes, valid moduleId links,
 * observable Bloom levels, and vague-verb warnings populated cleanly.
 */
export function normalizeLearningOutcomesPlan(
  raw: any,
  curriculum: CurriculumArchitecture
): LearningOutcomesPlan {
  const activeModules = (curriculum.modules || []).filter(
    m => !isNotApplicableText(m.title) && !isNotApplicableText(m.purpose)
  );
  const removedNaModuleIds = new Set(
    (curriculum.modules || [])
      .filter(m => isNotApplicableText(m.title) || isNotApplicableText(m.purpose))
      .map(m => m.id)
  );
  const validModuleIds = new Set(activeModules.map(m => m.id));
  const fallbackModuleId = activeModules[0]?.id;
  const seenCodes = new Set<string>();

  const dedupeCode = (rawCode: string, prefix: string, idx: number): string => {
    let candidate = cleanStr(rawCode) || `${prefix}-${idx + 1}`;
    let counter = 2;
    while (seenCodes.has(candidate.toUpperCase())) {
      candidate = `${prefix}-${idx + 1}-${counter++}`;
    }
    seenCodes.add(candidate.toUpperCase());
    return candidate;
  };

  const normalizeOutcomeList = (list: any[], scope: 'course' | 'module'): LearningOutcome[] =>
    (Array.isArray(list) ? list : [])
      .filter(o => {
        if (!o) return false;
        const rawStmt = cleanStr(o.statement);
        if (!rawStmt) return false;
        if (isNotApplicableText(rawStmt) || /\b(?:not\s+applicable|n\/a)\b/i.test(rawStmt)) {
          return false;
        }
        if (scope === 'module' && removedNaModuleIds.has(cleanStr(o.moduleId))) {
          return false;
        }
        return true;
      })
      .map((o, idx) => {
        const statement = sanitizeOutcomeStatement(cleanStr(o.statement));
        const code = dedupeCode(o.code, scope === 'course' ? 'CLO' : 'MLO', idx);
        const rawVerb = cleanStr(o.actionVerb) || statement.split(/\s+/)[0] || 'Demonstrate';
        const cleanVerb = rawVerb.replace(/[^a-zA-Z-]/g, '') || 'Demonstrate';
        const normalizedVerb =
          cleanVerb.charAt(0).toUpperCase() + cleanVerb.slice(1).toLowerCase();
        const modId =
          scope === 'module'
            ? validModuleIds.has(cleanStr(o.moduleId))
              ? cleanStr(o.moduleId)
              : fallbackModuleId
            : undefined;
        return {
          id: cleanStr(o.id) || `${scope === 'course' ? 'co' : 'mo'}-${idx + 1}`,
          scope,
          ...(modId ? { moduleId: modId } : {}),
          code,
          actionVerb: normalizedVerb,
          bloomLevel: normalizeBloomLevel(o.bloomLevel),
          statement,
          workplacePerformance: sanitizeOutcomeStatement(
            cleanStr(
              o.workplacePerformance,
              'Demonstrates accurate performance against workplace criteria.'
            )
          ),
          ...(cleanStr(o.nqfAlignmentNote) ? { nqfAlignmentNote: cleanStr(o.nqfAlignmentNote) } : {}),
          vagueWarning: detectVagueOutcomeWarning(statement),
        };
      });

  return {
    courseOutcomes: normalizeOutcomeList(raw?.courseOutcomes, 'course'),
    moduleOutcomes: normalizeOutcomeList(raw?.moduleOutcomes, 'module'),
    durationRealismNote: cleanStr(raw?.durationRealismNote),
    nqfSummaryNote: cleanStr(raw?.nqfSummaryNote),
    approval: { approved: false },
  };
}

export function rebalanceWeightsToTarget(weights: number[], targetTotal: number): number[] {
  if (weights.length === 0) return [];
  const safeWeights = weights.map(w => (Number.isFinite(w) && w > 0 ? w : 1));
  const sum = safeWeights.reduce((s, w) => s + w, 0);
  if (sum <= 0) {
    const base = Math.floor(targetTotal / weights.length);
    let rem = targetTotal - base * weights.length;
    return weights.map(() => base + (rem-- > 0 ? 1 : 0));
  }
  const scaled = safeWeights.map(w => Math.max(1, Math.round((w / sum) * targetTotal)));
  let diff = targetTotal - scaled.reduce((s, w) => s + w, 0);
  let cursor = 0;
  while (diff !== 0 && cursor < 500) {
    const idx = cursor % scaled.length;
    if (diff > 0) {
      scaled[idx] += 1;
      diff -= 1;
    } else if (scaled[idx] > 1) {
      scaled[idx] -= 1;
      diff += 1;
    }
    cursor++;
  }
  return scaled;
}

function normalizeRubricCriteria(rawRubric: any): AssessmentRubricCriterion[] {
  const list = (Array.isArray(rawRubric) ? rawRubric : [])
    .filter(r => r && cleanStr(r.criterion))
    .map(r => ({
      criterion: cleanStr(r.criterion),
      weightPercent: Number(r.weightPercent) || 0,
      competentStandard: cleanStr(
        r.competentStandard,
        'Meets operational accuracy and workplace quality standards.'
      ),
      notYetCompetentIndicator: cleanStr(
        r.notYetCompetentIndicator,
        'Incomplete execution, inaccurate reasoning, or missed safety/compliance steps.'
      ),
    }));
  if (list.length === 0) return [];
  const balanced = rebalanceWeightsToTarget(
    list.map(r => r.weightPercent),
    100
  );
  return list.map((r, idx) => ({ ...r, weightPercent: balanced[idx] }));
}

function normalizeOptionListAndKey(
  rawOptions: unknown,
  rawIndices: unknown,
  isMulti: boolean
): { options: string[]; correctIndices: number[] } {
  const seen = new Set<string>();
  const options: string[] = [];
  const origToNextIdx = new Map<number, number>();

  (Array.isArray(rawOptions) ? rawOptions : []).forEach((opt, origIdx) => {
    const text = cleanStr(opt);
    if (!text) return;
    if (/^(?:option\s+[a-d]|all of the above|none of the above)$/i.test(text)) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    origToNextIdx.set(origIdx, options.length);
    options.push(text);
  });

  const mappedKeys = (Array.isArray(rawIndices) ? rawIndices : [])
    .map(i => origToNextIdx.get(Number(i)))
    .filter((i): i is number => typeof i === 'number' && i >= 0 && i < options.length);

  let correctIndices = Array.from(new Set(mappedKeys)).sort((a, b) => a - b);
  if (!isMulti && correctIndices.length > 1) {
    correctIndices = [correctIndices[0]];
  }

  return { options, correctIndices };
}

/**
 * Normalizes Stage 4 AI assessment design: validates types, bounds MCQ keys,
 * enforces strict 100% domain weighting reconciliation, ensures rubric weights = 100%,
 * and forces thresholdsConfirmed = false so human approval is always explicit.
 */
export function normalizeAssessmentPlanOutput(
  raw: any,
  outcomes: LearningOutcomesPlan
): {
  strategySummary: string;
  passRequirementPercent: number;
  knowledgeWeightPercent: number;
  practicalWeightPercent: number;
  thresholdsConfirmed: boolean;
  items: AssessmentItem[];
} {
  const allOutcomes = [...(outcomes.courseOutcomes || []), ...(outcomes.moduleOutcomes || [])];
  const validOutcomeIds = new Set(allOutcomes.map(o => o.id));
  const fallbackOutcomeId = allOutcomes[0]?.id;

  const rawPass = Number(raw?.passRequirementPercent);
  const passRequirementPercent =
    Number.isFinite(rawPass) && rawPass >= 50 && rawPass <= 100 ? Math.round(rawPass) : 70;

  let knowledgeWeightPercent = Number(raw?.knowledgeWeightPercent);
  let practicalWeightPercent = Number(raw?.practicalWeightPercent);
  if (
    !Number.isFinite(knowledgeWeightPercent) ||
    knowledgeWeightPercent < 0 ||
    knowledgeWeightPercent > 100
  ) {
    knowledgeWeightPercent = 40;
  }
  knowledgeWeightPercent = Math.round(knowledgeWeightPercent);
  if (
    !Number.isFinite(practicalWeightPercent) ||
    knowledgeWeightPercent + practicalWeightPercent !== 100
  ) {
    practicalWeightPercent = 100 - knowledgeWeightPercent;
  }

  const rawItems = Array.isArray(raw?.items) ? raw.items : [];
  const items: AssessmentItem[] = rawItems
    .filter((it: any) => it && typeof it === 'object' && (cleanStr(it.title) || cleanStr(it.promptOrQuestion)))
    .map((it: any, idx: number) => {
      const rawType = cleanStr(it.type, 'practical_task') as AssessmentItemType;
      const type = VALID_ASSESSMENT_TYPES.has(rawType) ? rawType : 'practical_task';
      const domainRaw = cleanStr(it.assessmentDomain).toLowerCase();
      const assessmentDomain: 'knowledge' | 'practical' =
        domainRaw === 'knowledge' || domainRaw === 'practical'
          ? (domainRaw as 'knowledge' | 'practical')
          : PRACTICAL_DOMAIN_TYPES.has(type)
          ? 'practical'
          : 'knowledge';
      const classification: 'formative' | 'summative' =
        cleanStr(it.classification).toLowerCase() === 'formative' ? 'formative' : 'summative';

      const mappedOutcomeIds = cleanStringArray(it.outcomeIds).filter(id => validOutcomeIds.has(id));
      const outcomeIds =
        mappedOutcomeIds.length > 0
          ? mappedOutcomeIds
          : fallbackOutcomeId
          ? [fallbackOutcomeId]
          : [];

      const isChoiceType = type === 'mcq' || type === 'multi_response';
      const { options, correctIndices } = isChoiceType
        ? normalizeOptionListAndKey(it.options, it.correctIndices, type === 'multi_response')
        : { options: undefined, correctIndices: undefined };

      const choiceNeedsRepair =
        isChoiceType && (!options || options.length < 2 || !correctIndices || correctIndices.length === 0);
      const choiceRepairReason = choiceNeedsRepair
        ? !options || options.length < 2
          ? 'Multiple-choice item has fewer than 2 valid non-placeholder options and requires targeted authoring or AI repair.'
          : 'Multiple-choice item has a missing or out-of-range answer key and requires verification or targeted AI repair.'
        : undefined;

      const durationRaw = Number(it.durationMinutes);
      const durationMinutes =
        Number.isFinite(durationRaw) && durationRaw > 0
          ? Math.round(durationRaw)
          : assessmentDomain === 'practical'
          ? 35
          : 20;

      const rubric = normalizeRubricCriteria(it.rubric);
      const safeMarkingGuide =
        cleanStr(it.markingGuide) ||
        (rubric.length > 0
          ? `Assess learner evidence against the ${rubric.length}-criterion weighted rubric (${passRequirementPercent}% minimum pass threshold).`
          : cleanStr(it.explanation, 'Verify conceptual accuracy and completeness against the model answer.'));

      return {
        id: cleanStr(it.id) || `assess-${idx + 1}`,
        ...(cleanStr(it.moduleId) ? { moduleId: cleanStr(it.moduleId) } : {}),
        title: cleanStr(it.title, `Assessment ${idx + 1}`),
        type,
        assessmentDomain,
        classification,
        outcomeIds,
        weightingPercent: Number(it.weightingPercent) || 10,
        durationMinutes,
        objective: cleanStr(it.objective, 'Verify applied workplace mastery of target learning outcomes.'),
        instructions: cleanStr(
          it.instructions,
          isChoiceType
            ? 'Select the most accurate response based on the workplace scenario.'
            : 'Complete the structured task below and submit your documented response.'
        ),
        promptOrQuestion: cleanStr(it.promptOrQuestion, cleanStr(it.title, `Assessment ${idx + 1}`)),
        ...(options ? { options, correctIndices } : {}),
        ...(Array.isArray(it.matchingPairs) && it.matchingPairs.length > 0
          ? { matchingPairs: it.matchingPairs }
          : {}),
        ...(Array.isArray(it.sequenceSteps) && it.sequenceSteps.length > 0
          ? { sequenceSteps: cleanStringArray(it.sequenceSteps) }
          : {}),
        modelAnswer: cleanStr(
          it.modelAnswer,
          isChoiceType && options && correctIndices && correctIndices.length > 0
            ? `Correct option(s): ${correctIndices.map(ci => `${String.fromCharCode(65 + ci)}) ${options[ci]}`).join('; ')}`
            : 'A complete response addresses every criterion listed in the marking guide with workplace evidence.'
        ),
        explanation: cleanStr(it.explanation, 'Assesses alignment to target learning outcomes.'),
        feedbackCorrect: cleanStr(it.feedbackCorrect, 'Correct — your response demonstrates the required standard.'),
        feedbackIncorrect: cleanStr(
          it.feedbackIncorrect,
          'Review the lesson explanation and worked example before attempting again.'
        ),
        markingGuide: safeMarkingGuide,
        rubric,
        ...(choiceNeedsRepair ? { needsAiRepair: true, repairReason: choiceRepairReason } : {}),
      };
    });

  // Ensure every outcome is mapped to at least one item if items exist
  if (items.length > 0 && allOutcomes.length > 0) {
    const assessed = new Set(items.flatMap(it => it.outcomeIds));
    const missingOutcomes = allOutcomes.filter(o => !assessed.has(o.id));
    for (const missing of missingOutcomes) {
      const modMatch =
        (missing.moduleId && items.find(it => it.moduleId === missing.moduleId)) ||
        items[items.length - 1];
      if (modMatch) {
        modMatch.outcomeIds = Array.from(new Set([...modMatch.outcomeIds, missing.id]));
      }
    }
  }

  // Strictly reconcile item weights to knowledgeWeightPercent / practicalWeightPercent = 100
  if (items.length > 0) {
    const kItems = items.filter(it => it.assessmentDomain === 'knowledge');
    const pItems = items.filter(it => it.assessmentDomain === 'practical');
    if (kItems.length > 0 && pItems.length > 0) {
      if (knowledgeWeightPercent === 0 || practicalWeightPercent === 0) {
        knowledgeWeightPercent = 40;
        practicalWeightPercent = 60;
      }
      const kBalanced = rebalanceWeightsToTarget(
        kItems.map(it => it.weightingPercent),
        knowledgeWeightPercent
      );
      const pBalanced = rebalanceWeightsToTarget(
        pItems.map(it => it.weightingPercent),
        practicalWeightPercent
      );
      kItems.forEach((it, i) => {
        it.weightingPercent = kBalanced[i];
      });
      pItems.forEach((it, i) => {
        it.weightingPercent = pBalanced[i];
      });
    } else if (kItems.length > 0) {
      knowledgeWeightPercent = 100;
      practicalWeightPercent = 0;
      const balanced = rebalanceWeightsToTarget(
        kItems.map(it => it.weightingPercent),
        100
      );
      kItems.forEach((it, i) => {
        it.weightingPercent = balanced[i];
      });
    } else if (pItems.length > 0) {
      knowledgeWeightPercent = 0;
      practicalWeightPercent = 100;
      const balanced = rebalanceWeightsToTarget(
        pItems.map(it => it.weightingPercent),
        100
      );
      pItems.forEach((it, i) => {
        it.weightingPercent = balanced[i];
      });
    }
  }

  const rawSummary = cleanStr(raw?.strategySummary);
  const strategySummary = rawSummary
    ? rawSummary.replace(
        /pass\s*(?:mark|requirement|threshold)?\s*(?:of|is|:)?\s*\d{2,3}%/i,
        `pass mark of ${passRequirementPercent}%`
      )
    : `Balanced assessment strategy combining ${knowledgeWeightPercent}% knowledge evaluation and ${practicalWeightPercent}% practical application (total 100%), with an AI-proposed pass threshold of ${passRequirementPercent}% subject to client confirmation.`;

  return {
    strategySummary,
    passRequirementPercent,
    knowledgeWeightPercent,
    practicalWeightPercent,
    thresholdsConfirmed: false,
    items,
  };
}

/**
 * Ensures the Course Introduction includes all 6 structured instructional sections
 * grounded in the project without falling back to empty shells.
 */
export function normalizeCourseIntroduction(
  raw: any,
  project: CourseProject
): CourseIntroduction {
  const b = project.brief;
  const mods = project.curriculum?.modules || [];
  const outcomes = project.outcomes?.courseOutcomes || [];
  const assessments = project.assessments;

  const fallbackWhy =
    b.workplaceProblem ||
    `This programme addresses practical operational capability in ${b.industryDomain || 'the workplace'}.`;
  const fallbackLearners = `${b.targetAudience || 'Practising workplace learners'}${
    b.targetJobRoles ? ` (Roles: ${b.targetJobRoles})` : ''
  } at ${b.experienceLevel || 'Intermediate'} level.`;
  const fallbackPrereq =
    b.prerequisites || 'Foundational familiarity with everyday workplace procedures and numeracy.';
  const fallbackOutcomes =
    outcomes.length > 0
      ? `Learners will achieve ${outcomes.length} course-level outcomes: ${outcomes
          .slice(0, 3)
          .map(o => `${o.code} (${o.actionVerb})`)
          .join(', ')}.`
      : 'Course outcomes focus on measurable workplace competence across all modules.';
  const fallbackRoadmap =
    mods.length > 0
      ? `Structured across ${mods.length} progressive modules (${b.estimatedDuration || 'scheduled duration'}): ${mods
          .map(m => `Module ${m.order}: ${m.title}`)
          .join(' -> ')}.`
      : 'Structured sequentially from foundational concepts to workplace synthesis.';
  const fallbackAssessment = `Assessment combines ${assessments?.knowledgeWeightPercent ?? 50}% knowledge checks and ${assessments?.practicalWeightPercent ?? 50}% practical workplace application (proposed pass threshold: ${assessments?.passRequirementPercent ?? 70}%, subject to stakeholder confirmation).`;

  return {
    whyThisMatters: cleanStr(raw?.whyThisMatters, fallbackWhy),
    intendedLearners: cleanStr(raw?.intendedLearners, fallbackLearners),
    prerequisitesSummary: cleanStr(raw?.prerequisitesSummary, fallbackPrereq),
    outcomesOverview: cleanStr(raw?.outcomesOverview, fallbackOutcomes),
    structureRoadmap: cleanStr(raw?.structureRoadmap, fallbackRoadmap),
    assessmentOverview: cleanStr(raw?.assessmentOverview, fallbackAssessment),
    editStatus: 'ai_draft',
  };
}

export function normalizeKnowledgeCheckItem(
  raw: any,
  fallbackId: string,
  fallbackOutcomeCode = 'MLO-1'
): ModuleKnowledgeCheckItem {
  const rawOptions: string[] = Array.isArray(raw?.options)
    ? raw.options.map((o: any) => cleanStr(o)).filter(Boolean)
    : [];
  const dedupedOptions = Array.from(new Set<string>(rawOptions));
  const rawIdx = Number(raw?.correctIndex !== undefined ? raw.correctIndex : raw?.correctIndices?.[0]);
  const safeCorrectIndex =
    Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < dedupedOptions.length ? rawIdx : 0;
  return {
    id: cleanStr(raw?.id, fallbackId),
    question: cleanStr(raw?.question),
    options: dedupedOptions,
    correctIndex: safeCorrectIndex,
    explanation: cleanStr(raw?.explanation),
    outcomeCode: cleanStr(raw?.outcomeCode, fallbackOutcomeCode),
  };
}

export function normalizeScenarioContent(
  raw: any,
  fallbackId: string
): GeneratedScenarioContent {
  const ct = cleanStr(raw?.contextType, 'Workplace');
  const contextType: GeneratedScenarioContent['contextType'] =
    ct === 'Branching / Decision' || ct === 'AI Application' ? ct : 'Workplace';
  const situation = cleanStr(raw?.situation);
  const decisionPrompt = cleanStr(raw?.decisionPrompt);
  const modelDebrief = cleanStr(raw?.modelDebrief);
  const commonMistakes = cleanStringArray(raw?.commonMistakes);
  const validMistakes = commonMistakes.filter(m => m.length >= 5);
  const situationWords = situation.split(/\s+/).filter(Boolean).length;
  const decisionPromptWords = decisionPrompt.split(/\s+/).filter(Boolean).length;
  const modelDebriefWords = modelDebrief.split(/\s+/).filter(Boolean).length;
  const needsAuthoring =
    Boolean(raw?.needsAuthoring) ||
    situationWords < 10 ||
    decisionPromptWords < 5 ||
    modelDebriefWords < 10 ||
    validMistakes.length === 0;
  return {
    id: cleanStr(raw?.id, fallbackId),
    title: cleanStr(raw?.title),
    contextType,
    ...(cleanStr(raw?.role) ? { role: cleanStr(raw?.role) } : {}),
    ...(cleanStr(raw?.objective) ? { objective: cleanStr(raw?.objective) } : {}),
    ...(cleanStr(raw?.constraints) ? { constraints: cleanStr(raw?.constraints) } : {}),
    situation,
    challenge: cleanStr(raw?.challenge),
    decisionPrompt,
    ...(Array.isArray(raw?.decisionOptions) && cleanStringArray(raw.decisionOptions).length > 0
      ? { decisionOptions: cleanStringArray(raw.decisionOptions) }
      : {}),
    ...(cleanStr(raw?.recommendedAction) ? { recommendedAction: cleanStr(raw?.recommendedAction) } : {}),
    modelDebrief,
    ...(commonMistakes.length > 0 ? { commonMistakes } : {}),
    keyTakeaway: cleanStr(raw?.keyTakeaway),
    needsAuthoring,
    ...(needsAuthoring && cleanStr(raw?.needsAuthoringReason)
      ? { needsAuthoringReason: cleanStr(raw?.needsAuthoringReason) }
      : {}),
  };
}

export function normalizeCaseStudyContent(
  raw: any,
  fallbackId: string
): GeneratedCaseStudyContent {
  const background = cleanStr(raw?.background);
  const stakeholders = cleanStringArray(raw?.stakeholders);
  const dataPoints = cleanStringArray(raw?.dataPoints);
  const analysisQuestions = cleanStringArray(raw?.analysisQuestions);
  const facilitatorNotes = cleanStr(raw?.facilitatorNotes);
  const needsAuthoring =
    Boolean(raw?.needsAuthoring) ||
    !background ||
    background.split(/\s+/).filter(Boolean).length < 20;
  return {
    id: cleanStr(raw?.id, fallbackId),
    title: cleanStr(raw?.title),
    background,
    ...(stakeholders.length > 0 ? { stakeholders } : {}),
    ...(dataPoints.length > 0 ? { dataPoints } : {}),
    analysisQuestions,
    facilitatorNotes,
    needsAuthoring,
    ...(needsAuthoring && cleanStr(raw?.needsAuthoringReason)
      ? { needsAuthoringReason: cleanStr(raw?.needsAuthoringReason) }
      : {}),
  };
}

export function normalizeLessonContentOutput(
  raw: any,
  modulePlan: CurriculumModulePlan,
  lessonPlan: { id: string; title: string; durationMinutes: number },
  lessonIndex: number,
  fallbackOutcomeIds: string[]
): GeneratedLessonContent {
  const outcomeIds = cleanStringArray(raw?.outcomeIds);
  const keyTerminology = Array.isArray(raw?.keyTerminology)
    ? raw.keyTerminology
        .filter((k: any) => k && cleanStr(k.term) && cleanStr(k.definition))
        .map((k: any) => ({
          term: cleanStr(k.term),
          definition: cleanStr(k.definition),
          needsAuthoring: false,
        }))
    : [];

  const sourceClaims: ContentClaimReference[] = Array.isArray(raw?.sourceClaims)
    ? raw.sourceClaims
        .filter((c: any) => c && cleanStr(c.claim))
        .map((c: any, idx: number) => ({
          id: cleanStr(c.id, `clm-${lessonIndex + 1}-${idx + 1}`),
          claim: cleanStr(c.claim),
          ...(cleanStr(c.sourceId) ? { sourceId: cleanStr(c.sourceId) } : {}),
          sourceTitle: cleanStr(c.sourceTitle, 'Subject Domain Practice'),
          status: normalizeClaimStatus(c.status),
        }))
    : [];

  const durationRaw = Number(raw?.durationMinutes);
  const durationMinutes =
    Number.isFinite(durationRaw) && durationRaw > 0
      ? Math.round(durationRaw)
      : Number(lessonPlan.durationMinutes) || 35;

  const needsAuthoring =
    typeof raw?.needsAuthoring === 'boolean'
      ? raw.needsAuthoring
      : cleanStr(raw?.explanation).split(/\s+/).filter(Boolean).length < 350;

  return {
    id: cleanStr(raw?.id, `les-content-${modulePlan.order}-${lessonIndex + 1}`),
    lessonPlanId: cleanStr(raw?.lessonPlanId, lessonPlan.id),
    outcomeIds: outcomeIds.length > 0 ? outcomeIds : fallbackOutcomeIds,
    title: cleanStr(raw?.title, lessonPlan.title),
    durationMinutes,
    explanation: cleanStr(raw?.explanation),
    keyTerminology,
    workedExamples: cleanStringArray(raw?.workedExamples),
    practicalApplication: cleanStr(raw?.practicalApplication),
    guidedActivity: cleanStr(raw?.guidedActivity),
    sourceClaims,
    ...(cleanStr(raw?.sourceSpecContext) ? { sourceSpecContext: cleanStr(raw?.sourceSpecContext) } : {}),
    needsAuthoring,
    ...(needsAuthoring && cleanStr(raw?.needsAuthoringReason)
      ? { needsAuthoringReason: cleanStr(raw?.needsAuthoringReason) }
      : {}),
    editStatus: 'ai_draft',
  };
}

export function normalizeModuleScaffoldOutput(
  raw: any,
  modulePlan: CurriculumModulePlan,
  outcomes: LearningOutcomesPlan
): GeneratedModuleContent {
  const modOutcomes = (outcomes.moduleOutcomes || []).filter(o => o.moduleId === modulePlan.id);
  const defaultOutcomeCode = modOutcomes[0]?.code || 'MLO-1';

  const workplaceCaseStudies = (
    Array.isArray(raw?.workplaceCaseStudies) ? raw.workplaceCaseStudies : []
  )
    .filter((c: any) => c && (cleanStr(c.title) || cleanStr(c.background)))
    .map((c: any, idx: number) => normalizeCaseStudyContent(c, `cs-${modulePlan.order}-${idx + 1}`));

  const scenarios = (Array.isArray(raw?.scenarios) ? raw.scenarios : [])
    .filter((s: any) => s && (cleanStr(s.title) || cleanStr(s.situation)))
    .map((s: any, idx: number) => normalizeScenarioContent(s, `sc-${modulePlan.order}-${idx + 1}`));

  const knowledgeChecks = (Array.isArray(raw?.knowledgeChecks) ? raw.knowledgeChecks : [])
    .filter((k: any) => k && cleanStr(k.question))
    .map((k: any, idx: number) =>
      normalizeKnowledgeCheckItem(k, `kc-${modulePlan.order}-${idx + 1}`, defaultOutcomeCode)
    );

  return {
    id: `content-${modulePlan.id}`,
    moduleId: modulePlan.id,
    moduleNumber: modulePlan.order,
    title: modulePlan.title,
    introduction: cleanStr(
      raw?.introduction,
      `Module ${modulePlan.order}: ${modulePlan.title}`
    ),
    learningObjectives:
      cleanStringArray(raw?.learningObjectives).length > 0
        ? cleanStringArray(raw.learningObjectives)
        : modOutcomes.map(o => `${o.code}: ${o.statement}`),
    lessons: [],
    workplaceCaseStudies,
    scenarios,
    knowledgeChecks,
    summary: cleanStr(raw?.summary),
    furtherLearningResources: cleanStringArray(raw?.furtherLearningResources),
    editStatus: 'ai_draft',
    lastGeneratedAt: new Date().toISOString(),
  };
}

/* ============================================================================
 * STAGE 5 PER-SECTION QUALITY CONTRACTS
 * ============================================================================ */

export interface QualityContractResult {
  passed: boolean;
  violations: string[];
}

export interface AssessmentStrategyContractResult extends QualityContractResult {
  scenarioMcqCount: number;
  practicalTaskCount: number;
  hasCapstoneSynthesis: boolean;
}

function countWordsSimple(text: unknown): number {
  const s = cleanStr(text);
  if (!s) return 0;
  return s.split(/\s+/).filter(Boolean).length;
}

function buildTokenShinglesForContract(text: string, size = 4): Set<string> {
  const tokens = cleanStr(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return new Set();
  if (tokens.length <= size) return new Set([tokens.join(' ')]);
  const shingles = new Set<string>();
  for (let i = 0; i <= tokens.length - size; i++) {
    shingles.add(tokens.slice(i, i + size).join(' '));
  }
  return shingles;
}

function jaccardSimilarity(a: string, b: string): number {
  const sa = buildTokenShinglesForContract(a, 4);
  const sb = buildTokenShinglesForContract(b, 4);
  if (sa.size === 0 || sb.size === 0) return 0;
  let intersection = 0;
  for (const s of sa) {
    if (sb.has(s)) intersection++;
  }
  const minSize = Math.min(sa.size, sb.size);
  return minSize > 0 ? intersection / minSize : 0;
}

export function detectAiToolsRelevantToLesson(
  lessonText: string,
  brief?: Partial<CourseBrief>
): boolean {
  if (brief?.aiIntegrationMode === 'none') return false;
  if (brief?.aiIntegrationMode === 'core') return true;
  const corpus = `${brief?.title || ''} ${brief?.industryDomain || ''} ${lessonText}`.toLowerCase();
  return /\b(ai|artificial intelligence|llm|generative|chatgpt|claude|gemini|copilot|prompt|language model|machine learning)\b/i.test(
    corpus
  );
}

export function countCompletePromptWalkthroughs(text: string): number {
  if (!text) return 0;
  const matches = new Set<string>();

  // 1. Labelled prompt blocks (supports newline-started OR inline e.g. "Walkthrough — Prompt: ... Output: ..." or ". Revised Prompt: ...")
  const labelledPattern =
    /(?:^|\n|[—–.;]\s+)\s*(?:[-*#>]|\d+\.)?\s*\*{0,2}(?:example\s+|sample\s+|copy[-\s]?paste\s+|parameterised\s+|parameterized\s+|reusable\s+|revised\s+|improved\s+|verification\s+)?prompt(?:\s+(?:template|\d+|[A-C]))?\s*:\*{0,2}\s*([\s\S]+?)(?=(?:\n\s*(?:[#*]{2,}|(?:example\s+|sample\s+|flawed\s+ai\s+|expected\s+)?output\s*:|correction\b|(?:revised|improved|example|sample)\s+prompt\s*:))|(?:\s+(?:Flawed\s+AI\s+Output|Expected\s+Output|Example\s+Output|Output|Correction\s*&?\s*Human\s+Review|Revised\s+Prompt|Improved\s+Prompt)\s*:)|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = labelledPattern.exec(text)) !== null) {
    const body = cleanStr(m[1]);
    if (countWordsSimple(body) >= 12) {
      matches.add(body.slice(0, 80).toLowerCase());
    }
  }

  // 2. Fenced code/prompt blocks containing parameter variables or imperative instruction
  const fencedPattern = /```(?:[a-zA-Z]*)\n([\s\S]*?)```/g;
  while ((m = fencedPattern.exec(text)) !== null) {
    const body = cleanStr(m[1]);
    const hasParamOrDirective =
      /(\[[^\]]+\]|\{[^}]+\}|\b(role|context|task|format|constraints|audience|tone|act as|draft|analyse|analyze|review)\b)/i.test(
        body
      );
    if (hasParamOrDirective && countWordsSimple(body) >= 12) {
      matches.add(body.slice(0, 80).toLowerCase());
    }
  }

  return matches.size;
}

export function hasAiFailureCase(text: string): boolean {
  if (!text) return false;
  const hasFailureSignal =
    /\b(hallucinat(?:e|ed|es|ion|ing)|fabricated\s+(?:citation|statistic|quote|source|case|law)|flawed\s+(?:ai|output|prompt|draft)|ai\s+failure|failure\s+mode|model\s+(?:error|mistake|overclaim)|incorrect\s+ai|unverified\s+ai|prompt\s+injection|data\s+leakage|pii\s+exposure|poor\s+prompt\s+vs|before\s*(?:vs\.?|\/)\s*after)\b/i.test(
      text
    );
  const hasRemediationSignal =
    /\b(verif(?:y|ied|ication)|correct(?:ed|ion)?|fix(?:ed)?|red[-\s]?flag|human\s+(?:review|sign[-\s]?off|oversight)|audit|check(?:ed|list)?|sanitis(?:e|ed)|redact)\b/i.test(
      text
    );
  return hasFailureSignal && hasRemediationSignal;
}

export function validateLessonQualityContract(
  lesson: GeneratedLessonContent,
  brief?: Partial<CourseBrief>
): QualityContractResult {
  const violations: string[] = [];
  const explanation = cleanStr(lesson.explanation);
  const explanationWords = countWordsSimple(explanation);

  if (explanationWords < 380) {
    violations.push(
      `Lesson explanation is too short (${explanationWords} words; require >= 380 words of structured instructional prose).`
    );
  }

  const subheadingCount = (explanation.match(/^###\s+.+/gm) || []).length;
  if (subheadingCount < 2) {
    violations.push(
      'Lesson explanation lacks structured Markdown ### subheadings (require at least 2 ### sections).'
    );
  }

  const examples = cleanStringArray(lesson.workedExamples);
  if (examples.length < 2) {
    violations.push(
      `Lesson requires >= 2 substantive workedExamples (found ${examples.length}).`
    );
  } else {
    examples.forEach((ex, i) => {
      if (countWordsSimple(ex) < 20) {
        violations.push(
          `workedExamples[${i}] is too brief (${countWordsSimple(ex)} words; require >= 20 words showing concrete inputs and outputs).`
        );
      }
    });
  }

  const guided = cleanStr(lesson.guidedActivity);
  if (countWordsSimple(guided) < 20) {
    violations.push(
      `guidedActivity is too brief (${countWordsSimple(guided)} words; require >= 20 words with explicit deliverable and self-check criteria).`
    );
  } else if (
    !/\b(deliverable|checklist|rubric|criteria|self[-\s]?check|submit|draft|produce|document|template|memo|scorecard)\b/i.test(
      guided
    )
  ) {
    violations.push(
      'guidedActivity must specify a concrete learner deliverable and self-check or evaluation criteria.'
    );
  }

  const practical = cleanStr(lesson.practicalApplication);
  if (countWordsSimple(practical) < 15) {
    violations.push(
      `practicalApplication is too brief (${countWordsSimple(practical)} words; require >= 15 words of workplace transfer steps).`
    );
  }

  if (guided && practical && jaccardSimilarity(guided, practical) > 0.55) {
    violations.push(
      'practicalApplication duplicates guidedActivity (>55% overlap); each must present a distinct task.'
    );
  }

  if (examples.length > 0 && guided) {
    if (examples.some(ex => jaccardSimilarity(ex, guided) > 0.55)) {
      violations.push(
        'guidedActivity repeats workedExamples text (>55% overlap); keep demonstrations and exercises distinct.'
      );
    }
  }

  if (examples.length > 0 && practical) {
    if (examples.some(ex => jaccardSimilarity(ex, practical) > 0.55)) {
      violations.push(
        'practicalApplication repeats workedExamples text (>55% overlap).'
      );
    }
  }

  const terms = Array.isArray(lesson.keyTerminology)
    ? lesson.keyTerminology.filter(k => cleanStr(k?.term) && cleanStr(k?.definition))
    : [];
  if (terms.length < 2) {
    violations.push(
      `keyTerminology requires >= 2 well-defined domain terms (found ${terms.length}).`
    );
  } else {
    terms.forEach(kt => {
      if (countWordsSimple(kt.definition) < 6) {
        violations.push(`Key term "${kt.term}" definition is too terse (<6 words).`);
      }
    });
  }

  const fullLessonCorpus = [
    lesson.title,
    explanation,
    ...examples,
    guided,
    practical,
    lesson.sourceSpecContext || '',
  ].join('\n');

  if (detectAiToolsRelevantToLesson(fullLessonCorpus, brief)) {
    const promptCount = countCompletePromptWalkthroughs(
      [explanation, ...examples, guided, practical].join('\n')
    );
    if (promptCount < 3) {
      violations.push(
        `AI-tool lesson requires >= 3 complete parameterised copy-pasteable prompt walk-throughs (found ${promptCount}). Format each clearly with "Prompt:" or a fenced block and [variable] placeholders.`
      );
    }
    if (!hasAiFailureCase([explanation, ...examples, guided, practical].join('\n'))) {
      violations.push(
        'AI-tool lesson requires >= 1 concrete flawed AI failure case (e.g., hallucination, fabricated citation, bias, or data leakage) paired with verification/correction steps.'
      );
    }
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}

export function validateScenarioQualityContract(
  sc: GeneratedScenarioContent
): QualityContractResult {
  const violations: string[] = [];
  if (!cleanStr(sc.role)) violations.push('Scenario missing non-empty "role".');
  if (!cleanStr(sc.objective)) violations.push('Scenario missing non-empty "objective".');
  if (!cleanStr(sc.constraints)) violations.push('Scenario missing non-empty "constraints".');
  if (countWordsSimple(sc.situation) < 15) {
    violations.push('Scenario "situation" must be a concrete workplace narrative (>= 15 words).');
  }
  if (countWordsSimple(sc.decisionPrompt) < 6) {
    violations.push('Scenario "decisionPrompt" must ask a specific decision question (>= 6 words).');
  }
  const options = cleanStringArray(sc.decisionOptions);
  if (options.length < 4) {
    violations.push(`Scenario "decisionOptions" requires >= 4 distinct options (found ${options.length}).`);
  } else if (options.some(o => /\b(all|none)\s+of\s+the\s+above\b/i.test(o))) {
    violations.push('Scenario "decisionOptions" must not include "All/None of the above".');
  }
  if (!cleanStr(sc.recommendedAction)) {
    violations.push('Scenario missing "recommendedAction".');
  }
  const mistakes = cleanStringArray(sc.commonMistakes);
  if (mistakes.length < 2) {
    violations.push(`Scenario "commonMistakes" requires 2–3 distinct mistakes (found ${mistakes.length}).`);
  }
  if (countWordsSimple(sc.modelDebrief) < 15) {
    violations.push('Scenario "modelDebrief" must explain reasoning thoroughly (>= 15 words).');
  }
  return {
    passed: violations.length === 0,
    violations,
  };
}

export function validateModuleScenariosVariety(
  scenarios: GeneratedScenarioContent[]
): QualityContractResult {
  const violations: string[] = [];
  if (!Array.isArray(scenarios) || scenarios.length < 3) {
    violations.push(`Module requires >= 3 workplace scenarios (found ${scenarios?.length || 0}).`);
    return { passed: false, violations };
  }
  const roleSet = new Set(
    scenarios
      .map(s => cleanStr(s.role).toLowerCase())
      .filter(Boolean)
  );
  if (roleSet.size < Math.min(scenarios.length, 2)) {
    violations.push('Scenarios repeat the same role across all scenarios; vary roles and South African workplace sectors.');
  }
  const titleSet = new Set(
    scenarios.map(s => cleanStr(s.title).toLowerCase()).filter(Boolean)
  );
  if (titleSet.size < scenarios.length) {
    violations.push('Duplicate scenario titles detected within the module.');
  }
  return { passed: violations.length === 0, violations };
}

export function validateCaseStudyQualityContract(
  cs: GeneratedCaseStudyContent
): QualityContractResult {
  const violations: string[] = [];
  if (countWordsSimple(cs.background) < 40) {
    violations.push(
      `Case study "${cs.title || cs.id}" background narrative is too short (${countWordsSimple(cs.background)} words; require >= 40 words).`
    );
  }
  const stakeholders = cleanStringArray(cs.stakeholders);
  if (stakeholders.length < 2) {
    violations.push(
      `Case study "${cs.title || cs.id}" requires >= 2 named stakeholders (found ${stakeholders.length}).`
    );
  }
  const dataPoints = cleanStringArray(cs.dataPoints);
  if (dataPoints.length < 2) {
    violations.push(
      `Case study "${cs.title || cs.id}" requires >= 2 dataPoints (source-cited or labelled hypothetical; found ${dataPoints.length}).`
    );
  }
  const questions = cleanStringArray(cs.analysisQuestions);
  if (questions.length < 3) {
    violations.push(
      `Case study "${cs.title || cs.id}" requires >= 3 analysisQuestions (found ${questions.length}).`
    );
  }
  if (countWordsSimple(cs.facilitatorNotes) < 20) {
    violations.push(
      `Case study "${cs.title || cs.id}" facilitatorNotes requires >= 20 words of model debrief guidance.`
    );
  }
  return {
    passed: violations.length === 0,
    violations,
  };
}

export function validateAssessmentStrategyContract(
  plan: {
    passRequirementPercent: number;
    knowledgeWeightPercent: number;
    practicalWeightPercent: number;
    strategySummary: string;
    items: AssessmentItem[];
  },
  brief?: Partial<CourseBrief>
): AssessmentStrategyContractResult {
  const violations: string[] = [];
  const items = Array.isArray(plan?.items) ? plan.items : [];

  const kDeclared = Number(plan?.knowledgeWeightPercent) || 0;
  const pDeclared = Number(plan?.practicalWeightPercent) || 0;
  if (kDeclared + pDeclared !== 100) {
    violations.push(
      `Declared Knowledge (${kDeclared}%) + Practical (${pDeclared}%) weights must equal 100%.`
    );
  }

  const totalWeight = items.reduce((sum, it) => sum + (Number(it.weightingPercent) || 0), 0);
  const actualK = items
    .filter(it => it.assessmentDomain === 'knowledge')
    .reduce((sum, it) => sum + (Number(it.weightingPercent) || 0), 0);
  const actualP = items
    .filter(it => it.assessmentDomain === 'practical')
    .reduce((sum, it) => sum + (Number(it.weightingPercent) || 0), 0);
  if (Math.round(totalWeight) !== 100) {
    violations.push(`Total assessment item weights equal ${totalWeight}% instead of 100%.`);
  }
  if (kDeclared + pDeclared === 100 && (Math.round(actualK) !== kDeclared || Math.round(actualP) !== pDeclared)) {
    violations.push(
      `Knowledge (${actualK}%) and Practical (${actualP}%) item totals do not match declared split (${kDeclared}% / ${pDeclared}%).`
    );
  }

  // Scenario-based MCQs (>= 10)
  const mcqItems = items.filter(it => it.type === 'mcq' || it.type === 'multi_response');
  if (mcqItems.length < 10) {
    violations.push(
      `Stage 4 Assessment Plan requires >= 10 scenario-based MCQs (found ${mcqItems.length}).`
    );
  }
  for (const mcq of mcqItems) {
    const opts = cleanStringArray(mcq.options);
    const keys = Array.isArray(mcq.correctIndices) ? mcq.correctIndices : [];
    const badKey = keys.length === 0 || keys.some(k => !Number.isInteger(k) || k < 0 || k >= opts.length);
    if (opts.length < 4 || badKey || !cleanStr(mcq.explanation) || countWordsSimple(mcq.promptOrQuestion) < 10) {
      violations.push(
        `MCQ "${mcq.title || mcq.id}" must present a scenario-framed question (>= 10 words), 4 distinct plausible options, a valid answer key, and an explanation.`
      );
      break;
    }
  }

  // Practical tasks (>= 2) with 4-criterion 100%-weighted rubrics
  const practicalItems = items.filter(
    it =>
      it.assessmentDomain === 'practical' ||
      PRACTICAL_DOMAIN_TYPES.has(it.type)
  );
  if (practicalItems.length < 2) {
    violations.push(
      `Stage 4 Assessment Plan requires >= 2 practical workplace tasks (found ${practicalItems.length}).`
    );
  }

  for (const pItem of practicalItems) {
    const rubric = Array.isArray(pItem.rubric) ? pItem.rubric : [];
    const rubricWeight = rubric.reduce((sum, r) => sum + (Number(r.weightPercent) || 0), 0);
    if (rubric.length < 4 || Math.round(rubricWeight) !== 100) {
      violations.push(
        `Practical assessment "${pItem.title || pItem.id}" requires a >= 4-criterion rubric whose weights sum strictly to 100% (found ${rubric.length} criteria, ${rubricWeight}% total).`
      );
    }
  }

  const aiEnabled = (brief?.aiIntegrationMode || 'partial') !== 'none';
  if (aiEnabled) {
    const aiEvidenceTasks = practicalItems.filter(it => {
      const corpus = [
        it.title,
        it.objective,
        it.instructions,
        it.promptOrQuestion,
        it.modelAnswer,
        it.markingGuide,
        ...(it.rubric || []).map(r => `${r.criterion} ${r.competentStandard}`),
      ]
        .filter(Boolean)
        .join(' ');
      const mentionsPrompt = /\b(?:prompt|parameteris(?:e|ed)|parameteriz(?:e|ed))\b/i.test(corpus);
      const mentionsRawOutput = /\b(?:raw\s+ai\s+output|unmodified\s+ai|ai\s+draft|generated\s+output)\b/i.test(
        corpus
      );
      const mentionsHumanEdits =
        /\b(?:human\s+(?:edit|edits|review|sign[-\s]?off|verif)|verification\s+log|tracked\s+changes|revised\s+draft)\b/i.test(
          corpus
        );
      return mentionsPrompt && mentionsRawOutput && mentionsHumanEdits;
    });
    if (aiEvidenceTasks.length < 2) {
      violations.push(
        `AI-enabled course requires >= 2 practical AI-tool tasks requiring learners to submit (a) parameterised prompt, (b) raw AI output, and (c) human edits / verification log (found ${aiEvidenceTasks.length}).`
      );
    }
  }

  // Capstone synthesis (summative cross-module synthesis)
  const capstones = practicalItems.filter(it => {
    const isCapstoneLabel = /\b(?:capstone|synthesis|integrative)\b/i.test(
      `${it.title} ${it.objective} ${it.instructions}`
    );
    const spansMultipleOutcomes = Array.isArray(it.outcomeIds) && it.outcomeIds.length >= 2;
    return it.classification === 'summative' && (isCapstoneLabel || spansMultipleOutcomes);
  });
  if (capstones.length === 0) {
    violations.push(
      'Stage 4 Assessment Plan requires at least 1 summative cross-module Capstone Synthesis task spanning multiple learning outcomes.'
    );
  }

  // Formative vs summative consistency
  const misclassifiedCapstone = practicalItems.find(
    it =>
      /\b(?:capstone|final\s+synthesis)\b/i.test(it.title || '') &&
      it.classification !== 'summative'
  );
  if (misclassifiedCapstone) {
    violations.push(
      `Capstone assessment "${misclassifiedCapstone.title}" must be classified as "summative", not "formative".`
    );
  }

  return {
    passed: violations.length === 0,
    violations,
    scenarioMcqCount: mcqItems.length,
    practicalTaskCount: practicalItems.length,
    hasCapstoneSynthesis: capstones.length > 0,
  };
}


