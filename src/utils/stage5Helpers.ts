import type {
  CourseProject,
  CurriculumModulePlan,
  GeneratedLessonContent,
  GeneratedModuleContent,
} from '../types';
import { computeUpstreamStageSignatures } from './courseValidation';
import { generateUniqueId } from './id';

export interface Stage5ModuleStatus {
  moduleId: string;
  order: number;
  title: string;
  status: 'complete' | 'partial' | 'missing';
  generatedModule?: GeneratedModuleContent;
  completedLessons: number;
  expectedLessons: number;
}

export interface Stage5CompletionReport {
  completeCount: number;
  remainingCount: number;
  allComplete: boolean;
  moduleStatuses: Stage5ModuleStatus[];
  incompleteLabels: string[];
  orphanedModules: GeneratedModuleContent[];
  relinkableCount: number;
}

function normalizeTitleKey(value: string | undefined): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function isLessonMatchedToPlan(
  lesson: Pick<GeneratedLessonContent, 'lessonPlanId' | 'title'>,
  planLesson: { id: string; title: string }
): boolean {
  if (lesson.lessonPlanId && planLesson.id && lesson.lessonPlanId === planLesson.id) {
    return true;
  }
  const genTitle = normalizeTitleKey(lesson.title);
  const planTitle = normalizeTitleKey(planLesson.title);
  return Boolean(genTitle && planTitle && genTitle === planTitle);
}

export function findMissingPlannedLessons(
  modulePlan: CurriculumModulePlan,
  generatedModule?: GeneratedModuleContent
): CurriculumModulePlan['lessons'] {
  const plannedLessons = Array.isArray(modulePlan.lessons) ? modulePlan.lessons : [];
  if (!generatedModule) return plannedLessons;
  const existingLessons = Array.isArray(generatedModule.lessons) ? generatedModule.lessons : [];
  return plannedLessons.filter(
    lp => !existingLessons.some(gl => isLessonMatchedToPlan(gl, lp))
  );
}

export function analyzeStage5Completion(
  plannedModules: CurriculumModulePlan[],
  generatedModules: GeneratedModuleContent[]
): Stage5CompletionReport {
  const plannedList = Array.isArray(plannedModules) ? plannedModules : [];
  const generatedList = Array.isArray(generatedModules) ? generatedModules : [];
  const plannedById = new Set(plannedList.map(m => m.id));

  const moduleStatuses: Stage5ModuleStatus[] = plannedList.map(pm => {
    const gm = generatedList.find(m => m.moduleId === pm.id);
    const expectedLessons = Array.isArray(pm.lessons) ? pm.lessons.length : 0;
    const completedLessons = gm && Array.isArray(gm.lessons) ? gm.lessons.length : 0;
    const status: Stage5ModuleStatus['status'] = !gm
      ? 'missing'
      : expectedLessons === 0 || completedLessons >= expectedLessons
      ? 'complete'
      : 'partial';

    return {
      moduleId: pm.id,
      order: pm.order,
      title: pm.title,
      status,
      generatedModule: gm,
      completedLessons,
      expectedLessons,
    };
  });

  const completeCount = moduleStatuses.filter(s => s.status === 'complete').length;
  const remainingCount = plannedList.length - completeCount;
  const allComplete = plannedList.length > 0 && remainingCount === 0;

  const incompleteLabels = moduleStatuses
    .filter(s => s.status !== 'complete')
    .map(s =>
      s.status === 'missing'
        ? `M${s.order}: ${s.title} (not generated)`
        : `M${s.order}: ${s.title} (${s.completedLessons}/${s.expectedLessons} lessons)`
    );

  const orphanedModules = generatedList.filter(gm => !plannedById.has(gm.moduleId));

  // Count how many orphaned modules match an incomplete or missing planned module
  const unmatchedPlanned = new Set(
    moduleStatuses.filter(s => s.status !== 'complete').map(s => s.moduleId)
  );
  let relinkableCount = 0;
  const claimedTargetIds = new Set<string>();
  for (const orphan of orphanedModules) {
    const match =
      plannedList.find(
        pm =>
          unmatchedPlanned.has(pm.id) &&
          !claimedTargetIds.has(pm.id) &&
          (pm.order === orphan.moduleNumber ||
            normalizeTitleKey(pm.title) === normalizeTitleKey(orphan.title))
      ) ||
      plannedList.find(
        pm =>
          !claimedTargetIds.has(pm.id) &&
          (pm.order === orphan.moduleNumber ||
            normalizeTitleKey(pm.title) === normalizeTitleKey(orphan.title))
      );
    if (match) {
      claimedTargetIds.add(match.id);
      relinkableCount++;
    }
  }

  return {
    completeCount,
    remainingCount,
    allComplete,
    moduleStatuses,
    incompleteLabels,
    orphanedModules,
    relinkableCount,
  };
}

export function alignModuleLessonsToPlan(
  modPlan: CurriculumModulePlan,
  modContent: GeneratedModuleContent
): GeneratedModuleContent {
  const planLessons = Array.isArray(modPlan.lessons) ? modPlan.lessons : [];
  const rawLessons = Array.isArray(modContent.lessons) ? modContent.lessons : [];
  const usedPlanIds = new Set<string>();

  const remappedLessons = rawLessons.map((lesson, idx) => {
    let matchedPlan =
      planLessons.find(pl => pl.id === lesson.lessonPlanId && !usedPlanIds.has(pl.id)) ||
      planLessons.find(
        pl =>
          !usedPlanIds.has(pl.id) &&
          normalizeTitleKey(pl.title) === normalizeTitleKey(lesson.title)
      ) ||
      (planLessons[idx] && !usedPlanIds.has(planLessons[idx].id) ? planLessons[idx] : undefined);

    if (matchedPlan) {
      usedPlanIds.add(matchedPlan.id);
    }

    return {
      ...lesson,
      lessonPlanId: matchedPlan ? matchedPlan.id : lesson.lessonPlanId,
    };
  });

  return {
    ...modContent,
    moduleId: modPlan.id,
    moduleNumber: modPlan.order,
    title: modPlan.title || modContent.title,
    lessons: remappedLessons,
  };
}

export function relinkContentModulesToCurriculum(
  curriculumModules: CurriculumModulePlan[],
  contentModules: GeneratedModuleContent[],
  options?: { dropUnmatched?: boolean }
): GeneratedModuleContent[] {
  const dropUnmatched = Boolean(options?.dropUnmatched);
  const byTargetId = new Map<string, GeneratedModuleContent>();
  const unmatchedOrphans: GeneratedModuleContent[] = [];
  const plannedIds = new Set(curriculumModules.map(m => m.id));

  for (const gm of contentModules) {
    if (plannedIds.has(gm.moduleId)) {
      const plan = curriculumModules.find(m => m.id === gm.moduleId)!;
      byTargetId.set(plan.id, alignModuleLessonsToPlan(plan, gm));
    } else {
      unmatchedOrphans.push(gm);
    }
  }

  const remainingOrphans: GeneratedModuleContent[] = [];

  for (const orphan of unmatchedOrphans) {
    const targetPlan =
      curriculumModules.find(
        pm =>
          !byTargetId.has(pm.id) &&
          (pm.order === orphan.moduleNumber ||
            (normalizeTitleKey(pm.title) !== '' &&
              normalizeTitleKey(pm.title) === normalizeTitleKey(orphan.title)))
      ) ||
      curriculumModules.find(pm => {
        const current = byTargetId.get(pm.id);
        const currentCount = current?.lessons?.length || 0;
        const orphanCount = orphan.lessons?.length || 0;
        return (
          current &&
          currentCount === 0 &&
          orphanCount > 0 &&
          (pm.order === orphan.moduleNumber ||
            normalizeTitleKey(pm.title) === normalizeTitleKey(orphan.title))
        );
      });

    if (targetPlan) {
      byTargetId.set(targetPlan.id, alignModuleLessonsToPlan(targetPlan, orphan));
    } else {
      remainingOrphans.push(orphan);
    }
  }

  const linked = curriculumModules
    .map(pm => byTargetId.get(pm.id))
    .filter((m): m is GeneratedModuleContent => Boolean(m));

  return dropUnmatched ? linked : [...linked, ...remainingOrphans];
}

export function relinkOrphanedContentModules(
  project: CourseProject,
  options?: { dropUnmatched?: boolean }
): CourseProject {
  const sigs = computeUpstreamStageSignatures(project);
  const nextModules = relinkContentModulesToCurriculum(
    project.curriculum.modules,
    project.content.modules,
    options
  );
  return {
    ...project,
    content: {
      ...project.content,
      upstreamCurriculumSignature: sigs.curriculumSignature,
      upstreamOutcomesSignature: sigs.outcomesSignature,
      modules: nextModules,
    },
  };
}

export function createManualLessonDraft(
  modulePlan: CurriculumModulePlan,
  lessonPlan: { id: string; title: string; durationMinutes: number; purpose?: string; keyTerms?: string[] },
  lessonIndex: number,
  fallbackOutcomeIds: string[]
): GeneratedLessonContent {
  const duration =
    Number.isFinite(Number(lessonPlan.durationMinutes)) && Number(lessonPlan.durationMinutes) > 0
      ? Math.round(Number(lessonPlan.durationMinutes))
      : 30;
  return {
    id: generateUniqueId(`les-${modulePlan.order}-${lessonIndex + 1}`),
    lessonPlanId: lessonPlan.id,
    outcomeIds: fallbackOutcomeIds,
    title: lessonPlan.title || `Lesson ${lessonIndex + 1}`,
    durationMinutes: duration,
    explanation: lessonPlan.purpose
      ? `${lessonPlan.purpose}\n\n[Expand with subject explanations, technical rules, and workplace examples.]`
      : `Add detailed subject explanations, rules, and workplace examples for ${lessonPlan.title || `Lesson ${lessonIndex + 1}`}.`,
    keyTerminology: Array.isArray(lessonPlan.keyTerms)
      ? lessonPlan.keyTerms.map(term => ({ term, definition: '' }))
      : [],
    workedExamples: [''],
    practicalApplication: '',
    guidedActivity: '',
    sourceClaims: [],
    editStatus: 'human_edited',
  };
}
