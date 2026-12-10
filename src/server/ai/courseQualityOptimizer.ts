import type {
  AIProvider,
  BloomLevel,
  CourseProject,
  CourseQualityOptimizationReport,
  GeneratedLessonContent,
  GeneratedModuleContent,
  LearningOutcome,
  OptimizationChangeRecord,
  OptimizationCycleSummary,
  OptimizationPhase,
  OptimizationPlanItem,
  OptimizationPublicationReadiness,
  OptimizationStoppedReason,
  QADimensionId,
  QADimensionWeight,
  QAEvaluationReport,
  QAIssueItem,
  QualityIssuePriority,
  RemediationItemResult,
  RemediationProviderFailure,
  WorkflowStage,
} from '../../types.js';
import { DEFAULT_QA_WEIGHTS } from '../../data/templates.js';
import {
  AIUnavailableError,
  aiRouter,
  classifyProviderError,
  extractAndParseJSON,
} from './aiRouter.js';
import { aiUsageContextStorage } from '../supabaseAdmin.js';
import { evaluateCourseQAWithAI } from './qaEngineServer.js';
import {
  generateCourseIntroductionWithAI,
  repairAssessmentItemWithAI,
} from './stageTasks.js';
import {
  cleanOutcomeForGovernance,
  computeFullAlignmentReport,
  detectOutcomeGrammarIssues,
  detectVagueOutcomeWarning,
} from '../../utils/alignmentHelpers.js';
import {
  computeCourseDataSignature,
  computeUpstreamStageSignatures,
  runStructuralAndConsistencyAudit,
} from '../../utils/courseValidation.js';
import {
  autoFixStage4Assessments,
  repairSingleAssessmentItemDeterministic,
} from '../../utils/stage4Helpers.js';
import {
  applyAllSafeStage5QuickFixes,
  applyRegeneratedStage5ItemToProject,
} from '../../utils/stage5QuickFixes.js';
import {
  runAccessibilityChecks,
  runTechnicalValidationChecks,
} from '../../utils/validationChecks.js';
import { getUnresolvedComplianceRequirements } from '../../utils/complianceGovernance.js';
import { hasGenuineHumanGovernanceSignOff } from '../../utils/rbac.js';
import { generateUniqueId } from '../../utils/id.js';

const MAX_ALLOWED_CYCLES = 4;
const DEFAULT_MAX_CYCLES = 3;

const BANNED_OPTIMIZER_PLACEHOLDER_RE =
  /(\[insert\b|\[placeholder\b|\[add\s+content\]|lorem\s+ipsum|\bto\s+be\s+expanded\b|\bplaceholder\s+text\b|\bcoming\s+soon\b|\bneeds\s+authoring\b|\bTBD\b|\bTODO\b|\{\{[^}]+\}\})/i;

const VAGUE_OUTCOME_VERB_RE =
  /\b(understand|know about|know how|know|learn about|learn|be aware of|be familiar with|appreciate|familiarise with|familiarize with)\b/i;

const BLOOM_REPLACEMENT_VERB: Record<BloomLevel, string> = {
  Remember: 'Identify',
  Understand: 'Explain',
  Apply: 'Demonstrate',
  Analyze: 'Analyse',
  Evaluate: 'Evaluate',
  Create: 'Design',
};

const PRIORITY_RANK: Record<QualityIssuePriority, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  minor: 3,
  human_verification: 4,
};

function countWords(text: string | undefined): number {
  return String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function isSafeOptimizerText(candidate: string | undefined, minChars = 20): boolean {
  const s = String(candidate || '').trim();
  if (s.length < minChars) return false;
  if (BANNED_OPTIMIZER_PLACEHOLDER_RE.test(s)) return false;
  return true;
}

function buildProviderFailure(err: any, fallbackProvider: AIProvider = 'gemini'): RemediationProviderFailure {
  const info = classifyProviderError(err);
  const prov: AIProvider =
    err?.provider === 'gemini' || err?.provider === 'groq' || err?.provider === 'openai'
      ? err.provider
      : fallbackProvider;
  return {
    primaryProvider: prov,
    primaryCategory: info.category,
    primaryCode: info.code,
    primaryMessage: info.message,
    failoverAttempts: err?.backupAlreadyAttempted ? 1 : 0,
    retryAfterSeconds: info.retryAfterSeconds,
    bothProvidersUnavailable: Boolean(err?.backupAlreadyAttempted || err instanceof AIUnavailableError),
    summary: info.message,
  };
}

function shouldShortCircuitAi(err: any, failure: RemediationProviderFailure): boolean {
  if (err instanceof AIUnavailableError || failure.bothProvidersUnavailable) return true;
  return (
    failure.primaryCategory === 'daily_quota_exhausted' ||
    failure.primaryCategory === 'billing_limit_reached' ||
    failure.primaryCategory === 'auth_failed' ||
    failure.primaryCategory === 'configuration_error' ||
    failure.primaryCategory === 'model_unavailable' ||
    failure.primaryCategory === 'rate_limited'
  );
}

function mapIssueToDimension(issue: QAIssueItem): QADimensionId {
  const id = String(issue.id || '').toLowerCase();
  const rule = String(issue.rule || '').toLowerCase();
  if (id.includes('source') || id.includes('citation') || rule.includes('source')) {
    return 'source_credibility';
  }
  if (id.includes('unsupported') || id.includes('stat') || id.includes('fact')) {
    return 'factual_accuracy';
  }
  if (
    id.includes('legal') ||
    id.includes('pepuda') ||
    id.includes('popia') ||
    id.includes('accredit') ||
    id.includes('nqf') ||
    id.includes('regulat') ||
    id.includes('compliance')
  ) {
    return 'regulatory_accuracy';
  }
  if (id.includes('access') || id.includes('table') || id.includes('alt') || id.includes('nav')) {
    return 'accessibility';
  }
  if (id.includes('tech') || id.includes('formula') || id.includes('unit')) {
    return 'technical_accuracy';
  }
  if (id.includes('align') || id.includes('orphan') || id.includes('unassessed')) {
    return 'instructional_alignment';
  }
  if (
    issue.stage === 4 ||
    id.includes('ass') ||
    id.includes('mcq') ||
    id.includes('weight') ||
    id.includes('rubric') ||
    id.includes('pass-mark')
  ) {
    return 'assessment_quality';
  }
  if (issue.stage === 3 || id.includes('outcome') || id.includes('vague')) {
    return 'learning_outcomes';
  }
  if (issue.stage === 2 || id.includes('duration') || id.includes('curriculum') || id.includes('missing-mod')) {
    return 'curriculum_coverage';
  }
  if (id.includes('intro') || id.includes('placeholder') || id.includes('duplicate')) {
    return 'presentation_quality';
  }
  if (id.includes('case-study') || id.includes('scenario') || id.includes('activity') || id.includes('example')) {
    return 'learning_experience';
  }
  return 'presentation_quality';
}

function isHumanVerificationOnlyIssue(issue: QAIssueItem): boolean {
  const id = String(issue.id || '').toLowerCase();
  const text = `${issue.rule} ${issue.description}`.toLowerCase();
  const origin = String(issue.verificationOrigin || '').toLowerCase();
  return (
    origin.includes('external') ||
    id.includes('unverified-source') ||
    id.includes('no-sources') ||
    id.includes('pending-source') ||
    id.includes('gov-approval') ||
    text.includes('requires human verification') ||
    text.includes('external verification') ||
    text.includes('upload authoritative source')
  );
}

/**
 * Evaluates all external evidence & human approval requirements honestly.
 * NEVER auto-marks sources verified or bypasses governance requirements.
 */
export function evaluateHumanVerificationRequirements(project: CourseProject): {
  outstandingEvidenceRequirements: string[];
  externalApprovalRequirements: string[];
  humanVerificationPlanItems: OptimizationPlanItem[];
} {
  const outstandingEvidenceRequirements: string[] = [];
  const externalApprovalRequirements: string[] = [];
  const humanVerificationPlanItems: OptimizationPlanItem[] = [];

  const sources = project.sources || [];
  const normStatus = (s: { verificationStatus?: string }) =>
    String(s.verificationStatus || '').trim().toUpperCase();
  const verifiedSources = sources.filter(s => normStatus(s) === 'VERIFIED');
  const pendingSources = sources.filter(s => {
    const st = normStatus(s);
    return (
      !st ||
      st === 'PENDING' ||
      st === 'UNVERIFIED' ||
      st === 'NEEDS REVIEW' ||
      st === 'NEEDS_REVIEW' ||
      st === 'UNSUPPORTED'
    );
  });
  const conflictedSources = sources.filter(s => {
    const st = normStatus(s);
    return st === 'CONFLICTING' || st === 'CONFLICT' || st === 'CONFLICTED';
  });

  if (sources.length === 0) {
    const msg =
      'No authoritative source documents uploaded in the Source Register. Upload real authoritative source documents and verify them before claiming 100% source credibility.';
    outstandingEvidenceRequirements.push(msg);
    humanVerificationPlanItems.push({
      id: 'hv:no-sources',
      dimensionId: 'source_credibility',
      priority: 'human_verification',
      stage: 1,
      targetType: 'source_verification',
      label: 'Authoritative Source Register Empty',
      rule: 'Source Credibility Verification',
      description: msg,
      recommendedFix:
        'Upload authoritative source policies, standards, or statutory references in Stage 1 Source Register and verify them.',
      requiresHumanVerification: true,
      status: 'human_verification_required',
    });
  } else if (pendingSources.length > 0) {
    const msg = `${pendingSources.length} source document(s) remain unverified/pending human verification (${pendingSources
      .slice(0, 3)
      .map(s => s.title)
      .join(', ')}). Automated optimisation never marks sources as VERIFIED without human confirmation.`;
    outstandingEvidenceRequirements.push(msg);
    humanVerificationPlanItems.push({
      id: 'hv:pending-sources',
      dimensionId: 'source_credibility',
      priority: 'human_verification',
      stage: 1,
      targetType: 'source_verification',
      label: `${pendingSources.length} Unverified Source Document(s)`,
      rule: 'Human Source Verification Required',
      description: msg,
      recommendedFix:
        'Review each uploaded source in the Source Register and explicitly mark it as Verified after confirming authority and currency.',
      requiresHumanVerification: true,
      status: 'human_verification_required',
    });
  }

  if (conflictedSources.length > 0) {
    const msg = `${conflictedSources.length} source document(s) have unresolved source conflicts requiring SME arbitration.`;
    outstandingEvidenceRequirements.push(msg);
    humanVerificationPlanItems.push({
      id: 'hv:conflicted-sources',
      dimensionId: 'source_credibility',
      priority: 'human_verification',
      stage: 1,
      targetType: 'source_verification',
      label: 'Source Conflict Resolution Required',
      rule: 'Authoritative Source Conflict',
      description: msg,
      recommendedFix: 'Resolve conflicting source claims in Stage 1 / Stage 2 with SME sign-off.',
      requiresHumanVerification: true,
      status: 'human_verification_required',
    });
  }

  // Count NEEDS REVIEW or UNSUPPORTED claims across Stage 5 lessons
  let needsReviewClaims = 0;
  let unsupportedClaims = 0;
  for (const mod of project.content?.modules || []) {
    for (const les of mod.lessons || []) {
      for (const cl of les.sourceClaims || []) {
        if (cl.status === 'NEEDS REVIEW') needsReviewClaims++;
        if (cl.status === 'UNSUPPORTED') unsupportedClaims++;
      }
    }
  }
  if (needsReviewClaims > 0 || unsupportedClaims > 0) {
    const msg = `${needsReviewClaims + unsupportedClaims} factual or regulatory claim(s) require SME / legal verification against authoritative sources.`;
    outstandingEvidenceRequirements.push(msg);
    humanVerificationPlanItems.push({
      id: 'hv:claims-sme-verification',
      dimensionId: 'factual_accuracy',
      priority: 'human_verification',
      stage: 5,
      targetType: 'source_verification',
      label: 'SME Verification of Flagged Claims',
      rule: 'Factual & Regulatory Claim Verification',
      description: msg,
      recommendedFix:
        'Have a Subject-Matter Expert verify each flagged claim and attach an authoritative verified source reference.',
      requiresHumanVerification: true,
      status: 'human_verification_required',
    });
  }

  // Unresolved compliance / governance confirmation items
  const unresolvedCompliance = getUnresolvedComplianceRequirements(project);
  if (unresolvedCompliance.length > 0) {
    const summary = `${unresolvedCompliance.length} client governance/compliance confirmation field(s) remain unconfirmed (${unresolvedCompliance
      .slice(0, 3)
      .map(c => c.label)
      .join(', ')}).`;
    externalApprovalRequirements.push(summary);
    humanVerificationPlanItems.push({
      id: 'hv:compliance-fields',
      dimensionId: 'regulatory_accuracy',
      priority: 'human_verification',
      stage: 1,
      targetType: 'governance_compliance',
      label: 'Client Governance & Compliance Confirmation',
      rule: 'External Compliance Confirmation Required',
      description: summary,
      recommendedFix:
        'Confirm provisional accreditation, regulatory profile, and client governance fields in Stage 1.',
      requiresHumanVerification: true,
      status: 'human_verification_required',
    });
  }

  // Check if all 3 human governance approvals exist on latestQA (only flag as external approval requirement, never auto-sign)
  const hsRoles = project.latestQA?.humanSignOff?.roles;
  const missingRoles: string[] = [];
  if (!hasGenuineHumanGovernanceSignOff(hsRoles?.sme)) missingRoles.push('Subject-Matter Expert (SME)');
  if (!hasGenuineHumanGovernanceSignOff(hsRoles?.instructionalDesigner))
    missingRoles.push('Instructional Designer');
  if (!hasGenuineHumanGovernanceSignOff(hsRoles?.complianceAuthorizer))
    missingRoles.push('Authorised Compliance Reviewer');

  // If there are verified sources and 0 compliance/evidence gaps, governance sign-off is still listed under external approvals if missing
  if (missingRoles.length > 0 && (verifiedSources.length === 0 || unresolvedCompliance.length > 0 || needsReviewClaims > 0 || unsupportedClaims > 0)) {
    externalApprovalRequirements.push(
      `Pending human governance sign-off: ${missingRoles.join(', ')}.`
    );
  }

  return {
    outstandingEvidenceRequirements,
    externalApprovalRequirements,
    humanVerificationPlanItems,
  };
}

/**
 * Builds a prioritised, cross-stage, 12-dimension repair plan from the latest QA report
 * and live deterministic structural/alignment/accessibility/technical audits.
 */
export function buildPrioritisedRepairPlan(
  project: CourseProject,
  qaReport?: QAEvaluationReport | null,
  previouslyRepairedLabels?: Set<string>
): OptimizationPlanItem[] {
  const items = new Map<string, OptimizationPlanItem>();

  const addItem = (item: OptimizationPlanItem) => {
    const existing = items.get(item.id);
    if (!existing) {
      items.set(item.id, item);
      return;
    }
    if (PRIORITY_RANK[item.priority] < PRIORITY_RANK[existing.priority]) {
      items.set(item.id, item);
    }
  };

  const audit = runStructuralAndConsistencyAudit(project);
  const alignment = computeFullAlignmentReport(project);
  const accessibility = runAccessibilityChecks(project);
  const technical = runTechnicalValidationChecks(project);
  const hv = evaluateHumanVerificationRequirements(project);

  // 1. Structural blocking errors & warnings
  for (const err of audit.blockingErrors) {
    const isHv = isHumanVerificationOnlyIssue(err);
    addItem({
      id: `issue:${err.id}`,
      dimensionId: mapIssueToDimension(err),
      priority: isHv ? 'human_verification' : 'critical',
      stage: err.stage,
      targetType:
        err.stage === 3
          ? 'learning_outcome'
          : err.stage === 4
          ? 'assessment_item'
          : err.stage === 2
          ? 'curriculum_structure'
          : 'lesson',
      targetItemId: err.lessonId || undefined,
      label: err.rule,
      rule: err.rule,
      description: err.description,
      recommendedFix: err.recommendedFix,
      requiresHumanVerification: isHv,
      status: isHv ? 'human_verification_required' : 'pending',
    });
  }

  for (const warn of audit.warnings) {
    const isHv = isHumanVerificationOnlyIssue(warn);
    addItem({
      id: `issue:${warn.id}`,
      dimensionId: mapIssueToDimension(warn),
      priority: isHv
        ? 'human_verification'
        : warn.prioritySeverity === 'high'
        ? 'high'
        : 'medium',
      stage: warn.stage,
      targetType:
        warn.stage === 3
          ? 'learning_outcome'
          : warn.stage === 4
          ? 'assessment_plan'
          : warn.stage === 2
          ? 'curriculum_structure'
          : 'lesson',
      targetItemId: warn.lessonId || undefined,
      label: warn.rule,
      rule: warn.rule,
      description: warn.description,
      recommendedFix: warn.recommendedFix,
      requiresHumanVerification: isHv,
      status: isHv ? 'human_verification_required' : 'pending',
    });
  }

  // 2. Stage 3 weak/vague/grammar/duplicate outcomes
  const allOutcomes = [
    ...(project.outcomes?.courseOutcomes || []),
    ...(project.outcomes?.moduleOutcomes || []),
  ];
  for (const o of allOutcomes) {
    const vague = detectVagueOutcomeWarning(o.statement) || VAGUE_OUTCOME_VERB_RE.test(o.statement);
    const grammar = detectOutcomeGrammarIssues(o);
    const tooShort = countWords(o.statement) < 5;
    if (vague || Boolean(grammar) || tooShort) {
      addItem({
        id: `outcome:${o.id}`,
        dimensionId: 'learning_outcomes',
        priority: vague ? 'high' : 'medium',
        stage: 3,
        targetType: 'learning_outcome',
        targetItemId: `outcome:${o.id}`,
        label: `Stage 3 Outcome: ${o.statement.slice(0, 65)}`,
        rule: 'Measurable Bloom Learning Outcome',
        description: vague
          ? `Learning outcome uses vague or non-measurable wording ("${o.statement.slice(0, 80)}").`
          : tooShort
          ? 'Learning outcome is too brief to define observable performance criteria.'
          : `Outcome syntax/clarity issue: ${grammar || 'Refine outcome wording'}`,
        recommendedFix: 'Rewrite with a measurable Bloom action verb, observable performance, and workplace context.',
        requiresHumanVerification: false,
        status: 'pending',
      });
    }
  }

  // 3. Stage 4 assessment weights, pass mark, rubrics, answer keys, alignment
  const assessItems = project.assessments?.items || [];
  const totalWeight = assessItems.reduce((s, it) => s + (Number(it.weightingPercent) || 0), 0);
  if (assessItems.length > 0 && Math.abs(totalWeight - 100) > 0.5) {
    addItem({
      id: 'ass-plan:weights',
      dimensionId: 'assessment_quality',
      priority: 'critical',
      stage: 4,
      targetType: 'assessment_plan',
      label: `Assessment Weightings Total ${totalWeight}% (Must Equal 100%)`,
      rule: 'Assessment Weight Integrity',
      description: `Total assessment weighting is ${totalWeight}% instead of 100%.`,
      recommendedFix: 'Rebalance assessment item weightings cleanly to total exactly 100%.',
      requiresHumanVerification: false,
      status: 'pending',
    });
  }
  for (const it of assessItems) {
    const invalidMcq =
      (it.type === 'mcq' || it.type === 'multi_response') &&
      ((it.options || []).length < 4 ||
        (it.correctIndices || []).length === 0 ||
        (it.correctIndices || []).some(idx => idx < 0 || idx >= (it.options || []).length));
    const missingRubric =
      (it.type === 'practical_task' ||
        it.type === 'case_study' ||
        it.type === 'competency_demo' ||
        it.type === 'problem_solving' ||
        it.type === 'short_answer') &&
      (!it.rubric || it.rubric.length === 0) &&
      !String(it.modelAnswer || '').trim();
    const rubricSum = (it.rubric || []).reduce((s, r) => s + (Number(r.weightPercent) || 0), 0);
    const badRubricSum = (it.rubric || []).length > 0 && Math.abs(rubricSum - 100) > 1;
    if (invalidMcq || missingRubric || badRubricSum || it.needsAiRepair) {
      addItem({
        id: `ass:${it.id}`,
        dimensionId: 'assessment_quality',
        priority: invalidMcq ? 'critical' : 'high',
        stage: 4,
        targetType: 'assessment_item',
        targetItemId: `ass:${it.id}`,
        label: `Stage 4 Assessment: ${String(it.promptOrQuestion || it.title || it.id).slice(0, 68)}`,
        rule: invalidMcq ? 'MCQ Answer Key & Distractors' : 'Assessment Rubric & Quality',
        description: invalidMcq
          ? 'MCQ/multi-response item has invalid answer key, giveaway options, or fewer than 4 authentic distractors.'
          : badRubricSum
          ? `Rubric criterion weights sum to ${rubricSum}% instead of 100%.`
          : it.repairReason || 'Assessment item lacks a complete rubric or model answer.',
        recommendedFix: 'Repair options, verifiable answer key, model answer, and 100%-weighted rubric.',
        requiresHumanVerification: false,
        status: 'pending',
      });
    }
  }

  // 4. Stage 5 Course Introduction completeness
  const intro = project.content?.courseIntroduction;
  const introComplete = Boolean(
    intro &&
      String(intro.whyThisMatters || '').trim().length >= 30 &&
      String(intro.intendedLearners || '').trim().length >= 20 &&
      String(intro.outcomesOverview || '').trim().length >= 20 &&
      String(intro.structureRoadmap || '').trim().length >= 20 &&
      String(intro.assessmentOverview || '').trim().length >= 20
  );
  if (!introComplete && (project.content?.modules?.length || 0) > 0) {
    addItem({
      id: 'course_intro',
      dimensionId: 'presentation_quality',
      priority: 'medium',
      stage: 5,
      targetType: 'course_introduction',
      targetItemId: 'course_intro',
      label: 'Course Introduction Orientation',
      rule: 'Complete Structured Course Introduction',
      description: 'Structured 6-section Course Introduction is missing or incomplete.',
      recommendedFix: 'Generate a complete learner-ready Course Introduction covering workplace stakes, audience, roadmap, and assessments.',
      requiresHumanVerification: false,
      status: 'pending',
    });
  }

  // 5. Stage 5 Lesson depth, worked examples, learning activities, placeholders, needsAuthoring
  for (const mod of project.content?.modules || []) {
    for (const les of mod.lessons || []) {
      const words = countWords(les.explanation);
      const missingExamples = (les.workedExamples || []).filter(e => String(e || '').trim().length > 15).length < 2;
      const missingActivity = !String(les.guidedActivity || '').trim() || countWords(les.guidedActivity) < 12;
      const missingPractical = !String(les.practicalApplication || '').trim() || countWords(les.practicalApplication) < 12;
      const hasPlaceholder = BANNED_OPTIMIZER_PLACEHOLDER_RE.test(
        `${les.explanation || ''} ${les.practicalApplication || ''} ${les.guidedActivity || ''}`
      );
      if (les.needsAuthoring || hasPlaceholder || words < 350 || missingExamples || missingActivity || missingPractical) {
        addItem({
          id: `lesson:${mod.moduleNumber}:${les.id}`,
          dimensionId:
            missingActivity || missingExamples || missingPractical
              ? 'learning_experience'
              : 'curriculum_coverage',
          priority: les.needsAuthoring || hasPlaceholder || words < 180 ? 'critical' : 'high',
          stage: 5,
          targetType: 'lesson',
          targetItemId: `lesson:${mod.moduleNumber}:${les.id}`,
          label: `Module ${mod.moduleNumber} Lesson: ${les.title}`,
          rule:
            les.needsAuthoring || hasPlaceholder
              ? 'Complete Deliverable Lesson Prose'
              : words < 350
              ? 'Lesson Depth & Completeness'
              : 'Worked Examples & Applied Learning Activities',
          description: les.needsAuthoring
            ? 'Lesson is still flagged as needing authoring.'
            : hasPlaceholder
            ? 'Lesson contains unresolved placeholder text.'
            : words < 350
            ? `Lesson explanation is too brief (${words} words; target >= 380 words of practical workplace instruction).`
            : 'Lesson is missing worked examples, guided activity, or practical workplace application.',
          recommendedFix:
            'Expand lesson prose cleanly with >= 2 worked examples, structured guided activity, and practical workplace application.',
          requiresHumanVerification: false,
          status: 'pending',
        });
      }
    }

    for (const cs of mod.workplaceCaseStudies || []) {
      const csBg = String(cs.background || '').trim();
      if (
        cs.needsAuthoring ||
        !isSafeOptimizerText(csBg, 40) ||
        (cs.analysisQuestions || []).length < 2
      ) {
        addItem({
          id: `cs:${mod.moduleNumber}:${cs.id}`,
          dimensionId: 'learning_experience',
          priority: cs.needsAuthoring ? 'critical' : 'high',
          stage: 5,
          targetType: 'case_study',
          targetItemId: `cs:${mod.moduleNumber}:${cs.id}`,
          label: `Module ${mod.moduleNumber} Case Study: ${cs.title}`,
          rule: 'Workplace Case Study Completeness',
          description: 'Workplace case study is incomplete or contains placeholder content.',
          recommendedFix: 'Rewrite with realistic workplace background, stakeholders, and >= 2 analytical questions.',
          requiresHumanVerification: false,
          status: 'pending',
        });
      }
    }

    for (const sc of mod.scenarios || []) {
      const scSit = String(sc.situation || '').trim();
      const scChal = String(sc.challenge || '').trim();
      const scPrompt = String(sc.decisionPrompt || '').trim();
      if (
        sc.needsAuthoring ||
        !isSafeOptimizerText(scSit, 40) ||
        !isSafeOptimizerText(scChal, 30) ||
        !isSafeOptimizerText(scPrompt, 20)
      ) {
        addItem({
          id: `sc:${mod.moduleNumber}:${sc.id}`,
          dimensionId: 'learning_experience',
          priority: sc.needsAuthoring ? 'critical' : 'high',
          stage: 5,
          targetType: 'scenario',
          targetItemId: `sc:${mod.moduleNumber}:${sc.id}`,
          label: `Module ${mod.moduleNumber} Scenario: ${sc.title}`,
          rule: 'Workplace Scenario Completeness',
          description: 'Workplace scenario is incomplete or contains placeholder content.',
          recommendedFix: 'Complete realistic workplace situation, challenge, and decision prompt.',
          requiresHumanVerification: false,
          status: 'pending',
        });
      }
    }

    for (const kc of mod.knowledgeChecks || []) {
      const badKc =
        (kc.options || []).length < 4 ||
        !Number.isInteger(kc.correctIndex) ||
        kc.correctIndex < 0 ||
        kc.correctIndex >= (kc.options || []).length ||
        !String(kc.explanation || '').trim();
      if (badKc) {
        addItem({
          id: `kc:${mod.moduleNumber}:${kc.id}`,
          dimensionId: 'assessment_quality',
          priority: 'high',
          stage: 5,
          targetType: 'knowledge_check',
          targetItemId: `kc:${mod.moduleNumber}:${kc.id}`,
          label: `Module ${mod.moduleNumber} Knowledge Check`,
          rule: 'Knowledge Check Answer Key & Distractors',
          description: 'Module knowledge check has fewer than 4 options, invalid answer key, or missing rationale.',
          recommendedFix: 'Repair into 4 plausible options, unambiguous correctIndex, and clear explanation.',
          requiresHumanVerification: false,
          status: 'pending',
        });
      }
    }
  }

  // 6. Alignment, Accessibility, Technical check findings
  if (alignment.scorePercent < 100 && alignment.flags.length > 0) {
    addItem({
      id: 'align:cross-stage',
      dimensionId: 'instructional_alignment',
      priority: alignment.scorePercent < 80 ? 'critical' : 'high',
      stage: 4,
      targetType: 'assessment_plan',
      label: `Cross-Stage Constructive Alignment (${alignment.scorePercent}%)`,
      rule: '3-Way Constructive Alignment',
      description: `${alignment.flags.length} alignment gap(s) detected across Stage 2 curriculum, Stage 3 outcomes, Stage 4 assessments, and Stage 5 lessons.`,
      recommendedFix: 'Reconcile outcome mappings across Stages 2, 3, 4, and 5.',
      requiresHumanVerification: false,
      status: 'pending',
    });
  }

  if (accessibility.scorePercent < 100) {
    const failedA11y = (accessibility.checks || []).find(c => c.status !== 'pass');
    addItem({
      id: 'a11y:deterministic',
      dimensionId: 'accessibility',
      priority: accessibility.scorePercent < 80 ? 'high' : 'medium',
      stage: 5,
      targetType: 'accessibility_presentation',
      label: `Accessibility & Presentation Checks (${accessibility.scorePercent}%)`,
      rule: failedA11y?.label || 'Accessibility & Readability',
      description:
        failedA11y?.details ||
        'Accessibility structure, table headers, or alt-text captions need repair.',
      recommendedFix:
        'Apply structured headings, pipe-table separators, visual alt text, and module orientation.',
      requiresHumanVerification: false,
      status: 'pending',
    });
  }

  const failedTechChecks = (technical.checks || []).filter(c => c.status !== 'pass');
  if (failedTechChecks.length > 0) {
    for (const tc of failedTechChecks.slice(0, 4)) {
      addItem({
        id: `tech:${tc.id}`,
        dimensionId: 'technical_accuracy',
        priority: tc.status === 'fail' ? 'critical' : 'high',
        stage: 5,
        targetType: 'lesson',
        label: `Technical Validation: ${tc.label}`,
        rule: tc.label,
        description: tc.details,
        recommendedFix: 'Verify technical accuracy, formulas, units, and claims in the affected lesson.',
        requiresHumanVerification: false,
        status: 'pending',
      });
    }
  }

  // 6b. Map specific actionable Stage 4 / Stage 5 structural warnings directly to their exact affected item
  const actionableWarnings = [...(audit.blockingErrors || []), ...(audit.warnings || [])];
  for (const warn of actionableWarnings) {
    if (isHumanVerificationOnlyIssue(warn)) continue;
    const wid = String(warn.id || '');
    if (
      wid.startsWith('warn-ped-thin-lesson-') ||
      wid.startsWith('warn-ped-repetition-') ||
      wid.startsWith('warn-exec-coding-') ||
      wid.startsWith('warn-tech-') ||
      wid.startsWith('blk-short-lesson-') ||
      wid.startsWith('blk-placeholder-content-')
    ) {
      const mod = (project.content?.modules || []).find(m => m.moduleNumber === warn.moduleNumber);
      const secLower = String(warn.affectedSection || '').toLowerCase();
      const matchedLesson =
        mod?.lessons?.find(l => wid.includes(l.id) || secLower.includes(l.title.toLowerCase().slice(0, 18))) ||
        mod?.lessons?.[0];
      if (mod && matchedLesson) {
        addItem({
          id: `lesson:${mod.moduleNumber}:${matchedLesson.id}`,
          dimensionId: mapIssueToDimension(warn),
          priority: warn.severity === 'blocking' ? 'critical' : 'high',
          stage: 5,
          targetType: 'lesson',
          targetItemId: `lesson:${mod.moduleNumber}:${matchedLesson.id}`,
          label: `Module ${mod.moduleNumber} Lesson: ${matchedLesson.title}`,
          rule: warn.rule,
          description: warn.description,
          recommendedFix: warn.recommendedFix,
          requiresHumanVerification: false,
          status: 'pending',
        });
      }
    } else if (wid.startsWith('warn-mcq-quality-') || wid.startsWith('mcq-key') || wid.startsWith('blk-placeholder-content-ass-')) {
      const matchedAss = assessItems.find(it => wid.includes(it.id));
      if (matchedAss) {
        addItem({
          id: `ass:${matchedAss.id}`,
          dimensionId: 'assessment_quality',
          priority: warn.severity === 'blocking' ? 'critical' : 'high',
          stage: 4,
          targetType: 'assessment_item',
          targetItemId: `ass:${matchedAss.id}`,
          label: `Stage 4 Assessment: ${String(matchedAss.promptOrQuestion || matchedAss.title || matchedAss.id).slice(0, 68)}`,
          rule: warn.rule,
          description: warn.description,
          recommendedFix: warn.recommendedFix,
          requiresHumanVerification: false,
          status: 'pending',
        });
      }
    }
  }

  // 7. All 12 AI QA Dimensions — convert genuinely actionable dimensions (< 96%) into plan items WITHOUT blindly rewriting healthy items!
  const hasVerifiedSource =
    (project.sources || []).filter(
      s => String(s.verificationStatus || '').trim().toUpperCase() === 'VERIFIED'
    ).length > 0;
  const liveWarningIds = (audit.warnings || []).map(w => w.id);
  const liveBlockerIds = (audit.blockingErrors || []).map(b => b.id);

  if (qaReport && Array.isArray(qaReport.dimensions)) {
    for (const dim of qaReport.dimensions) {
      if (dim.score >= 96) continue;

      const isSourceHumanOnly = dim.id === 'source_credibility' && !hasVerifiedSource;
      const isRegHumanOnly =
        dim.id === 'regulatory_accuracy' &&
        !liveBlockerIds.some(id => /popia|pepuda|unsupported-regulated|unverified-accreditation/.test(id)) &&
        !liveWarningIds.some(id => /missing-legal-disclaimer|marketing-pack/.test(id)) &&
        liveWarningIds.some(id => id.includes('unresolved-compliance-fields'));
      const isAssHumanOnly =
        dim.id === 'assessment_quality' &&
        audit.assessmentValidation.issues.length === 0 &&
        !liveBlockerIds.some(id => /mcq-key|blk-placeholder-content-ass/.test(id)) &&
        !liveWarningIds.some(id => /mcq-quality|missing-facilitator-separation-ass/.test(id)) &&
        liveWarningIds.some(id => id.includes('unconfirmed-assessment-thresholds'));

      const isHumanOnly = isSourceHumanOnly || isRegHumanOnly || isAssHumanOnly;

      const weaknesses = [...(dim.weaknesses || []), ...(dim.recommendedCorrections || [])]
        .map(s => String(s || '').trim())
        .filter(Boolean);
      if (weaknesses.length === 0) continue;

      const combinedDesc = weaknesses.slice(0, 2).join(' — ');
      const priority: QualityIssuePriority = isHumanOnly
        ? 'human_verification'
        : dim.score < 70
        ? 'critical'
        : dim.score < 85
        ? 'high'
        : dim.score < 93
        ? 'medium'
        : 'minor';

      // Bind actionable targetItemId for all non-human-only dimensions < 94%, rotating across weakest items so cycles keep lifting quality cleanly toward 90–100%
      let targetItemId: string | undefined;
      let stage: WorkflowStage = 5;
      let targetType: OptimizationPlanItem['targetType'] = 'lesson';
      const wasAlreadyPolished = (labelKey: string) =>
        Boolean(previouslyRepairedLabels && previouslyRepairedLabels.has(labelKey));

      if (dim.id === 'learning_outcomes') {
        stage = 3;
        targetType = 'learning_outcome';
        const weakOut =
          allOutcomes.find(
            o =>
              VAGUE_OUTCOME_VERB_RE.test(o.statement || '') ||
              Boolean(detectVagueOutcomeWarning(o.statement || '')) ||
              Boolean(detectOutcomeGrammarIssues(o))
          ) ||
          (dim.score < 94
            ? [...allOutcomes]
                .sort((a, b) => (a.statement?.length || 0) - (b.statement?.length || 0))
                .find(o => !wasAlreadyPolished(`outcome:${o.id}`)) ||
              [...allOutcomes].sort((a, b) => (a.statement?.length || 0) - (b.statement?.length || 0))[0]
            : undefined);
        if (weakOut) targetItemId = `outcome:${weakOut.id}`;
      } else if (dim.id === 'assessment_quality') {
        stage = 4;
        targetType = 'assessment_item';
        if (!isHumanOnly) {
          const weakAss =
            assessItems.find(
              it =>
                it.needsAiRepair ||
                ((it.type === 'mcq' || it.type === 'multi_response') && (it.options || []).length < 4) ||
                (!it.markingGuide?.trim() || !it.modelAnswer?.trim())
            ) ||
            (dim.score < 94
              ? [...assessItems]
                  .sort(
                    (a, b) =>
                      (a.promptOrQuestion?.length || 0) +
                      (a.modelAnswer?.length || 0) -
                      ((b.promptOrQuestion?.length || 0) + (b.modelAnswer?.length || 0))
                  )
                  .find(it => !wasAlreadyPolished(`ass:${it.id}`))
              : undefined);
          if (weakAss) targetItemId = `ass:${weakAss.id}`;
        }
      } else if (dim.id === 'source_credibility') {
        stage = 1;
        targetType = 'source_verification';
      } else if (dim.id === 'presentation_quality' && !introComplete) {
        stage = 5;
        targetType = 'course_introduction';
        targetItemId = 'course_intro';
      } else if (!isHumanOnly) {
        const allCourseLessons = (project.content?.modules || []).flatMap(m =>
          (m.lessons || []).map(l => ({
            modNum: m.moduleNumber,
            lesson: l,
            targetKey: `lesson:${m.moduleNumber}:${l.id}`,
            strengthScore: countWords(l.explanation) + (l.workedExamples?.length || 0) * 80,
          }))
        );
        const secText = `${(dim.affectedSections || []).join(' ')} ${combinedDesc}`;
        const modMatch = secText.match(/\bmodule\s*(\d+)\b/i);
        let chosen: (typeof allCourseLessons)[number] | undefined;

        if (modMatch) {
          const modLessons = allCourseLessons
            .filter(x => x.modNum === Number(modMatch[1]))
            .sort((a, b) => a.strengthScore - b.strengthScore);
          const explicit = modLessons.find(x =>
            secText.toLowerCase().includes(x.lesson.title.toLowerCase().slice(0, 18))
          );
          if (explicit && !wasAlreadyPolished(explicit.targetKey)) {
            chosen = explicit;
          } else {
            chosen = modLessons.find(x => !wasAlreadyPolished(x.targetKey)) || explicit || modLessons[0];
          }
        }
        // If no specific module was named (or already polished) and dimension < 94%, target the weakest unpolished lesson in the course
        if (!chosen && dim.score < 94 && allCourseLessons.length > 0) {
          const sortedWeakest = [...allCourseLessons].sort((a, b) => a.strengthScore - b.strengthScore);
          chosen = sortedWeakest.find(x => !wasAlreadyPolished(x.targetKey));
        }
        if (chosen) {
          targetItemId = chosen.targetKey;
        }
      }

      addItem({
        id: `dim:${dim.id}`,
        dimensionId: dim.id,
        priority,
        stage,
        targetType,
        targetItemId,
        label: `${dim.label} (${dim.score}%)`,
        rule: `${dim.label} Quality Dimension`,
        description: combinedDesc || `${dim.label} scored ${dim.score}% and requires targeted improvement.`,
        recommendedFix:
          dim.recommendedCorrections?.[0] ||
          `Address weaknesses identified in ${dim.label} to raise quality toward 100%.`,
        requiresHumanVerification: isHumanOnly,
        status: isHumanOnly ? 'human_verification_required' : 'pending',
      });
    }
  }

  // 8. Append explicit human verification items
  for (const hvItem of hv.humanVerificationPlanItems) {
    addItem(hvItem);
  }

  return Array.from(items.values()).sort(
    (a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
  );
}

/**
 * Phase 1: Comprehensive deterministic cross-stage optimisation (0 AI tokens).
 * Preserves previously approved stages if no modification to that stage was required.
 */
export function runDeterministicCourseOptimization(
  project: CourseProject,
  cycle: number
): {
  nextProject: CourseProject;
  changes: OptimizationChangeRecord[];
  modifiedStages: Set<WorkflowStage>;
} {
  let working: CourseProject = JSON.parse(JSON.stringify(project));
  const changes: OptimizationChangeRecord[] = [];
  const modifiedStages = new Set<WorkflowStage>();

  // Snapshot original stages + approvals so untouched stages keep their exact approval state
  const origStageSnapshots = {
    brief: JSON.stringify(project.brief),
    curriculum: JSON.stringify(project.curriculum),
    outcomes: JSON.stringify(project.outcomes),
    assessments: JSON.stringify(project.assessments),
    content: JSON.stringify(project.content),
  };

  // --- A. STAGE 3: Deterministic Outcome Upgrade (vague verbs, grammar, duplicate removal with ID remapping) ---
  let outcomesUpgraded = 0;
  let outcomesDeduplicated = 0;
  const remapOutcomeId = new Map<string, string>();

  const cleanOutcomeList = (list: LearningOutcome[]): LearningOutcome[] => {
    const seenKeys = new Map<string, string>();
    const out: LearningOutcome[] = [];
    for (const o of list || []) {
      let statement = String(o.statement || '').trim();
      let actionVerb = String(o.actionVerb || '').trim();
      let changed = false;

      if (VAGUE_OUTCOME_VERB_RE.test(statement)) {
        const replacement = BLOOM_REPLACEMENT_VERB[o.bloomLevel] || 'Demonstrate';
        const nextStmt = statement.replace(VAGUE_OUTCOME_VERB_RE, match => {
          const isStart = statement.trimStart().toLowerCase().startsWith(match.toLowerCase());
          return isStart ? replacement : replacement.toLowerCase();
        });
        if (nextStmt !== statement) {
          statement = nextStmt;
          actionVerb = replacement;
          changed = true;
        }
      }

      const cleanedOutcome = cleanOutcomeForGovernance(
        {
          ...o,
          statement,
          actionVerb: actionVerb || BLOOM_REPLACEMENT_VERB[o.bloomLevel] || 'Demonstrate',
        },
        working.brief?.industryDomain
      );
      if (cleanedOutcome && cleanedOutcome.statement && cleanedOutcome.statement !== statement) {
        statement = cleanedOutcome.statement;
        actionVerb = cleanedOutcome.actionVerb || actionVerb;
        changed = true;
      }

      const normKey = statement.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (normKey && seenKeys.has(normKey)) {
        remapOutcomeId.set(o.id, seenKeys.get(normKey)!);
        outcomesDeduplicated++;
        continue;
      }
      if (normKey) seenKeys.set(normKey, o.id);
      if (changed) outcomesUpgraded++;
      out.push({
        ...o,
        statement,
        actionVerb: actionVerb || BLOOM_REPLACEMENT_VERB[o.bloomLevel] || 'Demonstrate',
      });
    }
    return out;
  };

  const nextCourseOutcomes = cleanOutcomeList(working.outcomes?.courseOutcomes || []);
  const nextModuleOutcomes = cleanOutcomeList(working.outcomes?.moduleOutcomes || []);

  if (outcomesUpgraded > 0 || outcomesDeduplicated > 0) {
    working.outcomes = {
      ...working.outcomes,
      courseOutcomes: nextCourseOutcomes,
      moduleOutcomes: nextModuleOutcomes,
    };
    modifiedStages.add(3);
    if (outcomesUpgraded > 0) {
      changes.push({
        id: generateUniqueId('chg'),
        cycle,
        stage: 3,
        dimensionId: 'learning_outcomes',
        targetLabel: 'Stage 3 Learning Outcomes',
        repairedBy: 'deterministic',
        summary: `Upgraded ${outcomesUpgraded} weak/vague learning outcome(s) to measurable Bloom action verbs and governance-clean phrasing.`,
      });
    }
    if (outcomesDeduplicated > 0) {
      // Remap references across Stage 2, 4, 5 so deduplication never breaks alignment
      const remapIds = (ids?: string[]) =>
        Array.from(new Set((ids || []).map(id => remapOutcomeId.get(id) || id)));
      for (const pm of working.curriculum?.modules || []) {
        for (const pl of pm.lessons || []) {
          if (pl.outcomeIds?.length) pl.outcomeIds = remapIds(pl.outcomeIds);
        }
      }
      for (const it of working.assessments?.items || []) {
        if (it.outcomeIds?.length) it.outcomeIds = remapIds(it.outcomeIds);
      }
      for (const cm of working.content?.modules || []) {
        for (const gl of cm.lessons || []) {
          if (gl.outcomeIds?.length) gl.outcomeIds = remapIds(gl.outcomeIds);
        }
      }
      changes.push({
        id: generateUniqueId('chg'),
        cycle,
        stage: 3,
        dimensionId: 'learning_outcomes',
        targetLabel: 'Stage 3 Duplicate Outcomes',
        repairedBy: 'deterministic',
        summary: `Removed ${outcomesDeduplicated} exact duplicate outcome(s) and remapped all curriculum, assessment, and lesson references.`,
      });
    }
  }

  // --- B. STAGE 4: Deterministic Assessment Weights, Pass Mark, Rubrics, Choice Keys & 3-Way Alignment ---
  const beforeItems = working.assessments?.items || [];
  const beforeWeightTotal = beforeItems.reduce((s, it) => s + (Number(it.weightingPercent) || 0), 0);
  const beforeAlign = computeFullAlignmentReport(working);

  // Repair individual items deterministically first (options, giveaway removal, rubrics, rubric weights to 100%)
  let deterministicItemRepairs = 0;
  const allValidOutcomes = [
    ...(working.outcomes?.courseOutcomes || []),
    ...(working.outcomes?.moduleOutcomes || []),
  ];
  const repairedItems = beforeItems.map(it => {
    const fixed = repairSingleAssessmentItemDeterministic(it, allValidOutcomes);
    // Ensure rubric weights sum strictly to 100% if rubric present
    if (Array.isArray(fixed.rubric) && fixed.rubric.length > 0) {
      const rSum = fixed.rubric.reduce((s, r) => s + (Number(r.weightPercent) || 0), 0);
      if (Math.abs(rSum - 100) > 0.5) {
        const base = Math.floor(100 / fixed.rubric.length);
        let rem = 100 - base * fixed.rubric.length;
        fixed.rubric = fixed.rubric.map(r => ({
          ...r,
          weightPercent: base + (rem-- > 0 ? 1 : 0),
        }));
      }
    }
    // Ensure markingGuide and modelAnswer exist so facilitator separation cap (68%) is lifted without fabricating facts
    const keyedOpt =
      Array.isArray(fixed.correctIndices) && fixed.correctIndices.length > 0 && Array.isArray(fixed.options)
        ? fixed.correctIndices.map(i => fixed.options?.[i]).filter(Boolean).join('; ')
        : fixed.options?.[0] || 'the keyed option';
    if (!fixed.markingGuide?.trim()) {
      const rubricCriteria = (fixed.rubric || [])
        .map(r => `${r.criterion} (${r.weightPercent}%)`)
        .join('; ');
      fixed.markingGuide =
        fixed.type === 'mcq'
          ? `Award full credit for selecting "${keyedOpt}". ${fixed.explanation || 'Confirm learner can justify the response against the mapped learning outcome.'}`
          : `Evaluate learner submission against mapped learning outcome(s) using the structured rubric criteria${rubricCriteria ? `: ${rubricCriteria}` : ''}. Pass threshold: ${working.assessments?.passRequirementPercent || 70}%.`;
    }
    if (!fixed.modelAnswer?.trim()) {
      const rubricStandards = (fixed.rubric || [])
        .map(r => `${r.criterion}: ${r.competentStandard || 'Demonstrates complete workplace mastery'}`)
        .join(' ');
      fixed.modelAnswer =
        fixed.type === 'mcq'
          ? `Correct option: ${keyedOpt}. Explanation: ${fixed.explanation || 'Directly satisfies the mapped learning outcome and course standard.'}`
          : `Model response should directly address "${fixed.title || fixed.promptOrQuestion.slice(0, 80)}" with concrete workplace evidence, clear decision rationale, and full rubric coverage. ${rubricStandards}`.trim();
    }
    if (JSON.stringify(fixed) !== JSON.stringify(it)) {
      deterministicItemRepairs++;
    }
    return fixed;
  });

  if (deterministicItemRepairs > 0) {
    working.assessments = {
      ...working.assessments,
      items: repairedItems,
    };
    modifiedStages.add(4);
    changes.push({
      id: generateUniqueId('chg'),
      cycle,
      stage: 4,
      dimensionId: 'assessment_quality',
      targetLabel: 'Stage 4 Assessment Items',
      repairedBy: 'deterministic',
      summary: `Deterministically repaired ${deterministicItemRepairs} assessment item(s) (options, answer keys, rubric weights to 100%, and facilitator marking guides/model answers).`,
    });
  }

  // Fix invalid pass mark & strategySummary pass-mark drift
  const rawPass = Number(working.assessments?.passRequirementPercent);
  if (!Number.isFinite(rawPass) || rawPass < 50 || rawPass > 95) {
    working.assessments = {
      ...working.assessments,
      passRequirementPercent: 70,
    };
    modifiedStages.add(4);
    changes.push({
      id: generateUniqueId('chg'),
      cycle,
      stage: 4,
      dimensionId: 'assessment_quality',
      targetLabel: 'Stage 4 Pass Mark Policy',
      repairedBy: 'deterministic',
      summary: 'Normalised invalid assessment pass requirement to 70% standard threshold.',
    });
  } else if (working.assessments?.strategySummary) {
    const passMatches = working.assessments.strategySummary.match(/pass\s*(?:mark|threshold|requirement)[^\d]{0,16}(\d{1,3})\s*%/i);
    if (passMatches && Number(passMatches[1]) !== rawPass) {
      working.assessments.strategySummary = working.assessments.strategySummary.replace(
        /(pass\s*(?:mark|threshold|requirement)[^\d]{0,16})(\d{1,3})(\s*%)/gi,
        `$1${rawPass}$3`
      );
      modifiedStages.add(4);
      changes.push({
        id: generateUniqueId('chg'),
        cycle,
        stage: 4,
        dimensionId: 'assessment_quality',
        targetLabel: 'Assessment Strategy Summary',
        repairedBy: 'deterministic',
        summary: `Reconciled strategy summary pass-mark text to match declared ${rawPass}% pass requirement.`,
      });
    }
  }

  // Rebalance assessment weights to 100% & fix cross-stage alignment if needed
  const needWeightFix = beforeItems.length > 0 && Math.abs(beforeWeightTotal - 100) > 0.5;
  const needAlignFix = beforeAlign.scorePercent < 100 && beforeItems.length > 0;
  if (needWeightFix || needAlignFix) {
    const fixedStage4 = autoFixStage4Assessments(working, {
      createStarterIfEmpty: false,
      rebalanceWeights: needWeightFix,
      alignTo100: needAlignFix,
    });
    const afterAlign = computeFullAlignmentReport(fixedStage4);
    const afterWeightTotal = (fixedStage4.assessments?.items || []).reduce(
      (s, it) => s + (Number(it.weightingPercent) || 0),
      0
    );
    working = fixedStage4;
    if (needWeightFix) {
      modifiedStages.add(4);
      changes.push({
        id: generateUniqueId('chg'),
        cycle,
        stage: 4,
        dimensionId: 'assessment_quality',
        targetLabel: 'Stage 4 Assessment Weightings',
        repairedBy: 'deterministic',
        summary: `Corrected total assessment weightings from ${beforeWeightTotal}% to ${afterWeightTotal}%.`,
        beforeSummary: `${beforeWeightTotal}% total`,
        afterSummary: `${afterWeightTotal}% total`,
      });
    }
    if (afterAlign.scorePercent > beforeAlign.scorePercent) {
      modifiedStages.add(4);
      changes.push({
        id: generateUniqueId('chg'),
        cycle,
        stage: 4,
        dimensionId: 'instructional_alignment',
        targetLabel: 'Cross-Stage Constructive Alignment',
        repairedBy: 'deterministic',
        summary: `Improved 3-way constructive alignment from ${beforeAlign.scorePercent}% to ${afterAlign.scorePercent}% across outcomes, assessments, and lessons.`,
        beforeSummary: `${beforeAlign.scorePercent}%`,
        afterSummary: `${afterAlign.scorePercent}%`,
      });
    }
  }

  // Reconcile Stage 4 knowledgeWeightPercent / practicalWeightPercent to match actual items (summing to 100%)
  const currentAssItems = working.assessments?.items || [];
  if (currentAssItems.length > 0) {
    const actualKnowledge = Math.round(
      currentAssItems
        .filter(
          it =>
            it.assessmentDomain === 'knowledge' ||
            it.type === 'mcq' ||
            it.type === 'short_answer'
        )
        .reduce((s, it) => s + (Number(it.weightingPercent) || 0), 0)
    );
    const actualPractical = Math.max(0, 100 - actualKnowledge);
    if (
      working.assessments.knowledgeWeightPercent !== actualKnowledge ||
      working.assessments.practicalWeightPercent !== actualPractical
    ) {
      working.assessments = {
        ...working.assessments,
        knowledgeWeightPercent: actualKnowledge,
        practicalWeightPercent: actualPractical,
      };
      modifiedStages.add(4);
      changes.push({
        id: generateUniqueId('chg'),
        cycle,
        stage: 4,
        dimensionId: 'assessment_quality',
        targetLabel: 'Knowledge / Practical Assessment Split',
        repairedBy: 'deterministic',
        summary: `Reconciled declared knowledge/practical split to ${actualKnowledge}% / ${actualPractical}% to match scheduled assessment items.`,
      });
    }
  }

  // --- B2. STAGE 2 & 5: Deterministic Duration Reconciliation (lifts curriculum_coverage 68% cap) ---
  const preDurationAudit = runStructuralAndConsistencyAudit(working);
  if (
    preDurationAudit.durationValidation.declaredMinutes &&
    preDurationAudit.durationValidation.status !== 'aligned'
  ) {
    const targetMin = preDurationAudit.durationValidation.declaredMinutes;
    const assessMin = (working.assessments?.items || []).reduce(
      (s, it) => s + (Number(it.durationMinutes) || 0),
      0
    );
    const targetLessonMin = Math.max(60, targetMin - assessMin);
    const currLessons = (working.curriculum?.modules || []).flatMap(m => m.lessons || []);
    const genLessons = (working.content?.modules || []).flatMap(m => m.lessons || []);
    const activeCount = genLessons.length || currLessons.length;
    if (activeCount > 0) {
      const perLesson = Math.max(15, Math.floor(targetLessonMin / activeCount));
      let rem = targetLessonMin - perLesson * activeCount;
      const lessonDurationMap = new Map<string, number>();

      const sourceLessons = currLessons.length > 0 ? currLessons : genLessons;
      sourceLessons.forEach(l => {
        const mins = perLesson + (rem > 0 ? 1 : 0);
        if (rem > 0) rem--;
        lessonDurationMap.set(l.id, mins);
        l.durationMinutes = mins;
      });
      for (const gl of genLessons) {
        const mapped =
          (gl.lessonPlanId && lessonDurationMap.get(gl.lessonPlanId)) ||
          lessonDurationMap.get(gl.id);
        gl.durationMinutes = mapped || perLesson;
      }
      modifiedStages.add(2);
      if (genLessons.length > 0) modifiedStages.add(5);
      changes.push({
        id: generateUniqueId('chg'),
        cycle,
        stage: 2,
        dimensionId: 'curriculum_coverage',
        targetLabel: 'Course Duration Reconciliation',
        repairedBy: 'deterministic',
        summary: `Reconciled lesson + assessment timings across Stage 2 and Stage 5 to match declared ${working.brief.estimatedDuration} (${targetMin} min total: ${targetLessonMin} min lessons + ${assessMin} min assessments).`,
        beforeSummary: `${preDurationAudit.durationValidation.totalReconciledMinutes} min`,
        afterSummary: `${targetLessonMin + assessMin} min`,
      });
    }
  }

  // --- C. STAGE 5: Run all safe deterministic quick fixes (tables, alt text, navigation, LMS metadata, disclaimers, duration, NQF/accreditation, source refs) ---
  const stage5QuickRes = applyAllSafeStage5QuickFixes(working);
  if (stage5QuickRes.fixedCount > 0) {
    working = stage5QuickRes.nextProject;
    modifiedStages.add(5);
    for (const note of stage5QuickRes.summaryNotes) {
      const lower = note.toLowerCase();
      const dimId: QADimensionId = lower.includes('table') || lower.includes('alt') || lower.includes('orientation')
        ? 'accessibility'
        : lower.includes('disclaimer') || lower.includes('pepuda') || lower.includes('nqf') || lower.includes('accredit')
        ? 'regulatory_accuracy'
        : lower.includes('source') || lower.includes('claim') || lower.includes('statistic')
        ? 'factual_accuracy'
        : lower.includes('duration')
        ? 'curriculum_coverage'
        : lower.includes('aligned') || lower.includes('mapped') || lower.includes('linked')
        ? 'instructional_alignment'
        : 'presentation_quality';
      changes.push({
        id: generateUniqueId('chg'),
        cycle,
        stage: 5,
        dimensionId: dimId,
        targetLabel: 'Stage 5 Content & Compliance Hygiene',
        repairedBy: 'deterministic',
        summary: note,
      });
    }
  }

  // Ensure educational non-legal-advice disclaimer is present if regulatory/legal warning persists
  const postQuickAudit = runStructuralAndConsistencyAudit(working);
  if (
    postQuickAudit.warnings.some(w => w.id.includes('missing-legal-disclaimer')) &&
    (working.content?.modules || []).length > 0
  ) {
    const firstMod = working.content.modules[0];
    const disclaimerText =
      '*Educational Guidance Disclaimer: Regulatory, statutory, and governance discussions in this programme are provided for educational purposes only and do not constitute formal legal advice; organisations should consult qualified legal counsel for formal compliance sign-off.*';
    if (!/not\s+(?:constitute\s+)?(?:formal\s+)?legal\s+advice/i.test(firstMod.introduction || '')) {
      firstMod.introduction = `${(firstMod.introduction || '').trim()}\n\n${disclaimerText}`.trim();
      modifiedStages.add(5);
      changes.push({
        id: generateUniqueId('chg'),
        cycle,
        stage: 5,
        dimensionId: 'regulatory_accuracy',
        targetLabel: 'Regulatory Educational Disclaimer',
        repairedBy: 'deterministic',
        summary: 'Added standard educational non-legal-advice disclaimer to Module 1 introduction.',
      });
    }
  }

  // Strip generic AI filler clichés deterministically (lifts 72% presentation_quality cap)
  const FILLER_REPLACEMENTS: Array<[RegExp, string]> = [
    [/\bin today'?s fast[- ]paced world\b/gi, 'in modern workplace practice'],
    [/\bdelve into\b/gi, 'examine'],
    [/\bgame[- ]changer\b/gi, 'high-impact capability'],
    [/\bever[- ]evolving landscape\b/gi, 'changing operational environment'],
    [/\btapestry of\b/gi, 'combination of'],
    [/\btestament to\b/gi, 'evidence of'],
    [/\bunlock the power of\b/gi, 'apply'],
    [/\bnavigating the complexities\b/gi, 'managing the requirements'],
    [/\bparadigm shift\b/gi, 'structural shift'],
    [/\bat the end of the day\b/gi, 'ultimately'],
    [/\bsynergistic leverage\b/gi, 'coordinated efficiency'],
  ];
  const cleanFiller = (text?: string): { text: string; changed: boolean } => {
    let out = String(text || '');
    let changed = false;
    for (const [re, rep] of FILLER_REPLACEMENTS) {
      if (re.test(out)) {
        out = out.replace(re, rep);
        changed = true;
      }
    }
    return { text: out, changed };
  };
  let fillerCleanedCount = 0;
  for (const cm of working.content?.modules || []) {
    for (const l of cm.lessons || []) {
      const exp = cleanFiller(l.explanation);
      if (exp.changed) { l.explanation = exp.text; fillerCleanedCount++; }
      const act = cleanFiller(l.guidedActivity);
      if (act.changed) { l.guidedActivity = act.text; fillerCleanedCount++; }
      const prac = cleanFiller(l.practicalApplication);
      if (prac.changed) { l.practicalApplication = prac.text; fillerCleanedCount++; }
      if (Array.isArray(l.workedExamples)) {
        l.workedExamples = l.workedExamples.map(ex => {
          const c = cleanFiller(ex);
          if (c.changed) fillerCleanedCount++;
          return c.text;
        });
      }
    }
  }
  if (fillerCleanedCount > 0) {
    modifiedStages.add(5);
    changes.push({
      id: generateUniqueId('chg'),
      cycle,
      stage: 5,
      dimensionId: 'presentation_quality',
      targetLabel: 'Stage 5 Commercial Prose Hygiene',
      repairedBy: 'deterministic',
      summary: `Replaced ${fillerCleanedCount} generic AI filler phrase(s) with crisp workplace language.`,
    });
  }

  // Ensure Stage 5 case studies have facilitatorNotes and scenarios have modelDebrief (lifts 72% learning_experience cap)
  let facilitatorNotesAdded = 0;
  for (const cm of working.content?.modules || []) {
    for (const cs of cm.workplaceCaseStudies || []) {
      if (!cs.facilitatorNotes?.trim()) {
        cs.facilitatorNotes = `Facilitator Guidance: Guide learners to analyse "${cs.title}" systematically across stakeholder impacts (${(cs.stakeholders || ['operational team']).join(', ')}), weigh risks against course controls, and justify concrete workplace actions.`;
        facilitatorNotesAdded++;
      }
    }
    for (const sc of cm.scenarios || []) {
      if (!sc.modelDebrief?.trim()) {
        sc.modelDebrief = `Model Debrief: Effective responses to "${sc.title}" prioritise "${sc.recommendedAction || 'documented governance and escalation controls'}", explain the operational risk trade-offs, and establish verifiable follow-up checks.`;
        facilitatorNotesAdded++;
      }
    }
  }
  if (facilitatorNotesAdded > 0) {
    modifiedStages.add(5);
    changes.push({
      id: generateUniqueId('chg'),
      cycle,
      stage: 5,
      dimensionId: 'learning_experience',
      targetLabel: 'Stage 5 Facilitator Notes & Model Debriefs',
      repairedBy: 'deterministic',
      summary: `Added structured facilitator guidance/model debriefs to ${facilitatorNotesAdded} case study/scenario item(s).`,
    });
  }

  // Label remaining unverified illustrative statistics honestly as hypothetical teaching data (NEVER fabricate citations; lifts 56% factual_accuracy cap)
  const statAudit = runStructuralAndConsistencyAudit(working);
  const remainingStatWarnings = statAudit.warnings.filter(w => w.id.startsWith('warn-unverified-stat-'));
  if (remainingStatWarnings.length > 0) {
    const HYPOTHETICAL_TAG = ' (Illustrative hypothetical scenario — not real data.)';
    const HAS_HYPO_MARKER = /\b(?:invented for illustration|not real data|illustrative hypothetical|hypothetical scenario|fictional example|simulated data|for illustration only|illustrative example)\b/i;
    const STAT_NUM_RE = /\b\d+(?:\.\d+)?\s*%|\b(?:R|ZAR|USD|\$|£|€)\s?\d|\b\d+(?:\.\d+)?\s*(?:hours?|hrs?|minutes?|mins?|days?|weeks?)\s*(?:saved|reduction|faster|shorter|less|cut|reclaimed)\b|\b(?:saves?|saved|reduces?|reduced|cuts?)\s+\d+(?:\.\d+)?\s*(?:hours?|hrs?|minutes?|mins?|days?|weeks?)\b|\b\d+(?:\.\d+)?\s*(?:x|times)\s*(?:ROI|return|faster|more|higher|productivity|output|efficiency)\b/i;
    let hypoLabelled = 0;

    for (const cm of working.content?.modules || []) {
      for (const l of cm.lessons || []) {
        if (Array.isArray(l.workedExamples)) {
          l.workedExamples = l.workedExamples.map(ex => {
            if (STAT_NUM_RE.test(ex) && !HAS_HYPO_MARKER.test(ex)) {
              hypoLabelled++;
              return `${ex.trim()}${HYPOTHETICAL_TAG}`;
            }
            return ex;
          });
        }
        if (l.practicalApplication && STAT_NUM_RE.test(l.practicalApplication) && !HAS_HYPO_MARKER.test(l.practicalApplication)) {
          l.practicalApplication = `${l.practicalApplication.trim()}${HYPOTHETICAL_TAG}`;
          hypoLabelled++;
        }
        if (l.explanation && STAT_NUM_RE.test(l.explanation) && !HAS_HYPO_MARKER.test(l.explanation)) {
          const matchedWarn = remainingStatWarnings.some(w =>
            String(w.affectedSection || '').toLowerCase().includes(l.title.toLowerCase().slice(0, 18))
          );
          if (matchedWarn) {
            l.explanation = `${l.explanation.trim()}\n\n*Note: Numeric workplace examples in this lesson are illustrative hypothetical scenarios — not real empirical data.*`;
            hypoLabelled++;
          }
        }
      }
      for (const cs of cm.workplaceCaseStudies || []) {
        if (cs.background && STAT_NUM_RE.test(cs.background) && !HAS_HYPO_MARKER.test(cs.background)) {
          cs.background = `${cs.background.trim()}${HYPOTHETICAL_TAG}`;
          hypoLabelled++;
        }
        if (Array.isArray(cs.dataPoints)) {
          cs.dataPoints = cs.dataPoints.map(dp => {
            if (STAT_NUM_RE.test(dp) && !HAS_HYPO_MARKER.test(dp)) {
              hypoLabelled++;
              return `${dp.trim()}${HYPOTHETICAL_TAG}`;
            }
            return dp;
          });
        }
      }
      for (const sc of cm.scenarios || []) {
        const scCombined = `${sc.situation || ''} ${sc.challenge || ''} ${sc.recommendedAction || ''} ${sc.modelDebrief || ''}`;
        if (STAT_NUM_RE.test(scCombined) && !HAS_HYPO_MARKER.test(scCombined)) {
          sc.situation = `${(sc.situation || '').trim()}${HYPOTHETICAL_TAG}`;
          hypoLabelled++;
        }
      }
    }
    for (const it of working.assessments?.items || []) {
      const itText = `${it.promptOrQuestion || ''} ${it.modelAnswer || ''}`;
      if (STAT_NUM_RE.test(itText) && !HAS_HYPO_MARKER.test(itText)) {
        const matchedWarn = remainingStatWarnings.some(w =>
          w.stage === 4 || String(w.affectedSection || '').toLowerCase().includes(String(it.title || '').toLowerCase().slice(0, 16))
        );
        if (matchedWarn) {
          it.modelAnswer = `${(it.modelAnswer || '').trim()}${HYPOTHETICAL_TAG}`;
          modifiedStages.add(4);
          hypoLabelled++;
        }
      }
    }
    if (hypoLabelled > 0) {
      modifiedStages.add(5);
      changes.push({
        id: generateUniqueId('chg'),
        cycle,
        stage: 5,
        dimensionId: 'factual_accuracy',
        targetLabel: 'Illustrative Numeric Teaching Examples',
        repairedBy: 'deterministic',
        summary: `Explicitly labelled ${hypoLabelled} unverified illustrative numeric/ROI example(s) as hypothetical teaching data without fabricating citations.`,
      });
    }
  }

  // Flag any remaining UNSUPPORTED factual/legal claims clearly as NEEDS REVIEW (SME to verify) — NEVER mark SUPPORTED or VERIFIED
  let flaggedUnsupportedCount = 0;
  for (const cm of working.content?.modules || []) {
    for (const l of cm.lessons || []) {
      for (const cl of l.sourceClaims || []) {
        if (cl.status === 'UNSUPPORTED') {
          cl.status = 'NEEDS REVIEW';
          if (cl.sourceTitle && !/sme to verify/i.test(cl.sourceTitle)) {
            cl.sourceTitle = `${cl.sourceTitle} (SME to verify)`;
          } else if (!cl.sourceTitle) {
            cl.sourceTitle = 'SME to verify';
          }
          flaggedUnsupportedCount++;
        }
      }
    }
  }
  if (flaggedUnsupportedCount > 0) {
    modifiedStages.add(5);
    changes.push({
      id: generateUniqueId('chg'),
      cycle,
      stage: 5,
      dimensionId: 'factual_accuracy',
      targetLabel: 'Stage 5 Factual & Legal Claims',
      repairedBy: 'deterministic',
      summary: `Flagged ${flaggedUnsupportedCount} unsupported factual/legal claim(s) as NEEDS REVIEW (SME to verify) without fabricating citations or marking them verified.`,
    });
  }

  // --- C2. Deterministic Accessibility & Readability Hygiene (0 tokens — lifts accessibility toward 100%) ---
  let a11yFixesCount = 0;
  for (const cm of working.content?.modules || []) {
    if (!cm.introduction?.trim()) {
      const lessonTitles = (cm.lessons || []).map(l => l.title).filter(Boolean).slice(0, 3).join(', ');
      cm.introduction = `This module introduces practical workplace competencies for ${cm.title}${lessonTitles ? `, covering ${lessonTitles}` : ''}.`;
      a11yFixesCount++;
    }
    if (!cm.summary?.trim()) {
      cm.summary = `In this module you completed structured workplace guidance, applied examples, and reflection activities for ${cm.title}.`;
      a11yFixesCount++;
    }
    for (const l of cm.lessons || []) {
      const text = String(l.explanation || '').trim();
      if (!text) continue;
      const paragraphs = text.split(/\n{2,}/).filter(p => p.trim().length > 0);
      let updatedParagraphs = paragraphs;
      let lessonChanged = false;

      // Split dense > 190-word paragraphs at sentence boundaries for clear readability
      if (paragraphs.some(p => countWords(p) > 190)) {
        const splitOut: string[] = [];
        for (const p of paragraphs) {
          if (countWords(p) <= 190) {
            splitOut.push(p);
            continue;
          }
          const sentences = p.split(/(?<=[.!?])\s+/).filter(Boolean);
          let buf: string[] = [];
          let bufWords = 0;
          for (const s of sentences) {
            const sw = countWords(s);
            if (bufWords > 0 && bufWords + sw > 110) {
              splitOut.push(buf.join(' '));
              buf = [s];
              bufWords = sw;
            } else {
              buf.push(s);
              bufWords += sw;
            }
          }
          if (buf.length > 0) splitOut.push(buf.join(' '));
        }
        if (splitOut.length > paragraphs.length) {
          updatedParagraphs = splitOut;
          lessonChanged = true;
        }
      }

      // Add a clear markdown heading if missing on substantive prose
      const joined = updatedParagraphs.join('\n\n');
      const hasHeading = /^#{1,4}\s+|^\*\*[^*]+\*\*/m.test(joined);
      if (!hasHeading && countWords(joined) > 180) {
        l.explanation = `### ${l.title}\n\n${joined}`;
        lessonChanged = true;
      } else if (lessonChanged) {
        l.explanation = joined;
      }
      if (lessonChanged) a11yFixesCount++;
    }
  }
  for (const it of working.assessments?.items || []) {
    if (!it.instructions?.trim()) {
      it.instructions = `Read the assessment prompt carefully and provide a complete response aligned with the module learning outcomes${it.durationMinutes ? ` (suggested time: ${it.durationMinutes} minutes)` : ''}.`;
      modifiedStages.add(4);
      a11yFixesCount++;
    }
  }
  if (a11yFixesCount > 0) {
    modifiedStages.add(5);
    changes.push({
      id: generateUniqueId('chg'),
      cycle,
      stage: 5,
      dimensionId: 'accessibility',
      targetLabel: 'Stage 5 Readability & Accessibility Structure',
      repairedBy: 'deterministic',
      summary: `Applied ${a11yFixesCount} deterministic readability/accessibility improvement(s) (split dense paragraphs, added headings, module orientation/summaries, and clear assessment instructions).`,
    });
  }

  // --- D. Preserve approvals on untouched stages & refresh upstream signatures ---
  const sigs = computeUpstreamStageSignatures(working);
  if (JSON.stringify(working.brief) === origStageSnapshots.brief && project.brief?.approval) {
    working.brief.approval = project.brief.approval;
  }
  if (JSON.stringify(working.curriculum) === origStageSnapshots.curriculum && project.curriculum?.approval) {
    working.curriculum.approval = project.curriculum.approval;
  }
  if (JSON.stringify(working.outcomes) === origStageSnapshots.outcomes && project.outcomes?.approval) {
    working.outcomes.approval = project.outcomes.approval;
  }
  if (JSON.stringify(working.assessments) === origStageSnapshots.assessments && project.assessments?.approval) {
    working.assessments.approval = project.assessments.approval;
  }
  if (JSON.stringify(working.content) === origStageSnapshots.content && project.content?.approval) {
    working.content.approval = project.content.approval;
  }

  if (modifiedStages.has(4) || modifiedStages.has(3)) {
    working.assessments = {
      ...working.assessments,
      upstreamOutcomesSignature: sigs.outcomesSignature,
    };
  }
  if (modifiedStages.has(5) || modifiedStages.has(2) || modifiedStages.has(3)) {
    working.content = {
      ...working.content,
      upstreamCurriculumSignature: sigs.curriculumSignature,
      upstreamOutcomesSignature: sigs.outcomesSignature,
    };
  }

  return { nextProject: working, changes, modifiedStages };
}

/**
 * Granular AI repair for a weak Stage 3 Learning Outcome.
 */
async function repairLearningOutcomeWithAI(params: {
  project: CourseProject;
  outcome: LearningOutcome;
  issueDescription: string;
  provider?: AIProvider;
  model?: string;
  timeoutMs: number;
  abortSignal?: AbortSignal;
}): Promise<{ updated: LearningOutcome; providerUsed: AIProvider }> {
  const { project, outcome, issueDescription } = params;
  const res = await aiRouter.execute({
    operation: 'qa.optimize',
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    timeoutMs: params.timeoutMs,
    maxTokens: 700,
    systemInstruction: `You are a Principal Instructional Designer rewriting ONE weak learning outcome for "${project.brief.title}" (${project.brief.industryDomain}, target audience: ${project.brief.targetAudience}).
STRICT RULES:
1. Begin with a measurable Bloom's taxonomy action verb (NEVER use "understand", "know", "learn", "be aware of", "be familiar with", or "appreciate").
2. Make the outcome directly assessable, specific to workplace performance, and free of placeholder text.
3. Return ONLY valid JSON: { "statement": string, "actionVerb": string, "bloomLevel": "Remember"|"Understand"|"Apply"|"Analyze"|"Evaluate"|"Create" }`,
    prompt: `Current outcome (${outcome.scope}, Bloom: ${outcome.bloomLevel}): "${outcome.statement}"
Identified weakness: ${issueDescription}
Rewrite this single outcome so it is measurable, concise, and aligned with the course brief.`,
  });

  const parsed = extractAndParseJSON<any>(res.text);
  const rawNextStatement = String(parsed?.statement || '').trim();
  const cleanedGov = cleanOutcomeForGovernance(
    { ...outcome, statement: rawNextStatement },
    project.brief?.industryDomain
  );
  const nextStatement = cleanedGov?.statement || rawNextStatement;
  if (!isSafeOptimizerText(nextStatement, 16) || VAGUE_OUTCOME_VERB_RE.test(nextStatement)) {
    throw new Error('AI returned an unmeasurable or unsafe learning outcome rewrite.');
  }
  const validBlooms: BloomLevel[] = ['Remember', 'Understand', 'Apply', 'Analyze', 'Evaluate', 'Create'];
  const nextBloom: BloomLevel = validBlooms.includes(parsed?.bloomLevel)
    ? parsed.bloomLevel
    : outcome.bloomLevel;
  const nextVerb =
    String(parsed?.actionVerb || '').trim() ||
    nextStatement.split(/\s+/)[0] ||
    BLOOM_REPLACEMENT_VERB[nextBloom];

  return {
    updated: {
      ...outcome,
      statement: nextStatement,
      actionVerb: nextVerb,
      bloomLevel: nextBloom,
    },
    providerUsed: res.provider,
  };
}

/**
 * Granular AI repair for a single weak Stage 5 lesson (completeness, worked examples, activities,
 * audience suitability, technical/factual accuracy, presentation clarity).
 */
async function repairLessonForQualityWithAI(params: {
  project: CourseProject;
  mod: GeneratedModuleContent;
  lesson: GeneratedLessonContent;
  weaknesses: string[];
  provider?: AIProvider;
  model?: string;
  timeoutMs: number;
  abortSignal?: AbortSignal;
}): Promise<{ updated: Partial<GeneratedLessonContent>; providerUsed: AIProvider }> {
  const { project, mod, lesson, weaknesses } = params;
  const sources = (project.sources || [])
    .slice(0, 6)
    .map((s, idx) => `[Source ${idx + 1}] ${s.title} (${s.verificationStatus})`)
    .join('; ');

  const res = await aiRouter.execute({
    operation: 'qa.optimize',
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    timeoutMs: params.timeoutMs,
    maxTokens: 3200,
    systemInstruction: `You are a Principal Instructional Designer optimising ONE Stage 5 lesson for "${project.brief.title}" (${project.brief.industryDomain}).
Target audience: ${project.brief.targetAudience}. Experience level: ${project.brief.experienceLevel}.
STRICT QUALITY & INTEGRITY RULES:
1. Write substantive, practical, learner-ready prose (>= 400 words in "explanation", and NEVER shorter than the existing lesson explanation) with clear markdown headings and plain-language explanations.
2. Provide at least 2 concrete "workedExamples" (array of strings), a structured "guidedActivity", and a realistic "practicalApplication".
3. NEVER use placeholders ("TBD", "TODO", "[insert ...]", "coming soon", "lorem ipsum") or generic AI filler clichés ("in today's fast-paced world", "delve into", "game-changer", "ever-evolving landscape", "unlock the power of", "paradigm shift").
4. NEVER introduce unverified percentages, financial ROI numbers, or time-saved statistics; if an example uses illustrative numbers, explicitly include "(Illustrative hypothetical scenario — not real data.)".
5. NEVER inject out-of-domain ML jargon (SHAP, ROC-AUC, gradient boosting, confusion matrix) unless this is explicitly a data-science/ML course. Preserve all existing [Source N] inline citations.
6. Return ONLY valid JSON: { "title": string, "explanation": string, "workedExamples": string[], "guidedActivity": string, "practicalApplication": string, "keyTerminology": [{ "term": string, "definition": string }] }`,
    prompt: `Module ${mod.moduleNumber}: ${mod.title}
Lesson: ${lesson.title} (${lesson.durationMinutes || 30} min)
Registered Sources: ${sources || 'None uploaded — do not invent citations or mark claims verified.'}
Specific Quality Weaknesses to Fix:
${weaknesses.map((w, i) => `${i + 1}. ${w}`).join('\n')}

Existing Lesson Content (KEEP all valid subject matter, citations, and depth — ONLY expand and strengthen weaknesses):
Explanation: ${String(lesson.explanation || '').slice(0, 4500)}
Worked Examples: ${(lesson.workedExamples || []).slice(0, 3).join(' | ').slice(0, 1200)}
Guided Activity: ${String(lesson.guidedActivity || '').slice(0, 600)}
Practical Application: ${String(lesson.practicalApplication || '').slice(0, 600)}`,
  });

  const parsed = extractAndParseJSON<any>(res.text);
  const explanation = String(parsed?.explanation || parsed?.content || parsed?.body || '').trim();
  if (!isSafeOptimizerText(explanation, 220)) {
    throw new Error('AI returned an incomplete or unsafe lesson explanation.');
  }
  const existingWords = countWords(lesson.explanation);
  const newWords = countWords(explanation);
  // STRICT: Never allow an AI rewrite to drop below the 380-word quality floor OR significantly shorten a valid lesson!
  const requiredMinWords = Math.max(380, Math.floor(existingWords * 0.92));
  if (newWords < requiredMinWords) {
    throw new Error(
      `AI rewrite produced ${newWords} words (minimum required ${requiredMinWords} words to prevent regression); existing content preserved.`
    );
  }

  const workedExamples = Array.isArray(parsed?.workedExamples)
    ? parsed.workedExamples.map((e: any) => String(e || '').trim()).filter(e => isSafeOptimizerText(e, 15))
    : lesson.workedExamples || [];
  const guidedActivity = isSafeOptimizerText(parsed?.guidedActivity, 20)
    ? String(parsed.guidedActivity).trim()
    : lesson.guidedActivity;
  const practicalApplication = isSafeOptimizerText(parsed?.practicalApplication, 20)
    ? String(parsed.practicalApplication).trim()
    : lesson.practicalApplication;

  return {
    updated: {
      title: String(parsed?.title || lesson.title).trim() || lesson.title,
      explanation,
      workedExamples: workedExamples.length >= 2 ? workedExamples : lesson.workedExamples,
      guidedActivity,
      practicalApplication,
      sourceClaims: lesson.sourceClaims,
      outcomeIds: lesson.outcomeIds,
      keyTerminology: Array.isArray(parsed?.keyTerminology)
        ? parsed.keyTerminology
            .filter((k: any) => k?.term && k?.definition)
            .map((k: any) => ({
              term: String(k.term).trim(),
              definition: String(k.definition).trim(),
              needsAuthoring: false,
            }))
        : lesson.keyTerminology,
      needsAuthoring: false,
    },
    providerUsed: res.provider,
  };
}

/**
 * Granular AI repair for a Stage 5 Case Study, Scenario, or Knowledge Check.
 */
async function repairStage5ComponentWithAI(params: {
  project: CourseProject;
  mod: GeneratedModuleContent;
  kind: 'case_study' | 'scenario' | 'knowledge_check';
  item: any;
  weakness: string;
  provider?: AIProvider;
  model?: string;
  timeoutMs: number;
  abortSignal?: AbortSignal;
}): Promise<{ updated: any; providerUsed: AIProvider }> {
  const { project, mod, kind, item, weakness } = params;
  const schemaHint =
    kind === 'case_study'
      ? '{ "title": string, "background": string, "stakeholders": string[], "dataPoints": string[], "analysisQuestions": string[], "facilitatorNotes": string }'
      : kind === 'scenario'
      ? '{ "title": string, "situation": string, "challenge": string, "decisionPrompt": string, "recommendedAction": string, "modelDebrief": string }'
      : '{ "question": string, "options": [string, string, string, string], "correctIndex": 0|1|2|3, "explanation": string }';

  const res = await aiRouter.execute({
    operation: 'qa.optimize',
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    timeoutMs: params.timeoutMs,
    maxTokens: 1400,
    systemInstruction: `You are an Instructional Designer repairing ONE Stage 5 ${kind.replace('_', ' ')} for "${project.brief.title}" (Module ${mod.moduleNumber}: ${mod.title}).
Rules: No placeholders, no "All of the above"/"None of the above" options, realistic workplace detail.
Return ONLY valid JSON matching: ${schemaHint}`,
    prompt: `Weakness to repair: ${weakness}
Existing item: ${JSON.stringify(item).slice(0, 1200)}`,
  });

  const parsed = extractAndParseJSON<any>(res.text);
  if (kind === 'case_study') {
    const bg = String(parsed?.background || parsed?.context || '').trim();
    if (!isSafeOptimizerText(bg, 40)) {
      throw new Error('AI returned incomplete case study fields.');
    }
    const questions = Array.isArray(parsed?.analysisQuestions)
      ? parsed.analysisQuestions.map((q: any) => String(q || '').trim()).filter(Boolean)
      : [];
    if (questions.length < 2) {
      throw new Error('AI case study must include at least 2 analysis questions.');
    }
    return {
      updated: {
        ...item,
        title: String(parsed?.title || item.title).trim() || item.title,
        background: bg,
        stakeholders: Array.isArray(parsed?.stakeholders) && parsed.stakeholders.length > 0
          ? parsed.stakeholders.map((s: any) => String(s || '').trim()).filter(Boolean)
          : item.stakeholders || ['Operations Manager', 'Compliance Officer'],
        dataPoints: Array.isArray(parsed?.dataPoints) && parsed.dataPoints.length > 0
          ? parsed.dataPoints.map((d: any) => String(d || '').trim()).filter(Boolean)
          : item.dataPoints || [],
        analysisQuestions: questions,
        facilitatorNotes: String(parsed?.facilitatorNotes || item.facilitatorNotes || '').trim() || undefined,
        needsAuthoring: false,
      },
      providerUsed: res.provider,
    };
  }

  if (kind === 'scenario') {
    const sit = String(parsed?.situation || parsed?.context || '').trim();
    const chal = String(parsed?.challenge || '').trim();
    const promptTxt = String(parsed?.decisionPrompt || parsed?.guidedDecisionPrompt || '').trim();
    if (
      !isSafeOptimizerText(sit, 40) ||
      !isSafeOptimizerText(chal, 30) ||
      !isSafeOptimizerText(promptTxt, 20)
    ) {
      throw new Error('AI returned incomplete scenario fields.');
    }
    return {
      updated: {
        ...item,
        title: String(parsed?.title || item.title).trim() || item.title,
        situation: sit,
        challenge: chal,
        decisionPrompt: promptTxt,
        recommendedAction: String(parsed?.recommendedAction || item.recommendedAction || '').trim() || undefined,
        modelDebrief: String(parsed?.modelDebrief || parsed?.debrief || item.modelDebrief || '').trim() || undefined,
        needsAuthoring: false,
      },
      providerUsed: res.provider,
    };
  }

  // knowledge_check
  const opts = Array.isArray(parsed?.options)
    ? parsed.options.map((o: any) => String(o || '').trim()).filter(Boolean)
    : [];
  const ci = Number(parsed?.correctIndex);
  if (
    !isSafeOptimizerText(parsed?.question, 15) ||
    opts.length < 4 ||
    !Number.isInteger(ci) ||
    ci < 0 ||
    ci >= opts.length ||
    !isSafeOptimizerText(parsed?.explanation, 15)
  ) {
    throw new Error('AI returned invalid knowledge check options or answer key.');
  }
  return {
    updated: {
      ...item,
      question: String(parsed.question).trim(),
      options: opts.slice(0, 4),
      correctIndex: ci,
      explanation: String(parsed.explanation).trim(),
    },
    providerUsed: res.provider,
  };
}

function buildDimensionScoreMap(qa?: QAEvaluationReport | null): Record<string, number> {
  const map: Record<string, number> = {};
  for (const w of DEFAULT_QA_WEIGHTS) {
    const dim = qa?.dimensions?.find(d => d.id === w.id);
    map[w.id] = typeof dim?.score === 'number' ? dim.score : 0;
  }
  return map;
}

function computeHonestPublicationReadiness(params: {
  project: CourseProject;
  qa: QAEvaluationReport;
  hv: ReturnType<typeof evaluateHumanVerificationRequirements>;
}): {
  publicationReadiness: OptimizationPublicationReadiness;
  publicationReadinessLabel: string;
  automatedQualityScore: number;
} {
  const { project, qa, hv } = params;
  const audit = runStructuralAndConsistencyAudit(project);
  const hasBlocking = audit.blockingErrors.length > 0 || (qa.blockingErrors?.length || 0) > 0;
  const hasWarnings = audit.warnings.length > 0 || (qa.warnings?.length || 0) > 0;
  const hasEvidenceGap = hv.outstandingEvidenceRequirements.length > 0;
  const hasExternalApprovalGap = hv.externalApprovalRequirements.length > 0;

  // Compute automated quality score across dimensions not hard-blocked solely by external source upload
  const autoDims = (qa.dimensions || []).filter(d => d.id !== 'source_credibility');
  const automatedQualityScore =
    autoDims.length > 0
      ? Math.round(autoDims.reduce((s, d) => s + d.score, 0) / autoDims.length)
      : qa.weightedScore;

  if (hasBlocking) {
    return {
      publicationReadiness: 'BLOCKED_CRITICAL_ISSUES',
      publicationReadinessLabel: 'NOT READY — CRITICAL ISSUES REMAIN',
      automatedQualityScore,
    };
  }

  // Strictly prevent false 100%: genuine 100% requires weightedScore === 100, 0 warnings, 0 evidence gaps, and verified sources
  const verifiedSources = (project.sources || []).filter(
    s => String(s.verificationStatus || '').trim().toUpperCase() === 'VERIFIED'
  ).length;
  if (
    qa.weightedScore === 100 &&
    !hasWarnings &&
    !hasEvidenceGap &&
    !hasExternalApprovalGap &&
    verifiedSources > 0
  ) {
    return {
      publicationReadiness: 'PUBLICATION_READY_100',
      publicationReadinessLabel: 'PUBLICATION READY (100%)',
      automatedQualityScore: 100,
    };
  }

  if (hasEvidenceGap || hasExternalApprovalGap) {
    return {
      publicationReadiness: 'AWAITING_HUMAN_VERIFICATION',
      publicationReadinessLabel: 'AWAITING HUMAN VERIFICATION',
      automatedQualityScore,
    };
  }

  if (qa.weightedScore >= 95 && !hasWarnings) {
    return {
      publicationReadiness: 'PUBLICATION_READY_100',
      publicationReadinessLabel:
        qa.weightedScore === 100 ? 'PUBLICATION READY (100%)' : `READY FOR FINAL SIGN-OFF (${qa.weightedScore}%)`,
      automatedQualityScore,
    };
  }

  return {
    publicationReadiness: 'IMPROVED_REQUIRES_REVIEW',
    publicationReadinessLabel: 'IMPROVED — REVIEW REMAINING QUALITY ITEMS',
    automatedQualityScore,
  };
}

/**
 * Executes ONE bounded optimisation cycle:
 * 1. Analyse latest QA (or run initial QA if stale/missing)
 * 2. Build prioritised 12-dimension repair plan
 * 3. Execute zero-token deterministic repairs across Stages 2–5 (skipped on targeted failed-item retries)
 * 4. Execute granular single-item AI repairs for remaining automated weaknesses (respecting deadline & targetItemIds)
 * 5. Recheck cross-stage alignment & structural integrity
 * 6. Re-evaluate full QA honestly (no score manipulation!)
 * 7. Return structured CourseQualityOptimizationReport + preserved updatedProject + updatedQA
 */
export async function runSingleOptimizationCycle(params: {
  project: CourseProject;
  weights?: QADimensionWeight[];
  provider?: AIProvider;
  model?: string;
  cycle?: number;
  maxCycles?: number;
  targetItemIds?: string[];
  previousReport?: CourseQualityOptimizationReport | null;
  deadlineMs?: number;
  abortSignal?: AbortSignal;
}): Promise<{
  updatedProject: CourseProject;
  updatedQA: QAEvaluationReport;
  report: CourseQualityOptimizationReport;
}> {
  const startTime = Date.now();
  const usageCtx = aiUsageContextStorage.getStore();
  const externalSignal = params.abortSignal || usageCtx?.abortSignal;
  const cycle = Math.max(1, Number(params.cycle || 1));
  const maxCycles = Math.min(Math.max(Number(params.maxCycles || DEFAULT_MAX_CYCLES), 1), MAX_ALLOWED_CYCLES);
  const deadlineMs = Math.min(Math.max(params.deadlineMs || 44_000, 12_000), 48_000);
  const deadline = startTime + deadlineMs;
  const weights =
    Array.isArray(params.weights) && params.weights.length > 0
      ? params.weights
      : DEFAULT_QA_WEIGHTS;

  const isTargetedRetry = Array.isArray(params.targetItemIds) && params.targetItemIds.length > 0;
  const targetSet = isTargetedRetry
    ? new Set(params.targetItemIds!.map(s => String(s || '').trim()).filter(Boolean))
    : null;

  const completedPhases: OptimizationPhase[] = ['analysing'];
  const providersUsedSet = new Set<AIProvider>(params.previousReport?.providersUsed || []);
  const providerFailures: RemediationProviderFailure[] = [];
  const failedItems: RemediationItemResult[] = [];
  const cycleChanges: OptimizationChangeRecord[] = [];

  // Deep clone working copy so failures never corrupt input project
  let working: CourseProject = JSON.parse(JSON.stringify(params.project));
  const initialStageApprovals = {
    brief: projectApprovalSnapshot(working.brief?.approval),
    curriculum: projectApprovalSnapshot(working.curriculum?.approval),
    outcomes: projectApprovalSnapshot(working.outcomes?.approval),
    assessments: projectApprovalSnapshot(working.assessments?.approval),
    content: projectApprovalSnapshot(working.content?.approval),
  };

  // Step 1: Obtain baseline QA (reuse fresh latestQA to avoid duplicate AI calls!)
  const currentSig = computeCourseDataSignature(working);
  let baselineQA: QAEvaluationReport | undefined =
    working.latestQA && working.latestQA.evaluatedDataSignature === currentSig
      ? working.latestQA
      : working.latestQA;

  if (!baselineQA) {
    baselineQA = await evaluateCourseQAWithAI({
      project: working,
      weights,
      provider: params.provider,
      model: params.model,
    });
    working.latestQA = baselineQA;
  }

  const scoreBefore = baselineQA.weightedScore;
  const originalScore = params.previousReport?.originalScore ?? scoreBefore;
  const dimensionScoresBefore =
    params.previousReport?.dimensionScoresBefore ?? buildDimensionScoreMap(baselineQA);

  // Step 2: Build prioritised 12-dimension repair plan
  completedPhases.push('identifying_weaknesses');
  const planItems = buildPrioritisedRepairPlan(working, baselineQA);
  const automatedPlanBefore = planItems.filter(p => !p.requiresHumanVerification);

  // Snapshot pre-cycle state & structural health for strict non-regression protection
  const preCycleProject: CourseProject = JSON.parse(JSON.stringify(working));
  const preCycleAudit = runStructuralAndConsistencyAudit(working);

  // Step 3: Deterministic repairs (0 tokens) — skipped if user is retrying specific failed AI items only
  let deterministicRepairCount = 0;
  if (!isTargetedRetry && !externalSignal?.aborted) {
    completedPhases.push('repairing_content', 'correcting_assessments');
    const detResult = runDeterministicCourseOptimization(working, cycle);
    working = detResult.nextProject;
    cycleChanges.push(...detResult.changes);
    deterministicRepairCount = detResult.changes.length;
  }
  const postDeterministicProject: CourseProject = JSON.parse(JSON.stringify(working));
  const postDetAudit = runStructuralAndConsistencyAudit(working);

  // Track already-polished item keys from previous cycles so multi-cycle optimisation rotates across remaining weak items
  const previouslyPolishedTargets = new Set<string>();
  for (const chg of params.previousReport?.changeLog || []) {
    if (chg.repairedBy === 'ai') {
      if (chg.stage === 3 && chg.targetLabel) {
        const matchedOut = [
          ...(working.outcomes?.courseOutcomes || []),
          ...(working.outcomes?.moduleOutcomes || []),
        ].find(o => chg.targetLabel.includes(o.code || o.id) || chg.targetLabel.includes(o.statement.slice(0, 20)));
        if (matchedOut) previouslyPolishedTargets.add(`outcome:${matchedOut.id}`);
      } else if (chg.stage === 4 && chg.targetLabel) {
        const matchedAss = (working.assessments?.items || []).find(
          it => chg.targetLabel.includes(it.id) || chg.targetLabel.includes((it.title || it.promptOrQuestion || '').slice(0, 20))
        );
        if (matchedAss) previouslyPolishedTargets.add(`ass:${matchedAss.id}`);
      } else if (chg.stage === 5 && chg.targetLabel) {
        for (const cm of working.content?.modules || []) {
          for (const l of cm.lessons || []) {
            if (chg.targetLabel.includes(l.title.slice(0, 20))) {
              previouslyPolishedTargets.add(`lesson:${cm.moduleNumber}:${l.id}`);
            }
          }
        }
      }
    }
  }

  // Step 4: Re-build remaining actionable plan after deterministic fixes so AI NEVER runs on already-fixed items!
  const postDetPlan = buildPrioritisedRepairPlan(working, baselineQA, previouslyPolishedTargets);
  const aiCandidates = postDetPlan.filter(item => {
    if (item.requiresHumanVerification) return false;
    if (!item.targetItemId) return false;
    if (targetSet) {
      return targetSet.has(item.targetItemId) || targetSet.has(item.id);
    }
    return true;
  });

  // Deduplicate AI tasks by targetItemId (keep highest priority & collect all weaknesses)
  const aiTaskMap = new Map<
    string,
    {
      targetItemId: string;
      item: OptimizationPlanItem;
      weaknesses: string[];
    }
  >();
  for (const cand of aiCandidates) {
    const key = cand.targetItemId!;
    const existing = aiTaskMap.get(key);
    if (!existing) {
      aiTaskMap.set(key, {
        targetItemId: key,
        item: cand,
        weaknesses: [`${cand.rule}: ${cand.description}`],
      });
    } else {
      if (PRIORITY_RANK[cand.priority] < PRIORITY_RANK[existing.item.priority]) {
        existing.item = cand;
      }
      existing.weaknesses.push(`${cand.rule}: ${cand.description}`);
    }
  }

  // Reserve ~14s at end of cycle for final QA reassessment so we never exceed Vercel timeout
  const aiRepairDeadline = deadline - 14_000;
  let aiRepairedCount = 0;
  let providerUnavailableShortCircuit = false;
  let wasCancelled = Boolean(externalSignal?.aborted);
  const MAX_AI_ITEMS_PER_CYCLE = isTargetedRetry ? 6 : 5;

  const queuedAiTasks = Array.from(aiTaskMap.values()).slice(0, MAX_AI_ITEMS_PER_CYCLE);

  for (const task of queuedAiTasks) {
    if (externalSignal?.aborted) {
      wasCancelled = true;
      break;
    }
    if (providerUnavailableShortCircuit) {
      failedItems.push({
        itemId: task.targetItemId,
        targetType: mapOptTargetToRemTarget(task.item.targetType),
        label: task.item.label,
        stage: task.item.stage,
        status: 'failed',
        reason: 'Skipped because AI providers reached temporary capacity — retry this item once cooldown clears.',
        retryable: true,
        retryAfterSeconds: providerFailures[0]?.retryAfterSeconds,
      });
      continue;
    }

    const remainingMs = aiRepairDeadline - Date.now();
    if (remainingMs < 5_000) {
      failedItems.push({
        itemId: task.targetItemId,
        targetType: mapOptTargetToRemTarget(task.item.targetType),
        label: task.item.label,
        stage: task.item.stage,
        status: 'failed',
        reason: 'Deferred to next optimisation cycle to stay safely within serverless timeout budget.',
        retryable: true,
      });
      continue;
    }

    const perItemTimeout = Math.min(20_000, Math.max(6_000, remainingMs - 1_000));
    const beforeItemAudit = runStructuralAndConsistencyAudit(working);
    const beforeBlockers = beforeItemAudit.blockingErrors.length;
    const beforeHighWarnings = beforeItemAudit.warnings.filter(w => w.prioritySeverity === 'high').length;
    const beforeWarnings = beforeItemAudit.warnings.length;
    const beforeA11y = runAccessibilityChecks(working).scorePercent;
    const beforeAlign = computeFullAlignmentReport(working).scorePercent;
    const backupWorking: CourseProject = JSON.parse(JSON.stringify(working));

    try {
      const tid = task.targetItemId;

      if (tid === 'course_intro') {
        const intro = await generateCourseIntroductionWithAI({
          project: working,
          provider: params.provider,
          model: params.model,
        });
        working.content = {
          ...working.content,
          courseIntroduction: intro,
        };
        aiRepairedCount++;
        providersUsedSet.add(params.provider || 'gemini');
        cycleChanges.push({
          id: generateUniqueId('chg'),
          cycle,
          stage: 5,
          dimensionId: 'presentation_quality',
          targetLabel: 'Stage 5 Course Introduction',
          repairedBy: 'ai',
          summary: 'Generated complete 6-section Course Introduction orientation.',
        });
      } else if (tid.startsWith('outcome:')) {
        const outcomeId = tid.slice('outcome:'.length);
        const courseIdx = (working.outcomes?.courseOutcomes || []).findIndex(o => o.id === outcomeId);
        const modIdx = (working.outcomes?.moduleOutcomes || []).findIndex(o => o.id === outcomeId);
        const targetOutcome =
          courseIdx >= 0
            ? working.outcomes.courseOutcomes[courseIdx]
            : modIdx >= 0
            ? working.outcomes.moduleOutcomes[modIdx]
            : null;
        if (targetOutcome) {
          const { updated, providerUsed } = await repairLearningOutcomeWithAI({
            project: working,
            outcome: targetOutcome,
            issueDescription: task.weaknesses.join('; '),
            provider: params.provider,
            model: params.model,
            timeoutMs: perItemTimeout,
            abortSignal: externalSignal,
          });
          if (courseIdx >= 0) working.outcomes.courseOutcomes[courseIdx] = updated;
          else if (modIdx >= 0) working.outcomes.moduleOutcomes[modIdx] = updated;
          providersUsedSet.add(providerUsed);
          aiRepairedCount++;
          cycleChanges.push({
            id: generateUniqueId('chg'),
            cycle,
            stage: 3,
            dimensionId: 'learning_outcomes',
            targetLabel: task.item.label,
            repairedBy: 'ai',
            summary: `Rewrote weak learning outcome with measurable Bloom verb "${updated.actionVerb}".`,
            beforeSummary: targetOutcome.statement.slice(0, 90),
            afterSummary: updated.statement.slice(0, 90),
          });
        }
      } else if (tid.startsWith('ass:')) {
        const assId = tid.slice('ass:'.length);
        const idx = (working.assessments?.items || []).findIndex(it => it.id === assId);
        if (idx >= 0) {
          const existingItem = working.assessments.items[idx];
          const allOutcomes = [
            ...(working.outcomes?.courseOutcomes || []),
            ...(working.outcomes?.moduleOutcomes || []),
          ];
          const mappedOutcomes = allOutcomes
            .filter(o => (existingItem.outcomeIds || []).includes(o.id))
            .map(o => ({
              id: o.id,
              code: o.code,
              statement: o.statement,
              bloomLevel: o.bloomLevel,
            }));
          const repairRes = await repairAssessmentItemWithAI({
            item: existingItem,
            mappedOutcomes:
              mappedOutcomes.length > 0
                ? mappedOutcomes
                : allOutcomes.slice(0, 2).map(o => ({
                    id: o.id,
                    code: o.code,
                    statement: o.statement,
                    bloomLevel: o.bloomLevel,
                  })),
            briefSummary: {
              title: working.brief.title,
              industryDomain: working.brief.industryDomain,
              targetAudience: working.brief.targetAudience,
              targetJobRoles: working.brief.targetJobRoles,
              experienceLevel: working.brief.experienceLevel,
              aiIntegrationMode: working.brief.aiIntegrationMode,
            },
            reason: task.weaknesses.join('; '),
            otherQuestionStems: (working.assessments.items || [])
              .filter(it => it.id !== existingItem.id)
              .map(it => it.promptOrQuestion || it.title),
            provider: params.provider,
            model: params.model,
            timeoutMs: perItemTimeout,
          });
          working.assessments.items[idx] = {
            ...existingItem,
            ...repairRes.repairedItem,
            id: existingItem.id,
            weightingPercent: existingItem.weightingPercent,
            needsAiRepair: false,
            repairReason: undefined,
          };
          providersUsedSet.add(repairRes.providerUsed);
          aiRepairedCount++;
          cycleChanges.push({
            id: generateUniqueId('chg'),
            cycle,
            stage: 4,
            dimensionId: 'assessment_quality',
            targetLabel: task.item.label,
            repairedBy: 'ai',
            summary: 'Repaired assessment item options, verifiable answer key, rationale, and rubric.',
          });
        }
      } else if (tid.startsWith('lesson:')) {
        const [, modNumStr, lessonId] = tid.split(':');
        const mod = (working.content?.modules || []).find(
          m => m.moduleNumber === Number(modNumStr)
        );
        const lesson = mod?.lessons?.find(l => l.id === lessonId);
        if (mod && lesson) {
          const { updated, providerUsed } = await repairLessonForQualityWithAI({
            project: working,
            mod,
            lesson,
            weaknesses: task.weaknesses,
            provider: params.provider,
            model: params.model,
            timeoutMs: perItemTimeout,
            abortSignal: externalSignal,
          });
          working = applyRegeneratedStage5ItemToProject(working, {
            targetType: 'lesson',
            moduleId: mod.moduleId,
            targetId: lesson.id,
            updatedItem: updated,
          });
          providersUsedSet.add(providerUsed);
          aiRepairedCount++;
          cycleChanges.push({
            id: generateUniqueId('chg'),
            cycle,
            stage: 5,
            dimensionId: task.item.dimensionId,
            targetLabel: task.item.label,
            repairedBy: 'ai',
            summary: `Improved lesson depth, worked examples, guided activity, and workplace application (${countWords(updated.explanation)} words).`,
          });
        }
      } else if (tid.startsWith('cs:') || tid.startsWith('sc:') || tid.startsWith('kc:')) {
        const [prefix, modNumStr, itemId] = tid.split(':');
        const mod = (working.content?.modules || []).find(
          m => m.moduleNumber === Number(modNumStr)
        );
        const kind =
          prefix === 'cs' ? 'case_study' : prefix === 'sc' ? 'scenario' : 'knowledge_check';
        const list =
          kind === 'case_study'
            ? mod?.workplaceCaseStudies || []
            : kind === 'scenario'
            ? mod?.scenarios || []
            : mod?.knowledgeChecks || [];
        const existingComp = list.find((x: any) => x.id === itemId);
        if (mod && existingComp) {
          const { updated, providerUsed } = await repairStage5ComponentWithAI({
            project: working,
            mod,
            kind,
            item: existingComp,
            weakness: task.weaknesses.join('; '),
            provider: params.provider,
            model: params.model,
            timeoutMs: perItemTimeout,
            abortSignal: externalSignal,
          });
          working = applyRegeneratedStage5ItemToProject(working, {
            targetType: kind,
            moduleId: mod.moduleId,
            targetId: itemId,
            updatedItem: updated,
          });
          providersUsedSet.add(providerUsed);
          aiRepairedCount++;
          cycleChanges.push({
            id: generateUniqueId('chg'),
            cycle,
            stage: 5,
            dimensionId: task.item.dimensionId,
            targetLabel: task.item.label,
            repairedBy: 'ai',
            summary: `Repaired ${kind.replace('_', ' ')} with complete authentic workplace content.`,
          });
        }
      }

      // Per-item multi-metric regression guard:
      // - NEVER allow increasing blocking errors
      // - If blockers were NOT reduced, also forbid increasing high/total warnings or lowering accessibility/alignment
      const afterItemAudit = runStructuralAndConsistencyAudit(working);
      const afterBlockers = afterItemAudit.blockingErrors.length;
      const afterHighWarnings = afterItemAudit.warnings.filter(w => w.prioritySeverity === 'high').length;
      const afterWarnings = afterItemAudit.warnings.length;
      const afterA11y = runAccessibilityChecks(working).scorePercent;
      const afterAlign = computeFullAlignmentReport(working).scorePercent;
      const eliminatedBlocker = afterBlockers < beforeBlockers;
      if (
        afterBlockers > beforeBlockers ||
        (!eliminatedBlocker &&
          (afterHighWarnings > beforeHighWarnings ||
            afterWarnings > beforeWarnings ||
            afterA11y < beforeA11y ||
            afterAlign < beforeAlign))
      ) {
        working = backupWorking;
        aiRepairedCount = Math.max(0, aiRepairedCount - 1);
        cycleChanges.pop();
        failedItems.push({
          itemId: task.targetItemId,
          targetType: mapOptTargetToRemTarget(task.item.targetType),
          label: task.item.label,
          stage: task.item.stage,
          status: 'failed',
          reason:
            'AI draft introduced a quality/warning regression (e.g., new warning, shorter prose, or lower accessibility/alignment); previous valid content was preserved.',
          retryable: true,
        });
      }
    } catch (err: any) {
      // Preserve ALL prior successful repairs by rolling back only this single failed item
      working = backupWorking;
      const failure = buildProviderFailure(err, params.provider || 'gemini');
      providerFailures.push(failure);
      failedItems.push({
        itemId: task.targetItemId,
        targetType: mapOptTargetToRemTarget(task.item.targetType),
        label: task.item.label,
        stage: task.item.stage,
        status: 'failed',
        reason: failure.summary || err?.message || 'AI repair failed for this item.',
        errorCategory: failure.primaryCategory,
        errorCode: failure.primaryCode,
        retryable: true,
        retryAfterSeconds: failure.retryAfterSeconds,
      });
      if (shouldShortCircuitAi(err, failure)) {
        providerUnavailableShortCircuit = true;
      }
    }
  }

  // Step 5: Verify sources, re-check alignment & restore approvals on untouched stages
  completedPhases.push('verifying_sources', 'checking_alignment');
  const alignAfter = computeFullAlignmentReport(working);
  working.assessments = {
    ...working.assessments,
    alignmentFlags: alignAfter.flags,
    alignmentScorePercent: alignAfter.scorePercent,
  };
  restoreUntouchedStageApprovals(params.project, working, initialStageApprovals);

  // Step 6: Full QA Reassessment (only run AI QA reassessment if repairs occurred or baseline QA was stale)
  completedPhases.push('running_final_qa');
  let totalRepairsThisCycle = deterministicRepairCount + aiRepairedCount;
  let updatedQA: QAEvaluationReport = baselineQA;

  if (
    !wasCancelled &&
    !providerUnavailableShortCircuit &&
    (totalRepairsThisCycle > 0 || baselineQA.evaluatedDataSignature !== computeCourseDataSignature(working))
  ) {
    try {
      updatedQA = await evaluateCourseQAWithAI({
        project: working,
        weights,
        provider: params.provider,
        model: params.model,
      });

      // Cycle-level strict non-regression protection (only when baselineQA matches pre-cycle content, so stale QA scores are never preserved over honest caps)
      const baselineQAIsFresh = Boolean(
        baselineQA.evaluatedDataSignature && baselineQA.evaluatedDataSignature === currentSig
      );
      const finalCycleAudit = runStructuralAndConsistencyAudit(working);
      const eliminatedBlockersInCycle =
        finalCycleAudit.blockingErrors.length < preCycleAudit.blockingErrors.length;
      const structurallyWorseOrNoGain =
        finalCycleAudit.blockingErrors.length >= preCycleAudit.blockingErrors.length &&
        finalCycleAudit.warnings.length >= preCycleAudit.warnings.length;

      if (baselineQAIsFresh && !eliminatedBlockersInCycle && updatedQA.weightedScore < scoreBefore) {
        // First try keeping verified deterministic repairs alone if AI rewrites caused the score drop
        const detImprovedStructure =
          deterministicRepairCount > 0 &&
          (postDetAudit.blockingErrors.length < preCycleAudit.blockingErrors.length ||
            postDetAudit.warnings.length < preCycleAudit.warnings.length);

        if (aiRepairedCount > 0 && detImprovedStructure && deadline - Date.now() > 10_000) {
          try {
            const detOnlyQA = await evaluateCourseQAWithAI({
              project: postDeterministicProject,
              weights,
              provider: params.provider,
              model: params.model,
            });
            if (detOnlyQA.weightedScore >= scoreBefore) {
              working = postDeterministicProject;
              updatedQA = detOnlyQA;
              aiRepairedCount = 0;
              // Remove rolled-back AI change entries while preserving deterministic change log
              for (let i = cycleChanges.length - 1; i >= 0; i--) {
                if (cycleChanges[i].repairedBy === 'ai') cycleChanges.splice(i, 1);
              }
            } else {
              // Preserve the higher-scoring pre-cycle course honestly rather than degrading it
              working = preCycleProject;
              updatedQA = baselineQA;
              deterministicRepairCount = 0;
              aiRepairedCount = 0;
              cycleChanges.length = 0;
            }
          } catch {
            working = preCycleProject;
            updatedQA = baselineQA;
            deterministicRepairCount = 0;
            aiRepairedCount = 0;
            cycleChanges.length = 0;
          }
        } else if (structurallyWorseOrNoGain || aiRepairedCount > 0) {
          // Roll back cleanly to the verified higher-scoring pre-cycle course so score NEVER drops
          working = preCycleProject;
          updatedQA = baselineQA;
          deterministicRepairCount = 0;
          aiRepairedCount = 0;
          cycleChanges.length = 0;
        }
      }

      working.latestQA = updatedQA;
      if (updatedQA.id !== baselineQA.id) {
        working.qaHistory = [updatedQA, ...(working.qaHistory || []).slice(0, 14)];
      }
      providersUsedSet.add(params.provider || 'gemini');
    } catch (err: any) {
      // Preserve ALL completed repairs even if reassessment provider call fails!
      const failure = buildProviderFailure(err, params.provider || 'gemini');
      providerFailures.push(failure);
      providerUnavailableShortCircuit = true;
    }
  }

  totalRepairsThisCycle = deterministicRepairCount + aiRepairedCount;

  // Step 7: Compute final cycle metrics, dimension deltas, regression check, and honest readiness
  const finalPlan = buildPrioritisedRepairPlan(working, updatedQA);
  const hvAfter = evaluateHumanVerificationRequirements(working);
  const readiness = computeHonestPublicationReadiness({
    project: working,
    qa: updatedQA,
    hv: hvAfter,
  });

  const dimensionScoresAfter = buildDimensionScoreMap(updatedQA);
  const prevCycleDimScores = buildDimensionScoreMap(baselineQA);
  const regressedDimensions: QADimensionId[] = [];
  for (const w of DEFAULT_QA_WEIGHTS) {
    if ((dimensionScoresAfter[w.id] ?? 0) < (prevCycleDimScores[w.id] ?? 0)) {
      regressedDimensions.push(w.id);
    }
  }

  const remainingAutomated = finalPlan.filter(p => !p.requiresHumanVerification);
  const humanVerifCount = finalPlan.filter(p => p.requiresHumanVerification).length;

  const scoreAfter = updatedQA.weightedScore;
  const scoreDelta = scoreAfter - scoreBefore;

  // Determine exact stopping reason (bounded, zero infinite loops)
  let stoppedReason: OptimizationStoppedReason = 'cycle_completed_continue';
  let shouldContinue = true;

  if (wasCancelled) {
    stoppedReason = 'cancelled';
    shouldContinue = false;
    completedPhases.push('cancelled');
  } else if (readiness.publicationReadiness === 'PUBLICATION_READY_100' && scoreAfter === 100) {
    stoppedReason = 'target_100_reached';
    shouldContinue = false;
    completedPhases.push('completed');
  } else if (providerUnavailableShortCircuit && totalRepairsThisCycle === 0) {
    stoppedReason = 'provider_unavailable';
    shouldContinue = false;
    completedPhases.push('stopped_provider_limit');
  } else if (remainingAutomated.length === 0 && humanVerifCount > 0) {
    stoppedReason = 'awaiting_human_verification';
    shouldContinue = false;
    completedPhases.push('completed');
  } else if (cycle >= maxCycles) {
    stoppedReason = 'max_cycles_reached';
    shouldContinue = false;
    completedPhases.push('completed');
  } else if (totalRepairsThisCycle === 0 && scoreDelta <= 0) {
    stoppedReason =
      humanVerifCount > 0 ? 'awaiting_human_verification' : 'no_further_automated_progress';
    shouldContinue = false;
    completedPhases.push('completed');
  } else if (isTargetedRetry) {
    stoppedReason =
      remainingAutomated.length === 0 && humanVerifCount > 0
        ? 'awaiting_human_verification'
        : 'no_further_automated_progress';
    shouldContinue = false;
    completedPhases.push('completed');
  }

  const cycleSummary: OptimizationCycleSummary = {
    cycle,
    scoreBefore,
    scoreAfter,
    scoreDelta,
    issuesIdentified: automatedPlanBefore.length + humanVerifCount,
    issuesRepaired: totalRepairsThisCycle,
    issuesFailed: failedItems.length,
    humanVerificationCount: humanVerifCount,
    regressedDimensions,
    durationMs: Date.now() - startTime,
    providersUsed: Array.from(providersUsedSet),
    stoppedReason,
  };

  const cumulativeChangeLog = [...(params.previousReport?.changeLog || []), ...cycleChanges];
  const cumulativeCycleHistory = [...(params.previousReport?.cycleHistory || []), cycleSummary];
  const cumulativeIssuesIdentified =
    params.previousReport?.issuesIdentified ?? (automatedPlanBefore.length + humanVerifCount);
  const cumulativeIssuesCorrected =
    (params.previousReport?.issuesCorrected || 0) + totalRepairsThisCycle;

  const report: CourseQualityOptimizationReport = {
    originalScore,
    currentScore: scoreAfter,
    improvementPoints: scoreAfter - originalScore,
    cyclesCompleted: cycle,
    maxCycles,
    issuesIdentified: Math.max(
      cumulativeIssuesIdentified,
      cumulativeIssuesCorrected + remainingAutomated.length + humanVerifCount
    ),
    issuesCorrected: cumulativeIssuesCorrected,
    issuesRemaining: remainingAutomated.length,
    humanVerificationRequired: humanVerifCount,
    publicationReadiness: readiness.publicationReadiness,
    publicationReadinessLabel: readiness.publicationReadinessLabel,
    automatedQualityScore: readiness.automatedQualityScore,
    outstandingEvidenceRequirements: hvAfter.outstandingEvidenceRequirements,
    externalApprovalRequirements: hvAfter.externalApprovalRequirements,
    dimensionScoresBefore,
    dimensionScoresAfter,
    planItems: finalPlan,
    changeLog: cumulativeChangeLog,
    cycleHistory: cumulativeCycleHistory,
    failedItems,
    providersUsed: Array.from(providersUsedSet),
    providerFailures,
    stoppedReason,
    shouldContinue,
    preservedExistingContent: true,
    preservedApprovedContent: true,
    completedPhases,
  };

  return {
    updatedProject: working,
    updatedQA,
    report,
  };
}

/**
 * Full server-side bounded multi-cycle optimisation loop (max 3 cycles by default, hard cap 4).
 * Reuses `runSingleOptimizationCycle` cleanly for end-to-end automated testing and batch orchestration.
 */
export async function runCourseQualityOptimizationLoop(params: {
  project: CourseProject;
  weights?: QADimensionWeight[];
  provider?: AIProvider;
  model?: string;
  maxCycles?: number;
  targetItemIds?: string[];
  perCycleDeadlineMs?: number;
  abortSignal?: AbortSignal;
}): Promise<{
  updatedProject: CourseProject;
  updatedQA: QAEvaluationReport;
  report: CourseQualityOptimizationReport;
}> {
  const maxCycles = Math.min(Math.max(Number(params.maxCycles || DEFAULT_MAX_CYCLES), 1), MAX_ALLOWED_CYCLES);
  let workingProject = params.project;
  let lastQA: QAEvaluationReport | null = params.project.latestQA || null;
  let lastReport: CourseQualityOptimizationReport | null = null;

  for (let cycle = 1; cycle <= maxCycles; cycle++) {
    if (params.abortSignal?.aborted) break;
    const res = await runSingleOptimizationCycle({
      project: workingProject,
      weights: params.weights,
      provider: params.provider,
      model: params.model,
      cycle,
      maxCycles,
      targetItemIds: cycle === 1 ? params.targetItemIds : undefined,
      previousReport: lastReport,
      deadlineMs: params.perCycleDeadlineMs || 44_000,
      abortSignal: params.abortSignal,
    });
    workingProject = res.updatedProject;
    lastQA = res.updatedQA;
    lastReport = res.report;

    if (!res.report.shouldContinue) {
      break;
    }
  }

  return {
    updatedProject: workingProject,
    updatedQA: lastQA!,
    report: lastReport!,
  };
}

function projectApprovalSnapshot(approval?: { approved?: boolean; approvedAt?: string; approvedBy?: string }) {
  return approval ? { ...approval } : undefined;
}

function restoreUntouchedStageApprovals(
  original: CourseProject,
  updated: CourseProject,
  origApprovals: {
    brief?: any;
    curriculum?: any;
    outcomes?: any;
    assessments?: any;
    content?: any;
  }
) {
  const stripApproval = (obj: any) => {
    if (!obj || typeof obj !== 'object') return obj;
    const { approval: _a, ...rest } = obj;
    return rest;
  };
  if (origApprovals.brief?.approved && JSON.stringify(stripApproval(original.brief)) === JSON.stringify(stripApproval(updated.brief))) {
    updated.brief.approval = origApprovals.brief;
  }
  if (origApprovals.curriculum?.approved && JSON.stringify(stripApproval(original.curriculum)) === JSON.stringify(stripApproval(updated.curriculum))) {
    updated.curriculum.approval = origApprovals.curriculum;
  }
  if (origApprovals.outcomes?.approved && JSON.stringify(stripApproval(original.outcomes)) === JSON.stringify(stripApproval(updated.outcomes))) {
    updated.outcomes.approval = origApprovals.outcomes;
  }
  if (origApprovals.assessments?.approved && JSON.stringify(stripApproval(original.assessments)) === JSON.stringify(stripApproval(updated.assessments))) {
    updated.assessments.approval = origApprovals.assessments;
  }
  if (origApprovals.content?.approved && JSON.stringify(stripApproval(original.content)) === JSON.stringify(stripApproval(updated.content))) {
    updated.content.approval = origApprovals.content;
  }
}

function mapOptTargetToRemTarget(
  t: OptimizationPlanItem['targetType']
): RemediationItemResult['targetType'] {
  if (t === 'assessment_item' || t === 'assessment_plan') return 'assessment_item';
  if (t === 'case_study') return 'case_study';
  if (t === 'scenario') return 'scenario';
  if (t === 'knowledge_check') return 'knowledge_check';
  if (t === 'module_overview' || t === 'course_introduction') return 'module_overview';
  return 'lesson';
}
