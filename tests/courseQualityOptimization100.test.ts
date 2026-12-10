import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { AiConcurrencyManager } from '../src/server/ai/concurrencyManager.js';
import { aiRouter, AIUnavailableError } from '../src/server/ai/aiRouter.js';
import {
  buildPrioritisedRepairPlan,
  runCourseQualityOptimizationLoop,
  runDeterministicCourseOptimization,
  runSingleOptimizationCycle,
} from '../src/server/ai/courseQualityOptimizer.js';
import { DEFAULT_QA_WEIGHTS } from '../src/data/templates.js';
import { computeFullAlignmentReport } from '../src/utils/alignmentHelpers.js';
import {
  computeCourseDataSignature,
  runStructuralAndConsistencyAudit,
} from '../src/utils/courseValidation.js';
import { applyStageTransitionHygiene } from '../src/utils/stageTransitionHygiene.js';
import type { CourseProject, QADimensionId } from '../src/types.js';
import {
  buildGenuineHumanSignOff,
  buildSampleCourseProject,
  buildSampleQAReport,
  COMPANY_A_ID,
  COMPANY_B_ID,
  createInMemoryTenantEnv,
} from './helpers/testFixtures.js';

function buildFullValidLessonProse(topic: string): string {
  return [
    `## Operational Foundations for ${topic}\n\nIn South African workplaces governed by the Protection of Personal Information Act 4 of 2013 (POPIA) [Source 1], managers translate statutory rules into clear daily controls. Section 11 lists six lawful justifications for processing personal information [Source 1]: consent, contractual necessity, legal obligation, data subject interest, public law duty, and legitimate interest. Relying solely on consent creates operational risk because consent may be withdrawn at any time. Teams therefore document the exact lawful basis inside their processing register before collecting identity numbers, payroll details, health records, or contact logs.`,
    `## Applying Section 19 Security Safeguards\n\nSection 19 requires responsible parties to protect personal information integrity and confidentiality [Source 1]. Organisations implement reasonable technical and organisational safeguards across every department, including role-based access control, multi-factor authentication, encrypted storage, and structured incident drills. Written vendor operator agreements under Section 21 ensure payroll, recruitment, and cloud vendors define security controls, breach notice timelines, and secure disposal duties. Quarterly access reviews prevent privilege creep whenever staff change roles or depart.`,
    `## Data Minimisation, Retention, and Governance\n\nSection 10 specifies that personal information must remain adequate, relevant, and not excessive for its documented purpose [Source 1]. Line managers review intake forms, spreadsheets, and service scripts quarterly so legacy identity fields without an operational purpose are removed promptly. Retention schedules under Section 14 govern how long records stay active, after which archives and digital backups must be destroyed or irreversibly de-identified.`,
    `## Practical Departmental Audit Workflows\n\nEffective supervisors embed privacy checks into weekly operational handovers rather than treating compliance as an annual paper exercise. Every new onboarding form, vendor spreadsheet, or customer support queue is reviewed against four questions: why is each field collected, which Section 11 justification applies, who has role-based access, and when is the record deleted. Documenting these four answers takes less than ten minutes per workflow and eliminates shadow spreadsheets across HR, finance, and operations.`,
    `## Incident Escalation and Accountability\n\nUnauthorised disclosures, misdirected emails, or lost laptops require immediate escalation to the Information Officer under Section 22 [Source 1]. Early escalation enables timely notice to affected data subjects and the Information Regulator. Teams maintain concise evidence logs recording discovery times, affected categories, containment steps, vendor confirmations, and root-cause corrective actions. *Educational Guidance Disclaimer: Regulatory and legislative discussions in this programme are provided for educational purposes only, not legal advice; organisations should consult qualified legal counsel for formal compliance sign-off.*`,
  ].join('\n\n');
}

function buildCleanVerifiedProject(): CourseProject {
  const project = buildSampleCourseProject();
  project.companyId = COMPANY_A_ID;
  project.sources = [
    {
      ...project.sources[0],
      id: 'src-popia-verified',
      title: 'Protection of Personal Information Act 4 of 2013 (POPIA)',
      verificationStatus: 'VERIFIED',
      verifiedAt: new Date().toISOString(),
      verifiedBy: 'Compliance Officer',
    },
  ];
  project.brief.approval = {
    approved: true,
    approvedAt: '2026-01-01T00:00:00.000Z',
    approvedBy: 'Original Author',
  };
  project.curriculum.approval = {
    approved: true,
    approvedAt: '2026-01-01T00:00:00.000Z',
    approvedBy: 'Original Author',
  };
  project.curriculum.modules[0].lessons[0].durationMinutes = 60;

  project.content.courseIntroduction = {
    whyThisMatters:
      'Consistent POPIA governance prevents unauthorised personal information disclosures and regulatory penalties across operational teams.',
    intendedLearners:
      'Line managers, team leads, HR coordinators, and operations supervisors across South African organisations.',
    prerequisitesSummary:
      'Basic workplace induction and familiarity with internal departmental data workflows.',
    outcomesOverview:
      'Learners evaluate workplace data workflows against POPIA Section 11 lawful justifications and apply Section 19 security safeguards.',
    structureRoadmap:
      'Module 1 moves from lawful processing foundations through workplace case studies, decision scenarios, and applied competency assessments.',
    assessmentOverview:
      'Balanced 40% knowledge evaluation and 60% practical application (total 100%) with a 70% minimum pass threshold.',
    editStatus: 'human_edited',
  };

  const mod = project.content.modules[0];
  mod.introduction =
    'This module prepares line managers to apply lawful processing rules under POPIA Section 11 in daily operations [Source 1]. *Educational Guidance Disclaimer: Regulatory and legislative discussions in this programme are provided for educational purposes only, not legal advice; organisations should consult qualified legal counsel for formal compliance sign-off.*';
  mod.summary =
    'You have applied lawful justification mapping, vendor operator governance, and incident escalation safeguards across operational workflows.';
  mod.lessons = [
    {
      ...mod.lessons[0],
      id: 'lesson-1',
      lessonPlanId: project.curriculum.modules[0].lessons[0].id,
      title: 'Lawful Processing & Section 19 Safeguards',
      durationMinutes: 60,
      explanation: buildFullValidLessonProse('Lawful Processing & Section 19 Safeguards'),
      workedExamples: [
        'Worked Example 1: Evaluating an HR recruitment spreadsheet to verify contractual necessity under Section 11(1)(b) before collecting candidate ID numbers.',
        'Worked Example 2: Executing a Section 22 breach escalation log within 2 hours of a misdirected payroll email.',
      ],
      guidedActivity:
        'Audit one active team intake form, list each personal data field, record its Section 11 lawful justification, and flag any excessive field for removal.',
      practicalApplication:
        'Update your department processing register and verify signed Section 21 operator clauses for every external cloud vendor.',
      keyTerminology: [
        {
          term: 'Responsible Party',
          definition: 'The public or private body that determines the purpose of and means for processing personal information.',
          needsAuthoring: false,
        },
      ],
      sourceClaims: [
        {
          id: 'claim-1',
          claim: 'Section 11 establishes six lawful justifications for processing personal information.',
          status: 'VERIFIED',
          sourceTitle: 'Protection of Personal Information Act 4 of 2013 (POPIA)',
        },
      ],
      outcomeIds: [project.outcomes.courseOutcomes[0].id, project.outcomes.moduleOutcomes[0].id],
      needsAuthoring: false,
    },
  ];
  mod.workplaceCaseStudies = [
    {
      id: 'cs-1',
      title: 'Unsecured Recruitment Spreadsheet Exposure',
      background:
        'Illustrative hypothetical scenario (not empirical data): A regional operations team stored job applicant ID numbers, salary histories, and medical fitness certificates in an open shared drive without access controls or a Section 21 operator review.',
      stakeholders: ['Operations Manager', 'Information Officer', 'Hiring Supervisor'],
      dataPoints: ['Open shared drive', 'Unencrypted applicant records'],
      analysisQuestions: [
        'Which POPIA sections were breached by storing unencrypted applicant health records in an open folder?',
        'What immediate containment and Section 22 escalation steps must the line manager complete today?',
      ],
      facilitatorNotes:
        'Facilitator Debrief: Emphasise mandatory Section 22 escalation to the Information Officer and Section 19 access remediation.',
      needsAuthoring: false,
    },
  ];
  mod.scenarios = [
    {
      id: 'sc-1',
      title: 'Vendor Payroll Export Request',
      contextType: 'Workplace',
      role: 'Operations Manager',
      objective: 'Verify lawful basis and safeguards before releasing employee records.',
      constraints: 'Payroll cut-off is in 90 minutes.',
      situation:
        'An external payroll contractor asks a supervisor to email an unencrypted CSV of all employee bank details and ID numbers to a personal email account.',
      challenge:
        'Releasing unencrypted records over email violates Section 19 safeguards and lacks a verified Section 21 operator agreement.',
      decisionPrompt:
        'Draft your exact response to the contractor, specify the required Section 21 operator verification, and outline a compliant secure transfer route.',
      decisionOptions: [
        'Verify the signed Section 21 operator agreement and transfer minimal records via the approved encrypted portal.',
        'Email the unencrypted spreadsheet immediately and ask the contractor to delete it later.',
      ],
      recommendedAction:
        'Confirm the signed Section 21 operator agreement with the Information Officer and use the encrypted vendor portal.',
      commonMistakes: ['Sending excessive identity fields over unencrypted personal email accounts.'],
      modelDebrief:
        'Debrief: Never email unencrypted sensitive payroll records to unverified personal accounts; use approved encrypted vendor portals under a signed Section 21 agreement.',
      keyTakeaway: 'Never bypass Section 19 safeguards or Section 21 operator agreements for operational urgency.',
      needsAuthoring: false,
    },
  ];
  mod.knowledgeChecks = [
    {
      id: 'kc-1',
      question: 'Which POPIA section requires written operator contracts with third-party data processors?',
      options: [
        'Section 21 (Security measures regarding information processed by operator)',
        'Section 5 (Rights of data subjects to object to direct marketing)',
        'Section 14 (Retention and restriction of records)',
        'Section 18 (Notification to data subject when collecting personal information)',
      ],
      correctIndex: 0,
      explanation:
        'Section 21 mandates a written contract ensuring the operator establishes and maintains the security measures referred to in Section 19.',
      outcomeCode: 'CLO-1',
    },
  ];

  project.assessments.knowledgeWeightPercent = 40;
  project.assessments.practicalWeightPercent = 60;
  project.assessments.passRequirementPercent = 70;
  project.assessments.strategySummary =
    'Balanced assessment strategy combining 40% knowledge evaluation and 60% practical application (total 100%), with a minimum pass threshold of 70%.';
  project.assessments.items = [
    {
      id: 'ass-1',
      moduleId: project.curriculum.modules[0].id,
      title: 'POPIA Lawful Processing Knowledge Check',
      type: 'mcq',
      assessmentDomain: 'knowledge',
      classification: 'formative',
      outcomeIds: [project.outcomes.courseOutcomes[0].id, project.outcomes.moduleOutcomes[0].id],
      weightingPercent: 40,
      durationMinutes: 20,
      objective: 'Identify the correct Section 11 lawful justification for employee payroll processing.',
      instructions: 'Select the single best answer based on POPIA Section 11.',
      promptOrQuestion: 'Which lawful justification applies when payroll collects bank details to pay an employee salary?',
      options: [
        'Processing is necessary to carry out actions for the conclusion or performance of an employment contract',
        'Processing is optional and depends solely on verbal permission from a supervisor',
        'Processing is exempt from Section 19 safeguards because payroll is internal',
        'Processing is authorised indefinitely without any retention schedule under Section 14',
      ],
      correctIndices: [0],
      modelAnswer:
        'Processing is necessary to carry out actions for the conclusion or performance of an employment contract under POPIA Section 11(1)(b).',
      explanation:
        'Under Section 11(1)(b), payroll bank details are lawfully processed under contractual necessity rather than fragile consent.',
      feedbackCorrect: 'Correct — contractual necessity provides a stable lawful basis.',
      feedbackIncorrect: 'Review Section 11(1)(b) contractual necessity.',
      markingGuide: 'Award full marks for selecting option 0; zero marks for distractors.',
      rubric: [],
      approvalStatus: 'approved',
      needsAiRepair: false,
    },
    {
      id: 'ass-2',
      moduleId: project.curriculum.modules[0].id,
      title: 'Departmental Processing Register Audit',
      type: 'practical_task',
      assessmentDomain: 'practical',
      classification: 'summative',
      outcomeIds: [project.outcomes.courseOutcomes[0].id, project.outcomes.moduleOutcomes[0].id],
      weightingPercent: 60,
      durationMinutes: 40,
      objective: 'Produce an operational POPIA Section 11 and Section 19 risk audit for a workplace data workflow.',
      instructions: 'Audit a live departmental spreadsheet and submit a completed safeguard audit checklist.',
      promptOrQuestion:
        'Audit a live departmental spreadsheet containing customer records, document the lawful basis for each column, and specify Section 19 security controls.',
      modelAnswer:
        'A compliant submission maps every personal information field to a valid Section 11 justification, flags excessive fields under Section 10, defines Section 14 retention periods, and specifies Section 19 technical safeguards.',
      explanation:
        'Demonstrates applied workplace compliance auditing aligned to POPIA Sections 10, 11, 14, and 19.',
      feedbackCorrect: 'Strong operational audit covering lawful basis, safeguards, and escalation.',
      feedbackIncorrect: 'Ensure all Section 11 justifications and Section 19 controls are documented.',
      markingGuide: 'Evaluate against the workplace rubric below; minimum 70% required.',
      rubric: [
        {
          criterion: 'Accurate Section 11 Lawful Basis Mapping',
          weightPercent: 50,
          competentStandard: 'Accurately assigns statutory justification for every personal information category.',
          notYetCompetentIndicator: 'Omits lawful basis mapping.',
        },
        {
          criterion: 'Actionable Section 19 Safeguards & Retention Plan',
          weightPercent: 50,
          competentStandard: 'Specifies verifiable access, encryption, and retention controls.',
          notYetCompetentIndicator: 'No practical controls specified.',
        },
      ],
      approvalStatus: 'approved',
      needsAiRepair: false,
    },
  ];

  project.latestQA = {
    ...buildSampleQAReport({ weightedScore: 100, verdict: 'PASS' }),
    humanSignOff: buildGenuineHumanSignOff({ companyId: COMPANY_A_ID, courseId: project.id }),
  };

  return project;
}

function buildMockQaJson(
  scorePerDim: number | Partial<Record<QADimensionId, number>>,
  weaknesses: string[] = []
): string {
  const dimensions = DEFAULT_QA_WEIGHTS.map(w => {
    const score = typeof scorePerDim === 'number' ? scorePerDim : (scorePerDim[w.id] ?? 95);
    return {
      id: w.id,
      label: w.label,
      weight: w.weight,
      score,
      status: score >= 85 ? 'pass' : score >= 70 ? 'warning' : 'fail',
      rationale: score >= 95 ? `Strong ${w.label.toLowerCase()} verified.` : `${w.label} needs improvement.`,
      strengths: ['Clear structure'],
      weaknesses: score < 95 ? (weaknesses.length ? weaknesses : [`Improve ${w.label.toLowerCase()} depth.`]) : [],
      recommendedCorrections: score < 95 ? [`Strengthen ${w.label.toLowerCase()}.`] : [],
      affectedSections: score < 95 ? ['Module 1 — Lesson 1'] : [],
    };
  });
  return JSON.stringify({
    summary: 'Automated 12-dimension QA evaluation complete.',
    dimensions,
    criticalFailures: [],
    remediationChecklist: [],
  });
}

describe('One-Click Course Quality Optimisation to 100% (20 Acceptance Criteria)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Criteria 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 14, 17, 19:
  it('analyses a ~73% course across all 12 QA dimensions, repairs cross-stage defects in one workflow, preserves untouched approved stages, and produces accurate improvement metrics', async () => {
    const project = buildCleanVerifiedProject();

    // Inject realistic multi-stage defects that cause a ~73% low QA score:
    // Criterion 4: Incorrect assessment weighting (70% instead of 100%)
    project.assessments.items[0].weightingPercent = 30;
    project.assessments.items[1].weightingPercent = 40;
    // Criterion 5: Giveaway MCQ option + broken answer key
    project.assessments.items[0].options = [
      'Processing is necessary to carry out actions for the conclusion or performance of an employment contract',
      'All of the above',
      'Option C',
    ];
    project.assessments.items[0].correctIndices = [5];
    project.assessments.items[0].needsAiRepair = true;
    // Criterion 6: Weak/vague Stage 3 learning outcome
    project.outcomes.courseOutcomes[0].statement = 'Understand POPIA processing rules in the workplace';
    project.outcomes.courseOutcomes[0].actionVerb = 'Understand';
    // Criterion 7 & 8: Short incomplete lesson + missing worked examples / guidedActivity / practicalApplication
    project.content.modules[0].lessons[0].explanation =
      'POPIA is important in South Africa. Teams must follow it. [insert detailed guidance]';
    project.content.modules[0].lessons[0].workedExamples = [];
    project.content.modules[0].lessons[0].guidedActivity = '';
    project.content.modules[0].lessons[0].practicalApplication = '';
    project.content.modules[0].lessons[0].needsAuthoring = true;
    // Criterion 9: Unsupported factual/legal claim (must be flagged NEEDS REVIEW, never auto-marked VERIFIED)
    project.content.modules[0].lessons[0].sourceClaims = [
      {
        id: 'claim-unsup-1',
        claim: '99% of South African companies are fined R10 million each year.',
        status: 'UNSUPPORTED',
        sourceTitle: '',
      },
    ];
    project.content.courseIntroduction = undefined;

    // Seed initial ~73% QA report with weaknesses across all 12 dimensions
    project.latestQA = {
      ...buildSampleQAReport({ weightedScore: 73, verdict: 'PASS WITH RECOMMENDATIONS' }),
      dimensions: DEFAULT_QA_WEIGHTS.map(w => ({
        id: w.id,
        label: w.label,
        weight: w.weight,
        score: 73,
        status: 'warning',
        rationale: `${w.label} has gaps.`,
        findings: [`Weak ${w.label.toLowerCase()} in Module 1.`],
        supportingEvidence: ['Deterministic & AI audit'],
        strengths: [],
        weaknesses: [`Weak ${w.label.toLowerCase()} in Module 1.`],
        recommendedCorrections: [`Improve ${w.label.toLowerCase()}.`],
        affectedSections: ['Module 1 — Lawful Processing & Section 19 Safeguards'],
      })),
    };

    // Criterion 2: Verify buildPrioritisedRepairPlan covers all 12 QA dimensions
    const initialPlan = buildPrioritisedRepairPlan(project, project.latestQA);
    const coveredDims = new Set(initialPlan.map(p => p.dimensionId));
    expect(coveredDims.size).toBe(12);

    vi.spyOn(aiRouter, 'execute').mockImplementation(async (req: any) => {
      if (req.operation === 'qa.evaluate') {
        return {
          text: buildMockQaJson(98),
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          durationMs: 12,
        };
      }
      if (req.operation === 'content.generate_course_intro') {
        return {
          text: JSON.stringify({
            whyThisMatters:
              'Consistent POPIA governance prevents unauthorised personal information disclosures and regulatory penalties across operational teams.',
            intendedLearners: 'Line managers, HR leads, and operational supervisors.',
            prerequisitesSummary: 'Standard workplace induction and data handling orientation.',
            outcomesOverview: 'Learners evaluate processing workflows and apply Section 19 safeguards.',
            structureRoadmap: 'Module 1 progresses from statutory foundations through applied audits.',
            assessmentOverview: '40% knowledge MCQ and 60% practical register audit (70% pass mark).',
          }),
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          durationMs: 12,
        };
      }
      if (req.operation === 'assessments.repair_item') {
        return {
          text: JSON.stringify({
            promptOrQuestion:
              'Which POPIA Section 11 lawful justification applies when payroll collects employee bank details to pay monthly salaries?',
            options: [
              'Contractual necessity under Section 11(1)(b) to perform the employment contract',
              'Informal verbal consent from the line manager without written records',
              'Public law duty applicable only to municipal finance departments',
              'Exemption from Section 19 security controls because payroll is internal',
            ],
            correctIndices: [0],
            modelAnswer:
              'Contractual necessity under Section 11(1)(b) applies because bank details are required to perform the employment contract.',
            explanation:
              'Section 11(1)(b) provides a stable lawful basis for salary payments without relying on revocable consent.',
          }),
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          durationMs: 12,
        };
      }
      return {
        text: JSON.stringify({
          title: 'Lawful Processing & Section 19 Safeguards',
          explanation: buildFullValidLessonProse('Lawful Processing & Section 19 Safeguards'),
          workedExamples: [
            'Worked Example 1: Verifying Section 11(1)(b) contractual necessity on an HR onboarding checklist.',
            'Worked Example 2: Logging a Section 22 breach escalation within 2 hours of an unintended email.',
          ],
          guidedActivity:
            'Review one team spreadsheet, record the Section 11 lawful basis for every personal field, and remove excessive data.',
          practicalApplication:
            'Update your department processing register and confirm Section 21 operator clauses for every cloud vendor.',
          keyTerminology: [
            {
              term: 'Responsible Party',
              definition: 'Entity determining the purpose and means for processing personal information.',
            },
          ],
        }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        durationMs: 12,
      };
    });

    const result = await runCourseQualityOptimizationLoop({
      project,
      maxCycles: 2,
    });

    // Criterion 1 & 14: Score genuinely improved from 73%
    expect(result.report.originalScore).toBe(73);
    expect(result.report.currentScore).toBeGreaterThan(73);
    expect(result.report.improvementPoints).toBe(
      result.report.currentScore - result.report.originalScore
    );

    // Criterion 4: Assessment weights corrected strictly to 100%
    const totalWeight = result.updatedProject.assessments.items.reduce(
      (s, it) => s + Number(it.weightingPercent || 0),
      0
    );
    expect(totalWeight).toBe(100);

    // Criterion 5: MCQ answer key & 4 authentic options repaired
    const repairedMcq = result.updatedProject.assessments.items[0];
    expect(repairedMcq.options?.length).toBe(4);
    expect(repairedMcq.correctIndices).toEqual([0]);
    expect(repairedMcq.options?.some(o => /all of the above/i.test(o))).toBe(false);

    // Criterion 6: Weak learning outcome rewritten with measurable Bloom verb
    expect(result.updatedProject.outcomes.courseOutcomes[0].statement).not.toMatch(/\bunderstand\b/i);

    // Criterion 7 & 8: Short lesson expanded + worked examples, guidedActivity, practicalApplication added + needsAuthoring cleared
    const repairedLesson = result.updatedProject.content.modules[0].lessons[0];
    expect(repairedLesson.needsAuthoring).toBe(false);
    expect(repairedLesson.explanation.split(/\s+/).length).toBeGreaterThan(300);
    expect(repairedLesson.workedExamples.length).toBeGreaterThanOrEqual(2);
    expect(repairedLesson.guidedActivity.length).toBeGreaterThan(20);
    expect(repairedLesson.practicalApplication.length).toBeGreaterThan(20);

    // Criterion 9: Unsupported claim flagged as NEEDS REVIEW (SME to verify), NEVER falsely SUPPORTED
    expect(repairedLesson.sourceClaims?.[0]?.status).toBe('NEEDS REVIEW');
    expect(repairedLesson.sourceClaims?.[0]?.status).not.toBe('SUPPORTED');

    // Criterion 11: Cross-stage alignment reconciled to 100%
    expect(computeFullAlignmentReport(result.updatedProject).scorePercent).toBe(100);

    // Criterion 17: Untouched approved Stage 1 brief kept its original approval intact
    expect(result.updatedProject.brief.approval?.approved).toBe(true);
    expect(result.updatedProject.brief.approval?.approvedBy).toBe('Original Author');

    // Criterion 19: Improvement dashboard report metrics accurately reflect changes
    expect(result.report.issuesCorrected).toBeGreaterThan(0);
    expect(result.report.changeLog.length).toBeGreaterThan(0);
    expect(Object.keys(result.report.dimensionScoresBefore)).toHaveLength(12);
    expect(Object.keys(result.report.dimensionScoresAfter)).toHaveLength(12);
  });

  // Criteria 10 & 15: Unverified sources NEVER falsely marked verified; CANNOT falsely report 100%
  it('never marks unverified sources as VERIFIED and reports AWAITING HUMAN VERIFICATION instead of false 100%', async () => {
    const project = buildCleanVerifiedProject();
    project.sources[0].verificationStatus = 'NEEDS REVIEW';
    project.sources[0].verifiedAt = undefined;
    project.sources[0].verifiedBy = undefined;

    vi.spyOn(aiRouter, 'execute').mockResolvedValue({
      text: buildMockQaJson(100),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      durationMs: 12,
    });

    const res = await runSingleOptimizationCycle({
      project,
      cycle: 1,
      maxCycles: 3,
    });

    // Criterion 10: Source verificationStatus MUST remain NEEDS REVIEW (NEVER auto-marked VERIFIED)
    expect(res.updatedProject.sources[0].verificationStatus).toBe('NEEDS REVIEW');

    // Criterion 15: Cannot falsely report 100% or PUBLICATION_READY_100
    expect(res.updatedQA.weightedScore).toBeLessThan(100);
    expect(res.report.currentScore).toBeLessThan(100);
    expect(res.report.humanVerificationRequired).toBeGreaterThan(0);
    expect(res.report.publicationReadiness).toBe('AWAITING_HUMAN_VERIFICATION');
    expect(res.report.publicationReadinessLabel).toBe('AWAITING HUMAN VERIFICATION');
    expect(res.report.outstandingEvidenceRequirements.length).toBeGreaterThan(0);
  });

  // Criteria 12 & 13: Preserve completed repairs when later AI item fails + selective retry of failed items only
  it('preserves completed deterministic & AI repairs when a later repair fails, and retries ONLY failed items', async () => {
    const project = buildCleanVerifiedProject();
    project.assessments.items[0].weightingPercent = 25;
    project.assessments.items[1].weightingPercent = 25;
    project.content.courseIntroduction = undefined;
    project.content.modules[0].lessons[0].explanation = 'Too short placeholder [insert content]';
    project.content.modules[0].lessons[0].needsAuthoring = true;

    let callCount = 0;
    vi.spyOn(aiRouter, 'execute').mockImplementation(async (req: any) => {
      callCount++;
      if (req.operation === 'qa.optimize') {
        throw new AIUnavailableError({
          message: 'Both Gemini and Groq reached temporary capacity.',
          primaryError: 'Gemini 429 capacity limit',
          backupError: 'Groq 429 rate limit',
          retryable: true,
          retryAfterSeconds: 30,
        });
      }
      if (req.operation === 'content.generate_course_intro') {
        return {
          text: JSON.stringify({
            whyThisMatters:
              'Consistent POPIA governance prevents unauthorised personal information disclosures across operational teams.',
            intendedLearners: 'Line managers and HR supervisors.',
            prerequisitesSummary: 'Workplace induction.',
            outcomesOverview: 'Learners apply POPIA Section 11 and Section 19 controls.',
            structureRoadmap: 'Module 1 covers statutory rules and practical auditing.',
            assessmentOverview: '40% MCQ and 60% practical register audit.',
          }),
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          durationMs: 12,
        };
      }
      return {
        text: buildMockQaJson(96),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        durationMs: 12,
      };
    });

    const partialCycle = await runSingleOptimizationCycle({
      project,
      cycle: 1,
      maxCycles: 3,
    });

    // Criterion 12: Deterministic weight fix (100%) was preserved even though lesson AI repair failed!
    const preservedWeightSum = partialCycle.updatedProject.assessments.items.reduce(
      (s, it) => s + Number(it.weightingPercent || 0),
      0
    );
    expect(preservedWeightSum).toBe(100);
    expect(partialCycle.report.preservedExistingContent).toBe(true);
    expect(partialCycle.report.failedItems.length).toBeGreaterThan(0);

    // Criterion 13: Retry ONLY the failed lesson item (do NOT re-run already-passing items)
    const failedLessonId = partialCycle.report.failedItems.find(f =>
      f.itemId.startsWith('lesson:')
    )?.itemId;
    expect(failedLessonId).toBeTruthy();

    vi.restoreAllMocks();
    const retryCalls: string[] = [];
    vi.spyOn(aiRouter, 'execute').mockImplementation(async (req: any) => {
      retryCalls.push(req.operation);
      if (req.operation === 'qa.evaluate') {
        return {
          text: buildMockQaJson(100),
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          durationMs: 12,
        };
      }
      return {
        text: JSON.stringify({
          title: 'Lawful Processing & Section 19 Safeguards',
          explanation: buildFullValidLessonProse('Lawful Processing & Section 19 Safeguards'),
          workedExamples: [
            'Worked Example 1: Documenting Section 11(1)(b) contractual necessity.',
            'Worked Example 2: Completing Section 22 breach escalation logs.',
          ],
          guidedActivity: 'Audit one departmental form for excessive personal data fields.',
          practicalApplication: 'Update the processing register with Section 21 operator clauses.',
        }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        durationMs: 12,
      };
    });

    const retryCycle = await runSingleOptimizationCycle({
      project: partialCycle.updatedProject,
      cycle: 2,
      maxCycles: 3,
      targetItemIds: [failedLessonId!],
      previousReport: partialCycle.report,
    });

    expect(retryCalls.filter(op => op === 'qa.optimize')).toHaveLength(1);
    expect(retryCalls).not.toContain('assessments.repair_item');
    expect(retryCycle.updatedProject.content.modules[0].lessons[0].needsAuthoring).toBe(false);
    expect(callCount).toBeGreaterThan(0);
  });

  // Criterion 16: Bounded improvement loop cannot trigger infinite AI calls
  it('strictly bounds improvement cycles and halts cleanly on plateau or hard maxCycles cap', async () => {
    const project = buildCleanVerifiedProject();
    project.latestQA = {
      ...buildSampleQAReport({ weightedScore: 88, verdict: 'PASS' }),
      evaluatedDataSignature: computeCourseDataSignature(project),
      dimensions: DEFAULT_QA_WEIGHTS.map(w => ({
        id: w.id,
        label: w.label,
        weight: w.weight,
        score: 88,
        status: 'pass',
        rationale: 'Adequate.',
        findings: [],
        supportingEvidence: ['Verified'],
        strengths: ['Clear'],
        weaknesses: [],
        recommendedCorrections: [],
        affectedSections: [],
      })),
    };

    const aiSpy = vi.spyOn(aiRouter, 'execute').mockResolvedValue({
      text: buildMockQaJson(88),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      durationMs: 12,
    });

    const res = await runCourseQualityOptimizationLoop({
      project,
      maxCycles: 99,
    });

    expect(res.report.maxCycles).toBeLessThanOrEqual(4);
    expect(res.report.cyclesCompleted).toBe(1);
    expect(res.report.stoppedReason).toBe('no_further_automated_progress');
    expect(aiSpy.mock.calls.length).toBeLessThanOrEqual(2);
  });

  // Criterion 20: A genuinely complete, verified course with zero defects legitimately achieves 100%
  it('legitimately achieves 100% (PUBLICATION_READY_100) for a genuinely complete, verified course with zero defects', async () => {
    const project = buildCleanVerifiedProject();
    const preAudit = runStructuralAndConsistencyAudit(project);
    expect(preAudit.blockingErrors).toHaveLength(0);
    expect(preAudit.warnings).toHaveLength(0);

    vi.spyOn(aiRouter, 'execute').mockResolvedValue({
      text: buildMockQaJson(100),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      durationMs: 12,
    });

    const res = await runSingleOptimizationCycle({
      project,
      cycle: 1,
      maxCycles: 3,
    });

    expect(res.updatedQA.weightedScore).toBe(100);
    expect(res.updatedQA.verdict).toBe('PASS');
    expect(res.report.currentScore).toBe(100);
    expect(res.report.publicationReadiness).toBe('PUBLICATION_READY_100');
    expect(res.report.publicationReadinessLabel).toBe('PUBLICATION READY (100%)');
    expect(res.report.stoppedReason).toBe('target_100_reached');
    expect(res.report.shouldContinue).toBe(false);
  });

  // Proactive Stage 2–5 Pre-Transition Hygiene Verification
  it('applies zero-token Stage 3 and Stage 4 pre-transition hygiene to prevent mediocre courses from reaching Stage 6', () => {
    const project = buildCleanVerifiedProject();
    project.outcomes.courseOutcomes[0].statement = 'Understand workplace data security principles';
    project.assessments.items[0].weightingPercent = 20;
    project.assessments.items[1].weightingPercent = 20;

    const afterStage3 = applyStageTransitionHygiene(project, 3);
    expect(afterStage3.outcomes.courseOutcomes[0].statement).not.toMatch(/\bunderstand\b/i);

    const afterStage4 = applyStageTransitionHygiene(afterStage3, 4);
    const sumWeights = afterStage4.assessments.items.reduce(
      (s, it) => s + Number(it.weightingPercent || 0),
      0
    );
    expect(sumWeights).toBe(100);
  });

  // Criterion 18: Multi-tenant security & POST /api/v2/qa/optimize endpoint isolation
  describe('POST /api/v2/qa/optimize Multi-Tenant Security & API Contract', () => {
    let app: express.Express;
    let tenantEnv: ReturnType<typeof createInMemoryTenantEnv>;

    beforeEach(() => {
      tenantEnv = createInMemoryTenantEnv();
      const manager = new AiConcurrencyManager({
        maxPerUser: 2,
        maxPerCompany: 5,
        leaseMs: 65_000,
      });
      const router = createApiRouter({
        rateLimitMaxPerMin: 200,
        rateLimitStore: new MemoryRateLimitStore(),
        tenantDeps: {
          authVerifier: tenantEnv.authVerifier,
          service: tenantEnv.service,
          isConfiguredFn: () => true,
        },
        aiConcurrency: { manager },
      });
      app = express();
      app.use(express.json({ limit: '4mb' }));
      app.use('/api', router);
    });

    it('rejects cross-tenant optimisation requests with 403 and allows authorised tenant editors', async () => {
      vi.spyOn(aiRouter, 'execute').mockResolvedValue({
        text: buildMockQaJson(100),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        durationMs: 12,
      });

      const companyBCourse = buildCleanVerifiedProject();
      companyBCourse.companyId = COMPANY_B_ID;

      // Company A author tries to optimise Company B's course -> MUST return 403!
      const crossTenantRes = await request(app)
        .post('/api/v2/qa/optimize')
        .set('Authorization', 'Bearer token-author-a')
        .send({ project: companyBCourse, cycle: 1, maxCycles: 3 });

      expect(crossTenantRes.status).toBe(403);
      expect(crossTenantRes.body.code).toBe('TENANT_ISOLATION_VIOLATION');

      // Viewer role cannot invoke optimisation -> MUST return 403!
      const companyACourse = buildCleanVerifiedProject();
      companyACourse.companyId = COMPANY_A_ID;
      const viewerRes = await request(app)
        .post('/api/v2/qa/optimize')
        .set('Authorization', 'Bearer token-viewer-a')
        .send({ project: companyACourse, cycle: 1, maxCycles: 3 });

      expect(viewerRes.status).toBe(403);

      // Authorised Company A author succeeds cleanly
      const okRes = await request(app)
        .post('/api/v2/qa/optimize')
        .set('Authorization', 'Bearer token-author-a')
        .send({ project: companyACourse, cycle: 1, maxCycles: 3 });

      expect(okRes.status).toBe(200);
      expect(okRes.body.success).toBe(true);
      expect(okRes.body.report.currentScore).toBe(100);
      expect(okRes.body.report.publicationReadiness).toBe('PUBLICATION_READY_100');
      expect(okRes.body.preservedExistingContent).toBe(true);
    });
  });

  it('prevents QA score regressions (73% -> 64%): rejects truncating AI lesson drafts, cleans filler/unverified stats deterministically, and rolls back regressive cycles', async () => {
    const project = buildCleanVerifiedProject();
    // Introduce real deterministic caps: generic filler + duration mismatch + missing facilitator notes + unverified stat in worked example
    project.brief.estimatedDuration = '4 hours';
    project.curriculum.modules[0].lessons[0].durationMinutes = 30;
    project.content.modules[0].lessons[0].durationMinutes = 30;
    project.content.modules[0].lessons[0].explanation =
      `In today's fast-paced world, let us delve into POPIA governance. ${project.content.modules[0].lessons[0].explanation}`;
    project.content.modules[0].lessons[0].workedExamples = [
      'Worked Example 1: Automation saves 42% of processing time and cuts costs by R250,000 per year.',
      'Worked Example 2: Executing a Section 22 breach escalation log within two hours of an email incident.',
    ];
    project.content.modules[0].workplaceCaseStudies[0].facilitatorNotes = '';
    project.content.modules[0].scenarios[0].modelDebrief = '';

    // Verify deterministic pass fixes filler, duration, facilitator notes, and labels unverified stat honestly as hypothetical
    const detRes = runDeterministicCourseOptimization(project, 1);
    expect(detRes.nextProject.content.modules[0].lessons[0].explanation).not.toMatch(/fast-paced world|delve into/i);
    expect(detRes.nextProject.content.modules[0].workplaceCaseStudies[0].facilitatorNotes?.length).toBeGreaterThan(20);
    expect(detRes.nextProject.content.modules[0].scenarios[0].modelDebrief?.length).toBeGreaterThan(20);
    expect(detRes.nextProject.content.modules[0].lessons[0].workedExamples[0]).toMatch(/Illustrative hypothetical scenario/i);
    expect(detRes.nextProject.curriculum.modules[0].lessons[0].durationMinutes).toBeGreaterThan(30);

    // Now simulate a course at 73% where QA reassessment returns a lower 64% score — optimizer MUST NOT degrade the course to 64%
    const regProj = buildCleanVerifiedProject();
    regProj.content.modules[0].lessons[0].explanation = 'Too short lesson [TBD]';
    regProj.content.modules[0].lessons[0].needsAuthoring = true;
    regProj.latestQA = {
      ...buildSampleQAReport({ weightedScore: 73, verdict: 'REVISION REQUIRED' }),
      evaluatedDataSignature: computeCourseDataSignature(regProj),
    };

    vi.spyOn(aiRouter, 'execute').mockImplementation(async (req: any) => {
      if (req.operation === 'qa.optimize') {
        // AI returns an overly short rewrite (< 380 words) — must be rejected!
        return {
          text: JSON.stringify({
            title: 'Shortened Lesson',
            explanation: 'This explanation is only about twenty words long and should be strictly rejected by the word floor guard.',
            workedExamples: ['Ex 1'],
            guidedActivity: 'Do activity.',
            practicalApplication: 'Apply it.',
          }),
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          durationMs: 10,
        };
      }
      // QA reassessment returns 64% (lower than baseline 73%)
      return {
        text: buildMockQaJson(64),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        durationMs: 12,
      };
    });

    const cycleRes = await runSingleOptimizationCycle({
      project: regProj,
      cycle: 1,
      maxCycles: 3,
    });

    // Score MUST NEVER drop from 73% to 64%!
    expect(cycleRes.updatedQA.weightedScore).toBeGreaterThanOrEqual(73);
    expect(cycleRes.report.currentScore).toBeGreaterThanOrEqual(73);
    expect(cycleRes.report.failedItems.length).toBeGreaterThan(0);
  });
});

