import express from 'express';
import request from 'supertest';
import {
  Document,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SYSTEM_TEMPLATES } from '../src/data/templates.js';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { compactProjectForApi } from '../src/utils/apiClient.js';
import { getTrackedComplianceRequirements } from '../src/utils/complianceGovernance.js';
import { runStructuralAndConsistencyAudit } from '../src/utils/courseValidation.js';
import { buildMasterV9TemplateDocxDocument } from '../src/utils/masterV9TemplateDocx.js';
import { buildCourseProjectFromParsedTemplate } from '../src/utils/templateDocx.js';
import { computeAssessmentValidation } from '../src/utils/validationChecks.js';
import { COMPANY_A_ID, createInMemoryTenantEnv } from './helpers/testFixtures.js';

function p(text: string): Paragraph {
  return new Paragraph({ children: [new TextRun(text)] });
}

function boxTable(text: string): Table {
  const lines = text.split('\n');
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: 100, type: WidthType.PERCENTAGE },
            children: lines.map(line => p(line)),
          }),
        ],
      }),
    ],
  });
}

function dataTable(headers: string[], rows: string[][]): Table {
  const makeRow = (cells: string[]) =>
    new TableRow({
      children: cells.map(
        c =>
          new TableCell({
            width: { size: Math.floor(100 / headers.length), type: WidthType.PERCENTAGE },
            children: c.split('\n').map(line => p(line)),
          })
      ),
    });

  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [makeRow(headers), ...rows.map(makeRow)],
  });
}

async function buildPopulatedChemicalEngineersV9Docx(): Promise<Buffer> {
  const doc = new Document({
    sections: [
      {
        children: [
          p('eStudy South Africa'),
          p('MASTER COURSE GENERATION PROMPT'),
          p('– AI-Enhanced Universal Scalable Template'),
          boxTable(
            'Reference Course (Already Built)\nUse of Artificial Intelligence in Financial Literacy — benchmark only.'
          ),
          p('FINAL EXECUTION COMMAND'),
          p('Generate a complete, structured, industry-ready training programme for:'),
          boxTable('AI for Chemical Engineers'),
          p("Ensure the course aligns with eStudy South Africa's instructional design standards."),

          // SECTION 1
          p('1. IDENTIFY PROBLEM / CHALLENGE / DEVELOPMENT AREA'),
          p('1.1 Required Problem Statement'),
          p('Complete the following statement:'),
          boxTable(
            'This course addresses the inability of plant and process chemical engineers to systematically validate soft-sensor models, detect noisy historian telemetry, and govern LLM-assisted HAZOP workflows, resulting in suboptimal reactor yield, unverified control changes, and elevated process safety risk.'
          ),
          boxTable(
            'Example (Financial Literacy course):\n"This course addresses the inability of employees and consumers to effectively apply AI tools in personal and organisational financial management."'
          ),
          p('1.2 Root Cause Analysis'),
          p('Root causes of the problem:'),
          boxTable('Engineering curricula focus on first-principles thermodynamics without applied industrial ML diagnostics or model-drift governance.'),
          p('Process or system failures involved:'),
          boxTable('Uncalibrated DCS/SCADA historian exports, missing sensor fault reconciliation, and ad-hoc spreadsheet regressions.'),
          p('Skills or knowledge gaps:'),
          boxTable('Time-series feature engineering, overfitting detection under steady-state plant shifts, and critical verification of generative AI engineering calculations.'),
          p('Organisational or environmental constraints:'),
          boxTable('Air-gapped OT plant networks, strict HAZOP change-control sign-offs, and limited data-science support on shift.'),
          p('1.3 AI-Specific Considerations (NEW)'),
          p('AI literacy gap — what AI concepts are unknown to the target group?'),
          boxTable('Distinguishing statistical correlation from mechanistic mass/energy conservation and recognising LLM unit-conversion hallucinations.'),
          p('Data and digital readiness — what baseline digital skills are assumed?'),
          boxTable('Comfort with P&IDs, Excel/CSV process historian exports, and introductory Python/MATLAB scripting.'),
          p('Ethical or compliance risks introduced by AI use in this domain:'),
          boxTable('Unauthorised delegation of SIS/safety interlock decisions and leakage of proprietary catalyst formulations into public cloud LLMs.'),

          // SECTION 2
          p('2. SOURCES OF INFORMATION (RESEARCH LAYER)'),
          p('2.1 Reference Links (if available)'),
          boxTable(
            "Perry's Chemical Engineers' Handbook (9th Ed.) — Process Control & Data Reconciliation\nISA-88 / ISA-95 Batch & Enterprise-Control Standards (https://www.isa.org)\nSAIChE Professional Practice & Process Safety Guidelines"
          ),
          p('2.2 Industry / Regulatory Sources'),
          p('Specify the regulatory or standards framework applicable to this course:'),
          boxTable('OHSA Act 85 of 1993 (Major Hazard Installation Regulations), SANS 10108, ISO 9001, and POPIA'),
          p('2.3 AI & Technology Sources (NEW)'),
          p('AI tools or platforms used in this domain:'),
          boxTable('Python (scikit-learn, pandas), AspenTech/historian analytics sandboxes, and enterprise private LLM copilots'),
          p('Relevant AI ethics framework:'),
          boxTable('NIST AI Risk Management Framework (AI RMF 1.0) and UNESCO AI Ethics'),
          p('Industry case studies or use cases:'),
          boxTable(
            'Sasol Secunda Distillation Soft-Sensor Drift Case — Reconciling overhead composition predictions against lab GC assays\nBatch Reactor Thermal Runaway Alert Verification — Auditing anomaly scores before relief-valve set-point review'
          ),

          // SECTION 3
          p('3. COURSE STRUCTURE'),
          p('3.1 Course Details'),
          dataTable(
            ['Field', 'Your Input'],
            [
              ['Course Name', 'AI for Chemical Engineers'],
              ['Course Code / ID', 'CHM-AI-401'],
              ['Industry / Domain', 'Chemical & Process Engineering'],
              ['Target Role Group', 'Process Engineers, Plant Production Engineers, Process Control Specialists'],
              ['AI Integration Level', 'Core — Applied industrial ML & verified LLM engineering copilots'],
              ['Accreditation / Qualification / Standards Alignment (if applicable)', 'ECSA CPD validation pending (To Be Confirmed)'],
              ['Language(s)', 'English (South African Context)'],
              ['Estimated Duration', '12 hours'],
            ]
          ),
          p('3.2 Course Overview'),
          p('Purpose of the course:'),
          boxTable('Equip chemical engineers to design, validate, and safely deploy machine learning models and AI engineering assistants within regulated continuous and batch processing plants.'),
          p('Workplace relevance:'),
          boxTable('Modern South African petrochemical and specialty chemical plants generate continuous historian streams that require rigorous AI-assisted monitoring without compromising process safety.'),
          p('Expected performance improvement:'),
          boxTable('Reduce unverified soft-sensor drift incidents by improving model validation rigor, energy-balance cross-checks, and auditable Management of Change (MOC) documentation.'),
          p('AI or technology angle of this course:'),
          boxTable('Combines physics-constrained ML soft sensors, time-series anomaly detection, and strict human-in-the-loop verification protocols for LLM engineering prompts.'),

          p('3.3 About the Course'),
          p('What the course covers:'),
          boxTable('Process historian cleaning, mass/energy balance feature validation, soft-sensor regression & drift monitoring, AI-assisted HAZOP preparation, and plant AI governance.'),
          p("Why it is important in today's AI-enabled workplace:"),
          boxTable('AI tools accelerate root-cause triage and process optimisation, yet unverified predictions in hazardous chemical operations create severe safety and compliance liabilities.'),
          p('How it improves job performance:'),
          boxTable('Engineers transition from manual spreadsheet troubleshooting to structured, physics-verified predictive workflows integrated into daily shift handovers.'),

          p('3.4 Benefits of the Course'),
          dataTable(
            ['Organisational Benefits', 'Employee Benefits', 'Risk Reduction'],
            [
              [
                'Higher asset uptime and early fouling/catalyst-deactivation detection',
                'Practical mastery of Python & industrial AI workflows on plant data',
                'Prevents unverified AI recommendations from bypassing HAZOP/MOC gates',
              ],
              [
                'Standardised AI validation protocols across shifts and sites',
                'Stronger cross-functional collaboration with OT/control teams',
                'Protects proprietary process IP and POPIA personnel shift records',
              ],
            ]
          ),

          p('3.5 Course Description'),
          p('Scope of learning:'),
          boxTable('Four integrated modules spanning foundational process data AI literacy, soft-sensor modelling, workplace & HAZOP scenarios, and MOC rollout governance.'),
          p('Key competencies developed:'),
          boxTable(
            'Validate process historian datasets against mass and energy balance constraints\nDesign and benchmark soft-sensor regression models with out-of-time cross-validation\nAudit AI-generated HAZOP guideword prompts and thermodynamic calculations for hallucinations\nImplement Management of Change (MOC) governance and drift-monitoring alerts for plant AI tools'
          ),
          p('Real workplace application:'),
          boxTable('Engineers execute a live distillation column soft-sensor audit and author an MOC-compliant AI deployment checklist for their unit.'),
          p('AI-specific skills built in this course:'),
          boxTable('Physics-informed feature engineering, model drift diagnostics, and structured prompt verification for chemical engineering equations.'),

          p('3.6 Target Audience'),
          p('Job roles:'),
          boxTable('Process Engineers, Junior Plant Engineers, Process Control Engineers'),
          p('Departments:'),
          boxTable('Process Operations, Technical Services, Process Safety & Control'),
          p('Experience level:'),
          boxTable('Intermediate (2–7 years plant or design engineering experience)'),
          p('AI familiarity assumed:'),
          p('Select the AI familiarity level that applies, and explain the expected learner capability at that level:'),
          p('NONE   No assumed prior AI knowledge.'),
          p('BASIC   General awareness or limited experience using common AI-enabled tools.'),
          p('INTERMEDIATE   Regular workplace use of AI tools with some ability to evaluate outputs, understand limitations and apply responsible use.'),
          p('ADVANCED   Substantial professional AI experience, including the ability to evaluate, configure, integrate or optimise AI-enabled workflows where relevant.'),
          boxTable('INTERMEDIATE — Learners use spreadsheets/scripting regularly and understand basic statistics, with foundational awareness of common AI tools requiring engineering verification.'),

          p('3.7 Prerequisites'),
          p('Required knowledge:'),
          boxTable('Undergraduate chemical engineering fundamentals (mass/energy balances, unit operations, basic statistics).'),
          p('Required experience:'),
          boxTable('At least 1 year working with P&IDs, operating envelopes, or plant historian trends.'),
          p('Tool / system familiarity:'),
          boxTable('Excel/CSV data analysis and introductory Python syntax.'),
          p('Digital literacy minimum:'),
          boxTable('Ability to manipulate tabular historian exports and run guided notebook scripts.'),

          p('3.8 Pre-Course Diagnostic Questions'),
          p('Provide 5–10 questions to assess current knowledge and awareness. Include at least 2 questions related to AI or technology readiness.'),
          boxTable(
            '1. How do you detect a frozen thermocouple or drifting DP transmitter before training a regression model?\n2. Why does random k-fold cross-validation overstate soft-sensor accuracy on autocorrelated time-series plant data?\n3. Which mass or energy balance conservation checks catch physically impossible AI predictions?\n4. [AI Readiness] Explain the difference between model training loss and out-of-sample production drift.\n5. [AI Readiness] Give one risk of pasting proprietary P&ID excerpts into a public generative AI tool.\n6. When should an AI recommendation require formal Management of Change (MOC) sign-off before DCS setpoint adjustment?'
          ),

          p('3.9 Module Overview Table (Minimum 3 Modules)'),
          dataTable(
            ['#', 'Module Title', 'Purpose', 'Key Skills'],
            [
              [
                '1',
                'Foundational Process Data & AI Literacy',
                'Establish data hygiene, physical conservation checks, and AI demystification for chemical plants',
                'Historian cleaning, Mass-balance reconciliation, AI capabilities & limits',
              ],
              [
                '2',
                'Soft Sensors, Predictive Diagnostics & Scenarios',
                'Build and stress-test predictive models and diagnose realistic plant AI failure cases',
                'Time-series validation, Soft-sensor calibration, Hallucination auditing',
              ],
              [
                '3',
                'Plant Rollout, MOC Integration & Governance',
                'Translate pilot models into auditable plant procedures and continuous drift monitoring',
                'MOC checklists, Drift thresholds, Human-in-the-loop governance',
              ],
              [
                '4',
                'Safety Interlocks & HAZOP AI Verification',
                'Verify AI-assisted HAZOP preparation without delegating safety-critical SIL engineering judgement',
                'HAZOP prompt verification, SIL boundary protection, MHI compliance',
              ],
            ]
          ),

          // SECTION 4
          p('4. MODULE STRUCTURE'),
          p('MODULE 1: FOUNDATIONAL PROCESS DATA & AI LITERACY'),
          p('4.1.1 Core Content Requirements'),
          p('Definition of the problem area:'),
          boxTable('Industrial chemical plants rely on noisy sensor streams where statistical models trained without conservation-law checks fail during grade transitions or fouling.'),
          p('Workplace context:'),
          boxTable('Continuous distillation trains, catalytic reactors, and utility steam headers operating 24/7 under shift handover teams.'),
          p('Core concepts and terminology:'),
          boxTable(
            'Soft Sensor: Virtual inferencing model predicting hard-to-measure lab quality from online temperatures and pressures\nData Reconciliation: Adjusting measured flowrates within uncertainty bounds to satisfy steady-state mass balances\nCovariate Shift: Operating regime change where plant feed composition moves outside historical training bounds'
          ),
          p('Causes and contributing factors:'),
          boxTable('Sensor fouling, unrecorded valve maintenance, compression deadbands in plant historians, and lack of metadata tagging.'),
          p('Early warning signs or indicators:'),
          boxTable('Rising mass-balance closure error (>3%), flatlined historian tags, and widening residual bias against lab GC samples.'),
          p('Organisational impact:'),
          boxTable('Off-spec product rework, excess reboiler steam consumption, and operator distrust of digital dashboards.'),
          p('4.1.2 AI Literacy Foundation (NEW)'),
          p('What AI is and is not (demystification):'),
          boxTable('ML models approximate empirical patterns within observed operating envelopes; they do not enforce conservation of mass or energy unless explicitly constrained.'),
          p('How AI is used in this specific domain:'),
          boxTable('Soft sensors for overhead purity, compressor surge early-warning classifiers, and private LLM search across SOPs and incident logs.'),
          p('Key AI tools relevant to this course:'),
          boxTable('scikit-learn PLS/Gradient Boosting pipelines, pandas time-series resampling, and internal enterprise RAG copilots.'),
          p('Responsible and ethical AI use principles:'),
          boxTable('Mandatory conservation checks, transparent uncertainty intervals, and zero unverified setpoint writes to live DCS controllers.'),
          boxTable(
            'Financial Literacy Example:\nModule 1 covered: What is AI? AI in personal finance...'
          ),

          p('MODULE 2: SOFT SENSORS, PREDICTIVE DIAGNOSTICS & SCENARIOS'),
          p('4.2.1 Tools, Techniques & Procedures'),
          p('Tools and techniques relevant to this role:'),
          boxTable('Walk-forward time-series validation, PLS/XGBoost soft sensors, residual control charts, and structured engineering calculation verification.'),
          p('Step-by-step workplace procedures:'),
          boxTable(
            '1. Extract synchronised historian tags and remove maintenance/startup periods.\n2. Run mass-balance closure filter.\n3. Split chronologically (train/validation/out-of-time test).\n4. Verify predictions against first-principles sensitivity curves.'
          ),
          p('Role responsibilities (manager vs employee):'),
          boxTable('Process Engineer owns physical validation and model assumptions; Technical Manager approves pilot trials and MOC sign-off boundaries.'),
          p('Communication approaches:'),
          boxTable('Present parity plots, RMSE in engineering units (degC / mol%), and failure boundaries to board operators during handover.'),
          p('Support mechanisms available:'),
          boxTable('Plant Process Control Specialist, Lab Quality Assurance leads, and Engineering Standards Committee.'),

          p('4.2.2 Workplace Scenarios (Minimum 3–5 Required)'),
          boxTable(
            'Scenario 1: Distillation Overhead Soft-Sensor Drift — Situation: Column overhead purity predictor diverges from lab GC by 2.4 mol% after feed tray fouling. Challenge: Operators want to switch off the advisory loop immediately. Decision point: Isolate drifted DP transmitter inputs vs retrain blindly on fouled data. Debrief: Diagnose sensor bias first and gate retraining under MOC.\nScenario 2: Historian Compression Masking Compressor Surge — Situation: Archive deadband hides high-frequency pressure oscillations. Decision point: Request raw high-frequency DCS buffer before modelling.\nScenario 3: Grade Transition Extrapolation — Situation: Polymer melt-index model extrapolates linearly on an unseen catalyst batch. Decision point: Trigger out-of-envelope confidence flag and revert to lab sampling.'
          ),
          p('4.2.3 AI Application Scenarios (NEW)'),
          boxTable(
            'Financial Literacy Example:\nScenario: A learner uses an AI budgeting tool...'
          ),
          boxTable(
            'AI Scenario 1: LLM Heat-Exchanger LMTD Unit Hallucination — Situation: An AI assistant outputs shell-and-tube area using mixed kJ/h and kW units, under-sizing the exchanger by 3.6x. Decision point: Learner executes independent dimensional check and rejects the faulty calculation.\nAI Scenario 2: Anomaly Classifier Alert Overload — Situation: Uncalibrated vibration classifier floods control room alarms during normal pump switchover. Decision point: Calibrate operating-state conditioning and human escalation rules.'
          ),

          p('MODULE 3: PLANT ROLLOUT, MOC INTEGRATION & GOVERNANCE'),
          p('4.3.1 Implementation Requirements'),
          p('Implementation strategies:'),
          boxTable('Shadow-mode advisory deployment for 30 days alongside existing lab checks before operational reliance.'),
          p('Workplace rollout methods:'),
          boxTable('Unit-by-unit pilot with operator briefing packs, shadow KPI tracking, and MOC Gate-2 sign-off.'),
          p('Monitoring and evaluation approach:'),
          boxTable('Weekly MAE tracking vs lab assays, false-alarm rate logging, and quarterly recalibration reviews.'),
          p('Continuous improvement practices:'),
          boxTable('Post-turnaround baseline resets and operator feedback capture during shift handovers.'),
          p('4.3.2 Mandatory Deliverables'),
          boxTable(
            'Chemical Plant AI Soft-Sensor 30-Day Shadow Rollout Checklist\nMOC-Aligned Operator Briefing & Escalation Framework\nProcess Safety, IP & POPIA Risk Compliance Register'
          ),
          p('4.3.3 AI Governance & Continuous Learning (NEW)'),
          p('How learners stay current with AI developments in this domain:'),
          boxTable('Quarterly SAIChE/AIChE process analytics bulletins and internal model post-mortem reviews.'),
          p('Organisational AI policy or governance framework:'),
          boxTable('Internal Engineering Digital Governance Standard & Management of Change (MOC) procedure.'),
          p('Feedback loop — how AI tool performance is reviewed:'),
          boxTable('Automated residual alerts routed to the unit Process Engineer with mandatory monthly drift audit sign-off.'),

          p('MODULE 4: SAFETY INTERLOCKS & HAZOP AI VERIFICATION'),
          p('Examine how LLM assistants support pre-HAZOP node checklist preparation while prohibiting automated SIL/LOPA rating changes without accredited PHA team sign-off under OHSA Major Hazard Installation regulations.'),

          // SECTION 5
          p('5. LEARNING DESIGN REQUIREMENTS'),
          p('5.2 AI-Enhanced Learning Design (NEW)'),
          p('Interactive AI tool demonstrations or simulations:'),
          boxTable('Interactive notebook comparing uncleaned vs reconciled distillation column soft-sensor residuals.'),
          p('Prompt engineering exercises (if applicable):'),
          boxTable('Structured thermodynamic & HAZOP prompt template requiring units, basis, and boundary conditions.'),
          p('AI output evaluation tasks — learners critique AI-generated content:'),
          boxTable('Learners audit and correct three flawed AI-generated mass balance and pump-head calculations.'),
          p('Human-AI collaboration activities:'),
          boxTable('Paired engineer + AI drafting of a pre-HAZOP deviation table followed by independent manual verification.'),

          p('5.3 Assessment Design'),
          dataTable(
            ['Assessment Type', 'Description', 'When', 'Weighting'],
            [
              ['Pre-Course Diagnostic', 'Baseline chemical data & AI readiness check', 'Before Module 1', 'Ungraded'],
              ['Module Knowledge Checks', 'Per-module scenario & verification quiz (5+ questions)', 'End of each module', 'Formative'],
              ['Practical Application Task', 'Audit plant soft-sensor dataset, detect drift & complete MOC checklist', 'After Module 2', '40%'],
              ['Final Assessment', 'Summative case examination across all modules & HAZOP governance', 'After Module 3', '60% (Pass mark: 75%)'],
              ['Post-Course Reflection', '30-day plant workflow verification commitment', 'After completion', 'Ungraded'],
            ]
          ),

          // SECTION 6
          p('6. ETHICS, COMPLIANCE & AI RESPONSIBILITY'),
          p('6.1 Core Ethics Requirements'),
          p('Confidentiality requirements relevant to this domain:'),
          boxTable('Strict protection of proprietary catalyst recipes, P&ID schematics, and batch operating conditions.'),
          p('Data privacy principles:'),
          boxTable('POPIA compliance when operator shift IDs or disciplinary handover logs appear in maintenance datasets.'),
          p('Ethical workplace behaviour standards:'),
          boxTable('Honest reporting of model uncertainty and never suppressing adverse sensor residual trends.'),
          p('Psychological safety considerations:'),
          boxTable('Blameless reporting when operators override flawed AI advisories based on field observations.'),
          p('Responsible decision-making principles:'),
          boxTable('Safety and environmental containment always supersede short-term throughput optimisation suggestions.'),
          p('Accountability in workplace actions:'),
          boxTable('Named licensed engineer retains full legal accountability for any signed MOC or control change.'),

          p('6.2 AI Ethics & Responsible AI (NEW — MANDATORY)'),
          p('Bias and fairness — how AI bias may affect outcomes in this domain:'),
          boxTable('Historical sampling bias toward steady-state summer operation under-represents winter startup and upset regimes.'),
          p('Transparency — when and how to disclose AI use:'),
          boxTable('Every AI-drafted HAZOP worksheet or soft-sensor advisory must carry an explicit "AI-Assisted — Engineer Verified" stamp.'),
          p('Human oversight — decisions that must never be fully delegated to AI:'),
          boxTable('SIS safety interlocks, pressure-relief sizing, emergency shutdowns, and environmental discharge limits.'),
          p('Data sovereignty and consent — who owns the data AI processes:'),
          boxTable('Plant historian telemetry and engineering IP remain strictly on enterprise-controlled storage with zero external LLM training retention.'),
          p('AI and job displacement — honest framing for learners:'),
          boxTable('AI automates repetitive historian wrangling and initial draft checks while elevating engineers toward higher-order safety and process optimisation judgement.'),
          p('Applicable AI governance framework:'),
          boxTable('NIST AI RMF 1.0 aligned with internal Plant MOC Governance'),
          boxTable(
            'Financial Literacy Example:\nLearners were taught: AI financial tools may reflect historical bias in credit scoring...'
          ),

          // SECTION 7
          p('7. OUTPUT FORMAT RULES'),
          p('7.4 Accessibility & Inclusivity'),
          p('Reading level appropriate for target audience:'),
          boxTable('NQF Level 7–8 Professional Engineering English — concise, quantitative, plain-language explanations of ML concepts'),
          p('7.5 Accreditation & Standards Alignment (NEW)'),
          p('Accreditation / Standards Body:'),
          boxTable('ECSA (Engineering Council of South Africa) — CPD validation To Be Confirmed'),
          p('Qualification / Programme / Unit Standard:'),
          boxTable('To Be Confirmed — internal non-credit-bearing CPD short course pending formal validation'),
          p('NQF Level:'),
          boxTable('NQF Level 8'),
          p('Accreditation / Standards Requirements:'),
          boxTable('Requires SME/Stakeholder Validation for final CPD credit allocation prior to external ECSA submission.'),
          p('Required Learning Structure:'),
          boxTable('Knowledge Modules, Practical Skill Modules (soft-sensor lab) and Workplace MOC Integration'),
          p('Assessment Requirements:'),
          boxTable('Summative final assessment (75% pass mark) plus verified practical soft-sensor audit rubric (40% weighting)'),

          // SECTION 8
          p('8. FINAL OUTPUT REQUIREMENT'),
          p('8.1 Quality Assurance Checklist'),
          p('Before submitting for LMS deployment, confirm all of the following:'),
          p('All [INSERT: ...] fields have been replaced with course-specific content'),
          boxTable('Peer technical QA completed by Senior Process Control Engineer; ECSA CPD points marked To Be Confirmed until governance board review.'),

          // SECTION 9
          p('9. CUSTOMISATION GUIDE FOR NEW COURSES (NEW)'),
          dataTable(
            ['Template Section', 'What Changes Per Course', 'Your Notes'],
            [
              ['1. Problem Statement', 'Industry context, target group, operational impact', 'Focus on continuous & batch reactor sensor drift'],
              ['6. Ethics', 'Domain-specific risks, AI bias context, data laws', 'Protect catalyst IP & prohibit automated SIL overrides'],
            ]
          ),
          p('9.1 Courses Built Using This Template'),
          dataTable(
            ['Course Title', 'Industry', 'Date Built', 'Version'],
            [
              ['Use of Artificial Intelligence in Financial Literacy', 'Financial Services', '2025', 'v1.0 — BENCHMARK'],
              ['AI for Chemical Engineers', 'Chemical & Process Engineering', '2026', 'v1.0'],
            ]
          ),

          p('END OF MASTER PROMPT TEMPLATE v9.0'),
        ],
      },
    ],
  });

  return Packer.toBuffer(doc);
}

async function buildPartialChemicalEngineersV9Docx(): Promise<Buffer> {
  const doc = new Document({
    sections: [
      {
        children: [
          p('MASTER COURSE GENERATION PROMPT'),
          p('3.1 Course Details'),
          dataTable(
            ['Field', 'Your Input'],
            [
              ['Course Name', 'AI for Chemical Engineers (Baseline Brief)'],
              ['Course Code / ID', 'CHM-101'],
              ['Industry / Domain', 'Chemical Engineering'],
              ['Target Role Group', 'Plant Engineers'],
              ['AI Integration Level', 'Optional'],
              ['Accreditation / Qualification / Standards Alignment (if applicable)', 'To Be Confirmed'],
              ['Language(s)', 'English'],
              ['Estimated Duration', 'To Be Confirmed'],
            ]
          ),
          p('3.2 Course Overview'),
          p('Purpose of the course:'),
          boxTable('Introduce practical machine learning verification concepts for chemical process teams.'),
          p('5.3 Assessment Design'),
          dataTable(
            ['Assessment Type', 'Description', 'When', 'Weighting'],
            [
              ['Practical Application Task', 'Plant data check', 'After Module 2', 'To Be Confirmed'],
              ['Final Assessment', 'End-of-course evaluation', 'After Module 3', 'To Be Confirmed'],
            ]
          ),
          p('7.5 Accreditation & Standards Alignment (NEW)'),
          p('Accreditation / Standards Body:'),
          boxTable('To Be Confirmed'),
          p('NQF Level:'),
          boxTable('To Be Confirmed'),
          p('END OF MASTER PROMPT TEMPLATE v9.0'),
        ],
      },
    ],
  });
  return Packer.toBuffer(doc);
}

function createTestApp() {
  const env = createInMemoryTenantEnv();
  const app = express();
  app.use(express.json({ limit: '6mb' }));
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

describe('Complete v9.0 Word Template Import & 7-Stage Population Integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('extracts Sections 1-9 + 5.3 Assessments from a populated v9.0 .docx, populates all 7 stages, persists, passes QA & runs Stage 5 Course Intro AI cleanly', async () => {
    const { app } = createTestApp();
    const docxBuffer = await buildPopulatedChemicalEngineersV9Docx();
    const base64Data = docxBuffer.toString('base64');

    // 1. Parse uploaded Word .docx via real backend parser endpoint
    const parseRes = await request(app)
      .post('/api/v2/templates/parse-filled')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        fileName: 'AI-for-Chemical-Engineers-v9.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        base64Data,
        template: SYSTEM_TEMPLATES[0],
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
      });

    expect(parseRes.status).toBe(200);
    expect(parseRes.body.success).toBe(true);
    expect(parseRes.body.mode).toBe('structured');
    expect(parseRes.body.populatedStages).toEqual(expect.arrayContaining([1, 2, 3, 4, 5, 6, 7]));

    // 2. Build complete 7-stage CourseProject & save to backend course store
    const outcome = buildCourseProjectFromParsedTemplate({
      data: parseRes.body,
      matchedTemplate: SYSTEM_TEMPLATES[0],
      fileName: 'AI-for-Chemical-Engineers-v9.docx',
    });

    const saveRes = await request(app)
      .post('/api/v2/courses')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project: outcome.project });

    expect(saveRes.status).toBe(201);
    expect(saveRes.body.success).toBe(true);

    const savedCourseId = saveRes.body.course?.id || outcome.project.id;

    // 3. Reload persisted course from backend to verify persistence fidelity
    const listRes = await request(app)
      .get('/api/v2/courses')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID);

    expect(listRes.status).toBe(200);
    const loaded = (listRes.body.courses || []).find((c: any) => c.id === savedCourseId);
    expect(loaded).toBeTruthy();

    // Stage 1 assertions (including previously missed 3.3, 3.4, 3.5, 3.6 AI familiarity, 3.7, 3.8, 6.x, 7.5, 8, 9)
    expect(loaded.brief.title).toBe('AI for Chemical Engineers');
    expect(loaded.brief.code).toBe('CHM-AI-401');
    expect(loaded.brief.industryDomain).toBe('Chemical & Process Engineering');
    expect(loaded.brief.estimatedDuration).toBe('12 hours');
    expect(loaded.brief.aiIntegrationMode).toBe('core');
    expect(loaded.brief.templateFieldValues.aiEraRelevance).toContain('hazardous chemical operations');
    expect(loaded.brief.templateFieldValues.jobPerformanceImpact).toContain('physics-verified predictive workflows');
    expect(loaded.brief.templateFieldValues.benefitsSummary).toContain('Higher asset uptime');
    expect(loaded.brief.templateFieldValues.keyCompetenciesDeveloped).toContain('mass and energy balance constraints');
    expect(loaded.brief.templateFieldValues.aiFamiliarityLevel).toContain('INTERMEDIATE');
    expect(loaded.brief.templateFieldValues.prerequisiteExperience).toContain('P&IDs');
    expect(loaded.brief.templateFieldValues.prerequisiteToolsSystems).toContain('Python syntax');
    expect(loaded.brief.templateFieldValues.digitalLiteracyMinimum).toContain('historian exports');
    expect(loaded.brief.templateFieldValues.preCourseDiagnosticQuestions).toContain('frozen thermocouple');
    expect(loaded.brief.templateFieldValues.privacyGovernanceNotes).toContain('POPIA compliance');
    expect(loaded.brief.templateFieldValues.aiResponsibleUseNotes).toContain('AI-Assisted — Engineer Verified');
    expect(loaded.brief.templateFieldValues.aiEnhancedActivities).toContain('pump-head calculations');
    expect(loaded.brief.templateFieldValues.benchmarkQaNotes).toContain('Senior Process Control Engineer');
    expect(loaded.brief.templateFieldValues.customisationPlanningNotes).toContain('reactor sensor drift');
    expect(loaded.brief.templateFieldValues.customisationPlanningNotes).not.toContain('Financial Literacy');
    expect(loaded.brief.saCompliance.accreditationDisclaimerAccepted).toBe(false);

    // Sources extracted from Section 2
    expect(loaded.sources.length).toBeGreaterThanOrEqual(4);
    expect(loaded.sources.every((s: any) => s.verificationStatus === 'NEEDS REVIEW')).toBe(true);
    expect(loaded.sources.some((s: any) => s.referenceOrUrl === 'https://www.isa.org')).toBe(true);

    // Stage 2 Curriculum assertions (4 modules including custom Module 4)
    expect(loaded.curriculum.modules).toHaveLength(4);
    expect(loaded.curriculum.modules[0].title).toBe('Foundational Process Data & AI Literacy');
    expect(loaded.curriculum.modules[3].title).toBe('Safety Interlocks & HAZOP AI Verification');
    expect(loaded.curriculum.modules.every((m: any) => m.lessons.length > 0)).toBe(true);

    // Stage 3 Outcomes assertions
    expect(loaded.outcomes.courseOutcomes.length).toBeGreaterThanOrEqual(4);
    expect(loaded.outcomes.moduleOutcomes.length).toBeGreaterThanOrEqual(4);

    // Stage 4 Assessments assertions (3.8 Diagnostics + 5.3 Table)
    expect(loaded.assessments.passRequirementPercent).toBe(75);
    expect(loaded.assessments.practicalWeightPercent).toBe(40);
    expect(loaded.assessments.knowledgeWeightPercent).toBe(60);
    expect(loaded.assessments.thresholdsConfirmed).toBe(true);
    expect(loaded.assessments.items.some((it: any) => /Diagnostic/i.test(it.title) && it.promptOrQuestion.includes('thermocouple'))).toBe(true);
    expect(loaded.assessments.items.some((it: any) => it.type === 'practical_task' && it.weightingPercent === 40)).toBe(true);
    expect(loaded.assessments.items.some((it: any) => /Final Assessment/i.test(it.title) && it.weightingPercent === 60)).toBe(true);
    expect(loaded.assessments.items.some((it: any) => it.type === 'reflection' && it.weightingPercent === 0)).toBe(true);

    const assessValidation = computeAssessmentValidation(loaded);
    expect(assessValidation.status).toBe('aligned');
    expect(assessValidation.issues).toEqual([]);

    // Stage 5 Learning Content assertions (preserving exact authored wording from Section 4)
    expect(loaded.content.modules).toHaveLength(4);
    expect(loaded.content.modules[0].lessons[0].keyTerminology.some((k: any) => k.term === 'Soft Sensor')).toBe(true);
    expect(loaded.content.modules[1].scenarios.some((s: any) => s.contextType === 'Workplace' && s.title.includes('Distillation Overhead Soft-Sensor Drift'))).toBe(true);
    expect(loaded.content.modules[1].scenarios.some((s: any) => s.contextType === 'AI Application' && s.title.includes('LMTD Unit Hallucination'))).toBe(true);
    expect(loaded.content.modules[1].scenarios.some((s: any) => s.situation.includes('budgeting tool'))).toBe(false);
    expect(loaded.content.modules[2].summary).toContain('30-Day Shadow Rollout Checklist');
    expect(loaded.content.modules[3].lessons[0].explanation).toContain('SIL/LOPA');

    // Stage 6 QA & Anti-Fabrication assertions
    const qaAudit = runStructuralAndConsistencyAudit(loaded);
    expect(qaAudit.unresolvedPlaceholders).toEqual([]);
    expect(qaAudit.assessmentValidation.status).toBe('aligned');

    const complianceChecks = getTrackedComplianceRequirements(loaded);
    const finBench = complianceChecks.find(c => c.key === 'financialLiteracyBenchmark');
    expect(finBench?.status).toBe('not_applicable');
    const popiaCheck = complianceChecks.find(c => c.key === 'popiaGdpr');
    expect(popiaCheck?.status).toBe('confirmed');

    // Stage 7 Round-trip DOCX export renders cleanly without errors
    const reExportedDoc = buildMasterV9TemplateDocxDocument(SYSTEM_TEMPLATES[0], loaded);
    const reExportedBuf = await Packer.toBuffer(reExportedDoc);
    expect(reExportedBuf.byteLength).toBeGreaterThan(10_000);

    // 4. Run Stage 5 "Draft Course Introduction with AI" using imported project (verifying no "Missing project payload.")
    const aiSpy = vi.spyOn(aiRouter, 'execute').mockResolvedValue({
      text: JSON.stringify({
        whyThisMatters:
          'Refinery and chemical plant engineers increasingly encounter ML soft sensors and LLM engineering assistants where unverified unit or drift errors directly impact process safety.',
        intendedLearners:
          'Process Engineers, Plant Production Engineers, and Process Control Specialists working with continuous or batch historians.',
        prerequisitesSummary:
          'Undergraduate mass/energy balances, 1+ year P&ID experience, and introductory Python/CSV familiarity.',
        outcomesOverview:
          'Graduates validate historian datasets against conservation laws, benchmark soft sensors out-of-time, and govern HAZOP AI prompts under MOC.',
        structureRoadmap:
          'Four progressive modules move from process data hygiene and conservation checks to soft-sensor validation, MOC rollout, and SIL/HAZOP safeguards.',
        assessmentOverview:
          'Assessed via ungraded diagnostics, formative module checks, a 40% practical soft-sensor audit, and a 60% final case examination (75% pass mark).',
      }),
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      failoverUsed: false,
      durationMs: 32,
    });

    const introRes = await request(app)
      .post('/api/v2/content/generate-course-intro')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project: compactProjectForApi(loaded),
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
      });

    expect(aiSpy).toHaveBeenCalledTimes(1);
    expect(introRes.status).toBe(200);
    expect(introRes.body.success).toBe(true);
    expect(introRes.body.courseIntroduction).toMatchObject({
      whyThisMatters: expect.stringContaining('ML soft sensors'),
      intendedLearners: expect.stringContaining('Process Engineers'),
      prerequisitesSummary: expect.stringContaining('P&ID'),
      outcomesOverview: expect.stringContaining('conservation laws'),
      structureRoadmap: expect.stringContaining('Four progressive modules'),
      assessmentOverview: expect.stringContaining('75% pass mark'),
    });

    // 5. Verify failing intro generation returns 502 and leaves saved DB project intact
    aiSpy.mockRejectedValueOnce(new Error('Upstream Groq capacity timeout'));
    const failIntroRes = await request(app)
      .post('/api/v2/content/generate-course-intro')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project: compactProjectForApi(loaded),
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
      });
    expect(failIntroRes.status).toBeGreaterThanOrEqual(500);
    expect(failIntroRes.body.success).toBe(false);

    const postFailList = await request(app)
      .get('/api/v2/courses')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID);
    expect(postFailList.status).toBe(200);
    const postFailCourse = (postFailList.body.courses || []).find((c: any) => c.id === savedCourseId);
    expect(postFailCourse?.content?.modules).toHaveLength(4);
  });

  it('handles partial v9.0 Word uploads with To Be Confirmed fields cleanly without fabricating accreditation or pass marks', async () => {
    const { app } = createTestApp();
    const partialBuf = await buildPartialChemicalEngineersV9Docx();

    const parseRes = await request(app)
      .post('/api/v2/templates/parse-filled')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        fileName: 'Partial-ChemEng-v9.docx',
        base64Data: partialBuf.toString('base64'),
        template: SYSTEM_TEMPLATES[0],
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
      });

    expect(parseRes.status).toBe(200);
    expect(parseRes.body.success).toBe(true);

    const outcome = buildCourseProjectFromParsedTemplate({
      data: parseRes.body,
      matchedTemplate: SYSTEM_TEMPLATES[0],
      fileName: 'Partial-ChemEng-v9.docx',
    });

    expect(outcome.project.brief.title).toBe('AI for Chemical Engineers (Baseline Brief)');
    expect(outcome.project.brief.fieldStatuses.nqfLevel).toBe('to_be_confirmed');
    expect(outcome.project.brief.fieldStatuses.setaSaqaQcto).toBe('to_be_confirmed');
    expect(outcome.project.brief.saCompliance.nqfLevel).toBe('');
    expect(outcome.project.brief.saCompliance.setaName).toBe('');
    expect(outcome.project.assessments.items.length).toBeGreaterThanOrEqual(2);
    expect(outcome.project.assessments.thresholdsConfirmed).toBe(false);
    expect(computeAssessmentValidation(outcome.project).status).toBe('aligned');

    // Stage 5 Course Intro generation must still receive valid project payload cleanly
    vi.spyOn(aiRouter, 'execute').mockResolvedValue({
      text: JSON.stringify({
        whyThisMatters: 'Supports safe engineering validation of ML workflows.',
        intendedLearners: 'Plant Engineers.',
        prerequisitesSummary: 'To Be Confirmed with engineering lead.',
        outcomesOverview: 'Baseline process data verification capabilities.',
        structureRoadmap: 'Modular progression pending full curriculum sign-off.',
        assessmentOverview: 'Practical and final assessments proposed; thresholds To Be Confirmed.',
      }),
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      failoverUsed: false,
      durationMs: 20,
    });

    const introRes = await request(app)
      .post('/api/v2/content/generate-course-intro')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project: compactProjectForApi(outcome.project),
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
      });

    expect(introRes.status).toBe(200);
    expect(introRes.body.success).toBe(true);
    expect(introRes.body.courseIntroduction.whyThisMatters).toBeTruthy();
  });
});
