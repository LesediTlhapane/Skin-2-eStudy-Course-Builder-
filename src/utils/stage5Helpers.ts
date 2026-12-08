import type {
  CourseProject,
  CurriculumModulePlan,
  GeneratedLessonContent,
  GeneratedModuleContent,
  ModuleValidationReport,
  QAIssueItem,
} from '../types.js';
import { computeUpstreamStageSignatures } from './courseValidation.js';
import { generateUniqueId } from './id.js';
import {
  computeModuleValidationSignature,
  getCachedModuleValidation,
} from './validationCache.js';
import { detectPlaceholderOrDuplicateContent } from './validationChecks.js';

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
    const matchedPlan =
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

export function validateStage5Module(
  project: CourseProject,
  moduleId: string
): ModuleValidationReport {
  const modPlan = (project.curriculum?.modules || []).find(m => m.id === moduleId);
  const modContent = (project.content?.modules || []).find(m => m.moduleId === moduleId);
  const moduleNumber = modContent?.moduleNumber ?? modPlan?.order ?? 1;
  const signature = computeModuleValidationSignature(project, modPlan, modContent);

  const { result, fromCache } = getCachedModuleValidation<Omit<ModuleValidationReport, 'fromCache'>>(
    signature,
    () => {
      const blockers: QAIssueItem[] = [];
      const warnings: QAIssueItem[] = [];
      const advisories: QAIssueItem[] = [];

      if (!modContent) {
        blockers.push({
          id: `blk-missing-mod-${moduleId}`,
          severity: 'blocking',
          tier: 'critical',
          repairStrategy: 'ai_item_repair',
          rule: 'Module Content Required',
          description: `Module ${moduleNumber} has no generated Stage 5 learning content yet.`,
          stage: 5,
          moduleNumber,
          affectedSection: `Stage 5 · Module ${moduleNumber}`,
          recommendedFix: `Generate Module ${moduleNumber} in Stage 5.`,
        });
      } else {
        const expectedLessons = modPlan?.lessons?.length || 0;
        const actualLessons = modContent.lessons?.length || 0;
        if (expectedLessons > 0 && actualLessons === 0) {
          blockers.push({
            id: `blk-empty-mod-lessons-${moduleNumber}`,
            severity: 'blocking',
            tier: 'critical',
            repairStrategy: 'ai_item_repair',
            rule: 'Module Lessons Missing',
            description: `Module ${moduleNumber} ("${modContent.title}") has 0 generated lessons (${expectedLessons} planned).`,
            stage: 5,
            moduleNumber,
            affectedSection: `Stage 5 · Module ${moduleNumber}`,
            recommendedFix: 'Generate missing planned lessons for this module.',
          });
        } else if (expectedLessons > actualLessons) {
          warnings.push({
            id: `warn-partial-lessons-mod-${moduleNumber}`,
            severity: 'warning',
            tier: 'warning',
            repairStrategy: 'ai_item_repair',
            rule: 'Module Lesson Count Divergence',
            description: `Module ${moduleNumber} has ${actualLessons}/${expectedLessons} planned lessons.`,
            stage: 5,
            moduleNumber,
            affectedSection: `Stage 5 · Module ${moduleNumber}`,
            recommendedFix: 'Generate remaining planned lessons or update Stage 2.',
          });
        }

        // Run targeted placeholder/duplicate/short-lesson checks scoped ONLY to this module
        const scopedProject: CourseProject = {
          ...project,
          curriculum: {
            ...project.curriculum,
            coverageChecks: [],
            modules: modPlan ? [modPlan] : [],
          },
          content: {
            ...project.content,
            modules: [modContent],
          },
          assessments: {
            ...project.assessments,
            items: [],
          },
        };
        const contentBlockers = detectPlaceholderOrDuplicateContent(scopedProject).map(b => ({
          ...b,
          tier: 'critical' as const,
          repairStrategy: 'ai_item_repair' as const,
        }));
        blockers.push(...contentBlockers);

        // Orientation, objectives, KCs, scenarios, and duration checks scoped to this module
        if (!modContent.introduction?.trim() || !modContent.summary?.trim()) {
          warnings.push({
            id: `warn-mod-orientation-${moduleNumber}`,
            severity: 'warning',
            tier: 'warning',
            repairStrategy: 'deterministic',
            rule: 'Module Orientation & Summaries',
            description: `Module ${moduleNumber} lacks an introduction or synthesis summary.`,
            stage: 5,
            moduleNumber,
            affectedSection: `Stage 5 · Module ${moduleNumber}`,
            recommendedFix: 'Run deterministic orientation Quick Fix in Stage 5.',
          });
        }

        if (!Array.isArray(modContent.learningObjectives) || modContent.learningObjectives.length === 0) {
          warnings.push({
            id: `warn-mod-objectives-${moduleNumber}`,
            severity: 'warning',
            tier: 'warning',
            repairStrategy: 'deterministic',
            rule: 'Module Learning Objectives',
            description: `Module ${moduleNumber} is missing learningObjectives metadata.`,
            stage: 5,
            moduleNumber,
            affectedSection: `Stage 5 · Module ${moduleNumber}`,
            recommendedFix: 'Populate learningObjectives from Stage 2/3 outcomes.',
          });
        }

        for (const kc of modContent.knowledgeChecks || []) {
          const opts = Array.isArray(kc.options) ? kc.options : [];
          const badKey =
            opts.length < 2 ||
            !Number.isInteger(kc.correctIndex) ||
            kc.correctIndex < 0 ||
            kc.correctIndex >= opts.length;
          if (badKey) {
            blockers.push({
              id: `blk-mcq-key-kc-${moduleNumber}-${kc.id}`,
              severity: 'blocking',
              tier: 'critical',
              repairStrategy: 'ai_item_repair',
              rule: 'Valid Knowledge Check Answer Key',
              description: `Module ${moduleNumber} knowledge check "${kc.question.slice(0, 60)}" has invalid options or correctIndex.`,
              stage: 5,
              moduleNumber,
              affectedSection: `Stage 5 · Module ${moduleNumber} Knowledge Check`,
              recommendedFix: 'Provide valid authentic options and answer key.',
            });
          } else if (opts.length < 4 || !kc.explanation?.trim()) {
            warnings.push({
              id: `warn-mcq-quality-kc-${moduleNumber}-${kc.id}`,
              severity: 'warning',
              tier: 'warning',
              repairStrategy: 'ai_item_repair',
              rule: 'Knowledge Check Distractor & Rationale Quality',
              description: `Module ${moduleNumber} knowledge check "${kc.question.slice(0, 55)}" needs 4 plausible distractors and rationale.`,
              stage: 5,
              moduleNumber,
              affectedSection: `Stage 5 · Module ${moduleNumber} Knowledge Check`,
              recommendedFix: 'Regenerate or expand Knowledge Check distractors cleanly.',
            });
          }
        }

        for (const les of modContent.lessons || []) {
          if (!les.durationMinutes || les.durationMinutes <= 0) {
            advisories.push({
              id: `adv-lesson-duration-${moduleNumber}-${les.id}`,
              severity: 'info',
              tier: 'advisory',
              repairStrategy: 'deterministic',
              rule: 'Lesson Duration Metadata',
              description: `Lesson "${les.title}" has missing durationMinutes.`,
              stage: 5,
              moduleNumber,
              lessonId: les.id,
              affectedSection: `Stage 5 · M${moduleNumber}: ${les.title}`,
              recommendedFix: 'Set a positive durationMinutes value.',
            });
          }
        }
      }

      const structuralComplete = blockers.length === 0;
      const qualityPass = blockers.length === 0 && warnings.length === 0;
      return {
        moduleId,
        moduleNumber,
        signature,
        cachedAt: new Date().toISOString(),
        structuralComplete,
        qualityPass,
        blockers,
        warnings,
        advisories,
        issues: [...blockers, ...warnings, ...advisories],
      };
    }
  );

  return {
    ...result,
    fromCache,
  };
}

