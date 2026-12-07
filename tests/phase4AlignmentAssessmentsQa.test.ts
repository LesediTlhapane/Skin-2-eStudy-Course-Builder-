import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeFullAlignmentReport,
  detectOutcomeGrammarIssues,
  sanitizeOutcomeStatement,
} from '../src/utils/alignmentHelpers.js';
import {
  normalizeLearningOutcomesPlan,
  validateAssessmentStrategyContract,
} from '../src/utils/aiOutputValidation.js';
import { runStructuralAndConsistencyAudit } from '../src/utils/courseValidation.js';
import {
  computeDurationValidation,
  detectAccreditationContradictions,
  detectCrossLessonDuplicates,
  runDomainQualityChecks,
} from '../src/utils/validationChecks.js';
import {
  buildDeliverableDocxDocument,
  buildDeliverableHtmlDocument,
  hasUnverifiedSourcesForExport,
} from '../src/utils/exportDeliverables.js';
import { buildScorm12ZipEntries } from '../src/utils/scormExport.js';
import { DEFAULT_QA_WEIGHTS } from '../src/data/templates.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import { designAssessmentsWithAI } from '../src/server/ai/stageTasks.js';
import { evaluateCourseQAWithAI } from '../src/server/ai/qaEngineServer.js';
import { buildSampleCourseProject } from './helpers/testFixtures.js';

function make400WordProse(seed: string): string {
  const sentences = [
    `${seed} requires disciplined verification workflows before any external publication or campaign launch.`,
    `Practitioners evaluate prompt parameters, inspect output claims against primary source documents, and log every editorial correction clearly.`,
    `Regulatory compliance under POPIA Section 69 requires verifiable opt-in consent and an immediate unsubscribe mechanism on every direct electronic message.`,
    `Copywriters check brand voice consistency, factual accuracy, pricing clarity, and fair advertising standards prior to stakeholder sign-off.`,
    `Human reviewers document escalation triggers whenever automated drafts cite unverified statistics or third-party intellectual property.`,
    `Teams store audit trails in approved enterprise folders rather than unvetted public consumer tools with unclear retention terms.`,
    `Across South African marketing departments, accountable governance protects customer trust, campaign effectiveness, and statutory defensibility simultaneously.`,
    `Every practical review cycle concludes with a clear checklist confirming plain-language readability, inclusive representation, and verified source attribution.`,
  ];
  const repeated: string[] = [];
  for (let i = 0; i < 4; i++) {
    repeated.push(sentences.join(' '));
  }
  return repeated.join('\n\n');
}

describe('Phase 4 — Outcomes, Alignment, Assessment Strategy Contract, QA Ceiling & Export Watermarks', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sanitizes inverted acronym casing, detects outcome grammar defects, and drops Not Applicable outcomes/modules', () => {
    expect(
      sanitizeOutcomeStatement('evaluate aI tools under pOPIA for sMEs')
    ).toBe('Evaluate AI tools under POPIA for SMEs');

    expect(
      detectOutcomeGrammarIssues({
        statement: 'Audit aI workflows for',
        actionVerb: 'Audit',
        workplacePerformance: '',
      })
    ).toBeDefined();

    expect(
      detectOutcomeGrammarIssues({
        statement: 'Not Applicable for this module',
        actionVerb: 'Not',
        workplacePerformance: '',
      })
    ).toContain('Not Applicable');

    expect(
      detectOutcomeGrammarIssues({
        statement: 'Audit AI-generated campaign copy against POPIA opt-in consent rules prior to launch.',
        actionVerb: 'Audit',
        workplacePerformance: 'Produces signed compliance audit checklist.',
      })
    ).toBeUndefined();

    const project = buildSampleCourseProject();
    project.curriculum.modules.push({
      id: 'mod-na',
      order: 2,
      title: 'Not Applicable',
      purpose: 'Not Applicable',
      objectives: [],
      competencies: [],
      topics: [],
      lessons: [],
    });

    const normalized = normalizeLearningOutcomesPlan(
      {
        courseOutcomes: [
          {
            id: 'co-1',
            scope: 'course',
            code: 'CLO-1',
            actionVerb: 'evaluate',
            bloomLevel: 'Evaluate',
            statement: 'evaluate aI marketing drafts against pOPIA rules.',
            workplacePerformance: 'Compliance checklist',
            nqfAlignmentNote: '',
          },
          {
            id: 'co-na',
            scope: 'course',
            code: 'CLO-2',
            actionVerb: 'Apply',
            bloomLevel: 'Apply',
            statement: 'Not Applicable',
            workplacePerformance: '',
            nqfAlignmentNote: '',
          },
        ],
        moduleOutcomes: [
          {
            id: 'mo-1',
            scope: 'module',
            moduleId: 'mod-1',
            code: 'MLO-1.1',
            actionVerb: 'Design',
            bloomLevel: 'Create',
            statement: 'Design verified prompts using approved brand briefs.',
            workplacePerformance: 'Prompt library',
            nqfAlignmentNote: '',
          },
          {
            id: 'mo-na',
            scope: 'module',
            moduleId: 'mod-na',
            code: 'MLO-2.1',
            actionVerb: 'Apply',
            bloomLevel: 'Apply',
            statement: 'Demonstrate campaign tasks',
            workplacePerformance: '',
            nqfAlignmentNote: '',
          },
        ],
      },
      project.curriculum
    );

    expect(normalized.courseOutcomes).toHaveLength(1);
    expect(normalized.courseOutcomes[0].statement).toBe(
      'Evaluate AI marketing drafts against POPIA rules.'
    );
    expect(normalized.courseOutcomes[0].actionVerb).toBe('Evaluate');
    expect(normalized.moduleOutcomes).toHaveLength(1);
    expect(normalized.moduleOutcomes[0].moduleId).toBe('mod-1');
  });

  it('refuses fake 100% alignment on Not Applicable modules, needsAuthoring stubs, unmapped lessons, unverified imports, and boilerplate outcomes', () => {
    const stubProject = buildSampleCourseProject();
    stubProject.curriculum.modules[0].lessons[0].outcomeIds = [];
    stubProject.content.modules[0].lessons[0].outcomeIds = [];
    stubProject.content.modules[0].lessons[0].needsAuthoring = true;
    stubProject.curriculum.coverageChecks = [
      {
        id: 'cov-imp',
        originalTopic: 'Direct Marketing Consent',
        status: 'mapped',
        mappedLocation: 'MAPPED – imported directly',
        notes: 'Imported directly from uploaded Word template',
      },
    ];
    const stubReport = computeFullAlignmentReport(stubProject);
    expect(stubReport.scorePercent).toBeLessThan(100);
    expect(
      stubReport.flags.some(f => f.category === 'unverified_import_mapping' && f.severity === 'critical')
    ).toBe(true);
    expect(stubReport.flags.some(f => f.category === 'untaught_outcome')).toBe(true);

    const boilerplateProject = buildSampleCourseProject();
    boilerplateProject.curriculum.modules[0].lessons = [1, 2, 3, 4].map(i => ({
      id: `les-bp-${i}`,
      title: `Boilerplate Lesson ${i}`,
      durationMinutes: 20,
      purpose: 'Purpose',
      keyTerms: [],
      outcomeIds: ['clo-1', 'mlo-1'],
    }));
    boilerplateProject.content.modules[0].lessons = [1, 2, 3, 4].map(i => ({
      id: `gen-les-bp-${i}`,
      lessonPlanId: `les-bp-${i}`,
      title: `Boilerplate Lesson ${i}`,
      durationMinutes: 20,
      outcomeIds: ['clo-1', 'mlo-1'],
      explanation: make400WordProse(`Boilerplate lesson ${i}`),
      workedExamples: ['Example walkthrough'],
      practicalApplication: 'Apply checklist to workflow',
      guidedActivity: 'Complete worksheet',
      keyTerminology: [{ term: 'POPIA', definition: 'Protection of Personal Information Act.' }],
      sourceClaims: [],
      editStatus: 'approved' as const,
    }));
    const bpReport = computeFullAlignmentReport(boilerplateProject);
    expect(bpReport.flags.some(f => f.category === 'boilerplate_mapping')).toBe(true);
    expect(bpReport.scorePercent).toBeLessThan(100);
  });

  it('validates the Assessment Strategy Contract and enforces contract repair on multi-module AI assessment design', async () => {
    const project = buildSampleCourseProject();
    project.brief.aiIntegrationMode = 'core';
    project.curriculum.modules.push({
      id: 'mod-2',
      order: 2,
      title: 'Direct Marketing Compliance',
      purpose: 'Apply POPIA direct marketing rules',
      objectives: ['Audit opt-in consent'],
      competencies: ['POPIA Governance'],
      topics: [{ id: 'top-2', title: 'Direct Marketing Rules', subtopics: [] }],
      lessons: [
        { id: 'les-2', title: 'Consent Audits', durationMinutes: 30, purpose: 'Consent checks', keyTerms: [] },
      ],
    });

    const failedContract = validateAssessmentStrategyContract(project.assessments, project.brief);
    expect(failedContract.passed).toBe(false);
    expect(failedContract.violations.some(i => i.includes('>= 10 scenario-based MCQs'))).toBe(true);
    expect(failedContract.violations.some(i => i.includes('Capstone Synthesis'))).toBe(true);

    const validMcqs = Array.from({ length: 10 }, (_, idx) => ({
      id: `mcq-${idx + 1}`,
      moduleId: idx < 5 ? 'mod-1' : 'mod-2',
      title: `Scenario Knowledge Check ${idx + 1}`,
      type: 'mcq' as const,
      assessmentDomain: 'knowledge' as const,
      classification: idx < 2 ? ('formative' as const) : ('summative' as const),
      outcomeIds: ['clo-1', 'mlo-1'],
      weightingPercent: 4,
      durationMinutes: 5,
      objective: 'Verify scenario application',
      instructions: 'Select the best action.',
      promptOrQuestion: `A marketing team plans campaign ${idx + 1} with client data. What is the compliant next step?`,
      options: ['Obtain verified opt-in consent', 'Ignore POPIA', 'Buy cold list', 'Disable unsubscribe'],
      correctIndices: [0],
      modelAnswer: 'Obtain verified opt-in consent.',
      explanation: 'POPIA s69 mandates opt-in consent for direct electronic marketing.',
      feedbackCorrect: 'Correct.',
      feedbackIncorrect: 'Review s69 opt-in rules.',
      markingGuide: '1 mark for option A.',
      rubric: [],
    }));

    const fourCriterionRubric = [
      { criterion: 'Prompt Clarity', weightPercent: 25, competentStandard: 'Scoped', notYetCompetentIndicator: 'Vague' },
      { criterion: 'Accuracy Audit', weightPercent: 25, competentStandard: 'Verified', notYetCompetentIndicator: 'Unchecked' },
      { criterion: 'Compliance Check', weightPercent: 25, competentStandard: 'POPIA verified', notYetCompetentIndicator: 'Missing' },
      { criterion: 'Human Edit Log', weightPercent: 25, competentStandard: 'Clear edits', notYetCompetentIndicator: 'No edits' },
    ];

    const validPractical1 = {
      id: 'prac-1',
      moduleId: 'mod-1',
      title: 'AI Campaign Draft Audit Practical',
      type: 'practical_task' as const,
      assessmentDomain: 'practical' as const,
      classification: 'summative' as const,
      outcomeIds: ['clo-1', 'mlo-1'],
      weightingPercent: 30,
      durationMinutes: 30,
      objective: 'Audit AI marketing output',
      instructions: 'Submit (1) your parameterised prompt, (2) raw AI output, and (3) human edits and verification log.',
      promptOrQuestion: 'Draft a customer newsletter using your parameterised prompt, attach raw AI output, and log human edits.',
      modelAnswer: 'Submitted prompt, raw AI output, and verified human edits.',
      explanation: 'Verifies practitioner control over LLM hallucinations.',
      feedbackCorrect: 'Strong audit.',
      feedbackIncorrect: 'Missing verification edits.',
      markingGuide: 'Grade across 4 criteria.',
      rubric: fourCriterionRubric,
    };

    const validCapstone = {
      id: 'prac-capstone',
      moduleId: 'mod-2',
      title: 'Cross-Module Capstone Synthesis Audit',
      type: 'case_study' as const,
      assessmentDomain: 'practical' as const,
      classification: 'summative' as const,
      outcomeIds: ['clo-1', 'mlo-1'],
      weightingPercent: 30,
      durationMinutes: 45,
      objective: 'Synthesize governance & marketing workflows',
      instructions: 'Submit your parameterised prompt, raw AI output, and human edits / verification log for the multi-channel campaign capstone.',
      promptOrQuestion: 'Complete the integrated capstone synthesis reviewing campaign compliance.',
      modelAnswer: 'Full capstone governance dossier.',
      explanation: 'Assesses cross-module integration.',
      feedbackCorrect: 'Comprehensive.',
      feedbackIncorrect: 'Incomplete integration.',
      markingGuide: 'Grade across 4 criteria.',
      rubric: fourCriterionRubric,
    };

    const validPlan = {
      strategySummary: '40% knowledge / 60% practical; pass mark 70%.',
      passRequirementPercent: 70,
      knowledgeWeightPercent: 40,
      practicalWeightPercent: 60,
      thresholdsConfirmed: false,
      items: [...validMcqs, validPractical1, validCapstone],
    };

    expect(validateAssessmentStrategyContract(validPlan, project.brief)).toMatchObject({
      passed: true,
      scenarioMcqCount: 10,
      practicalTaskCount: 2,
      hasCapstoneSynthesis: true,
    });

    let calls = 0;
    vi.spyOn(aiRouter, 'execute').mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        return {
          text: JSON.stringify({
            strategySummary: '50% knowledge / 50% practical; pass mark 70%.',
            passRequirementPercent: 70,
            knowledgeWeightPercent: 50,
            practicalWeightPercent: 50,
            items: project.assessments.items,
          }),
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
        } as any;
      }
      return {
        text: JSON.stringify(validPlan),
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
      } as any;
    });

    const repaired = await designAssessmentsWithAI({
      brief: project.brief,
      curriculum: project.curriculum,
      outcomes: project.outcomes,
      enforceStrategyContract: true,
    });
    expect(calls).toBe(2);
    expect(repaired.items.length).toBe(12);
    expect(validateAssessmentStrategyContract(repaired, project.brief).passed).toBe(true);
  });

  it('enforces ±15% duration boundary, accreditation contradictions, cross-lesson duplicates, and inline statutory citations', () => {
    const project = buildSampleCourseProject();
    expect(computeDurationValidation(project).status).toBe('aligned');

    // 35m lesson + 60m assessment = 95m vs 120m declared -> ~20.8% variance (>15%, <=25%) -> warning
    project.curriculum.modules[0].lessons[0].durationMinutes = 35;
    project.content.modules[0].lessons[0].durationMinutes = 35;
    const divWarn = computeDurationValidation(project);
    expect(divWarn.status).toBe('warning');
    expect(Math.abs(divWarn.variancePercent || 0)).toBeGreaterThan(15);

    // 25m lesson + 60m assessment = 85m vs 120m declared -> ~29.2% variance (>25%) -> fail
    project.curriculum.modules[0].lessons[0].durationMinutes = 25;
    project.content.modules[0].lessons[0].durationMinutes = 25;
    const divFail = computeDurationValidation(project);
    expect(divFail.status).toBe('fail');
    expect(Math.abs(divFail.variancePercent || 0)).toBeGreaterThan(25);

    // Accreditation contradiction: non-accredited brief vs accredited claim + mismatched NQF level
    project.brief.saCompliance = {
      ...project.brief.saCompliance!,
      enabled: true,
      nqfLevel: '5',
      saqaRelevant: false,
      qctoRelevant: false,
      setaName: '',
      popiaRelevant: true,
      industryLegislation: 'POPIA Act 4 of 2013',
    };
    project.content.modules[0].lessons[0].explanation =
      make400WordProse('Direct marketing compliance under POPIA') +
      '\n\nThis programme is formally SAQA accredited at NQF Level 7 for senior executives.';
    const contradictions = detectAccreditationContradictions(project);
    expect(contradictions.some(c => c.id.startsWith('blk-accreditation-contradiction-'))).toBe(true);
    expect(contradictions.some(c => c.id.startsWith('blk-nqf-level-contradiction'))).toBe(true);

    // Cross-lesson duplicate detection (>60% section overlap)
    const duplicatedBody = `### Direct Marketing Controls\n\n${make400WordProse('Shared promotional email governance')}`;
    project.content.modules[0].lessons = [
      {
        ...project.content.modules[0].lessons[0],
        id: 'les-dup-1',
        title: 'Email Compliance Part 1',
        explanation: duplicatedBody,
      },
      {
        ...project.content.modules[0].lessons[0],
        id: 'les-dup-2',
        lessonPlanId: 'les-2',
        title: 'Email Compliance Part 2',
        explanation: duplicatedBody,
      },
    ];
    const crossDups = detectCrossLessonDuplicates(project);
    expect(crossDups.some(d => d.id.startsWith('warn-cross-lesson-section-dup-'))).toBe(true);

    // Inline statutory citation check (cites POPIA without Act/Section or [Source N])
    const uncitedProject = buildSampleCourseProject();
    uncitedProject.content.modules[0].lessons[0] = {
      ...uncitedProject.content.modules[0].lessons[0],
      explanation:
        'Teams using AI in South Africa must respect POPIA and PEPUDA principles when sending marketing campaigns.',
      workedExamples: [],
      practicalApplication: 'Review campaign copy for consumer transparency.',
      guidedActivity: 'Audit marketing email draft.',
    };
    const domAudit = runDomainQualityChecks(uncitedProject);
    expect(
      domAudit.issues.some(i => i.id.startsWith('warn-lesson-inline-statute-citation-'))
    ).toBe(true);
  });

  it('caps QA weightedScore <= 50% and forces FAIL when critical deliverability defects exist', async () => {
    const defectiveProject = buildSampleCourseProject();
    defectiveProject.content.modules[0].lessons[0].explanation = 'Too short lesson body under 350 words.';
    defectiveProject.content.modules[0].lessons[0].needsAuthoring = true;

    vi.spyOn(aiRouter, 'execute').mockResolvedValue({
      text: JSON.stringify({
        verdict: 'PASS',
        verdictExplanation: 'AI initially rated high.',
        executiveSummary: 'Looks solid.',
        dimensions: [
          { id: 'alignment', score: 95, findings: [], supportingEvidence: [], weaknesses: [], affectedSections: [], recommendedCorrections: [] },
          { id: 'compliance', score: 95, findings: [], supportingEvidence: [], weaknesses: [], affectedSections: [], recommendedCorrections: [] },
          { id: 'technical', score: 95, findings: [], supportingEvidence: [], weaknesses: [], affectedSections: [], recommendedCorrections: [] },
          { id: 'pedagogy', score: 95, findings: [], supportingEvidence: [], weaknesses: [], affectedSections: [], recommendedCorrections: [] },
          { id: 'engagement', score: 95, findings: [], supportingEvidence: [], weaknesses: [], affectedSections: [], recommendedCorrections: [] },
          { id: 'clarity', score: 95, findings: [], supportingEvidence: [], weaknesses: [], affectedSections: [], recommendedCorrections: [] },
          { id: 'readiness', score: 95, findings: [], supportingEvidence: [], weaknesses: [], affectedSections: [], recommendedCorrections: [] },
        ],
        aiAdditionalCriticalFailures: [],
        reviewerChecklist: [],
      }),
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
    } as any);

    const qaReport = await evaluateCourseQAWithAI({
      project: defectiveProject,
      weights: DEFAULT_QA_WEIGHTS,
    });
    expect(qaReport.weightedScore).toBeLessThanOrEqual(50);
    expect(qaReport.verdict).toBe('FAIL');
    expect(qaReport.verdictExplanation).toContain('capped at 50%');

    const audit = runStructuralAndConsistencyAudit(defectiveProject);
    expect(audit.blockingErrors.some(e => e.id.startsWith('blk-short-lesson-') && Boolean(e.lessonId))).toBe(true);
  });

  it('watermarks DOCX, HTML, and SCORM exports when sources are unverified/empty and omits watermark when all VERIFIED', () => {
    const project = buildSampleCourseProject();
    // Fixture source starts as VERIFIED -> watermark must be omitted
    expect(hasUnverifiedSourcesForExport(project)).toBe(false);

    const htmlClean = buildDeliverableHtmlDocument(project, 'learner_manual');
    expect(htmlClean).not.toContain('UNVERIFIED SOURCES — SME VALIDATION REQUIRED');

    const docxClean = buildDeliverableDocxDocument(project, 'learner_manual');
    expect(JSON.stringify(docxClean)).not.toContain('UNVERIFIED SOURCES — SME VALIDATION REQUIRED');

    const scormClean = buildScorm12ZipEntries(project);
    const overviewClean = scormClean.find(e => e.name === 'index.html');
    expect(String(overviewClean?.content || '')).not.toContain('UNVERIFIED SOURCES — SME VALIDATION REQUIRED');

    // Mark source NEEDS REVIEW -> watermark must appear across HTML, DOCX, and SCORM
    project.sources[0].verificationStatus = 'NEEDS REVIEW';
    expect(hasUnverifiedSourcesForExport(project)).toBe(true);

    const htmlWithWarning = buildDeliverableHtmlDocument(project, 'learner_manual');
    expect(htmlWithWarning).toContain('UNVERIFIED SOURCES — SME VALIDATION REQUIRED');

    const docxWithWarning = buildDeliverableDocxDocument(project, 'learner_manual');
    expect(JSON.stringify(docxWithWarning)).toContain('UNVERIFIED SOURCES — SME VALIDATION REQUIRED');

    const scormWithWarning = buildScorm12ZipEntries(project);
    const overviewSco = scormWithWarning.find(e => e.name === 'index.html');
    expect(String(overviewSco?.content || '')).toContain('UNVERIFIED SOURCES — SME VALIDATION REQUIRED');

    // Empty sources -> watermark must also appear
    project.sources = [];
    expect(hasUnverifiedSourcesForExport(project)).toBe(true);
    expect(buildDeliverableHtmlDocument(project, 'learner_manual')).toContain(
      'UNVERIFIED SOURCES — SME VALIDATION REQUIRED'
    );
  });
});
