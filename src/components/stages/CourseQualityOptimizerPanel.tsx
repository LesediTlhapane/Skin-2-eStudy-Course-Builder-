import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Loader2,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type {
  CourseQualityOptimizationReport,
  OptimizationPhase,
} from '../../types';
import { DEFAULT_QA_WEIGHTS } from '../../data/templates';

interface CourseQualityOptimizerPanelProps {
  isOptimizing: boolean;
  activePhase: OptimizationPhase;
  currentCycle: number;
  maxCycles: number;
  report: CourseQualityOptimizationReport | null;
  errorMsg: string | null;
  onCancel: () => void;
  onRetryFailedItems: (itemIds: string[]) => void;
  onRunAgain: () => void;
}

const PROGRESS_STEPS: Array<{ id: OptimizationPhase; label: string }> = [
  { id: 'analysing', label: 'Analysing course' },
  { id: 'identifying_weaknesses', label: 'Identifying weaknesses' },
  { id: 'repairing_content', label: 'Repairing course content' },
  { id: 'correcting_assessments', label: 'Correcting assessments' },
  { id: 'verifying_sources', label: 'Verifying source references' },
  { id: 'checking_alignment', label: 'Checking cross-stage alignment' },
  { id: 'running_final_qa', label: 'Running final QA' },
];

export const CourseQualityOptimizerPanel: React.FC<CourseQualityOptimizerPanelProps> = ({
  isOptimizing,
  activePhase,
  currentCycle,
  maxCycles,
  report,
  errorMsg,
  onCancel,
  onRetryFailedItems,
  onRunAgain,
}) => {
  const [showChanges, setShowChanges] = useState(false);
  const [showDimensions, setShowDimensions] = useState(false);

  if (!isOptimizing && !report && !errorMsg) {
    return null;
  }

  const activeStepIndex = PROGRESS_STEPS.findIndex(s => s.id === activePhase);
  const isCompletedState = !isOptimizing && Boolean(report);

  const readinessBadgeClass =
    report?.publicationReadiness === 'PUBLICATION_READY_100'
      ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
      : report?.publicationReadiness === 'AWAITING_HUMAN_VERIFICATION'
      ? 'bg-amber-50 border-amber-300 text-amber-950'
      : report?.publicationReadiness === 'BLOCKED_CRITICAL_ISSUES'
      ? 'bg-red-50 border-red-300 text-red-900'
      : 'bg-slate-100 border-slate-300 text-slate-900';

  const retryableFailedIds = (report?.failedItems || [])
    .filter(item => item.retryable !== false)
    .map(item => item.itemId);

  return (
    <section
      aria-label="Course Quality Optimisation Dashboard"
      className="bg-white border border-slate-200 border-t-[3px] border-t-accent rounded-xl p-5 space-y-4 shadow-sm"
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-accent-ink" />
            <h3 className="text-sm font-bold text-primary">
              Course Quality Optimisation Dashboard
            </h3>
            {isOptimizing && (
              <span className="px-2 py-0.5 rounded bg-accent-tint border border-accent-border text-primary text-[11px] font-bold font-mono">
                Cycle {currentCycle} of {maxCycles}
              </span>
            )}
          </div>
          <p className="text-xs text-slate-500">
            Deterministic-first cross-stage repair + granular AI optimisation across all 12 QA dimensions with honest reassessment.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {isOptimizing ? (
            <button
              type="button"
              onClick={onCancel}
              className="px-3 py-1.5 rounded-lg border border-red-300 bg-red-50 hover:bg-red-100 text-red-800 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <XCircle className="w-3.5 h-3.5" />
              <span>Cancel (Keep Completed Repairs)</span>
            </button>
          ) : (
            <>
              {retryableFailedIds.length > 0 && (
                <button
                  type="button"
                  onClick={() => onRetryFailedItems(retryableFailedIds)}
                  className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Retry Failed Items Only ({retryableFailedIds.length})</span>
                </button>
              )}
              {report && report.currentScore < 100 && report.issuesRemaining > 0 && (
                <button
                  type="button"
                  onClick={onRunAgain}
                  className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-dark text-primary-contrast text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5 text-accent" />
                  <span>Run Another Optimisation Cycle</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Live 7-Step Progress Bar */}
      {isOptimizing && (
        <div className="p-3.5 rounded-lg bg-surface border border-slate-200 space-y-2.5">
          <div className="flex items-center justify-between text-xs font-semibold text-primary">
            <span className="flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-accent-ink" />
              <span>
                Running Cycle {currentCycle}/{maxCycles}:{' '}
                {PROGRESS_STEPS[Math.max(0, activeStepIndex)]?.label || 'Optimising course...'}
              </span>
            </span>
            <span className="text-[11px] text-slate-500">
              Completed repairs are preserved automatically after each cycle
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
            {PROGRESS_STEPS.map((step, idx) => {
              const isDone = activeStepIndex > idx;
              const isCurrent = activeStepIndex === idx;
              return (
                <div
                  key={step.id}
                  className={`px-2.5 py-1.5 rounded border text-[11px] font-semibold flex items-center gap-1.5 ${
                    isDone
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : isCurrent
                      ? 'bg-accent-tint border-accent-border text-primary'
                      : 'bg-white border-slate-200 text-slate-500'
                  }`}
                >
                  {isDone ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  ) : isCurrent ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-accent-ink shrink-0" />
                  ) : (
                    <Clock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  )}
                  <span className="truncate">{step.label}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="p-3 rounded-lg bg-amber-50 border border-amber-300 text-xs text-amber-950 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
          <div>
            <p className="font-bold">Optimisation interrupted — existing &amp; completed repairs were preserved.</p>
            <p className="mt-0.5 text-amber-900">{errorMsg}</p>
          </div>
        </div>
      )}

      {/* Dashboard Metrics & Final Course Quality Improvement Report */}
      {report && (
        <div className="space-y-4">
          {/* Top Metric Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
            <div className="p-3 rounded-lg bg-surface border border-slate-200">
              <div className="text-[11px] font-semibold text-slate-500">Original QA Score</div>
              <div className="text-lg font-bold font-mono text-slate-800 mt-0.5">
                {report.originalScore}%
              </div>
            </div>
            <div className="p-3 rounded-lg bg-surface border border-slate-200">
              <div className="text-[11px] font-semibold text-slate-500">
                {isCompletedState ? 'Final QA Score' : 'Current QA Score'}
              </div>
              <div className="text-lg font-bold font-mono text-primary mt-0.5">
                {report.currentScore}%
              </div>
            </div>
            <div className="p-3 rounded-lg bg-surface border border-slate-200">
              <div className="text-[11px] font-semibold text-slate-500">Improvement</div>
              <div
                className={`text-lg font-bold font-mono mt-0.5 ${
                  report.improvementPoints > 0
                    ? 'text-emerald-700'
                    : report.improvementPoints < 0
                    ? 'text-red-700'
                    : 'text-slate-700'
                }`}
              >
                {report.improvementPoints >= 0 ? `+${report.improvementPoints}` : report.improvementPoints} pts
              </div>
            </div>
            <div className="p-3 rounded-lg bg-surface border border-slate-200">
              <div className="text-[11px] font-semibold text-slate-500">Cycles Completed</div>
              <div className="text-lg font-bold font-mono text-slate-800 mt-0.5">
                {report.cyclesCompleted} / {report.maxCycles}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-surface border border-slate-200">
              <div className="text-[11px] font-semibold text-slate-500">Issues Corrected</div>
              <div className="text-lg font-bold font-mono text-emerald-700 mt-0.5">
                {report.issuesCorrected}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-surface border border-slate-200">
              <div className="text-[11px] font-semibold text-slate-500">Human Verification</div>
              <div className="text-lg font-bold font-mono text-amber-800 mt-0.5">
                {report.humanVerificationRequired}
              </div>
            </div>
          </div>

          {/* Publication Readiness vs Automated Score vs External Requirements */}
          <div className={`p-3.5 rounded-lg border flex flex-col md:flex-row md:items-center justify-between gap-3 ${readinessBadgeClass}`}>
            <div className="flex items-start gap-2.5">
              {report.publicationReadiness === 'PUBLICATION_READY_100' ? (
                <ShieldCheck className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
              ) : (
                <ShieldAlert className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
              )}
              <div className="space-y-0.5">
                <div className="text-xs font-bold tracking-wide uppercase">
                  Publication Readiness: {report.publicationReadinessLabel}
                </div>
                <p className="text-xs opacity-90">
                  Automated Quality Score: <strong className="font-mono">{report.automatedQualityScore}%</strong> ·
                  Overall Weighted QA Score: <strong className="font-mono">{report.currentScore}%</strong>
                  {report.publicationReadiness === 'AWAITING_HUMAN_VERIFICATION' &&
                    ' — Automated repairs completed, but genuine 100% certification requires human source/SME/governance verification.'}
                </p>
              </div>
            </div>
            {report.providersUsed.length > 0 && (
              <div className="text-[11px] font-mono opacity-80 shrink-0">
                Providers used: {report.providersUsed.map(p => p.toUpperCase()).join(', ')}
              </div>
            )}
          </div>

          {/* Structured Course Quality Improvement Report Table */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 text-xs font-bold text-primary">
                Course Quality Improvement Report
              </div>
              <table className="w-full text-xs">
                <tbody className="divide-y divide-slate-100">
                  <tr>
                    <td className="px-3.5 py-2 text-slate-600 font-medium">Original QA score</td>
                    <td className="px-3.5 py-2 font-mono font-bold text-right text-slate-800">
                      {report.originalScore}%
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3.5 py-2 text-slate-600 font-medium">Final QA score</td>
                    <td className="px-3.5 py-2 font-mono font-bold text-right text-primary">
                      {report.currentScore}%
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3.5 py-2 text-slate-600 font-medium">Issues identified</td>
                    <td className="px-3.5 py-2 font-mono font-bold text-right text-slate-800">
                      {report.issuesIdentified}
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3.5 py-2 text-slate-600 font-medium">Issues corrected</td>
                    <td className="px-3.5 py-2 font-mono font-bold text-right text-emerald-700">
                      {report.issuesCorrected}
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3.5 py-2 text-slate-600 font-medium">Issues remaining (automated)</td>
                    <td className="px-3.5 py-2 font-mono font-bold text-right text-slate-800">
                      {report.issuesRemaining}
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3.5 py-2 text-slate-600 font-medium">Human verification required</td>
                    <td className="px-3.5 py-2 font-mono font-bold text-right text-amber-800">
                      {report.humanVerificationRequired}
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3.5 py-2 text-slate-600 font-medium">Publication readiness</td>
                    <td className="px-3.5 py-2 font-bold text-right text-primary">
                      {report.publicationReadinessLabel}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* Outstanding Human Evidence & External Approval Requirements */}
            <div className="border border-slate-200 rounded-lg p-3.5 space-y-3 bg-surface">
              <div className="text-xs font-bold text-primary">
                Evidence &amp; External Verification Requirements
              </div>
              {report.outstandingEvidenceRequirements.length === 0 &&
              report.externalApprovalRequirements.length === 0 ? (
                <div className="text-xs text-emerald-800 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>All source verification and governance confirmation requirements are satisfied.</span>
                </div>
              ) : (
                <div className="space-y-2.5 text-xs">
                  {report.outstandingEvidenceRequirements.length > 0 && (
                    <div className="space-y-1">
                      <div className="font-bold text-amber-900">Outstanding Evidence Requirements</div>
                      <ul className="list-disc pl-4 space-y-1 text-slate-700">
                        {report.outstandingEvidenceRequirements.map((req, idx) => (
                          <li key={idx}>{req}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {report.externalApprovalRequirements.length > 0 && (
                    <div className="space-y-1">
                      <div className="font-bold text-amber-900">External Approval Requirements</div>
                      <ul className="list-disc pl-4 space-y-1 text-slate-700">
                        {report.externalApprovalRequirements.map((req, idx) => (
                          <li key={idx}>{req}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {report.failedItems.length > 0 && (
                <div className="pt-2 border-t border-slate-200 space-y-1.5">
                  <div className="text-xs font-bold text-red-800">
                    Unresolved / Failed Repair Items ({report.failedItems.length})
                  </div>
                  <ul className="space-y-1 text-[11px] text-slate-700">
                    {report.failedItems.slice(0, 5).map(fi => (
                      <li key={fi.itemId} className="flex items-start justify-between gap-2">
                        <span className="font-semibold">{fi.label}</span>
                        <span className="text-red-700 text-right">{fi.reason || 'Provider timeout/limit'}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>

          {/* Expandable 12-Dimension Score Delta Breakdown */}
          <div className="border border-slate-200 rounded-lg overflow-hidden">
            <button
              type="button"
              onClick={() => setShowDimensions(v => !v)}
              className="w-full px-3.5 py-2.5 bg-slate-50 hover:bg-slate-100 flex items-center justify-between text-xs font-bold text-primary cursor-pointer"
            >
              <span>Inspect 12 QA Dimension Scores (Before vs After)</span>
              {showDimensions ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>
            {showDimensions && (
              <div className="p-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 text-xs">
                {DEFAULT_QA_WEIGHTS.map(w => {
                  const before = report.dimensionScoresBefore[w.id] ?? 0;
                  const after = report.dimensionScoresAfter[w.id] ?? 0;
                  const delta = after - before;
                  return (
                    <div
                      key={w.id}
                      className="p-2.5 rounded border border-slate-200 bg-white flex items-center justify-between gap-2"
                    >
                      <span className="font-semibold text-slate-700 truncate">{w.label}</span>
                      <span className="font-mono text-[11px] shrink-0">
                        <span className="text-slate-500">{before}%</span>
                        {' → '}
                        <strong className={after >= 95 ? 'text-emerald-700' : 'text-primary'}>
                          {after}%
                        </strong>
                        {delta !== 0 && (
                          <span
                            className={`ml-1 font-bold ${
                              delta > 0 ? 'text-emerald-600' : 'text-red-600'
                            }`}
                          >
                            ({delta > 0 ? `+${delta}` : delta})
                          </span>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Expandable Inspectable Change Log */}
          <div className="border border-slate-200 rounded-lg overflow-hidden">
            <button
              type="button"
              onClick={() => setShowChanges(v => !v)}
              className="w-full px-3.5 py-2.5 bg-slate-50 hover:bg-slate-100 flex items-center justify-between text-xs font-bold text-primary cursor-pointer"
            >
              <span>Inspect Changes Made to Course ({report.changeLog.length})</span>
              {showChanges ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>
            {showChanges && (
              <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
                {report.changeLog.length === 0 ? (
                  <div className="p-3 text-xs text-slate-500">
                    No automated edits were required — only external human verification items remain.
                  </div>
                ) : (
                  report.changeLog.map(chg => (
                    <div key={chg.id} className="p-3 text-xs space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-primary">
                          Stage {chg.stage} · {chg.targetLabel}
                        </span>
                        <span className="flex items-center gap-1.5 text-[11px]">
                          <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-mono">
                            Cycle {chg.cycle}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded font-semibold ${
                              chg.repairedBy === 'deterministic'
                                ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                : 'bg-accent-tint text-primary border border-accent-border'
                            }`}
                          >
                            {chg.repairedBy === 'deterministic' ? 'Deterministic (0 tokens)' : 'Targeted AI Repair'}
                          </span>
                        </span>
                      </div>
                      <p className="text-slate-600">{chg.summary}</p>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
