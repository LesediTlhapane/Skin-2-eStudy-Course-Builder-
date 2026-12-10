import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { aiRouter, isFinishReasonTruncated } from '../src/server/ai/aiRouter.js';
import { GeminiProvider } from '../src/server/ai/geminiProvider.js';
import {
  GEMINI_DEFAULT_MODEL,
  InvalidModelConfigError,
  getRegisteredModels,
  validateModelSelection,
} from '../src/server/ai/modelRegistry.js';
import { groqProvider } from '../src/server/ai/groqProvider.js';
import {
  generateModuleScaffoldWithAI,
  generateSingleLessonWithAI,
} from '../src/server/ai/stageTasks.js';
import {
  validateCaseStudyQualityContract,
  validateLessonQualityContract,
  validateModuleScenariosVariety,
  validateScenarioQualityContract,
} from '../src/utils/aiOutputValidation.js';
import { buildSampleCourseProject, createInMemoryTenantEnv } from './helpers/testFixtures.js';

const mockGeminiGenerateContent = vi.fn();
const mockGoogleGenAIConstructor = vi.fn();

vi.mock('@google/genai', () => {
  return {
    ThinkingLevel: {
      MINIMAL: 'MINIMAL',
      LOW: 'LOW',
      MEDIUM: 'MEDIUM',
      HIGH: 'HIGH',
    },
    GoogleGenAI: class MockGoogleGenAI {
      models = {
        generateContent: (args: any) => mockGeminiGenerateContent(args),
      };
      constructor(opts: any) {
        mockGoogleGenAIConstructor(opts);
      }
    },
  };
});

function buildRichExplanation(wordsTarget = 430): string {
  const intro =
    '### Why This Matters in Practice\nSouth African marketing teams routinely face strict turnaround targets alongside consumer-protection scrutiny under POPIA and the ARB Code. Skipping source checks exposes brands to reputational damage and regulatory complaints.\n\n### Core Framework & Operational Mechanics\nApply the NIST AI RMF alongside your internal POPIA compliance checklist so every generative workflow retains clear human sign-off. Remember that language models never produce calibrated confidence scores.\n\n### Step-by-Step Workplace Protocol\n1. Define lawful campaign purpose before drafting.\n2. Strip personal identifiers before using external tools.\n3. Require independent verification of every factual claim.\n\n### What Fails in Practice & Common Pitfalls\nTeams copy unverified claims straight into ad copy or leak customer lists inside public chat prompts.\n\n';
  const filler = Array.from(
    { length: wordsTarget },
    (_, i) => `practitionerConcept${i}`
  ).join(' ');
  return `${intro}${filler}`;
}

function buildCompliantPracticePayload() {
  return {
    workedExamples: [
      `Campaign Brief Walkthrough — Prompt: Act as a South African copy editor for [BrandName]. Rewrite the [ProductFeature] launch email using [SourceBrief] for [TargetSegment], maintaining plain language and omitting any unsupported performance claims. Output: A 120-word email draft highlighting verified product benefits with clear opt-out instructions.`,
      `Flawed AI Failure Case & Correction — Prompt: Act as a campaign researcher. Summarise [RegulationTopic] statistics for [CampaignQuarter] using only supplied sources and mark any unverified figure as [VERIFY]. Flawed AI Output: The initial model output committed a hallucination with a fabricated citation claiming "78% of consumers prefer X per Research Journal 2024". Correction & Human Review: Flag the fabricated citation immediately, audit against the verified Source Register, strip unsupported stats, and replace with approved client-confirmed copy. Revised Prompt: Act as a compliance checker reviewing [DraftCopy] for [CampaignChannel]; list every numerical claim without a [Source N] tag and pause publication until SME sign-off is logged.`,
    ],
    guidedActivity:
      '20-minute hands-on audit exercise: Take a two-paragraph synthetic promotional draft, test it against the three verification prompts above, annotate every unverified statistic or missing opt-out notice, and submit an annotated compliance checklist against the self-check rubric.',
    practicalApplication:
      'Within the next 48 hours on the job, take one active campaign brief, run the parameterised prompt workflow with customer identifiers removed, and log your human editorial revisions before scheduling publication.',
  };
}

describe('Phase 3: Gemini Primary Long-Form Routing, Split Calls & Quality Contracts', () => {
  const envBackup = { ...process.env };

  beforeEach(() => {
    mockGeminiGenerateContent.mockReset();
    mockGoogleGenAIConstructor.mockReset();
    aiRouter.setBackupAdaptersForTest(null);
    process.env = { ...envBackup };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...envBackup };
  });

  it('3.1 GeminiProvider uses @google/genai gemini-3.8-flash, User-Agent header, omits deprecated params, and enforces deprecated-model rejection', async () => {
    process.env.GEMINI_API_KEY = 'AIza_test_phase3_gemini_key_12345';

    expect(GEMINI_DEFAULT_MODEL).toBe('gemini-3.8-flash');
    expect(getRegisteredModels('gemini').map(m => m.id)).toContain('gemini-3.8-flash');
    expect(() => validateModelSelection('gemini', 'gemini-2.5-flash')).toThrow(
      InvalidModelConfigError
    );
    expect(() => validateModelSelection('gemini', 'gemini-1.5-pro')).toThrow(
      InvalidModelConfigError
    );

    mockGeminiGenerateContent.mockResolvedValueOnce({
      text: JSON.stringify({ ok: true, content: 'Rich Gemini 3.8 Flash output' }),
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 410, candidatesTokenCount: 920 },
    });

    const provider = new GeminiProvider();
    const res = await provider.execute({
      prompt: 'Generate lesson content.',
      systemInstruction: 'Be rigorous.',
      responseFormat: 'json',
      taskCategory: 'long_form_content',
      thinkingLevel: 'MEDIUM',
      temperature: 0.2,
    });

    expect(res.provider).toBe('gemini');
    expect(res.model).toBe('gemini-3.8-flash');
    expect(res.finishReason).toBe('STOP');
    expect(res.usage).toEqual({ inputTokens: 410, outputTokens: 920 });

    // Skill requirements verified strictly
    expect(mockGoogleGenAIConstructor).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'AIza_test_phase3_gemini_key_12345',
        httpOptions: expect.objectContaining({
          headers: expect.objectContaining({
            'User-Agent': 'aistudio-build',
          }),
        }),
      })
    );
    const callArg = mockGeminiGenerateContent.mock.calls[0][0];
    expect(callArg.model).toBe('gemini-3.8-flash');
    expect(callArg.config.responseMimeType).toBe('application/json');
    expect(callArg.config.thinkingConfig).toEqual({ thinkingLevel: 'MEDIUM' });
    expect(callArg.config.maxOutputTokens).toBeGreaterThanOrEqual(16384);
    expect(callArg.config.temperature).toBeUndefined();
    expect(callArg.config.topP).toBeUndefined();
    expect(callArg.config.topK).toBeUndefined();
    expect(callArg.config.candidateCount).toBeUndefined();
    expect(callArg.config.thinkingBudget).toBeUndefined();
  });

  it('3.2 aiRouter routes long_form_content/qa to Gemini when configured, exposes it on /api/ai/models, and recovers truncated responses automatically', async () => {
    process.env.GROQ_API_KEY = 'gsk_phase3_test_key_12345';
    delete process.env.GEMINI_API_KEY;
    expect(aiRouter.resolveProvider(undefined, 'long_form_content')).toBe('groq');
    expect(isFinishReasonTruncated('length')).toBe(true);
    expect(isFinishReasonTruncated('MAX_TOKENS')).toBe(true);
    expect(isFinishReasonTruncated('STOP')).toBe(false);

    // Without Gemini configured: Groq truncation triggers continuation retry with expanded maxTokens
    const groqSpy = vi
      .spyOn(groqProvider, 'execute')
      .mockResolvedValueOnce({
        text: '{"explanation":"Partial cutoff',
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        finishReason: 'length',
        durationMs: 25,
      })
      .mockResolvedValueOnce({
        text: '{"explanation":"Full recovered JSON"}',
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        finishReason: 'stop',
        durationMs: 35,
      });

    const groqRecovered = await aiRouter.execute({
      provider: 'groq',
      prompt: 'Generate structured lesson JSON.',
      responseFormat: 'json',
      maxTokens: 2800,
    });
    expect(groqSpy).toHaveBeenCalledTimes(2);
    expect(groqRecovered.text).toContain('Full recovered JSON');

    // Now configure Gemini: long_form_content routes to gemini-4-hydrogen & /api/ai/models advertises it
    process.env.GEMINI_API_KEY = 'AIza_test_phase3_gemini_key_67890';
    expect(aiRouter.resolveProvider(undefined, 'long_form_content')).toBe('gemini');
    expect(aiRouter.resolveProvider(undefined, 'qa')).toBe('gemini');

    // If Groq was explicitly called and truncates, aiRouter escalates cleanly to Gemini
    groqSpy.mockResolvedValueOnce({
      text: '{"partial":true',
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      finishReason: 'length',
      durationMs: 20,
    });
    mockGeminiGenerateContent.mockResolvedValueOnce({
      text: JSON.stringify({ complete: true, explanation: 'Expanded via Gemini recovery' }),
      candidates: [{ finishReason: 'STOP' }],
    });

    const escalated = await aiRouter.execute({
      provider: 'groq',
      prompt: 'Author full lesson.',
      responseFormat: 'json',
      maxTokens: 3200,
    });
    expect(escalated.provider).toBe('gemini');
    expect(escalated.model).toBe('gemini-3.8-flash');

    // Check /api/ai/models output
    const env = createInMemoryTenantEnv();
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        rateLimitStore: new MemoryRateLimitStore(),
        tenantDeps: {
          authVerifier: env.authVerifier,
          service: env.service,
          isConfiguredFn: () => true,
        },
      })
    );
    const modelsRes = await request(app).get('/api/ai/models');
    expect(modelsRes.status).toBe(200);
    expect(modelsRes.body.recommendedLongFormProvider).toBe('gemini');
    expect(modelsRes.body.recommendedLongFormModel).toBe('gemini-3.8-flash');
    expect(modelsRes.body.models.some((m: any) => m.id === 'gemini-3.8-flash')).toBe(true);
  });

  it('3.3 Quality Contracts enforce lesson depth, >=3 prompts, flawed AI failure case, scenario structure/variety & case study richness', () => {
    const project = buildSampleCourseProject();
    project.brief.title = 'AI-Assisted Brand Communications';
    project.brief.industryDomain = 'Marketing & Communications';
    project.brief.aiIntegrationMode = 'core';

    const compliantPractice = buildCompliantPracticePayload();
    const goodLesson = {
      ...project.content.modules[0].lessons[0],
      explanation: buildRichExplanation(420),
      keyTerminology: [
        {
          term: 'Hallucination',
          definition: 'Plausible-sounding but factually fabricated claim or citation generated by an LLM.',
        },
        {
          term: 'Prompt Injection',
          definition: 'Untrusted input crafted to override system instructions or exfiltrate private instructions.',
        },
      ],
      ...compliantPractice,
    };
    expect(validateLessonQualityContract(goodLesson, project.brief).passed).toBe(true);

    const weakLesson = {
      ...goodLesson,
      workedExamples: ['Basic example without any prompt template or failure analysis.'],
      guidedActivity: goodLesson.practicalApplication,
    };
    const weakRes = validateLessonQualityContract(weakLesson, project.brief);
    expect(weakRes.passed).toBe(false);
    expect(weakRes.violations.some(v => v.includes('workedExamples'))).toBe(true);
    expect(weakRes.violations.some(v => v.includes('prompt walk-throughs'))).toBe(true);
    expect(weakRes.violations.some(v => v.includes('flawed AI failure case'))).toBe(true);
    expect(weakRes.violations.some(v => v.includes('duplicates guidedActivity'))).toBe(true);

    // Scenario & Case Study contracts
    const validScenarios = [
      {
        id: 'sc-1',
        title: 'Retail Email Opt-In Audit',
        contextType: 'AI Application' as const,
        role: 'CRM Marketing Lead',
        objective: 'Launch a compliant seasonal campaign without violating POPIA s69.',
        constraints: '48-hour deadline and incomplete legacy subscriber opt-in records.',
        situation:
          'A Johannesburg retail marketing team wants to upload legacy store-card emails into an external copywriting assistant for an urgent promotion.',
        challenge: 'Consent records for 40% of contacts pre-date digital opt-in logs.',
        decisionPrompt: 'Which campaign workflow protects POPIA compliance and brand trust?',
        decisionOptions: [
          'Segment confirmed opt-in subscribers only and redact personal details before prompting.',
          'Upload the full raw customer spreadsheet to generate personalised messages faster.',
          'Email everyone without an unsubscribe link because they bought items previously.',
          'Use an unverified AI benchmark percentage as headline proof of customer satisfaction.',
        ],
        recommendedAction:
          'Segment confirmed opt-in subscribers only and redact personal details before prompting.',
        commonMistakes: [
          'Assuming existing shoppers automatically qualify for unrelated promotional mailers.',
          'Pasting real names and email addresses into external LLM chat windows.',
        ],
        modelDebrief:
          'POPIA s69 requires prior opt-in consent for unsolicited electronic direct marketing to non-customers and strict data minimisation before using external AI tools.',
        keyTakeaway: 'Verify opt-in provenance and anonymise inputs prior to AI drafting.',
      },
      {
        id: 'sc-2',
        title: 'Healthcare Brochure Fact Check',
        contextType: 'Workplace' as const,
        role: 'Healthcare Communications Specialist',
        objective: 'Publish accurate patient clinic instructions without fabricated clinical stats.',
        constraints: 'Strict medical governance board sign-off required by Friday noon.',
        situation:
          'A Cape Town clinic communications officer drafts preventive screening flyers using an AI assistant that inserts attractive recovery percentages.',
        challenge: 'The AI draft cites a clinical journal statistic that cannot be located online.',
        decisionPrompt: 'How should the officer handle the unverified clinical percentage?',
        decisionOptions: [
          'Remove the unverified citation and request verified clinical figures from the clinic SME.',
          'Keep the percentage since it sounds reassuring and matches general expectations.',
          'Shorten the citation to a vague phrase so readers cannot check the journal.',
          'Publish immediately and correct any errors only if patients complain.',
        ],
        recommendedAction:
          'Remove the unverified citation and request verified clinical figures from the clinic SME.',
        commonMistakes: [
          'Trusting plausible academic-sounding citations produced by generative models.',
          'Delegating medical accuracy approval to automated grammar tools.',
        ],
        modelDebrief:
          'LLMs frequently fabricate authoritative citations. Clinical communication requires human SME verification against primary approved sources before release.',
        keyTakeaway: 'Treat every AI-generated statistic or citation as unverified until confirmed.',
      },
      {
        id: 'sc-3',
        title: 'Public Sector Notice Accessibility',
        contextType: 'Branching / Decision' as const,
        role: 'Municipal Public Affairs Coordinator',
        objective: 'Deliver clear bilingual service interruption alerts to residents.',
        constraints: 'High mobile SMS traffic and diverse literacy levels across wards.',
        situation:
          'A municipal communications coordinator uses a prompt to translate water maintenance advisories for urgent SMS and WhatsApp distribution.',
        challenge: 'The draft output contains technical engineering jargon and omits toll-free help lines.',
        decisionPrompt: 'What editorial action ensures accessible, accurate resident guidance?',
        decisionOptions: [
          'Rewrite into plain Grade 7 language, confirm times with operations, and verify local helpline numbers.',
          'Send the raw AI translation verbatim to avoid delaying the afternoon broadcast.',
          'Add AI-estimated completion percentages not provided by the water utility team.',
          'Replace ward names with generic city-wide references to simplify formatting.',
        ],
        recommendedAction:
          'Rewrite into plain Grade 7 language, confirm times with operations, and verify local helpline numbers.',
        commonMistakes: [
          'Publishing raw translations without verifying ward-specific schedules or contact numbers.',
          'Using bureaucratic terminology that excludes low-bandwidth mobile readers.',
        ],
        modelDebrief:
          'Plain-language readability and verified operational details ensure residents receive trustworthy, inclusive public notices under time pressure.',
        keyTakeaway: 'Always verify operational facts and plain-language clarity before broadcast.',
      },
    ];
    expect(validateScenarioQualityContract(validScenarios[0]).passed).toBe(true);
    expect(validateModuleScenariosVariety(validScenarios).passed).toBe(true);

    const validCaseStudy = {
      id: 'cs-1',
      title: 'Durban Omnichannel Launch Governance',
      background:
        'A mid-sized Durban apparel retailer piloted generative AI across paid social copy and email newsletters ahead of its winter sale. Rapid output increased campaign volume, yet an unreviewed AI headline asserted false sustainability certification and omitted CPA opt-out links, triggering customer complaints and an internal compliance pause.',
      stakeholders: [
        'Head of Growth Marketing (seeking rapid seasonal asset turnaround)',
        'Legal & POPIA Compliance Officer (accountable for ARB and statutory compliance)',
      ],
      dataPoints: [
        'Invented for illustration — not real data: 18 social ad variations drafted inside 24 hours with zero source-verification sign-off.',
        'Invented for illustration — not real data: 3 customer complaints logged within 4 hours of newsletter dispatch.',
      ],
      analysisQuestions: [
        'Which POPIA and ARB governance checkpoints failed prior to dispatch?',
        'How should prompt instructions enforce verifiable claims and opt-out inclusion?',
        'What human sign-off SLA balances campaign agility with regulatory safety?',
      ],
      facilitatorNotes:
        'Guide learners to map how clear pre-dispatch checklists, anonymised inputs, and verified claim logs prevent ARB complaints without blocking creative speed.',
    };
    expect(validateCaseStudyQualityContract(validCaseStudy).passed).toBe(true);
  });

  it('3.4 generateSingleLessonWithAI executes split Core + Practice calls with previousLessonSummaries and performs strictly 1 targeted contract repair', async () => {
    const project = buildSampleCourseProject();
    project.brief.title = 'Generative AI for Marketing Teams';
    project.brief.industryDomain = 'Marketing & Communications';
    project.brief.aiIntegrationMode = 'core';

    const compliantPractice = buildCompliantPracticePayload();
    const corePayload = {
      id: 'les-c-1',
      lessonPlanId: project.curriculum.modules[0].lessons[0].id,
      outcomeIds: [project.outcomes.moduleOutcomes[0].id],
      title: project.curriculum.modules[0].lessons[0].title,
      durationMinutes: 45,
      explanation: buildRichExplanation(420),
      keyTerminology: [
        {
          term: 'Hallucination',
          definition: 'Fabricated factual claim or non-existent source cited confidently by an LLM.',
        },
        {
          term: 'Verification Gate',
          definition: 'Mandatory human check confirming every statutory reference and metric before publishing.',
        },
      ],
      sourceClaims: [],
    };

    const spy = vi
      .spyOn(aiRouter, 'execute')
      // Call 1: Core essay + terminology (no workedExamples/guidedActivity -> triggers split Practice call)
      .mockResolvedValueOnce({
        text: JSON.stringify(corePayload),
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        durationMs: 25,
      })
      // Call 2: Practice call intentionally omits prompt templates & failure case -> triggers 1 targeted repair
      .mockResolvedValueOnce({
        text: JSON.stringify({
          workedExamples: ['Incomplete single demonstration without prompt templates.'],
          guidedActivity: 'Short draft exercise.',
          practicalApplication: 'Apply tomorrow.',
        }),
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        durationMs: 20,
      })
      // Call 3: Targeted contract repair fixes ONLY missing violations cleanly
      .mockResolvedValueOnce({
        text: JSON.stringify({
          ...corePayload,
          ...compliantPractice,
        }),
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        durationMs: 30,
      });

    const lesson = await generateSingleLessonWithAI({
      brief: project.brief,
      modulePlan: project.curriculum.modules[0],
      lessonPlan: project.curriculum.modules[0].lessons[0],
      lessonIndex: 1,
      outcomes: project.outcomes,
      sources: project.sources,
      previousLessonSummaries: ['Lesson 1: "Foundations" — Covered terms: [Data Minimisation]'],
    });

    // Core (1) + Practice (1) + Strictly 1 Targeted Repair (1) = 3
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls[0][0].taskCategory).toBe('long_form_content');
    expect(spy.mock.calls[0][0].prompt).toContain('EARLIER LESSONS ALREADY AUTHORED');
    expect(spy.mock.calls[0][0].prompt).toContain('Data Minimisation');
    expect(spy.mock.calls[1][0].taskCategory).toBe('long_form_content');
    expect(spy.mock.calls[2][0].prompt).toContain('Fix ONLY these Quality Contract violations');
    expect(lesson.workedExamples).toHaveLength(2);
    expect(validateLessonQualityContract(lesson, project.brief).passed).toBe(true);
  });

  it('3.5 generateModuleScaffoldWithAI runs 3 split calls (CaseStudies, Scenarios, KnowledgeChecks) with previousModuleSummaries', async () => {
    const project = buildSampleCourseProject();
    project.brief.industryDomain = 'Marketing & Communications';
    project.brief.aiIntegrationMode = 'core';

    const spy = vi
      .spyOn(aiRouter, 'execute')
      // Call 1: Case Studies + Overview (complete 2 compliant case studies)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          introduction: 'Module overview connecting brand compliance to daily campaign workflows.',
          learningObjectives: ['MLO-1: Audit AI marketing workflows'],
          workplaceCaseStudies: [
            {
              id: 'cs-1',
              title: 'Cape Town Retail Audit',
              background:
                'A Cape Town omnichannel retail brand piloted generative AI for newsletter personalisation ahead of Black Friday. Without a pre-dispatch claim checklist, an AI-drafted mailer cited an unverified sustainability metric and omitted clear opt-out instructions, triggering internal legal escalation before campaign launch.',
              stakeholders: ['Growth Lead (campaign speed)', 'Privacy Officer (POPIA compliance)'],
              dataPoints: [
                'Invented for illustration — not real data: 12 mailer templates drafted in 4 hours.',
                'Invented for illustration — not real data: 2 compliance holds raised pre-dispatch.',
              ],
              analysisQuestions: [
                'Where did prompt constraints fail?',
                'Which POPIA s69 rule governs opt-out text?',
                'What SLA supports fast sign-off?',
              ],
              facilitatorNotes:
                'Facilitator debrief guidance: focus learners on practical prompt constraints, mandatory claim substantiation, and verified source tagging before approving seasonal retail mailers.',
            },
            {
              id: 'cs-2',
              title: 'Johannesburg B2B LinkedIn Pilot',
              background:
                'A B2B software consultancy in Sandton used generative AI to produce thought-leadership posts citing local industry studies. During quarterly review, editors discovered two fabricated analyst quotes inside published posts, forcing a rapid retraction and editorial governance overhaul across the marketing team.',
              stakeholders: ['Content Director (brand authority)', 'Account Partner (client trust)'],
              dataPoints: [
                'Invented for illustration — not real data: 2 fabricated analyst quotes retracted.',
                'Invented for illustration — not real data: 100% citation log instituted post-incident.',
              ],
              analysisQuestions: [
                'Why do LLMs invent plausible quotes?',
                'What verification log prevents retraction risk?',
                'How should contributors disclose AI assistance?',
              ],
              facilitatorNotes:
                'Facilitator debrief guidance: emphasise zero unverified analyst quotes, mandatory primary source URL verification, and clear audit logging inside the editorial tracking sheet.',
            },
          ],
          summary: 'Module synthesis tying governance gates to everyday marketing execution.',
          furtherLearningResources: ['POPIA Act 4 of 2013 (SME to verify)', 'ARB Code of Advertising Practice'],
        }),
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        durationMs: 25,
      })
      // Call 2: Scenarios (3 distinct roles meeting Scenario Quality Contract)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          scenarios: [
            {
              id: 'sc-1',
              title: 'Email List Prompt Leakage',
              contextType: 'AI Application',
              role: 'CRM Specialist',
              objective: 'Draft segmented win-back messaging safely without PII exposure.',
              constraints: 'Tight 2-hour window before campaign lock.',
              situation:
                'An urgent win-back email request arrives with a raw CSV containing customer names, phone numbers, and churn notes.',
              challenge: 'Pasting the raw CSV into a public LLM risks unlawful disclosure.',
              decisionPrompt: 'Which preparation step keeps customer data protected under POPIA?',
              decisionOptions: [
                'Strip personal identifiers and summarise aggregated themes before prompting.',
                'Upload the raw CSV directly to save manual formatting time.',
                'Share customer phone numbers inside the prompt for hyper-personalisation.',
                'Skip opt-out footers on automated win-back campaigns.',
              ],
              recommendedAction:
                'Strip personal identifiers and summarise aggregated themes before prompting.',
              commonMistakes: [
                'Pasting raw CRM rows into unapproved consumer chat interfaces.',
                'Confusing internal analytics permission with public AI upload permission.',
              ],
              modelDebrief:
                'POPIA data-minimisation rules and security safeguards require removing personal identifiers from campaign files before any external AI processing.',
              keyTakeaway: 'Anonymise customer data prior to prompting.',
            },
            {
              id: 'sc-2',
              title: 'Unverified Influencer Claim',
              contextType: 'Workplace',
              role: 'Social Media Manager',
              objective: 'Ensure sponsored social copy complies with ARB substantiation rules.',
              constraints: 'Product launch scheduled for same afternoon.',
              situation:
                'An AI tool drafts Instagram captions claiming a product delivers "twice the industry absorption rate" without citing evidence.',
              challenge: 'Competitors monitor launch claims actively for ARB complaints.',
              decisionPrompt: 'How should the social manager handle the comparative superiority claim?',
              decisionOptions: [
                'Remove unverified superiority language unless R&D provides signed substantiation.',
                'Publish the claim as written and wait to see if regulators comment.',
                'Add a tiny footnote claiming the AI tool generated the statistic.',
                'Rephrase the fabricated metric slightly without checking lab tests.',
              ],
              recommendedAction:
                'Remove unverified superiority language unless R&D provides signed substantiation.',
              commonMistakes: [
                'Publishing comparative performance claims generated without empirical test data.',
                'Assuming AI liability disclaimers protect advertisers under the ARB Code.',
              ],
              modelDebrief:
                'Under the ARB Code, advertisers hold strict responsibility for objective claim substantiation regardless of whether copy came from AI.',
              keyTakeaway: 'Never publish unsubstantiated comparative claims from AI drafts.',
            },
            {
              id: 'sc-3',
              title: 'Automated Chatbot Escalation',
              contextType: 'Branching / Decision',
              role: 'Customer Experience Lead',
              objective: 'Protect vulnerable customers during automated complaints triage.',
              constraints: 'High ticket backlog following network outage.',
              situation:
                'An AI customer-reply assistant proposes automated closure responses for billing dispute tickets without human review.',
              challenge: 'POPIA s71 restricts solely automated decisions carrying legal or material impact.',
              decisionPrompt: 'What governance design keeps automated triage compliant and fair?',
              decisionOptions: [
                'Route billing disputes and formal complaints to human reviewers for meaningful sign-off.',
                'Enable zero-touch auto-closure on all billing disputes indefinitely.',
                'Hide that automated responses were generated by software.',
                'Decline customer review requests to keep average handling time low.',
              ],
              recommendedAction:
                'Route billing disputes and formal complaints to human reviewers for meaningful sign-off.',
              commonMistakes: [
                'Deploying automated rejection workflows without human escalation channels.',
                'Failing to disclose automated processing to affected customers.',
              ],
              modelDebrief:
                'Meaningful human review prevents unfair automated outcomes and satisfies POPIA section 71 expectations regarding consequential automated decisions.',
              keyTakeaway: 'Maintain human-in-the-loop oversight on material customer decisions.',
            },
          ],
        }),
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        durationMs: 25,
      })
      // Call 3: Knowledge Checks (5 diagnostic MCQs)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          knowledgeChecks: [1, 2, 3, 4, 5].map(n => ({
            id: `kc-1-${n}`,
            question: `Scenario check ${n}: What safeguard must a marketer apply before publishing AI copy?`,
            options: [
              'Verify facts and strip PII before prompting.',
              'Publish unedited AI stats immediately.',
              'Upload full customer lists to free chatbots.',
              'Ignore opt-out requirements on direct campaigns.',
            ],
            correctIndex: 0,
            explanation: 'Fact verification and PII redaction prevent hallucinations and POPIA breaches.',
            outcomeCode: 'MLO-1.1',
          })),
        }),
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        durationMs: 15,
      });

    const scaffold = await generateModuleScaffoldWithAI({
      brief: project.brief,
      modulePlan: project.curriculum.modules[0],
      allModules: project.curriculum.modules,
      outcomes: project.outcomes,
      assessments: project.assessments.items,
      sources: project.sources,
      previousModuleSummaries: ['Module 0: "Orientation" — Covered basics.'],
    });

    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls[0][0].prompt).toContain('EARLIER MODULES ALREADY AUTHORED');
    expect(scaffold.workplaceCaseStudies).toHaveLength(2);
    expect(scaffold.scenarios).toHaveLength(3);
    expect(scaffold.knowledgeChecks).toHaveLength(5);
    expect(validateModuleScenariosVariety(scaffold.scenarios).passed).toBe(true);
    expect(validateCaseStudyQualityContract(scaffold.workplaceCaseStudies[0]).passed).toBe(true);
  });
});
