import type { CourseBrief, CourseProject } from '../types.js';

export type CompliancePackId =
  | 'marketing-communications'
  | 'general-sa-governance'
  | 'technical-ml-engineering';

export interface StatutoryReferenceItem {
  code: string;
  title: string;
  keySections: string[];
  summary: string;
  verificationTag: 'SME to verify';
}

export interface DirectMarketingRule {
  mode: 'Opt-in' | 'Opt-out' | 'Double opt-in';
  statutoryBasis: string;
  requirement: string;
}

export interface CompliancePack {
  id: CompliancePackId;
  name: string;
  shortLabel: string;
  description: string;
  applicableKeywords: string[];
  statutesAndCodes: StatutoryReferenceItem[];
  directMarketingDistinctions?: DirectMarketingRule[];
  requiredTerminologyAndDisclosureRules: string[];
  disclaimerRequirement: string;
}

export const MARKETING_COMMUNICATIONS_PACK: CompliancePack = {
  id: 'marketing-communications',
  name: 'Marketing & Communications (South Africa)',
  shortLabel: 'Marketing & Communications (SA)',
  description:
    'South African marketing, advertising, digital outreach, synthetic media, and customer-data compliance pack (POPIA, CPA, ECTA, ARB Code, platform ad policies, copyright/IP, and AI disclosure). All statute references remain "SME to verify" until signed off by a qualified legal reviewer.',
  applicableKeywords: [
    'marketing',
    'communications',
    'comms',
    'advertising',
    'copywriting',
    'brand',
    'campaign',
    'social media',
    'public relations',
    'digital marketing',
    'crm',
    'direct marketing',
    'email marketing',
    'influencer',
    'content creation',
  ],
  statutesAndCodes: [
    {
      code: 'POPIA-s8',
      title: 'POPIA Act 4 of 2013 — Section 8 (Accountability)',
      keySections: ['s8'],
      summary:
        'Responsible party must ensure conditions for lawful processing are complied with at determination of purpose/means and throughout processing.',
      verificationTag: 'SME to verify',
    },
    {
      code: 'POPIA-s9-12',
      title: 'POPIA Act 4 of 2013 — Sections 9–12 (Processing Limitation & s11(1)(a)–(f) Lawful Grounds)',
      keySections: ['s9', 's10', 's11(1)(a)', 's11(1)(b)', 's11(1)(c)', 's11(1)(d)', 's11(1)(e)', 's11(1)(f)', 's12'],
      summary:
        'Lawfulness, minimality, six lawful justifications under s11(1)(a)–(f) (consent (a); contract (b); legal obligation (c); data subject legitimate interest (d); public law duty (e); responsible party/third-party legitimate interests (f)), and direct collection.',
      verificationTag: 'SME to verify',
    },
    {
      code: 'POPIA-s13-14',
      title: 'POPIA Act 4 of 2013 — Sections 13–14 (Purpose Specification & Retention)',
      keySections: ['s13', 's14'],
      summary:
        'Collection for a specific, explicitly defined lawful purpose (s13) and record retention limits / destruction once purpose ends (s14).',
      verificationTag: 'SME to verify',
    },
    {
      code: 'POPIA-s15',
      title: 'POPIA Act 4 of 2013 — Section 15 (Further Processing Limitation)',
      keySections: ['s15'],
      summary:
        'Secondary use of campaign, CRM, or analytics data (including AI audience profiling) must remain compatible with the original collection purpose.',
      verificationTag: 'SME to verify',
    },
    {
      code: 'POPIA-s16',
      title: 'POPIA Act 4 of 2013 — Section 16 (Information Quality)',
      keySections: ['s16'],
      summary:
        'Reasonably practicable steps to ensure personal information in CRM lists and suppression registers is complete, accurate, not misleading, and updated.',
      verificationTag: 'SME to verify',
    },
    {
      code: 'POPIA-s19-22',
      title: 'POPIA Act 4 of 2013 — Sections 19–22 (Security Safeguards & Compromise Notice)',
      keySections: ['s19', 's20', 's21', 's22'],
      summary:
        'Technical/organisational security controls (s19), operator contracts with agencies/AI SaaS vendors (s20–21), and security compromise notifications (s22).',
      verificationTag: 'SME to verify',
    },
    {
      code: 'POPIA-s69',
      title: 'POPIA Act 4 of 2013 — Section 69 (Direct Marketing by Unsolicited Electronic Communication)',
      keySections: ['s69'],
      summary:
        'Prohibits unsolicited electronic direct marketing unless the data subject consented (opt-in) or meets existing-customer soft opt-in conditions under s69(3) with mandatory cost-free opt-out in every message.',
      verificationTag: 'SME to verify',
    },
    {
      code: 'POPIA-s71',
      title: 'POPIA Act 4 of 2013 — Section 71 (Automated Decision-Making)',
      keySections: ['s71'],
      summary:
        'Restricts decisions with legal or similarly significant effects based solely on automated processing/profiling unless statutory safeguards and human review apply.',
      verificationTag: 'SME to verify',
    },
    {
      code: 'CPA-s11-12',
      title: 'Consumer Protection Act 68 of 2008 — Sections 11–12 (Direct Marketing & Pre-emptive Block)',
      keySections: ['CPA s11', 'CPA s12'],
      summary:
        'Consumer right to refuse or pre-emptively block unwanted direct marketing, mandatory opt-out compliance, and prescribed restricted contact hours (Regulations).',
      verificationTag: 'SME to verify',
    },
    {
      code: 'ECTA-s45',
      title: 'Electronic Communications and Transactions Act 25 of 2002 — Section 45 (Unsolicited Communications)',
      keySections: ['ECTA s45'],
      summary:
        'Requires senders of unsolicited commercial communications to provide a valid, cost-free opt-out option and identify the source from which personal information was obtained upon request.',
      verificationTag: 'SME to verify',
    },
    {
      code: 'ARB-Code',
      title: 'ARB Code of Advertising Practice (Advertising Regulatory Board SA)',
      keySections: ['Honesty', 'Substantiation', 'Truthfulness', 'Social Media / Influencer Appendix'],
      summary:
        'Prohibits misleading claims, requires documentary substantiation before publication for empirical/performance claims (including AI-generated claims), and mandates clear sponsored/influencer disclosure.',
      verificationTag: 'SME to verify',
    },
    {
      code: 'Platform-Ad-Policies',
      title: 'Platform Advertising Policies (Meta, Google Ads, LinkedIn, TikTok)',
      keySections: ['Synthetic Media Disclosure', 'First-Party Data Warranties', 'Non-Discriminatory Targeting'],
      summary:
        'Platforms enforce mandatory labels for photorealistic synthetic media, restrictions on special-category/discriminatory targeting, and advertiser warranties for custom-audience uploads.',
      verificationTag: 'SME to verify',
    },
    {
      code: 'Copyright-IP',
      title: 'Copyright Act 98 of 1978 & Commercial IP Clearance',
      keySections: ['Authorship & Originality', 'Likeness & Voice Rights', 'Third-Party Trademarks'],
      summary:
        'Generative AI outputs face copyright/originality uncertainty, training-data indemnification limits, and infringement risk if brand marks, copyrighted styles, or unconsented human likenesses/voices are reproduced.',
      verificationTag: 'SME to verify',
    },
    {
      code: 'AI-Disclosure',
      title: 'AI Transparency & Consumer Disclosure Standards',
      keySections: ['Synthetic Likeness Labelling', 'Bot Identity Disclosure', 'Material AI Edits'],
      summary:
        'Marketers must avoid deceptive synthetic testimonials, disclose conversational AI bots, and clearly label AI-altered imagery or synthetic presenters where material to consumer trust.',
      verificationTag: 'SME to verify',
    },
  ],
  directMarketingDistinctions: [
    {
      mode: 'Opt-in',
      statutoryBasis: 'POPIA s69(1)–(2) (SME to verify)',
      requirement:
        'Explicit prior affirmative consent required before sending unsolicited electronic direct marketing (email, SMS, WhatsApp, automated calls) to prospective non-customers; pre-ticked boxes are invalid.',
    },
    {
      mode: 'Opt-out',
      statutoryBasis: 'POPIA s69(3)(c), CPA s11, ECTA s45 (SME to verify)',
      requirement:
        'Every commercial communication (and every message under the existing-customer soft opt-in exception) must include a clear, cost-free, functional unsubscribe/opt-out mechanism honoured promptly via suppression lists.',
    },
    {
      mode: 'Double opt-in',
      statutoryBasis: 'Governance Best Practice / Auditable Consent Proof (not a separate statutory term in POPIA)',
      requirement:
        'Two-step confirmation (signup form plus verification link/reply) proving inbox/number ownership and producing timestamped audit evidence beyond the minimum statutory opt-in baseline.',
    },
  ],
  requiredTerminologyAndDisclosureRules: [
    'All statutory citations carry an explicit "SME to verify" caveat until signed off by a qualified South African legal reviewer.',
    'Clearly distinguish Opt-in (prior consent), Opt-out (mandatory free unsubscribe & suppression), and Double opt-in (best-practice auditable confirmation) when covering direct marketing.',
    'Address POPIA s69, CPA direct marketing restrictions, ECTA unsolicited communications, ARB Code substantiation, platform ad policies, copyright/IP risk, and synthetic-media AI disclosure.',
    'Every lesson citing legislation AND Module 1 must include an explicit "educational purposes only, not legal advice" disclaimer.',
  ],
  disclaimerRequirement:
    'Module 1 and every lesson citing legislation must state that statutory coverage is provided for educational purposes only and does not constitute formal legal advice ("SME to verify").',
};

export const GENERAL_SA_GOVERNANCE_PACK: CompliancePack = {
  id: 'general-sa-governance',
  name: 'General SA Organisational & AI Governance',
  shortLabel: 'General SA Governance',
  description:
    'General South African workplace governance pack (POPIA Act 4 of 2013, PEPUDA Act 4 of 2000, King IV ethical oversight, and responsible AI controls). Statute citations marked "SME to verify".',
  applicableKeywords: ['governance', 'hr', 'leadership', 'operations', 'admin', 'ethics', 'compliance'],
  statutesAndCodes: [
    {
      code: 'POPIA-Core',
      title: 'POPIA Act 4 of 2013 — s8, s9–12 (s11(1)(a)–(f)), s13–16, s19–22, s71',
      keySections: ['s8', 's11(1)(a)–(f)', 's13', 's14', 's16', 's19–22', 's71'],
      summary:
        'Core lawful processing conditions, data minimality, quality, security safeguards, compromise notices, and automated decision-making safeguards.',
      verificationTag: 'SME to verify',
    },
    {
      code: 'PEPUDA',
      title: 'Promotion of Equality and Prevention of Unfair Discrimination Act 4 of 2000 (PEPUDA)',
      keySections: ['Unfair Discrimination', 'Algorithmic Bias Impact'],
      summary:
        'Prohibits unfair discrimination across protected grounds, requiring bias monitoring before relying on AI screening or workplace tools.',
      verificationTag: 'SME to verify',
    },
  ],
  requiredTerminologyAndDisclosureRules: [
    'Write PEPUDA\'s full statutory title accurately and cite POPIA sections accurately ("SME to verify").',
    'Include an explicit "educational purposes only, not legal advice" disclaimer in Module 1 and every lesson citing legislation.',
  ],
  disclaimerRequirement:
    'Module 1 and every lesson citing legislation must include an explicit educational non-legal-advice disclaimer.',
};

export const TECHNICAL_ML_ENGINEERING_PACK: CompliancePack = {
  id: 'technical-ml-engineering',
  name: 'Technical ML, Data Science & Engineering (SA)',
  shortLabel: 'Technical ML & Engineering',
  description:
    'Technical model-building, predictive analytics, and engineering safety pack (calibration, threshold/prevalence analysis, SHAP associational limits, POPIA s19/s71, NIST AI RMF).',
  applicableKeywords: ['machine learning', 'data science', 'predictive', 'engineering', 'mlops', 'soft sensor'],
  statutesAndCodes: [
    {
      code: 'POPIA-ML',
      title: 'POPIA Act 4 of 2013 — s11(1)(a)–(f), s16, s19–22, s71',
      keySections: ['s11(1)(a)–(f)', 's16', 's19–22', 's71'],
      summary:
        'Data lineage, training-data quality (s16), security safeguards (s19–22), and automated decision-making review rights (s71).',
      verificationTag: 'SME to verify',
    },
  ],
  requiredTerminologyAndDisclosureRules: [
    'Distinguish raw confidence scores vs empirically calibrated probabilities, AUC vs prevalence/cost-weighted thresholds, confidence intervals vs prediction intervals, and SHAP feature attribution vs causal inference.',
  ],
  disclaimerRequirement:
    'Include educational non-legal-advice disclaimers whenever statutory duties (POPIA/PEPUDA/OHSA) are discussed.',
};

export const COMPLIANCE_PACKS: Record<CompliancePackId, CompliancePack> = {
  'marketing-communications': MARKETING_COMMUNICATIONS_PACK,
  'general-sa-governance': GENERAL_SA_GOVERNANCE_PACK,
  'technical-ml-engineering': TECHNICAL_ML_ENGINEERING_PACK,
};

export function getCompliancePackById(id?: string): CompliancePack | undefined {
  if (!id) return undefined;
  return COMPLIANCE_PACKS[id as CompliancePackId];
}

/**
 * Resolves the active Compliance Pack from explicit brief.compliancePackId
 * or domain/title heuristics (without altering unrelated domains).
 */
export function resolveCompliancePackForBrief(brief?: Partial<CourseBrief> | null): CompliancePack | undefined {
  if (!brief) return undefined;
  if (brief.compliancePackId === 'none') return undefined;
  if (brief.compliancePackId && COMPLIANCE_PACKS[brief.compliancePackId as CompliancePackId]) {
    return COMPLIANCE_PACKS[brief.compliancePackId as CompliancePackId];
  }

  const blob = [
    brief.title,
    brief.industryDomain,
    brief.purpose,
    brief.subjectTopicsInput,
    brief.targetJobRoles,
    brief.targetAudience,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  if (
    /\b(marketing|advertising|communications|public relations|copywriting|social media|digital campaign|direct marketing|brand management|influencer)\b/i.test(
      blob
    )
  ) {
    return MARKETING_COMMUNICATIONS_PACK;
  }

  if (isTechnicalMLDomain(brief)) {
    return TECHNICAL_ML_ENGINEERING_PACK;
  }

  return undefined;
}

/**
 * Returns true ONLY when the brief/project actually teaches ML / data-science model
 * building, statistical modelling, predictive modelling, or model interpretation
 * (NOT applied end-user AI courses like Marketing, HR, Admin, Leadership, etc.).
 */
export function isTechnicalMLDomain(briefOrProject?: Partial<CourseBrief> | CourseProject | null): boolean {
  if (!briefOrProject) return false;
  const brief: Partial<CourseBrief> =
    'brief' in briefOrProject && briefOrProject.brief
      ? briefOrProject.brief
      : (briefOrProject as Partial<CourseBrief>);

  if (brief.compliancePackId === 'technical-ml-engineering') return true;
  if (brief.compliancePackId === 'marketing-communications') return false;

  const corpus = [
    brief.title,
    brief.industryDomain,
    brief.purpose,
    brief.workplaceProblem,
    brief.targetAudience,
    brief.targetJobRoles,
    brief.subjectTopicsInput,
    brief.learningRequirements,
    brief.aiIntegrationRequirements,
  ]
    .filter(Boolean)
    .join(' ');

  return /\b(machine learning|data science|data scientist|ml engineer|mlops|predictive model(?:ling|ing)?|statistical model(?:ling|ing)?|soft sensor|supervised learning|unsupervised learning|reinforcement learning|neural network|deep learning|feature engineering|hyperparameter|roc[-\s]?auc|shap(?:ley)?|platt scaling|model calibration|prediction interval|xgboost|random forest|gradient boost|scikit-learn|pytorch|tensorflow|fairlearn)\b/i.test(
    corpus
  );
}

/**
 * Established, verifiable frameworks/standards allow-list.
 * Named frameworks outside brief/sources/allow-list must not be called
 * "recognised" or "industry standard" without explicit source backing or a
 * "Course Working Model" caveat.
 */
export const ESTABLISHED_FRAMEWORK_ALLOWLIST: RegExp[] = [
  /\bNIST\s+AI\s+(?:RMF|Risk Management Framework)\b/i,
  /\bUNESCO\s+Recommendation(?:\s+on\s+(?:the\s+)?Ethics\s+of\s+AI|\s+on\s+AI\s+Ethics)?\b/i,
  /\bOECD\s+AI\s+Principles?\b/i,
  /\bARB\s+Code(?:\s+of\s+Advertising\s+Practice)?\b/i,
  /\bPOPIA\b|\bProtection of Personal Information Act\b/i,
  /\bPEPUDA\b|\bPromotion of Equality and Prevention of Unfair Discrimination Act\b/i,
  /\bConsumer Protection Act\b|\bCPA\b/i,
  /\bECTA\b|\bElectronic Communications and Transactions Act\b/i,
  /\bCopyright Act\b/i,
  /\bKing\s*IV\b/i,
  /\bEU\s+AI\s+Act\b/i,
  /\bISO(?:\/IEC)?\s*(?:42001|27001|27701|23894|22989|9001|31000|14001)\b/i,
  /\bSAQA\b|\bQCTO\b|\bNQF\b/i,
  /\bBloom(?:'s)?\s+(?:Taxonomy|Digital Taxonomy)\b/i,
  /\bADDIE\b/i,
  /\bKirkpatrick(?:'s)?\b/i,
  /\bOWASP\b/i,
  /\bWCAG\b/i,
  /\bSANS\s*\d+\b/i,
  /\bOHSA\b|\bOccupational Health and Safety Act\b/i,
  /\bCRISP[-\s]?DM\b/i,
  /\bCOBIT\b|\bITIL\b|\bTOGAF\b/i,
  /\bDMAIC\b|\bSix Sigma\b/i,
  /\bNIST\s+(?:CSF|Cybersecurity Framework|SP\s*800)\b/i,
  /\bGDPR\b/i,
  /\bGoleman\b|\bMayer[-\s]?Salovey\b/i,
  /\bRACE\s+Framework\b|\bAIDA\s+Model\b/i,
  /\bInformation Regulator\b/i,
];

export interface PopiaSectionSpec {
  sectionKey: string;
  canonicalTitle: string;
  expectedConcepts: RegExp[];
  forbiddenPairings?: RegExp[];
  correctionHint: string;
}

export const POPIA_SECTION_LOOKUP: PopiaSectionSpec[] = [
  {
    sectionKey: '8',
    canonicalTitle: 'Accountability (Condition 1)',
    expectedConcepts: [/\baccountability\b/i],
    correctionHint: 'POPIA s8 governs Condition 1: Accountability.',
  },
  {
    sectionKey: '9',
    canonicalTitle: 'Lawfulness of processing',
    expectedConcepts: [/\blawfulness of processing\b/i],
    correctionHint: 'POPIA s9 governs lawfulness of processing.',
  },
  {
    sectionKey: '10',
    canonicalTitle: 'Minimality',
    expectedConcepts: [/\bminimal(?:ity)?\b/i],
    correctionHint: 'POPIA s10 governs minimality (adequate, relevant, and not excessive).',
  },
  {
    sectionKey: '11(1)(a)',
    canonicalTitle: 'Consent of data subject or competent person',
    expectedConcepts: [/\bconsent\b/i],
    forbiddenPairings: [/\blegitimate interests?\b/i, /\bcontractual necessity\b/i, /\blegal obligation\b/i],
    correctionHint: 'POPIA s11(1)(a) is Consent (legitimate interests of responsible party is s11(1)(f)).',
  },
  {
    sectionKey: '11(1)(b)',
    canonicalTitle: 'Necessary for conclusion or performance of a contract',
    expectedConcepts: [/\bcontract/i],
    forbiddenPairings: [/\blegitimate interests?\b/i, /\bpublic law duty\b/i],
    correctionHint: 'POPIA s11(1)(b) is Contractual necessity (legitimate interests of responsible party is s11(1)(f)).',
  },
  {
    sectionKey: '11(1)(c)',
    canonicalTitle: 'Complies with an obligation imposed by law on the responsible party',
    expectedConcepts: [/\bobligation imposed by law\b/i, /\blegal obligation\b/i, /\bstatutory obligation\b/i],
    forbiddenPairings: [/\blegitimate interests?\b/i, /\bdirect marketing consent\b/i],
    correctionHint:
      'POPIA s11(1)(c) is Legal obligation imposed by law — NOT legitimate interests (data subject legitimate interest is s11(1)(d); responsible party/third-party legitimate interests is s11(1)(f)).',
  },
  {
    sectionKey: '11(1)(d)',
    canonicalTitle: 'Protects a legitimate interest of the data subject',
    expectedConcepts: [/\blegitimate interest of the data subject\b/i, /\bdata subject(?:'s)? legitimate interest\b/i],
    forbiddenPairings: [/\blegal obligation\b/i],
    correctionHint:
      'POPIA s11(1)(d) protects a legitimate interest of the data subject (responsible party/third-party legitimate interests is s11(1)(f)).',
  },
  {
    sectionKey: '11(1)(e)',
    canonicalTitle: 'Necessary for the proper performance of a public law duty by a public body',
    expectedConcepts: [/\bpublic law duty\b/i, /\bpublic body\b/i],
    forbiddenPairings: [/\blegitimate interests?\b/i],
    correctionHint: 'POPIA s11(1)(e) is Performance of a public law duty by a public body.',
  },
  {
    sectionKey: '11(1)(f)',
    canonicalTitle: 'Necessary for pursuing the legitimate interests of the responsible party or of a third party',
    expectedConcepts: [/\blegitimate interests?\b/i],
    forbiddenPairings: [/\bpublic law duty\b/i, /\blegal obligation imposed by law\b/i],
    correctionHint:
      'POPIA s11(1)(f) covers pursuing the legitimate interests of the responsible party or a third party.',
  },
  {
    sectionKey: '13',
    canonicalTitle: 'Collection for a specific purpose',
    expectedConcepts: [/\bspecific(?:,\s*explicitly defined)?\s+purpose\b/i, /\bpurpose specification\b/i],
    correctionHint: 'POPIA s13 covers Collection for a specific, explicitly defined and lawful purpose.',
  },
  {
    sectionKey: '14',
    canonicalTitle: 'Retention and restriction of records',
    expectedConcepts: [/\bretention\b/i, /\brestriction of records\b/i],
    forbiddenPairings: [/\bdirect marketing\b/i, /\bautomated decision[- ]making\b/i],
    correctionHint: 'POPIA s14 covers Retention and restriction of records.',
  },
  {
    sectionKey: '15',
    canonicalTitle: 'Further processing to be compatible with purpose of collection',
    expectedConcepts: [/\bfurther processing\b/i],
    forbiddenPairings: [/\bautomated decision[- ]making\b/i],
    correctionHint: 'POPIA s15 covers Further processing limitation.',
  },
  {
    sectionKey: '16',
    canonicalTitle: 'Quality of information',
    expectedConcepts: [/\binformation quality\b/i, /\bquality of information\b/i],
    forbiddenPairings: [/\bdirect marketing\b/i, /\bautomated decision[- ]making\b/i],
    correctionHint: 'POPIA s16 covers Condition 5: Information quality.',
  },
  {
    sectionKey: '19',
    canonicalTitle: 'Security measures on integrity and confidentiality of personal information',
    expectedConcepts: [/\bsecurity (?:safeguards?|measures)\b/i, /\bintegrity and confidentiality\b/i],
    forbiddenPairings: [/\bdirect marketing\b/i],
    correctionHint: 'POPIA s19 covers Security safeguards on integrity and confidentiality.',
  },
  {
    sectionKey: '22',
    canonicalTitle: 'Notification of security compromises',
    expectedConcepts: [/\bsecurity compromises?\b/i, /\bbreach notification\b/i],
    forbiddenPairings: [/\bdirect marketing\b/i],
    correctionHint: 'POPIA s22 covers Notification of security compromises.',
  },
  {
    sectionKey: '69',
    canonicalTitle: 'Direct marketing by means of unsolicited electronic communications',
    expectedConcepts: [/\bdirect marketing\b/i, /\bunsolicited electronic\b/i],
    forbiddenPairings: [/\bautomated decision[- ]making\b/i, /\bretention and restriction\b/i],
    correctionHint: 'POPIA s69 covers Direct marketing by means of unsolicited electronic communications.',
  },
  {
    sectionKey: '71',
    canonicalTitle: 'Automated decision making',
    expectedConcepts: [/\bautomated decision[- ]making\b/i, /\bautomated processing\b/i],
    forbiddenPairings: [/\bdirect marketing by (?:means of )?unsolicited electronic\b/i],
    correctionHint: 'POPIA s71 covers Automated decision-making.',
  },
];

export function buildDomainTechnicalAccuracyBlock(brief?: Partial<CourseBrief> | null): string {
  if (isTechnicalMLDomain(brief)) {
    return `AI/ML TECHNICAL PRECISION (Technical ML / Data Science Domain):
- Never equate raw model confidence scores to calibrated probability without explaining empirical calibration (e.g. Platt scaling, isotonic regression, calibration curves).
- Never present ROC-AUC > 0.8 as a universal production-readiness rule without class prevalence, operating threshold selection, and asymmetric false-positive/false-negative error cost context.
- Distinguish statistical confidence intervals (parameter uncertainty) from prediction intervals (individual future observations) and epistemic/aleatoric model uncertainty.
- Never claim SHAP values prove real-world causation (SHAP explains correlational feature attribution to model predictions, not causal drivers).`;
  }

  const aiMode = brief?.aiIntegrationMode || 'optional';
  if (aiMode === 'none') {
    return `DOMAIN TECHNICAL ACCURACY (Non-ML Applied Course):
- Teach verified operational mechanics, standards, and workflows accurately for the target audience without injecting irrelevant ML model-building metrics (DO NOT teach SHAP, ROC-AUC, Platt calibration, or statistical prediction intervals).
- Label any hypothetical demonstration clearly as an illustrative hypothetical scenario ("Invented for illustration — not real data") when not backed by a registered verified source.`;
  }

  return `GENERATIVE AI PRACTITIONER ACCURACY (Applied End-User AI Course — STRICTLY NO ML MODEL-BUILDING JARGON):
- DO NOT teach SHAP values, ROC-AUC, Platt scaling, or model-probability calibration thresholds to non-technical / applied end-user learners.
- Teach these 9 core practitioner accuracy & governance realities accurately:
  1. LLMs do NOT produce calibrated confidence scores — fluent, authoritative phrasing does not indicate factual truth.
  2. Hallucination & fabricated citations/stats: generative tools invent plausible-looking URLs, cases, stats, and legal citations unless grounded and verified.
  3. Verification & source-checking routines: mandatory pre-publication fact-checking, lateral source verification, and primary-register cross-checks.
  4. Prompt injection & data leakage: warn against pasting confidential client records, trade secrets, or POPIA personal information into unapproved tools or untrusted third-party text inputs.
  5. Training-data bias & representational skew: check outputs for cultural, linguistic, gender, or stereotyping blind spots in South African contexts.
  6. Copyright, licensing & IP ownership: evaluate originality uncertainty, brand/trademark infringement, likeness/voice rights, and vendor IP warranties before commercial release.
  7. Disclosure of AI-generated / AI-assisted content: apply transparent disclosure where synthetic media, bots, or material AI edits could mislead stakeholders or consumers.
  8. Vendor tool terms & data retention: distinguish zero-data-retention / enterprise workspaces from free consumer tiers that log prompts or train public models.
  9. Mandatory human sign-off: retain accountable human review and approval before external publishing or high-stakes decisions.`;
}

export function buildCompliancePackPromptBlock(brief?: Partial<CourseBrief> | null): string {
  const pack = resolveCompliancePackForBrief(brief);
  if (!pack) {
    return `SOUTH AFRICAN LEGAL & REGULATORY PRECISION:
- When citing POPIA (Act 4 of 2013), use verified sections accurately (s8 Accountability; s9–12 Processing Limitation noting s11(1)(a)–(f) has SIX lawful grounds — (a) consent, (b) contract, (c) legal obligation, (d) data subject legitimate interest, (e) public law duty, (f) responsible party/third-party legitimate interests; s13–14 Purpose & Retention; s15 Further Processing; s16 Information Quality; s19–22 Security Safeguards & Compromise Notice; s69 Direct Marketing; s71 Automated Decision-Making). Mark unconfirmed statutory specifics "SME to verify".
- Always write PEPUDA's exact statutory title: "Promotion of Equality and Prevention of Unfair Discrimination Act 4 of 2000".
- Include an explicit "educational purposes only, not legal advice" disclaimer in Module 1 AND in every individual lesson that cites legislation.`;
  }

  const lines: string[] = [
    `ACTIVE COMPLIANCE & TERMINOLOGY PACK: ${pack.name}`,
    `VERIFICATION STATUS: Mark all statutory references "SME to verify" until signed off by a qualified subject-matter / legal reviewer.`,
    `MANDATORY DISCLAIMER RULE: Include an explicit "educational purposes only, not legal advice" disclaimer in Module 1 AND inside every individual lesson that cites legislation.`,
    `REQUIRED STATUTES & CODES IN THIS PACK:`,
    ...pack.statutesAndCodes.map(
      s => `- ${s.title} [${s.verificationTag}]: ${s.summary}`
    ),
  ];

  if (pack.directMarketingDistinctions && pack.directMarketingDistinctions.length > 0) {
    lines.push(`DIRECT MARKETING COMPLIANCE DISTINCTIONS (MUST EXPLICITLY CONTRAST ALL THREE):`);
    for (const rule of pack.directMarketingDistinctions) {
      lines.push(`- ${rule.mode} (${rule.statutoryBasis}): ${rule.requirement}`);
    }
  }

  lines.push(
    `CRITICAL POPIA SUBSECTION WARNING: Never misattribute legitimate interests of the responsible party to POPIA s11(1)(c) (s11(1)(c) is legal obligation; legitimate interests of the responsible party/third party is s11(1)(f), and data subject legitimate interest is s11(1)(d)).`
  );

  return lines.join('\n');
}
