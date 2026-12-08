import type {
  AIProvider,
  CourseProject,
  GeneratedLessonContent,
  GeneratedModuleContent,
  TemplateImportExpansionStub,
} from '../types.js';
import { computeFullAlignmentReport } from './alignmentHelpers.js';
import {
  apiFetchWithAiBackup,
  compactProjectForApi,
  formatAiErrorMessage,
} from './apiClient.js';
import { autoFixStage4Assessments } from './stage4Helpers.js';

function normTitle(val?: string): string {
  return String(val || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function isNaMod(title?: string, purpose?: string): boolean {
  const isNa = (val?: string) => {
    const clean = String(val || '').trim().toLowerCase().replace(/[.:\s]+$/, '');
    return clean === 'not applicable' || clean === 'n/a' || clean === 'na' || clean === 'none';
  };
  return isNa(title) || (Boolean(purpose?.trim()) && isNa(purpose));
}

export function collectProjectExpansionStubs(project: CourseProject): TemplateImportExpansionStub[] {
  const stubs: TemplateImportExpansionStub[] = [];
  const plannedModules = Array.isArray(project.curriculum?.modules)
    ? project.curriculum.modules
    : [];
  const contentModules = Array.isArray(project.content?.modules)
    ? project.content.modules
    : [];

  const seenLessonKeys = new Set<string>();
  const authoredLessonKeys = new Set<string>();

  for (const cm of contentModules) {
    if (isNaMod(cm.title)) continue;
    const pm = plannedModules.find(m => m.id === cm.moduleId || m.order === cm.moduleNumber);
    const moduleOrder = pm?.order ?? cm.moduleNumber;
    for (const gl of cm.lessons || []) {
      const tKey = normTitle(gl.title);
      if (gl.needsAuthoring) {
        if (gl.lessonPlanId) seenLessonKeys.add(gl.lessonPlanId);
        if (gl.id) seenLessonKeys.add(gl.id);
        if (tKey) seenLessonKeys.add(`title:${moduleOrder}:${tKey}`);
        stubs.push({
          targetType: 'lesson',
          moduleId: cm.moduleId,
          moduleOrder,
          targetId: gl.id,
          title: gl.title,
          reason:
            gl.needsAuthoringReason || 'Imported template lesson stub requires full authoring.',
          templateFieldContext: gl.sourceSpecContext || pm?.purpose || cm.title,
        });
      } else if (String(gl.explanation || '').trim().length >= 80) {
        if (gl.lessonPlanId) authoredLessonKeys.add(gl.lessonPlanId);
        if (gl.id) authoredLessonKeys.add(gl.id);
        if (tKey) authoredLessonKeys.add(`title:${moduleOrder}:${tKey}`);
      }
      for (const kt of gl.keyTerminology || []) {
        if (kt.needsAuthoring) {
          stubs.push({
            targetType: 'key_term',
            moduleId: cm.moduleId,
            moduleOrder,
            targetId: `${gl.id}::${kt.term}`,
            title: kt.term,
            reason: 'Key term stub requires plain-language definition.',
            templateFieldContext: gl.title,
          });
        }
      }
    }
    for (const sc of cm.scenarios || []) {
      if (sc.needsAuthoring) {
        stubs.push({
          targetType: 'scenario',
          moduleId: cm.moduleId,
          moduleOrder,
          targetId: sc.id,
          title: sc.title,
          reason:
            sc.needsAuthoringReason || 'Scenario stub requires full situation and model debrief.',
          templateFieldContext: pm?.purpose || cm.title,
        });
      }
    }
    for (const cs of cm.workplaceCaseStudies || []) {
      if (cs.needsAuthoring) {
        stubs.push({
          targetType: 'case_study',
          moduleId: cm.moduleId,
          moduleOrder,
          targetId: cs.id,
          title: cs.title,
          reason:
            cs.needsAuthoringReason || 'Case study stub requires background and facilitator guide.',
          templateFieldContext: pm?.purpose || cm.title,
        });
      }
    }
  }

  for (const pm of plannedModules) {
    if (isNaMod(pm.title, pm.purpose)) continue;
    for (const pl of pm.lessons || []) {
      if (!pl.needsAuthoring) continue;
      const tKey = `title:${pm.order}:${normTitle(pl.title)}`;
      if (
        seenLessonKeys.has(pl.id) ||
        seenLessonKeys.has(tKey) ||
        authoredLessonKeys.has(pl.id) ||
        authoredLessonKeys.has(tKey)
      ) {
        continue;
      }
      stubs.push({
        targetType: 'lesson',
        moduleId: pm.id,
        moduleOrder: pm.order,
        targetId: pl.id,
        title: pl.title,
        reason:
          pl.needsAuthoringReason || 'Imported template lesson stub requires full authoring.',
        templateFieldContext: pl.sourceSpecContext || pm.purpose || pm.title,
      });
    }
  }

  return stubs;
}

function formatBatchLabel(batch: TemplateImportExpansionStub[]): string {
  if (batch.length === 0) return 'stub';
  const first = batch[0];
  if (first.targetType === 'lesson') {
    return `lesson "${first.title}" (M${first.moduleOrder})`;
  }
  if (first.targetType === 'scenario') {
    return batch.length === 1
      ? `scenario "${first.title}" (M${first.moduleOrder})`
      : `${batch.length} scenarios (M${first.moduleOrder})`;
  }
  if (first.targetType === 'case_study') {
    return batch.length === 1
      ? `case study "${first.title}" (M${first.moduleOrder})`
      : `${batch.length} case studies (M${first.moduleOrder})`;
  }
  return `${batch.length} key term(s) (M${first.moduleOrder})`;
}

/**
 * Splits a template-import expansion queue into serverless-safe micro-batches so each
 * `/api/v2/templates/expand-stubs` HTTP request finishes well under Cloud Run / Vercel 60s ceilings:
 * - Lessons first, 1 lesson per request (each lesson runs 2-3 LLM sub-calls)
 * - Scenarios and case studies grouped by module, max 2 per request
 * - Key terms grouped by module, max 6 per request
 */
export function buildStubExpansionBatches(
  queue: TemplateImportExpansionStub[]
): TemplateImportExpansionStub[][] {
  if (!Array.isArray(queue) || queue.length === 0) return [];

  const lessons: TemplateImportExpansionStub[] = [];
  const scenariosByMod = new Map<string, TemplateImportExpansionStub[]>();
  const casesByMod = new Map<string, TemplateImportExpansionStub[]>();
  const termsByMod = new Map<string, TemplateImportExpansionStub[]>();

  for (const stub of queue) {
    if (!stub || !stub.moduleId) continue;
    if (stub.targetType === 'lesson') {
      lessons.push(stub);
    } else if (stub.targetType === 'scenario') {
      const arr = scenariosByMod.get(stub.moduleId) || [];
      arr.push(stub);
      scenariosByMod.set(stub.moduleId, arr);
    } else if (stub.targetType === 'case_study') {
      const arr = casesByMod.get(stub.moduleId) || [];
      arr.push(stub);
      casesByMod.set(stub.moduleId, arr);
    } else {
      const arr = termsByMod.get(stub.moduleId) || [];
      arr.push(stub);
      termsByMod.set(stub.moduleId, arr);
    }
  }

  const batches: TemplateImportExpansionStub[][] = [];

  for (const les of lessons) {
    batches.push([les]);
  }
  for (const arr of scenariosByMod.values()) {
    for (let i = 0; i < arr.length; i += 2) {
      batches.push(arr.slice(i, i + 2));
    }
  }
  for (const arr of casesByMod.values()) {
    for (let i = 0; i < arr.length; i += 2) {
      batches.push(arr.slice(i, i + 2));
    }
  }
  for (const arr of termsByMod.values()) {
    for (let i = 0; i < arr.length; i += 6) {
      batches.push(arr.slice(i, i + 6));
    }
  }

  return batches;
}

function mergeModuleContentDelta(
  prevMod: GeneratedModuleContent,
  batchMod: GeneratedModuleContent,
  batchStubsForMod: TemplateImportExpansionStub[]
): GeneratedModuleContent {
  const expandAllTargets = batchStubsForMod.length === 0;
  const lessonStubs = batchStubsForMod.filter(s => s.targetType === 'lesson');
  const scenarioStubs = batchStubsForMod.filter(s => s.targetType === 'scenario');
  const caseStubs = batchStubsForMod.filter(s => s.targetType === 'case_study');
  const termStubs = batchStubsForMod.filter(s => s.targetType === 'key_term');

  let nextLessons: GeneratedLessonContent[] = [...(prevMod.lessons || [])];

  if (expandAllTargets || lessonStubs.length > 0) {
    for (const bLes of batchMod.lessons || []) {
      const matchesRequested =
        expandAllTargets ||
        lessonStubs.some(
          s =>
            s.targetId === bLes.id ||
            s.targetId === bLes.lessonPlanId ||
            normTitle(s.title) === normTitle(bLes.title)
        );
      if (!matchesRequested || bLes.needsAuthoring) continue;

      const idx = nextLessons.findIndex(
        l =>
          l.id === bLes.id ||
          (bLes.lessonPlanId && l.lessonPlanId === bLes.lessonPlanId) ||
          normTitle(l.title) === normTitle(bLes.title)
      );
      if (idx >= 0) {
        nextLessons[idx] = {
          ...nextLessons[idx],
          ...bLes,
          id: nextLessons[idx].id || bLes.id,
          lessonPlanId: nextLessons[idx].lessonPlanId || bLes.lessonPlanId,
          needsAuthoring: false,
          needsAuthoringReason: undefined,
        };
      } else {
        nextLessons.push({
          ...bLes,
          needsAuthoring: false,
          needsAuthoringReason: undefined,
        });
      }
    }
  }

  if (termStubs.length > 0) {
    const updatedTermsByKey = new Map<string, string>();
    for (const bLes of batchMod.lessons || []) {
      for (const kt of bLes.keyTerminology || []) {
        if (!kt.needsAuthoring && kt.term && kt.definition?.trim()) {
          updatedTermsByKey.set(normTitle(kt.term), kt.definition.trim());
        }
      }
    }
    if (updatedTermsByKey.size > 0) {
      nextLessons = nextLessons.map((les, idx) => {
        const currentTerms = [...(les.keyTerminology || [])].map(kt => {
          const def = updatedTermsByKey.get(normTitle(kt.term));
          if (def && kt.needsAuthoring) {
            return { ...kt, definition: def, needsAuthoring: false };
          }
          return kt;
        });
        // Add any expanded term onto the first lesson if not present yet
        if (idx === 0) {
          for (const ts of termStubs) {
            const key = normTitle(ts.title);
            const def = updatedTermsByKey.get(key);
            if (def && !currentTerms.some(k => normTitle(k.term) === key)) {
              currentTerms.push({ term: ts.title.trim(), definition: def, needsAuthoring: false });
            }
          }
        }
        return { ...les, keyTerminology: currentTerms };
      });
    }
  }

  const nextScenarios = [...(prevMod.scenarios || [])];
  if (expandAllTargets || scenarioStubs.length > 0) {
    for (const bSc of batchMod.scenarios || []) {
      const matchesRequested =
        expandAllTargets ||
        scenarioStubs.some(
          s => s.targetId === bSc.id || normTitle(s.title) === normTitle(bSc.title)
        );
      if (!matchesRequested || bSc.needsAuthoring) continue;
      const idx = nextScenarios.findIndex(
        s => s.id === bSc.id || normTitle(s.title) === normTitle(bSc.title)
      );
      if (idx >= 0) {
        nextScenarios[idx] = { ...nextScenarios[idx], ...bSc, needsAuthoring: false };
      } else {
        nextScenarios.push({ ...bSc, needsAuthoring: false });
      }
    }
  }

  const nextCases = [...(prevMod.workplaceCaseStudies || [])];
  if (expandAllTargets || caseStubs.length > 0) {
    for (const bCs of batchMod.workplaceCaseStudies || []) {
      const matchesRequested =
        expandAllTargets ||
        caseStubs.some(
          s => s.targetId === bCs.id || normTitle(s.title) === normTitle(bCs.title)
        );
      if (!matchesRequested || bCs.needsAuthoring) continue;
      const idx = nextCases.findIndex(
        c => c.id === bCs.id || normTitle(c.title) === normTitle(bCs.title)
      );
      if (idx >= 0) {
        nextCases[idx] = { ...nextCases[idx], ...bCs, needsAuthoring: false };
      } else {
        nextCases.push({ ...bCs, needsAuthoring: false });
      }
    }
  }

  return {
    ...prevMod,
    lessons: nextLessons,
    scenarios: nextScenarios,
    workplaceCaseStudies: nextCases,
  };
}

/**
 * Merges a single batch response from `/api/v2/templates/expand-stubs` into the full project,
 * preserving untouched modules and sibling authored items while clearing stale `needsAuthoring`
 * flags on matching `curriculum.modules[].lessons[]` entries.
 */
export function mergeExpandedBatchIntoProject(
  prev: CourseProject,
  batchUpdatedContent: CourseProject['content'],
  batchStubs: TemplateImportExpansionStub[] = [],
  clearedLessonPlanIds: string[] = [],
  options?: { autoFixStage4?: boolean }
): CourseProject {
  const prevModules: GeneratedModuleContent[] = Array.isArray(prev.content?.modules)
    ? [...prev.content.modules]
    : [];
  const incomingModules: GeneratedModuleContent[] = Array.isArray(batchUpdatedContent?.modules)
    ? batchUpdatedContent.modules
    : [];

  const touchedModuleIds = new Set(batchStubs.map(s => s.moduleId).filter(Boolean));
  const touchedOrders = new Set(batchStubs.map(s => s.moduleOrder).filter(Boolean));

  for (const bMod of incomingModules) {
    const isTouched =
      touchedModuleIds.size === 0 ||
      touchedModuleIds.has(bMod.moduleId) ||
      touchedOrders.has(bMod.moduleNumber);
    if (!isTouched) continue;

    const stubsForMod = batchStubs.filter(
      s => s.moduleId === bMod.moduleId || s.moduleOrder === bMod.moduleNumber
    );
    const existingIdx = prevModules.findIndex(
      m => m.moduleId === bMod.moduleId || m.moduleNumber === bMod.moduleNumber
    );
    if (existingIdx >= 0) {
      prevModules[existingIdx] = mergeModuleContentDelta(
        prevModules[existingIdx],
        bMod,
        stubsForMod
      );
    } else {
      prevModules.push(bMod);
    }
  }

  // Collect confirmed authored plan IDs / title keys so curriculum stubs are cleared in lockstep
  const clearedPlanIdSet = new Set(clearedLessonPlanIds.filter(Boolean));
  const clearedTitleSet = new Set<string>();
  for (const cm of prevModules) {
    for (const gl of cm.lessons || []) {
      if (!gl.needsAuthoring && String(gl.explanation || '').trim().length >= 80) {
        if (gl.lessonPlanId) clearedPlanIdSet.add(gl.lessonPlanId);
        if (gl.id) clearedPlanIdSet.add(gl.id);
        const tk = normTitle(gl.title);
        if (tk) clearedTitleSet.add(tk);
      }
    }
  }

  const nextCurriculumModules = (prev.curriculum?.modules || []).map(pm => ({
    ...pm,
    lessons: (pm.lessons || []).map(pl => {
      if (!pl.needsAuthoring) return pl;
      const isCleared =
        clearedPlanIdSet.has(pl.id) ||
        (normTitle(pl.title) !== '' && clearedTitleSet.has(normTitle(pl.title)));
      if (!isCleared) return pl;
      return {
        ...pl,
        needsAuthoring: false,
        needsAuthoringReason: undefined,
      };
    }),
  }));

  const mergedProject: CourseProject = {
    ...prev,
    curriculum: {
      ...prev.curriculum,
      modules: nextCurriculumModules,
    },
    content: {
      ...prev.content,
      modules: prevModules,
      approval: { approved: false },
    },
  };

  if (options?.autoFixStage4) {
    return autoFixStage4Assessments(mergedProject, {
      createStarterIfEmpty: true,
      rebalanceWeights: true,
      alignTo100: true,
    });
  }

  if (
    (mergedProject.assessments?.items?.length || 0) > 0 ||
    (mergedProject.outcomes?.courseOutcomes?.length || 0) > 0
  ) {
    const report = computeFullAlignmentReport(mergedProject);
    return {
      ...mergedProject,
      assessments: {
        ...mergedProject.assessments,
        alignmentFlags: report.flags,
        alignmentScorePercent: report.scorePercent,
      },
    };
  }

  return mergedProject;
}

export interface ExpandStubsInBatchesResult {
  totalExpanded: number;
  remainingStubs: TemplateImportExpansionStub[];
  clearedLessonPlanIds: string[];
  errors: string[];
  usedBackupModel: boolean;
}

export async function expandStubsInBatches(params: {
  project: CourseProject;
  queue: TemplateImportExpansionStub[];
  provider: AIProvider;
  model: string;
  autoFixStage4?: boolean;
  interBatchDelayMs?: number;
  fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  onBatchApplied?: (
    updater: (prev: CourseProject) => CourseProject,
    info: {
      expandedCount: number;
      batchIndex: number;
      totalBatches: number;
      batch: TemplateImportExpansionStub[];
      clearedLessonPlanIds: string[];
    }
  ) => void;
  onProgress?: (info: {
    completedBatches: number;
    totalBatches: number;
    expandedSoFar: number;
    remainingInQueue: number;
    currentLabel: string;
  }) => void;
}): Promise<ExpandStubsInBatchesResult> {
  const batches = buildStubExpansionBatches(params.queue);
  if (batches.length === 0) {
    return {
      totalExpanded: 0,
      remainingStubs: [],
      clearedLessonPlanIds: [],
      errors: [],
      usedBackupModel: false,
    };
  }

  let workingProject = params.project;
  let totalExpanded = 0;
  let usedBackupModel = false;
  const remainingStubs: TemplateImportExpansionStub[] = [];
  const clearedIds = new Set<string>();
  const errors: string[] = [];
  const delayMs =
    typeof params.interBatchDelayMs === 'number'
      ? Math.max(0, params.interBatchDelayMs)
      : params.fetchImpl
      ? 0
      : params.provider === 'gemini'
      ? 350
      : 1200;

  for (let i = 0; i < batches.length; i++) {
    if (i > 0 && delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    const batch = batches[i];
    const remainingInQueue = batches
      .slice(i)
      .reduce((sum, b) => sum + b.length, 0);

    params.onProgress?.({
      completedBatches: i,
      totalBatches: batches.length,
      expandedSoFar: totalExpanded,
      remainingInQueue,
      currentLabel: formatBatchLabel(batch),
    });

    const singleModId = batch.every(s => s.moduleId === batch[0]?.moduleId)
      ? batch[0]?.moduleId
      : undefined;

    try {
      const runBatchAttempt = () =>
        apiFetchWithAiBackup<any>(
          '/api/v2/templates/expand-stubs',
          {
            project: compactProjectForApi(workingProject, {
              onlyModuleId: singleModId,
              includeLessonText: false,
            }),
            expansionQueue: batch,
            provider: params.provider,
            model: params.model,
          },
          params.fetchImpl ? { fetchImpl: params.fetchImpl, retryDelayMs: 0 } : undefined
        );

      let { res, data, usedBackupModel: batchUsedBackup, failureCategory } =
        await runBatchAttempt();

      const isDailyQuotaErr =
        res?.status === 429 &&
        (String(data?.code || data?.errorCode || '').toUpperCase() === 'AI_DAILY_QUOTA_EXHAUSTED' ||
          /\b(?:tokens\s+per\s+day|TPD|daily\s+(?:token\s+)?quota)\b/i.test(
            String(data?.error || '')
          ));
      if (
        (!res.ok || !data?.success) &&
        res?.status === 429 &&
        failureCategory === 'provider_capacity' &&
        !isDailyQuotaErr
      ) {
        const retrySec = Number(data?.providerRetryAfterSeconds || 4);
        if (Number.isFinite(retrySec) && retrySec > 0 && retrySec <= 15) {
          params.onProgress?.({
            completedBatches: i,
            totalBatches: batches.length,
            expandedSoFar: totalExpanded,
            remainingInQueue,
            currentLabel: `Rate limit reached — waiting ~${Math.ceil(retrySec)}s before resuming ${formatBatchLabel(batch)}`,
          });
          const waitMs = params.fetchImpl ? 25 : Math.min(Math.max(retrySec * 1000 + 600, 2000), 16000);
          await new Promise(resolve => setTimeout(resolve, waitMs));
          ({ res, data, usedBackupModel: batchUsedBackup, failureCategory } =
            await runBatchAttempt());
        }
      }

      if (batchUsedBackup) {
        usedBackupModel = true;
      }

      if (!res.ok || !data?.success) {
        const msg = formatAiErrorMessage(
          res,
          data,
          batchUsedBackup,
          `Failed expanding ${formatBatchLabel(batch)}.`
        );
        errors.push(msg);

        const isAbortCategory =
          failureCategory === 'auth_or_permission' ||
          failureCategory === 'invalid_model_config' ||
          failureCategory === 'ai_provider_auth' ||
          failureCategory === 'rate_limit_store_unavailable' ||
          failureCategory === 'auth_service_unavailable' ||
          failureCategory === 'app_rate_limit' ||
          failureCategory === 'provider_capacity' ||
          failureCategory === 'both_providers_unavailable';

        if (isAbortCategory) {
          for (let j = i; j < batches.length; j++) {
            remainingStubs.push(...batches[j]);
          }
          break;
        }
        remainingStubs.push(...batch);
        continue;
      }

      const batchExpandedCount = Number(data.expandedCount || 0);
      const batchCleared: string[] = Array.isArray(data.clearedLessonPlanIds)
        ? data.clearedLessonPlanIds
        : [];
      for (const id of batchCleared) clearedIds.add(id);

      if (Array.isArray(data.errors) && data.errors.length > 0) {
        errors.push(...data.errors.map(String));
      }

      if (data.updatedContent && batchExpandedCount > 0) {
        const updater = (prev: CourseProject) =>
          mergeExpandedBatchIntoProject(
            prev,
            data.updatedContent,
            batch,
            batchCleared,
            { autoFixStage4: params.autoFixStage4 }
          );
        workingProject = updater(workingProject);
        totalExpanded += batchExpandedCount;
        params.onBatchApplied?.(updater, {
          expandedCount: batchExpandedCount,
          batchIndex: i,
          totalBatches: batches.length,
          batch,
          clearedLessonPlanIds: batchCleared,
        });
      }

      if (Array.isArray(data.remainingNeedsAuthoring) && data.remainingNeedsAuthoring.length > 0) {
        remainingStubs.push(...data.remainingNeedsAuthoring);
      } else if (batchExpandedCount === 0) {
        remainingStubs.push(...batch);
      }
    } catch (err: any) {
      errors.push(err?.message || `Failed expanding ${formatBatchLabel(batch)}.`);
      remainingStubs.push(...batch);
    }
  }

  params.onProgress?.({
    completedBatches: batches.length,
    totalBatches: batches.length,
    expandedSoFar: totalExpanded,
    remainingInQueue: remainingStubs.length,
    currentLabel: 'Complete',
  });

  return {
    totalExpanded,
    remainingStubs,
    clearedLessonPlanIds: Array.from(clearedIds),
    errors,
    usedBackupModel,
  };
}
