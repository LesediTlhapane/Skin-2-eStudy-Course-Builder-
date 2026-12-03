import type { AIModelMeta, AIProvider } from '../../types.js';
import { getGroqApiKeys } from './groqProvider.js';
import { hasIndependentBackupConfigured } from './backupProvider.js';

export const PRIMARY_GROQ_MODEL = 'openai/gpt-oss-120b';
export const SECONDARY_GROQ_MODEL = 'openai/gpt-oss-20b';

export const DEPRECATED_GROQ_MODELS = new Set<string>([
  'llama-3.1-8b-instant',
]);

export class InvalidModelConfigError extends Error {
  status = 400;
  code = 'AI_INVALID_MODEL_CONFIG';
  retryable = false;
  invalidModel: string;

  constructor(message: string, invalidModel = '') {
    super(message);
    this.name = 'InvalidModelConfigError';
    this.invalidModel = invalidModel;
  }
}

export const STATIC_MODEL_REGISTRY: AIModelMeta[] = [
  {
    id: PRIMARY_GROQ_MODEL,
    provider: 'groq',
    displayName: 'GPT OSS 120B (Groq Primary)',
    description:
      'Primary high-capability 120B reasoning model on Groq LPU with 128k context and structured JSON support.',
    contextWindow: 131072,
    enabledForCourseGeneration: true,
    enabledForCopilot: true,
    isDefault: true,
    recommendedBadge: 'Primary (Groq Default)',
  },
  {
    id: SECONDARY_GROQ_MODEL,
    provider: 'groq',
    displayName: 'GPT OSS 20B (Groq Secondary)',
    description:
      'Low-latency 20B secondary Groq model used as fast failover and for quick edits.',
    contextWindow: 131072,
    enabledForCourseGeneration: true,
    enabledForCopilot: true,
    recommendedBadge: 'Secondary / Backup',
  },
  {
    id: 'llama-3.3-70b-versatile',
    provider: 'groq',
    displayName: 'Llama 3.3 70B Versatile (Groq)',
    description:
      'General-purpose 70B model on Groq LPU with 128k context window.',
    contextWindow: 131072,
    enabledForCourseGeneration: true,
    enabledForCopilot: true,
  },
  {
    id: 'meta-llama/llama-4-scout-17b-16e-instruct',
    provider: 'groq',
    displayName: 'Llama 4 Scout 17B (Groq High-TPM)',
    description:
      'High-TPM (30K TPM) model on Groq LPU for structured authoring and rapid generation.',
    contextWindow: 131072,
    enabledForCourseGeneration: true,
    enabledForCopilot: true,
  },
  {
    id: 'qwen/qwen3-32b',
    provider: 'groq',
    displayName: 'Qwen 3 32B (Groq)',
    description:
      'Fast 32B reasoning and structured JSON model on Groq LPU.',
    contextWindow: 131072,
    enabledForCourseGeneration: true,
    enabledForCopilot: true,
  },
];

const VALID_GROQ_MODEL_IDS = new Set(STATIC_MODEL_REGISTRY.map(m => m.id));

export function isDeprecatedModelId(modelId?: string | null): boolean {
  const normalized = String(modelId || '').trim();
  if (!normalized) return false;
  return DEPRECATED_GROQ_MODELS.has(normalized);
}

export function isValidRegisteredModel(provider: AIProvider, modelId?: string | null): boolean {
  const normalized = String(modelId || '').trim();
  if (!normalized) return false;
  if (isDeprecatedModelId(normalized)) return false;
  if (provider === 'groq') {
    return VALID_GROQ_MODEL_IDS.has(normalized);
  }
  return normalized.length > 0;
}

function normalizeEnvModelValue(raw?: string | null): string {
  return String(raw || '')
    .trim()
    .replace(/^["'](.*)["']$/, '$1')
    .trim();
}

export function looksLikeApiKeyOrSecret(value?: string | null): boolean {
  const v = normalizeEnvModelValue(value);
  if (!v) return false;
  return (
    /^gsk_[A-Za-z0-9_-]{8,}$/i.test(v) ||
    /^AIza[A-Za-z0-9_-]{8,}$/.test(v) ||
    /^sk-[A-Za-z0-9_-]{12,}$/i.test(v) ||
    /^sb_[A-Za-z0-9_-]{8,}$/i.test(v)
  );
}

let warnedPrimarySecretInModelEnv = false;
let warnedSecondarySecretInModelEnv = false;

export function resolvePrimaryGroqModel(): string {
  const envPrimary = normalizeEnvModelValue(process.env.GROQ_PRIMARY_MODEL);
  if (!envPrimary) return PRIMARY_GROQ_MODEL;
  if (looksLikeApiKeyOrSecret(envPrimary)) {
    if (!warnedPrimarySecretInModelEnv) {
      warnedPrimarySecretInModelEnv = true;
      console.warn(
        `[modelRegistry] GROQ_PRIMARY_MODEL appears to contain an API key instead of a model ID; falling back to "${PRIMARY_GROQ_MODEL}".`
      );
    }
    return PRIMARY_GROQ_MODEL;
  }
  if (isDeprecatedModelId(envPrimary) || !VALID_GROQ_MODEL_IDS.has(envPrimary)) {
    throw new InvalidModelConfigError(
      `Invalid GROQ_PRIMARY_MODEL configuration ("${envPrimary}"). Model is deprecated or unsupported; configure "${PRIMARY_GROQ_MODEL}".`,
      envPrimary
    );
  }
  return envPrimary;
}

export function resolveSecondaryGroqModel(): string {
  const candidates = [
    normalizeEnvModelValue(process.env.GROQ_SECONDARY_MODEL),
    normalizeEnvModelValue(process.env.GROQ_BACKUP_MODEL),
  ].filter(Boolean);

  for (const envBackup of candidates) {
    if (looksLikeApiKeyOrSecret(envBackup)) {
      if (!warnedSecondarySecretInModelEnv) {
        warnedSecondarySecretInModelEnv = true;
        console.warn(
          `[modelRegistry] GROQ_BACKUP_MODEL appears to contain an API key instead of a model ID; falling back to "${SECONDARY_GROQ_MODEL}".`
        );
      }
      continue;
    }
    if (isDeprecatedModelId(envBackup) || !VALID_GROQ_MODEL_IDS.has(envBackup)) {
      throw new InvalidModelConfigError(
        `Invalid GROQ_BACKUP_MODEL configuration ("${envBackup}"). Model is deprecated or unsupported; configure "${SECONDARY_GROQ_MODEL}".`,
        envBackup
      );
    }
    return envBackup;
  }

  return SECONDARY_GROQ_MODEL;
}

export function validateModelSelection(provider: AIProvider, requestedModel?: string): string {
  const primary = provider === 'groq' ? resolvePrimaryGroqModel() : String(requestedModel || '').trim();
  if (provider === 'groq') {
    // Also validate backup env var so misconfigured env surfaces cleanly rather than silently failing later
    resolveSecondaryGroqModel();
  }
  const candidate = requestedModel?.trim();
  if (!candidate) {
    return primary;
  }
  if (isDeprecatedModelId(candidate)) {
    throw new InvalidModelConfigError(
      `Model "${candidate}" is deprecated and no longer supported on standard Groq developer-tier access. Select "${PRIMARY_GROQ_MODEL}" (primary) or "${SECONDARY_GROQ_MODEL}" (secondary).`,
      candidate
    );
  }
  if (provider === 'groq' && !VALID_GROQ_MODEL_IDS.has(candidate)) {
    throw new InvalidModelConfigError(
      `Invalid Groq model configuration: "${candidate}" is not a supported model. Use "${PRIMARY_GROQ_MODEL}" or "${SECONDARY_GROQ_MODEL}".`,
      candidate
    );
  }
  return candidate;
}

export function getGroqBackupModels(excludeModel?: string): string[] {
  const secondary = resolveSecondaryGroqModel();
  const excluded = excludeModel?.trim();
  const ordered = Array.from(
    new Set([secondary, SECONDARY_GROQ_MODEL, PRIMARY_GROQ_MODEL])
  ).filter(id => !isDeprecatedModelId(id) && (!excluded || id !== excluded));
  return ordered;
}

export function getRegisteredModels(_provider?: AIProvider): AIModelMeta[] {
  return STATIC_MODEL_REGISTRY;
}

export function getDefaultModelForProvider(_provider: AIProvider): string {
  return resolvePrimaryGroqModel();
}

export function getBackupModelForProvider(
  _provider: AIProvider,
  excludeModel?: string
): string {
  const backups = getGroqBackupModels(excludeModel);
  if (backups.length > 0) return backups[0];
  return SECONDARY_GROQ_MODEL;
}

export function checkKeysConfigured() {
  const groqKeys = getGroqApiKeys();
  const backupStatus = hasIndependentBackupConfigured();
  return {
    groq: groqKeys.length > 0,
    groqKeyCount: groqKeys.length,
    gemini: backupStatus.gemini,
    openai: backupStatus.openai,
    hasIndependentBackup: backupStatus.any,
  };
}
