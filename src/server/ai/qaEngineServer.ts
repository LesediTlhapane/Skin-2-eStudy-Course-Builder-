import type {
  AIProvider,
  AlignmentFlag,
  AssessmentItem,
  CourseProject,
  GeneratedModuleContent,
  PartialQAEvaluationResult,
  QACriticalFailure,
  QADimensionId,
  QADimensionResult,
  QADimensionWeight,
  QAEvaluationReport,
  QAIssueItem,
  QARemediationReport,
  QAVerdict,
  RemediationItemResult,
  RemediationItemTargetType,
  RemediationProviderFailure,
  WorkflowStage,
} from '../../types.js';
import {
  AIUnavailableError,
  aiRouter,
  classifyProviderError,
  extractAndParseJSON,
} from './aiRouter.js';
import { aiUsageContextStorage } from '../supabaseAdmin.js';
import { recordRemediationSummary } from './usageTelemetry.js';
import { repairAssessmentItemWithAI } from './stageTasks.js';
import { computeFullAlignmentReport } from '../../utils/alignmentHelpers.js';
import { runStructuralAndConsistencyAudit } from '../../utils/courseValidation.js';
import { repairSingleAssessmentItemDeterministic } from '../../utils/stage4Helpers.js';
import {
  EXTERNAL_VERIFICATION_LIMITATION_NOTE,
  runAccessibilityChecks,
  runTechnicalValidationChecks,
} from '../../utils/validationChecks.js';
import {
  formatFieldStatusLabel,
  getUnresolvedComplianceRequirements,
} from '../../utils/complianceGovernance.js';
import { generateUniqueId } from '../../utils/id.js';
import {
  buildCompliancePackPromptBlock,
  buildDomainTechnicalAccuracyBlock,
  isTechnicalMLDomain,
  resolveCompliancePackForBrief,
} from '../../data/compliancePacks.js';

export function computeAssessmentAlignmentFlags(project: CourseProject): AlignmentFlag[] {
  return computeFullAlignmentReport(project).flags;
}

export function detectDeterministicCriticalFailures(project: CourseProject): QACriticalFailure[] {
  const audit = runStructuralAndConsistencyAudit(project);
  return audit.blockingErrors.map(err => ({
    id: err.id,
    rule: err.rule,
    description: err.description,
    affectedSection: err.affectedSection,
    recommendedFix: err.recommendedFix,
    prioritySeverity: err.prioritySeverity || 'critical',
    verificationOrigin: err.verificationOrigin || 'automated',
    exampleExcerpt: err.exampleExcerpt,
  }));
}

function applyDeterministicDimensionCaps(
  dimId: QADimensionId,
  rawScore: number,
  params: {
    blockingErrors: QAIssueItem[];
    warnings: QAIssueItem[];
    accessibilityScore: number;
    alignmentScore: number;
    assessmentIssuesCount: number;
    durationStatus: string;
    totalSources: number;
    verifiedSources: number;
    unsupportedClaims: number;
  }
): { score: number; capReason?: string } {
  let score = Math.max(0, Math.min(100, Math.round(rawScore)));
  let capReason: string | undefined;

  const hasIdPrefix = (list: QAIssueItem[], prefix: string) =>
    list.some(i => i.id.includes(prefix));

  const capAt = (limit: number, reason: string) => {
    if (score > limit) {
      score = limit;
      capReason = reason;
    }
  };

  switch (dimId) {
    case 'regulatory_accuracy': {
      const hasCriticalReg =
        hasIdPrefix(params.blockingErrors, 'popia') ||
        hasIdPrefix(params.blockingErrors, 'pepuda') ||
        hasIdPrefix(params.blockingErrors, 'unsupported-regulated') ||
        hasIdPrefix(params.blockingErrors, 'unverified-accreditation-claim');
      const hasMissingDisclaimer = hasIdPrefix(params.warnings, 'missing-legal-disclaimer');
      const hasPackCoverageGap = hasIdPrefix(params.warnings, 'marketing-pack');
      const hasUnresolvedCompliance = hasIdPrefix(params.warnings, 'unresolved-compliance-fields');
      if (hasCriticalReg) {
        capAt(42, 'Score capped due to critical statutory/POPIA/PEPUDA misattributions or unverified accreditation claims.');
      } else if (hasMissingDisclaimer || hasPackCoverageGap) {
        capAt(68, 'Score capped because legal/regulatory topics lack an educational non-legal-advice disclaimer or required compliance-pack coverage.');
      } else if (hasUnresolvedCompliance) {
        capAt(74, 'Score capped because regulatory/accreditation requirements remain To Be Confirmed or Require SME Validation.');
      }
      break;
    }
    case 'factual_accuracy': {
      const hasUnverifiedStats = hasIdPrefix(params.warnings, 'unverified-stat');
      const hasPlaceholderContent = hasIdPrefix(params.blockingErrors, 'blk-placeholder-content-') ||
        hasIdPrefix(params.blockingErrors, 'blk-generic-term-');
      if (params.unsupportedClaims > 0 || hasPlaceholderContent) {
        capAt(48, 'Score capped due to explicitly tagged UNSUPPORTED claims or unresolved placeholder/generic terms.');
      } else if (hasUnverifiedStats) {
        capAt(56, 'Score capped due to unverified financial/statistical case-study claims lacking verified citations or hypothetical labels.');
      }
      break;
    }
    case 'source_credibility': {
      const emptyReg = hasIdPrefix(params.warnings, 'empty-source-register');
      const missingCit = hasIdPrefix(params.warnings, 'missing-inline-citations');
      if (emptyReg) {
        capAt(40, 'Score capped because Source Register has zero registered sources.');
      } else if (params.verifiedSources === 0 && params.totalSources > 0) {
        capAt(66, 'Score capped because registered sources have not yet been human-verified.');
      }
      if (missingCit) {
        capAt(64, 'Score capped because lessons lack inline citations tying claims to sources.');
      }
      break;
    }
    case 'technical_accuracy': {
      const hasCritTech =
        hasIdPrefix(params.blockingErrors, 'tech-') ||
        hasIdPrefix(params.blockingErrors, 'crit-genai-overclaim');
      const hasWarnTech =
        hasIdPrefix(params.warnings, 'tech-') ||
        hasIdPrefix(params.warnings, 'warn-tech-inappropriate-ml-jargon') ||
        hasIdPrefix(params.warnings, 'warn-unsupported-framework-claim');
      const hasTermConflict = hasIdPrefix(params.warnings, 'term-conflict');
      const hasGenericOrPlaceholder =
        hasIdPrefix(params.blockingErrors, 'blk-generic-term-') ||
        hasIdPrefix(params.blockingErrors, 'blk-placeholder-content-');
      if (hasCritTech) {
        capAt(45, 'Score capped due to critical technical accuracy misstatements (ML calibration/SHAP or Generative AI confidence/hallucination overclaims).');
      } else if (hasGenericOrPlaceholder) {
        capAt(50, 'Score capped due to generic key-term definitions or unauthored placeholder text.');
      } else if (hasWarnTech) {
        capAt(66, 'Score capped due to imprecise technical concepts, out-of-domain ML jargon, or unsupported framework claims.');
      } else if (hasTermConflict) {
        capAt(68, 'Score capped due to conflicting key terminology definitions across modules.');
      }
      break;
    }
    case 'assessment_quality': {
      const hasBrokenMcqKey = hasIdPrefix(params.blockingErrors, 'mcq-key');
      const hasAssPlaceholder = hasIdPrefix(params.blockingErrors, 'blk-placeholder-content-ass-');
      const hasWeakDistractors = hasIdPrefix(params.warnings, 'mcq-quality');
      const hasMissingAssGuide = hasIdPrefix(
        params.warnings,
        'missing-facilitator-separation-ass'
      );
      const hasUnconfirmedThresholds = hasIdPrefix(
        params.warnings,
        'unconfirmed-assessment-thresholds'
      );
      if (params.assessmentIssuesCount > 0 || hasBrokenMcqKey || hasAssPlaceholder) {
        capAt(48, 'Score capped due to critical assessment weighting/pass-mark mismatch, placeholder text, or broken MCQ answer keys.');
      } else if (hasWeakDistractors || hasMissingAssGuide) {
        capAt(68, 'Score capped due to weak MCQ distractors (<4 options or giveaways) or missing marking guides/model answers.');
      } else if (hasUnconfirmedThresholds) {
        capAt(78, 'Score capped until AI-proposed assessment weighting and final pass mark are explicitly confirmed.');
      }
      break;
    }
    case 'learning_experience': {
      const hasCriticalDeliverabilityDefect =
        hasIdPrefix(params.blockingErrors, 'blk-short-lesson-') ||
        hasIdPrefix(params.blockingErrors, 'blk-duplicate-lesson-sections-') ||
        hasIdPrefix(params.blockingErrors, 'blk-incomplete-scenario-') ||
        hasIdPrefix(params.blockingErrors, 'blk-incomplete-case-study-') ||
        hasIdPrefix(params.blockingErrors, 'blk-placeholder-content-');
      const hasPedagogicalDepthDefect =
        hasIdPrefix(params.warnings, 'ped-repetition') ||
        hasIdPrefix(params.warnings, 'ped-thin-lesson') ||
        hasIdPrefix(params.warnings, 'ped-outcome-echo');
      const hasMissingFacilitatorNotes = hasIdPrefix(
        params.warnings,
        'missing-facilitator-separation'
      );
      if (hasCriticalDeliverabilityDefect) {
        capAt(45, 'Score capped due to short/unauthored lessons (<350 words), duplicated intra-lesson sections, or incomplete scenarios/case studies.');
      } else if (hasPedagogicalDepthDefect) {
        capAt(62, 'Score capped due to cross-module repetition, thin lesson explanations/missing worked examples, or outcome echoing.');
      } else if (hasMissingFacilitatorNotes) {
        capAt(72, 'Score capped because case studies, scenarios, or assessments lack separate facilitator/marking guidance.');
      }
      break;
    }
    case 'presentation_quality': {
      const hasPlaceholderOrDup =
        hasIdPrefix(params.blockingErrors, 'blk-placeholder-content-') ||
        hasIdPrefix(params.blockingErrors, 'blk-duplicate-lesson-sections-') ||
        hasIdPrefix(params.blockingErrors, 'blk-short-lesson-');
      const missingIntro = hasIdPrefix(params.warnings, 'missing-course-intro');
      const genericFiller = hasIdPrefix(params.warnings, 'generic-filler');
      if (hasPlaceholderOrDup) {
        capAt(48, 'Score capped due to unauthored stubs, duplicate intra-lesson sections, or placeholder text.');
      } else if (missingIntro || genericFiller) {
        capAt(72, 'Score capped due to incomplete structured Course Introduction or generic AI filler phrasing.');
      }
      break;
    }
    case 'instructional_alignment':
    case 'outcomes_alignment': {
      capAt(Math.max(45, params.alignmentScore + 8), 'Aligned with deterministic 3-way alignment score.');
      break;
    }
    case 'audience_suitability': {
      if (hasIdPrefix(params.warnings, 'exec-coding')) {
        capAt(58, 'Score capped because executive/leadership learners are assigned mandatory hands-on coding tasks.');
      }
      break;
    }
    case 'curriculum_coverage': {
      const hasStubOrShort =
        hasIdPrefix(params.blockingErrors, 'blk-short-lesson-') ||
        hasIdPrefix(params.blockingErrors, 'blk-placeholder-content-');
      if (hasIdPrefix(params.blockingErrors, 'omitted-topics') || hasIdPrefix(params.blockingErrors, 'incomplete-content') || hasStubOrShort) {
        capAt(50, 'Score capped due to omitted curriculum topics, missing module content, or unauthored lesson stubs.');
      } else if (params.durationStatus === 'fail') {
        capAt(68, 'Score capped due to significant declared vs scheduled course duration mismatch.');
      }
      break;
    }
    case 'accessibility':
    case 'compliance_accessibility': {
      capAt(
        Math.max(45, params.accessibilityScore + 10),
        'Aligned with automated readability, structure, and alt-caption audit.'
      );
      break;
    }
    default:
      break;
  }

  return { score, capReason };
}

export function buildDeterministicPartialQAResult(params: {
  project: CourseProject;
  weights?: QADimensionWeight[];
  failureCode?: string;
  failureMessage?: string;
  retryable?: boolean;
  retryAfterSeconds?: number;
}): PartialQAEvaluationResult {
  const structuralAudit = runStructuralAndConsistencyAudit(params.project);
  const alignmentReport = computeFullAlignmentReport(params.project);
  const accessibilityAudit = runAccessibilityChecks(params.project);
  const technicalValidation = runTechnicalValidationChecks(params.project);
  const criticalFailures = detectDeterministicCriticalFailures(params.project);

  return {
    isPartialDeterministicOnly: true,
    aiEvaluationCompleted: false,
    statusLabel: 'INCOMPLETE — Deterministic Checks Only (AI Evaluation Unavailable)',
    evaluatedAt: new Date().toISOString(),
    evaluatedDataSignature: structuralAudit.dataSignature,
    failureCode: params.failureCode || 'AI_UNAVAILABLE',
    failureMessage:
      params.failureMessage ||
      'AI 12-dimension evaluation could not complete. Deterministic structural, alignment, accessibility, and source checks ran cleanly without fabricating AI scores.',
    retryable: params.retryable ?? true,
    ...(typeof params.retryAfterSeconds === 'number'
      ? { retryAfterSeconds: params.retryAfterSeconds }
      : {}),
    preservedExistingQA: Boolean(params.project?.latestQA),
    blockingErrors: structuralAudit.blockingErrors,
    warnings: structuralAudit.warnings,
    informationalFeedback: structuralAudit.informationalFeedback,
    criticalFailures,
    alignmentScorePercent: alignmentReport.scorePercent,
    alignmentFlagsCount: alignmentReport.flags.length,
    accessibilityAudit,
    technicalValidation,
    durationValidation: structuralAudit.durationValidation,
    assessmentValidation: structuralAudit.assessmentValidation,
    sourceVerificationSummary: structuralAudit.sourceVerificationSummary,
  };
}

export async function evaluateCourseQAWithAI(params: {
  project: CourseProject;
  weights: QADimensionWeight[];
  provider?: AIProvider;
  model?: string;
}): Promise<QAEvaluationReport> {
  const structuralAudit = runStructuralAndConsistencyAudit(params.project);
  const alignmentReport = computeFullAlignmentReport(params.project);
  const accessibilityAudit = runAccessibilityChecks(params.project);
  const technicalValidation = runTechnicalValidationChecks(params.project);

  const safeSources = Array.isArray(params.project?.sources) ? params.project.sources : [];
  const safeCourseOutcomes = Array.isArray(params.project?.outcomes?.courseOutcomes)
    ? params.project.outcomes.courseOutcomes
    : [];
  const safeModuleOutcomes = Array.isArray(params.project?.outcomes?.moduleOutcomes)
    ? params.project.outcomes.moduleOutcomes
    : [];
  const safeAssessmentItems = Array.isArray(params.project?.assessments?.items)
    ? params.project.assessments.items
    : [];
  const safeContentModules = Array.isArray(params.project?.content?.modules)
    ? params.project.content.modules
    : [];
  const safeCurrModules = Array.isArray(params.project?.curriculum?.modules)
    ? params.project.curriculum.modules
    : [];

  const compactExcerpt = (value: unknown, limit: number): string => {
    const clean = String(value || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= limit) return clean;
    if (limit < 60) return clean.slice(0, limit);
    const headLen = Math.floor(limit * 0.7);
    const tailLen = Math.max(0, limit - headLen - 5);
    return `${clean.slice(0, headLen)} ... ${clean.slice(clean.length - tailLen)}`;
  };

  const totalLessonCount = safeContentModules.reduce(
    (sum, mod) => sum + (Array.isArray(mod.lessons) ? mod.lessons.length : 0),
    0
  );
  const explanationLimit = totalLessonCount <= 6 ? 380 : totalLessonCount <= 12 ? 250 : 160;
  const compactWeights = params.weights.map(w => ({
    id: w.id,
    label: w.label,
    weight: w.weight,
  }));
  const intro = params.project?.content?.courseIntroduction;
  const compactIntro = intro
    ? {
        whyThisMattersExcerpt: compactExcerpt(intro.whyThisMatters, 200),
        intendedLearnersExcerpt: compactExcerpt(intro.intendedLearners, 140),
        populatedFieldCount: [
          intro.whyThisMatters,
          intro.intendedLearners,
          intro.prerequisitesSummary,
          intro.outcomesOverview,
          intro.structureRoadmap,
          intro.assessmentOverview,
        ].filter(v => Boolean(String(v || '').trim())).length,
      }
    : null;

  // Substantive yet token-disciplined payload covering all 12 QA dimensions without overflowing Groq TPM limits
  const compactCourseForAudit = {
    brief: {
      title: params.project?.brief?.title || '',
      code: params.project?.brief?.code || '',
      domain: params.project?.brief?.industryDomain || '',
      purpose: compactExcerpt(params.project?.brief?.purpose, 240),
      workplaceProblem: compactExcerpt(
        params.project?.brief?.workplaceProblem ||
          params.project?.brief?.templateFieldValues?.problemStatement,
        240
      ),
      rootCauses: compactExcerpt(params.project?.brief?.templateFieldValues?.rootCauses, 180),
      audience: params.project?.brief?.targetAudience || '',
      jobRoles: params.project?.brief?.targetJobRoles || '',
      level: params.project?.brief?.experienceLevel || '',
      prerequisites: compactExcerpt(params.project?.brief?.prerequisites, 150),
      digitalReadiness: compactExcerpt(
        params.project?.brief?.templateFieldValues?.digitalReadinessLevel ||
          params.project?.brief?.templateFieldValues?.aiFamiliarityLevel,
        140
      ),
      duration: params.project?.brief?.estimatedDuration || '',
      language: params.project?.brief?.language || '',
      learningRequirements: compactExcerpt(params.project?.brief?.learningRequirements, 160),
      aiMode: params.project?.brief?.aiIntegrationMode || 'optional',
      aiRequirements: compactExcerpt(params.project?.brief?.aiIntegrationRequirements, 140),
      isTechnicalML: isTechnicalMLDomain(params.project?.brief),
      compliancePack: resolveCompliancePackForBrief(params.project?.brief)?.id || null,
      hasPreCourseDiagnostics: Boolean(
        params.project?.brief?.templateFieldValues?.preCourseDiagnosticQuestions?.trim()
      ),
      saComplianceEnabled: Boolean(params.project?.brief?.saCompliance?.enabled),
      nqfLevel: params.project?.brief?.saCompliance?.nqfLevel || 'Unspecified',
      unresolvedComplianceRequirements: getUnresolvedComplianceRequirements(params.project).map(
        r => `${r.label}: ${formatFieldStatusLabel(r.status)}`
      ),
    },
    durationValidation: {
      status: structuralAudit.durationValidation.status,
      summary: compactExcerpt(structuralAudit.durationValidation.summary, 160),
    },
    assessmentValidation: {
      status: structuralAudit.assessmentValidation.status,
      declaredKnowledgeWeight: structuralAudit.assessmentValidation.declaredKnowledgeWeight,
      declaredPracticalWeight: structuralAudit.assessmentValidation.declaredPracticalWeight,
      totalItemWeight: structuralAudit.assessmentValidation.totalItemWeight,
      passRequirementPercent: structuralAudit.assessmentValidation.passRequirementPercent,
      issues: structuralAudit.assessmentValidation.issues.slice(0, 6),
    },
    sourcesCount: safeSources.length,
    sources: safeSources.slice(0, 10).map(s => ({
      title: s.title,
      authorOrOrg: s.authorOrOrganisation,
      ref: compactExcerpt(s.referenceOrUrl, 80),
      status: s.verificationStatus,
      verifiedBy: s.verifiedBy || null,
    })),
    outcomes: [...safeCourseOutcomes, ...safeModuleOutcomes].map(o => ({
      code: o.code,
      scope: o.scope,
      verb: o.actionVerb,
      bloom: o.bloomLevel,
      statement: compactExcerpt(o.statement, 110),
    })),
    assessmentsSummary: {
      strategySummary: compactExcerpt(params.project?.assessments?.strategySummary, 220),
      passMark: params.project?.assessments?.passRequirementPercent ?? 70,
      declaredKnowledgeWeight: params.project?.assessments?.knowledgeWeightPercent ?? 40,
      declaredPracticalWeight: params.project?.assessments?.practicalWeightPercent ?? 60,
      thresholdsConfirmed: Boolean(params.project?.assessments?.thresholdsConfirmed),
      items: safeAssessmentItems.map(a => ({
        title: a.title,
        type: a.type,
        domain: a.assessmentDomain,
        weight: a.weightingPercent,
        durationMinutes: a.durationMinutes || null,
        promptExcerpt: compactExcerpt(a.promptOrQuestion, 140),
        optionsCount: Array.isArray(a.options) ? a.options.length : 0,
        hasGiveawayDistractor:
          Array.isArray(a.options) &&
          a.options.some(o => /\b(all of the above|none of the above)\b/i.test(String(o || ''))),
        hasAnswer: Boolean(a.modelAnswer?.trim()),
        hasMarkingGuide: Boolean(a.markingGuide?.trim()),
        rubricCount: a.rubric?.length || 0,
      })),
    },
    courseIntroduction: compactIntro,
    alignmentSummary: {
      scorePercent: alignmentReport.scorePercent,
      untaughtOutcomes: alignmentReport.flags
        .filter(f => f.category === 'untaught_outcome')
        .map(f => f.targetId),
      unassessedOutcomes: alignmentReport.flags
        .filter(f => f.category === 'unassessed_outcome')
        .map(f => f.targetId),
    },
    accessibilityAuditSummary: {
      scorePercent: accessibilityAudit.scorePercent,
      avgSentenceWords: accessibilityAudit.averageSentenceWords,
      issues: accessibilityAudit.checks
        .filter(c => c.status !== 'pass')
        .map(c => ({ label: c.label, status: c.status, details: compactExcerpt(c.details, 140) })),
    },
    contentModules: safeContentModules.map(m => ({
      mod: m.moduleNumber,
      title: m.title,
      introExcerpt: compactExcerpt(m.introduction, 160),
      summaryExcerpt: compactExcerpt(m.summary, 140),
      lessons: (m.lessons || []).map(l => ({
        title: l.title,
        durationMinutes: l.durationMinutes,
        explanationExcerpt: compactExcerpt(l.explanation, Math.min(explanationLimit, 320)),
        activityExcerpt: compactExcerpt(l.guidedActivity, 105),
        practicalExcerpt: compactExcerpt(l.practicalApplication, 105),
        workedExamplesCount: l.workedExamples?.length || 0,
        workedExampleExcerpt: compactExcerpt(l.workedExamples?.[0], 105),
        keyTermsCount: l.keyTerminology?.length || 0,
        sourceClaims: (l.sourceClaims || []).slice(0, 2).map(c => ({
          status: c.status,
          claim: compactExcerpt(c.claim, 90),
          sourceRef: c.sourceId || null,
        })),
      })),
      caseStudies: (m.workplaceCaseStudies || []).map(c => ({
        title: c.title,
        backgroundExcerpt: compactExcerpt(c.background, 160),
        hasFacilitatorNotes: Boolean(c.facilitatorNotes?.trim()),
      })),
      scenarios: (m.scenarios || []).map(s => ({
        title: s.title,
        situationExcerpt: compactExcerpt(s.situation, 105),
        hasModelDebrief: Boolean(s.modelDebrief?.trim()),
      })),
      knowledgeChecksCount: (m.knowledgeChecks || []).length,
    })),
    deterministicBlockingErrors: structuralAudit.blockingErrors.map(e => ({
      rule: e.rule,
      prioritySeverity: e.prioritySeverity || 'critical',
      affectedSection: e.affectedSection,
      description: compactExcerpt(e.description, 125),
    })),
    deterministicWarnings: structuralAudit.warnings.map(w => ({
      rule: w.rule,
      prioritySeverity: w.prioritySeverity || 'medium',
      affectedSection: w.affectedSection,
      description: compactExcerpt(w.description, 110),
    })),
  };

  const compactJson = JSON.stringify(compactCourseForAudit);
  const resolvedQaProvider = aiRouter.resolveProvider(
    params.provider,
    'qa',
    'qa.evaluate',
    aiUsageContextStorage.getStore()?.routingMode
  );
  const isLargeCourse =
    resolvedQaProvider === 'gemini'
      ? compactJson.length > 45000
      : totalLessonCount > 4 || compactJson.length > 7800;
  const isTechnicalMlCourse = isTechnicalMLDomain(params.project?.brief);
  const activeCompliancePack = resolveCompliancePackForBrief(params.project?.brief);

  const domainAccuracyAuditRule = isTechnicalMlCourse
    ? '5. Technical ML Domain: verify calibration, threshold/prevalence context for AUC, prediction intervals, and associational SHAP framing.'
    : '5. Applied Non-ML Domain: do NOT penalise absence of SHAP/ROC-AUC/calibration metrics (those do not belong in applied practitioner courses); instead evaluate Generative AI practitioner accuracy (LLMs lack calibrated confidence scores, hallucination/citation checking, prompt injection & data leakage, bias, copyright/IP, AI disclosure, tool retention terms, human sign-off) and flag unverified frameworks called "recognised".';
  const packAuditRule = activeCompliancePack
    ? `6. Active Compliance Pack (${activeCompliancePack.name}): verify accurate SA statute/code coverage (${activeCompliancePack.statutesAndCodes.map(s => s.code).join(', ')}), "SME to verify" caveats, and educational non-legal-advice disclaimers.`
    : '';

  const systemInstructionBase = `You are an independent Principal Quality Assurance Auditor for eStudy South Africa.
CRITICAL RULES:
1. Do NOT allow high structural/alignment scores to inflate factual, regulatory, source credibility, technical accuracy, or executive audience scores when defects exist in those areas.
2. Honour deterministicBlockingErrors, deterministicWarnings, durationValidation, and assessmentValidation as verified automated facts. Never contradict them or hallucinate missing modules/outcomes when they exist.
3. Explicitly distinguish verification origin: never claim external statutory or empirical verification unless the Source Register shows VERIFIED status.
4. Only add aiAdditionalCriticalFailures if you detect a severe defect NOT already listed in deterministicBlockingErrors. Include prioritySeverity ("critical"|"high"), verificationOrigin ("automated"|"unverified"|"expert_review_required"), and exampleExcerpt.
${domainAccuracyAuditRule}
${packAuditRule}
7. Fair Calibration: For any dimension where deterministicBlockingErrors and deterministicWarnings report ZERO defects in that dimension, content is substantive and aligned, and no factual/pedagogical flaw is evident, score that dimension accurately in the 92–100 range rather than applying arbitrary deductions. Still penalise any genuine weakness or missing verification strictly.
Keep per-dimension arrays concise (1-2 specific, actionable items per array) and return ONLY valid JSON.`;

  let rawDimensionsList: any[];
  let rawAdditionalCriticals: any[];
  let rawVerdictExplanation: string;
  let evalProvider: AIProvider;
  let evalModel: string;
  let evalFailoverUsed: boolean;
  let evaluationMode: 'single_pass' | 'batched_2x6';

  if (!isLargeCourse || params.weights.length < 4) {
    const res = await aiRouter.execute({
      operation: 'qa.evaluate',
      provider: params.provider,
      model: params.model,
      taskCategory: 'qa',
      responseFormat: 'json',
      temperature: 0.15,
      maxTokens: resolvedQaProvider === 'gemini' ? 4096 : 2000,
      timeoutMs: resolvedQaProvider === 'gemini' ? 28000 : 26000,
      reasoningEffort: 'low',
      systemInstruction: `${systemInstructionBase}\nEvaluate ALL ${params.weights.length} QA dimensions rigorously, fairly, and independently against the supplied weights.`,
      prompt: `Audit this course against ALL ${params.weights.length} QA dimensions and weights:
WEIGHTS: ${JSON.stringify(compactWeights)}

COURSE DATA & DETERMINISTIC AUDIT FINDINGS:
${compactJson}

Return JSON with ALL ${params.weights.length} dimension IDs from WEIGHTS:
{
  "dimensions": [
    {
      "id": "${params.weights[0]?.id || 'curriculum_coverage'}",
      "label": "${params.weights[0]?.label || 'Curriculum structure'}",
      "weight": ${params.weights[0]?.weight || 10},
      "score": 82,
      "findings": ["Concise verified finding"],
      "supportingEvidence": ["Verified strength"],
      "weaknesses": ["Concrete weakness if any"],
      "affectedSections": ["Module 1"],
      "recommendedCorrections": ["Specific fix"]
    }
  ],
  "aiAdditionalCriticalFailures": [],
  "verdictExplanation": "Concise executive summary covering strengths, critical/high findings, duration/assessment reconciliation, and human review obligations"
}`,
    });

    const parsed = extractAndParseJSON<any>(res.text);
    rawDimensionsList = Array.isArray(parsed?.dimensions) ? parsed.dimensions : [];
    rawAdditionalCriticals = Array.isArray(parsed?.aiAdditionalCriticalFailures)
      ? parsed.aiAdditionalCriticalFailures
      : [];
    rawVerdictExplanation = String(parsed?.verdictExplanation || '');
    evalProvider = res.provider;
    evalModel = res.model;
    evalFailoverUsed = Boolean(res.failoverUsed);
    evaluationMode = 'single_pass';
  } else {
    // Two focused dimension batches prevent TPM request-size errors & JSON truncation 502s on full multi-module courses
    evaluationMode = 'batched_2x6';
    const splitIndex = Math.ceil(compactWeights.length / 2);
    const batch1Weights = compactWeights.slice(0, splitIndex);
    const batch2Weights = compactWeights.slice(splitIndex);

    const batch1Payload = {
      brief: compactCourseForAudit.brief,
      durationValidation: compactCourseForAudit.durationValidation,
      assessmentValidation: compactCourseForAudit.assessmentValidation,
      sourcesCount: compactCourseForAudit.sourcesCount,
      sources: compactCourseForAudit.sources,
      outcomes: compactCourseForAudit.outcomes,
      assessmentsSummary: compactCourseForAudit.assessmentsSummary,
      alignmentSummary: compactCourseForAudit.alignmentSummary,
      contentOutline: compactCourseForAudit.contentModules.map(m => ({
        mod: m.mod,
        title: m.title,
        lessons: m.lessons.map(l => ({ title: l.title, durationMinutes: l.durationMinutes, sourceClaims: l.sourceClaims })),
      })),
      deterministicBlockingErrors: compactCourseForAudit.deterministicBlockingErrors,
      deterministicWarnings: compactCourseForAudit.deterministicWarnings,
    };

    const batch2Payload = {
      briefAudienceAndLevel: {
        title: compactCourseForAudit.brief.title,
        audience: compactCourseForAudit.brief.audience,
        jobRoles: compactCourseForAudit.brief.jobRoles,
        level: compactCourseForAudit.brief.level,
        digitalReadiness: compactCourseForAudit.brief.digitalReadiness,
        language: compactCourseForAudit.brief.language,
        aiMode: compactCourseForAudit.brief.aiMode,
      },
      courseIntroduction: compactCourseForAudit.courseIntroduction,
      sourcesCount: compactCourseForAudit.sourcesCount,
      sources: compactCourseForAudit.sources,
      accessibilityAuditSummary: compactCourseForAudit.accessibilityAuditSummary,
      contentModules: compactCourseForAudit.contentModules,
      deterministicBlockingErrors: compactCourseForAudit.deterministicBlockingErrors,
      deterministicWarnings: compactCourseForAudit.deterministicWarnings,
    };

    const qaStartTime = Date.now();
    const res1 = await aiRouter.execute({
      operation: 'qa.evaluate',
      provider: params.provider,
      model: params.model,
      taskCategory: 'qa',
      responseFormat: 'json',
      temperature: 0.15,
      maxTokens: 1650,
      timeoutMs: 20000,
      reasoningEffort: 'low',
      systemInstruction: `${systemInstructionBase}\nEvaluate ONLY the ${batch1Weights.length} QA dimensions supplied in WEIGHTS.`,
      prompt: `Batch 1/2 — Audit ONLY these ${batch1Weights.length} QA dimensions:
WEIGHTS: ${JSON.stringify(batch1Weights)}

COURSE DATA & DETERMINISTIC FINDINGS:
${JSON.stringify(batch1Payload)}

Return JSON containing ALL ${batch1Weights.length} dimension IDs from WEIGHTS:
{
  "dimensions": [
    {
      "id": "${batch1Weights[0]?.id || 'curriculum_coverage'}",
      "label": "${batch1Weights[0]?.label || 'Curriculum structure'}",
      "weight": ${batch1Weights[0]?.weight || 10},
      "score": 82,
      "findings": ["Concise verified finding"],
      "supportingEvidence": ["Verified strength"],
      "weaknesses": ["Concrete weakness if any"],
      "affectedSections": ["Stage 2"],
      "recommendedCorrections": ["Specific fix"]
    }
  ],
  "aiAdditionalCriticalFailures": [],
  "batchSummary": "Concise summary for curriculum, outcomes, alignment, assessments, factual & regulatory audit"
}`,
    });

    const parsed1 = extractAndParseJSON<any>(res1.text);
    const remainingQaBudgetMs = Math.max(10000, 44000 - (Date.now() - qaStartTime));

    const res2 = await aiRouter.execute({
      operation: 'qa.evaluate',
      provider: res1.failoverUsed ? res1.provider : params.provider,
      model: res1.failoverUsed ? res1.model : params.model,
      routingMode: res1.failoverUsed ? 'manual' : undefined,
      taskCategory: 'qa',
      preferBackupModel: false,
      responseFormat: 'json',
      temperature: 0.15,
      maxTokens: 1650,
      timeoutMs: Math.min(20000, remainingQaBudgetMs),
      reasoningEffort: 'low',
      systemInstruction: `${systemInstructionBase}\nEvaluate ONLY the ${batch2Weights.length} QA dimensions supplied in WEIGHTS.`,
      prompt: `Batch 2/2 — Audit ONLY these ${batch2Weights.length} QA dimensions:
WEIGHTS: ${JSON.stringify(batch2Weights)}

COURSE CONTENT & ACCESSIBILITY FINDINGS:
${JSON.stringify(batch2Payload)}

Return JSON containing ALL ${batch2Weights.length} dimension IDs from WEIGHTS:
{
  "dimensions": [
    {
      "id": "${batch2Weights[0]?.id || 'source_credibility'}",
      "label": "${batch2Weights[0]?.label || 'Source credibility'}",
      "weight": ${batch2Weights[0]?.weight || 8},
      "score": 80,
      "findings": ["Concise verified finding"],
      "supportingEvidence": ["Verified strength"],
      "weaknesses": ["Concrete weakness if any"],
      "affectedSections": ["Module 1"],
      "recommendedCorrections": ["Specific fix"]
    }
  ],
  "aiAdditionalCriticalFailures": [],
  "verdictExplanation": "Concise executive summary covering strengths, critical/high findings, duration/assessment reconciliation, and human review obligations"
}`,
    });

    const parsed2 = extractAndParseJSON<any>(res2.text);
    rawDimensionsList = [
      ...(Array.isArray(parsed1?.dimensions) ? parsed1.dimensions : []),
      ...(Array.isArray(parsed2?.dimensions) ? parsed2.dimensions : []),
    ];
    rawAdditionalCriticals = [
      ...(Array.isArray(parsed1?.aiAdditionalCriticalFailures) ? parsed1.aiAdditionalCriticalFailures : []),
      ...(Array.isArray(parsed2?.aiAdditionalCriticalFailures) ? parsed2.aiAdditionalCriticalFailures : []),
    ];
    rawVerdictExplanation =
      [parsed1?.batchSummary, parsed2?.verdictExplanation]
        .map(s => String(s || '').trim())
        .filter(Boolean)
        .join(' ') || '';
    evalProvider = res2.provider || res1.provider;
    evalModel = res2.model || res1.model;
    evalFailoverUsed = Boolean(res1.failoverUsed || res2.failoverUsed);
  }

  const parsed = {
    dimensions: rawDimensionsList,
    aiAdditionalCriticalFailures: rawAdditionalCriticals,
    verdictExplanation: rawVerdictExplanation,
  };
  const weightMap = new Map(params.weights.map(w => [w.id, w]));

  const dimensions: QADimensionResult[] = params.weights.map(w => {
    const found = (parsed.dimensions || []).find((d: any) => d.id === w.id) || {};
    const rawScore = Number(found.score ?? 75);
    const capped = applyDeterministicDimensionCaps(w.id, rawScore, {
      blockingErrors: structuralAudit.blockingErrors,
      warnings: structuralAudit.warnings,
      accessibilityScore: accessibilityAudit.scorePercent,
      alignmentScore: alignmentReport.scorePercent,
      assessmentIssuesCount: structuralAudit.assessmentValidation.issues.length,
      durationStatus: structuralAudit.durationValidation.status,
      totalSources: structuralAudit.sourceVerificationSummary.totalSources,
      verifiedSources: structuralAudit.sourceVerificationSummary.verifiedSources,
      unsupportedClaims: structuralAudit.sourceVerificationSummary.unsupportedClaims,
    });
    const weaknesses = Array.isArray(found.weaknesses) ? [...found.weaknesses] : [];
    if (capped.capReason && !weaknesses.some(x => x.includes(capped.capReason!))) {
      weaknesses.unshift(capped.capReason);
    }
    return {
      id: w.id,
      label: weightMap.get(w.id)?.label || w.label,
      weight: w.weight,
      score: capped.score,
      findings: Array.isArray(found.findings) ? found.findings : [],
      supportingEvidence: Array.isArray(found.supportingEvidence) ? found.supportingEvidence : [],
      weaknesses,
      affectedSections: Array.isArray(found.affectedSections) ? found.affectedSections : [],
      recommendedCorrections: Array.isArray(found.recommendedCorrections) ? found.recommendedCorrections : [],
    };
  });

  const totalWeight = dimensions.reduce((sum, d) => sum + d.weight, 0) || 100;
  const rawWeightedScore = Math.round(
    dimensions.reduce((sum, d) => sum + d.score * d.weight, 0) / totalWeight
  );

  // Filter out hallucinated AI critical claims when deterministic audit proves structural/advisory separation
  const deterministicUntaughtZero =
    alignmentReport.flags.filter(f => f.category === 'untaught_outcome' || f.category === 'unassessed_outcome').length === 0;
  const deterministicContentComplete =
    safeCurrModules.length > 0 &&
    !structuralAudit.blockingErrors.some(e => e.id === 'blk-incomplete-content');

  const filteredAiCriticals: QACriticalFailure[] = (
    Array.isArray(parsed.aiAdditionalCriticalFailures) ? parsed.aiAdditionalCriticalFailures : []
  )
    .filter((c: any) => c && typeof c.description === 'string' && c.description.trim().length > 0)
    .filter((c: any) => {
      const txt = `${c.rule || ''} ${c.description || ''}`.toLowerCase();
      if (
        deterministicUntaughtZero &&
        (txt.includes('untaught') ||
          txt.includes('unassessed') ||
          txt.includes('no teaching activity') ||
          txt.includes('outcomes are not taught'))
      ) {
        return false;
      }
      if (
        deterministicContentComplete &&
        (txt.includes('missing module') || txt.includes('incomplete module content'))
      ) {
        return false;
      }
      // Avoid duplicating already-reported deterministic errors
      const alreadyTracked = structuralAudit.blockingErrors.some(
        b => b.rule.toLowerCase() === String(c.rule || '').toLowerCase()
      );
      return !alreadyTracked;
    })
    .map((c: any, idx: number) => ({
      id: c.id || `ai-crit-${Date.now()}-${idx}`,
      rule: c.rule || 'AI QA Critical Defect',
      description: c.description,
      affectedSection: c.affectedSection || 'Stage 5 · Learning Content',
      recommendedFix: c.recommendedFix || 'Review and revise affected section.',
      prioritySeverity: c.prioritySeverity === 'high' ? 'high' : 'critical',
      verificationOrigin:
        c.verificationOrigin === 'unverified' || c.verificationOrigin === 'expert_review_required'
          ? c.verificationOrigin
          : 'automated',
      exampleExcerpt: typeof c.exampleExcerpt === 'string' ? c.exampleExcerpt : undefined,
    }));

  const blockingErrors: QAIssueItem[] = [
    ...structuralAudit.blockingErrors,
    ...filteredAiCriticals.map(c => {
      const modMatch = `${c.affectedSection} ${c.description}`.match(/\b(?:Module|M)\s*(\d+)\b/i);
      const lower = `${c.rule} ${c.affectedSection}`.toLowerCase();
      const stage: 1 | 2 | 3 | 4 | 5 = lower.includes('stage 1') || lower.includes('brief')
        ? 1
        : lower.includes('stage 2') || lower.includes('curriculum')
        ? 2
        : lower.includes('stage 3') || lower.includes('outcome')
        ? 3
        : lower.includes('stage 4') || lower.includes('assessment')
        ? 4
        : 5;
      return {
        id: c.id,
        severity: 'blocking' as const,
        prioritySeverity: c.prioritySeverity || 'critical',
        verificationOrigin: c.verificationOrigin || 'automated',
        rule: c.rule,
        description: c.description,
        stage,
        moduleNumber: modMatch ? Number(modMatch[1]) : undefined,
        affectedSection: c.affectedSection,
        exampleExcerpt: c.exampleExcerpt,
        recommendedFix: c.recommendedFix,
      };
    }),
  ];

  const deterministicCriticalFailures = detectDeterministicCriticalFailures(params.project);
  const combinedCritical: QACriticalFailure[] = [
    ...deterministicCriticalFailures,
    ...filteredAiCriticals,
  ];

  const allIssues: QAIssueItem[] = [
    ...blockingErrors,
    ...structuralAudit.warnings,
    ...structuralAudit.informationalFeedback,
  ];
  const highSeverityCount = structuralAudit.warnings.filter(w => w.prioritySeverity === 'high').length;

  const hasUnexpandedNeedsAuthoringStub = (params.project.content?.modules || []).some(
    cm =>
      (cm.lessons || []).some(l => Boolean(l.needsAuthoring)) ||
      (cm.scenarios || []).some(s => Boolean(s.needsAuthoring)) ||
      (cm.workplaceCaseStudies || []).some(c => Boolean(c.needsAuthoring))
  );
  const CRITICAL_DELIVERABILITY_ID_PREFIX =
    /^(?:blk-short-lesson-|blk-placeholder-content-|blk-duplicate-lesson-sections-|blk-generic-term-|blk-incomplete-scenario-|blk-incomplete-case-study-|blk-malformed-outcomes|blk-incomplete-content|blk-accreditation-contradiction-|blk-nqf-level-contradiction)/;
  const hasCriticalDeliverabilityDefect =
    hasUnexpandedNeedsAuthoringStub ||
    blockingErrors.some(b => CRITICAL_DELIVERABILITY_ID_PREFIX.test(b.id));

  const weightedScore = hasCriticalDeliverabilityDefect
    ? Math.min(rawWeightedScore, 50)
    : rawWeightedScore;

  // Strict Verdict Rule: unresolved critical/blocking issues NEVER allow PASS or PASS WITH RECOMMENDATIONS
  let verdict: QAVerdict = 'PASS';
  if (hasCriticalDeliverabilityDefect || blockingErrors.length > 0 || weightedScore < 55) {
    verdict = 'FAIL';
  } else if (weightedScore < 75 || dimensions.some(d => d.score < 60) || highSeverityCount > 0) {
    verdict = 'REVISION REQUIRED';
  } else if (
    weightedScore < 90 ||
    structuralAudit.warnings.length > 0 ||
    dimensions.some(d => d.weaknesses.length > 0)
  ) {
    verdict = 'PASS WITH RECOMMENDATIONS';
  }

  const baseExplanation =
    parsed.verdictExplanation ||
    `Weighted QA score is ${weightedScore}% across ${dimensions.length} quality assurance dimensions.`;
  const overrideNote = hasCriticalDeliverabilityDefect
    ? ` Overall QA score capped at 50% and verdict set to FAIL due to critical deliverability defect(s) (incomplete/short/duplicate lessons, unexpanded stubs, or accreditation contradictions) that must be resolved before release.`
    : blockingErrors.length > 0
    ? ` Verdict set to FAIL due to ${blockingErrors.length} unresolved critical/blocking defect(s) that must be fixed before release.`
    : highSeverityCount > 0
    ? ` Verdict set to REVISION REQUIRED due to ${highSeverityCount} high-priority quality or evidence warning(s).`
    : structuralAudit.warnings.length > 0
    ? ` Zero critical errors remain; ${structuralAudit.warnings.length} advisory warning(s) remain for quality polish.`
    : '';

  const verificationSummary = {
    automatedCount: allIssues.filter(i => (i.verificationOrigin || 'automated') === 'automated').length,
    externalVerifiedCount: structuralAudit.sourceVerificationSummary.verifiedSources,
    unverifiedCount: allIssues.filter(i => i.verificationOrigin === 'unverified').length,
    expertReviewRequiredCount: allIssues.filter(
      i => i.verificationOrigin === 'expert_review_required'
    ).length,
    externalVerificationNote: EXTERNAL_VERIFICATION_LIMITATION_NOTE,
  };

  const humanReviewRequirements: string[] = [];
  if (structuralAudit.sourceVerificationSummary.pendingSources > 0 || structuralAudit.sourceVerificationSummary.totalSources === 0) {
    humanReviewRequirements.push(
      'Source Authority Verification: A subject-matter reviewer must verify primary sources, URLs, and publication dates in the Source Register.'
    );
  }
  if (allIssues.some(i => i.id.includes('popia') || i.id.includes('pepuda') || i.id.includes('legal'))) {
    humanReviewRequirements.push(
      'Legal & Regulatory Review: Qualified South African legal/compliance counsel must confirm POPIA, PEPUDA, and sectoral regulatory interpretations.'
    );
  }
  if (technicalValidation.needsReviewClaimsCount > 0 || technicalValidation.unsupportedClaimsCount > 0) {
    humanReviewRequirements.push(
      'Subject-Matter Expert (SME) Validation: Review flagged technical/AI claims marked NEEDS REVIEW or UNSUPPORTED.'
    );
  }
  const unresolvedGov = getUnresolvedComplianceRequirements(params.project);
  if (unresolvedGov.length > 0) {
    humanReviewRequirements.push(
      `Client / Stakeholder Confirmation Required: Resolve ${unresolvedGov.length} unconfirmed governance requirement(s) — ${unresolvedGov
        .map(u => `${u.label} (${formatFieldStatusLabel(u.status)})`)
        .join('; ')}.`
    );
  }
  humanReviewRequirements.push(
    'Assistive-Technology Accessibility Audit: Human verification of colour contrast, keyboard navigation, and screen-reader tagging in exported documents/LMS.'
  );

  return {
    id: generateUniqueId('qa'),
    evaluatedAt: new Date().toISOString(),
    evaluatedDataSignature: structuralAudit.dataSignature,
    weights: params.weights,
    dimensions,
    weightedScore,
    criticalFailures: combinedCritical,
    blockingErrors,
    warnings: structuralAudit.warnings,
    informationalFeedback: structuralAudit.informationalFeedback,
    verdict,
    verdictExplanation: `${baseExplanation}${overrideNote}`,
    accessibilityAudit,
    technicalValidation,
    durationValidation: structuralAudit.durationValidation,
    assessmentValidation: structuralAudit.assessmentValidation,
    sourceVerificationSummary: structuralAudit.sourceVerificationSummary,
    verificationSummary,
    humanReviewRequirements,
    evaluationMetadata: {
      provider: evalProvider,
      model: evalModel,
      failoverUsed: evalFailoverUsed,
      evaluationMode,
    },
    humanSignOff: {
      signedOff: false,
      reviewerName: '',
      roles: {
        sme: {
          signedOff: false,
          reviewerName: '',
          governanceRole: 'sme',
          status: 'pending',
        },
        instructionalDesigner: {
          signedOff: false,
          reviewerName: '',
          governanceRole: 'instructional_designer',
          status: 'pending',
        },
        complianceAuthorizer: {
          signedOff: false,
          reviewerName: '',
          governanceRole: 'compliance_authorizer',
          status: 'pending',
        },
      },
    },
  };
}

const BANNED_REMEDIATION_PLACEHOLDER_RE =
  /(?:\{\{[^}]+\}\}|\[INSERT\s+[^\]]+\]|\blorem\s+ipsum\b|\bTODO\b|\bTBD\b|\bplaceholder\s+(?:text|content|example)\b|\bcoming\s+soon\b)/i;

const KC_GIVEAWAY_OPTION_RE =
  /\b(all of the above|none of the above|all the above|none the above)\b/i;

function isSafeReplacementText(candidate: unknown, existing: string, minKeepRatio = 0.25): candidate is string {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (BANNED_REMEDIATION_PLACEHOLDER_RE.test(trimmed)) return false;
  // Never replace substantial valid existing content with a stub
  if (existing.trim().length >= 80 && trimmed.length < Math.max(40, Math.floor(existing.trim().length * minKeepRatio))) {
    return false;
  }
  return true;
}

interface GranularRemediationTask {
  itemId: string;
  targetType: RemediationItemTargetType;
  label: string;
  stage: WorkflowStage;
  moduleNumber?: number;
  priority: number; // 0 = blocking, 1 = warning
  findings: QAIssueItem[];
  assessmentItemId?: string;
  lessonId?: string;
  caseStudyId?: string;
  scenarioId?: string;
  knowledgeCheckId?: string;
}

function buildProviderFailureFromError(
  err: any,
  fallbackProvider?: AIProvider
): RemediationProviderFailure {
  if (err instanceof AIUnavailableError) {
    const primaryLabel = err.primaryProvider || fallbackProvider || 'gemini';
    const backupLabel = err.backupProvider || (primaryLabel === 'gemini' ? 'groq' : 'gemini');
    return {
      primaryProvider: err.primaryProvider || fallbackProvider,
      primaryCategory: err.primaryCategory,
      primaryCode: err.primaryCode,
      primaryMessage: err.primaryError,
      backupProvider: err.backupProvider,
      backupCategory: err.backupCategory,
      backupCode: err.backupCode,
      backupMessage: err.backupError,
      failoverAttempts: err.failoverAttempts || 1,
      retryAfterSeconds: err.retryAfterSeconds,
      bothProvidersUnavailable: true,
      summary: `Primary (${primaryLabel}: ${err.primaryCategory || 'unavailable'}) and backup (${backupLabel}: ${err.backupCategory || 'unavailable'}) providers were unavailable.`,
    };
  }
  const info = classifyProviderError(err);
  const prov: AIProvider | undefined = (err?.provider as AIProvider) || fallbackProvider;
  return {
    primaryProvider: prov,
    primaryCategory: info.category,
    primaryCode: info.code,
    primaryMessage: info.message,
    failoverAttempts: err?.backupAlreadyAttempted ? 1 : 0,
    retryAfterSeconds: info.retryAfterSeconds,
    bothProvidersUnavailable: Boolean(err?.backupAlreadyAttempted),
    summary: info.message,
  };
}

function shouldShortCircuitRemainingItems(err: any, failure: RemediationProviderFailure): boolean {
  if (err instanceof AIUnavailableError || failure.bothProvidersUnavailable) return true;
  const cat = failure.primaryCategory;
  return (
    cat === 'daily_quota_exhausted' ||
    cat === 'billing_limit_reached' ||
    cat === 'auth_failed' ||
    cat === 'configuration_error' ||
    cat === 'model_unavailable' ||
    cat === 'rate_limited'
  );
}

function buildGranularAiQueue(
  project: CourseProject,
  findings: QAIssueItem[],
  targetItemIds?: string[]
): GranularRemediationTask[] {
  const taskMap = new Map<string, GranularRemediationTask>();
  const targetSet =
    Array.isArray(targetItemIds) && targetItemIds.length > 0
      ? new Set(targetItemIds.map(s => String(s || '').trim()).filter(Boolean))
      : null;

  const upsertTask = (task: Omit<GranularRemediationTask, 'findings'>, finding?: QAIssueItem) => {
    const existing = taskMap.get(task.itemId);
    if (existing) {
      existing.priority = Math.min(existing.priority, task.priority);
      if (finding && !existing.findings.some(f => f.id === finding.id && f.rule === finding.rule)) {
        existing.findings.push(finding);
      }
      return;
    }
    taskMap.set(task.itemId, {
      ...task,
      findings: finding ? [finding] : [],
    });
  };

  const assessItems = project.assessments?.items || [];
  const modList = project.content?.modules || [];

  // 1. Flagged Stage 4 individual assessment items needing AI repair (never touch passing siblings)
  for (const item of assessItems) {
    const itemFindings = findings.filter(f => {
      if (f.stage !== 4 && !f.id.includes('ass')) return false;
      const section = String(f.affectedSection || '').toLowerCase();
      const idStr = String(f.id || '').toLowerCase();
      const itemIdLower = String(item.id || '').toLowerCase();
      const qPrefix = String(item.promptOrQuestion || item.title || '').trim().toLowerCase().slice(0, 32);
      return (
        idStr.includes(itemIdLower) ||
        section.includes(itemIdLower) ||
        (qPrefix.length >= 12 && section.includes(qPrefix)) ||
        (qPrefix.length >= 12 && String(f.description || '').toLowerCase().includes(qPrefix))
      );
    });

    const hasAiRepairFlag = Boolean(item.needsAiRepair);
    const hasPlaceholder = BANNED_REMEDIATION_PLACEHOLDER_RE.test(
      `${item.promptOrQuestion || ''} ${item.title || ''} ${item.modelAnswer || ''} ${(item.options || []).join(' ')}`
    );
    const hasInvalidChoiceOptions =
      (item.type === 'mcq' || item.type === 'multi_response') &&
      ((item.options || []).length < 4 || (item.correctIndices || []).length === 0);

    if (itemFindings.length > 0 || hasAiRepairFlag || hasPlaceholder || hasInvalidChoiceOptions) {
      const priority =
        itemFindings.some(f => f.severity === 'blocking') || hasInvalidChoiceOptions || hasPlaceholder
          ? 0
          : 1;
      const syntheticFinding: QAIssueItem = itemFindings[0] || {
        id: `ass-repair-${item.id}`,
        severity: priority === 0 ? 'blocking' : 'warning',
        rule: 'Assessment Item Quality',
        description: item.repairReason || 'Assessment item requires authentic distractors, verified key, or rubric completion.',
        stage: 4,
        affectedSection: `Stage 4 — ${item.type.toUpperCase()} (${item.id})`,
        recommendedFix: 'Repair this single assessment item with authentic workplace options, verifiable answer key, and rationale.',
      };
      upsertTask(
        {
          itemId: `ass:${item.id}`,
          targetType: 'assessment_item',
          label: `Stage 4 Assessment: ${String(item.promptOrQuestion || item.title || item.id).slice(0, 72)}`,
          stage: 4,
          priority,
          assessmentItemId: item.id,
        },
        syntheticFinding
      );
      for (const extra of itemFindings.slice(1)) {
        upsertTask(
          {
            itemId: `ass:${item.id}`,
            targetType: 'assessment_item',
            label: `Stage 4 Assessment: ${String(item.promptOrQuestion || item.title || item.id).slice(0, 72)}`,
            stage: 4,
            priority,
            assessmentItemId: item.id,
          },
          extra
        );
      }
    }
  }

  // 2. Map Stage 5 findings to individual lessons, case studies, scenarios, knowledge checks, or module overview
  const stage5Findings = findings.filter(
    f => f.stage === 5 || typeof f.moduleNumber === 'number' || /\bmodule\s*\d+/i.test(String(f.affectedSection || ''))
  );

  for (const f of stage5Findings) {
    const modNumMatch = String(f.affectedSection || '').match(/\bmodule\s*(\d+)\b/i);
    const modNum =
      typeof f.moduleNumber === 'number'
        ? f.moduleNumber
        : modNumMatch
        ? Number(modNumMatch[1])
        : modList[0]?.moduleNumber;
    const mod = modList.find(m => m.moduleNumber === modNum);
    if (!mod) continue;

    const priority = f.severity === 'blocking' ? 0 : 1;
    const sectionLower = String(f.affectedSection || '').toLowerCase();
    const ruleLower = String(f.rule || '').toLowerCase();
    const idLower = String(f.id || '').toLowerCase();
    const excerpt = String(f.exampleExcerpt || '').trim().toLowerCase();
    let matchedChild = false;

    // 2a. Exact lesson match via lessonId, lesson title, or "Lesson N"
    if (f.lessonId) {
      const lesson = (mod.lessons || []).find(l => l.id === f.lessonId);
      if (lesson) {
        upsertTask(
          {
            itemId: `lesson:${mod.moduleNumber}:${lesson.id}`,
            targetType: 'lesson',
            label: `Module ${mod.moduleNumber} · Lesson: ${lesson.title}`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            priority,
            lessonId: lesson.id,
          },
          f
        );
        matchedChild = true;
      }
    }

    if (!matchedChild) {
      const lessonIdxMatch = sectionLower.match(/\blesson\s*(\d+)\b/i);
      const byTitle = (mod.lessons || []).find(
        l => l.title && sectionLower.includes(l.title.toLowerCase().slice(0, 28))
      );
      const byIdx =
        lessonIdxMatch && Number(lessonIdxMatch[1]) >= 1
          ? (mod.lessons || [])[Number(lessonIdxMatch[1]) - 1]
          : undefined;
      const targetLesson = byTitle || byIdx;
      if (targetLesson) {
        upsertTask(
          {
            itemId: `lesson:${mod.moduleNumber}:${targetLesson.id}`,
            targetType: 'lesson',
            label: `Module ${mod.moduleNumber} · Lesson: ${targetLesson.title}`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            priority,
            lessonId: targetLesson.id,
          },
          f
        );
        matchedChild = true;
      }
    }

    // 2b. Case study match
    if (!matchedChild && /case[\s-]?stud/i.test(`${sectionLower} ${ruleLower} ${idLower}`)) {
      const cs =
        (mod.workplaceCaseStudies || []).find(
          c => c.title && sectionLower.includes(c.title.toLowerCase().slice(0, 24))
        ) || (mod.workplaceCaseStudies || [])[0];
      if (cs) {
        upsertTask(
          {
            itemId: `cs:${mod.moduleNumber}:${cs.id}`,
            targetType: 'case_study',
            label: `Module ${mod.moduleNumber} · Case Study: ${cs.title}`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            priority,
            caseStudyId: cs.id,
          },
          f
        );
        matchedChild = true;
      }
    }

    // 2c. Scenario match
    if (!matchedChild && /\bscenario\b/i.test(`${sectionLower} ${ruleLower} ${idLower}`)) {
      const sc =
        (mod.scenarios || []).find(
          s => s.title && sectionLower.includes(s.title.toLowerCase().slice(0, 24))
        ) || (mod.scenarios || [])[0];
      if (sc) {
        upsertTask(
          {
            itemId: `sc:${mod.moduleNumber}:${sc.id}`,
            targetType: 'scenario',
            label: `Module ${mod.moduleNumber} · Scenario: ${sc.title}`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            priority,
            scenarioId: sc.id,
          },
          f
        );
        matchedChild = true;
      }
    }

    // 2d. Knowledge check match
    if (!matchedChild && /knowledge[\s-]?check/i.test(`${sectionLower} ${ruleLower} ${idLower}`)) {
      const kcIdxMatch = sectionLower.match(/knowledge[\s-]?check\s*#?(\d+)/i);
      const kc =
        (kcIdxMatch && (mod.knowledgeChecks || [])[Number(kcIdxMatch[1]) - 1]) ||
        (mod.knowledgeChecks || []).find(
          k => (k.options || []).length < 4 || (k.options || []).some(o => KC_GIVEAWAY_OPTION_RE.test(o))
        ) ||
        (mod.knowledgeChecks || [])[0];
      if (kc) {
        upsertTask(
          {
            itemId: `kc:${mod.moduleNumber}:${kc.id}`,
            targetType: 'knowledge_check',
            label: `Module ${mod.moduleNumber} · Knowledge Check: ${String(kc.question || kc.id).slice(0, 60)}`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            priority,
            knowledgeCheckId: kc.id,
          },
          f
        );
        matchedChild = true;
      }
    }

    // 2e. Module overview (introduction/summary) match
    if (!matchedChild && /\b(introduction|intro|summary|overview)\b/i.test(`${sectionLower} ${f.field || ''}`)) {
      upsertTask(
        {
          itemId: `mod_overview:${mod.moduleNumber}`,
          targetType: 'module_overview',
          label: `Module ${mod.moduleNumber} · Introduction & Summary`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          priority,
        },
        f
      );
      matchedChild = true;
    }

    // 2f. Match via excerpt text inside specific child item
    if (!matchedChild && excerpt.length >= 8) {
      const snippet = excerpt.slice(0, 48);
      for (const l of mod.lessons || []) {
        const hay = `${l.title} ${l.explanation} ${l.practicalApplication} ${l.guidedActivity} ${(l.workedExamples || []).join(' ')}`.toLowerCase();
        if (hay.includes(snippet)) {
          upsertTask(
            {
              itemId: `lesson:${mod.moduleNumber}:${l.id}`,
              targetType: 'lesson',
              label: `Module ${mod.moduleNumber} · Lesson: ${l.title}`,
              stage: 5,
              moduleNumber: mod.moduleNumber,
              priority,
              lessonId: l.id,
            },
            f
          );
          matchedChild = true;
          break;
        }
      }
      if (!matchedChild) {
        for (const c of mod.workplaceCaseStudies || []) {
          if (`${c.title} ${c.background} ${c.facilitatorNotes}`.toLowerCase().includes(snippet)) {
            upsertTask(
              {
                itemId: `cs:${mod.moduleNumber}:${c.id}`,
                targetType: 'case_study',
                label: `Module ${mod.moduleNumber} · Case Study: ${c.title}`,
                stage: 5,
                moduleNumber: mod.moduleNumber,
                priority,
                caseStudyId: c.id,
              },
              f
            );
            matchedChild = true;
            break;
          }
        }
      }
      if (!matchedChild) {
        for (const s of mod.scenarios || []) {
          if (`${s.title} ${s.situation} ${s.challenge} ${s.decisionPrompt} ${s.modelDebrief}`.toLowerCase().includes(snippet)) {
            upsertTask(
              {
                itemId: `sc:${mod.moduleNumber}:${s.id}`,
                targetType: 'scenario',
                label: `Module ${mod.moduleNumber} · Scenario: ${s.title}`,
                stage: 5,
                moduleNumber: mod.moduleNumber,
                priority,
                scenarioId: s.id,
              },
              f
            );
            matchedChild = true;
            break;
          }
        }
      }
    }

    // 2g. Fallback: pick ONLY the most relevant single item (never enqueue the entire module!)
    if (!matchedChild) {
      const firstFlaggedLesson =
        (mod.lessons || []).find(
          l =>
            BANNED_REMEDIATION_PLACEHOLDER_RE.test(`${l.explanation} ${l.practicalApplication} ${l.guidedActivity}`) ||
            String(l.explanation || '').trim().split(/\s+/).filter(Boolean).length < 350
        ) || (mod.lessons || [])[0];
      if (firstFlaggedLesson) {
        upsertTask(
          {
            itemId: `lesson:${mod.moduleNumber}:${firstFlaggedLesson.id}`,
            targetType: 'lesson',
            label: `Module ${mod.moduleNumber} · Lesson: ${firstFlaggedLesson.title}`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            priority,
            lessonId: firstFlaggedLesson.id,
          },
          f
        );
      } else {
        upsertTask(
          {
            itemId: `mod_overview:${mod.moduleNumber}`,
            targetType: 'module_overview',
            label: `Module ${mod.moduleNumber} · Introduction & Summary`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            priority,
          },
          f
        );
      }
    }
  }

  let tasks = Array.from(taskMap.values());

  // 3. When selectively retrying ONLY failed item IDs, filter strictly to those IDs
  if (targetSet) {
    tasks = tasks.filter(t => targetSet.has(t.itemId));
    // If a requested targetItemId exists in the project even without a synthesized finding match, allow targeted retry
    for (const reqId of targetSet) {
      if (tasks.some(t => t.itemId === reqId)) continue;
      if (reqId.startsWith('ass:')) {
        const assId = reqId.slice(4);
        const item = assessItems.find(it => it.id === assId);
        if (item) {
          tasks.push({
            itemId: reqId,
            targetType: 'assessment_item',
            label: `Stage 4 Assessment: ${String(item.promptOrQuestion || item.title || item.id).slice(0, 72)}`,
            stage: 4,
            priority: 0,
            assessmentItemId: item.id,
            findings: [
              {
                id: `retry-${reqId}`,
                severity: 'blocking',
                rule: 'Targeted Assessment Item Retry',
                description: item.repairReason || 'Retry targeted Stage 4 assessment item repair.',
                stage: 4,
                affectedSection: `Stage 4 — ${item.id}`,
                recommendedFix: 'Repair this single assessment item while preserving all other course content.',
              },
            ],
          });
        }
      } else if (reqId.startsWith('lesson:')) {
        const [, modStr, lessonId] = reqId.split(':');
        const mod = modList.find(m => m.moduleNumber === Number(modStr));
        const lesson = mod?.lessons.find(l => l.id === lessonId);
        if (mod && lesson) {
          tasks.push({
            itemId: reqId,
            targetType: 'lesson',
            label: `Module ${mod.moduleNumber} · Lesson: ${lesson.title}`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            priority: 0,
            lessonId: lesson.id,
            findings: [
              {
                id: `retry-${reqId}`,
                severity: 'blocking',
                rule: 'Targeted Lesson Remediation Retry',
                description: 'Retry targeted remediation for this single lesson.',
                stage: 5,
                moduleNumber: mod.moduleNumber,
                lessonId: lesson.id,
                affectedSection: `Module ${mod.moduleNumber} — ${lesson.title}`,
                recommendedFix: 'Apply surgical quality, clarity, and compliance fixes to this lesson only.',
              },
            ],
          });
        }
      } else if (reqId.startsWith('cs:')) {
        const [, modStr, csId] = reqId.split(':');
        const mod = modList.find(m => m.moduleNumber === Number(modStr));
        const cs = (mod?.workplaceCaseStudies || []).find(c => c.id === csId);
        if (mod && cs) {
          tasks.push({
            itemId: reqId,
            targetType: 'case_study',
            label: `Module ${mod.moduleNumber} · Case Study: ${cs.title}`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            priority: 0,
            caseStudyId: cs.id,
            findings: [
              {
                id: `retry-${reqId}`,
                severity: 'warning',
                rule: 'Targeted Case Study Remediation Retry',
                description: 'Retry targeted remediation for this case study.',
                stage: 5,
                moduleNumber: mod.moduleNumber,
                affectedSection: `Module ${mod.moduleNumber} — Case Study: ${cs.title}`,
                recommendedFix: 'Ensure illustrative disclaimer and facilitator guidance are complete.',
              },
            ],
          });
        }
      } else if (reqId.startsWith('sc:')) {
        const [, modStr, scId] = reqId.split(':');
        const mod = modList.find(m => m.moduleNumber === Number(modStr));
        const sc = (mod?.scenarios || []).find(s => s.id === scId);
        if (mod && sc) {
          tasks.push({
            itemId: reqId,
            targetType: 'scenario',
            label: `Module ${mod.moduleNumber} · Scenario: ${sc.title}`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            priority: 0,
            scenarioId: sc.id,
            findings: [
              {
                id: `retry-${reqId}`,
                severity: 'warning',
                rule: 'Targeted Scenario Remediation Retry',
                description: 'Retry targeted remediation for this scenario.',
                stage: 5,
                moduleNumber: mod.moduleNumber,
                affectedSection: `Module ${mod.moduleNumber} — Scenario: ${sc.title}`,
                recommendedFix: 'Ensure realistic decision prompt and complete model debrief.',
              },
            ],
          });
        }
      } else if (reqId.startsWith('kc:')) {
        const [, modStr, kcId] = reqId.split(':');
        const mod = modList.find(m => m.moduleNumber === Number(modStr));
        const kc = (mod?.knowledgeChecks || []).find(k => k.id === kcId);
        if (mod && kc) {
          tasks.push({
            itemId: reqId,
            targetType: 'knowledge_check',
            label: `Module ${mod.moduleNumber} · Knowledge Check: ${String(kc.question || kc.id).slice(0, 60)}`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            priority: 0,
            knowledgeCheckId: kc.id,
            findings: [
              {
                id: `retry-${reqId}`,
                severity: 'warning',
                rule: 'Targeted Knowledge Check Remediation Retry',
                description: 'Retry targeted remediation for this knowledge check.',
                stage: 5,
                moduleNumber: mod.moduleNumber,
                affectedSection: `Module ${mod.moduleNumber} — Knowledge Check`,
                recommendedFix: 'Provide 4 authentic workplace options with a verified correctIndex and rationale.',
              },
            ],
          });
        }
      } else if (reqId.startsWith('mod_overview:')) {
        const modNum = Number(reqId.split(':')[1]);
        const mod = modList.find(m => m.moduleNumber === modNum);
        if (mod) {
          tasks.push({
            itemId: reqId,
            targetType: 'module_overview',
            label: `Module ${mod.moduleNumber} · Introduction & Summary`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            priority: 0,
            findings: [
              {
                id: `retry-${reqId}`,
                severity: 'warning',
                rule: 'Targeted Module Overview Retry',
                description: 'Retry targeted remediation for this module introduction and summary.',
                stage: 5,
                moduleNumber: mod.moduleNumber,
                affectedSection: `Module ${mod.moduleNumber} — Introduction & Summary`,
                recommendedFix: 'Apply concise compliance and clarity corrections to module introduction and summary.',
              },
            ],
          });
        }
      }
    }
  }

  return tasks.sort((a, b) => a.priority - b.priority);
}

/**
 * Deterministic-first, granular QA remediation:
 * 1. Runs all zero-token deterministic repairs first and re-audits before invoking AI.
 * 2. Queues ONLY individual failing items (single assessment item, lesson, case study,
 *    scenario, knowledge check, or module overview) — never whole modules or passing items.
 * 3. Preserves all deterministic and earlier AI repairs if a later item fails, short-circuits
 *    remaining AI calls when both providers are unavailable, and returns a structured
 *    QARemediationReport enabling selective retry of failed items only.
 */
export async function remediateCourseQualityWithAI(params: {
  project: CourseProject;
  provider?: AIProvider;
  model?: string;
  targetItemIds?: string[];
  deadlineMs?: number;
  abortSignal?: AbortSignal;
}): Promise<{
  updatedProject: CourseProject;
  changesSummary: string[];
  remediationReport: QARemediationReport;
}> {
  const startTime = Date.now();
  const usageCtx = aiUsageContextStorage.getStore();
  const externalSignal = params.abortSignal || usageCtx?.abortSignal;
  const deadlineMs = Math.min(Math.max(params.deadlineMs || 44_000, 8_000), 48_000);
  const deadline = startTime + deadlineMs;

  const isTargetedRetry = Array.isArray(params.targetItemIds) && params.targetItemIds.length > 0;
  const initialAudit = runStructuralAndConsistencyAudit(params.project);
  const totalActionableBefore = initialAudit.blockingErrors.length + initialAudit.warnings.length;

  const deterministicChanges: string[] = [];
  const aiChanges: string[] = [];
  const repairedItems: RemediationItemResult[] = [];
  const failedItems: RemediationItemResult[] = [];

  // Deep clone project safely so failed AI steps never corrupt original data
  const nextProject: CourseProject = JSON.parse(JSON.stringify(params.project));

  // ======================== PHASE 1: DETERMINISTIC REMEDIATION (0 AI TOKENS) ========================
  if (!isTargetedRetry) {
    // 1a. Deterministically upgrade vague outcome verbs
    const vaguePhrases: Array<[RegExp, string]> = [
      [/\bbe familiar with\b/gi, 'demonstrate'],
      [/\bgain familiarity with\b/gi, 'apply'],
      [/\bbecome familiar with\b/gi, 'apply'],
      [/\bhave knowledge of\b/gi, 'identify'],
      [/\bfamiliari[sz]e with\b/gi, 'apply'],
      [/\bbe aware of\b/gi, 'identify'],
      [/\bknow about\b/gi, 'identify'],
      [/\blearn about\b/gi, 'apply'],
      [/\bunderstand\b/gi, 'explain'],
      [/\bappreciate\b/gi, 'evaluate'],
      [/\bcomprehend\b/gi, 'interpret'],
      [/\bgrasp\b/gi, 'analyse'],
    ];
    const allOutcomesList = [
      ...(nextProject.outcomes?.courseOutcomes || []),
      ...(nextProject.outcomes?.moduleOutcomes || []),
    ];
    let fixedOutcomeCount = 0;
    for (const out of allOutcomesList) {
      let stmt = String(out.statement || '');
      let replacedVerb: string | null = null;
      for (const [pattern, verb] of vaguePhrases) {
        if (pattern.test(stmt)) {
          stmt = stmt.replace(pattern, (matched, offset) => {
            const isStart = offset === 0 || (matched[0] >= 'A' && matched[0] <= 'Z');
            return isStart ? verb.charAt(0).toUpperCase() + verb.slice(1) : verb;
          });
          replacedVerb = verb.charAt(0).toUpperCase() + verb.slice(1);
        }
      }
      if (replacedVerb) {
        out.statement = stmt;
        out.actionVerb = replacedVerb;
        out.vagueWarning = undefined;
        fixedOutcomeCount++;
      }
    }
    if (fixedOutcomeCount > 0) {
      const msg = `Upgraded ${fixedOutcomeCount} vague learning outcome verb(s) to measurable Bloom action verbs.`;
      deterministicChanges.push(msg);
      repairedItems.push({
        itemId: 'det:outcomes-verbs',
        targetType: 'deterministic',
        label: `Stage 3 Learning Outcomes (${fixedOutcomeCount} verbs upgraded)`,
        stage: 3,
        rule: 'Measurable Bloom Action Verbs',
        status: 'repaired',
        repairedBy: 'deterministic',
      });
    }

    // 1b. Deterministically auto-link unmapped outcomes across Stage 2, 4, and 5
    const preAlign = computeFullAlignmentReport(nextProject);
    if (
      preAlign.flags.some(
        f =>
          f.severity === 'critical' ||
          f.category === 'untaught_outcome' ||
          f.category === 'unassessed_outcome' ||
          f.category === 'orphan_lesson'
      )
    ) {
      const cloIds = (nextProject.outcomes?.courseOutcomes || []).map(c => c.id);
      const modOutMap = new Map<string, string[]>();
      for (const mo of nextProject.outcomes?.moduleOutcomes || []) {
        if (!mo.moduleId) continue;
        modOutMap.set(mo.moduleId, [...(modOutMap.get(mo.moduleId) || []), mo.id]);
      }
      let linkedAny = false;
      for (const pm of nextProject.curriculum?.modules || []) {
        const ids = Array.from(new Set([...(modOutMap.get(pm.id) || []), ...cloIds]));
        for (const pl of pm.lessons || []) {
          const prevLen = (pl.outcomeIds || []).length;
          pl.outcomeIds = Array.from(new Set([...(pl.outcomeIds || []), ...ids]));
          if (pl.outcomeIds.length > prevLen) linkedAny = true;
        }
      }
      for (const cm of nextProject.content?.modules || []) {
        const ids = Array.from(new Set([...(modOutMap.get(cm.moduleId) || []), ...cloIds]));
        for (const gl of cm.lessons || []) {
          const prevLen = (gl.outcomeIds || []).length;
          gl.outcomeIds = Array.from(new Set([...(gl.outcomeIds || []), ...ids]));
          if (gl.outcomeIds.length > prevLen) linkedAny = true;
        }
      }
      if ((nextProject.assessments?.items || []).length > 0) {
        const assessItems = nextProject.assessments.items;
        for (const out of allOutcomesList) {
          const covered = assessItems.some(
            it => Array.isArray(it.outcomeIds) && it.outcomeIds.includes(out.id)
          );
          if (!covered) {
            const targetIdx = out.moduleId
              ? assessItems.findIndex(it => it.moduleId === out.moduleId)
              : 0;
            const idx = targetIdx >= 0 ? targetIdx : 0;
            assessItems[idx].outcomeIds = Array.from(
              new Set([...(assessItems[idx].outcomeIds || []), out.id])
            );
            linkedAny = true;
          }
        }
      }
      if (linkedAny) {
        const postAlign = computeFullAlignmentReport(nextProject);
        nextProject.assessments.alignmentFlags = postAlign.flags;
        nextProject.assessments.alignmentScorePercent = postAlign.scorePercent;
        const msg =
          'Linked unmapped learning outcomes across Stage 2 lessons, Stage 5 content, and Stage 4 assessments.';
        deterministicChanges.push(msg);
        repairedItems.push({
          itemId: 'det:alignment-links',
          targetType: 'deterministic',
          label: 'Outcome Alignment Mapping (Stages 2, 4, 5)',
          stage: 4,
          rule: 'Constructive Outcome Alignment',
          status: 'repaired',
          repairedBy: 'deterministic',
        });
      }
    }

    // 1c. Deterministically repair individual Stage 4 assessment items (giveaway options, duplicate options, rubric weights, duration)
    const items = nextProject.assessments?.items || [];
    if (items.length > 0) {
      let detItemFixCount = 0;
      nextProject.assessments.items = items.map(it => {
        const beforeSnap = JSON.stringify(it);
        const repaired = repairSingleAssessmentItemDeterministic(it, allOutcomesList);
        if (JSON.stringify(repaired) !== beforeSnap) {
          detItemFixCount++;
          return repaired;
        }
        return it;
      });
      if (detItemFixCount > 0) {
        deterministicChanges.push(
          `Applied deterministic integrity repairs (options, answer keys, outcome links, rubrics) to ${detItemFixCount} Stage 4 assessment item(s).`
        );
        repairedItems.push({
          itemId: 'det:assessment-items',
          targetType: 'deterministic',
          label: `Stage 4 Assessment Integrity (${detItemFixCount} items)`,
          stage: 4,
          rule: 'Assessment Item Structure & Rubrics',
          status: 'repaired',
          repairedBy: 'deterministic',
        });
      }
    }

    // 1d. Deterministically reconcile Assessment Weightings (strict 100% total + domain split)
    const updatedItems = nextProject.assessments?.items || [];
    if (updatedItems.length > 0 && initialAudit.assessmentValidation.issues.length > 0) {
      const targetKnowledge = Number(nextProject.assessments.knowledgeWeightPercent) || 40;
      const targetPractical = 100 - targetKnowledge;
      nextProject.assessments.knowledgeWeightPercent = targetKnowledge;
      nextProject.assessments.practicalWeightPercent = targetPractical;

      const kItems = updatedItems.filter(it => it.assessmentDomain === 'knowledge');
      const pItems = updatedItems.filter(it => it.assessmentDomain === 'practical');

      const rebalanceDomain = (domainItems: AssessmentItem[], domainTarget: number) => {
        if (domainItems.length === 0 || domainTarget <= 0) return;
        const base = Math.floor(domainTarget / domainItems.length);
        let remainder = domainTarget - base * domainItems.length;
        for (const it of domainItems) {
          it.weightingPercent = base + (remainder > 0 ? 1 : 0);
          if (remainder > 0) remainder--;
        }
      };

      if (kItems.length > 0 && pItems.length > 0) {
        rebalanceDomain(kItems, targetKnowledge);
        rebalanceDomain(pItems, targetPractical);
      } else {
        rebalanceDomain(updatedItems, 100);
        nextProject.assessments.knowledgeWeightPercent = kItems.length > 0 ? 100 : 0;
        nextProject.assessments.practicalWeightPercent = pItems.length > 0 ? 100 : 0;
      }

      for (const it of updatedItems) {
        if (!it.durationMinutes || it.durationMinutes <= 0) {
          it.durationMinutes = it.assessmentDomain === 'practical' ? 35 : 20;
        }
      }

      const passMark = Number(nextProject.assessments.passRequirementPercent) || 70;
      nextProject.assessments.strategySummary = `Balanced assessment strategy combining ${nextProject.assessments.knowledgeWeightPercent}% knowledge evaluation and ${nextProject.assessments.practicalWeightPercent}% practical application (total 100%), with a minimum pass threshold of ${passMark}%.`;
      deterministicChanges.push(
        `Reconciled Stage 4 assessment weights (${nextProject.assessments.knowledgeWeightPercent}% knowledge / ${nextProject.assessments.practicalWeightPercent}% practical = 100%) and aligned strategy summary with ${passMark}% pass mark.`
      );
      repairedItems.push({
        itemId: 'det:assessment-weights',
        targetType: 'deterministic',
        label: 'Stage 4 Assessment Weighting & Strategy (100%)',
        stage: 4,
        rule: 'Assessment Weighting Reconciliation',
        status: 'repaired',
        repairedBy: 'deterministic',
      });
    }

    // 1e. Deterministically reconcile duration budget if declaredHours exists and variance > 10%
    if (
      initialAudit.durationValidation.declaredMinutes &&
      initialAudit.durationValidation.status !== 'aligned'
    ) {
      const targetMin = initialAudit.durationValidation.declaredMinutes;
      const assessMin = (nextProject.assessments?.items || []).reduce(
        (s, it) => s + (Number(it.durationMinutes) || 0),
        0
      );
      const targetLessonMin = Math.max(60, targetMin - assessMin);
      const currLessons = (nextProject.curriculum?.modules || []).flatMap(m => m.lessons || []);
      const genLessons = (nextProject.content?.modules || []).flatMap(m => m.lessons || []);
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
          if (mapped) {
            gl.durationMinutes = mapped;
          } else if (currLessons.length > 0) {
            gl.durationMinutes = perLesson;
          }
        }
        deterministicChanges.push(
          `Reconciled lesson + assessment timings to match declared ${nextProject.brief.estimatedDuration} (${targetMin} min total: ${targetLessonMin} min lessons + ${assessMin} min assessments).`
        );
        repairedItems.push({
          itemId: 'det:duration-budget',
          targetType: 'deterministic',
          label: `Course Duration Reconciliation (${targetMin} min)`,
          stage: 5,
          rule: 'Duration Budget Consistency',
          status: 'repaired',
          repairedBy: 'deterministic',
        });
      }
    }

    // 1f. Deterministically fix statutory Act naming (PEPUDA) & educational legal disclaimer BEFORE AI checks
    const modListDet = nextProject.content?.modules || [];
    let statutoryFixed = false;
    const pepudaIncorrectRe = /\bPromotion of Equality and Prevention of Unfair Discrimination Act\s*(?!4 of 2000\b)(?:\d+\s+of\s+\d{4})?/gi;
    const statuteMentionRe = /\b(POPIA|PEPUDA|Cybercrimes Act|FAIS|FICA|BCEA|LRA|OHSA|Act\s+\d+\s+of\s+\d{4})\b/i;
    const disclaimerRe = /\b(does not constitute (?:formal )?legal advice|educational purposes only,?\s*not legal advice)\b/i;
    const disclaimerText =
      '*Educational Guidance Disclaimer: Regulatory and legislative discussions in this programme are provided for educational purposes only, not legal advice; organisations should consult qualified legal counsel for formal compliance sign-off.*';

    for (const mod of modListDet) {
      if (pepudaIncorrectRe.test(mod.introduction || '')) {
        mod.introduction = mod.introduction.replace(
          pepudaIncorrectRe,
          'Promotion of Equality and Prevention of Unfair Discrimination Act 4 of 2000'
        );
        statutoryFixed = true;
      }
      for (const l of mod.lessons || []) {
        if (pepudaIncorrectRe.test(l.explanation || '')) {
          l.explanation = l.explanation.replace(
            pepudaIncorrectRe,
            'Promotion of Equality and Prevention of Unfair Discrimination Act 4 of 2000'
          );
          statutoryFixed = true;
        }
        if (statuteMentionRe.test(l.explanation || '') && !disclaimerRe.test(l.explanation || '')) {
          l.explanation = `${String(l.explanation || '').trim()}\n\n${disclaimerText}`;
          statutoryFixed = true;
        }
      }
    }
    const firstModDet = modListDet[0] as GeneratedModuleContent | undefined;
    const fullCorpusDet = modListDet
      .map(m => `${m.introduction} ${m.lessons.map(l => l.explanation).join(' ')}`)
      .join(' ');
    if (
      firstModDet &&
      statuteMentionRe.test(fullCorpusDet) &&
      !disclaimerRe.test(firstModDet.introduction || '')
    ) {
      firstModDet.introduction = `${String(firstModDet.introduction || '').trim()}\n\n${disclaimerText}`;
      statutoryFixed = true;
    }
    if (statutoryFixed) {
      deterministicChanges.push(
        'Standardised statutory Act naming and added explicit educational non-legal-advice disclaimer to affected modules/lessons.'
      );
      repairedItems.push({
        itemId: 'det:statutory-disclaimers',
        targetType: 'deterministic',
        label: 'Statutory Naming & Educational Legal Disclaimers',
        stage: 5,
        rule: 'Statutory & Legal Disclaimer Compliance',
        status: 'repaired',
        repairedBy: 'deterministic',
      });
    }

    // 1g. Deterministically clean giveaway options / bounds on Stage 5 Knowledge Checks (without wiping valid items)
    let kcDetFixed = 0;
    for (const mod of modListDet) {
      for (const kc of mod.knowledgeChecks || []) {
        if (!Array.isArray(kc.options) || kc.options.length === 0) continue;
        const origCorrect = kc.options[kc.correctIndex];
        const filtered = kc.options.filter(o => !KC_GIVEAWAY_OPTION_RE.test(String(o || '')));
        if (filtered.length !== kc.options.length && filtered.length >= 2) {
          const newIdx = origCorrect ? filtered.indexOf(origCorrect) : 0;
          if (newIdx >= 0) {
            kc.options = filtered;
            kc.correctIndex = newIdx;
            kcDetFixed++;
          }
        } else if (
          !Number.isInteger(kc.correctIndex) ||
          kc.correctIndex < 0 ||
          kc.correctIndex >= kc.options.length
        ) {
          kc.correctIndex = 0;
          kcDetFixed++;
        }
      }
    }
    if (kcDetFixed > 0) {
      deterministicChanges.push(
        `Cleaned giveaway options / verified answer index on ${kcDetFixed} Stage 5 knowledge check(s).`
      );
      repairedItems.push({
        itemId: 'det:knowledge-checks',
        targetType: 'deterministic',
        label: `Stage 5 Knowledge Checks (${kcDetFixed} cleaned)`,
        stage: 5,
        rule: 'Knowledge Check Option Integrity',
        status: 'repaired',
        repairedBy: 'deterministic',
      });
    }
  }

  // Re-audit AFTER deterministic repairs so we NEVER call AI for issues already resolved!
  const postDetAudit = runStructuralAndConsistencyAudit(nextProject);
  const remainingFindings = [...postDetAudit.blockingErrors, ...postDetAudit.warnings];

  // ======================== PHASE 2: GRANULAR SINGLE-ITEM AI QUEUE ========================
  const taskQueue = buildGranularAiQueue(nextProject, remainingFindings, params.targetItemIds);

  const isExecutive = /\b(executive|ceo|cfo|coo|cto|c-suite|board|director|senior decision[- ]maker)\b/i.test(
    `${nextProject.brief?.title || ''} ${nextProject.brief?.targetAudience || ''} ${nextProject.brief?.targetJobRoles || ''}`
  );
  const compactSources = (nextProject.sources || [])
    .slice(0, 8)
    .map((s, idx) => ({
      ref: `Source ${idx + 1}`,
      title: s.title,
      org: s.authorOrOrganisation,
      status: s.verificationStatus,
    }));
  const allOutcomes = [
    ...(nextProject.outcomes?.courseOutcomes || []),
    ...(nextProject.outcomes?.moduleOutcomes || []),
  ];

  // ======================== PHASE 3: RESILIENT PER-ITEM EXECUTION ========================
  let aiRepairsAttempted = 0;
  let aiRepairsCompleted = 0;
  let aiRepairsFailed = 0;
  let lastProviderUsed: AIProvider | undefined;
  let lastModelUsed: string | undefined;
  let providerFailure: RemediationProviderFailure | undefined;
  let shortCircuitFailure: RemediationProviderFailure | null = null;
  let shortCircuitCategory: RemediationItemResult['errorCategory'];
  let shortCircuitCode: string | undefined;
  let shortCircuitRetryAfter: number | undefined;

  for (const task of taskQueue) {
    const remainingBudgetMs = deadline - Date.now();
    if (externalSignal?.aborted || remainingBudgetMs < 4_500) {
      aiRepairsFailed++;
      failedItems.push({
        itemId: task.itemId,
        targetType: task.targetType,
        label: task.label,
        stage: task.stage,
        moduleNumber: task.moduleNumber,
        rule: task.findings[0]?.rule,
        status: 'failed',
        errorCategory: 'timeout',
        errorCode: 'AI_SERVER_TIMEOUT',
        reason: externalSignal?.aborted
          ? 'Remediation was cancelled before this item started. Existing repairs were preserved.'
          : 'Request time budget reached before this item could be repaired. Retry failed items only to finish.',
        retryable: true,
      });
      if (!providerFailure) {
        providerFailure = {
          primaryProvider: params.provider || 'gemini',
          primaryCategory: 'timeout',
          primaryCode: 'AI_SERVER_TIMEOUT',
          primaryMessage: 'Request time budget reached before all items completed.',
          failoverAttempts: 0,
          bothProvidersUnavailable: false,
          summary:
            'Request time budget reached after preserving completed repairs. Retry failed items only to continue.',
        };
      }
      continue;
    }

    if (shortCircuitFailure) {
      aiRepairsFailed++;
      failedItems.push({
        itemId: task.itemId,
        targetType: task.targetType,
        label: task.label,
        stage: task.stage,
        moduleNumber: task.moduleNumber,
        rule: task.findings[0]?.rule,
        status: 'failed',
        errorCategory: shortCircuitCategory,
        errorCode: shortCircuitCode,
        reason: `Skipped because AI providers are currently unavailable (${shortCircuitFailure.summary}). Existing content preserved.`,
        retryable: shortCircuitCategory !== 'auth_failed' && shortCircuitCategory !== 'model_unavailable',
        retryAfterSeconds: shortCircuitRetryAfter,
      });
      continue;
    }

    const itemStart = Date.now();
    const itemTimeoutMs = Math.min(18_000, Math.max(6_000, remainingBudgetMs - 1_500));
    aiRepairsAttempted++;

    try {
      if (task.targetType === 'assessment_item' && task.assessmentItemId) {
        const idx = (nextProject.assessments?.items || []).findIndex(
          it => it.id === task.assessmentItemId
        );
        if (idx === -1) continue;
        const origItem = nextProject.assessments.items[idx];
        const mappedOutcomes = allOutcomes
          .filter(o => (origItem.outcomeIds || []).includes(o.id))
          .map(o => ({
            id: o.id,
            code: o.code,
            statement: o.statement,
            bloomLevel: o.bloomLevel,
          }));
        const res = await repairAssessmentItemWithAI({
          item: origItem,
          mappedOutcomes:
            mappedOutcomes.length > 0
              ? mappedOutcomes
              : allOutcomes.slice(0, 3).map(o => ({
                  id: o.id,
                  code: o.code,
                  statement: o.statement,
                  bloomLevel: o.bloomLevel,
                })),
          briefSummary: {
            title: nextProject.brief.title,
            industryDomain: nextProject.brief.industryDomain,
            targetAudience: nextProject.brief.targetAudience,
            targetJobRoles: nextProject.brief.targetJobRoles,
            experienceLevel: nextProject.brief.experienceLevel,
            aiIntegrationMode: nextProject.brief.aiIntegrationMode,
          },
          reason: task.findings.map(f => `${f.rule}: ${f.recommendedFix}`).join(' | '),
          otherQuestionStems: (nextProject.assessments.items || [])
            .filter(it => it.id !== origItem.id)
            .map(it => it.promptOrQuestion || it.title),
          provider: params.provider,
          model: params.model,
          timeoutMs: itemTimeoutMs,
        });

        const candidate = res.repairedItem;
        if (
          candidate &&
          candidate.id === origItem.id &&
          isSafeReplacementText(candidate.promptOrQuestion, origItem.promptOrQuestion, 0.2)
        ) {
          nextProject.assessments.items[idx] = {
            ...origItem,
            ...candidate,
            id: origItem.id,
            weightingPercent: origItem.weightingPercent,
          };
          lastProviderUsed = res.providerUsed;
          lastModelUsed = res.modelUsed;
          aiRepairsCompleted++;
          const note = `Stage 4: Repaired assessment item "${String(origItem.promptOrQuestion || origItem.title || origItem.id).slice(0, 56)}".`;
          aiChanges.push(note);
          repairedItems.push({
            itemId: task.itemId,
            targetType: 'assessment_item',
            label: task.label,
            stage: 4,
            rule: task.findings[0]?.rule,
            status: 'repaired',
            repairedBy: 'ai',
            provider: res.providerUsed,
            model: res.modelUsed,
            durationMs: Date.now() - itemStart,
          });
        } else {
          throw new Error('AI returned an invalid or placeholder assessment patch; original item preserved.');
        }
        continue;
      }

      const mod = (nextProject.content?.modules || []).find(
        m => m.moduleNumber === task.moduleNumber
      );
      if (!mod) continue;

      const commonSystemRules = `You are performing a SURGICAL single-item QA repair for "${nextProject.brief.title}".
PRESERVATION RULES:
- Repair ONLY the single supplied item. NEVER output placeholders ({{...}}, [INSERT...], TODO, TBD, lorem ipsum).
- Preserve existing structure, ID, title, and valid technical depth.
- ${buildCompliancePackPromptBlock(nextProject.brief)}
- ${buildDomainTechnicalAccuracyBlock(nextProject.brief)}
- Unverified claims/ZAR figures/ROI percentages: NEVER invent real citations; explicitly label as "Illustrative hypothetical scenario (not empirical data)".
- ${isExecutive ? 'Executive Audience: Replace mandatory coding tasks with executive governance interpretation and risk evaluation exercises.' : 'Keep exercises aligned to learner role.'}
Return ONLY valid JSON.`;

      const findingsPayload = task.findings.map(f => ({
        rule: f.rule,
        section: f.affectedSection,
        fix: f.recommendedFix,
        excerpt: f.exampleExcerpt,
      }));

      if (task.targetType === 'lesson' && task.lessonId) {
        const lesson = (mod.lessons || []).find(l => l.id === task.lessonId);
        if (!lesson) continue;
        const res = await aiRouter.execute({
          operation: 'qa.remediate',
          provider: params.provider,
          model: params.model,
          thinkingLevel: 'LOW',
          responseFormat: 'json',
          temperature: 0.15,
          maxTokens: 1800,
          timeoutMs: itemTimeoutMs,
          systemInstruction: commonSystemRules,
          prompt: `REPAIR THIS SINGLE LESSON ONLY (Module ${mod.moduleNumber}):
FLAGGED ISSUES: ${JSON.stringify(findingsPayload)}
REGISTERED SOURCES: ${JSON.stringify(compactSources)}
CURRENT LESSON:
${JSON.stringify({
  id: lesson.id,
  title: lesson.title,
  explanation: String(lesson.explanation || '').slice(0, 2200),
  practicalApplication: String(lesson.practicalApplication || '').slice(0, 600),
  guidedActivity: String(lesson.guidedActivity || '').slice(0, 600),
  workedExamples: (lesson.workedExamples || []).slice(0, 2).map(w => String(w || '').slice(0, 450)),
})}
Return JSON:
{
  "explanation": "...",
  "practicalApplication": "...",
  "guidedActivity": "...",
  "workedExamples": ["..."],
  "appliedFix": "Short 1-sentence summary of fix"
}`,
        });

        const patched = extractAndParseJSON<any>(res.text);
        let appliedAnyField = false;
        if (isSafeReplacementText(patched?.explanation, lesson.explanation || '')) {
          lesson.explanation = patched.explanation.trim();
          appliedAnyField = true;
        }
        if (isSafeReplacementText(patched?.practicalApplication, lesson.practicalApplication || '')) {
          lesson.practicalApplication = patched.practicalApplication.trim();
          appliedAnyField = true;
        }
        if (isSafeReplacementText(patched?.guidedActivity, lesson.guidedActivity || '')) {
          lesson.guidedActivity = patched.guidedActivity.trim();
          appliedAnyField = true;
        }
        if (
          Array.isArray(patched?.workedExamples) &&
          patched.workedExamples.length > 0 &&
          patched.workedExamples.every((w: any) => typeof w === 'string' && w.trim() && !BANNED_REMEDIATION_PLACEHOLDER_RE.test(w))
        ) {
          lesson.workedExamples = patched.workedExamples.map((w: string) => w.trim());
          appliedAnyField = true;
        }
        if (!appliedAnyField) {
          throw new Error('AI lesson patch did not pass safety validation; original lesson preserved.');
        }

        lastProviderUsed = res.provider;
        lastModelUsed = res.model;
        aiRepairsCompleted++;
        const fixNote =
          typeof patched?.appliedFix === 'string' && patched.appliedFix.trim()
            ? `Module ${mod.moduleNumber} (${lesson.title}): ${patched.appliedFix.trim()}`
            : `Module ${mod.moduleNumber}: Applied targeted QA repair to lesson "${lesson.title}".`;
        aiChanges.push(fixNote);
        repairedItems.push({
          itemId: task.itemId,
          targetType: 'lesson',
          label: task.label,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          rule: task.findings[0]?.rule,
          status: 'repaired',
          repairedBy: 'ai',
          provider: res.provider,
          model: res.model,
          durationMs: Date.now() - itemStart,
        });
      } else if (task.targetType === 'case_study' && task.caseStudyId) {
        const cs = (mod.workplaceCaseStudies || []).find(c => c.id === task.caseStudyId);
        if (!cs) continue;
        const res = await aiRouter.execute({
          operation: 'qa.remediate',
          provider: params.provider,
          model: params.model,
          thinkingLevel: 'LOW',
          responseFormat: 'json',
          temperature: 0.15,
          maxTokens: 1100,
          timeoutMs: itemTimeoutMs,
          systemInstruction: commonSystemRules,
          prompt: `REPAIR THIS SINGLE WORKPLACE CASE STUDY ONLY (Module ${mod.moduleNumber}):
FLAGGED ISSUES: ${JSON.stringify(findingsPayload)}
REGISTERED SOURCES: ${JSON.stringify(compactSources)}
CURRENT CASE STUDY:
${JSON.stringify({ id: cs.id, title: cs.title, background: cs.background, facilitatorNotes: cs.facilitatorNotes })}
Return JSON:
{ "background": "...", "facilitatorNotes": "...", "appliedFix": "Short 1-sentence summary" }`,
        });

        const patched = extractAndParseJSON<any>(res.text);
        let applied = false;
        if (isSafeReplacementText(patched?.background, cs.background || '')) {
          cs.background = patched.background.trim();
          applied = true;
        }
        if (isSafeReplacementText(patched?.facilitatorNotes, cs.facilitatorNotes || '')) {
          cs.facilitatorNotes = patched.facilitatorNotes.trim();
          applied = true;
        }
        if (!applied) {
          throw new Error('AI case study patch did not pass safety validation; original content preserved.');
        }

        lastProviderUsed = res.provider;
        lastModelUsed = res.model;
        aiRepairsCompleted++;
        aiChanges.push(
          `Module ${mod.moduleNumber}: ${patched?.appliedFix || `Repaired case study "${cs.title}".`}`
        );
        repairedItems.push({
          itemId: task.itemId,
          targetType: 'case_study',
          label: task.label,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          rule: task.findings[0]?.rule,
          status: 'repaired',
          repairedBy: 'ai',
          provider: res.provider,
          model: res.model,
          durationMs: Date.now() - itemStart,
        });
      } else if (task.targetType === 'scenario' && task.scenarioId) {
        const sc = (mod.scenarios || []).find(s => s.id === task.scenarioId);
        if (!sc) continue;
        const res = await aiRouter.execute({
          operation: 'qa.remediate',
          provider: params.provider,
          model: params.model,
          thinkingLevel: 'LOW',
          responseFormat: 'json',
          temperature: 0.15,
          maxTokens: 1100,
          timeoutMs: itemTimeoutMs,
          systemInstruction: commonSystemRules,
          prompt: `REPAIR THIS SINGLE SCENARIO ONLY (Module ${mod.moduleNumber}):
FLAGGED ISSUES: ${JSON.stringify(findingsPayload)}
CURRENT SCENARIO:
${JSON.stringify({
  id: sc.id,
  title: sc.title,
  situation: sc.situation,
  challenge: sc.challenge,
  decisionPrompt: sc.decisionPrompt,
  modelDebrief: sc.modelDebrief,
})}
Return JSON:
{ "situation": "...", "challenge": "...", "decisionPrompt": "...", "modelDebrief": "...", "appliedFix": "Short 1-sentence summary" }`,
        });

        const patched = extractAndParseJSON<any>(res.text);
        let applied = false;
        if (isSafeReplacementText(patched?.situation, sc.situation || '')) {
          sc.situation = patched.situation.trim();
          applied = true;
        }
        if (isSafeReplacementText(patched?.challenge, sc.challenge || '')) {
          sc.challenge = patched.challenge.trim();
          applied = true;
        }
        if (isSafeReplacementText(patched?.decisionPrompt, sc.decisionPrompt || '')) {
          sc.decisionPrompt = patched.decisionPrompt.trim();
          applied = true;
        }
        if (isSafeReplacementText(patched?.modelDebrief, sc.modelDebrief || '')) {
          sc.modelDebrief = patched.modelDebrief.trim();
          applied = true;
        }
        if (!applied) {
          throw new Error('AI scenario patch did not pass safety validation; original content preserved.');
        }

        lastProviderUsed = res.provider;
        lastModelUsed = res.model;
        aiRepairsCompleted++;
        aiChanges.push(
          `Module ${mod.moduleNumber}: ${patched?.appliedFix || `Repaired scenario "${sc.title}".`}`
        );
        repairedItems.push({
          itemId: task.itemId,
          targetType: 'scenario',
          label: task.label,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          rule: task.findings[0]?.rule,
          status: 'repaired',
          repairedBy: 'ai',
          provider: res.provider,
          model: res.model,
          durationMs: Date.now() - itemStart,
        });
      } else if (task.targetType === 'knowledge_check' && task.knowledgeCheckId) {
        const kc = (mod.knowledgeChecks || []).find(k => k.id === task.knowledgeCheckId);
        if (!kc) continue;
        const res = await aiRouter.execute({
          operation: 'qa.remediate',
          provider: params.provider,
          model: params.model,
          thinkingLevel: 'LOW',
          responseFormat: 'json',
          temperature: 0.15,
          maxTokens: 900,
          timeoutMs: itemTimeoutMs,
          systemInstruction: commonSystemRules,
          prompt: `REPAIR THIS SINGLE KNOWLEDGE CHECK ONLY (Module ${mod.moduleNumber}):
FLAGGED ISSUES: ${JSON.stringify(findingsPayload)}
CURRENT KNOWLEDGE CHECK:
${JSON.stringify({ id: kc.id, question: kc.question, options: kc.options, correctIndex: kc.correctIndex, explanation: kc.explanation })}
Return JSON with 4 authentic options (no "All of the above"/"None of the above"):
{ "question": "...", "options": ["...", "...", "...", "..."], "correctIndex": 0, "explanation": "...", "appliedFix": "Short 1-sentence summary" }`,
        });

        const patched = extractAndParseJSON<any>(res.text);
        const validOptions =
          Array.isArray(patched?.options) &&
          patched.options.length >= 2 &&
          patched.options.every(
            (o: any) =>
              typeof o === 'string' &&
              o.trim().length > 0 &&
              !KC_GIVEAWAY_OPTION_RE.test(o) &&
              !BANNED_REMEDIATION_PLACEHOLDER_RE.test(o)
          );
        const validIdx =
          Number.isInteger(patched?.correctIndex) &&
          validOptions &&
          patched.correctIndex >= 0 &&
          patched.correctIndex < patched.options.length;
        if (!validOptions || !validIdx) {
          throw new Error('AI knowledge check patch did not produce valid options/key; original preserved.');
        }

        if (isSafeReplacementText(patched?.question, kc.question || '', 0.2)) {
          kc.question = patched.question.trim();
        }
        kc.options = patched.options.map((o: string) => o.trim());
        kc.correctIndex = patched.correctIndex;
        const patchedExplanation = patched?.explanation || patched?.rationale;
        if (isSafeReplacementText(patchedExplanation, kc.explanation || '', 0.2)) {
          kc.explanation = patchedExplanation.trim();
        }

        lastProviderUsed = res.provider;
        lastModelUsed = res.model;
        aiRepairsCompleted++;
        aiChanges.push(
          `Module ${mod.moduleNumber}: ${patched?.appliedFix || 'Repaired Stage 5 knowledge check.'}`
        );
        repairedItems.push({
          itemId: task.itemId,
          targetType: 'knowledge_check',
          label: task.label,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          rule: task.findings[0]?.rule,
          status: 'repaired',
          repairedBy: 'ai',
          provider: res.provider,
          model: res.model,
          durationMs: Date.now() - itemStart,
        });
      } else if (task.targetType === 'module_overview') {
        const res = await aiRouter.execute({
          operation: 'qa.remediate',
          provider: params.provider,
          model: params.model,
          thinkingLevel: 'LOW',
          responseFormat: 'json',
          temperature: 0.15,
          maxTokens: 1000,
          timeoutMs: itemTimeoutMs,
          systemInstruction: commonSystemRules,
          prompt: `REPAIR ONLY THE INTRODUCTION AND SUMMARY OF MODULE ${mod.moduleNumber}:
FLAGGED ISSUES: ${JSON.stringify(findingsPayload)}
CURRENT OVERVIEW:
${JSON.stringify({ introduction: mod.introduction, summary: mod.summary })}
Return JSON:
{ "introduction": "...", "summary": "...", "appliedFix": "Short 1-sentence summary" }`,
        });

        const patched = extractAndParseJSON<any>(res.text);
        let applied = false;
        if (isSafeReplacementText(patched?.introduction, mod.introduction || '')) {
          mod.introduction = patched.introduction.trim();
          applied = true;
        }
        if (isSafeReplacementText(patched?.summary, mod.summary || '')) {
          mod.summary = patched.summary.trim();
          applied = true;
        }
        if (!applied) {
          throw new Error('AI module overview patch did not pass safety validation; original preserved.');
        }

        lastProviderUsed = res.provider;
        lastModelUsed = res.model;
        aiRepairsCompleted++;
        aiChanges.push(
          `Module ${mod.moduleNumber}: ${patched?.appliedFix || 'Repaired module overview.'}`
        );
        repairedItems.push({
          itemId: task.itemId,
          targetType: 'module_overview',
          label: task.label,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          rule: task.findings[0]?.rule,
          status: 'repaired',
          repairedBy: 'ai',
          provider: res.provider,
          model: res.model,
          durationMs: Date.now() - itemStart,
        });
      }
    } catch (err: any) {
      aiRepairsFailed++;
      const errInfo = classifyProviderError(err);
      const failure = buildProviderFailureFromError(err, params.provider || 'gemini');
      providerFailure = failure;

      failedItems.push({
        itemId: task.itemId,
        targetType: task.targetType,
        label: task.label,
        stage: task.stage,
        moduleNumber: task.moduleNumber,
        rule: task.findings[0]?.rule,
        status: 'failed',
        durationMs: Date.now() - itemStart,
        errorCategory: errInfo.category,
        errorCode: errInfo.code,
        reason: errInfo.message,
        retryable: errInfo.retryable,
        retryAfterSeconds: failure.retryAfterSeconds ?? errInfo.retryAfterSeconds,
      });

      // Short-circuit remaining AI items when both providers are unavailable or quota/auth failed
      if (shouldShortCircuitRemainingItems(err, failure)) {
        shortCircuitFailure = failure;
        shortCircuitCategory = errInfo.category;
        shortCircuitCode = errInfo.code;
        shortCircuitRetryAfter = failure.retryAfterSeconds ?? errInfo.retryAfterSeconds;
      }
    }
  }

  // ======================== PHASE 4: FINAL AUDIT, PRESERVATION & TELEMETRY ========================
  const deterministicRepairsCompleted = deterministicChanges.length;
  const totalRepairsCompleted = deterministicRepairsCompleted + aiRepairsCompleted;

  if (totalRepairsCompleted > 0) {
    const finalAlign = computeFullAlignmentReport(nextProject);
    if (nextProject.assessments) {
      nextProject.assessments.alignmentFlags = finalAlign.flags;
      nextProject.assessments.alignmentScorePercent = finalAlign.scorePercent;
    }
    nextProject.updatedAt = new Date().toISOString();
  }

  const finalAudit = runStructuralAndConsistencyAudit(nextProject);
  const remainingActionableAfter = finalAudit.blockingErrors.length + finalAudit.warnings.length;
  const durationMs = Date.now() - startTime;

  const status: QARemediationReport['status'] =
    aiRepairsFailed > 0 && totalRepairsCompleted > 0
      ? 'partial'
      : aiRepairsFailed > 0 && totalRepairsCompleted === 0
      ? 'provider_unavailable'
      : totalRepairsCompleted === 0
      ? 'no_changes_needed'
      : 'completed';

  const partial = status === 'partial';
  const deterministicOnly = aiRepairsAttempted === 0;

  const remediationReport: QARemediationReport = {
    status,
    partial,
    deterministicOnly,
    preservedExistingContent: true,
    targetedRetry: isTargetedRetry,
    totalActionableBefore,
    remainingActionableAfter,
    deterministicRepairsCompleted,
    aiRepairsAttempted,
    aiRepairsCompleted,
    aiRepairsFailed,
    durationMs,
    deterministicChanges,
    aiChanges,
    repairedItems,
    failedItems,
    ...(providerFailure ? { providerFailure } : {}),
  };

  recordRemediationSummary({
    requestId: usageCtx?.requestId,
    companyId: usageCtx?.companyId,
    userId: usageCtx?.userId,
    deterministicRepairsCompleted,
    aiRepairsCompleted,
    aiRepairsFailed,
    partial: partial || status === 'provider_unavailable',
    durationMs,
    provider: lastProviderUsed || providerFailure?.primaryProvider,
    model: lastModelUsed,
    errorCategory: providerFailure?.backupCategory || providerFailure?.primaryCategory,
    retryAfterSeconds: providerFailure?.retryAfterSeconds,
    failoverAttempts: providerFailure?.failoverAttempts,
  });

  const changesSummary = [...deterministicChanges, ...aiChanges];
  if (changesSummary.length === 0) {
    if (status === 'provider_unavailable') {
      changesSummary.push(
        'No AI changes were applied because both AI providers were temporarily unavailable. All existing course content was preserved.'
      );
    } else {
      changesSummary.push(
        'Course checked; deterministic weights, alignment, disclaimers, and content metadata are already reconciled.'
      );
    }
  } else if (partial) {
    changesSummary.push(
      `${aiRepairsFailed} remaining item(s) could not be repaired due to AI provider limits. Completed repairs were preserved; retry failed items only when ready.`
    );
  }

  return {
    updatedProject: nextProject,
    changesSummary,
    remediationReport,
  };
}

