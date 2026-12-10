import type {
  CourseProject,
  GeneratedLessonContent,
  GeneratedModuleContent,
  QAIssueItem,
} from '../types.js';
import { computeFullAlignmentReport } from './alignmentHelpers.js';
import {
  computeUpstreamStageSignatures,
  runStructuralAndConsistencyAudit,
} from './courseValidation.js';
import { relinkOrphanedContentModules } from './stage5Helpers.js';
import { parseEstimatedHours } from './validationChecks.js';

export type Stage5RegenTargetType = 'lesson' | 'scenario' | 'case_study' | 'knowledge_check';

export interface Stage5IssueAction {
  kind: 'quick_fix' | 'regenerate' | 'expand_stubs' | 'draft_intro' | 'generate_missing' | 'navigate';
  label: string;
  isSafeBatchFix: boolean;
  moduleNumber?: number;
  moduleId?: string;
  lessonId?: string;
  targetType?: Stage5RegenTargetType;
  targetId?: string;
  instruction?: string;
}

const GIVEAWAY_OPTION_REGEX =
  /\b(all of the above|none of the above|all the above|none the above)\b/i;

const LEGAL_DISCLAIMER_NOTE =
  'Note: Provided for educational purposes only — does not constitute formal legal advice (SME to verify).';

const STAGE5_COURSE_WIDE_BLOCKER_PREFIXES = [
  'blk-incomplete-content',
  'blk-missing-mod-',
  'blk-empty-mod-lessons-',
  'blk-nqf-level-contradiction-stage-',
  'blk-accreditation-contradiction-stage-',
  'blk-unverified-accreditation-claim',
  'blk-unsupported-regulated',
];

function isStage5CourseWideBlocker(issueId: string): boolean {
  return STAGE5_COURSE_WIDE_BLOCKER_PREFIXES.some(
    prefix => issueId === prefix || issueId.startsWith(prefix)
  );
}

/**
 * Applies a regenerated Stage 5 item cleanly to the project and clears all stale
 * `needsAuthoring` / `needsAuthoringReason` flags on the item, its key terminology,
 * and the matching Stage 2 planned lesson.
 */
export function applyRegeneratedStage5ItemToProject(
  project: CourseProject,
  params: {
    targetType: Stage5RegenTargetType;
    moduleId: string;
    targetId: string;
    updatedItem: any;
  }
): CourseProject {
  const sigs = computeUpstreamStageSignatures(project);
  let clearedLessonPlanId: string | undefined;

  const nextModules = (project.content?.modules || []).map(m => {
    if (m.moduleId !== params.moduleId) return m;
    if (params.targetType === 'lesson') {
      return {
        ...m,
        lessons: (m.lessons || []).map(l => {
          if (l.id !== params.targetId) return l;
          clearedLessonPlanId = l.lessonPlanId || params.updatedItem?.lessonPlanId;
          const merged: GeneratedLessonContent = {
            ...l,
            ...params.updatedItem,
            id: l.id,
            lessonPlanId: l.lessonPlanId || params.updatedItem?.lessonPlanId,
            keyTerminology: Array.isArray(params.updatedItem?.keyTerminology)
              ? params.updatedItem.keyTerminology.map((kt: any) => ({
                  term: String(kt?.term || '').trim(),
                  definition: String(kt?.definition || '').trim(),
                  needsAuthoring: false,
                }))
              : (l.keyTerminology || []).map(kt => ({ ...kt, needsAuthoring: false })),
            needsAuthoring: false,
            editStatus: 'ai_draft',
          };
          delete merged.needsAuthoringReason;
          return merged;
        }),
      };
    }
    if (params.targetType === 'scenario') {
      return {
        ...m,
        scenarios: (m.scenarios || []).map(s => {
          if (s.id !== params.targetId) return s;
          const merged = {
            ...s,
            ...params.updatedItem,
            id: s.id,
            needsAuthoring: false,
          };
          delete merged.needsAuthoringReason;
          return merged;
        }),
      };
    }
    if (params.targetType === 'case_study') {
      return {
        ...m,
        workplaceCaseStudies: (m.workplaceCaseStudies || []).map(c => {
          if (c.id !== params.targetId) return c;
          const merged = {
            ...c,
            ...params.updatedItem,
            id: c.id,
            needsAuthoring: false,
          };
          delete merged.needsAuthoringReason;
          return merged;
        }),
      };
    }
    return {
      ...m,
      knowledgeChecks: (m.knowledgeChecks || []).map(k =>
        k.id === params.targetId ? { ...k, ...params.updatedItem, id: k.id } : k
      ),
    };
  });

  const nextCurriculumModules =
    params.targetType === 'lesson'
      ? (project.curriculum?.modules || []).map(pm => {
          if (pm.id !== params.moduleId) return pm;
          return {
            ...pm,
            lessons: (pm.lessons || []).map(pl => {
              const matches =
                pl.id === clearedLessonPlanId ||
                pl.id === params.targetId;
              if (!matches || !pl.needsAuthoring) return pl;
              const cleaned = { ...pl, needsAuthoring: false };
              delete cleaned.needsAuthoringReason;
              return cleaned;
            }),
          };
        })
      : project.curriculum?.modules || [];

  return {
    ...project,
    curriculum:
      params.targetType === 'lesson'
        ? {
            ...project.curriculum,
            modules: nextCurriculumModules,
          }
        : project.curriculum,
    content: {
      ...project.content,
      upstreamCurriculumSignature: sigs.curriculumSignature,
      upstreamOutcomesSignature: sigs.outcomesSignature,
      modules: nextModules,
      approval: { approved: false },
    },
  };
}

/**
 * Returns the remaining live critical blockers specifically attached to a regenerated
 * Stage 5 target item so callers (server retry loop & UI) can verify blocker clearance.
 */
export function getRemainingBlockersForStage5Target(
  project: CourseProject,
  params: {
    targetType: Stage5RegenTargetType;
    moduleId: string;
    targetId: string;
  }
): QAIssueItem[] {
  const audit = runStructuralAndConsistencyAudit(project);
  const mod = (project.content?.modules || []).find(m => m.moduleId === params.moduleId);
  const modNum = mod?.moduleNumber;

  return audit.blockingErrors.filter(issue => {
    if (params.targetType === 'lesson') {
      if (issue.lessonId === params.targetId) return true;
      if (issue.id.endsWith(`-${params.targetId}`)) return true;
      return false;
    }
    if (params.targetType === 'scenario') {
      if (issue.id === `blk-incomplete-scenario-${modNum}-${params.targetId}`) return true;
      if (issue.id === `blk-placeholder-content-sc-${modNum}-${params.targetId}`) return true;
      return issue.id.includes(`-sc-`) && issue.id.endsWith(`-${params.targetId}`);
    }
    if (params.targetType === 'case_study') {
      if (issue.id === `blk-incomplete-case-study-${modNum}-${params.targetId}`) return true;
      if (issue.id === `blk-placeholder-content-cs-${modNum}-${params.targetId}`) return true;
      return issue.id.includes(`-cs-`) && issue.id.endsWith(`-${params.targetId}`);
    }
    if (params.targetType === 'knowledge_check') {
      if (issue.id === `blk-mcq-key-kc-${modNum}-${params.targetId}`) return true;
      return issue.id.includes(`-kc-`) && issue.id.endsWith(`-${params.targetId}`);
    }
    return false;
  });
}

export function getStage5AuditIssues(project: CourseProject): QAIssueItem[] {
  const audit = runStructuralAndConsistencyAudit(project);
  const all = [...audit.blockingErrors, ...audit.warnings];
  const hasStage5Modules = (project.content?.modules?.length || 0) > 0;
  return all.filter(
    issue =>
      issue.stage === 5 ||
      (hasStage5Modules &&
        (issue.id === 'warn-duration-contradiction' || issue.id === 'warn-duration-variance'))
  );
}

function findTargetIdsFromIssue(
  issue: QAIssueItem,
  project: CourseProject
): {
  moduleId?: string;
  moduleNumber?: number;
  lessonId?: string;
  scenarioId?: string;
  caseStudyId?: string;
  kcId?: string;
} {
  const modules = project.content?.modules || [];
  let mod =
    (issue.moduleNumber
      ? modules.find(m => m.moduleNumber === issue.moduleNumber)
      : undefined) || undefined;

  if (!mod && issue.affectedSection) {
    const mMatch = issue.affectedSection.match(/\bModule\s+(\d+)\b/i);
    if (mMatch) {
      const num = Number(mMatch[1]);
      mod = modules.find(m => m.moduleNumber === num);
    }
  }

  let lessonId = issue.lessonId;
  if (!lessonId && issue.affectedSection) {
    const titleMatch = issue.affectedSection.match(/Lesson\s+"([^"]+)"/i);
    if (titleMatch) {
      const targetTitle = titleMatch[1].trim().toLowerCase();
      for (const m of mod ? [mod] : modules) {
        const found = (m.lessons || []).find(l => l.title.trim().toLowerCase() === targetTitle);
        if (found) {
          mod = m;
          lessonId = found.id;
          break;
        }
      }
    }
  }

  // Extract IDs from known issue ID patterns
  const scMatch = issue.id.match(
    /^(?:blk-incomplete-scenario|blk-placeholder-content-sc|warn-missing-facilitator-separation-sc)-\d+-(.+)$/
  );
  if (scMatch) {
    const scId = scMatch[1];
    for (const m of mod ? [mod] : modules) {
      if ((m.scenarios || []).some(s => s.id === scId)) {
        return { moduleId: m.moduleId, moduleNumber: m.moduleNumber, scenarioId: scId };
      }
    }
  }

  const csMatch = issue.id.match(
    /^(?:blk-incomplete-case-study|blk-placeholder-content-cs|warn-missing-facilitator-separation-cs)-\d+-(.+)$/
  );
  if (csMatch) {
    const csId = csMatch[1];
    for (const m of mod ? [mod] : modules) {
      if ((m.workplaceCaseStudies || []).some(c => c.id === csId)) {
        return { moduleId: m.moduleId, moduleNumber: m.moduleNumber, caseStudyId: csId };
      }
    }
  }

  const kcMatch = issue.id.match(/^(?:blk-mcq-key-kc|warn-mcq-quality-kc)-\d+-(.+)$/);
  if (kcMatch) {
    const kcId = kcMatch[1];
    for (const m of mod ? [mod] : modules) {
      if ((m.knowledgeChecks || []).some(k => k.id === kcId)) {
        return { moduleId: m.moduleId, moduleNumber: m.moduleNumber, kcId };
      }
    }
  }

  if (!lessonId) {
    const placeholderLessonMatch = issue.id.match(/^blk-placeholder-content-m\d+-(.+)$/);
    const lessonIdSuffixMatch =
      placeholderLessonMatch ||
      issue.id.match(
        /^(?:blk-short-lesson|blk-duplicate-lesson-sections|blk-generic-term|warn-ped-thin-lesson|warn-ped-outcome-echo|warn-generic-filler)-\d+-(.+)$/
      );
    if (lessonIdSuffixMatch) {
      const candidateId = lessonIdSuffixMatch[1];
      for (const m of mod ? [mod] : modules) {
        const found = (m.lessons || []).find(l => l.id === candidateId);
        if (found) {
          mod = m;
          lessonId = found.id;
          break;
        }
      }
    }
  }

  // Never falsely bind course-wide / module-wide blockers to Module 1 Lesson 1
  if (isStage5CourseWideBlocker(issue.id) || issue.id === 'blk-placeholders') {
    return {
      moduleId: mod?.moduleId,
      moduleNumber: mod?.moduleNumber,
      lessonId,
    };
  }

  if (!lessonId && mod?.lessons?.[0]) {
    lessonId = mod.lessons[0].id;
  } else if (!mod && modules[0]) {
    mod = modules[0];
    lessonId = lessonId || mod.lessons?.[0]?.id;
  }

  return {
    moduleId: mod?.moduleId,
    moduleNumber: mod?.moduleNumber,
    lessonId,
  };
}

export function isStage5StubIssue(issue: QAIssueItem, project: CourseProject): boolean {
  const loc = findTargetIdsFromIssue(issue, project);
  const mod = (project.content?.modules || []).find(m => m.moduleId === loc.moduleId);
  if (!mod) return false;

  if (issue.id.startsWith('warn-align-flag-unauthored-lesson-')) return true;

  if (loc.scenarioId) {
    const sc = mod.scenarios?.find(s => s.id === loc.scenarioId);
    if (sc?.needsAuthoring) return true;
  }
  if (loc.caseStudyId) {
    const cs = mod.workplaceCaseStudies?.find(c => c.id === loc.caseStudyId);
    if (cs?.needsAuthoring) return true;
  }
  if (loc.lessonId) {
    const les = mod.lessons?.find(l => l.id === loc.lessonId);
    if (les?.needsAuthoring) return true;
    if (
      issue.id.startsWith('blk-generic-term-') &&
      les?.keyTerminology?.some(kt => kt.needsAuthoring)
    ) {
      return true;
    }
  }
  return false;
}

export function classifyStage5IssueAction(
  issue: QAIssueItem,
  project: CourseProject
): Stage5IssueAction {
  const loc = findTargetIdsFromIssue(issue, project);

  if (
    issue.id === 'blk-incomplete-content' ||
    issue.id.startsWith('blk-missing-mod-') ||
    issue.id.startsWith('blk-empty-mod-lessons-')
  ) {
    return {
      kind: 'generate_missing',
      label: 'Generate Missing Content',
      isSafeBatchFix: false,
      moduleNumber: loc.moduleNumber,
      moduleId: loc.moduleId,
    };
  }

  if (
    issue.id === 'blk-nqf-level-contradiction-stage-5' ||
    issue.id === 'blk-accreditation-contradiction-stage-5' ||
    issue.id === 'blk-unverified-accreditation-claim'
  ) {
    return {
      kind: 'quick_fix',
      label: 'Quick Fix',
      isSafeBatchFix: true,
      moduleNumber: loc.moduleNumber,
      moduleId: loc.moduleId,
    };
  }

  if (issue.id === 'blk-unsupported-regulated') {
    return {
      kind: 'quick_fix',
      label: 'Mark for SME Review',
      isSafeBatchFix: false,
      moduleNumber: loc.moduleNumber,
      moduleId: loc.moduleId,
    };
  }

  if (isStage5StubIssue(issue, project)) {
    const targetType: Stage5RegenTargetType | undefined = loc.scenarioId
      ? 'scenario'
      : loc.caseStudyId
      ? 'case_study'
      : loc.lessonId
      ? 'lesson'
      : undefined;
    const targetId = loc.scenarioId || loc.caseStudyId || loc.lessonId;
    return {
      kind: 'expand_stubs',
      label: 'Expand Stub with AI',
      isSafeBatchFix: false,
      moduleNumber: loc.moduleNumber,
      moduleId: loc.moduleId,
      lessonId: loc.lessonId,
      targetType,
      targetId,
      instruction: issue.recommendedFix || issue.description,
    };
  }

  if (issue.id === 'warn-missing-course-intro') {
    return {
      kind: 'draft_intro',
      label: 'Draft Intro with AI',
      isSafeBatchFix: false,
    };
  }

  // Check whether broken/weak KC can be fixed deterministically (only duplicate/giveaway/rationale cleanup
  // with >= 4 real options and valid key; NEVER fabricate placeholder options)
  let kcFixIsDeterministic = false;
  if (
    (issue.id.startsWith('warn-mcq-quality-kc-') || issue.id.startsWith('blk-mcq-key-kc-')) &&
    loc.moduleId &&
    loc.kcId
  ) {
    const mod = (project.content?.modules || []).find(m => m.moduleId === loc.moduleId);
    const kc = mod?.knowledgeChecks?.find(k => k.id === loc.kcId);
    if (kc) {
      const cleaned = repairKnowledgeCheckItem(kc, mod?.title || '');
      kcFixIsDeterministic =
        cleaned.options.length >= 4 &&
        Number.isInteger(cleaned.correctIndex) &&
        cleaned.correctIndex >= 0 &&
        cleaned.correctIndex < cleaned.options.length;
    }
  }

  // Deterministic 1-click Quick Fixes
  const isDeterministicQuickFix =
    issue.id === 'warn-missing-legal-disclaimer' ||
    issue.id.startsWith('warn-lesson-missing-legal-disclaimer-') ||
    issue.id === 'warn-marketing-pack-sme-verify-tag' ||
    (issue.id.startsWith('warn-lesson-inline-statute-citation-') && (project.sources?.length || 0) > 0) ||
    (issue.id === 'warn-missing-inline-citations' && (project.sources?.length || 0) > 0) ||
    issue.id.startsWith('warn-unverified-stat-') ||
    kcFixIsDeterministic ||
    issue.id.startsWith('warn-missing-facilitator-separation-cs-') ||
    issue.id.startsWith('warn-missing-facilitator-separation-sc-') ||
    issue.id === 'warn-orphan-content-modules' ||
    issue.id === 'warn-acc-navigation' ||
    issue.id === 'warn-acc-tables' ||
    issue.id === 'warn-acc-alt-text' ||
    issue.id === 'warn-lms-output-readiness' ||
    issue.id === 'warn-duration-contradiction' ||
    issue.id === 'warn-duration-variance' ||
    issue.id.startsWith('warn-align-flag-orphan-lesson-');

  if (isDeterministicQuickFix) {
    return {
      kind: 'quick_fix',
      label: 'Quick Fix',
      isSafeBatchFix: true,
      moduleNumber: loc.moduleNumber,
      moduleId: loc.moduleId,
      lessonId: loc.lessonId,
      targetType: loc.kcId
        ? 'knowledge_check'
        : loc.scenarioId
        ? 'scenario'
        : loc.caseStudyId
        ? 'case_study'
        : 'lesson',
      targetId: loc.kcId || loc.scenarioId || loc.caseStudyId || loc.lessonId,
    };
  }

  if (loc.scenarioId && loc.moduleId) {
    return {
      kind: 'regenerate',
      label: 'Regenerate with AI',
      isSafeBatchFix: false,
      moduleNumber: loc.moduleNumber,
      moduleId: loc.moduleId,
      targetType: 'scenario',
      targetId: loc.scenarioId,
      instruction: issue.recommendedFix || issue.description,
    };
  }

  if (loc.caseStudyId && loc.moduleId) {
    return {
      kind: 'regenerate',
      label: 'Regenerate with AI',
      isSafeBatchFix: false,
      moduleNumber: loc.moduleNumber,
      moduleId: loc.moduleId,
      targetType: 'case_study',
      targetId: loc.caseStudyId,
      instruction: issue.recommendedFix || issue.description,
    };
  }

  if (loc.kcId && loc.moduleId) {
    return {
      kind: 'regenerate',
      label: 'Repair KC with AI',
      isSafeBatchFix: false,
      moduleNumber: loc.moduleNumber,
      moduleId: loc.moduleId,
      targetType: 'knowledge_check',
      targetId: loc.kcId,
      instruction:
        issue.recommendedFix ||
        'Repair this knowledge check with 4 authentic domain-accurate options and a verified answer key.',
    };
  }

  if (loc.lessonId && loc.moduleId) {
    return {
      kind: 'regenerate',
      label: 'Regenerate with AI',
      isSafeBatchFix: false,
      moduleNumber: loc.moduleNumber,
      moduleId: loc.moduleId,
      lessonId: loc.lessonId,
      targetType: 'lesson',
      targetId: loc.lessonId,
      instruction: issue.recommendedFix || issue.description,
    };
  }

  return {
    kind: 'navigate',
    label: 'Go to Section',
    isSafeBatchFix: false,
    moduleNumber: loc.moduleNumber,
    moduleId: loc.moduleId,
    lessonId: loc.lessonId,
  };
}

function repairKnowledgeCheckItem(
  kc: GeneratedModuleContent['knowledgeChecks'][number],
  moduleTitle: string
) {
  const rawOpts = Array.isArray(kc.options) ? kc.options : [];
  const rawCorrectIdx = Number.isInteger(kc.correctIndex) ? kc.correctIndex : -1;
  const deduped: string[] = [];
  const seen = new Set<string>();
  let remappedCorrectIdx = -1;

  rawOpts.forEach((opt, idx) => {
    const trimmed = String(opt || '').trim();
    if (!trimmed || GIVEAWAY_OPTION_REGEX.test(trimmed)) return;
    if (/^Option\s+[A-D]$/i.test(trimmed)) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (idx === rawCorrectIdx && remappedCorrectIdx === -1) {
      remappedCorrectIdx = deduped.length;
    }
    deduped.push(trimmed);
  });

  // Attempt deterministic key inference from explanation ONLY when real options match unambiguously
  if (remappedCorrectIdx === -1 && deduped.length >= 2 && kc.explanation?.trim()) {
    const expLower = kc.explanation.toLowerCase();
    const matched = deduped
      .map((opt, idx) => ({ idx, match: opt.length >= 6 && expLower.includes(opt.toLowerCase()) }))
      .filter(x => x.match);
    if (matched.length === 1) {
      remappedCorrectIdx = matched[0].idx;
    }
  }

  const validKey = remappedCorrectIdx >= 0 && remappedCorrectIdx < deduped.length;
  return {
    ...kc,
    options: deduped,
    correctIndex: validKey ? remappedCorrectIdx : -1,
    explanation:
      kc.explanation?.trim() ||
      (validKey
        ? `Option ${String.fromCharCode(65 + remappedCorrectIdx)} is correct based on ${moduleTitle} standards.`
        : ''),
  };
}

function fixPipeTables(text: string): string {
  if (!text || !/\|[^\n]+\|/.test(text)) return text;
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    const trimmed = line.trim();
    const nextTrimmed = (lines[i + 1] || '').trim();
    const isTableRow = trimmed.startsWith('|') && trimmed.endsWith('|');
    const prevWasTableRow = i > 0 && lines[i - 1].trim().startsWith('|');
    const nextIsTableRow = nextTrimmed.startsWith('|');
    const nextIsSeparator = /\|\s*:?-{2,}:?\s*\|/.test(nextTrimmed);
    if (isTableRow && !prevWasTableRow && nextIsTableRow && !nextIsSeparator) {
      const colCount = Math.max(2, trimmed.split('|').length - 2);
      out.push(`| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`);
    }
  }
  return out.join('\n');
}

function fixVisualAltText(text: string, lessonTitle: string): string {
  if (!text) return text;
  let updated = text.replace(
    /!\[\s*\]\(([^)]+)\)/g,
    `![Diagram illustrating ${lessonTitle}]($1)`
  );
  const hasUnexplainedDiagramRef =
    /\b(diagram|figure|chart|graph|screenshot|image)\b/i.test(updated) &&
    !/\b(alt|caption|shows|depicts|illustrates|table|step|describes)\b/i.test(updated);
  if (hasUnexplainedDiagramRef) {
    updated = `${updated.trim()}\n\n*Caption: This visual aid illustrates the key workflow steps covered in "${lessonTitle}".*`;
  }
  return updated;
}

export function applyStage5QuickFix(
  project: CourseProject,
  issue: QAIssueItem
): { nextProject: CourseProject; applied: boolean; detail: string } {
  const clone: CourseProject = JSON.parse(JSON.stringify(project));
  const loc = findTargetIdsFromIssue(issue, clone);
  const contentMods = clone.content?.modules || [];

  // 1. Orphan content modules
  if (issue.id === 'warn-orphan-content-modules') {
    const relinked = relinkOrphanedContentModules(clone, { dropUnmatched: true });
    return {
      nextProject: relinked,
      applied: true,
      detail: 'Re-linked Stage 5 modules to updated Stage 2 curriculum IDs.',
    };
  }

  // 2. Orphan authored Stage 5 lesson mapping (surgical Stage 5/2 outcome link — never touches Stage 4 assessments)
  if (issue.id.startsWith('warn-align-flag-orphan-lesson-')) {
    const modOutcomes = clone.outcomes?.moduleOutcomes || [];
    const courseOutcomes = clone.outcomes?.courseOutcomes || [];
    const validIds = new Set([...courseOutcomes, ...modOutcomes].map(o => o.id));
    let mappedCount = 0;

    for (const gm of contentMods) {
      const sameModPool = modOutcomes.filter(o => o.moduleId === gm.moduleId).map(o => o.id);
      const fallbackPool =
        sameModPool.length > 0 ? sameModPool : courseOutcomes.map(o => o.id);
      if (fallbackPool.length === 0) continue;

      const pm = clone.curriculum?.modules?.find(m => m.id === gm.moduleId);
      for (const gl of gm.lessons || []) {
        if (gl.needsAuthoring) continue;
        const cleanExisting = (gl.outcomeIds || []).filter(id => validIds.has(id));
        if (cleanExisting.length === 0) {
          gl.outcomeIds = [fallbackPool[mappedCount % fallbackPool.length]];
          mappedCount++;
          if (pm && gl.lessonPlanId) {
            const pl = pm.lessons?.find(l => l.id === gl.lessonPlanId);
            if (pl && (!pl.outcomeIds || pl.outcomeIds.length === 0)) {
              pl.outcomeIds = [...gl.outcomeIds];
            }
          }
        }
      }
    }

    return {
      nextProject: clone,
      applied: mappedCount > 0,
      detail: 'Mapped unlinked Stage 5 lesson(s) directly to module/course outcomes without modifying Stage 4 assessments.',
    };
  }

  // 3. Duration reconciliation
  if (issue.id === 'warn-duration-contradiction' || issue.id === 'warn-duration-variance') {
    const declaredHours = parseEstimatedHours(clone.brief?.estimatedDuration);
    if (!declaredHours || declaredHours <= 0) {
      return {
        nextProject: project,
        applied: false,
        detail: 'Specify a numeric Estimated Duration in Stage 1 before scaling lesson durations.',
      };
    }
    const targetTotalMinutes = Math.round(declaredHours * 60);
    const assessmentMinutes = (clone.assessments?.items || []).reduce(
      (s, it) => s + (Number(it.durationMinutes) || 0),
      0
    );
    const targetLessonPool = Math.max(
      30,
      targetTotalMinutes - Math.min(assessmentMinutes, Math.floor(targetTotalMinutes * 0.4))
    );

    const plannedLessonRefs: Array<{ modIdx: number; lesIdx: number; minutes: number }> = [];
    (clone.curriculum?.modules || []).forEach((pm, modIdx) => {
      (pm.lessons || []).forEach((pl, lesIdx) => {
        plannedLessonRefs.push({
          modIdx,
          lesIdx,
          minutes: Math.max(10, Number(pl.durationMinutes) || 30),
        });
      });
    });

    if (plannedLessonRefs.length === 0) {
      return { nextProject: project, applied: false, detail: 'No planned lessons found to scale.' };
    }

    const currentSum = plannedLessonRefs.reduce((s, r) => s + r.minutes, 0) || plannedLessonRefs.length * 30;
    const scaled = plannedLessonRefs.map(r => Math.max(10, Math.round((r.minutes / currentSum) * targetLessonPool)));
    let diff = targetLessonPool - scaled.reduce((s, v) => s + v, 0);
    let idx = 0;
    while (diff !== 0 && idx < scaled.length * 20) {
      const i = idx % scaled.length;
      if (diff > 0) {
        scaled[i] += 1;
        diff -= 1;
      } else if (scaled[i] > 10) {
        scaled[i] -= 1;
        diff += 1;
      }
      idx++;
    }

    const scaledByPlanId = new Map<string, number>();
    plannedLessonRefs.forEach((ref, i) => {
      const lesson = clone.curriculum.modules[ref.modIdx].lessons[ref.lesIdx];
      lesson.durationMinutes = scaled[i];
      scaledByPlanId.set(lesson.id, scaled[i]);
    });

    for (const cm of contentMods) {
      for (const gl of cm.lessons || []) {
        const matchedMinutes = gl.lessonPlanId ? scaledByPlanId.get(gl.lessonPlanId) : undefined;
        if (matchedMinutes !== undefined) {
          gl.durationMinutes = matchedMinutes;
        }
      }
    }

    return {
      nextProject: clone,
      applied: true,
      detail: `Reconciled lesson durations to match ${declaredHours}h (${targetTotalMinutes} min) notional target.`,
    };
  }

  // 4. Module 1 educational non-legal-advice disclaimer
  if (issue.id === 'warn-missing-legal-disclaimer') {
    const mod1 = contentMods.find(m => m.moduleNumber === 1) || contentMods[0];
    if (!mod1) return { nextProject: project, applied: false, detail: 'No Stage 5 modules found.' };
    if (!mod1.introduction?.includes('educational purposes only')) {
      mod1.introduction = `${(mod1.introduction || `Welcome to ${mod1.title}.`).trim()}\n\n${LEGAL_DISCLAIMER_NOTE}`;
    }
    return {
      nextProject: clone,
      applied: true,
      detail: 'Added educational non-legal-advice disclaimer to Module 1 introduction.',
    };
  }

  // 5. Lesson-level non-legal-advice disclaimer
  if (issue.id.startsWith('warn-lesson-missing-legal-disclaimer-') && loc.moduleId && loc.lessonId) {
    const mod = contentMods.find(m => m.moduleId === loc.moduleId);
    const lesson = mod?.lessons?.find(l => l.id === loc.lessonId);
    if (!lesson) return { nextProject: project, applied: false, detail: 'Target lesson not found.' };
    const targetText = lesson.practicalApplication?.trim()
      ? 'practicalApplication'
      : 'explanation';
    lesson[targetText] = `${(lesson[targetText] || '').trim()}\n\n${LEGAL_DISCLAIMER_NOTE}`;
    return {
      nextProject: clone,
      applied: true,
      detail: `Added educational non-legal-advice disclaimer to "${lesson.title}".`,
    };
  }

  // 6. Marketing pack SME-verify tag
  if (issue.id === 'warn-marketing-pack-sme-verify-tag') {
    const mod1 = contentMods.find(m => m.moduleNumber === 1) || contentMods[0];
    if (!mod1) return { nextProject: project, applied: false, detail: 'No Stage 5 modules found.' };
    mod1.summary = `${(mod1.summary || `Summary of ${mod1.title}.`).trim()} (Statutory citations require SME to verify before formal release.)`;
    return {
      nextProject: clone,
      applied: true,
      detail: 'Marked Module 1 regulatory citations with "SME to verify".',
    };
  }

  // 7. Inline source citation mapping (only when verified/registered sources exist)
  if (
    (issue.id === 'warn-missing-inline-citations' ||
      issue.id.startsWith('warn-lesson-inline-statute-citation-')) &&
    (clone.sources?.length || 0) > 0
  ) {
    const mod =
      (loc.moduleId ? contentMods.find(m => m.moduleId === loc.moduleId) : undefined) ||
      contentMods[0];
    const lesson =
      (loc.lessonId ? mod?.lessons?.find(l => l.id === loc.lessonId) : undefined) ||
      mod?.lessons?.find(l => l.explanation?.trim());
    if (!lesson) return { nextProject: project, applied: false, detail: 'No lesson found to annotate.' };
    if (!/\[Source\s*1\]/i.test(lesson.explanation || '')) {
      lesson.explanation = `${(lesson.explanation || '').trim()}\n\nReference Alignment: Grounded in registered course documentation ([Source 1] — SME to verify).`;
    }
    return {
      nextProject: clone,
      applied: true,
      detail: `Linked "${lesson.title}" to registered [Source 1].`,
    };
  }

  // 8. Unverified statistics -> label clearly as illustrative hypothetical scenario
  if (issue.id.startsWith('warn-unverified-stat-')) {
    const weMatch = issue.affectedSection?.match(
      /Module\s+(\d+)\s*·\s*Lesson\s+"([^"]+)"\s*Worked Example\s+(\d+)/i
    );
    if (weMatch) {
      const modNum = Number(weMatch[1]);
      const lessonTitle = weMatch[2].trim().toLowerCase();
      const exIdx = Number(weMatch[3]) - 1;
      const mod = contentMods.find(m => m.moduleNumber === modNum);
      const lesson = mod?.lessons?.find(l => l.title.trim().toLowerCase() === lessonTitle);
      if (lesson && Array.isArray(lesson.workedExamples) && lesson.workedExamples[exIdx] !== undefined) {
        lesson.workedExamples[exIdx] = `${lesson.workedExamples[exIdx].trim()} (Illustrative hypothetical scenario — not real data.)`;
        return {
          nextProject: clone,
          applied: true,
          detail: `Labelled Worked Example ${exIdx + 1} in "${lesson.title}" as illustrative hypothetical data.`,
        };
      }
    }

    const csMatch = issue.affectedSection?.match(/Module\s+(\d+)\s*·\s*Case Study\s+"([^"]+)"/i);
    if (csMatch) {
      const modNum = Number(csMatch[1]);
      const csTitle = csMatch[2].trim().toLowerCase();
      const mod = contentMods.find(m => m.moduleNumber === modNum);
      const cs = mod?.workplaceCaseStudies?.find(c => c.title.trim().toLowerCase() === csTitle);
      if (cs) {
        cs.background = `${(cs.background || '').trim()} (Illustrative hypothetical scenario — not real data.)`;
        return {
          nextProject: clone,
          applied: true,
          detail: `Labelled Case Study "${cs.title}" as illustrative hypothetical data.`,
        };
      }
    }
    return {
      nextProject: project,
      applied: false,
      detail: 'Could not locate the exact example or case study automatically.',
    };
  }

  // 9. Knowledge check key/quality repair
  if (
    (issue.id.startsWith('warn-mcq-quality-kc-') || issue.id.startsWith('blk-mcq-key-kc-')) &&
    loc.moduleId &&
    loc.kcId
  ) {
    const mod = contentMods.find(m => m.moduleId === loc.moduleId);
    const kcIdx = mod?.knowledgeChecks?.findIndex(k => k.id === loc.kcId) ?? -1;
    if (mod && kcIdx >= 0) {
      mod.knowledgeChecks[kcIdx] = repairKnowledgeCheckItem(mod.knowledgeChecks[kcIdx], mod.title);
      return {
        nextProject: clone,
        applied: true,
        detail: `Repaired Knowledge Check options, answer key, and rationale in Module ${mod.moduleNumber}.`,
      };
    }
  }

  // 10. Facilitator notes separation on case studies & scenarios
  if (
    issue.id.startsWith('warn-missing-facilitator-separation-cs-') &&
    loc.moduleId &&
    loc.caseStudyId
  ) {
    const mod = contentMods.find(m => m.moduleId === loc.moduleId);
    const cs = mod?.workplaceCaseStudies?.find(c => c.id === loc.caseStudyId);
    if (cs) {
      if (!Array.isArray(cs.analysisQuestions) || cs.analysisQuestions.length === 0) {
        cs.analysisQuestions = [
          `What primary workplace risk or opportunity does "${cs.title}" highlight?`,
          'Which controls and human sign-off checkpoints should be applied before action?',
        ];
      }
      cs.facilitatorNotes =
        cs.facilitatorNotes?.trim() ||
        `Facilitator Debrief Guide: Guide learners to diagnose the root cause in "${cs.title}", weigh compliance and operational trade-offs, and document clear verification checkpoints before sign-off.`;
      return {
        nextProject: clone,
        applied: true,
        detail: `Added facilitator debrief guide to Case Study "${cs.title}".`,
      };
    }
  }

  if (
    issue.id.startsWith('warn-missing-facilitator-separation-sc-') &&
    loc.moduleId &&
    loc.scenarioId
  ) {
    const mod = contentMods.find(m => m.moduleId === loc.moduleId);
    const sc = mod?.scenarios?.find(s => s.id === loc.scenarioId);
    if (sc) {
      sc.recommendedAction =
        sc.recommendedAction?.trim() ||
        sc.decisionOptions?.[0] ||
        'Verify facts, apply documented controls, and confirm human sign-off before execution.';
      sc.modelDebrief =
        sc.modelDebrief?.trim() ||
        `Model Debrief: Effective handling of "${sc.title}" requires ${sc.recommendedAction} while documenting risks and avoiding unverified assumptions.`;
      return {
        nextProject: clone,
        applied: true,
        detail: `Added model debrief guide to Scenario "${sc.title}".`,
      };
    }
  }

  // 11. Accessibility navigation (module introduction & summary)
  if (issue.id === 'warn-acc-navigation') {
    let fixed = 0;
    for (const cm of contentMods) {
      const pm = clone.curriculum?.modules?.find(m => m.id === cm.moduleId);
      if (!cm.introduction?.trim()) {
        cm.introduction = pm?.purpose?.trim()
          ? `This module covers ${cm.title}. ${pm.purpose}`
          : `Welcome to Module ${cm.moduleNumber}: ${cm.title}, building practical workplace capability step by step.`;
        fixed++;
      }
      if (!cm.summary?.trim()) {
        const keyTitles = (cm.lessons || []).map(l => l.title).filter(Boolean).join(', ');
        cm.summary = keyTitles
          ? `Module ${cm.moduleNumber} synthesis: You have completed ${keyTitles}. Apply these verified practices and governance checks in your daily workflow.`
          : `Module ${cm.moduleNumber} synthesis: Review core concepts, verify compliance checkpoints, and apply the practical methods covered in ${cm.title}.`;
        fixed++;
      }
    }
    return {
      nextProject: clone,
      applied: fixed > 0,
      detail: `Populated missing orientation introduction/summary across ${fixed} module field(s).`,
    };
  }

  // 12. Accessibility tables
  if (issue.id === 'warn-acc-tables') {
    for (const cm of contentMods) {
      for (const l of cm.lessons || []) {
        l.explanation = fixPipeTables(l.explanation || '');
        l.practicalApplication = fixPipeTables(l.practicalApplication || '');
        l.guidedActivity = fixPipeTables(l.guidedActivity || '');
      }
    }
    return {
      nextProject: clone,
      applied: true,
      detail: 'Inserted Markdown header separator rows into Stage 5 tables.',
    };
  }

  // 13. Accessibility alt text & captions
  if (issue.id === 'warn-acc-alt-text') {
    for (const cm of contentMods) {
      for (const l of cm.lessons || []) {
        l.explanation = fixVisualAltText(l.explanation || '', l.title);
        l.practicalApplication = fixVisualAltText(l.practicalApplication || '', l.title);
        l.guidedActivity = fixVisualAltText(l.guidedActivity || '', l.title);
      }
    }
    return {
      nextProject: clone,
      applied: true,
      detail: 'Added descriptive alt-text and visual captions to Stage 5 lessons.',
    };
  }

  // 14. LMS Output Readiness (module learningObjectives + lesson durations)
  if (issue.id === 'warn-lms-output-readiness') {
    let changed = 0;
    for (const cm of contentMods) {
      const pm = clone.curriculum?.modules?.find(m => m.id === cm.moduleId);
      if (!Array.isArray(cm.learningObjectives) || cm.learningObjectives.length === 0) {
        const modOutcomes = (clone.outcomes?.moduleOutcomes || [])
          .filter(o => o.moduleId === cm.moduleId)
          .map(o => o.statement);
        const derived =
          pm?.objectives?.filter(Boolean).length
            ? pm.objectives.filter(Boolean)
            : modOutcomes.length > 0
            ? modOutcomes
            : [`Apply the core principles of ${cm.title} in realistic workplace tasks.`];
        cm.learningObjectives = derived;
        changed++;
      }
      for (const l of cm.lessons || []) {
        if (!l.durationMinutes || l.durationMinutes <= 0) {
          l.durationMinutes = 30;
          changed++;
        }
      }
    }
    for (const pm of clone.curriculum?.modules || []) {
      for (const l of pm.lessons || []) {
        if (!l.durationMinutes || l.durationMinutes <= 0) {
          l.durationMinutes = 30;
          changed++;
        }
      }
    }
    return {
      nextProject: clone,
      applied: changed > 0,
      detail: 'Populated missing module learning objectives and positive lesson durations for LMS readiness.',
    };
  }

  // 15. Stage 5 NQF level contradiction -> reconcile mismatched NQF levels to Stage 1 declared NQF Level
  if (issue.id === 'blk-nqf-level-contradiction-stage-5') {
    const rawNqf = String(clone.brief?.saCompliance?.nqfLevel || '').trim();
    const nqfMatch = rawNqf.match(/\b(\d{1,2})\b/);
    const targetNqf = nqfMatch ? Number(nqfMatch[1]) : undefined;
    if (targetNqf && targetNqf >= 1 && targetNqf <= 10) {
      let replaced = 0;
      const reconcileText = (txt?: string): string => {
        if (!txt) return '';
        return txt.replace(/\bNQF\s*(?:Level|Lvl\.?)\s*(\d{1,2})\b/gi, (match, num) => {
          if (Number(num) !== targetNqf) {
            replaced++;
            return `NQF Level ${targetNqf}`;
          }
          return match;
        });
      };
      if (clone.content?.courseIntroduction) {
        clone.content.courseIntroduction.outcomesOverview = reconcileText(
          clone.content.courseIntroduction.outcomesOverview
        );
        clone.content.courseIntroduction.structureRoadmap = reconcileText(
          clone.content.courseIntroduction.structureRoadmap
        );
      }
      for (const cm of contentMods) {
        cm.introduction = reconcileText(cm.introduction);
        for (const l of cm.lessons || []) {
          l.explanation = reconcileText(l.explanation);
        }
      }
      if (replaced > 0) {
        return {
          nextProject: clone,
          applied: true,
          detail: `Reconciled ${replaced} Stage 5 NQF level reference(s) to NQF Level ${targetNqf}.`,
        };
      }
    }
  }

  // 16. Stage 5 unverified accreditation / credit-bearing claims -> replace with non-accredited alignment-ready wording
  if (
    issue.id === 'blk-accreditation-contradiction-stage-5' ||
    issue.id === 'blk-unverified-accreditation-claim'
  ) {
    const claimRx =
      /\b(?:formally accredited|saqa[- ]accredited|qcto[- ]accredited|seta[- ]accredited|carries\s+\d+\s+(?:nqf|saqa|cpd)\s+credits|registered qualification)\b/gi;
    let replaced = 0;
    const sanitizeText = (txt?: string): string => {
      if (!txt) return '';
      return txt.replace(claimRx, () => {
        replaced++;
        return 'alignment-ready (non-accredited)';
      });
    };
    if (clone.content?.courseIntroduction) {
      clone.content.courseIntroduction.whyThisMatters = sanitizeText(
        clone.content.courseIntroduction.whyThisMatters
      );
      clone.content.courseIntroduction.intendedLearners = sanitizeText(
        clone.content.courseIntroduction.intendedLearners
      );
      clone.content.courseIntroduction.prerequisitesSummary = sanitizeText(
        clone.content.courseIntroduction.prerequisitesSummary
      );
      clone.content.courseIntroduction.outcomesOverview = sanitizeText(
        clone.content.courseIntroduction.outcomesOverview
      );
      clone.content.courseIntroduction.structureRoadmap = sanitizeText(
        clone.content.courseIntroduction.structureRoadmap
      );
      clone.content.courseIntroduction.assessmentOverview = sanitizeText(
        clone.content.courseIntroduction.assessmentOverview
      );
    }
    for (const cm of contentMods) {
      cm.introduction = sanitizeText(cm.introduction);
      cm.summary = sanitizeText(cm.summary);
      for (const l of cm.lessons || []) {
        l.explanation = sanitizeText(l.explanation);
        l.practicalApplication = sanitizeText(l.practicalApplication);
        l.guidedActivity = sanitizeText(l.guidedActivity);
      }
    }
    if (replaced > 0) {
      return {
        nextProject: clone,
        applied: true,
        detail: `Replaced ${replaced} unverified accreditation/credit claim(s) in Stage 5 with non-accredited alignment-ready wording.`,
      };
    }
  }

  // 17. Unsupported claims in regulated subjects -> move UNSUPPORTED claims to NEEDS REVIEW for SME verification
  if (issue.id === 'blk-unsupported-regulated') {
    let flagged = 0;
    for (const cm of contentMods) {
      for (const l of cm.lessons || []) {
        for (const cl of l.sourceClaims || []) {
          if (cl.status === 'UNSUPPORTED') {
            cl.status = 'NEEDS REVIEW';
            if (cl.sourceTitle && !/sme to verify/i.test(cl.sourceTitle)) {
              cl.sourceTitle = `${cl.sourceTitle} (SME to verify)`;
            } else if (!cl.sourceTitle) {
              cl.sourceTitle = 'SME to verify';
            }
            flagged++;
          }
        }
      }
    }
    if (flagged > 0) {
      return {
        nextProject: clone,
        applied: true,
        detail: `Moved ${flagged} unsupported claim(s) to NEEDS REVIEW (SME to verify) so Stage 5 is unblocked while preserving audit visibility.`,
      };
    }
  }

  return {
    nextProject: project,
    applied: false,
    detail: 'This warning requires AI regeneration or manual editing.',
  };
}

export function applyAllSafeStage5QuickFixes(project: CourseProject): {
  nextProject: CourseProject;
  fixedCount: number;
  summaryNotes: string[];
} {
  let working = project;
  let fixedCount = 0;
  const summaryNotes: string[] = [];
  const attemptedIds = new Set<string>();

  for (let pass = 0; pass < 20; pass++) {
    const issues = getStage5AuditIssues(working);
    const nextSafe = issues.find(issue => {
      if (attemptedIds.has(issue.id)) return false;
      return classifyStage5IssueAction(issue, working).isSafeBatchFix;
    });
    if (!nextSafe) break;
    attemptedIds.add(nextSafe.id);
    const res = applyStage5QuickFix(working, nextSafe);
    if (res.applied) {
      working = res.nextProject;
      fixedCount++;
      summaryNotes.push(res.detail);
    }
  }

  if (fixedCount > 0) {
    const report = computeFullAlignmentReport(working);
    working = {
      ...working,
      assessments: {
        ...working.assessments,
        alignmentFlags: report.flags,
        alignmentScorePercent: report.scorePercent,
      },
    };
  }

  return {
    nextProject: working,
    fixedCount,
    summaryNotes,
  };
}

export type Stage5ModuleHelper = GeneratedLessonContent;
