import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_QA_WEIGHTS, SYSTEM_TEMPLATES } from '../src/data/templates.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import { evaluateCourseQAWithAI } from '../src/server/ai/qaEngineServer.js';
import {
  expandTemplateStubsWithAI,
  findBannedPlaceholderStrings,
  generateSingleLessonWithAI,
} from '../src/server/ai/stageTasks.js';
import { parseFilledTemplateTextDeterministically } from '../src/server/ai/templateRoundTrip.js';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { normalizeCurriculumProposal } from '../src/utils/aiOutputValidation.js';
import {
  runPreExportCompletenessCheck,
  runStructuralAndConsistencyAudit,
} from '../src/utils/courseValidation.js';
import {
  buildCourseProjectFromParsedTemplate,
  buildTemplateTopicCoverageChecks,
} from '../src/utils/templateDocx.js';
import { detectPlaceholderOrDuplicateContent } from '../src/utils/validationChecks.js';
import {
  buildSampleCourseProject,
  COMPANY_A_ID,
  createInMemoryTenantEnv,
} from './helpers/testFixtures.js';

function createTestApp() {
  const env = createInMemoryTenantEnv();
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use(
    '/api',
    createApiRouter({
      rateLimitMaxPerMin: 100,
      rateLimitStore: new MemoryRateLimitStore(),
      tenantDeps: {
        authVerifier: env.authVerifier,
        service: env.service,
        isConfiguredFn: () => true,
      },
    })
  );
  return { app, env };
}

describe('Phase 1 — Stop Placeholder Text & "Not Applicable" Modules Reaching Learners', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1.1 & 1.3: Word v9.0 import removes synthetic fallbacks, skips "Not Applicable" modules, keeps spec text as INPUT context, and queues stubs for AI expansion', () => {
    const rawDocxText = `
MASTER COURSE GENERATION PROMPT
3.1 Course Details
Course Name | The Use of AI in Marketing
Course Code / ID | MKT-AI-101
Industry / Domain | Marketing & Communications
Target Role Group | Marketing Coordinators, Brand Managers
AI Integration Level | Core
Language(s) | English (South Africa)
Estimated Duration | 6 hours

2.3 AI & Technology Sources (NEW)
Industry case studies or use cases:
- Retail Campaign Segmentation Review — Customer consent & POPIA s69 check

3.9 Module Overview Table (Minimum 3 Modules)
1 | AI Foundations in Marketing | Build practical prompt engineering and verification workflows | Prompt auditing, Disclosure
2 | Responsible Customer Campaigns | Apply POPIA s69, ARB rules, and IP governance | POPIA direct marketing, Attribution
3 | Not Applicable | Not Applicable | Not Applicable

4. MODULE STRUCTURE
MODULE 1: AI FOUNDATIONS IN MARKETING
4.1.1 Core Content Requirements
Core concepts and terminology:
Prompt Drift
AI Hallucination
4.1.2 AI Literacy Foundation (NEW)
How AI is used in this specific domain:
Drafting campaign variants, clustering survey verbatims, and checking tone against brand guides.

MODULE 2: RESPONSIBLE CUSTOMER CAMPAIGNS
4.2.1 Tools, Techniques & Procedures
Tools and techniques relevant to this role:
Enterprise LLM Assistant, Consent Register Audit Sheet, ARB Checklist
Step-by-step workplace procedures:
Verify opt-in consent before bulk email sends, strip personal IDs from prompts, and label synthetic hero visuals.
4.2.2 Workplace Scenarios (Minimum 3–5 Required)
Campaign Opt-Out Complaint Escalation

MODULE 3: NOT APPLICABLE
Not Applicable
`;

    const parsed = parseFilledTemplateTextDeterministically(rawDocxText, SYSTEM_TEMPLATES[0]);
    const serialized = JSON.stringify(parsed);

    // Zero synthetic fallback phrases may ever appear
    expect(serialized).not.toContain('Evaluate technical and operational trade-offs in');
    expect(serialized).not.toContain('What corrective engineering or governance action');
    expect(serialized).not.toContain('Debrief grounded in uploaded template');
    expect(serialized).not.toContain('human engineering judgment');
    expect(serialized).not.toContain('Imported from Section 2.3 Industry Case Studies');
    expect(serialized).not.toContain('Domain term introduced in');
    expect(serialized).not.toContain('Imported directly from uploaded Word template');

    // Module 3 "Not Applicable" skipped completely across curriculum and content
    expect(parsed.suggestedModules).toHaveLength(2);
    expect(parsed.suggestedModules.some(m => /not applicable/i.test(m.title))).toBe(false);
    expect(parsed.content?.modules).toHaveLength(2);
    expect(parsed.content?.modules?.some(m => /not applicable/i.test(m.title))).toBe(false);

    // Module 2 spec text (Tools, Techniques & Procedures) stored as sourceSpecContext INPUT, NOT pasted as lesson body or repeated in workedExamples/practical/guided
    const mod2Lesson = parsed.content?.modules?.[1]?.lessons?.[0];
    expect(mod2Lesson).toBeTruthy();
    expect(mod2Lesson?.sourceSpecContext).toContain('Consent Register Audit Sheet');
    expect(mod2Lesson?.explanation || '').not.toContain('Verify opt-in consent before bulk email sends');
    expect(mod2Lesson?.workedExamples).toEqual([]);
    expect(mod2Lesson?.practicalApplication).toBe('');
    expect(mod2Lesson?.guidedActivity).toBe('');
    expect(mod2Lesson?.needsAuthoring).toBe(true);

    // Stubs for title-only scenarios, case studies, glossary terms & partial lessons are queued
    expect(parsed.expansionQueue?.some(q => q.targetType === 'lesson')).toBe(true);
    expect(parsed.expansionQueue?.some(q => q.targetType === 'scenario' && q.title.includes('Campaign Opt-Out'))).toBe(true);
    expect(parsed.expansionQueue?.some(q => q.targetType === 'case_study' && q.title.includes('Retail Campaign Segmentation'))).toBe(true);
    expect(parsed.expansionQueue?.some(q => q.targetType === 'key_term' && q.title === 'Prompt Drift')).toBe(true);

    // Coverage checks build real module/lesson mappings without generic fallback strings
    const coverageChecks = buildTemplateTopicCoverageChecks(parsed.suggestedModules || []);
    expect(coverageChecks.length).toBeGreaterThan(0);
    expect(coverageChecks.every(c => !/Imported directly from uploaded Word template/i.test(c.notes))).toBe(true);
    expect(coverageChecks[0].mappedLocation).toMatch(/Module \d+: .+ -> Lesson \d+: .+/);
    expect(coverageChecks[0].notes).toMatch(/Mapped to Module \d+ Lesson \d+/);

    // Full CourseProject assembly propagates expansionQueue and excludes Not Applicable modules
    const outcome = buildCourseProjectFromParsedTemplate({
      data: parsed,
      matchedTemplate: SYSTEM_TEMPLATES[0],
      fileName: 'Marketing-AI-v9.docx',
    });
    expect(outcome.expansionQueue?.length).toBeGreaterThan(0);
    expect(outcome.project.curriculum.modules).toHaveLength(2);
    expect(outcome.project.content.modules).toHaveLength(2);
    expect(outcome.project.outcomes.moduleOutcomes.every(mo => !/not applicable/i.test(mo.statement))).toBe(true);
    expect(outcome.project.assessments.items.every(it => !/not applicable/i.test(it.title))).toBe(true);
  });

  it('1.3b: normalizeCurriculumProposal skips Not Applicable modules from AI output', () => {
    const project = buildSampleCourseProject();
    const proposal = normalizeCurriculumProposal(
      {
        rationale: 'Curriculum sequencing rationale.',
        modules: [
          {
            id: 'mod-a',
            order: 1,
            title: 'AI Campaign Foundations',
            purpose: 'Teach practical campaign prompt workflows.',
            competencies: ['Prompt auditing'],
            lessons: [{ id: 'les-1', title: 'Prompt Design', durationMinutes: 45 }],
          },
          {
            id: 'mod-na',
            order: 2,
            title: 'Not Applicable',
            purpose: 'Not Applicable',
            competencies: ['N/A'],
            lessons: [{ id: 'les-na', title: 'Not Applicable', durationMinutes: 30 }],
          },
        ],
      },
      project.brief
    );

    expect(proposal.modules).toHaveLength(1);
    expect(proposal.modules[0].title).toBe('AI Campaign Foundations');
  });

  it('1.2: expandTemplateStubsWithAI and POST /api/v2/templates/expand-stubs expand lesson, scenario, case_study, and key_term stubs and clear needsAuthoring', async () => {
    const { app } = createTestApp();
    const project = buildSampleCourseProject();

    project.curriculum.modules[0].lessons[0].sourceSpecContext =
      'Step-by-step workplace procedures: Audit third-party ad audiences before activation.';
    project.content.modules[0].lessons[0] = {
      ...project.content.modules[0].lessons[0],
      explanation: '',
      workedExamples: [],
      practicalApplication: '',
      guidedActivity: '',
      needsAuthoring: true,
      needsAuthoringReason: 'Template provided spec only',
      sourceSpecContext:
        'Step-by-step workplace procedures: Audit third-party ad audiences before activation.',
      keyTerminology: [
        { term: 'Prompt Injection', definition: '', needsAuthoring: true },
      ],
    };
    project.content.modules[0].scenarios = [
      {
        id: 'sc-stub-1',
        title: 'Sponsored Post Undisclosed AI Image',
        contextType: 'Workplace',
        situation: '',
        challenge: '',
        decisionPrompt: '',
        modelDebrief: '',
        commonMistakes: [],
        keyTakeaway: '',
        needsAuthoring: true,
      },
    ];
    project.content.modules[0].workplaceCaseStudies = [
      {
        id: 'cs-stub-1',
        title: 'Cape Town Retailer Personalisation Complaint',
        background: '',
        analysisQuestions: [],
        facilitatorNotes: '',
        needsAuthoring: true,
      },
    ];

    const longBody = Array.from({ length: 420 }, (_, i) => `word${i}`).join(' ');

    const executeSpy = vi
      .spyOn(aiRouter, 'execute')
      // 1. lesson stub
      .mockResolvedValueOnce({
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        durationMs: 25,
        text: JSON.stringify({
          title: project.content.modules[0].lessons[0].title,
          explanation: longBody,
          keyTerminology: [
            {
              term: 'Lawful Basis',
              definition: 'A statutory justification under POPIA Section 11 permitting personal data processing.',
            },
          ],
          workedExamples: [
            'Retail Ad Audience Walkthrough: Inspect CRM export fields, remove unconsented WhatsApp numbers, and retain only opted-in promotional segments.',
          ],
          practicalApplication:
            'Run a campaign suppression audit across your active CRM mailing lists before Friday launch.',
          guidedActivity:
            'Compare two sample lead-capture forms and mark every field that exceeds campaign necessity.',
          sourceClaims: [],
        }),
      })
      // 2. scenario stub
      .mockResolvedValueOnce({
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        durationMs: 20,
        text: JSON.stringify({
          id: 'sc-stub-1',
          title: 'Sponsored Post Undisclosed AI Image',
          contextType: 'Workplace',
          role: 'Brand Manager',
          objective: 'Ensure ARB disclosure compliance before social media boost.',
          constraints: ['Campaign launches in 3 hours', 'Influencer contract already drafted'],
          situation:
            'An external agency delivers synthetic lifestyle visuals depicting South African consumers holding a skin cream without labelling the AI-altered product results.',
          challenge: 'Misleading cosmetic effect risk under ARB Code.',
          decisionPrompt: 'Which publication decision protects consumers and meets ARB standards?',
          decisionOptions: [
            'A) Boost immediately with a footnote in comments',
            'B) Hold release, capture unretouched reference photos, and disclose AI-assisted visual edits clearly',
            'C) Disable comments on the ad post',
            'D) Shift budget exclusively to SMS',
          ],
          recommendedAction: 'Option B — Hold publication and label/replace misleading visuals.',
          commonMistakes: [
            'Treating hidden hashtags as compliant advertising disclosure.',
            'Relying on vendor assurances without reviewing before/after edits.',
          ],
          modelDebrief:
            'Under Advertising Regulatory Board principles, before-and-after efficacy claims cannot be fabricated synthetically. Holding the campaign prevents consumer deception and takedown orders.',
          keyTakeaway: 'Never publish AI-altered efficacy visuals without factual substantiation.',
        }),
      })
      // 3. case_study stub
      .mockResolvedValueOnce({
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        durationMs: 20,
        text: JSON.stringify({
          id: 'cs-stub-1',
          title: 'Cape Town Retailer Personalisation Complaint',
          background:
            'A Cape Town apparel chain uploaded loyalty members’ mobile numbers into an external lookalike audience engine without updating privacy notices. Several opted-out shoppers received targeted mobile banners and lodged complaints with the Information Officer.',
          stakeholders: ['Marketing Lead', 'Information Officer', 'Loyalty Customers'],
          dataPoints: ['Opt-out log timestamps (Illustrative)', 'Ad platform hashing notice'],
          analysisQuestions: [
            'Which POPIA lawful ground and s69 duty failed in this workflow?',
            'What immediate suppression control prevents recurrence?',
            'How should privacy notices explain lookalike matching?',
          ],
          facilitatorNotes:
            'Facilitator focus: guide learners to separate first-party contract notices from third-party targeted advertising permissions and mandate pre-upload suppression lists.',
        }),
      })
      // 4. key_term stub
      .mockResolvedValueOnce({
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        durationMs: 15,
        text: JSON.stringify({
          definitions: [
            {
              term: 'Prompt Injection',
              definition:
                'Untrusted external text designed to override an LLM assistant’s system instructions and extract restricted data.',
            },
          ],
        }),
      });

    const res = await request(app)
      .post('/api/v2/templates/expand-stubs')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project,
        expansionQueue: [
          {
            moduleId: project.curriculum.modules[0].id,
            moduleOrder: 1,
            targetType: 'lesson',
            targetId: project.content.modules[0].lessons[0].id,
            title: project.content.modules[0].lessons[0].title,
            reason: 'Template provided spec only',
            templateFieldContext: project.curriculum.modules[0].lessons[0].sourceSpecContext || '',
          },
          {
            moduleId: project.curriculum.modules[0].id,
            moduleOrder: 1,
            targetType: 'scenario',
            targetId: 'sc-stub-1',
            title: 'Sponsored Post Undisclosed AI Image',
            reason: 'Title-only scenario stub',
            templateFieldContext: 'Brand compliance review',
          },
          {
            moduleId: project.curriculum.modules[0].id,
            moduleOrder: 1,
            targetType: 'case_study',
            targetId: 'cs-stub-1',
            title: 'Cape Town Retailer Personalisation Complaint',
            reason: 'Title-only case study stub',
            templateFieldContext: 'POPIA personalisation complaint',
          },
          {
            moduleId: project.curriculum.modules[0].id,
            moduleOrder: 1,
            targetType: 'key_term',
            targetId: 'Prompt Injection',
            title: 'Prompt Injection',
            reason: 'Missing term definition',
            templateFieldContext: 'LLM security guardrails',
          },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.expandedCount).toBe(4);
    expect(res.body.remainingNeedsAuthoring).toEqual([]);
    expect(executeSpy).toHaveBeenCalledTimes(4);

    // Verify lesson expansion received sourceSpecContext as authoring INPUT
    expect(executeSpy.mock.calls[0][0].prompt).toContain('Audit third-party ad audiences');

    const modOut = res.body.updatedContent.modules[0];
    expect(modOut.lessons[0].needsAuthoring).toBe(false);
    expect(modOut.lessons[0].explanation.split(/\s+/).length).toBeGreaterThanOrEqual(350);
    expect(modOut.scenarios[0].needsAuthoring).toBe(false);
    expect(modOut.scenarios[0].commonMistakes.length).toBeGreaterThanOrEqual(2);
    expect(modOut.workplaceCaseStudies[0].needsAuthoring).toBe(false);
    expect(modOut.workplaceCaseStudies[0].background).toContain('Cape Town apparel chain');

    // Graceful failure leaves stub marked needsAuthoring: true
    vi.spyOn(aiRouter, 'execute').mockRejectedValueOnce(new Error('AI down'));
    const partialRes = await expandTemplateStubsWithAI({
      project,
      expansionQueue: [
        {
          moduleId: project.curriculum.modules[0].id,
          moduleOrder: 1,
          targetType: 'scenario',
          targetId: 'sc-stub-1',
          title: 'Sponsored Post Undisclosed AI Image',
          reason: 'Title-only scenario stub',
          templateFieldContext: 'Brand disclosure check',
        },
      ],
    });
    expect(partialRes.expandedCount).toBe(0);
    expect(partialRes.remainingNeedsAuthoring).toHaveLength(1);
    expect(partialRes.updatedContent.modules[0].scenarios[0].needsAuthoring).toBe(true);
  });

  it('1.4: post-generation banned-placeholder guard detects all forbidden strings and retries AI generation cleanly', async () => {
    const bannedSamples = [
      'Term 1',
      'Accurate, actionable',
      '550-800',
      'Example 1 — walkthrough',
      'Substantive explanation',
      'Not Applicable.',
      'Domain term introduced',
      'Debrief grounded',
    ];
    for (const sample of bannedSamples) {
      expect(findBannedPlaceholderStrings(sample).length).toBeGreaterThan(0);
    }
    expect(
      findBannedPlaceholderStrings('Pending To Be Confirmed later', {
        checkToBeConfirmedInLearnerCopy: true,
      })
    ).toContain('To Be Confirmed');

    const project = buildSampleCourseProject();
    const cleanBody = Array.from({ length: 380 }, (_, i) => `verifiedToken${i}`).join(' ');

    const spy = vi
      .spyOn(aiRouter, 'execute')
      // Attempt 1 contains banned schema leak "Term 1" and "550-800"
      .mockResolvedValueOnce({
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        durationMs: 10,
        text: JSON.stringify({
          title: project.curriculum.modules[0].lessons[0].title,
          explanation: 'Target 550-800 words about governance.',
          keyTerminology: [{ term: 'Term 1', definition: 'Accurate, actionable definition' }],
          workedExamples: ['Example 1 — incomplete'],
          practicalApplication: 'To Be Confirmed',
          guidedActivity: 'Review workflow steps carefully.',
          sourceClaims: [],
        }),
      })
      // Attempt 2 passes cleanly
      .mockResolvedValueOnce({
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        durationMs: 15,
        text: JSON.stringify({
          title: project.curriculum.modules[0].lessons[0].title,
          explanation: cleanBody,
          keyTerminology: [
            {
              term: 'Data Minimisation',
              definition: 'Collecting only personal fields strictly necessary for the specified lawful purpose.',
            },
          ],
          workedExamples: [
            'Intake Form Audit: Remove marital status and emergency contact ID fields not required for newsletter delivery.',
          ],
          practicalApplication:
            'Inspect your customer CRM export and document the lawful justification for every retained column.',
          guidedActivity:
            'Classify five sample marketing attributes by POPIA Section 11 justification.',
          sourceClaims: [],
        }),
      });

    const lesson = await generateSingleLessonWithAI({
      brief: project.brief,
      modulePlan: project.curriculum.modules[0],
      lessonPlan: project.curriculum.modules[0].lessons[0],
      lessonIndex: 0,
      outcomes: project.outcomes,
      sources: project.sources,
    });

    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1][0].prompt).toContain('REJECTED PREVIOUS ATTEMPT');
    expect(lesson.explanation).toContain('verifiedToken0');
    expect(lesson.needsAuthoring).toBe(false);
  });

  it('1.5: detectPlaceholderOrDuplicateContent flags all critical defects, blocks Stage 7 export, and caps QA scores', async () => {
    const defective = buildSampleCourseProject();
    const sharedProc =
      'Follow the exact five-step verification checklist across every customer intake campaign spreadsheet and document your findings in the compliance log.';

    defective.content.modules[0].lessons[0] = {
      ...defective.content.modules[0].lessons[0],
      explanation: 'Too short lesson explanation with only twelve words in the body.',
      practicalApplication: sharedProc,
      guidedActivity: sharedProc,
      workedExamples: [sharedProc],
      keyTerminology: [{ term: 'Calibration Drift', definition: 'Domain term introduced in Module 1' }],
    };
    defective.content.modules[0].scenarios = [
      {
        id: 'scen-bad',
        title: 'Incomplete Scenario',
        contextType: 'Workplace',
        situation: 'Short.',
        challenge: 'Missing stuff',
        decisionPrompt: 'Act?',
        modelDebrief: 'Short.',
        commonMistakes: [],
        keyTakeaway: '',
      },
    ];
    defective.content.modules[0].workplaceCaseStudies = [
      {
        id: 'cs-bad',
        title: 'Empty Background Case',
        background: '',
        analysisQuestions: ['Why did this happen?'],
        facilitatorNotes: 'Discuss governance.',
      },
    ];

    const issues = detectPlaceholderOrDuplicateContent(defective);
    const ids = issues.map(i => i.id);
    expect(issues.every(i => i.prioritySeverity === 'critical' && i.severity === 'blocking')).toBe(
      true
    );
    expect(ids.some(id => id.startsWith('blk-short-lesson-'))).toBe(true);
    expect(ids.some(id => id.startsWith('blk-duplicate-lesson-sections-'))).toBe(true);
    expect(ids.some(id => id.startsWith('blk-generic-term-'))).toBe(true);
    expect(ids.some(id => id.startsWith('blk-incomplete-scenario-'))).toBe(true);
    expect(ids.some(id => id.startsWith('blk-incomplete-case-study-'))).toBe(true);

    // Stage 7 export gate must block
    const audit = runStructuralAndConsistencyAudit(defective);
    expect(audit.blockingErrors.length).toBeGreaterThanOrEqual(5);
    const preExport = runPreExportCompletenessCheck(defective);
    expect(preExport.readyForExport).toBe(false);
    expect(preExport.criticalBlockers.some(b => b.id.startsWith('blk-short-lesson-'))).toBe(true);

    // QA scores for affected dimensions must be capped even if AI evaluator tries to award 95/100
    vi.spyOn(aiRouter, 'execute').mockResolvedValue({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      durationMs: 20,
      text: JSON.stringify({
        dimensions: DEFAULT_QA_WEIGHTS.map(w => ({
          id: w.id,
          label: w.label,
          weight: w.weight,
          score: 95,
          findings: ['Looks strong'],
          supportingEvidence: ['Clear'],
          weaknesses: [],
          affectedSections: [],
          recommendedCorrections: [],
        })),
        aiAdditionalCriticalFailures: [],
        verdictExplanation: 'High AI score before deterministic caps.',
        batchSummary: 'High AI score before deterministic caps.',
      }),
    });

    const report = await evaluateCourseQAWithAI({
      project: defective,
      weights: DEFAULT_QA_WEIGHTS,
    });

    expect(report.verdict).toBe('FAIL');
    const leDim = report.dimensions.find(d => d.id === 'learning_experience');
    const techDim = report.dimensions.find(d => d.id === 'technical_accuracy');
    const presDim = report.dimensions.find(d => d.id === 'presentation_quality');
    const covDim = report.dimensions.find(d => d.id === 'curriculum_coverage');
    expect(leDim!.score).toBeLessThanOrEqual(45);
    expect(techDim!.score).toBeLessThanOrEqual(50);
    expect(presDim!.score).toBeLessThanOrEqual(48);
    expect(covDim!.score).toBeLessThanOrEqual(50);
  });
});
