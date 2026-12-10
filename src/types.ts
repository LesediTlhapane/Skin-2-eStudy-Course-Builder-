export type AIProvider = 'groq' | 'gemini' | 'openai';

export interface AIModelMeta {
  id: string;
  provider: AIProvider;
  displayName: string;
  description: string;
  contextWindow: number;
  enabledForCourseGeneration: boolean;
  enabledForCopilot: boolean;
  isDefault?: boolean;
  recommendedBadge?: string;
}

export type CourseLifecycleStatus =
  | 'draft'
  | 'in_development'
  | 'awaiting_review'
  | 'revision_required'
  | 'completed';

export type CourseCreationMode = 'copilot' | 'brief' | 'source' | 'improve' | 'filled_template';

export type WorkflowStage = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type FieldStatus =
  | 'confirmed'
  | 'to_be_confirmed'
  | 'requires_sme_validation'
  | 'not_applicable';

export type SourceVerificationStatus =
  | 'VERIFIED'
  | 'NEEDS REVIEW'
  | 'UNSUPPORTED';

export interface ApprovalRecord {
  approved: boolean;
  approvedAt?: string;
  approvedBy?: string;
  notes?: string;
}

/* ---------------- TEMPLATE SYSTEM ---------------- */

export interface TemplateField {
  id: string;
  key: string;
  label: string;
  placeholder: string;
  fieldType: 'text' | 'textarea' | 'select' | 'list' | 'boolean';
  required: boolean;
  defaultValue?: string;
  helpText?: string;
  options?: string[];
}

export interface TemplateSection {
  id: string;
  title: string;
  description: string;
  required: boolean;
  order: number;
  fields: TemplateField[];
}

export interface CourseTemplate {
  id: string;
  name: string;
  category: string;
  description: string;
  version: string;
  isSystemReference?: boolean;
  defaultAiMode: 'none' | 'optional' | 'core';
  qualityRules: string[];
  sections: TemplateSection[];
  companyId?: string | null;
  visibility?: 'system' | 'company';
  localSourceId?: string;
  createdAt: string;
  updatedAt: string;
}

/* ---------------- SOURCE MANAGEMENT ---------------- */

export interface SourceDocument {
  id: string;
  title: string;
  authorOrOrganisation: string;
  publicationDate: string;
  version: string;
  referenceOrUrl: string;
  fileName?: string;
  mimeType?: string;
  extractedText: string;
  relevantSections: string[];
  verificationStatus: SourceVerificationStatus;
  verifiedBy?: string;
  verifiedAt?: string;
  verificationNotes?: string;
  summary?: string;
  keyTopics?: string[];
  storagePath?: string;
  fileSizeBytes?: number;
  cloudDocumentId?: string;
  addedAt: string;
}

export interface SourceConflict {
  id: string;
  topic: string;
  sourceAId: string;
  sourceATitle: string;
  claimA: string;
  sourceBId: string;
  sourceBTitle: string;
  claimB: string;
  resolutionStatus: 'unresolved' | 'resolved';
  resolutionDecision?: string;
}

/* ---------------- STAGE 1: COURSE BRIEF ---------------- */

export interface SAComplianceProfile {
  enabled: boolean;
  nqfLevel: string;
  saqaRelevant: boolean;
  saqaNotes: string;
  qctoRelevant: boolean;
  qctoModulePattern: boolean;
  setaName: string;
  professionalBodyCpd: string;
  popiaRelevant: boolean;
  industryLegislation: string;
  technicalStandards: string;
  accreditationDisclaimerAccepted: boolean;
}

export interface BriefAnalysisResult {
  analysedAt: string;
  summary: string;
  missingInformation: Array<{
    field: string;
    recommendedStatus: FieldStatus;
    reason: string;
  }>;
  contradictions: string[];
  recommendedClarifications: string[];
  extractedTopics: string[];
}

export interface CourseBrief {
  title: string;
  code: string;
  industryDomain: string;
  purpose: string;
  workplaceProblem: string;
  targetAudience: string;
  targetJobRoles: string;
  experienceLevel: 'Entry / Foundational' | 'Intermediate' | 'Advanced' | 'Executive / Specialist' | string;
  prerequisites: string;
  estimatedDuration: string;
  language: string;
  learningRequirements: string;
  subjectTopicsInput: string;
  aiIntegrationMode: 'none' | 'optional' | 'core';
  aiIntegrationRequirements: string;
  compliancePackId?: string;
  saCompliance: SAComplianceProfile;
  templateFieldValues: Record<string, string>;
  fieldStatuses: Record<string, FieldStatus>;
  fieldStatusNotes?: Record<string, string>;
  metadataLocked: boolean;
  analysis?: BriefAnalysisResult;
  approval: ApprovalRecord;
}

/* ---------------- STAGE 2: CURRICULUM ARCHITECTURE ---------------- */

export interface CurriculumTopic {
  id: string;
  title: string;
  subtopics: string[];
}

export interface CurriculumLessonPlan {
  id: string;
  title: string;
  durationMinutes: number;
  purpose: string;
  keyTerms: string[];
  outcomeIds?: string[];
  sourceSpecContext?: string;
  needsAuthoring?: boolean;
  needsAuthoringReason?: string;
}

export interface CurriculumModulePlan {
  id: string;
  order: number;
  title: string;
  qctoModuleType?: 'Knowledge Module' | 'Practical Skill Module' | 'Work Experience Module' | 'Standard Module';
  purpose: string;
  objectives: string[];
  competencies: string[];
  topics: CurriculumTopic[];
  lessons: CurriculumLessonPlan[];
}

export type CoverageStatus =
  | 'mapped'
  | 'omitted'
  | 'generalised'
  | 'clarification_needed'
  | 'recommended';

export interface CoverageCheckItem {
  id: string;
  originalTopic: string;
  status: CoverageStatus;
  mappedModuleId?: string;
  mappedLocation: string;
  notes: string;
}

export interface CurriculumConflict {
  id: string;
  description: string;
  resolved: boolean;
  decision?: string;
}

export interface CurriculumArchitecture {
  rationale: string;
  modules: CurriculumModulePlan[];
  coverageChecks: CoverageCheckItem[];
  conflicts: CurriculumConflict[];
  approval: ApprovalRecord;
}

/* ---------------- STAGE 3: LEARNING OUTCOMES ---------------- */

export type BloomLevel =
  | 'Remember'
  | 'Understand'
  | 'Apply'
  | 'Analyze'
  | 'Evaluate'
  | 'Create';

export interface LearningOutcome {
  id: string;
  scope: 'course' | 'module';
  moduleId?: string;
  code: string;
  actionVerb: string;
  bloomLevel: BloomLevel;
  statement: string;
  workplacePerformance: string;
  nqfAlignmentNote?: string;
  vagueWarning?: string;
}

export interface LearningOutcomesPlan {
  courseOutcomes: LearningOutcome[];
  moduleOutcomes: LearningOutcome[];
  durationRealismNote: string;
  nqfSummaryNote: string;
  approval: ApprovalRecord;
}

/* ---------------- STAGE 4: ASSESSMENT DESIGN ---------------- */

export type AssessmentItemType =
  | 'mcq'
  | 'multi_response'
  | 'matching'
  | 'sequencing'
  | 'short_answer'
  | 'case_study'
  | 'branching_scenario'
  | 'problem_solving'
  | 'practical_task'
  | 'competency_demo'
  | 'reflection';

export interface AssessmentRubricCriterion {
  criterion: string;
  weightPercent: number;
  competentStandard: string;
  notYetCompetentIndicator: string;
}

export type SeverityTier = 'critical' | 'warning' | 'advisory';

export type RepairStrategy = 'deterministic' | 'ai_item_repair' | 'human_review' | 'none';

export interface AssessmentItem {
  id: string;
  moduleId?: string;
  title: string;
  type: AssessmentItemType;
  assessmentDomain: 'knowledge' | 'practical';
  classification: 'formative' | 'summative';
  outcomeIds: string[];
  weightingPercent: number;
  durationMinutes?: number;
  objective: string;
  instructions: string;
  promptOrQuestion: string;
  options?: string[];
  correctIndices?: number[];
  matchingPairs?: Array<{ prompt: string; match: string }>;
  sequenceSteps?: string[];
  modelAnswer: string;
  explanation: string;
  feedbackCorrect: string;
  feedbackIncorrect: string;
  markingGuide: string;
  rubric: AssessmentRubricCriterion[];
  approvalStatus?: 'pending' | 'approved';
  needsAiRepair?: boolean;
  repairReason?: string;
}

export interface AlignmentFlag {
  id: string;
  severity: 'critical' | 'warning';
  tier?: SeverityTier;
  repairStrategy?: RepairStrategy;
  category:
    | 'untaught_outcome'
    | 'orphan_lesson'
    | 'unassessed_outcome'
    | 'uncovered_assessment'
    | 'recall_when_practical_expected'
    | 'missing_evidence'
    | 'ambiguous_item'
    | 'weak_distractors'
    | 'duplicate_question'
    | 'answer_key_mismatch'
    | 'insufficient_competence_evidence'
    | 'boilerplate_mapping'
    | 'unverified_import_mapping';
  message: string;
  targetId: string;
}

export interface AlignmentMatrixRow {
  outcomeId: string;
  outcomeCode: string;
  outcomeStatement: string;
  bloomLevel: BloomLevel;
  learningActivities: Array<{ id: string; title: string; source: 'planned' | 'generated' }>;
  assessmentEvidence: Array<{
    id: string;
    title: string;
    type: AssessmentItemType;
    domain: 'knowledge' | 'practical';
  }>;
  status: 'aligned' | 'warning' | 'critical';
  gapReason?: string;
}

export interface AlignmentReport {
  scorePercent: number;
  explanation: string;
  disclaimer: string;
  rows: AlignmentMatrixRow[];
  flags: AlignmentFlag[];
  unmappedLessonIds: string[];
}

export interface AssessmentPlan {
  strategySummary: string;
  passRequirementPercent: number;
  knowledgeWeightPercent: number;
  practicalWeightPercent: number;
  thresholdsConfirmed?: boolean;
  upstreamOutcomesSignature?: string;
  items: AssessmentItem[];
  alignmentFlags: AlignmentFlag[];
  alignmentScorePercent?: number;
  approval: ApprovalRecord;
}

/* ---------------- STAGE 5: LEARNING CONTENT ---------------- */

export interface ContentClaimReference {
  id: string;
  claim: string;
  sourceId?: string;
  sourceTitle?: string;
  status: SourceVerificationStatus;
}

export interface GeneratedLessonContent {
  id: string;
  lessonPlanId?: string;
  outcomeIds?: string[];
  title: string;
  durationMinutes: number;
  explanation: string;
  keyTerminology: Array<{ term: string; definition: string; needsAuthoring?: boolean }>;
  workedExamples: string[];
  practicalApplication: string;
  guidedActivity: string;
  sourceClaims: ContentClaimReference[];
  editStatus: 'ai_draft' | 'human_edited' | 'approved';
  sourceSpecContext?: string;
  needsAuthoring?: boolean;
  needsAuthoringReason?: string;
}

export interface GeneratedScenarioContent {
  id: string;
  title: string;
  contextType: 'Workplace' | 'Branching / Decision' | 'AI Application';
  role?: string;
  objective?: string;
  constraints?: string;
  situation: string;
  challenge: string;
  decisionPrompt: string;
  decisionOptions?: string[];
  recommendedAction?: string;
  commonMistakes?: string[];
  modelDebrief: string;
  keyTakeaway: string;
  needsAuthoring?: boolean;
  needsAuthoringReason?: string;
}

export interface GeneratedCaseStudyContent {
  id: string;
  title: string;
  background: string;
  stakeholders?: string[];
  dataPoints?: string[];
  analysisQuestions: string[];
  facilitatorNotes: string;
  needsAuthoring?: boolean;
  needsAuthoringReason?: string;
}

export interface TemplateImportExpansionStub {
  targetType: 'lesson' | 'scenario' | 'case_study' | 'key_term';
  moduleId: string;
  moduleOrder: number;
  targetId: string;
  title: string;
  reason: string;
  templateFieldContext: string;
}

export interface ModuleKnowledgeCheckItem {
  id: string;
  question: string;
  options: string[];
  correctIndex: number;
  explanation: string;
  outcomeCode: string;
}

export interface GeneratedModuleContent {
  id: string;
  moduleId: string;
  moduleNumber: number;
  title: string;
  introduction: string;
  learningObjectives: string[];
  lessons: GeneratedLessonContent[];
  workplaceCaseStudies: GeneratedCaseStudyContent[];
  scenarios: GeneratedScenarioContent[];
  knowledgeChecks: ModuleKnowledgeCheckItem[];
  summary: string;
  furtherLearningResources: string[];
  editStatus: 'ai_draft' | 'human_edited' | 'approved';
  lastGeneratedAt?: string;
}

export interface CourseIntroduction {
  whyThisMatters: string;
  intendedLearners: string;
  prerequisitesSummary: string;
  outcomesOverview: string;
  structureRoadmap: string;
  assessmentOverview: string;
  editStatus?: 'ai_draft' | 'human_edited';
}

export interface LearningContentPlan {
  courseIntroduction?: CourseIntroduction;
  upstreamCurriculumSignature?: string;
  upstreamOutcomesSignature?: string;
  modules: GeneratedModuleContent[];
  generationHistory: Array<{
    id: string;
    timestamp: string;
    target: string;
    provider: AIProvider;
    model: string;
    status: 'success' | 'partial' | 'failed';
    notes: string;
  }>;
  approval: ApprovalRecord;
}

/* ---------------- STAGE 6: QUALITY ASSURANCE ---------------- */

export type QADimensionId =
  | 'curriculum_coverage'
  | 'learning_outcomes'
  | 'instructional_alignment'
  | 'assessment_quality'
  | 'factual_accuracy'
  | 'regulatory_accuracy'
  | 'source_credibility'
  | 'technical_accuracy'
  | 'audience_suitability'
  | 'learning_experience'
  | 'accessibility'
  | 'presentation_quality'
  // Legacy 7-dimension IDs retained for backward compatibility with stored reports
  | 'outcomes_alignment'
  | 'content_accuracy_sources'
  | 'compliance_accessibility'
  | 'presentation_usability';

export type QAPrioritySeverity = 'critical' | 'high' | 'medium' | 'low';

export type QAVerificationOrigin =
  | 'automated'
  | 'external_verified'
  | 'unverified'
  | 'expert_review_required';

export interface QADimensionWeight {
  id: QADimensionId;
  label: string;
  weight: number;
}

export interface QADimensionResult {
  id: QADimensionId;
  label: string;
  weight: number;
  score: number;
  findings: string[];
  supportingEvidence: string[];
  weaknesses: string[];
  affectedSections: string[];
  recommendedCorrections: string[];
}

export type QAVerdict =
  | 'PASS'
  | 'PASS WITH RECOMMENDATIONS'
  | 'REVISION REQUIRED'
  | 'FAIL';

export interface QACriticalFailure {
  id: string;
  rule: string;
  description: string;
  affectedSection: string;
  recommendedFix: string;
  prioritySeverity?: QAPrioritySeverity;
  verificationOrigin?: QAVerificationOrigin;
  exampleExcerpt?: string;
}

export interface DeterministicCheckItem {
  id: string;
  label: string;
  status: 'pass' | 'warning' | 'fail';
  details: string;
  affectedSections: string[];
}

export interface AccessibilityAuditSummary {
  scorePercent: number;
  averageSentenceWords: number;
  readabilityBand: string;
  limitationsNote?: string;
  checks: DeterministicCheckItem[];
}

export interface TechnicalValidationSummary {
  verifiedClaimsCount: number;
  needsReviewClaimsCount: number;
  unsupportedClaimsCount: number;
  unverifiedBriefFieldsCount: number;
  technicalIndicatorsDetected: string[];
  checks: DeterministicCheckItem[];
}

export interface DurationValidationSummary {
  declaredDurationText: string;
  declaredMinutes: number | null;
  plannedLessonMinutes: number;
  generatedLessonMinutes: number;
  assessmentMinutes: number;
  totalReconciledMinutes: number;
  varianceMinutes: number | null;
  variancePercent?: number | null;
  status: 'aligned' | 'warning' | 'fail' | 'unspecified';
  summary: string;
}

export interface AssessmentValidationSummary {
  totalItems: number;
  declaredKnowledgeWeight: number;
  declaredPracticalWeight: number;
  actualKnowledgeWeight: number;
  actualPracticalWeight: number;
  totalItemWeight: number;
  passRequirementPercent: number;
  status: 'aligned' | 'fail';
  issues: string[];
}

export interface SourceVerificationSummary {
  totalSources: number;
  verifiedSources: number;
  pendingSources: number;
  unsupportedClaims: number;
  unverifiedStatClaims: number;
  externalVerificationNote: string;
}

export interface RoleSignOffRecord {
  signedOff: boolean;
  reviewerName: string;
  reviewerUserId?: string;
  governanceRole?: GovernanceRole;
  companyId?: string;
  courseId?: string;
  status?: 'pending' | 'approved' | 'rejected';
  signedOffAt?: string;
  notes?: string;
}

export interface CourseGovernanceApprovalRecord {
  id: string;
  companyId: string;
  courseId: string;
  governanceRole: GovernanceRole;
  reviewerUserId: string;
  reviewerName: string;
  status: 'pending' | 'approved' | 'rejected';
  approvedAt: string;
  revokedAt?: string;
  notes?: string;
  active: boolean;
}

export interface QAIssueItem {
  id: string;
  severity: 'blocking' | 'warning' | 'info';
  tier?: SeverityTier;
  repairStrategy?: RepairStrategy;
  prioritySeverity?: QAPrioritySeverity;
  verificationOrigin?: QAVerificationOrigin;
  rule: string;
  description: string;
  stage: WorkflowStage;
  affectedSection: string;
  moduleNumber?: number;
  lessonId?: string;
  field?: string;
  exampleExcerpt?: string;
  recommendedFix: string;
}

export interface QAEvaluationReport {
  id: string;
  evaluatedAt: string;
  evaluatedDataSignature?: string;
  weights: QADimensionWeight[];
  dimensions: QADimensionResult[];
  weightedScore: number;
  criticalFailures: QACriticalFailure[];
  blockingErrors?: QAIssueItem[];
  warnings?: QAIssueItem[];
  informationalFeedback?: QAIssueItem[];
  verdict: QAVerdict;
  verdictExplanation: string;
  accessibilityAudit?: AccessibilityAuditSummary;
  technicalValidation?: TechnicalValidationSummary;
  durationValidation?: DurationValidationSummary;
  assessmentValidation?: AssessmentValidationSummary;
  sourceVerificationSummary?: SourceVerificationSummary;
  verificationSummary?: {
    automatedCount: number;
    externalVerifiedCount: number;
    unverifiedCount: number;
    expertReviewRequiredCount: number;
    externalVerificationNote: string;
  };
  humanReviewRequirements?: string[];
  evaluationMetadata?: {
    provider: AIProvider;
    model: string;
    failoverUsed?: boolean;
    evaluationMode?: 'single_pass' | 'batched_2x6';
  };
  humanSignOff: {
    signedOff: boolean;
    reviewerName: string;
    signedOffAt?: string;
    notes?: string;
    roles?: {
      sme: RoleSignOffRecord;
      instructionalDesigner: RoleSignOffRecord;
      complianceAuthorizer: RoleSignOffRecord;
    };
  };
}

export interface PartialQAEvaluationResult {
  isPartialDeterministicOnly: true;
  aiEvaluationCompleted: false;
  statusLabel: string;
  evaluatedAt: string;
  evaluatedDataSignature: string;
  failureCode: string;
  failureMessage: string;
  retryable: boolean;
  retryAfterSeconds?: number;
  preservedExistingQA: boolean;
  blockingErrors: QAIssueItem[];
  warnings: QAIssueItem[];
  informationalFeedback: QAIssueItem[];
  criticalFailures: QACriticalFailure[];
  alignmentScorePercent: number;
  alignmentFlagsCount: number;
  accessibilityAudit: AccessibilityAuditSummary;
  technicalValidation: TechnicalValidationSummary;
  durationValidation: DurationValidationSummary;
  assessmentValidation: AssessmentValidationSummary;
  sourceVerificationSummary: SourceVerificationSummary;
}

/* ---------------- ONE-CLICK COURSE QUALITY OPTIMISATION TO 100% ---------------- */

export type QualityIssuePriority =
  | 'critical'
  | 'high'
  | 'medium'
  | 'minor'
  | 'human_verification';

export type OptimizationPublicationReadiness =
  | 'PUBLICATION_READY_100'
  | 'AWAITING_HUMAN_VERIFICATION'
  | 'IMPROVED_REQUIRES_REVIEW'
  | 'BLOCKED_CRITICAL_ISSUES';

export type OptimizationPhase =
  | 'analysing'
  | 'identifying_weaknesses'
  | 'repairing_content'
  | 'correcting_assessments'
  | 'verifying_sources'
  | 'checking_alignment'
  | 'running_final_qa'
  | 'completed'
  | 'cancelled'
  | 'stopped_provider_limit';

export type OptimizationTargetType =
  | 'learning_outcome'
  | 'curriculum_structure'
  | 'assessment_plan'
  | 'assessment_item'
  | 'course_introduction'
  | 'lesson'
  | 'case_study'
  | 'scenario'
  | 'knowledge_check'
  | 'module_overview'
  | 'source_verification'
  | 'governance_compliance'
  | 'accessibility_presentation';

export interface OptimizationPlanItem {
  id: string;
  dimensionId: QADimensionId;
  priority: QualityIssuePriority;
  stage: WorkflowStage;
  targetType: OptimizationTargetType;
  targetItemId?: string;
  label: string;
  rule: string;
  description: string;
  recommendedFix: string;
  requiresHumanVerification: boolean;
  status:
    | 'pending'
    | 'repaired'
    | 'failed'
    | 'human_verification_required'
    | 'skipped';
  repairedBy?: 'deterministic' | 'ai';
  verificationPassed?: boolean;
  failureReason?: string;
  retryable?: boolean;
  retryAfterSeconds?: number;
}

export interface OptimizationChangeRecord {
  id: string;
  cycle: number;
  stage: WorkflowStage;
  dimensionId: QADimensionId;
  targetLabel: string;
  repairedBy: 'deterministic' | 'ai';
  summary: string;
  beforeSummary?: string;
  afterSummary?: string;
}

export interface OptimizationCycleSummary {
  cycle: number;
  scoreBefore: number;
  scoreAfter: number;
  scoreDelta: number;
  issuesIdentified: number;
  issuesRepaired: number;
  issuesFailed: number;
  humanVerificationCount: number;
  regressedDimensions: QADimensionId[];
  durationMs: number;
  providersUsed: AIProvider[];
  stoppedReason?: string;
}

export type OptimizationStoppedReason =
  | 'target_100_reached'
  | 'awaiting_human_verification'
  | 'max_cycles_reached'
  | 'no_further_automated_progress'
  | 'provider_unavailable'
  | 'cancelled'
  | 'cycle_completed_continue';

export interface CourseQualityOptimizationReport {
  originalScore: number;
  currentScore: number;
  improvementPoints: number;
  cyclesCompleted: number;
  maxCycles: number;
  issuesIdentified: number;
  issuesCorrected: number;
  issuesRemaining: number;
  humanVerificationRequired: number;
  publicationReadiness: OptimizationPublicationReadiness;
  publicationReadinessLabel: string;
  automatedQualityScore: number;
  outstandingEvidenceRequirements: string[];
  externalApprovalRequirements: string[];
  dimensionScoresBefore: Record<string, number>;
  dimensionScoresAfter: Record<string, number>;
  planItems: OptimizationPlanItem[];
  changeLog: OptimizationChangeRecord[];
  cycleHistory: OptimizationCycleSummary[];
  failedItems: RemediationItemResult[];
  providersUsed: AIProvider[];
  providerFailures: RemediationProviderFailure[];
  stoppedReason: OptimizationStoppedReason;
  shouldContinue: boolean;
  preservedExistingContent: true;
  preservedApprovedContent: true;
  completedPhases: OptimizationPhase[];
}

/* ---------------- IMPROVE EXISTING COURSE MODE ---------------- */

export interface ImproveDiagnosisItem {
  id: string;
  area: string;
  severity: 'high' | 'medium' | 'low';
  weakness: string;
  recommendation: string;
  preserveExistingNote: string;
  decision: 'pending' | 'accepted' | 'rejected';
}

export interface ImproveCourseDiagnosis {
  analysedAt: string;
  originalSummary: string;
  preservedElements: string[];
  recommendations: ImproveDiagnosisItem[];
}

/* ---------------- VERSION HISTORY & COPILOT ---------------- */

export interface CourseVersionSnapshot {
  id: string;
  versionNumber: number;
  createdAt: string;
  stage: WorkflowStage;
  trigger: 'auto_save' | 'stage_approval' | 'ai_generation' | 'manual_snapshot' | 'restore';
  summary: string;
  data: Omit<CourseProject, 'versions'>;
}

export interface CopilotProposedChange {
  id: string;
  targetType:
    | 'outcome'
    | 'lesson'
    | 'scenario'
    | 'case_study'
    | 'knowledge_check'
    | 'module_content'
    | 'assessment_item'
    | 'curriculum_module'
    | 'brief_note';
  executionMode?: 'direct' | 'confirm';
  targetId?: string;
  moduleId?: string;
  moduleNumber?: number;
  stageHint?: WorkflowStage;
  title: string;
  rationale: string;
  beforePreview?: string;
  afterPreview: string;
  patchPayload: Record<string, any>;
  status: 'pending' | 'accepted' | 'rejected';
}

export interface SelectedTextContext {
  text: string;
  stage: WorkflowStage;
  sectionLabel: string;
  action?: 'rewrite' | 'simplify' | 'expand' | 'fix_clarity' | 'change_tone' | 'explain' | 'custom';
  moduleNumber?: number;
  moduleId?: string;
  targetType?: CopilotProposedChange['targetType'];
  targetId?: string;
  field?: string;
}

export interface CopilotMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  proposedChanges?: CopilotProposedChange[];
}

/* ---------------- ROOT COURSE PROJECT ---------------- */

export interface CourseProject {
  id: string;
  companyId?: string;
  createdBy?: string;
  localSourceId?: string;
  templateId: string;
  templateName: string;
  creationMode: CourseCreationMode;
  lifecycleStatus: CourseLifecycleStatus;
  currentStage: WorkflowStage;
  createdAt: string;
  updatedAt: string;
  sources: SourceDocument[];
  sourceConflicts: SourceConflict[];
  improveDiagnosis?: ImproveCourseDiagnosis;
  brief: CourseBrief;
  curriculum: CurriculumArchitecture;
  outcomes: LearningOutcomesPlan;
  assessments: AssessmentPlan;
  content: LearningContentPlan;
  qaHistory: QAEvaluationReport[];
  latestQA?: QAEvaluationReport;
  versions: CourseVersionSnapshot[];
}

/* ---------------- MULTI-TENANT SAAS WORKSPACE TYPES ---------------- */

export type CompanyRole = 'company_admin' | 'author' | 'reviewer' | 'viewer';

export type GovernanceRole = 'sme' | 'instructional_designer' | 'compliance_authorizer';

export type GovernanceUiRoleKey = 'sme' | 'instructionalDesigner' | 'complianceAuthorizer';

export type MembershipStatus = 'active' | 'invited' | 'suspended';

export interface CompanyWorkspace {
  id: string;
  companyName: string;
  companySlug: string;
  logoUrl?: string | null;
  primaryColour: string;
  secondaryColour: string;
  subscriptionStatus: 'trialing' | 'active' | 'past_due' | 'suspended' | 'cancelled' | string;
  createdAt: string;
  updatedAt: string;
}

export interface UserProfile {
  id: string;
  fullName: string;
  email: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CompanyMembership {
  id: string;
  companyId: string;
  userId: string;
  role: CompanyRole;
  governanceRoles?: GovernanceRole[];
  membershipStatus: MembershipStatus;
  createdAt: string;
  company?: CompanyWorkspace;
  profile?: UserProfile;
}

export interface AiUsageRecord {
  id: string;
  companyId: string;
  userId?: string | null;
  provider: string;
  model: string;
  operation: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCost: number;
  createdAt: string;
}

export interface AiUsageSummary {
  totalCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalEstimatedCost: number;
  recentRecords: AiUsageRecord[];
}

export interface ReadinessPillarScore {
  id: string;
  label: string;
  weight: number;
  score: number;
  status: 'pass' | 'warning' | 'blocked';
  blockersCount: number;
  warningsCount: number;
  advisoriesCount: number;
  summary: string;
}

export interface CourseReadinessSummary {
  dataSignature: string;
  overallPercent: number;
  progressionReady: boolean;
  publicationReady100: boolean;
  blockers: QAIssueItem[];
  warnings: QAIssueItem[];
  advisories: QAIssueItem[];
  pillars: ReadinessPillarScore[];
  explanation: string;
}

export interface ModuleValidationReport {
  moduleId: string;
  moduleNumber: number;
  signature: string;
  cachedAt: string;
  fromCache?: boolean;
  structuralComplete: boolean;
  qualityPass: boolean;
  blockers: QAIssueItem[];
  warnings: QAIssueItem[];
  advisories: QAIssueItem[];
  issues: QAIssueItem[];
}

export type AiTaskComplexity = 'routine' | 'targeted' | 'complex';

export interface ObservedRateLimitSnapshot {
  model: string;
  keyLabel?: string;
  limitTokensPerDay?: number | null;
  remainingTokensPerDay?: number | null;
  limitTokensPerMinute?: number | null;
  remainingTokensPerMinute?: number | null;
  limitRequestsPerDay?: number | null;
  remainingRequestsPerDay?: number | null;
  limitRequestsPerMinute?: number | null;
  remainingRequestsPerMinute?: number | null;
  resetTokens?: string | null;
  resetRequests?: string | null;
  observedAt: string;
}

export interface ProviderUsageBucket {
  requests: number;
  failures: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  retries: number;
  rateLimits429: number;
  failoversIn: number;
  failoversOut: number;
  estimatedCostUsd: number;
}

export type AiProviderHealthState =
  | 'AVAILABLE'
  | 'RATE_LIMITED'
  | 'DAILY_QUOTA_EXHAUSTED'
  | 'BILLING_LIMIT_REACHED'
  | 'AUTHENTICATION_FAILED'
  | 'MODEL_UNAVAILABLE'
  | 'TEMPORARILY_UNAVAILABLE'
  | 'CONFIGURATION_ERROR';

export type AiProviderQuotaStatus = 'AVAILABLE' | 'EXHAUSTED' | 'UNKNOWN';

export interface ModelHealthSnapshot {
  model: string;
  healthState: AiProviderHealthState;
  cooldownUntil: string | null;
  cooldownRemainingSeconds: number;
  resetAt: string | null;
  resetEvidence: 'provider_header' | 'provider_error' | 'unknown';
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureReason: string | null;
}

export interface ProviderCooldownStatus {
  provider: AIProvider;
  displayName?: string;
  role?: 'primary' | 'secondary' | 'tertiary';
  configured: boolean;
  status:
    | 'healthy'
    | 'rate_limited'
    | 'daily_quota_exhausted'
    | 'billing_limit_reached'
    | 'auth_failed'
    | 'model_unavailable'
    | 'temporarily_unavailable'
    | 'configuration_error'
    | 'unconfigured';
  healthState?: AiProviderHealthState;
  activeModel?: string | null;
  quotaStatus?: AiProviderQuotaStatus;
  cooldownRemainingSeconds: number;
  cooldownUntil?: string | null;
  /** Real provider-backed reset timestamp ONLY when exposed by headers or error payload; null means UNKNOWN */
  resetAt?: string | null;
  resetEvidence?: 'provider_header' | 'provider_error' | 'unknown';
  lastSuccessAt?: string | null;
  lastFailureAt?: string | null;
  lastFailureReason?: string | null;
  lastFailureCategory?: AiProviderErrorCategory | null;
  requestsRemaining?: number | null;
  requestsLimit?: number | null;
  tokensRemaining?: number | null;
  tokensLimit?: number | null;
  models?: ModelHealthSnapshot[];
  message?: string;
}

export interface AiProviderOrchestrationStatus {
  stateStoreMode: 'supabase' | 'memory' | 'custom';
  failoverActive: boolean;
  activePrimaryProvider: AIProvider | null;
  failoverSummary: string;
  statusBanner: string;
  allProvidersUnavailable: boolean;
  deterministicModeAvailable: boolean;
  activeOperationsCount: number;
  providers: ProviderCooldownStatus[];
  checkedAt: string;
}

export interface AiUsageStatsReport {
  companyId: string;
  dateKey: string;
  requestsToday: number;
  failedRequestsToday: number;
  failoversToday: number;
  inputTokensToday: number;
  outputTokensToday: number;
  totalTokensToday: number;
  estimatedCostTodayUsd: number;
  retriesToday: number;
  rateLimits429Today: number;
  disconnectRecoveries499Today: number;
  idempotencyCacheHitsToday: number;
  responseCacheHitsToday: number;
  byProvider: Record<string, ProviderUsageBucket>;
  byModel: Record<
    string,
    {
      requests: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      retries: number;
      rateLimits429: number;
      estimatedCostUsd?: number;
    }
  >;
  byStage: Record<
    string,
    {
      requests: number;
      totalTokens: number;
      operations: string[];
    }
  >;
  byOperation: Record<
    string,
    {
      requests: number;
      totalTokens: number;
      complexity: AiTaskComplexity;
    }
  >;
  observedHeaders: ObservedRateLimitSnapshot[];
  providerCooldowns: ProviderCooldownStatus[];
  providerOrchestration?: AiProviderOrchestrationStatus;
  thresholds: {
    warningPercent: number;
    elevatedPercent: number;
    criticalPercent: number;
    currentLevel: 'ok' | 'warning_70' | 'elevated_85' | 'critical_95';
    utilizationPercent: number | null;
    utilizationBasis: 'header_reported' | 'estimated' | 'unavailable';
    alerts: string[];
  };
  dataProvenance: {
    sessionTotals: 'measured';
    tokenMeasurement: 'provider_reported' | 'estimated' | 'mixed';
    costEstimate: 'estimated';
    rateLimitRemaining: 'header_reported' | 'unavailable';
    tpdPercent: 'header_reported' | 'estimated' | 'unavailable';
  };
  recentRecords: AiUsageRecord[];
  staleLocksRecoveredToday?: number;
  activeConcurrency?: AiConcurrencySnapshot;
  recentDiagnostics?: AiDiagnosticEvent[];
  remediationTelemetry?: {
    deterministicRepairsCompletedToday: number;
    aiRepairsCompletedToday: number;
    aiRepairsFailedToday: number;
    partialRemediationsToday: number;
    timeoutsToday: number;
    dailyQuotaExhaustionsToday: number;
  };
}

export type AiProviderErrorCategory =
  | 'timeout'
  | 'rate_limited'
  | 'daily_quota_exhausted'
  | 'billing_limit_reached'
  | 'auth_failed'
  | 'model_unavailable'
  | 'network_or_transient'
  | 'invalid_config'
  | 'configuration_error'
  | 'unknown';

export type RemediationItemStatus = 'repaired' | 'failed' | 'skipped';

export type RemediationItemTargetType =
  | 'deterministic'
  | 'assessment_item'
  | 'lesson'
  | 'case_study'
  | 'scenario'
  | 'knowledge_check'
  | 'module_overview';

export interface RemediationItemResult {
  itemId: string;
  targetType: RemediationItemTargetType;
  label: string;
  stage: WorkflowStage;
  moduleNumber?: number;
  rule?: string;
  status: RemediationItemStatus;
  repairedBy?: 'deterministic' | 'ai';
  provider?: AIProvider;
  model?: string;
  durationMs?: number;
  errorCategory?: AiProviderErrorCategory;
  errorCode?: string;
  reason?: string;
  retryable?: boolean;
  retryAfterSeconds?: number;
}

export interface RemediationProviderFailure {
  primaryProvider?: AIProvider;
  primaryCategory?: AiProviderErrorCategory;
  primaryCode?: string;
  primaryMessage?: string;
  backupProvider?: AIProvider;
  backupCategory?: AiProviderErrorCategory;
  backupCode?: string;
  backupMessage?: string;
  failoverAttempts: number;
  retryAfterSeconds?: number;
  bothProvidersUnavailable: boolean;
  summary: string;
}

export interface QARemediationReport {
  status: 'completed' | 'partial' | 'provider_unavailable' | 'no_changes_needed';
  partial: boolean;
  deterministicOnly: boolean;
  preservedExistingContent: boolean;
  targetedRetry: boolean;
  totalActionableBefore: number;
  remainingActionableAfter: number;
  deterministicRepairsCompleted: number;
  aiRepairsAttempted: number;
  aiRepairsCompleted: number;
  aiRepairsFailed: number;
  durationMs: number;
  deterministicChanges: string[];
  aiChanges: string[];
  repairedItems: RemediationItemResult[];
  failedItems: RemediationItemResult[];
  providerFailure?: RemediationProviderFailure;
}

export interface AiConcurrencySnapshot {
  maxPerUser: number;
  maxPerCompany: number;
  leaseMs: number;
  userActive: number;
  companyActive: number;
  qaLocksActive: number;
  staleLocksRecoveredTotal: number;
  activeRequests: Array<{
    requestId: string;
    endpoint: string;
    operation: string;
    startedAt: string;
    ageMs: number;
  }>;
}

export type AiDiagnosticEventType =
  | 'lock_acquired'
  | 'lock_released'
  | 'lock_rejected'
  | 'lock_lease_expired'
  | 'duplicate_detected'
  | 'provider_failover'
  | 'provider_error'
  | 'remediation_summary'
  | 'timeout'
  | 'request_completed'
  | 'request_failed'
  | 'client_cancelled';

export interface AiDiagnosticEvent {
  requestId: string;
  timestamp: string;
  event: AiDiagnosticEventType;
  endpoint?: string;
  operation?: string;
  provider?: string;
  model?: string;
  userActiveCount?: number;
  companyActiveCount?: number;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  code?: string;
  errorCategory?: AiProviderErrorCategory;
  retryAfterSeconds?: number;
  failoverAttempts?: number;
  deterministicRepairsCompleted?: number;
  aiRepairsCompleted?: number;
  aiRepairsFailed?: number;
  partialRemediation?: boolean;
  reason?: string;
}





