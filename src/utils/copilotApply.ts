import type {
  CopilotProposedChange,
  CourseProject,
  QAIssueItem,
  SelectedTextContext,
  WorkflowStage,
} from '../types';
import { computeFullAlignmentReport } from './alignmentHelpers';
import { runStructuralAndConsistencyAudit } from './courseValidation';
import { autoFixStage4Assessments } from './stage4Helpers';
import {
  applyAllSafeStage5QuickFixes,
  classifyStage5IssueAction,
} from './stage5QuickFixes';

export interface ProposalTargetLocation {
  stage: WorkflowStage;
  stageLabel: string;
  moduleNumber?: number;
  moduleId?: string;
}

export interface ApplyProposalResult {
  nextProject: CourseProject;
  applied: boolean;
  detail: string;
  stage: WorkflowStage;
  stageLabel: string;
  moduleNumber?: number;
  moduleId?: string;
  matchedTargetId?: string;
}

function normalizeStr(v: unknown): string {
  return String(v ?? '')
    .trim()
    .toLowerCase();
}

function normalizeCodeStr(v: unknown): string {
  return normalizeStr(v).replace(/[-_\s]+/g, '');
}

function normalizeStringListField(val: unknown): string[] | undefined {
  if (Array.isArray(val)) {
    return val.map(v => String(v ?? '').trim()).filter(Boolean);
  }
  if (typeof val === 'string' && val.trim()) {
    return val
      .split(/\n+/)
      .map(s => s.replace(/^\s*(?:\d+[.)]|[-*•])\s+/, '').trim())
      .filter(Boolean);
  }
  return undefined;
}

function normalizeProseField(val: unknown): string | undefined {
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    const joined = val.map(v => String(v ?? '').trim()).filter(Boolean).join('\n\n');
    return joined || undefined;
  }
  return undefined;
}

function extractModuleNumberFromHints(
  project: CourseProject,
  proposal: CopilotProposedChange
): number | undefined {
  if (typeof proposal.moduleNumber === 'number' && proposal.moduleNumber > 0) {
    return proposal.moduleNumber;
  }
  if (proposal.moduleId) {
    const cm = project.curriculum.modules.find(
      m => m.id === proposal.moduleId || String(m.order) === String(proposal.moduleId)
    );
    if (cm) return cm.order;
    const gm = project.content.modules.find(
      m => m.moduleId === proposal.moduleId || m.id === proposal.moduleId
    );
    if (gm) return gm.moduleNumber;
    const mIdNum = String(proposal.moduleId).match(/(?:mod|module|m)[-_ ]?(\d+)\b/i);
    if (mIdNum) return Number(mIdNum[1]);
  }
  const text = `${proposal.title} ${proposal.rationale} ${proposal.targetId || ''}`;
  const mMatch = text.match(/\b(?:Module|M)\s*(\d+)\b/i) || text.match(/\bMLO-(\d+)\.\d+\b/i);
  if (mMatch) return Number(mMatch[1]);
  return undefined;
}

function unwrapPatchPayload(proposal: CopilotProposedChange): Record<string, any> {
  const raw = proposal.patchPayload && typeof proposal.patchPayload === 'object' ? proposal.patchPayload : {};
  const wrapperKeys = [
    'outcome',
    'lesson',
    'scenario',
    'caseStudy',
    'case_study',
    'knowledgeCheck',
    'knowledge_check',
    'assessmentItem',
    'assessment_item',
    'courseIntroduction',
    'course_introduction',
    'item',
    'module',
    'brief',
    'patch',
    'updates',
  ];
  for (const key of wrapperKeys) {
    if (
      raw[key] &&
      typeof raw[key] === 'object' &&
      !Array.isArray(raw[key]) &&
      Object.keys(raw).length <= 2
    ) {
      return raw[key];
    }
  }
  return raw;
}

function withRecomputedAlignment(project: CourseProject): CourseProject {
  const report = computeFullAlignmentReport(project);
  return {
    ...project,
    assessments: {
      ...project.assessments,
      alignmentFlags: report.flags,
      alignmentScorePercent: report.scorePercent,
    },
  };
}

export function resolveProposalTargetLocation(
  project: CourseProject,
  proposal: CopilotProposedChange
): ProposalTargetLocation {
  const moduleNumber = extractModuleNumberFromHints(project, proposal);
  const matchedMod =
    (proposal.moduleId &&
      project.curriculum.modules.find(
        m => m.id === proposal.moduleId || String(m.order) === String(proposal.moduleId)
      )) ||
    (moduleNumber !== undefined
      ? project.curriculum.modules.find(m => m.order === moduleNumber)
      : undefined);

  const stageFromType: Record<CopilotProposedChange['targetType'], WorkflowStage> = {
    brief_note: 1,
    curriculum_module: 2,
    outcome: 3,
    assessment_item: 4,
    lesson: 5,
    module_content: 5,
    scenario: 5,
    case_study: 5,
    knowledge_check: 5,
  };

  const stage: WorkflowStage =
    proposal.stageHint && proposal.stageHint >= 1 && proposal.stageHint <= 7
      ? proposal.stageHint
      : stageFromType[proposal.targetType] || project.currentStage;

  const stageNames: Record<WorkflowStage, string> = {
    1: 'Stage 1 · Course Brief',
    2: 'Stage 2 · Curriculum',
    3: 'Stage 3 · Learning Outcomes',
    4: 'Stage 4 · Assessments & Alignment',
    5: 'Stage 5 · Learning Content',
    6: 'Stage 6 · Quality Assurance',
    7: 'Stage 7 · Publish & Export',
  };

  const resolvedModNum = matchedMod?.order ?? moduleNumber;
  return {
    stage,
    moduleNumber: resolvedModNum,
    moduleId: matchedMod?.id || proposal.moduleId,
    stageLabel:
      stage === 5 && resolvedModNum
        ? `Stage 5 · Module ${resolvedModNum}`
        : stageNames[stage],
  };
}

export function applyCopilotProposal(
  project: CourseProject,
  proposal: CopilotProposedChange
): ApplyProposalResult {
  const loc = resolveProposalTargetLocation(project, proposal);
  const patch = unwrapPatchPayload(proposal);
  const targetIdNorm = normalizeStr(proposal.targetId);
  const titleNorm = normalizeStr(proposal.title);

  /* -------------------- 1. OUTCOME -------------------- */
  if (proposal.targetType === 'outcome') {
    const codeMatch = `${proposal.targetId || ''} ${proposal.title} ${proposal.beforePreview || ''}`.match(
      /\b((?:CLO|MLO|CO|MO)[-_ ]?\d+(?:\.\d+)?)\b/i
    );
    const extractedCode = codeMatch ? normalizeCodeStr(codeMatch[1]) : '';

    const normalizedPatch: Record<string, any> = { ...patch };
    if (!normalizedPatch.statement) {
      const altStatement =
        normalizedPatch.outcomeStatement ||
        normalizedPatch.text ||
        normalizedPatch.description ||
        (Object.keys(normalizedPatch).length === 0 ? proposal.afterPreview : undefined);
      if (altStatement) normalizedPatch.statement = altStatement;
    }
    delete normalizedPatch.outcomeStatement;
    delete normalizedPatch.text;

    const matchesOutcome = (o: { id: string; code: string; statement: string }) => {
      if (
        targetIdNorm &&
        (normalizeStr(o.id) === targetIdNorm || normalizeCodeStr(o.code) === normalizeCodeStr(targetIdNorm))
      ) {
        return true;
      }
      if (extractedCode && normalizeCodeStr(o.code) === extractedCode) {
        return true;
      }
      if (proposal.beforePreview) {
        const bp = normalizeStr(proposal.beforePreview);
        if (bp.length >= 12 && normalizeStr(o.statement).includes(bp.slice(0, 32))) {
          return true;
        }
      }
      return false;
    };

    let matchedCount = 0;
    let matchedId: string | undefined;
    const nextCourseOutcomes = project.outcomes.courseOutcomes.map(o => {
      if (matchesOutcome(o)) {
        matchedCount++;
        matchedId = o.id;
        return { ...o, ...normalizedPatch };
      }
      return o;
    });
    const nextModuleOutcomes = project.outcomes.moduleOutcomes.map(o => {
      if (matchesOutcome(o)) {
        matchedCount++;
        matchedId = matchedId || o.id;
        return { ...o, ...normalizedPatch };
      }
      return o;
    });

    if (matchedCount > 0 && Object.keys(normalizedPatch).length > 0) {
      const nextProj = withRecomputedAlignment({
        ...project,
        outcomes: {
          ...project.outcomes,
          courseOutcomes: nextCourseOutcomes,
          moduleOutcomes: nextModuleOutcomes,
          approval: { approved: false },
        },
      });
      return {
        ...loc,
        nextProject: nextProj,
        applied: true,
        matchedTargetId: matchedId,
        detail: `Updated ${matchedCount} learning outcome(s) in Stage 3.`,
      };
    }

    return {
      ...loc,
      nextProject: project,
      applied: false,
      detail: 'Could not find a matching outcome ID or code (e.g., CLO-1 / MLO-1.1). Jump to Stage 3 to edit or regenerate.',
    };
  }

  /* -------------------- 2. LESSON -------------------- */
  if (proposal.targetType === 'lesson') {
    const normalizedPatch: Record<string, any> = { ...patch };
    const proseExp = normalizeProseField(
      normalizedPatch.explanation ??
        normalizedPatch.content ??
        normalizedPatch.body ??
        normalizedPatch.lessonText
    );
    if (proseExp !== undefined) {
      normalizedPatch.explanation = proseExp;
    }
    if (normalizedPatch.practicalApplication === undefined && normalizedPatch.practical !== undefined) {
      normalizedPatch.practicalApplication = normalizeProseField(normalizedPatch.practical);
    }
    if (normalizedPatch.guidedActivity === undefined && normalizedPatch.activity !== undefined) {
      normalizedPatch.guidedActivity = normalizeProseField(normalizedPatch.activity);
    }
    if (normalizedPatch.workedExamples === undefined && normalizedPatch.workedExample !== undefined) {
      normalizedPatch.workedExamples = normalizedPatch.workedExample;
    }
    if (normalizedPatch.workedExamples !== undefined) {
      const normalizedExamples = normalizeStringListField(normalizedPatch.workedExamples);
      if (normalizedExamples) normalizedPatch.workedExamples = normalizedExamples;
      else delete normalizedPatch.workedExamples;
    }
    delete normalizedPatch.content;
    delete normalizedPatch.body;
    delete normalizedPatch.lessonText;
    delete normalizedPatch.practical;
    delete normalizedPatch.activity;
    delete normalizedPatch.workedExample;

    if (Object.keys(normalizedPatch).length === 0 && proposal.afterPreview) {
      if (titleNorm.includes('practical')) {
        normalizedPatch.practicalApplication = proposal.afterPreview;
      } else if (titleNorm.includes('activity') || titleNorm.includes('guided')) {
        normalizedPatch.guidedActivity = proposal.afterPreview;
      } else {
        normalizedPatch.explanation = proposal.afterPreview;
      }
    }

    const modulePriorityFilter = (mod: { moduleId?: string; id: string; moduleNumber?: number; order?: number }) => {
      const num = mod.moduleNumber ?? mod.order;
      if (loc.moduleId && (mod.moduleId === loc.moduleId || mod.id === loc.moduleId)) return true;
      if (loc.moduleNumber !== undefined && num === loc.moduleNumber) return true;
      return false;
    };

    const lessonNumMatch = `${proposal.targetId || ''} ${proposal.title}`.match(/\b(?:lesson|l)\s*[-_#]?\s*(\d+)\b/i);
    const lessonOrderIdx = lessonNumMatch ? Math.max(0, Number(lessonNumMatch[1]) - 1) : -1;

    const matchesLesson = (l: { id: string; lessonPlanId?: string; title: string }) => {
      if (targetIdNorm) {
        if (
          normalizeStr(l.id) === targetIdNorm ||
          (l.lessonPlanId && normalizeStr(l.lessonPlanId) === targetIdNorm) ||
          normalizeStr(l.title) === targetIdNorm
        ) {
          return true;
        }
      }
      const lt = normalizeStr(l.title);
      if (lt.length >= 5 && (titleNorm.includes(lt) || (titleNorm.length >= 5 && lt.includes(titleNorm)))) {
        return true;
      }
      return false;
    };

    let matchedGenerated = false;
    let matchedPlan = false;
    let matchedLessonId: string | undefined;
    let matchedLessonPlanId: string | undefined;
    let resolvedModNum = loc.moduleNumber;
    let resolvedModId = loc.moduleId;

    // Search prioritized module first, then fall back to all content modules
    const candidateContentModules = project.content.modules.some(modulePriorityFilter)
      ? [
          ...project.content.modules.filter(modulePriorityFilter),
          ...project.content.modules.filter(m => !modulePriorityFilter(m)),
        ]
      : project.content.modules;

    let targetContentModId: string | undefined;
    for (const cm of candidateContentModules) {
      const hit =
        cm.lessons.find(matchesLesson) ||
        (modulePriorityFilter(cm) && lessonOrderIdx >= 0 && cm.lessons[lessonOrderIdx]
          ? cm.lessons[lessonOrderIdx]
          : undefined) ||
        (modulePriorityFilter(cm) && cm.lessons.length === 1 ? cm.lessons[0] : undefined);
      if (hit) {
        targetContentModId = cm.moduleId;
        matchedLessonId = hit.id;
        matchedLessonPlanId = hit.lessonPlanId;
        resolvedModNum = cm.moduleNumber;
        resolvedModId = cm.moduleId;
        matchedGenerated = true;
        break;
      }
    }

    const nextContentModules = matchedGenerated
      ? project.content.modules.map(cm => {
          if (cm.moduleId !== targetContentModId) return cm;
          return {
            ...cm,
            lessons: cm.lessons.map(l => {
              if (l.id !== matchedLessonId) return l;
              const nextOutcomeIds = Array.isArray(normalizedPatch.outcomeIds)
                ? normalizedPatch.outcomeIds
                : l.outcomeIds;
              return {
                ...l,
                ...normalizedPatch,
                outcomeIds: nextOutcomeIds,
                editStatus: 'human_edited' as const,
              };
            }),
          };
        })
      : project.content.modules;

    // Also keep curriculum lesson plan outcomeIds / title / purpose in sync (or update plan directly if Stage 5 not generated yet)
    const candidatePlanModules = project.curriculum.modules.some(modulePriorityFilter)
      ? [
          ...project.curriculum.modules.filter(modulePriorityFilter),
          ...project.curriculum.modules.filter(m => !modulePriorityFilter(m)),
        ]
      : project.curriculum.modules;

    let targetPlanModId: string | undefined;
    let targetPlanLessonId: string | undefined;
    for (const pm of candidatePlanModules) {
      const hit = pm.lessons.find(
        pl =>
          (matchedLessonPlanId && pl.id === matchedLessonPlanId) ||
          matchesLesson(pl)
      );
      if (hit) {
        targetPlanModId = pm.id;
        targetPlanLessonId = hit.id;
        resolvedModNum = resolvedModNum ?? pm.order;
        resolvedModId = resolvedModId ?? pm.id;
        matchedPlan = true;
        break;
      }
    }

    const nextCurriculumModules = matchedPlan
      ? project.curriculum.modules.map(pm => {
          if (pm.id !== targetPlanModId) return pm;
          return {
            ...pm,
            lessons: pm.lessons.map(pl => {
              if (pl.id !== targetPlanLessonId) return pl;
              const planPatch: Record<string, any> = {};
              if (normalizedPatch.title) planPatch.title = normalizedPatch.title;
              if (normalizedPatch.purpose) planPatch.purpose = normalizedPatch.purpose;
              if (Array.isArray(normalizedPatch.outcomeIds)) {
                planPatch.outcomeIds = normalizedPatch.outcomeIds;
              }
              return { ...pl, ...planPatch };
            }),
          };
        })
      : project.curriculum.modules;

    if (matchedGenerated || (matchedPlan && (normalizedPatch.outcomeIds || normalizedPatch.title || normalizedPatch.purpose))) {
      const nextProj = withRecomputedAlignment({
        ...project,
        curriculum: {
          ...project.curriculum,
          modules: nextCurriculumModules,
        },
        content: {
          ...project.content,
          modules: nextContentModules,
          approval: matchedGenerated ? { approved: false } : project.content.approval,
        },
      });
      return {
        ...loc,
        stage: matchedGenerated ? 5 : 2,
        moduleNumber: resolvedModNum,
        moduleId: resolvedModId,
        matchedTargetId: matchedLessonId || targetPlanLessonId,
        stageLabel: resolvedModNum
          ? `Stage ${matchedGenerated ? 5 : 2} · Module ${resolvedModNum}`
          : loc.stageLabel,
        nextProject: nextProj,
        applied: true,
        detail: matchedGenerated
          ? `Updated lesson in Stage 5 · Module ${resolvedModNum ?? ''}.`.trim()
          : `Updated planned lesson in Stage 2 · Module ${resolvedModNum ?? ''}.`.trim(),
      };
    }

    return {
      ...loc,
      nextProject: project,
      applied: false,
      detail: 'Could not locate that lesson in generated Stage 5 modules. Jump to Stage 5 to edit or regenerate.',
    };
  }

  /* -------------------- 3. SCENARIO -------------------- */
  if (proposal.targetType === 'scenario') {
    const normalizedPatch: Record<string, any> = { ...patch };
    if (typeof normalizedPatch.debrief === 'string' && !normalizedPatch.modelDebrief) {
      normalizedPatch.modelDebrief = normalizedPatch.debrief;
    }
    if (typeof normalizedPatch.notes === 'string' && !normalizedPatch.modelDebrief) {
      normalizedPatch.modelDebrief = normalizedPatch.notes;
    }
    if (normalizedPatch.decisionOptions !== undefined) {
      const opts = normalizeStringListField(normalizedPatch.decisionOptions);
      if (opts) normalizedPatch.decisionOptions = opts;
      else delete normalizedPatch.decisionOptions;
    }
    if (normalizedPatch.commonMistakes !== undefined) {
      const mistakes = normalizeStringListField(normalizedPatch.commonMistakes);
      if (mistakes) normalizedPatch.commonMistakes = mistakes;
      else delete normalizedPatch.commonMistakes;
    }
    delete normalizedPatch.debrief;
    delete normalizedPatch.notes;
    if (
      !normalizedPatch.situation &&
      !normalizedPatch.challenge &&
      !normalizedPatch.decisionPrompt &&
      !normalizedPatch.modelDebrief &&
      !normalizedPatch.keyTakeaway &&
      !normalizedPatch.recommendedAction
    ) {
      if (typeof normalizedPatch.text === 'string') normalizedPatch.situation = normalizedPatch.text;
      else if (proposal.afterPreview) normalizedPatch.situation = proposal.afterPreview;
    }
    delete normalizedPatch.text;

    let matched = false;
    let matchedId: string | undefined;
    let resolvedModNum = loc.moduleNumber;
    let resolvedModId = loc.moduleId;

    const scNumMatch = `${proposal.targetId || ''} ${proposal.title}`.match(/\bscenario\s*[-_#]?\s*(\d+)\b/i);
    const scOrderIdx = scNumMatch ? Math.max(0, Number(scNumMatch[1]) - 1) : -1;

    const candidateMods =
      loc.moduleId || loc.moduleNumber
        ? [
            ...project.content.modules.filter(
              m => m.moduleId === loc.moduleId || m.moduleNumber === loc.moduleNumber
            ),
            ...project.content.modules.filter(
              m => m.moduleId !== loc.moduleId && m.moduleNumber !== loc.moduleNumber
            ),
          ]
        : project.content.modules;

    let targetModId: string | undefined;
    for (const cm of candidateMods) {
      const isPriorityMod = cm.moduleId === loc.moduleId || cm.moduleNumber === loc.moduleNumber;
      const hit =
        cm.scenarios.find(
          s =>
            (targetIdNorm && normalizeStr(s.id) === targetIdNorm) ||
            (normalizeStr(s.title).length >= 5 &&
              (titleNorm.includes(normalizeStr(s.title)) || normalizeStr(s.title).includes(titleNorm)))
        ) ||
        (isPriorityMod && scOrderIdx >= 0 && cm.scenarios[scOrderIdx]
          ? cm.scenarios[scOrderIdx]
          : undefined) ||
        (isPriorityMod && cm.scenarios.length === 1 ? cm.scenarios[0] : undefined);
      if (hit) {
        targetModId = cm.moduleId;
        matchedId = hit.id;
        resolvedModNum = cm.moduleNumber;
        resolvedModId = cm.moduleId;
        matched = true;
        break;
      }
    }

    if (matched && targetModId && matchedId) {
      const nextMods = project.content.modules.map(cm =>
        cm.moduleId === targetModId
          ? {
              ...cm,
              scenarios: cm.scenarios.map(s =>
                s.id === matchedId ? { ...s, ...normalizedPatch, needsAuthoring: false } : s
              ),
            }
          : cm
      );
      return {
        ...loc,
        stage: 5,
        moduleNumber: resolvedModNum,
        moduleId: resolvedModId,
        matchedTargetId: matchedId,
        stageLabel: resolvedModNum ? `Stage 5 · Module ${resolvedModNum}` : 'Stage 5 · Learning Content',
        nextProject: {
          ...project,
          content: { ...project.content, modules: nextMods, approval: { approved: false } },
        },
        applied: true,
        detail: `Updated workplace scenario in Stage 5 · Module ${resolvedModNum ?? ''}.`.trim(),
      };
    }

    return {
      ...loc,
      nextProject: project,
      applied: false,
      detail: 'Could not match target scenario in Stage 5. Jump to Stage 5 to edit or regenerate.',
    };
  }

  /* -------------------- 4. CASE STUDY -------------------- */
  if (proposal.targetType === 'case_study') {
    const normalizedPatch: Record<string, any> = { ...patch };
    if (typeof normalizedPatch.notes === 'string' && !normalizedPatch.facilitatorNotes) {
      normalizedPatch.facilitatorNotes = normalizedPatch.notes;
    }
    if (normalizedPatch.analysisQuestions === undefined && normalizedPatch.questions !== undefined) {
      normalizedPatch.analysisQuestions = normalizedPatch.questions;
    }
    if (normalizedPatch.analysisQuestions !== undefined) {
      const qList = normalizeStringListField(normalizedPatch.analysisQuestions);
      if (qList) normalizedPatch.analysisQuestions = qList;
      else delete normalizedPatch.analysisQuestions;
    }
    if (normalizedPatch.stakeholders !== undefined) {
      const stList = normalizeStringListField(normalizedPatch.stakeholders);
      if (stList) normalizedPatch.stakeholders = stList;
      else delete normalizedPatch.stakeholders;
    }
    delete normalizedPatch.notes;
    delete normalizedPatch.questions;

    if (
      !normalizedPatch.background &&
      !normalizedPatch.facilitatorNotes &&
      !normalizedPatch.analysisQuestions &&
      proposal.afterPreview
    ) {
      if (titleNorm.includes('facilitator') || titleNorm.includes('debrief')) {
        normalizedPatch.facilitatorNotes = proposal.afterPreview;
      } else {
        normalizedPatch.background = proposal.afterPreview;
      }
    }

    let targetModId: string | undefined;
    let matchedId: string | undefined;
    let resolvedModNum = loc.moduleNumber;
    let resolvedModId = loc.moduleId;
    const csNumMatch = `${proposal.targetId || ''} ${proposal.title}`.match(/\bcase\s*study\s*[-_#]?\s*(\d+)\b/i);
    const csOrderIdx = csNumMatch ? Math.max(0, Number(csNumMatch[1]) - 1) : -1;

    const candidateMods =
      loc.moduleId || loc.moduleNumber
        ? [
            ...project.content.modules.filter(
              m => m.moduleId === loc.moduleId || m.moduleNumber === loc.moduleNumber
            ),
            ...project.content.modules.filter(
              m => m.moduleId !== loc.moduleId && m.moduleNumber !== loc.moduleNumber
            ),
          ]
        : project.content.modules;

    for (const cm of candidateMods) {
      const isPriorityMod = cm.moduleId === loc.moduleId || cm.moduleNumber === loc.moduleNumber;
      const hit =
        cm.workplaceCaseStudies.find(
          c =>
            (targetIdNorm && normalizeStr(c.id) === targetIdNorm) ||
            (normalizeStr(c.title).length >= 5 &&
              (titleNorm.includes(normalizeStr(c.title)) || normalizeStr(c.title).includes(titleNorm)))
        ) ||
        (isPriorityMod && csOrderIdx >= 0 && cm.workplaceCaseStudies[csOrderIdx]
          ? cm.workplaceCaseStudies[csOrderIdx]
          : undefined) ||
        (isPriorityMod && cm.workplaceCaseStudies.length === 1
          ? cm.workplaceCaseStudies[0]
          : undefined);
      if (hit) {
        targetModId = cm.moduleId;
        matchedId = hit.id;
        resolvedModNum = cm.moduleNumber;
        resolvedModId = cm.moduleId;
        break;
      }
    }

    if (targetModId && matchedId) {
      const nextMods = project.content.modules.map(cm =>
        cm.moduleId === targetModId
          ? {
              ...cm,
              workplaceCaseStudies: cm.workplaceCaseStudies.map(c =>
                c.id === matchedId ? { ...c, ...normalizedPatch, needsAuthoring: false } : c
              ),
            }
          : cm
      );
      return {
        ...loc,
        stage: 5,
        moduleNumber: resolvedModNum,
        moduleId: resolvedModId,
        matchedTargetId: matchedId,
        stageLabel: resolvedModNum ? `Stage 5 · Module ${resolvedModNum}` : 'Stage 5 · Learning Content',
        nextProject: {
          ...project,
          content: { ...project.content, modules: nextMods, approval: { approved: false } },
        },
        applied: true,
        detail: `Updated case study in Stage 5 · Module ${resolvedModNum ?? ''}.`.trim(),
      };
    }

    return {
      ...loc,
      nextProject: project,
      applied: false,
      detail: 'Could not match target case study in Stage 5. Jump to Stage 5 to edit or regenerate.',
    };
  }

  /* -------------------- 5. KNOWLEDGE CHECK -------------------- */
  if (proposal.targetType === 'knowledge_check') {
    const normalizedPatch: Record<string, any> = { ...patch };
    if (normalizedPatch.rationale && !normalizedPatch.explanation) {
      normalizedPatch.explanation = normalizedPatch.rationale;
    }
    if (normalizedPatch.answerIndex !== undefined && normalizedPatch.correctIndex === undefined) {
      normalizedPatch.correctIndex = Number(normalizedPatch.answerIndex);
    }
    if (normalizedPatch.options !== undefined) {
      const opts = normalizeStringListField(normalizedPatch.options);
      if (opts && opts.length >= 2) normalizedPatch.options = opts;
      else delete normalizedPatch.options;
    }
    delete normalizedPatch.rationale;
    delete normalizedPatch.answerIndex;

    let targetModId: string | undefined;
    let matchedId: string | undefined;
    let resolvedModNum = loc.moduleNumber;
    let resolvedModId = loc.moduleId;
    const kcNumMatch = `${proposal.targetId || ''} ${proposal.title}`.match(
      /\b(?:knowledge\s*check|kc|question|q)\s*[-_#]?\s*(\d+)\b/i
    );
    const kcOrderIdx = kcNumMatch ? Math.max(0, Number(kcNumMatch[1]) - 1) : -1;

    const candidateMods =
      loc.moduleId || loc.moduleNumber
        ? [
            ...project.content.modules.filter(
              m => m.moduleId === loc.moduleId || m.moduleNumber === loc.moduleNumber
            ),
            ...project.content.modules.filter(
              m => m.moduleId !== loc.moduleId && m.moduleNumber !== loc.moduleNumber
            ),
          ]
        : project.content.modules;

    for (const cm of candidateMods) {
      const isPriorityMod = cm.moduleId === loc.moduleId || cm.moduleNumber === loc.moduleNumber;
      const hit =
        cm.knowledgeChecks.find(
          k =>
            (targetIdNorm &&
              (normalizeStr(k.id) === targetIdNorm ||
                normalizeCodeStr(k.outcomeCode) === normalizeCodeStr(targetIdNorm))) ||
            (titleNorm && normalizeStr(k.question).slice(0, 24) === titleNorm.slice(0, 24))
        ) ||
        (isPriorityMod && kcOrderIdx >= 0 && cm.knowledgeChecks[kcOrderIdx]
          ? cm.knowledgeChecks[kcOrderIdx]
          : undefined) ||
        (isPriorityMod && cm.knowledgeChecks.length === 1 ? cm.knowledgeChecks[0] : undefined);
      if (hit) {
        targetModId = cm.moduleId;
        matchedId = hit.id;
        resolvedModNum = cm.moduleNumber;
        resolvedModId = cm.moduleId;
        break;
      }
    }

    if (targetModId && matchedId) {
      const nextMods = project.content.modules.map(cm =>
        cm.moduleId === targetModId
          ? {
              ...cm,
              knowledgeChecks: cm.knowledgeChecks.map(k => {
                if (k.id !== matchedId) return k;
                const merged = { ...k, ...normalizedPatch };
                if (Array.isArray(merged.options) && merged.options.length > 0) {
                  const idx = Number(merged.correctIndex);
                  merged.correctIndex =
                    Number.isInteger(idx) && idx >= 0 && idx < merged.options.length ? idx : 0;
                }
                return merged;
              }),
            }
          : cm
      );
      return {
        ...loc,
        stage: 5,
        moduleNumber: resolvedModNum,
        moduleId: resolvedModId,
        matchedTargetId: matchedId,
        stageLabel: resolvedModNum ? `Stage 5 · Module ${resolvedModNum}` : 'Stage 5 · Learning Content',
        nextProject: {
          ...project,
          content: { ...project.content, modules: nextMods, approval: { approved: false } },
        },
        applied: true,
        detail: `Updated knowledge check in Stage 5 · Module ${resolvedModNum ?? ''}.`.trim(),
      };
    }

    return {
      ...loc,
      nextProject: project,
      applied: false,
      detail: 'Could not match knowledge check item in Stage 5. Jump to Stage 5 to edit or regenerate.',
    };
  }

  /* -------------------- 6. ASSESSMENT ITEM -------------------- */
  if (proposal.targetType === 'assessment_item') {
    const normalizedPatch: Record<string, any> = { ...patch };
    if (!normalizedPatch.promptOrQuestion && typeof normalizedPatch.question === 'string') {
      normalizedPatch.promptOrQuestion = normalizedPatch.question;
    }
    if (!normalizedPatch.modelAnswer && typeof normalizedPatch.answer === 'string') {
      normalizedPatch.modelAnswer = normalizedPatch.answer;
    }
    if (!normalizedPatch.markingGuide && typeof normalizedPatch.guide === 'string') {
      normalizedPatch.markingGuide = normalizedPatch.guide;
    }
    if (normalizedPatch.options !== undefined) {
      const opts = normalizeStringListField(normalizedPatch.options);
      if (opts && opts.length >= 2) normalizedPatch.options = opts;
      else delete normalizedPatch.options;
    }
    delete normalizedPatch.question;
    delete normalizedPatch.answer;
    delete normalizedPatch.guide;

    const assNumMatch = `${proposal.targetId || ''} ${proposal.title}`.match(
      /\bassessment\s*[-_#]?\s*(\d+)\b/i
    );
    const assOrderIdx = assNumMatch ? Math.max(0, Number(assNumMatch[1]) - 1) : -1;

    const hit =
      project.assessments.items.find(
        it =>
          (targetIdNorm && normalizeStr(it.id) === targetIdNorm) ||
          (normalizeStr(it.title).length >= 5 &&
            (titleNorm.includes(normalizeStr(it.title)) || normalizeStr(it.title).includes(titleNorm)))
      ) ||
      (assOrderIdx >= 0 && project.assessments.items[assOrderIdx]
        ? project.assessments.items[assOrderIdx]
        : undefined) ||
      (loc.moduleId
        ? project.assessments.items.find(it => it.moduleId === loc.moduleId)
        : undefined);

    if (hit && Object.keys(normalizedPatch).length > 0) {
      const nextProj = withRecomputedAlignment({
        ...project,
        assessments: {
          ...project.assessments,
          items: project.assessments.items.map(it =>
            it.id === hit.id ? { ...it, ...normalizedPatch } : it
          ),
          approval: { approved: false },
        },
      });
      return {
        ...loc,
        stage: 4,
        stageLabel: 'Stage 4 · Assessments & Alignment',
        matchedTargetId: hit.id,
        nextProject: nextProj,
        applied: true,
        detail: `Updated assessment item "${hit.title}" in Stage 4.`,
      };
    }

    return {
      ...loc,
      stage: 4,
      stageLabel: 'Stage 4 · Assessments & Alignment',
      nextProject: project,
      applied: false,
      detail: 'Could not find matching assessment item in Stage 4. Jump to Stage 4 to edit or regenerate.',
    };
  }

  /* -------------------- 7. BRIEF NOTE -------------------- */
  if (proposal.targetType === 'brief_note') {
    const normalizedPatch: Record<string, any> = { ...patch };
    if (!normalizedPatch.title && typeof normalizedPatch.courseTitle === 'string') {
      normalizedPatch.title = normalizedPatch.courseTitle;
    }
    if (!normalizedPatch.industryDomain && typeof normalizedPatch.domain === 'string') {
      normalizedPatch.industryDomain = normalizedPatch.domain;
    }
    if (!normalizedPatch.targetAudience && typeof normalizedPatch.audience === 'string') {
      normalizedPatch.targetAudience = normalizedPatch.audience;
    }
    if (!normalizedPatch.estimatedDuration && typeof normalizedPatch.duration === 'string') {
      normalizedPatch.estimatedDuration = normalizedPatch.duration;
    }
    if (!normalizedPatch.subjectTopicsInput && typeof normalizedPatch.topics === 'string') {
      normalizedPatch.subjectTopicsInput = normalizedPatch.topics;
    }
    if (Object.keys(normalizedPatch).length === 0 && proposal.afterPreview) {
      normalizedPatch.learningRequirements = proposal.afterPreview;
    }

    const allowedKeys = [
      'title',
      'code',
      'industryDomain',
      'purpose',
      'workplaceProblem',
      'targetAudience',
      'targetJobRoles',
      'experienceLevel',
      'prerequisites',
      'estimatedDuration',
      'language',
      'learningRequirements',
      'subjectTopicsInput',
      'aiIntegrationMode',
      'aiIntegrationRequirements',
    ] as const;

    const protectedKeys = new Set([
      'title',
      'code',
      'industryDomain',
      'targetAudience',
      'estimatedDuration',
    ]);

    const nextBrief = {
      ...project.brief,
      templateFieldValues: {
        ...project.brief.templateFieldValues,
        ...(normalizedPatch.templateFieldValues &&
        typeof normalizedPatch.templateFieldValues === 'object'
          ? normalizedPatch.templateFieldValues
          : {}),
      },
      fieldStatuses: {
        ...project.brief.fieldStatuses,
        ...(normalizedPatch.fieldStatuses && typeof normalizedPatch.fieldStatuses === 'object'
          ? normalizedPatch.fieldStatuses
          : {}),
      },
      approval: { approved: false },
    };

    let changedFields = 0;
    let blockedByLock = false;
    for (const key of allowedKeys) {
      if (normalizedPatch[key] !== undefined) {
        if (project.brief.metadataLocked && protectedKeys.has(key)) {
          blockedByLock = true;
          continue;
        }
        (nextBrief as any)[key] = normalizedPatch[key];
        changedFields++;
      }
    }
    if (normalizedPatch.templateFieldValues && Object.keys(normalizedPatch.templateFieldValues).length > 0) {
      changedFields++;
    }
    if (normalizedPatch.fieldStatuses && Object.keys(normalizedPatch.fieldStatuses).length > 0) {
      changedFields++;
    }

    if (changedFields > 0) {
      return {
        ...loc,
        stage: 1,
        stageLabel: 'Stage 1 · Course Brief',
        nextProject: { ...project, brief: nextBrief },
        applied: true,
        detail: blockedByLock
          ? 'Applied Stage 1 Brief notes (locked metadata fields were preserved).'
          : 'Applied update to Stage 1 Course Brief.',
      };
    }

    return {
      ...loc,
      stage: 1,
      stageLabel: 'Stage 1 · Course Brief',
      nextProject: project,
      applied: false,
      detail: blockedByLock
        ? 'Target brief metadata is locked in Stage 1. Unlock metadata in Stage 1 or edit manually.'
        : 'No applicable Stage 1 fields found in proposal. Jump to Stage 1 to edit.',
    };
  }

  /* -------------------- 8. CURRICULUM MODULE -------------------- */
  if (proposal.targetType === 'curriculum_module') {
    const existing = project.curriculum.modules;

    if (Array.isArray(patch.modules) && patch.modules.length > 0) {
      const normalized = patch.modules.map((m: any, idx: number) => ({
        id: m.id || `mod-${Date.now()}-${idx}`,
        order: idx + 1,
        title: m.title || `Module ${idx + 1}`,
        qctoModuleType: m.qctoModuleType || 'Standard Module',
        purpose: m.purpose || '',
        objectives: Array.isArray(m.objectives) ? m.objectives : [],
        competencies: Array.isArray(m.competencies) ? m.competencies : [],
        topics: Array.isArray(m.topics) ? m.topics : [],
        lessons: Array.isArray(m.lessons) ? m.lessons : [],
      }));
      const nextProj = withRecomputedAlignment({
        ...project,
        curriculum: {
          ...project.curriculum,
          modules: normalized,
          approval: { approved: false },
        },
      });
      return {
        ...loc,
        stage: 2,
        stageLabel: 'Stage 2 · Curriculum',
        nextProject: nextProj,
        applied: true,
        detail: `Updated ${normalized.length} curriculum module(s) in Stage 2.`,
      };
    }

    const matchedMod =
      existing.find(
        m =>
          (loc.moduleId && m.id === loc.moduleId) ||
          (targetIdNorm && normalizeStr(m.id) === targetIdNorm) ||
          (loc.moduleNumber !== undefined && m.order === loc.moduleNumber)
      ) || undefined;

    if (matchedMod) {
      const nextProj = withRecomputedAlignment({
        ...project,
        curriculum: {
          ...project.curriculum,
          modules: existing.map(m => (m.id === matchedMod.id ? { ...m, ...patch } : m)),
          approval: { approved: false },
        },
      });
      return {
        ...loc,
        stage: 2,
        moduleNumber: matchedMod.order,
        moduleId: matchedMod.id,
        stageLabel: 'Stage 2 · Curriculum',
        nextProject: nextProj,
        applied: true,
        detail: `Updated Module ${matchedMod.order} in Stage 2 Curriculum.`,
      };
    }

    const newMod = {
      id: `mod-${Date.now()}`,
      order: existing.length + 1,
      title: patch.title || `Module ${existing.length + 1}`,
      qctoModuleType: patch.qctoModuleType || 'Standard Module',
      purpose: patch.purpose || proposal.afterPreview || '',
      objectives: Array.isArray(patch.objectives) ? patch.objectives : [],
      competencies: Array.isArray(patch.competencies) ? patch.competencies : [],
      topics: Array.isArray(patch.topics) ? patch.topics : [],
      lessons: Array.isArray(patch.lessons) ? patch.lessons : [],
    };
    const nextProj = withRecomputedAlignment({
      ...project,
      curriculum: {
        ...project.curriculum,
        modules: [...existing, newMod],
        approval: { approved: false },
      },
    });
    return {
      ...loc,
      stage: 2,
      moduleNumber: newMod.order,
      moduleId: newMod.id,
      stageLabel: 'Stage 2 · Curriculum',
      nextProject: nextProj,
      applied: true,
      detail: `Added Module ${newMod.order} in Stage 2 Curriculum.`,
    };
  }

  /* -------------------- 9. MODULE CONTENT & COURSE INTRODUCTION -------------------- */
  if (proposal.targetType === 'module_content') {
    const normalizedPatch: Record<string, any> = { ...patch };
    const introFields = [
      'whyThisMatters',
      'intendedLearners',
      'prerequisitesSummary',
      'outcomesOverview',
      'structureRoadmap',
      'assessmentOverview',
    ] as const;
    const hasIntroFields = introFields.some(k => typeof normalizedPatch[k] === 'string');
    const isCourseIntroTarget =
      hasIntroFields ||
      targetIdNorm === 'course-intro' ||
      targetIdNorm === 'course_introduction' ||
      titleNorm.includes('course introduction');

    if (isCourseIntroTarget) {
      const existingIntro = project.content.courseIntroduction || {
        whyThisMatters: '',
        intendedLearners: '',
        prerequisitesSummary: '',
        outcomesOverview: '',
        structureRoadmap: '',
        assessmentOverview: '',
      };
      const introPatch: Record<string, string> = {};
      for (const k of introFields) {
        if (typeof normalizedPatch[k] === 'string') {
          introPatch[k] = normalizedPatch[k];
        }
      }
      if (Object.keys(introPatch).length === 0 && proposal.afterPreview) {
        introPatch.whyThisMatters = proposal.afterPreview;
      }
      return {
        ...loc,
        stage: 5,
        stageLabel: 'Stage 5 · Course Introduction',
        nextProject: {
          ...project,
          content: {
            ...project.content,
            courseIntroduction: {
              ...existingIntro,
              ...introPatch,
              editStatus: 'human_edited',
            },
            approval: { approved: false },
          },
        },
        applied: true,
        detail: 'Updated 6-part Course Introduction in Stage 5.',
      };
    }

    if (normalizedPatch.learningObjectives !== undefined) {
      const objs = normalizeStringListField(normalizedPatch.learningObjectives);
      if (objs) normalizedPatch.learningObjectives = objs;
      else delete normalizedPatch.learningObjectives;
    }
    if (normalizedPatch.furtherLearningResources !== undefined) {
      const res = normalizeStringListField(normalizedPatch.furtherLearningResources);
      if (res) normalizedPatch.furtherLearningResources = res;
      else delete normalizedPatch.furtherLearningResources;
    }

    if (
      normalizedPatch.introduction === undefined &&
      normalizedPatch.summary === undefined &&
      !Array.isArray(normalizedPatch.learningObjectives) &&
      !Array.isArray(normalizedPatch.furtherLearningResources) &&
      proposal.afterPreview
    ) {
      if (titleNorm.includes('summary')) normalizedPatch.summary = proposal.afterPreview;
      else normalizedPatch.introduction = proposal.afterPreview;
    }

    const matchedMod =
      project.content.modules.find(
        m =>
          (loc.moduleId && (m.moduleId === loc.moduleId || m.id === loc.moduleId)) ||
          (targetIdNorm &&
            (normalizeStr(m.id) === targetIdNorm || normalizeStr(m.moduleId) === targetIdNorm)) ||
          (loc.moduleNumber !== undefined && m.moduleNumber === loc.moduleNumber)
      ) || undefined;

    if (matchedMod) {
      const nextMods = project.content.modules.map(cm =>
        cm.moduleId === matchedMod.moduleId
          ? {
              ...cm,
              ...(typeof normalizedPatch.introduction === 'string'
                ? { introduction: normalizedPatch.introduction }
                : {}),
              ...(typeof normalizedPatch.summary === 'string'
                ? { summary: normalizedPatch.summary }
                : {}),
              ...(Array.isArray(normalizedPatch.learningObjectives)
                ? { learningObjectives: normalizedPatch.learningObjectives }
                : {}),
              ...(Array.isArray(normalizedPatch.furtherLearningResources)
                ? { furtherLearningResources: normalizedPatch.furtherLearningResources }
                : {}),
              editStatus: 'human_edited' as const,
            }
          : cm
      );
      return {
        ...loc,
        stage: 5,
        moduleNumber: matchedMod.moduleNumber,
        moduleId: matchedMod.moduleId,
        matchedTargetId: matchedMod.id,
        stageLabel: `Stage 5 · Module ${matchedMod.moduleNumber}`,
        nextProject: {
          ...project,
          content: { ...project.content, modules: nextMods, approval: { approved: false } },
        },
        applied: true,
        detail: `Updated Module ${matchedMod.moduleNumber} overview/summary in Stage 5.`,
      };
    }

    return {
      ...loc,
      stage: 5,
      stageLabel: 'Stage 5 · Learning Content',
      nextProject: project,
      applied: false,
      detail: 'Could not locate generated Stage 5 module content. Generate Module content first or jump to Stage 5.',
    };
  }

  return {
    ...loc,
    nextProject: project,
    applied: false,
    detail: 'Unsupported proposal target. Jump to the affected stage to edit or regenerate.',
  };
}

export function applySelectedTextReplacement(
  project: CourseProject,
  selectedCtx: SelectedTextContext,
  replacementText: string
): { nextProject: CourseProject; applied: boolean; detail: string } {
  const snippet = selectedCtx.text.trim();
  const nextVal = replacementText.trim();
  if (!snippet || !nextVal) {
    return { nextProject: project, applied: false, detail: 'Empty selection or replacement text.' };
  }

  const replaceOnce = (source: string): string | null => {
    if (!source) return null;
    if (source.includes(snippet)) {
      return source.replace(snippet, nextVal);
    }
    const compactSnippet = snippet.replace(/\s+/g, ' ');
    const escaped = compactSnippet.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
    const re = new RegExp(escaped);
    if (re.test(source)) {
      return source.replace(re, nextVal);
    }
    return null;
  };

  // Search Stage 5 generated content first
  for (const mod of project.content.modules) {
    if (selectedCtx.moduleNumber && mod.moduleNumber !== selectedCtx.moduleNumber) continue;
    const introHit = replaceOnce(mod.introduction);
    if (introHit !== null) {
      return {
        applied: true,
        detail: `Replaced selected text in Module ${mod.moduleNumber} introduction.`,
        nextProject: {
          ...project,
          content: {
            ...project.content,
            approval: { approved: false },
            modules: project.content.modules.map(m =>
              m.moduleId === mod.moduleId
                ? { ...m, introduction: introHit, editStatus: 'human_edited' }
                : m
            ),
          },
        },
      };
    }
    const sumHit = replaceOnce(mod.summary);
    if (sumHit !== null) {
      return {
        applied: true,
        detail: `Replaced selected text in Module ${mod.moduleNumber} summary.`,
        nextProject: {
          ...project,
          content: {
            ...project.content,
            approval: { approved: false },
            modules: project.content.modules.map(m =>
              m.moduleId === mod.moduleId ? { ...m, summary: sumHit, editStatus: 'human_edited' } : m
            ),
          },
        },
      };
    }
    for (const les of mod.lessons) {
      for (const field of ['explanation', 'practicalApplication', 'guidedActivity', 'title'] as const) {
        const hit = replaceOnce(les[field]);
        if (hit !== null) {
          return {
            applied: true,
            detail: `Replaced selected text in Lesson "${les.title}" (${field}).`,
            nextProject: {
              ...project,
              content: {
                ...project.content,
                approval: { approved: false },
                modules: project.content.modules.map(m =>
                  m.moduleId === mod.moduleId
                    ? {
                        ...m,
                        lessons: m.lessons.map(l =>
                          l.id === les.id ? { ...l, [field]: hit, editStatus: 'human_edited' } : l
                        ),
                      }
                    : m
                ),
              },
            },
          };
        }
      }
    }
    for (const sc of mod.scenarios) {
      for (const field of ['situation', 'challenge', 'decisionPrompt', 'modelDebrief', 'keyTakeaway'] as const) {
        const hit = replaceOnce(sc[field]);
        if (hit !== null) {
          return {
            applied: true,
            detail: `Replaced selected text in Scenario "${sc.title}".`,
            nextProject: {
              ...project,
              content: {
                ...project.content,
                approval: { approved: false },
                modules: project.content.modules.map(m =>
                  m.moduleId === mod.moduleId
                    ? {
                        ...m,
                        scenarios: m.scenarios.map(s =>
                          s.id === sc.id ? { ...s, [field]: hit } : s
                        ),
                      }
                    : m
                ),
              },
            },
          };
        }
      }
    }
    for (const cs of mod.workplaceCaseStudies) {
      for (const field of ['background', 'facilitatorNotes'] as const) {
        const hit = replaceOnce(cs[field]);
        if (hit !== null) {
          return {
            applied: true,
            detail: `Replaced selected text in Case Study "${cs.title}".`,
            nextProject: {
              ...project,
              content: {
                ...project.content,
                approval: { approved: false },
                modules: project.content.modules.map(m =>
                  m.moduleId === mod.moduleId
                    ? {
                        ...m,
                        workplaceCaseStudies: m.workplaceCaseStudies.map(c =>
                          c.id === cs.id ? { ...c, [field]: hit } : c
                        ),
                      }
                    : m
                ),
              },
            },
          };
        }
      }
    }
  }

  // Search Stage 4 assessment items
  for (const it of project.assessments.items) {
    for (const field of ['promptOrQuestion', 'instructions', 'modelAnswer', 'markingGuide'] as const) {
      const hit = replaceOnce(it[field] || '');
      if (hit !== null) {
        return {
          applied: true,
          detail: `Replaced selected text in Assessment "${it.title}".`,
          nextProject: {
            ...project,
            assessments: {
              ...project.assessments,
              approval: { approved: false },
              items: project.assessments.items.map(x =>
                x.id === it.id ? { ...x, [field]: hit } : x
              ),
            },
          },
        };
      }
    }
  }

  // Search Stage 3 outcomes
  for (const co of project.outcomes.courseOutcomes) {
    const hit = replaceOnce(co.statement);
    if (hit !== null) {
      return {
        applied: true,
        detail: `Replaced selected text in outcome ${co.code}.`,
        nextProject: {
          ...project,
          outcomes: {
            ...project.outcomes,
            approval: { approved: false },
            courseOutcomes: project.outcomes.courseOutcomes.map(x =>
              x.id === co.id ? { ...x, statement: hit } : x
            ),
          },
        },
      };
    }
  }
  for (const mo of project.outcomes.moduleOutcomes) {
    const hit = replaceOnce(mo.statement);
    if (hit !== null) {
      return {
        applied: true,
        detail: `Replaced selected text in outcome ${mo.code}.`,
        nextProject: {
          ...project,
          outcomes: {
            ...project.outcomes,
            approval: { approved: false },
            moduleOutcomes: project.outcomes.moduleOutcomes.map(x =>
              x.id === mo.id ? { ...x, statement: hit } : x
            ),
          },
        },
      };
    }
  }

  // Search Stage 1 non-locked descriptive fields
  for (const field of ['purpose', 'workplaceProblem', 'learningRequirements', 'subjectTopicsInput'] as const) {
    const hit = replaceOnce(project.brief[field]);
    if (hit !== null) {
      return {
        applied: true,
        detail: `Replaced selected text in Stage 1 Brief (${field}).`,
        nextProject: {
          ...project,
          brief: { ...project.brief, [field]: hit, approval: { approved: false } },
        },
      };
    }
  }

  return {
    nextProject: project,
    applied: false,
    detail: 'Could not locate the exact selected snippet cleanly (it may be protected metadata or already modified).',
  };
}

export interface DeterministicBlockerFixResult {
  nextProject: CourseProject;
  changed: boolean;
  resolvedBlockers: QAIssueItem[];
  resolvedWarnings: QAIssueItem[];
  remainingBlockers: QAIssueItem[];
  remainingWarnings: QAIssueItem[];
  notes: string[];
}

export function isBlockerFixPrompt(userMessage: string): boolean {
  const lower = String(userMessage || '').trim().toLowerCase();
  if (!lower) return false;
  return (
    /\b(fix|resolve|clear|repair|address)\b.*\b(blocker|blockers|blocking|critical|qa|issues?|warnings?|errors?)\b/i.test(
      lower
    ) ||
    /\b(critical\s+blockers?|blocking\s+errors?|failing\s+qa)\b/i.test(lower)
  );
}

export function runLocalDeterministicBlockerFix(
  project: CourseProject
): DeterministicBlockerFixResult {
  const beforeAudit = runStructuralAndConsistencyAudit(project);
  let working: CourseProject = project;
  const notes: string[] = [];

  // 1. Apply all safe deterministic Stage 5 fixes (0 AI tokens)
  const stage5Res = applyAllSafeStage5QuickFixes(working);
  if (stage5Res.fixedCount > 0) {
    working = stage5Res.nextProject;
    notes.push(...stage5Res.summaryNotes);
  }

  // 2. Apply deterministic Stage 4 structural/weight/mapping/MCQ-cleanup repairs when Stage 4 issues exist (0 AI tokens)
  const midAudit = runStructuralAndConsistencyAudit(working);
  const hasStage4RepairableIssue =
    midAudit.blockingErrors.some(
      b =>
        b.stage === 4 ||
        b.id.startsWith('blk-mcq-key-ass-') ||
        b.id.includes('weight') ||
        b.id.includes('assessment')
    ) ||
    midAudit.warnings.some(
      w =>
        w.stage === 4 ||
        w.id.includes('weight') ||
        w.id.includes('align-flag') ||
        w.id.includes('rubric')
    );

  if (hasStage4RepairableIssue && (working.assessments?.items?.length || 0) > 0) {
    const stage4Repaired = autoFixStage4Assessments(working, {
      createStarterIfEmpty: false,
      rebalanceWeights: true,
      alignTo100: false,
    });
    const postStage4Audit = runStructuralAndConsistencyAudit(stage4Repaired);
    const reducedStage4Issues =
      postStage4Audit.blockingErrors.length < midAudit.blockingErrors.length ||
      postStage4Audit.warnings.length < midAudit.warnings.length;
    if (reducedStage4Issues) {
      working = stage4Repaired;
      notes.push('Repaired Stage 4 assessment weights, rubrics, and outcome alignment deterministically.');
    }
  }

  const afterAudit = runStructuralAndConsistencyAudit(working);
  const afterBlockerIds = new Set(afterAudit.blockingErrors.map(b => b.id));
  const afterWarningIds = new Set(afterAudit.warnings.map(w => w.id));

  const resolvedBlockers = beforeAudit.blockingErrors.filter(b => !afterBlockerIds.has(b.id));
  const resolvedWarnings = beforeAudit.warnings.filter(w => !afterWarningIds.has(w.id));
  const changed =
    stage5Res.fixedCount > 0 ||
    resolvedBlockers.length > 0 ||
    resolvedWarnings.length > 0;

  return {
    nextProject: changed ? working : project,
    changed,
    resolvedBlockers,
    resolvedWarnings,
    remainingBlockers: afterAudit.blockingErrors,
    remainingWarnings: afterAudit.warnings,
    notes,
  };
}

export function buildLocalBlockerActionProposals(
  project: CourseProject,
  blockers: QAIssueItem[]
): CopilotProposedChange[] {
  return blockers.slice(0, 6).map((issue, idx) => {
    const stageNum: WorkflowStage =
      issue.stage && issue.stage >= 1 && issue.stage <= 7
        ? (issue.stage as WorkflowStage)
        : 5;

    let targetType: CopilotProposedChange['targetType'] =
      stageNum === 1
        ? 'brief_note'
        : stageNum === 2
        ? 'curriculum_module'
        : stageNum === 3
        ? 'outcome'
        : stageNum === 4
        ? 'assessment_item'
        : 'lesson';
    let targetId: string | undefined = issue.lessonId;
    let moduleId: string | undefined;
    let moduleNumber: number | undefined = issue.moduleNumber;

    if (stageNum === 5) {
      const action = classifyStage5IssueAction(issue, project);
      if (action.targetType) targetType = action.targetType;
      if (action.targetId) targetId = action.targetId;
      if (action.moduleId) moduleId = action.moduleId;
      if (action.moduleNumber) moduleNumber = action.moduleNumber;
    } else if (stageNum === 4) {
      const assMatch = issue.id.match(/(?:ass|assessment)[-_](.+)$/i);
      const matchedAss =
        (assMatch && project.assessments.items.find(a => a.id === assMatch[1])) ||
        project.assessments.items.find(a =>
          issue.affectedSection?.toLowerCase().includes(a.title.toLowerCase())
        );
      if (matchedAss) {
        targetId = matchedAss.id;
        moduleId = matchedAss.moduleId;
      }
    }

    return {
      id: `local-blk-${idx}-${issue.id}`,
      targetType,
      targetId,
      moduleId,
      moduleNumber,
      stageHint: stageNum,
      executionMode: 'confirm',
      title: issue.affectedSection
        ? `${issue.rule} — ${issue.affectedSection}`
        : issue.rule,
      rationale: issue.description,
      afterPreview:
        issue.recommendedFix ||
        'Use "Regenerate with AI" below for a single targeted repair, or jump directly to this section.',
      patchPayload: { _actionOnly: true, issueId: issue.id },
      status: 'pending',
    };
  });
}
