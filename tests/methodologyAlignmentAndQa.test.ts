import { describe, expect, it } from 'vitest';
import {
  getMethodologyMappingForStage,
  METHODOLOGY_STAGES_V9,
  WORKFLOW_TO_METHODOLOGY_MAP,
} from '../src/data/methodologyAlignment.js';
import { runStructuralAndConsistencyAudit } from '../src/utils/courseValidation.js';
import {
  runDomainQualityChecks,
  runPedagogicalAndQualityChecks,
} from '../src/utils/validationChecks.js';
import { buildSampleCourseProject } from './helpers/testFixtures.js';

describe('7-Stage Workflow to 12-Stage v9.0 Methodology Alignment & QA Coverage', () => {
  it('maps all 7 authoring stages cleanly to the 12 Section 1.4 methodology stages without extra nav stages', () => {
    expect(WORKFLOW_TO_METHODOLOGY_MAP).toHaveLength(7);
    expect(METHODOLOGY_STAGES_V9.map(s => s.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);

    expect(getMethodologyMappingForStage(1).methodologyStages.map(s => s.number)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(getMethodologyMappingForStage(2).methodologyStages.map(s => s.number)).toEqual([5]);
    expect(getMethodologyMappingForStage(3).methodologyStages.map(s => s.number)).toEqual([5]);
    expect(getMethodologyMappingForStage(4).methodologyStages.map(s => s.number)).toEqual([8]);
    expect(getMethodologyMappingForStage(5).methodologyStages.map(s => s.number)).toEqual([6, 7]);
    expect(getMethodologyMappingForStage(6).methodologyStages.map(s => s.number)).toEqual([
      9, 10, 11,
    ]);
    expect(getMethodologyMappingForStage(7).methodologyStages.map(s => s.number)).toEqual([12]);
  });

  it('flags missing workplace need, root-cause analysis, audience/AI readiness, scenarios, diagnostics, AI ethics, and LMS readiness', () => {
    const project = buildSampleCourseProject({
      templateId: 'tpl-estudy-master-v9',
      templateName: 'eStudy Master Course Generation Template v9.0',
    });

    project.brief.workplaceProblem = '';
    project.brief.templateFieldValues = {};
    project.brief.prerequisites = '';
    project.brief.aiIntegrationMode = 'core';
    project.brief.aiIntegrationRequirements = '';
    project.brief.code = '';
    project.brief.language = '';
    project.content.modules[0].scenarios = [];
    project.content.modules[0].workplaceCaseStudies = [];
    project.content.modules[0].knowledgeChecks = [];
    project.content.modules[0].learningObjectives = [];

    const audit = runStructuralAndConsistencyAudit(project);
    const warnIds = audit.warnings.map(w => w.id);

    expect(warnIds).toContain('warn-missing-workplace-need');
    expect(warnIds).toContain('warn-missing-root-cause-analysis');
    expect(warnIds).toContain('warn-missing-audience-readiness');
    expect(warnIds).toContain('warn-missing-ai-readiness');
    expect(warnIds).toContain('warn-missing-module-scenarios-1');
    expect(warnIds).toContain('warn-missing-knowledge-checks');
    expect(warnIds).toContain('warn-missing-diagnostics');
    expect(warnIds).toContain('warn-missing-ai-ethics-coverage');
    expect(warnIds).toContain('warn-lms-output-readiness');
  });

  it('clears the methodology QA warnings when all 12 methodology requirements are properly populated', () => {
    const project = buildSampleCourseProject({
      templateId: 'tpl-estudy-master-v9',
      templateName: 'eStudy Master Course Generation Template v9.0',
    });

    project.brief.aiIntegrationMode = 'optional';
    project.brief.aiIntegrationRequirements =
      'Human oversight and privacy safeguards required for AI-assisted drafting.';
    project.brief.templateFieldValues = {
      problemStatement: 'Staff inconsistently classify personal information workflows.',
      rootCauses: 'Unclear lawful basis decision criteria and manual ad-hoc escalation.',
      digitalReadinessLevel: 'Intermediate workplace spreadsheet and browser literacy',
      aiFamiliarityLevel: 'BASIC — uses supervised internal assistants with human review',
      preCourseDiagnosticQuestions:
        '1. Identify two lawful grounds beyond consent. 2. Assess AI data confidentiality risk.',
      aiResponsibleUseNotes:
        'Disclose AI assistance, prevent confidential PII input into unapproved tools, and apply human oversight.',
    };

    const ped = runPedagogicalAndQualityChecks(project);
    const domain = runDomainQualityChecks(project);
    const audit = runStructuralAndConsistencyAudit(project);

    const allWarnIds = [
      ...audit.warnings.map(w => w.id),
      ...ped.issues.map(i => i.id),
      ...domain.issues.map(i => i.id),
    ];

    expect(allWarnIds).not.toContain('warn-missing-workplace-need');
    expect(allWarnIds).not.toContain('warn-missing-root-cause-analysis');
    expect(allWarnIds).not.toContain('warn-missing-audience-readiness');
    expect(allWarnIds).not.toContain('warn-missing-ai-readiness');
    expect(allWarnIds).not.toContain('warn-missing-module-scenarios-1');
    expect(allWarnIds).not.toContain('warn-missing-knowledge-checks');
    expect(allWarnIds).not.toContain('warn-missing-diagnostics');
    expect(allWarnIds).not.toContain('warn-missing-ai-ethics-coverage');
    expect(allWarnIds).not.toContain('warn-lms-output-readiness');
  });
});
