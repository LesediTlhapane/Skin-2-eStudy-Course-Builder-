import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  Lock,
  Plus,
  Sparkles,
  Trash2,
  Unlock,
  Wrench,
} from 'lucide-react';
import type {
  AIProvider,
  AlignmentFlag,
  AssessmentItem,
  AssessmentItemType,
  CourseProject,
  TemplateImportExpansionStub,
} from '../../types';
import { computeFullAlignmentReport } from '../../utils/alignmentHelpers';
import { applyStageTransitionHygiene } from '../../utils/stageTransitionHygiene';
import {
  apiFetchWithAiBackup,
  compactAssessmentItemRepairPayload,
  formatAiErrorMessage,
} from '../../utils/apiClient';
import {
  computeUpstreamStageSignatures,
  evaluateCourseReadiness,
} from '../../utils/courseValidation';
import { generateUniqueId } from '../../utils/id';
import { validateAssessmentStrategyContract } from '../../utils/aiOutputValidation';
import {
  collectProjectExpansionStubs,
  expandStubsInBatches,
} from '../../utils/stubExpansionClient';
import {
  autoFixStage4Assessments,
  fixSingleAlignmentFlag,
  hasStage4WeightMismatch,
  rebalanceRubricWeights,
  rebalanceStage4Weights,
  repairChoiceOptionsAndKey,
  repairSingleAssessmentItemDeterministic,
} from '../../utils/stage4Helpers';

interface Stage4AssessmentsProps {
  project: CourseProject;
  readOnly?: boolean;
  selectedProvider: AIProvider;
  selectedModel: string;
  onUpdateProject: (
    updater: (prev: CourseProject) => CourseProject,
    snapshot?: { trigger: 'stage_approval' | 'ai_generation'; summary: string }
  ) => void;
  onApproveAndContinue: () => void;
}

const ITEM_TYPES: Array<{ value: AssessmentItemType; label: string }> = [
  { value: 'mcq', label: 'Multiple Choice (MCQ)' },
  { value: 'multi_response', label: 'Multiple Response' },
  { value: 'matching', label: 'Matching Exercise' },
  { value: 'sequencing', label: 'Sequencing Question' },
  { value: 'short_answer', label: 'Short Answer' },
  { value: 'case_study', label: 'Case Study' },
  { value: 'branching_scenario', label: 'Branching Scenario' },
  { value: 'problem_solving', label: 'Problem-Solving Activity' },
  { value: 'practical_task', label: 'Practical Workplace Task' },
  { value: 'competency_demo', label: 'Competency Demonstration' },
  { value: 'reflection', label: 'Reflective Activity' },
];

export const Stage4Assessments: React.FC<Stage4AssessmentsProps> = ({
  project,
  readOnly = false,
  selectedProvider,
  selectedModel,
  onUpdateProject,
  onApproveAndContinue,
}) => {
  const [isDesigning, setIsDesigning] = useState(false);
  const [isExpandingStubs, setIsExpandingStubs] = useState(false);
  const [stubProgressText, setStubProgressText] = useState<string | null>(null);
  const [alignmentNotice, setAlignmentNotice] = useState<{
    type: 'success' | 'warning' | 'error';
    message: string;
  } | null>(null);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});
  const [showLessonLinker, setShowLessonLinker] = useState(false);
  const [repairingItemId, setRepairingItemId] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const itemRepairInFlightRef = useRef<Set<string>>(new Set());

  const assessments = project.assessments;
  const allOutcomes = useMemo(
    () => [
      ...(project.outcomes?.courseOutcomes || []),
      ...(project.outcomes?.moduleOutcomes || []),
    ],
    [project.outcomes]
  );
  const validOutcomeIdSet = useMemo(
    () => new Set(allOutcomes.map(o => o.id)),
    [allOutcomes]
  );

  const alignmentReport = useMemo(
    () => computeFullAlignmentReport(project),
    [project]
  );

  const readinessSummary = useMemo(
    () => evaluateCourseReadiness(project),
    [project]
  );

  const upstreamSigs = useMemo(
    () => computeUpstreamStageSignatures(project),
    [project]
  );
  const hasUpstreamOutcomesChange = Boolean(
    assessments.items.length > 0 &&
      assessments.upstreamOutcomesSignature &&
      assessments.upstreamOutcomesSignature !== upstreamSigs.outcomesSignature
  );

  const liveFlags = alignmentReport.flags;
  const weightMismatch = useMemo(
    () => hasStage4WeightMismatch(assessments),
    [assessments]
  );
  const strategyContract = useMemo(
    () => validateAssessmentStrategyContract(assessments, project.brief),
    [assessments, project.brief]
  );

  const updateAssessments = (patch: Partial<typeof assessments>) => {
    onUpdateProject(prev => {
      const sigs = computeUpstreamStageSignatures(prev);
      const nextProject: CourseProject = {
        ...prev,
        assessments: {
          ...prev.assessments,
          ...patch,
          upstreamOutcomesSignature:
            patch.upstreamOutcomesSignature ??
            prev.assessments.upstreamOutcomesSignature ??
            sigs.outcomesSignature,
          approval: { approved: false },
        },
      };
      const report = computeFullAlignmentReport(nextProject);
      nextProject.assessments.alignmentFlags = report.flags;
      nextProject.assessments.alignmentScorePercent = report.scorePercent;
      return nextProject;
    });
  };

  const toggleLessonOutcomeLink = (moduleId: string, lessonId: string, outcomeId: string) => {
    onUpdateProject(prev => {
      const defaultModOutcomes = (prev.outcomes?.moduleOutcomes || [])
        .filter(mo => mo.moduleId === moduleId)
        .map(mo => mo.id);
      let resolvedPlanOutcomeIds: string[] | undefined;

      const nextModules = prev.curriculum.modules.map(m => {
        if (m.id !== moduleId) return m;
        return {
          ...m,
          lessons: m.lessons.map(l => {
            if (l.id !== lessonId) return l;
            const current = l.outcomeIds !== undefined ? l.outcomeIds : defaultModOutcomes;
            const nextIds = current.includes(outcomeId)
              ? current.filter(id => id !== outcomeId)
              : [...current, outcomeId];
            resolvedPlanOutcomeIds = nextIds;
            return { ...l, outcomeIds: nextIds };
          }),
        };
      });
      const nextContentMods = (prev.content?.modules || []).map(cm => {
        if (cm.moduleId !== moduleId) return cm;
        return {
          ...cm,
          lessons: (cm.lessons || []).map(gl => {
            if (gl.lessonPlanId !== lessonId && gl.id !== lessonId) return gl;
            if (resolvedPlanOutcomeIds !== undefined) {
              return { ...gl, outcomeIds: resolvedPlanOutcomeIds };
            }
            const current = gl.outcomeIds !== undefined ? gl.outcomeIds : defaultModOutcomes;
            const nextIds = current.includes(outcomeId)
              ? current.filter(id => id !== outcomeId)
              : [...current, outcomeId];
            return { ...gl, outcomeIds: nextIds };
          }),
        };
      });
      const updated: CourseProject = {
        ...prev,
        curriculum: { ...prev.curriculum, modules: nextModules },
        content: { ...prev.content, modules: nextContentMods },
        assessments: { ...prev.assessments, approval: { approved: false } },
      };
      const report = computeFullAlignmentReport(updated);
      updated.assessments.alignmentFlags = report.flags;
      updated.assessments.alignmentScorePercent = report.scorePercent;
      return updated;
    });
  };

  const handleDesignWithAI = async (confirmed = false) => {
    if (inFlightRef.current) return;
    if (assessments.items.length > 0 && !confirmed) {
      setConfirmOverwrite(true);
      return;
    }
    inFlightRef.current = true;
    setConfirmOverwrite(false);
    setIsDesigning(true);
    setErrorMsg(null);
    setBackupNotice(null);
    try {
      const compactCurriculum = {
        ...project.curriculum,
        coverageChecks: [],
        modules: (project.curriculum?.modules || [])
          .filter(m => !/^(?:not\s+applicable|n\/a|na|none)[.:\s]*$/i.test(String(m.title || '').trim()))
          .map(m => ({
            ...m,
            purpose: String(m.purpose || '').slice(0, 240),
            lessons: (m.lessons || []).map(l => ({
              id: l.id,
              title: l.title,
              durationMinutes: l.durationMinutes,
              purpose: String(l.purpose || '').slice(0, 140),
              keyTerms: (l.keyTerms || []).slice(0, 6),
              outcomeIds: l.outcomeIds,
              needsAuthoring: l.needsAuthoring,
            })),
          })),
      };
      const { res, data, usedBackupModel } = await apiFetchWithAiBackup<any>(
        '/api/v2/assessments/design',
        {
          brief: project.brief,
          curriculum: compactCurriculum,
          outcomes: project.outcomes,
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
            'Assessment design failed. Existing assessment items were preserved.'
          )
        );
      }
      if (usedBackupModel) {
        setBackupNotice('Primary AI request hit temporary capacity — backup AI model completed assessment regeneration.');
      }
      const items: AssessmentItem[] = Array.isArray(data.items) ? data.items : [];
      onUpdateProject(
        prev => {
          const sigs = computeUpstreamStageSignatures(prev);
          const nextProj: CourseProject = {
            ...prev,
            assessments: {
              strategySummary: data.strategySummary || '',
              passRequirementPercent: data.passRequirementPercent ?? 70,
              knowledgeWeightPercent: data.knowledgeWeightPercent ?? 50,
              practicalWeightPercent: data.practicalWeightPercent ?? 50,
              thresholdsConfirmed: false,
              upstreamOutcomesSignature: sigs.outcomesSignature,
              items,
              alignmentFlags: [],
              approval: { approved: false },
            },
          };
          const report = computeFullAlignmentReport(nextProj);
          nextProj.assessments.alignmentFlags = report.flags;
          nextProj.assessments.alignmentScorePercent = report.scorePercent;
          return nextProj;
        },
        { trigger: 'ai_generation', summary: 'Designed Stage 4 Assessment Strategy & Items' }
      );
    } catch (err: any) {
      setErrorMsg(
        err?.message ||
          'Assessment design failed. Your existing assessment items and rubrics were preserved.'
      );
    } finally {
      inFlightRef.current = false;
      setIsDesigning(false);
    }
  };

  const addAssessmentItem = () => {
    const id = generateUniqueId('assess');
    const newItem: AssessmentItem = {
      id,
      moduleId: project.curriculum.modules[0]?.id,
      title: 'New Workplace Assessment',
      type: 'practical_task',
      assessmentDomain: 'practical',
      classification: 'summative',
      outcomeIds: allOutcomes[0] ? [allOutcomes[0].id] : [],
      weightingPercent: 20,
      objective: '',
      instructions: '',
      promptOrQuestion: '',
      options: [],
      correctIndices: [],
      matchingPairs: [{ prompt: '', match: '' }],
      sequenceSteps: [],
      modelAnswer: '',
      explanation: '',
      feedbackCorrect: '',
      feedbackIncorrect: '',
      markingGuide: '',
      rubric: [
        {
          criterion: 'Competency Standard',
          weightPercent: 100,
          competentStandard: 'Executes task accurately and safely',
          notYetCompetentIndicator: 'Misses critical steps or accuracy threshold',
        },
      ],
    };
    setExpandedItems(prev => ({ ...prev, [id]: true }));
    updateAssessments({ items: [...assessments.items, newItem] });
  };

  const updateItem = (id: string, patch: Partial<AssessmentItem>) => {
    updateAssessments({
      items: assessments.items.map(it => (it.id === id ? { ...it, ...patch } : it)),
    });
  };

  const toggleOutcomeLink = (item: AssessmentItem, outcomeId: string) => {
    const existingIds = Array.isArray(item.outcomeIds) ? item.outcomeIds : [];
    const exists = existingIds.includes(outcomeId);
    const nextIds = exists
      ? existingIds.filter(id => id !== outcomeId)
      : [...existingIds, outcomeId];
    updateItem(item.id, { outcomeIds: nextIds });
  };

  const criticalFlags = liveFlags.filter(f => f.severity === 'critical');
  const canApprove = !readOnly && assessments.items.length > 0 && criticalFlags.length === 0;

  const stage5Stubs = useMemo<TemplateImportExpansionStub[]>(
    () => collectProjectExpansionStubs(project),
    [project]
  );

  const handleExpandStage5Stubs = async (
    subset?: TemplateImportExpansionStub[],
    baseProjectOverride?: CourseProject
  ) => {
    const activeBase = baseProjectOverride || project;
    const queue = subset && subset.length > 0 ? subset : collectProjectExpansionStubs(activeBase);
    if (readOnly || isExpandingStubs || queue.length === 0) return;

    setIsExpandingStubs(true);
    setStubProgressText(`Preparing ${queue.length} stub(s)...`);
    setErrorMsg(null);
    setBackupNotice(null);
    setAlignmentNotice({
      type: 'warning',
      message: `Expanding ${queue.length} unauthored stub(s) with AI in small batches — updates save live after each item...`,
    });

    let latestProject: CourseProject = activeBase;
    try {
      const result = await expandStubsInBatches({
        project: activeBase,
        queue,
        provider: selectedProvider,
        model: selectedModel,
        autoFixStage4: true,
        onProgress: info => {
          if (info.completedBatches < info.totalBatches) {
            setStubProgressText(
              `Expanding ${info.currentLabel} (${info.completedBatches + 1}/${info.totalBatches})...`
            );
          }
        },
        onBatchApplied: (updater, info) => {
          onUpdateProject(
            prev => {
              const next = updater(prev);
              latestProject = next;
              return next;
            },
            info.batchIndex === 0
              ? {
                  trigger: 'ai_generation',
                  summary: `Expanded Stage 5 stub(s) with AI from Stage 4 alignment panel`,
                }
              : undefined
          );
        },
      });

      const finalReport = computeFullAlignmentReport(latestProject);
      const remainingCritical = finalReport.flags.filter(f => f.severity === 'critical').length;

      if (result.totalExpanded > 0 && result.errors.length === 0) {
        const msg = `Expanded ${result.totalExpanded} stub(s) with AI${
          result.usedBackupModel ? ' (via backup AI model)' : ''
        }. 3-Way Alignment Score is now ${finalReport.scorePercent}%${
          remainingCritical === 0 ? ' with zero critical blockers.' : ` (${remainingCritical} critical flag(s) remaining).`
        }`;
        setAlignmentNotice({ type: 'success', message: msg });
        setBackupNotice(msg);
      } else if (result.totalExpanded > 0 && result.errors.length > 0) {
        const msg = `Expanded ${result.totalExpanded} stub(s) and saved live (${finalReport.scorePercent}% alignment), but ${result.remainingStubs.length} item(s) still need authoring: ${result.errors[0]}`;
        setAlignmentNotice({ type: 'warning', message: msg });
        setErrorMsg(result.errors[0]);
      } else {
        const errText =
          result.errors[0] ||
          'Stub expansion could not complete right now. Existing lessons and assessments were preserved.';
        setAlignmentNotice({ type: 'error', message: errText });
        setErrorMsg(errText);
      }
    } catch (err: any) {
      const msg = err?.message || 'Unable to expand Stage 5 stubs right now.';
      setAlignmentNotice({ type: 'error', message: msg });
      setErrorMsg(msg);
    } finally {
      setIsExpandingStubs(false);
      setStubProgressText(null);
    }
  };

  const handleAutoLinkAlignment = (createStarterIfEmpty = false, alignTo100 = false) => {
    if (readOnly) return;
    setErrorMsg(null);
    setBackupNotice(null);
    const beforeScore = alignmentReport.scorePercent;
    let capturedFixed: CourseProject = project;
    onUpdateProject(prev => {
      const fixed = autoFixStage4Assessments(prev, {
        createStarterIfEmpty,
        rebalanceWeights: true,
        alignTo100,
      });
      capturedFixed = fixed;
      return fixed;
    });

    const postReport = computeFullAlignmentReport(capturedFixed);
    const postCritical = postReport.flags.filter(f => f.severity === 'critical');
    const blockingLessonStubs = collectProjectExpansionStubs(capturedFixed).filter(
      s => s.targetType === 'lesson'
    );

    if (
      (alignTo100 || createStarterIfEmpty) &&
      postCritical.length > 0 &&
      blockingLessonStubs.length > 0 &&
      !isExpandingStubs
    ) {
      setAlignmentNotice({
        type: 'warning',
        message: `Applied structural alignment repairs (${beforeScore}% -> ${postReport.scorePercent}%). Automatically expanding ${blockingLessonStubs.length} unauthored lesson stub(s) with AI to resolve critical blockers...`,
      });
      void handleExpandStage5Stubs(blockingLessonStubs, capturedFixed);
      return;
    }

    if (postReport.scorePercent === 100 && postReport.flags.length === 0) {
      const msg = `3-Way Alignment repaired (${beforeScore}% -> 100%) with zero critical or advisory flags.`;
      setAlignmentNotice({ type: 'success', message: msg });
      setBackupNotice(msg);
    } else if (postCritical.length === 0) {
      const msg = `3-Way Alignment updated (${beforeScore}% -> ${postReport.scorePercent}%). All critical approval blockers are resolved${
        postReport.flags.length > 0 ? ` (${postReport.flags.length} advisory item(s) remain)` : '.'
      }`;
      setAlignmentNotice({ type: 'success', message: msg });
      setBackupNotice(msg);
    } else {
      setAlignmentNotice({
        type: 'warning',
        message: `Applied automatic alignment repairs (${beforeScore}% -> ${postReport.scorePercent}%). ${postCritical.length} critical flag(s) remain — review details below.`,
      });
    }
  };

  const handleFixSingleFlag = (flag: AlignmentFlag) => {
    if (readOnly) return;
    setErrorMsg(null);
    let captured: CourseProject = project;
    onUpdateProject(prev => {
      const next = fixSingleAlignmentFlag(prev, flag);
      captured = next;
      return next;
    });
    const post = computeFullAlignmentReport(captured);
    setAlignmentNotice({
      type: post.flags.some(f => f.id === flag.id) ? 'warning' : 'success',
      message: post.flags.some(f => f.id === flag.id)
        ? `Updated alignment rules (${post.scorePercent}%). Follow the flag action to resolve remaining stub dependencies.`
        : `Resolved alignment issue. Alignment score is now ${post.scorePercent}%.`,
    });
  };

  const handleRebalanceWeights = () => {
    if (readOnly) return;
    onUpdateProject(prev => {
      const balanced = rebalanceStage4Weights(prev.assessments);
      const nextProject: CourseProject = {
        ...prev,
        assessments: {
          ...balanced,
          approval: { approved: false },
        },
      };
      const report = computeFullAlignmentReport(nextProject);
      nextProject.assessments.alignmentFlags = report.flags;
      nextProject.assessments.alignmentScorePercent = report.scorePercent;
      return nextProject;
    });
  };

  const handleRepairItem = (itemId: string) => {
    if (readOnly) return;
    setErrorMsg(null);
    let repairedTarget: AssessmentItem | null = null;
    const nextItems = assessments.items.map(it => {
      if (it.id !== itemId) return it;
      const repaired = repairSingleAssessmentItemDeterministic(it, allOutcomes);
      repairedTarget = repaired;
      return repaired;
    });
    updateAssessments({ items: nextItems });
    if (repairedTarget) {
      const target = repairedTarget as AssessmentItem;
      if (target.needsAiRepair) {
        setAlignmentNotice({
          type: 'warning',
          message: `${target.repairReason || 'Deterministic repair finished, but this item still needs authentic options, answer key, or rubric.'} Click "AI Repair Item (20B)" on this question without regenerating other questions.`,
        });
      } else {
        setAlignmentNotice({
          type: 'success',
          message: `Repaired "${target.title}" deterministically (0 AI tokens) while preserving all other items.`,
        });
      }
    }
  };

  const handleAiRepairItem = async (item: AssessmentItem, reason?: string) => {
    if (readOnly || itemRepairInFlightRef.current.has(item.id)) return;
    itemRepairInFlightRef.current.add(item.id);
    setRepairingItemId(item.id);
    setErrorMsg(null);
    setBackupNotice(null);
    try {
      const compactPayload = compactAssessmentItemRepairPayload(
        project,
        item,
        reason || item.repairReason
      );
      const { res, data, usedBackupModel } = await apiFetchWithAiBackup<any>(
        '/api/v2/assessments/repair-item',
        {
          ...compactPayload,
          provider: selectedProvider,
          model: selectedModel,
        }
      );
      if (!res.ok || !data.success || !data.item) {
        throw new Error(
          formatAiErrorMessage(
            res,
            data,
            usedBackupModel,
            'Targeted item repair failed. Your existing assessment item was preserved.'
          )
        );
      }
      const repairedItem = data.item as AssessmentItem;
      onUpdateProject(
        prev => {
          const nextProj: CourseProject = {
            ...prev,
            assessments: {
              ...prev.assessments,
              items: prev.assessments.items.map(it =>
                it.id === item.id
                  ? {
                      ...it,
                      ...repairedItem,
                      id: it.id,
                      moduleId: it.moduleId,
                      approvalStatus: it.approvalStatus,
                    }
                  : it
              ),
              approval: { approved: false },
            },
          };
          const report = computeFullAlignmentReport(nextProj);
          nextProj.assessments.alignmentFlags = report.flags;
          nextProj.assessments.alignmentScorePercent = report.scorePercent;
          return nextProj;
        },
        data.deterministicOnly
          ? undefined
          : {
              trigger: 'ai_generation',
              summary: `Targeted AI repair of assessment item "${item.title}"`,
            }
      );

      if (data.deterministicOnly) {
        setAlignmentNotice({
          type: 'success',
          message: `Item "${item.title}" resolved deterministically (0 AI tokens) while preserving all other questions.`,
        });
      } else if (data.verified === false) {
        setAlignmentNotice({
          type: 'warning',
          message: `Updated "${item.title}" with targeted AI repair, but verification still flags: ${(data.verificationIssues || []).join('; ')}. Review inline below.`,
        });
      } else {
        setAlignmentNotice({
          type: 'success',
          message: `Targeted AI repair verified "${item.title}" (${data.modelUsed || '20B'}) while preserving all other questions and approvals.`,
        });
      }
    } catch (err: any) {
      const msg =
        err?.message || 'Targeted item repair failed. Your existing assessment item was preserved.';
      setErrorMsg(msg);
      setAlignmentNotice({ type: 'error', message: msg });
    } finally {
      itemRepairInFlightRef.current.delete(item.id);
      setRepairingItemId(null);
    }
  };

  return (
    <fieldset disabled={readOnly} className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200">
        <div>
          <h2 className="text-xl font-bold text-primary">
            Stage 4: Assessment Design & 3-Way Alignment Engine
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Verify Outcome → Learning Activity → Assessment Evidence traceability and edit every instrument, key, feedback, and rubric inline.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={readOnly || isDesigning || allOutcomes.length === 0}
            onClick={() => handleDesignWithAI(false)}
            className="px-4 py-2 rounded-lg bg-accent hover:bg-accent-dark disabled:opacity-60 text-accent-contrast text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            {isDesigning ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" />
            )}
            <span>
              {assessments.items.length > 0
                ? 'Regenerate Assessments with AI'
                : 'Design Assessments with AI'}
            </span>
          </button>
        </div>
      </div>

      {confirmOverwrite && (
        <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950">
          <div>
            <strong>Confirm Assessment Regeneration:</strong> Regenerating will replace your existing {assessments.items.length} assessment item(s) and rubrics. A version snapshot is created automatically.
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => handleDesignWithAI(true)}
              className="px-3 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-bold cursor-pointer"
            >
              Confirm Regenerate
            </button>
            <button
              type="button"
              onClick={() => setConfirmOverwrite(false)}
              className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 font-semibold cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {hasUpstreamOutcomesChange && (
        <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950">
          <div>
            <strong>Upstream Stage 1 Brief or Stage 3 Outcomes Updated:</strong> Your existing assessments have been preserved. Review outcome mappings below or regenerate assessments to incorporate the latest changes.
          </div>
          {!readOnly && (
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => handleDesignWithAI(false)}
                className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-dark text-primary-contrast font-bold cursor-pointer"
              >
                Regenerate Assessments
              </button>
              <button
                type="button"
                onClick={() =>
                  updateAssessments({
                    upstreamOutcomesSignature: upstreamSigs.outcomesSignature,
                  })
                }
                className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 font-semibold cursor-pointer"
              >
                Keep Current &amp; Mark Synced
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

      {errorMsg && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {allOutcomes.length === 0 && (
        <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 text-amber-700" />
          <span>
            <strong>No Stage 3 Learning Outcomes found:</strong> Return to Stage 3 to generate or add outcomes before using “Design Assessments with AI” or verifying 3-way alignment. You can still add or edit assessment items manually below.
          </span>
        </div>
      )}

      {/* Strategy & Weightings */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-primary">Assessment Strategy &amp; Pass Rules</h3>
          <span
            className={`px-2.5 py-0.5 rounded-lg text-[11px] font-bold border ${
              assessments.thresholdsConfirmed
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-amber-50 border-amber-200 text-amber-800'
            }`}
          >
            {assessments.thresholdsConfirmed
              ? 'Human-Confirmed Pass Mark & Weighting'
              : 'AI-Proposed (Requires Client / SME Confirmation)'}
          </span>
        </div>
        <textarea
          rows={2}
          value={assessments.strategySummary}
          onChange={e => updateAssessments({ strategySummary: e.target.value })}
          placeholder="Describe balance between knowledge checks, practical tasks, formative coaching, and summative evaluation..."
          className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-accent"
        />
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Pass Requirement (%)
            </label>
            <input
              type="number"
              min={1}
              max={100}
              value={assessments.passRequirementPercent}
              onChange={e => {
                const raw = Number(e.target.value);
                const clamped = Number.isFinite(raw) ? Math.max(1, Math.min(100, Math.round(raw))) : 70;
                updateAssessments({
                  passRequirementPercent: clamped,
                  thresholdsConfirmed: false,
                });
              }}
              className="w-full px-3 py-1.5 text-sm font-mono border border-slate-200 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Knowledge Assessment Weight (%)
            </label>
            <input
              type="number"
              min={0}
              max={100}
              value={assessments.knowledgeWeightPercent}
              onChange={e => {
                const raw = Number(e.target.value);
                const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : 0;
                updateAssessments({
                  knowledgeWeightPercent: clamped,
                  thresholdsConfirmed: false,
                });
              }}
              className="w-full px-3 py-1.5 text-sm font-mono border border-slate-200 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Practical Competence Weight (%)
            </label>
            <input
              type="number"
              min={0}
              max={100}
              value={assessments.practicalWeightPercent}
              onChange={e => {
                const raw = Number(e.target.value);
                const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : 0;
                updateAssessments({
                  practicalWeightPercent: clamped,
                  thresholdsConfirmed: false,
                });
              }}
              className="w-full px-3 py-1.5 text-sm font-mono border border-slate-200 rounded-lg"
            />
          </div>
        </div>
        <label className="flex items-start gap-2 p-2.5 rounded-lg bg-surface border border-slate-200 text-xs text-slate-700 cursor-pointer">
          <input
            type="checkbox"
            checked={Boolean(assessments.thresholdsConfirmed)}
            onChange={e =>
              updateAssessments({ thresholdsConfirmed: e.target.checked })
            }
            className="mt-0.5"
          />
          <span>
            <strong>Client / Academic Lead Confirmation:</strong> Confirm that the declared Knowledge/Practical assessment weighting ({assessments.knowledgeWeightPercent}% / {assessments.practicalWeightPercent}%) and Final Pass Mark ({assessments.passRequirementPercent}%) have been reviewed and approved for this organisation.
          </span>
        </label>
        {(() => {
          const actualK = assessments.items
            .filter(it => it.assessmentDomain === 'knowledge')
            .reduce((s, it) => s + (Number(it.weightingPercent) || 0), 0);
          const actualP = assessments.items
            .filter(it => it.assessmentDomain === 'practical')
            .reduce((s, it) => s + (Number(it.weightingPercent) || 0), 0);
          const totalItemsW = actualK + actualP;
          const domainSumOk =
            assessments.knowledgeWeightPercent + assessments.practicalWeightPercent === 100;
          const itemsOk =
            assessments.items.length === 0 ||
            (totalItemsW === 100 &&
              actualK === assessments.knowledgeWeightPercent &&
              actualP === assessments.practicalWeightPercent);
          return (
            <div
              className={`px-3 py-2 rounded-lg border text-xs flex flex-wrap items-center justify-between gap-2 ${
                domainSumOk && itemsOk
                  ? 'bg-emerald-50/70 border-emerald-200 text-emerald-800'
                  : 'bg-red-50 border-red-200 text-red-800'
              }`}
            >
              <span>
                <strong>Weighting Reconciliation:</strong> Declared {assessments.knowledgeWeightPercent}% Knowledge + {assessments.practicalWeightPercent}% Practical · Actual Items: {actualK}% Knowledge + {actualP}% Practical = {totalItemsW}%
              </span>
              <div className="flex items-center gap-2">
                <span className="font-bold">
                  {domainSumOk && itemsOk ? 'Balanced (100%)' : 'Mismatch — Must Equal 100% & Match Splits'}
                </span>
                {(!domainSumOk || !itemsOk) && !readOnly && (
                  <button
                    type="button"
                    onClick={handleRebalanceWeights}
                    className="px-2.5 py-1 rounded bg-primary hover:bg-primary-dark text-primary-contrast text-[11px] font-bold cursor-pointer"
                  >
                    Rebalance Weights to 100%
                  </button>
                )}
              </div>
            </div>
          );
        })()}

        {assessments.items.length > 0 && (
          <div className="p-3 rounded-lg bg-surface border border-slate-200 space-y-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-bold text-primary">Assessment Strategy Contract Status</span>
              <span
                className={`px-2 py-0.5 rounded font-bold text-[11px] ${
                  strategyContract.passed
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'bg-amber-50 text-amber-800 border border-amber-200'
                }`}
              >
                {strategyContract.passed
                  ? 'All Strategy Contract Checks Passed'
                  : `${strategyContract.violations.length} Contract Gap(s) Detected`}
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-[11px]">
              {[
                { label: 'Scenario MCQs (≥10)', ok: strategyContract.scenarioMcqCount >= 10 },
                { label: 'Practical Tasks (≥2)', ok: strategyContract.practicalTaskCount >= 2 },
                {
                  label: '4-Criterion Rubrics',
                  ok: !strategyContract.violations.some(i => i.toLowerCase().includes('rubric')),
                },
                { label: 'Capstone Synthesis', ok: strategyContract.hasCapstoneSynthesis },
                {
                  label: '100% Weight Math',
                  ok:
                    assessments.knowledgeWeightPercent + assessments.practicalWeightPercent === 100 &&
                    !strategyContract.violations.some(i => i.toLowerCase().includes('weighting')),
                },
              ].map(chk => (
                <div
                  key={chk.label}
                  className={`px-2.5 py-1.5 rounded border font-semibold flex items-center gap-1.5 ${
                    chk.ok
                      ? 'bg-emerald-50/70 border-emerald-200 text-emerald-800'
                      : 'bg-amber-50/70 border-amber-200 text-amber-900'
                  }`}
                >
                  <CheckCircle2 className={`w-3.5 h-3.5 shrink-0 ${chk.ok ? 'text-emerald-600' : 'text-amber-500'}`} />
                  <span className="truncate">{chk.label}</span>
                </div>
              ))}
            </div>
            {!strategyContract.passed && (
              <ul className="list-disc pl-4 text-[11px] text-amber-900 space-y-0.5">
                {strategyContract.violations.map((issue, idx) => (
                  <li key={idx}>{issue}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {/* 3-Way Alignment Score & Constructive Alignment Matrix */}
      <section className="bg-white border border-slate-200 border-t-[3px] border-t-accent rounded-xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
          <div>
            <h3 className="text-sm font-bold text-primary">
              3-Way Constructive Alignment Matrix & Score
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">{alignmentReport.explanation}</p>
            <p className="text-[11px] text-slate-400 mt-0.5">{alignmentReport.disclaimer}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div
              className={`px-3.5 py-2 rounded-lg border text-right ${
                alignmentReport.scorePercent >= 85 && criticalFlags.length === 0
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : criticalFlags.length > 0
                  ? 'bg-red-50 border-red-200 text-red-800'
                  : 'bg-amber-50 border-amber-200 text-amber-800'
              }`}
            >
              <div className="text-[10px] font-bold uppercase tracking-wider">Alignment Score</div>
              <div className="text-lg font-mono font-bold tabular-nums">
                {alignmentReport.scorePercent}%
              </div>
            </div>
            <div className="px-3 py-2 rounded-lg border border-slate-200 bg-surface text-right">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                Course Readiness
              </div>
              <div className="text-sm font-mono font-bold text-primary tabular-nums">
                {readinessSummary.overallPercent}%{' '}
                <span className="text-[10px] font-sans font-semibold text-slate-500">
                  ({readinessSummary.blockers.length}B / {readinessSummary.warnings.length}W /{' '}
                  {readinessSummary.advisories.length}A)
                </span>
              </div>
            </div>
            {!readOnly && (alignmentReport.scorePercent < 100 || liveFlags.length > 0 || weightMismatch) && (
              <button
                type="button"
                disabled={isExpandingStubs}
                onClick={() => handleAutoLinkAlignment(true, true)}
                className="px-3 py-2 text-xs font-bold bg-primary hover:bg-primary-dark disabled:opacity-60 text-primary-contrast border-b-2 border-accent rounded-lg flex items-center gap-1.5 cursor-pointer"
              >
                {isExpandingStubs && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{isExpandingStubs ? (stubProgressText || 'Auto-Aligning...') : 'Auto-Align Course to 100%'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowLessonLinker(v => !v)}
              className="px-3 py-2 text-xs font-bold border border-slate-200 hover:border-accent text-primary rounded-lg cursor-pointer"
            >
              {showLessonLinker ? 'Hide Lesson Links' : 'Edit Lesson-to-Outcome Links'}
            </button>
          </div>
        </div>

        {/* Optional Lesson-to-Outcome Linker Panel */}
        {showLessonLinker && (
          <div className="p-4 bg-surface border border-slate-200 rounded-lg space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-bold text-primary">
                Map Planned Lessons / Learning Activities to Outcomes
              </div>
              {!readOnly && (
                <button
                  type="button"
                  onClick={() => handleAutoLinkAlignment(false)}
                  className="px-2.5 py-1 rounded bg-primary hover:bg-primary-dark text-primary-contrast text-[11px] font-bold cursor-pointer"
                >
                  Auto-Map Unlinked Lessons
                </button>
              )}
            </div>
            <div className="space-y-2.5">
              {project.curriculum.modules.map(mod =>
                mod.lessons.length === 0 ? (
                  <div
                    key={mod.id}
                    className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 flex items-center justify-between gap-2"
                  >
                    <span>
                      <strong>M{mod.order}: {mod.title}</strong> has 0 planned lessons — outcomes in this module cannot be marked taught until a lesson exists.
                    </span>
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() => handleAutoLinkAlignment(false)}
                        className="px-2.5 py-1 rounded bg-primary text-primary-contrast text-[11px] font-bold shrink-0 cursor-pointer"
                      >
                        Add Core Lesson &amp; Link
                      </button>
                    )}
                  </div>
                ) : (
                  mod.lessons.map(les => {
                    const matchedGen = (project.content?.modules || [])
                      .find(cm => cm.moduleId === mod.id)
                      ?.lessons.find(gl => gl.lessonPlanId === les.id);
                    const rawIds =
                      matchedGen?.outcomeIds !== undefined
                        ? matchedGen.outcomeIds
                        : les.outcomeIds;
                    const activeIds =
                      rawIds !== undefined
                        ? rawIds.filter(id => validOutcomeIdSet.has(id))
                        : (project.outcomes?.moduleOutcomes || [])
                            .filter(mo => mo.moduleId === mod.id)
                            .map(mo => mo.id);
                    return (
                      <div
                        key={les.id}
                        className="p-2.5 bg-white border border-slate-200 rounded-lg space-y-1.5"
                      >
                        <div className="text-xs font-bold text-slate-800">
                          M{mod.order}: {les.title}
                          {activeIds.length === 0 && (
                            <span className="ml-2 text-amber-700 font-semibold">
                              (Unmapped / Orphan lesson)
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {allOutcomes.map(out => (
                            <label
                              key={out.id}
                              className="inline-flex items-center gap-1 text-[11px] text-slate-700 cursor-pointer"
                            >
                              <input
                                type="checkbox"
                                checked={activeIds.includes(out.id)}
                                onChange={() =>
                                  toggleLessonOutcomeLink(mod.id, les.id, out.id)
                                }
                              />
                              <span className="font-mono">{out.code}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    );
                  })
                )
              )}
            </div>
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2 pr-3 font-bold">Learning Outcome</th>
                <th className="py-2 px-3 font-bold">Bloom</th>
                <th className="py-2 px-3 font-bold">Learning Activity / Lesson</th>
                <th className="py-2 px-3 font-bold">Assessment Evidence</th>
                <th className="py-2 pl-3 font-bold">Alignment Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {alignmentReport.rows.map(row => (
                <tr key={row.outcomeId}>
                  <td className="py-2.5 pr-3 font-medium text-slate-800">
                    <span className="font-mono font-bold text-primary">
                      {row.outcomeCode}
                    </span>{' '}
                    — {row.outcomeStatement}
                  </td>
                  <td className="py-2.5 px-3 text-slate-600">{row.bloomLevel}</td>
                  <td className="py-2.5 px-3 text-slate-700">
                    {row.learningActivities.length > 0 ? (
                      row.learningActivities.map(a => a.title).join(', ')
                    ) : (
                      <span className="font-bold text-red-700">No teaching activity</span>
                    )}
                  </td>
                  <td className="py-2.5 px-3 text-slate-700">
                    {row.assessmentEvidence.length > 0 ? (
                      row.assessmentEvidence
                        .map(m => `${m.title} (${m.domain})`)
                        .join(', ')
                    ) : (
                      <span className="font-bold text-red-700">None</span>
                    )}
                  </td>
                  <td className="py-2.5 pl-3">
                    {row.status === 'aligned' ? (
                      <span className="font-bold text-emerald-700">Aligned</span>
                    ) : row.status === 'critical' ? (
                      <span className="font-bold text-red-700">{row.gapReason}</span>
                    ) : (
                      <span className="font-bold text-amber-700">{row.gapReason}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {alignmentNotice && (
          <div
            className={`p-3 rounded-lg border text-xs flex items-center gap-2 ${
              alignmentNotice.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : alignmentNotice.type === 'error'
                ? 'bg-red-50 border-red-200 text-red-800'
                : 'bg-amber-50 border-amber-300 text-amber-950'
            }`}
          >
            {isExpandingStubs ? (
              <Loader2 className="w-4 h-4 shrink-0 animate-spin" />
            ) : alignmentNotice.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            )}
            <span>{alignmentNotice.message}</span>
          </div>
        )}

        {(liveFlags.length > 0 || weightMismatch || stage5Stubs.length > 0) && (
          <div className="space-y-2 pt-2">
            {(criticalFlags.length > 0 || weightMismatch || liveFlags.length > 0) && !readOnly && (
              <div
                className={`flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg border text-xs ${
                  criticalFlags.length > 0 || weightMismatch
                    ? 'bg-red-50 border-red-200 text-red-900'
                    : 'bg-amber-50 border-amber-200 text-amber-900'
                }`}
              >
                <span>
                  {criticalFlags.length > 0 ? (
                    <>
                      <strong>{criticalFlags.length} critical alignment / integrity issue(s)</strong> block Stage 4 approval. Click <strong>Auto-Fix Critical Issues</strong> to repair stale links, expand blocking stubs, fix MCQ keys, synthetic coverage markers, and weightings.
                    </>
                  ) : weightMismatch ? (
                    <>
                      <strong>Weighting mismatch detected:</strong> Rebalance item weights so Knowledge + Practical splits equal 100%.
                    </>
                  ) : (
                    <>
                      <strong>{liveFlags.length} alignment advisory warning(s)</strong> can be resolved automatically to bring 3-way alignment to 100%.
                    </>
                  )}
                </span>
                <button
                  type="button"
                  disabled={isExpandingStubs}
                  onClick={() => handleAutoLinkAlignment(true, true)}
                  className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-dark disabled:opacity-60 text-primary-contrast border-b-2 border-accent text-[11px] font-bold shrink-0 flex items-center gap-1.5 cursor-pointer"
                >
                  {isExpandingStubs && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>
                    {isExpandingStubs
                      ? stubProgressText || 'Repairing...'
                      : criticalFlags.length > 0
                      ? 'Auto-Fix Critical Issues'
                      : 'Auto-Align to 100%'}
                  </span>
                </button>
              </div>
            )}

            {stage5Stubs.length > 0 && !readOnly && (
              <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg bg-amber-50 border border-amber-300 text-xs text-amber-950">
                <span>
                  <strong>{stage5Stubs.length} imported Stage 5 stub item(s)</strong> require AI authoring before they can satisfy outcome coverage. Expand them with AI in safe batches without losing curriculum fidelity.
                </span>
                <button
                  type="button"
                  disabled={isExpandingStubs}
                  onClick={() => void handleExpandStage5Stubs()}
                  className="px-3 py-1.5 rounded-lg bg-accent hover:bg-accent-dark disabled:opacity-60 text-accent-contrast text-[11px] font-bold shrink-0 flex items-center gap-1.5 cursor-pointer"
                >
                  {isExpandingStubs ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {isExpandingStubs
                      ? stubProgressText || 'Expanding Stubs...'
                      : `Expand ${stage5Stubs.length} Stage 5 Stub(s) with AI`}
                  </span>
                </button>
              </div>
            )}

            {liveFlags.map(flag => {
              const isStubFlag =
                flag.id.startsWith('flag-unauthored-lesson-') ||
                flag.id.startsWith('flag-stub-untaught-') ||
                (flag.category === 'untaught_outcome' && stage5Stubs.length > 0);
              const tier =
                flag.tier || (flag.severity === 'critical' ? 'critical' : 'warning');
              const repairStrategy =
                flag.repairStrategy || (isStubFlag ? 'ai_item_repair' : 'deterministic');
              const targetItem = flag.targetId
                ? assessments.items.find(it => it.id === flag.targetId)
                : undefined;
              const isRepairingThis = Boolean(targetItem && repairingItemId === targetItem.id);
              return (
                <div
                  key={flag.id}
                  className={`px-3 py-2 rounded-lg text-xs border flex flex-wrap items-center justify-between gap-2 ${
                    tier === 'critical'
                      ? 'bg-red-50 border-red-200 text-red-900'
                      : tier === 'warning'
                      ? 'bg-amber-50 border-amber-200 text-amber-900'
                      : 'bg-slate-50 border-slate-200 text-slate-700'
                  }`}
                >
                  <div className="space-y-0.5 flex-1 min-w-[220px]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                          tier === 'critical'
                            ? 'bg-red-200 text-red-950'
                            : tier === 'warning'
                            ? 'bg-amber-200 text-amber-950'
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
                        {repairStrategy === 'deterministic'
                          ? 'Quick Fix · 0 Tokens'
                          : repairStrategy === 'ai_item_repair'
                          ? 'Targeted AI (20B)'
                          : 'Human Review'}
                      </span>
                    </div>
                    <div>{flag.message}</div>
                  </div>
                  {!readOnly && (
                    isStubFlag && stage5Stubs.length > 0 ? (
                      <button
                        type="button"
                        disabled={isExpandingStubs}
                        onClick={() => void handleExpandStage5Stubs()}
                        className="px-2.5 py-1 rounded bg-accent hover:bg-accent-dark disabled:opacity-60 text-accent-contrast text-[11px] font-bold shrink-0 cursor-pointer"
                      >
                        {isExpandingStubs ? 'Expanding...' : 'Expand Stubs with AI'}
                      </button>
                    ) : targetItem && repairStrategy === 'ai_item_repair' ? (
                      <button
                        type="button"
                        disabled={isRepairingThis}
                        onClick={() => void handleAiRepairItem(targetItem, flag.message)}
                        className="px-2.5 py-1 rounded bg-accent hover:bg-accent-dark disabled:opacity-60 text-accent-contrast text-[11px] font-bold shrink-0 flex items-center gap-1 cursor-pointer"
                      >
                        {isRepairingThis ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Sparkles className="w-3 h-3" />
                        )}
                        <span>{isRepairingThis ? 'Repairing...' : 'AI Repair Item (20B)'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleFixSingleFlag(flag)}
                        className="px-2.5 py-1 rounded bg-white hover:bg-slate-50 border border-current text-[11px] font-bold shrink-0 cursor-pointer"
                      >
                        Fix Issue (0 Tokens)
                      </button>
                    )
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Assessment Items List with Complete Inline Editors */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-primary">
            Assessment Instruments ({assessments.items.length})
          </h3>
          <button
            type="button"
            onClick={addAssessmentItem}
            className="px-3 py-1.5 text-xs font-bold bg-accent-tint hover:bg-accent-soft border border-accent-border text-primary rounded-lg flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 text-accent-ink" />
            <span>Add Assessment Item</span>
          </button>
        </div>

        {assessments.items.length === 0 && (
          <div className="p-5 bg-surface border border-dashed border-slate-300 rounded-xl text-center space-y-3">
            <p className="text-xs text-slate-600">
              No assessment instruments exist yet. Generate a complete assessment suite with AI, scaffold balanced starter assessments, or add an assessment item manually.
            </p>
            {!readOnly && (
              <div className="flex flex-wrap items-center justify-center gap-2">
                {allOutcomes.length > 0 && (
                  <button
                    type="button"
                    onClick={() => handleAutoLinkAlignment(true)}
                    className="px-3.5 py-2 rounded-lg bg-primary hover:bg-primary-dark text-primary-contrast border-b-2 border-accent text-xs font-bold cursor-pointer"
                  >
                    Create Balanced Starter Assessments
                  </button>
                )}
                <button
                  type="button"
                  onClick={addAssessmentItem}
                  className="px-3.5 py-2 rounded-lg bg-white border border-slate-300 hover:border-accent text-primary text-xs font-bold cursor-pointer"
                >
                  + Add Blank Assessment Item
                </button>
              </div>
            )}
          </div>
        )}

        <div className="space-y-4">
          {assessments.items.map(item => {
            const isExpanded = expandedItems[item.id] ?? true;
            const rubricTotal = (item.rubric || []).reduce(
              (sum, r) => sum + (Number(r.weightPercent) || 0),
              0
            );
            const showOptionsEditor = item.type === 'mcq' || item.type === 'multi_response';
            const showMatchingEditor = item.type === 'matching';
            const showSequenceEditor = item.type === 'sequencing';
            const itemCriticalFlags = criticalFlags.filter(f => f.targetId === item.id);
            const staleOutcomeIds = (Array.isArray(item.outcomeIds) ? item.outcomeIds : []).filter(
              id => !validOutcomeIdSet.has(id)
            );

            return (
              <div
                key={item.id}
                className={`border rounded-lg p-4 space-y-3 border-t-[3px] ${
                  itemCriticalFlags.length > 0
                    ? 'border-red-300 border-t-red-600 bg-red-50/20'
                    : 'border-slate-200 border-t-accent/70'
                }`}
              >
                {(itemCriticalFlags.length > 0 || item.needsAiRepair) && (
                  <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-800 flex flex-wrap items-center justify-between gap-2">
                    <span>
                      <strong>
                        {itemCriticalFlags.length > 0 ? 'Critical Item Issue:' : 'Needs Authoring / Repair:'}
                      </strong>{' '}
                      {itemCriticalFlags.length > 0
                        ? itemCriticalFlags.map(f => f.message).join(' ')
                        : item.repairReason || 'Incomplete answer options, key, or rubric criteria.'}
                    </span>
                    {!readOnly && (
                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleRepairItem(item.id)}
                          className="px-2.5 py-1 rounded bg-white hover:bg-slate-50 border border-red-300 text-red-900 text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                        >
                          <Wrench className="w-3 h-3" />
                          <span>Quick Fix (0 Tokens)</span>
                        </button>
                        <button
                          type="button"
                          disabled={repairingItemId === item.id}
                          onClick={() =>
                            void handleAiRepairItem(
                              item,
                              itemCriticalFlags.map(f => f.message).join(' ') || item.repairReason
                            )
                          }
                          className="px-2.5 py-1 rounded bg-primary hover:bg-primary-dark disabled:opacity-60 text-primary-contrast text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                        >
                          {repairingItemId === item.id ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Sparkles className="w-3 h-3 text-accent" />
                          )}
                          <span>
                            {repairingItemId === item.id ? 'Repairing...' : 'AI Repair Item (20B)'}
                          </span>
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      updateItem(item.id, {
                        approvalStatus: item.approvalStatus === 'approved' ? 'pending' : 'approved',
                      })
                    }
                    title={
                      item.approvalStatus === 'approved'
                        ? 'Approved (preserved during targeted repairs). Click to unlock.'
                        : 'Mark item as approved so its ID and wording are preserved.'
                    }
                    className={`px-2 py-1.5 rounded text-[11px] font-bold border flex items-center gap-1 cursor-pointer ${
                      item.approvalStatus === 'approved'
                        ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                        : 'bg-surface border-slate-200 text-slate-600 hover:border-primary'
                    }`}
                  >
                    {item.approvalStatus === 'approved' ? (
                      <Lock className="w-3 h-3" />
                    ) : (
                      <Unlock className="w-3 h-3" />
                    )}
                    <span>{item.approvalStatus === 'approved' ? 'Approved' : 'Draft'}</span>
                  </button>
                  <input
                    type="text"
                    value={item.title}
                    onChange={e => updateItem(item.id, { title: e.target.value })}
                    className="flex-1 min-w-[200px] px-2.5 py-1.5 text-sm font-bold text-primary border border-slate-200 rounded focus:outline-none focus:border-accent"
                  />
                  <select
                    value={item.type}
                    onChange={e => {
                      const nextType = e.target.value as AssessmentItemType;
                      if (nextType === 'mcq' || nextType === 'multi_response') {
                        const repaired = repairChoiceOptionsAndKey({
                          ...item,
                          type: nextType,
                        });
                        updateItem(item.id, {
                          type: nextType,
                          options: repaired.options,
                          correctIndices: repaired.correctIndices,
                        });
                      } else {
                        updateItem(item.id, { type: nextType });
                      }
                    }}
                    className="px-2 py-1.5 text-xs border border-slate-200 rounded bg-white"
                  >
                    {ITEM_TYPES.map(t => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                  <select
                    value={item.assessmentDomain}
                    onChange={e =>
                      updateItem(item.id, { assessmentDomain: e.target.value as any })
                    }
                    className="px-2 py-1.5 text-xs border border-slate-200 rounded bg-surface"
                  >
                    <option value="knowledge">Knowledge</option>
                    <option value="practical">Practical Competence</option>
                  </select>
                  <select
                    value={item.classification}
                    onChange={e =>
                      updateItem(item.id, { classification: e.target.value as any })
                    }
                    className="px-2 py-1.5 text-xs border border-slate-200 rounded bg-surface"
                  >
                    <option value="formative">Formative</option>
                    <option value="summative">Summative</option>
                  </select>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={item.weightingPercent}
                    onChange={e => {
                      const raw = Number(e.target.value);
                      const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : 0;
                      updateItem(item.id, { weightingPercent: clamped });
                    }}
                    className="w-16 px-2 py-1.5 text-xs font-mono border border-slate-200 rounded"
                    title="Weight %"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedItems(prev => ({ ...prev, [item.id]: !isExpanded }))
                    }
                    className="p-1.5 text-slate-500 hover:text-primary cursor-pointer"
                    title={isExpanded ? 'Collapse Details' : 'Expand Details'}
                  >
                    {isExpanded ? (
                      <ChevronUp className="w-4 h-4" />
                    ) : (
                      <ChevronDown className="w-4 h-4" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      updateAssessments({
                        items: assessments.items.filter(x => x.id !== item.id),
                      })
                    }
                    className="p-1.5 text-slate-400 hover:text-red-600 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Outcome Links */}
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] font-bold text-slate-600">Mapped Outcomes:</span>
                    {staleOutcomeIds.length > 0 && !readOnly && (
                      <button
                        type="button"
                        onClick={() => handleRepairItem(item.id)}
                        className="px-2 py-0.5 rounded bg-red-100 hover:bg-red-200 text-red-800 text-[10px] font-bold cursor-pointer"
                      >
                        Remove {staleOutcomeIds.length} stale outcome link(s)
                      </button>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {allOutcomes.map(out => {
                      const checked = Array.isArray(item.outcomeIds) && item.outcomeIds.includes(out.id);
                      return (
                        <label
                          key={out.id}
                          className="inline-flex items-center gap-1 text-xs text-slate-700 cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleOutcomeLink(item, out.id)}
                          />
                          <span className="font-mono">{out.code}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                {isExpanded && (
                  <div className="space-y-3 pt-2 border-t border-slate-100">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 mb-1">
                          Assessment Objective
                        </label>
                        <input
                          type="text"
                          value={item.objective || ''}
                          onChange={e => updateItem(item.id, { objective: e.target.value })}
                          placeholder="What competence or concept this verifies..."
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 mb-1">
                          Learner Instructions
                        </label>
                        <input
                          type="text"
                          value={item.instructions || ''}
                          onChange={e => updateItem(item.id, { instructions: e.target.value })}
                          placeholder="Clear instructions for candidate..."
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Prompt / Question / Task
                      </label>
                      <textarea
                        rows={3}
                        value={item.promptOrQuestion}
                        onChange={e => updateItem(item.id, { promptOrQuestion: e.target.value })}
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                      />
                    </div>

                    {/* MCQ / Multiple Response Options & Key Editor */}
                    {showOptionsEditor && (
                      <div className="p-3 bg-surface border border-slate-200 rounded-lg space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-bold text-primary">
                            Answer Options & Correct Answer Key ({item.type === 'mcq' ? 'Single Correct' : 'Multi-Select'})
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              updateItem(item.id, {
                                options: [...(item.options || []), ''],
                              })
                            }
                            className="text-[11px] font-bold text-accent-ink hover:underline cursor-pointer"
                          >
                            + Add Option
                          </button>
                        </div>
                        {(item.options || []).map((opt, oIdx) => {
                          const isCorrect = (item.correctIndices || []).includes(oIdx);
                          return (
                            <div key={oIdx} className="flex items-center gap-2">
                              <input
                                type={item.type === 'mcq' ? 'radio' : 'checkbox'}
                                name={`key-${item.id}`}
                                checked={isCorrect}
                                onChange={() => {
                                  if (item.type === 'mcq') {
                                    updateItem(item.id, { correctIndices: [oIdx] });
                                  } else {
                                    const optCount = (item.options || []).length;
                                    const current = (item.correctIndices || []).filter(
                                      i => Number.isInteger(i) && i >= 0 && i < optCount
                                    );
                                    updateItem(item.id, {
                                      correctIndices: isCorrect
                                        ? current.filter(i => i !== oIdx)
                                        : Array.from(new Set([...current, oIdx])).sort((a, b) => a - b),
                                    });
                                  }
                                }}
                                title="Mark as correct option"
                              />
                              <span className="text-xs font-mono font-bold w-5">
                                {String.fromCharCode(65 + oIdx)})
                              </span>
                              <input
                                type="text"
                                value={opt}
                                onChange={e => {
                                  const next = [...(item.options || [])];
                                  next[oIdx] = e.target.value;
                                  updateItem(item.id, { options: next });
                                }}
                                className="flex-1 px-2 py-1 text-xs bg-white border border-slate-200 rounded"
                              />
                              <button
                                type="button"
                                onClick={() => {
                                  const nextOpts = (item.options || []).filter((_, i) => i !== oIdx);
                                  const nextKeys = (item.correctIndices || [])
                                    .filter(k => Number.isInteger(k) && k !== oIdx)
                                    .map(k => (k > oIdx ? k - 1 : k))
                                    .filter(k => k >= 0 && k < nextOpts.length);
                                  updateItem(item.id, {
                                    options: nextOpts,
                                    correctIndices: nextKeys,
                                  });
                                }}
                                className="text-slate-400 hover:text-red-600 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Matching Pairs Editor */}
                    {showMatchingEditor && (
                      <div className="p-3 bg-surface border border-slate-200 rounded-lg space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-bold text-primary">Matching Pairs</span>
                          <button
                            type="button"
                            onClick={() =>
                              updateItem(item.id, {
                                matchingPairs: [
                                  ...(item.matchingPairs || []),
                                  { prompt: '', match: '' },
                                ],
                              })
                            }
                            className="text-[11px] font-bold text-accent-ink hover:underline cursor-pointer"
                          >
                            + Add Pair
                          </button>
                        </div>
                        {(item.matchingPairs || []).map((pair, pIdx) => (
                          <div key={pIdx} className="grid grid-cols-[1fr_1fr_auto] gap-2 items-center">
                            <input
                              type="text"
                              value={pair.prompt}
                              onChange={e => {
                                const next = (item.matchingPairs || []).map((p, i) =>
                                  i === pIdx ? { ...p, prompt: e.target.value } : p
                                );
                                updateItem(item.id, { matchingPairs: next });
                              }}
                              placeholder="Prompt / Term"
                              className="px-2 py-1 text-xs bg-white border border-slate-200 rounded"
                            />
                            <input
                              type="text"
                              value={pair.match}
                              onChange={e => {
                                const next = (item.matchingPairs || []).map((p, i) =>
                                  i === pIdx ? { ...p, match: e.target.value } : p
                                );
                                updateItem(item.id, { matchingPairs: next });
                              }}
                              placeholder="Correct Match"
                              className="px-2 py-1 text-xs bg-white border border-slate-200 rounded"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                updateItem(item.id, {
                                  matchingPairs: (item.matchingPairs || []).filter(
                                    (_, i) => i !== pIdx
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
                    )}

                    {/* Sequencing Steps Editor */}
                    {showSequenceEditor && (
                      <div className="p-3 bg-surface border border-slate-200 rounded-lg space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-bold text-primary">
                            Correct Sequence Order
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              updateItem(item.id, {
                                sequenceSteps: [
                                  ...(item.sequenceSteps || []),
                                  `Step ${(item.sequenceSteps?.length || 0) + 1}`,
                                ],
                              })
                            }
                            className="text-[11px] font-bold text-accent-ink hover:underline cursor-pointer"
                          >
                            + Add Step
                          </button>
                        </div>
                        {(item.sequenceSteps || []).map((step, sIdx) => (
                          <div key={sIdx} className="flex items-center gap-2">
                            <span className="text-xs font-mono font-bold w-6">{sIdx + 1}.</span>
                            <input
                              type="text"
                              value={step}
                              onChange={e => {
                                const next = [...(item.sequenceSteps || [])];
                                next[sIdx] = e.target.value;
                                updateItem(item.id, { sequenceSteps: next });
                              }}
                              className="flex-1 px-2 py-1 text-xs bg-white border border-slate-200 rounded"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                updateItem(item.id, {
                                  sequenceSteps: (item.sequenceSteps || []).filter(
                                    (_, i) => i !== sIdx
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
                    )}

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 mb-1">
                          Model Answer
                        </label>
                        <textarea
                          rows={2}
                          value={item.modelAnswer}
                          onChange={e => updateItem(item.id, { modelAnswer: e.target.value })}
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 mb-1">
                          Assessor Marking Guide
                        </label>
                        <textarea
                          rows={2}
                          value={item.markingGuide || ''}
                          onChange={e => updateItem(item.id, { markingGuide: e.target.value })}
                          placeholder="Scoring rules, evidence requirements, and critical safety/accuracy checks..."
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 mb-1">
                          Feedback (Correct Response)
                        </label>
                        <input
                          type="text"
                          value={item.feedbackCorrect || ''}
                          onChange={e => updateItem(item.id, { feedbackCorrect: e.target.value })}
                          placeholder="Confirmation & reinforcement feedback..."
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 mb-1">
                          Feedback (Incorrect Response)
                        </label>
                        <input
                          type="text"
                          value={item.feedbackIncorrect || ''}
                          onChange={e => updateItem(item.id, { feedbackIncorrect: e.target.value })}
                          placeholder="Diagnostic remediation guidance..."
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                        />
                      </div>
                    </div>

                    {/* Inline Rubric Criteria Editor */}
                    <div className="p-3 bg-surface border border-slate-200 rounded-lg space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-bold text-primary">
                          Evaluation Rubric ({(item.rubric || []).length} criteria · Total Weight:{' '}
                          <span className={(item.rubric || []).length > 0 && rubricTotal !== 100 ? 'text-red-700' : ''}>
                            {rubricTotal}%
                          </span>
                          )
                        </span>
                        <div className="flex items-center gap-3">
                          {(item.rubric || []).length > 0 && rubricTotal !== 100 && !readOnly && (
                            <button
                              type="button"
                              onClick={() =>
                                updateItem(item.id, {
                                  rubric: rebalanceRubricWeights(item.rubric),
                                })
                              }
                              className="text-[11px] font-bold text-primary hover:underline cursor-pointer"
                            >
                              Balance Rubric to 100%
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              updateItem(item.id, {
                                rubric: [
                                  ...(item.rubric || []),
                                  {
                                    criterion: 'New Criterion',
                                    weightPercent: 25,
                                    competentStandard: '',
                                    notYetCompetentIndicator: '',
                                  },
                                ],
                              })
                            }
                            className="text-[11px] font-bold text-accent-ink hover:underline cursor-pointer"
                          >
                            + Add Rubric Criterion
                          </button>
                        </div>
                      </div>

                      {(item.rubric || []).map((row, rIdx) => (
                        <div
                          key={rIdx}
                          className="p-2.5 bg-white border border-slate-200 rounded space-y-2"
                        >
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              value={row.criterion}
                              onChange={e => {
                                const next = (item.rubric || []).map((r, i) =>
                                  i === rIdx ? { ...r, criterion: e.target.value } : r
                                );
                                updateItem(item.id, { rubric: next });
                              }}
                              placeholder="Criterion name"
                              className="flex-1 px-2 py-1 text-xs font-semibold border border-slate-200 rounded"
                            />
                            <input
                              type="number"
                              value={row.weightPercent}
                              onChange={e => {
                                const next = (item.rubric || []).map((r, i) =>
                                  i === rIdx
                                    ? { ...r, weightPercent: Number(e.target.value) || 0 }
                                    : r
                                );
                                updateItem(item.id, { rubric: next });
                              }}
                              className="w-16 px-2 py-1 text-xs font-mono border border-slate-200 rounded"
                              title="Criterion Weight %"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                updateItem(item.id, {
                                  rubric: (item.rubric || []).filter((_, i) => i !== rIdx),
                                })
                              }
                              className="text-slate-400 hover:text-red-600 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <input
                              type="text"
                              value={row.competentStandard}
                              onChange={e => {
                                const next = (item.rubric || []).map((r, i) =>
                                  i === rIdx
                                    ? { ...r, competentStandard: e.target.value }
                                    : r
                                );
                                updateItem(item.id, { rubric: next });
                              }}
                              placeholder="Competent standard..."
                              className="px-2 py-1 text-[11px] border border-slate-200 rounded"
                            />
                            <input
                              type="text"
                              value={row.notYetCompetentIndicator}
                              onChange={e => {
                                const next = (item.rubric || []).map((r, i) =>
                                  i === rIdx
                                    ? { ...r, notYetCompetentIndicator: e.target.value }
                                    : r
                                );
                                updateItem(item.id, { rubric: next });
                              }}
                              placeholder="Not yet competent indicator..."
                              className="px-2 py-1 text-[11px] border border-slate-200 rounded"
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <div className="bg-white border border-slate-200 border-t-[3px] border-t-accent rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="text-xs text-slate-600 flex flex-wrap items-center gap-2">
          {assessments.items.length === 0 ? (
            <>
              <span className="text-amber-800 font-semibold">
                Add at least 1 assessment instrument (or click “Design Assessments with AI” above) to continue to Stage 5.
              </span>
              {!readOnly && allOutcomes.length > 0 && (
                <button
                  type="button"
                  onClick={() => handleAutoLinkAlignment(true)}
                  className="px-2.5 py-1 rounded bg-primary hover:bg-primary-dark text-primary-contrast text-[11px] font-bold cursor-pointer"
                >
                  Create Starter Assessments
                </button>
              )}
            </>
          ) : criticalFlags.length > 0 ? (
            <>
              <span className="text-red-700 font-semibold">
                {criticalFlags.length} critical 3-way alignment / integrity flag(s) must be resolved before continuing.
              </span>
              {!readOnly && (
                <button
                  type="button"
                  disabled={isExpandingStubs}
                  onClick={() => handleAutoLinkAlignment(true, true)}
                  className="px-2.5 py-1 rounded bg-primary hover:bg-primary-dark disabled:opacity-60 text-primary-contrast text-[11px] font-bold cursor-pointer"
                >
                  {isExpandingStubs ? stubProgressText || 'Fixing...' : 'Auto-Fix All Now'}
                </button>
              )}
            </>
          ) : weightMismatch ? (
            <>
              <span className="text-amber-800 font-semibold">
                3-Way Alignment Score: {alignmentReport.scorePercent}% · Note: assessment weights do not total 100% yet.
              </span>
              {!readOnly && (
                <button
                  type="button"
                  onClick={handleRebalanceWeights}
                  className="px-2.5 py-1 rounded bg-primary hover:bg-primary-dark text-primary-contrast text-[11px] font-bold cursor-pointer"
                >
                  Rebalance Weights to 100%
                </button>
              )}
            </>
          ) : (
            `3-Way Alignment Score: ${alignmentReport.scorePercent}% · Assessment strategy ready for approval.`
          )}
        </div>
        <button
          type="button"
          disabled={!canApprove}
          onClick={() => {
            onUpdateProject(
              prev => {
                const cleaned = applyStageTransitionHygiene(prev, 4);
                const sigs = computeUpstreamStageSignatures(cleaned);
                const refreshedAlign = computeFullAlignmentReport(cleaned);
                return {
                  ...cleaned,
                  currentStage: 5,
                  assessments: {
                    ...cleaned.assessments,
                    upstreamOutcomesSignature: sigs.outcomesSignature,
                    alignmentFlags: refreshedAlign.flags,
                    alignmentScorePercent: refreshedAlign.scorePercent,
                    approval: {
                      approved: true,
                      approvedAt: new Date().toISOString(),
                      approvedBy: 'Course Developer',
                    },
                  },
                };
              },
              { trigger: 'stage_approval', summary: 'Approved Stage 4 Assessment Design & 3-Way Alignment' }
            );
            onApproveAndContinue();
          }}
          className="px-5 py-2.5 rounded-lg bg-primary hover:bg-primary-dark disabled:opacity-50 text-primary-contrast border-b-2 border-accent text-xs font-bold flex items-center gap-2 cursor-pointer"
        >
          <CheckCircle2 className="w-4 h-4 text-accent" />
          <span>Approve Assessments & Continue to Stage 5</span>
        </button>
      </div>
    </fieldset>
  );
};
