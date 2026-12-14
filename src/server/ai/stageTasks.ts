import type {
  AIProvider,
  AssessmentItem,
  BriefAnalysisResult,
  CourseBrief,
  CourseIntroduction,
  CourseProject,
  CourseTemplate,
  CurriculumArchitecture,
  CurriculumModulePlan,
  GeneratedLessonContent,
  GeneratedModuleContent,
  ImproveCourseDiagnosis,
  LearningOutcomesPlan,
  SelectedTextContext,
  SourceConflict,
  SourceDocument,
  TemplateImportExpansionStub,
  WorkflowStage,
} from '../../types.js';
import { aiRouter, extractAndParseJSON } from './aiRouter.js';
import { COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK } from '../../utils/complianceGovernance.js';
import {
  buildCompliancePackPromptBlock,
  buildDomainTechnicalAccuracyBlock,
} from '../../data/compliancePacks.js';
import {
  detectAiToolsRelevantToLesson,
  normalizeAssessmentPlanOutput,
  normalizeCaseStudyContent,
  normalizeCourseIntroduction,
  normalizeCurriculumProposal,
  normalizeKnowledgeCheckItem,
  normalizeLearningOutcomesPlan,
  normalizeLessonContentOutput,
  normalizeModuleScaffoldOutput,
  normalizeScenarioContent,
  validateAssessmentStrategyContract,
  validateCaseStudyQualityContract,
  validateLessonQualityContract,
  validateModuleScenariosVariety,
  validateScenarioQualityContract,
} from '../../utils/aiOutputValidation.js';
import { generateUniqueId } from '../../utils/id.js';
import { runStructuralAndConsistencyAudit } from '../../utils/courseValidation.js';
import {
  applyRegeneratedStage5ItemToProject,
  getRemainingBlockersForStage5Target,
} from '../../utils/stage5QuickFixes.js';
import { repairSingleAssessmentItemDeterministic } from '../../utils/stage4Helpers.js';
import {
  computeStemSimilarity,
  detectAnswerKeyContradiction,
} from '../../utils/alignmentHelpers.js';

function summarizeSourcesForPrompt(sources: SourceDocument[]): string {
  if (!sources || sources.length === 0) return 'No external source documents uploaded.';
  const cappedSources = sources.slice(0, 4);
  const perSourceBudget = Math.max(350, Math.floor(2200 / Math.max(1, cappedSources.length)));
  return cappedSources
    .map(
      (s, i) =>
        `[Source ${i + 1}: ${s.title} | Org/Author: ${s.authorOrOrganisation || 'Unknown'} | Status: ${s.verificationStatus} | Ref: ${s.referenceOrUrl || s.fileName || 'N/A'}]\nExcerpt:\n${(s.extractedText || s.summary || '').slice(0, perSourceBudget)}`
    )
    .join('\n\n---\n\n');
}

function summarizeTemplateFieldsForPrompt(brief: CourseBrief): string {
  const entries = Object.entries(brief.templateFieldValues || {}).filter(([, val]) => {
    const clean = String(val || '').trim();
    return (
      clean.length > 0 &&
      !/^\[insert\b/i.test(clean) &&
      !/^\{\{.*\}\}$/.test(clean)
    );
  });
  if (entries.length === 0) return 'No custom template field overrides provided.';
  return entries
    .map(([k, v]) => `- ${k}: ${String(v).trim().slice(0, 260)}`)
    .join('\n')
    .slice(0, 1800);
}

const BANNED_POSTGEN_LITERALS = [
  'Term 1',
  'Accurate, actionable',
  '550-800',
  'Example 1 —',
  'Substantive',
  'Not Applicable.',
  'Domain term introduced',
  'Debrief grounded',
] as const;

export function findBannedPlaceholderStrings(
  text: string,
  options?: { checkToBeConfirmedInLearnerCopy?: boolean }
): string[] {
  const hits: string[] = [];
  if (!text) return hits;
  for (const literal of BANNED_POSTGEN_LITERALS) {
    if (text.includes(literal)) {
      hits.push(literal);
    }
  }
  if (options?.checkToBeConfirmedInLearnerCopy && /\bto be confirmed\b/i.test(text)) {
    hits.push('To Be Confirmed');
  }
  return Array.from(new Set(hits));
}

async function executeWithBannedOutputGuard<T>(params: {
  label: string;
  checkToBeConfirmedInLearnerCopy?: boolean;
  maxRetries?: number;
  deadlineAt?: number;
  runAttempt: (correctionNote?: string) => Promise<{ rawText: string; parsed: T }>;
}): Promise<{ rawText: string; parsed: T }> {
  const maxRetries = params.maxRetries ?? 2;
  let correctionNote: string | undefined;
  let lastHits: string[] = [];

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0 && params.deadlineAt && params.deadlineAt - Date.now() < 9000) {
      break;
    }
    const result = await params.runAttempt(correctionNote);
    const hits = findBannedPlaceholderStrings(result.rawText, {
      checkToBeConfirmedInLearnerCopy: params.checkToBeConfirmedInLearnerCopy,
    });
    if (hits.length === 0) {
      return result;
    }
    lastHits = hits;
    correctionNote = `REJECTED PREVIOUS ATTEMPT (${hits.join(', ')}): Your previous output contained forbidden schema-example or placeholder phrases (${hits.join(', ')}). Replace EVERY occurrence with real, complete domain-specific instructional prose. NEVER echo schema instructions or placeholder phrases.`;
  }

  throw new Error(
    `AI output for ${params.label} rejected after ${maxRetries + 1} attempts because banned placeholder text remained: ${lastHits.join(', ')}`
  );
}

/* ============================================================================
 * 1. ANALYSE SOURCE DOCUMENT & DETECT CONFLICTS
 * ============================================================================ */
export async function analyseSourceDocumentWithAI(params: {
  fileName: string;
  extractedText: string;
  existingSources?: SourceDocument[];
  provider?: AIProvider;
  model?: string;
}): Promise<{
  metadata: {
    title: string;
    authorOrOrganisation: string;
    publicationDate: string;
    version: string;
    referenceOrUrl: string;
    summary: string;
    keyTopics: string[];
    relevantSections: string[];
    verificationStatus: 'VERIFIED' | 'NEEDS REVIEW' | 'UNSUPPORTED';
  };
  briefSuggestions: Partial<CourseBrief>;
  detectedConflicts: Array<{
    topic: string;
    existingSourceId: string;
    existingSourceTitle: string;
    existingClaim: string;
    newClaim: string;
  }>;
}> {
  const existingSummary = (params.existingSources || [])
    .slice(0, 6)
    .map(s => ({
      id: s.id,
      title: s.title,
      summary: s.summary || s.extractedText.slice(0, 800),
    }));

  const res = await aiRouter.execute({
    operation: 'source.analyse',
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    maxTokens: 1600,
    timeoutMs: 32000,
    systemInstruction: `You are an instructional design source analyst for eStudy South Africa.
Analyse the uploaded source text strictly from its contents.
NEVER fabricate publication dates, authors, accreditation codes, or legislation not present in the text.
If metadata is missing in the document, return "To Be Confirmed".
Return ONLY valid JSON.`,
    prompt: `Analyse uploaded document "${params.fileName}".
DOCUMENT TEXT (truncated to 9000 chars):
${params.extractedText.slice(0, 9000)}

EXISTING PROJECT SOURCES (check for factual or policy contradictions):
${JSON.stringify(existingSummary)}

Return JSON with this exact shape:
{
  "metadata": {
    "title": "Document title from text or file name",
    "authorOrOrganisation": "Author/organisation or To Be Confirmed",
    "publicationDate": "Year/date or To Be Confirmed",
    "version": "Version or To Be Confirmed",
    "referenceOrUrl": "Document ID/URL or file name",
    "summary": "Concise 2-4 sentence factual summary",
    "keyTopics": ["Topic 1", "Topic 2"],
    "relevantSections": ["Course Brief", "Module Topics"],
    "verificationStatus": "NEEDS REVIEW"
  },
  "briefSuggestions": {
    "title": "Course title ONLY if explicitly a course specification, else empty string",
    "industryDomain": "Subject domain if evident",
    "purpose": "Suggested course purpose grounded in document",
    "targetAudience": "Target learners if evident",
    "subjectTopicsInput": "Newline-separated list of key topics extracted from the document"
  },
  "detectedConflicts": [
    {
      "topic": "Contradictory requirement or figure",
      "existingSourceId": "id from EXISTING PROJECT SOURCES",
      "existingSourceTitle": "title",
      "existingClaim": "claim in existing source",
      "newClaim": "conflicting claim in this document"
    }
  ]
}`,
  });

  return extractAndParseJSON(res.text);
}

/* ============================================================================
 * 2. MODE 3: DIAGNOSE EXISTING COURSE BEFORE MODIFYING
 * ============================================================================ */
export async function diagnoseExistingCourseWithAI(params: {
  fileName: string;
  extractedText: string;
  provider?: AIProvider;
  model?: string;
}): Promise<{
  diagnosis: ImproveCourseDiagnosis;
  extractedBrief: Partial<CourseBrief>;
  extractedModules: CurriculumModulePlan[];
}> {
  const res = await aiRouter.execute({
    operation: 'improve.diagnose',
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    maxTokens: 2800,
    timeoutMs: 36000,
    systemInstruction: `You are a senior instructional designer auditing an existing course for eStudy South Africa.
CRITICAL PRESERVATION RULE:
1. Identify the existing course's approved structure, topics, and strengths to PRESERVE.
2. Identify genuine instructional-design weaknesses (e.g., vague outcomes, missing practical assessments, alignment gaps, outdated references, repetition) and propose clear improvements.
3. Do NOT invent accreditation or regulatory details. Mark missing details as "To Be Confirmed".
Return ONLY valid JSON.`,
    prompt: `Audit this existing course document ("${params.fileName}") before any edits are made:
${params.extractedText.slice(0, 10000)}

Return JSON:
{
  "diagnosis": {
    "analysedAt": "${new Date().toISOString()}",
    "originalSummary": "Concise summary of the existing course scope and structure",
    "preservedElements": ["Approved topic/module/strength 1 to keep intact", "Strength 2"],
    "recommendations": [
      {
        "id": "rec-1",
        "area": "Learning Outcomes | Curriculum Coverage | Assessments | Content Depth | Compliance",
        "severity": "high",
        "weakness": "Specific gap identified in the uploaded course",
        "recommendation": "Actionable improvement proposal",
        "preserveExistingNote": "What existing content will remain untouched",
        "decision": "pending"
      }
    ]
  },
  "extractedBrief": {
    "title": "Exact existing course title or file-derived title",
    "code": "Existing course code or To Be Confirmed",
    "industryDomain": "Domain",
    "purpose": "Existing purpose",
    "workplaceProblem": "Workplace problem addressed",
    "targetAudience": "Target audience",
    "targetJobRoles": "Target job roles",
    "estimatedDuration": "Duration or To Be Confirmed",
    "subjectTopicsInput": "Newline-separated list of existing topics"
  },
  "extractedModules": [
    {
      "id": "mod-1",
      "order": 1,
      "title": "Existing module title",
      "qctoModuleType": "Standard Module",
      "purpose": "Module purpose",
      "objectives": ["Existing or inferred objective"],
      "competencies": ["Competency 1"],
      "topics": [{ "id": "top-1", "title": "Topic", "subtopics": ["Subtopic"] }],
      "lessons": [{ "id": "les-1", "title": "Lesson", "durationMinutes": 30, "purpose": "Lesson purpose", "keyTerms": ["Term"] }]
    }
  ]
}`,
  });

  return extractAndParseJSON(res.text);
}

/* ============================================================================
 * 3. STAGE 1: ANALYSE COURSE BRIEF (METADATA PROTECTION)
 * ============================================================================ */
export async function analyseCourseBriefWithAI(params: {
  brief: CourseBrief;
  sources: SourceDocument[];
  provider?: AIProvider;
  model?: string;
}): Promise<BriefAnalysisResult> {
  const { templateFieldValues: _tfv, fieldStatusNotes: _fsn, analysis: _an, ...compactBrief } =
    params.brief as any;
  const res = await aiRouter.execute({
    operation: 'brief.analyse',
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    maxTokens: 1800,
    timeoutMs: 32000,
    systemInstruction: `You are an instructional design reviewer auditing a Stage 1 Course Brief.
STRICT RULES:
- Treat supplied metadata (title, code, duration, target audience, accreditation) as protected. NEVER alter or invent values.
- Flag missing essential items (including NQF/accreditation, SETA/SAQA/QCTO, POPIA/GDPR, industry legislation, approved AI tools, AI ethics framework) with recommendedStatus "to_be_confirmed" or "requires_sme_validation", or "not_applicable" when outside scope (e.g. Financial Literacy benchmark on non-financial courses).
- Identify any contradictions between the brief fields (e.g., duration vs depth, prerequisites vs experience level, AI disabled vs AI requirements, or source conflicts).
- Extract a clean list of explicit subject topics from the brief and sources for Stage 2 curriculum coverage checking.
${COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK}
Return ONLY valid JSON.`,
    prompt: `Audit this Stage 1 Course Brief:
${JSON.stringify(compactBrief)}

Uploaded Sources:
${summarizeSourcesForPrompt(params.sources)}

Return JSON:
{
  "analysedAt": "${new Date().toISOString()}",
  "summary": "Clear summary for developer review and approval",
  "missingInformation": [
    {
      "field": "fieldName or human label",
      "recommendedStatus": "to_be_confirmed",
      "reason": "Why this needs confirmation before or during development"
    }
  ],
  "contradictions": ["Any contradiction detected, or empty array if none"],
  "recommendedClarifications": ["Actionable clarification question for SME/stakeholder"],
  "extractedTopics": ["Explicit subject topic 1", "Explicit subject topic 2"]
}`,
  });

  return extractAndParseJSON(res.text);
}

/* ============================================================================
 * 4. STAGE 2: PROPOSE CURRICULUM ARCHITECTURE & COVERAGE CHECKER
 * ============================================================================ */
export async function proposeCurriculumWithAI(params: {
  brief: CourseBrief;
  sources: SourceDocument[];
  desiredModuleCount?: number;
  existingModules?: CurriculumModulePlan[];
  provider?: AIProvider;
  model?: string;
}): Promise<CurriculumArchitecture> {
  const rawTopics = [
    ...(params.brief.subjectTopicsInput || '')
      .split(/\n|;/)
      .map(s => s.trim())
      .filter(Boolean),
    ...(params.brief.analysis?.extractedTopics || []),
  ];
  const uniqueTopics = Array.from(new Set(rawTopics));

  const { parsed } = await executeWithBannedOutputGuard<any>({
    label: 'curriculum proposal',
    checkToBeConfirmedInLearnerCopy: false,
    runAttempt: async correctionNote => {
      const res = await aiRouter.execute({
        operation: 'curriculum.propose',
        provider: params.provider,
        model: params.model,
        responseFormat: 'json',
        maxTokens: 3600,
        timeoutMs: 40000,
        systemInstruction: `You are a Principal Curriculum Architect for eStudy South Africa.
CRITICAL CURRICULUM PRESERVATION, SEQUENCING & INSTRUCTIONAL DEPTH RULES:
1. Every subject topic supplied in the brief and sources is AUTHORITATIVE. NEVER silently omit, replace, or over-generalise required subject matter.
2. NEVER include, import, or generate any module whose title, purpose, or competencies in the brief/template are marked "Not Applicable" or "N/A". Skip them cleanly and build the exact active module count N.
3. Sequence modules in a clear capability progression: Foundational Theory & Frameworks -> Core Diagnostic & Practitioner Techniques -> High-Stakes / Complex Workplace Scenarios -> Integration, Ethical Governance & Workplace Transfer. Ensure zero generic padding or repetitive module themes.
4. For each module, design 2–4 well-scoped topics each with 3–5 concrete, teachable subtopics (not vague placeholders), and 2–4 tightly focused lessons with actionable purposes and precise domain keyTerms (frameworks, mechanisms, protocols).
5. Do NOT force every course into 3 modules or a generic AI/SOP structure. Adapt module count, titles, and sequencing to the actual subject, declared duration (${params.brief.estimatedDuration || 'unspecified'}), and learner level (${params.brief.experienceLevel}).
6. Reconcile total lesson durationMinutes across all modules PLUS estimated assessment time so the sum aligns cleanly with the declared course duration (${params.brief.estimatedDuration || 'unspecified'}). Explicitly explain this time budget in rationale.
7. If AI integration mode is "none", do NOT inject AI modules or AI topics.
8. If QCTO module pattern is enabled (${params.brief.saCompliance?.qctoModulePattern ? 'YES' : 'NO'}), tag modules appropriately as "Knowledge Module", "Practical Skill Module", or "Work Experience Module"; otherwise use "Standard Module".
9. Build an exhaustive coverageChecks array comparing EVERY supplied topic against your proposed curriculum (status: "mapped", "omitted", "generalised", "clarification_needed", or "recommended").
${buildDomainTechnicalAccuracyBlock(params.brief)}
${buildCompliancePackPromptBlock(params.brief)}
${COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK}
Return ONLY valid JSON.`,
        prompt: `${correctionNote ? `${correctionNote}\n\n` : ''}Design the Stage 2 Curriculum Architecture for:
Title: ${params.brief.title || 'Untitled Course'}
Code: ${params.brief.code || 'To Be Confirmed'}
Domain: ${params.brief.industryDomain}
Purpose: ${params.brief.purpose}
Workplace Problem: ${params.brief.workplaceProblem}
Target Audience / Roles: ${params.brief.targetAudience} (${params.brief.targetJobRoles})
Experience Level: ${params.brief.experienceLevel}
Duration: ${params.brief.estimatedDuration || 'To Be Confirmed'}
AI Integration Mode: ${params.brief.aiIntegrationMode} (${params.brief.aiIntegrationRequirements || 'None'})
Learning Requirements: ${params.brief.learningRequirements}
SA Compliance: ${JSON.stringify(params.brief.saCompliance)}
Requested Module Count: ${params.desiredModuleCount || 'Choose optimal count for scope & duration (typically 4-6 progressive modules)'}

TEMPLATE CONTEXT NOTES:
${summarizeTemplateFieldsForPrompt(params.brief)}

EXPLICIT SUPPLIED TOPICS TO PRESERVE:
${JSON.stringify(uniqueTopics)}

EXISTING MODULES TO RESPECT/PRESERVE IF ANY:
${JSON.stringify(params.existingModules || [])}

SOURCES:
${summarizeSourcesForPrompt(params.sources)}

Return JSON matching:
{
  "rationale": "<string>",
  "modules": [
    {
      "id": "mod-1",
      "order": 1,
      "title": "<string>",
      "qctoModuleType": "Standard Module",
      "purpose": "<string>",
      "objectives": ["<string>"],
      "competencies": ["<string>"],
      "topics": [
        { "id": "top-1-1", "title": "<string>", "subtopics": ["<string>"] }
      ],
      "lessons": [
        { "id": "les-1-1", "title": "<string>", "durationMinutes": 35, "purpose": "<string>", "keyTerms": ["<string>"] }
      ]
    }
  ],
  "coverageChecks": [
    {
      "id": "cov-1",
      "originalTopic": "<string>",
      "status": "mapped",
      "mappedModuleId": "mod-1",
      "mappedLocation": "Module 1 -> Topic 1.1 / Lesson 1.1",
      "notes": "<string>"
    }
  ],
  "conflicts": [
    { "id": "conf-1", "description": "<string>", "resolved": false }
  ]
}`,
      });
      return { rawText: res.text, parsed: extractAndParseJSON<any>(res.text) };
    },
  });

  return normalizeCurriculumProposal(parsed, params.brief);
}

/* ============================================================================
 * 5. STAGE 2 DETERMINISTIC + AI COVERAGE CHECKER
 * ============================================================================ */
export async function auditCurriculumCoverageWithAI(params: {
  brief: CourseBrief;
  sources: SourceDocument[];
  curriculum: CurriculumArchitecture;
  provider?: AIProvider;
  model?: string;
}): Promise<Pick<CurriculumArchitecture, 'coverageChecks' | 'conflicts'>> {
  const suppliedTopics = (params.brief.subjectTopicsInput || '')
    .split(/\n|;/)
    .map(s => s.trim())
    .filter(Boolean);

  const compactModulesForCoverage = (params.curriculum.modules || []).map(m => ({
    id: m.id,
    order: m.order,
    title: m.title,
    topics: (m.topics || []).map(t => ({ title: t.title, subtopics: t.subtopics })),
    lessons: (m.lessons || []).map(l => ({ id: l.id, title: l.title })),
  }));
  const res = await aiRouter.execute({
    operation: 'curriculum.check_coverage',
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    maxTokens: 1600,
    timeoutMs: 32000,
    systemInstruction: `You are a strict Curriculum Coverage Auditor.
Compare EVERY topic in the original brief and uploaded sources against the proposed curriculum modules/topics/lessons.
Classify each topic accurately as:
- "mapped": Explicitly covered with sufficient depth.
- "omitted": Missing from the proposed curriculum.
- "generalised": Diluted into a vague high-level heading without specific coverage.
- "clarification_needed": Ambiguous or conflicting requirement needing developer decision.
- "recommended": New topic added by the curriculum designer not in the original brief.
Return ONLY valid JSON.`,
    prompt: `Original Brief Topics: ${JSON.stringify(suppliedTopics)}
Brief Purpose & Requirements: ${params.brief.purpose} | ${params.brief.learningRequirements}
Sources: ${summarizeSourcesForPrompt(params.sources)}

Proposed Curriculum:
${JSON.stringify(compactModulesForCoverage)}

Return JSON:
{
  "coverageChecks": [
    {
      "id": "cov-1",
      "originalTopic": "Topic string",
      "status": "mapped",
      "mappedModuleId": "mod-id or empty",
      "mappedLocation": "Module X -> Lesson Y or Not mapped",
      "notes": "Evidence or gap explanation"
    }
  ],
  "conflicts": [
    { "id": "conf-1", "description": "Conflict description if any", "resolved": false }
  ]
}`,
  });

  const parsed = extractAndParseJSON<any>(res.text);
  return {
    coverageChecks: Array.isArray(parsed.coverageChecks) ? parsed.coverageChecks : [],
    conflicts: Array.isArray(parsed.conflicts) ? parsed.conflicts : [],
  };
}

/* ============================================================================
 * 6. STAGE 3: LEARNING OUTCOMES GENERATION
 * ============================================================================ */
export async function generateOutcomesWithAI(params: {
  brief: CourseBrief;
  curriculum: CurriculumArchitecture;
  provider?: AIProvider;
  model?: string;
}): Promise<LearningOutcomesPlan> {
  const activeCurriculumModules = (params.curriculum.modules || []).filter(
    m => !/^(?:not\s+applicable|n\/a)$/i.test(String(m.title || '').trim())
  );
  const compactModulesForOutcomes = activeCurriculumModules.map(m => ({
    id: m.id,
    order: m.order,
    title: m.title,
    purpose: m.purpose,
    objectives: m.objectives,
    topics: (m.topics || []).map(t => t.title),
    lessons: (m.lessons || []).map(l => ({ title: l.title, durationMinutes: l.durationMinutes })),
  }));
  const { parsed } = await executeWithBannedOutputGuard<any>({
    label: 'Stage 3 outcomes',
    checkToBeConfirmedInLearnerCopy: false,
    runAttempt: async correctionNote => {
      const res = await aiRouter.execute({
        operation: 'outcomes.generate',
        provider: params.provider,
        model: params.model,
        responseFormat: 'json',
        maxTokens: 2700,
        timeoutMs: 36000,
        systemInstruction: `You are an instructional design specialist writing high-rigour, measurable learning outcomes.
RULES:
- Follow strict syntax for every statement: [Action Verb] + [Measurable Object] + [Workplace Condition / Quality Standard] (e.g., "Audit AI-generated campaign copy against POPIA Section 69 opt-in consent rules prior to external dispatch.").
- Use measurable Bloom's taxonomy action verbs across Apply, Analyze, Evaluate, and Create where appropriate (e.g., Diagnose, Reframe, Formulate, De-escalate, Audit, Calculate, Execute, Evaluate, Implement).
- NEVER write vague outcomes starting with "Understand", "Know", "Learn about", or "Appreciate" without demonstrable performance criteria.
- Preserve exact uppercase acronym casing (AI, ML, POPIA, PEPUDA, SAQA, QCTO, SETA, CPA, ECTA, NQF, LLM, SME). NEVER emit inverted casing like "aI" or "pOPIA", and NEVER end statements with dangling prepositions ("for", "using", "to", "with").
- Connect every outcome to concrete, observable workplace behaviour, deliverable, or interpersonal performance for "${params.brief.targetJobRoles || params.brief.targetAudience}" under realistic constraints.
- Generate 2–3 distinct module outcomes per active module covering both conceptual/diagnostic mastery and practical workplace execution.
- Skip any module titled "Not Applicable" or "N/A". Never output "Not Applicable" as an outcome.
- Keep outcomes realistic for "${params.brief.estimatedDuration || 'the programme duration'}".
- If SA NQF alignment is enabled (${params.brief.saCompliance?.enabled ? `NQF ${params.brief.saCompliance.nqfLevel || 'Unspecified'}` : 'Not enabled'}), reflect cognitive complexity WITHOUT inventing qualification codes or unit standards.
${COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK}
Return ONLY valid JSON.`,
        prompt: `${correctionNote ? `${correctionNote}\n\n` : ''}Generate measurable Course-Level and Module-Level Learning Outcomes for:
Course: ${params.brief.title} (${params.brief.industryDomain})
Workplace Problem: ${params.brief.workplaceProblem}
Level: ${params.brief.experienceLevel} | Duration: ${params.brief.estimatedDuration}
SA Compliance: ${JSON.stringify(params.brief.saCompliance)}

Approved Curriculum Modules:
${JSON.stringify(compactModulesForOutcomes)}

Return JSON:
{
  "courseOutcomes": [
    {
      "id": "co-1",
      "scope": "course",
      "code": "CLO-1",
      "actionVerb": "Evaluate",
      "bloomLevel": "Evaluate",
      "statement": "<string>",
      "workplacePerformance": "<string>",
      "nqfAlignmentNote": "<string>"
    }
  ],
  "moduleOutcomes": [
    {
      "id": "mo-1-1",
      "scope": "module",
      "moduleId": "mod-1",
      "code": "MLO-1.1",
      "actionVerb": "Diagnose",
      "bloomLevel": "Analyze",
      "statement": "<string>",
      "workplacePerformance": "<string>",
      "nqfAlignmentNote": ""
    }
  ],
  "durationRealismNote": "<string>",
  "nqfSummaryNote": "<string>"
}`,
      });
      return { rawText: res.text, parsed: extractAndParseJSON<any>(res.text) };
    },
  });

  return normalizeLearningOutcomesPlan(parsed, {
    ...params.curriculum,
    modules: activeCurriculumModules,
  });
}

/* ============================================================================
 * 7. STAGE 4: ASSESSMENT DESIGN & ALIGNMENT MATRIX
 * ============================================================================ */
export async function designAssessmentsWithAI(params: {
  brief: CourseBrief;
  curriculum: CurriculumArchitecture;
  outcomes: LearningOutcomesPlan;
  provider?: AIProvider;
  model?: string;
  enforceStrategyContract?: boolean;
}): Promise<{
  strategySummary: string;
  passRequirementPercent: number;
  knowledgeWeightPercent: number;
  practicalWeightPercent: number;
  thresholdsConfirmed: boolean;
  items: AssessmentItem[];
}> {
  const allOutcomes = [...params.outcomes.courseOutcomes, ...params.outcomes.moduleOutcomes];
  const compactOutcomes = allOutcomes.map(o => ({
    id: o.id,
    code: o.code,
    scope: o.scope,
    moduleId: o.moduleId,
    bloomLevel: o.bloomLevel,
    statement: o.statement,
  }));
  const activeModules = (params.curriculum.modules || []).filter(
    m => !/^(?:not\s+applicable|n\/a)$/i.test(String(m.title || '').trim())
  );
  const aiMode = params.brief.aiIntegrationMode || 'optional';

  const buildSystemInstruction = () => `You are an Assessment Architect for eStudy South Africa.
Design a rigorous, balanced, workplace-authentic assessment strategy BEFORE course content is written.
CRITICAL RULES:
1. MANDATORY STRATEGY VOLUME & STRUCTURE:
   - Include at least 10 scenario-based MCQs or multi-response knowledge questions across the programme, each grounded in a concrete workplace micro-scenario with >=4 distinct plausible options and a diagnostic explanation.
   - Include at least 2 practical workplace tasks ("practical_task", "competency_demo", "case_study", "branching_scenario", or "problem_solving").${aiMode !== 'none' ? ' Because AI integration is active, each practical task MUST explicitly require learners to submit: (1) their parameterised AI prompt, (2) the raw AI output, and (3) documented human edits/verification log.' : ''}
   - Include 1 cross-module summative Capstone Synthesis task ("summative", practical) integrating outcomes across modules.
   - Maintain clear, consistent formative vs summative classification: pre-course diagnostics and practice checks are "formative"; graded module/capstone outputs are "summative" and drive the 100% summative grade weighting cleanly.
2. STRICT WEIGHTING MATH: knowledgeWeightPercent + practicalWeightPercent MUST equal 100. The sum of weightingPercent across ALL items MUST equal 100. The sum of weightingPercent for "knowledge" items MUST equal knowledgeWeightPercent, and the sum of weightingPercent for "practical" items MUST equal practicalWeightPercent. Never allow weighting totals to mismatch.
3. Treat passRequirementPercent, knowledgeWeightPercent, and practicalWeightPercent as AI-PROPOSED recommendations subject to client/stakeholder confirmation unless explicitly mandated in the brief. State clearly in strategySummary whether thresholds remain proposed pending client approval.
4. Include an explicit realistic durationMinutes for every assessment item and ensure strategySummary states the exact same passRequirementPercent and Knowledge/Practical weight split.
5. AUDIENCE SUITABILITY: Match task format strictly to target audience/roles ("${params.brief.targetJobRoles || params.brief.targetAudience}", level: "${params.brief.experienceLevel}"). For Executive, Board, Director, or non-technical decision-maker cohorts, NEVER mandate writing Python/Pandas/Fairlearn/SQL code; instead assess governance interpretation, vendor evaluation, risk-threshold sign-off, ethical impact review, and executive decision memos.
6. STRONG MCQ DESIGN: Every "mcq" or "multi_response" item MUST present a realistic workplace micro-scenario and 4 distinct, plausible workplace options grounded in common practitioner misconceptions. NEVER use "All of the above" or "None of the above". Ensure correctIndices are valid 0-based indices within options.
7. LEARNER VS ASSESSOR SEPARATION & MULTI-CRITERION RUBRICS: Keep learner-facing "instructions" and "promptOrQuestion" clean without leaking answers; place scoring rules and exemplar answers strictly in "modelAnswer", "markingGuide", and "rubric". Every practical/open-ended assessment MUST include a multi-criterion rubric with at least 4 distinct measurable criteria whose weightPercent values sum strictly to 100 (never a lazy 1-row rubric). NEVER include "To Be Confirmed" inside learner-facing assessment instructions, prompts, options, or model answers.
8. Use diverse formats from: "mcq", "multi_response", "matching", "sequencing", "short_answer", "case_study", "branching_scenario", "problem_solving", "practical_task", "competency_demo", "reflection".
9. EVERY outcome ID across courseOutcomes and moduleOutcomes MUST be mapped via outcomeIds to at least one assessment item!
10. Every item MUST include: objective, instructions, promptOrQuestion, modelAnswer, explanation (diagnosing common errors), feedbackCorrect, feedbackIncorrect, markingGuide, and a 100%-weighted 4+ criterion evaluation rubric for practical/open items. Never include unverified percentages, ZAR savings, time savings, or ROI multipliers in modelAnswer without citing a verified source [Source N] or labelling "Invented for illustration — not real data".
${buildDomainTechnicalAccuracyBlock(params.brief)}
${buildCompliancePackPromptBlock(params.brief)}
${COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK}
Return ONLY valid JSON.`;

  const deadlineAt = Date.now() + 44000;

  const runPrompt = async (correctionNote?: string, budgetOverrideMs?: number) => {
    const remainingMs = deadlineAt - Date.now();
    const attemptTimeoutMs = Math.min(
      budgetOverrideMs ?? 34000,
      Math.max(10000, remainingMs - 2000)
    );
    const res = await aiRouter.execute({
      operation: 'assessments.design',
      provider: params.provider,
      model: params.model,
      responseFormat: 'json',
      maxTokens: params.provider === 'gemini' ? 8192 : 3200,
      timeoutMs: attemptTimeoutMs,
      systemInstruction: buildSystemInstruction(),
      prompt: `${correctionNote ? `${correctionNote}\n\n` : ''}Design Stage 4 Assessment Plan for:
Course: ${params.brief.title} (${params.brief.industryDomain})
Duration: ${params.brief.estimatedDuration || 'Unspecified'}
Target Roles: ${params.brief.targetJobRoles || params.brief.targetAudience}
Experience Level: ${params.brief.experienceLevel}
Learning Requirements: ${params.brief.learningRequirements}
Template Assessment Context:
${summarizeTemplateFieldsForPrompt(params.brief).slice(0, 900)}

Modules:
${JSON.stringify(activeModules.map(m => ({ id: m.id, title: m.title, order: m.order })))}

All Approved Outcomes (EVERY outcome ID must be assessed):
${JSON.stringify(compactOutcomes)}

Output the 1 summative Capstone Synthesis and >=2 Practical tasks FIRST, followed by >=10 crisp MCQs (stems 15-30 words, options <=14 words, markingGuide/feedback 1-2 sentences) so all 13+ items finish cleanly inside token limits.
Return JSON matching this shape:
{
  "strategySummary": "<string>",
  "passRequirementPercent": 70,
  "knowledgeWeightPercent": 40,
  "practicalWeightPercent": 60,
  "items": [
    {
      "id": "assess-1",
      "moduleId": "mod-1",
      "title": "<string>",
      "type": "branching_scenario | case_study | practical_task | competency_demo | mcq",
      "assessmentDomain": "knowledge | practical",
      "classification": "formative | summative",
      "outcomeIds": ["mo-1-1"],
      "weightingPercent": 10,
      "durationMinutes": 20,
      "objective": "<string>",
      "instructions": "<string>",
      "promptOrQuestion": "<string>",
      "options": ["<string>", "<string>", "<string>", "<string>"],
      "correctIndices": [1],
      "matchingPairs": [],
      "sequenceSteps": [],
      "modelAnswer": "<string>",
      "explanation": "<string>",
      "feedbackCorrect": "<string>",
      "feedbackIncorrect": "<string>",
      "markingGuide": "<string>",
      "rubric": [
        {
          "criterion": "<string>",
          "weightPercent": 25,
          "competentStandard": "<string>",
          "notYetCompetentIndicator": "<string>"
        }
      ]
    }
  ]
}`,
    });
    return { rawText: res.text, parsed: extractAndParseJSON<any>(res.text) };
  };

  const { parsed } = await executeWithBannedOutputGuard<any>({
    label: 'Stage 4 assessment plan',
    checkToBeConfirmedInLearnerCopy: true,
    maxRetries: 1,
    deadlineAt,
    runAttempt: note => runPrompt(note),
  });

  let normalized = normalizeAssessmentPlanOutput(parsed, params.outcomes);

  const shouldEnforceContract =
    params.enforceStrategyContract === true ||
    (params.enforceStrategyContract !== false && activeModules.length >= 2);

  if (shouldEnforceContract) {
    const firstCheck = validateAssessmentStrategyContract(normalized, params.brief);
    const remainingBudgetMs = deadlineAt - Date.now();
    if (!firstCheck.passed && remainingBudgetMs >= 14000) {
      try {
        const retryNote = `ASSESSMENT CONTRACT CORRECTIONS REQUIRED:\n${firstCheck.violations
          .map(i => `- ${i}`)
          .join('\n')}\nFix ALL listed contract gaps while keeping 100% weighting math and 100% outcome mapping.`;
        const { parsed: retryParsed } = await executeWithBannedOutputGuard<any>({
          label: 'Stage 4 assessment plan (contract repair)',
          checkToBeConfirmedInLearnerCopy: true,
          maxRetries: 0,
          deadlineAt,
          runAttempt: note =>
            runPrompt(
              note ? `${retryNote}\n${note}` : retryNote,
              Math.min(22000, Math.max(10000, deadlineAt - Date.now() - 2000))
            ),
        });
        const retryNormalized = normalizeAssessmentPlanOutput(retryParsed, params.outcomes);
        const retryCheck = validateAssessmentStrategyContract(retryNormalized, params.brief);
        if (retryCheck.passed || retryCheck.violations.length < firstCheck.violations.length) {
          normalized = retryNormalized;
        }
      } catch {
        // Keep initial normalized output if retry fails cleanly within budget
      }
    }
  }

  return normalized;
}

/**
 * Targeted single-item Stage 4 repair:
 * Sends ONLY the affected assessment item, its mapped outcomes, and compact brief metadata
 * (never sibling approved items or unrelated module prose). Uses the fast 20B targeted model
 * and verifies that repaired options, keys, rationales, and rubrics pass deterministic checks.
 */
export async function repairAssessmentItemWithAI(params: {
  item: AssessmentItem;
  mappedOutcomes: Array<{ id: string; code: string; statement: string; bloomLevel?: string }>;
  briefSummary: {
    title: string;
    industryDomain: string;
    targetAudience: string;
    targetJobRoles?: string;
    experienceLevel: string;
    aiIntegrationMode?: string;
  };
  reason?: string;
  otherQuestionStems?: string[];
  provider?: AIProvider;
  model?: string;
  routingMode?: 'smart' | 'manual';
  timeoutMs?: number;
}): Promise<{
  repairedItem: AssessmentItem;
  modelUsed: string;
  providerUsed: AIProvider;
  verified: boolean;
}> {
  const original = params.item;
  const avoidStems = (params.otherQuestionStems || [])
    .filter(Boolean)
    .slice(0, 8)
    .map(s => s.slice(0, 140));

  const res = await aiRouter.execute({
    operation: 'assessments.repair_item',
    routingMode: params.routingMode,
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    maxTokens: 1300,
    timeoutMs: params.timeoutMs ?? 28000,
    temperature: 0.2,
    systemInstruction: `You are repairing a SINGLE Stage 4 assessment item for "${params.briefSummary.title}" (${params.briefSummary.industryDomain}).
RULES:
1. Preserve "id" (${original.id}), "moduleId", "type" (${original.type}), "assessmentDomain" (${original.assessmentDomain}), "classification" (${original.classification}), "weightingPercent", and "outcomeIds" unless correcting a defect explicitly listed below.
2. For "mcq" or "multi_response":
   - Supply EXACTLY 4 authentic, distinct, workplace-plausible "options" (NEVER use "Option A/B/C/D", "All of the above", "None of the above", or generic boilerplate).
   - Provide valid 0-based "correctIndices" (exactly 1 index for "mcq", 1-3 for "multi_response").
   - Ensure "modelAnswer" and "explanation" match "correctIndices" with ZERO contradiction and diagnose why distractors fail.
3. For practical/open items:
   - Provide concrete "instructions", "promptOrQuestion", "modelAnswer", "markingGuide", and a 4-criterion "rubric" whose "weightPercent" sums to 100.
4. Keep question stems crisp and distinct from OTHER EXISTING STEMS listed below.
5. NEVER emit "To Be Confirmed" or placeholder strings inside learner-facing text.
Return ONLY valid JSON for the single repaired item.`,
    prompt: `REPAIR REASON: ${params.reason || original.repairReason || 'Fix missing options, answer key alignment, evidence/rubric, or duplicate stem.'}
COURSE CONTEXT: ${params.briefSummary.title} | Domain: ${params.briefSummary.industryDomain} | Roles: ${params.briefSummary.targetJobRoles || params.briefSummary.targetAudience} | Level: ${params.briefSummary.experienceLevel}
MAPPED OUTCOMES: ${JSON.stringify(params.mappedOutcomes)}
${avoidStems.length > 0 ? `OTHER EXISTING STEMS TO AVOID DUPLICATING: ${JSON.stringify(avoidStems)}\n` : ''}
ITEM TO REPAIR (preserve id "${original.id}"):
${JSON.stringify(original)}

Return ONLY the single repaired JSON object.`,
  });

  const raw = extractAndParseJSON<any>(res.text);
  const candidate: AssessmentItem = {
    ...original,
    ...(raw && typeof raw === 'object' ? raw : {}),
    id: original.id,
    moduleId: original.moduleId,
    type: original.type,
    assessmentDomain: original.assessmentDomain,
    classification: original.classification,
    weightingPercent: original.weightingPercent,
    outcomeIds:
      Array.isArray(raw?.outcomeIds) && raw.outcomeIds.length > 0
        ? raw.outcomeIds
        : original.outcomeIds,
  };

  const normalized = repairSingleAssessmentItemDeterministic(
    candidate,
    params.mappedOutcomes.map(o => ({
      id: o.id,
      scope: 'module' as const,
      code: o.code,
      actionVerb: 'Apply',
      bloomLevel: (o.bloomLevel as any) || 'Apply',
      statement: o.statement,
      workplacePerformance: '',
      nqfAlignmentNote: '',
    }))
  );

  const isChoice = normalized.type === 'mcq' || normalized.type === 'multi_response';
  const keyContradiction = isChoice ? detectAnswerKeyContradiction(normalized) : null;
  const duplicateHit = avoidStems.some(
    s => computeStemSimilarity(s, normalized.promptOrQuestion || normalized.title) >= 0.78
  );

  const verified = Boolean(
    !normalized.needsAiRepair &&
      !keyContradiction &&
      !duplicateHit &&
      String(normalized.promptOrQuestion || '').trim().length >= 12 &&
      String(normalized.modelAnswer || '').trim().length >= 8 &&
      (!isChoice ||
        (Array.isArray(normalized.options) &&
          normalized.options.length >= 4 &&
          Array.isArray(normalized.correctIndices) &&
          normalized.correctIndices.length >= 1))
  );

  const finalItem: AssessmentItem = {
    ...normalized,
    needsAiRepair: !verified,
    repairReason: verified
      ? undefined
      : keyContradiction ||
        (duplicateHit ? 'Repaired stem still closely mirrors another question.' : normalized.repairReason) ||
        'Repaired output requires human review.',
  };

  return {
    repairedItem: finalItem,
    modelUsed: res.model,
    providerUsed: res.provider,
    verified,
  };
}

/* ============================================================================
 * 8. STAGE 5 SPLIT CONTEXT HELPERS & QUALITY-CONTRACT GENERATION
 * ============================================================================ */

export function summarizeLessonForContext(lesson: GeneratedLessonContent, index?: number): string {
  const label = typeof index === 'number' ? `Lesson ${index + 1}` : 'Prior Lesson';
  const terms = (lesson.keyTerminology || []).map(k => k.term).filter(Boolean).slice(0, 6).join(', ');
  const exampleTitles = (lesson.workedExamples || [])
    .slice(0, 2)
    .map(w => String(w || '').replace(/\s+/g, ' ').slice(0, 80))
    .join(' | ');
  return `${label}: "${lesson.title}" — Covered terms: [${terms || 'none'}]; Examples already used: [${exampleTitles || 'none'}]; Activity focus: "${String(lesson.guidedActivity || '').replace(/\s+/g, ' ').slice(0, 90)}"`;
}

export function summarizeModuleForContext(mod: GeneratedModuleContent): string {
  const lessonTitles = (mod.lessons || []).map(l => l.title).filter(Boolean).join(', ');
  const caseTitles = (mod.workplaceCaseStudies || []).map(c => c.title).filter(Boolean).join(', ');
  const roles = Array.from(new Set((mod.scenarios || []).map(s => s.role).filter(Boolean))).join(', ');
  return `Module ${mod.moduleNumber}: "${mod.title}" — Lessons: [${lessonTitles || 'none'}]; Case Studies: [${caseTitles || 'none'}]; Scenario Roles Used: [${roles || 'none'}]`;
}

function formatPreviousSummariesBlock(label: string, summaries?: string[]): string {
  const clean = (summaries || []).map(s => String(s || '').trim()).filter(Boolean);
  if (clean.length === 0) return '';
  return `\n${label} (DO NOT repeat these examples, opening metaphors, definitions, case studies, or scenarios — build progressively on them):\n${clean.map(s => `- ${s}`).join('\n')}\n`;
}

export async function generateModuleCaseStudiesWithAI(params: {
  brief: CourseBrief;
  modulePlan: CurriculumModulePlan;
  allModules: CurriculumModulePlan[];
  outcomes: LearningOutcomesPlan;
  assessments: AssessmentItem[];
  sources: SourceDocument[];
  previousModuleSummaries?: string[];
  provider?: AIProvider;
  model?: string;
}): Promise<{
  introduction: string;
  learningObjectives: string[];
  workplaceCaseStudies: GeneratedModuleContent['workplaceCaseStudies'];
  summary: string;
  furtherLearningResources: string[];
}> {
  const modOutcomes = params.outcomes.moduleOutcomes.filter(
    o => o.moduleId === params.modulePlan.id
  );
  const modAssessments = params.assessments.filter(a => a.moduleId === params.modulePlan.id);
  const otherModuleTitles = params.allModules
    .filter(m => m.id !== params.modulePlan.id)
    .map(m => `M${m.order}: ${m.title}`)
    .join('; ');
  const prevModulesBlock = formatPreviousSummariesBlock(
    'EARLIER MODULES ALREADY AUTHORED',
    params.previousModuleSummaries
  );

  const runCaseStudyCall = async (promptPrefix = '') =>
    executeWithBannedOutputGuard<any>({
      label: `Module ${params.modulePlan.order} case studies & overview`,
      checkToBeConfirmedInLearnerCopy: true,
      runAttempt: async correctionNote => {
        const res = await aiRouter.execute({
          operation: 'content.part.case_studies',
          provider: params.provider,
          model: params.model,
          taskCategory: 'long_form_content',
          responseFormat: 'json',
          timeoutMs: 60000,
          maxTokens: 6000,
          systemInstruction: `You are a Principal Instructional Designer authoring the module overview, synthesis summary, and 2 flagship workplace case studies for Module ${params.modulePlan.order} of "${params.brief.title}" (${params.brief.experienceLevel}).
Tailor case studies to "${params.brief.industryDomain}" and roles "${params.brief.targetJobRoles || params.brief.targetAudience}" in a South African workplace context. Do not duplicate other modules (${otherModuleTitles || 'none'}).
CASE STUDY QUALITY CONTRACT (EVERY FIELD MANDATORY):
1. Produce EXACTLY 2 rich, distinct workplaceCaseStudies.
2. Each "background" MUST be a multi-sentence narrative paragraph (>= 55 words) establishing realistic operational context, stakes, and organisational tension.
3. Each MUST include "stakeholders": array of >= 2 named South African workplace roles with conflicting priorities.
4. Each MUST include "dataPoints": array of >= 2 concrete metrics/facts explicitly cited from a supplied source "[Source N]" OR explicitly labelled "Invented for illustration — not real data". Never fabricate real statistics without attribution or hypothetical label.
5. Each MUST include "analysisQuestions": >= 3 incisive practitioner questions, and "facilitatorNotes": >= 25 words of model debrief guidance.
6. NEVER include placeholder phrases or "To Be Confirmed" / "Not Applicable." inside learner-facing text.
${buildDomainTechnicalAccuracyBlock(params.brief)}
${buildCompliancePackPromptBlock(params.brief)}
${COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK}
Return ONLY valid JSON.`,
          prompt: `${[correctionNote, promptPrefix].filter(Boolean).join('\n\n')}${correctionNote || promptPrefix ? '\n\n' : ''}Author overview + 2 workplace case studies + module synthesis for Module ${params.modulePlan.order}: "${params.modulePlan.title}".${prevModulesBlock}
Topics: ${JSON.stringify(params.modulePlan.topics)}
Lessons planned: ${JSON.stringify(params.modulePlan.lessons.map(l => ({ title: l.title, purpose: l.purpose })))}
Module Outcomes: ${JSON.stringify(modOutcomes.map(o => ({ code: o.code, statement: o.statement })))}
Aligned Assessments: ${JSON.stringify(modAssessments.map(a => ({ title: a.title, type: a.type })))}
Template Notes (authoring input only): ${summarizeTemplateFieldsForPrompt(params.brief)}
Sources: ${summarizeSourcesForPrompt(params.sources)}

Return JSON:
{
  "introduction": "<string: 2-paragraph module orientation>",
  "learningObjectives": ${JSON.stringify(modOutcomes.map(o => `${o.code}: ${o.statement}`))},
  "workplaceCaseStudies": [
    {
      "id": "cs-${params.modulePlan.order}-1",
      "title": "<string>",
      "background": "<string: detailed narrative paragraph >= 55 words>",
      "stakeholders": ["<string: role 1 + priority>", "<string: role 2 + priority>"],
      "dataPoints": ["<string: cited [Source N] or labelled Invented for illustration — not real data>", "<string>"],
      "analysisQuestions": ["<string>", "<string>", "<string>"],
      "facilitatorNotes": "<string: model analysis >= 25 words>"
    }
  ],
  "summary": "<string: module synthesis linking theory and workplace transfer>",
  "furtherLearningResources": ["<string: verifiable reference or regulatory guide>"]
}`,
        });
        return { rawText: res.text, parsed: extractAndParseJSON<any>(res.text) };
      },
    });

  let { parsed } = await runCaseStudyCall();
  const normalizeList = (rawList: any[]) =>
    rawList
      .filter((c: any) => c && (c.title || c.background))
      .map((c: any, idx: number) =>
        normalizeCaseStudyContent(c, `cs-${params.modulePlan.order}-${idx + 1}`)
      );

  let caseStudies = normalizeList(
    Array.isArray(parsed?.workplaceCaseStudies) ? parsed.workplaceCaseStudies : []
  );

  const violations = [
    ...(caseStudies.length < 2
      ? [`Required 2 workplaceCaseStudies; received ${caseStudies.length}.`]
      : []),
    ...caseStudies.flatMap(cs => validateCaseStudyQualityContract(cs).violations),
  ];

  if (violations.length > 0) {
    const rewrite = await runCaseStudyCall(
      `TARGETED QUALITY CONTRACT REWRITE — Fix ONLY these failing case study items cleanly while keeping strong existing fields intact:\n${violations.map(v => `- ${v}`).join('\n')}`
    );
    if (Array.isArray(rewrite.parsed?.workplaceCaseStudies)) {
      parsed = { ...parsed, ...rewrite.parsed };
      caseStudies = normalizeList(rewrite.parsed.workplaceCaseStudies);
    }
  }

  return {
    introduction: String(parsed?.introduction || `Module ${params.modulePlan.order}: ${params.modulePlan.title}`).trim(),
    learningObjectives: Array.isArray(parsed?.learningObjectives)
      ? parsed.learningObjectives.map((x: any) => String(x || '').trim()).filter(Boolean)
      : modOutcomes.map(o => `${o.code}: ${o.statement}`),
    workplaceCaseStudies: caseStudies,
    summary: String(parsed?.summary || '').trim(),
    furtherLearningResources: Array.isArray(parsed?.furtherLearningResources)
      ? parsed.furtherLearningResources.map((x: any) => String(x || '').trim()).filter(Boolean)
      : [],
  };
}

export async function generateModuleScenariosWithAI(params: {
  brief: CourseBrief;
  modulePlan: CurriculumModulePlan;
  outcomes: LearningOutcomesPlan;
  sources: SourceDocument[];
  previousModuleSummaries?: string[];
  provider?: AIProvider;
  model?: string;
}): Promise<GeneratedModuleContent['scenarios']> {
  const modOutcomes = params.outcomes.moduleOutcomes.filter(
    o => o.moduleId === params.modulePlan.id
  );
  const aiRule =
    params.brief.aiIntegrationMode === 'none'
      ? 'AI integration is DISABLED. Keep scenarios non-AI workplace decisions.'
      : `Include authentic "AI Application" dilemmas appropriate for ${params.brief.aiIntegrationMode} AI mode.`;
  const prevModulesBlock = formatPreviousSummariesBlock(
    'EARLIER MODULES ALREADY AUTHORED',
    params.previousModuleSummaries
  );

  const runScenariosCall = async (promptPrefix = '') =>
    executeWithBannedOutputGuard<any>({
      label: `Module ${params.modulePlan.order} scenarios`,
      checkToBeConfirmedInLearnerCopy: true,
      runAttempt: async correctionNote => {
        const res = await aiRouter.execute({
          operation: 'content.part.scenarios',
          provider: params.provider,
          model: params.model,
          taskCategory: 'long_form_content',
          responseFormat: 'json',
          timeoutMs: 60000,
          maxTokens: 5500,
          systemInstruction: `You are a Principal Instructional Designer authoring workplace decision scenarios for Module ${params.modulePlan.order} of "${params.brief.title}" (${params.brief.experienceLevel}).
${aiRule}
SCENARIO QUALITY CONTRACT (STRICT):
1. Produce 3–4 scenarios varied across DISTINCT South African workplace sectors/departments and roles (e.g., banking compliance, municipal operations, retail e-commerce, healthcare admin — never repeat the same role or sector within one module).
2. EVERY scenario MUST contain:
   - "role": specific practitioner role (never empty)
   - "objective": observable goal of the decision (never empty)
   - "constraints": realistic time, budget, regulatory, or stakeholder pressures (never empty)
   - "situation": rich workplace setup (>= 20 words)
   - "challenge": specific tension or failure trigger
   - "decisionPrompt": crisp decision question (>= 8 words)
   - "decisionOptions": array of EXACTLY 4 distinct plausible actions (NEVER "All of the above" or "None of the above")
   - "recommendedAction": best course of action + brief rationale
   - "commonMistakes": array of 2–3 specific practitioner errors
   - "modelDebrief": comprehensive expert explanation (>= 20 words)
   - "keyTakeaway": concise transferable rule
3. NEVER include placeholder phrases or "To Be Confirmed" / "Not Applicable." inside learner-facing text.
${buildDomainTechnicalAccuracyBlock(params.brief)}
${buildCompliancePackPromptBlock(params.brief)}
${COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK}
Return ONLY valid JSON.`,
          prompt: `${[correctionNote, promptPrefix].filter(Boolean).join('\n\n')}${correctionNote || promptPrefix ? '\n\n' : ''}Author 3–4 diverse workplace scenarios for Module ${params.modulePlan.order}: "${params.modulePlan.title}".${prevModulesBlock}
Target Roles: ${params.brief.targetJobRoles || params.brief.targetAudience}
Topics: ${JSON.stringify(params.modulePlan.topics)}
Module Outcomes: ${JSON.stringify(modOutcomes.map(o => ({ code: o.code, statement: o.statement })))}
Template Context (authoring input only): ${summarizeTemplateFieldsForPrompt(params.brief)}
Sources: ${summarizeSourcesForPrompt(params.sources)}

Return JSON:
{
  "scenarios": [
    {
      "id": "sc-${params.modulePlan.order}-1",
      "title": "<string>",
      "contextType": "Workplace | Branching / Decision | AI Application",
      "role": "<string: distinct job role>",
      "objective": "<string>",
      "constraints": "<string>",
      "situation": "<string: >= 20 words>",
      "challenge": "<string>",
      "decisionPrompt": "<string>",
      "decisionOptions": ["<string>", "<string>", "<string>", "<string>"],
      "recommendedAction": "<string>",
      "commonMistakes": ["<string>", "<string>"],
      "modelDebrief": "<string: >= 20 words>",
      "keyTakeaway": "<string>"
    }
  ]
}`,
        });
        return { rawText: res.text, parsed: extractAndParseJSON<any>(res.text) };
      },
    });

  const normalizeScenarios = (raw: any) =>
    (Array.isArray(raw?.scenarios) ? raw.scenarios : [])
      .filter((s: any) => s && (s.title || s.situation))
      .map((s: any, idx: number) =>
        normalizeScenarioContent(s, `sc-${params.modulePlan.order}-${idx + 1}`)
      );

  const first = await runScenariosCall();
  let scenarios = normalizeScenarios(first.parsed);

  const violations = [
    ...validateModuleScenariosVariety(scenarios).violations,
    ...scenarios.flatMap((sc, idx) =>
      validateScenarioQualityContract(sc).violations.map(v => `Scenario ${idx + 1}: ${v}`)
    ),
  ];

  if (violations.length > 0) {
    const rewrite = await runScenariosCall(
      `TARGETED QUALITY CONTRACT REWRITE — Fix ONLY these scenario defects and supply all missing structured fields:\n${violations.map(v => `- ${v}`).join('\n')}`
    );
    const rewritten = normalizeScenarios(rewrite.parsed);
    if (rewritten.length > 0) {
      scenarios = rewritten;
    }
  }

  return scenarios;
}

export async function generateModuleKnowledgeChecksWithAI(params: {
  brief: CourseBrief;
  modulePlan: CurriculumModulePlan;
  outcomes: LearningOutcomesPlan;
  sources: SourceDocument[];
  provider?: AIProvider;
  model?: string;
}): Promise<GeneratedModuleContent['knowledgeChecks']> {
  const modOutcomes = params.outcomes.moduleOutcomes.filter(
    o => o.moduleId === params.modulePlan.id
  );
  const defaultOutcomeCode = modOutcomes[0]?.code || 'MLO-1';

  const { parsed } = await executeWithBannedOutputGuard<any>({
    label: `Module ${params.modulePlan.order} knowledge checks`,
    checkToBeConfirmedInLearnerCopy: true,
    runAttempt: async correctionNote => {
      const res = await aiRouter.execute({
        operation: 'content.part.knowledge_checks',
        provider: params.provider,
        model: params.model,
        taskCategory: 'long_form_content',
        responseFormat: 'json',
        timeoutMs: 48000,
        maxTokens: 4000,
        systemInstruction: `You are an Assessment Specialist writing 5 diagnostic multiple-choice knowledge checks for Module ${params.modulePlan.order} of "${params.brief.title}" (${params.brief.experienceLevel}).
RULES:
- Produce EXACTLY 5 scenario-anchored MCQs distributed across the module's lessons and outcomes.
- Each question MUST have 4 distinct, plausible workplace options (NEVER "All of the above" or "None of the above").
- Specify a valid 0-based "correctIndex" (0–3), aligned "outcomeCode", and diagnostic "explanation" showing why the correct answer works and why distractors fail.
- NEVER include "To Be Confirmed" or "Not Applicable." inside learner-facing text.
${buildDomainTechnicalAccuracyBlock(params.brief)}
${buildCompliancePackPromptBlock(params.brief)}
${COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK}
Return ONLY valid JSON.`,
        prompt: `${correctionNote ? `${correctionNote}\n\n` : ''}Author 5 applied knowledge check questions for Module ${params.modulePlan.order}: "${params.modulePlan.title}".
Lessons planned: ${JSON.stringify(params.modulePlan.lessons.map(l => ({ title: l.title, purpose: l.purpose })))}
Module Outcomes: ${JSON.stringify(modOutcomes.map(o => ({ code: o.code, statement: o.statement })))}
Sources: ${summarizeSourcesForPrompt(params.sources)}

Return JSON:
{
  "knowledgeChecks": [
    {
      "id": "kc-${params.modulePlan.order}-1",
      "question": "<string>",
      "options": ["<string>", "<string>", "<string>", "<string>"],
      "correctIndex": 0,
      "explanation": "<string>",
      "outcomeCode": ${JSON.stringify(defaultOutcomeCode)}
    }
  ]
}`,
      });
      return { rawText: res.text, parsed: extractAndParseJSON<any>(res.text) };
    },
  });

  return (Array.isArray(parsed?.knowledgeChecks) ? parsed.knowledgeChecks : [])
    .filter((k: any) => k && k.question)
    .map((k: any, idx: number) =>
      normalizeKnowledgeCheckItem(k, `kc-${params.modulePlan.order}-${idx + 1}`, defaultOutcomeCode)
    );
}

/* ============================================================================
 * 8B. STAGE 5 SPLIT ORCHESTRATION: MODULE SCAFFOLD + SPLIT LESSON GENERATOR
 * ============================================================================ */
export async function generateModuleScaffoldWithAI(params: {
  brief: CourseBrief;
  modulePlan: CurriculumModulePlan;
  allModules: CurriculumModulePlan[];
  outcomes: LearningOutcomesPlan;
  assessments: AssessmentItem[];
  sources: SourceDocument[];
  previousModuleSummaries?: string[];
  provider?: AIProvider;
  model?: string;
}): Promise<GeneratedModuleContent> {
  const overviewAndCases = await generateModuleCaseStudiesWithAI(params);
  const scenarios = await generateModuleScenariosWithAI(params);
  const knowledgeChecks = await generateModuleKnowledgeChecksWithAI(params);

  return normalizeModuleScaffoldOutput(
    {
      ...overviewAndCases,
      scenarios,
      knowledgeChecks,
    },
    params.modulePlan,
    params.outcomes
  );
}

export async function generateLessonCoreWithAI(params: {
  brief: CourseBrief;
  modulePlan: CurriculumModulePlan;
  lessonPlan: {
    id: string;
    title: string;
    durationMinutes: number;
    purpose: string;
    keyTerms: string[];
    sourceSpecContext?: string;
  };
  lessonIndex: number;
  outcomes: LearningOutcomesPlan;
  sources: SourceDocument[];
  previousLessonSummaries?: string[];
  timeoutMs?: number;
  maxTokens?: number;
  deadlineAt?: number;
  provider?: AIProvider;
  model?: string;
  operationOverride?: string;
}): Promise<{ rawText: string; parsed: any }> {
  const modOutcomes = params.outcomes.moduleOutcomes.filter(
    o => o.moduleId === params.modulePlan.id
  );
  const courseOutcomeIds = params.outcomes.courseOutcomes.map(o => o.id);
  const fallbackOutcomeIds = Array.from(
    new Set([...modOutcomes.map(o => o.id), ...courseOutcomeIds])
  );
  const aiRule =
    params.brief.aiIntegrationMode === 'none'
      ? 'AI integration is DISABLED. Do NOT add generic AI tips.'
      : `AI Mode: ${params.brief.aiIntegrationMode} (${params.brief.aiIntegrationRequirements || 'Integrate relevant AI practices authentically'}).`;

  const specInputBlock = params.lessonPlan.sourceSpecContext?.trim()
    ? `\nTEMPLATE SPEC INPUTS FOR THIS LESSON (use purely as factual authoring input; expand into original teaching prose and NEVER paste bullets verbatim):\n${params.lessonPlan.sourceSpecContext.trim().slice(0, 1800)}\n`
    : '';
  const prevLessonsBlock = formatPreviousSummariesBlock(
    'EARLIER LESSONS ALREADY AUTHORED IN THIS MODULE',
    params.previousLessonSummaries
  );

  return executeWithBannedOutputGuard<any>({
    label: `Lesson "${params.lessonPlan.title}" (Core)`,
    checkToBeConfirmedInLearnerCopy: true,
    maxRetries: params.deadlineAt ? 1 : 2,
    deadlineAt: params.deadlineAt,
    runAttempt: async correctionNote => {
      const budgetRemaining = params.deadlineAt ? params.deadlineAt - Date.now() : 60000;
      const effectiveTimeout = Math.min(
        params.timeoutMs ?? 60000,
        Math.max(9000, budgetRemaining - 2000)
      );
      const res = await aiRouter.execute({
        operation: params.operationOverride || 'content.generate_lesson_core',
        provider: params.provider,
        model: params.model,
        taskCategory: 'long_form_content',
        responseFormat: 'json',
        timeoutMs: effectiveTimeout,
        maxTokens: params.maxTokens ?? 6000,
        systemInstruction: `You are a Principal Instructional Author writing Part 1 (Core Subject Explanation & Key Terminology) of a flagship lesson for "${params.brief.title}" (${params.brief.experienceLevel}, audience: "${params.brief.targetAudience}").
${aiRule}
PART 1 FOCUS (CORE TEACHING ESSAY & GLOSSARY):
- Write an authoritative, deep teaching essay (target 650–900 words in "explanation") formatted with four crisp Markdown subheadings:
  1. "### Why This Matters in Practice" (real South African workplace stakes)
  2. "### Core Framework & Operational Mechanics" (use ONLY frameworks supplied in brief/sources or genuinely established standards like NIST AI RMF, UNESCO Recommendation on AI Ethics, OECD AI Principles, ARB Code, POPIA; NEVER invent a model and call it "recognised" — label any bespoke teaching aid "Course Working Model (not an industry standard)")
  3. "### Step-by-Step Workplace Protocol" (clear numbered practitioner workflow or verification protocol)
  4. "### What Fails in Practice & Common Pitfalls" (diagnose 2–3 subtle practitioner traps and how to fix them)
- Include 3–5 concrete "keyTerminology" entries with precise domain definitions (12–30 words each).
- Audience Alignment: Match depth to "${params.brief.targetJobRoles || params.brief.targetAudience}". For non-technical/leadership roles, keep protocols strategic & operational rather than coding exercises.
- ${buildCompliancePackPromptBlock(params.brief)}
- ${buildDomainTechnicalAccuracyBlock(params.brief)}
- Anti-Fabrication: Never invent financial savings, percentages, ZAR amounts, time savings, or ROI multipliers unless cited [Source N] or explicitly labelled "Invented for illustration — not real data".
- Zero generic AI clichés ("delve into", "game-changer", "fast-paced world", "ever-evolving landscape") and ZERO placeholder phrases or "To Be Confirmed" / "Not Applicable." in learner-facing text.
- Cite supplied sources inline ([Source N]) and populate "sourceClaims" honestly ("VERIFIED", "NEEDS REVIEW", or "UNSUPPORTED").
${COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK}
Return ONLY valid JSON.`,
        prompt: `${correctionNote ? `${correctionNote}\n\n` : ''}Author Part 1 (Core Explanation + Key Terminology + Source Claims) for Lesson ${params.lessonIndex + 1} in Module ${params.modulePlan.order} ("${params.modulePlan.title}").
Course Domain: ${params.brief.industryDomain} | Purpose: ${params.brief.purpose}
Module Topics & Subtopics: ${JSON.stringify(params.modulePlan.topics)}
Lesson Plan: ${JSON.stringify({ id: params.lessonPlan.id, title: params.lessonPlan.title, durationMinutes: params.lessonPlan.durationMinutes, purpose: params.lessonPlan.purpose, keyTerms: params.lessonPlan.keyTerms })}${specInputBlock}${prevLessonsBlock}
Module Outcomes: ${JSON.stringify(modOutcomes.map(o => ({ id: o.id, code: o.code, statement: o.statement })))}
Template Context (authoring input only):
${summarizeTemplateFieldsForPrompt(params.brief)}
Sources: ${summarizeSourcesForPrompt(params.sources)}

Sample reference structure (unrelated Cold-Chain Logistics topic — replace completely with "${params.brief.industryDomain}" teaching for "${params.lessonPlan.title}"):
{
  "id": "les-content-${params.modulePlan.order}-${params.lessonIndex + 1}",
  "lessonPlanId": ${JSON.stringify(params.lessonPlan.id)},
  "outcomeIds": ${JSON.stringify(fallbackOutcomeIds)},
  "title": ${JSON.stringify(params.lessonPlan.title)},
  "durationMinutes": ${Number(params.lessonPlan.durationMinutes) || 35},
  "explanation": "### Why This Matters in Practice\n...\n### Core Framework & Operational Mechanics\n...\n### Step-by-Step Workplace Protocol\n...\n### What Fails in Practice & Common Pitfalls\n...",
  "keyTerminology": [
    { "term": "Thermal Excursion", "definition": "An unplanned temperature deviation outside the validated 2–8 °C cold-chain range during transit." }
  ],
  "sourceClaims": [
    { "id": "clm-${params.lessonIndex + 1}-1", "claim": "<string>", "sourceTitle": "<string>", "status": "NEEDS REVIEW" }
  ]
}`,
      });
      return { rawText: res.text, parsed: extractAndParseJSON<any>(res.text) };
    },
  });
}

export async function generateLessonPracticeWithAI(params: {
  brief: CourseBrief;
  modulePlan: CurriculumModulePlan;
  lessonPlan: {
    id: string;
    title: string;
    durationMinutes: number;
    purpose: string;
    keyTerms: string[];
    sourceSpecContext?: string;
  };
  lessonIndex: number;
  coreLesson: {
    explanation: string;
    keyTerminology: Array<{ term: string; definition: string }>;
  };
  sources: SourceDocument[];
  previousLessonSummaries?: string[];
  timeoutMs?: number;
  maxTokens?: number;
  deadlineAt?: number;
  provider?: AIProvider;
  model?: string;
}): Promise<{
  workedExamples: string[];
  guidedActivity: string;
  practicalApplication: string;
}> {
  const aiRelevant = detectAiToolsRelevantToLesson(
    `${params.lessonPlan.title} ${params.lessonPlan.purpose} ${params.coreLesson.explanation} ${params.lessonPlan.sourceSpecContext || ''}`,
    params.brief
  );
  const prevLessonsBlock = formatPreviousSummariesBlock(
    'EARLIER LESSONS ALREADY AUTHORED',
    params.previousLessonSummaries
  );
  const aiPracticeRequirements = aiRelevant
    ? `- BECAUSE AI TOOLS APPLY IN THIS LESSON:
  * Include AT LEAST 3 complete, parameterised, copy-pasteable prompt walk-throughs across "workedExamples" and "guidedActivity", each formatted explicitly starting with "Prompt:" (with [bracketed variables], clear Role, Context, Task, Constraints, Output Format, >= 15 words each) AND showing realistic expected AI output.
  * Include AT LEAST 1 flawed AI failure case (e.g., hallucinated stat, fabricated citation, bias, or prompt injection / PII leakage) contrasted with exact human verification and correction steps!`
    : `- Provide complete domain-authentic practitioner demonstrations with realistic workplace inputs and outputs.`;

  const { parsed } = await executeWithBannedOutputGuard<any>({
    label: `Lesson "${params.lessonPlan.title}" (Practice & Worked Examples)`,
    checkToBeConfirmedInLearnerCopy: true,
    maxRetries: params.deadlineAt ? 1 : 2,
    deadlineAt: params.deadlineAt,
    runAttempt: async correctionNote => {
      const budgetRemaining = params.deadlineAt ? params.deadlineAt - Date.now() : 60000;
      const effectiveTimeout = Math.min(
        params.timeoutMs ?? 60000,
        Math.max(8000, budgetRemaining - 2000)
      );
      const res = await aiRouter.execute({
        operation: 'content.generate_lesson_practice',
        provider: params.provider,
        model: params.model,
        taskCategory: 'long_form_content',
        responseFormat: 'json',
        timeoutMs: effectiveTimeout,
        maxTokens: params.maxTokens ?? 5000,
        systemInstruction: `You are a Principal Instructional Author writing Part 2 (Worked Examples, Guided Activity, and 48-Hour Practical Application) for Lesson "${params.lessonPlan.title}" inside "${params.brief.title}".
PART 2 STRICT CONTRACT:
1. "workedExamples": Array of AT LEAST 2 rich, concrete demonstrations (>= 40 words each), including complete input -> execution -> output steps AND a before-vs-after or flawed-output-vs-corrected-output contrast.
${aiPracticeRequirements}
2. "guidedActivity": Timed, hands-on classroom/self-paced exercise (>= 30 words) stating clear step-by-step instructions, a concrete learner deliverable (e.g. annotated checklist, audit memo, prompt scorecard), and explicit self-check criteria.
3. "practicalApplication": Distinct 48-hour on-the-job transfer task (>= 25 words) tailored to "${params.brief.targetJobRoles || params.brief.targetAudience}".
4. ZERO DUPLICATION: NEVER copy the same steps across workedExamples, guidedActivity, and practicalApplication, and NEVER repeat examples from the explanation essay or earlier lessons.
5. NEVER fabricate statistics/ZAR/ROI figures (label illustrative data "Invented for illustration — not real data") and NEVER include "To Be Confirmed" or "Not Applicable." in learner text.
${buildCompliancePackPromptBlock(params.brief)}
${COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK}
Return ONLY valid JSON.`,
        prompt: `${correctionNote ? `${correctionNote}\n\n` : ''}Author distinct workedExamples, guidedActivity, and practicalApplication for Lesson ${params.lessonIndex + 1}: "${params.lessonPlan.title}".${prevLessonsBlock}
Lesson Purpose: ${params.lessonPlan.purpose}
${params.lessonPlan.sourceSpecContext ? `Spec Input Notes: ${params.lessonPlan.sourceSpecContext.slice(0, 900)}\n` : ''}
Part 1 Core Concepts Already Covered (build practical exercises on top of these without repeating):
${params.coreLesson.explanation.slice(0, 1400)}
Key Terms: ${JSON.stringify(params.coreLesson.keyTerminology)}
Sources: ${summarizeSourcesForPrompt(params.sources)}

Return JSON:
{
  "workedExamples": [
    "<string: detailed worked demonstration 1>",
    "<string: detailed counter-example / flawed-output contrast demonstration 2>"
  ],
  "guidedActivity": "<string: timed hands-on exercise with explicit deliverable and self-check criteria>",
  "practicalApplication": "<string: distinct 48-hour workplace transfer protocol>"
}`,
      });
      return { rawText: res.text, parsed: extractAndParseJSON<any>(res.text) };
    },
  });

  return {
    workedExamples: Array.isArray(parsed?.workedExamples)
      ? parsed.workedExamples.map((x: any) => String(x || '').trim()).filter(Boolean)
      : [],
    guidedActivity: String(parsed?.guidedActivity || '').trim(),
    practicalApplication: String(parsed?.practicalApplication || '').trim(),
  };
}

export async function generateSingleLessonWithAI(params: {
  brief: CourseBrief;
  modulePlan: CurriculumModulePlan;
  lessonPlan: {
    id: string;
    title: string;
    durationMinutes: number;
    purpose: string;
    keyTerms: string[];
    sourceSpecContext?: string;
  };
  lessonIndex: number;
  outcomes: LearningOutcomesPlan;
  sources: SourceDocument[];
  previousLessonSummaries?: string[];
  enforceQualityContract?: boolean;
  timeoutMs?: number;
  deadlineAt?: number;
  provider?: AIProvider;
  model?: string;
  operationOverride?: string;
}): Promise<GeneratedLessonContent> {
  const modOutcomes = params.outcomes.moduleOutcomes.filter(
    o => o.moduleId === params.modulePlan.id
  );
  const courseOutcomeIds = params.outcomes.courseOutcomes.map(o => o.id);
  const fallbackOutcomeIds = Array.from(
    new Set([...modOutcomes.map(o => o.id), ...courseOutcomeIds])
  );

  // Part 1: Core subject explanation & terminology
  const { parsed: coreParsed } = await generateLessonCoreWithAI(params);

  // Backwards-compatible safeguard: if caller/test mocked a monolithic full-lesson response in Call 1
  // and didn't explicitly mandate split contract rewrites, return normalized directly without breaking single-mock tests.
  const hasMonolithicPayload =
    !params.enforceQualityContract &&
    Array.isArray(coreParsed?.workedExamples) &&
    coreParsed.workedExamples.length > 0 &&
    typeof coreParsed?.guidedActivity === 'string' &&
    coreParsed.guidedActivity.trim().length > 0 &&
    typeof coreParsed?.practicalApplication === 'string' &&
    coreParsed.practicalApplication.trim().length > 0;

  let combinedRaw = coreParsed;
  if (!hasMonolithicPayload) {
    const coreKeyTerms = Array.isArray(coreParsed?.keyTerminology)
      ? coreParsed.keyTerminology
      : [];
    // Part 2: Worked examples, prompt walkthroughs / AI failure cases, guided activity & 48h transfer
    const practiceParsed = await generateLessonPracticeWithAI({
      brief: params.brief,
      modulePlan: params.modulePlan,
      lessonPlan: params.lessonPlan,
      lessonIndex: params.lessonIndex,
      coreLesson: {
        explanation: String(coreParsed?.explanation || ''),
        keyTerminology: coreKeyTerms,
      },
      sources: params.sources,
      previousLessonSummaries: params.previousLessonSummaries,
      timeoutMs: params.timeoutMs,
      deadlineAt: params.deadlineAt,
      provider: params.provider,
      model: params.model,
    });
    combinedRaw = {
      ...coreParsed,
      workedExamples: practiceParsed.workedExamples,
      guidedActivity: practiceParsed.guidedActivity,
      practicalApplication: practiceParsed.practicalApplication,
    };
  }

  let normalized = normalizeLessonContentOutput(
    combinedRaw,
    params.modulePlan,
    params.lessonPlan,
    params.lessonIndex,
    fallbackOutcomeIds
  );

  // Enforce Lesson Quality Contract on split-generated lessons (at most ONE targeted auto-rewrite when time budget permits)
  const remainingForRepair = params.deadlineAt ? params.deadlineAt - Date.now() : 60000;
  if ((!hasMonolithicPayload || params.enforceQualityContract) && remainingForRepair >= 13000) {
    const contract = validateLessonQualityContract(normalized, params.brief);
    if (!contract.passed) {
      const { parsed: repairedRaw } = await executeWithBannedOutputGuard<any>({
        label: `Lesson "${params.lessonPlan.title}" contract repair`,
        checkToBeConfirmedInLearnerCopy: true,
        maxRetries: 1,
        deadlineAt: params.deadlineAt,
        runAttempt: async correctionNote => {
          const budgetNow = params.deadlineAt ? params.deadlineAt - Date.now() : 60000;
          const res = await aiRouter.execute({
            operation: 'content.regenerate',
            provider: params.provider,
            model: params.model,
            taskCategory: 'long_form_content',
            responseFormat: 'json',
            timeoutMs: Math.min(params.timeoutMs ?? 60000, Math.max(9000, budgetNow - 2000)),
            maxTokens: params.timeoutMs ? 4800 : 7000,
            systemInstruction: `You are repairing specific Quality Contract defects in a Stage 5 lesson for "${params.brief.title}".
CRITICAL RULE: Fix ONLY the listed violations while preserving all strong, compliant sections cleanly. NEVER include placeholders or "To Be Confirmed" / "Not Applicable." in learner-facing text. Return ONLY valid JSON matching the exact lesson schema.`,
            prompt: `${correctionNote ? `${correctionNote}\n\n` : ''}Fix ONLY these Quality Contract violations:
${contract.violations.map(v => `- ${v}`).join('\n')}

Current lesson JSON to repair:
${JSON.stringify(normalized)}

Return the complete repaired lesson JSON.`,
          });
          return { rawText: res.text, parsed: extractAndParseJSON<any>(res.text) };
        },
      });

      normalized = normalizeLessonContentOutput(
        {
          ...normalized,
          ...repairedRaw,
          id: normalized.id,
          lessonPlanId: normalized.lessonPlanId,
        },
        params.modulePlan,
        params.lessonPlan,
        params.lessonIndex,
        fallbackOutcomeIds
      );
    }
  }

  return {
    ...normalized,
    needsAuthoring: false,
    ...(params.lessonPlan.sourceSpecContext
      ? { sourceSpecContext: params.lessonPlan.sourceSpecContext }
      : {}),
  };
}

export async function generateModuleContentWithAI(params: {
  brief: CourseBrief;
  modulePlan: CurriculumModulePlan;
  allModules: CurriculumModulePlan[];
  outcomes: LearningOutcomesPlan;
  assessments: AssessmentItem[];
  sources: SourceDocument[];
  previousModuleSummaries?: string[];
  provider?: AIProvider;
  model?: string;
}): Promise<GeneratedModuleContent> {
  const scaffold = await generateModuleScaffoldWithAI({
    brief: params.brief,
    modulePlan: params.modulePlan,
    allModules: params.allModules,
    outcomes: params.outcomes,
    assessments: params.assessments,
    sources: params.sources,
    previousModuleSummaries: params.previousModuleSummaries,
    provider: params.provider,
    model: params.model,
  });

  const plannedLessons = Array.isArray(params.modulePlan.lessons) ? params.modulePlan.lessons : [];
  const generatedLessons: GeneratedLessonContent[] = [];
  const lessonSummaries: string[] = [];

  for (let idx = 0; idx < plannedLessons.length; idx++) {
    const lesson = await generateSingleLessonWithAI({
      brief: params.brief,
      modulePlan: params.modulePlan,
      lessonPlan: plannedLessons[idx],
      lessonIndex: idx,
      outcomes: params.outcomes,
      sources: params.sources,
      previousLessonSummaries: lessonSummaries,
      provider: params.provider,
      model: params.model,
    });
    generatedLessons.push(lesson);
    lessonSummaries.push(summarizeLessonForContext(lesson, idx));
  }

  return {
    ...scaffold,
    lessons: generatedLessons,
  };
}

/* ============================================================================
 * 8C. STAGE 5 COURSE INTRODUCTION GENERATOR
 * ============================================================================ */
export async function generateCourseIntroductionWithAI(params: {
  project: CourseProject;
  provider?: AIProvider;
  model?: string;
}): Promise<CourseIntroduction> {
  const b = params.project.brief;
  const modules = params.project.curriculum?.modules || [];
  const outcomes = params.project.outcomes?.courseOutcomes || [];
  const assessments = params.project.assessments;

  const { parsed } = await executeWithBannedOutputGuard<any>({
    label: 'Stage 5 course introduction',
    checkToBeConfirmedInLearnerCopy: false,
    runAttempt: async correctionNote => {
      const res = await aiRouter.execute({
        operation: 'content.generate_course_intro',
        provider: params.provider,
        model: params.model,
        taskCategory: 'long_form_content',
        responseFormat: 'json',
        timeoutMs: 36000,
        maxTokens: 2000,
        systemInstruction: `You are a Principal Instructional Designer authoring the structured Course Introduction for "${b.title}" (${b.industryDomain}).
CRITICAL QUALITY RULES:
1. Write a coherent, learner-ready programme orientation across 6 distinct sections: whyThisMatters (2-4 sentences framing workplace stakes without echoing title verbatim), intendedLearners, prerequisitesSummary, outcomesOverview, structureRoadmap, assessmentOverview.
2. NEVER simply echo the brief title or copy-paste the brief purpose verbatim in whyThisMatters — frame the genuine workplace need, risks, and operational stakes clearly.
3. Describe intendedLearners, prerequisitesSummary, outcomesOverview, structureRoadmap, and assessmentOverview accurately against the approved Curriculum, Outcomes, and Assessment settings without inventing unverified accreditation or pass-mark client approvals.
4. Keep prose crisp, commercially credible, and free of generic AI filler ("ever-evolving landscape", "game-changer", "delve into").
${COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK}
Return ONLY valid JSON.`,
        prompt: `${correctionNote ? `${correctionNote}\n\n` : ''}Author the 6-part Course Introduction for:
Title: ${b.title} (${b.code})
Domain: ${b.industryDomain}
Brief Purpose: ${b.purpose}
Workplace Problem: ${b.workplaceProblem}
Target Audience & Roles: ${b.targetAudience} (${b.targetJobRoles}) | Level: ${b.experienceLevel}
Prerequisites: ${b.prerequisites}
Duration: ${b.estimatedDuration}

Curriculum Modules:
${JSON.stringify(modules.map(m => ({ order: m.order, title: m.title, purpose: m.purpose })))}

Course Outcomes:
${JSON.stringify(outcomes.map(o => ({ code: o.code, statement: o.statement })))}

Assessment Overview:
Knowledge ${assessments?.knowledgeWeightPercent ?? 50}% / Practical ${assessments?.practicalWeightPercent ?? 50}%, Proposed Pass Mark ${assessments?.passRequirementPercent ?? 70}% (Confirmed: ${Boolean(assessments?.thresholdsConfirmed)})

Return JSON:
{
  "whyThisMatters": "<string>",
  "intendedLearners": "<string>",
  "prerequisitesSummary": "<string>",
  "outcomesOverview": "<string>",
  "structureRoadmap": "<string>",
  "assessmentOverview": "<string>"
}`,
      });
      return { rawText: res.text, parsed: extractAndParseJSON<any>(res.text) };
    },
  });

  return normalizeCourseIntroduction(parsed, params.project);
}

/* ============================================================================
 * 9. STAGE 5: SELECTIVE REGENERATION
 * ============================================================================ */
function cleanKeyTerminologyEntries(
  entries: GeneratedLessonContent['keyTerminology']
): GeneratedLessonContent['keyTerminology'] {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const genericDefRx =
    /^(?:domain term introduced|core concept defined|accurate,?\s*actionable|accurate domain definition|key concept|glossary term|to be (?:defined|confirmed|authored)|placeholder|definition pending)/i;
  const normalized = entries
    .map(kt => ({
      term: String(kt?.term || '').trim(),
      definition: String(kt?.definition || '').trim(),
      needsAuthoring: false,
    }))
    .filter(kt => kt.term.length > 0 && kt.definition.length > 0);
  const valid = normalized.filter(kt => {
    const normTerm = kt.term.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
    const normDef = kt.definition.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
    const words = kt.definition.split(/\s+/).filter(Boolean).length;
    return words >= 4 && normDef !== normTerm && !genericDefRx.test(kt.definition);
  });
  return valid.length > 0 ? valid : normalized;
}

function coerceScenarioAliases(raw: any): any {
  if (!raw || typeof raw !== 'object') return raw;
  const rawMistakes =
    raw.commonMistakes ?? raw.commonPitfalls ?? raw.pitfalls ?? raw.mistakes;
  const commonMistakes = Array.isArray(rawMistakes)
    ? rawMistakes
    : typeof rawMistakes === 'string'
    ? rawMistakes
        .split(/\n|;\s*/)
        .map(s => s.replace(/^[-*•\d.)\s]+/, '').trim())
        .filter(Boolean)
    : [];
  return {
    ...raw,
    situation: raw.situation || raw.context || raw.workplaceSituation || '',
    decisionPrompt: raw.decisionPrompt || raw.prompt || raw.question || '',
    modelDebrief: raw.modelDebrief || raw.debrief || raw.facilitatorDebrief || raw.modelAnswer || '',
    commonMistakes,
  };
}

function coerceCaseStudyAliases(raw: any): any {
  if (!raw || typeof raw !== 'object') return raw;
  return {
    ...raw,
    background: raw.background || raw.context || raw.overview || raw.narrative || '',
    facilitatorNotes: raw.facilitatorNotes || raw.modelAnalysis || raw.debriefNotes || '',
  };
}

export async function regenerateComponentWithAI(params: {
  project: CourseProject;
  targetType: 'lesson' | 'scenario' | 'case_study' | 'knowledge_check' | 'module';
  moduleId: string;
  targetId?: string;
  instruction?: string;
  ensureBlockerClearance?: boolean;
  timeoutMs?: number;
  deadlineAt?: number;
  provider?: AIProvider;
  model?: string;
}): Promise<{
  updatedItem: any;
  clearedBlockers?: boolean;
  remainingItemBlockers?: string[];
}> {
  const modPlan = params.project.curriculum.modules.find(m => m.id === params.moduleId);
  const modContent = params.project.content.modules.find(m => m.moduleId === params.moduleId);
  if (!modPlan || !modContent) {
    throw new Error('Target module not found.');
  }

  let currentItem: any = modContent;
  if (params.targetType === 'lesson') {
    currentItem = modContent.lessons.find(l => l.id === params.targetId);
  } else if (params.targetType === 'scenario') {
    currentItem = modContent.scenarios.find(s => s.id === params.targetId);
  } else if (params.targetType === 'case_study') {
    currentItem = modContent.workplaceCaseStudies.find(c => c.id === params.targetId);
  } else if (params.targetType === 'knowledge_check') {
    currentItem = modContent.knowledgeChecks.find(k => k.id === params.targetId);
  }

  if (params.targetType !== 'module' && !currentItem) {
    throw new Error(`Target ${params.targetType.replace('_', ' ')} not found in module.`);
  }

  const promptItem =
    params.targetType === 'module'
      ? {
          ...modContent,
          lessons: (modContent.lessons || []).map(l => ({
            ...l,
            explanation: String(l.explanation || '').slice(0, 900),
          })),
        }
      : currentItem;

  const targetMaxTokens =
    params.targetType === 'lesson'
      ? 2400
      : params.targetType === 'module'
        ? 4200
        : 1200;

  const effectiveTargetId = currentItem?.id || params.targetId || '';
  const initialItemBlockers =
    params.targetType !== 'module' && effectiveTargetId
      ? getRemainingBlockersForStage5Target(params.project, {
          targetType: params.targetType,
          moduleId: params.moduleId,
          targetId: effectiveTargetId,
        })
      : [];

  const blockerBriefing =
    initialItemBlockers.length > 0
      ? `\nCRITICAL BLOCKERS CURRENTLY FAILING ON THIS ITEM (YOUR OUTPUT MUST RESOLVE ALL OF THESE):\n${initialItemBlockers
          .map(
            (b, i) =>
              `${i + 1}. [${b.rule}] ${b.description}${
                b.recommendedFix ? ` Required fix: ${b.recommendedFix}` : ''
              }`
          )
          .join('\n')}\n`
      : '';

  const normalizeCandidate = (rawUpdated: any): any => {
    if (params.targetType === 'knowledge_check') {
      return normalizeKnowledgeCheckItem(
        { ...rawUpdated, id: currentItem?.id || params.targetId || rawUpdated?.id },
        params.targetId || `kc-${modPlan.order}-1`,
        currentItem?.outcomeCode || 'MLO-1'
      );
    }
    if (params.targetType === 'scenario') {
      const coerced = coerceScenarioAliases(rawUpdated);
      return normalizeScenarioContent(
        {
          ...coerced,
          id: currentItem?.id || params.targetId || rawUpdated?.id,
          needsAuthoring: false,
        },
        params.targetId || `sc-${modPlan.order}-1`
      );
    }
    if (params.targetType === 'case_study') {
      const coerced = coerceCaseStudyAliases(rawUpdated);
      return normalizeCaseStudyContent(
        {
          ...coerced,
          id: currentItem?.id || params.targetId || rawUpdated?.id,
          needsAuthoring: false,
        },
        params.targetId || `cs-${modPlan.order}-1`
      );
    }
    if (params.targetType === 'lesson') {
      const modOutcomes = (params.project.outcomes?.moduleOutcomes || []).filter(
        o => o.moduleId === modPlan.id
      );
      const lessonPlanMatch =
        modPlan.lessons.find(l => l.id === currentItem?.lessonPlanId) || {
          id: currentItem?.lessonPlanId || currentItem?.id || 'les-1',
          title: currentItem?.title || rawUpdated?.title || 'Lesson',
          durationMinutes: Number(currentItem?.durationMinutes) || 35,
        };
      const lessonIndex = Math.max(
        0,
        modContent.lessons.findIndex(l => l.id === (currentItem?.id || params.targetId))
      );
      const normalizedLesson = normalizeLessonContentOutput(
        {
          ...rawUpdated,
          id: currentItem?.id || params.targetId || rawUpdated?.id,
          lessonPlanId: currentItem?.lessonPlanId || rawUpdated?.lessonPlanId,
          needsAuthoring: false,
        },
        modPlan,
        lessonPlanMatch,
        lessonIndex,
        modOutcomes.map(o => o.id)
      );
      return {
        ...normalizedLesson,
        keyTerminology: cleanKeyTerminologyEntries(normalizedLesson.keyTerminology),
        needsAuthoring: false,
      };
    }
    return rawUpdated;
  };

  const evaluateCandidateBlockers = (candidate: any) => {
    if (params.targetType === 'module' || !effectiveTargetId) return [];
    const simulated = applyRegeneratedStage5ItemToProject(params.project, {
      targetType: params.targetType,
      moduleId: params.moduleId,
      targetId: effectiveTargetId,
      updatedItem: candidate,
    });
    return getRemainingBlockersForStage5Target(simulated, {
      targetType: params.targetType,
      moduleId: params.moduleId,
      targetId: effectiveTargetId,
    });
  };

  const runSingleGeneration = async (extraCorrectionNote?: string) => {
    const { parsed: rawUpdated } = await executeWithBannedOutputGuard<any>({
      label: `regenerate ${params.targetType}`,
      checkToBeConfirmedInLearnerCopy: true,
      maxRetries: params.deadlineAt ? 1 : 2,
      deadlineAt: params.deadlineAt,
      runAttempt: async correctionNote => {
        const combinedCorrection = [extraCorrectionNote, correctionNote].filter(Boolean).join('\n\n');
        const budgetRemaining = params.deadlineAt ? params.deadlineAt - Date.now() : 32000;
        const res = await aiRouter.execute({
          operation: 'content.regenerate',
          provider: params.provider,
          model: params.model,
          responseFormat: 'json',
          maxTokens: targetMaxTokens,
          timeoutMs: Math.min(params.timeoutMs ?? 32000, Math.max(8000, budgetRemaining - 2000)),
          systemInstruction: `You are regenerating ONLY a single ${params.targetType} inside "${params.project.brief.title}" (${params.project.brief.industryDomain}).
Preserve exact IDs and approved curriculum alignment. Do NOT modify course metadata or unrelated modules. NEVER leave placeholder strings, template stubs, or "To Be Confirmed" / "Not Applicable." inside learner-facing text.
- If regenerating a knowledge_check, provide 4 distinct plausible workplace options without "All/None of the above", a valid 0-based correctIndex, and diagnostic explanation showing why each distractor fails.
- If regenerating a lesson, write structured authoritative teaching prose (>= 450 words, strictly > 350 words minimum, with ### subheadings covering Why This Matters, Core Framework & Mechanics, Step-by-Step Protocol, and What Fails in Practice), include at least 2 distinct workedExamples (including a before-vs-after or counter-example), complete domain-accurate keyTerminology definitions (>= 8 words each, never generic filler), a timed guidedActivity, and a distinct 48-hour practicalApplication. NEVER repeat the same wording (> 60% overlap) across explanation, workedExamples, practicalApplication, and guidedActivity.
- If regenerating a case_study, write a rich background narrative paragraph (>= 50 words, strictly >= 20 words minimum), named stakeholders, factual or explicitly labelled hypothetical data points, 3 analysisQuestions, and thorough facilitatorNotes.
- If regenerating a scenario, provide realistic role, objective, constraints, situation (>= 25 words), challenge, decisionPrompt (>= 10 words), decisionOptions, recommendedAction, modelDebrief (>= 25 words), commonMistakes (array of at least 2 concrete practitioner mistakes, each >= 8 words), and keyTakeaway.
- Use ONLY frameworks supplied in brief/sources or verifiable standards (e.g. NIST AI RMF, UNESCO Recommendation on AI Ethics, OECD AI Principles, ARB Code, POPIA); label any bespoke teaching sequence "Course Working Model (not an industry standard)".
- Mark any unverified example percentages, ZAR amounts, time savings, or ROI figures "Invented for illustration — not real data".
${buildDomainTechnicalAccuracyBlock(params.project.brief)}
${buildCompliancePackPromptBlock(params.project.brief)}
${COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK}
Return ONLY valid JSON matching the exact schema of the target object.`,
          prompt: `${combinedCorrection ? `${combinedCorrection}\n\n` : ''}Course Brief: ${params.project.brief.title} | Audience: ${params.project.brief.targetAudience} | Level: ${params.project.brief.experienceLevel}
Module ${modPlan.order}: ${modPlan.title}
Developer Revision Request: ${params.instruction || 'Elevate depth, verifiable frameworks, practical realism, worked examples, and alignment to module outcomes to 10/10 executive workshop standard.'}${blockerBriefing}
Current ${params.targetType} JSON to improve (preserve "id"):
${JSON.stringify(promptItem, null, 2)}

Return the improved JSON object ONLY.`,
        });
        return { rawText: res.text, parsed: extractAndParseJSON<any>(res.text) };
      },
    });
    return normalizeCandidate(rawUpdated);
  };

  let bestItem = await runSingleGeneration();
  let bestBlockers = evaluateCandidateBlockers(bestItem);

  if (
    params.ensureBlockerClearance &&
    bestBlockers.length > 0 &&
    params.targetType !== 'module' &&
    (!params.deadlineAt || params.deadlineAt - Date.now() >= 10000)
  ) {
    const correctionFeedback = `PREVIOUS REGENERATION STILL FAILED CRITICAL BLOCKER VALIDATION. YOU MUST FIX EVERY ISSUE BELOW:\n${bestBlockers
      .map(
        (b, i) =>
          `${i + 1}. ${b.rule}: ${b.description}${
            b.recommendedFix ? ` -> ${b.recommendedFix}` : ''
          }`
      )
      .join('\n')}\nEnsure your new JSON strictly clears every rule above (e.g. lessons MUST have >= 420 words in "explanation", distinct non-overlapping sections, and >= 6-word definitions in keyTerminology; scenarios MUST include situation >= 15 words, decisionPrompt >= 8 words, modelDebrief >= 15 words, and commonMistakes with >= 2 detailed entries; case studies MUST have background >= 40 words).`;
    try {
      const retryItem = await runSingleGeneration(correctionFeedback);
      const retryBlockers = evaluateCandidateBlockers(retryItem);
      const currentWords =
        params.targetType === 'lesson'
          ? String(bestItem?.explanation || '').split(/\s+/).filter(Boolean).length
          : 0;
      const retryWords =
        params.targetType === 'lesson'
          ? String(retryItem?.explanation || '').split(/\s+/).filter(Boolean).length
          : 0;
      if (
        retryBlockers.length < bestBlockers.length ||
        (retryBlockers.length === bestBlockers.length && retryWords > currentWords)
      ) {
        bestItem = retryItem;
        bestBlockers = retryBlockers;
      }
    } catch {
      // Preserve bestItem from attempt 1 if retry encounters a transient provider error
    }
  }

  return {
    updatedItem: bestItem,
    clearedBlockers: bestBlockers.length === 0,
    remainingItemBlockers: bestBlockers.map(b => `${b.rule}: ${b.description}`),
  };
}

/* ============================================================================
 * 9B. WORD TEMPLATE IMPORT STUB AUTO-EXPANSION
 * ============================================================================ */
export async function expandTemplateStubsWithAI(params: {
  project: CourseProject;
  expansionQueue: TemplateImportExpansionStub[];
  provider?: AIProvider;
  model?: string;
}): Promise<{
  updatedContent: CourseProject['content'];
  expandedCount: number;
  remainingNeedsAuthoring: TemplateImportExpansionStub[];
  clearedLessonPlanIds: string[];
  errors: string[];
  lastError?: any;
}> {
  const deadlineAt = Date.now() + 45000;
  const nextContent: CourseProject['content'] = JSON.parse(
    JSON.stringify(
      params.project.content || {
        modules: [],
        generationHistory: [],
        approval: { approved: false },
      }
    )
  );
  nextContent.modules = Array.isArray(nextContent.modules) ? nextContent.modules : [];
  let expandedCount = 0;
  const remainingNeedsAuthoring: TemplateImportExpansionStub[] = [];
  const clearedLessonPlanIds = new Set<string>();
  const errors: string[] = [];
  let lastError: any;
  const keyTermQueueByMod = new Map<string, TemplateImportExpansionStub[]>();

  const ensureModContent = (modPlan: CurriculumModulePlan): GeneratedModuleContent => {
    const existing = nextContent.modules.find(
      m => m.moduleId === modPlan.id || m.moduleNumber === modPlan.order
    );
    if (existing) {
      if (existing.moduleId !== modPlan.id) {
        existing.moduleId = modPlan.id;
      }
      return existing;
    }
    const modOutcomes = (params.project.outcomes?.moduleOutcomes || []).filter(
      o => o.moduleId === modPlan.id
    );
    const created: GeneratedModuleContent = {
      id: generateUniqueId('cm'),
      moduleId: modPlan.id,
      moduleNumber: modPlan.order,
      title: modPlan.title,
      introduction: modPlan.purpose || `${modPlan.title} workplace learning module.`,
      learningObjectives: modOutcomes.map(o => `${o.code}: ${o.statement}`),
      lessons: [],
      scenarios: [],
      workplaceCaseStudies: [],
      knowledgeChecks: [],
      summary: '',
      furtherLearningResources: [],
      editStatus: 'ai_draft',
    };
    nextContent.modules.push(created);
    return created;
  };

  const queue = params.expansionQueue || [];
  for (let qIdx = 0; qIdx < queue.length; qIdx++) {
    const stub = queue[qIdx];
    if (stub.targetType === 'key_term') {
      const arr = keyTermQueueByMod.get(stub.moduleId) || [];
      arr.push(stub);
      keyTermQueueByMod.set(stub.moduleId, arr);
      continue;
    }

    if (Date.now() > deadlineAt - 8000) {
      remainingNeedsAuthoring.push(stub);
      continue;
    }

    const modPlan = (params.project.curriculum?.modules || []).find(
      m => m.id === stub.moduleId || m.order === stub.moduleOrder
    );
    if (!modPlan) {
      remainingNeedsAuthoring.push(stub);
      continue;
    }
    const modContent = ensureModContent(modPlan);

    try {
      if (stub.targetType === 'lesson') {
        const idx = modContent.lessons.findIndex(
          l =>
            l.id === stub.targetId ||
            l.lessonPlanId === stub.targetId ||
            l.title.toLowerCase() === stub.title.toLowerCase()
        );
        const existingLesson = idx >= 0 ? modContent.lessons[idx] : undefined;
        const planIdx = modPlan.lessons.findIndex(
          l =>
            l.id === (existingLesson?.lessonPlanId || stub.targetId) ||
            l.title.toLowerCase() === stub.title.toLowerCase()
        );
        const lessonPlan =
          (planIdx >= 0 ? modPlan.lessons[planIdx] : modPlan.lessons[0]) || {
            id: existingLesson?.lessonPlanId || stub.targetId,
            title: stub.title,
            durationMinutes: existingLesson?.durationMinutes || 35,
            purpose: existingLesson?.sourceSpecContext || stub.templateFieldContext || stub.title,
            keyTerms: (existingLesson?.keyTerminology || []).map(k => k.term),
            sourceSpecContext: stub.templateFieldContext || existingLesson?.sourceSpecContext,
          };

        const priorLessonSummaries = modContent.lessons
          .filter(l => !l.needsAuthoring && l.id !== existingLesson?.id && l.explanation?.trim().length > 80)
          .map((l, i) => summarizeLessonForContext(l, i));

        const expandedLesson = await generateSingleLessonWithAI({
          brief: params.project.brief,
          modulePlan: modPlan,
          lessonPlan: {
            ...lessonPlan,
            sourceSpecContext:
              stub.templateFieldContext ||
              lessonPlan.sourceSpecContext ||
              existingLesson?.sourceSpecContext,
          },
          lessonIndex: planIdx >= 0 ? planIdx : Math.max(0, idx),
          outcomes: params.project.outcomes,
          sources: params.project.sources || [],
          previousLessonSummaries: priorLessonSummaries,
          timeoutMs: 22000,
          deadlineAt,
          provider: params.provider,
          model: params.model,
          operationOverride: 'templates.expand_stubs',
        });

        const resolvedPlanId = existingLesson?.lessonPlanId || lessonPlan.id;
        const finalLesson: GeneratedLessonContent = {
          ...expandedLesson,
          id: existingLesson?.id || expandedLesson.id,
          lessonPlanId: resolvedPlanId,
          needsAuthoring: false,
        };
        if (idx >= 0) {
          modContent.lessons[idx] = finalLesson;
        } else {
          modContent.lessons.push(finalLesson);
        }
        if (resolvedPlanId) {
          clearedLessonPlanIds.add(resolvedPlanId);
        }
        expandedCount++;
      } else if (stub.targetType === 'scenario') {
        const scIdx = modContent.scenarios.findIndex(
          s => s.id === stub.targetId || s.title === stub.title
        );
        if (scIdx < 0) {
          remainingNeedsAuthoring.push(stub);
          continue;
        }
        const workingProject: CourseProject = {
          ...params.project,
          content: nextContent,
        };
        const { updatedItem } = await regenerateComponentWithAI({
          project: workingProject,
          targetType: 'scenario',
          moduleId: modPlan.id,
          targetId: modContent.scenarios[scIdx].id,
          instruction: `Expand this imported scenario stub using the full brief and template field context (${stub.templateFieldContext || modPlan.purpose}). Provide realistic role, objective, constraints, concrete situation, challenge, decisionPrompt, decisionOptions, recommendedAction, modelDebrief, commonMistakes, and keyTakeaway.`,
          timeoutMs: 20000,
          deadlineAt,
          provider: params.provider,
          model: params.model,
        });
        modContent.scenarios[scIdx] = {
          ...updatedItem,
          needsAuthoring: false,
        };
        expandedCount++;
      } else if (stub.targetType === 'case_study') {
        const csIdx = modContent.workplaceCaseStudies.findIndex(
          c => c.id === stub.targetId || c.title === stub.title
        );
        if (csIdx < 0) {
          remainingNeedsAuthoring.push(stub);
          continue;
        }
        const workingProject: CourseProject = {
          ...params.project,
          content: nextContent,
        };
        const { updatedItem } = await regenerateComponentWithAI({
          project: workingProject,
          targetType: 'case_study',
          moduleId: modPlan.id,
          targetId: modContent.workplaceCaseStudies[csIdx].id,
          instruction: `Expand this imported case study stub using the full brief and template field context (${stub.templateFieldContext || modPlan.purpose}). Provide a multi-sentence narrative background paragraph (>= 60 words), named stakeholders, dataPoints (explicitly labelled hypothetical if fictional), 3 incisive analysisQuestions, and thorough facilitatorNotes.`,
          timeoutMs: 20000,
          deadlineAt,
          provider: params.provider,
          model: params.model,
        });
        modContent.workplaceCaseStudies[csIdx] = {
          ...updatedItem,
          needsAuthoring: false,
        };
        expandedCount++;
      }
    } catch (err: any) {
      lastError = err;
      errors.push(`${stub.title}: ${String(err?.message || 'AI expansion failed')}`);
      remainingNeedsAuthoring.push(stub);
    }
  }

  for (const [modId, termStubs] of keyTermQueueByMod.entries()) {
    if (Date.now() > deadlineAt - 6000) {
      remainingNeedsAuthoring.push(...termStubs);
      continue;
    }
    const modPlan = (params.project.curriculum?.modules || []).find(
      m => m.id === modId || termStubs.some(s => s.moduleOrder === m.order)
    );
    if (!modPlan) {
      remainingNeedsAuthoring.push(...termStubs);
      continue;
    }
    const modContent = ensureModContent(modPlan);

    try {
      const { parsed } = await executeWithBannedOutputGuard<{ definitions: Array<{ term: string; definition: string }> }>({
        label: `Module ${modPlan.order} key terms`,
        checkToBeConfirmedInLearnerCopy: true,
        maxRetries: 1,
        deadlineAt,
        runAttempt: async correctionNote => {
          const budgetRemaining = Math.max(7000, deadlineAt - Date.now() - 2000);
          const res = await aiRouter.execute({
            operation: 'templates.expand_stubs',
            provider: params.provider,
            model: params.model,
            responseFormat: 'json',
            maxTokens: 1200,
            timeoutMs: Math.min(20000, budgetRemaining),
            systemInstruction: `Author clear, domain-specific glossary definitions (15–35 words each, free of placeholder text) for terms inside "${params.project.brief.title}" (${params.project.brief.industryDomain}). Return ONLY valid JSON.`,
            prompt: `${correctionNote ? `${correctionNote}\n\n` : ''}Module ${modPlan.order}: ${modPlan.title} (${modPlan.purpose})
Terms needing definitions: ${JSON.stringify(termStubs.map(t => ({ term: t.title, context: t.templateFieldContext })))}

Return JSON:
{
  "definitions": [
    { "term": "<string>", "definition": "<string>" }
  ]
}`,
          });
          return { rawText: res.text, parsed: extractAndParseJSON<any>(res.text) };
        },
      });
      const defs = Array.isArray(parsed?.definitions) ? parsed.definitions : [];
      const defMap = new Map(
        defs
          .filter(d => d?.term && d?.definition)
          .map(d => [String(d.term).trim().toLowerCase(), String(d.definition).trim()])
      );
      for (const lesson of modContent.lessons || []) {
        for (const kt of lesson.keyTerminology || []) {
          const matchDef = defMap.get(kt.term.trim().toLowerCase());
          if (matchDef) {
            kt.definition = matchDef;
            kt.needsAuthoring = false;
            defMap.delete(kt.term.trim().toLowerCase());
            expandedCount++;
          }
        }
      }
      if (defMap.size > 0 && modContent.lessons?.[0]) {
        const targetLesson = modContent.lessons[0];
        targetLesson.keyTerminology = targetLesson.keyTerminology || [];
        for (const stub of termStubs) {
          const k = stub.title.trim().toLowerCase();
          const matchDef = defMap.get(k);
          if (matchDef) {
            targetLesson.keyTerminology.push({
              term: stub.title.trim(),
              definition: matchDef,
              needsAuthoring: false,
            });
            defMap.delete(k);
            expandedCount++;
          }
        }
      }
    } catch (err: any) {
      lastError = err;
      errors.push(`Key terms M${modPlan.order}: ${String(err?.message || 'AI expansion failed')}`);
      remainingNeedsAuthoring.push(...termStubs);
    }
  }

  return {
    updatedContent: nextContent,
    expandedCount,
    remainingNeedsAuthoring,
    clearedLessonPlanIds: Array.from(clearedLessonPlanIds),
    errors,
    ...(lastError ? { lastError } : {}),
  };
}

/* ============================================================================
 * 10. COURSE COPILOT (PROPOSED DIFFS ONLY — NEVER SILENT MUTATION)
 * ============================================================================ */
export async function processCopilotChatWithAI(params: {
  project: CourseProject;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  userMessage: string;
  selectedTextContext?: SelectedTextContext;
  activeModuleId?: string;
  auditFindings?: {
    blockingErrors?: Array<{
      id: string;
      stage?: number;
      moduleNumber?: number;
      lessonId?: string;
      rule: string;
      affectedSection?: string;
      description: string;
      recommendedFix?: string;
    }>;
    warnings?: Array<{
      id: string;
      stage?: number;
      moduleNumber?: number;
      lessonId?: string;
      rule: string;
      affectedSection?: string;
      description: string;
      recommendedFix?: string;
    }>;
  };
  provider?: AIProvider;
  model?: string;
}): Promise<{
  reply: string;
  proposedChanges: Array<{
    id: string;
    targetType:
      | 'outcome'
      | 'lesson'
      | 'scenario'
      | 'case_study'
      | 'knowledge_check'
      | 'assessment_item'
      | 'curriculum_module'
      | 'module_content'
      | 'brief_note';
    targetId?: string;
    moduleId?: string;
    moduleNumber?: number;
    stageHint?: 1 | 2 | 3 | 4 | 5 | 6 | 7;
    executionMode?: 'direct' | 'confirm';
    title: string;
    rationale: string;
    beforePreview?: string;
    afterPreview: string;
    patchPayload: Record<string, any>;
    status: 'pending';
  }>;
}> {
  const activeStage = params.project.currentStage;
  const activeModId = params.activeModuleId || params.selectedTextContext?.moduleId;
  const isSelectionFocused = Boolean(params.selectedTextContext?.text?.trim());
  const targetStage = params.selectedTextContext?.stage || activeStage;
  const msgLower = String(params.userMessage || '').toLowerCase();

  // Prefer client-computed real audit findings (computed on uncompacted project before stripping lesson text)
  const rawAudit =
    params.auditFindings &&
    (Array.isArray(params.auditFindings.blockingErrors) ||
      Array.isArray(params.auditFindings.warnings))
      ? {
          blockingErrors: params.auditFindings.blockingErrors || [],
          warnings: params.auditFindings.warnings || [],
        }
      : runStructuralAndConsistencyAudit(params.project);

  const isBlockerOrQaIntent =
    /\b(blocker|blockers|blocking|critical|qa|warning|warnings|audit|fix|resolve|issue|issues|fail|failing|readiness|error|errors)\b/i.test(
      msgLower
    );
  const isSourceIntent = /\b(source|sources|reference|references|document|documents|citation|citations|verify|uploaded)\b/i.test(
    msgLower
  );
  const isAssessmentIntent = /\b(assessment|assessments|mcq|question|questions|rubric|quiz|stage\s*4|weighting|pass\s*mark)\b/i.test(
    msgLower
  );
  const isOutcomeIntent = /\b(outcome|outcomes|clo|mlo|bloom|stage\s*3|alignment)\b/i.test(msgLower);
  const mentionedModuleMatch = msgLower.match(/\b(?:module|mod|m)\s*(\d+)\b/i);
  const mentionedModuleNumber = mentionedModuleMatch ? Number(mentionedModuleMatch[1]) : undefined;

  const compactAuditFindings = {
    blockingErrors: rawAudit.blockingErrors.slice(0, 6).map(b => ({
      id: b.id,
      stage: b.stage,
      moduleNumber: b.moduleNumber,
      lessonId: b.lessonId,
      rule: String(b.rule || '').slice(0, 80),
      affectedSection: String(b.affectedSection || '').slice(0, 90),
      description: String(b.description || '').slice(0, 140),
      recommendedFix: String(b.recommendedFix || '').slice(0, 110),
    })),
    warnings: rawAudit.warnings.slice(0, isBlockerOrQaIntent ? 6 : 4).map(w => ({
      id: w.id,
      stage: w.stage,
      moduleNumber: w.moduleNumber,
      lessonId: w.lessonId,
      rule: String(w.rule || '').slice(0, 80),
      affectedSection: String(w.affectedSection || '').slice(0, 90),
      description: String(w.description || '').slice(0, 120),
    })),
    totalBlockingErrors: rawAudit.blockingErrors.length,
    totalWarnings: rawAudit.warnings.length,
  };

  // Identify only modules referenced by active findings or user prompt to stay well under Groq 8K/6K TPM ceilings
  const referencedModNumbers = new Set<number>();
  if (mentionedModuleNumber) referencedModNumbers.add(mentionedModuleNumber);
  for (const finding of [...compactAuditFindings.blockingErrors, ...compactAuditFindings.warnings]) {
    if (typeof finding.moduleNumber === 'number') {
      referencedModNumbers.add(finding.moduleNumber);
    }
  }
  const referencedLessonIds = new Set<string>(
    [...compactAuditFindings.blockingErrors, ...compactAuditFindings.warnings]
      .map(f => f.lessonId)
      .filter((id): id is string => Boolean(id))
  );

  const briefHeader = {
    title: params.project.brief.title,
    code: params.project.brief.code,
    domain: params.project.brief.industryDomain,
    audience: params.project.brief.targetAudience,
    level: params.project.brief.experienceLevel,
    duration: params.project.brief.estimatedDuration,
    metadataLocked: params.project.brief.metadataLocked,
  };

  const compactContext = isSelectionFocused
    ? {
        stage: targetStage,
        brief: briefHeader,
        ...(targetStage === 2
          ? {
              curriculumModules: params.project.curriculum.modules.map(m => ({
                id: m.id,
                order: m.order,
                title: m.title,
              })),
            }
          : {}),
        ...(targetStage === 3
          ? {
              outcomes: [
                ...params.project.outcomes.courseOutcomes,
                ...params.project.outcomes.moduleOutcomes,
              ]
                .slice(0, 16)
                .map(o => ({
                  id: o.id,
                  code: o.code,
                  scope: o.scope,
                  moduleId: o.moduleId,
                  statement: (o.statement || '').slice(0, 110),
                })),
            }
          : {}),
        ...(targetStage === 4
          ? {
              assessments: params.project.assessments.items.slice(0, 12).map(a => ({
                id: a.id,
                moduleId: a.moduleId,
                title: a.title,
                type: a.type,
              })),
            }
          : {}),
        ...(targetStage === 5
          ? {
              contentModules: params.project.content.modules
                .filter(cm => !activeModId || cm.moduleId === activeModId)
                .slice(0, 2)
                .map(cm => ({
                  id: cm.id,
                  moduleId: cm.moduleId,
                  moduleNumber: cm.moduleNumber,
                  title: cm.title,
                  lessons: cm.lessons.map(l => ({
                    id: l.id,
                    title: l.title,
                    explanationExcerpt: (l.explanation || '').slice(0, 140),
                  })),
                  scenarios: cm.scenarios.map(s => ({ id: s.id, title: s.title })),
                  caseStudies: cm.workplaceCaseStudies.map(c => ({ id: c.id, title: c.title })),
                  knowledgeChecks: cm.knowledgeChecks.slice(0, 5).map(k => ({
                    id: k.id,
                    outcomeCode: k.outcomeCode,
                    question: (k.question || '').slice(0, 80),
                  })),
                })),
            }
          : {}),
        activeAuditFindings: compactAuditFindings,
        sources: (params.project.sources || []).slice(0, 2).map(s => ({
          id: s.id,
          title: s.title,
          status: s.verificationStatus,
          excerpt: (s.summary || s.extractedText || '').slice(0, 220),
        })),
      }
    : isBlockerOrQaIntent
    ? {
        stage: activeStage,
        brief: briefHeader,
        activeAuditFindings: compactAuditFindings,
        ...(params.project.latestQA
          ? {
              latestQASummary: {
                verdict: params.project.latestQA.verdict,
                weightedScore: params.project.latestQA.weightedScore,
                blockingErrors: (params.project.latestQA.blockingErrors || []).slice(0, 4).map(e => ({
                  id: e.id,
                  stage: e.stage,
                  rule: String(e.rule || '').slice(0, 70),
                  affectedSection: String(e.affectedSection || '').slice(0, 80),
                })),
              },
            }
          : {}),
        ...(compactAuditFindings.blockingErrors.some(b => b.stage === 3) || isOutcomeIntent
          ? {
              outcomes: [
                ...params.project.outcomes.courseOutcomes,
                ...params.project.outcomes.moduleOutcomes,
              ]
                .slice(0, 14)
                .map(o => ({
                  id: o.id,
                  code: o.code,
                  moduleId: o.moduleId,
                  bloomLevel: o.bloomLevel,
                  statement: (o.statement || '').slice(0, 100),
                })),
            }
          : {}),
        ...(compactAuditFindings.blockingErrors.some(b => b.stage === 4) || isAssessmentIntent
          ? {
              assessments: params.project.assessments.items.slice(0, 10).map(a => ({
                id: a.id,
                moduleId: a.moduleId,
                title: a.title,
                type: a.type,
                outcomeIds: (a.outcomeIds || []).slice(0, 4),
              })),
            }
          : {}),
        contentModules: params.project.content.modules
          .filter(
            cm =>
              referencedModNumbers.size === 0 ||
              referencedModNumbers.has(cm.moduleNumber) ||
              cm.moduleId === activeModId
          )
          .slice(0, 4)
          .map(cm => ({
            id: cm.id,
            moduleId: cm.moduleId,
            moduleNumber: cm.moduleNumber,
            title: cm.title,
            lessons: cm.lessons
              .filter(
                l =>
                  referencedLessonIds.size === 0 ||
                  referencedLessonIds.has(l.id) ||
                  Boolean(l.needsAuthoring) ||
                  referencedModNumbers.has(cm.moduleNumber)
              )
              .slice(0, 5)
              .map(l => ({
                id: l.id,
                title: l.title,
                needsAuthoring: Boolean(l.needsAuthoring),
                explanationExcerpt: (l.explanation || '').slice(0, 140),
              })),
            scenarios: cm.scenarios.slice(0, 3).map(s => ({ id: s.id, title: s.title })),
            caseStudies: cm.workplaceCaseStudies.slice(0, 3).map(c => ({ id: c.id, title: c.title })),
            knowledgeChecks: cm.knowledgeChecks.slice(0, 4).map(k => ({
              id: k.id,
              outcomeCode: k.outcomeCode,
              question: (k.question || '').slice(0, 70),
            })),
          })),
        ...(isSourceIntent
          ? {
              sources: (params.project.sources || []).slice(0, 3).map(s => ({
                id: s.id,
                title: s.title,
                status: s.verificationStatus,
                excerpt: (s.summary || s.extractedText || '').slice(0, 260),
              })),
            }
          : {
              sourceCount: (params.project.sources || []).length,
            }),
      }
    : {
        stage: activeStage,
        brief: {
          ...briefHeader,
          purpose: (params.project.brief.purpose || '').slice(0, 180),
        },
        courseIntroduction: params.project.content.courseIntroduction
          ? {
              present: true,
              whyThisMatters: (params.project.content.courseIntroduction.whyThisMatters || '').slice(0, 100),
            }
          : { present: false },
        curriculumModules: params.project.curriculum.modules.slice(0, 8).map(m => ({
          id: m.id,
          order: m.order,
          title: m.title,
          lessonCount: m.lessons.length,
        })),
        outcomes: [
          ...params.project.outcomes.courseOutcomes,
          ...params.project.outcomes.moduleOutcomes,
        ]
          .slice(0, isOutcomeIntent ? 20 : 12)
          .map(o => ({
            id: o.id,
            code: o.code,
            moduleId: o.moduleId,
            bloomLevel: o.bloomLevel,
            statement: (o.statement || '').slice(0, 95),
          })),
        ...(isAssessmentIntent || activeStage === 4
          ? {
              assessments: params.project.assessments.items.slice(0, 12).map(a => ({
                id: a.id,
                moduleId: a.moduleId,
                title: a.title,
                type: a.type,
                outcomeIds: (a.outcomeIds || []).slice(0, 4),
              })),
            }
          : {
              assessmentCount: params.project.assessments.items.length,
            }),
        contentModules: params.project.content.modules
          .filter(
            cm =>
              mentionedModuleNumber
                ? cm.moduleNumber === mentionedModuleNumber
                : !activeModId || cm.moduleId === activeModId
          )
          .slice(0, 2)
          .map(cm => ({
            id: cm.id,
            moduleId: cm.moduleId,
            moduleNumber: cm.moduleNumber,
            title: cm.title,
            lessons: cm.lessons.slice(0, 6).map(l => ({
              id: l.id,
              title: l.title,
              explanationExcerpt: (l.explanation || '').slice(0, 140),
            })),
            scenarios: cm.scenarios.slice(0, 3).map(s => ({ id: s.id, title: s.title })),
            caseStudies: cm.workplaceCaseStudies.slice(0, 3).map(c => ({ id: c.id, title: c.title })),
            knowledgeChecks: cm.knowledgeChecks.slice(0, 4).map(k => ({
              id: k.id,
              outcomeCode: k.outcomeCode,
              question: (k.question || '').slice(0, 75),
            })),
          })),
        activeAuditFindings: compactAuditFindings,
        sources: (params.project.sources || [])
          .slice(0, isSourceIntent ? 4 : 2)
          .map(s => ({
            id: s.id,
            title: s.title,
            status: s.verificationStatus,
            excerpt: (s.summary || s.extractedText || '').slice(0, isSourceIntent ? 320 : 180),
          })),
      };

  const historyText = params.messages
    .slice(-4)
    .map(m => `[${m.role.toUpperCase()}]: ${String(m.content || '').slice(0, 240)}`)
    .join('\n');

  const selectedBlock = params.selectedTextContext?.text
    ? `\nSELECTED TEXT:\n- Stage ${params.selectedTextContext.stage}${params.selectedTextContext.moduleNumber ? ` M${params.selectedTextContext.moduleNumber}` : ''} (${params.selectedTextContext.sectionLabel || 'Active Stage'})\n- Action: ${params.selectedTextContext.action || 'custom'}\n"""\n${params.selectedTextContext.text.slice(0, 900)}\n"""\n`
    : '';

  const res = await aiRouter.execute({
    operation: 'copilot.chat',
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    maxTokens: isSelectionFocused ? 1100 : 1500,
    timeoutMs: 32000,
    systemInstruction: `You are the eStudy Course Copilot (senior instructional design partner).
RULES:
1. Ground answers in ACTIVE COURSE CONTEXT (brief, outcomes, assessments, Stage 5 items, activeAuditFindings, and sources). Cite uploaded sources by title when excerpts exist.
2. Never silently mutate course content. Emit concrete edits in "proposedChanges" using EXACT IDs from context so Accept & Apply works deterministically:
   - outcome (stageHint 3): targetId=outcome.id; patchPayload {statement, actionVerb, bloomLevel, workplacePerformance}
   - lesson (stageHint 5): targetId=lesson.id, moduleId, moduleNumber; patchPayload {title, explanation, practicalApplication, guidedActivity, workedExamples, outcomeIds}
   - module_content (stageHint 5): moduleId & moduleNumber for {introduction, summary, learningObjectives} OR targetId="course-intro" for {whyThisMatters, intendedLearners, prerequisitesSummary, outcomesOverview, structureRoadmap, assessmentOverview}
   - scenario (stageHint 5): targetId=scenario.id, moduleId, moduleNumber; patchPayload {title, situation, challenge, decisionPrompt, modelDebrief, keyTakeaway, recommendedAction}
   - case_study (stageHint 5): targetId=caseStudy.id, moduleId, moduleNumber; patchPayload {title, background, analysisQuestions, facilitatorNotes}
   - knowledge_check (stageHint 5): targetId=kc.id, moduleId, moduleNumber; patchPayload {question, options, correctIndex, explanation, outcomeCode}
   - assessment_item (stageHint 4): targetId=assessment.id; patchPayload {title, instructions, promptOrQuestion, modelAnswer, markingGuide, outcomeIds}
   - curriculum_module (stageHint 2) or brief_note (stageHint 1; preserve locked metadata).
3. Keep "proposedChanges" focused (max 4 highest-priority actionable items per reply) with non-empty patchPayload values. If fixing blockers, prioritize activeAuditFindings.blockingErrors first.
4. For read-only Stage 6/7 UI copy, explain the action needed and return "proposedChanges": [].
Return ONLY valid JSON.`,
    prompt: `ACTIVE COURSE CONTEXT:
${JSON.stringify(compactContext)}
${selectedBlock}
RECENT CHAT:
${historyText}

USER REQUEST:
${params.userMessage}

Return JSON:
{
  "reply": "Clear, concise instructional design response citing exact Stages/Modules/Sources",
  "proposedChanges": [
    {
      "id": "prop-${Date.now()}",
      "targetType": "outcome | lesson | module_content | scenario | case_study | knowledge_check | assessment_item | curriculum_module | brief_note",
      "targetId": "exact id from context",
      "moduleId": "exact moduleId if applicable",
      "moduleNumber": 1,
      "stageHint": 5,
      "executionMode": "confirm",
      "title": "Short change title",
      "rationale": "Why this resolves the issue",
      "beforePreview": "Optional current snippet",
      "afterPreview": "Proposed updated text",
      "patchPayload": { "explanation": "..." },
      "status": "pending"
    }
  ]
}`,
  });

  return parseCopilotChatResult(res.text, activeStage);
}

export function parseCopilotChatResult(rawText: string, activeStage: WorkflowStage) {
  const parsed = extractAndParseJSON<any>(rawText);
  const stageFallbackByType: Record<string, 1 | 2 | 3 | 4 | 5 | 6 | 7> = {
    brief_note: 1,
    curriculum_module: 2,
    outcome: 3,
    assessment_item: 4,
    lesson: 5,
    module_content: 5,
    scenario: 5,
    case_study: 5,
    knowledge_check: 5,
  };
  return {
    reply: parsed.reply || 'Here are my instructional design recommendations.',
    proposedChanges: Array.isArray(parsed.proposedChanges)
      ? parsed.proposedChanges.map((p: any) => {
          const rawType = String(p.targetType || '').trim();
          const normalizedType =
            rawType === 'course_introduction' || rawType === 'courseIntroduction'
              ? 'module_content'
              : rawType;
          const patchPayload =
            p.patchPayload && typeof p.patchPayload === 'object' ? p.patchPayload : {};
          const targetId =
            rawType === 'course_introduction' || rawType === 'courseIntroduction'
              ? p.targetId || 'course-intro'
              : p.targetId;
          return {
            ...p,
            targetType: normalizedType,
            targetId,
            patchPayload,
            id: p.id || generateUniqueId('prop'),
            executionMode: p.executionMode === 'direct' ? 'direct' : 'confirm',
            stageHint:
              p.stageHint && p.stageHint >= 1 && p.stageHint <= 7
                ? p.stageHint
                : stageFallbackByType[normalizedType] || activeStage,
            status: 'pending' as const,
          };
        })
      : [],
  };
}

/* ============================================================================
 * 11. EXTRACT REUSABLE TEMPLATE FROM UPLOADED DOCUMENT
 * ============================================================================ */
export async function extractTemplateFromDocumentWithAI(params: {
  fileName: string;
  extractedText: string;
  provider?: AIProvider;
  model?: string;
}): Promise<Partial<CourseTemplate>> {
  const res = await aiRouter.execute({
    operation: 'templates.extract',
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    maxTokens: 2400,
    timeoutMs: 32000,
    systemInstruction: `You are an instructional-design template architect.
Analyse the uploaded document and convert its structure into a reusable eStudy V2 CourseTemplate with modular sections, placeholders ({{...}}), and required/optional field flags.
Return ONLY valid JSON.`,
    prompt: `Extract a reusable course template from "${params.fileName}":
${params.extractedText.slice(0, 9000)}

Return JSON:
{
  "name": "Template Name",
  "category": "Category",
  "description": "What programmes this template supports",
  "version": "v1.0",
  "defaultAiMode": "optional",
  "qualityRules": ["Quality rule 1", "Quality rule 2"],
  "sections": [
    {
      "id": "sec-1",
      "title": "Section Title",
      "description": "Section purpose",
      "required": true,
      "order": 1,
      "fields": [
        {
          "id": "fld-1",
          "key": "fieldKey",
          "label": "Field Label",
          "placeholder": "{{Insert ...}}",
          "fieldType": "textarea",
          "required": true,
          "helpText": "Guidance for course developer"
        }
      ]
    }
  ]
}`,
  });

  return extractAndParseJSON(res.text);
}

/* ============================================================================
 * 12. NEW COURSE COPILOT: DRAFT BRIEF, TEMPLATE PLACEHOLDERS & MODULE OUTLINE
 * ============================================================================ */
export async function draftCourseFromCopilotPromptWithAI(params: {
  prompt: string;
  template?: CourseTemplate;
  currentBrief?: Partial<CourseBrief>;
  currentModules?: CurriculumModulePlan[];
  messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  provider?: AIProvider;
  model?: string;
}): Promise<{
  reply: string;
  brief: Partial<CourseBrief>;
  suggestedModuleCount: number;
  modules: CurriculumModulePlan[];
  suggestedFollowUps: string[];
}> {
  const templateFields = (params.template?.sections || []).flatMap(sec =>
    sec.fields.map(f => ({
      key: f.key,
      label: f.label,
      placeholder: f.placeholder,
      required: f.required,
      helpText: f.helpText || '',
    }))
  );

  const historyText = (params.messages || [])
    .slice(-8)
    .map(m => `[${m.role.toUpperCase()}]: ${m.content}`)
    .join('\n');

  const res = await aiRouter.execute({
    operation: 'copilot.draft_course',
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    maxTokens: 2600,
    timeoutMs: 36000,
    systemInstruction: `You are the eStudy Course Copilot — helping instructional designers and first-time course creators turn a plain-language course idea into a complete, well-structured Stage 1 Course Brief, template placeholder values, and starter module outline.

CRITICAL RULES:
1. Fill ALL relevant Stage 1 Brief fields clearly and specifically for the user's requested subject — NEVER leave generic "{{...}}" placeholder strings in any output field.
2. Fill EVERY template field key listed under TEMPLATE FIELDS inside "brief.templateFieldValues" with domain-specific, practical instructional content matching that field's label/purpose.
3. If the user asks for a specific number of modules (e.g. "6 modules"), generate EXACTLY that number of detailed starter modules in "modules" (with topics and lessons). Otherwise generate an optimal 4 to 6 modules suited to the subject and duration.
4. Honesty & Metadata Integrity:
   - Never fabricate official SAQA/QCTO qualification IDs, SETA accreditation claims, client policies, approved AI tool lists, AI ethics frameworks, or unverified legislation.
   - Suggest a sensible provisional Course Code (e.g. "EST-GENAI-101") and mark "code", "nqfLevel", "setaSaqaQcto", "popiaGdpr", "industryLegislation", "approvedAiTools", and "aiEthicsFramework" honestly as "to_be_confirmed" or "requires_sme_validation" (or "not_applicable" where not applicable, e.g. "financialLiteracyBenchmark": "not_applicable" for non-financial courses) in "fieldStatuses".
   - Use "Entry / Foundational", "Intermediate", "Advanced", or "Executive / Specialist" for "experienceLevel".
   - Use "none", "optional", or "core" for "aiIntegrationMode" strictly based on whether AI belongs in the course subject.
${COMPLIANCE_ANTI_FABRICATION_PROMPT_BLOCK}
5. If "CURRENT DRAFT BRIEF" already has user-entered values, preserve them unless the user's latest prompt explicitly asks to change or refine them.
Return ONLY valid JSON.`,
    prompt: `USER PROMPT:
${params.prompt}

SELECTED TEMPLATE: ${params.template?.name || 'eStudy Master Course Generation Template v9.0'} (defaultAiMode: ${params.template?.defaultAiMode || 'optional'})
TEMPLATE FIELDS TO POPULATE IN brief.templateFieldValues:
${JSON.stringify(templateFields, null, 2)}

CURRENT DRAFT BRIEF (refine/complete any missing or requested fields):
${JSON.stringify(params.currentBrief || {}, null, 2)}

CONVERSATION HISTORY:
${historyText || 'None'}

Return JSON matching this structure (types shown in angle brackets; replace all descriptors with concrete domain-specific content):
{
  "reply": "<string: concise summary of the drafted course brief and modules>",
  "brief": {
    "title": "<string>",
    "code": "EST-SUBJ-101",
    "industryDomain": "<string>",
    "purpose": "<string>",
    "workplaceProblem": "<string>",
    "targetAudience": "<string>",
    "targetJobRoles": "<string>",
    "experienceLevel": "Entry / Foundational | Intermediate | Advanced | Executive / Specialist",
    "prerequisites": "<string>",
    "estimatedDuration": "<string>",
    "language": "English (South African Context)",
    "learningRequirements": "<string>",
    "subjectTopicsInput": "<string: newline-separated topics>",
    "aiIntegrationMode": "none | optional | core",
    "aiIntegrationRequirements": "<string>",
    "templateFieldValues": {
      "fieldKeyFromTemplate": "<string>"
    },
    "fieldStatuses": {
      "title": "confirmed",
      "code": "to_be_confirmed",
      "estimatedDuration": "to_be_confirmed"
    }
  },
  "suggestedModuleCount": 6,
  "modules": [
    {
      "id": "mod-1",
      "order": 1,
      "title": "<string>",
      "qctoModuleType": "Standard Module",
      "purpose": "<string>",
      "objectives": ["<string>"],
      "competencies": ["<string>"],
      "topics": [
        { "id": "top-1-1", "title": "<string>", "subtopics": ["<string>"] }
      ],
      "lessons": [
        { "id": "les-1-1", "title": "<string>", "durationMinutes": 35, "purpose": "<string>", "keyTerms": ["<string>"] }
      ]
    }
  ],
  "suggestedFollowUps": [
    "Make it beginner-friendly with hands-on exercises",
    "Adjust duration to 12 hours and add POPIA governance",
    "Tailor examples for South African retail teams"
  ]
}`,
  });

  const parsed = extractAndParseJSON<any>(res.text);
  const rawModules = Array.isArray(parsed.modules) ? parsed.modules : [];
  const modules: CurriculumModulePlan[] = rawModules.map((m: any, idx: number) => ({
    id: m.id || generateUniqueId(`mod-${idx + 1}`),
    order: idx + 1,
    title: m.title || `Module ${idx + 1}`,
    qctoModuleType: m.qctoModuleType || 'Standard Module',
    purpose: m.purpose || '',
    objectives: Array.isArray(m.objectives) ? m.objectives : [],
    competencies: Array.isArray(m.competencies) ? m.competencies : [],
    topics: Array.isArray(m.topics) ? m.topics : [],
    lessons: Array.isArray(m.lessons) ? m.lessons : [],
  }));

  return {
    reply: parsed.reply || 'I have drafted the Course Brief fields, template placeholders, and starter modules based on your prompt.',
    brief: parsed.brief || {},
    suggestedModuleCount: Number(parsed.suggestedModuleCount) || modules.length || 4,
    modules,
    suggestedFollowUps: Array.isArray(parsed.suggestedFollowUps)
      ? parsed.suggestedFollowUps.slice(0, 3)
      : [],
  };
}

/* ============================================================================
 * 13. TEMPLATE COPILOT: CREATE OR REFINE A CUSTOM COURSE TEMPLATE FROM PROMPT
 * ============================================================================ */
function toSafeCamelKey(raw: string, fallbackIndex: number): string {
  const cleaned = String(raw || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9\s_]/g, ' ')
    .trim()
    .split(/[\s_]+/)
    .filter(Boolean);
  if (cleaned.length === 0) return `customField${fallbackIndex}`;
  return cleaned
    .map((word, idx) =>
      idx === 0
        ? word.toLowerCase()
        : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
    )
    .join('')
    .replace(/^[0-9]+/, 'f');
}

export async function generateOrRefineTemplateWithCopilotAI(params: {
  prompt: string;
  currentTemplate?: Partial<CourseTemplate> | null;
  messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  provider?: AIProvider;
  model?: string;
}): Promise<{
  reply: string;
  template: CourseTemplate;
  suggestedFollowUps: string[];
}> {
  const historyText = (params.messages || [])
    .slice(-8)
    .map(m => `[${m.role.toUpperCase()}]: ${m.content}`)
    .join('\n');

  const isRefining = Boolean(params.currentTemplate && params.currentTemplate.name);

  const res = await aiRouter.execute({
    operation: 'templates.copilot_draft',
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    maxTokens: 2600,
    timeoutMs: 36000,
    systemInstruction: `You are the eStudy Template Copilot — a senior instructional-design architect who designs reusable, Word-downloadable CourseTemplates for the eStudy Master Course Builder.

CRITICAL DESIGN RULES:
1. Note that eStudy's Stage 1 Core Course Brief ALREADY collects Course Title, Course Code, Industry Domain, Target Audience, Job Roles, Experience Level, Duration, Purpose, Workplace Problem, Mandatory Topics, AI Integration Mode, and NQF/SETA fields. Do NOT waste template sections repeating those generic brief fields — focus template sections and fields on the domain-specific instructional, regulatory, assessment, operational, or lab architecture unique to the user's request!
2. Build a comprehensive, practical, domain-tailored CourseTemplate with 3 to 6 logical sections and 2 to 5 fields per section (unless the user explicitly asks for more or fewer sections/fields).
3. Every field MUST have:
   - unique camelCase "key" (no spaces or special characters)
   - clear "label"
   - actionable placeholder formatted strictly as "[INSERT: SPECIFIC GUIDANCE]" (e.g. "[INSERT: APPLICABLE SANS STANDARDS OR WORKPLACE SOPS]") so it renders in the eStudy Master v9.0 Word callout boxes and cleanly parses back on upload
   - "fieldType": one of "text", "textarea", "select", "list", or "boolean"
   - "required": boolean
   - "helpText": concise instruction for the course author
   - "options": string array ONLY when fieldType is "select"
4. Include 3 to 6 domain-specific "qualityRules" that QA & authors must enforce when building courses with this template.
5. Set "defaultAiMode" to "none", "optional", or "core" based on the template domain.
6. ${
      isRefining
        ? 'You are REFINING the provided CURRENT TEMPLATE. Preserve existing sections and fields that do not conflict with the user instruction while applying all requested additions, removals, or edits.'
        : 'You are creating a BRAND NEW template tailored closely to the user prompt.'
    }
7. Never fabricate official SAQA/QCTO qualification IDs or unverified statutory registration claims.
Return ONLY valid JSON.`,
    prompt: `USER REQUEST:
${params.prompt}

${
  isRefining
    ? `CURRENT TEMPLATE TO REFINE:
${JSON.stringify(params.currentTemplate, null, 2)}`
    : 'MODE: Create a brand-new reusable CourseTemplate.'
}

CONVERSATION HISTORY:
${historyText || 'None'}

Return JSON matching this exact schema:
{
  "reply": "Clear 2-3 sentence summary explaining the template created or updated, its key sections, and how an author fills it in.",
  "template": {
    "name": "Descriptive Template Name",
    "category": "e.g. Technical / Engineering, Compliance & Governance, Corporate Enablement, Healthcare, Vocational Skills",
    "description": "1-2 sentence explanation of the programmes this template supports and what standards it enforces.",
    "version": "v1.0",
    "defaultAiMode": "optional",
    "qualityRules": [
      "Quality assurance rule 1",
      "Quality assurance rule 2",
      "Quality assurance rule 3"
    ],
    "sections": [
      {
        "title": "Section Title (without leading number prefix)",
        "description": "What this section captures and why it matters.",
        "required": true,
        "fields": [
          {
            "key": "uniqueCamelCaseKey",
            "label": "Field Label",
            "placeholder": "[INSERT: SPECIFIC AUTHOR PROMPT]",
            "fieldType": "textarea",
            "required": true,
            "helpText": "Brief author guidance",
            "options": []
          }
        ]
      }
    ]
  },
  "suggestedFollowUps": [
    "Add a practical workplace assessment rubric section",
    "Include South African NQF / SETA alignment fields",
    "Make safety & verification fields mandatory"
  ]
}`,
  });

  const parsed = extractAndParseJSON<any>(res.text);
  const rawTpl = parsed?.template && typeof parsed.template === 'object' ? parsed.template : parsed;
  const now = new Date().toISOString();
  const baseStamp = Date.now();
  const usedKeys = new Set<string>();
  const allowedTypes = new Set(['text', 'textarea', 'select', 'list', 'boolean']);

  const rawSections = Array.isArray(rawTpl?.sections) ? rawTpl.sections : [];
  const sections = rawSections.map((sec: any, sIdx: number) => {
    const rawFields = Array.isArray(sec?.fields) ? sec.fields : [];
    const fields = rawFields.map((fld: any, fIdx: number) => {
      let candidateKey = toSafeCamelKey(fld?.key || fld?.label, sIdx * 10 + fIdx + 1);
      while (usedKeys.has(candidateKey)) {
        candidateKey = `${candidateKey}${fIdx + 2}`;
      }
      usedKeys.add(candidateKey);

      const rawType = String(fld?.fieldType || 'textarea').toLowerCase();
      const fieldType = (allowedTypes.has(rawType) ? rawType : 'textarea') as
        | 'text'
        | 'textarea'
        | 'select'
        | 'list'
        | 'boolean';

      const rawPlaceholder = String(fld?.placeholder || '').trim();
      const labelStr = String(fld?.label || `Field ${fIdx + 1}`).trim();
      const placeholder = /^\[INSERT\b/i.test(rawPlaceholder)
        ? rawPlaceholder
        : `[INSERT: ${(rawPlaceholder.replace(/^\{\{|\}\}$/g, '') || labelStr).toUpperCase()}]`;

      const options =
        fieldType === 'select' && Array.isArray(fld?.options)
          ? fld.options.map((o: any) => String(o).trim()).filter(Boolean)
          : undefined;

      return {
        id: String(fld?.id || `fld-${baseStamp}-${sIdx + 1}-${fIdx + 1}`),
        key: candidateKey,
        label: labelStr,
        placeholder,
        fieldType,
        required: Boolean(fld?.required),
        helpText: fld?.helpText ? String(fld.helpText).trim() : undefined,
        ...(options && options.length > 0 ? { options } : {}),
      };
    });

    const cleanTitle = String(sec?.title || `Section ${sIdx + 1}`)
      .trim()
      .replace(/^\d+\.\s*/, '');

    return {
      id: String(sec?.id || `sec-${baseStamp}-${sIdx + 1}`),
      title: `${sIdx + 1}. ${cleanTitle}`,
      description: String(sec?.description || '').trim(),
      required: sec?.required !== undefined ? Boolean(sec.required) : sIdx === 0,
      order: sIdx + 1,
      fields,
    };
  });

  const aiModeRaw = String(rawTpl?.defaultAiMode || 'optional').toLowerCase();
  const defaultAiMode: 'none' | 'optional' | 'core' =
    aiModeRaw === 'none' || aiModeRaw === 'core' ? aiModeRaw : 'optional';

  const qualityRules = Array.isArray(rawTpl?.qualityRules)
    ? rawTpl.qualityRules.map((r: any) => String(r).trim()).filter(Boolean)
    : ['Verify all metadata, statutory standards, and learning outcome alignment before export.'];

  const preservedId =
    isRefining && params.currentTemplate?.id && !params.currentTemplate?.isSystemReference
      ? String(params.currentTemplate.id)
      : `tpl-custom-${baseStamp}`;

  const template: CourseTemplate = {
    id: preservedId,
    name: String(rawTpl?.name || 'Custom AI-Designed Template').trim(),
    category: String(rawTpl?.category || 'Custom').trim(),
    description: String(
      rawTpl?.description || 'Reusable custom instructional-design template created with Template Copilot.'
    ).trim(),
    version: String(rawTpl?.version || 'v1.0').trim(),
    isSystemReference: false,
    defaultAiMode,
    qualityRules:
      qualityRules.length > 0
        ? qualityRules
        : ['Verify all metadata, statutory standards, and learning outcome alignment before export.'],
    sections,
    createdAt:
      isRefining && params.currentTemplate?.createdAt
        ? String(params.currentTemplate.createdAt)
        : now,
    updatedAt: now,
  };

  return {
    reply:
      String(parsed?.reply || '').trim() ||
      `Created "${template.name}" with ${template.sections.length} structured sections ready to edit, save, or download as Word (.docx).`,
    template,
    suggestedFollowUps: Array.isArray(parsed?.suggestedFollowUps)
      ? parsed.suggestedFollowUps.map((s: any) => String(s).trim()).filter(Boolean).slice(0, 3)
      : [],
  };
}

