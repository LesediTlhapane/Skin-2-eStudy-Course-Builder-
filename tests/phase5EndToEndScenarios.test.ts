import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDomainTechnicalAccuracyBlock,
  isTechnicalMLDomain,
  POPIA_SECTION_LOOKUP,
  resolveCompliancePackForBrief,
} from '../src/data/compliancePacks.js';
import { DEFAULT_QA_WEIGHTS, SYSTEM_TEMPLATES } from '../src/data/templates.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import { evaluateCourseQAWithAI } from '../src/server/ai/qaEngineServer.js';
import {
  designAssessmentsWithAI,
  expandTemplateStubsWithAI,
  generateModuleContentWithAI,
  generateOutcomesWithAI,
  generateSingleLessonWithAI,
} from '../src/server/ai/stageTasks.js';
import { parseFilledTemplateTextDeterministically } from '../src/server/ai/templateRoundTrip.js';
import { computeFullAlignmentReport, detectOutcomeGrammarIssues } from '../src/utils/alignmentHelpers.js';
import {
  validateAssessmentStrategyContract,
  validateLessonQualityContract,
} from '../src/utils/aiOutputValidation.js';
import {
  runPreExportCompletenessCheck,
  runStructuralAndConsistencyAudit,
} from '../src/utils/courseValidation.js';
import {
  buildDeliverableDocxDocument,
  buildDeliverableHtmlDocument,
  hasUnverifiedSourcesForExport,
} from '../src/utils/exportDeliverables.js';
import { buildScorm12ZipEntries } from '../src/utils/scormExport.js';
import { buildCourseProjectFromParsedTemplate } from '../src/utils/templateDocx.js';
import {
  detectPlaceholderOrDuplicateContent,
  runDomainQualityChecks,
} from '../src/utils/validationChecks.js';
import type { CourseProject, QAEvaluationReport } from '../src/types.js';
import { buildSampleCourseProject } from './helpers/testFixtures.js';

function makeShortSentenceFiller(prefix: string, count = 215): string {
  const sentences: string[] = [];
  for (let i = 0; i < count; i += 10) {
    const chunk = Array.from({ length: Math.min(10, count - i) }, (_, j) => `${prefix}${i + j}`).join(' ');
    sentences.push(`Practitioners apply ${chunk} daily.`);
  }
  return sentences.join(' ');
}

function buildModule1MarketingExplanation(): string {
  const uniqueFiller = makeShortSentenceFiller('promptCheck', 215);
  return [
    '### Why Prompt Discipline Matters in Campaign Copywriting',
    'South African brand and copy teams use large language models to draft seasonal headlines and summaries. Language models do not produce calibrated confidence scores and can emit fabricated citations unless teams enforce verification gates.',
    '### Structuring Parameterised Prompts & Redacting Personal Identifiers',
    'Follow the NIST AI RMF governance cycle by stripping customer names, mobile numbers, ID numbers, and billing histories before prompting. Under POPIA (SME to verify), Section 11(1)(a)–(f) permits processing only under defined lawful bases such as s11(1)(f) legitimate interests. Marketing workflows must respect Copyright Act IP rules alongside platform AI disclosure terms. Content is provided for educational purposes only and does not constitute formal legal advice (SME to verify).',
    '### Step-by-Step Source Verification & Fact-Checking Routine',
    'Every campaign draft passes a three-step verification protocol before launch. Reviewers match quantitative claims to primary approved client briefs, mark unverified figures for SME sign-off, and log revisions cleanly.',
    '### Mitigating Prompt Injection & Consumer-Tool Leakage',
    'Untrusted web scrapes pasted into prompt windows can trigger prompt injection overrides. Teams prevent leakage by disabling public model retention, restricting inputs to approved briefs, and requiring human sign-off.',
    uniqueFiller,
  ].join('\n\n');
}

function buildModule2MarketingExplanation(): string {
  const uniqueFiller = makeShortSentenceFiller('consentAudit', 215);
  return [
    '### Direct Marketing Consent Rules Across Channels',
    'Outbound promotional email, SMS, and messaging campaigns in South Africa carry strict statutory duties. Under POPIA Section 69, Consumer Protection Act (CPA) Section 11, and ECTA Section 45 (SME to verify), marketers enforce strict rules. Teams contrast opt-in consent for cold prospects, immediate cost-free opt-out links on every campaign, and double opt-in logs.',
    '### Lawful Grounds, Fairness & Non-Deceptive Advertising',
    'Beyond Section 11(1)(a)–(f) lawful bases including s11(1)(f) legitimate interests, leads enforce the ARB Code of Advertising Practice. Synthetic visuals and AI-written testimonials never fabricate before-and-after clinical or financial outcomes. Bias checks ensure targeting respects inclusive South African representation. Educational purposes only; does not constitute formal legal advice (SME to verify).',
    '### Auditable List Suppression & Unsubscribe Architecture',
    'Before exporting approved segments into campaign dispatchers, CRM coordinators check active suppression registers cleanly. Teams inspect unsubscribe webhook logs and display clear synthetic-media disclosure badges on manipulated visuals.',
    '### Escalating Automated Complaints & Human Oversight',
    'When automated classifiers triage refund requests or formal complaints, POPIA Section 71 principles guide team governance. Urgent customer disputes route directly to trained human reviewers rather than silent automated rejections.',
    uniqueFiller,
  ].join('\n\n');
}

function buildCompliantMarketingExplanation(seed: string, includePopiaCoverage = true): string {
  const complianceClause = includePopiaCoverage
    ? 'Under POPIA (SME to verify), Section 11(1)(a)–(f) establishes lawful grounds including s11(1)(f) legitimate interests (distinct from s11(1)(c) legal obligations). Electronic direct marketing under POPIA Section 69, Consumer Protection Act (CPA) Section 11, and ECTA Section 45 requires clear opt-in consent for new prospects, immediate cost-free opt-out links in every campaign, and double opt-in logging for auditable governance. All advertising claims must comply with the ARB Code of Advertising Practice, respect Copyright Act IP boundaries, and carry clear synthetic-media AI disclosure. All regulatory content here is provided for educational purposes only and does not constitute formal legal advice (SME to verify).'
    : 'Practitioners verify every claim against primary source documents prior to external release.';

  const core = [
    `### Operational Context for ${seed}`,
    `${seed} guides South African marketing practitioners to turn generative tools into verifiable, brand-safe outputs. Language models do not produce calibrated confidence scores and can fabricate convincing citations unless teams enforce structured verification gates before publication.`,
    `### Verification Workflow & Governance Controls`,
    `Begin every drafting cycle under the NIST AI RMF governance discipline: define the approved campaign objective, strip personal identifiers before entering prompts, inspect claims against verified primary sources, and require accountable human sign-off prior to dispatch. ${complianceClause}`,
  ].join('\n\n');

  const uniqueFiller = Array.from(
    { length: 240 },
    (_, i) => `${seed.toLowerCase().replace(/[^a-z0-9]/g, '')}Token${i}`
  ).join(' ');

  return `${core}\n\n${uniqueFiller}`;
}

function buildCompliantMarketingPractice(seed: string) {
  return {
    workedExamples: [
      `${seed} Briefing Walkthrough — Prompt: Act as a South African copy editor for [BrandName]. Draft a 90-word launch email for [ProductLine] using only facts from [ApprovedBrief] while excluding all customer personal data and adding an immediate opt-out footer. Output: Verified 88-word promotional draft noting opt-in governance.`,
      `${seed} Failure Analysis — Prompt: Act as a research assistant. Summarise [RegulationTopic] using [SourceBrief] and flag unverified stats as [VERIFY]. Flawed AI Output: The draft produced a hallucination with a fabricated citation claiming uplift (Invented for illustration — not real data) and invented an unverified exemption claim. Correction & Human Review: Reject the fabricated citation, strip unverified metrics, cite confirmed primary sources, and log human sign-off. Revised Prompt: Audit [DraftCopy] for [Channel]; isolate every numerical or statutory claim lacking [Source N] or "(SME to verify)".`,
    ],
    guidedActivity:
      `${seed} 20-minute review checklist: Apply verification Prompt: Review [CampaignCopy] for [AudienceSegment] against [BrandChecklist] and list unsupported claims or missing opt-out notices. Produce an annotated scorecard checked against the self-check rubric.`,
    practicalApplication:
      `${seed} 48-hour workplace transfer: Run one active department brief through an anonymised prompt template, verify every line against approved specifications, and archive your human sign-off log.`,
  };
}

function buildCompleteCompliantMarketingCourse(): CourseProject {
  const base = buildSampleCourseProject();
  const now = '2026-12-01T10:00:00.000Z';

  base.brief = {
    ...base.brief,
    title: 'The Use of AI in Marketing & Brand Communications',
    code: 'MKT-AI-201',
    industryDomain: 'Marketing & Communications',
    purpose: 'Equip South African marketing teams to apply generative AI safely, accurately, and compliantly.',
    workplaceProblem: 'Unverified AI campaign copy, PII prompt leakage, and POPIA direct-marketing errors.',
    targetAudience: 'Marketing Coordinators, Social Media Leads, and Brand Managers',
    targetJobRoles: 'Marketing Coordinator, CRM Specialist, Brand Manager',
    experienceLevel: 'Intermediate',
    prerequisites: 'Foundational digital marketing campaign experience',
    estimatedDuration: '4 hours',
    language: 'English (South Africa)',
    learningRequirements: 'Apply prompt verification, hallucination audits, and SA marketing governance.',
    subjectTopicsInput: 'Generative AI prompt workflows\nPOPIA direct marketing & ARB compliance',
    aiIntegrationMode: 'core',
    aiIntegrationRequirements:
      'Parameterised prompt design, hallucination checks, data leakage prevention, and AI disclosure.',
    compliancePackId: 'marketing-communications',
    fieldStatuses: {
      title: 'confirmed',
      purpose: 'confirmed',
      targetAudience: 'confirmed',
      nqfLevel: 'confirmed',
      setaSaqaQcto: 'not_applicable',
      popiaGdpr: 'confirmed',
      industryLegislation: 'confirmed',
      approvedAiTools: 'confirmed',
      aiEthicsFramework: 'confirmed',
      financialLiteracyBenchmark: 'not_applicable',
    },
    saCompliance: {
      enabled: true,
      nqfLevel: 'NQF Level 5',
      saqaRelevant: false,
      saqaNotes: '',
      qctoRelevant: false,
      qctoModulePattern: false,
      setaName: '',
      professionalBodyCpd: '',
      popiaRelevant: true,
      industryLegislation: 'POPIA Act 4 of 2013, CPA Act 68 of 2008, ECTA Act 25 of 2002',
      technicalStandards: 'NIST AI RMF, ARB Code of Advertising Practice',
      accreditationDisclaimerAccepted: true,
    },
  };

  base.sources = [
    {
      id: 'src-popia',
      title: 'POPIA Direct Marketing & Lawful Grounds Reference',
      authorOrOrganisation: 'Information Regulator of South Africa',
      publicationDate: '2024',
      version: '1.0',
      referenceOrUrl: 'https://inforegulator.org.za',
      extractedText:
        'POPIA Section 11(1)(a)-(f) defines six lawful grounds including s11(1)(f) legitimate interests, while Section 69 regulates direct marketing by unsolicited electronic communication.',
      relevantSections: ['Section 11(1)(a)-(f)', 'Section 69'],
      verificationStatus: 'VERIFIED',
      verifiedBy: 'Nomsa Dlamini',
      verifiedAt: now,
      addedAt: now,
    },
  ];

  base.curriculum = {
    rationale: 'Progresses from prompt verification controls to compliant multi-channel marketing governance.',
    modules: [
      {
        id: 'mod-1',
        order: 1,
        title: 'Generative AI Prompt Workflows & Verification',
        qctoModuleType: 'Standard Module',
        purpose: 'Build reliable prompt drafting and fact-verification habits for marketing copy.',
        objectives: ['Audit LLM drafts for hallucinations', 'Prevent PII prompt leakage'],
        competencies: ['Verify factual claims before campaign release'],
        topics: [
          {
            id: 'top-1',
            title: 'Generative AI prompt workflows',
            subtopics: ['Parameterised prompts', 'Verification checklists'],
          },
        ],
        lessons: [
          {
            id: 'les-1',
            title: 'Prompt Design & Hallucination Controls',
            durationMinutes: 60,
            purpose: 'Author parameterised marketing prompts and verify factual outputs.',
            keyTerms: ['Hallucination', 'Prompt Injection'],
            outcomeIds: ['clo-1', 'mlo-1'],
          },
        ],
      },
      {
        id: 'mod-2',
        order: 2,
        title: 'POPIA Direct Marketing & ARB Governance',
        qctoModuleType: 'Standard Module',
        purpose: 'Apply POPIA Section 69, CPA, ECTA, ARB, and AI disclosure safeguards.',
        objectives: ['Verify opt-in consent status', 'Substantiate campaign claims'],
        competencies: ['Govern compliant AI-assisted direct marketing'],
        topics: [
          {
            id: 'top-2',
            title: 'POPIA direct marketing & ARB compliance',
            subtopics: ['Opt-in vs opt-out', 'ARB claim substantiation'],
          },
        ],
        lessons: [
          {
            id: 'les-2',
            title: 'Consent Governance & Transparent AI Disclosure',
            durationMinutes: 60,
            purpose: 'Enforce opt-in controls, ARB substantiation, and AI content disclosure.',
            keyTerms: ['Opt-In Consent', 'Synthetic Media Disclosure'],
            outcomeIds: ['clo-1', 'mlo-2'],
          },
        ],
      },
    ],
    coverageChecks: [
      {
        id: 'cov-1',
        originalTopic: 'Generative AI prompt workflows',
        status: 'mapped',
        mappedModuleId: 'mod-1',
        mappedLocation: 'Module 1 -> Lesson 1: Prompt Design & Hallucination Controls',
        notes: 'Mapped to Module 1 Lesson 1.',
      },
      {
        id: 'cov-2',
        originalTopic: 'POPIA direct marketing & ARB compliance',
        status: 'mapped',
        mappedModuleId: 'mod-2',
        mappedLocation: 'Module 2 -> Lesson 1: Consent Governance & Transparent AI Disclosure',
        notes: 'Mapped to Module 2 Lesson 1.',
      },
    ],
    conflicts: [],
    approval: { approved: true, approvedAt: now, approvedBy: 'Author' },
  };

  base.outcomes = {
    courseOutcomes: [
      {
        id: 'clo-1',
        scope: 'course',
        code: 'CLO-1',
        actionVerb: 'Evaluate',
        bloomLevel: 'Evaluate',
        statement:
          'Evaluate AI-assisted marketing campaign drafts against factual verification controls, POPIA Section 69 consent standards, and ARB disclosure rules prior to launch.',
        workplacePerformance: 'Produces a signed pre-launch campaign compliance dossier.',
      },
    ],
    moduleOutcomes: [
      {
        id: 'mlo-1',
        scope: 'module',
        moduleId: 'mod-1',
        code: 'MLO-1.1',
        actionVerb: 'Design',
        bloomLevel: 'Create',
        statement:
          'Design parameterised marketing prompts with PII redaction and factual verification checkpoints under approved brand guidelines.',
        workplacePerformance: 'Delivers prompt checklist and source verification log.',
      },
      {
        id: 'mlo-2',
        scope: 'module',
        moduleId: 'mod-2',
        code: 'MLO-2.1',
        actionVerb: 'Audit',
        bloomLevel: 'Analyze',
        statement:
          'Audit outbound email and social campaigns against POPIA opt-in consent, ARB substantiation, and AI-disclosure policies before dispatch.',
        workplacePerformance: 'Completes direct-marketing governance audit scorecard.',
      },
    ],
    durationRealismNote: '4 hours covers 120m guided instruction plus 120m practical & knowledge assessment.',
    nqfSummaryNote: 'Aligned with NQF Level 5 workplace application (non-accredited governance preparation).',
    approval: { approved: true, approvedAt: now, approvedBy: 'Author' },
  };

  const rubric4 = [
    { criterion: 'Prompt Specification', weightPercent: 25, competentStandard: 'Clear constraints', notYetCompetentIndicator: 'Vague prompt' },
    { criterion: 'Source Fact Check', weightPercent: 25, competentStandard: 'All claims verified', notYetCompetentIndicator: 'Unverified stats' },
    { criterion: 'POPIA & ARB Compliance', weightPercent: 25, competentStandard: 'Compliant opt-in/disclosure', notYetCompetentIndicator: 'Missing safeguards' },
    { criterion: 'Human Sign-Off Log', weightPercent: 25, competentStandard: 'Clear edits recorded', notYetCompetentIndicator: 'Unedited AI output' },
  ];

  const distinctPrompts = [
    'A Johannesburg agency drafts a product launch email with an LLM containing unverified clinical uplift percentages. Which pre-release control is required?',
    'A CRM coordinator wants to paste 2,500 customer email addresses and phone numbers into a public chatbot for segmentation. Which action protects POPIA compliance?',
    'An outbound SMS newsletter targets cold prospects who never opted in under POPIA Section 69 and CPA Section 11. What must the marketing lead enforce?',
    'A social media strategist generates synthetic customer testimonial imagery for a retail campaign in Cape Town. Which ARB disclosure control applies?',
    'An AI copywriting assistant cites a statutory exemption that does not appear in your verified primary brief. How should the copy editor respond?',
    'A promotional WhatsApp blast omits an immediate cost-free unsubscribe mechanism for returning buyers. What remediation brings the campaign into compliance?',
    'A brand manager reviews an automated refund triage workflow affecting South African consumers under POPIA Section 71. Which governance gate is mandatory?',
    'A junior marketer reuses competitor trademarked copy generated by a foundation model without IP review. Which risk mitigation step must occur first?',
    'A regional campaign report cites an AI-summarised market share statistic with no primary source link. What verification step is required before board release?',
    'A direct-marketing team prepares a double opt-in consent log ahead of an Information Regulator audit. Which documentation standard satisfies compliance?',
  ];

  const mcqs = Array.from({ length: 10 }, (_, idx) => ({
    id: `mcq-${idx + 1}`,
    moduleId: idx < 5 ? 'mod-1' : 'mod-2',
    title: `Marketing AI Governance Check ${idx + 1}`,
    type: 'mcq' as const,
    assessmentDomain: 'knowledge' as const,
    classification: idx < 2 ? ('formative' as const) : ('summative' as const),
    outcomeIds: idx < 5 ? ['clo-1', 'mlo-1'] : ['clo-1', 'mlo-2'],
    weightingPercent: 4,
    durationMinutes: 5,
    objective: 'Verify scenario-based marketing AI governance judgment.',
    instructions: 'Select the best compliant workplace option.',
    promptOrQuestion: distinctPrompts[idx],
    options: [
      'Verify every claim against approved sources, strip PII, and ensure opt-in consent.',
      'Publish unverified AI statistics directly to meet campaign deadlines.',
      'Upload raw customer contact lists into a public consumer chatbot.',
      'Remove unsubscribe instructions on follow-up promotional emails.',
    ],
    correctIndices: [0],
    modelAnswer: 'Verify claims against primary sources, redact PII, and verify opt-in consent.',
    explanation: 'Grounded verification and POPIA safeguards prevent hallucinations and regulatory breaches.',
    feedbackCorrect: 'Correct. Grounded verification and PII redaction are mandatory.',
    feedbackIncorrect: 'Review verification gates and POPIA s69 safeguards.',
    markingGuide: '1 mark for option A.',
    rubric: [],
  }));

  base.assessments = {
    strategySummary: '40% Knowledge MCQs / 60% Practical AI Workflow & Capstone Audits; 70% pass mark.',
    passRequirementPercent: 70,
    knowledgeWeightPercent: 40,
    practicalWeightPercent: 60,
    thresholdsConfirmed: true,
    items: [
      ...mcqs,
      {
        id: 'prac-mod-1',
        moduleId: 'mod-1',
        title: 'AI Copy Prompt & Verification Practical',
        type: 'practical_task',
        assessmentDomain: 'practical',
        classification: 'summative',
        outcomeIds: ['clo-1', 'mlo-1'],
        weightingPercent: 30,
        durationMinutes: 30,
        objective: 'Demonstrate parameterised prompting and human verification edits.',
        instructions:
          'Submit (1) your parameterised prompt, (2) raw AI output, and (3) your human edits and source verification log.',
        promptOrQuestion:
          'Draft a product announcement email using your anonymised prompt, attach raw AI output, and document all human edits.',
        modelAnswer: 'Submitted prompt, raw AI output, and verified human edits removing unsupported claims.',
        explanation: 'Evaluates end-to-end practitioner verification discipline.',
        feedbackCorrect: 'Strong verification log.',
        feedbackIncorrect: 'Attach raw AI output and human verification edits.',
        markingGuide: 'Assess against the 4-criterion weighted rubric.',
        rubric: rubric4,
      },
      {
        id: 'prac-capstone',
        moduleId: 'mod-2',
        title: 'Omnichannel Campaign Capstone Synthesis',
        type: 'case_study',
        assessmentDomain: 'practical',
        classification: 'summative',
        outcomeIds: ['clo-1', 'mlo-2'],
        weightingPercent: 30,
        durationMinutes: 40,
        objective: 'Synthesize prompting, ARB substantiation, and POPIA direct marketing governance.',
        instructions:
          'Submit (1) parameterised prompt, (2) raw AI output, and (3) human edits and compliance sign-off log for the capstone campaign.',
        promptOrQuestion:
          'Complete the integrated multi-module capstone reviewing opt-in consent, AI disclosure, and source verification.',
        modelAnswer: 'Complete capstone campaign pack with POPIA s69 check, ARB substantiation, and human sign-off.',
        explanation: 'Verifies cross-module integration of technical accuracy and SA regulatory governance.',
        feedbackCorrect: 'Comprehensive capstone integration.',
        feedbackIncorrect: 'Address POPIA consent and ARB claim substantiation across all channels.',
        markingGuide: 'Assess against the 4-criterion weighted rubric.',
        rubric: rubric4,
      },
    ],
    alignmentFlags: [],
    alignmentScorePercent: 100,
    approval: { approved: true, approvedAt: now, approvedBy: 'Author' },
  };

  const mkScenarios = (modNum: number) => [
    {
      id: `sc-${modNum}-1`,
      title: `Module ${modNum} CRM Data Exposure Risk`,
      contextType: 'AI Application' as const,
      role: 'CRM Campaign Coordinator',
      objective: 'Draft targeted segments without exposing personal records in public prompts.',
      constraints: 'Campaign brief due before afternoon sign-off.',
      situation:
        'A coordinator receives an unredacted customer spreadsheet and considers pasting sample rows into an external generative assistant.',
      challenge: 'Personal contact details risk unauthorised cross-border processing.',
      decisionPrompt: 'Which action protects customer privacy while keeping drafting on track?',
      decisionOptions: [
        'Strip names, emails, and ID numbers, using anonymised persona summaries before prompting.',
        'Paste the complete CRM table into the chat window.',
        'Replace column headers only while leaving customer emails intact.',
        'Skip privacy review because the list belongs to existing buyers.',
      ],
      recommendedAction: 'Strip names, emails, and ID numbers before prompting.',
      commonMistakes: [
        'Leaving phone numbers inside example rows.',
        'Treating consumer chat tools as approved enterprise storage.',
      ],
      modelDebrief:
        'Data minimisation and security safeguards under POPIA prohibit exposing personal customer identifiers in unapproved external tools.',
      keyTakeaway: 'Never input identifiable customer data into external prompts.',
    },
    {
      id: `sc-${modNum}-2`,
      title: `Module ${modNum} Unsubstantiated Ad Claim`,
      contextType: 'Workplace' as const,
      role: 'Brand Manager',
      objective: 'Prevent fabricated superiority statistics from reaching social media channels.',
      constraints: 'Launch graphics locked in 2 hours.',
      situation:
        'An AI draft claims a skincare range is "clinically proven 3x faster than rivals" with an academic citation.',
      challenge: 'No primary test report exists in the approved brand folder.',
      decisionPrompt: 'How must the Brand Manager resolve this claim prior to release?',
      decisionOptions: [
        'Remove the unverified claim unless primary R&D evidence confirms it verbatim.',
        'Keep the percentage because an academic journal name was generated.',
        'Publish and monitor audience comments for disputes.',
        'Reword the statistic into "nearly three times faster" without checking lab results.',
      ],
      recommendedAction: 'Remove the unverified claim unless primary evidence confirms it.',
      commonMistakes: [
        'Trusting plausible journal citations fabricated by an LLM.',
        'Softening fabricated stats instead of deleting unverified claims.',
      ],
      modelDebrief:
        'ARB Code substantiation rules require verifiable documentary proof in hand before making comparative performance claims.',
      keyTakeaway: 'Delete unverified AI percentages before campaign dispatch.',
    },
    {
      id: `sc-${modNum}-3`,
      title: `Module ${modNum} Automated Escalation Routing`,
      contextType: 'Branching / Decision' as const,
      role: 'Social Media Lead',
      objective: 'Maintain human oversight over customer billing and complaint replies.',
      constraints: 'High message volume during seasonal promotion.',
      situation:
        'An automated reply bot suggests issuing binding refund refusals without agent inspection.',
      challenge: 'Automated refusals risk unfair customer treatment and POPIA s71 objections.',
      decisionPrompt: 'Which governance gate keeps automated triage safe and fair?',
      decisionOptions: [
        'Escalate billing disputes and formal complaints to trained human reviewers for sign-off.',
        'Enable autonomous final refusals on every message.',
        'Hide automated disclosure when customers ask for escalation.',
        'Delete disputed threads automatically after 24 hours.',
      ],
      recommendedAction: 'Escalate formal complaints and disputes to human reviewers.',
      commonMistakes: [
        'Removing human review thresholds under peak campaign load.',
        'Failing to log override decisions.',
      ],
      modelDebrief:
        'Human oversight ensures accurate context interpretation and honours customer review rights under South African governance.',
      keyTakeaway: 'Retain human sign-off on consequential customer outcomes.',
    },
  ];

  const mkCaseStudy = (modNum: number) => [
    {
      id: `cs-${modNum}-1`,
      title: `Module ${modNum} Omnichannel Governance Case Study`,
      background:
        'A Cape Town retail marketing team adopted generative AI to accelerate newsletter and paid-social copy ahead of winter promotions. Because drafts were published without a source verification gate, an email included unverified savings metrics and omitted an accessible opt-out link, triggering customer complaints and a temporary campaign suspension.',
      stakeholders: ['Growth Lead (delivery speed)', 'Compliance Officer (POPIA & ARB oversight)'],
      dataPoints: [
        'Invented for illustration — not real data: 14 campaign variations drafted in 3 hours.',
        'Invented for illustration — not real data: 4 customer unsubscribe complaints logged within 24 hours.',
      ],
      analysisQuestions: [
        'Which POPIA s69 and ARB substantiation checks were bypassed prior to dispatch?',
        'How should parameterised prompts enforce source citations and opt-out footers?',
        'What human sign-off log creates defensible accountability?',
      ],
      facilitatorNotes:
        'Guide learners to connect prompt verification discipline with mandatory unsubscribe mechanisms and factual substantiation.',
    },
  ];

  base.content = {
    courseIntroduction: {
      whyThisMatters:
        'South African marketing teams need verifiable workflows to prevent hallucinations and POPIA direct-marketing errors.',
      intendedLearners: 'Marketing Coordinators, CRM Specialists, and Brand Managers.',
      prerequisitesSummary: 'Foundational digital marketing campaign experience.',
      outcomesOverview: 'Evaluate AI-assisted campaign outputs against verification and statutory rules.',
      structureRoadmap: 'Two modules spanning prompt verification and direct-marketing compliance.',
      assessmentOverview: '40% knowledge MCQs and 60% practical verification & capstone tasks.',
      editStatus: 'human_edited',
    },
    modules: [
      {
        id: 'cm-1',
        moduleId: 'mod-1',
        moduleNumber: 1,
        title: 'Generative AI Prompt Workflows & Verification',
        introduction: 'Master structured prompts, PII redaction, and hallucination detection.',
        learningObjectives: ['MLO-1.1: Design verified marketing prompts'],
        lessons: [
          {
            id: 'gen-les-1',
            lessonPlanId: 'les-1',
            outcomeIds: ['clo-1', 'mlo-1'],
            title: 'Prompt Design & Hallucination Controls',
            durationMinutes: 60,
            explanation: buildModule1MarketingExplanation(),
            keyTerminology: [
              {
                term: 'Hallucination',
                definition: 'A plausible-sounding yet factually fabricated statistic or citation generated by an LLM.',
              },
              {
                term: 'Prompt Injection',
                definition: 'Untrusted external input crafted to override model instructions or leak protected rules.',
              },
            ],
            workedExamples: [
              'Product Launch Briefing — Prompt: Act as a brand editor for [BrandName]. Rewrite [ProductSheet] into a 90-word announcement using only verified [SourceClaims] without personal customer records. Output: Verified concise product copy ready for human sign-off.',
              'Citation Hallucination Check — Prompt: Audit [DraftCopy] for [Channel] and tag unsupported facts as [VERIFY]. Flawed AI Output: The model emitted a hallucination citing an invented academic study on buyer habits. Correction & Human Review: Strip the fabricated citation, check primary research archives, and record reviewer approval. Revised Prompt: Summarise [VerifiedBrief] in plain English without inventing external sources.',
            ],
            guidedActivity:
              '15-minute prompt lab: Apply Prompt: Extract verified features from [ProductSpec] for [AudiencePersona] while marking missing evidence. Submit an annotated fact-check checklist reviewed against the lesson self-check rubric.',
            practicalApplication:
              'During your next campaign sprint, draft one product brief through an anonymised enterprise prompt and archive human corrections alongside raw outputs.',
            sourceClaims: [
              {
                id: 'sc-m1',
                claim: 'POPIA Section 11(1) defines six distinct lawful processing justifications.',
                sourceId: 'src-popia',
                sourceTitle: 'POPIA Direct Marketing & Lawful Grounds Reference',
                status: 'VERIFIED',
              },
            ],
            editStatus: 'approved',
          },
        ],
        workplaceCaseStudies: mkCaseStudy(1),
        scenarios: mkScenarios(1),
        knowledgeChecks: [1, 2, 3, 4, 5].map(n => ({
          id: `kc-1-${n}`,
          question: `Check ${n}: Which verification rule applies when an LLM cites a consumer study?`,
          options: [
            'Verify against the primary approved source before publishing.',
            'Accept plausible citations without inspection.',
            'Paste raw customer records to cross-check stats.',
            'Skip disclosure on AI-assisted copy.',
          ],
          correctIndex: 0,
          explanation: 'Every AI-generated statistic requires primary-source verification.',
          outcomeCode: 'MLO-1.1',
        })),
        summary: 'Verified prompts and redacted inputs protect both campaign accuracy and privacy.',
        furtherLearningResources: ['NIST AI Risk Management Framework (AI RMF 1.0)'],
        editStatus: 'approved',
      },
      {
        id: 'cm-2',
        moduleId: 'mod-2',
        moduleNumber: 2,
        title: 'POPIA Direct Marketing & ARB Governance',
        introduction: 'Apply direct marketing consent rules, ARB substantiation, and AI disclosure.',
        learningObjectives: ['MLO-2.1: Audit outbound marketing compliance'],
        lessons: [
          {
            id: 'gen-les-2',
            lessonPlanId: 'les-2',
            outcomeIds: ['clo-1', 'mlo-2'],
            title: 'Consent Governance & Transparent AI Disclosure',
            durationMinutes: 60,
            explanation: buildModule2MarketingExplanation(),
            keyTerminology: [
              {
                term: 'Opt-In Consent',
                definition: 'Explicit prior permission recorded before sending unsolicited electronic direct marketing under POPIA s69.',
              },
              {
                term: 'Synthetic Media Disclosure',
                definition: 'Clear consumer notice indicating material visual or audio edits generated by AI systems.',
              },
            ],
            workedExamples: [
              'Opt-Out Suppression Rewrite — Prompt: Act as a CRM compliance editor for [BrandName]. Draft a win-back SMS for [OptedInSegment] under [OfferTerms] incorporating an immediate STOP unsubscribe keyword. Output: Compliant 140-character promotional SMS.',
              'Visual Substantiation Failure — Prompt: Review [SocialVisualBrief] for [CampaignMonth] against ARB substantiation rules. Flawed AI Output: Model generated an exaggerated before-and-after skincare claim without supporting lab data (hallucination risk). Correction & Human Review: Reject unverified superiority visuals and attach clear synthetic-media disclosure. Revised Prompt: Inspect [CaptionDraft] for unverified performance percentages and flag every claim lacking SME evidence.',
            ],
            guidedActivity:
              '25-minute suppression audit exercise: Test Prompt: Compare [SubscriberExport] against [UnsubscribeLog] for [CampaignRegion] and highlight missing opt-in timestamps. Produce a written governance memo checked against the four compliance criteria.',
            practicalApplication:
              'Before Friday’s newsletter dispatch, reconcile opt-in timestamps and unsubscribe links with your CRM lead and verify visual disclosures.',
            sourceClaims: [
              {
                id: 'sc-m2',
                claim: 'POPIA Section 69 governs unsolicited electronic direct marketing consent.',
                sourceId: 'src-popia',
                sourceTitle: 'POPIA Direct Marketing & Lawful Grounds Reference',
                status: 'VERIFIED',
              },
            ],
            editStatus: 'approved',
          },
        ],
        workplaceCaseStudies: mkCaseStudy(2),
        scenarios: mkScenarios(2),
        knowledgeChecks: [1, 2, 3, 4, 5].map(n => ({
          id: `kc-2-${n}`,
          question: `Audit ${n}: What must accompany unsolicited electronic marketing under POPIA s69 and ECTA s45?`,
          options: [
            'Prior opt-in consent and an immediate cost-free opt-out mechanism.',
            'Pre-ticked consent boxes on unrelated forms.',
            'Unverified comparative superiority headlines.',
            'Suppression of opt-out requests for 30 days.',
          ],
          correctIndex: 0,
          explanation: 'POPIA s69 and ECTA s45 protect recipient choice and mandate functional opt-out links.',
          outcomeCode: 'MLO-2.1',
        })),
        summary: 'Strong marketing governance aligns AI efficiency with transparent consumer trust.',
        furtherLearningResources: ['POPIA Act 4 of 2013 (SME to verify)', 'ARB Code of Advertising Practice'],
        editStatus: 'approved',
      },
    ],
    generationHistory: [],
    approval: { approved: true, approvedAt: now, approvedBy: 'Author' },
  };

  return base;
}

describe('Phase 5 — End-to-End Verification Scenarios (a)–(h)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('(a) Word v9.0 import skips Not Applicable modules, queues stubs, expands them into deliverable prose, and clears needsAuthoring', async () => {
    const rawDocx = `
MASTER COURSE GENERATION PROMPT
3.1 Course Details
Course Name | The Use of AI in Marketing
Course Code / ID | MKT-AI-101
Industry / Domain | Marketing & Communications
Target Role Group | Marketing Coordinators, Brand Managers
AI Integration Level | Core
Language(s) | English (South Africa)
Estimated Duration | 4 hours

2.3 AI & Technology Sources (NEW)
Industry case studies or use cases:
- Durban Omnichannel Newsletter Audit — Direct marketing consent governance

3.9 Module Overview Table (Minimum 3 Modules)
1 | Generative AI Prompt Controls | Design verified prompts and prevent data leakage | Prompt engineering, Verification
2 | Direct Marketing Compliance | Apply POPIA s69, CPA, ECTA, and ARB controls | POPIA s69, Disclosure
3 | Not Applicable | Not Applicable | Not Applicable

4. MODULE STRUCTURE
MODULE 1: GENERATIVE AI PROMPT CONTROLS
4.1.1 Core Content Requirements
Core concepts and terminology:
Hallucination
Prompt Injection
4.1.2 AI Literacy Foundation (NEW)
How AI is used in this specific domain:
Drafting promotional variants while guarding customer data and factual accuracy.

MODULE 2: DIRECT MARKETING COMPLIANCE
4.2.1 Tools, Techniques & Procedures
Tools and techniques relevant to this role:
Enterprise LLM Assistant, Consent Suppression List
Step-by-step workplace procedures:
Check opt-in consent status before campaign export and add clear unsubscribe links.
4.2.2 Workplace Scenarios (Minimum 3–5 Required)
Campaign Unsubscribe Failure Escalation

MODULE 3: NOT APPLICABLE
Not Applicable
`;

    const parsed = parseFilledTemplateTextDeterministically(rawDocx, SYSTEM_TEMPLATES[0]);
    expect(parsed.suggestedModules).toHaveLength(2);
    expect(parsed.suggestedModules.some(m => /not applicable/i.test(m.title))).toBe(false);
    expect(parsed.content?.modules).toHaveLength(2);

    const built = buildCourseProjectFromParsedTemplate({
      data: parsed,
      matchedTemplate: SYSTEM_TEMPLATES[0],
      fileName: 'Marketing-AI-v9.docx',
    });

    expect(built.project.curriculum.modules).toHaveLength(2);
    expect(built.project.content.modules).toHaveLength(2);
    expect(built.expansionQueue && built.expansionQueue.length).toBeGreaterThan(0);

    // Every stub returned from import starts flagged needsAuthoring: true
    expect(built.project.content.modules[0].lessons[0].needsAuthoring).toBe(true);

    // Mock AI expansion returning rich, compliant content for every queued item
    vi.spyOn(aiRouter, 'execute').mockImplementation(async (req: any) => {
      const sys = String(req.systemInstruction || '');
      const p = String(req.prompt || '');

      if (sys.includes('glossary definitions') || p.includes('Terms needing definitions:')) {
        const match = p.match(/Terms needing definitions:\s*(\[[\s\S]*?\])/);
        const requested = match ? (JSON.parse(match[1]) as Array<{ term: string }>) : [];
        return {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          text: JSON.stringify({
            definitions: requested.map(item => ({
              term: item.term,
              definition: `${item.term} is an operational governance safeguard applied to verify generative AI marketing outputs and prevent compliance defects.`,
            })),
          }),
        } as any;
      }

      if (sys.includes('regenerating ONLY a single case_study')) {
        return {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          text: JSON.stringify({
            id: 'cs-expanded',
            title: 'Durban Omnichannel Newsletter Audit',
            background:
              'A Durban apparel retailer used generative copy tools to launch seasonal mailers at speed. Without an opt-in suppression check or primary-source review, an unsubstantiated headline shipped alongside missing unsubscribe text, prompting immediate legal escalation.',
            stakeholders: ['CRM Lead', 'Information Officer'],
            dataPoints: [
              'Invented for illustration — not real data: 10 mailer drafts completed in 2 hours.',
              'Invented for illustration — not real data: 3 consumer complaints recorded on dispatch.',
            ],
            analysisQuestions: [
              'Which POPIA s69 safeguard failed prior to send?',
              'How should prompts enforce opt-out inclusion?',
              'What sign-off step stops unverified claims?',
            ],
            facilitatorNotes:
              'Focus learner debriefs on pre-dispatch consent suppression lists and verified source attribution.',
          }),
        } as any;
      }

      if (sys.includes('regenerating ONLY a single scenario')) {
        return {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          text: JSON.stringify({
            id: 'sc-expanded',
            title: 'Campaign Unsubscribe Failure Escalation',
            contextType: 'Workplace',
            role: 'CRM Lead',
            objective: 'Restore POPIA s69 compliance after an unsubscribe link omission.',
            constraints: '25,000-subscriber newsletter already queued.',
            situation:
              'A QA check moments before morning launch spots a missing cost-free unsubscribe footer inside an AI-drafted campaign email.',
            challenge: 'Dispatching without a working opt-out breaches POPIA s69 and ECTA s45.',
            decisionPrompt: 'Which operational step resolves the compliance risk before send?',
            decisionOptions: [
              'Halt dispatch, add a verified one-click opt-out footer, and run a test send.',
              'Send immediately and add opt-out text next month.',
              'Replace the opt-out link with a generic sales mailbox.',
              'Suppress complaint metrics internally.',
            ],
            recommendedAction: 'Halt dispatch, add the one-click opt-out footer, and verify via test send.',
            commonMistakes: [
              'Allowing urgent deadlines to bypass mandatory compliance gates.',
              'Deleting unsubscribe footers when trimming email templates.',
            ],
            modelDebrief:
              'Every electronic direct-marketing message must offer an accessible, cost-free opt-out path under POPIA s69 and ECTA s45.',
            keyTakeaway: 'Never dispatch commercial email without a tested opt-out link.',
          }),
        } as any;
      }

      // Lesson expansion (core + practice)
      const isPractice =
        sys.includes('Applied Practice') ||
        p.includes('PRACTICE SECTION') ||
        (p.includes('workedExamples') && !p.includes('"explanation"'));
      if (isPractice) {
        return {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          text: JSON.stringify(buildCompliantMarketingPractice('Expanded Import')),
        } as any;
      }
      return {
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        text: JSON.stringify({
          title: 'Imported Expanded Lesson',
          explanation: buildCompliantMarketingExplanation('Imported Expanded Lesson', true),
          keyTerminology: [
            {
              term: 'Hallucination',
              definition: 'A plausible-sounding yet fabricated claim or citation produced by a generative model.',
            },
            {
              term: 'Prompt Injection',
              definition: 'Untrusted input crafted to override an assistant’s system instructions or leak data.',
            },
          ],
          ...buildCompliantMarketingPractice('Expanded Import'),
          sourceClaims: [],
        }),
      } as any;
    });

    const expanded = await expandTemplateStubsWithAI({
      project: built.project,
      expansionQueue: built.expansionQueue!,
    });

    expect(expanded.expandedCount).toBeGreaterThanOrEqual(4);
    expect(expanded.remainingNeedsAuthoring).toEqual([]);
    built.project.content = expanded.updatedContent;

    for (const mod of built.project.content.modules) {
      for (const les of mod.lessons) {
        expect(les.needsAuthoring).toBe(false);
        expect(les.explanation.split(/\s+/).length).toBeGreaterThanOrEqual(350);
      }
      for (const sc of mod.scenarios) {
        expect(sc.needsAuthoring).toBe(false);
      }
      for (const cs of mod.workplaceCaseStudies) {
        expect(cs.needsAuthoring).toBe(false);
      }
    }
    expect(detectPlaceholderOrDuplicateContent(built.project)).toEqual([]);
  });

  it('(b) Domain-conditional prompt & compliance checks use GenAI accuracy for Marketing and ML rules for Technical ML', async () => {
    const project = buildSampleCourseProject();
    project.brief.title = 'The Use of AI in Marketing';
    project.brief.industryDomain = 'Marketing & Communications';
    project.brief.compliancePackId = 'marketing-communications';
    project.brief.aiIntegrationMode = 'core';

    expect(isTechnicalMLDomain(project.brief)).toBe(false);
    expect(resolveCompliancePackForBrief(project.brief)?.id).toBe('marketing-communications');

    const capturedSys: string[] = [];
    vi.spyOn(aiRouter, 'execute').mockImplementation(async (req: any) => {
      capturedSys.push(String(req.systemInstruction || ''));
      return {
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        text: JSON.stringify({
          title: project.curriculum.modules[0].lessons[0].title,
          explanation: buildCompliantMarketingExplanation('Marketing Prompt Check', true),
          keyTerminology: [
            { term: 'Hallucination', definition: 'Fabricated factual claim or citation generated by an LLM.' },
            { term: 'Data Leakage', definition: 'Unintended disclosure of private inputs inside external AI chats.' },
          ],
          ...buildCompliantMarketingPractice('Marketing Prompt Check'),
          sourceClaims: [],
        }),
      } as any;
    });

    await generateSingleLessonWithAI({
      brief: project.brief,
      modulePlan: project.curriculum.modules[0],
      lessonPlan: project.curriculum.modules[0].lessons[0],
      lessonIndex: 0,
      outcomes: project.outcomes,
      sources: project.sources,
    });

    const marketingSystemInstruction = capturedSys[0];
    expect(marketingSystemInstruction).toContain('GENERATIVE AI PRACTITIONER ACCURACY');
    expect(marketingSystemInstruction).toContain('DO NOT teach SHAP values, ROC-AUC, Platt scaling');
    expect(marketingSystemInstruction).toContain('Marketing & Communications (South Africa)');

    const mlBrief = {
      ...project.brief,
      title: 'Industrial Machine Learning & Soft Sensors',
      industryDomain: 'Data Science & ML Engineering',
      compliancePackId: 'technical-ml-engineering',
      subjectTopicsInput: 'Model calibration\nROC-AUC thresholds\nSHAP interpretability',
    };
    expect(isTechnicalMLDomain(mlBrief)).toBe(true);
    const mlPromptBlock = buildDomainTechnicalAccuracyBlock(mlBrief);
    expect(mlPromptBlock).toContain('AI/ML TECHNICAL PRECISION');
    expect(mlPromptBlock).toContain('SHAP values');
    expect(mlPromptBlock).toContain('ROC-AUC > 0.8');
  });

  it('(c) Full mocked Stage 3–5 flow produces clean outcomes, compliant Assessment Strategy Contract, and >=3-prompt lessons', async () => {
    const base = buildCompleteCompliantMarketingCourse();

    vi.spyOn(aiRouter, 'execute').mockImplementation(async (req: any) => {
      const sys = String(req.systemInstruction || '');
      const prompt = String(req.prompt || '');

      // Stage 3 outcomes
      if (sys.includes('instructional design specialist writing high-rigour, measurable learning outcomes')) {
        return {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          text: JSON.stringify({
            courseOutcomes: [
              {
                id: 'clo-1',
                scope: 'course',
                code: 'CLO-1',
                actionVerb: 'Evaluate',
                bloomLevel: 'Evaluate',
                statement:
                  'Evaluate generative AI marketing outputs against POPIA Section 69 consent controls and ARB substantiation standards prior to release.',
                workplacePerformance: 'Signed campaign governance checklist.',
                nqfAlignmentNote: 'NQF Level 5 alignment',
              },
            ],
            moduleOutcomes: [
              {
                id: 'mlo-1',
                scope: 'module',
                moduleId: 'mod-1',
                code: 'MLO-1.1',
                actionVerb: 'Design',
                bloomLevel: 'Create',
                statement:
                  'Design parameterised marketing prompts with PII redaction and factual verification gates for brand campaigns.',
                workplacePerformance: 'Verified prompt library.',
                nqfAlignmentNote: '',
              },
              {
                id: 'mlo-2',
                scope: 'module',
                moduleId: 'mod-2',
                code: 'MLO-2.1',
                actionVerb: 'Audit',
                bloomLevel: 'Analyze',
                statement:
                  'Audit electronic direct marketing campaigns under POPIA Section 69 and ECTA Section 45 opt-out safeguards before dispatch.',
                workplacePerformance: 'Direct-marketing compliance log.',
                nqfAlignmentNote: '',
              },
            ],
            durationRealismNote: '4 hours fits 2 hours instruction plus 2 hours assessment.',
            nqfSummaryNote: 'Aligned with NQF Level 5 workplace competencies.',
          }),
        } as any;
      }

      // Stage 4 assessments
      if (sys.toLowerCase().includes('assessment architect') || prompt.includes('Design Stage 4 Assessment Plan')) {
        return {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          text: JSON.stringify(base.assessments),
        } as any;
      }

      // Stage 5 module scaffold calls
      if (prompt.includes('workplaceCaseStudies') && !prompt.includes('explanation')) {
        return {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          text: JSON.stringify({
            introduction: base.content.modules[0].introduction,
            learningObjectives: base.content.modules[0].learningObjectives,
            workplaceCaseStudies: base.content.modules[0].workplaceCaseStudies,
            summary: base.content.modules[0].summary,
            furtherLearningResources: base.content.modules[0].furtherLearningResources,
          }),
        } as any;
      }
      if (prompt.includes('scenarios') && prompt.includes('decisionOptions')) {
        return {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          text: JSON.stringify({
            scenarios: base.content.modules[0].scenarios,
          }),
        } as any;
      }
      if (prompt.includes('knowledgeChecks')) {
        return {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          text: JSON.stringify({
            knowledgeChecks: base.content.modules[0].knowledgeChecks,
          }),
        } as any;
      }

      // Stage 5 lesson Core / Practice split
      if (prompt.includes('workedExamples') && !prompt.includes('explanation')) {
        return {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          text: JSON.stringify(buildCompliantMarketingPractice('Generated Lesson')),
        } as any;
      }
      return {
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        text: JSON.stringify({
          id: 'gen-1',
          lessonPlanId: 'les-1',
          outcomeIds: ['clo-1', 'mlo-1'],
          title: 'Prompt Design & Hallucination Controls',
          durationMinutes: 60,
          explanation: buildCompliantMarketingExplanation('Stage 5 Generated Lesson', true),
          keyTerminology: [
            { term: 'Hallucination', definition: 'Plausible-sounding yet fabricated factual claim or citation.' },
            { term: 'Verification Gate', definition: 'Human check verifying primary source evidence prior to launch.' },
          ],
          ...buildCompliantMarketingPractice('Generated Lesson'),
          sourceClaims: [],
        }),
      } as any;
    });

    const outcomes = await generateOutcomesWithAI({
      brief: base.brief,
      curriculum: base.curriculum,
    });
    expect(outcomes.courseOutcomes.length).toBeGreaterThanOrEqual(1);
    for (const o of [...outcomes.courseOutcomes, ...outcomes.moduleOutcomes]) {
      expect(detectOutcomeGrammarIssues(o)).toBeUndefined();
    }

    const assessments = await designAssessmentsWithAI({
      brief: base.brief,
      curriculum: base.curriculum,
      outcomes,
      enforceStrategyContract: true,
    });
    const strategyCheck = validateAssessmentStrategyContract(assessments, base.brief);
    expect(strategyCheck.passed).toBe(true);
    expect(strategyCheck.scenarioMcqCount).toBeGreaterThanOrEqual(10);
    expect(strategyCheck.practicalTaskCount).toBeGreaterThanOrEqual(2);
    expect(strategyCheck.hasCapstoneSynthesis).toBe(true);

    const modContent = await generateModuleContentWithAI({
      brief: base.brief,
      modulePlan: base.curriculum.modules[0],
      allModules: base.curriculum.modules,
      outcomes,
      assessments: assessments.items,
      sources: base.sources,
    });
    expect(modContent.lessons).toHaveLength(1);
    expect(validateLessonQualityContract(modContent.lessons[0], base.brief).passed).toBe(true);
  });

  it('(d) Unmapped lesson and needsAuthoring stub reduce alignment score below 100% and surface explicit alignment flags', () => {
    const project = buildCompleteCompliantMarketingCourse();
    project.curriculum.modules[0].lessons[0].outcomeIds = [];
    project.content.modules[0].lessons[0].outcomeIds = [];
    project.content.modules[0].lessons[0].needsAuthoring = true;

    const alignment = computeFullAlignmentReport(project);
    expect(alignment.scorePercent).toBeLessThan(100);
    expect(alignment.flags.length).toBeGreaterThan(0);
    expect(alignment.flags.some(f => f.severity === 'critical' || f.severity === 'warning')).toBe(true);
  });

  it('(e) Injecting broken POPIA s11(1)(c) citation and fabricated industry framework is caught deterministically', () => {
    const project = buildCompleteCompliantMarketingCourse();
    project.content.modules[0].lessons[0].explanation +=
      '\n\nMarketing teams may rely on POPIA s11(1)(c) (legitimate interests) when applying the Quantum Marketing Standard, a recognised industry-standard model across agencies.';

    const popiaSpec = POPIA_SECTION_LOOKUP.find(s => s.sectionKey === '11(1)(c)');
    expect(popiaSpec).toBeDefined();
    expect(popiaSpec!.canonicalTitle).toMatch(/obligation imposed by law/i);

    const domainIssues = runDomainQualityChecks(project).issues;
    expect(
      domainIssues.some(i => i.id.startsWith('crit-popia-subsection-') && i.severity === 'blocking')
    ).toBe(true);
    expect(
      domainIssues.some(i => i.id.startsWith('warn-unsupported-framework-claim-'))
    ).toBe(true);
  });

  it('(f) Short lesson (<350w) and intra-lesson duplicate sections cap QA weightedScore <= 50%, force FAIL, and block Stage 7 export', async () => {
    const defective = buildCompleteCompliantMarketingCourse();
    const duplicatedText =
      'Follow this exact five-step marketing campaign checklist across every weekly newsletter dispatch and store signed logs for the Information Officer.';
    defective.content.modules[0].lessons[0].explanation = 'Short stub explanation under 350 words.';
    defective.content.modules[0].lessons[0].workedExamples = [duplicatedText];
    defective.content.modules[0].lessons[0].guidedActivity = duplicatedText;
    defective.content.modules[0].lessons[0].practicalApplication = duplicatedText;

    vi.spyOn(aiRouter, 'execute').mockResolvedValue({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      text: JSON.stringify({
        dimensions: DEFAULT_QA_WEIGHTS.map(w => ({
          id: w.id,
          label: w.label,
          weight: w.weight,
          score: 94,
          findings: ['High AI rating before deterministic guardrails'],
          supportingEvidence: [],
          weaknesses: [],
          affectedSections: [],
          recommendedCorrections: [],
        })),
        aiAdditionalCriticalFailures: [],
        verdictExplanation: 'High AI score prior to deterministic caps.',
      }),
    } as any);

    const qa = await evaluateCourseQAWithAI({
      project: defective,
      weights: DEFAULT_QA_WEIGHTS,
    });
    expect(qa.weightedScore).toBeLessThanOrEqual(50);
    expect(qa.verdict).toBe('FAIL');

    const audit = runStructuralAndConsistencyAudit(defective);
    expect(audit.blockingErrors.some(b => b.id.startsWith('blk-short-lesson-'))).toBe(true);
    expect(audit.blockingErrors.some(b => b.id.startsWith('blk-duplicate-lesson-sections-'))).toBe(true);

    const preExport = runPreExportCompletenessCheck(defective);
    expect(preExport.readyForExport).toBe(false);
  });

  it('(g) Complete compliant Marketing AI course scores >80% in QA and passes Stage 7 readyForExport check', async () => {
    const compliant = buildCompleteCompliantMarketingCourse();

    const preExport = runPreExportCompletenessCheck(compliant);
    expect(preExport.criticalBlockers).toEqual([]);
    expect(preExport.readyForExport).toBe(true);

    vi.spyOn(aiRouter, 'execute').mockResolvedValue({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      text: JSON.stringify({
        dimensions: DEFAULT_QA_WEIGHTS.map(w => ({
          id: w.id,
          label: w.label,
          weight: w.weight,
          score: 91,
          findings: ['Aligned outcomes, rich prompt walkthroughs, and accurate POPIA/ARB coverage.'],
          supportingEvidence: ['Verified sources and full 4-criterion rubrics present.'],
          weaknesses: [],
          affectedSections: [],
          recommendedCorrections: [],
        })),
        aiAdditionalCriticalFailures: [],
        verdictExplanation: 'All deliverables meet rigorous instructional and compliance quality standards.',
      }),
    } as any);

    const qa: QAEvaluationReport = await evaluateCourseQAWithAI({
      project: compliant,
      weights: DEFAULT_QA_WEIGHTS,
    });
    expect(qa.weightedScore).toBeGreaterThan(80);
    expect((qa.warnings || []).filter(w => w.prioritySeverity === 'high')).toEqual([]);
    expect(qa.verdict === 'PASS' || qa.verdict === 'PASS WITH RECOMMENDATIONS').toBe(true);
  });

  it('(h) Unverified or missing sources inject export watermark into DOCX, HTML, and SCORM 1.2 exports and omit it when VERIFIED', () => {
    const project = buildCompleteCompliantMarketingCourse();
    expect(hasUnverifiedSourcesForExport(project)).toBe(false);

    expect(buildDeliverableHtmlDocument(project, 'learner_manual')).not.toContain(
      'UNVERIFIED SOURCES — SME VALIDATION REQUIRED'
    );
    expect(JSON.stringify(buildDeliverableDocxDocument(project, 'learner_manual'))).not.toContain(
      'UNVERIFIED SOURCES — SME VALIDATION REQUIRED'
    );
    const cleanScorm = buildScorm12ZipEntries(project);
    expect(String(cleanScorm.find(e => e.name === 'index.html')?.content || '')).not.toContain(
      'UNVERIFIED SOURCES — SME VALIDATION REQUIRED'
    );

    // Mark source NEEDS REVIEW -> watermark appears in HTML, DOCX, and SCORM
    project.sources[0].verificationStatus = 'NEEDS REVIEW';
    expect(hasUnverifiedSourcesForExport(project)).toBe(true);

    expect(buildDeliverableHtmlDocument(project, 'learner_manual')).toContain(
      'UNVERIFIED SOURCES — SME VALIDATION REQUIRED'
    );
    expect(JSON.stringify(buildDeliverableDocxDocument(project, 'learner_manual'))).toContain(
      'UNVERIFIED SOURCES — SME VALIDATION REQUIRED'
    );
    const flaggedScorm = buildScorm12ZipEntries(project);
    expect(String(flaggedScorm.find(e => e.name === 'index.html')?.content || '')).toContain(
      'UNVERIFIED SOURCES — SME VALIDATION REQUIRED'
    );
  });
});
