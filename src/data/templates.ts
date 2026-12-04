import type { CourseTemplate, QADimensionWeight } from '../types';

export const DEFAULT_QA_WEIGHTS: QADimensionWeight[] = [
  { id: 'curriculum_coverage', label: 'Curriculum structure', weight: 10 },
  { id: 'learning_outcomes', label: 'Learning outcomes', weight: 8 },
  { id: 'instructional_alignment', label: 'Instructional alignment', weight: 10 },
  { id: 'assessment_quality', label: 'Assessment quality', weight: 10 },
  { id: 'factual_accuracy', label: 'Factual accuracy', weight: 10 },
  { id: 'regulatory_accuracy', label: 'Regulatory accuracy', weight: 10 },
  { id: 'source_credibility', label: 'Source credibility', weight: 8 },
  { id: 'technical_accuracy', label: 'Technical accuracy', weight: 10 },
  { id: 'audience_suitability', label: 'Audience suitability', weight: 8 },
  { id: 'learning_experience', label: 'Learning experience', weight: 6 },
  { id: 'accessibility', label: 'Accessibility', weight: 6 },
  { id: 'presentation_quality', label: 'Presentation quality', weight: 4 },
];

export const SYSTEM_TEMPLATES: CourseTemplate[] = [
  {
    id: 'tpl-estudy-master-v9',
    name: 'eStudy Master Course Generation Template v9.0',
    category: 'Official Reference Standard',
    description:
      'Official 9-section eStudy South Africa Master Course Generation Prompt Template v9.0 (AI-Enhanced Universal Scalable Template), built on the foundation of the Use of Artificial Intelligence in Financial Literacy course.',
    version: 'v9.0',
    isSystemReference: true,
    defaultAiMode: 'optional',
    qualityRules: [
      'Protect course title, code, duration, and audience metadata against silent AI modification.',
      'Handle every [INSERT: ...] field strictly: replace with verified specifics, "Not Applicable", "To Be Confirmed", or "Requires SME/Stakeholder Validation".',
      'Never invent, fabricate, or assume facts, statutory citations, or accreditation status.',
      'Preserve all supplied curriculum topics without silent omission or generalisation.',
      'Embed minimum 3–5 workplace scenarios per module, 5+ pre-course diagnostic questions, and 5+ knowledge check questions per module.',
      'Maintain South African workplace relevance, demographic diversity, and plain-language accessibility.',
    ],
    sections: [
      {
        id: 'sec-1-problem',
        title: '1. Identify Problem / Challenge / Development Area',
        description: 'Define the workplace performance gap, root causes, and AI-specific considerations.',
        required: true,
        order: 1,
        fields: [
          {
            id: 'f-problem-statement',
            key: 'problemStatement',
            label: '1.1 Required Problem Statement',
            placeholder:
              'This course addresses the inability of [INSERT: TARGET GROUP] to effectively perform [INSERT: TASK / SKILL], resulting in [INSERT: OPERATIONAL / FINANCIAL / COMPLIANCE / PRODUCTIVITY IMPACT].',
            fieldType: 'textarea',
            required: true,
          },
          {
            id: 'f-root-causes',
            key: 'rootCauses',
            label: '1.2 Root Causes of the Problem',
            placeholder: '[INSERT: ROOT CAUSE 1] [INSERT: ROOT CAUSE 2]',
            fieldType: 'textarea',
            required: true,
          },
          {
            id: 'f-process-failures',
            key: 'processFailures',
            label: '1.2 Process or System Failures Involved',
            placeholder: '[INSERT: PROCESS / SYSTEM FAILURE]',
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-skill-gaps',
            key: 'skillKnowledgeGaps',
            label: '1.2 Skills or Knowledge Gaps',
            placeholder: '[INSERT: SKILL / KNOWLEDGE GAP]',
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-constraints',
            key: 'organisationalConstraints',
            label: '1.2 Organisational or Environmental Constraints',
            placeholder: '[INSERT: CONSTRAINT]',
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-ai-literacy-gap',
            key: 'aiLiteracyGap',
            label: '1.3 AI Literacy Gap (AI-Integrated Courses)',
            placeholder: '[INSERT: AI LITERACY GAP]',
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-digital-readiness',
            key: 'digitalReadinessLevel',
            label: '1.3 Data & Digital Readiness Baseline',
            placeholder: '[INSERT: DIGITAL READINESS LEVEL]',
            fieldType: 'text',
            required: false,
          },
          {
            id: 'f-ai-ethics-risk',
            key: 'aiEthicsComplianceRisk',
            label: '1.3 Ethical or Compliance Risks Introduced by AI',
            placeholder: '[INSERT: AI ETHICS / COMPLIANCE RISK]',
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-2-sources',
        title: '2. Sources of Information (Research Layer)',
        description: 'Provide authoritative links, regulatory frameworks, and AI/technology sources.',
        required: true,
        order: 2,
        fields: [
          {
            id: 'f-reference-links',
            key: 'referenceLinks',
            label: '2.1 Reference Links (URLs or Document Titles)',
            placeholder: '[INSERT: LINK 1 — URL or document title] [INSERT: LINK 2 — URL or document title]',
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-evidence-standard',
            key: 'evidenceStandard',
            label: '2.2 Industry / Regulatory Frameworks',
            placeholder: '[INSERT: REGULATORY FRAMEWORK] (e.g. POPIA, FSCA, NCA, ISO, King IV, SETA SAQA unit standards)',
            fieldType: 'textarea',
            required: true,
          },
          {
            id: 'f-ai-tools-platforms',
            key: 'aiToolsPlatforms',
            label: '2.3 AI Tools / Platforms Used in Domain',
            placeholder: '[INSERT: AI TOOL / PLATFORM NAME]',
            fieldType: 'text',
            required: false,
          },
          {
            id: 'f-ai-ethics-framework',
            key: 'aiEthicsFramework',
            label: '2.3 Relevant AI Ethics Framework',
            placeholder: '[INSERT: AI ETHICS FRAMEWORK] (e.g. UNESCO AI Ethics, EU AI Act, SA DCDT AI Policy)',
            fieldType: 'text',
            required: false,
          },
          {
            id: 'f-industry-case-studies',
            key: 'industryCaseStudies',
            label: '2.3 Industry Case Studies or Use Cases',
            placeholder: '[INSERT: CASE STUDY / USE CASE]',
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-3-structure',
        title: '3. Course Structure, Benefits, Audience & Diagnostics',
        description: 'Course overview, 3-column benefits, target audience AI familiarity, prerequisites, and diagnostics.',
        required: true,
        order: 3,
        fields: [
          {
            id: 'f-ai-tech-angle',
            key: 'aiTechAngle',
            label: '3.2 AI or Technology Angle of This Course',
            placeholder: '[INSERT: AI / TECH ANGLE — Describe how AI/digital tools are used, or state "No AI/technology component"]',
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-benefits-matrix',
            key: 'benefitsSummary',
            label: '3.4 Organisational, Employee & Risk-Reduction Benefits',
            placeholder: '[INSERT: ORGANISATIONAL BENEFIT 1 & 2 | EMPLOYEE BENEFIT 1 & 2 | RISK REDUCTION OUTCOME 1 & 2]',
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-departments',
            key: 'targetDepartments',
            label: '3.6 Target Departments',
            placeholder: '[INSERT: DEPARTMENTS]',
            fieldType: 'text',
            required: false,
          },
          {
            id: 'f-ai-familiarity',
            key: 'aiFamiliarityLevel',
            label: '3.6 Assumed AI Familiarity (NONE / BASIC / INTERMEDIATE / ADVANCED)',
            placeholder: '[INSERT: AI FAMILIARITY LEVEL SELECTED — state NONE / BASIC / INTERMEDIATE / ADVANCED and expected capability]',
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-diagnostic-questions',
            key: 'preCourseDiagnosticQuestions',
            label: '3.8 Pre-Course Diagnostic Questions (5–10 Questions)',
            placeholder: '[INSERT: DIAGNOSTIC QUESTIONS 1–10 (include at least 2 on AI or technology readiness)]',
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-4-modules',
        title: '4. Module Structure (Foundational, Practical & Integration)',
        description: 'Core module requirements, AI literacy foundation, minimum 3–5 workplace scenarios, and mandatory deliverables.',
        required: true,
        order: 4,
        fields: [
          {
            id: 'f-pedagogical-approach',
            key: 'pedagogicalApproach',
            label: '4.1–4.3 Instructional Flow, Tools, Procedures & Deliverables',
            placeholder: '[INSERT: KEY TOOLS, STEP-BY-STEP PROCEDURES, SCENARIO TITLES & MANDATORY DELIVERABLES]',
            fieldType: 'textarea',
            required: true,
          },
          {
            id: 'f-workplace-scenarios',
            key: 'workplaceScenariosNotes',
            label: '4.2.2–4.2.3 Workplace & AI Application Scenarios (Min 3–5 + 2 AI)',
            placeholder: '[INSERT: SCENARIO 1–5 TITLES & AI APPLICATION SCENARIO 1–2]',
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-5-learning-design',
        title: '5. Learning Design & Assessment Requirements',
        description: 'AI-enhanced learning activities, formative/summative assessment design, weightings, and pass marks.',
        required: true,
        order: 5,
        fields: [
          {
            id: 'f-ai-learning-activities',
            key: 'aiEnhancedActivities',
            label: '5.2 AI-Enhanced Learning Design (Demos, Prompts, Evaluation, Collaboration)',
            placeholder: '[INSERT: AI DEMO, PROMPT EXERCISE, OUTPUT EVALUATION & HUMAN-AI COLLABORATION ACTIVITIES]',
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-assessment-thresholds',
            key: 'assessmentThresholds',
            label: '5.3 Practical Task Weighting & Final Assessment Pass Mark %',
            placeholder: '[INSERT: PRACTICAL TASK WEIGHTING] · [INSERT: FINAL ASSESSMENT PASS MARK %]',
            fieldType: 'text',
            required: false,
          },
        ],
      },
      {
        id: 'sec-6-ethics',
        title: '6. Ethics, Compliance & AI Responsibility',
        description: 'Confidentiality, POPIA/GDPR privacy, psychological safety, bias, transparency, and human oversight.',
        required: true,
        order: 6,
        fields: [
          {
            id: 'f-privacy-notes',
            key: 'privacyGovernanceNotes',
            label: '6.1 Core Ethics, Confidentiality & Data Privacy (POPIA / GDPR)',
            placeholder: '[INSERT: CONFIDENTIALITY, DATA PRIVACY FRAMEWORK, ETHICS STANDARDS & ACCOUNTABILITY MECHANISMS]',
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-ai-responsibility',
            key: 'aiResponsibleUseNotes',
            label: '6.2 AI Ethics & Responsible AI (Bias, Disclosure, Human Override & Sovereignty)',
            placeholder: '[INSERT: AI BIAS RISK, DISCLOSURE REQUIREMENT, HUMAN OVERRIDE SCENARIOS & GOVERNANCE REFERENCE]',
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-7-output-format',
        title: '7. Output Format, Accessibility & Accreditation Alignment',
        description: 'LMS-readiness, reading level, inclusivity, and formal SAQA/QCTO/SETA accreditation alignment.',
        required: true,
        order: 7,
        fields: [
          {
            id: 'f-tone-voice',
            key: 'toneAndReadingLevel',
            label: '7.4 Target Reading Level & Language Accessibility',
            placeholder: '[INSERT: TARGET READING LEVEL — e.g. NQF 4 / Grade 12 equivalent, plain-language South African English]',
            fieldType: 'text',
            required: true,
          },
          {
            id: 'f-accreditation-details',
            key: 'accreditationAlignmentNotes',
            label: '7.5 Accreditation Body, Qualification / Unit Standard & Structure',
            placeholder: '[INSERT: ACCREDITATION / STANDARDS BODY, QUALIFICATION / UNIT STANDARD, STRUCTURE & ASSESSMENT RULES]',
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-8-final-output',
        title: '8. Final Output Requirement & QA Checklist',
        description: 'Verify LMS deployability, scenario coverage, and zero unresolved [INSERT: ...] placeholders.',
        required: true,
        order: 8,
        fields: [
          {
            id: 'f-qa-benchmark-notes',
            key: 'benchmarkQaNotes',
            label: '8.1 Benchmark Verification Notes (Financial Literacy Standard)',
            placeholder: '[INSERT: BENCHMARK VERIFICATION & SME VALIDATION NOTES]',
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-9-customisation',
        title: '9. Customisation Guide for New Courses',
        description: 'Internal planning notes and log of courses built using Master Prompt Template v9.0.',
        required: false,
        order: 9,
        fields: [
          {
            id: 'f-customisation-notes',
            key: 'customisationPlanningNotes',
            label: '9. Customisation Planning Notes',
            placeholder: '[INSERT: YOUR PLANNING NOTES]',
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'tpl-technical-engineering',
    name: 'Technical & Engineering Mastery Template',
    category: 'Technical / STEM',
    description:
      'Designed for engineering, scientific, and technical courses requiring equations, system assumptions, boundary conditions, worked calculations, and technical accuracy verification.',
    version: 'v2.0',
    isSystemReference: false,
    defaultAiMode: 'optional',
    qualityRules: [
      'Preserve exact technical terminology, units, equations, and engineering assumptions.',
      'Include step-by-step worked calculations and boundary-condition analysis.',
      'Flag unverified safety or design thresholds as Requires SME/Stakeholder Validation.',
    ],
    sections: [
      {
        id: 'sec-tech-scope',
        title: '1. Technical Scope & Engineering Assumptions',
        description: 'Mathematical models, operating envelopes, and safety boundaries.',
        required: true,
        order: 1,
        fields: [
          {
            id: 'f-equations-tools',
            key: 'technicalEquationsAndTools',
            label: 'Core Equations, Models & Software Environment',
            placeholder: '{{List governing equations, simulation tools, or lab datasets}}',
            fieldType: 'textarea',
            required: true,
          },
          {
            id: 'f-safety-envelope',
            key: 'safetyAndValidationEnvelope',
            label: 'Safety & Verification Boundaries',
            placeholder: '{{Specify operational tolerances and human engineering sign-off rules}}',
            fieldType: 'textarea',
            required: true,
          },
        ],
      },
      {
        id: 'sec-tech-delivery',
        title: '2. Worked Problem & Lab Structure',
        description: 'Applied engineering labs and failure-mode diagnostics.',
        required: true,
        order: 2,
        fields: [
          {
            id: 'f-lab-method',
            key: 'labWalkthroughMethod',
            label: 'Worked Example Format',
            placeholder: '{{e.g. Problem statement -> Assumptions -> Governing equation -> Result -> Sensitivity check}}',
            fieldType: 'textarea',
            required: true,
          },
        ],
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'tpl-regulatory-compliance',
    name: 'Regulatory & Compliance Programme Template',
    category: 'Compliance & Governance',
    description:
      'Built for regulated South African sectors (FSCA, POPIA, FAIS, NCA, OHS). Enforces strict source verification, zero fabricated citations, and audit-ready assessment evidence.',
    version: 'v2.0',
    isSystemReference: false,
    defaultAiMode: 'none',
    qualityRules: [
      'Every statutory or regulatory obligation must reference an uploaded or verified source.',
      'Flag missing Act sections or threshold values as Requires SME/Stakeholder Validation.',
      'Do not declare formal regulatory accreditation unless verified by the compliance owner.',
    ],
    sections: [
      {
        id: 'sec-reg-mandate',
        title: '1. Statutory Mandate & Authoritative Sources',
        description: 'Legislation, circulars, codes of conduct, and enforcement bodies.',
        required: true,
        order: 1,
        fields: [
          {
            id: 'f-acts',
            key: 'governingLegislation',
            label: 'Governing Acts & Conduct Standards',
            placeholder: '{{List exact Act numbers, sections, and regulatory notices}}',
            fieldType: 'textarea',
            required: true,
          },
        ],
      },
      {
        id: 'sec-reg-scenarios',
        title: '2. Breach Scenarios & Escalation Pathways',
        description: 'Realistic consumer/client protection dilemmas and reporting rules.',
        required: true,
        order: 2,
        fields: [
          {
            id: 'f-escalation',
            key: 'escalationProtocol',
            label: 'Required Escalation & Record-Keeping Rules',
            placeholder: '{{Define compliance officer escalation and audit trail rules}}',
            fieldType: 'textarea',
            required: true,
          },
        ],
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'tpl-practical-workplace',
    name: 'Practical Workplace Skills & Competency Template',
    category: 'Workplace Skills / QCTO',
    description:
      'Structured for hands-on occupational competence requiring Knowledge, Practical Skill, and Work Experience modules, observation checklists, and workplace demonstration rubrics.',
    version: 'v2.0',
    isSystemReference: false,
    defaultAiMode: 'none',
    qualityRules: [
      'Separate knowledge verification from observed practical workplace competence.',
      'Every practical outcome must be assessed via a rubric or observation checklist, never MCQ alone.',
    ],
    sections: [
      {
        id: 'sec-workplace-equip',
        title: '1. Workplace Equipment, Tools & Safety',
        description: 'Physical tools, PPE, SOPs, and workplace environment conditions.',
        required: true,
        order: 1,
        fields: [
          {
            id: 'f-tools',
            key: 'workplaceToolsAndPpe',
            label: 'Required Equipment, Tools & PPE',
            placeholder: '{{Specify machinery, POS/CRM software, PPE, or workstation setup}}',
            fieldType: 'textarea',
            required: true,
          },
        ],
      },
      {
        id: 'sec-workplace-obs',
        title: '2. Workplace Observation & Sign-Off',
        description: 'Logbook evidence and supervisor/assessor observation standards.',
        required: true,
        order: 2,
        fields: [
          {
            id: 'f-assessor-req',
            key: 'assessorObservationNotes',
            label: 'Assessor / Supervisor Evidence Requirements',
            placeholder: '{{Describe direct observation, portfolio of evidence, or role-play rules}}',
            fieldType: 'textarea',
            required: true,
          },
        ],
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

interface DomainMasterV9Config {
  id: string;
  name: string;
  category: string;
  description: string;
  defaultAiMode: 'none' | 'optional' | 'core';
  extraQualityRules: string[];
  problemStatementHint: string;
  rootCausesHint: string;
  processFailuresHint: string;
  skillGapsHint: string;
  constraintsHint: string;
  aiLiteracyGapHint: string;
  digitalReadinessHint: string;
  aiEthicsRiskHint: string;
  referenceLinksHint: string;
  regulatoryFrameworksHint: string;
  aiToolsHint: string;
  aiEthicsFrameworkHint: string;
  caseStudiesHint: string;
  aiTechAngleHint: string;
  benefitsHint: string;
  departmentsHint: string;
  aiFamiliarityHint: string;
  diagnosticsHint: string;
  pedagogicalHint: string;
  scenariosHint: string;
  aiActivitiesHint: string;
  assessmentThresholdsHint: string;
  privacyHint: string;
  aiResponsibilityHint: string;
  readingLevelHint: string;
  accreditationHint: string;
  benchmarkQaHint: string;
  customisationHint: string;
}

function createDomainMasterV9Template(cfg: DomainMasterV9Config): CourseTemplate {
  return {
    id: cfg.id,
    name: cfg.name,
    category: cfg.category,
    description: cfg.description,
    version: 'v9.0',
    isSystemReference: true,
    defaultAiMode: cfg.defaultAiMode,
    qualityRules: [
      'Protect course title, code, duration, and audience metadata against silent AI modification.',
      'Handle every [INSERT: ...] field strictly: replace with verified specifics, "Not Applicable", "To Be Confirmed", or "Requires SME/Stakeholder Validation".',
      'Never invent, fabricate, or assume facts, statutory citations, or accreditation status.',
      'Preserve all supplied curriculum topics without silent omission or generalisation.',
      'Embed minimum 3–5 workplace scenarios per module, 5+ pre-course diagnostic questions, and 5+ knowledge check questions per module.',
      'Maintain South African workplace relevance, demographic diversity, and plain-language accessibility.',
      ...cfg.extraQualityRules,
    ],
    sections: [
      {
        id: 'sec-1-problem',
        title: '1. Identify Problem / Challenge / Development Area',
        description:
          'Define the workplace performance gap, root causes, and domain-specific operational or AI considerations.',
        required: true,
        order: 1,
        fields: [
          {
            id: 'f-problem-statement',
            key: 'problemStatement',
            label: '1.1 Required Problem Statement',
            placeholder: cfg.problemStatementHint,
            fieldType: 'textarea',
            required: true,
          },
          {
            id: 'f-root-causes',
            key: 'rootCauses',
            label: '1.2 Root Causes of the Problem',
            placeholder: cfg.rootCausesHint,
            fieldType: 'textarea',
            required: true,
          },
          {
            id: 'f-process-failures',
            key: 'processFailures',
            label: '1.2 Process or System Failures Involved',
            placeholder: cfg.processFailuresHint,
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-skill-gaps',
            key: 'skillKnowledgeGaps',
            label: '1.2 Skills or Knowledge Gaps',
            placeholder: cfg.skillGapsHint,
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-constraints',
            key: 'organisationalConstraints',
            label: '1.2 Organisational or Environmental Constraints',
            placeholder: cfg.constraintsHint,
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-ai-literacy-gap',
            key: 'aiLiteracyGap',
            label: '1.3 AI Literacy Gap (AI-Integrated Courses)',
            placeholder: cfg.aiLiteracyGapHint,
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-digital-readiness',
            key: 'digitalReadinessLevel',
            label: '1.3 Data & Digital Readiness Baseline',
            placeholder: cfg.digitalReadinessHint,
            fieldType: 'text',
            required: false,
          },
          {
            id: 'f-ai-ethics-risk',
            key: 'aiEthicsComplianceRisk',
            label: '1.3 Ethical or Compliance Risks Introduced by AI',
            placeholder: cfg.aiEthicsRiskHint,
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-2-sources',
        title: '2. Sources of Information (Research Layer)',
        description:
          'Provide authoritative references, statutory/industry frameworks, and domain technology sources.',
        required: true,
        order: 2,
        fields: [
          {
            id: 'f-reference-links',
            key: 'referenceLinks',
            label: '2.1 Reference Links (URLs or Document Titles)',
            placeholder: cfg.referenceLinksHint,
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-evidence-standard',
            key: 'evidenceStandard',
            label: '2.2 Industry / Regulatory Frameworks',
            placeholder: cfg.regulatoryFrameworksHint,
            fieldType: 'textarea',
            required: true,
          },
          {
            id: 'f-ai-tools-platforms',
            key: 'aiToolsPlatforms',
            label: '2.3 AI Tools / Platforms Used in Domain',
            placeholder: cfg.aiToolsHint,
            fieldType: 'text',
            required: false,
          },
          {
            id: 'f-ai-ethics-framework',
            key: 'aiEthicsFramework',
            label: '2.3 Relevant AI Ethics Framework',
            placeholder: cfg.aiEthicsFrameworkHint,
            fieldType: 'text',
            required: false,
          },
          {
            id: 'f-industry-case-studies',
            key: 'industryCaseStudies',
            label: '2.3 Industry Case Studies or Use Cases',
            placeholder: cfg.caseStudiesHint,
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-3-structure',
        title: '3. Course Structure, Benefits, Audience & Diagnostics',
        description:
          'Course overview, 3-column benefits, target audience AI familiarity, prerequisites, and diagnostics.',
        required: true,
        order: 3,
        fields: [
          {
            id: 'f-ai-tech-angle',
            key: 'aiTechAngle',
            label: '3.2 AI or Technology Angle of This Course',
            placeholder: cfg.aiTechAngleHint,
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-benefits-matrix',
            key: 'benefitsSummary',
            label: '3.4 Organisational, Employee & Risk-Reduction Benefits',
            placeholder: cfg.benefitsHint,
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-departments',
            key: 'targetDepartments',
            label: '3.6 Target Departments',
            placeholder: cfg.departmentsHint,
            fieldType: 'text',
            required: false,
          },
          {
            id: 'f-ai-familiarity',
            key: 'aiFamiliarityLevel',
            label: '3.6 Assumed AI Familiarity (NONE / BASIC / INTERMEDIATE / ADVANCED)',
            placeholder: cfg.aiFamiliarityHint,
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-diagnostic-questions',
            key: 'preCourseDiagnosticQuestions',
            label: '3.8 Pre-Course Diagnostic Questions (5–10 Questions)',
            placeholder: cfg.diagnosticsHint,
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-4-modules',
        title: '4. Module Structure (Foundational, Practical & Integration)',
        description:
          'Core module requirements, domain frameworks, minimum 3–5 workplace scenarios, and mandatory deliverables.',
        required: true,
        order: 4,
        fields: [
          {
            id: 'f-pedagogical-approach',
            key: 'pedagogicalApproach',
            label: '4.1–4.3 Instructional Flow, Tools, Procedures & Deliverables',
            placeholder: cfg.pedagogicalHint,
            fieldType: 'textarea',
            required: true,
          },
          {
            id: 'f-workplace-scenarios',
            key: 'workplaceScenariosNotes',
            label: '4.2.2–4.2.3 Workplace & AI Application Scenarios (Min 3–5 + 2 AI)',
            placeholder: cfg.scenariosHint,
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-5-learning-design',
        title: '5. Learning Design & Assessment Requirements',
        description:
          'Applied learning activities, formative/summative assessment design, weightings, and pass marks.',
        required: true,
        order: 5,
        fields: [
          {
            id: 'f-ai-learning-activities',
            key: 'aiEnhancedActivities',
            label: '5.2 Applied & AI-Enhanced Learning Design (Demos, Simulations, Critique)',
            placeholder: cfg.aiActivitiesHint,
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-assessment-thresholds',
            key: 'assessmentThresholds',
            label: '5.3 Practical Task Weighting & Final Assessment Pass Mark %',
            placeholder: cfg.assessmentThresholdsHint,
            fieldType: 'text',
            required: false,
          },
        ],
      },
      {
        id: 'sec-6-ethics',
        title: '6. Ethics, Compliance & AI Responsibility',
        description:
          'Confidentiality, POPIA/GDPR privacy, psychological safety, bias, transparency, and human oversight.',
        required: true,
        order: 6,
        fields: [
          {
            id: 'f-privacy-notes',
            key: 'privacyGovernanceNotes',
            label: '6.1 Core Ethics, Confidentiality & Data Privacy (POPIA / GDPR)',
            placeholder: cfg.privacyHint,
            fieldType: 'textarea',
            required: false,
          },
          {
            id: 'f-ai-responsibility',
            key: 'aiResponsibleUseNotes',
            label: '6.2 AI Ethics & Responsible AI (Bias, Disclosure, Human Override & Sovereignty)',
            placeholder: cfg.aiResponsibilityHint,
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-7-output-format',
        title: '7. Output Format, Accessibility & Accreditation Alignment',
        description:
          'LMS-readiness, reading level, inclusivity, and formal SAQA/QCTO/SETA accreditation alignment.',
        required: true,
        order: 7,
        fields: [
          {
            id: 'f-tone-voice',
            key: 'toneAndReadingLevel',
            label: '7.4 Target Reading Level & Language Accessibility',
            placeholder: cfg.readingLevelHint,
            fieldType: 'text',
            required: true,
          },
          {
            id: 'f-accreditation-details',
            key: 'accreditationAlignmentNotes',
            label: '7.5 Accreditation Body, Qualification / Unit Standard & Structure',
            placeholder: cfg.accreditationHint,
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-8-final-output',
        title: '8. Final Output Requirement & QA Checklist',
        description:
          'Verify LMS deployability, scenario coverage, and zero unresolved [INSERT: ...] placeholders.',
        required: true,
        order: 8,
        fields: [
          {
            id: 'f-qa-benchmark-notes',
            key: 'benchmarkQaNotes',
            label: '8.1 Benchmark Verification Notes & SME Sign-Off',
            placeholder: cfg.benchmarkQaHint,
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
      {
        id: 'sec-9-customisation',
        title: '9. Customisation Guide for New Courses',
        description:
          'Internal planning notes and log of courses built using this Master v9.0 domain template.',
        required: false,
        order: 9,
        fields: [
          {
            id: 'f-customisation-notes',
            key: 'customisationPlanningNotes',
            label: '9. Customisation Planning Notes',
            placeholder: cfg.customisationHint,
            fieldType: 'textarea',
            required: false,
          },
        ],
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const ADDITIONAL_MASTER_V9_TEMPLATES: CourseTemplate[] = [
  createDomainMasterV9Template({
    id: 'tpl-leadership-ei-v9',
    name: 'Leadership, Emotional Intelligence & People Management v9.0',
    category: 'Leadership & Emotional Intelligence',
    description:
      'Official 9-section eStudy v9.0 blueprint for Emotional Intelligence (EQ), resonant leadership, psychological safety, difficult conversations, and people management grounded in Mayer-Salovey, Goleman, and South African workplace leadership standards.',
    defaultAiMode: 'optional',
    extraQualityRules: [
      'Anchor every emotional intelligence skill in recognised evidence-based models (Mayer-Salovey 4-Branch, Goleman EQ Domains, RULER, SBI Feedback, Nonviolent Communication).',
      'Include observable behavioural scripts, de-escalation dialogues, and self-regulation reflection exercises rather than abstract leadership platitudes.',
      'Ensure case studies honour South African multicultural workplace dynamics, power distance, and Labour Relations Act procedural fairness.',
    ],
    problemStatementHint:
      'This course addresses the inability of [INSERT: TEAM LEADS / MANAGERS / SPECIALISTS] to regulate emotional triggers, read team affect accurately, and lead psychologically safe conversations during high-pressure change, resulting in [INSERT: ELEVATED CONFLICT, TURNOVER, ENGAGEMENT DROP, OR PERFORMANCE AVOIDANCE].',
    rootCausesHint:
      '[INSERT: TECHNICAL PROMOTION WITHOUT PEOPLE-LEADERSHIP COACHING] [INSERT: ABSENCE OF STRUCTURED FEEDBACK RITUALS] [INSERT: UNMANAGED BURNOUT AND DEFENSIVE COMMUNICATION HABITS]',
    processFailuresHint:
      '[INSERT: REACTIVE PERFORMANCE REVIEWS, UNCLEAR ESCALATION PATHWAYS, OR LACK OF PSYCHOLOGICAL SAFETY IN TEAM RETROSPECTIVES]',
    skillGapsHint:
      '[INSERT: EMOTIONAL SELF-AWARENESS, IMPULSE REGULATION UNDER PRESSURE, ACTIVE EMPATHETIC LISTENING, SBI FEEDBACK DELIVERY, CONFLICT MEDIATION]',
    constraintsHint:
      '[INSERT: HYBRID/REMOTE TEAM DISPERSION, HIGH WORKLOAD PRESSURE, MULTILINGUAL SOUTH AFRICAN WORKFORCE DYNAMICS]',
    aiLiteracyGapHint:
      '[INSERT: OVER-RELIANCE ON AI-DRAFTED SENSITIVE HR/FEEDBACK MESSAGES WITHOUT EMPATHY CALIBRATION OR HUMAN REVIEW]',
    digitalReadinessHint:
      '[INSERT: BASIC — LEARNERS USE TEAMS/SLACK, EMAIL, AND HRIS PERFORMANCE TOOLS DAILY]',
    aiEthicsRiskHint:
      '[INSERT: POPIA PRIVACY EXPOSURE IF EMPLOYEE SENTIMENT OR GRIEVANCE NOTES ARE PASTED INTO PUBLIC LLMS; RISK OF IMPERSONAL AUTOMATED COACHING]',
    referenceLinksHint:
      '[INSERT: MAYER, SALOVEY & CARUSO (2004) FOUR-BRANCH ABILITY MODEL] [INSERT: GOLEMAN (1998) EMOTIONAL INTELLIGENCE COMPETENCY FRAMEWORK] [INSERT: EDMONDSON (1999) PSYCHOLOGICAL SAFETY RESEARCH]',
    regulatoryFrameworksHint:
      '[INSERT: LABOUR RELATIONS ACT (LRA 66 OF 1995) CODE OF GOOD PRACTICE, EMPLOYMENT EQUITY ACT, POPIA, KING IV ETHICAL LEADERSHIP]',
    aiToolsHint:
      '[INSERT: APPROVED ENTERPRISE COACHING COPILOT, ROLE-PLAY SIMULATION PROMPTS, OR "NONE — HUMAN INTERPERSONAL FOCUS"]',
    aiEthicsFrameworkHint:
      '[INSERT: UNESCO AI ETHICS (HUMAN AGENCY & PRIVACY), POPIA SECTION 19 CONFIDENTIALITY SAFEGUARDS]',
    caseStudiesHint:
      '[INSERT: CASE 1 — INTER-DEPARTMENTAL DEADLOCK IN HYBRID FINTECH TEAM] [INSERT: CASE 2 — DE-ESCALATING DEFENSIVE HIGH-PERFORMER DURING RESTRUCTURING]',
    aiTechAngleHint:
      '[INSERT: OPTIONAL — ROLE-PLAY DIALOGUE PREP AND COMMUNICATION TONE REFLECTION WITHOUT EXPOSING EMPLOYEE PII]',
    benefitsHint:
      '[INSERT: ORG: LOWER REGRETTABLE TURNOVER & STRONGER ENGAGEMENT | EMPLOYEE: CALMER CONFLICT RESOLUTION & CREDIBLE EXECUTIVE PRESENCE | RISK: FEWER CCMA GRIEVANCES & BURNOUT INCIDENTS]',
    departmentsHint:
      '[INSERT: ALL PEOPLE MANAGERS, TEAM LEADERS, HR BUSINESS PARTNERS, PROJECT LEADS, CLIENT-FACING SPECIALISTS]',
    aiFamiliarityHint:
      '[INSERT: BASIC — LEARNERS MAY EXPERIMENT WITH DRAFTING ROUTINE MESSAGES BUT MUST LEAD HUMAN CONVERSATIONS AUTHENTICALLY]',
    diagnosticsHint:
      '[INSERT: 6–10 SCENARIO-BASED EQ DIAGNOSTIC ITEMS COVERING SELF-AWARENESS, IMPULSE CONTROL, EMPATHY ACCURACY, SBI FEEDBACK, AND ETHICAL AI BOUNDARIES]',
    pedagogicalHint:
      '[INSERT: FRAMEWORK EXPLANATION -> OBSERVABLE VERBATIM SCRIPT -> WORKED BEFORE/AFTER DIALOGUE -> TIMED ROLE-PLAY PRACTICE -> WORKPLACE TRANSFER JOURNAL]',
    scenariosHint:
      '[INSERT: SCENARIO 1: HEATED SPRINT RETROSPECTIVE | SCENARIO 2: UNDERPERFORMANCE CONVERSATION | SCENARIO 3: SILENT WITHDRAWAL IN HYBRID TEAM | SCENARIO 4: UPWARD STAKEHOLDER PUSHBACK | AI SCENARIO: AUDITING AN AI-DRAFTED APOLOGY EMAIL]',
    aiActivitiesHint:
      '[INSERT: CRITIQUE A COLD AI-GENERATED FEEDBACK SCRIPT AND REWRITE USING SBI + EMPATHY VALIDATION; PRACTISE 90-SECOND COGNITIVE REAPPRAISAL DRILL]',
    assessmentThresholdsHint:
      '[INSERT: 40% APPLIED CASE & ROLE-PLAY PORTFOLIO · 60% SUMMATIVE SCENARIO ASSESSMENT · 70% PASS MARK]',
    privacyHint:
      '[INSERT: STRICT ANONYMISATION IN REFLECTION JOURNALS; NO IDENTIFYING COLLEAGUE DETAILS SHARED IN GROUP DEBRIEFS OR EXTERNAL TOOLS; POPIA COMPLIANCE]',
    aiResponsibilityHint:
      '[INSERT: NEVER OUTSOURCE COMPASSION, DISCIPLINARY CONVERSATIONS, OR EMOTIONAL PERFORMANCE RATINGS TO AUTOMATED AI SCORING]',
    readingLevelHint:
      '[INSERT: NQF 5–6 EQUIVALENT — CLEAR, EMPATHETIC, NON-JARGON SOUTH AFRICAN BUSINESS ENGLISH]',
    accreditationHint:
      '[INSERT: NON-CREDIT CPD / SERVICES SETA OR LEADERSHIP ACADEMY ALIGNMENT — VERIFY UNIT STANDARD BEFORE CLAIMING NQF CREDITS]',
    benchmarkQaHint:
      '[INSERT: VERIFIED BY ORGANISATIONAL PSYCHOLOGIST / LEADERSHIP SME FOR BEHAVIOURAL RIGOUR AND SA LABOUR ALIGNMENT]',
    customisationHint:
      '[INSERT: TAILOR LEADERSHIP LEVEL (FIRST-TIME SUPERVISOR VS SENIOR EXECUTIVE) AND INDUSTRY CONFLICT SCENARIOS]',
  }),
  createDomainMasterV9Template({
    id: 'tpl-cybersecurity-privacy-v9',
    name: 'Cybersecurity, Data Protection & POPIA Governance v9.0',
    category: 'Cybersecurity & Data Privacy',
    description:
      'Official 9-section eStudy v9.0 blueprint for information security awareness, phishing defence, incident response, ISO/IEC 27001 controls, Cybercrimes Act compliance, and POPIA personal information protection.',
    defaultAiMode: 'core',
    extraQualityRules: [
      'Cite only verified sections of POPIA (Act 4 of 2013), the Cybercrimes Act (Act 19 of 2020), or ISO/IEC 27001 controls provided by SME/sources.',
      'Differentiate clear incident triage steps, escalation SLAs, and evidence preservation rules without creating hazardous exploit instructions.',
    ],
    problemStatementHint:
      'This course addresses the inability of [INSERT: CORPORATE STAFF / IT OPERATIONS / DATA CUSTODIANS] to detect social engineering, classify sensitive records, and contain breaches within SLA, resulting in [INSERT: RANSOMWARE EXPOSURE, POPIA SECTION 22 NOTIFICATION BREACHES, OR FINANCIAL LOSS].',
    rootCausesHint:
      '[INSERT: HABITUAL CLICKING OF URGENT CREDENTIAL REQUESTS] [INSERT: SHADOW AI UPLOADS OF CLIENT DATA] [INSERT: UNCLEAR BREACH ESCALATION OWNERSHIP]',
    processFailuresHint:
      '[INSERT: INCONSISTENT MFA ENFORCEMENT, UNMONITORED THIRD-PARTY DATA EXPORTS, DELAYED INCIDENT TICKETING]',
    skillGapsHint:
      '[INSERT: PHISHING HEADER/URL TRIAGE, POPIA 8 CONDITIONS APPLICATION, DATA CLASSIFICATION, SECURE PROMPT HYGIENE, BREACH CONTAINMENT]',
    constraintsHint:
      '[INSERT: HYBRID WORK NETWORKS, LEGACY LINE-OF-BUSINESS APPS, HIGH-VOLUME CLIENT EMAILS]',
    aiLiteracyGapHint:
      '[INSERT: STAFF PASTING CLIENT ID NUMBERS OR SOURCE CODE INTO UNAPPROVED PUBLIC GENAI TOOLS; INABILITY TO SPOT AI-CLONED VOICE/BEC FRAUD]',
    digitalReadinessHint:
      '[INSERT: INTERMEDIATE — COMFORTABLE WITH CORPORATE M365/GOOGLE WORKSPACE, VPN, AND PASSWORD MANAGERS]',
    aiEthicsRiskHint:
      '[INSERT: UNINTENTIONAL CROSS-BORDER DATA TRANSFER UNDER POPIA SECTION 72 VIA CLOUD AI APIS]',
    referenceLinksHint:
      '[INSERT: INFORMATION REGULATOR SOUTH AFRICA POPIA GUIDANCE NOTES] [INSERT: NIST CSF 2.0] [INSERT: ISO/IEC 27001:2022 ANNEX A CONTROLS]',
    regulatoryFrameworksHint:
      '[INSERT: PROTECTION OF PERSONAL INFORMATION ACT (POPIA 4 OF 2013), CYBERCRIMES ACT (19 OF 2020), NIST CSF 2.0, ISO/IEC 27001]',
    aiToolsHint:
      '[INSERT: ENTERPRISE DLP-GOVERNED COPILOT, SECURITY SIEM SUMMARISER, PHISHING SIMULATION ENGINE]',
    aiEthicsFrameworkHint:
      '[INSERT: NIST AI RISK MANAGEMENT FRAMEWORK (AI RMF), POPIA ACCOUNTABILITY & PURPOSE SPECIFICATION]',
    caseStudiesHint:
      '[INSERT: CASE 1 — DEEPFAKE CFO WIRE-TRANSFER BEC ATTEMPT] [INSERT: CASE 2 — MISCONFIGURED CLOUD BUCKET & SECTION 22 REGULATOR NOTICE]',
    aiTechAngleHint:
      '[INSERT: INTEGRATED — DEFENDING AGAINST AI-AUTHORED PHISHING/DEEPFAKES WHILE ENFORCING ZERO-PII PROMPTING RULES]',
    benefitsHint:
      '[INSERT: ORG: REDUCED BREACH IMPACT & AUDIT READINESS | EMPLOYEE: CONFIDENT DAILY CYBER HYGIENE | RISK: LOWER REGULATORY FINES & DATA LOSS]',
    departmentsHint:
      '[INSERT: ALL STAFF, FINANCE, HR, IT SUPPORT, LEGAL & COMPLIANCE, SOFTWARE ENGINEERING]',
    aiFamiliarityHint:
      '[INSERT: BASIC TO INTERMEDIATE — USERS MUST DISTINGUISH SANCTIONED ENTERPRISE AI FROM PUBLIC SHADOW AI]',
    diagnosticsHint:
      '[INSERT: 8 DIAGNOSTIC ITEMS TESTING PASSWORD HYGIENE, BEC RED FLAGS, POPIA LAWFUL PROCESSING, SHADOW AI LEAKAGE, AND INCIDENT TRIAGE]',
    pedagogicalHint:
      '[INSERT: THREAT MECHANISM -> RED-FLAG ANATOMY -> STEP-BY-STEP DEFENCE PROTOCOL -> TIMED INCIDENT DRILL -> ESCALATION CHECKLIST]',
    scenariosHint:
      '[INSERT: 4 INCIDENT SCENARIOS (URGENT PAYROLL CHANGE, LOST UNENCRYPTED LAPTOP, VENDOR COMPROMISE, RANSOMWARE POPUP) + 2 AI SCENARIOS (CLONED VOICE CALL, PII IN PROMPT)]',
    aiActivitiesHint:
      '[INSERT: SANITISE A REDACTED CUSTOMER DATASET BEFORE AI ANALYSIS; AUDIT AN AI-GENERATED INCIDENT REPORT FOR MISSING TIMELINE EVIDENCE]',
    assessmentThresholdsHint:
      '[INSERT: 35% INCIDENT SIMULATION LAB · 65% SUMMATIVE COMPLIANCE EXAM · 80% PASS MARK]',
    privacyHint:
      '[INSERT: ZERO LIVE CREDENTIALS OR REAL CLIENT RECORDS IN TRAINING LABS; FULL POPIA SECTION 19 SECURITY SAFEGUARD COMPLIANCE]',
    aiResponsibilityHint:
      '[INSERT: HUMAN SOC ANALYST SIGN-OFF REQUIRED BEFORE ACCOUNT LOCKOUT, CONTAINMENT ISOLATION, OR REGULATOR REPORTING]',
    readingLevelHint:
      '[INSERT: NQF 5–6 EQUIVALENT — CRISP OPERATIONAL ENGLISH WITH CLEAR GLOSSARY FOR SECURITY TERMS]',
    accreditationHint:
      '[INSERT: MICT SETA CYBERSECURITY SKILLS PROGRAMME / ISC2-ALIGNED CPD — VALIDATE UNIT STANDARD CODES WITH SME]',
    benchmarkQaHint:
      '[INSERT: VERIFIED BY INFORMATION OFFICER / CISO AGAINST INTERNAL INCIDENT RESPONSE PLAYBOOK]',
    customisationHint:
      '[INSERT: INSERT ORGANISATION-SPECIFIC SOC HOTLINE, DLP CLASSIFICATION LABELS, AND APPROVED AI ALLOWLIST]',
  }),
  createDomainMasterV9Template({
    id: 'tpl-ohs-safety-v9',
    name: 'Occupational Health, Safety & Risk Management v9.0',
    category: 'Health, Safety & Environment',
    description:
      'Official 9-section eStudy v9.0 blueprint for OHS Act compliance, HIRA hazard identification, lockout/tagout, PPE governance, emergency drills, and incident root-cause investigation.',
    defaultAiMode: 'optional',
    extraQualityRules: [
      'Never compromise or shortcut life-critical safety steps, PPE requirements, permit-to-work sign-offs, or statutory reporting windows.',
      'Align terminology strictly with the South African Occupational Health and Safety Act (85 of 1993) and General Safety Regulations.',
    ],
    problemStatementHint:
      'This course addresses the inability of [INSERT: SITE SUPERVISORS / OPERATORS / SHE REPS] to execute pre-task HIRA, enforce Lockout/Tagout (LOTO), and close corrective actions, resulting in [INSERT: PREVENTABLE LOST-TIME INJURIES, NEAR-MISS UNDERREPORTING, OR DEPARTMENT OF LABOUR PROHIBITION NOTICES].',
    rootCausesHint:
      '[INSERT: NORMALISATION OF DEVIANCE UNDER PRODUCTION PRESSURE] [INSERT: GENERIC COPY-PASTED RISK ASSESSMENTS] [INSERT: DELAYED NEAR-MISS FEEDBACK LOOPS]',
    processFailuresHint:
      '[INSERT: INCOMPLETE PERMIT-TO-WORK HANDOVERS, OUTDATED MSDS REGISTERS, UNCALIBRATED GAS/PPE CHECKS]',
    skillGapsHint:
      '[INSERT: DYNAMIC HIRA SCORING, HIERARCHY OF CONTROLS SELECTION, LOTO VERIFICATION, 5-WHY INCIDENT INVESTIGATION]',
    constraintsHint:
      '[INSERT: MULTI-SHIFT INDUSTRIAL OPERATIONS, CONTRACTOR ONBOARDING TURNOVER, MULTILINGUAL FLOOR TEAMS]',
    aiLiteracyGapHint:
      '[INSERT: USING AI TO GENERATE GENERIC HIRA TABLES WITHOUT PHYSICAL SITE WALKTHROUGH VERIFICATION]',
    digitalReadinessHint:
      '[INSERT: BASIC — MOBILE/TABLET SAFETY CHECKLIST APPS AND DIGITAL INCIDENT LOGGING]',
    aiEthicsRiskHint:
      '[INSERT: AUTOMATED RISK SCORING FALSELY CLEARING HAZARDOUS CONFINED-SPACE OR WORKING-AT-HEIGHT PERMITS WITHOUT HUMAN INSPECTOR SIGN-OFF]',
    referenceLinksHint:
      '[INSERT: OHSA 85 OF 1993 & REGULATIONS] [INSERT: ISO 45001:2018 CLAUSES 6–10] [INSERT: COIDA REPORTING FORMS]',
    regulatoryFrameworksHint:
      '[INSERT: OCCUPATIONAL HEALTH AND SAFETY ACT (85 OF 1993), MINE HEALTH & SAFETY ACT (WHERE APPLICABLE), ISO 45001:2018, NEMA]',
    aiToolsHint:
      '[INSERT: DIGITAL SHEQ CHECKLIST SYSTEM, COMPUTER-VISION PPE MONITORING (GOVERNED), OR "NONE — PRACTICAL SAFETY FOCUS"]',
    aiEthicsFrameworkHint:
      '[INSERT: HUMAN-IN-THE-LOOP SAFETY CRITICALITY PRINCIPLE; POPIA EMPLOYEE MEDICAL PRIVACY]',
    caseStudiesHint:
      '[INSERT: CASE 1 — UNISOLATED CONVEYOR MAINTENANCE NEAR-MISS] [INSERT: CASE 2 — CONTRACTOR WORKING-AT-HEIGHT PERMIT BREAKDOWN]',
    aiTechAngleHint:
      '[INSERT: OPTIONAL — ASSISTING SAFETY TREND SUMMARISATION WHILE MANDATING PHYSICAL HUMAN VERIFICATION ON EVERY HAZARD CONTROL]',
    benefitsHint:
      '[INSERT: ORG: ZERO-HARM CULTURE & LOWER LTIFR | EMPLOYEE: EMPOWERED STOP-WORK AUTHORITY | RISK: FULL STATUTORY AUDIT DEFENSIBILITY]',
    departmentsHint:
      '[INSERT: OPERATIONS, MAINTENANCE, WAREHOUSING, SHEQ, SITE CONTRACTORS, SHE REPRESENTATIVES]',
    aiFamiliarityHint:
      '[INSERT: NONE TO BASIC — FOCUS ON PRACTICAL FLOOR SAFETY AND DIGITAL LOGGING ACCURACY]',
    diagnosticsHint:
      '[INSERT: 7 DIAGNOSTIC QUESTIONS COVERING HIERARCHY OF CONTROLS, LOTO SEQUENCE, SHE REP DUTIES, SECTION 24 REPORTING, AND HIRA]',
    pedagogicalHint:
      '[INSERT: STATUTORY DUTY -> HAZARD RECOGNITION VISUAL -> CONTROL STEP-BY-STEP SOP -> OBSERVED SAFETY WALKTHROUGH -> CORRECTIVE ACTION LOG]',
    scenariosHint:
      '[INSERT: 5 SITE SCENARIOS (CONFINED SPACE, CHEMICAL SPILL, FORKLIFT PEDESTRIAN ZONE, CONTRACTOR STOP-WORK, HEAT STRESS) + AI HIRA CRITIQUE]',
    aiActivitiesHint:
      '[INSERT: AUDIT AN AI-DRAFTED HIRA FOR A WAREHOUSE TASK AND IDENTIFY MISSING SITE-SPECIFIC CONTROLS AND WEATHER/LIGHTING HAZARDS]',
    assessmentThresholdsHint:
      '[INSERT: 50% OBSERVED PRACTICAL HIRA & LOTO DEMONSTRATION · 50% STATUTORY KNOWLEDGE CHECK · 80% PASS MARK]',
    privacyHint:
      '[INSERT: PROTECT INJURED WORKER MEDICAL RECORDS UNDER POPIA SPECIAL PERSONAL INFORMATION RULES; BLAMELESS LEARNING CULTURE]',
    aiResponsibilityHint:
      '[INSERT: AI NEVER APPROVES PERMITS TO WORK, LOTO ISOLATION, OR MEDICAL FITNESS CERTIFICATIONS]',
    readingLevelHint:
      '[INSERT: NQF 3–4 EQUIVALENT — HIGH-CLARITY VISUAL INSTRUCTIONAL PLAIN ENGLISH FOR DIVERSE SITE TEAMS]',
    accreditationHint:
      '[INSERT: HWSETA / MERSETA / TETA / QCTO OHS REPRESENTATIVE UNIT STANDARD ALIGNMENT — CONFIRM EXACT US ID BEFORE ISSUE]',
    benchmarkQaHint:
      '[INSERT: VALIDATED BY REGISTERED SACPCMP / SAIOSH SAFETY PROFESSIONAL]',
    customisationHint:
      '[INSERT: CUSTOMISE FOR MANUFACTURING, MINING, LOGISTICS, CONSTRUCTION, OR OFFICE ERGONOMICS]',
  }),
  createDomainMasterV9Template({
    id: 'tpl-agile-project-ops-v9',
    name: 'Agile Project Management & Operations Excellence v9.0',
    category: 'Project Management & Operations',
    description:
      'Official 9-section eStudy v9.0 blueprint for hybrid PMBOK/PRINCE2/Agile delivery, sprint cadence, scope & earned-value governance, bottleneck elimination, and operational SLA management.',
    defaultAiMode: 'core',
    extraQualityRules: [
      'Provide concrete mathematical worked examples for critical path, velocity forecasting, WIP limits, or earned value variance (CPI/SPI).',
      'Balance agile adaptability with executive governance gates, budget accountability, and realistic South African vendor/supply constraints.',
    ],
    problemStatementHint:
      'This course addresses the inability of [INSERT: PROJECT MANAGERS / OPS LEADS / SCRUM MASTERS] to control scope creep, sequence cross-team dependencies, and forecast delivery reliably, resulting in [INSERT: SCHEDULE SLIPPAGE, BUDGET OVERRUNS, AND STAKEHOLDER ESCALATIONS].',
    rootCausesHint:
      '[INSERT: AMBIGUOUS DEFINITION OF DONE] [INSERT: UNTRACKED WIP & MULTITASKING] [INSERT: WEAK CHANGE-CONTROL DISCIPLINE]',
    processFailuresHint:
      '[INSERT: DISCONNECTED PMO STATUS REPORTING VS SPRINT BACKLOGS; LATE RISK ESCALATION]',
    skillGapsHint:
      '[INSERT: WBS/BACKLOG SLICING, RISK RAID MANAGEMENT, EARNED VALUE FORECASTING, RETROSPECTIVE ACTION CLOSURE]',
    constraintsHint:
      '[INSERT: CROSS-FUNCTIONAL MATRIX TEAMS, PROCUREMENT LEAD TIMES, COMPETING EXECUTIVE PRIORITIES]',
    aiLiteracyGapHint:
      '[INSERT: BLIND ACCEPTANCE OF AI-ESTIMATED STORY POINTS OR PROJECT TIMELINES WITHOUT HISTORICAL VELOCITY CALIBRATION]',
    digitalReadinessHint:
      '[INSERT: INTERMEDIATE — PROFICIENT IN JIRA/ASANA/MS PROJECT, CONFLUENCE, AND SPREADSHEET TRACKERS]',
    aiEthicsRiskHint:
      '[INSERT: USING PRODUCTIVITY METRICS OR AI VELOCITY TRACKERS FOR PUNITIVE INDIVIDUAL SURVEILLANCE INSTEAD OF SYSTEM FLOW]',
    referenceLinksHint:
      '[INSERT: PMI PMBOK GUIDE 7TH ED] [INSERT: SCRUM GUIDE 2020] [INSERT: THEORY OF CONSTRAINTS / LEAN SIX SIGMA BODY OF KNOWLEDGE]',
    regulatoryFrameworksHint:
      '[INSERT: PMI / PRINCE2 GOVERNANCE STANDARDS, KING IV IT & PROJECT OVERSIGHT, PFMA/MFMA SUPPLY CHAIN RULES (PUBLIC SECTOR)]',
    aiToolsHint:
      '[INSERT: ENTERPRISE PROJECT COPILOT, JIRA/AZURE DEVOPS AUTOMATION, RISK LOG SUMMARISER]',
    aiEthicsFrameworkHint:
      '[INSERT: TRANSPARENT ESTIMATION GOVERNANCE & NON-PUNITIVE FLOW ANALYTICS]',
    caseStudiesHint:
      '[INSERT: CASE 1 — CORE ERP ROLLOUT RECOVERY PLAN] [INSERT: CASE 2 — CUTTING SERVICE-DESK CYCLE TIME BY 35% WITH KANBAN WIP LIMITS]',
    aiTechAngleHint:
      '[INSERT: INTEGRATED — AI-ASSISTED WBS DECOMPOSITION, RAID RISK BRAIN-STORMING, AND STATUS SYNTHESIS WITH HUMAN SPONSOR VERIFICATION]',
    benefitsHint:
      '[INSERT: ORG: PREDICTABLE ON-TIME/ON-BUDGET DELIVERY | EMPLOYEE: LESS FIREFIGHTING & CLEARER PRIORITIES | RISK: EARLY SCOPE & VENDOR RISK MITIGATION]',
    departmentsHint:
      '[INSERT: PMO, IT DELIVERY, OPERATIONS, CONTINUOUS IMPROVEMENT, BUSINESS TRANSFORMATION]',
    aiFamiliarityHint:
      '[INSERT: INTERMEDIATE — LEARNERS PROMPT AI FOR ARTIFACT DRAFTS THEN VALIDATE DEPENDENCIES & MATH MANUALLY]',
    diagnosticsHint:
      '[INSERT: 8 DIAGNOSTICS TESTING CRITICAL PATH, WIP LIMITS, SCOPE CHANGE CONTROL, CPI/SPI INTERPRETATION, AND AI ESTIMATION BIAS]',
    pedagogicalHint:
      '[INSERT: DELIVERY PRINCIPLE -> WORKED SCHEDULE/BUDGET CALCULATION -> ARTIFACT TEMPLATE -> CRISIS SIMULATION -> EXECUTIVE READOUT]',
    scenariosHint:
      '[INSERT: 4 DELIVERY SCENARIOS (MID-SPRINT SCOPE INJECTION, CRITICAL VENDOR DELAY, RED RAG STEERCO, TEAM BOTTLENECK) + 2 AI SCENARIOS]',
    aiActivitiesHint:
      '[INSERT: GENERATE A RISK REGISTER FROM A PROJECT CHARTER WITH AI, THEN AUDIT FOR 5 MISSING OPERATIONAL DEPENDENCIES AND HUMAN CONTROLS]',
    assessmentThresholdsHint:
      '[INSERT: 45% CAPSTONE PROJECT PLAN & RAID LOG · 55% APPLIED SCENARIO EXAM · 70% PASS MARK]',
    privacyHint:
      '[INSERT: EXCLUDE CONFIDENTIAL PRICING, VENDOR BIDS, AND STAFF PERFORMANCE FILES FROM UNAPPROVED CLOUD TOOLS]',
    aiResponsibilityHint:
      '[INSERT: PROJECT MANAGER RETAINS FULL ACCOUNTABILITY FOR SCHEDULE COMMITMENTS, BUDGET SIGN-OFF, AND GO/NO-GO DECISIONS]',
    readingLevelHint:
      '[INSERT: NQF 6 EQUIVALENT — STRUCTURED, ACTIONABLE MANAGEMENT ENGLISH]',
    accreditationHint:
      '[INSERT: PMI PDU / SERVICES SETA PROJECT MANAGEMENT NQF 5–6 ALIGNMENT — VERIFY REGISTERED CREDENTIALS]',
    benchmarkQaHint:
      '[INSERT: REVIEWED BY CERTIFIED PMP / SENIOR OPS DIRECTOR FOR CALCULATION AND GOVERNANCE ACCURACY]',
    customisationHint:
      '[INSERT: ADAPT RATIO OF PREDICTIVE WATERFALL VS AGILE/KANBAN TO MATCH ORGANISATIONAL PMO MATURITY]',
  }),
  createDomainMasterV9Template({
    id: 'tpl-cx-sales-excellence-v9',
    name: 'Customer Experience, Service Excellence & Consultative Sales v9.0',
    category: 'Customer Experience & Sales',
    description:
      'Official 9-section eStudy v9.0 blueprint for omnichannel CX design, Treating Customers Fairly (TCF), ethical consultative discovery, objection handling, and complaint-to-loyalty recovery.',
    defaultAiMode: 'optional',
    extraQualityRules: [
      'Enforce ethical sales standards, CPA/NCA/TCF transparency, and zero manipulative dark patterns or misleading claims.',
      'Include verbatim call/chat/in-person scripts, discovery question trees, and root-cause complaint recovery workflows.',
    ],
    problemStatementHint:
      'This course addresses the inability of [INSERT: CLIENT ADVISORS / CONTACT CENTRE AGENTS / ACCOUNT MANAGERS] to diagnose true customer needs, resolve escalated complaints on first contact, and advise transparently, resulting in [INSERT: LOW CSAT/NPS, HIGH CHURN, AND CPA/OMBUDSMAN COMPLAINTS].',
    rootCausesHint:
      '[INSERT: TRANSACTIONAL SCRIPT-READING WITHOUT DISCOVERY] [INSERT: DEFENSIVE HANDLING OF ANGRY CLIENTS] [INSERT: SILOED CRM HANDOFFS]',
    processFailuresHint:
      '[INSERT: RIGID AHT TARGETS PENALISING THOROUGH RESOLUTION; MISSING FIRST-CALL EMPOWERMENT THRESHOLDS]',
    skillGapsHint:
      '[INSERT: CONSULTATIVE SPIN/NEEDS DISCOVERY, LAST-STEP SERVICE RECOVERY, OBJECTION REFRAMING, TCF PLAIN-LANGUAGE DISCLOSURE]',
    constraintsHint:
      '[INSERT: HIGH QUEUE VOLUMES, OMNICHANNEL SWITCHING (WHATSAPP/VOICE/EMAIL), STRICT COMPLIANCE DISCLOSURES]',
    aiLiteracyGapHint:
      '[INSERT: SENDING UNEDITED ROBOTIC AI CHAT REPLIES THAT MISS EMOTIONAL URGENCY OR VIOLATE CPA DISCLOSURE RULES]',
    digitalReadinessHint:
      '[INSERT: BASIC — DAILY CRM, TICKETING, AND WHATSAPP/LIVE-CHAT CONSOLES]',
    aiEthicsRiskHint:
      '[INSERT: HALLUCINATED PROMISES ABOUT REFUNDS, PRICING, OR POLICY COVERAGE MADE BY UNCHECKED AI RESPONSE SUGGESTIONS]',
    referenceLinksHint:
      '[INSERT: FSCA TREATING CUSTOMERS FAIRLY (TCF) OUTCOMES] [INSERT: CONSUMER PROTECTION ACT (68 OF 2008)] [INSERT: CCMA/INDUSTRY OMBUDSMAN BENCHMARKS]',
    regulatoryFrameworksHint:
      '[INSERT: CONSUMER PROTECTION ACT (CPA 68 OF 2008), POPIA DIRECT MARKETING (SEC 69), FSCA TCF / FAIS (IF FINANCIAL), ECT ACT]',
    aiToolsHint:
      '[INSERT: CRM CALL SUMMARISER, KNOWLEDGE-BASE ASSIST, QA SENTIMENT ANALYTICS]',
    aiEthicsFrameworkHint:
      '[INSERT: TRANSPARENCY IN AUTOMATED INTERACTIONS & HONEST REPRESENTATION OF TERMS]',
    caseStudiesHint:
      '[INSERT: CASE 1 — RECOVERING A HIGH-VALUE CHURNING SME CLIENT] [INSERT: CASE 2 — RESOLVING A VIRAL SOCIAL MEDIA SERVICE FAILURE]',
    aiTechAngleHint:
      '[INSERT: OPTIONAL — USING AI FOR CRM NOTE SUMMARIES & CALL PREP WHILE KEEPING HUMAN EMPATHY & PROMISE VERIFICATION FRONT AND CENTRE]',
    benefitsHint:
      '[INSERT: ORG: HIGHER RETENTION & CROSS-SELL ETHICS | EMPLOYEE: CALMER CALLS & HIGHER CONVERSION CONFIDENCE | RISK: FEWER OMBUDSMAN ESCALATIONS]',
    departmentsHint:
      '[INSERT: CONTACT CENTRES, RETAIL BRANCHES, B2B ACCOUNT MANAGEMENT, CLIENT ONBOARDING, RETENTION TEAMS]',
    aiFamiliarityHint:
      '[INSERT: BASIC — AGENTS REVIEW AND EDIT AI-SUGGESTED DRAFTS AGAINST LIVE POLICY BEFORE SENDING]',
    diagnosticsHint:
      '[INSERT: 7 SCENARIO DIAGNOSTICS COVERING DISCOVERY DEPTH, TCF DISCLOSURE, DE-ESCALATION, POPIA CONSENT, AND VALUE FRAMING]',
    pedagogicalHint:
      '[INSERT: CUSTOMER PSYCHOLOGY -> DISCOVERY/RECOVERY FRAMEWORK -> VERBATIM GOOD VS BAD TRANSCRIPT -> ROLE-PLAY DRILL -> CRM NOTE STANDARD]',
    scenariosHint:
      '[INSERT: 5 INTERACTION SCENARIOS (BILLING SHOCK, DELAYED DELIVERY, PRICE OBJECTION, VULNERABLE CLIENT, SOCIAL ESCALATION) + AI CHAT AUDIT]',
    aiActivitiesHint:
      '[INSERT: SPOT 4 COMPLIANCE & TONE ERRORS IN AN AI-DRAFTED COMPLAINT APOLOGY AND REWRITE TO TCF/CPA STANDARDS]',
    assessmentThresholdsHint:
      '[INSERT: 50% SIMULATED CLIENT CALL/CHAT ROLE-PLAY · 50% KNOWLEDGE & COMPLIANCE TEST · 75% PASS MARK]',
    privacyHint:
      '[INSERT: STRICT VERIFICATION BEFORE DISCLOSING ACCOUNT DETAILS; POPIA SECTION 69 OPT-IN CONSENT FOR OUTBOUND OFFERS]',
    aiResponsibilityHint:
      '[INSERT: AGENT REMAINS RESPONSIBLE FOR EVERY PRICE QUOTE, SLA COMMITMENT, AND BINDING PROMISE SENT TO THE CUSTOMER]',
    readingLevelHint:
      '[INSERT: NQF 4–5 EQUIVALENT — WARM, NATURAL, PERSUASIVE SOUTH AFRICAN BUSINESS ENGLISH]',
    accreditationHint:
      '[INSERT: SERVICES SETA CONTACT CENTRE / MARKETING / GENERIC MANAGEMENT ALIGNMENT — VERIFY SAQA ID]',
    benchmarkQaHint:
      '[INSERT: REVIEWED BY HEAD OF CX & COMPLIANCE OFFICER FOR TCF/CPA ACCURACY]',
    customisationHint:
      '[INSERT: CUSTOMISE FOR B2B ENTERPRISE SALES, RETAIL BANKING/INSURANCE, TELECOMS, OR HOSPITALITY]',
  }),
  createDomainMasterV9Template({
    id: 'tpl-finance-risk-audit-v9',
    name: 'Corporate Finance, Internal Audit & Regulatory Risk v9.0',
    category: 'Finance, Audit & Risk',
    description:
      'Official 9-section eStudy v9.0 blueprint for working capital & financial analysis, internal controls, King IV risk governance, FICA/AML red flags, IFRS awareness, and audit evidence quality.',
    defaultAiMode: 'core',
    extraQualityRules: [
      'Show full step-by-step numerical workings (ratios, variance, materiality, DCF/working capital) using verified formulas.',
      'Never fabricate SARS tax thresholds, SARB rates, JSE rules, or IFRS/ISA paragraph numbers; mark variable statutory rates for SME verification.',
    ],
    problemStatementHint:
      'This course addresses the inability of [INSERT: FINANCE ANALYSTS / INTERNAL AUDITORS / RISK OFFICERS] to detect control overrides, interpret cash-flow variances accurately, and document defensible audit evidence, resulting in [INSERT: MATERIAL MISSTATEMENTS, AUDIT FINDINGS, AND FRAUD/AML EXPOSURE].',
    rootCausesHint:
      '[INSERT: OVER-RELIANCE ON UNRECONCILED SPREADSHEETS] [INSERT: SURFACE-LEVEL VARIANCE COMMENTARY] [INSERT: SEGREGATION OF DUTIES EXCEPTIONS]',
    processFailuresHint:
      '[INSERT: MANUAL JOURNAL OVERRIDES WITHOUT SUPPORTING WORKING PAPERS; INCOMPLETE FICA BENEFICIAL OWNERSHIP CHECKS]',
    skillGapsHint:
      '[INSERT: WORKING CAPITAL & CASH-FLOW DIAGNOSTICS, RISK-BASED AUDIT SAMPLING, CONTROL TESTING, FICA/AML RED-FLAG ESCALATION]',
    constraintsHint:
      '[INSERT: TIGHT MONTH-END REPORTING WINDOWS, MULTI-ENTITY ERP DATA SILOS, EVOLVING FIC ACT AMENDMENTS]',
    aiLiteracyGapHint:
      '[INSERT: PASTING SENSITIVE MANAGEMENT ACCOUNTS INTO PUBLIC AI OR ACCEPTING HALLUCINATED RATIO CALCULATIONS WITHOUT RE-COMPUTING]',
    digitalReadinessHint:
      '[INSERT: INTERMEDIATE TO ADVANCED — EXCEL/POWER QUERY, ERP LEDGERS, AND DATA ANALYTICS AUDIT TOOLS]',
    aiEthicsRiskHint:
      '[INSERT: AUDIT EVIDENCE INTEGRITY RISK IF AI FABRICATES SAMPLE TRACEABILITY OR EXPOSES PRICE-SENSITIVE FINANCIAL DATA]',
    referenceLinksHint:
      '[INSERT: KING IV REPORT ON CORPORATE GOVERNANCE] [INSERT: IIA GLOBAL INTERNAL AUDIT STANDARDS] [INSERT: FIC ACT GUIDANCE NOTES]',
    regulatoryFrameworksHint:
      '[INSERT: COMPANIES ACT (71 OF 2008), KING IV, FICA (38 OF 2001), PRECCA, IFRS FOR SMES / FULL IFRS, ISA / IIA STANDARDS]',
    aiToolsHint:
      '[INSERT: SECURE ENTERPRISE EXCEL COPILOT, ANOMALY-DETECTION AUDIT ANALYTICS, WORKPAPER SUMMARISER]',
    aiEthicsFrameworkHint:
      '[INSERT: PROFESSIONAL SCEPTICISM, DATA CONFIDENTIALITY & AUDIT TRAIL REPRODUCIBILITY]',
    caseStudiesHint:
      '[INSERT: CASE 1 — PROFITABLE COMPANY FACING WORKING-CAPITAL LIQUIDITY CRUNCH] [INSERT: CASE 2 — VENDOR BANK-CHANGE & SPLIT-PO PROCUREMENT FRAUD]',
    aiTechAngleHint:
      '[INSERT: INTEGRATED — AI FOR ANOMALY HYPOTHESIS GENERATION & COMMENTARY DRAFTING, WITH MANDATORY 100% DETERMINISTIC FORMULA RE-VERIFICATION]',
    benefitsHint:
      '[INSERT: ORG: CLEANER EXTERNAL AUDITS & PROTECTED CASH FLOW | EMPLOYEE: EXECUTIVE-GRADE ADVISORY RIGOUR | RISK: EARLIER FRAUD & COMPLIANCE DETECTION]',
    departmentsHint:
      '[INSERT: FINANCE, INTERNAL AUDIT, ENTERPRISE RISK, TREASURY, PROCUREMENT GOVERNANCE]',
    aiFamiliarityHint:
      '[INSERT: INTERMEDIATE — PRACTITIONERS MUST INDEPENDENTLY RECALCULATE EVERY AI NUMBER BEFORE SIGN-OFF]',
    diagnosticsHint:
      '[INSERT: 8 QUANTITATIVE & CONTROL DIAGNOSTICS COVERING CASH CONVERSION CYCLE, MATERIALITY, SOD CONTROLS, FICA, AND AI CALCULATION AUDIT]',
    pedagogicalHint:
      '[INSERT: ACCOUNTING/CONTROL PRINCIPLE -> STEP-BY-STEP WORKED CALCULATION -> AUDIT TEST PROCEDURE -> FRAUD/VARIANCE CASE -> BOARD MEMO]',
    scenariosHint:
      '[INSERT: 4 FINANCE/AUDIT SCENARIOS (JOURNAL OVERRIDE, INVENTORY OBSOLESCENCE, COVENANT BREACH FORECAST, STR SUSPICIOUS TX) + 2 AI AUDIT SCENARIOS]',
    aiActivitiesHint:
      '[INSERT: FEED ANONYMISED TRIAL BALANCE VARIANCES TO AI FOR HYPOTHESIS GENERATION, THEN TEST EACH HYPOTHESIS AGAINST SOURCE LEDGER EVIDENCE]',
    assessmentThresholdsHint:
      '[INSERT: 45% WORKED FINANCIAL & CONTROL CASE FILE · 55% TECHNICAL EXAM · 75% PASS MARK]',
    privacyHint:
      '[INSERT: INSIDER/PRICE-SENSITIVE INFORMATION CONTROLS; ZERO UNREDACTED CLIENT KYC OR PAYROLL DATA IN EXTERNAL AI]',
    aiResponsibilityHint:
      '[INSERT: REGISTERED AUDITOR / CFO / RISK OFFICER RETAINS NON-DELEGABLE SIGN-OFF ON OPINIONS, STR FILINGS, AND FINANCIAL STATEMENTS]',
    readingLevelHint:
      '[INSERT: NQF 6–7 EQUIVALENT — PRECISE FINANCIAL, AUDIT, AND GOVERNANCE TERMINOLOGY EXPLAINED CLEARLY]',
    accreditationHint:
      '[INSERT: FASSET / SAICA / SAIPA / IIA SA CPD HOURS — VERIFY ACCREDITATION BODY & CPD CODE BEFORE PUBLICATION]',
    benchmarkQaHint:
      '[INSERT: REVIEWED BY CA(SA) / CIA FOR IFRS, CONTROL DESIGN, AND MATHEMATICAL ACCURACY]',
    customisationHint:
      '[INSERT: SPECIFY ENTITY TYPE (LISTED CORPORATE, SMME, FINANCIAL INSTITUTION, OR PUBLIC SECTOR PFMA/MFMA)]',
  }),
  createDomainMasterV9Template({
    id: 'tpl-hr-labour-relations-v9',
    name: 'Human Resources, Labour Relations & Workplace Equity v9.0',
    category: 'Human Resources & Labour Law',
    description:
      'Official 9-section eStudy v9.0 blueprint for South African employment lifecycle governance: BCEA, LRA Schedule 8 procedural & substantive fairness, EEA equity compliance, CCMA readiness, and POPIA HR records.',
    defaultAiMode: 'optional',
    extraQualityRules: [
      'Maintain strict fidelity to South African Labour Law principles (BCEA, LRA Schedule 8 Code of Good Practice, EEA, SDA) without fabricating case citations.',
      'Separate Misconduct, Incapacity (Poor Performance vs Ill Health), and Operational Requirements (Retrenchment) cleanly.',
    ],
    problemStatementHint:
      'This course addresses the inability of [INSERT: HR PRACTITIONERS / LINE MANAGERS / EMPLOYEE RELATIONS OFFICERS] to distinguish misconduct from incapacity and execute procedurally fair hearings, resulting in [INSERT: LOST CCMA AWARDS, PROCEDURAL DEFECTS, AND POPIA EMPLOYEE DATA RISKS].',
    rootCausesHint:
      '[INSERT: MIXING DISCIPLINARY CHARGES WITH PERFORMANCE COACHING] [INSERT: INCONSISTENT SANCTIONS ACROSS TEAMS] [INSERT: MISSING WRITTEN HEARING RECORDS]',
    processFailuresHint:
      '[INSERT: INFORMAL WARNINGS WITHOUT PROBATION CHECKLISTS; UNDOCUMENTED CONSULTATION UNDER SECTION 189]',
    skillGapsHint:
      '[INSERT: SCHEDULE 8 FAIRNESS TESTING, CHARGE SHEET DRAFTING, POOR-PERFORMANCE PIP STRUCTURING, BIAS-FREE HIRING, CCMA BUNDLE PREP]',
    constraintsHint:
      '[INSERT: UNIONISED WORKPLACES, BARGAINING COUNCIL COLLECTIVE AGREEMENTS, HYBRID WORK MONITORING LIMITS]',
    aiLiteracyGapHint:
      '[INSERT: USING BIASED AI CV-SCREENERS OR PASTING EMPLOYEE DISCIPLINARY FILES INTO UNSECURED PUBLIC LLMS]',
    digitalReadinessHint:
      '[INSERT: BASIC TO INTERMEDIATE — HRIS, ATS RECRUITMENT PLATFORMS, AND SECURE DOCUMENT REPOSITORIES]',
    aiEthicsRiskHint:
      '[INSERT: EMPLOYMENT EQUITY ACT UNFAIR DISCRIMINATION BY OPAQUE AI HIRING/PROMOTION SCORING; POPIA SECTION 71 AUTOMATED DECISION RISKS]',
    referenceLinksHint:
      '[INSERT: LABOUR RELATIONS ACT 66 OF 1995 (SCHEDULE 8)] [INSERT: BASIC CONDITIONS OF EMPLOYMENT ACT 75 OF 1997] [INSERT: CCMA INFO SHEETS]',
    regulatoryFrameworksHint:
      '[INSERT: LRA (66 OF 1995), BCEA (75 OF 1997), EMPLOYMENT EQUITY ACT (55 OF 1998), SKILLS DEVELOPMENT ACT, POPIA SECTION 71]',
    aiToolsHint:
      '[INSERT: GOVERNED HR POLICY ASSISTANT, STRUCTURED INTERVIEW RUBRIC GENERATOR, OR "NONE — STATUTORY HR FOCUS"]',
    aiEthicsFrameworkHint:
      '[INSERT: EEA FAIRNESS AUDITABILITY, POPIA SECTION 71 HUMAN INTERVENTION RIGHT, TRANSPARENT HIRING CRITERIA]',
    caseStudiesHint:
      '[INSERT: CASE 1 — SUBSTANTIVELY FAIR DISMISSAL OVERTURNED AT CCMA DUE TO PROCEDURAL ERROR] [INSERT: CASE 2 — AUDITING AN ATS ALGORITHM FOR ADVERSE IMPACT]',
    aiTechAngleHint:
      '[INSERT: OPTIONAL — POLICY DRAFTING & JOB DESCRIPTION DE-BIASING WITH MANDATORY LEGAL/HR HUMAN VALIDATION]',
    benefitsHint:
      '[INSERT: ORG: DEFENSIBLE CCMA TRACK RECORD & EQUITABLE TALENT PRACTICES | EMPLOYEE: FAIR, TRANSPARENT TREATMENT | RISK: REDUCED LEGAL AWARDS & REPUTATIONAL HARM]',
    departmentsHint:
      '[INSERT: HUMAN RESOURCES, EMPLOYEE RELATIONS, TALENT ACQUISITION, LINE MANAGERS, SHOP STEWARDS/MANAGEMENT REPS]',
    aiFamiliarityHint:
      '[INSERT: BASIC — STRICT GUARDRAILS AGAINST USING UNVETTED AI FOR SCREENING OR DISCIPLINARY FINDINGS]',
    diagnosticsHint:
      '[INSERT: 8 DIAGNOSTICS ON MISCONDUCT VS INCAPACITY, NOTICE/LEAVE BASICS, SCHEDULE 8 TEST, CONSTRUCTIVE DISMISSAL, AND AI HIRING BIAS]',
    pedagogicalHint:
      '[INSERT: STATUTORY TEST -> PROCEDURAL STEP-BY-STEP CHECKLIST -> WORKED CHARGE SHEET / PIP -> HEARING ROLE-PLAY -> AUDIT RUBRIC]',
    scenariosHint:
      '[INSERT: 5 ER/HR SCENARIOS (PERSISTENT LATENESS, UNDERPERFORMING PROBATIONER, SOCIAL MEDIA MISCONDUCT, MEDICAL INCAPACITY, EEA HARASSMENT) + AI ATS BIAS AUDIT]',
    aiActivitiesHint:
      '[INSERT: CRITIQUE AN AI-DRAFTED DISCIPLINARY CHARGE SHEET FOR VAGUENESS, PREJUDGMENT, AND MISSING SCHEDULE 8 ELEMENTS]',
    assessmentThresholdsHint:
      '[INSERT: 45% PRACTICAL HEARING/PIP PACK · 55% LABOUR LAW SCENARIO EXAM · 75% PASS MARK]',
    privacyHint:
      '[INSERT: HIGHEST SENSITIVITY — HEALTH, UNION MEMBERSHIP, AND DISCIPLINARY RECORDS PROTECTED UNDER POPIA SPECIAL PERSONAL INFORMATION]',
    aiResponsibilityHint:
      '[INSERT: NO HIRING REJECTION, PIP RATING, OR DISMISSAL SANCTION MAY EVER BE DECIDED BY AN AUTOMATED ALGORITHM]',
    readingLevelHint:
      '[INSERT: NQF 5–6 EQUIVALENT — CLEAR STATUTORY EXPLANATIONS FREE OF UNEXPLAINED LATINISMS]',
    accreditationHint:
      '[INSERT: SABPP / SERVICES SETA HUMAN RESOURCES MANAGEMENT NQF 5–6 ALIGNMENT — VERIFY SAQA QUALIFICATION STATUS]',
    benchmarkQaHint:
      '[INSERT: VERIFIED BY REGISTERED LABOUR LAW SPECIALIST / SABPP MASTER HR PRACTITIONER]',
    customisationHint:
      '[INSERT: INCORPORATE RELEVANT BARGAINING COUNCIL AGREEMENT AND COMPANY DISCIPLINARY CODE TABLE OF OFFENCES]',
  }),
  createDomainMasterV9Template({
    id: 'tpl-data-bi-ai-productivity-v9',
    name: 'Data Analytics, Business Intelligence & Workplace AI Productivity v9.0',
    category: 'Data, BI & AI Productivity',
    description:
      'Official 9-section eStudy v9.0 blueprint for spreadsheet/BI fluency, data hygiene, metric literacy, executive storytelling, structured prompt engineering, and human-verified workplace AI workflows.',
    defaultAiMode: 'core',
    extraQualityRules: [
      'Include concrete data schemas, worked KPI formulas, data-cleaning verification steps, and reproducible prompt/verification patterns.',
      'Teach learners how to detect AI hallucinated statistics, survivorship bias, and misleading chart scales.',
    ],
    problemStatementHint:
      'This course addresses the inability of [INSERT: BUSINESS ANALYSTS / OPERATIONS STAFF / MANAGERS] to clean messy datasets, build trustworthy KPI dashboards, and verify AI-assisted analysis, resulting in [INSERT: CONFLICTING REPORTS, FLAWED DECISIONS, AND WASTED MANUAL REWORK].',
    rootCausesHint:
      '[INSERT: INCONSISTENT METRIC DEFINITIONS ACROSS TEAMS] [INSERT: COPY-PASTED UNCHECKED FORMULAS] [INSERT: UNCRITICAL PROMPTING WITHOUT DATA PROVENANCE]',
    processFailuresHint:
      '[INSERT: MISSING DATA DICTIONARIES, MANUAL CSV EXPORTS WITHOUT VERSIONING, UNTESTED AI FORMULAS]',
    skillGapsHint:
      '[INSERT: DATA PROFILING & CLEANING, PIVOT/BI MODELLING, EXECUTIVE CHART DESIGN, STRUCTURED AI PROMPTING & OUTPUT AUDIT]',
    constraintsHint:
      '[INSERT: HETEROGENEOUS LEGACY EXPORTS, VARIED EXCEL MATURITY, STRICT POPIA ANONYMISATION RULES]',
    aiLiteracyGapHint:
      '[INSERT: ASSUMING AI ANALYTICS TOOLS COMPUTE DETERMINISTICALLY WITHOUT CHECKING ROW COUNTS, FILTERS, OR NULL HANDLING]',
    digitalReadinessHint:
      '[INSERT: INTERMEDIATE — REGULAR EXCEL/GOOGLE SHEETS OR POWER BI/LOOKER USERS]',
    aiEthicsRiskHint:
      '[INSERT: BIAS AMPLIFICATION IN PREDICTIVE SCORING, SILENT DATA LEAKAGE OF CUSTOMER RECORDS, FABRICATED TREND NARRATIVES]',
    referenceLinksHint:
      '[INSERT: KNAUSS/NUSSBAUMER KNAFLLIC STORYTELLING WITH DATA] [INSERT: DAMA-DMBOK DATA QUALITY DIMENSIONS] [INSERT: MICROSOFT/GOOGLE RESPONSIBLE WORKPLACE AI GUIDANCE]',
    regulatoryFrameworksHint:
      '[INSERT: POPIA DATA MINIMISATION & ANONYMISATION STANDARDS, KING IV INFORMATION & DATA GOVERNANCE, DAMA-DMBOK]',
    aiToolsHint:
      '[INSERT: ENTERPRISE EXCEL/BI COPILOT, SANCTIONED LLM ANALYST SANDBOX, POWER QUERY / SQL ASSISTANTS]',
    aiEthicsFrameworkHint:
      '[INSERT: REPRODUCIBILITY, STATISTICAL HONESTY & PRIVACY-BY-DESIGN DATA ANONYMISATION]',
    caseStudiesHint:
      '[INSERT: CASE 1 — CATCHING A R4M DUPLICATE-ROW REPORTING BUG IN MONTHLY REVENUE BI] [INSERT: CASE 2 — CUTTING WEEKLY OPS REPORTING TIME BY 60% WITH VERIFIED AI TEMPLATES]',
    aiTechAngleHint:
      '[INSERT: INTEGRATED — HANDS-ON PROMPTING FOR FORMULA GENERATION, CLEANING SCRIPTS, AND EXECUTIVE NARRATIVES WITH MANDATORY RECONCILIATION TESTS]',
    benefitsHint:
      '[INSERT: ORG: SINGLE SOURCE OF TRUTH & FASTER INSIGHTS | EMPLOYEE: HIGH-LEVERAGE ANALYTICAL SKILLS | RISK: FEWER REPORTING ERRORS & DATA LEAKS]',
    departmentsHint:
      '[INSERT: COMMERCIAL ANALYTICS, OPERATIONS, MARKETING, FINANCE REPORTING, STRATEGY]',
    aiFamiliarityHint:
      '[INSERT: BASIC TO INTERMEDIATE — STRUCTURED CRAFT-STYLE PROMPTING AND MANDATORY 3-POINT RECONCILIATION]',
    diagnosticsHint:
      '[INSERT: 8 DIAGNOSTICS ON DATA TYPES, MEAN VS MEDIAN SKEW, JOIN DUPLICATION, CHART TRUNCATION, POPIA MASKING, AND AI FORMULA CHECKS]',
    pedagogicalHint:
      '[INSERT: BUSINESS QUESTION -> DATA QUALITY AUDIT -> WORKED FORMULA/MODEL -> VISUAL STORYTELLING -> AI VERIFICATION GATE]',
    scenariosHint:
      '[INSERT: 4 ANALYTICS SCENARIOS (MISSING NULLS, MISLEADING DUAL-AXIS CHART, CONFLICTING SALES VS FINANCE NUMBERS, KPI GAMING) + 2 AI AUDIT SCENARIOS]',
    aiActivitiesHint:
      '[INSERT: RUN AN AI PROMPT TO WRITE A DATA-CLEANING FORMULA & EXECUTIVE SUMMARY, THEN RECONCILE TOTALS AGAINST A CONTROL SUM]',
    assessmentThresholdsHint:
      '[INSERT: 50% CLEANED DATASET + DASHBOARD BRIEF · 50% ANALYTICAL REASONING EXAM · 75% PASS MARK]',
    privacyHint:
      '[INSERT: HASH/MASK PERSONAL IDENTIFIERS BEFORE EXPLORATORY ANALYSIS; AGGREGATE BEFORE NARRATIVE PROMPTING]',
    aiResponsibilityHint:
      '[INSERT: ANALYST MUST VERIFY SAMPLE SIZE, CONTROL TOTALS, AND CAUSATION CLAIMS BEFORE CIRCULATING ANY AI-ASSISTED INSIGHT]',
    readingLevelHint:
      '[INSERT: NQF 5–6 EQUIVALENT — ACCESSIBLE ANALYTICAL ENGLISH WITH WORKED MINI-TABLES]',
    accreditationHint:
      '[INSERT: MICT SETA DATA SCIENCE / END-USER COMPUTING OR MICRO-CREDENTIAL ALIGNMENT — VERIFY UNIT STANDARD]',
    benchmarkQaHint:
      '[INSERT: VALIDATED BY LEAD BI ENGINEER / DATA GOVERNANCE LEAD FOR FORMULA AND PRIVACY RIGOUR]',
    customisationHint:
      '[INSERT: TAILOR TOOLING EXAMPLES TO EXCEL/POWER BI, GOOGLE SHEETS/LOOKER, OR SQL/PYTHON]',
  }),
  createDomainMasterV9Template({
    id: 'tpl-entrepreneurship-smme-v9',
    name: 'Entrepreneurship, SMME Commercialisation & Supply Chain v9.0',
    category: 'Entrepreneurship & Supply Chain',
    description:
      'Official 9-section eStudy v9.0 blueprint for South African SMME founders and supplier-development cohorts: unit economics, cash-flow survival, CIPC/SARS/B-BBEE readiness, corporate procurement compliance, and ethical AI growth.',
    defaultAiMode: 'optional',
    extraQualityRules: [
      'Ground examples in realistic South African SMME conditions (Rands ZAR, CIPC, SARS tax clearance, 30–60 day corporate payment cycles, ESD supplier portals).',
      'Include exact margin, markup, break-even, and 13-week cash-flow worked calculations.',
    ],
    problemStatementHint:
      'This course addresses the inability of [INSERT: EMERGING FOUNDERS / SMME OWNERS / SUPPLIER-DEVELOPMENT COHORTS] to price profitably, survive working-capital payment lags, and pass corporate procurement due diligence, resulting in [INSERT: MARGIN EROSION, TAX NON-COMPLIANCE, AND LOST ENTERPRISE CONTRACTS].',
    rootCausesHint:
      '[INSERT: PRICING ON GUT FEEL INSTEAD OF FULL COSTING] [INSERT: MIXING PERSONAL AND BUSINESS BANKING] [INSERT: MISSING PROCUREMENT COMPLIANCE PACKS]',
    processFailuresHint:
      '[INSERT: UNTRACKED RECEIVABLES, LATE INVOICING, UNDOCUMENTED SUPPLIER SLAS]',
    skillGapsHint:
      '[INSERT: UNIT ECONOMICS & BREAK-EVEN MATH, 13-WEEK CASH-FLOW FORECASTING, TENDER/RFQ BIDDING, B2B VALUE PROPOSITIONS, AI MARKETING/OPS PRODUCTIVITY]',
    constraintsHint:
      '[INSERT: 30–90 DAY CORPORATE PAYMENT TERMS, LIMITED WORKING CAPITAL, LOAD-SHEDDING/LOGISTICS DISRUPTIONS, LEAN FOUNDER TIME]',
    aiLiteracyGapHint:
      '[INSERT: SUBMITTING GENERIC AI-WRITTEN TENDER PROPOSALS THAT MISS MANDATORY COMPLIANCE SCHEDULES OR INVENT CAPABILITIES]',
    digitalReadinessHint:
      '[INSERT: BASIC — MOBILE BANKING, WHATSAPP BUSINESS, CLOUD ACCOUNTING (XERO/SAGE), AND SPREADSHEETS]',
    aiEthicsRiskHint:
      '[INSERT: UNVERIFIED LEGAL/CONTRACT TEMPLATES FROM AI EXPOSING THE SMME TO UNLIMITED LIABILITY OR IP LOSS]',
    referenceLinksHint:
      '[INSERT: CIPC COMPLIANCE CHECKLIST] [INSERT: SARS SMALL BUSINESS TAX GUIDE] [INSERT: NATIONAL SMALL ENTERPRISE ACT]',
    regulatoryFrameworksHint:
      '[INSERT: COMPANIES ACT (CIPC), INCOME TAX ACT / VAT ACT (SARS), B-BBEE CODES (ESD), POPIA, MUNICIPAL BY-LAWS]',
    aiToolsHint:
      '[INSERT: WHATSAPP BUSINESS AUTOMATION, CLOUD ACCOUNTING ASSIST, STRUCTURED BID-COMPLIANCE CHECKLIST COPILOT]',
    aiEthicsFrameworkHint:
      '[INSERT: HONEST CAPABILITY REPRESENTATION IN TENDERS & PROTECTION OF BUSINESS SECRETS]',
    caseStudiesHint:
      '[INSERT: CASE 1 — FIXING A "PROFITABLE" CATERING SMME RUNNING OUT OF CASH ON 60-DAY CORPORATE TERMS] [INSERT: CASE 2 — WINNING AN ESD SUPPLIER CONTRACT WITHOUT OVER-PROMISING]',
    aiTechAngleHint:
      '[INSERT: OPTIONAL — USING LOW-COST AI TOOLS TO DRAFT CUSTOMER QUOTES, SOCIAL MARKETING, AND CASH TRACKERS WHILE PROTECTING FINANCIAL DATA]',
    benefitsHint:
      '[INSERT: ORG/SPONSOR: STRONGER, AUDIT-READY SUPPLIER PIPELINE | FOUNDER: SUSTAINABLE MARGINS & CONTRACT READINESS | RISK: FEWER SUPPLIER DEFAULTS & COMPLIANCE REJECTIONS]',
    departmentsHint:
      '[INSERT: SMME FOUNDERS, ENTERPRISE & SUPPLIER DEVELOPMENT (ESD) COHORTS, PROCUREMENT TEAMS, INCUBATOR MANAGERS]',
    aiFamiliarityHint:
      '[INSERT: BASIC — PRACTICAL NO-CODE WORKFLOWS ACCESSIBLE ON LAPTOP OR SMARTPHONE]',
    diagnosticsHint:
      '[INSERT: 7 DIAGNOSTICS ON MARKUP VS MARGIN, BREAK-EVEN UNITS, CASH VS PROFIT, CIPC/TAX COMPLIANCE, AND AI TENDER RISKS]',
    pedagogicalHint:
      '[INSERT: COMMERCIAL REALITY -> WORKED RAND/CENT CALCULATION -> COMPLIANCE/PROCUREMENT CHECKLIST -> SMME CASE -> ACTIONABLE BUSINESS CANVAS]',
    scenariosHint:
      '[INSERT: 5 SMME SCENARIOS (CORPORATE 60-DAY PAYMENT SQUEEZE, UNDERPRICED TENDER, CO-FOUNDER SPLIT, INVENTORY STOCKOUT, TAX PENALTY) + AI BID AUDIT]',
    aiActivitiesHint:
      '[INSERT: USE AI TO DRAFT A 1-PAGE SUPPLIER CAPABILITY STATEMENT, THEN AUDIT EVERY CLAIM AGAINST REAL VERIFIED CAPACITY AND TAX STATUS]',
    assessmentThresholdsHint:
      '[INSERT: 50% PRICING, CASH-FLOW & PROCUREMENT PACK · 50% COMMERCIAL READINESS EXAM · 70% PASS MARK]',
    privacyHint:
      '[INSERT: NEVER PASTE BANK STATEMENTS, TAX PINS, OR CLIENT LISTS INTO PUBLIC AI; POPIA COMPLIANCE FOR CUSTOMER WHATSAPP LISTS]',
    aiResponsibilityHint:
      '[INSERT: FOUNDER MUST SIGN OFF ALL PRICING, CONTRACTS, AND TAX SUBMISSIONS WITH QUALIFIED ADVISOR REVIEW WHERE NEEDED]',
    readingLevelHint:
      '[INSERT: NQF 4–5 EQUIVALENT — PRACTICAL, EMPOWERING SOUTH AFRICAN ENTREPRENEURIAL ENGLISH]',
    accreditationHint:
      '[INSERT: SERVICES SETA NEW VENTURE CREATION (NQF 2/4) ALIGNMENT — CONFIRM REGISTERED PROVIDER ACCREDITATION BEFORE CLAIMING CREDITS]',
    benchmarkQaHint:
      '[INSERT: VALIDATED BY SMME BUSINESS COACH / CHARTERED ACCOUNTANT FOR UNIT ECONOMICS AND ESD ALIGNMENT]',
    customisationHint:
      '[INSERT: ADAPT FOR SERVICES, MANUFACTURING, AGRI-PROCESSING, RETAIL, OR TECH STARTUPS]',
  }),
];

SYSTEM_TEMPLATES.push(...ADDITIONAL_MASTER_V9_TEMPLATES);

