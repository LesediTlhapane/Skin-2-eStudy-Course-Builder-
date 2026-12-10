import type { AIProvider, AiTaskComplexity } from '../../types.js';
import {
  GEMINI_DEFAULT_MODEL,
  PRIMARY_GROQ_MODEL,
  SECONDARY_GROQ_MODEL,
  isDeprecatedModelId,
  resolveGeminiModel,
} from './modelRegistry.js';

export type GeminiThinkingLevel = 'LOW' | 'MEDIUM' | 'HIGH';

export interface OperationRoutingPolicy {
  operation: string;
  complexity: AiTaskComplexity;
  stage: string;
  preferredProvider: 'gemini' | 'groq';
  fallbackProvider: 'gemini' | 'groq';
  geminiModel: string;
  geminiThinkingLevel: GeminiThinkingLevel;
  geminiMaxTokens: number;
  groqModel: string;
  maxTokens: number;
  reasoningEffort: 'low' | 'medium';
  cacheable: boolean;
  cacheTtlMs: number;
  promptVersion: string;
}

export const AI_PROMPT_VERSION = 'v2.4';

const TEN_MIN_MS = 10 * 60_000;
const THIRTY_MIN_MS = 30 * 60_000;

export const OPERATION_ROUTING_POLICIES: Record<string, OperationRoutingPolicy> = {
  // ---- LIGHTWEIGHT / FAST TASKS -> GROQ PREFERRED (GEMINI FALLBACK) ----
  'brief.analyse': {
    operation: 'brief.analyse',
    complexity: 'routine',
    stage: 'Stage 1',
    preferredProvider: 'groq',
    fallbackProvider: 'gemini',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 2400,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1600,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: THIRTY_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'source.analyse': {
    operation: 'source.analyse',
    complexity: 'routine',
    stage: 'Sources',
    preferredProvider: 'groq',
    fallbackProvider: 'gemini',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 2400,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1400,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: THIRTY_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'sources.analyse': {
    operation: 'sources.analyse',
    complexity: 'routine',
    stage: 'Sources',
    preferredProvider: 'groq',
    fallbackProvider: 'gemini',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 2400,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1400,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: THIRTY_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'curriculum.check_coverage': {
    operation: 'curriculum.check_coverage',
    complexity: 'routine',
    stage: 'Stage 2',
    preferredProvider: 'groq',
    fallbackProvider: 'gemini',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 2400,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1400,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: THIRTY_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'templates.extract': {
    operation: 'templates.extract',
    complexity: 'routine',
    stage: 'Stage 1',
    preferredProvider: 'groq',
    fallbackProvider: 'gemini',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 4096,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 2200,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: THIRTY_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'copilot.chat': {
    operation: 'copilot.chat',
    complexity: 'routine',
    stage: 'Copilot',
    preferredProvider: 'groq',
    fallbackProvider: 'gemini',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 2800,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1500,
    reasoningEffort: 'low',
    cacheable: false,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },

  // ---- RESOURCE-INTENSIVE / CORE COURSE GENERATION & QA -> GEMINI FLASH PRIMARY (GROQ FALLBACK) ----
  'improve.diagnose': {
    operation: 'improve.diagnose',
    complexity: 'targeted',
    stage: 'Stage 1',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'MEDIUM',
    geminiMaxTokens: 4096,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1800,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: THIRTY_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'templates.parse_filled': {
    operation: 'templates.parse_filled',
    complexity: 'complex',
    stage: 'Stage 1',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 6144,
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 3000,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: THIRTY_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'templates.expand_stubs': {
    operation: 'templates.expand_stubs',
    complexity: 'targeted',
    stage: 'Stage 5',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 4096,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1800,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'curriculum.propose': {
    operation: 'curriculum.propose',
    complexity: 'complex',
    stage: 'Stage 2',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'MEDIUM',
    geminiMaxTokens: 6144,
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 2800,
    reasoningEffort: 'medium',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'outcomes.generate': {
    operation: 'outcomes.generate',
    complexity: 'routine',
    stage: 'Stage 3',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 4096,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 2000,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'assessments.design': {
    operation: 'assessments.design',
    complexity: 'complex',
    stage: 'Stage 4',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'MEDIUM',
    geminiMaxTokens: 8192,
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 3000,
    reasoningEffort: 'medium',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'assessments.repair_item': {
    operation: 'assessments.repair_item',
    complexity: 'targeted',
    stage: 'Stage 4',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 2400,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1300,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'content.generate_module': {
    operation: 'content.generate_module',
    complexity: 'complex',
    stage: 'Stage 5',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'MEDIUM',
    geminiMaxTokens: 16384,
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 3200,
    reasoningEffort: 'medium',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'content.generate_module_scaffold': {
    operation: 'content.generate_module_scaffold',
    complexity: 'routine',
    stage: 'Stage 5',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 4096,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1600,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'content.generate_lesson': {
    operation: 'content.generate_lesson',
    complexity: 'complex',
    stage: 'Stage 5',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'MEDIUM',
    geminiMaxTokens: 8192,
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 2600,
    reasoningEffort: 'medium',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'content.generate_lesson_core': {
    operation: 'content.generate_lesson_core',
    complexity: 'complex',
    stage: 'Stage 5',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'MEDIUM',
    geminiMaxTokens: 8192,
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 2600,
    reasoningEffort: 'medium',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'content.generate_lesson_practice': {
    operation: 'content.generate_lesson_practice',
    complexity: 'targeted',
    stage: 'Stage 5',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 4096,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1700,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'content.generate_course_intro': {
    operation: 'content.generate_course_intro',
    complexity: 'routine',
    stage: 'Stage 5',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 3200,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1200,
    reasoningEffort: 'low',
    cacheable: false,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'content.part.scaffold': {
    operation: 'content.part.scaffold',
    complexity: 'routine',
    stage: 'Stage 5',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 3200,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1200,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'content.part.case_studies': {
    operation: 'content.part.case_studies',
    complexity: 'targeted',
    stage: 'Stage 5',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 4096,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1600,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'content.part.scenarios': {
    operation: 'content.part.scenarios',
    complexity: 'targeted',
    stage: 'Stage 5',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 4096,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1600,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'content.part.knowledge_checks': {
    operation: 'content.part.knowledge_checks',
    complexity: 'targeted',
    stage: 'Stage 5',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 3200,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1400,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'content.regenerate': {
    operation: 'content.regenerate',
    complexity: 'targeted',
    stage: 'Stage 5',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 6144,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1800,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'qa.evaluate': {
    operation: 'qa.evaluate',
    complexity: 'complex',
    stage: 'Stage 6',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 8192,
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 3200,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: THIRTY_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'qa.remediate': {
    operation: 'qa.remediate',
    complexity: 'targeted',
    stage: 'Stage 6',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 2400,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1600,
    reasoningEffort: 'low',
    cacheable: true,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'qa.optimize': {
    operation: 'qa.optimize',
    complexity: 'targeted',
    stage: 'Stage 6',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'LOW',
    geminiMaxTokens: 3200,
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1800,
    reasoningEffort: 'low',
    cacheable: false,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'copilot.draft_course': {
    operation: 'copilot.draft_course',
    complexity: 'complex',
    stage: 'Copilot',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'MEDIUM',
    geminiMaxTokens: 6144,
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 2600,
    reasoningEffort: 'medium',
    cacheable: false,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
  'templates.copilot_draft': {
    operation: 'templates.copilot_draft',
    complexity: 'complex',
    stage: 'Templates',
    preferredProvider: 'gemini',
    fallbackProvider: 'groq',
    geminiModel: GEMINI_DEFAULT_MODEL,
    geminiThinkingLevel: 'MEDIUM',
    geminiMaxTokens: 6144,
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 2600,
    reasoningEffort: 'medium',
    cacheable: false,
    cacheTtlMs: TEN_MIN_MS,
    promptVersion: AI_PROMPT_VERSION,
  },
};

function parseRoutingOverridesFromEnv(): Record<string, 'gemini' | 'groq'> {
  const raw = String(process.env.AI_ROUTING_OVERRIDES || '').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, 'gemini' | 'groq'> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === 'gemini' || v === 'groq') {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function getOperationRoutingPolicy(operation?: string): OperationRoutingPolicy {
  const key = String(operation || '').trim();
  const base: OperationRoutingPolicy =
    key && OPERATION_ROUTING_POLICIES[key]
      ? OPERATION_ROUTING_POLICIES[key]
      : {
          operation: key || 'general',
          complexity: 'routine',
          stage: 'General',
          preferredProvider: 'gemini',
          fallbackProvider: 'groq',
          geminiModel: GEMINI_DEFAULT_MODEL,
          geminiThinkingLevel: 'LOW',
          geminiMaxTokens: 4096,
          groqModel: SECONDARY_GROQ_MODEL,
          maxTokens: 2000,
          reasoningEffort: 'low',
          cacheable: true,
          cacheTtlMs: TEN_MIN_MS,
          promptVersion: AI_PROMPT_VERSION,
        };

  let preferredProvider = base.preferredProvider;
  const globalPrimary = String(process.env.AI_PRIMARY_PROVIDER || '').trim().toLowerCase();
  if (globalPrimary === 'groq' || globalPrimary === 'gemini') {
    preferredProvider = globalPrimary;
  }
  const overrides = parseRoutingOverridesFromEnv();
  if (key && overrides[key]) {
    preferredProvider = overrides[key];
  }

  let resolvedGeminiModel: string;
  try {
    resolvedGeminiModel = resolveGeminiModel();
  } catch {
    resolvedGeminiModel = base.geminiModel;
  }

  return {
    ...base,
    preferredProvider,
    fallbackProvider: preferredProvider === 'gemini' ? 'groq' : 'gemini',
    geminiModel: resolvedGeminiModel,
  };
}

export function getPreferredProviderForTask(
  operation?: string,
  taskCategory?: 'default' | 'long_form_content' | 'qa'
): 'gemini' | 'groq' {
  const key = String(operation || '').trim();
  if (key && OPERATION_ROUTING_POLICIES[key]) {
    return getOperationRoutingPolicy(key).preferredProvider;
  }
  if (taskCategory === 'long_form_content' || taskCategory === 'qa') {
    return 'gemini';
  }
  const globalPrimary = String(process.env.AI_PRIMARY_PROVIDER || '').trim().toLowerCase();
  if (globalPrimary === 'groq') return 'groq';
  return 'gemini';
}

export function resolveRoutedRequestParams(params: {
  operation?: string;
  provider: AIProvider;
  requestedModel?: string;
  routingMode?: 'smart' | 'manual';
  maxTokens?: number;
  reasoningEffort?: 'none' | 'default' | 'low' | 'medium' | 'high';
  thinkingLevel?: GeminiThinkingLevel;
}): {
  model: string | undefined;
  maxTokens: number | undefined;
  reasoningEffort: 'none' | 'default' | 'low' | 'medium' | 'high' | undefined;
  thinkingLevel: GeminiThinkingLevel | undefined;
  policy: OperationRoutingPolicy;
} {
  const policy = getOperationRoutingPolicy(params.operation);
  const rawReqModel = String(params.requestedModel || '').trim();
  const isAutoModel = !rawReqModel || rawReqModel.toLowerCase() === 'auto';

  let resolvedModel: string | undefined = isAutoModel ? undefined : rawReqModel;

  if (params.provider === 'groq') {
    const hasExplicitOperation = Boolean(params.operation?.trim());
    const isExplicitManual =
      params.routingMode === 'manual' &&
      !isAutoModel &&
      !isDeprecatedModelId(rawReqModel);

    // Strip Gemini model IDs if a request routed or failed over to Groq
    const isForeignGeminiModel = /^gemini-/i.test(rawReqModel);
    if (isForeignGeminiModel) {
      resolvedModel = policy.groqModel;
    } else if (!isExplicitManual && (hasExplicitOperation || isAutoModel)) {
      const isCustomThirdModel =
        !isAutoModel &&
        rawReqModel !== PRIMARY_GROQ_MODEL &&
        rawReqModel !== SECONDARY_GROQ_MODEL;
      resolvedModel = isCustomThirdModel ? rawReqModel : policy.groqModel;
    }
  } else if (params.provider === 'gemini') {
    const isExplicitManual =
      params.routingMode === 'manual' &&
      !isAutoModel &&
      !isDeprecatedModelId(rawReqModel);
    // Strip Groq model IDs (e.g. openai/gpt-oss-120b, llama-*, qwen/*) if routed/failed over to Gemini
    const isForeignGroqModel =
      rawReqModel.includes('/') ||
      /^(?:llama-|qwen|mixtral|gemma)/i.test(rawReqModel);
    if (isForeignGroqModel || isAutoModel || (!isExplicitManual && !isDeprecatedModelId(rawReqModel))) {
      resolvedModel = policy.geminiModel;
    }
  }

  let maxTokens: number | undefined;
  if (params.provider === 'gemini') {
    const policyCap = policy.geminiMaxTokens;
    maxTokens =
      typeof params.maxTokens === 'number' && params.maxTokens > 0
        ? Math.max(params.maxTokens, Math.min(policyCap, 8192))
        : policyCap;
  } else {
    maxTokens =
      typeof params.maxTokens === 'number' && params.maxTokens > 0
        ? params.operation
          ? Math.min(params.maxTokens, policy.maxTokens + 800)
          : params.maxTokens
        : params.operation
        ? policy.maxTokens
        : undefined;
  }

  const reasoningEffort =
    params.reasoningEffort || (params.operation ? policy.reasoningEffort : undefined);
  const thinkingLevel =
    params.provider === 'gemini'
      ? params.thinkingLevel || policy.geminiThinkingLevel
      : undefined;

  return {
    model: resolvedModel,
    maxTokens,
    reasoningEffort,
    thinkingLevel,
    policy,
  };
}
