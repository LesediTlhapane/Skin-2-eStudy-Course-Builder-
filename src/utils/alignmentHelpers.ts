import type {
  AlignmentFlag,
  AlignmentMatrixRow,
  AlignmentReport,
  AssessmentItem,
  CourseProject,
  LearningOutcome,
  RepairStrategy,
  SeverityTier,
} from '../types.js';

function normalizeStemWords(text: string): string[] {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3);
}

export function computeStemSimilarity(textA: string, textB: string): number {
  const aWords = normalizeStemWords(textA);
  const bWords = normalizeStemWords(textB);
  if (aWords.length < 4 || bWords.length < 4) {
    const na = aWords.join(' ');
    const nb = bWords.join(' ');
    return na.length >= 12 && na === nb ? 1 : 0;
  }
  const setA = new Set(aWords);
  const setB = new Set(bWords);
  let shared = 0;
  for (const w of setA) {
    if (setB.has(w)) shared++;
  }
  const union = new Set([...setA, ...setB]).size;
  return union > 0 ? shared / union : 0;
}

export function detectAnswerKeyContradiction(item: AssessmentItem): string | undefined {
  if (item.type !== 'mcq' && item.type !== 'multi_response') return undefined;
  const opts = Array.isArray(item.options) ? item.options : [];
  const keys = Array.isArray(item.correctIndices) ? item.correctIndices : [];
  if (opts.length < 2 || keys.length === 0) return undefined;
  if (keys.some(k => !Number.isInteger(k) || k < 0 || k >= opts.length)) return undefined;

  const modelAns = String(item.modelAnswer || '').trim();
  const expl = String(item.explanation || '').trim();
  const combined = `${modelAns}\n${expl}`;
  if (!combined.trim()) return undefined;

  // Check explicit "Option X is correct" / "Answer: Option X" citations
  const letterMatch = combined.match(
    /\b(?:option|choice|answer)\s*[:#-]?\s*([A-F])\b(?:\s+is\s+(?:the\s+)?correct|\b)/i
  );
  if (letterMatch) {
    const citedLetter = letterMatch[1].toUpperCase();
    const citedIdx = citedLetter.charCodeAt(0) - 65;
    if (citedIdx >= 0 && citedIdx < opts.length && !keys.includes(citedIdx)) {
      const keyedLetters = keys.map(k => String.fromCharCode(65 + k)).join(', ');
      return `Model answer/explanation references Option ${citedLetter}, which contradicts keyed correctIndices [${keyedLetters}].`;
    }
  }

  return undefined;
}

function annotateFlag(
  flag: AlignmentFlag,
  tier: SeverityTier,
  repairStrategy: RepairStrategy
): AlignmentFlag {
  return { ...flag, tier, repairStrategy };
}

const VAGUE_VERBS_REGEX =
  /\b(understand|know about|learn about|be aware of|appreciate|familiarise with|familiarize with)\b/i;

const HIGHER_ORDER_BLOOM = new Set(['Apply', 'Analyze', 'Evaluate', 'Create']);
const PRACTICAL_ASSESSMENT_TYPES = new Set([
  'practical_task',
  'competency_demo',
  'case_study',
  'branching_scenario',
  'problem_solving',
]);

const ACRONYM_CASING_FIXES: Array<[RegExp, string]> = [
  [/\bai\b/gi, 'AI'],
  [/\bml\b/gi, 'ML'],
  [/\bllm\b/gi, 'LLM'],
  [/\bllms\b/gi, 'LLMs'],
  [/\bpopia\b/gi, 'POPIA'],
  [/\bpepuda\b/gi, 'PEPUDA'],
  [/\bsaqa\b/gi, 'SAQA'],
  [/\bqcto\b/gi, 'QCTO'],
  [/\bseta\b/gi, 'SETA'],
  [/\bcpa\b/gi, 'CPA'],
  [/\becta\b/gi, 'ECTA'],
  [/\bnqf\b/gi, 'NQF'],
  [/\bsmes\b/gi, 'SMEs'],
  [/\bsme\b/gi, 'SME'],
  [/\barb\b/gi, 'ARB'],
  [/\bgdpr\b/gi, 'GDPR'],
  [/\biso\b/gi, 'ISO'],
  [/\broi\b/gi, 'ROI'],
  [/\bkpis\b/gi, 'KPIs'],
  [/\bkpi\b/gi, 'KPI'],
  [/\blms\b/gi, 'LMS'],
  [/\bsc\b(?=\s+(?:Code|Act|Regulation))/gi, 'SC'],
];

const CONDITION_STANDARD_CONNECTOR_REGEX =
  /\b(using|against|according to|in accordance with|under|within|for|to|through|across|by|while|without|during|that|with|via|from)\b/i;

const DANGLING_OUTCOME_ENDING_REGEX =
  /\b(?:to|for|with|by|in|on|of|and|or|the|a|an|via|using|under|across|through)\b$/i;

export function sanitizeOutcomeStatement(statement: string): string {
  let clean = String(statement || '').replace(/\s+/g, ' ').trim();
  for (const [pattern, replacement] of ACRONYM_CASING_FIXES) {
    clean = clean.replace(pattern, replacement);
  }
  if (clean) {
    clean = clean.charAt(0).toUpperCase() + clean.slice(1);
  }
  return clean;
}

export function cleanOutcomeForGovernance(
  outcome: LearningOutcome,
  domainHint?: string
): LearningOutcome | null {
  const rawStatement = String(outcome.statement || '').trim();
  if (/\b(?:not\s+applicable|n\/a)\b/i.test(rawStatement)) {
    return null;
  }

  if (!rawStatement) {
    return {
      ...outcome,
      statement: '',
      actionVerb: sanitizeOutcomeStatement(outcome.actionVerb || ''),
      workplacePerformance: sanitizeOutcomeStatement(outcome.workplacePerformance || ''),
    };
  }

  let hadPeriod = /\.\s*$/.test(rawStatement);
  let core = sanitizeOutcomeStatement(rawStatement)
    .replace(/[,;:\s]+$/, '')
    .replace(/[.!?]+$/, '')
    .trim();

  // Strip truncated trailing connectors/articles repeatedly (preserve if statement would become empty)
  let guard = 0;
  while (guard < 4 && core.split(/\s+/).length > 2 && DANGLING_OUTCOME_ENDING_REGEX.test(core)) {
    core = core
      .replace(/\s+\b(?:to|for|with|by|in|on|of|and|or|the|a|an|via|using|under|across|through)\b$/i, '')
      .replace(/[,;:\s]+$/, '')
      .trim();
    guard++;
  }

  const cleanWorkplacePerf = sanitizeOutcomeStatement(outcome.workplacePerformance || '');
  const cleanDomain = sanitizeOutcomeStatement(domainHint || '').replace(/[.!?]+$/, '').trim();
  const words = core.split(/\s+/).filter(Boolean);
  const wpWords = cleanWorkplacePerf.split(/\s+/).filter(Boolean);
  const hasCondition =
    CONDITION_STANDARD_CONNECTOR_REGEX.test(core) || wpWords.length >= 5;

  if (words.length < 5 || !hasCondition) {
    if (wpWords.length >= 3 && !core.toLowerCase().includes(cleanWorkplacePerf.toLowerCase())) {
      const wpLower = cleanWorkplacePerf.charAt(0).toLowerCase() + cleanWorkplacePerf.slice(1).replace(/[.!?]+$/, '');
      core = `${core} to deliver ${wpLower}`;
    } else {
      const domainPhrase =
        cleanDomain && cleanDomain.length >= 3 && !core.toLowerCase().includes(cleanDomain.toLowerCase())
          ? `${cleanDomain} workplace quality and compliance standards`
          : 'verified workplace quality and compliance standards';
      core = `${core} against ${domainPhrase}`;
    }
    hadPeriod = true;
  }

  const finalStatement = sanitizeOutcomeStatement(hadPeriod ? `${core}.` : core);
  const leadingVerbMatch = finalStatement.match(/^([A-Za-z-]+)/);
  const nextActionVerb = leadingVerbMatch
    ? sanitizeOutcomeStatement(leadingVerbMatch[1])
    : sanitizeOutcomeStatement(outcome.actionVerb || '');

  return {
    ...outcome,
    statement: finalStatement,
    actionVerb: nextActionVerb,
    workplacePerformance:
      cleanWorkplacePerf ||
      `Produces verifiable workplace evidence aligned to ${cleanDomain || 'operational'} standards.`,
  };
}

export function detectOutcomeGrammarIssues(
  outcome: Pick<LearningOutcome, 'statement' | 'actionVerb' | 'workplacePerformance'>
): string | undefined {
  const statement = String(outcome.statement || '').trim();
  if (!statement) return 'Outcome statement is empty.';

  if (/\b(?:not\s+applicable|n\/a)\b/i.test(statement)) {
    return 'Outcome contains "Not Applicable" / "N/A" placeholder text and must be removed or authored cleanly.';
  }

  if (
    /\b(?:aI|mL|pOPIA|pEPUDA|sAQA|qCTO|sETA|cPA|eCTA|nQF|lLM|lLMS|sME|sMEs|aRB|gDPR|iSO|rOI|kPI|kPIs|lMS)\b/.test(
      statement
    ) ||
    /\b(?:ai|ml|popia|pepuda|saqa|qcto|seta|cpa|ecta|nqf|llm|llms|sme|smes|arb|gdpr|iso|roi|kpi|kpis|lms)\b/.test(
      statement
    )
  ) {
    return 'Contains non-standard acronym casing (e.g. "aI" or "popia" instead of "AI" / "POPIA"). Normalise acronym capitalisation.';
  }

  const words = statement.split(/\s+/).filter(Boolean);
  if (words.length < 5) {
    return `Outcome is too fragmented (${words.length} words). Write a full [Action Verb] + [Measurable Object] + [Workplace Condition/Standard] statement.`;
  }

  if (DANGLING_OUTCOME_ENDING_REGEX.test(statement.replace(/[.!?]+$/, '').trim())) {
    return 'Outcome appears truncated or ends on a dangling preposition/conjunction.';
  }

  const hasConditionOrContext =
    CONDITION_STANDARD_CONNECTOR_REGEX.test(statement) ||
    String(outcome.workplacePerformance || '').trim().split(/\s+/).filter(Boolean).length >= 5;
  if (!hasConditionOrContext) {
    return 'Specify the workplace condition, constraint, or quality standard (e.g., "...against POPIA compliance rules").';
  }

  return undefined;
}

export function detectVagueOutcomeWarning(statement: string): string | undefined {
  const match = statement.match(VAGUE_VERBS_REGEX);
  if (!match) return undefined;
  return `Uses non-measurable verb "${match[0]}". Replace with an observable action verb (e.g., Calculate, Demonstrate, Diagnose, Evaluate, Formulate).`;
}

export function computeClientAlignmentFlags(
  courseOutcomes: LearningOutcome[],
  moduleOutcomes: LearningOutcome[],
  items: AssessmentItem[]
): AlignmentFlag[] {
  const flags: AlignmentFlag[] = [];
  const allOutcomes = [...courseOutcomes, ...moduleOutcomes];
  const outcomeIdSet = new Set(allOutcomes.map(o => o.id));

  for (const out of allOutcomes) {
    const mapped = items.filter(it => Array.isArray(it.outcomeIds) && it.outcomeIds.includes(out.id));
    if (mapped.length === 0) {
      flags.push(
        annotateFlag(
          {
            id: `flag-unassessed-${out.id}`,
            severity: 'critical',
            category: 'unassessed_outcome',
            message: `${out.code} ("${out.statement.slice(0, 65)}...") has no mapped assessment evidence.`,
            targetId: out.id,
          },
          'critical',
          'deterministic'
        )
      );
    } else {
      const expectsPractical = HIGHER_ORDER_BLOOM.has(out.bloomLevel);
      const hasPractical = mapped.some(
        it =>
          it.assessmentDomain === 'practical' ||
          PRACTICAL_ASSESSMENT_TYPES.has(it.type)
      );
      if (expectsPractical && !hasPractical && mapped.every(it => it.assessmentDomain === 'knowledge')) {
        flags.push(
          annotateFlag(
            {
              id: `flag-recall-${out.id}`,
              severity: 'warning',
              category: 'recall_when_practical_expected',
              message: `${out.code} (${out.bloomLevel}) is only tested by knowledge-domain items; include a practical task, scenario, or competency demonstration.`,
              targetId: out.id,
            },
            'warning',
            'ai_item_repair'
          )
        );
      }

      if (expectsPractical && hasPractical) {
        const lacksRubricOrGuide = mapped.every(
          it => (!it.rubric || it.rubric.length === 0) && !it.markingGuide?.trim()
        );
        if (lacksRubricOrGuide) {
          flags.push(
            annotateFlag(
              {
                id: `flag-competence-evidence-${out.id}`,
                severity: 'warning',
                category: 'insufficient_competence_evidence',
                message: `${out.code} expects applied competence, but its mapped assessments lack evaluation rubrics or marking criteria.`,
                targetId: out.id,
              },
              'warning',
              'deterministic'
            )
          );
        }
      }
    }
  }

  // Detect duplicate or near-duplicate questions across Stage 4 items
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      const sim = computeStemSimilarity(a.promptOrQuestion || '', b.promptOrQuestion || '');
      if (sim >= 0.78) {
        flags.push(
          annotateFlag(
            {
              id: `flag-dup-question-${b.id}`,
              severity: 'critical',
              category: 'duplicate_question',
              message: `Assessment "${b.title}" duplicates or closely repeats "${a.title}" (${Math.round(sim * 100)}% overlap).`,
              targetId: b.id,
            },
            'critical',
            'ai_item_repair'
          )
        );
        break;
      }
    }
  }

  for (const item of items) {
    if (!item.outcomeIds || item.outcomeIds.length === 0) {
      flags.push(
        annotateFlag(
          {
            id: `flag-unmapped-${item.id}`,
            severity: 'warning',
            category: 'uncovered_assessment',
            message: `Assessment "${item.title}" is not mapped to any learning outcome.`,
            targetId: item.id,
          },
          'warning',
          'deterministic'
        )
      );
    } else {
      const invalidRefs = (Array.isArray(item.outcomeIds) ? item.outcomeIds : []).filter(
        id => !outcomeIdSet.has(id)
      );
      if (invalidRefs.length > 0) {
        flags.push(
          annotateFlag(
            {
              id: `flag-invalid-ref-${item.id}`,
              severity: 'critical',
              category: 'uncovered_assessment',
              message: `Assessment "${item.title}" links to removed outcome IDs.`,
              targetId: item.id,
            },
            'critical',
            'deterministic'
          )
        );
      }
    }

    if (item.type === 'mcq' || item.type === 'multi_response') {
      const opts = Array.isArray(item.options) ? item.options : [];
      const keys = Array.isArray(item.correctIndices) ? item.correctIndices : [];
      const hasOutOfRangeKey = keys.some(
        idx => !Number.isInteger(idx) || idx < 0 || idx >= opts.length
      );
      const hasPlaceholderOpt = opts.some(o =>
        /^(?:option\s+[a-d]|apply the verified standard operating procedure)$/i.test(String(o || '').trim())
      );

      if (opts.length < 2 || keys.length === 0 || hasOutOfRangeKey) {
        flags.push(
          annotateFlag(
            {
              id: `flag-key-${item.id}`,
              severity: 'critical',
              category: 'ambiguous_item',
              message: `Assessment "${item.title}" has missing options (<2), no answer key, or an out-of-range correct index.`,
              targetId: item.id,
            },
            'critical',
            'ai_item_repair'
          )
        );
      } else {
        const keyMismatch = detectAnswerKeyContradiction(item);
        if (keyMismatch) {
          flags.push(
            annotateFlag(
              {
                id: `flag-key-mismatch-${item.id}`,
                severity: 'critical',
                category: 'answer_key_mismatch',
                message: `Assessment "${item.title}": ${keyMismatch}`,
                targetId: item.id,
              },
              'critical',
              'ai_item_repair'
            )
          );
        }

        const normalizedOpts = opts.map(o => String(o || '').trim().toLowerCase()).filter(Boolean);
        const hasDuplicateOpts =
          normalizedOpts.length !== opts.length ||
          new Set(normalizedOpts).size < normalizedOpts.length;
        const hasGiveawayOpt = opts.some(o =>
          /\b(all of the above|none of the above|all the above|none the above)\b/i.test(String(o || ''))
        );
        if (hasDuplicateOpts || hasPlaceholderOpt) {
          flags.push(
            annotateFlag(
              {
                id: `flag-dup-opts-${item.id}`,
                severity: 'warning',
                category: 'weak_distractors',
                message: `Assessment "${item.title}" contains blank, placeholder, or duplicate answer options.`,
                targetId: item.id,
              },
              'warning',
              'ai_item_repair'
            )
          );
        } else if (opts.length < 4 || hasGiveawayOpt) {
          flags.push(
            annotateFlag(
              {
                id: `flag-weak-distractors-${item.id}`,
                severity: 'warning',
                category: 'weak_distractors',
                message: `Assessment "${item.title}" should use at least 4 plausible options without "all/none of the above" giveaways.`,
                targetId: item.id,
              },
              'warning',
              'ai_item_repair'
            )
          );
        }
      }
    }

    if (!item.modelAnswer?.trim() && !item.markingGuide?.trim()) {
      flags.push(
        annotateFlag(
          {
            id: `flag-evidence-${item.id}`,
            severity: 'warning',
            category: 'missing_evidence',
            message: `Assessment "${item.title}" is missing a model answer or marking guide.`,
            targetId: item.id,
          },
          'warning',
          'ai_item_repair'
        )
      );
    }
  }

  return flags;
}

interface LessonActivityNode {
  id: string;
  title: string;
  moduleId: string;
  source: 'planned' | 'generated';
  explicitOutcomeIds?: string[];
  needsAuthoring?: boolean;
}

function isNotApplicableModuleLabel(title?: string, purpose?: string): boolean {
  const isNa = (val?: string) => {
    const clean = String(val || '').trim().toLowerCase().replace(/[.:\s]+$/, '');
    return clean === 'not applicable' || clean === 'n/a' || clean === 'na' || clean === 'none';
  };
  return isNa(title) || (Boolean(purpose?.trim()) && isNa(purpose));
}

function collectLessonActivityNodes(project: CourseProject): LessonActivityNode[] {
  const nodes: LessonActivityNode[] = [];
  const generatedByPlanId = new Map<
    string,
    { id: string; title: string; outcomeIds?: string[]; needsAuthoring?: boolean }
  >();
  const naPlannedModIds = new Set(
    (project.curriculum?.modules || [])
      .filter(pm => isNotApplicableModuleLabel(pm.title, pm.purpose))
      .map(pm => pm.id)
  );

  for (const gm of project.content?.modules || []) {
    if (naPlannedModIds.has(gm.moduleId) || isNotApplicableModuleLabel(gm.title)) continue;
    for (const gl of gm.lessons || []) {
      const stub = Boolean(gl.needsAuthoring);
      if (gl.lessonPlanId) {
        generatedByPlanId.set(gl.lessonPlanId, {
          id: gl.id,
          title: gl.title,
          outcomeIds: gl.outcomeIds,
          needsAuthoring: stub,
        });
      } else {
        nodes.push({
          id: gl.id,
          title: `${gm.title}: ${gl.title}`,
          moduleId: gm.moduleId,
          source: 'generated',
          explicitOutcomeIds: gl.outcomeIds,
          needsAuthoring: stub,
        });
      }
    }
  }

  for (const pm of project.curriculum?.modules || []) {
    if (isNotApplicableModuleLabel(pm.title, pm.purpose)) continue;
    for (const pl of pm.lessons || []) {
      const gen = generatedByPlanId.get(pl.id);
      if (gen) {
        nodes.push({
          id: gen.id,
          title: `M${pm.order}: ${gen.title}`,
          moduleId: pm.id,
          source: 'generated',
          explicitOutcomeIds: gen.outcomeIds !== undefined ? gen.outcomeIds : pl.outcomeIds,
          needsAuthoring: Boolean(gen.needsAuthoring || pl.needsAuthoring),
        });
      } else {
        nodes.push({
          id: pl.id,
          title: `M${pm.order}: ${pl.title}`,
          moduleId: pm.id,
          source: 'planned',
          explicitOutcomeIds: pl.outcomeIds,
          needsAuthoring: Boolean(pl.needsAuthoring),
        });
      }
    }
  }

  return nodes;
}

export function computeFullAlignmentReport(project: CourseProject): AlignmentReport {
  const courseOutcomes = project.outcomes.courseOutcomes || [];
  const moduleOutcomes = project.outcomes.moduleOutcomes || [];
  const allOutcomes = [...courseOutcomes, ...moduleOutcomes];
  const outcomeIdSet = new Set(allOutcomes.map(o => o.id));
  const items = project.assessments.items || [];

  const assessmentFlags = computeClientAlignmentFlags(courseOutcomes, moduleOutcomes, items);
  const flags: AlignmentFlag[] = [...assessmentFlags];
  const lessonNodes = collectLessonActivityNodes(project);

  // Flag imported coverage notes that claim "MAPPED – imported directly" / synthetic template notes
  for (const cov of project.curriculum?.coverageChecks || []) {
    const covText = `${cov.notes || ''} ${cov.mappedLocation || ''}`;
    if (
      /mapped\s*[–-]\s*imported directly/i.test(covText) ||
      /imported directly from uploaded word template/i.test(covText)
    ) {
      flags.push(
        annotateFlag(
          {
            id: `flag-unverified-import-${cov.id}`,
            severity: 'critical',
            category: 'unverified_import_mapping',
            message: `Coverage mapping for "${cov.originalTopic}" uses unverified template import marker ("${(cov.notes || cov.mappedLocation || '').slice(0, 80)}").`,
            targetId: cov.id,
          },
          'critical',
          'deterministic'
        )
      );
    }
  }

  // Resolve lesson -> outcome links without silent courseOutcome fallback on unmapped lessons
  const lessonMappedOutcomes = new Map<string, string[]>();
  const stubMappedOutcomes = new Map<string, string[]>();
  const explicitSignatures = new Map<string, string[]>();

  for (const node of lessonNodes) {
    const fallbackSameMod = moduleOutcomes
      .filter(mo => mo.moduleId === node.moduleId)
      .map(mo => mo.id);
    const validExplicit =
      node.explicitOutcomeIds !== undefined
        ? Array.from(new Set(node.explicitOutcomeIds.filter(id => outcomeIdSet.has(id))))
        : fallbackSameMod;

    if (node.needsAuthoring) {
      lessonMappedOutcomes.set(node.id, []);
      stubMappedOutcomes.set(node.id, validExplicit);
      continue;
    }

    lessonMappedOutcomes.set(node.id, validExplicit);
    if (node.explicitOutcomeIds !== undefined && validExplicit.length > 0) {
      const sig = [...validExplicit].sort().join('|');
      const list = explicitSignatures.get(sig) || [];
      list.push(node.id);
      explicitSignatures.set(sig, list);
    }
  }

  // Flag boilerplate lesson mappings when >3 lessons carry the exact same explicit outcome set (when >=2 outcomes exist)
  let boilerplateCount = 0;
  if (allOutcomes.length >= 2) {
    for (const [, lessonIds] of explicitSignatures.entries()) {
      if (lessonIds.length > 3) {
        boilerplateCount += 1;
        flags.push(
          annotateFlag(
            {
              id: `flag-boilerplate-mapping-${boilerplateCount}`,
              severity: 'warning',
              category: 'boilerplate_mapping',
              message: `${lessonIds.length} lessons share an identical boilerplate outcome mapping; map each lesson specifically to the outcomes it genuinely teaches.`,
              targetId: lessonIds[0],
            },
            'warning',
            'deterministic'
          )
        );
      }
    }
  }

  const unmappedLessonIds: string[] = [];
  for (const node of lessonNodes) {
    const linked = lessonMappedOutcomes.get(node.id) || [];
    if (node.needsAuthoring) {
      unmappedLessonIds.push(node.id);
      flags.push(
        annotateFlag(
          {
            id: `flag-unauthored-lesson-${node.id}`,
            severity: 'warning',
            category: 'orphan_lesson',
            message: `Lesson/stub "${node.title}" needs authoring and cannot satisfy learning outcome coverage until expanded.`,
            targetId: node.id,
          },
          'warning',
          'ai_item_repair'
        )
      );
    } else if (linked.length === 0) {
      unmappedLessonIds.push(node.id);
      flags.push(
        annotateFlag(
          {
            id: `flag-orphan-lesson-${node.id}`,
            severity: 'warning',
            category: 'orphan_lesson',
            message: `Lesson/activity "${node.title}" is not mapped to support any learning outcome.`,
            targetId: node.id,
          },
          'warning',
          'deterministic'
        )
      );
    }
  }

  const rows: AlignmentMatrixRow[] = [];
  let outcomeScoreTotal = 0;

  for (const out of allOutcomes) {
    let teachingLessons = lessonNodes.filter(
      node =>
        !node.needsAuthoring &&
        (lessonMappedOutcomes.get(node.id) || []).includes(out.id)
    );

    // Course-level outcomes synthesize across the course's authored, explicitly/module-mapped lessons
    if (out.scope === 'course' && teachingLessons.length === 0) {
      teachingLessons = lessonNodes.filter(
        n => !n.needsAuthoring && (lessonMappedOutcomes.get(n.id)?.length || 0) > 0
      );
    }

    const mappedAssessments = items.filter(
      it => Array.isArray(it.outcomeIds) && it.outcomeIds.includes(out.id)
    );

    if (teachingLessons.length === 0) {
      const coveredByPlannedStub = lessonNodes.some(
        node =>
          node.needsAuthoring &&
          ((stubMappedOutcomes.get(node.id) || []).includes(out.id) ||
            (out.scope === 'course' && lessonNodes.length > 0))
      );

      if (coveredByPlannedStub) {
        flags.push(
          annotateFlag(
            {
              id: `flag-stub-untaught-${out.id}`,
              severity: 'warning',
              category: 'untaught_outcome',
              message: `${out.code} ("${out.statement.slice(0, 60)}...") is mapped only to an unexpanded lesson stub; expand the stub in Stage 5 to complete delivery.`,
              targetId: out.id,
            },
            'warning',
            'ai_item_repair'
          )
        );
      } else {
        flags.push(
          annotateFlag(
            {
              id: `flag-untaught-${out.id}`,
              severity: 'critical',
              category: 'untaught_outcome',
              message: `${out.code} ("${out.statement.slice(0, 60)}...") has no authored lesson or learning activity teaching it.`,
              targetId: out.id,
            },
            'critical',
            'deterministic'
          )
        );
      }
    }

    const rowFlags = flags.filter(f => f.targetId === out.id);
    const hasCritical = rowFlags.some(f => f.severity === 'critical');
    const hasWarning = rowFlags.some(f => f.severity === 'warning');

    let points = 0;
    if (teachingLessons.length > 0) points += 40;
    if (mappedAssessments.length > 0) points += 40;
    if (!hasWarning && !hasCritical) points += 20;
    else if (!hasCritical) points += 10;
    outcomeScoreTotal += points;

    rows.push({
      outcomeId: out.id,
      outcomeCode: out.code,
      outcomeStatement: out.statement,
      bloomLevel: out.bloomLevel,
      learningActivities: teachingLessons.map(l => ({
        id: l.id,
        title: l.title,
        source: l.source,
      })),
      assessmentEvidence: mappedAssessments.map(a => ({
        id: a.id,
        title: a.title,
        type: a.type,
        domain: a.assessmentDomain,
      })),
      status: hasCritical ? 'critical' : hasWarning ? 'warning' : 'aligned',
      gapReason:
        rowFlags.length > 0 ? rowFlags.map(f => f.message).join(' ') : undefined,
    });
  }

  // Compute global alignment score with penalties for unmapped assessments, orphan lessons, boilerplate, and import stubs
  const baseOutcomeScore =
    allOutcomes.length > 0 ? outcomeScoreTotal / allOutcomes.length : 0;
  const orphanPenalty = Math.min(15, unmappedLessonIds.length * 4);
  const unmappedAssessmentCount = assessmentFlags.filter(
    f => f.category === 'uncovered_assessment'
  ).length;
  const assessmentPenalty = Math.min(15, unmappedAssessmentCount * 5);
  const boilerplatePenalty = Math.min(10, boilerplateCount * 5);
  const importStubCount = flags.filter(
    f => f.category === 'unverified_import_mapping'
  ).length;
  const importPenalty = Math.min(20, importStubCount * 10);

  const scorePercent =
    allOutcomes.length === 0
      ? 0
      : Math.max(
          0,
          Math.min(
            100,
            Math.round(
              baseOutcomeScore -
                orphanPenalty -
                assessmentPenalty -
                boilerplatePenalty -
                importPenalty
            )
          )
        );

  const criticalCount = flags.filter(f => f.severity === 'critical').length;
  const warningCount = flags.filter(f => f.severity === 'warning').length;
  const untaughtCount = flags.filter(f => f.category === 'untaught_outcome').length;
  const unassessedCount = flags.filter(f => f.category === 'unassessed_outcome').length;

  const explanation =
    allOutcomes.length === 0
      ? 'No learning outcomes have been defined yet in Stage 3.'
      : criticalCount === 0 && warningCount === 0
      ? `All ${allOutcomes.length} learning outcomes have traceable learning activities and valid assessment evidence.`
      : `Alignment score ${scorePercent}% across ${allOutcomes.length} outcomes: ${untaughtCount} untaught outcome(s), ${unassessedCount} unassessed outcome(s), ${unmappedLessonIds.length} unmapped lesson(s), and ${warningCount} pedagogical warning(s).`;

  return {
    scorePercent,
    explanation,
    disclaimer:
      'Constructive alignment indicator for instructional quality review only — does not declare regulatory accreditation or certification.',
    rows,
    flags,
    unmappedLessonIds,
  };
}
