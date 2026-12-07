import { aiRouter } from './aiRouter.js';
import type {
  AIProvider,
  AssessmentItem,
  AssessmentPlan,
  BloomLevel,
  CourseBrief,
  CourseTemplate,
  CurriculumLessonPlan,
  CurriculumModulePlan,
  FieldStatus,
  GeneratedLessonContent,
  GeneratedModuleContent,
  GeneratedScenarioContent,
  LearningContentPlan,
  LearningOutcome,
  LearningOutcomesPlan,
  SourceDocument,
  TemplateImportExpansionStub,
  WorkflowStage,
} from '../../types.js';

export interface ParsedFilledTemplateResult {
  mode: 'structured' | 'ai_assisted';
  matchedTemplateId?: string;
  matchedTemplateName?: string;
  brief: Partial<CourseBrief>;
  templateFieldValues: Record<string, string>;
  sources: SourceDocument[];
  suggestedModules: CurriculumModulePlan[];
  outcomes: Partial<LearningOutcomesPlan>;
  assessments: Partial<AssessmentPlan>;
  content: Partial<LearningContentPlan>;
  expansionQueue?: TemplateImportExpansionStub[];
  populatedCount: number;
  populatedStages: WorkflowStage[];
}

function countTextWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function isNotApplicableModuleField(raw?: string): boolean {
  if (!raw) return false;
  const trimmed = raw.replace(/^\[+|\]+$/g, '').trim();
  if (!trimmed) return false;
  if (/^(?:not\s+applicable|n\/a|none\s+applicable)(?:[\s.:;—–-].*)?$/i.test(trimmed)) {
    return true;
  }
  const items = trimmed
    .split(/[\n,;]+/)
    .map(s => s.trim())
    .filter(Boolean);
  if (
    items.length > 0 &&
    items.every(it => /^(?:not\s+applicable|n\/a|none)(?:[.:;\s].*)?$/i.test(it))
  ) {
    return true;
  }
  return false;
}

function isPlaceholderValue(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (/^\[Enter\b[\s\S]*\]$/i.test(trimmed)) return true;
  if (/^\[INSERT\b/i.test(trimmed)) return true;
  if (/\[INSERT:\s*[^\]]+\]/i.test(trimmed)) return true;
  if (/^\[e\.g\.[\s\S]*\]$/i.test(trimmed)) return true;
  if (/^\{\{[\s\S]*\}\}$/.test(trimmed)) return true;
  if (/^(your entry|type here|insert here|n\/a\s*-\s*placeholder)$/i.test(trimmed)) return true;
  return false;
}

function stripTemplateHintSuffix(val: string): string {
  return val
    .replace(/\s*←\s*e\.g\.[^\n]*$/gim, '')
    .replace(/\s*←\s*e\.g\..*$/i, '')
    .trim();
}

function normalizeAiMode(raw: string): 'none' | 'optional' | 'core' | undefined {
  const lower = raw.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === 'none' || lower.startsWith('none ') || lower.includes('no ai')) return 'none';
  if (
    lower === 'core' ||
    lower.startsWith('core ') ||
    lower.includes('central') ||
    lower.includes('advanced') ||
    lower.includes('ai-integrated')
  ) {
    return 'core';
  }
  if (
    lower === 'optional' ||
    lower.startsWith('optional ') ||
    lower.includes('applied') ||
    lower.includes('awareness')
  ) {
    return 'optional';
  }
  return undefined;
}

function deriveFieldStatusFromText(raw: string): FieldStatus {
  const lower = raw.trim().toLowerCase();
  if (!lower) return 'to_be_confirmed';
  if (/^(?:not applicable|n\/a)\b/i.test(lower)) return 'not_applicable';
  if (/\b(?:to be confirmed|tbc)\b/i.test(lower)) return 'to_be_confirmed';
  if (/\brequires\s+sme\b|\brequires\s+stakeholder\b|\brequires\s+accreditation\b/i.test(lower)) {
    return 'requires_sme_validation';
  }
  return 'confirmed';
}

function isConcreteValue(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || isPlaceholderValue(trimmed)) return false;
  const status = deriveFieldStatusFromText(trimmed);
  return status === 'confirmed';
}

function extractAndParseJSON<T = any>(rawText: string): T {
  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1)) as T;
    }
    throw new Error('AI returned malformed JSON while parsing filled template.');
  }
}

function cleanLine(line: string): string {
  return line.replace(/\t\|(?:\t|$)/g, ' ').replace(/\s+$/g, '').trim();
}

const V9_STRUCTURAL_STOP_PATTERNS: RegExp[] = [
  /^(?:1\.\s+IDENTIFY|2\.\s+SOURCES|3\.\s+COURSE STRUCTURE|4\.\s+MODULE STRUCTURE|5\.\s+LEARNING DESIGN|6\.\s+ETHICS|7\.\s+OUTPUT FORMAT|8\.\s+FINAL OUTPUT|9\.\s+CUSTOMISATION GUIDE)/i,
  /^(?:1\.[1-4]|2\.[1-3]|3\.[1-9]|4\.\d+(?:\.\d+)?|5\.[1-3]|6\.[12]|7\.[1-5]|8\.1|9\.1)\s+[A-Z]/i,
  /^MODULE\s+\d+\s*[:\-–]/i,
  /^(?:HOW TO USE THIS TEMPLATE|FINAL EXECUTION COMMAND|GLOBAL RULE\b|Reference Course \(Already Built\)|Example \(Financial Literacy|Financial Literacy Example:|WORKPLACE LEARNING AND DEVELOPMENT PROCESS FLOW|STEP-BY-STEP USAGE:|END OF MASTER PROMPT)/i,
  /^(?:This level must be consistent|Mandatory:|The AI must (?:generate|not claim)|If requirements are missing|For QCTO-aligned occupational|Do not invent qualification codes)/i,
  // All known v9.0 prompt labels across Sections 1-7
  /^Complete the following statement:/i,
  /^Root causes of the problem:/i,
  /^Process or system failures involved:/i,
  /^Skills or knowledge gaps:/i,
  /^Organisational or environmental constraints:/i,
  /^AI literacy gap\b/i,
  /^Data and digital readiness\b/i,
  /^Ethical or compliance risks introduced by AI/i,
  /^Specify the regulatory or standards framework applicable to this course:/i,
  /^AI tools or platforms used in this domain:/i,
  /^Relevant AI ethics framework:/i,
  /^Industry case studies or use cases:/i,
  /^Purpose of the course:/i,
  /^Workplace relevance:/i,
  /^Expected performance improvement:/i,
  /^AI or technology angle of this course:/i,
  /^What the course covers:/i,
  /^Why it is important in today's AI-enabled workplace:/i,
  /^How it improves job performance:/i,
  /^Scope of learning:/i,
  /^Key competencies developed:/i,
  /^Real workplace application:/i,
  /^AI-specific skills built in this course:/i,
  /^Job roles:/i,
  /^Departments:/i,
  /^Experience level:/i,
  /^AI familiarity assumed:/i,
  /^Required knowledge:/i,
  /^Required experience:/i,
  /^Tool \/ system familiarity:/i,
  /^Digital literacy minimum:/i,
  /^Definition of the problem area:/i,
  /^Workplace context:/i,
  /^Core concepts and terminology:/i,
  /^Causes and contributing factors:/i,
  /^Early warning signs or indicators:/i,
  /^Organisational impact:/i,
  /^What AI is and is not \(demystification\):/i,
  /^How AI is used in this specific domain:/i,
  /^Key AI tools relevant to this course:/i,
  /^Responsible and ethical AI use principles:/i,
  /^Tools and techniques relevant to this role:/i,
  /^Step-by-step workplace procedures:/i,
  /^Role responsibilities \(manager vs employee\):/i,
  /^Communication approaches:/i,
  /^Support mechanisms available:/i,
  /^Implementation strategies:/i,
  /^Workplace rollout methods:/i,
  /^Monitoring and evaluation approach:/i,
  /^Continuous improvement practices:/i,
  /^How learners stay current with AI developments in this domain:/i,
  /^Organisational AI policy or governance framework:/i,
  /^Feedback loop — how AI tool performance is reviewed:/i,
  /^Interactive AI tool demonstrations or simulations:/i,
  /^Prompt engineering exercises \(if applicable\):/i,
  /^AI output evaluation tasks/i,
  /^Human-AI collaboration activities:/i,
  /^Confidentiality requirements relevant to this domain:/i,
  /^Data privacy principles:/i,
  /^Ethical workplace behaviour standards:/i,
  /^Psychological safety considerations:/i,
  /^Responsible decision-making principles:/i,
  /^Accountability in workplace actions:/i,
  /^Bias and fairness/i,
  /^Transparency/i,
  /^Human oversight/i,
  /^Data sovereignty and consent/i,
  /^AI and job displacement/i,
  /^Applicable AI governance framework:/i,
  /^Reading level appropriate for target audience:/i,
  /^Accreditation \/ Standards Body:/i,
  /^Qualification \/ Programme \/ Unit Standard:/i,
  /^NQF Level:/i,
  /^Accreditation \/ Standards Requirements:/i,
  /^Required Learning Structure:/i,
  /^Assessment Requirements:/i,
];

function captureBlockFromText(
  sourceText: string,
  triggerPattern: RegExp,
  options?: {
    stopPatterns?: RegExp[];
    skipPatterns?: RegExp[];
    allowColonLabelInline?: boolean;
  }
): string {
  const lines = sourceText.split('\n');
  const stopPatterns = options?.stopPatterns || [];
  const skipPatterns = options?.skipPatterns || [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = cleanLine(lines[i]);
    if (!triggerPattern.test(rawLine)) continue;

    const collected: string[] = [];

    // Check if value is inline on the same line after the trigger label (e.g., "Root causes: Manual data entry")
    if (options?.allowColonLabelInline !== false) {
      const m = rawLine.match(triggerPattern);
      if (m) {
        const remainder = stripTemplateHintSuffix(rawLine.slice(m[0].length).replace(/^[:\-–\s]+/, '').trim());
        const isHeadingTag =
          /^\((?:NEW(?:\s*[—–-][^)]*)?|if available|if applicable|Minimum[^)]*|Optional|Required)\)$/i.test(
            remainder
          );
        if (
          remainder &&
          !isHeadingTag &&
          !isPlaceholderValue(remainder) &&
          !skipPatterns.some(p => p.test(remainder))
        ) {
          collected.push(remainder);
        }
      }
    }

    let inCalloutBox = false;
    for (let j = i + 1; j < lines.length; j++) {
      const rawNext = lines[j];
      const line = cleanLine(rawNext);

      if (!line) {
        if (inCalloutBox && rawNext.includes('\t|')) {
          inCalloutBox = false;
        }
        continue;
      }

      if (/^(?:Example \(Financial Literacy|Financial Literacy Example:|Reference Course \(Already Built\))/i.test(line)) {
        inCalloutBox = !rawNext.includes('\t|');
        if (collected.length > 0) break;
        continue;
      }
      if (inCalloutBox) {
        if (rawNext.includes('\t|')) {
          inCalloutBox = false;
        }
        continue;
      }

      if (stopPatterns.some(p => p.test(line))) break;
      if (skipPatterns.some(p => p.test(line))) continue;
      if (V9_STRUCTURAL_STOP_PATTERNS.some(p => p.test(line) && !triggerPattern.test(line))) {
        break;
      }

      // Also stop if a multi-column table starts (contains >= 2 tab-pipe cell delimiters)
      if ((rawNext.match(/\t\|/g) || []).length >= 2) break;

      const cleaned = stripTemplateHintSuffix(line);
      if (!cleaned || isPlaceholderValue(cleaned)) continue;
      // Ignore template's static instruction lines if accidentally included
      if (/^←\s*e\.g\./i.test(cleaned)) continue;
      collected.push(cleaned);
    }

    const joined = collected.join('\n').trim();
    if (joined && !isPlaceholderValue(joined)) {
      return joined;
    }
  }
  return '';
}

function sliceSection(text: string, startRegex: RegExp | RegExp[], endRegexes: RegExp[]): string {
  const candidates = Array.isArray(startRegex) ? startRegex : [startRegex];
  let startMatch: RegExpMatchArray | null = null;
  for (const rx of candidates) {
    const m = text.match(rx);
    if (m && m.index !== undefined) {
      startMatch = m;
      break;
    }
  }
  if (!startMatch || startMatch.index === undefined) return '';
  const startIdx = startMatch.index;
  let endIdx = text.length;
  const tail = text.slice(startIdx + startMatch[0].length);
  for (const endRx of endRegexes) {
    const em = tail.match(endRx);
    if (em && em.index !== undefined) {
      endIdx = Math.min(endIdx, startIdx + startMatch[0].length + em.index);
    }
  }
  return text.slice(startIdx, endIdx);
}

/**
 * Extracts table rows from a bounded section slice after a matching header row.
 * Preserves multi-paragraph cell content because row boundaries end with `\t|\t\n` (or `\t|\n`).
 */
function extractStructuredTableRows(
  sectionSlice: string,
  headerRowRegex: RegExp,
  expectedMinCols: number
): string[][] {
  if (!sectionSlice) return [];
  const headerMatch = sectionSlice.match(headerRowRegex);
  if (!headerMatch || headerMatch.index === undefined) return [];

  const afterHeaderIdx = headerMatch.index + headerMatch[0].length;
  const rest = sectionSlice.slice(afterHeaderIdx).replace(/^\s*\n/, '');
  const rawRowChunks = rest.split(/\t\|\t?(?:\n|$)/);
  const rows: string[][] = [];

  for (const chunk of rawRowChunks) {
    const trimmedChunk = chunk.trim();
    if (!trimmedChunk) continue;
    // Stop as soon as we reach non-table prose (zero cell delimiters inside chunk)
    const firstPipeIdx = trimmedChunk.indexOf('\t|');
    if (firstPipeIdx === -1) break;
    const beforeFirstPipe = trimmedChunk.slice(0, firstPipeIdx);
    if (beforeFirstPipe.includes('\n')) {
      const preLines = beforeFirstPipe.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const hasSectionOrProseBreak = preLines
        .slice(0, -1)
        .some(l =>
          /^(?:\d+(?:\.\d+)*\s+[A-Z]|MODULE\s+\d+|END OF MASTER PROMPT|Example \(|Financial Literacy|Reference Course|Mandatory:|Before submitting)/i.test(
            l
          )
        );
      if (hasSectionOrProseBreak) break;
    }

    const cells = chunk
      .split(/\t\|\t?/)
      .map(c => c.trim());

    if (cells.length < expectedMinCols) break;
    rows.push(cells);
  }

  return rows;
}

function inferBloomLevelFromText(text: string): { verb: string; bloom: BloomLevel } {
  const lower = text.toLowerCase();
  const table: Array<{ bloom: BloomLevel; verbs: string[] }> = [
    { bloom: 'Create', verbs: ['design', 'formulate', 'develop', 'architect', 'construct', 'build', 'create'] },
    { bloom: 'Evaluate', verbs: ['evaluate', 'critique', 'audit', 'verify', 'assess', 'validate', 'justify'] },
    { bloom: 'Analyze', verbs: ['analyse', 'analyze', 'diagnose', 'troubleshoot', 'investigate', 'compare', 'differentiate'] },
    { bloom: 'Apply', verbs: ['apply', 'implement', 'configure', 'execute', 'operate', 'use', 'demonstrate', 'calculate'] },
    { bloom: 'Understand', verbs: ['explain', 'summarise', 'summarize', 'describe', 'interpret', 'classify'] },
    { bloom: 'Remember', verbs: ['identify', 'define', 'list', 'recall', 'state'] },
  ];

  for (const entry of table) {
    for (const verb of entry.verbs) {
      if (new RegExp(`\\b${verb}\\b`, 'i').test(lower)) {
        return {
          verb: verb.charAt(0).toUpperCase() + verb.slice(1),
          bloom: entry.bloom,
        };
      }
    }
  }
  return { verb: 'Apply', bloom: 'Apply' };
}

function toObservableOutcomeStatement(rawText: string): { verb: string; bloom: BloomLevel; statement: string } {
  const cleaned = rawText
    .replace(/^[-•*\d.)]+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const normalizedLead = cleaned
    .replace(/^(?:ability to|learners will be able to|be able to)\s+/i, '')
    .replace(/^(?:understand|know about|learn about)\s+/i, 'explain and apply ');
  const { verb, bloom } = inferBloomLevelFromText(normalizedLead);
  const firstWord = normalizedLead.split(/\s+/)[0]?.toLowerCase() || '';
  const startsWithObservable = /^(apply|analyse|analyze|assess|audit|build|calculate|classify|compare|configure|construct|create|critique|define|demonstrate|describe|design|develop|diagnose|differentiate|evaluate|execute|explain|formulate|identify|implement|interpret|investigate|justify|list|operate|troubleshoot|use|validate|verify)$/i.test(
    firstWord
  );
  const statement = startsWithObservable
    ? normalizedLead.charAt(0).toUpperCase() + normalizedLead.slice(1)
    : `${verb} ${normalizedLead.charAt(0).toLowerCase()}${normalizedLead.slice(1)}`;
  return { verb, bloom, statement };
}

function splitListItems(raw: string): string[] {
  if (!raw || isPlaceholderValue(raw)) return [];
  const byLines = raw
    .split(/\n+/)
    .map(l => l.replace(/^[-•*]\s*/, '').replace(/^\d+[.)]\s*/, '').trim())
    .filter(l => l.length > 0 && !isPlaceholderValue(l));

  if (byLines.length > 1) return byLines;
  return raw
    .split(/[;\n]+/)
    .map(s => s.replace(/^[-•*]\s*/, '').trim())
    .filter(s => s.length > 0 && !isPlaceholderValue(s));
}

function parseEstimatedMinutesFromDuration(raw: string | undefined): number | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower.includes('to be confirmed') || lower === 'tbc') return null;
  const hr = lower.match(/(\d+(?:\.\d+)?)\s*(?:hr|hrs|hour|hours)\b/i);
  if (hr) return Math.round(Number(hr[1]) * 60);
  const day = lower.match(/(\d+(?:\.\d+)?)\s*(?:day|days)\b/i);
  if (day) return Math.round(Number(day[1]) * 420);
  const min = lower.match(/(\d+(?:\.\d+)?)\s*(?:min|mins|minute|minutes)\b/i);
  if (min) return Math.round(Number(min[1]));
  return null;
}

function parseScenariosFromBlock(
  rawText: string,
  contextType: 'Workplace' | 'AI Application'
): GeneratedScenarioContent[] {
  if (!rawText || isPlaceholderValue(rawText) || isNotApplicableModuleField(rawText)) return [];
  const lines = rawText.split('\n').map(l => l.trim()).filter(Boolean);
  const entries: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    const startsNew =
      /^(?:Scenario\s*\d+|AI\s+Scenario\s*\d+|\d+[.)]\s+[A-Z]|[-•*]\s*(?:Scenario\s*\d+|Title:))/i.test(
        line
      );
    if (startsNew && current.length > 0) {
      entries.push(current.join('\n'));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) entries.push(current.join('\n'));

  const chunks = entries.length > 0 ? entries : [rawText.trim()];
  return chunks
    .filter(c => !isPlaceholderValue(c) && !isNotApplicableModuleField(c))
    .map((chunk, idx) => {
      const firstLine = chunk.split('\n')[0].replace(/^\d+[.)]\s*/, '').replace(/^[-•*]\s*/, '').trim();
      const withoutScenarioPrefix = firstLine.replace(/^(?:AI\s+)?Scenario\s*\d+\s*[:\-–.]\s*/i, '').trim();
      const titlePart =
        withoutScenarioPrefix.split(/\s[—–-]\s|\s*(?:Situation|Context)\s*:/i)[0]?.trim() ||
        firstLine.split(/\s[—–-]\s/)[0]?.trim() ||
        `${contextType} Scenario ${idx + 1}`;
      const sitMatch = chunk.match(/Situation\s*:\s*([^\n]+(?:\n(?!(?:Challenge|Decision|Debrief|Common\s+mistakes?)\s*:)[^\n]+)*)/i);
      const chalMatch = chunk.match(/Challenge\s*:\s*([^\n]+(?:\n(?!(?:Decision|Debrief|Common\s+mistakes?)\s*:)[^\n]+)*)/i);
      const decMatch = chunk.match(/Decision(?:\s+point)?\s*:\s*([^\n]+(?:\n(?!(?:Debrief|Common\s+mistakes?)\s*:)[^\n]+)*)/i);
      const debMatch = chunk.match(/Debrief\s*:\s*([^\n]+(?:\n(?!Common\s+mistakes?\s*:)[^\n]+)*)/i);
      const mistakesMatch = chunk.match(/Common\s+mistakes?\s*:\s*([\s\S]+)$/i);

      const isTitleOrHeadingOnly =
        !sitMatch &&
        !chalMatch &&
        !decMatch &&
        !debMatch &&
        chunk.split('\n').length === 1 &&
        countTextWords(chunk) < 16;

      const situation = sitMatch
        ? sitMatch[1].trim()
        : isTitleOrHeadingOnly
          ? ''
          : chunk;
      const challenge = chalMatch ? chalMatch[1].trim() : '';
      const decisionPrompt = decMatch ? decMatch[1].trim() : '';
      const modelDebrief = debMatch ? debMatch[1].trim() : '';
      const commonMistakes = mistakesMatch
        ? mistakesMatch[1]
            .split(/[\n;]+/)
            .map(s => s.replace(/^[-•*]\s*/, '').trim())
            .filter(Boolean)
        : [];

      const missingParts: string[] = [];
      if (!situation) missingParts.push('situation');
      if (!decisionPrompt) missingParts.push('decision prompt');
      if (!modelDebrief) missingParts.push('model debrief');
      if (commonMistakes.length === 0) missingParts.push('common mistakes');

      return {
        id: `scen-v9-${contextType === 'AI Application' ? 'ai' : 'wp'}-${idx + 1}`,
        title: titlePart.slice(0, 120),
        contextType,
        situation,
        challenge,
        decisionPrompt,
        commonMistakes,
        modelDebrief,
        keyTakeaway: '',
        ...(missingParts.length > 0
          ? {
              needsAuthoring: true,
              needsAuthoringReason: `Imported scenario stub requires authoring for: ${missingParts.join(', ')}.`,
            }
          : {}),
      };
    });
}

function parseTerminologyPairs(
  rawText: string
): Array<{ term: string; definition: string; needsAuthoring?: boolean }> {
  if (!rawText || isPlaceholderValue(rawText) || isNotApplicableModuleField(rawText)) return [];
  const items = splitListItems(rawText);
  return items.slice(0, 12).map(item => {
    const colonIdx = item.indexOf(':');
    const dashMatch = item.match(/\s+[—–-]\s+/);
    if (colonIdx > 1 && colonIdx < 60) {
      const def = item.slice(colonIdx + 1).trim();
      return {
        term: item.slice(0, colonIdx).trim(),
        definition: def,
        ...(def ? {} : { needsAuthoring: true }),
      };
    }
    if (dashMatch && dashMatch.index !== undefined && dashMatch.index > 1 && dashMatch.index < 60) {
      const def = item.slice(dashMatch.index + dashMatch[0].length).trim();
      return {
        term: item.slice(0, dashMatch.index).trim(),
        definition: def,
        ...(def ? {} : { needsAuthoring: true }),
      };
    }
    return {
      term: item.slice(0, 80),
      definition: '',
      needsAuthoring: true,
    };
  });
}

function parseAssessmentWeightAndPassMark(
  weightingText: string,
  descriptionText: string,
  extraNotesText: string
): { weightPercent: number | null; passMarkPercent: number | null; isUngradedOrFormative: boolean } {
  const combined = `${weightingText}\n${descriptionText}\n${extraNotesText}`;
  const isUngradedOrFormative =
    /\bungraded\b/i.test(weightingText) ||
    (/\bformative\b/i.test(weightingText) && !/\d+\s*%/.test(weightingText));

  let passMarkPercent: number | null = null;
  const passRegexes = [
    /pass\s*(?:mark|requirement|threshold|grade)\s*[:=\-of is]*\s*(\d{1,3})\s*%/i,
    /(\d{1,3})\s*%\s*pass(?:\s*(?:mark|requirement|threshold))?/i,
    /minimum\s+(?:score|mark)\s*(?:of|:)?\s*(\d{1,3})\s*%/i,
  ];
  for (const rx of passRegexes) {
    const m = combined.match(rx);
    if (m) {
      const n = Number(m[1]);
      if (n >= 1 && n <= 100) {
        passMarkPercent = n;
        break;
      }
    }
  }

  let weightPercent: number | null = null;
  const explicitWeightMatch = weightingText.match(
    /(?:weight(?:ing)?|counts)\s*[:=\-of]*\s*(\d{1,3})\s*%/i
  );
  if (explicitWeightMatch) {
    const n = Number(explicitWeightMatch[1]);
    if (n >= 0 && n <= 100) weightPercent = n;
  } else {
    // Strip explicit pass-mark substring before reading standalone percentage
    const withoutPass = weightingText
      .replace(/pass\s*(?:mark|requirement|threshold|grade)\s*[:=\-of is]*\s*\d{1,3}\s*%/gi, '')
      .replace(/\d{1,3}\s*%\s*pass(?:\s*(?:mark|requirement|threshold))?/gi, '');
    const pctMatch = withoutPass.match(/(\d{1,3})\s*%/);
    if (pctMatch) {
      const n = Number(pctMatch[1]);
      if (n >= 0 && n <= 100) weightPercent = n;
    }
  }

  return { weightPercent, passMarkPercent, isUngradedOrFormative };
}

interface ExtractedSection4Module {
  order: number;
  title: string;
  fields: Record<string, string>;
  rawText: string;
}

function parseSection4Modules(section4Text: string): ExtractedSection4Module[] {
  if (!section4Text) return [];
  const lines = section4Text.split('\n');
  const markers: Array<{ order: number; title: string; lineIdx: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const cleaned = cleanLine(lines[i]);
    const m = cleaned.match(/^MODULE\s+(\d+)\s*[:\-–]\s*(.+)$/i);
    if (m) {
      markers.push({
        order: Number(m[1]),
        title: m[2].trim(),
        lineIdx: i,
      });
    }
  }

  const results: ExtractedSection4Module[] = [];
  for (let idx = 0; idx < markers.length; idx++) {
    const startLine = markers[idx].lineIdx;
    const endLine = idx + 1 < markers.length ? markers[idx + 1].lineIdx : lines.length;
    const blockText = lines.slice(startLine, endLine).join('\n');
    const fields: Record<string, string> = {};

    const labelPairs: Array<{ key: string; trigger: RegExp; stops?: RegExp[] }> = [
      // Module 1 (4.1.x)
      { key: 'problemDefinition', trigger: /^Definition of the problem area:/i },
      { key: 'workplaceContext', trigger: /^Workplace context:/i },
      { key: 'coreTerms', trigger: /^Core concepts and terminology:/i },
      { key: 'causesAndFactors', trigger: /^Causes and contributing factors:/i },
      { key: 'warningSigns', trigger: /^Early warning signs or indicators:/i },
      { key: 'organisationalImpact', trigger: /^Organisational impact:/i },
      { key: 'aiDemystification', trigger: /^What AI is and is not \(demystification\):/i },
      { key: 'aiInDomain', trigger: /^How AI is used in this specific domain:/i },
      { key: 'aiToolsOverview', trigger: /^Key AI tools relevant to this course:/i },
      { key: 'responsibleAiPrinciples', trigger: /^Responsible and ethical AI use principles:/i },
      // Module 2 (4.2.x)
      { key: 'toolsAndTechniques', trigger: /^Tools and techniques relevant to this role:/i },
      { key: 'procedureSteps', trigger: /^Step-by-step workplace procedures:/i },
      { key: 'roleResponsibilities', trigger: /^Role responsibilities \(manager vs employee\):/i },
      { key: 'communicationApproach', trigger: /^Communication approaches:/i },
      { key: 'supportMechanisms', trigger: /^Support mechanisms available:/i },
      {
        key: 'workplaceScenarios',
        trigger: /^4\.2\.2 Workplace Scenarios/i,
        stops: [/^4\.2\.3\b/i],
      },
      {
        key: 'aiScenarios',
        trigger: /^4\.2\.3 AI Application Scenarios/i,
      },
      // Module 3 (4.3.x)
      { key: 'implementationStrategy', trigger: /^Implementation strategies:/i },
      { key: 'rolloutMethod', trigger: /^Workplace rollout methods:/i },
      { key: 'monitoringEvaluation', trigger: /^Monitoring and evaluation approach:/i },
      { key: 'improvementCycle', trigger: /^Continuous improvement practices:/i },
      {
        key: 'mandatoryDeliverables',
        trigger: /^4\.3\.2 Mandatory Deliverables/i,
        stops: [/^4\.3\.3\b/i],
      },
      {
        key: 'continuousAiLearning',
        trigger: /^How learners stay current with AI developments in this domain:/i,
      },
      {
        key: 'aiGovernanceFramework',
        trigger: /^Organisational AI policy or governance framework:/i,
      },
      {
        key: 'aiFeedbackLoop',
        trigger: /^Feedback loop — how AI tool performance is reviewed:/i,
      },
    ];

    for (const pair of labelPairs) {
      const val = captureBlockFromText(blockText, pair.trigger, {
        stopPatterns: pair.stops,
        skipPatterns: [
          /^Each scenario must include a situation/i,
          /^Include at least 2 scenarios demonstrating AI tools/i,
          /^Module \d+ must include all of the following:/i,
          /^For AI-integrated courses, Module 1 must also include:/i,
          /^Because AI evolves rapidly, Module 3 must address:/i,
        ],
      });
      if (val) fields[pair.key] = val;
    }

    // For custom Module 4+ (no standard 4.1/4.2/4.3 prompt labels matched), preserve module body text cleanly
    if (Object.keys(fields).length === 0) {
      const genericLines = lines
        .slice(startLine + 1, endLine)
        .map(l => stripTemplateHintSuffix(cleanLine(l)))
        .filter(
          l =>
            l.length > 0 &&
            !isPlaceholderValue(l) &&
            !/^Example \(Financial Literacy|^Financial Literacy Example:/i.test(l)
        );
      if (genericLines.length > 0) {
        fields.customBody = genericLines.join('\n');
      }
    }

    const modTitle = markers[idx].title;
    if (isNotApplicableModuleField(modTitle)) continue;

    const fieldValues = Object.values(fields).filter(Boolean);
    if (fieldValues.length > 0 && fieldValues.every(v => isNotApplicableModuleField(v))) {
      continue;
    }

    results.push({
      order: markers[idx].order,
      title: modTitle,
      fields,
      rawText: blockText,
    });
  }

  return results;
}

function parseMasterV9OfficialDocx(extractedText: string): ParsedFilledTemplateResult | null {
  const isOfficialV9 =
    /MASTER COURSE GENERATION PROMPT/i.test(extractedText) ||
    /END OF MASTER PROMPT TEMPLATE v9\.0/i.test(extractedText) ||
    /3\.1 Course Details/i.test(extractedText);

  if (!isOfficialV9) return null;

  const brief: Partial<CourseBrief> = {};
  const saCompliancePatch: Record<string, any> = {};
  const templateFieldValues: Record<string, string> = {};
  const fieldStatuses: Record<string, FieldStatus> = {};
  const fieldStatusNotes: Record<string, string> = {};

  // Slice major sections for accurate bounded extraction across the full document (with subsection fallbacks for partial v9.0 uploads)
  const sec1Text = sliceSection(
    extractedText,
    [/1\.\s+IDENTIFY PROBLEM/i, /1\.1\s+Required Problem Statement/i],
    [/2\.\s+SOURCES OF INFORMATION/i, /2\.1\s+Reference Links/i, /3\.\s+COURSE STRUCTURE/i, /3\.1\s+Course Details/i]
  );
  const sec2Text = sliceSection(
    extractedText,
    [/2\.\s+SOURCES OF INFORMATION/i, /2\.1\s+Reference Links/i, /2\.2\s+Industry/i],
    [/3\.\s+COURSE STRUCTURE/i, /3\.1\s+Course Details/i]
  );
  const sec3Text = sliceSection(
    extractedText,
    [/3\.\s+COURSE STRUCTURE/i, /3\.1\s+Course Details/i, /3\.2\s+Course Overview/i],
    [/4\.\s+MODULE STRUCTURE/i, /4\.1\s+Core Module/i, /5\.\s+LEARNING DESIGN/i, /5\.3\s+Assessment Design/i, /7\.\s+OUTPUT FORMAT/i, /7\.5\s+Accreditation/i]
  );
  const sec4Text = sliceSection(
    extractedText,
    [/4\.\s+MODULE STRUCTURE/i, /4\.1\s+Core Module/i],
    [/5\.\s+LEARNING DESIGN/i, /5\.1\s+/i, /5\.2\s+/i, /5\.3\s+Assessment Design/i]
  );
  const sec5Text = sliceSection(
    extractedText,
    [/5\.\s+LEARNING DESIGN REQUIREMENTS/i, /5\.1\s+Instructional/i, /5\.2\s+AI-Enhanced/i, /5\.3\s+Assessment Design/i],
    [/6\.\s+ETHICS,\s*COMPLIANCE/i, /6\.1\s+/i, /7\.\s+OUTPUT FORMAT/i, /7\.4\s+/i, /7\.5\s+Accreditation/i]
  );
  const sec6Text = sliceSection(
    extractedText,
    [/6\.\s+ETHICS,\s*COMPLIANCE/i, /6\.1\s+Core Ethics/i, /6\.2\s+AI Ethics/i],
    [/7\.\s+OUTPUT FORMAT RULES/i, /7\.4\s+/i, /7\.5\s+Accreditation/i]
  );
  const sec7Text = sliceSection(
    extractedText,
    [/7\.\s+OUTPUT FORMAT RULES/i, /7\.4\s+Accessibility/i, /7\.5\s+Accreditation/i],
    [/8\.\s+FINAL OUTPUT REQUIREMENT/i, /8\.1\s+Quality Assurance/i, /9\.\s+CUSTOMISATION/i, /END OF MASTER PROMPT/i]
  );
  const sec8Text = sliceSection(
    extractedText,
    [/8\.\s+FINAL OUTPUT REQUIREMENT/i, /8\.1\s+Quality Assurance/i],
    [/9\.\s+CUSTOMISATION GUIDE/i, /9\.1\s+Courses Built/i, /END OF MASTER PROMPT/i]
  );
  const sec9Text = sliceSection(
    extractedText,
    [/9\.\s+CUSTOMISATION GUIDE/i, /9\.1\s+Courses Built/i],
    [/END OF MASTER PROMPT/i]
  );

  // ---------------------------------------------------------------------------
  // STAGE 1: 3.1 Course Details table + Sections 1, 2, 3, 6, 7, 8, 9
  // ---------------------------------------------------------------------------
  const detailsRows = extractStructuredTableRows(
    sec3Text || extractedText,
    /^Field\t\|\tYour Input\t\|\t?\r?\n/im,
    2
  );
  for (const row of detailsRows) {
    const cellLabel = (row[0] || '').trim().toLowerCase();
    const cellVal = stripTemplateHintSuffix((row[1] || '').trim());
    if (!cellLabel || isPlaceholderValue(cellVal)) continue;

    if (cellLabel === 'course name') brief.title = cellVal;
    else if (cellLabel === 'course code / id') brief.code = cellVal;
    else if (cellLabel === 'industry / domain') brief.industryDomain = cellVal;
    else if (cellLabel === 'target role group') {
      brief.targetJobRoles = cellVal;
      if (!brief.targetAudience) brief.targetAudience = cellVal;
    } else if (cellLabel === 'ai integration level') {
      const mode = normalizeAiMode(cellVal);
      if (mode) brief.aiIntegrationMode = mode;
      brief.aiIntegrationRequirements = cellVal;
    } else if (cellLabel.startsWith('accreditation / qualification')) {
      templateFieldValues.accreditationAlignmentNotes = cellVal;
    } else if (cellLabel === 'language(s)' || cellLabel === 'language') {
      brief.language = cellVal;
    } else if (cellLabel === 'estimated duration') {
      brief.estimatedDuration = cellVal;
    }
  }

  // Fallback for 3.1 if header row wasn't preserved identically
  if (!brief.title) {
    const cmdTitle = captureBlockFromText(
      extractedText,
      /^Generate a complete, structured, industry-ready training programme for:/i,
      { stopPatterns: [/^Ensure the course aligns/i] }
    );
    if (cmdTitle) brief.title = cmdTitle;
  }

  // Section 1 fields
  const probStmt = captureBlockFromText(sec1Text || extractedText, /^Complete the following statement:/i);
  if (probStmt) {
    templateFieldValues.problemStatement = probStmt;
    brief.workplaceProblem = probStmt;
  }

  const assignIfFound = (
    slice: string,
    trigger: RegExp,
    assign: (val: string) => void,
    opts?: { stopPatterns?: RegExp[]; skipPatterns?: RegExp[] }
  ) => {
    const val = captureBlockFromText(slice || extractedText, trigger, opts);
    if (val) assign(val);
  };

  // Section 1.2 & 1.3
  assignIfFound(sec1Text, /^Root causes of the problem:/i, v => {
    templateFieldValues.rootCauses = v;
  });
  assignIfFound(sec1Text, /^Process or system failures involved:/i, v => {
    templateFieldValues.processFailures = v;
  });
  assignIfFound(sec1Text, /^Skills or knowledge gaps:/i, v => {
    templateFieldValues.skillKnowledgeGaps = v;
  });
  assignIfFound(sec1Text, /^Organisational or environmental constraints:/i, v => {
    templateFieldValues.organisationalConstraints = v;
  });
  assignIfFound(sec1Text, /^AI literacy gap\b/i, v => {
    templateFieldValues.aiLiteracyGap = v;
  });
  assignIfFound(sec1Text, /^Data and digital readiness\b/i, v => {
    templateFieldValues.digitalReadinessLevel = v;
  });
  assignIfFound(sec1Text, /^Ethical or compliance risks introduced by AI/i, v => {
    templateFieldValues.aiEthicsComplianceRisk = v;
  });

  // Section 2 (Sources)
  assignIfFound(sec2Text, /^2\.1 Reference Links/i, v => {
    templateFieldValues.referenceLinks = v;
  });
  assignIfFound(sec2Text, /^Specify the regulatory or standards framework applicable to this course:/i, v => {
    templateFieldValues.evidenceStandard = v;
    const status = deriveFieldStatusFromText(v);
    fieldStatuses.industryLegislation = status;
    if (status === 'confirmed') {
      saCompliancePatch.industryLegislation = v;
      saCompliancePatch.enabled = true;
    } else {
      fieldStatusNotes.industryLegislation = v;
    }
  });
  assignIfFound(sec2Text, /^AI tools or platforms used in this domain:/i, v => {
    templateFieldValues.aiToolsPlatforms = v;
    const status = deriveFieldStatusFromText(v);
    fieldStatuses.approvedAiTools = status;
    if (status !== 'confirmed') fieldStatusNotes.approvedAiTools = v;
  });
  assignIfFound(sec2Text, /^Relevant AI ethics framework:/i, v => {
    templateFieldValues.aiEthicsFramework = v;
    const status = deriveFieldStatusFromText(v);
    fieldStatuses.aiEthicsFramework = status;
    if (status !== 'confirmed') fieldStatusNotes.aiEthicsFramework = v;
  });
  assignIfFound(sec2Text, /^Industry case studies or use cases:/i, v => {
    templateFieldValues.industryCaseStudies = v;
  });

  // Section 3.2 Course Overview
  assignIfFound(sec3Text, /^Purpose of the course:/i, v => {
    brief.purpose = v;
  });
  assignIfFound(sec3Text, /^Workplace relevance:/i, v => {
    brief.workplaceProblem =
      brief.workplaceProblem && brief.workplaceProblem !== v
        ? `${v}\n\nProblem Statement (1.1): ${brief.workplaceProblem}`
        : v;
  });
  assignIfFound(sec3Text, /^Expected performance improvement:/i, v => {
    brief.learningRequirements = v;
  });
  assignIfFound(sec3Text, /^AI or technology angle of this course:/i, v => {
    templateFieldValues.aiTechAngle = v;
  });

  // Section 3.3 About the Course (previously missed 2 of 3 fields)
  assignIfFound(sec3Text, /^What the course covers:/i, v => {
    brief.subjectTopicsInput = v;
  });
  assignIfFound(sec3Text, /^Why it is important in today's AI-enabled workplace:/i, v => {
    templateFieldValues.aiEraRelevance = v;
  });
  assignIfFound(sec3Text, /^How it improves job performance:/i, v => {
    templateFieldValues.jobPerformanceImpact = v;
    if (brief.learningRequirements && !brief.learningRequirements.includes(v)) {
      brief.learningRequirements = `${brief.learningRequirements}\n\nJob Performance Impact: ${v}`;
    } else if (!brief.learningRequirements) {
      brief.learningRequirements = v;
    }
  });

  // Section 3.4 Benefits of the Course 3-column table (previously missed)
  const benefitRows = extractStructuredTableRows(
    sec3Text,
    /^Organisational Benefits\t\|\tEmployee Benefits\t\|\tRisk Reduction\t\|\t?\r?\n/im,
    3
  );
  const benefitSummaries: string[] = [];
  for (const bRow of benefitRows) {
    const org = isPlaceholderValue(bRow[0] || '') ? '' : bRow[0].trim();
    const emp = isPlaceholderValue(bRow[1] || '') ? '' : bRow[1].trim();
    const risk = isPlaceholderValue(bRow[2] || '') ? '' : bRow[2].trim();
    const parts = [
      org ? `Organisational: ${org}` : '',
      emp ? `Employee: ${emp}` : '',
      risk ? `Risk Reduction: ${risk}` : '',
    ].filter(Boolean);
    if (parts.length > 0) benefitSummaries.push(parts.join(' | '));
  }
  if (benefitSummaries.length > 0) {
    templateFieldValues.benefitsSummary = benefitSummaries.join('\n');
  }

  // Section 3.5 Course Description (previously missed)
  assignIfFound(sec3Text, /^Scope of learning:/i, v => {
    templateFieldValues.courseScopeDescription = v;
    if (!brief.subjectTopicsInput) brief.subjectTopicsInput = v;
  });
  assignIfFound(sec3Text, /^Key competencies developed:/i, v => {
    templateFieldValues.keyCompetenciesDeveloped = v;
  });
  assignIfFound(sec3Text, /^Real workplace application:/i, v => {
    templateFieldValues.realWorkplaceApplication = v;
  });
  assignIfFound(sec3Text, /^AI-specific skills built in this course:/i, v => {
    templateFieldValues.aiSpecificSkillsBuilt = v;
  });

  // Section 3.6 Target Audience (fix missing aiFamiliarityLevel)
  assignIfFound(sec3Text, /^Job roles:/i, v => {
    brief.targetJobRoles = v;
    if (!brief.targetAudience) brief.targetAudience = v;
  });
  assignIfFound(sec3Text, /^Departments:/i, v => {
    templateFieldValues.targetDepartments = v;
  });
  assignIfFound(sec3Text, /^Experience level:/i, v => {
    brief.experienceLevel = v;
  });
  assignIfFound(
    sec3Text,
    /^AI familiarity assumed:/i,
    v => {
      templateFieldValues.aiFamiliarityLevel = v;
      if (!brief.aiIntegrationRequirements) {
        brief.aiIntegrationRequirements = v;
      } else if (!brief.aiIntegrationRequirements.includes(v)) {
        brief.aiIntegrationRequirements = `${brief.aiIntegrationRequirements} | Familiarity: ${v}`;
      }
      if (!brief.aiIntegrationMode) {
        const mode = normalizeAiMode(v);
        if (mode) brief.aiIntegrationMode = mode;
      }
    },
    {
      skipPatterns: [
        /^Select the AI familiarity level/i,
        /^NONE[\s:—–-]+No assumed prior/i,
        /^BASIC[\s:—–-]+General awareness/i,
        /^INTERMEDIATE[\s:—–-]+Regular workplace use/i,
        /^ADVANCED[\s:—–-]+Substantial professional/i,
        /^This level must be consistent/i,
      ],
    }
  );

  // Section 3.7 Prerequisites (previously missed 3 of 4 fields)
  const prereqParts: string[] = [];
  assignIfFound(sec3Text, /^Required knowledge:/i, v => {
    templateFieldValues.prerequisiteKnowledge = v;
    prereqParts.push(`Required knowledge: ${v}`);
  });
  assignIfFound(sec3Text, /^Required experience:/i, v => {
    templateFieldValues.prerequisiteExperience = v;
    prereqParts.push(`Required experience: ${v}`);
  });
  assignIfFound(sec3Text, /^Tool \/ system familiarity:/i, v => {
    templateFieldValues.prerequisiteToolsSystems = v;
    prereqParts.push(`Tool / system familiarity: ${v}`);
  });
  assignIfFound(sec3Text, /^Digital literacy minimum:/i, v => {
    templateFieldValues.digitalLiteracyMinimum = v;
    prereqParts.push(`Digital literacy minimum: ${v}`);
  });
  if (prereqParts.length > 0) {
    brief.prerequisites = prereqParts.join('\n');
  }

  // Section 3.8 Pre-Course Diagnostic Questions (previously missed)
  assignIfFound(
    sec3Text,
    /^3\.8 Pre-Course Diagnostic Questions/i,
    v => {
      templateFieldValues.preCourseDiagnosticQuestions = v;
    },
    {
      skipPatterns: [/^Provide 5–10 questions to assess current knowledge/i],
      stopPatterns: [/^3\.9\b/i],
    }
  );

  // Section 3.9 Module Overview Table (skipping any module marked Not Applicable / N/A)
  const modRows = extractStructuredTableRows(
    sec3Text,
    /^#\t\|\tModule Title\t\|\tPurpose\t\|\tKey Skills\t\|\t?\r?\n/im,
    4
  );
  const overviewModules: CurriculumModulePlan[] = [];
  const skippedModuleOrders = new Set<number>();
  for (const mRow of modRows) {
    const rowNumMatch = (mRow[0] || '').match(/(\d+)/);
    if (!rowNumMatch) continue;
    const order = Number(rowNumMatch[1]);
    if (order < 1 || order > 24) continue;
    const modTitle = (mRow[1] || '').trim();
    const modPurpose = (mRow[2] || '').trim();
    const modSkills = (mRow[3] || '').trim();
    if (isPlaceholderValue(modTitle)) continue;
    if (
      isNotApplicableModuleField(modTitle) ||
      isNotApplicableModuleField(modPurpose) ||
      isNotApplicableModuleField(modSkills)
    ) {
      skippedModuleOrders.add(order);
      continue;
    }

    const topicList = isPlaceholderValue(modSkills) ? [] : splitListItems(modSkills);
    overviewModules.push({
      id: `mod-v9-${order}`,
      order,
      title: modTitle,
      qctoModuleType: 'Standard Module',
      purpose: isPlaceholderValue(modPurpose) ? '' : modPurpose,
      objectives: [],
      competencies: topicList,
      topics: topicList.map((t, idx) => ({
        id: `top-v9-${order}-${idx + 1}`,
        title: t,
        subtopics: [],
      })),
      lessons: [],
    });
  }

  // Section 4 Module Structure (skipping any N/A modules)
  const rawSection4Modules = parseSection4Modules(sec4Text);
  // Also record N/A Section 4 headings explicitly so partial N/A modules never sneak back in
  if (sec4Text) {
    for (const rawLine of sec4Text.split('\n')) {
      const m = cleanLine(rawLine).match(/^MODULE\s+(\d+)\s*[:\-–]\s*(.+)$/i);
      if (m && isNotApplicableModuleField(m[2])) {
        skippedModuleOrders.add(Number(m[1]));
      }
    }
  }
  const section4Modules = rawSection4Modules.filter(s4 => !skippedModuleOrders.has(s4.order));
  const sec4ByOrder = new Map<number, ExtractedSection4Module>();
  for (const s4 of section4Modules) {
    sec4ByOrder.set(s4.order, s4);
  }

  // Merge Section 3.9 + Section 4 into unified Stage 2 Curriculum Modules
  const allOrders = Array.from(
    new Set([...overviewModules.map(m => m.order), ...section4Modules.map(m => m.order)])
  )
    .filter(order => !skippedModuleOrders.has(order))
    .sort((a, b) => a - b);

  const pedagogicalParts: string[] = [];
  const scenarioNotesParts: string[] = [];

  const suggestedModules: CurriculumModulePlan[] = allOrders
    .map(order => {
      const ov = overviewModules.find(m => m.order === order);
      const s4 = sec4ByOrder.get(order);
      const title = ov?.title || s4?.title || `Module ${order}`;
      const f = s4?.fields || {};

      if (isNotApplicableModuleField(title) || isNotApplicableModuleField(ov?.purpose)) {
        return null;
      }

      // Build enriched topics & competencies (filtering N/A items)
      const topicTitles = new Set<string>(
        (ov?.competencies || []).filter(c => !isNotApplicableModuleField(c))
      );
      if (f.coreTerms && !isNotApplicableModuleField(f.coreTerms)) {
        for (const pair of parseTerminologyPairs(f.coreTerms).slice(0, 4)) {
          if (!isNotApplicableModuleField(pair.term)) topicTitles.add(pair.term);
        }
      }
      if (f.aiInDomain && !isNotApplicableModuleField(f.aiInDomain)) {
        topicTitles.add('AI Applications & Limitations in Domain');
      }
      if (f.toolsAndTechniques && !isNotApplicableModuleField(f.toolsAndTechniques)) {
        topicTitles.add('Workplace Tools, Techniques & Procedures');
      }
      if (f.implementationStrategy && !isNotApplicableModuleField(f.implementationStrategy)) {
        topicTitles.add('Workplace Implementation & Rollout');
      }
      if (f.aiGovernanceFramework && !isNotApplicableModuleField(f.aiGovernanceFramework)) {
        topicTitles.add('AI Governance & Continuous Learning');
      }

      const competencies = Array.from(topicTitles).filter(Boolean);
      const topics = competencies.map((t, idx) => ({
        id: `top-v9-${order}-${idx + 1}`,
        title: t,
        subtopics: [],
      }));

      // Derive specific module objectives from authored Section 3.9 + Section 4 content
      const objectives: string[] = [];
      if (ov?.purpose && !ov.purpose.startsWith(`Module ${order}:`)) {
        objectives.push(ov.purpose);
      }
      if (f.problemDefinition && !isNotApplicableModuleField(f.problemDefinition)) {
        objectives.push(`Define and contextualise ${title}: ${f.problemDefinition.slice(0, 140)}`);
      }
      if (f.procedureSteps && !isNotApplicableModuleField(f.procedureSteps)) {
        objectives.push(`Execute standard workplace procedures: ${f.procedureSteps.split('\n')[0].slice(0, 140)}`);
      }
      if (f.mandatoryDeliverables && !isNotApplicableModuleField(f.mandatoryDeliverables)) {
        objectives.push(`Produce deliverables: ${f.mandatoryDeliverables.split('\n')[0].slice(0, 140)}`);
      }
      if (objectives.length === 0 && competencies.length > 0) {
        objectives.push(...competencies.slice(0, 3).map(c => `Apply ${c} in authentic workplace scenarios.`));
      }

      const buildSpecContext = (parts: Array<[string, string | undefined]>) =>
        parts
          .filter(([, val]) => Boolean(val && !isNotApplicableModuleField(val)))
          .map(([label, val]) => `${label}: ${val}`)
          .join('\n\n');

      // Build planned lessons reflecting authored Section 4 subsections + Section 3.9 topics
      const lessons: CurriculumLessonPlan[] = [];
      if (f.problemDefinition || f.workplaceContext || f.coreTerms || f.causesAndFactors) {
        lessons.push({
          id: `les-v9-${order}-1`,
          title: `${title}: Core Concepts & Workplace Context`,
          durationMinutes: 45,
          purpose:
            f.problemDefinition || ov?.purpose || `Establish core domain foundations for ${title}.`,
          keyTerms: parseTerminologyPairs(f.coreTerms || '').map(p => p.term),
          sourceSpecContext: buildSpecContext([
            ['Problem Definition', f.problemDefinition],
            ['Workplace Context', f.workplaceContext],
            ['Core Concepts & Terminology', f.coreTerms],
            ['Causes & Contributing Factors', f.causesAndFactors],
            ['Early Warning Signs', f.warningSigns],
            ['Organisational Impact', f.organisationalImpact],
          ]),
          needsAuthoring: true,
          needsAuthoringReason: 'Lesson plan seeded from Section 4 template specification inputs.',
        });
      }
      if (f.aiDemystification || f.aiInDomain || f.aiToolsOverview || f.responsibleAiPrinciples) {
        lessons.push({
          id: `les-v9-${order}-${lessons.length + 1}`,
          title: `${title}: AI Literacy, Tools & Responsible Use`,
          durationMinutes: 45,
          purpose: f.aiInDomain || f.aiDemystification || 'Build domain-specific AI literacy and ethical awareness.',
          keyTerms: splitListItems(f.aiToolsOverview || '').slice(0, 6),
          sourceSpecContext: buildSpecContext([
            ['What AI Is and Is Not', f.aiDemystification],
            ['How AI Is Used in This Domain', f.aiInDomain],
            ['Relevant AI Tools', f.aiToolsOverview],
            ['Responsible & Ethical AI Principles', f.responsibleAiPrinciples],
          ]),
          needsAuthoring: true,
          needsAuthoringReason: 'Lesson plan seeded from Section 4 AI literacy specification inputs.',
        });
      }
      if (f.toolsAndTechniques || f.procedureSteps || f.roleResponsibilities) {
        lessons.push({
          id: `les-v9-${order}-${lessons.length + 1}`,
          title: `${title}: Tools, Techniques & Step-by-Step Procedures`,
          durationMinutes: 60,
          purpose: f.toolsAndTechniques || f.procedureSteps || 'Translate concepts into repeatable workplace procedures.',
          keyTerms: splitListItems(f.toolsAndTechniques || '').slice(0, 6),
          sourceSpecContext: buildSpecContext([
            ['Tools & Techniques', f.toolsAndTechniques],
            ['Step-by-Step Workplace Procedures', f.procedureSteps],
            ['Role Responsibilities (Manager vs Employee)', f.roleResponsibilities],
            ['Communication Approaches', f.communicationApproach],
            ['Support Mechanisms', f.supportMechanisms],
          ]),
          needsAuthoring: true,
          needsAuthoringReason: 'Lesson plan seeded from Section 4 tools/procedures specification inputs.',
        });
      }
      if (f.workplaceScenarios || f.aiScenarios) {
        lessons.push({
          id: `les-v9-${order}-${lessons.length + 1}`,
          title: `${title}: Applied Workplace & AI Decision Scenarios`,
          durationMinutes: 60,
          purpose: 'Analyse realistic operational challenges and verify AI outputs before workplace action.',
          keyTerms: [],
          sourceSpecContext: buildSpecContext([
            ['Workplace Scenarios Input', f.workplaceScenarios],
            ['AI Application Scenarios Input', f.aiScenarios],
          ]),
          needsAuthoring: true,
          needsAuthoringReason: 'Scenario analysis lesson requires full teaching prose and debrief authoring.',
        });
      }
      if (f.implementationStrategy || f.rolloutMethod || f.mandatoryDeliverables) {
        lessons.push({
          id: `les-v9-${order}-${lessons.length + 1}`,
          title: `${title}: Workplace Rollout, Deliverables & M&E`,
          durationMinutes: 50,
          purpose: f.implementationStrategy || f.mandatoryDeliverables || 'Operationalise workflows and audit deliverables.',
          keyTerms: [],
          sourceSpecContext: buildSpecContext([
            ['Implementation Strategies', f.implementationStrategy],
            ['Workplace Rollout Methods', f.rolloutMethod],
            ['Monitoring & Evaluation', f.monitoringEvaluation],
            ['Continuous Improvement Practices', f.improvementCycle],
            ['Mandatory Deliverables', f.mandatoryDeliverables],
          ]),
          needsAuthoring: true,
          needsAuthoringReason: 'Rollout lesson seeded from Section 4 implementation inputs.',
        });
      }
      if (f.continuousAiLearning || f.aiGovernanceFramework || f.aiFeedbackLoop) {
        lessons.push({
          id: `les-v9-${order}-${lessons.length + 1}`,
          title: `${title}: AI Governance & Continuous Monitoring`,
          durationMinutes: 40,
          purpose: f.aiGovernanceFramework || f.continuousAiLearning || 'Maintain human oversight and performance review loops.',
          keyTerms: [],
          sourceSpecContext: buildSpecContext([
            ['Continuous AI Learning', f.continuousAiLearning],
            ['Organisational AI Governance Framework', f.aiGovernanceFramework],
            ['AI Performance Feedback Loop', f.aiFeedbackLoop],
            ['Responsible AI Controls (Section 6.2)', templateFieldValues.aiResponsibleUseNotes],
          ]),
          needsAuthoring: true,
          needsAuthoringReason: 'Governance lesson seeded from Section 4/6 inputs.',
        });
      }
      if (f.customBody) {
        lessons.push({
          id: `les-v9-${order}-${lessons.length + 1}`,
          title: `${title}: Specialist Application`,
          durationMinutes: 60,
          purpose: f.customBody.split('\n')[0].slice(0, 180),
          keyTerms: [],
          sourceSpecContext: f.customBody,
          needsAuthoring: countTextWords(f.customBody) < 350,
          ...(countTextWords(f.customBody) < 350
            ? { needsAuthoringReason: 'Custom module text is under 350 words and requires full lesson expansion.' }
            : {}),
        });
      }

      if (lessons.length === 0) {
        if (competencies.length > 0) {
          competencies.forEach((comp, cIdx) => {
            lessons.push({
              id: `les-v9-${order}-${cIdx + 1}`,
              title: comp,
              durationMinutes: 45,
              purpose: `Develop practical capability in ${comp}.`,
              keyTerms: [comp],
              sourceSpecContext: `Module competency: ${comp}`,
              needsAuthoring: true,
              needsAuthoringReason: 'Lesson plan generated from competency heading only.',
            });
          });
        } else {
          lessons.push({
            id: `les-v9-${order}-1`,
            title: `${title} — Core Concepts & Application`,
            durationMinutes: 60,
            purpose: ov?.purpose || '',
            keyTerms: [],
            sourceSpecContext: ov?.purpose || title,
            needsAuthoring: true,
            needsAuthoringReason: 'Lesson plan stub requires full authoring.',
          });
        }
      }

      // Summarize into Stage 1 templateFieldValues
      const modPedSummary = [
        f.toolsAndTechniques ? `Tools/Techniques: ${f.toolsAndTechniques}` : '',
        f.procedureSteps ? `Procedures: ${f.procedureSteps}` : '',
        f.implementationStrategy ? `Implementation: ${f.implementationStrategy}` : '',
        f.mandatoryDeliverables ? `Deliverables: ${f.mandatoryDeliverables}` : '',
        f.customBody ? `${title}: ${f.customBody}` : '',
      ]
        .filter(Boolean)
        .join(' | ');
      if (modPedSummary) pedagogicalParts.push(`Module ${order} (${title}): ${modPedSummary}`);

      if (f.workplaceScenarios) {
        scenarioNotesParts.push(`Module ${order} Workplace Scenarios:\n${f.workplaceScenarios}`);
      }
      if (f.aiScenarios) {
        scenarioNotesParts.push(`Module ${order} AI Scenarios:\n${f.aiScenarios}`);
      }

      return {
        id: ov?.id || `mod-v9-${order}`,
        order,
        title,
        qctoModuleType: 'Standard Module' as const,
        purpose: ov?.purpose || f.problemDefinition || '',
        objectives,
        competencies,
        topics,
        lessons,
      };
    })
    .filter((m): m is NonNullable<typeof m> => m !== null)
    .map((mod, idx) => ({
      ...mod,
      order: idx + 1,
    }));

  if (pedagogicalParts.length > 0) {
    templateFieldValues.pedagogicalApproach = pedagogicalParts.join('\n\n');
  }
  if (scenarioNotesParts.length > 0) {
    templateFieldValues.workplaceScenariosNotes = scenarioNotesParts.join('\n\n');
  }

  // ---------------------------------------------------------------------------
  // Section 5: Learning Design & Assessments (5.2 & 5.3)
  // ---------------------------------------------------------------------------
  const aiActivitiesParts: string[] = [];
  assignIfFound(sec5Text, /^Interactive AI tool demonstrations or simulations:/i, v => {
    aiActivitiesParts.push(`Demonstrations/Simulations: ${v}`);
  });
  assignIfFound(sec5Text, /^Prompt engineering exercises \(if applicable\):/i, v => {
    aiActivitiesParts.push(`Prompt Engineering: ${v}`);
  });
  assignIfFound(sec5Text, /^AI output evaluation tasks[^:]*:/i, v => {
    aiActivitiesParts.push(`AI Output Evaluation: ${v}`);
  });
  assignIfFound(sec5Text, /^Human-AI collaboration activities:/i, v => {
    aiActivitiesParts.push(`Human-AI Collaboration: ${v}`);
  });
  if (aiActivitiesParts.length > 0) {
    templateFieldValues.aiEnhancedActivities = aiActivitiesParts.join('\n');
  }

  const assessmentRows = extractStructuredTableRows(
    sec5Text || extractedText,
    /^Assessment Type\t\|\tDescription\t\|\tWhen\t\|\tWeighting\t\|\t?\r?\n/im,
    4
  );

  // ---------------------------------------------------------------------------
  // Section 6: Ethics, Compliance & AI Responsibility
  // ---------------------------------------------------------------------------
  const ethicsCoreParts: string[] = [];
  assignIfFound(sec6Text, /^Confidentiality requirements relevant to this domain:/i, v => {
    ethicsCoreParts.push(`Confidentiality: ${v}`);
  });
  assignIfFound(sec6Text, /^Data privacy principles:/i, v => {
    ethicsCoreParts.push(`Data Privacy: ${v}`);
    templateFieldValues.dataPrivacyFramework = v;
    const status = deriveFieldStatusFromText(v);
    fieldStatuses.popiaGdpr = status;
    if (status === 'confirmed' && /\b(popia|protection of personal information|gdpr)\b/i.test(v)) {
      saCompliancePatch.popiaRelevant = true;
      saCompliancePatch.enabled = true;
    } else if (status !== 'confirmed') {
      fieldStatusNotes.popiaGdpr = v;
    }
  });
  assignIfFound(sec6Text, /^Ethical workplace behaviour standards:/i, v => {
    ethicsCoreParts.push(`Ethical Behaviour: ${v}`);
  });
  assignIfFound(sec6Text, /^Psychological safety considerations:/i, v => {
    ethicsCoreParts.push(`Psychological Safety: ${v}`);
  });
  assignIfFound(sec6Text, /^Responsible decision-making principles:/i, v => {
    ethicsCoreParts.push(`Responsible Decision-Making: ${v}`);
  });
  assignIfFound(sec6Text, /^Accountability in workplace actions:/i, v => {
    ethicsCoreParts.push(`Accountability: ${v}`);
  });
  if (ethicsCoreParts.length > 0) {
    templateFieldValues.privacyGovernanceNotes = ethicsCoreParts.join('\n');
  }

  const aiEthicsParts: string[] = [];
  assignIfFound(sec6Text, /^Bias and fairness[^:]*:/i, v => {
    aiEthicsParts.push(`Bias & Fairness: ${v}`);
  });
  assignIfFound(sec6Text, /^Transparency[^:]*:/i, v => {
    aiEthicsParts.push(`Transparency & Disclosure: ${v}`);
  });
  assignIfFound(sec6Text, /^Human oversight[^:]*:/i, v => {
    aiEthicsParts.push(`Human Oversight: ${v}`);
  });
  assignIfFound(sec6Text, /^Data sovereignty and consent[^:]*:/i, v => {
    aiEthicsParts.push(`Data Sovereignty & Consent: ${v}`);
  });
  assignIfFound(sec6Text, /^AI and job displacement[^:]*:/i, v => {
    aiEthicsParts.push(`Workforce & Job Displacement Framing: ${v}`);
  });
  assignIfFound(sec6Text, /^Applicable AI governance framework:/i, v => {
    aiEthicsParts.push(`Governance Framework: ${v}`);
    if (!templateFieldValues.aiEthicsFramework) {
      templateFieldValues.aiEthicsFramework = v;
      const status = deriveFieldStatusFromText(v);
      fieldStatuses.aiEthicsFramework = status;
      if (status !== 'confirmed') fieldStatusNotes.aiEthicsFramework = v;
    }
  });
  if (aiEthicsParts.length > 0) {
    templateFieldValues.aiResponsibleUseNotes = aiEthicsParts.join('\n');
  }

  // ---------------------------------------------------------------------------
  // Section 7: Accessibility (7.4) & Accreditation Alignment (7.5)
  // ---------------------------------------------------------------------------
  assignIfFound(sec7Text, /^Reading level appropriate for target audience:/i, v => {
    templateFieldValues.toneAndReadingLevel = v;
  });

  const accredParts: string[] = [];
  assignIfFound(sec7Text, /^Accreditation \/ Standards Body:/i, v => {
    accredParts.push(`Body: ${v}`);
    const status = deriveFieldStatusFromText(v);
    fieldStatuses.setaSaqaQcto = status;
    if (status === 'confirmed') {
      saCompliancePatch.setaName = v;
      saCompliancePatch.enabled = true;
      if (/\bsaqa\b/i.test(v)) saCompliancePatch.saqaRelevant = true;
      if (/\bqcto\b/i.test(v)) saCompliancePatch.qctoRelevant = true;
    } else {
      fieldStatusNotes.setaSaqaQcto = v;
    }
  });
  assignIfFound(sec7Text, /^Qualification \/ Programme \/ Unit Standard:/i, v => {
    templateFieldValues.qualificationUnitStandard = v;
    accredParts.push(`Qualification / Standard: ${v}`);
    if (isConcreteValue(v)) {
      saCompliancePatch.enabled = true;
      if (/\bsaqa\b|unit standard/i.test(v)) saCompliancePatch.saqaRelevant = true;
      if (/\bqcto\b/i.test(v)) saCompliancePatch.qctoRelevant = true;
    }
  });
  assignIfFound(sec7Text, /^NQF Level:/i, v => {
    accredParts.push(`NQF Level: ${v}`);
    const status = deriveFieldStatusFromText(v);
    fieldStatuses.nqfLevel = status;
    if (status === 'confirmed') {
      saCompliancePatch.nqfLevel = v;
      saCompliancePatch.enabled = true;
    } else {
      fieldStatusNotes.nqfLevel = v;
    }
  });
  assignIfFound(sec7Text, /^Accreditation \/ Standards Requirements:/i, v => {
    accredParts.push(`Standards Requirements: ${v}`);
    if (isConcreteValue(v)) {
      saCompliancePatch.saqaNotes = v;
      saCompliancePatch.enabled = true;
    }
  });
  assignIfFound(sec7Text, /^Required Learning Structure:/i, v => {
    templateFieldValues.requiredLearningStructure = v;
    accredParts.push(`Learning Structure: ${v}`);
    if (
      isConcreteValue(v) &&
      /\bknowledge\b/i.test(v) &&
      /\bpractical\b/i.test(v)
    ) {
      saCompliancePatch.qctoModulePattern = true;
      saCompliancePatch.enabled = true;
    }
  });
  assignIfFound(sec7Text, /^Assessment Requirements:/i, v => {
    templateFieldValues.assessmentRequirementsNotes = v;
    accredParts.push(`Assessment Requirements: ${v}`);
  });

  if (accredParts.length > 0) {
    const joinedAccred = accredParts.join('\n');
    templateFieldValues.accreditationAlignmentNotes =
      templateFieldValues.accreditationAlignmentNotes &&
      !joinedAccred.includes(templateFieldValues.accreditationAlignmentNotes)
        ? `${templateFieldValues.accreditationAlignmentNotes}\n${joinedAccred}`
        : joinedAccred;
  }

  // Never fabricate SA compliance flags or accept accreditation disclaimer automatically
  saCompliancePatch.accreditationDisclaimerAccepted = false;
  if (Object.keys(saCompliancePatch).length > 0) {
    brief.saCompliance = saCompliancePatch as any;
  }

  // ---------------------------------------------------------------------------
  // Section 8 & Section 9
  // ---------------------------------------------------------------------------
  assignIfFound(
    sec8Text,
    /^8\.1 Quality Assurance Checklist/i,
    v => {
      templateFieldValues.benchmarkQaNotes = v;
    },
    {
      skipPatterns: [
        /^Before submitting for LMS deployment/i,
        /^All \[INSERT: \.\.\.\] fields/i,
        /^Minimum 3 modules/i,
        /^AI ethics section/i,
        /^Pre-course diagnostic/i,
        /^Assessment structure/i,
        /^Regulatory\/compliance/i,
        /^Language and accessibility/i,
        /^Output reviewed/i,
        /^Accreditation \/ standards/i,
        /^Qualification \/ programme/i,
        /^Applicable NQF/i,
        /^Learning outcomes mapped/i,
        /^Required knowledge/i,
        /^Required practical/i,
        /^Required workplace/i,
        /^Assessment requirements aligned/i,
        /^No unsupported accreditation/i,
        /^Missing accreditation/i,
        /^All "To Be Confirmed"/i,
      ],
    }
  );

  const customGuideRows = extractStructuredTableRows(
    sec9Text,
    /^Template Section\t\|\tWhat Changes Per Course\t\|\tYour Notes\t\|\t?\r?\n/im,
    3
  );
  const customNoteLines: string[] = [];
  for (const cRow of customGuideRows) {
    const secLabel = (cRow[0] || '').trim();
    const note = (cRow[2] || '').trim();
    if (secLabel && note && !isPlaceholderValue(note)) {
      customNoteLines.push(`${secLabel}: ${note}`);
    }
  }
  const coursesBuiltRows = extractStructuredTableRows(
    sec9Text,
    /^Course Title\t\|\tIndustry\t\|\tDate Built\t\|\tVersion\t\|\t?\r?\n/im,
    4
  );
  for (const cbRow of coursesBuiltRows) {
    const title = (cbRow[0] || '').trim();
    if (!title || isPlaceholderValue(title)) continue;
    if (/Use of Artificial Intelligence in Financial Literacy/i.test(title)) continue;
    customNoteLines.push(`Tracked Course: ${cbRow.filter(Boolean).join(' · ')}`);
  }
  if (customNoteLines.length > 0) {
    templateFieldValues.customisationPlanningNotes = customNoteLines.join('\n');
  }

  // ---------------------------------------------------------------------------
  // SOURCES CONSTRUCTION (Section 2.1, 2.2, 2.3)
  // ---------------------------------------------------------------------------
  const nowIso = new Date().toISOString();
  const sources: SourceDocument[] = [];
  if (isConcreteValue(templateFieldValues.referenceLinks)) {
    const refItems = splitListItems(templateFieldValues.referenceLinks);
    refItems.forEach((item, idx) => {
      const urlMatch = item.match(/https?:\/\/\S+/i);
      const url = urlMatch ? urlMatch[0].replace(/[),.;]+$/, '') : 'Reference supplied in Word template (Section 2.1)';
      const cleanTitle = item.replace(urlMatch?.[0] || '', '').replace(/\(\s*\)/g, '').trim() || `Reference Source ${idx + 1}`;
      sources.push({
        id: `src-v9-ref-${idx + 1}`,
        title: cleanTitle.slice(0, 140),
        authorOrOrganisation: 'Uploaded Word Template (Section 2.1)',
        publicationDate: 'To Be Confirmed',
        version: 'Imported v9.0',
        referenceOrUrl: url,
        extractedText: item,
        relevantSections: ['Section 2.1 Reference Links'],
        verificationStatus: 'NEEDS REVIEW',
        summary: item,
        addedAt: nowIso,
      });
    });
  }
  if (isConcreteValue(templateFieldValues.evidenceStandard)) {
    sources.push({
      id: 'src-v9-reg-1',
      title: `Regulatory & Standards Framework: ${templateFieldValues.evidenceStandard.slice(0, 100)}`,
      authorOrOrganisation: 'Uploaded Word Template (Section 2.2)',
      publicationDate: 'To Be Confirmed',
      version: 'Imported v9.0',
      referenceOrUrl: 'Specified in Section 2.2 of uploaded Word template',
      extractedText: templateFieldValues.evidenceStandard,
      relevantSections: ['Section 2.2 Industry / Regulatory Sources'],
      verificationStatus: 'NEEDS REVIEW',
      summary: templateFieldValues.evidenceStandard,
      addedAt: nowIso,
    });
  }
  if (isConcreteValue(templateFieldValues.industryCaseStudies)) {
    sources.push({
      id: 'src-v9-case-1',
      title: `Industry Case Studies & Use Cases`,
      authorOrOrganisation: 'Uploaded Word Template (Section 2.3)',
      publicationDate: 'To Be Confirmed',
      version: 'Imported v9.0',
      referenceOrUrl: 'Specified in Section 2.3 of uploaded Word template',
      extractedText: templateFieldValues.industryCaseStudies,
      relevantSections: ['Section 2.3 AI & Technology Sources'],
      verificationStatus: 'NEEDS REVIEW',
      summary: templateFieldValues.industryCaseStudies,
      addedAt: nowIso,
    });
  }

  // ---------------------------------------------------------------------------
  // STAGE 3: LEARNING OUTCOMES (derived faithfully from Sections 3.2, 3.5, 3.9, 4.x)
  // ---------------------------------------------------------------------------
  const courseOutcomes: LearningOutcome[] = [];
  const rawCourseOutcomeCandidates = [
    ...splitListItems(templateFieldValues.keyCompetenciesDeveloped || ''),
    ...splitListItems(templateFieldValues.aiSpecificSkillsBuilt || ''),
  ];
  if (rawCourseOutcomeCandidates.length === 0 && templateFieldValues.realWorkplaceApplication) {
    rawCourseOutcomeCandidates.push(templateFieldValues.realWorkplaceApplication);
  }
  if (rawCourseOutcomeCandidates.length === 0 && brief.learningRequirements) {
    rawCourseOutcomeCandidates.push(...splitListItems(brief.learningRequirements).slice(0, 3));
  }

  rawCourseOutcomeCandidates.slice(0, 6).forEach((cand, idx) => {
    const parsed = toObservableOutcomeStatement(cand);
    courseOutcomes.push({
      id: `co-v9-${idx + 1}`,
      scope: 'course',
      code: `CO${idx + 1}`,
      actionVerb: parsed.verb,
      bloomLevel: parsed.bloom,
      statement: parsed.statement,
      workplacePerformance:
        templateFieldValues.realWorkplaceApplication ||
        brief.workplaceProblem ||
        `Demonstrate ${parsed.statement.toLowerCase()} in workplace operations.`,
      nqfAlignmentNote: saCompliancePatch.nqfLevel
        ? `Mapped to ${saCompliancePatch.nqfLevel} (Requires SME/Accreditation-Body Validation if unverified)`
        : undefined,
    });
  });

  // Ensure at least 1 course outcome if modules exist
  if (courseOutcomes.length === 0 && suggestedModules.length > 0) {
    suggestedModules.slice(0, 4).forEach((mod, idx) => {
      const parsed = toObservableOutcomeStatement(mod.purpose || mod.title);
      courseOutcomes.push({
        id: `co-v9-${idx + 1}`,
        scope: 'course',
        code: `CO${idx + 1}`,
        actionVerb: parsed.verb,
        bloomLevel: parsed.bloom,
        statement: parsed.statement,
        workplacePerformance: mod.purpose || `Apply ${mod.title} capabilities in workplace practice.`,
      });
    });
  }

  const moduleOutcomes: LearningOutcome[] = [];
  suggestedModules.forEach((mod, mIdx) => {
    const seeds =
      mod.objectives.length > 0
        ? mod.objectives.slice(0, 3)
        : mod.competencies.length > 0
          ? mod.competencies.slice(0, 2)
          : [mod.purpose || mod.title];
    const modOutcomeIds: string[] = [];
    seeds.forEach((seed, oIdx) => {
      const parsed = toObservableOutcomeStatement(seed);
      const id = `mo-v9-${mod.order}-${oIdx + 1}`;
      modOutcomeIds.push(id);
      moduleOutcomes.push({
        id,
        scope: 'module',
        moduleId: mod.id,
        code: `M${mIdx + 1}-O${oIdx + 1}`,
        actionVerb: parsed.verb,
        bloomLevel: parsed.bloom,
        statement: parsed.statement,
        workplacePerformance:
          mod.purpose || `Apply ${seed} effectively in the learner's workplace role.`,
      });
    });
    // Link module's lessons to its module outcomes
    mod.lessons = mod.lessons.map(les => ({
      ...les,
      outcomeIds: modOutcomeIds.length > 0 ? modOutcomeIds : courseOutcomes.map(co => co.id),
    }));
  });

  const outcomes: Partial<LearningOutcomesPlan> = {
    courseOutcomes,
    moduleOutcomes,
    durationRealismNote: brief.estimatedDuration
      ? `Imported module plan structured to fit declared duration (${brief.estimatedDuration}).`
      : 'Duration To Be Confirmed in Stage 1.',
    nqfSummaryNote: saCompliancePatch.nqfLevel
      ? `Author-supplied NQF level: ${saCompliancePatch.nqfLevel}${saCompliancePatch.setaName ? ` (${saCompliancePatch.setaName})` : ''}. Requires SME/Stakeholder Validation where unverified.`
      : 'NQF level not specified in uploaded Word template (To Be Confirmed).',
    approval: { approved: false },
  };

  // ---------------------------------------------------------------------------
  // STAGE 4: ASSESSMENTS (Section 3.8 + Section 5.3 + Section 7.5)
  // ---------------------------------------------------------------------------
  const assessExtraNotes = templateFieldValues.assessmentRequirementsNotes || '';
  const diagnosticQuestionsText = templateFieldValues.preCourseDiagnosticQuestions || '';
  const assessmentItems: AssessmentItem[] = [];
  let extractedPassMark: number | null = null;
  const parsedTableSummaries: string[] = [];

  interface ParsedRowInfo {
    typeLabel: string;
    description: string;
    when: string;
    weightingRaw: string;
    weightPercent: number | null;
    passMarkPercent: number | null;
    isUngradedOrFormative: boolean;
  }

  const parsedRows: ParsedRowInfo[] = assessmentRows.map(r => {
    const typeLabel = (r[0] || '').trim();
    const description = isPlaceholderValue(r[1] || '') ? '' : (r[1] || '').trim();
    const when = isPlaceholderValue(r[2] || '') ? '' : (r[2] || '').trim();
    const weightingRaw = isPlaceholderValue(r[3] || '') ? '' : (r[3] || '').trim();
    const parsedNums = parseAssessmentWeightAndPassMark(
      weightingRaw,
      description,
      assessExtraNotes
    );
    if (parsedNums.passMarkPercent !== null && extractedPassMark === null) {
      extractedPassMark = parsedNums.passMarkPercent;
    }
    if (weightingRaw) {
      parsedTableSummaries.push(`${typeLabel}: ${weightingRaw}`);
    }
    return {
      typeLabel,
      description,
      when,
      weightingRaw,
      ...parsedNums,
    };
  });

  // Check 7.5 Assessment Requirements for pass mark if 5.3 didn't explicitly state one
  if (extractedPassMark === null && assessExtraNotes) {
    const fromNotes = parseAssessmentWeightAndPassMark('', '', assessExtraNotes);
    if (fromNotes.passMarkPercent !== null) extractedPassMark = fromNotes.passMarkPercent;
  }

  // Resolve Practical vs Final vs Knowledge Checks weighting math cleanly
  const knowledgeCheckRow = parsedRows.find(r => /knowledge check|formative/i.test(r.typeLabel));
  const practicalRow = parsedRows.find(r => /practical|workplace/i.test(r.typeLabel));
  const finalRow = parsedRows.find(r => /final assessment|summative/i.test(r.typeLabel));

  // Detect v9.0 pattern where Final Assessment Weighting cell holds ONLY the pass mark % (because template says "[INSERT: PASS MARK %]")
  let practicalWeight = practicalRow?.weightPercent ?? null;
  let finalWeight = finalRow?.weightPercent ?? null;
  let knowledgeCheckWeight =
    knowledgeCheckRow && !knowledgeCheckRow.isUngradedOrFormative
      ? knowledgeCheckRow.weightPercent ?? 0
      : 0;

  if (
    practicalWeight !== null &&
    finalWeight !== null &&
    practicalWeight + finalWeight + knowledgeCheckWeight !== 100 &&
    finalRow &&
    !/weighting/i.test(finalRow.weightingRaw) &&
    extractedPassMark === null
  ) {
    // e.g. Practical = 40%, Final cell = "70%" (which is actually the pass mark!)
    extractedPassMark = finalWeight;
    finalWeight = Math.max(0, 100 - practicalWeight - knowledgeCheckWeight);
  }

  let explicitWeightsConfirmed: boolean;
  if (
    practicalWeight !== null &&
    finalWeight !== null &&
    practicalWeight + finalWeight + knowledgeCheckWeight === 100
  ) {
    explicitWeightsConfirmed = true;
  } else if (practicalWeight !== null && finalWeight === null && practicalWeight <= 100 - knowledgeCheckWeight) {
    finalWeight = 100 - practicalWeight - knowledgeCheckWeight;
    explicitWeightsConfirmed = extractedPassMark !== null;
  } else if (finalWeight !== null && practicalWeight === null && finalWeight <= 100 - knowledgeCheckWeight) {
    practicalWeight = 100 - finalWeight - knowledgeCheckWeight;
    explicitWeightsConfirmed = extractedPassMark !== null;
  } else {
    // Fallback deterministic balanced split when author wrote "To Be Confirmed" or left weights unconfirmed
    knowledgeCheckWeight = 0;
    practicalWeight = 50;
    finalWeight = 50;
    explicitWeightsConfirmed = false;
  }

  const finalPassMark = extractedPassMark ?? 70;
  const thresholdsConfirmed = Boolean(explicitWeightsConfirmed && extractedPassMark !== null);

  if (parsedTableSummaries.length > 0) {
    templateFieldValues.assessmentThresholds = parsedTableSummaries.join(' · ');
  }

  const allCourseOutcomeIds = courseOutcomes.map(c => c.id);
  const allModuleOutcomeIds = moduleOutcomes.map(m => m.id);
  const allOutcomeIds = Array.from(new Set([...allCourseOutcomeIds, ...allModuleOutcomeIds]));

  const diagRow = parsedRows.find(r => /diagnostic/i.test(r.typeLabel));
  if (diagRow || diagnosticQuestionsText) {
    assessmentItems.push({
      id: 'ass-v9-diagnostic',
      title: diagRow?.typeLabel || 'Pre-Course Diagnostic',
      type: 'short_answer',
      assessmentDomain: 'knowledge',
      classification: 'formative',
      outcomeIds: allCourseOutcomeIds.slice(0, 3),
      weightingPercent: 0,
      durationMinutes: 20,
      objective:
        diagRow?.description ||
        'Baseline diagnostic covering domain readiness, workplace practices, and AI/digital familiarity.',
      instructions: `${diagRow?.when ? `Timing: ${diagRow.when}. ` : ''}${diagRow?.weightingRaw ? `Grading: ${diagRow.weightingRaw}. ` : ''}Complete all diagnostic questions prior to starting Module 1.`,
      promptOrQuestion:
        diagnosticQuestionsText ||
        diagRow?.description ||
        'Baseline diagnostic questions (Section 3.8).',
      modelAnswer:
        'Baseline responses benchmark starting proficiency and identify targeted coaching areas; no summative penalty applies.',
      explanation: 'Captures baseline domain and AI readiness per Section 3.8 and 5.3.',
      feedbackCorrect: 'Thank you for completing the baseline diagnostic. Review highlighted readiness areas before Module 1.',
      feedbackIncorrect: 'Review foundational concepts and prerequisite tool familiarity noted in Section 3.7.',
      markingGuide: 'Diagnostic review — verify learner baseline domain and AI readiness prior to Module 1.',
      rubric: [],
    });
  }

  if (knowledgeCheckRow || suggestedModules.length > 0) {
    const kcMods = suggestedModules.length > 0 ? suggestedModules : [];
    if (kcMods.length > 0) {
      const perModWeight =
        knowledgeCheckWeight > 0 ? Math.floor(knowledgeCheckWeight / kcMods.length) : 0;
      const kcRemainder =
        knowledgeCheckWeight > 0 ? knowledgeCheckWeight - perModWeight * kcMods.length : 0;

      kcMods.forEach((mod, idx) => {
        const modOuts = moduleOutcomes.filter(mo => mo.moduleId === mod.id).map(mo => mo.id);
        assessmentItems.push({
          id: `ass-v9-kc-m${mod.order}`,
          moduleId: mod.id,
          title: `Module ${mod.order} Knowledge Check — ${mod.title}`,
          type: 'short_answer',
          assessmentDomain: 'knowledge',
          classification: 'formative',
          outcomeIds: modOuts.length > 0 ? modOuts : allCourseOutcomeIds.slice(0, 2),
          weightingPercent: perModWeight + (idx === kcMods.length - 1 ? kcRemainder : 0),
          durationMinutes: 15,
          objective:
            knowledgeCheckRow?.description ||
            `Verify comprehension and critical evaluation for Module ${mod.order}: ${mod.title}.`,
          instructions: `${knowledgeCheckRow?.when ? `Timing: ${knowledgeCheckRow.when}. ` : ''}Answer the structured module check questions with brief workplace reasoning.`,
          promptOrQuestion: `Module ${mod.order} (${mod.title}): Explain key principles from ${mod.competencies.slice(0, 3).join(', ') || mod.title} and identify one risk or verification step required before workplace action.`,
          modelAnswer: `Learner demonstrates accurate understanding of ${mod.title} concepts, boundary conditions, and human verification steps (${mod.purpose}).`,
          explanation: `Formative check aligned to Module ${mod.order} outcomes (minimum 5 module check questions in final delivery).`,
          feedbackCorrect: `Strong grasp of Module ${mod.order} principles and workplace verification steps.`,
          feedbackIncorrect: `Revisit Module ${mod.order} core concepts and scenario debriefs before progressing.`,
          markingGuide: `Assess accuracy against Module ${mod.order} objectives: ${mod.objectives.join('; ') || mod.purpose}.`,
          rubric: [],
        });
      });
    } else if (knowledgeCheckRow) {
      assessmentItems.push({
        id: 'ass-v9-kc-course',
        title: knowledgeCheckRow.typeLabel || 'Module Knowledge Checks',
        type: 'short_answer',
        assessmentDomain: 'knowledge',
        classification: 'formative',
        outcomeIds: allOutcomeIds,
        weightingPercent: knowledgeCheckWeight,
        durationMinutes: 20,
        objective: knowledgeCheckRow.description || 'Per-module formative MCQ / scenario quiz.',
        instructions: `${knowledgeCheckRow.when || 'End of each module'} (${knowledgeCheckRow.weightingRaw || 'Formative'}).`,
        promptOrQuestion: knowledgeCheckRow.description || 'End-of-module knowledge checks.',
        modelAnswer: 'Answers align to each module learning outcome and verification principles.',
        explanation: 'Formative assessment defined in Section 5.3.',
        feedbackCorrect: 'Module knowledge confirmed.',
        feedbackIncorrect: 'Review module concepts and scenario feedback.',
        markingGuide: 'Score against module objectives (minimum 5 questions per module).',
        rubric: [],
      });
    }
  }

  if (practicalRow || isConcreteValue(templateFieldValues.aiEnhancedActivities)) {
    const practicalDetails = [
      practicalRow?.description,
      templateFieldValues.realWorkplaceApplication,
      templateFieldValues.aiEnhancedActivities,
      sec4ByOrder.get(2)?.fields.workplaceScenarios,
    ]
      .filter(Boolean)
      .join('\n\n');

    assessmentItems.push({
      id: 'ass-v9-practical',
      moduleId: suggestedModules[1]?.id || suggestedModules[0]?.id,
      title: practicalRow?.typeLabel || 'Practical Application Task',
      type: 'practical_task',
      assessmentDomain: 'practical',
      classification: 'summative',
      outcomeIds: allOutcomeIds.length > 0 ? allOutcomeIds : ['co-v9-1'],
      weightingPercent: practicalWeight ?? 50,
      durationMinutes: 45,
      objective:
        practicalRow?.description ||
        'Workplace-based practical task demonstrating applied domain capability and critical AI output verification.',
      instructions: `${practicalRow?.when ? `Timing: ${practicalRow.when}. ` : ''}${practicalRow?.description || 'Complete the workplace-based exercise using approved tools, procedures, and human verification checks.'}`,
      promptOrQuestion:
        practicalDetails ||
        'Execute the practical workplace application task defined in Sections 4.2, 5.2, and 5.3, documenting assumptions, checks, and governance sign-off.',
      modelAnswer:
        'Completed workplace submission demonstrating correct workflow execution, critical evaluation of AI/tool outputs, compliance with safety/privacy safeguards, and clear justification.',
      explanation: `Practical workplace assessment (${practicalWeight}% weighting) per Section 5.3.`,
      feedbackCorrect: 'Practical deliverable meets operational, analytical, and governance standards.',
      feedbackIncorrect: 'Address identified gaps in procedure steps, validation checks, or compliance safeguards.',
      markingGuide: `Evaluate practical execution, verification rigor, and workplace applicability (${practicalWeight}% weighting).`,
      rubric: [
        {
          criterion: 'Technical Accuracy & Workflow Execution',
          weightPercent: 40,
          competentStandard: 'Follows workplace procedures accurately with verified assumptions and parameters.',
          notYetCompetentIndicator: 'Procedural errors, unverified inputs, or unsafe/incorrect outputs.',
        },
        {
          criterion: 'Critical Evaluation & Human Oversight',
          weightPercent: 35,
          competentStandard: 'Identifies limitations/anomalies and applies rigorous human verification.',
          notYetCompetentIndicator: 'Accepts automated/AI output uncritically without human check.',
        },
        {
          criterion: 'Compliance, Safety & Documentation',
          weightPercent: 25,
          competentStandard: 'Adheres to confidentiality, privacy, and sector governance rules.',
          notYetCompetentIndicator: 'Omits required compliance safeguards or audit trail documentation.',
        },
      ],
    });
  }

  if (finalRow || assessmentRows.length > 0 || suggestedModules.length > 0) {
    assessmentItems.push({
      id: 'ass-v9-final',
      title: finalRow?.typeLabel || 'Final Assessment',
      type: 'case_study',
      assessmentDomain: 'knowledge',
      classification: 'summative',
      outcomeIds: allOutcomeIds.length > 0 ? allOutcomeIds : ['co-v9-1'],
      weightingPercent: finalWeight ?? 50,
      durationMinutes: 60,
      objective:
        finalRow?.description ||
        'Summative evaluation covering all course modules, compliance principles, and workplace decision scenarios.',
      instructions: `${finalRow?.when ? `Timing: ${finalRow.when}. ` : ''}Summative assessment across all modules. Pass requirement: ${finalPassMark}%.`,
      promptOrQuestion:
        [finalRow?.description, assessExtraNotes].filter(Boolean).join('\n\n') ||
        'Comprehensive summative case evaluation covering all modules, ethical governance, and workplace application.',
      modelAnswer:
        'Comprehensive written/case responses addressing root causes, quantitative/operational reasoning, governance constraints, and implementation controls.',
      explanation: `Summative final assessment (${finalWeight}% weighting; pass requirement ${finalPassMark}%) per Section 5.3.`,
      feedbackCorrect: `Achieved summative competency standard (>= ${finalPassMark}%).`,
      feedbackIncorrect: `Score below ${finalPassMark}% pass mark — review flagged outcomes and resubmit per remediation policy.`,
      markingGuide: `Award marks across domain comprehension, scenario diagnosis, ethics/compliance integration, and practical feasibility (${finalWeight}% weighting; ${finalPassMark}% pass mark).`,
      rubric: [
        {
          criterion: 'Cross-Module Knowledge & Synthesis',
          weightPercent: 50,
          competentStandard: 'Integrates core principles across all modules accurately.',
          notYetCompetentIndicator: 'Fragmented recall or incorrect domain reasoning.',
        },
        {
          criterion: 'Governance, Ethics & Risk Judgement',
          weightPercent: 50,
          competentStandard: 'Applies compliance, confidentiality, and human oversight principles consistently.',
          notYetCompetentIndicator: 'Overlooks regulatory, safety, or AI governance risks.',
        },
      ],
    });
  }

  const reflectionRow = parsedRows.find(r => /reflection/i.test(r.typeLabel));
  if (reflectionRow) {
    assessmentItems.push({
      id: 'ass-v9-reflection',
      title: reflectionRow.typeLabel || 'Post-Course Reflection',
      type: 'reflection',
      assessmentDomain: 'practical',
      classification: 'formative',
      outcomeIds: allCourseOutcomeIds.slice(0, 2),
      weightingPercent: 0,
      durationMinutes: 15,
      objective: reflectionRow.description || 'Self-assessment against learning goals.',
      instructions: `${reflectionRow.when ? `Timing: ${reflectionRow.when}. ` : ''}${reflectionRow.weightingRaw || 'Ungraded'}.`,
      promptOrQuestion:
        reflectionRow.description ||
        'Reflect on your learning goals, readiness to apply new workflows safely, and next 30-day workplace actions.',
      modelAnswer: 'Thoughtful personal action commitment aligned to workplace goals.',
      explanation: 'Post-course reflection activity from Section 5.3.',
      feedbackCorrect: 'Reflection recorded.',
      feedbackIncorrect: 'Expand on concrete workplace actions and follow-up milestones.',
      markingGuide: 'Completion check only (Ungraded formative reflection).',
      rubric: [],
    });
  }

  // Ensure every extra custom row from Section 5.3 table is also preserved
  const handledLabels = new Set(
    [diagRow, knowledgeCheckRow, practicalRow, finalRow, reflectionRow]
      .filter(Boolean)
      .map(r => r!.typeLabel.toLowerCase())
  );
  parsedRows
    .filter(r => !handledLabels.has(r.typeLabel.toLowerCase()) && r.typeLabel)
    .forEach((extra, idx) => {
      assessmentItems.push({
        id: `ass-v9-extra-${idx + 1}`,
        title: extra.typeLabel,
        type: 'short_answer',
        assessmentDomain: 'knowledge',
        classification: 'formative',
        outcomeIds: allCourseOutcomeIds.slice(0, 2),
        weightingPercent: 0,
        durationMinutes: 15,
        objective: extra.description || extra.typeLabel,
        instructions: `${extra.when ? `Timing: ${extra.when}. ` : ''}${extra.weightingRaw || ''}`.trim(),
        promptOrQuestion: extra.description || extra.typeLabel,
        modelAnswer: 'Evaluated against authored Section 5.3 criteria.',
        explanation: `Imported custom assessment row from Section 5.3 (${extra.typeLabel}).`,
        feedbackCorrect: 'Assessment criteria met.',
        feedbackIncorrect: 'Review criteria in Section 5.3 and revise.',
        markingGuide: extra.description || extra.typeLabel,
        rubric: [],
      });
    });

  // Reconcile declared knowledgeWeightPercent & practicalWeightPercent strictly to equal sum of item weights (100%)
  const actualKnowledgeWeight = assessmentItems
    .filter(it => it.assessmentDomain === 'knowledge')
    .reduce((sum, it) => sum + (Number(it.weightingPercent) || 0), 0);
  const actualPracticalWeight = assessmentItems
    .filter(it => it.assessmentDomain === 'practical')
    .reduce((sum, it) => sum + (Number(it.weightingPercent) || 0), 0);

  const strategyLines: string[] = [
    `Imported assessment design from Section 3.8 & Section 5.3 (${assessmentItems.length} component(s)).`,
    `Weighting split: ${actualKnowledgeWeight}% Knowledge / ${actualPracticalWeight}% Practical; pass mark: ${finalPassMark}%${
      thresholdsConfirmed ? ' (confirmed in uploaded template).' : ' (requires SME/stakeholder confirmation where weights or pass mark were incomplete).'
    }`,
  ];
  if (assessExtraNotes) {
    strategyLines.push(`Section 7.5 Assessment Requirements: ${assessExtraNotes}`);
  }

  const assessments: Partial<AssessmentPlan> =
    assessmentItems.length > 0
      ? {
          strategySummary: strategyLines.join('\n'),
          passRequirementPercent: finalPassMark,
          knowledgeWeightPercent: actualKnowledgeWeight,
          practicalWeightPercent: actualPracticalWeight,
          thresholdsConfirmed,
          items: assessmentItems,
          alignmentFlags: [],
          approval: { approved: false },
        }
      : {};

  // ---------------------------------------------------------------------------
  // Duration Normalization across Planned Lessons (Stage 2)
  // ---------------------------------------------------------------------------
  const declaredMinutes = parseEstimatedMinutesFromDuration(brief.estimatedDuration);
  const assessmentMinutes = assessmentItems.reduce(
    (sum, it) => sum + (Number(it.durationMinutes) || 0),
    0
  );
  if (declaredMinutes && suggestedModules.length > 0) {
    const allLessons = suggestedModules.flatMap(m => m.lessons);
    const targetLessonMinutes = Math.max(allLessons.length * 20, declaredMinutes - assessmentMinutes);
    const currentLessonTotal = allLessons.reduce((s, l) => s + l.durationMinutes, 0);
    if (currentLessonTotal > 0 && Math.abs(currentLessonTotal - targetLessonMinutes) > 30) {
      const scale = targetLessonMinutes / currentLessonTotal;
      let running = 0;
      allLessons.forEach((les, idx) => {
        if (idx === allLessons.length - 1) {
          les.durationMinutes = Math.max(15, targetLessonMinutes - running);
        } else {
          const scaled = Math.max(15, Math.round((les.durationMinutes * scale) / 5) * 5);
          les.durationMinutes = scaled;
          running += scaled;
        }
      });
    }
  }

  // ---------------------------------------------------------------------------
  // STAGE 5: LEARNING CONTENT (populated faithfully from Section 4, 5.2, 2.1, 2.3)
  // ---------------------------------------------------------------------------
  const furtherRefs = [
    ...splitListItems(templateFieldValues.referenceLinks || ''),
    ...(isConcreteValue(templateFieldValues.evidenceStandard)
      ? [`Regulatory & Standards Framework: ${templateFieldValues.evidenceStandard}`]
      : []),
    ...(isConcreteValue(templateFieldValues.aiEthicsFramework)
      ? [`AI Governance Framework: ${templateFieldValues.aiEthicsFramework}`]
      : []),
  ];

  const domainCaseStudies = isConcreteValue(templateFieldValues.industryCaseStudies)
    ? splitListItems(templateFieldValues.industryCaseStudies).map((cs, idx) => {
        const titlePart = cs.split(/\s[—–-]\s|:\s/)[0]?.slice(0, 110) || `Industry Case Study ${idx + 1}`;
        const hasNarrativeBackground = countTextWords(cs) >= 20 && /[.!?]/.test(cs);
        return {
          id: `case-v9-${idx + 1}`,
          title: titlePart,
          background: hasNarrativeBackground ? cs : '',
          analysisQuestions: [],
          facilitatorNotes: '',
          needsAuthoring: true,
          needsAuthoringReason: hasNarrativeBackground
            ? 'Case study lacks analysis questions and facilitator notes.'
            : 'Case study is a title/one-line heading only and requires a full background paragraph, analysis questions, and facilitator notes.',
        };
      })
    : [];

  const expansionQueue: TemplateImportExpansionStub[] = [];
  const contentModules: GeneratedModuleContent[] = [];

  suggestedModules.forEach((mod, modIdx) => {
    const s4 = sec4ByOrder.get(mod.order) || section4Modules.find(s => s.title.toLowerCase() === mod.title.toLowerCase());
    const f = s4?.fields || {};
    const hasSection4Details = Boolean(s4 && Object.keys(f).length > 0);
    const hasModContentSignals =
      hasSection4Details ||
      (modIdx === 0 && Boolean(templateFieldValues.aiEnhancedActivities || domainCaseStudies.length > 0));

    if (!hasModContentSignals) return;

    const modOutIds = moduleOutcomes.filter(mo => mo.moduleId === mod.id).map(mo => mo.id);
    const genLessons: GeneratedLessonContent[] = mod.lessons.map((planLes, lIdx) => {
      const lowerTitle = planLes.title.toLowerCase();
      let terms = parseTerminologyPairs(f.coreTerms || '');
      if (terms.length === 0 && planLes.keyTerms.length > 0) {
        terms = planLes.keyTerms.map(kt => ({
          term: kt,
          definition: '',
          needsAuthoring: true,
        }));
      }

      // Template spec fields (Procedures, Tools & Techniques, Implementation Strategies, etc.)
      // are preserved in sourceSpecContext as author INPUT — never pasted as the lesson body
      // or duplicated across Worked Example, Practical Application, and Guided Activity.
      const specContext = planLes.sourceSpecContext || '';
      const isCustomNarrativeLesson = lowerTitle.includes('specialist application') && Boolean(f.customBody);
      const customExplanation = isCustomNarrativeLesson ? f.customBody : '';
      const hasFullExplanation = countTextWords(customExplanation) >= 350;
      const needsAuthoring = !hasFullExplanation;
      const lessonId = `gen-les-v9-${mod.order}-${lIdx + 1}`;

      const lessonObj: GeneratedLessonContent = {
        id: lessonId,
        lessonPlanId: planLes.id,
        outcomeIds: planLes.outcomeIds || modOutIds,
        title: planLes.title,
        durationMinutes: planLes.durationMinutes,
        explanation: customExplanation,
        keyTerminology: terms,
        workedExamples: [],
        practicalApplication: '',
        guidedActivity: '',
        sourceClaims: [],
        editStatus: 'human_edited',
        sourceSpecContext: specContext || planLes.purpose || '',
        needsAuthoring,
        ...(needsAuthoring
          ? {
              needsAuthoringReason: isCustomNarrativeLesson
                ? 'Custom module summary is brief (<350 words) and requires full lesson authoring.'
                : 'Section 4 specification fields captured as author input; full lesson body, worked examples, and exercises require authoring.',
            }
          : {}),
      };

      if (needsAuthoring) {
        expansionQueue.push({
          targetType: 'lesson',
          moduleId: mod.id,
          moduleOrder: mod.order,
          targetId: lessonId,
          title: planLes.title,
          reason: lessonObj.needsAuthoringReason || 'Lesson stub requires full authoring.',
          templateFieldContext: specContext || planLes.purpose || mod.purpose || '',
        });
      }

      for (const kt of terms) {
        if (kt.needsAuthoring || !kt.definition.trim()) {
          expansionQueue.push({
            targetType: 'key_term',
            moduleId: mod.id,
            moduleOrder: mod.order,
            targetId: `${lessonId}::${kt.term}`,
            title: kt.term,
            reason: 'Key term lacks a domain-specific definition.',
            templateFieldContext: specContext || mod.purpose || mod.title,
          });
        }
      }

      return lessonObj;
    });

    const modScenarios: GeneratedScenarioContent[] = [
      ...parseScenariosFromBlock(f.workplaceScenarios || '', 'Workplace'),
      ...parseScenariosFromBlock(f.aiScenarios || '', 'AI Application'),
    ];
    for (const sc of modScenarios) {
      if (sc.needsAuthoring) {
        expansionQueue.push({
          targetType: 'scenario',
          moduleId: mod.id,
          moduleOrder: mod.order,
          targetId: sc.id,
          title: sc.title,
          reason: sc.needsAuthoringReason || 'Scenario stub requires authoring.',
          templateFieldContext: [sc.situation, sc.decisionPrompt, f.workplaceScenarios, f.aiScenarios]
            .filter(Boolean)
            .join('\n'),
        });
      }
    }

    const modCaseStudies =
      modIdx === 0 || mod.order === 2
        ? domainCaseStudies.map(c => ({ ...c, id: `${c.id}-m${mod.order}` }))
        : [];
    for (const cs of modCaseStudies) {
      if (cs.needsAuthoring) {
        expansionQueue.push({
          targetType: 'case_study',
          moduleId: mod.id,
          moduleOrder: mod.order,
          targetId: cs.id,
          title: cs.title,
          reason: cs.needsAuthoringReason || 'Case study stub requires authoring.',
          templateFieldContext: cs.background || templateFieldValues.industryCaseStudies || cs.title,
        });
      }
    }

    contentModules.push({
      id: `gen-mod-v9-${mod.order}`,
      moduleId: mod.id,
      moduleNumber: mod.order,
      title: mod.title,
      introduction:
        [mod.purpose, f.problemDefinition, f.workplaceContext]
          .filter(Boolean)
          .slice(0, 2)
          .join('\n\n') || '',
      learningObjectives: mod.objectives,
      lessons: genLessons,
      workplaceCaseStudies: modCaseStudies,
      scenarios: modScenarios,
      knowledgeChecks: [],
      summary:
        f.mandatoryDeliverables ||
        f.organisationalImpact ||
        mod.purpose ||
        '',
      furtherLearningResources: furtherRefs,
      editStatus: 'human_edited',
      lastGeneratedAt: nowIso,
    });
  });

  const content: Partial<LearningContentPlan> =
    contentModules.length > 0
      ? {
          modules: contentModules,
          generationHistory: [],
          approval: { approved: false },
        }
      : {};

  if (Object.keys(fieldStatuses).length > 0) {
    brief.fieldStatuses = fieldStatuses;
  }
  if (Object.keys(fieldStatusNotes).length > 0) {
    brief.fieldStatusNotes = fieldStatusNotes;
  }

  const populatedStages: WorkflowStage[] = [];
  const briefCount =
    Object.keys(brief).filter(k => k !== 'saCompliance' && k !== 'fieldStatuses' && k !== 'fieldStatusNotes').length +
    Object.keys(saCompliancePatch).filter(k => k !== 'accreditationDisclaimerAccepted').length +
    Object.keys(templateFieldValues).length;
  if (briefCount > 0 || sources.length > 0) populatedStages.push(1);
  if (suggestedModules.length > 0) populatedStages.push(2);
  if ((outcomes.courseOutcomes?.length || 0) > 0 || (outcomes.moduleOutcomes?.length || 0) > 0) {
    populatedStages.push(3);
  }
  if ((assessments.items?.length || 0) > 0) populatedStages.push(4);
  if ((content.modules?.length || 0) > 0) populatedStages.push(5);
  if (
    isConcreteValue(templateFieldValues.privacyGovernanceNotes) ||
    isConcreteValue(templateFieldValues.aiResponsibleUseNotes) ||
    isConcreteValue(templateFieldValues.toneAndReadingLevel) ||
    isConcreteValue(templateFieldValues.accreditationAlignmentNotes) ||
    isConcreteValue(templateFieldValues.benchmarkQaNotes)
  ) {
    populatedStages.push(6);
  }
  if (isConcreteValue(brief.title) && suggestedModules.length > 0) {
    populatedStages.push(7);
  }

  return {
    mode: 'structured',
    matchedTemplateId: 'tpl-estudy-master-v9',
    matchedTemplateName: 'eStudy Master Course Generation Template v9.0',
    brief,
    templateFieldValues,
    sources,
    suggestedModules,
    outcomes,
    assessments,
    content,
    expansionQueue,
    populatedCount:
      briefCount +
      sources.length +
      suggestedModules.length +
      (assessments.items?.length || 0) +
      (content.modules?.length || 0),
    populatedStages,
  };
}

/**
 * Deterministically parses `.docx` files downloaded from Template Studio / CreateCourseModal / Stage 1.
 * Supports both the official 9-section Master v9.0 Word layout and standard 2-column tagged templates.
 */
export function parseFilledTemplateTextDeterministically(
  extractedText: string,
  template?: CourseTemplate
): ParsedFilledTemplateResult {
  const masterV9Result = parseMasterV9OfficialDocx(extractedText);
  if (masterV9Result) {
    return masterV9Result;
  }

  const brief: Partial<CourseBrief> = {};
  const saCompliancePatch: Record<string, any> = {};
  const templateFieldValues: Record<string, string> = {};
  const suggestedModules: CurriculumModulePlan[] = [];
  let matchedTemplateId: string | undefined;
  let matchedTemplateName: string | undefined;

  const setBriefKey = (key: string, rawVal: string) => {
    const val = rawVal.trim();
    if (isPlaceholderValue(val)) return;

    if (key.startsWith('saCompliance.')) {
      const subKey = key.slice('saCompliance.'.length);
      if (
        subKey === 'enabled' ||
        subKey === 'saqaRelevant' ||
        subKey === 'qctoRelevant' ||
        subKey === 'qctoModulePattern' ||
        subKey === 'popiaRelevant'
      ) {
        saCompliancePatch[subKey] = /^(yes|true|1|enabled)/i.test(val);
      } else {
        saCompliancePatch[subKey] = val;
        if (val) saCompliancePatch.enabled = true;
      }
      return;
    }

    if (key === 'aiIntegrationMode') {
      const normalized = normalizeAiMode(val);
      if (normalized) brief.aiIntegrationMode = normalized;
      return;
    }

    (brief as any)[key] = val;
  };

  // 1. Parse cell-delimited Word table rows: "... [tag:key] ...\t|\t<VALUE>\t|\t"
  const segments = extractedText.split(/\t\|(?:\t|$)/);
  if (segments.length >= 2) {
    for (let i = 0; i < segments.length - 1; i++) {
      const labelCell = segments[i];
      const valueCell = segments[i + 1].trim();

      const metaMatch = labelCell.match(/(?:^|\n)\s*\[meta:([a-zA-Z0-9_.-]+)\]\s*(?:\n|$)/);
      if (metaMatch) {
        const metaKey = metaMatch[1];
        if (!isPlaceholderValue(valueCell)) {
          if (metaKey === 'templateId') matchedTemplateId = valueCell;
          if (metaKey === 'templateName') matchedTemplateName = valueCell;
        }
        continue;
      }

      const briefMatch = labelCell.match(/(?:^|\n)\s*\[brief:([a-zA-Z0-9_.-]+)\]\s*(?:\n|$)/);
      if (briefMatch) {
        setBriefKey(briefMatch[1], valueCell);
        continue;
      }

      const fieldMatch = labelCell.match(/(?:^|\n)\s*\[field:([a-zA-Z0-9_.-]+)\]\s*(?:\n|$)/);
      if (fieldMatch) {
        if (!isPlaceholderValue(valueCell)) {
          templateFieldValues[fieldMatch[1]] = valueCell;
        }
        continue;
      }
    }

    // Parse Section C Module Outline table rows
    for (let i = 0; i < segments.length - 2; i++) {
      const firstCellTail = segments[i].split('\n').pop()?.trim() || '';
      const modNumMatch = firstCellTail.match(/^Module\s+(\d+)$/i);
      if (!modNumMatch) continue;

      const order = Number(modNumMatch[1]) || suggestedModules.length + 1;
      const modTitle = (segments[i + 1] || '').trim();
      const modTopicsRaw = (segments[i + 2] || '').trim();
      const modDurationRaw = (segments[i + 3] || '').trim();

      if (isPlaceholderValue(modTitle)) continue;
      if (isNotApplicableModuleField(modTitle) || isNotApplicableModuleField(modTopicsRaw)) continue;

      const topicList = isPlaceholderValue(modTopicsRaw)
        ? []
        : modTopicsRaw
            .split(/[\n,;]+/)
            .map(s => s.trim())
            .filter(s => Boolean(s) && !isNotApplicableModuleField(s));

      const minsMatch = modDurationRaw.match(/(\d+)\s*(min|hour|hr)/i);
      let durationMinutes = 60;
      if (minsMatch) {
        const n = Number(minsMatch[1]) || 60;
        durationMinutes = minsMatch[2].toLowerCase().startsWith('h') ? n * 60 : n;
      }

      const nextOrder = suggestedModules.length + 1;
      suggestedModules.push({
        id: `mod-doc-${nextOrder}`,
        order: nextOrder,
        title: modTitle,
        qctoModuleType: 'Standard Module',
        purpose: topicList.length > 0 ? `Cover ${topicList.join(', ')}` : '',
        objectives: [],
        competencies: topicList,
        topics: topicList.map((t, tIdx) => ({
          id: `top-doc-${nextOrder}-${tIdx + 1}`,
          title: t,
          subtopics: [],
        })),
        lessons:
          topicList.length > 0
            ? topicList.map((t, lIdx) => ({
                id: `les-doc-${nextOrder}-${lIdx + 1}`,
                title: t,
                durationMinutes: Math.max(15, Math.round(durationMinutes / topicList.length)),
                purpose: `Develop practical understanding and workplace capability in ${t}.`,
                keyTerms: [t],
                needsAuthoring: true,
              }))
            : [
                {
                  id: `les-doc-${nextOrder}-1`,
                  title: `${modTitle} — Core Concepts & Application`,
                  durationMinutes,
                  purpose: `Core instruction for ${modTitle}.`,
                  keyTerms: [],
                  needsAuthoring: true,
                },
              ],
      });
    }
  }

  // 2. Fallback label-based extraction if author removed [brief:...] tags or pasted text
  if (Object.keys(brief).length < 2) {
    const labelMap: Array<{ pattern: RegExp; key: string }> = [
      { pattern: /^(?:Course Title|Programme Title)\s*[*:]?\s*[:\-–]\s*(.+)$/i, key: 'title' },
      { pattern: /^(?:Course Code(?:\s*\/\s*ID)?)\s*[*:]?\s*[:\-–]\s*(.+)$/i, key: 'code' },
      { pattern: /^(?:Industry(?:\s*\/\s*Subject)? Domain)\s*[*:]?\s*[:\-–]\s*(.+)$/i, key: 'industryDomain' },
      { pattern: /^(?:Target Audience)\s*[*:]?\s*[:\-–]\s*(.+)$/i, key: 'targetAudience' },
      { pattern: /^(?:Target Job Roles)\s*[*:]?\s*[:\-–]\s*(.+)$/i, key: 'targetJobRoles' },
      { pattern: /^(?:Experience Level)\s*[*:]?\s*[:\-–]\s*(.+)$/i, key: 'experienceLevel' },
      { pattern: /^(?:Prerequisites)\s*[*:]?\s*[:\-–]\s*(.+)$/i, key: 'prerequisites' },
      { pattern: /^(?:Estimated Duration|Duration)\s*[*:]?\s*[:\-–]\s*(.+)$/i, key: 'estimatedDuration' },
      { pattern: /^(?:Delivery Language|Language)\s*[*:]?\s*[:\-–]\s*(.+)$/i, key: 'language' },
      { pattern: /^(?:Course Purpose(?: & Workplace Capability Goal)?)\s*[*:]?\s*[:\-–]\s*(.+)$/i, key: 'purpose' },
      { pattern: /^(?:Workplace Problem(?: \/ Operational Need)?)\s*[*:]?\s*[:\-–]\s*(.+)$/i, key: 'workplaceProblem' },
    ];

    for (const line of extractedText.split('\n')) {
      if (line.includes('\t|')) continue;
      const clean = line.trim();
      for (const rule of labelMap) {
        const m = clean.match(rule.pattern);
        if (m && m[1] && !(brief as any)[rule.key]) {
          setBriefKey(rule.key, m[1]);
        }
      }
    }
  }

  if (Object.keys(saCompliancePatch).length > 0) {
    brief.saCompliance = saCompliancePatch as any;
  }

  const hasFieldTags = /\[field:[a-zA-Z0-9_.-]+\]/.test(extractedText);
  if (template && !hasFieldTags && Object.keys(templateFieldValues).length === 0 && segments.length >= 2) {
    const allFields = template.sections.flatMap(s => s.fields);
    for (let i = 0; i < segments.length - 1; i++) {
      const labelLine = (segments[i].split('\n')[0] || '').replace(/\s*\*$/, '').trim().toLowerCase();
      const valueCell = segments[i + 1].trim();
      if (
        !labelLine ||
        labelLine.startsWith('[') ||
        isPlaceholderValue(valueCell) ||
        /\[(brief|field|meta):/i.test(valueCell) ||
        /^Your Input\b/i.test(valueCell) ||
        /^END OF\b/i.test(valueCell)
      ) {
        continue;
      }
      for (const fld of allFields) {
        const fldNorm = fld.label.replace(/\s*\*$/, '').trim().toLowerCase();
        if (!templateFieldValues[fld.key] && (labelLine === fldNorm || labelLine.startsWith(fldNorm))) {
          templateFieldValues[fld.key] = valueCell;
        }
      }
    }
  }

  const populatedCount =
    Object.keys(brief).filter(k => k !== 'saCompliance').length +
    Object.keys(saCompliancePatch).length +
    Object.keys(templateFieldValues).length +
    suggestedModules.length;

  const populatedStages: WorkflowStage[] = [];
  if (populatedCount > 0) populatedStages.push(1);
  if (suggestedModules.length > 0) populatedStages.push(2);

  return {
    mode: 'structured',
    matchedTemplateId,
    matchedTemplateName,
    brief,
    templateFieldValues,
    sources: [],
    suggestedModules,
    outcomes: {},
    assessments: {},
    content: {},
    populatedCount,
    populatedStages,
  };
}

function buildBalancedDocumentExcerpt(raw: string, maxChars = 18000): string {
  if (raw.length <= maxChars) return raw;
  const head = raw.slice(0, Math.floor(maxChars * 0.55));
  const tail = raw.slice(raw.length - Math.floor(maxChars * 0.42));
  return `${head}\n\n[... middle excerpt trimmed for context window ...]\n\n${tail}`;
}

/**
 * AI-assisted fallback when user uploads a freeform/heavily modified Word, PDF, or text brief.
 */
export async function parseFilledCourseBriefWithAI(params: {
  fileName: string;
  extractedText: string;
  template?: CourseTemplate;
  provider?: AIProvider;
  model?: string;
}): Promise<ParsedFilledTemplateResult> {
  const templateFields = (params.template?.sections || []).flatMap(sec =>
    sec.fields.map(f => ({
      key: f.key,
      label: f.label,
      helpText: (f.helpText || '').slice(0, 80),
    }))
  );

  const boundedText = buildBalancedDocumentExcerpt(params.extractedText, 18000);

  const res = await aiRouter.execute({
    provider: params.provider,
    model: params.model,
    responseFormat: 'json',
    maxTokens: 3000,
    timeoutMs: 40000,
    systemInstruction: `You extract filled course brief, curriculum, learning outcomes, assessment plan, and module learning content from an uploaded Word/PDF/text template into structured eStudy V2 JSON.
RULES:
1. Extract ONLY what the author wrote in the document. Ignore untouched [INSERT: ...] placeholders and benchmark Financial Literacy example text. Do NOT invent facts, legislation, accreditation codes, or pass marks. Leave missing fields empty or mark "To Be Confirmed" if written that way.
2. Put template-specific answers into "templateFieldValues" keyed by the matching field key from TEMPLATE FIELDS.
3. Extract modules into "suggestedModules" and explicit module content/scenarios/deliverables into "contentModules" when present.
4. Extract explicit assessment strategy, weightings, pass mark (if stated), diagnostics, practical tasks, and summative items into "assessments" when present.
5. Return ONLY valid JSON.`,
    prompt: `FILE: ${params.fileName}
TEMPLATE: ${params.template?.name || 'eStudy Master Course Generation Template v9.0'}
TEMPLATE FIELDS:
${JSON.stringify(templateFields, null, 2)}

DOCUMENT TEXT:
${boundedText}

Return JSON:
{
  "brief": {
    "title": "",
    "code": "",
    "industryDomain": "",
    "purpose": "",
    "workplaceProblem": "",
    "targetAudience": "",
    "targetJobRoles": "",
    "experienceLevel": "Intermediate",
    "prerequisites": "",
    "estimatedDuration": "",
    "language": "English (South African Context)",
    "learningRequirements": "",
    "subjectTopicsInput": "",
    "aiIntegrationMode": "optional",
    "aiIntegrationRequirements": ""
  },
  "templateFieldValues": {},
  "suggestedModules": [],
  "assessments": {
    "strategySummary": "",
    "passRequirementPercent": 70,
    "knowledgeWeightPercent": 50,
    "practicalWeightPercent": 50,
    "thresholdsConfirmed": false,
    "items": []
  },
  "contentModules": []
}`,
  });

  const parsed = extractAndParseJSON<any>(res.text);
  const cleanBrief: Partial<CourseBrief> = {};
  for (const [k, v] of Object.entries(parsed?.brief || {})) {
    if (typeof v === 'string' && v.trim() && !isPlaceholderValue(v)) {
      (cleanBrief as any)[k] = v.trim();
    }
  }
  const cleanFieldValues: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed?.templateFieldValues || {})) {
    if (typeof v === 'string' && v.trim() && !isPlaceholderValue(v)) {
      cleanFieldValues[k] = v.trim();
    }
  }
  const suggestedModules: CurriculumModulePlan[] = Array.isArray(parsed?.suggestedModules)
    ? parsed.suggestedModules
    : [];
  const rawAssess = parsed?.assessments && typeof parsed.assessments === 'object' ? parsed.assessments : {};
  const assessItems: AssessmentItem[] = Array.isArray(rawAssess.items) ? rawAssess.items : [];
  const assessments: Partial<AssessmentPlan> =
    assessItems.length > 0 || rawAssess.strategySummary
      ? {
          strategySummary: String(rawAssess.strategySummary || ''),
          passRequirementPercent: Number(rawAssess.passRequirementPercent) || 70,
          knowledgeWeightPercent: Number(rawAssess.knowledgeWeightPercent) || 50,
          practicalWeightPercent: Number(rawAssess.practicalWeightPercent) || 50,
          thresholdsConfirmed: Boolean(rawAssess.thresholdsConfirmed),
          items: assessItems,
          alignmentFlags: [],
          approval: { approved: false },
        }
      : {};
  const contentModules: GeneratedModuleContent[] = Array.isArray(parsed?.contentModules)
    ? parsed.contentModules
    : [];
  const content: Partial<LearningContentPlan> =
    contentModules.length > 0
      ? {
          modules: contentModules,
          generationHistory: [],
          approval: { approved: false },
        }
      : {};

  const populatedStages: WorkflowStage[] = [1];
  if (suggestedModules.length > 0) populatedStages.push(2);
  if ((assessments.items?.length || 0) > 0) populatedStages.push(4);
  if (contentModules.length > 0) populatedStages.push(5);

  return {
    mode: 'ai_assisted',
    matchedTemplateId: params.template?.id,
    matchedTemplateName: params.template?.name,
    brief: cleanBrief,
    templateFieldValues: cleanFieldValues,
    sources: [],
    suggestedModules,
    outcomes: {},
    assessments,
    content,
    populatedCount:
      Object.keys(cleanBrief).length +
      Object.keys(cleanFieldValues).length +
      suggestedModules.length +
      assessItems.length +
      contentModules.length,
    populatedStages,
  };
}
