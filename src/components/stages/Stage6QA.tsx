import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Eye,
  FlaskConical,
  Info,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react';
import type {
  AIProvider,
  CompanyRole,
  CourseGovernanceApprovalRecord,
  CourseProject,
  CourseQualityOptimizationReport,
  GovernanceRole,
  OptimizationPhase,
  PartialQAEvaluationResult,
  QADimensionWeight,
  QAIssueItem,
  QARemediationReport,
  RoleSignOffRecord,
  WorkflowStage,
} from '../../types';
import { CourseQualityOptimizerPanel } from './CourseQualityOptimizerPanel';
import { DEFAULT_QA_WEIGHTS } from '../../data/templates';
import { computeFullAlignmentReport } from '../../utils/alignmentHelpers';
import {
  evaluateCourseReadiness,
  runPreExportCompletenessCheck,
  runStructuralAndConsistencyAudit,
} from '../../utils/courseValidation';
import { autoFixStage4Assessments } from '../../utils/stage4Helpers';
import {
  runAccessibilityChecks,
  runTechnicalValidationChecks,
} from '../../utils/validationChecks';
import {
  apiFetch,
  apiFetchWithAiBackup,
  cancelActiveAiOperation,
  compactProjectForApi,
  formatAiErrorMessage,
  isActiveAiOperation,
  parseApiJson,
  subscribeActiveAiOperations,
} from '../../utils/apiClient';
import {
  canApproveGovernanceRole,
  getRolePermissions,
  hasGenuineHumanGovernanceSignOff,
  isAiPlaceholderReviewerName,
  uiKeyToGovernanceRole,
} from '../../utils/rbac';

interface Stage6QAProps {
  project: CourseProject;
  activeRole?: CompanyRole | null;
  activeGovernanceRoles?: GovernanceRole[];
  currentUserId?: string;
  currentUserName?: string;
  selectedProvider: AIProvider;
  selectedModel: string;
  onUpdateProject: (
    updater: (prev: CourseProject) => CourseProject,
    snapshot?: { trigger: 'stage_approval' | 'ai_generation'; summary: string }
  ) => void;
  onSyncServerProject?: (project: CourseProject) => void;
  onFlushSaveNow?: () => Promise<boolean | void>;
  onOpenTeamSettings?: () => void;
  onJumpToStage: (
    stage: WorkflowStage,
    context?: { moduleNumber?: number; lessonId?: string; reason?: string }
  ) => void;
  onProceedToPublish: (alreadySyncedStage7?: boolean) => void;
}

type RoleKey = 'sme' | 'instructionalDesigner' | 'complianceAuthorizer';

interface EligibleReviewerSummary {
  userId: string;
  fullName: string;
  email: string;
  role: CompanyRole;
  governanceRoles: GovernanceRole[];
}

const ROLE_DEFINITIONS: Array<{
  key: RoleKey;
  govRole: GovernanceRole;
  title: string;
  scope: string;
}> = [
  {
    key: 'sme',
    govRole: 'sme',
    title: '1. Subject-Matter Expert (SME)',
    scope: 'Approves technical accuracy, equations, units, assumptions, and workplace realism.',
  },
  {
    key: 'instructionalDesigner',
    govRole: 'instructional_designer',
    title: '2. Instructional Designer (ID)',
    scope: 'Approves constructive alignment, measurable outcomes, assessments, and accessibility.',
  },
  {
    key: 'complianceAuthorizer',
    govRole: 'compliance_authorizer',
    title: '3. Authorised Compliance Reviewer',
    scope: 'Approves regulatory/SA profile checks, source grounding, POPIA, and release clearance.',
  },
];

export const Stage6QA: React.FC<Stage6QAProps> = ({
  project,
  activeRole,
  activeGovernanceRoles,
  currentUserId,
  currentUserName,
  selectedProvider,
  selectedModel,
  onUpdateProject,
  onSyncServerProject,
  onFlushSaveNow,
  onOpenTeamSettings: _onOpenTeamSettings,
  onJumpToStage,
  onProceedToPublish,
}) => {
  const perms = getRolePermissions(activeRole, activeGovernanceRoles);
  const isReadOnly = perms.isReadOnly;

  const [weights, setWeights] = useState<QADimensionWeight[]>(() => {
    const saved = project.latestQA?.weights;
    return saved &&
      saved.length === DEFAULT_QA_WEIGHTS.length &&
      saved.reduce((sum, w) => sum + w.weight, 0) === 100
      ? saved
      : DEFAULT_QA_WEIGHTS;
  });
  const qaOpKey = `qa.evaluate:${project.id}`;
  const remediateOpKey = `qa.remediate:${project.id}`;
  const optimizeOpKey = `qa.optimize:${project.id}`;
  const [isRunning, setIsRunning] = useState(() => isActiveAiOperation(qaOpKey));
  const [isRemediating, setIsRemediating] = useState(() => isActiveAiOperation(remediateOpKey));
  const [isOptimizing, setIsOptimizing] = useState(() => isActiveAiOperation(optimizeOpKey));
  const [optimizePhase, setOptimizePhase] = useState<OptimizationPhase>('analysing');
  const [optimizeCycle, setOptimizeCycle] = useState<number>(1);
  const [optimizationReport, setOptimizationReport] =
    useState<CourseQualityOptimizationReport | null>(null);
  const [optimizationError, setOptimizationError] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [partialResult, setPartialResult] = useState<PartialQAEvaluationResult | null>(null);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [repairNotice, setRepairNotice] = useState<string | null>(null);
  const [remediationNotes, setRemediationNotes] = useState<string[] | null>(null);
  const [remediationReport, setRemediationReport] = useState<QARemediationReport | null>(null);
  const [remediationCooldownSec, setRemediationCooldownSec] = useState<number>(0);
  const [releaseFeedback, setReleaseFeedback] = useState<string | null>(null);
  const [govBusyRole, setGovBusyRole] = useState<GovernanceRole | 'all' | null>(null);
  const [isCompleting, setIsCompleting] = useState(false);
  const qaInFlightRef = useRef(isActiveAiOperation(qaOpKey));
  const remediateInFlightRef = useRef(isActiveAiOperation(remediateOpKey));
  const optimizeInFlightRef = useRef(isActiveAiOperation(optimizeOpKey));
  const optimizeCancelledRef = useRef(false);
  const governanceSectionRef = useRef<HTMLElement | null>(null);
  const [eligibleReviewers, setEligibleReviewers] = useState<EligibleReviewerSummary[]>([]);
  const [serverHumanSignOff, setServerHumanSignOff] = useState<
    NonNullable<CourseProject['latestQA']>['humanSignOff'] | null
  >(null);
  const [serverApprovals, setServerApprovals] = useState<CourseGovernanceApprovalRecord[]>([]);
  const [roleNotes, setRoleNotes] = useState<Record<RoleKey, string>>({
    sme: '',
    instructionalDesigner: '',
    complianceAuthorizer: '',
  });

  const refreshGovernanceState = useCallback(async () => {
    if (!project.companyId) return;
    try {
      const res = await apiFetch(
        `/api/v2/courses/${encodeURIComponent(project.id)}/governance`
      );
      if (!res.ok) return;
      const data = await parseApiJson<any>(res);
      if (!data.success) return;
      if (Array.isArray(data.eligibleReviewers)) {
        setEligibleReviewers(data.eligibleReviewers);
      }
      if (Array.isArray(data.approvals)) {
        setServerApprovals(data.approvals);
      }
      if (data.humanSignOff) {
        setServerHumanSignOff(data.humanSignOff);
      }
    } catch {
      /* Ignore transient network fetch errors on initial governance sync */
    }
  }, [project.id, project.companyId]);

  useEffect(() => {
    setServerHumanSignOff(null);
    setServerApprovals([]);
    void refreshGovernanceState();
  }, [refreshGovernanceState, project.latestQA?.id, project.lifecycleStatus]);

  // Keep in-flight QA/remediation button states synced even across stage navigation/remounts
  useEffect(() => {
    const syncActiveOps = () => {
      const qaActive = isActiveAiOperation(qaOpKey);
      const remActive = isActiveAiOperation(remediateOpKey);
      const optActive = isActiveAiOperation(optimizeOpKey);
      qaInFlightRef.current = qaActive;
      remediateInFlightRef.current = remActive;
      optimizeInFlightRef.current = optActive;
      setIsRunning(qaActive);
      setIsRemediating(remActive);
      setIsOptimizing(optActive);
    };
    syncActiveOps();
    return subscribeActiveAiOperations(syncActiveOps);
  }, [qaOpKey, remediateOpKey, optimizeOpKey]);

  // Live countdown ticker for short provider retry-after cooldowns without forcing a page refresh
  const isRemediationCoolingDown = remediationCooldownSec > 0;
  useEffect(() => {
    if (!isRemediationCoolingDown) return;
    const timer = setInterval(() => {
      setRemediationCooldownSec(prev => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [isRemediationCoolingDown]);

  const totalWeight = weights.reduce((sum, w) => sum + w.weight, 0);
  const qa = project.latestQA;

  const liveAccessibility = useMemo(() => runAccessibilityChecks(project), [project]);
  const liveTechnical = useMemo(() => runTechnicalValidationChecks(project), [project]);
  const liveAlignment = useMemo(() => computeFullAlignmentReport(project), [project]);
  const liveStructural = useMemo(() => runStructuralAndConsistencyAudit(project), [project]);
  const preExportReport = useMemo(() => runPreExportCompletenessCheck(project), [project]);
  const readinessSummary = useMemo(() => evaluateCourseReadiness(project), [project]);

  const isQaStale = Boolean(
    qa && (!qa.evaluatedDataSignature || qa.evaluatedDataSignature !== liveStructural.dataSignature)
  );

  // Merge live structural blockers with any AI-identified critical issues when QA is fresh
  const activeBlockingErrors: QAIssueItem[] = useMemo(() => {
    if (!qa) return liveStructural.blockingErrors;
    if (!isQaStale && Array.isArray(qa.blockingErrors)) {
      return qa.blockingErrors;
    }
    return liveStructural.blockingErrors;
  }, [qa, isQaStale, liveStructural.blockingErrors]);

  const activeWarnings: QAIssueItem[] = useMemo(() => {
    if (!qa || isQaStale || !Array.isArray(qa.warnings)) {
      return liveStructural.warnings;
    }
    return qa.warnings;
  }, [qa, isQaStale, liveStructural.warnings]);

  const activeInfo: QAIssueItem[] = useMemo(() => {
    if (!qa || isQaStale || !Array.isArray(qa.informationalFeedback)) {
      return liveStructural.informationalFeedback;
    }
    return qa.informationalFeedback;
  }, [qa, isQaStale, liveStructural.informationalFeedback]);

  const effectiveSignOff = serverHumanSignOff || qa?.humanSignOff;
  const isCompleted =
    project.lifecycleStatus === 'completed' &&
    hasGenuineHumanGovernanceSignOff(effectiveSignOff, {
      companyId: project.companyId,
      courseId: project.id,
    }).valid;
  const roles = effectiveSignOff?.roles || {
    sme: { signedOff: false, reviewerName: '' },
    instructionalDesigner: { signedOff: false, reviewerName: '' },
    complianceAuthorizer: { signedOff: false, reviewerName: '' },
  };

  const handleSubmitGovernanceDecision = async (
    roleKey: RoleKey,
    decision: 'approved' | 'rejected'
  ) => {
    const govRole = uiKeyToGovernanceRole(roleKey);
    if (isCompleted || isReadOnly) return;
    setReleaseFeedback(null);
    setGovBusyRole(govRole);
    try {
      await onFlushSaveNow?.();
      const notes = roleNotes[roleKey]?.trim() || roles[roleKey]?.notes || '';
      const res = await apiFetch(
        `/api/v2/courses/${encodeURIComponent(project.id)}/governance/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            governanceRole: govRole,
            decision,
            notes,
          }),
        }
      );
      const data = await parseApiJson<any>(res);
      if (!res.ok || !data.success || !data.course) {
        throw new Error(data.error || 'Governance decision failed.');
      }
      if (Array.isArray(data.approvals)) {
        setServerApprovals(data.approvals);
      }
      setServerHumanSignOff(data.course.latestQA?.humanSignOff || null);
      onSyncServerProject?.(data.course);
    } catch (err: any) {
      setReleaseFeedback(err?.message || 'Unable to record governance decision.');
    } finally {
      setGovBusyRole(null);
    }
  };

  const handleApproveAllGovernanceChecks = async () => {
    if (isCompleted || isReadOnly) return;
    setReleaseFeedback(null);
    setGovBusyRole('all');
    try {
      await onFlushSaveNow?.();
      const res = await apiFetch(
        `/api/v2/courses/${encodeURIComponent(project.id)}/governance/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            governanceRole: 'all',
            decision: 'approved',
          }),
        }
      );
      const data = await parseApiJson<any>(res);
      if (!res.ok || !data.success || !data.course) {
        throw new Error(data.error || 'Could not sign off QA review.');
      }
      if (Array.isArray(data.approvals)) {
        setServerApprovals(data.approvals);
      }
      setServerHumanSignOff(data.course.latestQA?.humanSignOff || null);
      onSyncServerProject?.(data.course);
    } catch (err: any) {
      setReleaseFeedback(err?.message || 'Unable to record QA review sign-off.');
    } finally {
      setGovBusyRole(null);
    }
  };

  const handleRevokeGovernanceDecision = async (roleKey: RoleKey) => {
    const govRole = uiKeyToGovernanceRole(roleKey);
    if (isCompleted || isReadOnly) return;
    setReleaseFeedback(null);
    setGovBusyRole(govRole);
    try {
      await onFlushSaveNow?.();
      const res = await apiFetch(
        `/api/v2/courses/${encodeURIComponent(project.id)}/governance/revoke`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ governanceRole: govRole }),
        }
      );
      const data = await parseApiJson<any>(res);
      if (!res.ok || !data.success || !data.course) {
        throw new Error(data.error || 'Could not revoke governance approval.');
      }
      if (Array.isArray(data.approvals)) {
        setServerApprovals(data.approvals);
      }
      setServerHumanSignOff(data.course.latestQA?.humanSignOff || null);
      onSyncServerProject?.(data.course);
    } catch (err: any) {
      setReleaseFeedback(err?.message || 'Unable to revoke governance approval.');
    } finally {
      setGovBusyRole(null);
    }
  };

  const executeQaEvaluation = async (): Promise<{
    report: NonNullable<CourseProject['latestQA']>;
    synced: boolean;
  } | null> => {
    if (qaInFlightRef.current || isActiveAiOperation(qaOpKey)) return null;
    if (totalWeight !== 100) {
      setErrorMsg(`Dimension weights must sum to 100% (currently ${totalWeight}%).`);
      return null;
    }
    qaInFlightRef.current = true;
    setIsRunning(true);
    setErrorMsg(null);
    setPartialResult(null);
    setBackupNotice(null);
    try {
      const { res, data, usedBackupModel, failureCategory } = await apiFetchWithAiBackup<any>(
        '/api/v2/qa/evaluate',
        {
          project: compactProjectForApi(project),
          weights,
          provider: selectedProvider,
          model: selectedModel,
        },
        { operationKey: qaOpKey }
      );
      if (failureCategory === 'cancelled') {
        setErrorMsg(formatAiErrorMessage(res, data, false));
        return null;
      }
      if (!res.ok || !data.success) {
        if (data?.partialResult?.isPartialDeterministicOnly) {
          setPartialResult(data.partialResult as PartialQAEvaluationResult);
        }
        throw new Error(
          formatAiErrorMessage(res, data, usedBackupModel, 'QA evaluation failed.')
        );
      }
      setPartialResult(null);
      if (usedBackupModel || data.report?.evaluationMetadata?.failoverUsed) {
        const usedModel = data.report?.evaluationMetadata?.model;
        const usedProvider = data.report?.evaluationMetadata?.provider;
        setBackupNotice(
          usedProvider && usedProvider !== 'groq'
            ? `Primary AI provider unavailable — independent backup provider (${usedProvider}${usedModel ? ` · ${usedModel}` : ''}) completed 12-dimension QA evaluation.`
            : `Primary AI request hit temporary capacity — backup AI model${usedModel ? ` (${usedModel})` : ''} completed 12-dimension QA evaluation.`
        );
      }
      const report = data.report;
      onUpdateProject(
        prev => {
          const isCompletedWithSignOff =
            prev.lifecycleStatus === 'completed' &&
            Boolean(prev.latestQA?.humanSignOff?.signedOff);
          const mergedReport = isCompletedWithSignOff
            ? {
                ...report,
                humanSignOff: prev.latestQA!.humanSignOff,
              }
            : report;
          return {
            ...prev,
            latestQA: mergedReport,
            qaHistory: [mergedReport, ...prev.qaHistory],
            lifecycleStatus: isCompletedWithSignOff
              ? 'completed'
              : report.verdict === 'FAIL'
              ? 'revision_required'
              : 'awaiting_review',
          };
        },
        {
          trigger: 'ai_generation',
          summary: `Executed Stage 6 QA: ${report.verdict} (${report.weightedScore}%)`,
        }
      );
      setRepairNotice(null);
      const flushResult = onFlushSaveNow ? await onFlushSaveNow() : true;
      return { report, synced: flushResult !== false };
    } catch (err: any) {
      setErrorMsg(err?.message || 'QA audit failed.');
      return null;
    } finally {
      qaInFlightRef.current = false;
      setIsRunning(false);
    }
  };

  const handleRunQA = async () => {
    await executeQaEvaluation();
  };

  const handleGuidedRemediation = async (targetItemIds?: string[]) => {
    if (remediateInFlightRef.current || isActiveAiOperation(remediateOpKey)) return;
    const cleanTargetIds =
      Array.isArray(targetItemIds) && targetItemIds.length > 0
        ? targetItemIds.filter(id => typeof id === 'string' && id.trim().length > 0)
        : undefined;

    remediateInFlightRef.current = true;
    setIsRemediating(true);
    setErrorMsg(null);
    setBackupNotice(null);
    if (!cleanTargetIds) {
      setRemediationNotes(null);
    }
    try {
      const { res, data, usedBackupModel, failureCategory } = await apiFetchWithAiBackup<any>(
        '/api/v2/qa/remediate',
        {
          project: compactProjectForApi(project),
          provider: selectedProvider,
          model: selectedModel,
          ...(cleanTargetIds ? { targetItemIds: cleanTargetIds } : {}),
        },
        { operationKey: remediateOpKey }
      );
      if (failureCategory === 'cancelled') {
        setErrorMsg(formatAiErrorMessage(res, data, false));
        return;
      }

      const report: QARemediationReport | null = data?.remediationReport || null;
      if (report) {
        setRemediationReport(report);
        const waitSec = Number(
          report.providerFailure?.retryAfterSeconds || data?.providerRetryAfterSeconds || 0
        );
        if (Number.isFinite(waitSec) && waitSec > 0) {
          setRemediationCooldownSec(Math.min(Math.round(waitSec), 3600));
        } else {
          setRemediationCooldownSec(0);
        }
      }

      const appliedCount =
        (report?.deterministicRepairsCompleted || 0) + (report?.aiRepairsCompleted || 0);
      const changes: string[] = Array.isArray(data?.changesSummary) ? data.changesSummary : [];

      // Preserve and apply any completed deterministic or partial AI repairs safely
      if (data?.updatedProject && (appliedCount > 0 || (res.ok && data?.success))) {
        onUpdateProject(
          prev => ({
            ...prev,
            brief: data.updatedProject.brief || prev.brief,
            curriculum: data.updatedProject.curriculum || prev.curriculum,
            outcomes: data.updatedProject.outcomes || prev.outcomes,
            assessments: data.updatedProject.assessments || prev.assessments,
            content: data.updatedProject.content || prev.content,
            updatedAt: new Date().toISOString(),
          }),
          {
            trigger: 'ai_generation',
            summary: report?.partial
              ? `Applied Partial QA Remediation (${appliedCount} completed, ${report.aiRepairsFailed} remaining)`
              : `Applied Guided QA Remediation (${changes.length} targeted update(s))`,
          }
        );
        setRemediationNotes(changes);
      }

      if (usedBackupModel && res.ok && data?.success) {
        setBackupNotice(
          'Primary AI request hit temporary capacity — backup AI model completed Guided QA Remediation.'
        );
      }

      if (!res.ok || !data?.success) {
        if (report?.status === 'provider_unavailable') {
          setErrorMsg(
            formatAiErrorMessage(
              res,
              data,
              usedBackupModel,
              'AI providers are temporarily unavailable. Existing course content and QA results were preserved.'
            )
          );
          return;
        }
        throw new Error(
          formatAiErrorMessage(res, data, usedBackupModel, 'Guided QA remediation failed.')
        );
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Guided QA remediation failed. Existing course content was preserved.');
    } finally {
      remediateInFlightRef.current = false;
      setIsRemediating(false);
    }
  };

  const isRoleSignedHuman = (record?: RoleSignOffRecord | null): boolean =>
    Boolean(
      record &&
        record.signedOff &&
        record.status !== 'rejected' &&
        Boolean(record.reviewerUserId) &&
        Boolean(record.signedOffAt) &&
        Boolean(String(record.reviewerName || '').trim()) &&
        !isAiPlaceholderReviewerName(record.reviewerName)
    );

  const signOffCheck = hasGenuineHumanGovernanceSignOff(effectiveSignOff, {
    companyId: project.companyId,
    courseId: project.id,
  });
  const allThreeRolesApproved = signOffCheck.valid;
  const approvedRoleCount = [roles.sme, roles.instructionalDesigner, roles.complianceAuthorizer].filter(
    r => isRoleSignedHuman(r)
  ).length;

  const handleAutoRepairAlignment = () => {
    if (isReadOnly) return;
    setRepairNotice(null);
    onUpdateProject(prev =>
      autoFixStage4Assessments(prev, {
        createStarterIfEmpty: true,
        rebalanceWeights: true,
        alignTo100: true,
      })
    );
    setRepairNotice(
      'Repaired 3-way constructive alignment across outcomes, authored lessons, assessments, rubrics, and weightings. Click "Re-run Quality Assurance" above to refresh your QA score and verdict.'
    );
  };

  const resolveDimensionStage = (dimId: string): WorkflowStage => {
    if (dimId === 'curriculum_coverage') return 2;
    if (dimId === 'learning_outcomes' || dimId === 'outcomes_alignment') return 3;
    if (dimId === 'instructional_alignment' || dimId === 'assessment_quality') return 4;
    if (dimId === 'source_credibility') return 1;
    return 5;
  };

  const renderSeverityAndOrigin = (issue: QAIssueItem) => {
    const sev = issue.prioritySeverity || (issue.severity === 'blocking' ? 'critical' : issue.severity === 'warning' ? 'medium' : 'low');
    const sevStyle =
      sev === 'critical'
        ? 'bg-red-100 text-red-900 border-red-300'
        : sev === 'high'
        ? 'bg-orange-100 text-orange-900 border-orange-300'
        : sev === 'medium'
        ? 'bg-amber-100 text-amber-900 border-amber-300'
        : 'bg-slate-100 text-slate-700 border-slate-300';

    const origin = issue.verificationOrigin || 'automated';
    const originLabel =
      origin === 'external_verified'
        ? 'Verified Source'
        : origin === 'unverified'
        ? 'Unverified'
        : origin === 'expert_review_required'
        ? 'Expert / Legal Review'
        : 'Automated Check';

    return (
      <span className="inline-flex flex-wrap items-center gap-1.5 ml-2">
        <span className={`px-1.5 py-0.5 text-[10px] font-bold uppercase rounded border ${sevStyle}`}>
          {sev}
        </span>
        <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded border border-slate-200 bg-white text-slate-600">
          {originLabel}
        </span>
      </span>
    );
  };

  const isStage7Ready = Boolean(
    qa && !isQaStale && activeBlockingErrors.length === 0 && qa.verdict !== 'FAIL'
  );

  const canAutoRefreshAndPublish = Boolean(
    !isCompleted &&
      !isReadOnly &&
      perms.canPublishCourse &&
      liveStructural.blockingErrors.length === 0 &&
      totalWeight === 100 &&
      (!qa || isQaStale)
  );

  const isReleaseBlocked = isCompleted
    ? false
    : (!isStage7Ready && !canAutoRefreshAndPublish) || !perms.canPublishCourse || isReadOnly;

  const getUnmetReleaseReasons = (): string[] => {
    const reasons: string[] = [];
    if (isReadOnly) {
      reasons.push('Viewer accounts have read-only access and cannot release courses.');
      return reasons;
    }
    if (!perms.canPublishCourse) {
      reasons.push(
        'Only Authors, Reviewers, or Company Administrators can complete and publish a course.'
      );
    }
    if (totalWeight !== 100) {
      reasons.push(`QA dimension weights must sum to 100% (currently ${totalWeight}%).`);
    }
    if (activeBlockingErrors.length > 0) {
      reasons.push(`${activeBlockingErrors.length} blocking error(s) must be fixed first.`);
    } else if (qa && !isQaStale && qa.verdict === 'FAIL') {
      reasons.push('QA Verdict is FAIL — address critical feedback and re-run Quality Assurance.');
    } else if (!qa) {
      reasons.push('Run Quality Assurance first.');
    }
    return reasons;
  };

  const handleReleaseCourse = async () => {
    if (isCompleted) {
      onProceedToPublish(false);
      return;
    }
    if (isReleaseBlocked) {
      const reasons = getUnmetReleaseReasons();
      setReleaseFeedback(`Cannot continue to Stage 7 yet: ${reasons.join(' ')}`);
      return;
    }
    setReleaseFeedback(null);
    setIsCompleting(true);
    try {
      // If QA is stale or not run yet (and live structural checks have 0 blockers), run fresh QA automatically
      const ranFreshQa = !qa || isQaStale;
      if (ranFreshQa) {
        const qaOutcome = await executeQaEvaluation();
        if (!qaOutcome) {
          setReleaseFeedback(
            'Could not complete the refreshed Quality Assurance audit. Review the QA status message above and retry.'
          );
          return;
        }
        if (!qaOutcome.synced) {
          setReleaseFeedback(
            'Quality Assurance finished locally, but your course could not sync to the cloud yet. Please retry release in a moment.'
          );
          return;
        }
        const { report: freshReport } = qaOutcome;
        if ((freshReport.blockingErrors?.length || 0) > 0 || freshReport.verdict === 'FAIL') {
          const blockers = freshReport.blockingErrors?.length || 0;
          setReleaseFeedback(
            blockers > 0
              ? `Refreshed QA found ${blockers} blocking issue(s). Resolve the highlighted blocker(s) below before releasing to Stage 7.`
              : 'Refreshed QA verdict is FAIL. Address the feedback above before releasing to Stage 7.'
          );
          return;
        }
      } else if (onFlushSaveNow) {
        const saved = await onFlushSaveNow();
        if (saved === false) {
          setReleaseFeedback(
            'Could not sync your latest course updates to the cloud yet. Please retry release in a moment.'
          );
          return;
        }
      }

      // Automatically record the creator/reviewer's verified QA sign-off if not yet signed off (or after fresh QA)
      if (!allThreeRolesApproved || ranFreshQa) {
        const approveRes = await apiFetch(
          `/api/v2/courses/${encodeURIComponent(project.id)}/governance/approve`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              governanceRole: 'all',
              decision: 'approved',
            }),
          }
        );
        const approveData = await parseApiJson<any>(approveRes);
        if (!approveRes.ok || !approveData.success) {
          throw new Error(approveData.error || 'Could not record QA review sign-off.');
        }
        if (Array.isArray(approveData.approvals)) {
          setServerApprovals(approveData.approvals);
        }
        if (approveData.course?.latestQA?.humanSignOff) {
          setServerHumanSignOff(approveData.course.latestQA.humanSignOff);
        }
      }

      const res = await apiFetch(
        `/api/v2/courses/${encodeURIComponent(project.id)}/complete`,
        { method: 'POST' }
      );
      const data = await parseApiJson<any>(res);
      if (!res.ok || !data.success || !data.course) {
        throw new Error(data.error || 'Could not release course to Stage 7.');
      }
      onSyncServerProject?.(data.course);
      onProceedToPublish(true);
    } catch (err: any) {
      setReleaseFeedback(err?.message || 'Course completion failed.');
    } finally {
      setIsCompleting(false);
    }
  };

  const handleCancelOptimization = () => {
    optimizeCancelledRef.current = true;
    cancelActiveAiOperation(optimizeOpKey);
    setIsOptimizing(false);
    optimizeInFlightRef.current = false;
    setOptimizePhase('cancelled');
  };

  const handleOptimizeTo100 = async (retryItemIds?: string[]) => {
    if (optimizeInFlightRef.current || qaInFlightRef.current || remediateInFlightRef.current) {
      return;
    }
    const MAX_CYCLES = 3;
    const isSelectiveRetry = Array.isArray(retryItemIds) && retryItemIds.length > 0;
    optimizeInFlightRef.current = true;
    optimizeCancelledRef.current = false;
    setIsOptimizing(true);
    setOptimizationError(null);
    setErrorMsg(null);
    setBackupNotice(null);
    setRepairNotice(null);
    if (!isSelectiveRetry) {
      setOptimizationReport(null);
    }

    let workingProject: CourseProject = project;
    let runningReport: CourseQualityOptimizationReport | null = isSelectiveRetry
      ? optimizationReport
      : null;

    const phaseSequence: OptimizationPhase[] = [
      'analysing',
      'identifying_weaknesses',
      'repairing_content',
      'correcting_assessments',
      'verifying_sources',
      'checking_alignment',
      'running_final_qa',
    ];

    try {
      const totalCycles = isSelectiveRetry ? 1 : MAX_CYCLES;
      for (let cycle = 1; cycle <= totalCycles; cycle++) {
        if (optimizeCancelledRef.current) break;
        const effectiveCycleNumber = isSelectiveRetry
          ? (runningReport?.cyclesCompleted || 0) + 1
          : cycle;
        setOptimizeCycle(effectiveCycleNumber);
        setOptimizePhase('analysing');

        // Smooth visual step progression while server executes deterministic + AI repairs + QA reassessment
        let stepCursor = 0;
        const phaseTimer = window.setInterval(() => {
          stepCursor = Math.min(stepCursor + 1, phaseSequence.length - 1);
          setOptimizePhase(phaseSequence[stepCursor]);
        }, 2800);

        try {
          const { res, data, usedBackupModel } = await apiFetchWithAiBackup<any>(
            '/api/v2/qa/optimize',
            {
              project: compactProjectForApi(workingProject),
              weights,
              provider: selectedProvider,
              model: selectedModel,
              cycle: effectiveCycleNumber,
              maxCycles: MAX_CYCLES,
              targetItemIds: isSelectiveRetry ? retryItemIds : undefined,
              previousReport: runningReport,
            },
            {
              operationKey: optimizeOpKey,
            }
          );

          if (usedBackupModel) {
            setBackupNotice(
              'Primary AI provider hit temporary capacity — backup AI model completed part of the course quality optimisation.'
            );
          }

          const mergePreservingImmutableSignOff = (
            prev: CourseProject,
            incomingProj: CourseProject,
            incomingQA?: CourseProject['latestQA']
          ): CourseProject => {
            const isCompletedWithSignOff =
              prev.lifecycleStatus === 'completed' &&
              Boolean(prev.latestQA?.humanSignOff?.signedOff);
            const rawNextQA = incomingQA || incomingProj.latestQA || prev.latestQA;
            const mergedQA =
              isCompletedWithSignOff && rawNextQA
                ? {
                    ...rawNextQA,
                    humanSignOff: prev.latestQA!.humanSignOff,
                  }
                : rawNextQA;
            return {
              ...prev,
              ...incomingProj,
              lifecycleStatus: isCompletedWithSignOff
                ? 'completed'
                : incomingProj.lifecycleStatus || prev.lifecycleStatus,
              latestQA: mergedQA,
              qaHistory: incomingProj.qaHistory || prev.qaHistory,
            };
          };

          if (!res.ok || !data?.success) {
            if (data?.updatedProject) {
              workingProject = mergePreservingImmutableSignOff(
                workingProject,
                data.updatedProject,
                data.updatedQA
              );
              onUpdateProject(prev =>
                mergePreservingImmutableSignOff(prev, data.updatedProject, data.updatedQA)
              );
            }
            if (data?.report) {
              runningReport = data.report;
              setOptimizationReport(data.report);
            }
            throw new Error(
              formatAiErrorMessage(
                res,
                data,
                usedBackupModel,
                'Course quality optimisation paused due to temporary AI capacity. All completed repairs were preserved.'
              )
            );
          }

          // Immediately persist every completed cycle's improvements so cancellation or later errors never lose progress
          if (data.updatedProject) {
            workingProject = mergePreservingImmutableSignOff(
              workingProject,
              data.updatedProject,
              data.updatedQA
            );
            onUpdateProject(
              prev => mergePreservingImmutableSignOff(prev, data.updatedProject, data.updatedQA),
              {
                trigger: 'ai_generation',
                summary: `One-Click Course Quality Optimisation (Cycle ${effectiveCycleNumber}) — QA ${
                  data.updatedQA?.weightedScore ?? data.report?.currentScore ?? ''
                }%`,
              }
            );
          }

          if (data.report) {
            runningReport = data.report;
            setOptimizationReport(data.report);
          }

          if (!data.report?.shouldContinue) {
            setOptimizePhase('completed');
            break;
          }
        } finally {
          window.clearInterval(phaseTimer);
        }
      }
    } catch (err: any) {
      if (!optimizeCancelledRef.current) {
        setOptimizationError(
          err?.message ||
            'Optimisation encountered an interruption. All previously completed repairs were preserved.'
        );
      }
    } finally {
      optimizeInFlightRef.current = false;
      setIsOptimizing(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200">
        <div>
          <h2 className="text-xl font-bold text-primary">
            Stage 6: Quality Assurance, Accessibility & Multi-Role Sign-Off
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Separates critical release blockers from non-blocking warnings and advisories across the 12-dimension QA framework, with verification-origin tracking.
          </p>
        </div>

        {!isReadOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isOptimizing || isRunning || isRemediating || totalWeight !== 100}
              title={
                totalWeight !== 100
                  ? 'QA dimension weights must total 100%.'
                  : 'Automatically improve this course toward 100% QA readiness'
              }
              onClick={() => {
                void handleOptimizeTo100();
                setTimeout(() => {
                  document.getElementById('qa-optimizer-panel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                }, 100);
              }}
              className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 disabled:cursor-not-allowed text-white border-b-2 border-emerald-950 text-xs font-extrabold tracking-wide flex items-center gap-1.5 shadow-sm cursor-pointer"
            >
              {isOptimizing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              <span>
                {isOptimizing ? `IMPROVING COURSE (CYCLE ${optimizeCycle}/3)...` : 'IMPROVE COURSE TO 100%'}
              </span>
            </button>
            {(activeBlockingErrors.length > 0 || activeWarnings.length > 0) && (
              <button
                type="button"
                disabled={isRemediating || isRunning || isOptimizing}
                onClick={() => handleGuidedRemediation()}
                className="px-3.5 py-2 rounded-lg bg-primary hover:bg-primary-dark disabled:opacity-60 text-primary-contrast border-b-2 border-accent text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                {isRemediating ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-accent" />
                ) : (
                  <Wrench className="w-3.5 h-3.5 text-accent" />
                )}
                <span>
                  {isRemediating ? 'Applying Guided Fixes...' : 'Apply Guided QA Remediation'}
                </span>
              </button>
            )}
            <button
              type="button"
              disabled={isRunning || isRemediating || isOptimizing || totalWeight !== 100}
              onClick={handleRunQA}
              className="px-4 py-2 rounded-lg bg-accent hover:bg-accent-dark disabled:opacity-60 text-accent-contrast text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              {isRunning ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              <span>
                {isRunning
                  ? 'Evaluating QA...'
                  : qa
                  ? 'Re-run Quality Assurance'
                  : 'Run Quality Assurance'}
              </span>
            </button>
          </div>
        )}
      </div>

      {/* One-Click Course Quality Optimisation Dashboard & Final Report (shown here only before QA report exists) */}
      {!qa && (
        <CourseQualityOptimizerPanel
          isOptimizing={isOptimizing}
          activePhase={optimizePhase}
          currentCycle={optimizeCycle}
          maxCycles={3}
          report={optimizationReport}
          errorMsg={optimizationError}
          onCancel={handleCancelOptimization}
          onRetryFailedItems={itemIds => void handleOptimizeTo100(itemIds)}
          onRunAgain={() => void handleOptimizeTo100()}
        />
      )}

      {/* 11-Pillar Course Readiness & 3-Tier Classification Summary */}
      <section className="bg-white border border-slate-200 border-t-[3px] border-t-accent rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-xs font-bold text-primary uppercase tracking-wide">
              11-Pillar Course Readiness Index
            </h3>
            <p className="text-[11px] text-slate-500">
              {readinessSummary.explanation} Warnings and advisories are highlighted for review but never block progression on their own.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span
              className={`px-2.5 py-1 rounded-lg font-mono font-bold border ${
                readinessSummary.publicationReady100
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : readinessSummary.progressionReady
                  ? 'bg-amber-50 border-amber-200 text-amber-900'
                  : 'bg-red-50 border-red-200 text-red-800'
              }`}
            >
              {readinessSummary.overallPercent}% Ready
            </span>
            <span className="px-2 py-1 rounded bg-red-50 border border-red-200 text-red-800 font-semibold text-[11px]">
              {readinessSummary.blockers.length} Critical Blocker(s)
            </span>
            <span className="px-2 py-1 rounded bg-amber-50 border border-amber-200 text-amber-900 font-semibold text-[11px]">
              {readinessSummary.warnings.length} Warning(s) · Non-Blocking
            </span>
            <span className="px-2 py-1 rounded bg-slate-100 border border-slate-200 text-slate-700 font-semibold text-[11px]">
              {readinessSummary.advisories.length} Advisory
            </span>
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
          {readinessSummary.pillars.map(pillar => (
            <div
              key={pillar.id}
              className={`px-2.5 py-1.5 rounded border text-[11px] flex items-center justify-between gap-2 ${
                pillar.blockersCount > 0
                  ? 'bg-red-50/70 border-red-200 text-red-900'
                  : pillar.warningsCount > 0
                  ? 'bg-amber-50/60 border-amber-200 text-amber-900'
                  : 'bg-emerald-50/60 border-emerald-200 text-emerald-900'
              }`}
            >
              <span className="truncate font-semibold">{pillar.label}</span>
              <span className="font-mono font-bold shrink-0">{pillar.score}%</span>
            </div>
          ))}
        </div>
      </section>

      {/* Clear 3-Step Path to Stage 7 Publish */}
      {!isCompleted && (
        <section className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-primary">
                Path to Stage 7 Publish
              </h3>
              <p className="text-xs text-slate-500">
                Run QA and resolve any critical blockers—then review and proceed to Stage 7 yourself in one click.
              </p>
            </div>
            {!isReadOnly && (
              <div className="flex flex-wrap items-center gap-2">
                {isStage7Ready && (
                  <button
                    type="button"
                    onClick={() => onProceedToPublish(false)}
                    className="px-3 py-2 rounded-lg border border-slate-300 bg-white hover:border-accent text-primary text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    <span>Open Stage 7 (Draft Exports)</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  disabled={isCompleting || isRunning || isRemediating || govBusyRole !== null}
                  onClick={() => void handleReleaseCourse()}
                  className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
                    isReleaseBlocked
                      ? 'bg-slate-100 border border-slate-300 text-slate-700 hover:border-slate-400'
                      : 'bg-primary hover:bg-primary-dark text-primary-contrast border-b-2 border-accent'
                  }`}
                >
                  {isCompleting || (isRunning && !isReleaseBlocked) ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-accent" />
                  ) : (
                    <CheckCircle2 className={`w-3.5 h-3.5 ${isReleaseBlocked ? 'text-slate-500' : 'text-accent'}`} />
                  )}
                  <span>
                    {isReleaseBlocked
                      ? 'Check What Remains'
                      : canAutoRefreshAndPublish
                      ? qa
                        ? 'Refresh QA, Approve & Continue to Stage 7'
                        : 'Run QA, Approve & Continue to Stage 7'
                      : allThreeRolesApproved
                      ? 'Release Course & Continue to Stage 7'
                      : 'Approve QA & Continue to Stage 7'}
                  </span>
                </button>
              </div>
            )}
          </div>

          {releaseFeedback && (
            <div className="p-3 bg-amber-50 border border-amber-300 rounded-lg text-xs text-amber-900 font-medium">
              {releaseFeedback}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            {/* Step 1: QA Run */}
            <div className="p-3 rounded-lg border border-slate-200 bg-surface space-y-2 flex flex-col justify-between">
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2 font-bold text-primary">
                  <span>1. Stage 6 QA Audit</span>
                  <span
                    className={`tabular-nums ${
                      qa && !isQaStale && qa.verdict !== 'FAIL'
                        ? 'text-emerald-700'
                        : 'text-amber-700'
                    }`}
                  >
                    {!qa ? 'Pending' : isQaStale ? 'Outdated' : `${qa.weightedScore}%`}
                  </span>
                </div>
                <p className="text-[11px] text-slate-600">
                  {!qa
                    ? 'Run the 12-dimension QA check once to generate your verdict.'
                    : isQaStale
                    ? 'You edited the course after the last audit — re-run QA to refresh.'
                    : `Verdict: ${qa.verdict}.`}
                </p>
              </div>
              {!isReadOnly && (!qa || isQaStale || qa.verdict === 'FAIL') && (
                <button
                  type="button"
                  disabled={isRunning || isRemediating || totalWeight !== 100}
                  onClick={handleRunQA}
                  className="w-full py-1.5 px-2.5 rounded bg-accent hover:bg-accent-dark disabled:opacity-60 text-accent-contrast font-bold text-[11px] cursor-pointer"
                >
                  {isRunning ? 'Evaluating...' : qa ? 'Re-run QA Now' : 'Run Quality Assurance'}
                </button>
              )}
            </div>

            {/* Step 2: Blocking Errors */}
            <div className="p-3 rounded-lg border border-slate-200 bg-surface space-y-2 flex flex-col justify-between">
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2 font-bold text-primary">
                  <span>2. Blocking Errors</span>
                  <span
                    className={`font-mono tabular-nums ${
                      activeBlockingErrors.length === 0 ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    {activeBlockingErrors.length === 0 ? '0 (Clear)' : `${activeBlockingErrors.length} open`}
                  </span>
                </div>
                <p className="text-[11px] text-slate-600">
                  {activeBlockingErrors.length === 0
                    ? 'All structural and alignment checks passed.'
                    : `${activeBlockingErrors[0].rule} (${activeBlockingErrors[0].affectedSection}).`}
                </p>
              </div>
              {!isReadOnly && activeBlockingErrors.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      onJumpToStage(activeBlockingErrors[0].stage, {
                        moduleNumber: activeBlockingErrors[0].moduleNumber,
                        lessonId: activeBlockingErrors[0].lessonId,
                        reason: `${activeBlockingErrors[0].rule}: ${activeBlockingErrors[0].description}`,
                      })
                    }
                    className="px-2.5 py-1 rounded bg-white border border-red-300 hover:border-accent text-primary font-bold text-[11px] cursor-pointer"
                  >
                    Fix in Stage {activeBlockingErrors[0].stage} →
                  </button>
                  <button
                    type="button"
                    disabled={isRemediating || isRunning}
                    onClick={() => handleGuidedRemediation()}
                    className="px-2.5 py-1 rounded bg-primary text-primary-contrast font-bold text-[11px] cursor-pointer disabled:opacity-60"
                  >
                    {isRemediating ? 'Fixing...' : 'AI Guided Fix'}
                  </button>
                </div>
              )}
            </div>

            {/* Step 3: Creator / Reviewer Sign-Off */}
            <div className="p-3 rounded-lg border border-slate-200 bg-surface space-y-2 flex flex-col justify-between">
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2 font-bold text-primary">
                  <span>3. QA Review Sign-Off</span>
                  <span
                    className={`font-mono tabular-nums ${
                      allThreeRolesApproved
                        ? 'text-emerald-700'
                        : isStage7Ready
                        ? 'text-primary'
                        : 'text-amber-700'
                    }`}
                  >
                    {allThreeRolesApproved ? '3/3 Signed' : isStage7Ready ? 'Ready' : `${approvedRoleCount}/3`}
                  </span>
                </div>
                <p className="text-[11px] text-slate-600">
                  {allThreeRolesApproved
                    ? 'QA review approved. Ready to publish in Stage 7.'
                    : isStage7Ready
                    ? 'You can sign off QA yourself using the button above (or inspect individual checks below).'
                    : 'Becomes ready to approve as soon as QA passes with 0 blocking errors.'}
                </p>
              </div>
              {qa && !allThreeRolesApproved && !isReadOnly && (
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    disabled={govBusyRole !== null || isCompleting}
                    onClick={() => void handleApproveAllGovernanceChecks()}
                    className="px-2.5 py-1 rounded bg-primary text-primary-contrast font-bold text-[11px] cursor-pointer disabled:opacity-60"
                  >
                    {govBusyRole === 'all' ? 'Signing Off...' : 'Approve QA Now'}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      governanceSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                    }
                    className="px-2.5 py-1 rounded bg-white border border-slate-300 hover:border-accent text-primary font-bold text-[11px] cursor-pointer"
                  >
                    Review Checks ↓
                  </button>
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {isRunning && (
        <div className="p-3 bg-primary text-primary-contrast border-b-2 border-accent rounded-lg text-xs font-semibold flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin text-accent shrink-0" />
            <span>Running 12-dimension AI Quality Assurance, regulatory, technical & alignment verification...</span>
          </div>
          <button
            type="button"
            onClick={() => cancelActiveAiOperation(qaOpKey)}
            className="px-2.5 py-1 rounded bg-white/15 hover:bg-white/25 text-primary-contrast text-[11px] font-bold shrink-0 cursor-pointer"
          >
            Cancel
          </button>
        </div>
      )}

      {isRemediating && (
        <div className="p-3 bg-primary text-primary-contrast border-b-2 border-accent rounded-lg text-xs font-semibold flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin text-accent shrink-0" />
            <span>Applying structure-preserving QA remediation (weights, duration, legal citations, hypothetical labels, ML accuracy & audience tone)...</span>
          </div>
          <button
            type="button"
            onClick={() => cancelActiveAiOperation(remediateOpKey)}
            className="px-2.5 py-1 rounded bg-white/15 hover:bg-white/25 text-primary-contrast text-[11px] font-bold shrink-0 cursor-pointer"
          >
            Cancel
          </button>
        </div>
      )}

      {backupNotice && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700" />
          <span>{backupNotice}</span>
        </div>
      )}

      {remediationReport && remediationReport.failedItems.length > 0 && (
        <div className="p-4 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="font-bold flex items-center gap-1.5 text-amber-950">
                <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
                <span>
                  {remediationReport.partial
                    ? `Partial QA Remediation Completed — ${remediationReport.failedItems.length} Item(s) Still Need Attention`
                    : `AI Providers Temporarily Unavailable — ${remediationReport.failedItems.length} Remediation Item(s) Pending`}
                </span>
              </div>
              <p className="text-amber-900">
                {remediationReport.providerFailure?.summary ||
                  'One or more AI-assisted remediation items could not be completed due to provider timeout or quota limits.'}{' '}
                All existing course content, completed QA evaluations, and applied deterministic repairs have been safely preserved.
              </p>
              <div className="flex flex-wrap items-center gap-3 pt-1 text-[11px] font-semibold text-amber-900">
                <span>Deterministic fixes: {remediationReport.deterministicRepairsCompleted}</span>
                <span>AI items repaired: {remediationReport.aiRepairsCompleted}</span>
                <span>Remaining failed items: {remediationReport.failedItems.length}</span>
                {remediationCooldownSec > 0 && (
                  <span>
                    Provider wait:{' '}
                    {remediationCooldownSec >= 60
                      ? `~${Math.ceil(remediationCooldownSec / 60)}m`
                      : `${remediationCooldownSec}s`}
                  </span>
                )}
              </div>
            </div>
            {!isReadOnly && (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={
                    isRemediating ||
                    isRunning ||
                    (remediationCooldownSec > 0 && remediationCooldownSec <= 60)
                  }
                  onClick={() =>
                    handleGuidedRemediation(remediationReport.failedItems.map(i => i.itemId))
                  }
                  className="px-3.5 py-2 rounded-lg bg-primary hover:bg-primary-dark disabled:opacity-60 text-primary-contrast border-b-2 border-accent font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  {isRemediating ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-accent" />
                  ) : (
                    <RotateCcw className="w-3.5 h-3.5 text-accent" />
                  )}
                  <span>
                    {remediationCooldownSec > 0 && remediationCooldownSec <= 60
                      ? `Retry Failed Items in ${remediationCooldownSec}s`
                      : `Retry Failed Items Only (${remediationReport.failedItems.length})`}
                  </span>
                </button>
              </div>
            )}
          </div>

          <div className="space-y-1.5 border-t border-amber-200 pt-2.5">
            <div className="font-bold text-[11px] uppercase tracking-wide text-amber-900">
              Unresolved Remediation Items
            </div>
            {remediationReport.failedItems.map(item => (
              <div
                key={item.itemId}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-2.5 bg-white/80 border border-amber-200 rounded-lg"
              >
                <div className="space-y-0.5">
                  <div className="font-bold text-slate-900">
                    {item.label}
                    {item.rule ? (
                      <span className="ml-2 font-normal text-slate-600">({item.rule})</span>
                    ) : null}
                  </div>
                  {item.reason && <div className="text-[11px] text-amber-900">{item.reason}</div>}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    onJumpToStage(item.stage, {
                      moduleNumber: item.moduleNumber,
                      reason: item.rule || item.label,
                    })
                  }
                  className="px-2.5 py-1 rounded bg-white border border-amber-300 hover:border-primary text-primary font-bold text-[11px] shrink-0 cursor-pointer"
                >
                  Inspect in Stage {item.stage} →
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {remediationNotes && remediationNotes.length > 0 && (
        <div className="p-4 bg-emerald-50 border border-emerald-300 rounded-xl text-xs text-emerald-950 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold">
              {remediationReport?.partial
                ? 'Preserved QA Remediation Updates — Review remaining items above or re-run QA'
                : 'Guided QA Remediation Applied — Re-run Quality Assurance to verify updated score'}
            </span>
            <button
              type="button"
              onClick={handleRunQA}
              disabled={isRunning || isRemediating || totalWeight !== 100}
              className="px-3 py-1 rounded bg-primary text-primary-contrast font-bold cursor-pointer disabled:opacity-60"
            >
              Re-run QA Now
            </button>
          </div>
          <ul className="list-disc pl-5 space-y-0.5 text-emerald-900">
            {remediationNotes.map((note, idx) => (
              <li key={idx}>{note}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Stale QA Banner */}
      {isQaStale && qa && (
        <div className="p-4 bg-amber-50 border border-amber-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950">
          <div className="flex items-start gap-2.5">
            <RefreshCw className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold">Course Data Changed Since Last QA Audit</div>
              <p className="text-amber-900 mt-0.5">
                You edited course content, outcomes, assessments, or sources after the last QA evaluation ({new Date(qa.evaluatedAt).toLocaleTimeString('en-ZA')}). Re-run QA before releasing to Stage 7. Your reviewer names below are preserved.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isRunning || isRemediating || totalWeight !== 100}
            onClick={handleRunQA}
            className="px-3.5 py-2 rounded-lg bg-primary hover:bg-primary-dark text-primary-contrast border-b-2 border-accent font-bold shrink-0 cursor-pointer disabled:opacity-60"
          >
            Re-run QA Now
          </button>
        </div>
      )}

      {/* Live Deterministic Readiness Strip (Blocking / Warnings / Info before & after AI QA) */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div
          className={`rounded-xl border p-4 space-y-2 ${
            activeBlockingErrors.length > 0
              ? 'bg-red-50/60 border-red-300'
              : 'bg-emerald-50/60 border-emerald-200'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-primary">A. Blocking Errors</span>
            <span
              className={`text-xs font-mono font-bold ${
                activeBlockingErrors.length > 0 ? 'text-red-700' : 'text-emerald-700'
              }`}
            >
              {activeBlockingErrors.length}
            </span>
          </div>
          <p className="text-[11px] text-slate-600">
            Issues that prevent Stage 7 publishing until resolved (missing mandatory metadata, untaught/unassessed outcomes, missing modules, placeholders).
          </p>
        </div>

        <div className="rounded-xl border border-amber-200 bg-amber-50/40 p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-primary">B. Advisory Warnings</span>
            <span className="text-xs font-mono font-bold text-amber-700">
              {activeWarnings.length}
            </span>
          </div>
          <p className="text-[11px] text-slate-600">
            Recommended improvements (duration variance, SME review queue, readability, optional weighting tips). <strong>Do not block publishing.</strong>
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-primary">C. Informational Notes</span>
            <span className="text-xs font-mono font-bold text-slate-700">
              {activeInfo.length}
            </span>
          </div>
          <p className="text-[11px] text-slate-600">
            Course readiness metrics, accessibility scope boundaries, and alignment governance notices.
          </p>
        </div>
      </section>

      {/* Pre-Export Completeness Validation Card */}
      <section className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-bold text-primary">
            Pre-Export Completeness Validation
          </div>
          <span
            className={`px-2 py-0.5 rounded font-bold text-[11px] border ${
              preExportReport.readyForExport
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-red-50 border-red-200 text-red-800'
            }`}
          >
            {preExportReport.summary}
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[11px]">
          <div className="p-2.5 rounded-lg bg-surface border border-slate-200">
            <div className="font-bold text-slate-800">
              Critical Release Blockers: {preExportReport.criticalBlockers.length}
            </div>
            {preExportReport.criticalBlockers.length === 0 ? (
              <div className="text-emerald-700 mt-0.5">None detected — structural &amp; assessment gates clear.</div>
            ) : (
              <ul className="list-disc pl-4 mt-1 text-red-700 space-y-0.5">
                {preExportReport.criticalBlockers.slice(0, 3).map(b => (
                  <li key={b.id}>{b.title} (Stage {b.stage})</li>
                ))}
              </ul>
            )}
          </div>
          <div className="p-2.5 rounded-lg bg-surface border border-slate-200">
            <div className="font-bold text-slate-800">
              Advisory Polish Items: {preExportReport.advisoryPolish.length}
            </div>
            {preExportReport.advisoryPolish.length === 0 ? (
              <div className="text-emerald-700 mt-0.5">All recommended pedagogical &amp; polish checks passed.</div>
            ) : (
              <ul className="list-disc pl-4 mt-1 text-amber-800 space-y-0.5">
                {preExportReport.advisoryPolish.slice(0, 3).map(a => (
                  <li key={a.id}>{a.title} (Stage {a.stage})</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </section>

      {/* Duration, Assessment Weighting & Source Verification Validation Grid */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-bold text-primary">Duration Reconciliation</span>
            <span
              className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                liveStructural.durationValidation.status === 'aligned'
                  ? 'bg-emerald-50 text-emerald-700'
                  : liveStructural.durationValidation.status === 'fail'
                  ? 'bg-red-50 text-red-700'
                  : 'bg-amber-50 text-amber-700'
              }`}
            >
              {liveStructural.durationValidation.status}
            </span>
          </div>
          <p className="text-[11px] text-slate-600 leading-relaxed">
            {liveStructural.durationValidation.summary}
          </p>
          {liveStructural.durationValidation.status !== 'aligned' && !isReadOnly && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {liveStructural.durationValidation.declaredMinutes &&
                liveStructural.durationValidation.plannedLessonMinutes > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const dv = liveStructural.durationValidation;
                      const targetLessonMinutes = Math.max(
                        30,
                        (dv.declaredMinutes || 60) - dv.assessmentMinutes
                      );
                      const ratio = targetLessonMinutes / Math.max(1, dv.plannedLessonMinutes);
                      onUpdateProject(prev => ({
                        ...prev,
                        curriculum: {
                          ...prev.curriculum,
                          modules: (prev.curriculum.modules || []).map(m => ({
                            ...m,
                            lessons: (m.lessons || []).map(l => ({
                              ...l,
                              durationMinutes: Math.max(10, Math.round((l.durationMinutes || 30) * ratio)),
                            })),
                          })),
                        },
                        content: {
                          ...prev.content,
                          modules: (prev.content?.modules || []).map(cm => ({
                            ...cm,
                            lessons: (cm.lessons || []).map(l => ({
                              ...l,
                              durationMinutes: Math.max(10, Math.round((l.durationMinutes || 30) * ratio)),
                            })),
                          })),
                        },
                      }));
                    }}
                    className="px-2 py-1 rounded bg-primary text-primary-contrast font-bold text-[10px] cursor-pointer"
                  >
                    Scale Lessons
                  </button>
                )}
              <button
                type="button"
                onClick={() => {
                  const hours = Math.max(
                    0.5,
                    Math.round((liveStructural.durationValidation.totalReconciledMinutes / 60) * 10) / 10
                  );
                  onUpdateProject(prev => ({
                    ...prev,
                    brief: {
                      ...prev.brief,
                      estimatedDuration: `${hours} hours`,
                    },
                  }));
                }}
                className="px-2 py-1 rounded bg-white border border-amber-300 text-primary font-bold text-[10px] cursor-pointer"
              >
                Update Declared Hours
              </button>
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-bold text-primary">Assessment Weighting Math</span>
            <span
              className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                liveStructural.assessmentValidation.status === 'aligned'
                  ? 'bg-emerald-50 text-emerald-700'
                  : 'bg-red-50 text-red-700'
              }`}
            >
              {liveStructural.assessmentValidation.status}
            </span>
          </div>
          <p className="text-[11px] text-slate-600 leading-relaxed">
            Declared: {liveStructural.assessmentValidation.declaredKnowledgeWeight}% Knowledge /{' '}
            {liveStructural.assessmentValidation.declaredPracticalWeight}% Practical · Actual Items:{' '}
            {liveStructural.assessmentValidation.actualKnowledgeWeight}% +{' '}
            {liveStructural.assessmentValidation.actualPracticalWeight}% ={' '}
            {liveStructural.assessmentValidation.totalItemWeight}% (Pass{' '}
            {liveStructural.assessmentValidation.passRequirementPercent}%).
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-bold text-primary">Verification Origin Status</span>
            <span className="text-[11px] font-mono font-bold text-primary">
              {liveStructural.sourceVerificationSummary.verifiedSources}/
              {liveStructural.sourceVerificationSummary.totalSources} Verified
            </span>
          </div>
          <p className="text-[11px] text-slate-600 leading-relaxed">
            {liveStructural.sourceVerificationSummary.externalVerificationNote}
          </p>
        </div>
      </section>

      {/* Blocking Errors List (shown immediately whenever any exist, even before running AI QA) */}
      {activeBlockingErrors.length > 0 && (
        <section className="bg-white border border-red-300 rounded-xl p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-red-800">
              Blocking Errors Preventing Release ({activeBlockingErrors.length})
            </h3>
            {!isReadOnly && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleAutoRepairAlignment}
                  className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-dark text-primary-contrast border-b-2 border-accent text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  <Wrench className="w-3.5 h-3.5 text-accent" />
                  <span>Auto-Link Unmapped Lessons & Outcomes</span>
                </button>
                <button
                  type="button"
                  onClick={() => onJumpToStage(4)}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 hover:border-accent text-primary text-xs font-bold cursor-pointer"
                >
                  Edit Stage 4 Alignment
                </button>
              </div>
            )}
          </div>

          {repairNotice && (
            <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800 font-medium">
              {repairNotice}
            </div>
          )}

          {activeBlockingErrors.map(err => (
            <div
              key={err.id}
              className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs flex flex-col sm:flex-row sm:items-start justify-between gap-2"
            >
              <div className="space-y-1">
                <div className="font-bold text-red-900">
                  {err.rule} ({err.affectedSection})
                  {renderSeverityAndOrigin(err)}
                </div>
                <div className="text-red-800">{err.description}</div>
                {err.exampleExcerpt && (
                  <div className="text-[11px] bg-white/80 border border-red-200 rounded px-2 py-1 text-slate-700 italic">
                    Excerpt: “{err.exampleExcerpt}”
                  </div>
                )}
                <div className="text-slate-700">
                  <strong>Recommended Fix:</strong> {err.recommendedFix}
                </div>
              </div>
              <button
                type="button"
                onClick={() =>
                  onJumpToStage(err.stage, {
                    moduleNumber: err.moduleNumber,
                    lessonId: err.lessonId,
                    reason: `${err.rule}: ${err.description}`,
                  })
                }
                className="px-3 py-1.5 rounded-lg bg-white border border-red-300 hover:border-accent text-primary text-[11px] font-bold flex items-center gap-1 shrink-0 cursor-pointer"
              >
                <span>Fix in Stage {err.stage}{err.moduleNumber ? ` · M${err.moduleNumber}` : ''}</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>
          ))}
        </section>
      )}

      {/* Advisory Warnings Panel (Non-Blocking) */}
      {activeWarnings.length > 0 && (
        <section className="bg-white border border-amber-200 rounded-xl p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-amber-900">
              Advisory & High-Priority Warnings ({activeWarnings.length})
            </h3>
            <span className="text-[11px] font-semibold text-amber-700">High/Medium/Low improvements</span>
          </div>
          <div className="space-y-2">
            {activeWarnings.map(w => (
              <div
                key={w.id}
                className="p-3 bg-amber-50/60 border border-amber-200 rounded-lg text-xs flex flex-col sm:flex-row sm:items-start justify-between gap-2"
              >
                <div className="space-y-1">
                  <div className="font-bold text-amber-950">
                    {w.rule} ({w.affectedSection})
                    {renderSeverityAndOrigin(w)}
                  </div>
                  <div className="text-amber-900">{w.description}</div>
                  {w.exampleExcerpt && (
                    <div className="text-[11px] bg-white/80 border border-amber-200 rounded px-2 py-1 text-slate-700 italic">
                      Excerpt: “{w.exampleExcerpt}”
                    </div>
                  )}
                  <div className="text-slate-600">
                    <strong>Suggestion:</strong> {w.recommendedFix}
                  </div>
                </div>
                {w.stage !== 6 && (
                  <button
                    type="button"
                    onClick={() =>
                      onJumpToStage(w.stage, {
                        moduleNumber: w.moduleNumber,
                        lessonId: w.lessonId,
                        reason: `${w.rule}: ${w.description}`,
                      })
                    }
                    className="px-2.5 py-1 rounded bg-white border border-amber-300 hover:border-accent text-primary text-[11px] font-bold shrink-0 cursor-pointer"
                  >
                    Review in Stage {w.stage} →
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Deterministic Accessibility & Technical Validation Pre-Audit Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Eye className="w-4 h-4 text-primary" />
              <h3 className="text-sm font-bold text-primary">
                Deterministic Accessibility & Readability Audit
              </h3>
            </div>
            <span className="text-xs font-mono font-bold text-primary">
              {liveAccessibility.scorePercent}% · {liveAccessibility.averageSentenceWords} words/sentence
            </span>
          </div>
          {liveAccessibility.limitationsNote && (
            <p className="text-[11px] text-slate-500 bg-surface p-2.5 rounded border border-slate-200 leading-relaxed">
              {liveAccessibility.limitationsNote}
            </p>
          )}
          <div className="space-y-2">
            {liveAccessibility.checks.map(chk => (
              <div
                key={chk.id}
                className="p-2.5 rounded-lg bg-surface border border-slate-200 text-xs space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-slate-800">{chk.label}</span>
                  <span
                    className={`font-bold uppercase text-[10px] ${
                      chk.status === 'pass'
                        ? 'text-emerald-700'
                        : chk.status === 'warning'
                        ? 'text-amber-700'
                        : 'text-red-700'
                    }`}
                  >
                    {chk.status}
                  </span>
                </div>
                <p className="text-slate-600">{chk.details}</p>
                {chk.affectedSections.length > 0 && (
                  <p className="text-[11px] text-slate-500">
                    Affected: {chk.affectedSections.slice(0, 4).join(', ')}
                    {chk.affectedSections.length > 4 ? '...' : ''}
                  </p>
                )}
                {chk.status !== 'pass' && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetStage: WorkflowStage = chk.id === 'acc-instructions' ? 4 : 5;
                      const modMatch = (chk.affectedSections[0] || '').match(/\b(?:Module|M)\s*(\d+)\b/i);
                      onJumpToStage(targetStage, {
                        moduleNumber: modMatch ? Number(modMatch[1]) : undefined,
                        reason: `${chk.label}: ${chk.details}`,
                      });
                    }}
                    className="mt-1 px-2.5 py-1 text-[11px] font-bold text-primary bg-white border border-slate-200 hover:border-accent rounded cursor-pointer"
                  >
                    Fix in Stage {chk.id === 'acc-instructions' ? 4 : 5} →
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>

        <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <FlaskConical className="w-4 h-4 text-primary" />
              <h3 className="text-sm font-bold text-primary">
                Technical & Source Verification Summary
              </h3>
            </div>
            <span className="text-xs font-mono font-bold text-primary">
              Alignment {liveAlignment.scorePercent}%
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2 text-center text-xs">
            <div className="p-2 rounded bg-emerald-50 border border-emerald-200">
              <div className="font-mono font-bold text-emerald-800">
                {liveTechnical.verifiedClaimsCount}
              </div>
              <div className="text-[10px] text-emerald-700">Verified Claims</div>
            </div>
            <div className="p-2 rounded bg-amber-50 border border-amber-200">
              <div className="font-mono font-bold text-amber-800">
                {liveTechnical.needsReviewClaimsCount}
              </div>
              <div className="text-[10px] text-amber-700">Needs SME Review</div>
            </div>
            <div className="p-2 rounded bg-red-50 border border-red-200">
              <div className="font-mono font-bold text-red-800">
                {liveTechnical.unsupportedClaimsCount}
              </div>
              <div className="text-[10px] text-red-700">Unsupported</div>
            </div>
          </div>
          <div className="space-y-2">
            {liveTechnical.checks.map(chk => (
              <div
                key={chk.id}
                className="p-2.5 rounded-lg bg-surface border border-slate-200 text-xs space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-slate-800">{chk.label}</span>
                  <span
                    className={`font-bold uppercase text-[10px] ${
                      chk.status === 'pass'
                        ? 'text-emerald-700'
                        : chk.status === 'warning'
                        ? 'text-amber-700'
                        : 'text-red-700'
                    }`}
                  >
                    {chk.status}
                  </span>
                </div>
                <p className="text-slate-600">{chk.details}</p>
                {chk.status !== 'pass' && chk.id !== 'tech-source-grounding' && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetStage: WorkflowStage =
                        chk.id === 'tech-metadata-tbc' ? 1 : 5;
                      const modMatch = (chk.affectedSections[0] || '').match(/\b(?:Module|M)\s*(\d+)\b/i);
                      onJumpToStage(targetStage, {
                        moduleNumber: modMatch ? Number(modMatch[1]) : undefined,
                        reason: `${chk.label}: ${chk.details}`,
                      });
                    }}
                    className="mt-1 px-2.5 py-1 text-[11px] font-bold text-primary bg-white border border-slate-200 hover:border-accent rounded cursor-pointer"
                  >
                    {chk.id === 'tech-metadata-tbc'
                      ? 'Confirm Metadata in Stage 1 →'
                      : 'Review in Stage 5 →'}
                  </button>
                )}
              </div>
            ))}
          </div>

          {activeInfo.length > 0 && (
            <div className="pt-2 border-t border-slate-100 space-y-1.5">
              <div className="text-[11px] font-bold text-slate-600 flex items-center gap-1">
                <Info className="w-3.5 h-3.5 text-primary" />
                <span>Informational Feedback</span>
              </div>
              {activeInfo.map(info => (
                <div key={info.id} className="text-[11px] text-slate-600 bg-slate-50 p-2 rounded border border-slate-200">
                  <strong>{info.rule}:</strong> {info.description}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Configurable Weights */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-primary">Configurable Dimension Weights</h3>
          <span
            className={`text-xs font-mono font-bold ${
              totalWeight === 100 ? 'text-emerald-700' : 'text-red-700'
            }`}
          >
            Total: {totalWeight}%
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {weights.map(w => (
            <div
              key={w.id}
              className="p-2.5 bg-surface border border-slate-200 rounded-lg flex items-center justify-between gap-2"
            >
              <span className="text-xs text-slate-700 font-medium">{w.label}</span>
              <input
                type="number"
                min={0}
                max={100}
                disabled={isReadOnly}
                value={w.weight}
                onChange={e =>
                  setWeights(prev =>
                    prev.map(x =>
                      x.id === w.id ? { ...x, weight: Number(e.target.value) || 0 } : x
                    )
                  )
                }
                className="w-16 px-2 py-1 text-xs font-mono bg-white border border-slate-200 rounded text-right disabled:bg-slate-100"
              />
            </div>
          ))}
        </div>
      </section>

      {errorMsg && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 space-y-1">
          <div className="flex items-center gap-2 font-semibold">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        </div>
      )}

      {partialResult && (
        <section className="p-4 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-bold text-amber-950">
              {partialResult.statusLabel}
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-amber-300 font-mono text-[11px] font-bold text-amber-900">
              {partialResult.failureCode}
            </span>
          </div>
          <p className="text-amber-900 leading-relaxed">
            Deterministic structural, constructive alignment, readability, and source checks completed below, but the 12-dimension AI evaluation could not finish ({partialResult.failureMessage}). No AI dimension scores were fabricated, course release remains gated until full QA completes, and{' '}
            {partialResult.preservedExistingQA
              ? 'your previous saved QA report and course content remain intact.'
              : 'your course content remains intact.'}
          </p>
          <div className="flex flex-wrap gap-2 text-[11px]">
            <span className="px-2 py-0.5 rounded bg-white border border-amber-200 font-semibold">
              Blocking Errors: {partialResult.blockingErrors.length}
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-amber-200 font-semibold">
              Warnings: {partialResult.warnings.length}
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-amber-200 font-semibold">
              Alignment: {partialResult.alignmentScorePercent}%
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-amber-200 font-semibold">
              Accessibility: {partialResult.accessibilityAudit.scorePercent}%
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-amber-200 font-semibold">
              {partialResult.retryable
                ? partialResult.retryAfterSeconds
                  ? `Retry Available (~${partialResult.retryAfterSeconds}s)`
                  : 'Retry Available'
                : 'Configuration Check Required Before Retry'}
            </span>
          </div>
        </section>
      )}

      {qa && (
        <>
          {/* Verdict Banner */}
          <section
            className={`p-5 rounded-xl border space-y-3 ${
              qa.verdict === 'PASS'
                ? 'bg-emerald-50 border-emerald-200'
                : qa.verdict === 'PASS WITH RECOMMENDATIONS'
                ? 'bg-blue-50 border-blue-200'
                : qa.verdict === 'REVISION REQUIRED'
                ? 'bg-amber-50 border-amber-200'
                : 'bg-red-50 border-red-200'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-base font-bold text-primary">
                QA Outcome: {qa.verdict} {isQaStale ? '(Outdated — Re-run Required)' : ''}
              </div>
              <div className="text-xl font-bold font-mono tabular-nums text-primary">
                {qa.weightedScore}%
              </div>
            </div>
            <p className="text-xs text-slate-800 leading-relaxed">{qa.verdictExplanation}</p>
            {qa.verificationSummary && (
              <div className="flex flex-wrap gap-2 text-[11px] pt-1">
                <span className="px-2 py-0.5 rounded bg-white/80 border border-slate-200 font-semibold text-slate-700">
                  Automated Checks: {qa.verificationSummary.automatedCount}
                </span>
                <span className="px-2 py-0.5 rounded bg-white/80 border border-emerald-200 font-semibold text-emerald-800">
                  Verified Sources: {qa.verificationSummary.externalVerifiedCount}
                </span>
                <span className="px-2 py-0.5 rounded bg-white/80 border border-amber-200 font-semibold text-amber-800">
                  Unverified Findings: {qa.verificationSummary.unverifiedCount}
                </span>
                <span className="px-2 py-0.5 rounded bg-white/80 border border-purple-200 font-semibold text-purple-800">
                  Requires Expert/Legal Review: {qa.verificationSummary.expertReviewRequiredCount}
                </span>
              </div>
            )}
            {qa.humanReviewRequirements && qa.humanReviewRequirements.length > 0 && (
              <div className="p-3 bg-white/80 border border-slate-200 rounded-lg text-[11px] text-slate-700 space-y-1">
                <div className="font-bold text-primary">Required Human & Specialist Reviews</div>
                <ul className="list-disc pl-4 space-y-0.5">
                  {qa.humanReviewRequirements.map((req, idx) => (
                    <li key={idx}>{req}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* Prominent One-Click Quality Improvement Bar directly inside QA Outcome Card */}
            <div className="pt-3 border-t border-slate-200/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs text-slate-800 space-y-0.5">
                <div className="font-bold text-primary">
                  {isReadOnly
                    ? 'Read-Only Access — Quality Optimisation Requires Author, Reviewer, or Admin Role'
                    : qa.weightedScore >= 90
                    ? `Strong Automated Score (${qa.weightedScore}%) — Polish Remaining Automated Items`
                    : `One-Click Course Quality Optimisation (Target: 90%–100%)`}
                </div>
                <p className="text-[11px] text-slate-600 leading-relaxed">
                  {isReadOnly
                    ? 'Switch to an Author, Reviewer, or Company Admin account to run automated course quality optimisation.'
                    : 'Automatically reconciles course duration, upgrades measurable learning outcomes, balances assessments & marking guides, strengthens weak lessons, and re-runs full QA across stages—without fabricating sources or altering existing governance sign-offs.'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {isOptimizing && (
                  <button
                    type="button"
                    onClick={handleCancelOptimization}
                    className="px-3 py-2.5 rounded-lg bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 text-xs font-bold cursor-pointer"
                  >
                    Stop &amp; Keep Fixes
                  </button>
                )}
                <button
                  type="button"
                  disabled={isReadOnly || isOptimizing || isRunning || isRemediating || totalWeight !== 100}
                  onClick={() => void handleOptimizeTo100()}
                  className="px-5 py-2.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 disabled:cursor-not-allowed text-white border-b-2 border-emerald-950 text-xs font-extrabold tracking-wide flex items-center gap-2 shadow-sm cursor-pointer"
                >
                  {isOptimizing ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Sparkles className="w-4 h-4" />
                  )}
                  <span>
                    {isOptimizing
                      ? `IMPROVING COURSE (CYCLE ${optimizeCycle}/3)...`
                      : 'IMPROVE COURSE TO 100%'}
                  </span>
                </button>
              </div>
            </div>
          </section>

          {/* Live Optimisation Progress & Course Quality Improvement Report directly below QA Outcome */}
          <div id="qa-optimizer-panel">
            <CourseQualityOptimizerPanel
              isOptimizing={isOptimizing}
              activePhase={optimizePhase}
              currentCycle={optimizeCycle}
              maxCycles={3}
              report={optimizationReport}
              errorMsg={optimizationError}
              onCancel={handleCancelOptimization}
              onRetryFailedItems={itemIds => void handleOptimizeTo100(itemIds)}
              onRunAgain={() => void handleOptimizeTo100()}
            />
          </div>

          {/* Dimension Breakdown */}
          <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <h3 className="text-sm font-bold text-primary">Dimension Audit Breakdown</h3>
            <div className="space-y-3">
              {qa.dimensions.map(dim => (
                <div key={dim.id} className="border border-slate-200 rounded-lg p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-bold text-primary">
                      {dim.label} (Weight {dim.weight}%)
                    </span>
                    <span className="text-sm font-mono font-bold tabular-nums text-primary">
                      {dim.score}%
                    </span>
                  </div>
                  {dim.supportingEvidence.length > 0 && (
                    <div className="text-xs text-slate-600">
                      <strong>Evidence:</strong> {dim.supportingEvidence.join(' · ')}
                    </div>
                  )}
                  {dim.weaknesses.length > 0 && (
                    <div className="text-xs text-amber-800">
                      <strong>Weaknesses:</strong> {dim.weaknesses.join(' · ')}
                    </div>
                  )}
                  {dim.recommendedCorrections.length > 0 && (
                    <div className="text-xs text-primary flex flex-wrap items-center justify-between gap-2">
                      <span>
                        <strong>Recommended Correction:</strong>{' '}
                        {dim.recommendedCorrections.join(' · ')}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const targetStage = resolveDimensionStage(dim.id);
                          const modMatch = (dim.affectedSections[0] || '').match(/\b(?:Module|M)\s*(\d+)\b/i);
                          onJumpToStage(targetStage, {
                            moduleNumber: modMatch ? Number(modMatch[1]) : undefined,
                            reason: `${dim.label} (${dim.score}%): ${
                              dim.recommendedCorrections[0] || dim.weaknesses[0] || ''
                            }`,
                          });
                        }}
                        className="px-2.5 py-1 text-[11px] font-bold bg-surface border border-slate-200 rounded hover:border-accent cursor-pointer"
                      >
                        Edit in Stage {resolveDimensionStage(dim.id)} →
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>

          {/* Creator / Team QA Review & Sign-Off */}
          <section
            ref={governanceSectionRef}
            className="bg-white border border-slate-200 border-t-[3px] border-t-accent rounded-xl p-5 space-y-4"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-accent-ink" />
                <div>
                  <h3 className="text-sm font-bold text-primary">
                    Course QA Sign-Off &amp; Release Approval
                  </h3>
                  <p className="text-xs text-slate-500">
                    The course creator—or any team member—can review and approve these QA checks using their verified session account.
                  </p>
                </div>
              </div>
              {isCompleted ? (
                <span className="px-2.5 py-1 rounded bg-emerald-100 border border-emerald-300 text-emerald-900 text-[11px] font-bold flex items-center gap-1 shrink-0">
                  <Lock className="w-3.5 h-3.5" />
                  <span>QA Sign-Off Locked (Completed)</span>
                </span>
              ) : !isReadOnly && !allThreeRolesApproved && perms.canApproveGovernance ? (
                <button
                  type="button"
                  disabled={govBusyRole !== null || isCompleting}
                  onClick={() => void handleApproveAllGovernanceChecks()}
                  className="px-3.5 py-2 rounded-lg bg-primary hover:bg-primary-dark disabled:opacity-60 text-primary-contrast border-b-2 border-accent text-xs font-bold flex items-center gap-1.5 shrink-0 cursor-pointer"
                >
                  {govBusyRole === 'all' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-accent" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5 text-accent" />
                  )}
                  <span>Approve All Checks as {currentUserName || 'Course Creator'}</span>
                </button>
              ) : null}
            </div>

            {!perms.canApproveGovernance && !isCompleted && (
              <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900">
                Viewer accounts have read-only access and cannot sign off or publish courses.
              </div>
            )}

            <div className="space-y-3">
              {ROLE_DEFINITIONS.map(roleDef => {
                const record = roles[roleDef.key];
                const isApproved = isRoleSignedHuman(record);
                const isRejected = record.status === 'rejected';
                const assignedList = eligibleReviewers.filter(r =>
                  r.governanceRoles.includes(roleDef.govRole)
                );
                const userAuthorisedForRole =
                  !isReadOnly &&
                  canApproveGovernanceRole(activeRole, activeGovernanceRoles, roleDef.govRole);
                const approvedByOtherUser =
                  isApproved &&
                  Boolean(currentUserId && record.reviewerUserId && record.reviewerUserId !== currentUserId);
                const isSignedByMe =
                  isApproved && Boolean(currentUserId && record.reviewerUserId === currentUserId);
                const isBusy = govBusyRole === roleDef.govRole || govBusyRole === 'all';

                return (
                  <div
                    key={roleDef.key}
                    className={`p-4 rounded-lg border space-y-2.5 ${
                      isApproved
                        ? 'bg-emerald-50/50 border-emerald-200'
                        : isRejected
                        ? 'bg-red-50/50 border-red-200'
                        : 'bg-surface border-slate-200'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-bold text-primary">{roleDef.title}</span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase border ${
                              isApproved
                                ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                : isRejected
                                ? 'bg-red-100 text-red-800 border-red-300'
                                : 'bg-white text-slate-600 border-slate-300'
                            }`}
                          >
                            {isApproved ? 'Approved' : isRejected ? 'Revision Flagged' : 'Pending'}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500">{roleDef.scope}</div>
                        {assignedList.length > 0 && (
                          <div className="text-[11px] text-slate-500">
                            <strong>Eligible Reviewers:</strong>{' '}
                            {assignedList.map(r => r.fullName).join(', ')}
                          </div>
                        )}
                      </div>

                      {!isCompleted && !isReadOnly && (
                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          {isSignedByMe ? (
                            <button
                              type="button"
                              disabled={govBusyRole !== null}
                              onClick={() => void handleRevokeGovernanceDecision(roleDef.key)}
                              className="px-3 py-1.5 rounded-lg bg-white border border-slate-300 hover:border-red-400 text-slate-700 hover:text-red-700 text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                            >
                              {isBusy ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <RotateCcw className="w-3.5 h-3.5" />
                              )}
                              <span>Revoke My Approval</span>
                            </button>
                          ) : userAuthorisedForRole ? (
                            <>
                              <button
                                type="button"
                                disabled={govBusyRole !== null || approvedByOtherUser}
                                onClick={() =>
                                  void handleSubmitGovernanceDecision(roleDef.key, 'approved')
                                }
                                className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-dark disabled:opacity-45 text-primary-contrast border-b-2 border-accent text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                              >
                                {isBusy ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin text-accent" />
                                ) : (
                                  <CheckCircle2 className="w-3.5 h-3.5 text-accent" />
                                )}
                                <span>Approve as {currentUserName || 'Course Creator'}</span>
                              </button>
                              <button
                                type="button"
                                disabled={govBusyRole !== null || approvedByOtherUser}
                                onClick={() =>
                                  void handleSubmitGovernanceDecision(roleDef.key, 'rejected')
                                }
                                className="px-2.5 py-1.5 rounded-lg bg-white border border-red-300 hover:bg-red-50 disabled:opacity-45 text-red-700 text-xs font-bold flex items-center gap-1 cursor-pointer"
                              >
                                <XCircle className="w-3.5 h-3.5" />
                                <span>Flag Revision</span>
                              </button>
                            </>
                          ) : (
                            <span className="px-2.5 py-1 rounded bg-slate-100 border border-slate-200 text-[11px] font-semibold text-slate-600">
                              Read-only viewer
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    {isApproved || isRejected ? (
                      <div className="p-2.5 bg-white border border-slate-200 rounded text-xs flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="font-bold text-primary">
                            {isApproved ? 'Approved by:' : 'Reviewed by:'}{' '}
                            {record.reviewerName}
                          </span>
                          {record.notes && (
                            <div className="text-[11px] text-slate-600 mt-0.5">
                              Notes: {record.notes}
                            </div>
                          )}
                        </div>
                        {record.signedOffAt && (
                          <span className="text-[11px] text-slate-500 tabular-nums">
                            {new Date(record.signedOffAt).toLocaleString('en-ZA')}
                          </span>
                        )}
                      </div>
                    ) : userAuthorisedForRole && !isCompleted && !isReadOnly ? (
                      <input
                        type="text"
                        disabled={govBusyRole !== null}
                        value={roleNotes[roleDef.key]}
                        onChange={e =>
                          setRoleNotes(prev => ({ ...prev, [roleDef.key]: e.target.value }))
                        }
                        placeholder="Optional review notes..."
                        className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded disabled:bg-slate-100"
                      />
                    ) : null}

                    {approvedByOtherUser && !isSignedByMe && userAuthorisedForRole && !isCompleted && (
                      <div className="text-[11px] text-slate-600">
                        This check is currently approved by <strong>{record.reviewerName}</strong>. Only that reviewer may revoke their approval.
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {serverApprovals.length > 0 && (
              <div className="text-[11px] text-slate-500">
                Active review records synced: {serverApprovals.filter(a => a.active).length} check(s).
              </div>
            )}

            <div className="space-y-3 pt-2 border-t border-slate-100">
              {/* Release Gate Checklist */}
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span
                  className={`px-2 py-1 rounded border font-semibold ${
                    !isQaStale
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : 'bg-amber-50 border-amber-200 text-amber-800'
                  }`}
                >
                  {!isQaStale ? '✓ QA Up-to-Date' : '⟳ QA Outdated (Re-run)'}
                </span>
                <span
                  className={`px-2 py-1 rounded border font-semibold ${
                    activeBlockingErrors.length === 0 && qa.verdict !== 'FAIL'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : 'bg-red-50 border-red-200 text-red-800'
                  }`}
                >
                  {activeBlockingErrors.length === 0 && qa.verdict !== 'FAIL'
                    ? '✓ Zero Blocking Errors'
                    : `✕ ${activeBlockingErrors.length || 1} Blocking Error(s)`}
                </span>
                <span
                  className={`px-2 py-1 rounded border font-semibold ${
                    allThreeRolesApproved
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : 'bg-slate-50 border-slate-200 text-slate-600'
                  }`}
                >
                  {allThreeRolesApproved
                    ? '✓ QA Sign-Off Complete'
                    : '○ Will Auto-Sign Off on Release'}
                </span>
              </div>

              {releaseFeedback && (
                <div className="p-3 bg-amber-50 border border-amber-300 rounded-lg text-xs text-amber-900 font-medium">
                  {releaseFeedback}
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <span className="text-xs text-slate-500">
                  {isCompleted
                    ? 'Course is formally completed and ready in Stage 7 Publish.'
                    : isReadOnly
                    ? 'Viewer accounts cannot approve or release courses.'
                    : activeBlockingErrors.length > 0 || (qa && !isQaStale && qa.verdict === 'FAIL')
                    ? 'Release is blocked until all blocking errors are fixed and QA re-runs.'
                    : isQaStale
                    ? 'Zero live blocking errors — click "Refresh QA, Approve & Continue to Stage 7 Publish" to refresh QA, sign off, and publish in one step.'
                    : allThreeRolesApproved
                    ? 'All blocking checks passed and QA review is signed off. Ready for Stage 7 release.'
                    : 'All blocking checks passed. Click "Approve QA & Continue to Stage 7 Publish" to sign off and publish.'}
                </span>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {activeBlockingErrors.length > 0 && !isReadOnly && (
                    <button
                      type="button"
                      onClick={() =>
                        onJumpToStage(activeBlockingErrors[0].stage, {
                          moduleNumber: activeBlockingErrors[0].moduleNumber,
                          reason: `${activeBlockingErrors[0].rule}: ${activeBlockingErrors[0].description}`,
                        })
                      }
                      className="px-4 py-2.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      <span>
                        Go Fix Blocking Issue (Stage {activeBlockingErrors[0].stage})
                      </span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {isStage7Ready && !isCompleted && (
                    <button
                      type="button"
                      onClick={() => onProceedToPublish(false)}
                      className="px-4 py-2.5 rounded-lg bg-white border border-slate-300 hover:border-accent text-primary text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      <span>Open Stage 7 (Draft Exports)</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {!isReadOnly && (
                    <button
                      type="button"
                      disabled={isCompleting || isRunning || govBusyRole !== null}
                      aria-disabled={isReleaseBlocked}
                      onClick={() => void handleReleaseCourse()}
                      className={`px-5 py-2.5 rounded-lg text-xs font-bold flex items-center gap-2 transition-colors cursor-pointer ${
                        isReleaseBlocked
                          ? 'bg-slate-400 hover:bg-slate-500 text-white opacity-85'
                          : 'bg-primary hover:bg-primary-dark text-primary-contrast border-b-2 border-accent'
                      }`}
                    >
                      {isCompleting || (isRunning && !isReleaseBlocked) ? (
                        <Loader2 className="w-4 h-4 animate-spin text-accent" />
                      ) : (
                        <CheckCircle2 className="w-4 h-4 text-accent" />
                      )}
                      <span>
                        {isCompleted
                          ? 'Continue to Stage 7 Publish'
                          : isCompleting
                          ? 'Completing & Publishing...'
                          : isRunning && canAutoRefreshAndPublish
                          ? 'Refreshing QA & Publishing...'
                          : canAutoRefreshAndPublish
                          ? 'Refresh QA, Approve & Continue to Stage 7 Publish'
                          : allThreeRolesApproved
                          ? 'Release Course & Continue to Stage 7 Publish'
                          : 'Approve QA & Continue to Stage 7 Publish'}
                      </span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
};
