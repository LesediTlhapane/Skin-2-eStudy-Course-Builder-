import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDomainTechnicalAccuracyBlock,
  isTechnicalMLDomain,
  resolveCompliancePackForBrief,
} from '../src/data/compliancePacks.js';
import { DEFAULT_QA_WEIGHTS } from '../src/data/templates.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import { evaluateCourseQAWithAI } from '../src/server/ai/qaEngineServer.js';
import { generateSingleLessonWithAI } from '../src/server/ai/stageTasks.js';
import {
  runDomainQualityChecks,
  runTechnicalValidationChecks,
} from '../src/utils/validationChecks.js';
import { buildSampleCourseProject } from './helpers/testFixtures.js';

function make380WordBody(extra = ''): string {
  const base =
    'Operational teams apply structured verification checks before publishing external client materials. ' +
    'Practitioners inspect source evidence, verify claims against primary documents, protect personal information, ' +
    'and record accountable human sign-off prior to release across South African workplace workflows. ';
  return `${base.repeat(12)}${extra}`;
}

describe('Phase 2 — Domain-Conditional Prompts, Recognised Frameworks, Marketing Pack & POPIA Citation Checker', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('2.1 Injects Generative AI practitioner accuracy (not ML SHAP/ROC-AUC) for Marketing/HR/Admin prompts and reserves ML rules for ML domains', async () => {
    const project = buildSampleCourseProject();
    project.brief.title = 'The Use of AI in Marketing';
    project.brief.industryDomain = 'Marketing & Communications';
    project.brief.purpose = 'Equip marketing coordinators to use generative AI responsibly for campaigns.';
    project.brief.targetAudience = 'Marketing Coordinators and Brand Managers';
    project.brief.targetJobRoles = 'Marketing Coordinator, Social Media Lead';
    project.brief.aiIntegrationMode = 'core';
    project.brief.aiIntegrationRequirements = 'Prompt checking, bias review, POPIA s69, ARB advertising compliance.';
    project.brief.compliancePackId = 'marketing-communications';

    expect(isTechnicalMLDomain(project.brief)).toBe(false);
    expect(resolveCompliancePackForBrief(project.brief)?.id).toBe('marketing-communications');

    const capturedSystemInstructions: string[] = [];
    vi.spyOn(aiRouter, 'execute').mockImplementation(async (req: any) => {
      capturedSystemInstructions.push(String(req.systemInstruction || ''));
      if (String(req.systemInstruction || '').includes('Quality Assurance Auditor')) {
        return {
          text: JSON.stringify({
            dimensions: DEFAULT_QA_WEIGHTS.map(w => ({
              id: w.id,
              label: w.label,
              weight: w.weight,
              score: 82,
              findings: ['Evaluated against applied GenAI practitioner rubric'],
              supportingEvidence: ['Clear marketing workflow focus'],
              weaknesses: [],
              affectedSections: ['Module 1'],
              recommendedCorrections: [],
            })),
            aiAdditionalCriticalFailures: [],
            verdictExplanation: 'Reviewed under applied Marketing practitioner criteria.',
          }),
          provider: 'groq',
          model: 'mock-model',
          failoverUsed: false,
        } as any;
      }
      return {
        text: JSON.stringify({
          id: 'les-c-1',
          lessonPlanId: 'lesson-1',
          outcomeIds: ['clo-1'],
          title: 'Responsible Campaign Drafting',
          durationMinutes: 60,
          explanation: `${make380WordBody()} Always treat statutory references (POPIA s69, CPA, ECTA s45, ARB Code) as educational purposes only, not formal legal advice (SME to verify).`,
          keyTerminology: [
            {
              term: 'Hallucination',
              definition: 'A plausible-sounding but fabricated claim or citation produced by a language model.',
            },
          ],
          workedExamples: ['Worked Example: Campaign claim audit with [Source 1].'],
          practicalApplication: 'Audit three draft captions using the verification checklist.',
          guidedActivity: '15-minute exercise: inspect a synthetic ad draft for unverified stats.',
          sourceClaims: [],
          editStatus: 'ai_draft',
        }),
        provider: 'groq',
        model: 'mock-model',
        failoverUsed: false,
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

    const lessonSys = capturedSystemInstructions[0];
    expect(lessonSys).toContain('GENERATIVE AI PRACTITIONER ACCURACY');
    expect(lessonSys).toContain('LLMs do NOT produce calibrated confidence scores');
    expect(lessonSys).toContain('Prompt injection & data leakage');
    expect(lessonSys).toContain('Copyright, licensing & IP ownership');
    expect(lessonSys).toContain('Disclosure of AI-generated');
    expect(lessonSys).toContain('DO NOT teach SHAP values, ROC-AUC, Platt scaling');
    expect(lessonSys).toContain('Marketing & Communications (South Africa)');
    expect(lessonSys).toContain('Opt-in');
    expect(lessonSys).toContain('Opt-out');
    expect(lessonSys).toContain('Double opt-in');
    expect(lessonSys).toContain('Course Working Model');

    await evaluateCourseQAWithAI({
      project,
      weights: DEFAULT_QA_WEIGHTS,
    });
    const qaSys = capturedSystemInstructions[1];
    expect(qaSys).toContain('Applied Non-ML Domain');
    expect(qaSys).toContain('Generative AI practitioner accuracy');
    expect(qaSys).toContain('Marketing & Communications (South Africa)');

    // Contrast: ML / Data Science course activates ML precision prompt rules
    const mlBrief = {
      ...project.brief,
      title: 'Applied Machine Learning & Soft Sensors in Chemical Processing',
      industryDomain: 'Data Science & ML Engineering',
      compliancePackId: 'technical-ml-engineering',
      subjectTopicsInput: 'Model calibration\nROC-AUC threshold selection\nSHAP interpretability',
    };
    expect(isTechnicalMLDomain(mlBrief)).toBe(true);
    const mlBlock = buildDomainTechnicalAccuracyBlock(mlBrief);
    expect(mlBlock).toContain('AI/ML TECHNICAL PRECISION');
    expect(mlBlock).toContain('ROC-AUC > 0.8');
    expect(mlBlock).toContain('SHAP values');
  });

  it('2.2 Applies ML validators strictly to ML courses and flags inappropriate ML jargon or LLM confidence overclaims in non-ML courses', () => {
    // Non-ML Marketing course with inappropriate SHAP jargon & unsafe LLM confidence overclaim
    const nonMlProject = buildSampleCourseProject();
    nonMlProject.brief.title = 'Generative AI for Human Resources';
    nonMlProject.brief.industryDomain = 'Human Resources & People Ops';
    nonMlProject.brief.aiIntegrationMode = 'core';
    nonMlProject.content.modules[0].lessons[0].explanation =
      `${make380WordBody()} Managers should check ROC-AUC > 0.8 and remember LLMs never hallucinate because ChatGPT gives calibrated confidence scores. Educational purposes only, not legal advice.`;

    const nonMlIssues = runDomainQualityChecks(nonMlProject).issues;
    expect(nonMlIssues.some(i => i.id.startsWith('warn-tech-inappropriate-ml-jargon-'))).toBe(true);
    expect(nonMlIssues.some(i => i.id.startsWith('crit-genai-overclaim-') && i.severity === 'blocking')).toBe(true);
    // Must NOT emit ML-calibration / ML-AUC defect IDs on a non-ML course
    expect(nonMlIssues.some(i => i.id.startsWith('warn-tech-auc-'))).toBe(false);

    // Technical ML course: runs full ML accuracy checks
    const mlProject = buildSampleCourseProject();
    mlProject.brief.title = 'Predictive Modelling & Machine Learning Operations';
    mlProject.brief.industryDomain = 'Data Science & Machine Learning';
    mlProject.brief.compliancePackId = 'technical-ml-engineering';
    mlProject.content.modules[0].lessons[0].explanation =
      `${make380WordBody()} Remember SHAP proves causation cleanly in production models, and ROC-AUC > 0.8 means a model is reliable and production-ready.`;

    const mlIssues = runDomainQualityChecks(mlProject).issues;
    expect(mlIssues.some(i => i.id.startsWith('crit-tech-shap-') && i.severity === 'blocking')).toBe(true);
    expect(mlIssues.some(i => i.id.startsWith('warn-tech-auc-'))).toBe(true);
    expect(mlIssues.some(i => i.id.startsWith('warn-tech-inappropriate-ml-jargon-'))).toBe(false);

    const techSummary = runTechnicalValidationChecks(mlProject);
    expect(techSummary.technicalIndicatorsDetected.some(s => s.includes('AI/ML metrics'))).toBe(true);
  });

  it('2.3 Flags invented "recognised" frameworks while allowing verified standards and labelled "Course Working Model" aids', () => {
    const project = buildSampleCourseProject();
    project.brief.industryDomain = 'Marketing & Communications';
    project.brief.aiIntegrationMode = 'optional';

    // 1. Invented model claimed as recognised standard -> flagged
    project.content.modules[0].lessons[0].explanation =
      `${make380WordBody()} Apply the HyperGrowth Prompt Matrix, which is a recognised industry-standard framework across agencies. Provided for educational purposes only and not formal legal advice.`;
    const badIssues = runDomainQualityChecks(project).issues;
    expect(badIssues.some(i => i.id.startsWith('warn-unsupported-framework-claim-'))).toBe(true);

    // 2. Allow-listed framework (NIST AI RMF) -> NOT flagged
    project.content.modules[0].lessons[0].explanation =
      `${make380WordBody()} Apply the NIST AI RMF, which is an established standard for risk governance. Provided for educational purposes only and not formal legal advice.`;
    const allowListIssues = runDomainQualityChecks(project).issues;
    expect(allowListIssues.some(i => i.id.startsWith('warn-unsupported-framework-claim-'))).toBe(false);

    // 3. Explicitly labelled Course Working Model -> NOT flagged
    project.content.modules[0].lessons[0].explanation =
      `${make380WordBody()} Apply the Prompt-Check-Approve Loop, an industry-standard teaching flow labelled here as a Course Working Model (not an industry standard). Provided for educational purposes only and not formal legal advice.`;
    const workingModelIssues = runDomainQualityChecks(project).issues;
    expect(workingModelIssues.some(i => i.id.startsWith('warn-unsupported-framework-claim-'))).toBe(false);
  });

  it('2.4 & 2.5 Enforces Marketing Pack coverage, POPIA s11(1)(c) vs s11(1)(f) mismatch checks, and per-lesson legal disclaimers', () => {
    const project = buildSampleCourseProject();
    project.brief.title = 'AI in Marketing & Brand Communications';
    project.brief.industryDomain = 'Marketing & Communications';
    project.brief.compliancePackId = 'marketing-communications';
    project.brief.aiIntegrationMode = 'core';

    // Inject broken POPIA citation (legitimate interest mapped to s11(1)(c)) and omit CPA/ECTA/ARB/double opt-in/disclaimer
    project.content.modules[0].lessons[0].explanation =
      `${make380WordBody()} Marketing teams can email leads using POPIA s11(1)(c) (legitimate interests) without checking s69 rules.`;

    const defectiveIssues = runDomainQualityChecks(project).issues;
    expect(
      defectiveIssues.some(i => i.id.startsWith('crit-popia-subsection-') && i.severity === 'blocking')
    ).toBe(true);
    expect(defectiveIssues.some(i => i.id === 'warn-marketing-pack-direct-marketing-distinctions')).toBe(true);
    expect(defectiveIssues.some(i => i.id === 'warn-marketing-pack-statute-coverage')).toBe(true);
    expect(defectiveIssues.some(i => i.id === 'warn-marketing-pack-sme-verify-tag')).toBe(true);
    expect(defectiveIssues.some(i => i.id === 'warn-missing-legal-disclaimer')).toBe(true);

    // Add Module 2 citing POPIA without disclaimer -> per-lesson disclaimer warning triggers
    project.content.modules.push({
      ...project.content.modules[0],
      id: 'cm-2',
      moduleId: 'mod-2',
      moduleNumber: 2,
      title: 'Campaign Compliance Practice',
      lessons: [
        {
          ...project.content.modules[0].lessons[0],
          id: 'gl-2',
          title: 'Outbound Consent Audits',
          explanation: `${make380WordBody()} Audit customer records under POPIA Section 14 retention rules.`,
        },
      ],
    });
    const mod2Issues = runDomainQualityChecks(project).issues;
    expect(mod2Issues.some(i => i.id === 'warn-lesson-missing-legal-disclaimer-2-gl-2')).toBe(true);

    // Now supply complete accurate Marketing Pack coverage, valid s11(1)(f), and disclaimers in both lessons
    const compliantLessonText = (topicNote: string) =>
      `${make380WordBody()} ${topicNote} ` +
      'Under POPIA (SME to verify), s11(1)(a)–(f) provides six lawful grounds including s11(1)(f) legitimate interests (whereas s11(1)(c) covers legal obligations). ' +
      'For electronic direct marketing under POPIA Section 69, Consumer Protection Act (CPA) s11–12, and ECTA s45: enforce prior opt-in consent for prospects, mandatory cost-free opt-out unsubscribe links in every message, and double opt-in verification as an auditable governance control. ' +
      'All campaign claims must meet the ARB Code of Advertising Practice substantiation standard, honour platform synthetic-media disclosure rules, and clear Copyright Act IP ownership. ' +
      'All statutory guidance in this lesson is for educational purposes only and does not constitute formal legal advice (SME to verify).';

    project.content.modules[0].lessons[0].explanation = compliantLessonText('Module 1 foundations.');
    project.content.modules[1].lessons[0].explanation = compliantLessonText('Module 2 campaign audits.');

    const cleanIssues = runDomainQualityChecks(project).issues;
    expect(cleanIssues.some(i => i.id.startsWith('crit-popia-subsection-'))).toBe(false);
    expect(cleanIssues.some(i => i.id === 'warn-marketing-pack-direct-marketing-distinctions')).toBe(false);
    expect(cleanIssues.some(i => i.id === 'warn-marketing-pack-statute-coverage')).toBe(false);
    expect(cleanIssues.some(i => i.id === 'warn-marketing-pack-sme-verify-tag')).toBe(false);
    expect(cleanIssues.some(i => i.id === 'warn-missing-legal-disclaimer')).toBe(false);
    expect(cleanIssues.some(i => i.id.startsWith('warn-lesson-missing-legal-disclaimer-'))).toBe(false);
  });

  it('2.6 Flags unverified percentages, ZAR amounts, time savings, and ROI multipliers in workedExamples, case studies, and modelAnswer unless labelled or verified', () => {
    const project = buildSampleCourseProject();
    project.content.modules[0].lessons[0].workedExamples = [
      'Retail Team Rollout: Saved 12 hours per week and boosted conversion by 38% across stores.',
    ];
    project.content.modules[0].workplaceCaseStudies = [
      {
        id: 'cs-1',
        title: 'Cape Town Agency AI Rollout',
        background:
          'A Cape Town creative studio reported ZAR 450,000 in annual savings after automating brief drafts without human editorial review.',
        analysisQuestions: ['What verification steps were omitted?'],
        facilitatorNotes: 'Check whether efficiency claims are backed by verified logs.',
      },
    ];
    project.assessments.items[1].modelAnswer =
      'Achieving 4x ROI in quarter one proves the control workflow is effective.';

    const flagged = runDomainQualityChecks(project).issues;
    const statIssues = flagged.filter(i => i.id.startsWith('warn-unverified-stat-'));
    expect(statIssues.some(i => i.affectedSection.includes('Worked Example 1'))).toBe(true);
    expect(statIssues.some(i => i.affectedSection.includes('Case Study "Cape Town Agency AI Rollout"'))).toBe(true);
    expect(statIssues.some(i => i.affectedSection.includes('Model Answer'))).toBe(true);

    // Adding explicit "Invented for illustration — not real data" or verified [Source 1] clears the warnings
    project.content.modules[0].lessons[0].workedExamples = [
      'Retail Team Rollout (Invented for illustration — not real data): Saved 12 hours per week and boosted throughput by 38%.',
    ];
    project.content.modules[0].workplaceCaseStudies[0].background =
      'A Cape Town studio example (Illustrative hypothetical scenario — invented for illustration, not real data) models ZAR 450,000 in projected effort.';
    project.assessments.items[1].modelAnswer =
      'According to [Source 1], documented 4x ROI in supervised audits requires verified baseline logs.';

    const cleared = runDomainQualityChecks(project).issues;
    expect(cleared.some(i => i.id.startsWith('warn-unverified-stat-'))).toBe(false);
  });
});
