import type { AIProvider, AiTaskComplexity } from '../../types.js';
import {
  PRIMARY_GROQ_MODEL,
  SECONDARY_GROQ_MODEL,
  isDeprecatedModelId,
} from './modelRegistry.js';

export interface OperationRoutingPolicy {
  operation: string;
  complexity: AiTaskComplexity;
  stage: string;
  groqModel: string;
  maxTokens: number;
  reasoningEffort: 'low' | 'medium';
}

export const OPERATION_ROUTING_POLICIES: Record<string, OperationRoutingPolicy> = {
  'brief.analyse': {
    operation: 'brief.analyse',
    complexity: 'routine',
    stage: 'Stage 1',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1600,
    reasoningEffort: 'low',
  },
  'source.analyse': {
    operation: 'source.analyse',
    complexity: 'routine',
    stage: 'Sources',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1400,
    reasoningEffort: 'low',
  },
  'improve.diagnose': {
    operation: 'improve.diagnose',
    complexity: 'targeted',
    stage: 'Stage 1',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1800,
    reasoningEffort: 'low',
  },
  'templates.extract': {
    operation: 'templates.extract',
    complexity: 'routine',
    stage: 'Stage 1',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 2200,
    reasoningEffort: 'low',
  },
  'templates.expand_stubs': {
    operation: 'templates.expand_stubs',
    complexity: 'targeted',
    stage: 'Stage 5',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1800,
    reasoningEffort: 'low',
  },
  'curriculum.propose': {
    operation: 'curriculum.propose',
    complexity: 'complex',
    stage: 'Stage 2',
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 2800,
    reasoningEffort: 'medium',
  },
  'curriculum.check_coverage': {
    operation: 'curriculum.check_coverage',
    complexity: 'routine',
    stage: 'Stage 2',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1400,
    reasoningEffort: 'low',
  },
  'outcomes.generate': {
    operation: 'outcomes.generate',
    complexity: 'routine',
    stage: 'Stage 3',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 2000,
    reasoningEffort: 'low',
  },
  'assessments.design': {
    operation: 'assessments.design',
    complexity: 'complex',
    stage: 'Stage 4',
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 3000,
    reasoningEffort: 'medium',
  },
  'assessments.repair_item': {
    operation: 'assessments.repair_item',
    complexity: 'targeted',
    stage: 'Stage 4',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1300,
    reasoningEffort: 'low',
  },
  'content.generate_lesson_core': {
    operation: 'content.generate_lesson_core',
    complexity: 'complex',
    stage: 'Stage 5',
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 2600,
    reasoningEffort: 'medium',
  },
  'content.generate_lesson_practice': {
    operation: 'content.generate_lesson_practice',
    complexity: 'targeted',
    stage: 'Stage 5',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1700,
    reasoningEffort: 'low',
  },
  'content.generate_course_intro': {
    operation: 'content.generate_course_intro',
    complexity: 'routine',
    stage: 'Stage 5',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1200,
    reasoningEffort: 'low',
  },
  'content.part.scaffold': {
    operation: 'content.part.scaffold',
    complexity: 'routine',
    stage: 'Stage 5',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1200,
    reasoningEffort: 'low',
  },
  'content.part.case_studies': {
    operation: 'content.part.case_studies',
    complexity: 'targeted',
    stage: 'Stage 5',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1600,
    reasoningEffort: 'low',
  },
  'content.part.scenarios': {
    operation: 'content.part.scenarios',
    complexity: 'targeted',
    stage: 'Stage 5',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1600,
    reasoningEffort: 'low',
  },
  'content.part.knowledge_checks': {
    operation: 'content.part.knowledge_checks',
    complexity: 'targeted',
    stage: 'Stage 5',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1400,
    reasoningEffort: 'low',
  },
  'content.regenerate': {
    operation: 'content.regenerate',
    complexity: 'targeted',
    stage: 'Stage 5',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1800,
    reasoningEffort: 'low',
  },
  'qa.evaluate': {
    operation: 'qa.evaluate',
    complexity: 'complex',
    stage: 'Stage 6',
    groqModel: PRIMARY_GROQ_MODEL,
    maxTokens: 3200,
    reasoningEffort: 'medium',
  },
  'qa.remediate': {
    operation: 'qa.remediate',
    complexity: 'targeted',
    stage: 'Stage 6',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 2000,
    reasoningEffort: 'low',
  },
  'copilot.chat': {
    operation: 'copilot.chat',
    complexity: 'routine',
    stage: 'Copilot',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 1500,
    reasoningEffort: 'low',
  },
};

export function getOperationRoutingPolicy(operation?: string): OperationRoutingPolicy {
  const key = String(operation || '').trim();
  if (key && OPERATION_ROUTING_POLICIES[key]) {
    return OPERATION_ROUTING_POLICIES[key];
  }
  return {
    operation: key || 'general',
    complexity: 'routine',
    stage: 'General',
    groqModel: SECONDARY_GROQ_MODEL,
    maxTokens: 2000,
    reasoningEffort: 'low',
  };
}

export function resolveRoutedRequestParams(params: {
  operation?: string;
  provider: AIProvider;
  requestedModel?: string;
  routingMode?: 'smart' | 'manual';
  maxTokens?: number;
  reasoningEffort?: 'none' | 'default' | 'low' | 'medium' | 'high';
}): {
  model: string | undefined;
  maxTokens: number | undefined;
  reasoningEffort: 'none' | 'default' | 'low' | 'medium' | 'high' | undefined;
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

    if (!isExplicitManual && (hasExplicitOperation || isAutoModel)) {
      const isCustomThirdModel =
        !isAutoModel &&
        rawReqModel !== PRIMARY_GROQ_MODEL &&
        rawReqModel !== SECONDARY_GROQ_MODEL;
      resolvedModel = isCustomThirdModel ? rawReqModel : policy.groqModel;
    }
  }

  const maxTokens =
    typeof params.maxTokens === 'number' && params.maxTokens > 0
      ? params.operation
        ? Math.min(params.maxTokens, policy.maxTokens + 800)
        : params.maxTokens
      : params.operation
      ? policy.maxTokens
      : undefined;

  const reasoningEffort = params.reasoningEffort || (params.operation ? policy.reasoningEffort : undefined);

  return {
    model: resolvedModel,
    maxTokens,
    reasoningEffort,
    policy,
  };
}
