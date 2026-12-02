import type { WorkflowStage } from '../types.js';

export interface MethodologyStageSpec {
  number: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12;
  title: string;
  summary: string;
  applicationStage: WorkflowStage;
}

export interface WorkflowToMethodologyMapping {
  workflowStage: WorkflowStage;
  workflowLabel: string;
  methodologyRangeLabel: string;
  methodologyStages: MethodologyStageSpec[];
  roleSummary: string;
}

export const METHODOLOGY_STAGES_V9: MethodologyStageSpec[] = [
  {
    number: 1,
    title: 'Workplace Need',
    summary: 'Identify the real workplace performance problem driving the course.',
    applicationStage: 1,
  },
  {
    number: 2,
    title: 'Problem & Root-Cause Analysis',
    summary: 'Investigate why the problem exists, not only its surface symptoms.',
    applicationStage: 1,
  },
  {
    number: 3,
    title: 'Research & Source Validation',
    summary: 'Gather and validate authoritative sources, regulatory frameworks, and reference material.',
    applicationStage: 1,
  },
  {
    number: 4,
    title: 'Target Audience & Readiness',
    summary: 'Confirm who the learners are and their existing knowledge, digital, and AI readiness.',
    applicationStage: 1,
  },
  {
    number: 5,
    title: 'Learning Design',
    summary: 'Define the instructional approach, curriculum structure, measurable outcomes, and strategy.',
    applicationStage: 2,
  },
  {
    number: 6,
    title: 'Module & Scenario Development',
    summary: 'Build structured module content and realistic, role-specific workplace scenarios.',
    applicationStage: 5,
  },
  {
    number: 7,
    title: 'Practical / Workplace Application',
    summary: 'Ensure learners can apply concepts and worked methods directly in their workplace roles.',
    applicationStage: 5,
  },
  {
    number: 8,
    title: 'Assessment & Diagnostics',
    summary: 'Confirm learning through pre-course diagnostics, knowledge checks, and summative assessments.',
    applicationStage: 4,
  },
  {
    number: 9,
    title: 'AI / Ethics / Compliance Review',
    summary: 'Verify AI responsibility, ethics, confidentiality, and statutory compliance requirements.',
    applicationStage: 6,
  },
  {
    number: 10,
    title: 'Accreditation Alignment',
    summary: 'Confirm alignment to any applicable accreditation or standards framework without inventing claims.',
    applicationStage: 6,
  },
  {
    number: 11,
    title: 'Quality Assurance',
    summary: 'Run the full 12-dimension QA audit and multi-role governance review before release.',
    applicationStage: 6,
  },
  {
    number: 12,
    title: 'LMS-Ready Output',
    summary: 'Finalise the course as a complete, branded, deployable LMS/SCORM and document package.',
    applicationStage: 7,
  },
];

export const WORKFLOW_TO_METHODOLOGY_MAP: WorkflowToMethodologyMapping[] = [
  {
    workflowStage: 1,
    workflowLabel: 'Stage 1 – Course Brief',
    methodologyRangeLabel: 'Methodology Stages 1–4',
    methodologyStages: METHODOLOGY_STAGES_V9.filter(s => s.number >= 1 && s.number <= 4),
    roleSummary:
      'Captures workplace need, root-cause analysis, validated sources, and target audience readiness.',
  },
  {
    workflowStage: 2,
    workflowLabel: 'Stage 2 – Curriculum',
    methodologyRangeLabel: 'Methodology Stage 5',
    methodologyStages: METHODOLOGY_STAGES_V9.filter(s => s.number === 5),
    roleSummary:
      'Defines learning design structure, topic preservation, module sequence, and notional duration.',
  },
  {
    workflowStage: 3,
    workflowLabel: 'Stage 3 – Outcomes',
    methodologyRangeLabel: 'Methodology Stage 5',
    methodologyStages: METHODOLOGY_STAGES_V9.filter(s => s.number === 5),
    roleSummary:
      'Translates learning design into measurable Bloom-taxonomy course and module outcomes.',
  },
  {
    workflowStage: 4,
    workflowLabel: 'Stage 4 – Assessments',
    methodologyRangeLabel: 'Methodology Stage 8',
    methodologyStages: METHODOLOGY_STAGES_V9.filter(s => s.number === 8),
    roleSummary:
      'Designs diagnostics, weighted knowledge/practical assessments, rubrics, and 3-way alignment.',
  },
  {
    workflowStage: 5,
    workflowLabel: 'Stage 5 – Learning Content',
    methodologyRangeLabel: 'Methodology Stages 6–7',
    methodologyStages: METHODOLOGY_STAGES_V9.filter(s => s.number === 6 || s.number === 7),
    roleSummary:
      'Authors module lessons, scenarios, case studies, worked examples, and practical workplace application.',
  },
  {
    workflowStage: 6,
    workflowLabel: 'Stage 6 – Quality Assurance',
    methodologyRangeLabel: 'Methodology Stages 9–11',
    methodologyStages: METHODOLOGY_STAGES_V9.filter(s => s.number >= 9 && s.number <= 11),
    roleSummary:
      'Evaluates AI/ethics/compliance accuracy, accreditation governance, and final QA readiness.',
  },
  {
    workflowStage: 7,
    workflowLabel: 'Stage 7 – Publish & Export',
    methodologyRangeLabel: 'Methodology Stage 12',
    methodologyStages: METHODOLOGY_STAGES_V9.filter(s => s.number === 12),
    roleSummary:
      'Produces complete, branded LMS-ready SCORM 1.2, Word, Print/PDF, and HTML deliverables.',
  },
];

export function getMethodologyMappingForStage(
  stage: WorkflowStage
): WorkflowToMethodologyMapping {
  return (
    WORKFLOW_TO_METHODOLOGY_MAP.find(item => item.workflowStage === stage) ||
    WORKFLOW_TO_METHODOLOGY_MAP[0]
  );
}
