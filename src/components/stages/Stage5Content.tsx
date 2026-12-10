import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Wrench,
} from 'lucide-react';
import type {
  AIProvider,
  CourseIntroduction,
  CourseProject,
  GeneratedLessonContent,
  GeneratedModuleContent,
  QAIssueItem,
  SourceVerificationStatus,
  TemplateImportExpansionStub,
} from '../../types';
import {
  apiFetchWithAiBackup,
  compactProjectForApi,
  compactProjectForStage5Targeted,
  compactSourcesForApi,
  formatAiErrorMessage,
} from '../../utils/apiClient';
import {
  classifyIssueTier,
  computeUpstreamStageSignatures,
} from '../../utils/courseValidation';
import { applyStageTransitionHygiene } from '../../utils/stageTransitionHygiene';
import { generateUniqueId } from '../../utils/id';
import {
  analyzeStage5Completion,
  createManualLessonDraft,
  findMissingPlannedLessons,
  isLessonMatchedToPlan,
  relinkOrphanedContentModules,
  validateStage5Module,
} from '../../utils/stage5Helpers';
import {
  collectProjectExpansionStubs,
  expandStubsInBatches,
} from '../../utils/stubExpansionClient';
import { scrollPageToPosition } from '../PageScrollRail';
import {
  applyAllSafeStage5QuickFixes,
  applyRegeneratedStage5ItemToProject,
  applyStage5QuickFix,
  classifyStage5IssueAction,
  getRemainingBlockersForStage5Target,
  getStage5AuditIssues,
  type Stage5IssueAction,
} from '../../utils/stage5QuickFixes';

interface Stage5ContentProps {
  project: CourseProject;
  readOnly?: boolean;
  selectedProvider: AIProvider;
  selectedModel: string;
  initialModuleNumber?: number;
  initialLessonId?: string;
  initialGuidance?: string;
  onUpdateProject: (
    updater: (prev: CourseProject) => CourseProject,
    snapshot?: { trigger: 'stage_approval' | 'ai_generation' | 'manual_snapshot'; summary: string }
  ) => void;
  onApproveAndContinue: () => void;
}

export const Stage5Content: React.FC<Stage5ContentProps> = ({
  project,
  readOnly = false,
  selectedProvider,
  selectedModel,
  initialModuleNumber,
  initialLessonId,
  initialGuidance,
  onUpdateProject,
  onApproveAndContinue,
}) => {
  const [activeModIdx, setActiveModIdx] = useState(0);
  const [generatingStatus, setGeneratingStatus] = useState<string | null>(null);
  const [confirmModuleOverwrite, setConfirmModuleOverwrite] = useState(false);
  const [regenBusyKey, setRegenBusyKey] = useState<string | null>(null);
  const [regenPrompt, setRegenPrompt] = useState<string>('');
  const [regenSuccessMsg, setRegenSuccessMsg] = useState<string | null>(null);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isIntroOpen, setIsIntroOpen] = useState(true);
  const [isDraftingIntro, setIsDraftingIntro] = useState(false);
  const [showWarningsPanel, setShowWarningsPanel] = useState(true);
  const [isExpandingStubs, setIsExpandingStubs] = useState(false);
  const [stubProgressText, setStubProgressText] = useState<string | null>(null);
  const bulkInFlightRef = useRef(false);
  const introInFlightRef = useRef(false);
  const selectiveInFlightRef = useRef<Set<string>>(new Set());
  const stage5AbortRef = useRef<AbortController | null>(null);

  const handleCancelStage5Generation = () => {
    stage5AbortRef.current?.abort(new Error('Stage 5 generation cancelled by user.'));
    stage5AbortRef.current = null;
  };

  const plannedModules = useMemo(
    () => (Array.isArray(project.curriculum?.modules) ? project.curriculum.modules : []),
    [project.curriculum?.modules]
  );

  useEffect(() => {
    if (plannedModules.length > 0 && activeModIdx >= plannedModules.length) {
      setActiveModIdx(plannedModules.length - 1);
    }
  }, [plannedModules.length, activeModIdx]);

  useEffect(() => {
    if (initialModuleNumber) {
      const idx = plannedModules.findIndex(m => m.order === initialModuleNumber);
      if (idx >= 0) setActiveModIdx(idx);
    }
    if (initialGuidance) {
      setRegenPrompt(initialGuidance);
    }
  }, [initialModuleNumber, initialGuidance, plannedModules]);

  useEffect(() => {
    if (!initialLessonId || typeof document === 'undefined') return;
    const timer = window.setTimeout(() => {
      const el = document.getElementById(`lesson-card-${initialLessonId}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [initialLessonId, activeModIdx]);

  const generatedModules = useMemo(
    () => (Array.isArray(project.content?.modules) ? project.content.modules : []),
    [project.content?.modules]
  );
  const activePlan = plannedModules[activeModIdx];
  const activeGenerated = activePlan
    ? generatedModules.find(m => m.moduleId === activePlan.id)
    : undefined;

  const allOutcomes = useMemo(
    () => [
      ...(project.outcomes?.courseOutcomes || []),
      ...(project.outcomes?.moduleOutcomes || []),
    ],
    [project.outcomes]
  );

  const upstreamSigs = useMemo(
    () => computeUpstreamStageSignatures(project),
    [project]
  );

  const completionReport = useMemo(
    () => analyzeStage5Completion(plannedModules, generatedModules),
    [plannedModules, generatedModules]
  );

  const stage5AuditIssues = useMemo(
    () => getStage5AuditIssues(project),
    [project]
  );

  const activeModuleValidation = useMemo(
    () => (activePlan ? validateStage5Module(project, activePlan.id) : null),
    [project, activePlan]
  );

  const stage5Stubs = useMemo<TemplateImportExpansionStub[]>(
    () => collectProjectExpansionStubs(project),
    [project]
  );

  const hasUpstreamChange = Boolean(
    generatedModules.length > 0 &&
      ((project.content.upstreamCurriculumSignature &&
        project.content.upstreamCurriculumSignature !== upstreamSigs.curriculumSignature) ||
        (project.content.upstreamOutcomesSignature &&
          project.content.upstreamOutcomesSignature !== upstreamSigs.outcomesSignature))
  );

  const courseIntro: CourseIntroduction = project.content.courseIntroduction || {
    whyThisMatters: '',
    intendedLearners: '',
    prerequisitesSummary: '',
    outcomesOverview: '',
    structureRoadmap: '',
    assessmentOverview: '',
  };

  const hasCompleteIntro = Boolean(
    courseIntro.whyThisMatters.trim() &&
      courseIntro.intendedLearners.trim() &&
      courseIntro.outcomesOverview.trim() &&
      courseIntro.structureRoadmap.trim() &&
      courseIntro.assessmentOverview.trim()
  );

  const updateCourseIntroduction = (patch: Partial<CourseIntroduction>) => {
    onUpdateProject(prev => {
      const sigs = computeUpstreamStageSignatures(prev);
      const current = prev.content.courseIntroduction || {
        whyThisMatters: '',
        intendedLearners: '',
        prerequisitesSummary: '',
        outcomesOverview: '',
        structureRoadmap: '',
        assessmentOverview: '',
      };
      return {
        ...prev,
        content: {
          ...prev.content,
          upstreamCurriculumSignature: sigs.curriculumSignature,
          upstreamOutcomesSignature: sigs.outcomesSignature,
          courseIntroduction: {
            ...current,
            ...patch,
            editStatus: 'human_edited',
          },
          approval: { approved: false },
        },
      };
    });
  };

  const handleDraftCourseIntro = async () => {
    if (introInFlightRef.current) return;
    introInFlightRef.current = true;
    setIsDraftingIntro(true);
    setErrorMsg(null);
    setRegenSuccessMsg(null);
    setBackupNotice(null);
    try {
      const { res, data, usedBackupModel } = await apiFetchWithAiBackup<any>(
        '/api/v2/content/generate-course-intro',
        {
          project: compactProjectForApi(project),
          provider: selectedProvider,
          model: selectedModel,
        }
      );
      const intro = data?.courseIntroduction;
      const hasValidIntroFields =
        intro &&
        typeof intro === 'object' &&
        typeof intro.whyThisMatters === 'string' &&
        intro.whyThisMatters.trim().length > 0 &&
        typeof intro.intendedLearners === 'string' &&
        intro.intendedLearners.trim().length > 0 &&
        typeof intro.prerequisitesSummary === 'string' &&
        intro.prerequisitesSummary.trim().length > 0 &&
        typeof intro.outcomesOverview === 'string' &&
        intro.outcomesOverview.trim().length > 0 &&
        typeof intro.structureRoadmap === 'string' &&
        intro.structureRoadmap.trim().length > 0 &&
        typeof intro.assessmentOverview === 'string' &&
        intro.assessmentOverview.trim().length > 0;

      if (!res.ok || !data?.success || !hasValidIntroFields) {
        throw new Error(
          formatAiErrorMessage(
            res,
            data,
            usedBackupModel,
            'Could not draft Course Introduction. Existing text was preserved.'
          )
        );
      }
      if (usedBackupModel) {
        setBackupNotice(
          'Primary AI request hit temporary capacity — backup AI model drafted the Course Introduction.'
        );
      }
      onUpdateProject(
        prev => {
          const sigs = computeUpstreamStageSignatures(prev);
          return {
            ...prev,
            content: {
              ...prev.content,
              upstreamCurriculumSignature: sigs.curriculumSignature,
              upstreamOutcomesSignature: sigs.outcomesSignature,
              courseIntroduction: intro,
              approval: { approved: false },
            },
          };
        },
        { trigger: 'ai_generation', summary: 'Drafted 6-part Course Introduction' }
      );
      setIsIntroOpen(true);
      setRegenSuccessMsg('Drafted structured 6-part Course Introduction.');
    } catch (err: any) {
      setErrorMsg(
        err?.message || 'Course Introduction generation failed. Existing text was preserved.'
      );
    } finally {
      introInFlightRef.current = false;
      setIsDraftingIntro(false);
    }
  };

  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  const saveModuleContentState = (
    modPlan: (typeof plannedModules)[number],
    modContent: GeneratedModuleContent,
    historyNote?: string
  ) => {
    onUpdateProject(
      prev => {
        const sigs = computeUpstreamStageSignatures(prev);
        const others = prev.content.modules.filter(m => m.moduleId !== modPlan.id);
        const nextMods = [...others, modContent].sort(
          (a, b) => a.moduleNumber - b.moduleNumber
        );
        return {
          ...prev,
          content: {
            ...prev.content,
            upstreamCurriculumSignature: sigs.curriculumSignature,
            upstreamOutcomesSignature: sigs.outcomesSignature,
            modules: nextMods,
            generationHistory: historyNote
              ? [
                  {
                    id: generateUniqueId('gen'),
                    timestamp: new Date().toISOString(),
                    target: `Module ${modPlan.order}: ${modPlan.title}`,
                    provider: selectedProvider,
                    model: selectedModel,
                    status: 'success',
                    notes: historyNote,
                  },
                  ...prev.content.generationHistory,
                ]
              : prev.content.generationHistory,
            approval: { approved: false },
          },
        };
      },
      historyNote
        ? { trigger: 'ai_generation', summary: `Generated Module ${modPlan.order} learning content` }
        : undefined
    );
  };

  const generateSingleModule = async (modulePlanIndex: number, forceOverwrite = false) => {
    const modPlan = plannedModules[modulePlanIndex];
    if (!modPlan) return;
    setErrorMsg(null);
    let usedAnyBackup = false;

    const existing = forceOverwrite
      ? undefined
      : generatedModules.find(m => m.moduleId === modPlan.id);

    const compactAllModules = plannedModules.map(m => ({
      id: m.id,
      order: m.order,
      title: m.title,
    }));
    const compactOutcomes = {
      ...project.outcomes,
      moduleOutcomes: (project.outcomes?.moduleOutcomes || []).filter(
        o => o.moduleId === modPlan.id
      ),
    };
    const compactAssessments = (project.assessments?.items || [])
      .filter(a => a.moduleId === modPlan.id)
      .map(a => ({
        id: a.id,
        moduleId: a.moduleId,
        title: a.title,
        type: a.type,
        objective: a.objective,
      }));
    const compactSources = compactSourcesForApi(project.sources);

    const {
      templateFieldValues: _ignoredTemplateFields,
      fieldStatuses: _ignoredFieldStatuses,
      fieldStatusNotes: _ignoredFieldStatusNotes,
      analysis: _ignoredAnalysis,
      ...compactBrief
    } = project.brief as any;

    const previousModuleSummaries = generatedModules
      .filter(m => m.moduleNumber < modPlan.order)
      .sort((a, b) => a.moduleNumber - b.moduleNumber)
      .map(
        m =>
          `M${m.moduleNumber}: "${m.title}" — Lessons: [${(m.lessons || []).map(l => l.title).join(', ')}]; Case Studies: [${(m.workplaceCaseStudies || []).map(c => c.title).join(', ')}]`
      );

    if (!stage5AbortRef.current || stage5AbortRef.current.signal.aborted) {
      stage5AbortRef.current = new AbortController();
    }
    const activeSignal = stage5AbortRef.current.signal;

    const callStage5WithShortRateLimitRetry = async (
      endpoint: string,
      payload: Record<string, any>,
      onBackupFailover: () => void,
      busyLabel: string
    ) => {
      if (activeSignal.aborted) {
        throw new Error('Generation cancelled by user.');
      }
      let attempt = await apiFetchWithAiBackup<any>(endpoint, payload, {
        onBackupFailover,
        signal: activeSignal,
      });
      if (attempt.failureCategory === 'cancelled') {
        throw new Error('Generation cancelled by user.');
      }
      if (
        attempt.res.status === 429 &&
        attempt.data?.retryable !== false &&
        attempt.data?.code !== 'AI_DAILY_QUOTA_EXHAUSTED' &&
        attempt.data?.code !== 'AI_BILLING_LIMIT_REACHED' &&
        attempt.data?.code !== 'AI_BOTH_PROVIDERS_UNAVAILABLE' &&
        attempt.data?.code !== 'AI_PROVIDER_CONFIG_ERROR' &&
        attempt.data?.code !== 'AI_CONCURRENCY_LIMIT'
      ) {
        const waitSec = Number(attempt.data?.providerRetryAfterSeconds || 0);
        if (Number.isFinite(waitSec) && waitSec > 0 && waitSec <= 10) {
          setGeneratingStatus(
            `${busyLabel} (waiting ~${Math.ceil(waitSec)}s for AI rate-limit window...)`
          );
          await sleep(Math.min(waitSec * 1000 + 700, 11000));
          if (activeSignal.aborted) {
            throw new Error('Generation cancelled by user.');
          }
          attempt = await apiFetchWithAiBackup<any>(endpoint, payload, {
            onBackupFailover,
            signal: activeSignal,
          });
          if (attempt.failureCategory === 'cancelled') {
            throw new Error('Generation cancelled by user.');
          }
        }
      }
      return attempt;
    };

    let workingModule: GeneratedModuleContent;

    if (!existing) {
      setGeneratingStatus(
        `Module ${modPlan.order}/${plannedModules.length}: Authoring case studies, multi-sector scenarios & knowledge checks...`
      );
      const { res: scaffoldRes, data: scaffoldData, usedBackupModel } =
        await callStage5WithShortRateLimitRetry(
          '/api/v2/content/generate-module-scaffold',
          {
            brief: compactBrief,
            modulePlan: modPlan,
            allModules: compactAllModules,
            outcomes: compactOutcomes,
            assessments: compactAssessments,
            sources: compactSources,
            previousModuleSummaries,
            provider: selectedProvider,
            model: selectedModel,
          },
          () =>
            setGeneratingStatus(
              `Module ${modPlan.order}/${plannedModules.length}: Switching to backup AI model for overview...`
            ),
          `Module ${modPlan.order}/${plannedModules.length}`
        );
      if (usedBackupModel) usedAnyBackup = true;
      if (!scaffoldRes.ok || !scaffoldData.success) {
        throw new Error(
          formatAiErrorMessage(
            scaffoldRes,
            scaffoldData,
            usedBackupModel,
            `Failed to generate overview for Module ${modPlan.order}. Existing content was preserved.`
          )
        );
      }
      workingModule = {
        ...(scaffoldData.moduleContent as GeneratedModuleContent),
        lessons: Array.isArray(scaffoldData.moduleContent?.lessons)
          ? scaffoldData.moduleContent.lessons
          : [],
      };
      // During full overwrite of an existing module, keep existing lessons untouched until replacement finishes
      if (!forceOverwrite) {
        saveModuleContentState(modPlan, workingModule);
      }
    } else {
      workingModule = {
        ...existing,
        lessons: Array.isArray(existing.lessons) ? [...existing.lessons] : [],
      };
    }

    const plannedLessons = Array.isArray(modPlan.lessons) ? modPlan.lessons : [];
    for (let lIdx = 0; lIdx < plannedLessons.length; lIdx++) {
      const lp = plannedLessons[lIdx];
      const alreadyHasLesson = workingModule.lessons.some(l =>
        isLessonMatchedToPlan(l, lp)
      );
      if (alreadyHasLesson) continue;

      const previousLessonSummaries = workingModule.lessons.map(
        (prevL, pIdx) =>
          `L${pIdx + 1}: "${prevL.title}" — Terms: [${(prevL.keyTerminology || []).map(k => k.term).slice(0, 5).join(', ')}]; Examples: [${(prevL.workedExamples || []).slice(0, 2).map(w => String(w || '').slice(0, 75)).join(' | ')}]`
      );

      // Adaptive pacing pause between Groq requests to avoid bursting free-tier TPM/RPM
      await sleep(selectedProvider === 'gemini' ? 350 : usedAnyBackup ? 1800 : 1200);
      setGeneratingStatus(
        `Module ${modPlan.order}/${plannedModules.length} · Writing Lesson ${lIdx + 1}/${plannedLessons.length}: ${lp.title}...`
      );

      const { res: lessonRes, data: lessonData, usedBackupModel: usedLessonBackup } =
        await callStage5WithShortRateLimitRetry(
          '/api/v2/content/generate-lesson',
          {
            brief: compactBrief,
            modulePlan: modPlan,
            lessonPlan: lp,
            lessonIndex: lIdx,
            outcomes: compactOutcomes,
            sources: compactSources,
            previousLessonSummaries,
            enforceQualityContract: true,
            provider: selectedProvider,
            model: selectedModel,
          },
          () =>
            setGeneratingStatus(
              `Module ${modPlan.order}/${plannedModules.length} · Backup AI model writing Lesson ${lIdx + 1}/${plannedLessons.length}: ${lp.title}...`
            ),
          `Module ${modPlan.order}/${plannedModules.length} · Lesson ${lIdx + 1}/${plannedLessons.length}`
        );
      if (usedLessonBackup) usedAnyBackup = true;
      if (!lessonRes.ok || !lessonData.success) {
        throw new Error(
          formatAiErrorMessage(
            lessonRes,
            lessonData,
            usedLessonBackup,
            `Failed to generate Lesson ${lIdx + 1} in Module ${modPlan.order}. Existing content was preserved.`
          )
        );
      }

      const generatedLesson: GeneratedLessonContent = lessonData.lesson;
      workingModule = {
        ...workingModule,
        lessons: [...workingModule.lessons, generatedLesson],
        lastGeneratedAt: new Date().toISOString(),
      };
      const isFinalLesson = lIdx === plannedLessons.length - 1;
      if (!forceOverwrite || isFinalLesson) {
        saveModuleContentState(
          modPlan,
          workingModule,
          isFinalLesson ? `${workingModule.lessons.length} lessons generated` : undefined
        );
      }
    }

    if (plannedLessons.length === 0) {
      saveModuleContentState(modPlan, workingModule, 'Module overview generated');
    } else if (forceOverwrite) {
      // Ensure non-empty replacement always commits if the final loop iteration skipped (e.g. scaffold pre-populated lessons)
      saveModuleContentState(
        modPlan,
        workingModule,
        `${workingModule.lessons.length} lessons generated`
      );
    }

    if (usedAnyBackup) {
      setBackupNotice(
        `Primary AI capacity was temporarily busy — backup AI model completed Module ${modPlan.order} generation.`
      );
    }
  };

  const isModuleComplete = (pm: (typeof plannedModules)[number]) => {
    const status = completionReport.moduleStatuses.find(s => s.moduleId === pm.id);
    return status?.status === 'complete';
  };

  const handleGenerateMissingModules = async () => {
    if (bulkInFlightRef.current) return;
    bulkInFlightRef.current = true;
    setErrorMsg(null);
    setRegenSuccessMsg(null);
    setBackupNotice(null);
    try {
      if (!project.content.courseIntroduction?.whyThisMatters?.trim()) {
        setGeneratingStatus('Drafting 6-part Course Introduction...');
        try {
          const { res: introRes, data: introData } = await apiFetchWithAiBackup<any>(
            '/api/v2/content/generate-course-intro',
            {
              project: compactProjectForApi(project),
              provider: selectedProvider,
              model: selectedModel,
            }
          );
          if (introRes.ok && introData?.success && introData.courseIntroduction) {
            onUpdateProject(prev => {
              const sigs = computeUpstreamStageSignatures(prev);
              return {
                ...prev,
                content: {
                  ...prev.content,
                  upstreamCurriculumSignature: sigs.curriculumSignature,
                  upstreamOutcomesSignature: sigs.outcomesSignature,
                  courseIntroduction: introData.courseIntroduction,
                },
              };
            });
            await sleep(750);
          }
        } catch {
          /* Allow module generation to continue even if optional auto-intro encounters a transient error */
        }
      }
      for (let i = 0; i < plannedModules.length; i++) {
        if (!isModuleComplete(plannedModules[i])) {
          setActiveModIdx(i);
          await generateSingleModule(i, false);
          if (i < plannedModules.length - 1) {
            await sleep(900);
          }
        }
      }
    } catch (err: any) {
      setErrorMsg(
        `${err?.message || 'Generation interrupted.'} Completed lessons & modules remain safely saved — click Generate Remaining to resume.`
      );
    } finally {
      bulkInFlightRef.current = false;
      stage5AbortRef.current = null;
      setGeneratingStatus(null);
    }
  };

  const handleCompleteActiveModuleMissingLessons = async () => {
    if (!activePlan || bulkInFlightRef.current) return;
    bulkInFlightRef.current = true;
    setErrorMsg(null);
    setRegenSuccessMsg(null);
    try {
      await generateSingleModule(activeModIdx, false);
      setRegenSuccessMsg(
        `Completed missing lessons for Module ${activePlan.order}: ${activePlan.title}.`
      );
    } catch (err: any) {
      setErrorMsg(
        `${err?.message || 'Lesson completion interrupted.'} Existing lessons in Module ${activePlan.order} were preserved.`
      );
    } finally {
      bulkInFlightRef.current = false;
      setGeneratingStatus(null);
    }
  };

  const handleAddManualMissingLessons = () => {
    if (!activePlan || !activeGenerated) return;
    const missing = findMissingPlannedLessons(activePlan, activeGenerated);
    if (missing.length === 0) return;
    const modOutcomeIds = [
      ...(project.outcomes?.moduleOutcomes || [])
        .filter(o => o.moduleId === activePlan.id)
        .map(o => o.id),
      ...(project.outcomes?.courseOutcomes || []).map(o => o.id),
    ];
    const drafts = missing.map((lp, idx) =>
      createManualLessonDraft(
        activePlan,
        lp,
        activeGenerated.lessons.length + idx,
        modOutcomeIds
      )
    );
    updateActiveModule({
      lessons: [...activeGenerated.lessons, ...drafts],
    });
    setRegenSuccessMsg(
      `Added ${drafts.length} editable lesson draft(s) to Module ${activePlan.order}. Complete the explanations inline before approving.`
    );
  };

  const handleRegenerateCurrentModule = async (confirmed = false) => {
    if (!activePlan || bulkInFlightRef.current) return;
    if (activeGenerated && !confirmed) {
      setConfirmModuleOverwrite(true);
      return;
    }
    bulkInFlightRef.current = true;
    setConfirmModuleOverwrite(false);
    setErrorMsg(null);
    setRegenSuccessMsg(null);
    try {
      await generateSingleModule(activeModIdx, true);
      setRegenSuccessMsg(
        `Regenerated Module ${activePlan.order}: ${activePlan.title}. You can return to Stage 6 to re-run QA or continue editing.`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Module regeneration failed. Existing module content was preserved.');
    } finally {
      bulkInFlightRef.current = false;
      setGeneratingStatus(null);
    }
  };

  const handleSelectiveRegen = async (
    targetType: 'lesson' | 'scenario' | 'case_study' | 'knowledge_check',
    targetId: string,
    overrideModuleId?: string,
    overrideInstruction?: string
  ) => {
    const targetModPlan =
      (overrideModuleId ? plannedModules.find(m => m.id === overrideModuleId) : undefined) ||
      activePlan;
    const targetModGen = targetModPlan
      ? generatedModules.find(m => m.moduleId === targetModPlan.id)
      : activeGenerated;
    if (!targetModPlan || !targetModGen) return;

    const busyKey = `${targetType}-${targetId}`;
    if (selectiveInFlightRef.current.has(busyKey)) return;
    selectiveInFlightRef.current.add(busyKey);
    setRegenBusyKey(busyKey);
    setErrorMsg(null);
    setRegenSuccessMsg(null);
    try {
      const instructionText = (overrideInstruction ?? regenPrompt).trim() || undefined;
      const { res, data, usedBackupModel } = await apiFetchWithAiBackup<any>(
        '/api/v2/content/regenerate',
        {
          project: compactProjectForStage5Targeted(project, targetModPlan.id),
          targetType,
          moduleId: targetModPlan.id,
          targetId,
          instruction: instructionText,
          forceRegenerate: true,
          ensureBlockerClearance: true,
          provider: selectedProvider,
          model: selectedModel,
        }
      );
      if (!res.ok || !data.success) {
        throw new Error(
          formatAiErrorMessage(
            res,
            data,
            usedBackupModel,
            'Selective regeneration failed. Existing content was preserved.'
          )
        );
      }
      const updated = data.updatedItem;
      const previewNextProject = applyRegeneratedStage5ItemToProject(project, {
        targetType,
        moduleId: targetModPlan.id,
        targetId,
        updatedItem: updated,
      });
      const remainingBlockers = getRemainingBlockersForStage5Target(previewNextProject, {
        targetType,
        moduleId: targetModPlan.id,
        targetId,
      });

      onUpdateProject(
        prev =>
          applyRegeneratedStage5ItemToProject(prev, {
            targetType,
            moduleId: targetModPlan.id,
            targetId,
            updatedItem: updated,
          }),
        {
          trigger: 'ai_generation',
          summary: `Regenerated ${targetType} in Module ${targetModPlan.order}`,
        }
      );
      if (!overrideInstruction) {
        setRegenPrompt('');
      }
      if (remainingBlockers.length === 0) {
        setRegenSuccessMsg(
          `Regenerated ${targetType.replace('_', ' ')} in Module ${targetModPlan.order}${
            usedBackupModel ? ' (via backup AI model)' : ''
          } and cleared critical blocker(s).`
        );
      } else {
        setRegenSuccessMsg(
          `Updated ${targetType.replace('_', ' ')} in Module ${targetModPlan.order}${
            usedBackupModel ? ' (via backup AI model)' : ''
          }.`
        );
        setErrorMsg(
          `Content was updated, but ${remainingBlockers.length} critical check(s) still need attention: ${remainingBlockers
            .map(b => b.description)
            .join(' | ')} Click "Regenerate with AI" again or edit the section directly below.`
        );
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Selective regeneration failed. Existing content was preserved.');
    } finally {
      selectiveInFlightRef.current.delete(busyKey);
      setRegenBusyKey(null);
    }
  };

  const handleExpandStage5Stubs = async (subset?: TemplateImportExpansionStub[]) => {
    const queue = subset && subset.length > 0 ? subset : stage5Stubs;
    if (readOnly || isExpandingStubs || queue.length === 0) return;
    setIsExpandingStubs(true);
    setStubProgressText(`Preparing ${queue.length} stub(s)...`);
    setErrorMsg(null);
    setRegenSuccessMsg(null);
    setBackupNotice(null);
    try {
      const result = await expandStubsInBatches({
        project,
        queue,
        provider: selectedProvider,
        model: selectedModel,
        autoFixStage4: false,
        onProgress: info => {
          if (info.completedBatches < info.totalBatches) {
            setStubProgressText(
              `Expanding ${info.currentLabel} (${info.completedBatches + 1}/${info.totalBatches})...`
            );
          }
        },
        onBatchApplied: (updater, info) => {
          onUpdateProject(
            updater,
            info.batchIndex === 0
              ? {
                  trigger: 'ai_generation',
                  summary: `Expanded Stage 5 stub(s) with AI`,
                }
              : undefined
          );
        },
      });
      if (result.totalExpanded > 0 && result.errors.length === 0) {
        setRegenSuccessMsg(
          `Expanded ${result.totalExpanded} stub item(s) with AI.${
            result.usedBackupModel ? ' (via backup AI model)' : ''
          }`
        );
      } else if (result.totalExpanded > 0 && result.errors.length > 0) {
        setRegenSuccessMsg(
          `Expanded ${result.totalExpanded} stub item(s) and saved live. ${result.remainingStubs.length} remaining.`
        );
        setErrorMsg(result.errors[0]);
      } else {
        setErrorMsg(result.errors[0] || 'Unable to expand stubs right now.');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to expand stubs right now.');
    } finally {
      setIsExpandingStubs(false);
      setStubProgressText(null);
    }
  };

  const handleQuickFixStage5Issue = (issue: QAIssueItem) => {
    if (readOnly) return;
    setErrorMsg(null);
    setRegenSuccessMsg(null);
    let feedbackDetail = '';
    let wasApplied = false;
    onUpdateProject(prev => {
      const res = applyStage5QuickFix(prev, issue);
      wasApplied = res.applied;
      feedbackDetail = res.detail;
      return res.applied ? res.nextProject : prev;
    });
    if (wasApplied && feedbackDetail) {
      setRegenSuccessMsg(feedbackDetail);
    } else if (feedbackDetail) {
      setErrorMsg(feedbackDetail);
    }
  };

  const handleBatchQuickFixStage5 = () => {
    if (readOnly) return;
    setErrorMsg(null);
    setRegenSuccessMsg(null);
    let count = 0;
    onUpdateProject(prev => {
      const res = applyAllSafeStage5QuickFixes(prev);
      count = res.fixedCount;
      return res.fixedCount > 0 ? res.nextProject : prev;
    });
    if (count > 0) {
      setRegenSuccessMsg(
        `Applied ${count} safe Stage 5 warning quick-fix(es). Review any remaining AI-regen items below.`
      );
    }
  };

  const navigateToStage5Location = (moduleNumber?: number, lessonId?: string) => {
    if (moduleNumber) {
      const idx = plannedModules.findIndex(m => m.order === moduleNumber);
      if (idx >= 0) setActiveModIdx(idx);
    }
    if (lessonId && typeof document !== 'undefined') {
      window.setTimeout(() => {
        const el = document.getElementById(`lesson-card-${lessonId}`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 90);
    }
  };

  const handleWarningAction = (issue: QAIssueItem, action: Stage5IssueAction) => {
    if (action.kind === 'quick_fix') {
      handleQuickFixStage5Issue(issue);
      return;
    }
    if (action.kind === 'generate_missing') {
      void handleGenerateMissingModules();
      return;
    }
    if (action.kind === 'draft_intro') {
      void handleDraftCourseIntro();
      return;
    }
    if (action.kind === 'expand_stubs') {
      const matchingStubs = stage5Stubs.filter(
        s => !action.moduleId || s.moduleId === action.moduleId
      );
      if (matchingStubs.length > 0 || stage5Stubs.length > 0) {
        void handleExpandStage5Stubs(matchingStubs.length > 0 ? matchingStubs : stage5Stubs);
        return;
      }
      if (action.targetType && action.targetId && action.moduleId) {
        navigateToStage5Location(action.moduleNumber, action.lessonId);
        void handleSelectiveRegen(
          action.targetType,
          action.targetId,
          action.moduleId,
          action.instruction
        );
        return;
      }
    }
    if (action.kind === 'regenerate' && action.targetType && action.targetId && action.moduleId) {
      navigateToStage5Location(action.moduleNumber, action.lessonId);
      void handleSelectiveRegen(
        action.targetType,
        action.targetId,
        action.moduleId,
        action.instruction
      );
      return;
    }
    navigateToStage5Location(action.moduleNumber, action.lessonId);
  };

  const updateActiveModule = (patch: Partial<GeneratedModuleContent>) => {
    if (!activePlan) return;
    const normalizedPatch: Partial<GeneratedModuleContent> = { ...patch };
    if (Array.isArray(normalizedPatch.workplaceCaseStudies)) {
      normalizedPatch.workplaceCaseStudies = normalizedPatch.workplaceCaseStudies.map(cs => {
        const bgWords = String(cs.background || '').trim().split(/\s+/).filter(Boolean).length;
        if (cs.needsAuthoring && bgWords >= 20) {
          const cleaned = { ...cs, needsAuthoring: false };
          delete cleaned.needsAuthoringReason;
          return cleaned;
        }
        return cs;
      });
    }
    if (Array.isArray(normalizedPatch.scenarios)) {
      normalizedPatch.scenarios = normalizedPatch.scenarios.map(sc => {
        const sitWords = String(sc.situation || '').trim().split(/\s+/).filter(Boolean).length;
        const promptWords = String(sc.decisionPrompt || '').trim().split(/\s+/).filter(Boolean).length;
        const debriefWords = String(sc.modelDebrief || '').trim().split(/\s+/).filter(Boolean).length;
        const validMistakes = (sc.commonMistakes || []).filter(m => String(m || '').trim().length >= 5);
        if (
          sc.needsAuthoring &&
          sitWords >= 10 &&
          promptWords >= 5 &&
          debriefWords >= 10 &&
          validMistakes.length > 0
        ) {
          const cleaned = { ...sc, needsAuthoring: false };
          delete cleaned.needsAuthoringReason;
          return cleaned;
        }
        return sc;
      });
    }

    onUpdateProject(prev => {
      const sigs = computeUpstreamStageSignatures(prev);
      const clearedPlanLessonIds = new Set<string>();
      const nextModules = prev.content.modules.map(m => {
        if (m.moduleId !== activePlan.id) return m;
        const nextMod = { ...m, ...normalizedPatch, editStatus: 'human_edited' as const };
        for (const l of nextMod.lessons || []) {
          if (!l.needsAuthoring && l.lessonPlanId) {
            clearedPlanLessonIds.add(l.lessonPlanId);
          }
        }
        return nextMod;
      });

      const nextCurriculum =
        clearedPlanLessonIds.size > 0
          ? {
              ...prev.curriculum,
              modules: (prev.curriculum?.modules || []).map(pm => {
                if (pm.id !== activePlan.id) return pm;
                return {
                  ...pm,
                  lessons: (pm.lessons || []).map(pl => {
                    if (!pl.needsAuthoring || !clearedPlanLessonIds.has(pl.id)) return pl;
                    const cleaned = { ...pl, needsAuthoring: false };
                    delete cleaned.needsAuthoringReason;
                    return cleaned;
                  }),
                };
              }),
            }
          : prev.curriculum;

      return {
        ...prev,
        curriculum: nextCurriculum,
        content: {
          ...prev.content,
          upstreamCurriculumSignature: sigs.curriculumSignature,
          upstreamOutcomesSignature: sigs.outcomesSignature,
          modules: nextModules,
          approval: { approved: false },
        },
      };
    });
  };

  const updateLesson = (lessonId: string, patch: Partial<GeneratedLessonContent>) => {
    if (!activeGenerated) return;
    updateActiveModule({
      lessons: activeGenerated.lessons.map(l => {
        if (l.id !== lessonId) return l;
        const merged: GeneratedLessonContent = { ...l, ...patch, editStatus: 'human_edited' };
        if (Array.isArray(merged.keyTerminology)) {
          merged.keyTerminology = merged.keyTerminology.map(kt => {
            const defWords = String(kt.definition || '').trim().split(/\s+/).filter(Boolean).length;
            if (kt.needsAuthoring && defWords >= 4) {
              return { ...kt, needsAuthoring: false };
            }
            return kt;
          });
        }
        const expWords = String(merged.explanation || '').trim().split(/\s+/).filter(Boolean).length;
        if (merged.needsAuthoring && expWords >= 350) {
          merged.needsAuthoring = false;
          delete merged.needsAuthoringReason;
        }
        return merged;
      }),
    });
  };

  const remainingModuleCount = completionReport.remainingCount;
  const allModulesGenerated = completionReport.allComplete;
  const activeMissingLessons =
    activePlan && activeGenerated
      ? findMissingPlannedLessons(activePlan, activeGenerated)
      : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200">
        <div>
          <h2 className="text-xl font-bold text-primary">
            Stage 5: Learning Content Generation & Editing
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Generated module-by-module from approved Stages 1–4. Edit lessons, terminology, worked examples, case studies, scenarios, claims, and knowledge checks inline or regenerate individually.
          </p>
        </div>

        {!readOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={Boolean(generatingStatus) || plannedModules.length === 0}
              onClick={handleGenerateMissingModules}
            className="px-4 py-2 rounded-lg bg-accent hover:bg-accent-dark disabled:opacity-60 text-accent-contrast text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            {generatingStatus ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" />
            )}
            <span>
              {allModulesGenerated
                ? 'All Modules Generated'
                : `Generate Remaining (${remainingModuleCount})`}
            </span>
          </button>
        </div>
        )}
      </div>

      {generatingStatus && (
        <div className="p-3 bg-primary text-primary-contrast border-b-2 border-accent rounded-lg text-xs font-semibold flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin text-accent shrink-0" />
            <span>{generatingStatus}</span>
          </div>
          <button
            type="button"
            onClick={handleCancelStage5Generation}
            className="px-2.5 py-1 rounded bg-white/15 hover:bg-white/25 text-primary-contrast text-[11px] font-bold shrink-0 cursor-pointer"
          >
            Cancel
          </button>
        </div>
      )}

      {hasUpstreamChange && (
        <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950">
          <div>
            <strong>Upstream Brief, Curriculum, or Outcomes Changed:</strong> Existing Stage 5 modules and edits remain safely intact. Review affected modules below or regenerate selectively where needed.
          </div>
          {!readOnly && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {activePlan && (
                <button
                  type="button"
                  disabled={Boolean(generatingStatus)}
                  onClick={() => handleRegenerateCurrentModule(false)}
                  className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-dark text-primary-contrast font-bold cursor-pointer"
                >
                  Regenerate M{activePlan.order}
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  onUpdateProject(prev => ({
                    ...prev,
                    content: {
                      ...prev.content,
                      upstreamCurriculumSignature: upstreamSigs.curriculumSignature,
                      upstreamOutcomesSignature: upstreamSigs.outcomesSignature,
                    },
                  }))
                }
                className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 font-semibold cursor-pointer"
              >
                Keep Existing Content &amp; Mark Synced
              </button>
            </div>
          )}
        </div>
      )}

      {completionReport.orphanedModules.length > 0 && (
        <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950">
          <div>
            <strong>Module Sync Needed:</strong> Found {completionReport.orphanedModules.length}{' '}
            saved Stage 5 module(s) whose IDs no longer match your updated Stage 2 Curriculum.
            {completionReport.relinkableCount > 0
              ? ` ${completionReport.relinkableCount} module(s) can be re-linked automatically without regenerating.`
              : ''}
          </div>
          {!readOnly && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {completionReport.relinkableCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    onUpdateProject(
                      prev => relinkOrphanedContentModules(prev, { dropUnmatched: true }),
                      {
                        trigger: 'manual_snapshot',
                        summary: 'Re-linked Stage 5 modules to updated Stage 2 curriculum',
                      }
                    );
                    setRegenSuccessMsg(
                      'Re-linked existing Stage 5 module content to your updated Stage 2 curriculum.'
                    );
                  }}
                  className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-dark text-primary-contrast font-bold cursor-pointer"
                >
                  Re-link Saved Content
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  onUpdateProject(prev => ({
                    ...prev,
                    content: {
                      ...prev.content,
                      modules: prev.content.modules.filter(m =>
                        plannedModules.some(pm => pm.id === m.moduleId)
                      ),
                    },
                  }))
                }
                className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 font-semibold cursor-pointer"
              >
                Discard Unmatched
              </button>
            </div>
          )}
        </div>
      )}

      {backupNotice && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700" />
          <span>{backupNotice}</span>
        </div>
      )}

      {regenSuccessMsg && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700" />
          <span>{regenSuccessMsg}</span>
        </div>
      )}

      {errorMsg && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Structured 6-Part Course Introduction Panel */}
      <section className="bg-white border border-slate-200 border-t-[3px] border-t-primary rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 bg-surface border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setIsIntroOpen(!isIntroOpen)}
            className="flex items-center gap-2 text-left cursor-pointer"
          >
            <BookOpen className="w-4 h-4 text-primary shrink-0" />
            <div>
              <h3 className="text-sm font-bold text-primary flex items-center gap-2">
                <span>Course Introduction (6-Part Learning Journey)</span>
                <span
                  className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                    hasCompleteIntro
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : 'bg-amber-50 border-amber-200 text-amber-800'
                  }`}
                >
                  {hasCompleteIntro ? 'Complete' : 'Incomplete'}
                </span>
              </h3>
              <p className="text-[11px] text-slate-500">
                Included in Full Course, Learner Manual, Facilitator Guide &amp; SCORM overview (distinct from brief summary).
              </p>
            </div>
            {isIntroOpen ? (
              <ChevronUp className="w-4 h-4 text-slate-500 ml-1" />
            ) : (
              <ChevronDown className="w-4 h-4 text-slate-500 ml-1" />
            )}
          </button>

          {!readOnly && (
            <button
              type="button"
              disabled={isDraftingIntro || Boolean(generatingStatus)}
              onClick={() => void handleDraftCourseIntro()}
              className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-dark disabled:opacity-60 text-primary-contrast border-b-2 border-accent text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              {isDraftingIntro ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-accent" />
              ) : (
                <Sparkles className="w-3.5 h-3.5 text-accent" />
              )}
              <span>{isDraftingIntro ? 'Drafting Intro...' : 'Draft Course Introduction with AI'}</span>
            </button>
          )}
        </div>

        {isIntroOpen && (
          <fieldset disabled={readOnly} className="p-5 grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                1. Why This Matters &amp; Workplace Relevance
              </label>
              <textarea
                rows={3}
                value={courseIntro.whyThisMatters}
                onChange={e => updateCourseIntroduction({ whyThisMatters: e.target.value })}
                placeholder="Explain the operational risk, opportunity, or real workplace stakes..."
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-accent"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                2. Intended Learners &amp; Roles
              </label>
              <textarea
                rows={3}
                value={courseIntro.intendedLearners}
                onChange={e => updateCourseIntroduction({ intendedLearners: e.target.value })}
                placeholder="Clarify who benefits most and the job decisions they make..."
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-accent"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                3. Prerequisites &amp; Entry Baseline
              </label>
              <textarea
                rows={2}
                value={courseIntro.prerequisitesSummary}
                onChange={e => updateCourseIntroduction({ prerequisitesSummary: e.target.value })}
                placeholder="State prior skills, tools, or induction baseline expected..."
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-accent"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                4. Learning Outcomes Overview
              </label>
              <textarea
                rows={2}
                value={courseIntro.outcomesOverview}
                onChange={e => updateCourseIntroduction({ outcomesOverview: e.target.value })}
                placeholder="Summarise measurable workplace capabilities learners gain..."
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-accent"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                5. Course Structure &amp; Module Roadmap
              </label>
              <textarea
                rows={2}
                value={courseIntro.structureRoadmap}
                onChange={e => updateCourseIntroduction({ structureRoadmap: e.target.value })}
                placeholder="Explain how modules progress logically from foundations to mastery..."
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-accent"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                6. Assessment &amp; Completion Expectations
              </label>
              <textarea
                rows={2}
                value={courseIntro.assessmentOverview}
                onChange={e => updateCourseIntroduction({ assessmentOverview: e.target.value })}
                placeholder="Explain knowledge checks, practical tasks, and how competence is demonstrated..."
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-accent"
              />
            </div>
          </fieldset>
        )}
      </section>

      {/* Stage 5 Warnings & Deliverability Quick-Fix Panel */}
      {(stage5AuditIssues.length > 0 || stage5Stubs.length > 0) && (() => {
        const classified = stage5AuditIssues.map(issue => ({
          issue,
          tier: classifyIssueTier(issue),
          action: classifyStage5IssueAction(issue, project),
        }));
        const safeFixCount = classified.filter(c => c.action.isSafeBatchFix).length;
        const blockingCount = classified.filter(c => c.tier === 'critical').length;
        const warningCount = classified.filter(c => c.tier === 'warning').length;
        const advisoryCount = classified.filter(c => c.tier === 'advisory').length;

        return (
          <section className="bg-white border border-slate-200 border-t-[3px] border-t-amber-500 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 bg-amber-50/70 border-b border-amber-200 flex flex-wrap items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setShowWarningsPanel(v => !v)}
                className="flex items-center gap-2 text-left cursor-pointer"
              >
                <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
                <div>
                  <h3 className="text-sm font-bold text-primary flex flex-wrap items-center gap-2">
                    <span>Stage 5 Validation &amp; Targeted Repairs</span>
                    {blockingCount > 0 && (
                      <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-red-100 text-red-800 border border-red-200">
                        {blockingCount} Critical Blocker(s)
                      </span>
                    )}
                    {warningCount > 0 && (
                      <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                        {warningCount} Warning(s) · Non-Blocking
                      </span>
                    )}
                    {advisoryCount > 0 && (
                      <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-700 border border-slate-300">
                        {advisoryCount} Advisory
                      </span>
                    )}
                  </h3>
                  <p className="text-[11px] text-slate-600">
                    Only Critical Blockers prevent stage progression. Warnings and Advisories never block progression and can be fixed deterministically (0 tokens) or via targeted 20B lesson/item repairs.
                  </p>
                </div>
                {showWarningsPanel ? (
                  <ChevronUp className="w-4 h-4 text-slate-500 ml-1" />
                ) : (
                  <ChevronDown className="w-4 h-4 text-slate-500 ml-1" />
                )}
              </button>

              {!readOnly && (
                <div className="flex flex-wrap items-center gap-2">
                  {safeFixCount > 0 && (
                    <button
                      type="button"
                      onClick={handleBatchQuickFixStage5}
                      className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-dark text-primary-contrast border-b-2 border-accent text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Wrench className="w-3.5 h-3.5 text-accent" />
                      <span>Quick-Fix All Safe Warnings ({safeFixCount})</span>
                    </button>
                  )}
                  {stage5Stubs.length > 0 && (
                    <button
                      type="button"
                      disabled={isExpandingStubs}
                      onClick={() => void handleExpandStage5Stubs()}
                      className="px-3 py-1.5 rounded-lg bg-accent hover:bg-accent-dark disabled:opacity-60 text-accent-contrast text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      {isExpandingStubs ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {isExpandingStubs
                          ? stubProgressText || 'Expanding Stubs...'
                          : `Expand ${stage5Stubs.length} Stub(s) with AI`}
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {showWarningsPanel && (
              <div className="p-4 space-y-2.5 max-h-[420px] overflow-y-auto">
                {classified.map(({ issue, tier, action }) => {
                  const busy =
                    (action.kind === 'regenerate' &&
                      action.targetType &&
                      action.targetId &&
                      regenBusyKey === `${action.targetType}-${action.targetId}`) ||
                    (action.kind === 'expand_stubs' && isExpandingStubs) ||
                    (action.kind === 'draft_intro' && isDraftingIntro) ||
                    (action.kind === 'generate_missing' && Boolean(generatingStatus));

                  return (
                    <div
                      key={issue.id}
                      className={`p-3 rounded-lg border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                        tier === 'critical'
                          ? 'bg-red-50/70 border-red-200 text-red-950'
                          : tier === 'warning'
                          ? 'bg-amber-50/60 border-amber-200 text-amber-950'
                          : 'bg-slate-50/80 border-slate-200 text-slate-800'
                      }`}
                    >
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                              tier === 'critical'
                                ? 'bg-red-200 text-red-900'
                                : tier === 'warning'
                                ? 'bg-amber-200 text-amber-900'
                                : 'bg-slate-200 text-slate-800'
                            }`}
                          >
                            {tier === 'critical'
                              ? 'Critical Blocker'
                              : tier === 'warning'
                              ? 'Warning · Non-Blocking'
                              : 'Advisory'}
                          </span>
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-white/80 border border-current/20">
                            {action.kind === 'quick_fix'
                              ? 'Quick Fix · 0 Tokens'
                              : action.kind === 'navigate'
                              ? 'Manual Review'
                              : 'Targeted AI'}
                          </span>
                          <span className="font-bold">{issue.rule}</span>
                          {issue.affectedSection && (
                            <span className="text-[11px] opacity-75">· {issue.affectedSection}</span>
                          )}
                        </div>
                        <p className="text-[11px] leading-relaxed">{issue.description}</p>
                        {issue.recommendedFix && (
                          <p className="text-[11px] opacity-80">
                            <strong>Fix:</strong> {issue.recommendedFix}
                          </p>
                        )}
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {action.moduleNumber && action.kind !== 'navigate' && (
                          <button
                            type="button"
                            onClick={() => navigateToStage5Location(action.moduleNumber, action.lessonId)}
                            className="px-2.5 py-1.5 rounded bg-white border border-slate-300 hover:border-primary text-[11px] font-semibold text-slate-700 cursor-pointer"
                          >
                            View M{action.moduleNumber}
                          </button>
                        )}
                        {!readOnly && (
                          <button
                            type="button"
                            disabled={Boolean(busy)}
                            onClick={() => handleWarningAction(issue, action)}
                            className={`px-3 py-1.5 rounded text-[11px] font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-60 ${
                              action.kind === 'quick_fix'
                                ? 'bg-primary hover:bg-primary-dark text-primary-contrast'
                                : action.kind === 'regenerate' ||
                                  action.kind === 'expand_stubs' ||
                                  action.kind === 'draft_intro' ||
                                  action.kind === 'generate_missing'
                                ? 'bg-accent hover:bg-accent-dark text-accent-contrast'
                                : 'bg-white border border-slate-300 text-primary hover:border-accent'
                            }`}
                          >
                            {busy ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : action.kind === 'quick_fix' ? (
                              <Wrench className="w-3 h-3" />
                            ) : action.kind === 'navigate' ? null : (
                              <Sparkles className="w-3 h-3" />
                            )}
                            <span>{busy ? 'Applying...' : action.label}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        );
      })()}

      {/* Module Selector Tabs */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        {plannedModules.map((pm, idx) => {
          const isDone = isModuleComplete(pm);
          const hasPartial = !isDone && generatedModules.some(gm => gm.moduleId === pm.id);
          const isCurrent = idx === activeModIdx;
          return (
            <button
              key={pm.id}
              type="button"
              onClick={() => {
                setActiveModIdx(idx);
                scrollPageToPosition('top', 'auto');
              }}
              className={`px-3.5 py-2 rounded-lg text-xs font-bold whitespace-nowrap shrink-0 border transition-colors cursor-pointer ${
                isCurrent
                  ? 'bg-primary text-primary-contrast border-primary border-b-2 border-b-accent'
                  : 'bg-white text-slate-700 border-slate-200 hover:border-accent'
              }`}
            >
              M{pm.order}: {pm.title} {isDone ? '✓' : hasPartial ? '…' : ''}
            </button>
          );
        })}
      </div>

      {plannedModules.length === 0 ? (
        <div className="bg-white border border-slate-200 border-t-[3px] border-t-amber-500 rounded-xl p-8 text-center space-y-2">
          <h3 className="text-base font-bold text-primary">No Curriculum Modules Defined Yet</h3>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Return to Stage 2 (Curriculum) to propose or add at least one module before generating Stage 5 learning content.
          </p>
        </div>
      ) : activePlan && !activeGenerated ? (
        <div className="bg-white border border-slate-200 border-t-[3px] border-t-accent rounded-xl p-10 text-center space-y-3">
          <h3 className="text-base font-bold text-primary">
            Module {activePlan.order}: {activePlan.title}
          </h3>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Ready to generate lessons, worked examples, workplace scenarios, case studies, and knowledge checks aligned to Stage 3 & 4.
          </p>
          <button
            type="button"
            disabled={Boolean(generatingStatus)}
            onClick={() => handleRegenerateCurrentModule(true)}
            className="px-4 py-2 rounded-lg bg-accent hover:bg-accent-dark text-accent-contrast text-xs font-bold cursor-pointer"
          >
            Generate Module {activePlan.order}
          </button>
        </div>
      ) : activePlan && activeGenerated ? (
        <fieldset disabled={readOnly} className="space-y-5">
          {activeMissingLessons.length > 0 && (
            <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950">
              <div>
                <strong>Module {activePlan.order} Incomplete:</strong> Missing{' '}
                {activeMissingLessons.length} planned lesson(s) (
                {activeMissingLessons.map(l => l.title).join(', ')}). Complete or add them to unlock Stage 6 QA.
              </div>
              {!readOnly && (
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={Boolean(generatingStatus)}
                    onClick={() => void handleCompleteActiveModuleMissingLessons()}
                    className="px-3 py-1.5 rounded-lg bg-accent hover:bg-accent-dark disabled:opacity-60 text-accent-contrast font-bold cursor-pointer"
                  >
                    Generate Missing Lessons ({activeMissingLessons.length})
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(generatingStatus)}
                    onClick={handleAddManualMissingLessons}
                    className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 font-semibold cursor-pointer"
                  >
                    + Add Draft Manually
                  </button>
                </div>
              )}
            </div>
          )}
          {/* Selective Regeneration Guidance Bar */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <input
                type="text"
                value={regenPrompt}
                onChange={e => setRegenPrompt(e.target.value)}
                placeholder="Optional guidance before clicking Regenerate on any lesson, scenario, case study, or quiz..."
                className="flex-1 px-3 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-accent"
              />
              <button
                type="button"
                disabled={Boolean(generatingStatus)}
                onClick={() => handleRegenerateCurrentModule(false)}
                className="px-3.5 py-1.5 text-xs font-bold border border-primary/30 text-primary hover:bg-accent-tint/50 rounded-lg flex items-center gap-1.5 shrink-0 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5 text-accent-ink" />
                <span>Regenerate Full Module</span>
              </button>
            </div>
            {confirmModuleOverwrite && (
              <div className="p-3 bg-amber-50 border border-amber-300 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-amber-950">
                <span>
                  <strong>Confirm Full Module Overwrite:</strong> Regenerating Module {activePlan.order} will replace all {activeGenerated.lessons.length} lessons, scenarios, and knowledge checks in this module.
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleRegenerateCurrentModule(true)}
                    className="px-3 py-1.5 rounded bg-amber-700 hover:bg-amber-800 text-white font-bold cursor-pointer"
                  >
                    Confirm Overwrite
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmModuleOverwrite(false)}
                    className="px-3 py-1.5 rounded bg-white border border-amber-300 text-amber-900 font-semibold cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Module Intro & Objectives */}
          <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-primary">
                Module {activeGenerated.moduleNumber}: {activeGenerated.title}
              </h3>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {activeModuleValidation && (
                  <span
                    className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${
                      activeModuleValidation.blockers.length > 0
                        ? 'bg-red-50 border-red-200 text-red-800'
                        : activeModuleValidation.warnings.length > 0
                        ? 'bg-amber-50 border-amber-200 text-amber-800'
                        : 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    }`}
                  >
                    Module Audit:{' '}
                    {activeModuleValidation.blockers.length === 0 &&
                    activeModuleValidation.warnings.length === 0
                      ? 'Quality Pass'
                      : activeModuleValidation.blockers.length === 0
                      ? 'Progression Ready'
                      : 'Blocked'}{' '}
                    · {activeModuleValidation.blockers.length}B /{' '}
                    {activeModuleValidation.warnings.length}W /{' '}
                    {activeModuleValidation.advisories.length}A
                  </span>
                )}
                <span className="text-slate-500">
                  Status: {activeGenerated.editStatus === 'human_edited' ? 'Human Edited' : 'AI Draft'}
                </span>
              </div>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Module Introduction
              </label>
              <textarea
                rows={3}
                value={activeGenerated.introduction}
                onChange={e => updateActiveModule({ introduction: e.target.value })}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-slate-700">
                  Module Learning Objectives ({activeGenerated.learningObjectives.length})
                </label>
                <button
                  type="button"
                  onClick={() =>
                    updateActiveModule({
                      learningObjectives: [...activeGenerated.learningObjectives, ''],
                    })
                  }
                  className="text-[11px] font-bold text-accent-ink hover:underline cursor-pointer"
                >
                  + Add Objective
                </button>
              </div>
              {activeGenerated.learningObjectives.map((obj, oIdx) => (
                <div key={oIdx} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={obj}
                    onChange={e => {
                      const next = [...activeGenerated.learningObjectives];
                      next[oIdx] = e.target.value;
                      updateActiveModule({ learningObjectives: next });
                    }}
                    className="flex-1 px-2.5 py-1 text-xs border border-slate-200 rounded"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      updateActiveModule({
                        learningObjectives: activeGenerated.learningObjectives.filter(
                          (_, i) => i !== oIdx
                        ),
                      })
                    }
                    className="text-slate-400 hover:text-red-600 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </section>

          {/* Lessons with full inline editing */}
          {activeGenerated.lessons.map((lesson, idx) => {
            const linkedOutcomeIds =
              lesson.outcomeIds !== undefined
                ? lesson.outcomeIds
                : project.outcomes.moduleOutcomes
                    .filter(mo => mo.moduleId === activePlan.id)
                    .map(mo => mo.id);

            return (
              <section
                id={`lesson-card-${lesson.id}`}
                key={lesson.id}
                className={`bg-white border rounded-xl p-5 space-y-4 ${
                  initialLessonId === lesson.id
                    ? 'border-amber-400 ring-2 ring-amber-200 border-t-[3px] border-t-amber-500'
                    : 'border-slate-200 border-t-[3px] border-t-accent/70'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100">
                  <div className="flex flex-wrap items-center gap-2 flex-1">
                    <span className="text-xs font-mono font-bold text-accent-ink bg-accent-tint px-1.5 py-0.5 rounded">
                      L{idx + 1}
                    </span>
                    <input
                      type="text"
                      value={lesson.title}
                      onChange={e => updateLesson(lesson.id, { title: e.target.value })}
                      className="flex-1 min-w-[200px] px-2.5 py-1 text-sm font-bold text-primary border border-slate-200 rounded focus:outline-none focus:border-accent"
                    />
                    <div className="flex items-center gap-1.5 shrink-0">
                      <label
                        htmlFor={`stage5-duration-${lesson.id}`}
                        className="text-[11px] font-semibold text-slate-600 whitespace-nowrap"
                      >
                        Duration (minutes)
                      </label>
                      <input
                        id={`stage5-duration-${lesson.id}`}
                        type="number"
                        min={5}
                        max={480}
                        value={lesson.durationMinutes}
                        onChange={e => {
                          const raw = e.target.value === '' ? 0 : Number(e.target.value);
                          updateLesson(lesson.id, {
                            durationMinutes: Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 30,
                          });
                        }}
                        onBlur={e => {
                          const parsed = Number(e.target.value);
                          const clamped = Number.isFinite(parsed) && parsed > 0
                            ? Math.min(480, Math.max(5, Math.round(parsed)))
                            : 30;
                          if (clamped !== lesson.durationMinutes) {
                            updateLesson(lesson.id, { durationMinutes: clamped });
                          }
                        }}
                        className="w-16 px-2 py-1 text-xs font-mono border border-slate-200 rounded"
                      />
                      <span className="text-xs text-slate-500">min</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={regenBusyKey === `lesson-${lesson.id}`}
                    onClick={() => handleSelectiveRegen('lesson', lesson.id)}
                    className="px-3 py-1.5 text-xs font-bold border border-slate-200 hover:border-accent text-primary rounded-lg flex items-center gap-1.5 cursor-pointer"
                  >
                    {regenBusyKey === `lesson-${lesson.id}` ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5 text-accent-ink" />
                    )}
                    <span>Regenerate Lesson</span>
                  </button>
                </div>

                {/* Supported Outcomes Mapping */}
                <div className="space-y-1">
                  <span className="text-[11px] font-bold text-slate-600">
                    Supports Learning Outcomes (3-Way Alignment):
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {allOutcomes.map(out => {
                      const checked = linkedOutcomeIds.includes(out.id);
                      return (
                        <label
                          key={out.id}
                          className="inline-flex items-center gap-1 text-xs text-slate-700 cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              const nextIds = checked
                                ? linkedOutcomeIds.filter(id => id !== out.id)
                                : [...linkedOutcomeIds, out.id];
                              updateLesson(lesson.id, { outcomeIds: nextIds });
                            }}
                          />
                          <span className="font-mono">{out.code}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      Core Subject Explanation
                    </label>
                    <textarea
                      rows={7}
                      value={lesson.explanation}
                      onChange={e => updateLesson(lesson.id, { explanation: e.target.value })}
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg leading-relaxed focus:outline-none focus:border-accent"
                    />
                  </div>

                  {/* Key Terminology Editor */}
                  <div className="p-3 bg-surface border border-slate-200 rounded-lg space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-primary">
                        Key Terminology ({lesson.keyTerminology.length})
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          updateLesson(lesson.id, {
                            keyTerminology: [
                              ...lesson.keyTerminology,
                              { term: '', definition: '' },
                            ],
                          })
                        }
                        className="text-[11px] font-bold text-accent-ink hover:underline cursor-pointer"
                      >
                        + Add Term
                      </button>
                    </div>
                    {lesson.keyTerminology.map((kt, tIdx) => (
                      <div key={tIdx} className="grid grid-cols-[1fr_2fr_auto] gap-2 items-center">
                        <input
                          type="text"
                          value={kt.term}
                          onChange={e => {
                            const next = lesson.keyTerminology.map((k, i) =>
                              i === tIdx ? { ...k, term: e.target.value } : k
                            );
                            updateLesson(lesson.id, { keyTerminology: next });
                          }}
                          placeholder="Term"
                          className="px-2 py-1 text-xs font-semibold bg-white border border-slate-200 rounded"
                        />
                        <input
                          type="text"
                          value={kt.definition}
                          onChange={e => {
                            const next = lesson.keyTerminology.map((k, i) =>
                              i === tIdx ? { ...k, definition: e.target.value } : k
                            );
                            updateLesson(lesson.id, { keyTerminology: next });
                          }}
                          placeholder="Definition"
                          className="px-2 py-1 text-xs bg-white border border-slate-200 rounded"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            updateLesson(lesson.id, {
                              keyTerminology: lesson.keyTerminology.filter((_, i) => i !== tIdx),
                            })
                          }
                          className="text-slate-400 hover:text-red-600 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>

                  {/* Worked Examples Editor */}
                  <div className="p-3 bg-surface border border-slate-200 rounded-lg space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-primary">
                        Worked Examples ({lesson.workedExamples.length})
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          updateLesson(lesson.id, {
                            workedExamples: [...lesson.workedExamples, ''],
                          })
                        }
                        className="text-[11px] font-bold text-accent-ink hover:underline cursor-pointer"
                      >
                        + Add Worked Example
                      </button>
                    </div>
                    {lesson.workedExamples.map((ex, eIdx) => (
                      <div key={eIdx} className="flex items-start gap-2">
                        <textarea
                          rows={3}
                          value={ex}
                          onChange={e => {
                            const next = [...lesson.workedExamples];
                            next[eIdx] = e.target.value;
                            updateLesson(lesson.id, { workedExamples: next });
                          }}
                          placeholder="Worked example, equation, calculation steps, or demonstration..."
                          className="flex-1 px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            updateLesson(lesson.id, {
                              workedExamples: lesson.workedExamples.filter((_, i) => i !== eIdx),
                            })
                          }
                          className="text-slate-400 hover:text-red-600 cursor-pointer mt-1"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1">
                        Practical Application
                      </label>
                      <textarea
                        rows={3}
                        value={lesson.practicalApplication}
                        onChange={e =>
                          updateLesson(lesson.id, { practicalApplication: e.target.value })
                        }
                        className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1">
                        Guided Activity
                      </label>
                      <textarea
                        rows={3}
                        value={lesson.guidedActivity}
                        onChange={e =>
                          updateLesson(lesson.id, { guidedActivity: e.target.value })
                        }
                        className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
                      />
                    </div>
                  </div>

                  {/* Source Claims Grounding & Manual SME Status Override */}
                  <div className="p-3 rounded-lg bg-surface border border-slate-200 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-primary">
                        Source Grounding & Claim Verification ({lesson.sourceClaims?.length || 0})
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          updateLesson(lesson.id, {
                            sourceClaims: [
                              ...(lesson.sourceClaims || []),
                              {
                                id: generateUniqueId('clm'),
                                claim: '',
                                sourceTitle: '',
                                status: 'NEEDS REVIEW',
                              },
                            ],
                          })
                        }
                        className="text-[11px] font-bold text-accent-ink hover:underline cursor-pointer"
                      >
                        + Add Claim Reference
                      </button>
                    </div>
                    {(lesson.sourceClaims || []).map(cl => (
                      <div
                        key={cl.id}
                        className="grid grid-cols-1 sm:grid-cols-[2fr_1fr_auto_auto] gap-2 items-center bg-white p-2 rounded border border-slate-200"
                      >
                        <input
                          type="text"
                          value={cl.claim}
                          onChange={e =>
                            updateLesson(lesson.id, {
                              sourceClaims: lesson.sourceClaims.map(x =>
                                x.id === cl.id ? { ...x, claim: e.target.value } : x
                              ),
                            })
                          }
                          placeholder="Technical or regulatory statement..."
                          className="px-2 py-1 text-xs border border-slate-200 rounded"
                        />
                        <input
                          type="text"
                          value={cl.sourceTitle || ''}
                          onChange={e =>
                            updateLesson(lesson.id, {
                              sourceClaims: lesson.sourceClaims.map(x =>
                                x.id === cl.id ? { ...x, sourceTitle: e.target.value } : x
                              ),
                            })
                          }
                          placeholder="Source reference"
                          className="px-2 py-1 text-xs border border-slate-200 rounded"
                        />
                        <select
                          value={cl.status}
                          onChange={e =>
                            updateLesson(lesson.id, {
                              sourceClaims: lesson.sourceClaims.map(x =>
                                x.id === cl.id
                                  ? { ...x, status: e.target.value as SourceVerificationStatus }
                                  : x
                              ),
                            })
                          }
                          className={`px-2 py-1 text-xs font-bold border rounded ${
                            cl.status === 'VERIFIED'
                              ? 'text-emerald-700 bg-emerald-50 border-emerald-300'
                              : cl.status === 'NEEDS REVIEW'
                              ? 'text-amber-700 bg-amber-50 border-amber-300'
                              : 'text-red-700 bg-red-50 border-red-300'
                          }`}
                        >
                          <option value="VERIFIED">VERIFIED</option>
                          <option value="NEEDS REVIEW">NEEDS REVIEW</option>
                          <option value="UNSUPPORTED">UNSUPPORTED</option>
                        </select>
                        <button
                          type="button"
                          onClick={() =>
                            updateLesson(lesson.id, {
                              sourceClaims: lesson.sourceClaims.filter(x => x.id !== cl.id),
                            })
                          }
                          className="text-slate-400 hover:text-red-600 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </section>
            );
          })}

          {/* Workplace Case Studies (Full Inline Editor + Selective Regen) */}
          <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-bold text-primary">
                Workplace Case Studies ({activeGenerated.workplaceCaseStudies.length})
              </h4>
              <button
                type="button"
                onClick={() =>
                  updateActiveModule({
                    workplaceCaseStudies: [
                      ...activeGenerated.workplaceCaseStudies,
                      {
                        id: generateUniqueId('cs'),
                        title: 'New Workplace Case Study',
                        background: '',
                        analysisQuestions: [''],
                        facilitatorNotes: '',
                      },
                    ],
                  })
                }
                className="px-3 py-1 text-xs font-bold bg-accent-tint hover:bg-accent-soft border border-accent-border text-primary rounded-lg flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3 h-3 text-accent-ink" />
                <span>Add Case Study</span>
              </button>
            </div>

            {activeGenerated.workplaceCaseStudies.map(cs => (
              <div key={cs.id} className="p-4 border border-slate-200 rounded-lg space-y-3">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={cs.title}
                    onChange={e =>
                      updateActiveModule({
                        workplaceCaseStudies: activeGenerated.workplaceCaseStudies.map(x =>
                          x.id === cs.id ? { ...x, title: e.target.value } : x
                        ),
                      })
                    }
                    className="flex-1 px-2.5 py-1 text-xs font-bold text-primary border border-slate-200 rounded"
                  />
                  <button
                    type="button"
                    disabled={regenBusyKey === `case_study-${cs.id}`}
                    onClick={() => handleSelectiveRegen('case_study', cs.id)}
                    className="px-2.5 py-1 text-xs font-semibold border border-slate-200 hover:border-accent rounded flex items-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3 text-accent-ink" />
                    <span>Regenerate Case Study</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      updateActiveModule({
                        workplaceCaseStudies: activeGenerated.workplaceCaseStudies.filter(
                          x => x.id !== cs.id
                        ),
                      })
                    }
                    className="text-slate-400 hover:text-red-600 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <textarea
                  rows={3}
                  value={cs.background}
                  onChange={e =>
                    updateActiveModule({
                      workplaceCaseStudies: activeGenerated.workplaceCaseStudies.map(x =>
                        x.id === cs.id ? { ...x, background: e.target.value } : x
                      ),
                    })
                  }
                  placeholder="Workplace background & technical/operational context..."
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                />

                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 mb-1">
                      Stakeholders (one per line)
                    </label>
                    <textarea
                      rows={2}
                      value={(cs.stakeholders || []).join('\n')}
                      onChange={e =>
                        updateActiveModule({
                          workplaceCaseStudies: activeGenerated.workplaceCaseStudies.map(x =>
                            x.id === cs.id
                              ? { ...x, stakeholders: e.target.value.split('\n').filter(Boolean) }
                              : x
                          ),
                        })
                      }
                      placeholder="Named roles & competing priorities..."
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 mb-1">
                      Data Points (cited or labelled hypothetical, one per line)
                    </label>
                    <textarea
                      rows={2}
                      value={(cs.dataPoints || []).join('\n')}
                      onChange={e =>
                        updateActiveModule({
                          workplaceCaseStudies: activeGenerated.workplaceCaseStudies.map(x =>
                            x.id === cs.id
                              ? { ...x, dataPoints: e.target.value.split('\n').filter(Boolean) }
                              : x
                          ),
                        })
                      }
                      placeholder="Metrics/facts [Source N] or Invented for illustration — not real data..."
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">
                    Analysis Questions (one per line)
                  </label>
                  <textarea
                    rows={2}
                    value={cs.analysisQuestions.join('\n')}
                    onChange={e =>
                      updateActiveModule({
                        workplaceCaseStudies: activeGenerated.workplaceCaseStudies.map(x =>
                          x.id === cs.id
                            ? { ...x, analysisQuestions: e.target.value.split('\n') }
                            : x
                        ),
                      })
                    }
                    className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">
                    Facilitator Notes & Model Analysis
                  </label>
                  <textarea
                    rows={2}
                    value={cs.facilitatorNotes}
                    onChange={e =>
                      updateActiveModule({
                        workplaceCaseStudies: activeGenerated.workplaceCaseStudies.map(x =>
                          x.id === cs.id ? { ...x, facilitatorNotes: e.target.value } : x
                        ),
                      })
                    }
                    className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded bg-surface"
                  />
                </div>
              </div>
            ))}
          </section>

          {/* Scenarios (All Fields Editable) */}
          {activeGenerated.scenarios.length > 0 && (
            <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
              <h4 className="text-sm font-bold text-primary">
                Workplace Scenarios ({activeGenerated.scenarios.length})
              </h4>
              {activeGenerated.scenarios.map(sc => (
                <div key={sc.id} className="p-4 border border-slate-200 rounded-lg space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={sc.title}
                      onChange={e =>
                        updateActiveModule({
                          scenarios: activeGenerated.scenarios.map(x =>
                            x.id === sc.id ? { ...x, title: e.target.value } : x
                          ),
                        })
                      }
                      className="flex-1 min-w-[180px] px-2.5 py-1 text-xs font-bold text-primary border border-slate-200 rounded"
                    />
                    <select
                      value={sc.contextType}
                      onChange={e =>
                        updateActiveModule({
                          scenarios: activeGenerated.scenarios.map(x =>
                            x.id === sc.id ? { ...x, contextType: e.target.value as any } : x
                          ),
                        })
                      }
                      className="px-2 py-1 text-xs border border-slate-200 rounded bg-surface"
                    >
                      <option value="Workplace">Workplace</option>
                      <option value="Branching / Decision">Branching / Decision</option>
                      <option value="AI Application">AI Application</option>
                    </select>
                    <button
                      type="button"
                      disabled={regenBusyKey === `scenario-${sc.id}`}
                      onClick={() => handleSelectiveRegen('scenario', sc.id)}
                      className="px-2.5 py-1 text-xs font-semibold border border-slate-200 hover:border-accent rounded flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3 text-accent-ink" />
                      <span>Regenerate Scenario</span>
                    </button>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Role
                      </label>
                      <input
                        type="text"
                        value={sc.role || ''}
                        onChange={e =>
                          updateActiveModule({
                            scenarios: activeGenerated.scenarios.map(x =>
                              x.id === sc.id ? { ...x, role: e.target.value } : x
                            ),
                          })
                        }
                        placeholder="Practitioner role"
                        className="w-full px-2.5 py-1 text-xs border border-slate-200 rounded"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Objective
                      </label>
                      <input
                        type="text"
                        value={sc.objective || ''}
                        onChange={e =>
                          updateActiveModule({
                            scenarios: activeGenerated.scenarios.map(x =>
                              x.id === sc.id ? { ...x, objective: e.target.value } : x
                            ),
                          })
                        }
                        placeholder="Target decision goal"
                        className="w-full px-2.5 py-1 text-xs border border-slate-200 rounded"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Constraints
                      </label>
                      <input
                        type="text"
                        value={sc.constraints || ''}
                        onChange={e =>
                          updateActiveModule({
                            scenarios: activeGenerated.scenarios.map(x =>
                              x.id === sc.id ? { ...x, constraints: e.target.value } : x
                            ),
                          })
                        }
                        placeholder="Time, budget, or legal limits"
                        className="w-full px-2.5 py-1 text-xs border border-slate-200 rounded"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Situation
                      </label>
                      <textarea
                        rows={2}
                        value={sc.situation}
                        onChange={e =>
                          updateActiveModule({
                            scenarios: activeGenerated.scenarios.map(x =>
                              x.id === sc.id ? { ...x, situation: e.target.value } : x
                            ),
                          })
                        }
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Challenge / Constraint
                      </label>
                      <textarea
                        rows={2}
                        value={sc.challenge}
                        onChange={e =>
                          updateActiveModule({
                            scenarios: activeGenerated.scenarios.map(x =>
                              x.id === sc.id ? { ...x, challenge: e.target.value } : x
                            ),
                          })
                        }
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Decision Prompt
                      </label>
                      <textarea
                        rows={2}
                        value={sc.decisionPrompt}
                        onChange={e =>
                          updateActiveModule({
                            scenarios: activeGenerated.scenarios.map(x =>
                              x.id === sc.id ? { ...x, decisionPrompt: e.target.value } : x
                            ),
                          })
                        }
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Decision Options (4 plausible actions, one per line)
                      </label>
                      <textarea
                        rows={2}
                        value={(sc.decisionOptions || []).join('\n')}
                        onChange={e =>
                          updateActiveModule({
                            scenarios: activeGenerated.scenarios.map(x =>
                              x.id === sc.id
                                ? { ...x, decisionOptions: e.target.value.split('\n').filter(Boolean) }
                                : x
                            ),
                          })
                        }
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Recommended Action
                      </label>
                      <textarea
                        rows={2}
                        value={sc.recommendedAction || ''}
                        onChange={e =>
                          updateActiveModule({
                            scenarios: activeGenerated.scenarios.map(x =>
                              x.id === sc.id ? { ...x, recommendedAction: e.target.value } : x
                            ),
                          })
                        }
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded bg-surface"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Common Mistakes (one per line)
                      </label>
                      <textarea
                        rows={2}
                        value={(sc.commonMistakes || []).join('\n')}
                        onChange={e =>
                          updateActiveModule({
                            scenarios: activeGenerated.scenarios.map(x =>
                              x.id === sc.id
                                ? { ...x, commonMistakes: e.target.value.split('\n').filter(Boolean) }
                                : x
                            ),
                          })
                        }
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded bg-surface"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Model Debrief
                      </label>
                      <textarea
                        rows={2}
                        value={sc.modelDebrief}
                        onChange={e =>
                          updateActiveModule({
                            scenarios: activeGenerated.scenarios.map(x =>
                              x.id === sc.id ? { ...x, modelDebrief: e.target.value } : x
                            ),
                          })
                        }
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded bg-surface"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Key Takeaway
                      </label>
                      <textarea
                        rows={2}
                        value={sc.keyTakeaway}
                        onChange={e =>
                          updateActiveModule({
                            scenarios: activeGenerated.scenarios.map(x =>
                              x.id === sc.id ? { ...x, keyTakeaway: e.target.value } : x
                            ),
                          })
                        }
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded bg-surface"
                      />
                    </div>
                  </div>
                </div>
              ))}
            </section>
          )}

          {/* Knowledge Checks (Full Inline Editor) & Summary */}
          <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-bold text-primary">
                Module Knowledge Checks ({activeGenerated.knowledgeChecks.length}) & Summary
              </h4>
              <button
                type="button"
                onClick={() =>
                  updateActiveModule({
                    knowledgeChecks: [
                      ...activeGenerated.knowledgeChecks,
                      {
                        id: generateUniqueId('kc'),
                        question: '',
                        options: ['Option A', 'Option B', 'Option C', 'Option D'],
                        correctIndex: 0,
                        explanation: '',
                        outcomeCode: allOutcomes[0]?.code || 'MLO-1',
                      },
                    ],
                  })
                }
                className="px-3 py-1 text-xs font-bold bg-accent-tint hover:bg-accent-soft border border-accent-border text-primary rounded-lg flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3 h-3 text-accent-ink" />
                <span>Add Knowledge Check</span>
              </button>
            </div>

            {activeGenerated.knowledgeChecks.map((kc, kIdx) => (
              <div
                key={kc.id}
                className="p-3.5 bg-surface border border-slate-200 rounded-lg space-y-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-bold text-primary">Q{kIdx + 1}</span>
                  <input
                    type="text"
                    value={kc.outcomeCode}
                    onChange={e =>
                      updateActiveModule({
                        knowledgeChecks: activeGenerated.knowledgeChecks.map(x =>
                          x.id === kc.id ? { ...x, outcomeCode: e.target.value } : x
                        ),
                      })
                    }
                    className="w-24 px-2 py-1 text-xs font-mono bg-white border border-slate-200 rounded"
                    title="Outcome Code"
                  />
                  <input
                    type="text"
                    value={kc.question}
                    onChange={e =>
                      updateActiveModule({
                        knowledgeChecks: activeGenerated.knowledgeChecks.map(x =>
                          x.id === kc.id ? { ...x, question: e.target.value } : x
                        ),
                      })
                    }
                    placeholder="Knowledge check question..."
                    className="flex-1 min-w-[200px] px-2.5 py-1 text-xs font-semibold bg-white border border-slate-200 rounded"
                  />
                  <button
                    type="button"
                    disabled={regenBusyKey === `knowledge_check-${kc.id}`}
                    onClick={() => handleSelectiveRegen('knowledge_check', kc.id)}
                    className="px-2 py-1 text-[11px] font-semibold bg-white border border-slate-200 rounded cursor-pointer shrink-0"
                  >
                    Regenerate
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      updateActiveModule({
                        knowledgeChecks: activeGenerated.knowledgeChecks.filter(
                          x => x.id !== kc.id
                        ),
                      })
                    }
                    className="text-slate-400 hover:text-red-600 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {kc.options.map((opt, oIdx) => (
                    <div key={oIdx} className="flex items-center gap-1.5">
                      <input
                        type="radio"
                        name={`kc-key-${kc.id}`}
                        checked={kc.correctIndex === oIdx}
                        onChange={() =>
                          updateActiveModule({
                            knowledgeChecks: activeGenerated.knowledgeChecks.map(x =>
                              x.id === kc.id ? { ...x, correctIndex: oIdx } : x
                            ),
                          })
                        }
                        title="Set as correct answer"
                      />
                      <span className="font-mono font-bold">
                        {String.fromCharCode(65 + oIdx)})
                      </span>
                      <input
                        type="text"
                        value={opt}
                        onChange={e => {
                          const nextOpts = kc.options.map((o, i) =>
                            i === oIdx ? e.target.value : o
                          );
                          updateActiveModule({
                            knowledgeChecks: activeGenerated.knowledgeChecks.map(x =>
                              x.id === kc.id ? { ...x, options: nextOpts } : x
                            ),
                          });
                        }}
                        className="flex-1 px-2 py-1 bg-white border border-slate-200 rounded"
                      />
                    </div>
                  ))}
                </div>

                <input
                  type="text"
                  value={kc.explanation}
                  onChange={e =>
                    updateActiveModule({
                      knowledgeChecks: activeGenerated.knowledgeChecks.map(x =>
                        x.id === kc.id ? { ...x, explanation: e.target.value } : x
                      ),
                    })
                  }
                  placeholder="Explanation of correct answer and distractor reasoning..."
                  className="w-full px-2.5 py-1 bg-white border border-slate-200 rounded"
                />
              </div>
            ))}

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Module Summary
              </label>
              <textarea
                rows={2}
                value={activeGenerated.summary}
                onChange={e => updateActiveModule({ summary: e.target.value })}
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Further Learning Resources (one per line)
              </label>
              <textarea
                rows={2}
                value={(activeGenerated.furtherLearningResources || []).join('\n')}
                onChange={e =>
                  updateActiveModule({
                    furtherLearningResources: e.target.value.split('\n'),
                  })
                }
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
              />
            </div>
          </section>
        </fieldset>
      ) : null}

      <div className="bg-white border border-slate-200 border-t-[3px] border-t-accent rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="text-xs text-slate-600 space-y-1.5">
          {allModulesGenerated ? (
            'All planned modules have complete generated content. Proceed to Quality Assurance.'
          ) : plannedModules.length === 0 ? (
            'Add curriculum modules in Stage 2 before approving Stage 5 content.'
          ) : (
            <>
              <div>
                Completed {completionReport.completeCount} of {plannedModules.length} planned modules.
              </div>
              {completionReport.moduleStatuses.some(s => s.status !== 'complete') && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="text-amber-800 font-semibold">Jump to incomplete:</span>
                  {completionReport.moduleStatuses
                    .map((status, idx) => ({ status, idx }))
                    .filter(entry => entry.status.status !== 'complete')
                    .map(entry => (
                      <button
                        key={entry.status.moduleId}
                        type="button"
                        onClick={() => {
                          setActiveModIdx(entry.idx);
                          scrollPageToPosition('top', 'auto');
                        }}
                        className="px-2 py-0.5 rounded bg-amber-50 border border-amber-300 hover:border-accent text-amber-900 font-semibold cursor-pointer"
                      >
                        M{entry.status.order} ({entry.status.completedLessons}/{entry.status.expectedLessons} lessons)
                      </button>
                    ))}
                </div>
              )}
            </>
          )}
        </div>
        {!readOnly && (
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {!allModulesGenerated && plannedModules.length > 0 && (
            <button
              type="button"
              disabled={Boolean(generatingStatus)}
              onClick={handleGenerateMissingModules}
              className="px-3.5 py-2 rounded-lg border border-accent-border bg-accent-tint hover:bg-accent-soft disabled:opacity-60 text-primary text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              {generatingStatus ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5 text-accent-ink" />
              )}
              <span>Generate Remaining ({remainingModuleCount})</span>
            </button>
          )}
          <button
            type="button"
            disabled={!allModulesGenerated}
          onClick={() => {
            onUpdateProject(
              prev => {
                const cleaned = applyStageTransitionHygiene(prev, 5);
                const sigs = computeUpstreamStageSignatures(cleaned);
                return {
                  ...cleaned,
                  currentStage: 6,
                  lifecycleStatus: 'awaiting_review',
                  content: {
                    ...cleaned.content,
                    upstreamCurriculumSignature: sigs.curriculumSignature,
                    upstreamOutcomesSignature: sigs.outcomesSignature,
                    approval: {
                      approved: true,
                      approvedAt: new Date().toISOString(),
                      approvedBy: 'Course Developer',
                    },
                  },
                };
              },
              { trigger: 'stage_approval', summary: 'Approved Stage 5 Learning Content for QA' }
            );
            onApproveAndContinue();
          }}
          className="px-5 py-2.5 rounded-lg bg-primary hover:bg-primary-dark disabled:opacity-50 text-primary-contrast border-b-2 border-accent text-xs font-bold flex items-center gap-2 cursor-pointer"
        >
          <CheckCircle2 className="w-4 h-4 text-accent" />
          <span>Approve Content & Continue to Stage 6 QA</span>
        </button>
        </div>
        )}
      </div>
    </div>
  );
};
