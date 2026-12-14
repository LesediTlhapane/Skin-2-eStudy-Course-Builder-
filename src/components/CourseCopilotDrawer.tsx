import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  FileText,
  Loader2,
  RefreshCw,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  AIProvider,
  CopilotMessage,
  CopilotProposedChange,
  CourseProject,
  SelectedTextContext,
  WorkflowStage,
} from '../types';
import {
  apiFetchWithAiBackup,
  cancelActiveAiOperation,
  compactProjectForApi,
  compactProjectForStage5Targeted,
  formatAiErrorMessage,
  getAiExecutionMode,
  submitAiJobAndWait,
} from '../utils/apiClient';
import {
  buildLocalBlockerActionProposals,
  isBlockerFixPrompt,
  resolveProposalTargetLocation,
  runLocalDeterministicBlockerFix,
  type ApplyProposalResult,
} from '../utils/copilotApply';
import { runStructuralAndConsistencyAudit } from '../utils/courseValidation';
import {
  applyRegeneratedStage5ItemToProject,
  getRemainingBlockersForStage5Target,
} from '../utils/stage5QuickFixes';

interface CourseCopilotDrawerProps {
  isOpen: boolean;
  project: CourseProject;
  selectedProvider: AIProvider;
  selectedModel: string;
  selectedTextContext?: SelectedTextContext | null;
  queuedSelectionPrompt?: {
    ctx: SelectedTextContext;
    prompt: string;
    nonce: number;
  } | null;
  onClearSelectedTextContext?: () => void;
  onClose: () => void;
  onApplyProposedChange: (proposal: CopilotProposedChange) => ApplyProposalResult;
  onApplyProjectUpdate?: (nextProject: CourseProject, summary: string) => void;
  onApplySelectedTextReplacement?: (
    ctx: SelectedTextContext,
    replacementText: string
  ) => { applied: boolean; detail: string };
  onApplyRegeneratedSection: (params: {
    targetType: 'lesson' | 'scenario' | 'case_study' | 'knowledge_check';
    moduleId: string;
    targetId: string;
    updatedItem: any;
    title: string;
  }) => void;
  onNavigateToSection: (
    stage: WorkflowStage,
    context?: { moduleNumber?: number; reason?: string }
  ) => void;
}

const REGENERABLE_STAGE5_TYPES = new Set([
  'lesson',
  'scenario',
  'case_study',
  'knowledge_check',
]);

function findStage5Target(
  project: CourseProject,
  prop: CopilotProposedChange
): {
  targetType: 'lesson' | 'scenario' | 'case_study' | 'knowledge_check';
  moduleId: string;
  targetId: string;
  moduleNumber: number;
} | null {
  if (!REGENERABLE_STAGE5_TYPES.has(prop.targetType)) return null;
  const targetType = prop.targetType as
    | 'lesson'
    | 'scenario'
    | 'case_study'
    | 'knowledge_check';
  const loc = resolveProposalTargetLocation(project, prop);
  const tid = (prop.targetId || '').trim().toLowerCase();
  const titleNorm = prop.title.trim().toLowerCase();

  const orderedMods =
    loc.moduleId || loc.moduleNumber
      ? [
          ...project.content.modules.filter(
            m => m.moduleId === loc.moduleId || m.moduleNumber === loc.moduleNumber
          ),
          ...project.content.modules.filter(
            m => m.moduleId !== loc.moduleId && m.moduleNumber !== loc.moduleNumber
          ),
        ]
      : project.content.modules;

  for (const mod of orderedMods) {
    if (targetType === 'lesson') {
      const hit = mod.lessons.find(
        l =>
          (tid &&
            (l.id.toLowerCase() === tid ||
              (l.lessonPlanId && l.lessonPlanId.toLowerCase() === tid) ||
              l.title.toLowerCase() === tid)) ||
          (l.title.length >= 6 && titleNorm.includes(l.title.toLowerCase()))
      );
      if (hit) {
        return { targetType, moduleId: mod.moduleId, targetId: hit.id, moduleNumber: mod.moduleNumber };
      }
    } else if (targetType === 'scenario') {
      const hit =
        mod.scenarios.find(
          s =>
            (tid && s.id.toLowerCase() === tid) ||
            (s.title.length >= 5 && titleNorm.includes(s.title.toLowerCase()))
        ) || (mod.moduleId === loc.moduleId && mod.scenarios.length === 1 ? mod.scenarios[0] : undefined);
      if (hit) {
        return { targetType, moduleId: mod.moduleId, targetId: hit.id, moduleNumber: mod.moduleNumber };
      }
    } else if (targetType === 'case_study') {
      const hit =
        mod.workplaceCaseStudies.find(
          c =>
            (tid && c.id.toLowerCase() === tid) ||
            (c.title.length >= 5 && titleNorm.includes(c.title.toLowerCase()))
        ) ||
        (mod.moduleId === loc.moduleId && mod.workplaceCaseStudies.length === 1
          ? mod.workplaceCaseStudies[0]
          : undefined);
      if (hit) {
        return { targetType, moduleId: mod.moduleId, targetId: hit.id, moduleNumber: mod.moduleNumber };
      }
    } else if (targetType === 'knowledge_check') {
      const hit = mod.knowledgeChecks.find(
        k =>
          (tid && (k.id.toLowerCase() === tid || k.outcomeCode.toLowerCase() === tid)) ||
          (k.question && titleNorm.includes(k.question.slice(0, 20).toLowerCase()))
      );
      if (hit) {
        return { targetType, moduleId: mod.moduleId, targetId: hit.id, moduleNumber: mod.moduleNumber };
      }
    }
  }
  return null;
}

function findStage4AssessmentTarget(
  project: CourseProject,
  prop: CopilotProposedChange
): { assessmentId: string; title: string } | null {
  if (prop.targetType !== 'assessment_item') return null;
  const items = project.assessments?.items || [];
  const tid = (prop.targetId || '').trim().toLowerCase();
  const titleNorm = prop.title.trim().toLowerCase();
  const issueId = String(prop.patchPayload?.issueId || '');
  const idFromIssue = issueId.match(/(?:ass|assessment)[-_](.+)$/i)?.[1]?.toLowerCase();

  const hit = items.find(
    a =>
      (tid && (a.id.toLowerCase() === tid || a.title.toLowerCase() === tid)) ||
      (idFromIssue && a.id.toLowerCase() === idFromIssue) ||
      (a.title.length >= 5 && titleNorm.includes(a.title.toLowerCase()))
  );
  return hit ? { assessmentId: hit.id, title: hit.title } : null;
}

function detectStageHintInText(text: string): { stage: WorkflowStage; moduleNumber?: number; label: string } | null {
  const modMatch = text.match(/\b(?:Module|M)\s*(\d+)\b/i) || text.match(/\bMLO-(\d+)\.\d+\b/i);
  const stageMatch = text.match(/\bStage\s*([1-6])\b/i);
  if (stageMatch) {
    const stage = Number(stageMatch[1]) as WorkflowStage;
    const moduleNumber = modMatch ? Number(modMatch[1]) : undefined;
    return {
      stage,
      moduleNumber,
      label: stage === 5 && moduleNumber ? `Stage 5 · Module ${moduleNumber}` : `Stage ${stage}`,
    };
  }
  if (modMatch) {
    const moduleNumber = Number(modMatch[1]);
    return {
      stage: 5,
      moduleNumber,
      label: `Stage 5 · Module ${moduleNumber}`,
    };
  }
  return null;
}

export const CourseCopilotDrawer: React.FC<CourseCopilotDrawerProps> = ({
  isOpen,
  project,
  selectedProvider,
  selectedModel,
  selectedTextContext,
  queuedSelectionPrompt,
  onClearSelectedTextContext,
  onClose,
  onApplyProposedChange,
  onApplyProjectUpdate,
  onApplySelectedTextReplacement,
  onApplyRegeneratedSection,
  onNavigateToSection,
}) => {
  const [messages, setMessages] = useState<CopilotMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      timestamp: new Date().toISOString(),
      content:
        'I am your Course Copilot. I can read your Course Brief, curriculum, outcomes, assessments, Stage 5 lessons, QA findings, and uploaded reference source excerpts. Highlight any text in the workspace for instant Rewrite / Simplify / Expand / Fix Clarity / Explain actions, or ask below.',
    },
  ]);
  const [input, setInput] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [isQueuedRequest, setIsQueuedRequest] = useState(false);
  const [autoApplyMinorEdits, setAutoApplyMinorEdits] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [proposalFeedback, setProposalFeedback] = useState<
    Record<string, { ok: boolean; message: string }>
  >({});
  const [regenProposalId, setRegenProposalId] = useState<string | null>(null);
  const [lastHandledNonce, setLastHandledNonce] = useState<number>(0);
  const [lastFailedRequest, setLastFailedRequest] = useState<{
    text: string;
    ctx: SelectedTextContext | null | undefined;
  } | null>(null);

  const sendMessage = async (
    textOverride?: string,
    ctxOverride?: SelectedTextContext | null
  ) => {
    const text = (textOverride ?? input).trim();
    const activeSelectionCtx = ctxOverride !== undefined ? ctxOverride : selectedTextContext;
    if (!text || isSending) return;
    const userMsg: CopilotMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: activeSelectionCtx?.text
        ? `${text}\n\n[Selected excerpt (${activeSelectionCtx.sectionLabel || `Stage ${activeSelectionCtx.stage}`}): "${activeSelectionCtx.text.slice(0, 140)}${activeSelectionCtx.text.length > 140 ? '...' : ''}"]`
        : text,
      timestamp: new Date().toISOString(),
    };
    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    if (!textOverride) setInput('');
    setIsSending(true);

    let workingProject = project;
    let deterministicPrefix = '';
    const isBlockerRequest = !activeSelectionCtx?.text && isBlockerFixPrompt(text);

    // 1. Zero-token deterministic pre-pass for blocker/QA fix requests
    if (isBlockerRequest) {
      const det = runLocalDeterministicBlockerFix(project);
      if (det.changed && onApplyProjectUpdate) {
        onApplyProjectUpdate(
          det.nextProject,
          `Copilot deterministic fix: resolved ${det.resolvedBlockers.length} blocker(s) and ${det.resolvedWarnings.length} warning(s) (0 AI tokens)`
        );
        workingProject = det.nextProject;
      }

      if (det.remainingBlockers.length === 0) {
        const summaryLines: string[] = [];
        if (det.changed) {
          summaryLines.push(
            `Resolved ${det.resolvedBlockers.length} critical blocker(s) and ${det.resolvedWarnings.length} warning(s) automatically with deterministic TypeScript repairs (0 AI tokens used).`
          );
          if (det.notes.length > 0) {
            summaryLines.push(det.notes.slice(0, 4).map(n => `• ${n}`).join('\n'));
          }
        } else {
          summaryLines.push(
            'Your course currently has 0 critical blockers across Stages 1–6 (verified locally with 0 AI tokens).'
          );
        }
        if (det.remainingWarnings.length > 0) {
          summaryLines.push(
            `${det.remainingWarnings.length} non-blocking warning(s) remain for optional polish — they do not block Stage 6 QA or publishing.`
          );
        } else {
          summaryLines.push('All structural and quality checks are clear. You can proceed to Stage 6 QA.');
        }
        setLastFailedRequest(null);
        setMessages(prev => [
          ...prev,
          {
            id: `a-det-${Date.now()}`,
            role: 'assistant',
            content: summaryLines.join('\n\n'),
            timestamp: new Date().toISOString(),
          },
        ]);
        setIsSending(false);
        return;
      }

      if (det.changed) {
        deterministicPrefix = `Applied deterministic repairs first (0 AI tokens): cleared ${det.resolvedBlockers.length} blocker(s) and ${det.resolvedWarnings.length} warning(s). ${det.remainingBlockers.length} AI-assisted critical blocker(s) remain:\n\n`;
      }
    }

    // Compute real full-course audit findings BEFORE compactProjectForApi strips non-focused lesson text
    const realFullAudit = runStructuralAndConsistencyAudit(workingProject);
    const clientAuditFindings = {
      blockingErrors: realFullAudit.blockingErrors.slice(0, 8).map(b => ({
        id: b.id,
        stage: b.stage,
        moduleNumber: b.moduleNumber,
        lessonId: b.lessonId,
        rule: b.rule,
        affectedSection: b.affectedSection,
        description: b.description,
        recommendedFix: b.recommendedFix,
      })),
      warnings: realFullAudit.warnings.slice(0, 8).map(w => ({
        id: w.id,
        stage: w.stage,
        moduleNumber: w.moduleNumber,
        lessonId: w.lessonId,
        rule: w.rule,
        affectedSection: w.affectedSection,
        description: w.description,
        recommendedFix: w.recommendedFix,
      })),
    };

    try {
      const firstBlockerModNum = realFullAudit.blockingErrors.find(b => b.moduleNumber)?.moduleNumber;
      const blockerFocusModId = firstBlockerModNum
        ? workingProject.content.modules.find(m => m.moduleNumber === firstBlockerModNum)?.moduleId
        : undefined;
      const focusModuleId =
        activeSelectionCtx?.moduleId ||
        blockerFocusModId ||
        workingProject.content.modules[0]?.moduleId;
      const copilotOpKey = `copilot.chat:${workingProject.id}`;
      const requestInput = {
        project: compactProjectForApi(workingProject, {
          focusModuleId,
          includeLessonText: false,
        }),
        messages: nextHistory.slice(-5).map(m => ({ role: m.role, content: m.content })),
        userMessage: text,
        selectedTextContext: activeSelectionCtx || undefined,
        activeModuleId: focusModuleId,
        auditFindings: clientAuditFindings,
        provider: selectedProvider,
        model: selectedModel,
      };
      const executionMode = await getAiExecutionMode();
      let data: any;
      let usedBackupModel = false;
      if (executionMode === 'n8n' && selectedProvider !== 'openai') {
        const queued = await submitAiJobAndWait<any>(
          {
            operation: 'copilot.chat',
            input: requestInput,
            courseId: workingProject.id,
          },
          {
            operationKey: copilotOpKey,
            onPending: () => setIsQueuedRequest(true),
          }
        );
        data = { success: true, ...queued.result };
      } else {
        const { res, data: responseData, usedBackupModel: backup, failureCategory } =
          await apiFetchWithAiBackup<any>(
            '/api/v2/copilot/chat',
            requestInput,
            { operationKey: copilotOpKey }
          );
        if (failureCategory === 'cancelled') {
          setMessages(prev => [
            ...prev,
            {
              id: `cancel-${Date.now()}`,
              role: 'assistant',
              content: 'Request cancelled. You can send a new prompt or retry whenever ready.',
              timestamp: new Date().toISOString(),
            },
          ]);
          return;
        }
        data = responseData;
        usedBackupModel = backup;
        if (!res.ok || !data?.success) {
          throw new Error(
            formatAiErrorMessage(res, data, usedBackupModel, 'Copilot request failed.')
          );
        }
      }

      const incomingProposals: CopilotProposedChange[] = Array.isArray(data.proposedChanges)
        ? data.proposedChanges
        : [];
      const feedbackAdditions: Record<string, { ok: boolean; message: string }> = {};

      // Controlled execution: if user explicitly enabled minor scoped auto-apply, apply only direct proposals (or selection replacement if direct)
      const processedProposals: CopilotProposedChange[] = incomingProposals.map(prop => {
        if (autoApplyMinorEdits && prop.executionMode === 'direct') {
          const appliedRes = onApplyProposedChange(prop);
          if (appliedRes.applied) {
            feedbackAdditions[prop.id] = {
              ok: true,
              message: `Auto-applied scoped edit: ${appliedRes.detail}`,
            };
            return { ...prop, status: 'accepted' };
          }
          if (activeSelectionCtx && onApplySelectedTextReplacement && prop.afterPreview) {
            const selRes = onApplySelectedTextReplacement(activeSelectionCtx, prop.afterPreview);
            if (selRes.applied) {
              feedbackAdditions[prop.id] = {
                ok: true,
                message: `Auto-applied to selection: ${selRes.detail}`,
              };
              return { ...prop, status: 'accepted' };
            }
          }
        }
        return prop;
      });

      if (Object.keys(feedbackAdditions).length > 0) {
        setProposalFeedback(prev => ({ ...prev, ...feedbackAdditions }));
      }

      const assistantMsg: CopilotMessage = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        content: `${deterministicPrefix}${data.reply}`,
        timestamp: new Date().toISOString(),
        proposedChanges: processedProposals,
      };
      setLastFailedRequest(null);
      setMessages(prev => [...prev, assistantMsg]);
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        setMessages(prev => [
          ...prev,
          {
            id: `cancel-${Date.now()}`,
            role: 'assistant',
            content: 'Request cancelled. You can send a new prompt or retry whenever ready.',
            timestamp: new Date().toISOString(),
          },
        ]);
        return;
      }
      setLastFailedRequest({ text, ctx: activeSelectionCtx });
      const fallbackActionProposals =
        isBlockerRequest && realFullAudit.blockingErrors.length > 0
          ? buildLocalBlockerActionProposals(workingProject, realFullAudit.blockingErrors)
          : undefined;
      const errMessage = err?.message || 'Unable to reach Copilot AI service.';
      const fallbackNote =
        fallbackActionProposals && fallbackActionProposals.length > 0
          ? `${deterministicPrefix}AI rate limit reached (${errMessage})\n\nWhile the rate limit clears, here are the ${realFullAudit.blockingErrors.length} verified critical blocker(s) detected locally (0 AI tokens). You can fix them one at a time using "Regenerate with AI" or jump directly to each section below:`
          : `${deterministicPrefix}Error: ${errMessage}`;
      setMessages(prev => [
        ...prev,
        {
          id: `err-${Date.now()}`,
          role: 'assistant',
          content: fallbackNote,
          timestamp: new Date().toISOString(),
          proposedChanges: fallbackActionProposals,
        },
      ]);
    } finally {
      setIsSending(false);
      setIsQueuedRequest(false);
    }
  };

  useEffect(() => {
    if (
      isOpen &&
      queuedSelectionPrompt &&
      queuedSelectionPrompt.nonce !== lastHandledNonce &&
      !isSending
    ) {
      setLastHandledNonce(queuedSelectionPrompt.nonce);
      void sendMessage(queuedSelectionPrompt.prompt, queuedSelectionPrompt.ctx);
    }
  }, [isOpen, queuedSelectionPrompt, lastHandledNonce, isSending]);

  if (!isOpen) return null;

  const updateProposalStatus = (
    msgId: string,
    propId: string,
    decision: 'accepted' | 'rejected'
  ) => {
    setMessages(prev =>
      prev.map(m =>
        m.id === msgId
          ? {
              ...m,
              proposedChanges: (m.proposedChanges || []).map(p =>
                p.id === propId ? { ...p, status: decision } : p
              ),
            }
          : m
      )
    );
  };

  const handleProposalDecision = async (
    msgId: string,
    prop: CopilotProposedChange,
    decision: 'accepted' | 'rejected'
  ) => {
    if (decision === 'rejected') {
      updateProposalStatus(msgId, prop.id, 'rejected');
      setProposalFeedback(prev => ({
        ...prev,
        [prop.id]: { ok: true, message: 'Proposal dismissed.' },
      }));
      return;
    }

    const result = onApplyProposedChange(prop);
    if (result.applied) {
      updateProposalStatus(msgId, prop.id, 'accepted');
      setProposalFeedback(prev => ({
        ...prev,
        [prop.id]: { ok: true, message: result.detail },
      }));
      return;
    }

    if (selectedTextContext && onApplySelectedTextReplacement && prop.afterPreview) {
      const selResult = onApplySelectedTextReplacement(selectedTextContext, prop.afterPreview);
      if (selResult.applied) {
        updateProposalStatus(msgId, prop.id, 'accepted');
        setProposalFeedback(prev => ({
          ...prev,
          [prop.id]: { ok: true, message: selResult.detail },
        }));
        return;
      }
    }

    const stage5Fallback = findStage5Target(project, prop);
    if (stage5Fallback) {
      await handleRegenerateTargetSection(msgId, prop);
      return;
    }

    setProposalFeedback(prev => ({
      ...prev,
      [prop.id]: { ok: false, message: result.detail },
    }));
  };

  const handleBatchAcceptPending = async (msg: CopilotMessage) => {
    const pending = (msg.proposedChanges || []).filter(
      p => p.status === 'pending' && !p.patchPayload?._actionOnly
    );
    for (const prop of pending) {
      await handleProposalDecision(msg.id, prop, 'accepted');
    }
  };

  const handleRegenerateTargetSection = async (
    msgId: string,
    prop: CopilotProposedChange
  ) => {
    const stage5Target = findStage5Target(project, prop);
    const stage4Target = !stage5Target ? findStage4AssessmentTarget(project, prop) : null;
    if (!stage5Target && !stage4Target) return;

    setRegenProposalId(prop.id);
    setProposalFeedback(prev => {
      const next = { ...prev };
      delete next[prop.id];
      return next;
    });
    try {
      if (stage4Target) {
        const { res, data, usedBackupModel } = await apiFetchWithAiBackup<any>(
          '/api/v2/assessments/repair-item',
          {
            project: compactProjectForApi(project),
            assessmentId: stage4Target.assessmentId,
            instruction: `${prop.title}. ${prop.rationale}\nTarget guidance: ${prop.afterPreview}`,
            forceRegenerate: true,
            provider: selectedProvider,
            model: selectedModel,
          }
        );
        if (!res.ok || !data?.success || !data?.item) {
          throw new Error(
            formatAiErrorMessage(res, data, usedBackupModel, 'Assessment item repair failed.')
          );
        }
        const nextProject: CourseProject = {
          ...project,
          assessments: {
            ...project.assessments,
            items: (project.assessments?.items || []).map(it =>
              it.id === stage4Target.assessmentId ? { ...it, ...data.item, id: it.id } : it
            ),
            approval: { approved: false },
          },
        };
        onApplyProjectUpdate?.(nextProject, `Repaired assessment "${stage4Target.title}" via Copilot`);
        const postAudit = runStructuralAndConsistencyAudit(nextProject);
        const issueId = String(prop.patchPayload?.issueId || '');
        const remainingForItem = postAudit.blockingErrors.filter(
          b =>
            (issueId && b.id === issueId) ||
            b.id.endsWith(`-${stage4Target.assessmentId}`)
        );
        if (remainingForItem.length === 0) {
          updateProposalStatus(msgId, prop.id, 'accepted');
          setProposalFeedback(prev => ({
            ...prev,
            [prop.id]: {
              ok: true,
              message: `Repaired assessment "${stage4Target.title}" with ${
                usedBackupModel ? 'backup AI model' : 'AI'
              } and cleared the critical blocker.`,
            },
          }));
        } else {
          setProposalFeedback(prev => ({
            ...prev,
            [prop.id]: {
              ok: false,
              message: `Assessment was updated, but still needs attention: ${remainingForItem
                .map(b => b.description)
                .join(' | ')} Click "Regenerate with AI" again or edit directly in Stage 4.`,
            },
          }));
        }
        return;
      }

      const target = stage5Target!;
      const { res, data, usedBackupModel } = await apiFetchWithAiBackup<any>(
        '/api/v2/content/regenerate',
        {
          project: compactProjectForStage5Targeted(project, target.moduleId),
          targetType: target.targetType,
          moduleId: target.moduleId,
          targetId: target.targetId,
          instruction: `${prop.title}. ${prop.rationale}\nTarget guidance: ${prop.afterPreview}`,
          forceRegenerate: true,
          ensureBlockerClearance: true,
          provider: selectedProvider,
          model: selectedModel,
        }
      );
      if (!res.ok || !data?.success) {
        throw new Error(
          formatAiErrorMessage(res, data, usedBackupModel, 'Section regeneration failed.')
        );
      }

      const nextProject = applyRegeneratedStage5ItemToProject(project, {
        targetType: target.targetType,
        moduleId: target.moduleId,
        targetId: target.targetId,
        updatedItem: data.updatedItem,
      });

      onApplyRegeneratedSection({
        targetType: target.targetType,
        moduleId: target.moduleId,
        targetId: target.targetId,
        updatedItem: data.updatedItem,
        title: prop.title,
      });

      const remainingForTarget = getRemainingBlockersForStage5Target(nextProject, {
        targetType: target.targetType,
        moduleId: target.moduleId,
        targetId: target.targetId,
      });
      const targetedIssueId = String(prop.patchPayload?.issueId || '');
      const targetedIssueStillPresent = targetedIssueId
        ? runStructuralAndConsistencyAudit(nextProject).blockingErrors.some(
            b => b.id === targetedIssueId
          )
        : false;

      if (remainingForTarget.length === 0 && !targetedIssueStillPresent) {
        updateProposalStatus(msgId, prop.id, 'accepted');
        setProposalFeedback(prev => ({
          ...prev,
          [prop.id]: {
            ok: true,
            message: `Regenerated ${target.targetType.replace('_', ' ')} in Stage 5 · Module ${target.moduleNumber} with ${
              usedBackupModel ? 'backup AI model' : 'AI'
            } and cleared critical blocker(s).`,
          },
        }));
      } else {
        const remainingReasons =
          remainingForTarget.length > 0
            ? remainingForTarget.map(b => b.description).join(' | ')
            : 'The underlying critical check is still flagged.';
        setProposalFeedback(prev => ({
          ...prev,
          [prop.id]: {
            ok: false,
            message: `Regenerated content was saved, but still needs attention: ${remainingReasons} Click "Regenerate with AI" again or edit directly in Stage 5.`,
          },
        }));
      }
    } catch (err: any) {
      setProposalFeedback(prev => ({
        ...prev,
        [prop.id]: {
          ok: false,
          message: err?.message || 'Section regeneration failed.',
        },
      }));
    } finally {
      setRegenProposalId(null);
    }
  };

  const copyText = (id: string, text: string) => {
    navigator.clipboard?.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const readableSourcesCount = project.sources.filter(
    s => (s.extractedText || s.summary || '').trim().length > 20
  ).length;

  return (
    <aside className="fixed right-0 top-16 bottom-0 z-40 w-full sm:w-[440px] bg-white border-l border-slate-200 shadow-2xl flex flex-col">
      <div className="px-4 py-3 bg-brand-gradient text-primary-contrast border-b-2 border-accent flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-accent" />
          <div>
            <div className="text-xs font-bold">Course Copilot</div>
            <div className="text-[11px] opacity-80 flex items-center gap-2">
              <span>Stage {project.currentStage} Assistant</span>
              <span className="inline-flex items-center gap-1 opacity-95">
                <FileText className="w-3 h-3 text-accent" />
                <span>{readableSourcesCount} source doc(s) indexed</span>
              </span>
            </div>
          </div>
        </div>
        <button type="button" onClick={onClose} className="p-1 opacity-80 hover:opacity-100 cursor-pointer">
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Execution Mode Toggle + Quick Prompts */}
      <div className="px-3 py-2 border-b border-slate-200 bg-surface space-y-2">
        <label className="flex items-center justify-between text-[11px] text-slate-700 cursor-pointer">
          <span className="font-semibold">
            Auto-apply minor scoped text edits (major changes still confirm)
          </span>
          <input
            type="checkbox"
            checked={autoApplyMinorEdits}
            onChange={e => setAutoApplyMinorEdits(e.target.checked)}
          />
        </label>
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {[
            'Fix failing QA issues',
            'Verify against reference sources',
            'Improve weakest learning outcome',
            'Suggest better workplace scenario',
          ].map(q => (
            <button
              key={q}
              type="button"
              onClick={() => void sendMessage(q)}
              className="px-2.5 py-1 text-[11px] font-semibold bg-white border border-slate-200 rounded-md hover:border-accent-border hover:bg-accent-tint/50 text-primary whitespace-nowrap shrink-0 cursor-pointer"
            >
              {q}
            </button>
          ))}
        </div>
      </div>

      {/* Pinned Selected Text Context */}
      {selectedTextContext?.text && (
        <div className="px-3 py-2 bg-amber-50 border-b border-amber-200 text-xs space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-amber-950">
              Selected Text Context ({selectedTextContext.sectionLabel || `Stage ${selectedTextContext.stage}`})
            </span>
            {onClearSelectedTextContext && (
              <button
                type="button"
                onClick={onClearSelectedTextContext}
                className="text-[11px] text-amber-800 hover:text-amber-950 font-semibold cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>
          <p className="text-[11px] text-amber-900 line-clamp-2 italic">
            "{selectedTextContext.text}"
          </p>
        </div>
      )}

      {/* Messages (select-text enabled!) */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4 select-text">
        {messages.map(msg => {
          const textHint =
            msg.role === 'assistant' && (!msg.proposedChanges || msg.proposedChanges.length === 0)
              ? detectStageHintInText(msg.content)
              : null;
          const pendingProps = (msg.proposedChanges || []).filter(p => p.status === 'pending');

          return (
            <div
              key={msg.id}
              className={`space-y-2 ${msg.role === 'user' ? 'text-right' : 'text-left'}`}
            >
              <div
                className={`inline-block max-w-[92%] rounded-xl px-3.5 py-2.5 text-xs leading-relaxed select-text ${
                  msg.role === 'user'
                    ? 'bg-primary text-primary-contrast text-left'
                    : 'bg-surface border border-slate-200 text-slate-800'
                }`}
              >
                <div className="whitespace-pre-wrap select-text">{msg.content}</div>
                {msg.id.startsWith('err-') && lastFailedRequest && (
                  <div className="mt-2">
                    <button
                      type="button"
                      disabled={isSending}
                      onClick={() => void sendMessage(lastFailedRequest.text, lastFailedRequest.ctx)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-primary text-primary-contrast text-[11px] font-semibold hover:bg-primary-dark disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>Retry Request</span>
                    </button>
                  </div>
                )}
                {msg.role === 'assistant' && (
                  <div className="mt-2 pt-1.5 border-t border-slate-200/70 flex items-center justify-between gap-2">
                    {textHint ? (
                      <button
                        type="button"
                        onClick={() =>
                          onNavigateToSection(textHint.stage, {
                            moduleNumber: textHint.moduleNumber,
                            reason: msg.content.slice(0, 220),
                          })
                        }
                        className="text-[11px] font-bold text-primary hover:underline flex items-center gap-1 cursor-pointer"
                      >
                        <span>Go to {textHint.label}</span>
                        <ArrowRight className="w-3 h-3" />
                      </button>
                    ) : (
                      <span />
                    )}
                    <button
                      type="button"
                      onClick={() => copyText(msg.id, msg.content)}
                      className="text-[11px] text-slate-500 hover:text-primary flex items-center gap-1 cursor-pointer"
                    >
                      {copiedId === msg.id ? (
                        <Check className="w-3 h-3 text-emerald-600" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      <span>{copiedId === msg.id ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                )}
              </div>

              {msg.proposedChanges && msg.proposedChanges.length > 0 && (
                <div className="space-y-2.5 text-left">
                  {pendingProps.filter(p => !p.patchPayload?._actionOnly).length > 1 && (
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={() => handleBatchAcceptPending(msg)}
                        className="px-2.5 py-1 rounded bg-accent hover:bg-accent-dark text-accent-contrast text-[11px] font-bold cursor-pointer"
                      >
                        Accept & Apply All Pending (
                        {pendingProps.filter(p => !p.patchPayload?._actionOnly).length})
                      </button>
                    </div>
                  )}

                  {msg.proposedChanges.map(prop => {
                    const loc = resolveProposalTargetLocation(project, prop);
                    const stage5Target = findStage5Target(project, prop);
                    const stage4Target = !stage5Target ? findStage4AssessmentTarget(project, prop) : null;
                    const canRegenerate = Boolean(stage5Target || (stage4Target && onApplyProjectUpdate));
                    const fb = proposalFeedback[prop.id];
                    const isRegenBusy = regenProposalId === prop.id;
                    const isActionOnlyCard = Boolean(prop.patchPayload?._actionOnly);

                    return (
                      <div
                        key={prop.id}
                        className="p-3 rounded-lg border border-slate-200 bg-white space-y-2 text-xs shadow-sm"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] font-bold uppercase tracking-wide text-slate-500">
                            {loc.stageLabel} · {prop.targetType.replace('_', ' ')}
                          </span>
                          {prop.status === 'accepted' && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>Applied</span>
                            </span>
                          )}
                          {prop.status === 'rejected' && (
                            <span className="text-[11px] font-bold text-slate-400 uppercase">
                              Rejected
                            </span>
                          )}
                        </div>

                        <div className="font-bold text-primary">{prop.title}</div>
                        <p className="text-[11px] text-slate-600">{prop.rationale}</p>
                        <div className="p-2 rounded bg-surface border border-slate-200 text-[11px] text-slate-800 select-text whitespace-pre-wrap max-h-40 overflow-y-auto">
                          {prop.afterPreview}
                        </div>

                        {fb && (
                          <div
                            className={`p-2 rounded border text-[11px] flex items-start gap-1.5 ${
                              fb.ok
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                : 'bg-amber-50 border-amber-300 text-amber-900'
                            }`}
                          >
                            {fb.ok ? (
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            ) : (
                              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            )}
                            <span>{fb.message}</span>
                          </div>
                        )}

                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                          {prop.status === 'pending' && !isActionOnlyCard && (
                            <>
                              <button
                                type="button"
                                disabled={isRegenBusy}
                                onClick={() => handleProposalDecision(msg.id, prop, 'accepted')}
                                className="px-2.5 py-1.5 bg-accent hover:bg-accent-dark text-accent-contrast font-bold rounded cursor-pointer disabled:opacity-50"
                              >
                                Accept & Apply
                              </button>
                              <button
                                type="button"
                                disabled={isRegenBusy}
                                onClick={() => handleProposalDecision(msg.id, prop, 'rejected')}
                                className="px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded cursor-pointer disabled:opacity-50"
                              >
                                Reject
                              </button>
                            </>
                          )}

                          {selectedTextContext?.text &&
                            prop.afterPreview &&
                            onApplySelectedTextReplacement &&
                            prop.status === 'pending' && (
                              <button
                                type="button"
                                onClick={() => {
                                  const res = onApplySelectedTextReplacement(
                                    selectedTextContext,
                                    prop.afterPreview
                                  );
                                  if (res.applied) {
                                    updateProposalStatus(msg.id, prop.id, 'accepted');
                                  }
                                  setProposalFeedback(prev => ({
                                    ...prev,
                                    [prop.id]: { ok: res.applied, message: res.detail },
                                  }));
                                }}
                                className="px-2.5 py-1.5 bg-amber-100 hover:bg-amber-200 text-amber-950 font-semibold rounded cursor-pointer"
                              >
                                Replace Selection
                              </button>
                            )}

                          {canRegenerate && prop.status !== 'rejected' && (
                            <button
                              type="button"
                              disabled={isRegenBusy}
                              onClick={() => handleRegenerateTargetSection(msg.id, prop)}
                              className="px-2.5 py-1.5 bg-primary hover:bg-primary-dark text-primary-contrast font-semibold rounded flex items-center gap-1 cursor-pointer disabled:opacity-60"
                            >
                              {isRegenBusy ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <RefreshCw className="w-3 h-3 text-accent" />
                              )}
                              <span>Regenerate with AI</span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() =>
                              onNavigateToSection(loc.stage, {
                                moduleNumber: loc.moduleNumber,
                                reason: `${prop.title}: ${prop.rationale}`,
                              })
                            }
                            className="px-2.5 py-1.5 bg-white border border-slate-300 hover:border-accent-border text-primary font-semibold rounded flex items-center gap-1 cursor-pointer"
                          >
                            <span>Go to {loc.stageLabel}</span>
                            <ArrowRight className="w-3 h-3 text-accent-ink" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {isSending && (
          <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
            <div className="flex items-center gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-accent-ink" />
              <span>
                {isQueuedRequest
                  ? 'Waiting for AI worker (the queued job continues if you close this panel)...'
                  : 'Thinking...'}
              </span>
            </div>
            {!isQueuedRequest && (
              <button
                type="button"
                onClick={() => cancelActiveAiOperation(`copilot.chat:${project.id}`)}
                className="px-2 py-0.5 rounded border border-slate-300 hover:border-red-300 text-slate-600 hover:text-red-700 text-[11px] font-semibold cursor-pointer"
              >
                Cancel
              </button>
            )}
          </div>
        )}
      </div>

      {/* Input */}
      <form
        onSubmit={e => {
          e.preventDefault();
          void sendMessage();
        }}
        className="p-3 border-t border-slate-200 bg-white flex items-center gap-2"
      >
        <input
          type="text"
          value={input}
          onChange={e => setInput(e.target.value)}
          placeholder="Ask Copilot to fix QA, outcomes, sources, or selection..."
          className="flex-1 px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-accent"
        />
        <button
          type="submit"
          disabled={isSending || !input.trim()}
          className="p-2 rounded-lg bg-accent hover:bg-accent-dark disabled:opacity-50 text-accent-contrast cursor-pointer"
        >
          <Send className="w-4 h-4" />
        </button>
      </form>
    </aside>
  );
};
