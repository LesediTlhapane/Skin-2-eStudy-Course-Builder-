import type {
  AssessmentValidationSummary,
  AccessibilityAuditSummary,
  CourseProject,
  DeterministicCheckItem,
  DurationValidationSummary,
  QAIssueItem,
  SourceVerificationSummary,
  TechnicalValidationSummary,
} from '../types.js';
import {
  detectUnsupportedComplianceClaims,
  getUnresolvedComplianceRequirements,
} from './complianceGovernance.js';
import {
  ESTABLISHED_FRAMEWORK_ALLOWLIST,
  isTechnicalMLDomain,
  POPIA_SECTION_LOOKUP,
  resolveCompliancePackForBrief,
} from '../data/compliancePacks.js';

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

function countWords(text: string): number {
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function excerptAround(text: string, index: number, radius = 95): string {
  const start = Math.max(0, index - Math.floor(radius / 2));
  const end = Math.min(text.length, index + radius);
  const raw = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '...' : ''}${raw}${end < text.length ? '...' : ''}`;
}

export const ACCESSIBILITY_LIMITATIONS_NOTE =
  'Automated checks verify structural readability (sentence length, heading chunking, terminology support, diagram/image alt-captions, table header formatting, module orientation, and assessment instruction clarity). They do NOT audit visual colour contrast, keyboard focus order, PDF/LMS screen-reader ARIA tagging, or full WCAG 2.1 AA compliance — human assistive-technology testing is required.';

export const EXTERNAL_VERIFICATION_LIMITATION_NOTE =
  'Automated QA checks structural consistency, South African legislative citation patterns, ML technical pitfalls, and Source Register metadata. It does NOT automatically verify external URLs, court/regulatory updates, or unpublished corporate case figures against live external databases unless explicitly marked VERIFIED by a human reviewer.';

export function parseEstimatedHours(raw: string | undefined): number | null {
  if (!raw) return null;
  const text = raw.toLowerCase().trim();
  if (!text || text.includes('to be confirmed') || text === 'tbc') return null;

  const hoursMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:hr|hrs|hour|hours)\b/i);
  if (hoursMatch) return Number(hoursMatch[1]);

  const daysMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:day|days)\b/i);
  if (daysMatch) return Number(daysMatch[1]) * 7;

  const minsMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:min|mins|minute|minutes)\b/i);
  if (minsMatch) return Math.round((Number(minsMatch[1]) / 60) * 10) / 10;

  return null;
}

export function computeDurationValidation(project: CourseProject): DurationValidationSummary {
  const currModules = project.curriculum?.modules || [];
  const genModules = project.content?.modules || [];
  const assessmentItems = project.assessments?.items || [];

  const declaredDurationText = project.brief?.estimatedDuration || '';
  const declaredHours = parseEstimatedHours(declaredDurationText);
  const declaredMinutes = declaredHours !== null ? Math.round(declaredHours * 60) : null;

  const plannedLessonMinutes = currModules.reduce(
    (sum, m) => sum + (m.lessons || []).reduce((ls, l) => ls + (Number(l.durationMinutes) || 0), 0),
    0
  );
  const generatedLessonMinutes = genModules.reduce(
    (sum, m) => sum + (m.lessons || []).reduce((ls, l) => ls + (Number(l.durationMinutes) || 0), 0),
    0
  );
  const assessmentMinutes = assessmentItems.reduce(
    (sum, a) => sum + (Number(a.durationMinutes) || 0),
    0
  );

  const baseLessonMinutes =
    generatedLessonMinutes > 0 ? generatedLessonMinutes : plannedLessonMinutes;
  const totalReconciledMinutes = baseLessonMinutes + assessmentMinutes;

  if (declaredMinutes === null) {
    return {
      declaredDurationText: declaredDurationText || 'Unspecified',
      declaredMinutes: null,
      plannedLessonMinutes,
      generatedLessonMinutes,
      assessmentMinutes,
      totalReconciledMinutes,
      varianceMinutes: null,
      variancePercent: null,
      status: 'unspecified',
      summary: `Declared course duration ("${declaredDurationText || 'Unspecified'}") could not be parsed numerically. Lesson times total ${baseLessonMinutes} min${assessmentMinutes > 0 ? ` + ${assessmentMinutes} min assessments = ${totalReconciledMinutes} min` : ''}.`,
    };
  }

  const varianceMinutes = totalReconciledMinutes - declaredMinutes;
  const absVariance = Math.abs(varianceMinutes);
  const pctVariance = declaredMinutes > 0 ? absVariance / declaredMinutes : 0;
  const variancePercent =
    declaredMinutes > 0 ? Math.round((varianceMinutes / declaredMinutes) * 1000) / 10 : null;

  let status: DurationValidationSummary['status'] = 'aligned';
  if (pctVariance > 0.25 || absVariance > 90) {
    status = 'fail';
  } else if (pctVariance > 0.15) {
    status = 'warning';
  }

  const actualHrs = Math.round((totalReconciledMinutes / 60) * 10) / 10;
  const declaredHrs = Math.round((declaredMinutes / 60) * 10) / 10;

  return {
    declaredDurationText,
    declaredMinutes,
    plannedLessonMinutes,
    generatedLessonMinutes,
    assessmentMinutes,
    totalReconciledMinutes,
    varianceMinutes,
    variancePercent,
    status,
    summary:
      status === 'aligned'
        ? `Declared ${declaredHrs}h (${declaredMinutes} min) matches scheduled delivery within ±15% tolerance (${baseLessonMinutes} min lessons${assessmentMinutes > 0 ? ` + ${assessmentMinutes} min assessments` : ''} = ${totalReconciledMinutes} min / ${actualHrs}h).`
        : `Declared duration is ${declaredHrs}h (${declaredMinutes} min), while scheduled lessons (${baseLessonMinutes} min)${assessmentMinutes > 0 ? ` plus assessments (${assessmentMinutes} min)` : ''} total ${totalReconciledMinutes} min (${actualHrs}h) — variance of ${varianceMinutes > 0 ? '+' : ''}${varianceMinutes} min (${variancePercent !== null ? `${variancePercent > 0 ? '+' : ''}${variancePercent}%` : 'n/a'}).`,
  };
}

export function computeAssessmentValidation(project: CourseProject): AssessmentValidationSummary {
  const assessments = project.assessments;
  const items = assessments?.items || [];
  const declaredKnowledgeWeight = Number(assessments?.knowledgeWeightPercent) || 0;
  const declaredPracticalWeight = Number(assessments?.practicalWeightPercent) || 0;
  const passRequirementPercent = Number(assessments?.passRequirementPercent) || 0;

  const actualKnowledgeWeight = items
    .filter(it => it.assessmentDomain === 'knowledge')
    .reduce((s, it) => s + (Number(it.weightingPercent) || 0), 0);
  const actualPracticalWeight = items
    .filter(it => it.assessmentDomain === 'practical')
    .reduce((s, it) => s + (Number(it.weightingPercent) || 0), 0);
  const totalItemWeight = items.reduce((s, it) => s + (Number(it.weightingPercent) || 0), 0);

  const issues: string[] = [];
  if (items.length === 0) {
    issues.push('No assessment items have been designed.');
  } else {
    if (declaredKnowledgeWeight + declaredPracticalWeight !== 100) {
      issues.push(
        `Declared Knowledge (${declaredKnowledgeWeight}%) + Practical (${declaredPracticalWeight}%) weights equal ${declaredKnowledgeWeight + declaredPracticalWeight}% instead of 100%.`
      );
    }
    if (Math.round(totalItemWeight * 10) / 10 !== 100) {
      issues.push(`Individual assessment item weights sum to ${totalItemWeight}% instead of 100%.`);
    }
    if (
      declaredKnowledgeWeight + declaredPracticalWeight === 100 &&
      Math.round(actualKnowledgeWeight * 10) / 10 !== declaredKnowledgeWeight
    ) {
      issues.push(
        `Knowledge assessment items sum to ${actualKnowledgeWeight}% instead of the declared ${declaredKnowledgeWeight}% knowledge weight.`
      );
    }
    if (
      declaredKnowledgeWeight + declaredPracticalWeight === 100 &&
      Math.round(actualPracticalWeight * 10) / 10 !== declaredPracticalWeight
    ) {
      issues.push(
        `Practical assessment items sum to ${actualPracticalWeight}% instead of the declared ${declaredPracticalWeight}% practical weight.`
      );
    }
    if (passRequirementPercent < 1 || passRequirementPercent > 100) {
      issues.push(`Pass mark (${passRequirementPercent}%) must be between 1% and 100%.`);
    }
    // Check if strategySummary states a contradictory pass mark or split
    const strat = assessments?.strategySummary || '';
    const passMatch = strat.match(/pass\s*(?:mark|requirement|threshold)?\s*(?:of|is|:)?\s*(\d{2,3})%/i);
    if (passMatch && Number(passMatch[1]) !== passRequirementPercent) {
      issues.push(
        `Assessment strategy text cites ${passMatch[1]}% pass mark while Stage 4 setting is ${passRequirementPercent}%.`
      );
    }
  }

  return {
    totalItems: items.length,
    declaredKnowledgeWeight,
    declaredPracticalWeight,
    actualKnowledgeWeight,
    actualPracticalWeight,
    totalItemWeight,
    passRequirementPercent,
    status: issues.length === 0 ? 'aligned' : 'fail',
    issues,
  };
}

export function runAccessibilityChecks(project: CourseProject): AccessibilityAuditSummary {
  const modules = project.content?.modules || [];
  const lessons = modules.flatMap(m =>
    (m.lessons || []).map(l => ({ moduleNumber: m.moduleNumber, moduleTitle: m.title, lesson: l }))
  );

  if (lessons.length === 0) {
    return {
      scorePercent: 0,
      averageSentenceWords: 0,
      readabilityBand: 'No content generated yet',
      limitationsNote: ACCESSIBILITY_LIMITATIONS_NOTE,
      checks: [
        {
          id: 'acc-no-content',
          label: 'Content Structure & Readability',
          status: 'fail',
          details: 'No Stage 5 learning content exists to audit.',
          affectedSections: ['Stage 5 · Learning Content'],
        },
      ],
    };
  }

  let totalWords = 0;
  let totalSentences = 0;
  const denseLessons: string[] = [];
  const missingTerminologyLessons: string[] = [];
  const missingVisualAltCues: string[] = [];
  const missingStructureLessons: string[] = [];
  const malformedTableLessons: string[] = [];

  for (const item of lessons) {
    const text = item.lesson.explanation || '';
    const words = countWords(text);
    const sentences = splitSentences(text);
    totalWords += words;
    totalSentences += sentences.length;

    const label = `M${item.moduleNumber}: ${item.lesson.title}`;

    const paragraphs = text.split(/\n{2,}/).filter(p => p.trim().length > 0);
    const hasHeadingMarkers = /^#{1,4}\s+|^\*\*[^*]+\*\*/m.test(text) || paragraphs.length >= 2;
    if (!hasHeadingMarkers && words > 180) {
      missingStructureLessons.push(label);
    }

    const hasOverlongParagraph = paragraphs.some(p => countWords(p) > 220);
    if (hasOverlongParagraph) {
      denseLessons.push(label);
    }

    if (!item.lesson.keyTerminology || item.lesson.keyTerminology.length === 0) {
      missingTerminologyLessons.push(label);
    }

    const hasEmptyMarkdownImageAlt = /!\[\s*\]\([^)]+\)/.test(text);
    const hasUnexplainedDiagramRef =
      /\b(diagram|figure|chart|graph|screenshot|image)\b/i.test(text) &&
      !/\b(alt|caption|shows|depicts|illustrates|table|step|describes)\b/i.test(text);

    if (hasEmptyMarkdownImageAlt || hasUnexplainedDiagramRef) {
      missingVisualAltCues.push(label);
    }

    if (/\|[^\n]+\|/.test(text)) {
      const tableLines = text.split('\n').filter(ln => ln.trim().startsWith('|'));
      const hasSeparator = tableLines.some(ln => /\|\s*:?-{2,}:?\s*\|/.test(ln));
      if (tableLines.length >= 2 && !hasSeparator) {
        malformedTableLessons.push(label);
      }
    }
  }

  const avgSentenceWords =
    totalSentences > 0 ? Math.round((totalWords / totalSentences) * 10) / 10 : 0;

  let readabilityBand = 'Clear & Accessible';
  let readabilityStatus: 'pass' | 'warning' | 'fail' = 'pass';
  if (avgSentenceWords > 35) {
    readabilityBand = 'Very Dense (high cognitive load)';
    readabilityStatus = 'fail';
  } else if (avgSentenceWords > 28) {
    readabilityBand = 'Dense / Complex (simplify long sentences)';
    readabilityStatus = 'warning';
  }

  const missingModuleSummaries = modules
    .filter(m => !m.summary?.trim() || !m.introduction?.trim())
    .map(m => `Module ${m.moduleNumber}: ${m.title}`);

  const unclearAssessments = (project.assessments?.items || [])
    .filter(it => !it.instructions?.trim() || !it.promptOrQuestion?.trim())
    .map(it => it.title || it.id);

  const checks: DeterministicCheckItem[] = [
    {
      id: 'acc-readability',
      label: 'Plain-Language & Sentence Length',
      status: readabilityStatus,
      details: `Average sentence length is ${avgSentenceWords} words across ${lessons.length} lesson(s) (${readabilityBand}). Target <= 28 words for accessible comprehension.`,
      affectedSections: avgSentenceWords > 28 ? ['Stage 5 · Lesson Prose'] : [],
    },
    {
      id: 'acc-headings',
      label: 'Heading Hierarchy & Scannable Chunking',
      status:
        missingStructureLessons.length === 0 && denseLessons.length === 0
          ? 'pass'
          : 'warning',
      details:
        missingStructureLessons.length === 0 && denseLessons.length === 0
          ? 'All lessons are broken into clear sections and scannable paragraphs.'
          : `${missingStructureLessons.length} lesson(s) need section headings/breaks and ${denseLessons.length} contain paragraphs exceeding 220 words.`,
      affectedSections: Array.from(new Set([...missingStructureLessons, ...denseLessons])),
    },
    {
      id: 'acc-terminology',
      label: 'Glossary / Key Terminology Support',
      status: missingTerminologyLessons.length === 0 ? 'pass' : 'warning',
      details:
        missingTerminologyLessons.length === 0
          ? 'Every lesson defines domain key terms for non-native or cross-disciplinary learners.'
          : `${missingTerminologyLessons.length} lesson(s) have no key terminology definitions.`,
      affectedSections: missingTerminologyLessons,
    },
    {
      id: 'acc-alt-text',
      label: 'Visual & Diagram Descriptive Equivalents',
      status: missingVisualAltCues.length === 0 ? 'pass' : 'warning',
      details:
        missingVisualAltCues.length === 0
          ? 'All referenced diagrams, images, or visual aids include descriptive alt-text or explanations.'
          : `${missingVisualAltCues.length} lesson(s) include missing image alt text or diagram references without descriptive explanations.`,
      affectedSections: missingVisualAltCues,
    },
    {
      id: 'acc-tables',
      label: 'Table Header Structure & Readability',
      status: malformedTableLessons.length === 0 ? 'pass' : 'warning',
      details:
        malformedTableLessons.length === 0
          ? 'No malformed or headerless content tables detected.'
          : `${malformedTableLessons.length} lesson(s) include pipe tables without a Markdown header separator row.`,
      affectedSections: malformedTableLessons,
    },
    {
      id: 'acc-instructions',
      label: 'Learner Instruction Clarity',
      status: unclearAssessments.length === 0 ? 'pass' : 'warning',
      details:
        unclearAssessments.length === 0
          ? 'All Stage 4 assessments include explicit learner instructions and task prompts.'
          : `${unclearAssessments.length} assessment item(s) are missing clear learner instructions.`,
      affectedSections: unclearAssessments,
    },
    {
      id: 'acc-navigation',
      label: 'Module Orientation & Summaries',
      status: missingModuleSummaries.length === 0 ? 'pass' : 'fail',
      details:
        missingModuleSummaries.length === 0
          ? 'Every generated module has both an introduction and synthesis summary.'
          : `${missingModuleSummaries.length} module(s) lack an introduction or summary.`,
      affectedSections: missingModuleSummaries,
    },
  ];

  const passCount = checks.filter(c => c.status === 'pass').length;
  const warnCount = checks.filter(c => c.status === 'warning').length;
  const scorePercent = Math.round(((passCount * 1 + warnCount * 0.6) / checks.length) * 100);

  return {
    scorePercent,
    averageSentenceWords: avgSentenceWords,
    readabilityBand,
    limitationsNote: ACCESSIBILITY_LIMITATIONS_NOTE,
    checks,
  };
}

export function runDomainQualityChecks(project: CourseProject): {
  issues: QAIssueItem[];
  sourceVerificationSummary: SourceVerificationSummary;
} {
  const issues: QAIssueItem[] = [];
  const modules = project.content?.modules || [];
  const assessments = project.assessments?.items || [];
  const sources = project.sources || [];
  const verifiedSources = sources.filter(s => s.verificationStatus === 'VERIFIED');
  const pendingSources = sources.filter(s => s.verificationStatus !== 'VERIFIED');

  interface TextSegment {
    stage: 1 | 4 | 5;
    moduleNumber?: number;
    lessonId?: string;
    sectionLabel: string;
    isMandatoryExerciseOrAssessment: boolean;
    text: string;
  }

  const segments: TextSegment[] = [];
  if (project.brief?.purpose || project.brief?.workplaceProblem) {
    segments.push({
      stage: 1,
      sectionLabel: 'Stage 1 · Course Brief',
      isMandatoryExerciseOrAssessment: false,
      text: `${project.brief.purpose || ''}\n${project.brief.workplaceProblem || ''}\n${project.brief.learningRequirements || ''}`,
    });
  }

  for (const mod of modules) {
    if (mod.introduction?.trim() || mod.summary?.trim()) {
      segments.push({
        stage: 5,
        moduleNumber: mod.moduleNumber,
        sectionLabel: `Module ${mod.moduleNumber} Overview & Summary`,
        isMandatoryExerciseOrAssessment: false,
        text: `${mod.introduction || ''}\n${mod.summary || ''}`,
      });
    }
    for (const lesson of mod.lessons || []) {
      const lessonBody = [
        lesson.explanation,
        ...(lesson.workedExamples || []),
        lesson.practicalApplication,
        lesson.guidedActivity,
      ]
        .filter(Boolean)
        .join('\n');
      if (lessonBody.trim()) {
        segments.push({
          stage: 5,
          moduleNumber: mod.moduleNumber,
          lessonId: lesson.id,
          sectionLabel: `Module ${mod.moduleNumber} · Lesson "${lesson.title}"`,
          isMandatoryExerciseOrAssessment: false,
          text: lessonBody,
        });
      }
      if (lesson.guidedActivity?.trim() || lesson.practicalApplication?.trim()) {
        segments.push({
          stage: 5,
          moduleNumber: mod.moduleNumber,
          lessonId: lesson.id,
          sectionLabel: `Module ${mod.moduleNumber} · Lesson "${lesson.title}" Activity`,
          isMandatoryExerciseOrAssessment: true,
          text: `${lesson.guidedActivity || ''}\n${lesson.practicalApplication || ''}`,
        });
      }
    }
    for (const cs of mod.workplaceCaseStudies || []) {
      segments.push({
        stage: 5,
        moduleNumber: mod.moduleNumber,
        sectionLabel: `Module ${mod.moduleNumber} · Case Study "${cs.title}"`,
        isMandatoryExerciseOrAssessment: false,
        text: `${cs.title}\n${cs.background}\n${(cs.analysisQuestions || []).join('\n')}\n${cs.facilitatorNotes}`,
      });
    }
    for (const sc of mod.scenarios || []) {
      segments.push({
        stage: 5,
        moduleNumber: mod.moduleNumber,
        sectionLabel: `Module ${mod.moduleNumber} · Scenario "${sc.title}"`,
        isMandatoryExerciseOrAssessment: false,
        text: `${sc.title}\n${sc.situation}\n${sc.challenge}\n${sc.decisionPrompt}\n${sc.modelDebrief}`,
      });
    }
    for (const kc of mod.knowledgeChecks || []) {
      segments.push({
        stage: 5,
        moduleNumber: mod.moduleNumber,
        sectionLabel: `Module ${mod.moduleNumber} · Knowledge Check`,
        isMandatoryExerciseOrAssessment: true,
        text: `${kc.question}\n${kc.explanation}`,
      });
    }
  }

  for (const item of assessments) {
    const aText = [item.instructions, item.promptOrQuestion, item.modelAnswer, item.explanation, item.markingGuide]
      .filter(Boolean)
      .join('\n');
    if (aText.trim()) {
      segments.push({
        stage: 4,
        sectionLabel: `Stage 4 · Assessment "${item.title}"`,
        isMandatoryExerciseOrAssessment: true,
        text: aText,
      });
    }
  }

  const allText = segments.map(s => s.text).join('\n');
  const seenKeys = new Set<string>();

  const pushUnique = (key: string, issue: QAIssueItem) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    issues.push(issue);
  };

  // 1. SOUTH AFRICAN LEGAL & REGULATORY CHECKS (POPIA, PEPUDA, LEGAL DISCLAIMER)
  const popiaConditionChecks: Array<{
    id: string;
    label: string;
    wrongRegex: RegExp;
    correctRef: string;
  }> = [
    {
      id: 'popia-security',
      label: 'POPIA Security Safeguards Section Attribution',
      wrongRegex:
        /\b(?:security safeguards?|integrity and confidentiality of personal information)\b[^.;,\n]{0,55}?\b(?:sections?|sec\.?|ss?\.?)\s+(?!(?:19|20|21|22)\b)\d+|\b(?:sections?|sec\.?|ss?\.?)\s+(?!(?:19|20|21|22)\b)\d+[^.;,\n]{0,55}?\b(?:security safeguards?|integrity and confidentiality)\b/i,
      correctRef: 'POPIA Sections 19–22 (Condition 7: Security Safeguards; s22 covers security compromises/breach notifications).',
    },
    {
      id: 'popia-quality',
      label: 'POPIA Information Quality Section Attribution',
      wrongRegex:
        /\binformation quality\b[^.;,\n]{0,55}?\b(?:sections?|sec\.?|ss?\.?)\s+(?!16\b)\d+|\b(?:sections?|sec\.?|ss?\.?)\s+(?!16\b)\d+[^.;,\n]{0,55}?\binformation quality\b/i,
      correctRef: 'POPIA Section 16 (Condition 5: Information Quality).',
    },
    {
      id: 'popia-participation',
      label: 'POPIA Data Subject Participation Section Attribution',
      wrongRegex:
        /\bdata subject participation\b[^.;,\n]{0,55}?\b(?:sections?|sec\.?|ss?\.?)\s+(?!(?:23|24|25)\b)\d+|\b(?:sections?|sec\.?|ss?\.?)\s+(?!(?:23|24|25)\b)\d+[^.;,\n]{0,55}?\bdata subject participation\b/i,
      correctRef: 'POPIA Sections 23–25 (Condition 8: Data Subject Participation).',
    },
    {
      id: 'popia-automated',
      label: 'POPIA Automated Decision-Making Section Attribution',
      wrongRegex:
        /\bautomated decision[- ]making\b[^.;,\n]{0,55}?\b(?:sections?|sec\.?|ss?\.?)\s+(?!71\b)\d+|\b(?:sections?|sec\.?|ss?\.?)\s+(?!71\b)\d+[^.;,\n]{0,55}?\bautomated decision[- ]making\b/i,
      correctRef: 'POPIA Section 71 (Automated decision-making).',
    },
    {
      id: 'popia-accountability',
      label: 'POPIA Accountability Section Attribution',
      wrongRegex:
        /\baccountability\b[^.;,\n]{0,45}?\b(?:popia|condition\s*1)\b[^.;,\n]{0,45}?\b(?:sections?|sec\.?|ss?\.?)\s+(?!8\b)\d+/i,
      correctRef: 'POPIA Section 8 (Condition 1: Accountability).',
    },
  ];

  for (const seg of segments) {
    // Check invalid POPIA section number (> 115)
    const popiaSecMatch = seg.text.match(
      /\bPOPIA\b[^.;\n]{0,60}\b(?:sections?|sec\.?|ss?\.?)\s+(\d{3,})\b/i
    );
    if (popiaSecMatch && Number(popiaSecMatch[1]) > 115) {
      pushUnique(`popia-range-${seg.sectionLabel}`, {
        id: `crit-popia-range-${issues.length + 1}`,
        severity: 'blocking',
        prioritySeverity: 'critical',
        verificationOrigin: 'automated',
        rule: 'Invalid POPIA Section Reference',
        description: `${seg.sectionLabel} cites POPIA Section ${popiaSecMatch[1]}, which exceeds POPIA (Act 4 of 2013)'s 115 sections.`,
        stage: seg.stage,
        moduleNumber: seg.moduleNumber,
        affectedSection: seg.sectionLabel,
        exampleExcerpt: excerptAround(seg.text, popiaSecMatch.index || 0),
        recommendedFix: 'Verify the exact section number against POPIA Act 4 of 2013 (Sections 1–115) or flag for qualified South African legal review.',
      });
    }

    for (const rule of popiaConditionChecks) {
      const m = seg.text.match(rule.wrongRegex);
      if (m) {
        pushUnique(`${rule.id}-${seg.sectionLabel}`, {
          id: `crit-${rule.id}-${issues.length + 1}`,
          severity: 'blocking',
          prioritySeverity: 'critical',
          verificationOrigin: 'automated',
          rule: rule.label,
          description: `${seg.sectionLabel} misattributes a POPIA section number. Correct statutory mapping: ${rule.correctRef}`,
          stage: seg.stage,
          moduleNumber: seg.moduleNumber,
          affectedSection: seg.sectionLabel,
          exampleExcerpt: excerptAround(seg.text, m.index || 0),
          recommendedFix: `Correct the citation to ${rule.correctRef}`,
        });
      }
    }

    // Check isolated POPIA section/subsection attributions against POPIA_SECTION_LOOKUP
    const clauses = seg.text.split(/[.;\n]+/).map(c => c.trim()).filter(Boolean);
    for (const clause of clauses) {
      const subMatches = Array.from(
        clause.matchAll(/\b(?:s\.?|sec\.?|sections?)\s*(11\s*\(\s*1\s*\)\s*\(\s*[a-f]\s*\))/gi)
      );
      const uniqueSubKeys = new Set(
        subMatches.map(m => m[1].replace(/\s+/g, '').toLowerCase())
      );
      const isRangeEnumeration =
        /\b11\s*\(\s*1\s*\)\s*\(\s*a\s*\)\s*[-–—]\s*\(\s*f\s*\)/i.test(clause) ||
        uniqueSubKeys.size > 1;

      if (!isRangeEnumeration && uniqueSubKeys.size === 1) {
        const subKey = Array.from(uniqueSubKeys)[0];
        const spec = POPIA_SECTION_LOOKUP.find(s => s.sectionKey.toLowerCase() === subKey);
        if (spec?.forbiddenPairings?.some(rx => rx.test(clause))) {
          pushUnique(`popia-sub-${subKey}-${seg.sectionLabel}`, {
            id: `crit-popia-subsection-${issues.length + 1}`,
            severity: 'blocking',
            prioritySeverity: 'critical',
            verificationOrigin: 'automated',
            rule: `POPIA Subsection Mismatch (Section ${spec.sectionKey})`,
            description: `${seg.sectionLabel} pairs POPIA Section ${spec.sectionKey} (${spec.canonicalTitle}) with an incompatible legal ground. ${spec.correctionHint}`,
            stage: seg.stage,
            moduleNumber: seg.moduleNumber,
            affectedSection: seg.sectionLabel,
            exampleExcerpt: clause.slice(0, 140),
            recommendedFix: spec.correctionHint,
          });
        }
      }

      if (/\bPOPIA\b/i.test(clause)) {
        const secHits = Array.from(
          clause.matchAll(/\b(?:s\.?|sec\.?|sections?)\s*(8|9|10|13|14|15|16|19|22|69|71)\b/gi)
        ).map(m => m[1]);
        const uniqueSecs = new Set(secHits);
        if (uniqueSecs.size === 1) {
          const secKey = Array.from(uniqueSecs)[0];
          const spec = POPIA_SECTION_LOOKUP.find(s => s.sectionKey === secKey);
          if (spec?.forbiddenPairings?.some(rx => rx.test(clause))) {
            pushUnique(`popia-sub-sec${secKey}-${seg.sectionLabel}`, {
              id: `crit-popia-subsection-${issues.length + 1}`,
              severity: 'blocking',
              prioritySeverity: 'critical',
              verificationOrigin: 'automated',
              rule: `POPIA Section Mismatch (Section ${spec.sectionKey})`,
              description: `${seg.sectionLabel} pairs POPIA Section ${spec.sectionKey} (${spec.canonicalTitle}) with an incompatible statutory topic. ${spec.correctionHint}`,
              stage: seg.stage,
              moduleNumber: seg.moduleNumber,
              affectedSection: seg.sectionLabel,
              exampleExcerpt: clause.slice(0, 140),
              recommendedFix: spec.correctionHint,
            });
          }
        }
      }
    }

    // Check "consent is the only lawful basis" fallacy
    const consentFallacy = seg.text.match(
      /\b(?:consent is the only|sole lawful (?:basis|ground|justification)[^.\n]{0,40}consent|cannot process personal information without consent|always requires? (?:explicit )?consent)\b/i
    );
    if (consentFallacy) {
      pushUnique(`popia-consent-${seg.sectionLabel}`, {
        id: `crit-popia-consent-${issues.length + 1}`,
        severity: 'blocking',
        prioritySeverity: 'critical',
        verificationOrigin: 'automated',
        rule: 'POPIA Lawful Processing Misstatement (Section 11)',
        description: `${seg.sectionLabel} implies consent is the sole lawful justification for processing personal information. Under POPIA Section 11(1)(a)–(f), consent is one of six lawful grounds (alongside contract performance, legal obligation, legitimate interest of data subject, public law duty, and legitimate interest of the responsible party/third party).`,
        stage: seg.stage,
        moduleNumber: seg.moduleNumber,
        affectedSection: seg.sectionLabel,
        exampleExcerpt: excerptAround(seg.text, consentFallacy.index || 0),
        recommendedFix: 'Clarify POPIA Section 11(1)(a)–(f) lawful justifications instead of stating consent is the only ground.',
      });
    }

    // Check PEPUDA exact Act title
    const badPepuda = seg.text.match(
      /\bPromotion of (?:Equality|Equity) and (?:Unfair Discrimination|Prevention of Discrimination) Act\b|\bPromotion of Equality Act\b(?![^.\n]{0,5}\b(?:4 of 2000|PEPUDA))|(?<!Promotion of Equality and )\bPrevention of Unfair Discrimination Act\b/i
    );
    if (badPepuda) {
      pushUnique(`pepuda-name-${seg.sectionLabel}`, {
        id: `crit-pepuda-${issues.length + 1}`,
        severity: 'blocking',
        prioritySeverity: 'critical',
        verificationOrigin: 'automated',
        rule: 'Incorrect South African Statute Name (PEPUDA)',
        description: `${seg.sectionLabel} misstates the title of PEPUDA. The exact title is the "Promotion of Equality and Prevention of Unfair Discrimination Act 4 of 2000".`,
        stage: seg.stage,
        moduleNumber: seg.moduleNumber,
        affectedSection: seg.sectionLabel,
        exampleExcerpt: excerptAround(seg.text, badPepuda.index || 0),
        recommendedFix: 'Use the exact statutory title: "Promotion of Equality and Prevention of Unfair Discrimination Act 4 of 2000 (PEPUDA)".',
      });
    }

    // 2. FACTUAL / STATISTICAL / UNVERIFIED CASE STUDY CLAIMS
    const statPatterns = [
      /\bR\s?\d+[\d,.]*\s*(?:million|m|billion|bn|thousand|k)\b/gi,
      /\b\d+(?:\.\d+)?%\s*(?:reduction|decrease|fewer|savings?|gains?|improvement|increase|drop|boost)\b/gi,
    ];
    const hasHypotheticalMarker =
      /\b(?:hypothetical|illustrative|fictional|simulated|for illustration|teaching scenario|example scenario|invented for illustration|not real data)\b/i.test(
        seg.text
      );
    const hasInlineCitation = /\[Source\s*\d+\]|\[Verified|\(\s*[A-Z][a-zA-Z]+,?\s*20\d{2}\s*\)/i.test(
      seg.text
    );

    if (!hasHypotheticalMarker && (!hasInlineCitation || verifiedSources.length === 0)) {
      for (const pat of statPatterns) {
        pat.lastIndex = 0;
        const sm = pat.exec(seg.text);
        if (sm) {
          pushUnique(`stat-${seg.sectionLabel}`, {
            id: `warn-unverified-stat-${issues.length + 1}`,
            severity: 'warning',
            prioritySeverity: 'high',
            verificationOrigin: 'unverified',
            rule: 'Unverified Statistical or Financial ROI Claim',
            description: `${seg.sectionLabel} presents specific numeric or financial impact figures ("${sm[0]}") without a verified primary source citation or an explicit hypothetical teaching-scenario label.`,
            stage: seg.stage,
            moduleNumber: seg.moduleNumber,
            affectedSection: seg.sectionLabel,
            exampleExcerpt: excerptAround(seg.text, sm.index),
            recommendedFix:
              'Either attach a verified credible external source with publication details in Source Register + inline citation, or explicitly label the example as an "Illustrative hypothetical scenario".',
          });
          break;
        }
      }
    }

    // 3. DOMAIN-CONDITIONAL TECHNICAL ACCURACY (ML MODELS vs GENAI PRACTITIONER)
    const isMlDomain = isTechnicalMLDomain(project.brief);
    if (isMlDomain) {
      const confMatch = seg.text.match(
        /\b(?:model )?confidence(?:\s+score|\s+level)?\s+(?:is|means|equals|represents|tells you)\s+(?:the\s+)?(?:actual\s+)?probability\b|\b(\d{2})%\s+confidence\s+(?:means|equals)\s+(?:a\s+)?\1%\s+(?:chance|probability)\s+(?:it is|of being)\s+correct\b/i
      );
      if (confMatch && !/\bcalibrat/i.test(seg.text)) {
        pushUnique(`tech-confidence-${seg.sectionLabel}`, {
          id: `crit-tech-confidence-${issues.length + 1}`,
          severity: 'blocking',
          prioritySeverity: 'critical',
          verificationOrigin: 'automated',
          rule: 'Technical Accuracy: Model Confidence vs Calibration',
          description: `${seg.sectionLabel} equates raw model confidence scores with calibrated probability without explaining model calibration.`,
          stage: seg.stage,
          moduleNumber: seg.moduleNumber,
          affectedSection: seg.sectionLabel,
          exampleExcerpt: excerptAround(seg.text, confMatch.index || 0),
          recommendedFix:
            'Clarify that raw model confidence scores are NOT automatically calibrated true probabilities unless empirical calibration (e.g. Platt scaling, isotonic regression, calibration curves) is validated.',
        });
      }

      const aucMatch = seg.text.match(
        /\b(?:ROC[-\s]?)?AUC\s*(?:>|above|exceeding|over|of)\s*0\.?8\b[^.\n]{0,80}\b(?:good|strong|reliable|acceptable|production[- ]ready|sufficient)\b/i
      );
      if (
        aucMatch &&
        !/\b(?:class imbalance|prevalence|threshold|error cost|false positive|false negative|context[- ]dependent)\b/i.test(
          seg.text
        )
      ) {
        pushUnique(`tech-auc-${seg.sectionLabel}`, {
          id: `warn-tech-auc-${issues.length + 1}`,
          severity: 'warning',
          prioritySeverity: 'high',
          verificationOrigin: 'automated',
          rule: 'Technical Accuracy: Context-Free AUC Threshold',
          description: `${seg.sectionLabel} treats AUC > 0.8 as a universal indicator of model readiness without discussing base-rate prevalence, decision thresholds, or asymmetric false-positive/false-negative costs.`,
          stage: seg.stage,
          moduleNumber: seg.moduleNumber,
          affectedSection: seg.sectionLabel,
          exampleExcerpt: excerptAround(seg.text, aucMatch.index || 0),
          recommendedFix:
            'Clarify that AUC alone cannot prove deployment suitability; threshold selection, class prevalence, and cost-weighted precision/recall matter.',
        });
      }

      const ciMatch = seg.text.match(
        /\bconfidence intervals?\b[^.\n]{0,90}\b(?:individual prediction|future observation|model uncertainty|single outcome)\b/i
      );
      if (ciMatch && !/\bprediction interval\b/i.test(seg.text)) {
        pushUnique(`tech-ci-${seg.sectionLabel}`, {
          id: `warn-tech-ci-${issues.length + 1}`,
          severity: 'warning',
          prioritySeverity: 'high',
          verificationOrigin: 'automated',
          rule: 'Technical Accuracy: Confidence Intervals vs Prediction Intervals',
          description: `${seg.sectionLabel} conflates statistical confidence intervals (uncertainty about a population parameter) with prediction intervals or broader model uncertainty.`,
          stage: seg.stage,
          moduleNumber: seg.moduleNumber,
          affectedSection: seg.sectionLabel,
          exampleExcerpt: excerptAround(seg.text, ciMatch.index || 0),
          recommendedFix:
            'Distinguish parameter confidence intervals from prediction intervals and epistemic/aleatoric model uncertainty.',
        });
      }

      const shapMatch = seg.text.match(
        /\bSHAP\b[^.\n]{0,80}\b(?:proves?\s+(?:causation|why)|causal(?:ly)?\s+(?:drives?|causes?|explains?)|establishes?\s+cause)\b/i
      );
      if (shapMatch) {
        pushUnique(`tech-shap-${seg.sectionLabel}`, {
          id: `crit-tech-shap-${issues.length + 1}`,
          severity: 'blocking',
          prioritySeverity: 'critical',
          verificationOrigin: 'automated',
          rule: 'Technical Accuracy: SHAP Attribution vs Causation',
          description: `${seg.sectionLabel} describes SHAP values as establishing causation rather than associative feature contribution to a model's output.`,
          stage: seg.stage,
          moduleNumber: seg.moduleNumber,
          affectedSection: seg.sectionLabel,
          exampleExcerpt: excerptAround(seg.text, shapMatch.index || 0),
          recommendedFix:
            'Clarify that SHAP measures local feature contribution to model predictions (correlational attribution), not real-world causal effect.',
        });
      }
    } else {
      const mlJargonHit = seg.text.match(
        /\b(?:SHAP\s+values?|Platt scaling|isotonic regression|ROC[-\s]?AUC|prediction intervals?)\b/i
      );
      if (mlJargonHit) {
        pushUnique(`tech-jargon-${seg.sectionLabel}`, {
          id: `warn-tech-inappropriate-ml-jargon-${issues.length + 1}`,
          severity: 'warning',
          prioritySeverity: 'high',
          verificationOrigin: 'automated',
          rule: 'Audience-Inappropriate ML Jargon in Non-ML Course',
          description: `${seg.sectionLabel} introduces technical ML model-building metrics ("${mlJargonHit[0]}") in a non-ML applied practitioner course.`,
          stage: seg.stage,
          moduleNumber: seg.moduleNumber,
          affectedSection: seg.sectionLabel,
          exampleExcerpt: excerptAround(seg.text, mlJargonHit.index || 0),
          recommendedFix:
            'Remove SHAP/ROC-AUC/calibration thresholds and replace with applied Generative AI practitioner controls (source checking, hallucination review, prompt-injection & data-leakage prevention, human sign-off).',
        });
      }

      if ((project.brief?.aiIntegrationMode || 'none') !== 'none') {
        const genaiOverclaim = seg.text.match(
          /\b(?:LLMs?|ChatGPT|generative AI)\b[^.\n]{0,70}\b(?:give calibrated confidence|never hallucinate|cannot hallucinate|zero hallucination|guaranteed accurate|no human verification needed)\b|\bcalibrated confidence scores?\s+(?:from|of)\s+(?:an?\s+)?LLM\b/i
        );
        if (genaiOverclaim) {
          pushUnique(`genai-overclaim-${seg.sectionLabel}`, {
            id: `crit-genai-overclaim-${issues.length + 1}`,
            severity: 'blocking',
            prioritySeverity: 'critical',
            verificationOrigin: 'automated',
            rule: 'Generative AI Practitioner Accuracy Overclaim',
            description: `${seg.sectionLabel} makes an unsafe claim about Generative AI reliability ("${genaiOverclaim[0]}"). LLMs do not output calibrated confidence scores and require human verification for hallucinations and fabricated citations.`,
            stage: seg.stage,
            moduleNumber: seg.moduleNumber,
            affectedSection: seg.sectionLabel,
            exampleExcerpt: excerptAround(seg.text, genaiOverclaim.index || 0),
            recommendedFix:
              'State explicitly that LLMs lack calibrated probabilities, can fabricate citations/facts, and require human verification and sign-off before publication.',
          });
        }
      }
    }

    // 3B. UNSUPPORTED "RECOGNISED FRAMEWORK" CLAIM CHECK
    if (seg.stage === 5 || seg.stage === 4) {
      const briefAndSourcesCorpus = [
        project.brief?.purpose || '',
        project.brief?.learningRequirements || '',
        project.brief?.subjectTopicsInput || '',
        ...Object.values(project.brief?.templateFieldValues || {}),
        ...sources.map(s => `${s.title} ${s.summary || ''} ${s.extractedText || ''}`),
      ]
        .join('\n')
        .toLowerCase();

      const claimPatterns = [
        /\b([A-Z][A-Za-z0-9&-]{1,24}(?:\s+[A-Z0-9][A-Za-z0-9&-]{1,24}){0,4}\s+(?:Model|Framework|Matrix|Loop|Index|Method|Methodology|Cycle|Standard))\b[^.\n]{0,75}\b(?:recogni[sz]ed|industry[- ]standard|widely adopted|established standard|standard model)\b/g,
        /\b(?:recogni[sz]ed|industry[- ]standard|widely adopted|established standard|standard model)\b[^.\n]{0,55}\b(?:called|named|:)?\s*([A-Z][A-Za-z0-9&-]{1,24}(?:\s+[A-Z0-9][A-Za-z0-9&-]{1,24}){0,4}\s+(?:Model|Framework|Matrix|Loop|Index|Method|Methodology|Cycle|Standard))\b/g,
      ];

      for (const pat of claimPatterns) {
        pat.lastIndex = 0;
        const m = pat.exec(seg.text);
        if (!m) continue;
        const modelName = String(m[1] || '').trim();
        if (!modelName) continue;
        const span = excerptAround(seg.text, m.index, 140);
        const isCourseWorkingModel = /\bcourse working model\b|\bnot an industry standard\b/i.test(
          span
        );
        const isInAllowList = ESTABLISHED_FRAMEWORK_ALLOWLIST.some(rx => rx.test(modelName));
        const isInBriefOrSources = briefAndSourcesCorpus.includes(modelName.toLowerCase());
        if (!isCourseWorkingModel && !isInAllowList && !isInBriefOrSources) {
          pushUnique(`unsupported-framework-${modelName.toLowerCase()}-${seg.sectionLabel}`, {
            id: `warn-unsupported-framework-claim-${issues.length + 1}`,
            severity: 'warning',
            prioritySeverity: 'high',
            verificationOrigin: 'unverified',
            rule: 'Unsupported "Recognised Framework" Claim',
            description: `${seg.sectionLabel} calls "${modelName}" a recognised or standard framework, but it is neither in the brief/Source Register nor in the verified standards allow-list.`,
            stage: seg.stage,
            moduleNumber: seg.moduleNumber,
            affectedSection: seg.sectionLabel,
            exampleExcerpt: span,
            recommendedFix:
              'Replace with an established framework backed by your brief/sources (e.g. NIST AI RMF, UNESCO AI Ethics, OECD AI Principles, ARB Code, POPIA) OR label it explicitly as a "Course Working Model (not an industry standard)".',
          });
          break;
        }
      }
    }
  }

  // 2B. STRENGTHENED INVENTED-STATISTICS GATE IN WORKED EXAMPLES, CASE STUDIES & MODEL ANSWERS
  const strictStatTargets: Array<{
    key: string;
    stage: 4 | 5;
    moduleNumber?: number;
    label: string;
    text: string;
  }> = [];

  for (const mod of modules) {
    for (const lesson of mod.lessons || []) {
      (lesson.workedExamples || []).forEach((ex, exIdx) => {
        if (String(ex || '').trim()) {
          strictStatTargets.push({
            key: `stat-we-${mod.moduleNumber}-${lesson.id}-${exIdx}`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            label: `Module ${mod.moduleNumber} · Lesson "${lesson.title}" Worked Example ${exIdx + 1}`,
            text: String(ex),
          });
        }
      });
    }
    for (const cs of mod.workplaceCaseStudies || []) {
      const csText = [cs.title, cs.background, cs.facilitatorNotes].filter(Boolean).join('\n');
      if (csText.trim()) {
        strictStatTargets.push({
          key: `stat-cs-${mod.moduleNumber}-${cs.id}`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          label: `Module ${mod.moduleNumber} · Case Study "${cs.title}"`,
          text: csText,
        });
      }
    }
  }
  for (const item of assessments) {
    if (item.modelAnswer?.trim()) {
      strictStatTargets.push({
        key: `stat-ma-${item.id}`,
        stage: 4,
        label: `Stage 4 · Assessment "${item.title}" Model Answer`,
        text: item.modelAnswer,
      });
    }
  }

  const strictArtifactStatPatterns = [
    /\b\d+(?:\.\d+)?%/gi,
    /\b(?:R\s*\d[\d,.]*(?:\s*(?:million|m|billion|bn|thousand|k))?|ZAR\s*\d[\d,.]*(?:\s*(?:million|m|billion|bn|thousand|k))?|\d[\d,.]*\s*(?:rand|rands))\b/gi,
    /\b\d+(?:\.\d+)?\s*(?:hours?|hrs?|minutes?|mins?|days?|weeks?)\s*(?:saved|reduction|faster|shorter|less|cut|reclaimed)\b|\b(?:saves?|saved|reduces?|reduced|cuts?)\s+\d+(?:\.\d+)?\s*(?:hours?|hrs?|minutes?|mins?|days?|weeks?)\b/gi,
    /\b\d+(?:\.\d+)?\s*(?:x|times)\s*(?:ROI|return|faster|more|higher|productivity|output|efficiency)\b|\bROI\s*(?:of|:)?\s*\d+(?:\.\d+)?(?:%|x\b)/gi,
  ];

  for (const target of strictArtifactStatPatterns.length ? strictStatTargets : []) {
    const hasMarker =
      /\b(?:invented for illustration|not real data|illustrative hypothetical|hypothetical scenario|fictional example|simulated data|for illustration only|illustrative example)\b/i.test(
        target.text
      );
    const hasVerifiedCitation =
      verifiedSources.length > 0 && /\[Source\s*\d+\]/i.test(target.text);
    if (hasMarker || hasVerifiedCitation) continue;

    for (const pat of strictArtifactStatPatterns) {
      pat.lastIndex = 0;
      const m = pat.exec(target.text);
      if (m) {
        pushUnique(target.key, {
          id: `warn-unverified-stat-${issues.length + 1}`,
          severity: 'warning',
          prioritySeverity: 'high',
          verificationOrigin: 'unverified',
          rule: 'Unverified Statistic / Financial / ROI Figure in Example or Model Answer',
          description: `${target.label} uses unverified numeric claim "${m[0]}" without a verified [Source N] citation or explicit "Invented for illustration — not real data" label.`,
          stage: target.stage,
          moduleNumber: target.moduleNumber,
          affectedSection: target.label,
          exampleExcerpt: excerptAround(target.text, m.index),
          recommendedFix:
            'Attach a verified [Source N] reference or label clearly as "Invented for illustration — not real data".',
        });
        break;
      }
    }
  }

  // 4. LEGAL / EDUCATIONAL DISCLAIMER CHECK (MODULE 1 & EVERY LESSON CITING LEGISLATION)
  const citesLegislationRegex =
    /\b(POPIA|PEPUDA|CPA|Consumer Protection Act|ECTA|Electronic Communications and Transactions Act|ARB Code|Copyright Act|Act\s+\d+\s+of\s+\d{4}|Cybercrimes Act|FAIS|FICA|FSCA|Protection of Personal Information)\b/i;
  const hasLegalDisclaimerRegex =
    /\b(?:educational (?:purposes|guidance) only|does not constitute (?:formal )?legal advice|not (?:a substitute for )?(?:professional|qualified|formal)?\s*legal advice)\b/i;

  const citesLegislation = citesLegislationRegex.test(allText);
  const mod1 = modules.find(m => m.moduleNumber === 1) || modules[0];
  const mod1Corpus = mod1
    ? [
        mod1.introduction,
        mod1.summary,
        ...(mod1.lessons || []).map(l => `${l.explanation}\n${l.practicalApplication}\n${l.guidedActivity}`),
      ]
        .filter(Boolean)
        .join('\n')
    : '';
  const mod1MissingDisclaimer =
    Boolean(mod1) && citesLegislation && !hasLegalDisclaimerRegex.test(mod1Corpus);

  if (mod1MissingDisclaimer) {
    pushUnique('missing-legal-disclaimer', {
      id: 'warn-missing-legal-disclaimer',
      severity: 'warning',
      prioritySeverity: 'high',
      verificationOrigin: 'expert_review_required',
      rule: 'Missing Educational / Non-Legal-Advice Disclaimer (Module 1)',
      description:
        'Module 1 and statutory course sections discuss regulatory duties (e.g. POPIA / PEPUDA / CPA / ECTA) without stating that content is for educational purposes only and not formal legal advice.',
      stage: 5,
      moduleNumber: 1,
      affectedSection: 'Stage 5 · Module 1 Front-Matter & Lessons',
      recommendedFix:
        'Add "Provided for educational purposes only — not formal legal advice (SME to verify)" in Module 1 and every lesson citing legislation.',
    });
  }

  for (const mod of modules) {
    for (const lesson of mod.lessons || []) {
      const lessonCorpus = [
        lesson.explanation,
        ...(lesson.workedExamples || []),
        lesson.practicalApplication,
        lesson.guidedActivity,
      ]
        .filter(Boolean)
        .join('\n');
      if (!citesLegislationRegex.test(lessonCorpus)) continue;

      const hasInlineSourceOrSection =
        /\[Source\s*\d+\]|\(\s*[A-Z][a-zA-Z]+,?\s*20\d{2}\s*\)/i.test(lessonCorpus) ||
        /\b(?:Section|Sec\.?|s\.?)\s*\d+|\bAct\s+\d+\s+of\s+\d{4}\b/i.test(lessonCorpus);
      if (!hasInlineSourceOrSection) {
        pushUnique(`lesson-statute-citation-${mod.moduleNumber}-${lesson.id}`, {
          id: `warn-lesson-inline-statute-citation-${mod.moduleNumber}-${lesson.id}`,
          severity: 'warning',
          prioritySeverity: 'medium',
          verificationOrigin: 'automated',
          rule: 'Statutory Reference Lacks Specific Section or Source Citation',
          description: `Module ${mod.moduleNumber} Lesson "${lesson.title}" mentions legislation or codes without citing a specific Section/Act number or [Source N] reference.`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          lessonId: lesson.id,
          affectedSection: `Module ${mod.moduleNumber} · Lesson "${lesson.title}"`,
          recommendedFix:
            'Add a verified [Source N] reference or specific statutory section (e.g., POPIA Section 69(1) — SME to verify).',
        });
      }

      if (hasLegalDisclaimerRegex.test(lessonCorpus)) continue;
      // Avoid duplicate warning when single-lesson Module 1 already raised warn-missing-legal-disclaimer
      if (mod1MissingDisclaimer && mod.moduleNumber === 1 && (mod.lessons || []).length <= 1) {
        continue;
      }
      pushUnique(`lesson-legal-disclaimer-${mod.moduleNumber}-${lesson.id}`, {
        id: `warn-lesson-missing-legal-disclaimer-${mod.moduleNumber}-${lesson.id}`,
        severity: 'warning',
        prioritySeverity: 'high',
        verificationOrigin: 'expert_review_required',
        rule: 'Lesson Citing Legislation Lacks Non-Legal-Advice Disclaimer',
        description: `Module ${mod.moduleNumber} Lesson "${lesson.title}" cites legislation/codes without stating "educational purposes only, not legal advice".`,
        stage: 5,
        moduleNumber: mod.moduleNumber,
        lessonId: lesson.id,
        affectedSection: `Module ${mod.moduleNumber} · Lesson "${lesson.title}"`,
        recommendedFix:
          'Include an explicit "educational purposes only, not formal legal advice (SME to verify)" caveat inside this lesson.',
      });
    }
  }

  // 4B. ACTIVE COMPLIANCE PACK COVERAGE CHECKS (MARKETING & COMMUNICATIONS SA)
  const activePack = resolveCompliancePackForBrief(project.brief);
  if (activePack?.id === 'marketing-communications' && modules.length > 0) {
    const hasOptIn = /\bopt[- ]in\b/i.test(allText);
    const hasOptOut = /\bopt[- ]out\b|\bunsubscribe\b/i.test(allText);
    const hasDoubleOptIn = /\bdouble opt[- ]in\b/i.test(allText);
    if (!hasOptIn || !hasOptOut || !hasDoubleOptIn) {
      const missingModes = [
        !hasOptIn ? 'opt-in' : '',
        !hasOptOut ? 'opt-out' : '',
        !hasDoubleOptIn ? 'double opt-in' : '',
      ].filter(Boolean);
      pushUnique('marketing-pack-direct-marketing-distinctions', {
        id: 'warn-marketing-pack-direct-marketing-distinctions',
        severity: 'warning',
        prioritySeverity: 'high',
        verificationOrigin: 'automated',
        rule: 'Marketing Compliance Pack: Direct Marketing Consent Distinctions',
        description: `Marketing & Communications pack is active, but course content does not contrast ${missingModes.join(', ')} for direct marketing compliance (POPIA s69 / CPA / ECTA).`,
        stage: 5,
        affectedSection: 'Stage 5 · Marketing Direct-Consent Rules',
        recommendedFix:
          'Explicitly distinguish Opt-in (prior consent under POPIA s69), Opt-out (mandatory free unsubscribe under POPIA s69(3)/CPA/ECTA s45), and Double opt-in (best-practice auditable confirmation).',
      });
    }

    const missingPillars: string[] = [];
    if (!/\bPOPIA\b[^.\n]{0,80}\b(?:69|s69)\b|\bs69\b[^.\n]{0,40}\bdirect marketing\b|\bsection 69\b/i.test(allText)) {
      missingPillars.push('POPIA s69 (direct marketing)');
    }
    if (!/\bConsumer Protection Act\b|\bCPA\b/i.test(allText)) {
      missingPillars.push('CPA (direct marketing opt-out/block)');
    }
    if (!/\bECTA\b|\bElectronic Communications and Transactions\b/i.test(allText)) {
      missingPillars.push('ECTA s45 (unsolicited communications)');
    }
    if (!/\bARB Code\b|\bAdvertising Regulatory Board\b/i.test(allText)) {
      missingPillars.push('ARB Code of Advertising Practice');
    }
    if (!/\bCopyright\b|\bintellectual property\b/i.test(allText)) {
      missingPillars.push('Copyright/IP clearance');
    }
    if (!/\bdisclos|\bsynthetic\b/i.test(allText)) {
      missingPillars.push('AI content disclosure');
    }
    if (missingPillars.length > 0) {
      pushUnique('marketing-pack-statute-coverage', {
        id: 'warn-marketing-pack-statute-coverage',
        severity: 'warning',
        prioritySeverity: 'high',
        verificationOrigin: 'expert_review_required',
        rule: 'Marketing Compliance Pack: Required Regulatory & Policy Coverage',
        description: `Marketing & Communications pack is missing coverage of: ${missingPillars.join(', ')}.`,
        stage: 5,
        affectedSection: 'Stage 5 · Marketing Compliance Pack Coverage',
        recommendedFix:
          'Cover every Marketing pack statute/code accurately and keep all statutory references marked "SME to verify" until confirmed.',
      });
    }

    if (citesLegislation && !/\bsme to verify\b|\brequires sme\b/i.test(allText)) {
      pushUnique('marketing-pack-sme-verify', {
        id: 'warn-marketing-pack-sme-verify-tag',
        severity: 'warning',
        prioritySeverity: 'medium',
        verificationOrigin: 'expert_review_required',
        rule: 'Compliance Pack: Statutory References Missing "SME to verify" Tag',
        description:
          'Marketing Compliance Pack statutory citations must be flagged "SME to verify" until signed off by a qualified reviewer.',
        stage: 5,
        affectedSection: 'Stage 5 · Regulatory Verification Caveats',
        recommendedFix: 'Mark unverified statutory summaries "SME to verify" until SME approval.',
      });
    }
  }

  // 5. EXECUTIVE AUDIENCE SUITABILITY CHECK
  const audienceBlob = `${project.brief?.title || ''} ${project.brief?.targetAudience || ''} ${project.brief?.targetJobRoles || ''}`;
  const isExecutiveAudience =
    /\b(executive|executives|ceo|cfo|coo|cto|c-suite|board|director|managing director|senior decision[- ]maker|senior leader)\b/i.test(
      audienceBlob
    );
  if (isExecutiveAudience) {
    for (const seg of segments) {
      if (!seg.isMandatoryExerciseOrAssessment) continue;
      const codingHit = seg.text.match(
        /\b(?:write|implement|code|build|run|execute|debug)\b[^.\n]{0,60}\b(?:python|pandas|scikit-learn|fairlearn|jupyter|pytorch|tensorflow|k-anonymity(?:\s+code)?|confusion matrix in python)\b|\b(?:using|in)\s+(?:python|pandas|fairlearn|scikit-learn|jupyter)\b/i
      );
      const isOptionalDemo = /\b(?:optional|technical appendix|non-mandatory|for technical teams|demonstration only)\b/i.test(
        seg.text
      );
      if (codingHit && !isOptionalDemo) {
        const isAssessmentStage = seg.stage === 4;
        pushUnique(`exec-coding-${seg.sectionLabel}`, {
          id: `${isAssessmentStage ? 'warn' : 'warn'}-exec-coding-${issues.length + 1}`,
          severity: 'warning',
          prioritySeverity: isAssessmentStage ? 'high' : 'medium',
          verificationOrigin: 'automated',
          rule: 'Audience Suitability: Mandatory Coding Task for Executive Cohort',
          description: `${seg.sectionLabel} assigns hands-on technical coding ("${codingHit[0]}") to an Executive/Board audience without marking it as an optional technical appendix.`,
          stage: seg.stage,
          moduleNumber: seg.moduleNumber,
          affectedSection: seg.sectionLabel,
          exampleExcerpt: excerptAround(seg.text, codingHit.index || 0),
          recommendedFix:
            'Refocus mandatory executive tasks on governance interpretation, vendor interrogation, risk-threshold sign-off, and oversight briefs; place any code snippet in an optional technical appendix.',
        });
      }
    }
  }

  // 6. INLINE CITATION & SOURCE REGISTER CREDIBILITY CHECK
  if (modules.length > 0) {
    const inlineCitMatches = allText.match(/\[Source\s*\d+\]|\(\s*[A-Z][a-zA-Z]+,?\s*20\d{2}\s*\)/g) || [];
    if (sources.length > 0 && inlineCitMatches.length === 0) {
      pushUnique('missing-inline-citations', {
        id: 'warn-missing-inline-citations',
        severity: 'warning',
        prioritySeverity: 'medium',
        verificationOrigin: 'automated',
        rule: 'Source Credibility: Inline Citation Mapping',
        description: `${sources.length} source(s) exist in the Source Register, but lessons lack explicit inline citations linking factual/regulatory statements to those sources.`,
        stage: 5,
        affectedSection: 'Stage 5 · Lessons & References',
        recommendedFix:
          'Add inline citations (e.g., [Source 1]) within lessons and include a consolidated reference list.',
      });
    }
    if (sources.length === 0) {
      pushUnique('empty-source-register', {
        id: 'warn-empty-source-register',
        severity: 'warning',
        prioritySeverity: 'high',
        verificationOrigin: 'unverified',
        rule: 'Source Credibility: Empty Source Register',
        description:
          'No authoritative sources are recorded in the Source Register to substantiate factual, statistical, or regulatory content.',
        stage: 1,
        affectedSection: 'Stage 1 · Source Register',
        recommendedFix:
          'Register primary legislative, regulatory, and peer-reviewed or industry sources in Stage 1 Source Register.',
      });
    }
  }

  // 7. COMPLIANCE ANTI-FABRICATION & UNRESOLVED GOVERNANCE CONFIRMATION CHECKS
  for (const compIssue of detectUnsupportedComplianceClaims(project)) {
    pushUnique(compIssue.id, compIssue);
  }

  // 8. METHODOLOGY STAGE 9: AI ETHICS, BIAS & HUMAN OVERSIGHT CHECK WHEN AI INTEGRATION IS ENABLED
  const aiMode = project.brief?.aiIntegrationMode || 'none';
  if (aiMode !== 'none' && modules.length > 0) {
    const tfv = project.brief?.templateFieldValues || {};
    const aiGovernanceCorpus = [
      allText,
      project.brief?.aiIntegrationRequirements || '',
      tfv.aiResponsibleUseNotes || '',
      tfv.privacyGovernanceNotes || '',
      tfv.aiEthicsComplianceRisk || '',
    ].join('\n');
    const hasAiEthicsCoverage =
      /\b(human oversight|human[- ]in[- ]the[- ]loop|human review|bias|privacy|confidential|hallucinat|verif|ethic|responsible ai|disclos)/i.test(
        aiGovernanceCorpus
      );
    if (!hasAiEthicsCoverage) {
      pushUnique('missing-ai-ethics-coverage', {
        id: 'warn-missing-ai-ethics-coverage',
        severity: 'warning',
        prioritySeverity: 'high',
        verificationOrigin: 'automated',
        rule: 'AI Ethics, Bias & Human Oversight Coverage',
        description: `AI integration mode is "${aiMode}", yet generated modules and governance notes lack explicit coverage of AI ethics, bias/hallucination risk, confidentiality, or human oversight.`,
        stage: 5,
        affectedSection: 'Stage 5 · AI Ethics & Responsible Use',
        recommendedFix:
          'Document human oversight checkpoints, data confidentiality limits, and AI bias/accuracy verification safeguards in Stage 1 or Stage 5.',
      });
    }
  }

  const unverifiedStatClaims = issues.filter(i => i.id.startsWith('warn-unverified-stat-')).length;

  return {
    issues,
    sourceVerificationSummary: {
      totalSources: sources.length,
      verifiedSources: verifiedSources.length,
      pendingSources: pendingSources.length,
      unsupportedClaims: modules
        .flatMap(m => m.lessons || [])
        .flatMap(l => l.sourceClaims || [])
        .filter(c => c.status === 'UNSUPPORTED').length,
      unverifiedStatClaims,
      externalVerificationNote: EXTERNAL_VERIFICATION_LIMITATION_NOTE,
    },
  };
}

export function runTechnicalValidationChecks(project: CourseProject): TechnicalValidationSummary {
  const modules = project.content?.modules || [];
  const allClaims = modules.flatMap(m =>
    (m.lessons || []).flatMap(l =>
      (l.sourceClaims || []).map(cl => ({
        moduleNumber: m.moduleNumber,
        lessonTitle: l.title,
        claim: cl,
      }))
    )
  );

  const verifiedClaims = allClaims.filter(c => c.claim.status === 'VERIFIED');
  const needsReviewClaims = allClaims.filter(c => c.claim.status === 'NEEDS REVIEW');
  const unsupportedClaims = allClaims.filter(c => c.claim.status === 'UNSUPPORTED');

  const unverifiedBriefFields = Object.entries(project.brief?.fieldStatuses || {}).filter(
    ([, st]) => st === 'to_be_confirmed' || st === 'requires_sme_validation'
  );
  const unresolvedComplianceReqs = getUnresolvedComplianceRequirements(project);
  const combinedUnverifiedLabels = Array.from(
    new Set([
      ...unverifiedBriefFields.map(([k]) => k),
      ...unresolvedComplianceReqs.map(r => r.label),
    ])
  );

  const combinedCorpus = modules
    .flatMap(m =>
      (m.lessons || []).map(
        l => `${l.explanation}\n${(l.workedExamples || []).join('\n')}\n${l.practicalApplication}`
      )
    )
    .join('\n');

  const technicalIndicatorsDetected: string[] = [];
  if (
    /[=±≤≥∑√∆]|(\b\d+(\.\d+)?\s*(kW|MW|kg|mol|bar|kPa|MPa|°C|K|mg\/L|ppm|%|ZAR|R\d))/i.test(
      combinedCorpus
    )
  ) {
    technicalIndicatorsDetected.push('Equations, numerical thresholds, or engineering/financial units');
  }
  if (/\b(Act\s+\d+|Regulation|SANS|ISO\s+\d+|OHSA|POPIA|PEPUDA|CPA|ECTA|ARB Code|NCA|FAIS|FICA|NQF|SAQA|QCTO)\b/i.test(combinedCorpus)) {
    technicalIndicatorsDetected.push('Statutory, regulatory, or standards citations');
  }
  if (
    isTechnicalMLDomain(project.brief) &&
    /\b(AUC|SHAP|calibrat|confidence interval|prediction interval|bias|drift)\b/i.test(combinedCorpus)
  ) {
    technicalIndicatorsDetected.push('AI/ML metrics, interpretability, or statistical concepts');
  } else if (
    !isTechnicalMLDomain(project.brief) &&
    (project.brief?.aiIntegrationMode || 'none') !== 'none' &&
    /\b(hallucinat|prompt injection|human sign[- ]off|ai disclosure|copyright|data leakage)\b/i.test(
      combinedCorpus
    )
  ) {
    technicalIndicatorsDetected.push('Generative AI practitioner accuracy & governance controls');
  }

  const verifiedSourcesCount = (project.sources || []).filter(
    s => s.verificationStatus === 'VERIFIED'
  ).length;

  const domainAudit = runDomainQualityChecks(project);
  const criticalDomainCount = domainAudit.issues.filter(i => i.prioritySeverity === 'critical').length;
  const highDomainCount = domainAudit.issues.filter(i => i.prioritySeverity === 'high').length;

  const checks: DeterministicCheckItem[] = [
    {
      id: 'tech-unsupported-claims',
      label: 'Unsupported Factual / Technical Claims',
      status: unsupportedClaims.length === 0 ? 'pass' : 'fail',
      details:
        unsupportedClaims.length === 0
          ? 'Zero claims explicitly tagged UNSUPPORTED in lesson sourceClaims.'
          : `${unsupportedClaims.length} claim(s) lack adequate source evidence and must not be presented as verified fact.`,
      affectedSections: unsupportedClaims.map(c => `M${c.moduleNumber}: ${c.lessonTitle}`),
    },
    {
      id: 'tech-domain-compliance',
      label: 'Regulatory, Factual & ML Technical Accuracy Audit',
      status:
        criticalDomainCount > 0 ? 'fail' : highDomainCount > 0 ? 'warning' : 'pass',
      details:
        domainAudit.issues.length === 0
          ? 'No automated SA statutory (POPIA/PEPUDA), unverified ROI statistic, or ML conceptual pitfalls detected.'
          : `${criticalDomainCount} critical and ${highDomainCount} high-priority regulatory/factual/technical issue(s) flagged across modules or assessments.`,
      affectedSections: Array.from(new Set(domainAudit.issues.map(i => i.affectedSection))).slice(0, 5),
    },
    {
      id: 'tech-sme-review',
      label: 'Specialist Review Queue (NEEDS REVIEW Claims)',
      status: needsReviewClaims.length === 0 ? 'pass' : 'warning',
      details:
        needsReviewClaims.length === 0
          ? 'No pending NEEDS REVIEW claims remain.'
          : `${needsReviewClaims.length} technical or regulatory claim(s) require Subject-Matter Expert confirmation.`,
      affectedSections: needsReviewClaims.map(c => `M${c.moduleNumber}: ${c.lessonTitle}`),
    },
    {
      id: 'tech-source-grounding',
      label: 'Authoritative Source Grounding for Technical / Regulated Content',
      status:
        technicalIndicatorsDetected.length > 0 && verifiedSourcesCount === 0
          ? 'warning'
          : 'pass',
      details:
        technicalIndicatorsDetected.length > 0 && verifiedSourcesCount === 0
          ? `Technical or regulatory indicators detected (${technicalIndicatorsDetected.join('; ')}), with ${(project.sources || []).length} source(s) registered and ${verifiedSourcesCount} human-verified. Upload or confirm authoritative references in Source Register.`
          : `${(project.sources || []).length} source(s) registered (${verifiedSourcesCount} human-verified) and ${verifiedClaims.length} claim(s) verified.`,
      affectedSections:
        technicalIndicatorsDetected.length > 0 && verifiedSourcesCount === 0
          ? ['Source Register', 'Stage 5 · Lessons']
          : [],
    },
    {
      id: 'tech-metadata-tbc',
      label: 'Unverified Programme & Compliance Metadata Flags',
      status: combinedUnverifiedLabels.length === 0 ? 'pass' : 'warning',
      details:
        combinedUnverifiedLabels.length === 0
          ? 'All tracked Stage 1 brief & Stage 4 governance compliance items are Confirmed or marked Not Applicable.'
          : `${combinedUnverifiedLabels.length} metadata/compliance item(s) remain To Be Confirmed or Require SME Validation: ${combinedUnverifiedLabels.join(', ')}.`,
      affectedSections:
        combinedUnverifiedLabels.length > 0
          ? Array.from(
              new Set(
                unresolvedComplianceReqs.some(r => r.stage === 4)
                  ? ['Stage 1 · Course Brief', 'Stage 4 · Assessments']
                  : ['Stage 1 · Course Brief']
              )
            )
          : [],
    },
  ];

  return {
    verifiedClaimsCount: verifiedClaims.length,
    needsReviewClaimsCount: needsReviewClaims.length,
    unsupportedClaimsCount: unsupportedClaims.length,
    unverifiedBriefFieldsCount: combinedUnverifiedLabels.length,
    technicalIndicatorsDetected,
    checks,
  };
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'will',
  'have', 'what', 'when', 'where', 'which', 'how', 'are', 'was', 'were', 'been',
  'being', 'about', 'their', 'there', 'these', 'those', 'such', 'than', 'then',
  'only', 'also', 'more', 'most', 'some', 'many', 'each', 'other', 'within',
  'across', 'through', 'between', 'using', 'used', 'can', 'could', 'should',
  'would', 'must', 'may', 'might', 'course', 'module', 'lesson', 'learners',
  'learner', 'participants',
]);

function significantTokens(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 4 && !STOPWORDS.has(w));
  return new Set(words);
}

function buildFiveWordShingles(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const shingles = new Set<string>();
  if (words.length < 5) return shingles;
  for (let i = 0; i <= words.length - 5; i++) {
    shingles.add(words.slice(i, i + 5).join(' '));
  }
  return shingles;
}

const GENERIC_FILLER_REGEX =
  /\b(in today'?s fast[- ]paced world|delve into|game[- ]changer|ever[- ]evolving landscape|tapestry of|testament to|unlock the power of|navigating the complexities|paradigm shift|at the end of the day|synergistic leverage)\b/i;

export function runPedagogicalAndQualityChecks(project: CourseProject): {
  issues: QAIssueItem[];
} {
  const issues: QAIssueItem[] = [];
  const seenIds = new Set<string>();
  const addIssue = (issue: QAIssueItem) => {
    if (seenIds.has(issue.id)) return;
    seenIds.add(issue.id);
    issues.push(issue);
  };

  const genModules = project.content?.modules || [];
  const allOutcomes = [
    ...(project.outcomes?.courseOutcomes || []),
    ...(project.outcomes?.moduleOutcomes || []),
  ];
  const outcomeById = new Map(allOutcomes.map(o => [o.id, o]));

  // 1. Structured Course Introduction Check (when generated content exists)
  if (genModules.length > 0) {
    const intro = project.content?.courseIntroduction;
    const missingIntroFields: string[] = [];
    if (!intro?.whyThisMatters?.trim()) missingIntroFields.push('Why This Matters');
    if (!intro?.intendedLearners?.trim()) missingIntroFields.push('Intended Learners');
    if (!intro?.prerequisitesSummary?.trim()) missingIntroFields.push('Prerequisites Summary');
    if (!intro?.outcomesOverview?.trim()) missingIntroFields.push('Outcomes Overview');
    if (!intro?.structureRoadmap?.trim()) missingIntroFields.push('Structure Roadmap');
    if (!intro?.assessmentOverview?.trim()) missingIntroFields.push('Assessment Overview');

    const titleNorm = (project.brief?.title || '').trim().toLowerCase();
    const purposeNorm = (project.brief?.purpose || '').trim().toLowerCase();
    const whyNorm = (intro?.whyThisMatters || '').trim().toLowerCase();
    const echoesTitleOrPurpose =
      Boolean(intro?.whyThisMatters?.trim()) &&
      ((titleNorm.length > 10 && whyNorm === titleNorm) ||
        (purposeNorm.length > 15 && whyNorm === purposeNorm));

    if (missingIntroFields.length > 0 || echoesTitleOrPurpose) {
      addIssue({
        id: 'warn-missing-course-intro',
        severity: 'warning',
        prioritySeverity: 'medium',
        verificationOrigin: 'automated',
        rule: 'Structured Course Introduction',
        description: echoesTitleOrPurpose
          ? 'The Course Introduction "Why This Matters" field merely repeats the Stage 1 title or purpose verbatim instead of framing workplace relevance for learners.'
          : `Course Introduction is incomplete for the learning journey (missing: ${missingIntroFields.join(', ')}).`,
        stage: 5,
        affectedSection: 'Stage 5 · Course Introduction',
        recommendedFix:
          'Author or generate a complete 6-part Course Introduction in Stage 5 explaining relevance, audience, prerequisites, outcomes, roadmap, and assessment expectations.',
      });
    }
  }

  // 2. Lesson Depth, Outcome-Echoing, Cross-Lesson Repetition, Filler & Terminology Conflicts
  const lessonShingleRecords: Array<{
    label: string;
    moduleNumber: number;
    shingles: Set<string>;
  }> = [];
  const termDefinitions = new Map<
    string,
    Array<{ moduleNumber: number; term: string; definition: string; tokens: Set<string> }>
  >();

  const titleTokens = significantTokens(project.brief?.title || '');

  for (const mod of genModules) {
    for (const lesson of mod.lessons || []) {
      const label = `M${mod.moduleNumber}: ${lesson.title}`;
      const explanation = (lesson.explanation || '').trim();
      const explanationWords = countWords(explanation);
      const hasWorkedExample =
        Array.isArray(lesson.workedExamples) &&
        lesson.workedExamples.some(ex => String(ex || '').trim().length >= 25);
      const hasPractice =
        Boolean(lesson.practicalApplication?.trim()) ||
        Boolean(lesson.guidedActivity?.trim());

      if (explanationWords < 120 || !hasWorkedExample || !hasPractice) {
        const gaps: string[] = [];
        if (explanationWords < 120) gaps.push(`explanation only ${explanationWords} words (<120)`);
        if (!hasWorkedExample) gaps.push('missing substantive worked example');
        if (!hasPractice) gaps.push('missing practical application or guided activity');
        addIssue({
          id: `warn-ped-thin-lesson-${mod.moduleNumber}-${lesson.id}`,
          severity: 'warning',
          prioritySeverity: 'medium',
          verificationOrigin: 'automated',
          rule: 'Instructional Depth: Thin Lesson Content',
          description: `${label} lacks instructional depth (${gaps.join('; ')}).`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          affectedSection: `Stage 5 · ${label}`,
          recommendedFix:
            'Expand the lesson explanation with concrete domain mechanics, at least one realistic worked example, and an audience-appropriate practical activity.',
        });
      }

      // Hollow outcome-echoing check
      if (explanationWords > 0 && explanationWords < 180) {
        const mappedOutText = (lesson.outcomeIds || [])
          .map(id => outcomeById.get(id)?.statement || '')
          .join(' ');
        const referenceTokens = new Set([
          ...Array.from(significantTokens(mappedOutText)),
          ...Array.from(titleTokens),
        ]);
        const explTokens = significantTokens(explanation);
        if (explTokens.size > 0 && referenceTokens.size > 0) {
          let shared = 0;
          for (const tok of explTokens) {
            if (referenceTokens.has(tok)) shared++;
          }
          const echoRatio = shared / explTokens.size;
          if (echoRatio >= 0.72) {
            addIssue({
              id: `warn-ped-outcome-echo-${mod.moduleNumber}-${lesson.id}`,
              severity: 'warning',
              prioritySeverity: 'medium',
              verificationOrigin: 'automated',
              rule: 'Instructional Depth: Outcome Echoing',
              description: `${label} mostly restates the learning outcome or course title without teaching underlying concepts, steps, or decision criteria.`,
              stage: 5,
              moduleNumber: mod.moduleNumber,
              affectedSection: `Stage 5 · ${label}`,
              recommendedFix:
                'Replace summary-style restatement with concrete instructional exposition, decision criteria, and illustrative workplace examples.',
            });
          }
        }
      }

      // Generic AI filler phrase check
      const combinedLessonText = [
        explanation,
        ...(lesson.workedExamples || []),
        lesson.practicalApplication || '',
        lesson.guidedActivity || '',
      ].join('\n');
      const fillerMatch = combinedLessonText.match(GENERIC_FILLER_REGEX);
      if (fillerMatch) {
        addIssue({
          id: `warn-generic-filler-${mod.moduleNumber}-${lesson.id}`,
          severity: 'warning',
          prioritySeverity: 'low',
          verificationOrigin: 'automated',
          rule: 'Commercial Prose Quality: Generic AI Cliché',
          description: `${label} contains generic AI filler phrasing ("${fillerMatch[0]}").`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          affectedSection: `Stage 5 · ${label}`,
          exampleExcerpt: excerptAround(combinedLessonText, fillerMatch.index || 0),
          recommendedFix:
            'Replace generic buzzwords with concrete domain terminology and specific workplace actions.',
        });
      }

      // Track shingles for cross-lesson/module repetition
      const shingles = buildFiveWordShingles(explanation);
      if (shingles.size >= 15) {
        lessonShingleRecords.push({
          label,
          moduleNumber: mod.moduleNumber,
          shingles,
        });
      }

      // Track terminology definitions
      for (const kt of lesson.keyTerminology || []) {
        const termKey = (kt.term || '').trim().toLowerCase();
        const def = (kt.definition || '').trim();
        if (!termKey || countWords(def) < 5) continue;
        const list = termDefinitions.get(termKey) || [];
        list.push({
          moduleNumber: mod.moduleNumber,
          term: kt.term.trim(),
          definition: def,
          tokens: significantTokens(def),
        });
        termDefinitions.set(termKey, list);
      }
    }

    // Methodology Stage 6: Ensure every generated module includes workplace scenarios or case studies
    if ((mod.scenarios?.length || 0) === 0 && (mod.workplaceCaseStudies?.length || 0) === 0) {
      addIssue({
        id: `warn-missing-module-scenarios-${mod.moduleNumber}`,
        severity: 'warning',
        prioritySeverity: 'medium',
        verificationOrigin: 'automated',
        rule: 'Module & Scenario Development Coverage',
        description: `Module ${mod.moduleNumber} ("${mod.title}") has no workplace scenarios or case studies to anchor applied workplace decision-making.`,
        stage: 5,
        moduleNumber: mod.moduleNumber,
        affectedSection: `Stage 5 · Module ${mod.moduleNumber} Scenarios`,
        recommendedFix:
          'Add at least one role-specific workplace scenario or case study with model debrief/facilitator notes in Stage 5.',
      });
    }

    // Learner vs Facilitator separation in Stage 5
    for (const cs of mod.workplaceCaseStudies || []) {
      if (!cs.facilitatorNotes?.trim()) {
        addIssue({
          id: `warn-missing-facilitator-separation-cs-${mod.moduleNumber}-${cs.id}`,
          severity: 'warning',
          prioritySeverity: 'medium',
          verificationOrigin: 'automated',
          rule: 'Learner vs Facilitator Separation',
          description: `Module ${mod.moduleNumber} case study "${cs.title}" is missing Facilitator Notes / evaluation guidance.`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          affectedSection: `Stage 5 · Module ${mod.moduleNumber} Case Study`,
          recommendedFix:
            'Add structured facilitator debrief notes kept separate from learner-facing case questions.',
        });
      }
    }
    for (const sc of mod.scenarios || []) {
      if (!sc.modelDebrief?.trim()) {
        addIssue({
          id: `warn-missing-facilitator-separation-sc-${mod.moduleNumber}-${sc.id}`,
          severity: 'warning',
          prioritySeverity: 'medium',
          verificationOrigin: 'automated',
          rule: 'Learner vs Facilitator Separation',
          description: `Module ${mod.moduleNumber} scenario "${sc.title}" is missing a Model Debrief for facilitator/assessment review.`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          affectedSection: `Stage 5 · Module ${mod.moduleNumber} Scenario`,
          recommendedFix:
            'Add a model debrief explaining the sound reasoning and common errors for this scenario.',
        });
      }
    }

    // Stage 5 Knowledge Check MCQ validation
    for (const kc of mod.knowledgeChecks || []) {
      const opts = Array.isArray(kc.options) ? kc.options : [];
      const badKey =
        opts.length < 2 ||
        !Number.isInteger(kc.correctIndex) ||
        kc.correctIndex < 0 ||
        kc.correctIndex >= opts.length;
      if (badKey) {
        addIssue({
          id: `blk-mcq-key-kc-${mod.moduleNumber}-${kc.id}`,
          severity: 'blocking',
          prioritySeverity: 'critical',
          verificationOrigin: 'automated',
          rule: 'Valid Knowledge Check Answer Key',
          description: `Module ${mod.moduleNumber} knowledge check "${kc.question.slice(0, 60)}" has fewer than 2 options or an out-of-range correctIndex (${kc.correctIndex}).`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          affectedSection: `Stage 5 · Module ${mod.moduleNumber} Knowledge Check`,
          recommendedFix:
            'Provide 4 plausible options and verify that correctIndex points to the valid correct option.',
        });
      } else {
        const normOpts = opts.map(o => String(o || '').trim().toLowerCase()).filter(Boolean);
        const hasDup = normOpts.length !== opts.length || new Set(normOpts).size < normOpts.length;
        const hasGiveaway = opts.some(o =>
          /\b(all of the above|none of the above|all the above|none the above)\b/i.test(String(o || ''))
        );
        if (opts.length < 4 || hasDup || hasGiveaway || !kc.explanation?.trim()) {
          addIssue({
            id: `warn-mcq-quality-kc-${mod.moduleNumber}-${kc.id}`,
            severity: 'warning',
            prioritySeverity: 'medium',
            verificationOrigin: 'automated',
            rule: 'Knowledge Check Distractor & Rationale Quality',
            description: `Module ${mod.moduleNumber} knowledge check "${kc.question.slice(0, 55)}" needs 4 distinct plausible options without "all/none of the above" and an answer rationale.`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            affectedSection: `Stage 5 · Module ${mod.moduleNumber} Knowledge Check`,
            recommendedFix:
              'Ensure 4 non-duplicate options with realistic distractors and a clear explanation of why the correct option works.',
          });
        }
      }
    }
  }

  // Pairwise repetition check across lessons
  for (let i = 0; i < lessonShingleRecords.length; i++) {
    for (let j = i + 1; j < lessonShingleRecords.length; j++) {
      const a = lessonShingleRecords[i];
      const b = lessonShingleRecords[j];
      const smaller = Math.min(a.shingles.size, b.shingles.size);
      if (smaller === 0) continue;
      let intersection = 0;
      for (const sh of a.shingles) {
        if (b.shingles.has(sh)) intersection++;
      }
      const overlap = intersection / smaller;
      if (overlap >= 0.35 && intersection >= 8) {
        addIssue({
          id: `warn-ped-repetition-${i}-${j}`,
          severity: 'warning',
          prioritySeverity: 'high',
          verificationOrigin: 'automated',
          rule: 'Cross-Module / Cross-Lesson Content Repetition',
          description: `${a.label} and ${b.label} share ${Math.round(overlap * 100)}% identical phrasing (${intersection} repeated 5-word sequences).`,
          stage: 5,
          moduleNumber: b.moduleNumber,
          affectedSection: `${a.label} vs ${b.label}`,
          recommendedFix:
            'Differentiate each lesson so subsequent modules advance application depth instead of repeating foundational definitions verbatim.',
        });
      }
    }
  }

  // Terminology conflict check across modules
  for (const [, defs] of termDefinitions.entries()) {
    if (defs.length < 2) continue;
    const distinctMods = new Set(defs.map(d => d.moduleNumber));
    if (distinctMods.size < 2) continue;
    const first = defs[0];
    for (let k = 1; k < defs.length; k++) {
      const curr = defs[k];
      if (curr.moduleNumber === first.moduleNumber) continue;
      const union = new Set([...Array.from(first.tokens), ...Array.from(curr.tokens)]);
      if (union.size === 0) continue;
      let shared = 0;
      for (const t of first.tokens) {
        if (curr.tokens.has(t)) shared++;
      }
      const jaccard = shared / union.size;
      if (jaccard < 0.16 && first.tokens.size >= 4 && curr.tokens.size >= 4) {
        addIssue({
          id: `warn-term-conflict-${first.term.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
          severity: 'warning',
          prioritySeverity: 'medium',
          verificationOrigin: 'automated',
          rule: 'Cross-Module Terminology Consistency',
          description: `Key term "${first.term}" is defined inconsistently across Module ${first.moduleNumber} and Module ${curr.moduleNumber}.`,
          stage: 5,
          moduleNumber: curr.moduleNumber,
          affectedSection: `Stage 5 · Module ${curr.moduleNumber} Key Terminology`,
          recommendedFix:
            'Standardize the definition of shared terminology across modules so learners do not encounter conflicting explanations.',
        });
        break;
      }
    }
  }

  // 3. Stage 4 MCQ Key, Distractor Quality, Duplicates & Marking Separation
  const assessmentItems = project.assessments?.items || [];
  for (let i = 0; i < assessmentItems.length; i++) {
    for (let j = i + 1; j < assessmentItems.length; j++) {
      const stemA = String(assessmentItems[i].promptOrQuestion || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 3);
      const stemB = String(assessmentItems[j].promptOrQuestion || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 3);
      if (stemA.length >= 4 && stemB.length >= 4) {
        const setA = new Set(stemA);
        const setB = new Set(stemB);
        let shared = 0;
        for (const w of setA) {
          if (setB.has(w)) shared++;
        }
        const union = new Set([...setA, ...setB]).size;
        const sim = union > 0 ? shared / union : 0;
        if (sim >= 0.78) {
          addIssue({
            id: `blk-dup-assessment-${assessmentItems[j].id}`,
            severity: 'blocking',
            tier: 'critical',
            repairStrategy: 'ai_item_repair',
            prioritySeverity: 'critical',
            verificationOrigin: 'automated',
            rule: 'Duplicate Assessment Question',
            description: `Stage 4 item "${assessmentItems[j].title}" substantially duplicates "${assessmentItems[i].title}" (${Math.round(sim * 100)}% similarity).`,
            stage: 4,
            affectedSection: `Stage 4 · ${assessmentItems[j].title}`,
            recommendedFix:
              'Rewrite this item so it measures a distinct application or scenario without duplicating sibling questions.',
          });
          break;
        }
      }
    }
  }

  for (const item of assessmentItems) {
    if (item.type === 'mcq' || item.type === 'multi_response') {
      const opts = Array.isArray(item.options) ? item.options : [];
      const keys = Array.isArray(item.correctIndices) ? item.correctIndices : [];
      const invalidKey =
        opts.length < 2 ||
        keys.length === 0 ||
        keys.some(idx => !Number.isInteger(idx) || idx < 0 || idx >= opts.length);

      if (invalidKey) {
        addIssue({
          id: `blk-mcq-key-ass-${item.id}`,
          severity: 'blocking',
          tier: 'critical',
          repairStrategy: 'ai_item_repair',
          prioritySeverity: 'critical',
          verificationOrigin: 'automated',
          rule: 'Valid Assessment Answer Key',
          description: `Stage 4 assessment "${item.title}" has invalid options (<2) or out-of-range correctIndices.`,
          stage: 4,
          affectedSection: `Stage 4 · ${item.title}`,
          recommendedFix:
            'Ensure at least 2 (ideally 4) distinct options and valid 0-based correctIndices.',
        });
      } else {
        const combinedAns = `${item.modelAnswer || ''}\n${item.explanation || ''}`;
        const citedLetterMatch = combinedAns.match(
          /\b(?:option|choice|answer)\s*[:#-]?\s*([A-F])\b(?:\s+is\s+(?:the\s+)?correct|\b)/i
        );
        if (citedLetterMatch) {
          const citedIdx = citedLetterMatch[1].toUpperCase().charCodeAt(0) - 65;
          if (citedIdx >= 0 && citedIdx < opts.length && !keys.includes(citedIdx)) {
            addIssue({
              id: `blk-mcq-key-mismatch-${item.id}`,
              severity: 'blocking',
              tier: 'critical',
              repairStrategy: 'ai_item_repair',
              prioritySeverity: 'critical',
              verificationOrigin: 'automated',
              rule: 'Contradictory Answer Key vs Model Answer',
              description: `Stage 4 item "${item.title}" model answer/explanation cites Option ${citedLetterMatch[1].toUpperCase()}, contradicting correctIndices [${keys.map(k => String.fromCharCode(65 + k)).join(', ')}].`,
              stage: 4,
              affectedSection: `Stage 4 · ${item.title}`,
              recommendedFix:
                'Align correctIndices and the written modelAnswer/explanation so learners receive unambiguous grading.',
            });
          }
        }

        const normOpts = opts.map(o => String(o || '').trim().toLowerCase()).filter(Boolean);
        const hasDup = normOpts.length !== opts.length || new Set(normOpts).size < normOpts.length;
        const hasGiveaway = opts.some(o =>
          /\b(all of the above|none of the above|all the above|none the above)\b/i.test(String(o || ''))
        );
        const hasPlaceholderOpt = opts.some(o =>
          /^(?:option\s+[a-d]|apply the verified standard operating procedure)$/i.test(
            String(o || '').trim()
          )
        );
        if (opts.length < 4 || hasDup || hasGiveaway || hasPlaceholderOpt) {
          addIssue({
            id: `warn-mcq-quality-ass-${item.id}`,
            severity: 'warning',
            tier: 'warning',
            repairStrategy: 'ai_item_repair',
            prioritySeverity: 'medium',
            verificationOrigin: 'automated',
            rule: 'Assessment MCQ Distractor Strength',
            description: `Stage 4 item "${item.title}" has weak or placeholder distractors (<4 options, duplicates, or "all/none of the above" giveaways).`,
            stage: 4,
            affectedSection: `Stage 4 · ${item.title}`,
            recommendedFix:
              'Upgrade distractors to 4 plausible, domain-realistic alternatives that diagnose common misconceptions.',
          });
        }
      }
    }

    if (!item.markingGuide?.trim() || !item.modelAnswer?.trim()) {
      addIssue({
        id: `warn-missing-facilitator-separation-ass-${item.id}`,
        severity: 'warning',
        tier: 'warning',
        repairStrategy: 'ai_item_repair',
        prioritySeverity: 'medium',
        verificationOrigin: 'automated',
        rule: 'Learner Task vs Assessor Marking Guide Separation',
        description: `Stage 4 assessment "${item.title}" is missing either a dedicated Model Answer or Assessor Marking Guide.`,
        stage: 4,
        affectedSection: `Stage 4 · ${item.title}`,
        recommendedFix:
          'Provide both a clear model answer/rationale and an explicit marking guide so facilitators grade consistently without exposing answers in the learner brief.',
      });
    }
  }

  return { issues };
}

function buildNWordShingles(text: string, n: number): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const shingles = new Set<string>();
  if (words.length < n) return shingles;
  for (let i = 0; i <= words.length - n; i++) {
    shingles.add(words.slice(i, i + n).join(' '));
  }
  return shingles;
}

function computeIntraLessonOverlapRatio(textA: string, textB: string): number {
  const cleanA = textA.trim();
  const cleanB = textB.trim();
  if (!cleanA || !cleanB) return 0;

  const shingles5A = buildFiveWordShingles(cleanA);
  const shingles5B = buildFiveWordShingles(cleanB);
  const min5 = Math.min(shingles5A.size, shingles5B.size);
  if (min5 >= 5) {
    let intersection = 0;
    for (const sh of shingles5A) {
      if (shingles5B.has(sh)) intersection++;
    }
    return intersection / min5;
  }

  const shingles3A = buildNWordShingles(cleanA, 3);
  const shingles3B = buildNWordShingles(cleanB, 3);
  const min3 = Math.min(shingles3A.size, shingles3B.size);
  if (min3 >= 3) {
    let intersection = 0;
    for (const sh of shingles3A) {
      if (shingles3B.has(sh)) intersection++;
    }
    return intersection / min3;
  }

  const normA = cleanA.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const normB = cleanB.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (normA.length >= 24 && normA === normB) return 1;
  return 0;
}

const SYNTHETIC_PLACEHOLDER_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Evaluate technical and operational trade-offs in', regex: /Evaluate technical and operational trade-offs in/i },
  { label: 'What corrective engineering or governance action', regex: /What corrective engineering or governance action/i },
  { label: 'Debrief grounded in uploaded template', regex: /Debrief grounded(?: in uploaded template)?/i },
  { label: 'human engineering judgment', regex: /human engineering judgment/i },
  { label: 'Imported from Section 2.3 Industry Case Studies', regex: /Imported from Section 2\.3 Industry Case Studies/i },
  { label: 'Domain term introduced in', regex: /Domain term introduced(?: in)?/i },
  { label: 'Imported directly from uploaded Word template', regex: /Imported directly from uploaded Word template/i },
  { label: 'Term 1 schema placeholder', regex: /\bTerm 1\b/ },
  { label: 'Accurate, actionable schema hint', regex: /Accurate,\s*actionable/i },
  { label: '550-800 schema word count hint', regex: /\b550-800\b/ },
  { label: 'Example 1 — schema prefix', regex: /Example 1\s*[—-]/ },
  { label: 'Not Applicable. filler', regex: /Not Applicable\./i },
];

export function detectPlaceholderOrDuplicateContent(project: CourseProject): QAIssueItem[] {
  const issues: QAIssueItem[] = [];
  const seenIds = new Set<string>();
  const addIssue = (issue: QAIssueItem) => {
    if (seenIds.has(issue.id)) return;
    seenIds.add(issue.id);
    issues.push(issue);
  };

  // Scan Stage 2 coverage notes for synthetic import filler
  for (const cov of project.curriculum?.coverageChecks || []) {
    const notes = String(cov.notes || '');
    if (/Imported directly from uploaded Word template/i.test(notes)) {
      addIssue({
        id: `blk-placeholder-content-cov-${cov.id}`,
        severity: 'blocking',
        prioritySeverity: 'critical',
        verificationOrigin: 'automated',
        rule: 'Synthetic Coverage Note Detected',
        description: `Coverage check for "${cov.originalTopic}" uses generic synthetic filler ("${notes}") instead of concrete module/lesson evidence.`,
        stage: 2,
        affectedSection: 'Stage 2 · Coverage Audit',
        exampleExcerpt: notes,
        recommendedFix: 'Map this topic to its explicit Module and Lesson or verify coverage details.',
      });
    }
  }

  for (const mod of project.content?.modules || []) {
    for (const lesson of mod.lessons || []) {
      const label = `Module ${mod.moduleNumber} · Lesson "${lesson.title}"`;
      const explanation = String(lesson.explanation || '').trim();
      const explanationWords = countWords(explanation);

      // 1. Lesson body < 350 words or explicit needsAuthoring flag
      if (lesson.needsAuthoring || explanationWords < 350) {
        addIssue({
          id: `blk-short-lesson-${mod.moduleNumber}-${lesson.id}`,
          severity: 'blocking',
          prioritySeverity: 'critical',
          verificationOrigin: 'automated',
          rule: 'Insufficient Lesson Depth (< 350 Words) or Unauthored Stub',
          description: lesson.needsAuthoring
            ? `${label} is flagged as needing authoring (${explanationWords} words). Imported or stubbed lessons must be expanded into full learner-ready instruction.`
            : `${label} lesson body has only ${explanationWords} words (minimum 350 words required for deliverable instruction).`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          lessonId: lesson.id,
          affectedSection: `Stage 5 · ${label}`,
          recommendedFix:
            'Use AI Lesson Authoring / Expansion or write >= 350 words of original domain-specific explanations, frameworks, and verification steps.',
        });
      }

      // 2. Any two sections of the same lesson share > 60% shingled similarity
      const lessonSections: Array<{ name: string; text: string }> = [
        { name: 'Lesson Body', text: explanation },
        { name: 'Practical Application', text: String(lesson.practicalApplication || '').trim() },
        { name: 'Guided Activity', text: String(lesson.guidedActivity || '').trim() },
        ...(lesson.workedExamples || []).map((ex, idx) => ({
          name: `Worked Example ${idx + 1}`,
          text: String(ex || '').trim(),
        })),
      ].filter(sec => sec.text.length > 0);

      for (let i = 0; i < lessonSections.length; i++) {
        for (let j = i + 1; j < lessonSections.length; j++) {
          const a = lessonSections[i];
          const b = lessonSections[j];
          const overlap = computeIntraLessonOverlapRatio(a.text, b.text);
          if (overlap > 0.6) {
            addIssue({
              id: `blk-duplicate-lesson-sections-${mod.moduleNumber}-${lesson.id}`,
              severity: 'blocking',
              prioritySeverity: 'critical',
              verificationOrigin: 'automated',
              rule: 'Duplicated Sections Within Same Lesson (>60% Overlap)',
              description: `${label}: "${a.name}" and "${b.name}" share ${Math.round(overlap * 100)}% identical phrasing. Worked examples, guided activities, and practical applications must be distinct.`,
              stage: 5,
              moduleNumber: mod.moduleNumber,
              lessonId: lesson.id,
              affectedSection: `Stage 5 · ${label}`,
              recommendedFix:
                'Rewrite the duplicated section so Worked Examples demonstrate complete input/output reasoning while Guided Activity and Practical Application set distinct learner tasks.',
            });
          }
        }
      }

      // 3. Generic or unauthored key-term definitions
      for (const kt of lesson.keyTerminology || []) {
        const term = String(kt.term || '').trim();
        const def = String(kt.definition || '').trim();
        const normTerm = term.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
        const normDef = def.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
        const isGeneric =
          Boolean(kt.needsAuthoring) ||
          !def ||
          countWords(def) < 4 ||
          (normTerm.length > 0 && normDef === normTerm) ||
          /^(?:domain term introduced|core concept defined|accurate,?\s*actionable|accurate domain definition|key concept|glossary term|to be (?:defined|confirmed|authored)|placeholder|definition pending)/i.test(
            def
          );

        if (isGeneric) {
          addIssue({
            id: `blk-generic-term-${mod.moduleNumber}-${lesson.id}`,
            severity: 'blocking',
            prioritySeverity: 'critical',
            verificationOrigin: 'automated',
            rule: 'Generic or Missing Key-Term Definition',
            description: `${label} key term "${term || 'Unnamed'}" has a generic, empty, or unauthored definition.`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            lessonId: lesson.id,
            affectedSection: `Stage 5 · ${label} Key Terminology`,
            exampleExcerpt: def || term,
            recommendedFix: 'Replace generic glossary placeholders with precise, workplace-accurate definitions.',
          });
          break;
        }
      }

      // 4. Synthetic placeholder text in lesson fields
      const lessonTexts = [
        { name: 'Lesson Body', text: explanation },
        { name: 'Practical Application', text: String(lesson.practicalApplication || '') },
        { name: 'Guided Activity', text: String(lesson.guidedActivity || '') },
        ...(lesson.workedExamples || []).map((ex, idx) => ({
          name: `Worked Example ${idx + 1}`,
          text: String(ex || ''),
        })),
      ];
      for (const part of lessonTexts) {
        const hit = SYNTHETIC_PLACEHOLDER_PATTERNS.find(p => p.regex.test(part.text));
        const tbcHit = /\bto be confirmed\b/i.test(part.text);
        if (hit || tbcHit) {
          addIssue({
            id: `blk-placeholder-content-m${mod.moduleNumber}-${lesson.id}`,
            severity: 'blocking',
            prioritySeverity: 'critical',
            verificationOrigin: 'automated',
            rule: 'Placeholder or Synthetic Filler Text in Learner Content',
            description: `${label} (${part.name}) contains synthetic fallback or unresolved placeholder text (${hit ? hit.label : 'To Be Confirmed'}).`,
            stage: 5,
            moduleNumber: mod.moduleNumber,
            lessonId: lesson.id,
            affectedSection: `Stage 5 · ${label}`,
            exampleExcerpt: part.text.slice(0, 140),
            recommendedFix: 'Expand or regenerate this lesson section so learners never see template hints, stubs, or fallback strings.',
          });
          break;
        }
      }
    }

    // 5. Scenario completeness (concrete situation, decisionPrompt, modelDebrief, commonMistakes)
    for (const sc of mod.scenarios || []) {
      const scLabel = `Module ${mod.moduleNumber} · Scenario "${sc.title}"`;
      const missing: string[] = [];
      if (!sc.situation?.trim() || countWords(sc.situation) < 10) {
        missing.push('concrete situation (>=10 words)');
      }
      if (!sc.decisionPrompt?.trim() || countWords(sc.decisionPrompt) < 5) {
        missing.push('decision prompt');
      }
      if (!sc.modelDebrief?.trim() || countWords(sc.modelDebrief) < 10) {
        missing.push('model debrief (>=10 words)');
      }
      const validMistakes = Array.isArray(sc.commonMistakes)
        ? sc.commonMistakes.filter(m => String(m || '').trim().length >= 5)
        : [];
      if (validMistakes.length === 0) {
        missing.push('common mistakes');
      }

      if (sc.needsAuthoring || missing.length > 0) {
        addIssue({
          id: `blk-incomplete-scenario-${mod.moduleNumber}-${sc.id}`,
          severity: 'blocking',
          prioritySeverity: 'critical',
          verificationOrigin: 'automated',
          rule: 'Incomplete Workplace Scenario',
          description: sc.needsAuthoring
            ? `${scLabel} is an unexpanded stub flagged as needing authoring.`
            : `${scLabel} is missing required deliverable scenario components: ${missing.join(', ')}.`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          affectedSection: `Stage 5 · ${scLabel}`,
          recommendedFix:
            'Expand this scenario with a realistic workplace situation, concrete decision prompt, common practitioner mistakes, and detailed model debrief.',
        });
      }

      const scCorpus = [
        sc.situation,
        sc.challenge,
        sc.decisionPrompt,
        sc.modelDebrief,
        ...(sc.commonMistakes || []),
      ]
        .filter(Boolean)
        .join('\n');
      const scSynthetic = SYNTHETIC_PLACEHOLDER_PATTERNS.find(p => p.regex.test(scCorpus));
      if (scSynthetic || /\bto be confirmed\b/i.test(scCorpus)) {
        addIssue({
          id: `blk-placeholder-content-sc-${mod.moduleNumber}-${sc.id}`,
          severity: 'blocking',
          prioritySeverity: 'critical',
          verificationOrigin: 'automated',
          rule: 'Placeholder Text in Scenario',
          description: `${scLabel} contains synthetic fallback or unresolved placeholder text (${scSynthetic ? scSynthetic.label : 'To Be Confirmed'}).`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          affectedSection: `Stage 5 · ${scLabel}`,
          recommendedFix: 'Replace synthetic scenario filler with authentic domain-specific decision framing.',
        });
      }
    }

    // 6. Case studies must include a concrete background paragraph (>= 20 words)
    for (const cs of mod.workplaceCaseStudies || []) {
      const csLabel = `Module ${mod.moduleNumber} · Case Study "${cs.title}"`;
      const bg = String(cs.background || '').trim();
      const missingBg = cs.needsAuthoring || !bg || countWords(bg) < 20;
      if (missingBg) {
        addIssue({
          id: `blk-incomplete-case-study-${mod.moduleNumber}-${cs.id}`,
          severity: 'blocking',
          prioritySeverity: 'critical',
          verificationOrigin: 'automated',
          rule: 'Case Study Missing Background Paragraph',
          description: cs.needsAuthoring
            ? `${csLabel} is an unexpanded stub flagged as needing authoring.`
            : `${csLabel} has no substantial background paragraph (${countWords(bg)} words; minimum 20 words required).`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          affectedSection: `Stage 5 · ${csLabel}`,
          recommendedFix:
            'Author or expand a concrete case-study background paragraph detailing stakeholders, operational context, and workplace data.',
        });
      }

      const csCorpus = [cs.background, ...(cs.analysisQuestions || []), cs.facilitatorNotes]
        .filter(Boolean)
        .join('\n');
      const csSynthetic = SYNTHETIC_PLACEHOLDER_PATTERNS.find(p => p.regex.test(csCorpus));
      if (csSynthetic || /\bto be confirmed\b/i.test(csCorpus)) {
        addIssue({
          id: `blk-placeholder-content-cs-${mod.moduleNumber}-${cs.id}`,
          severity: 'blocking',
          prioritySeverity: 'critical',
          verificationOrigin: 'automated',
          rule: 'Placeholder Text in Case Study',
          description: `${csLabel} contains synthetic fallback or unresolved placeholder text (${csSynthetic ? csSynthetic.label : 'To Be Confirmed'}).`,
          stage: 5,
          moduleNumber: mod.moduleNumber,
          affectedSection: `Stage 5 · ${csLabel}`,
          recommendedFix: 'Expand this case study with real narrative context and facilitator debrief guidance.',
        });
      }
    }
  }

  // 7. Scan Stage 4 assessment learner-facing copy for "To Be Confirmed" / synthetic filler
  for (const item of project.assessments?.items || []) {
    const assCopy = [
      item.instructions,
      item.promptOrQuestion,
      ...(item.options || []),
      item.modelAnswer,
    ]
      .filter(Boolean)
      .join('\n');
    const hit = SYNTHETIC_PLACEHOLDER_PATTERNS.find(p => p.regex.test(assCopy));
    if (hit || /\bto be confirmed\b/i.test(assCopy)) {
      addIssue({
        id: `blk-placeholder-content-ass-${item.id}`,
        severity: 'blocking',
        prioritySeverity: 'critical',
        verificationOrigin: 'automated',
        rule: 'Placeholder Text in Assessment Item',
        description: `Stage 4 assessment "${item.title}" contains synthetic placeholder text (${hit ? hit.label : 'To Be Confirmed'}).`,
        stage: 4,
        affectedSection: `Stage 4 · ${item.title}`,
        recommendedFix: 'Replace placeholder text in Stage 4 with concrete learner tasks and model answers.',
      });
    }
  }

  return issues;
}

export function detectAccreditationContradictions(project: CourseProject): QAIssueItem[] {
  const issues: QAIssueItem[] = [];
  const sa = project.brief?.saCompliance;
  const fieldStatuses = project.brief?.fieldStatuses || {};

  const parseNqfLevels = (text: string): number[] => {
    const matches = Array.from(text.matchAll(/\bNQF\s*(?:Level|Lvl\.?)\s*(\d{1,2})\b/gi));
    return Array.from(new Set(matches.map(m => Number(m[1])).filter(n => n >= 1 && n <= 10)));
  };

  const declaredNqfRaw = String(sa?.nqfLevel || '').trim();
  const declaredNums = parseNqfLevels(declaredNqfRaw);
  const bareMatch = declaredNqfRaw.match(/^\s*(\d{1,2})\s*$/);
  const declaredNqf =
    declaredNums[0] ??
    (bareMatch && Number(bareMatch[1]) >= 1 && Number(bareMatch[1]) <= 10
      ? Number(bareMatch[1])
      : undefined);

  const downstreamCorpora: Array<{ stage: 3 | 4 | 5; label: string; text: string }> = [
    {
      stage: 3,
      label: 'Stage 3 · Learning Outcomes NQF Notes',
      text: [
        project.outcomes?.nqfSummaryNote || '',
        ...(project.outcomes?.courseOutcomes || []).map(o => `${o.statement} ${o.nqfAlignmentNote || ''}`),
        ...(project.outcomes?.moduleOutcomes || []).map(o => `${o.statement} ${o.nqfAlignmentNote || ''}`),
      ].join('\n'),
    },
    {
      stage: 4,
      label: 'Stage 4 · Assessment Strategy',
      text: project.assessments?.strategySummary || '',
    },
    {
      stage: 5,
      label: 'Stage 5 · Course Introduction & Lessons',
      text: [
        project.content?.courseIntroduction?.outcomesOverview || '',
        project.content?.courseIntroduction?.structureRoadmap || '',
        ...(project.content?.modules || []).flatMap(m => [
          m.introduction,
          ...(m.lessons || []).map(l => l.explanation),
        ]),
      ].join('\n'),
    },
  ];

  // 1. NQF level contradictions across brief vs downstream stages
  if (declaredNqf !== undefined) {
    for (const part of downstreamCorpora) {
      const foundLevels = parseNqfLevels(part.text);
      const mismatched = foundLevels.filter(lvl => lvl !== declaredNqf);
      if (mismatched.length > 0) {
        issues.push({
          id: `blk-nqf-level-contradiction-stage-${part.stage}`,
          severity: 'blocking',
          prioritySeverity: 'critical',
          verificationOrigin: 'automated',
          rule: 'Accreditation & NQF Level Contradiction',
          description: `${part.label} states NQF Level ${mismatched.join('/')} while Stage 1 Brief declares NQF Level ${declaredNqf}.`,
          stage: part.stage,
          affectedSection: part.label,
          recommendedFix: `Reconcile all downstream references to match Stage 1 (NQF Level ${declaredNqf}) or mark as To Be Confirmed until formally evaluated.`,
        });
      }
    }
  } else {
    const downstreamNqfMentions = downstreamCorpora.flatMap(p =>
      parseNqfLevels(p.text).map(lvl => ({ stage: p.stage, label: p.label, lvl }))
    );
    const uniqueDownstream = Array.from(new Set(downstreamNqfMentions.map(x => x.lvl)));
    if (uniqueDownstream.length > 1) {
      issues.push({
        id: 'blk-nqf-level-mismatch-downstream',
        severity: 'blocking',
        prioritySeverity: 'critical',
        verificationOrigin: 'automated',
        rule: 'Conflicting Unconfirmed NQF Levels',
        description: `Downstream stages cite conflicting NQF Levels (${uniqueDownstream.join(' vs ')}) when Stage 1 NQF Level is unspecified.`,
        stage: 3,
        affectedSection: 'Stage 1 vs Stage 3/5 NQF Level',
        recommendedFix: 'Set a single verified NQF Level in Stage 1 or remove conflicting NQF level assertions.',
      });
    }
  }

  // 2. Formal SAQA/QCTO/SETA accreditation claims when accreditation is non-accredited / unconfirmed
  const accreditationUnconfirmed =
    !sa?.enabled ||
    (!sa?.saqaRelevant && !sa?.qctoRelevant && !String(sa?.setaName || '').trim()) ||
    fieldStatuses.setaSaqaQcto === 'to_be_confirmed' ||
    fieldStatuses.setaSaqaQcto === 'requires_sme_validation';

  if (accreditationUnconfirmed) {
    const claimRx =
      /\b(?:formally accredited|saqa[- ]accredited|qcto[- ]accredited|seta[- ]accredited|carries\s+\d+\s+(?:nqf|saqa|cpd)\s+credits|registered qualification)\b/i;
    for (const part of downstreamCorpora) {
      const m = part.text.match(claimRx);
      if (m) {
        issues.push({
          id: `blk-accreditation-contradiction-stage-${part.stage}`,
          severity: 'blocking',
          prioritySeverity: 'critical',
          verificationOrigin: 'automated',
          rule: 'Accreditation Status Contradiction',
          description: `${part.label} claims formal accreditation/credit-bearing status ("${m[0]}"), contradicting the Stage 1 brief where formal SAQA/QCTO/SETA accreditation is unconfirmed or disabled.`,
          stage: part.stage,
          affectedSection: part.label,
          exampleExcerpt: excerptAround(part.text, m.index || 0),
          recommendedFix:
            'Remove unverified accreditation/credit claims and use non-accredited "alignment-ready" wording unless verified accreditation evidence exists.',
        });
      }
    }
  }

  return issues;
}

function splitMarkdownSubsections(text: string): Array<{ heading: string; body: string }> {
  const lines = String(text || '').split('\n');
  const sections: Array<{ heading: string; body: string }> = [];
  let currentHeading = '';
  let currentLines: string[] = [];

  for (const line of lines) {
    const hMatch = line.match(/^###\s+(.+)/);
    if (hMatch) {
      if (currentHeading && currentLines.length > 0) {
        sections.push({ heading: currentHeading, body: currentLines.join('\n').trim() });
      }
      currentHeading = hMatch[1].trim();
      currentLines = [];
    } else if (currentHeading) {
      currentLines.push(line);
    }
  }
  if (currentHeading && currentLines.length > 0) {
    sections.push({ heading: currentHeading, body: currentLines.join('\n').trim() });
  }
  return sections;
}

export function detectCrossLessonDuplicates(project: CourseProject): QAIssueItem[] {
  const issues: QAIssueItem[] = [];
  const seenIds = new Set<string>();
  const addIssue = (issue: QAIssueItem) => {
    if (seenIds.has(issue.id)) return;
    seenIds.add(issue.id);
    issues.push(issue);
  };

  const modules = project.content?.modules || [];
  const subsectionRecords: Array<{
    moduleNumber: number;
    lessonId: string;
    lessonTitle: string;
    heading: string;
    body: string;
  }> = [];
  const workedExampleRecords: Array<{
    moduleNumber: number;
    lessonId: string;
    lessonTitle: string;
    text: string;
  }> = [];
  const pitfallRecords: Array<{
    moduleNumber: number;
    lessonId?: string;
    label: string;
    text: string;
  }> = [];

  for (const mod of modules) {
    for (const lesson of mod.lessons || []) {
      for (const sec of splitMarkdownSubsections(lesson.explanation || '')) {
        if (countWords(sec.body) >= 18) {
          subsectionRecords.push({
            moduleNumber: mod.moduleNumber,
            lessonId: lesson.id,
            lessonTitle: lesson.title,
            heading: sec.heading,
            body: sec.body,
          });
        }
        if (/\b(?:mistake|pitfall|failure|avoid|watch out|antipattern)\b/i.test(sec.heading)) {
          pitfallRecords.push({
            moduleNumber: mod.moduleNumber,
            lessonId: lesson.id,
            label: `M${mod.moduleNumber}: ${lesson.title} (${sec.heading})`,
            text: sec.body,
          });
        }
      }
      for (const ex of lesson.workedExamples || []) {
        const cleanEx = String(ex || '').trim();
        if (countWords(cleanEx) >= 16) {
          workedExampleRecords.push({
            moduleNumber: mod.moduleNumber,
            lessonId: lesson.id,
            lessonTitle: lesson.title,
            text: cleanEx,
          });
        }
      }
    }
    for (const sc of mod.scenarios || []) {
      const mistakesText = (sc.commonMistakes || []).join(' ').trim();
      if (countWords(mistakesText) >= 15) {
        pitfallRecords.push({
          moduleNumber: mod.moduleNumber,
          label: `M${mod.moduleNumber} Scenario: ${sc.title}`,
          text: mistakesText,
        });
      }
    }
  }

  // 1. Cross-lesson repeated ### subsection blocks (>60% overlap)
  for (let i = 0; i < subsectionRecords.length; i++) {
    for (let j = i + 1; j < subsectionRecords.length; j++) {
      const a = subsectionRecords[i];
      const b = subsectionRecords[j];
      if (a.lessonId === b.lessonId) continue;
      const overlap = computeIntraLessonOverlapRatio(a.body, b.body);
      if (overlap > 0.6) {
        addIssue({
          id: `warn-cross-lesson-section-dup-${b.lessonId}`,
          severity: 'warning',
          prioritySeverity: 'high',
          verificationOrigin: 'automated',
          rule: 'Cross-Lesson Boilerplate Section Repetition',
          description: `M${b.moduleNumber} "${b.lessonTitle}" ("### ${b.heading}") shares ${Math.round(overlap * 100)}% identical text with M${a.moduleNumber} "${a.lessonTitle}" ("### ${a.heading}").`,
          stage: 5,
          moduleNumber: b.moduleNumber,
          lessonId: b.lessonId,
          affectedSection: `Stage 5 · M${b.moduleNumber}: ${b.lessonTitle}`,
          recommendedFix:
            'Rewrite repeated sub-sections so each lesson teaches fresh domain concepts, examples, and pitfalls rather than recycling boilerplate paragraphs.',
        });
      }
    }
  }

  // 2. Cross-lesson duplicated worked examples (>65% overlap)
  for (let i = 0; i < workedExampleRecords.length; i++) {
    for (let j = i + 1; j < workedExampleRecords.length; j++) {
      const a = workedExampleRecords[i];
      const b = workedExampleRecords[j];
      if (a.lessonId === b.lessonId) continue;
      const overlap = computeIntraLessonOverlapRatio(a.text, b.text);
      if (overlap > 0.65) {
        addIssue({
          id: `warn-cross-lesson-worked-example-dup-${b.lessonId}`,
          severity: 'warning',
          prioritySeverity: 'high',
          verificationOrigin: 'automated',
          rule: 'Repeated Worked Example Across Lessons',
          description: `Worked example in M${b.moduleNumber} "${b.lessonTitle}" closely duplicates a worked example in M${a.moduleNumber} "${a.lessonTitle}" (${Math.round(overlap * 100)}% overlap).`,
          stage: 5,
          moduleNumber: b.moduleNumber,
          lessonId: b.lessonId,
          affectedSection: `Stage 5 · M${b.moduleNumber}: ${b.lessonTitle}`,
          recommendedFix:
            'Replace the repeated worked example with a distinct workplace scenario, inputs, and decision reasoning.',
        });
      }
    }
  }

  // 3. Repeated common mistakes / pitfall blocks across lessons or scenarios (>65% overlap)
  for (let i = 0; i < pitfallRecords.length; i++) {
    for (let j = i + 1; j < pitfallRecords.length; j++) {
      const a = pitfallRecords[i];
      const b = pitfallRecords[j];
      if (a.lessonId && b.lessonId && a.lessonId === b.lessonId) continue;
      const overlap = computeIntraLessonOverlapRatio(a.text, b.text);
      if (overlap > 0.65) {
        addIssue({
          id: `warn-cross-lesson-pitfall-dup-${b.moduleNumber}-${j}`,
          severity: 'warning',
          prioritySeverity: 'medium',
          verificationOrigin: 'automated',
          rule: 'Repeated Pitfall / Common-Mistake Block Across Lessons',
          description: `Pitfalls in "${b.label}" share ${Math.round(overlap * 100)}% identical wording with "${a.label}".`,
          stage: 5,
          moduleNumber: b.moduleNumber,
          ...(b.lessonId ? { lessonId: b.lessonId } : {}),
          affectedSection: `Stage 5 · ${b.label}`,
          recommendedFix:
            'Author distinct, topic-specific practitioner mistakes for each lesson and scenario.',
        });
      }
    }
  }

  return issues;
}



