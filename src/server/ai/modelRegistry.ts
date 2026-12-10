import type { AIModelMeta, AIProvider } from '../../types.js';
import { hasIndependentBackupConfigured } from './backupProvider.js';

const GROQ_PLACEHOLDER_KEYS = new Set([
  'MY_GROQ_API_KEY',
  'MY_SECOND_GROQ_API_KEY',
  'MY_THIRD_GROQ_API_KEY',
  'MY_BACKUP_GROQ_API_KEY',
  'YOUR_GROQ_API_KEY',
]);

export function getGroqApiKeys(): string[] {
  const rawSources = [
    process.env.GROQ_API_KEY,
    process.env.GROQ_API_KEY_2,
    process.env.GROQ_API_KEY_3,
    process.env.GROQ_API_KEY_4,
    process.env.GROQ_API_KEY_5,
    process.env.GROQ_BACKUP_API_KEY,
    process.env.GROQ_API_KEY_BACKUP,
    process.env.GROQ_API_KEYS,
  ];
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawSources) {
    if (!raw || typeof raw !== 'string') continue;
    const parts = raw
      .split(/[,;\s]+/)
      .map(s => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      if (part.length > 10 && !GROQ_PLACEHOLDER_KEYS.has(part) && !seen.has(part)) {
        seen.add(part);
        keys.push(part);
      }
    }
  }
  const misplacedModelEnvValues = [
    process.env.GROQ_PRIMARY_MODEL,
    process.env.GROQ_SECONDARY_MODEL,
    process.env.GROQ_BACKUP_MODEL,
  ];
  for (const raw of misplacedModelEnvValues) {
    if (!raw || typeof raw !== 'string') continue;
    const trimmed = raw.trim().replace(/^["'](.*)["']$/, '$1').trim();
    if (/^gsk_[A-Za-z0-9_-]{8,}$/i.test(trimmed) && !GROQ_PLACEHOLDER_KEYS.has(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      keys.push(trimmed);
    }
  }
  return keys;
}

export const PRIMARY_GROQ_MODEL = 'openai/gpt-oss-120b';
export const SECONDARY_GROQ_MODEL = 'openai/gpt-oss-20b';
export const GEMINI_DEFAULT_MODEL = 'gemini-3.8-flash';

export const DEPRECATED_GROQ_MODELS = new Set<string>([
  'llama-3.1-8b-instant',
]);

export const DEPRECATED_GEMINI_MODELS = new Set<string>([
  'gemini-1.5-pro',
  'gemini-1.5-flash',
  'gemini-1.5-flash-8b',
  'gemini-2.0-flash',
  'gemini-2.0-flash-exp',
  'gemini-2.0-flash-lite',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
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
    id: GEMINI_DEFAULT_MODEL,
    provider: 'gemini',
    displayName: 'Gemini 3.8 Flash (Gemini Flash Primary)',
    description:
      'Primary free-tier Google Gemini Flash model for full course generation, detailed lessons, assessments, Stage 4/5 repairs, and 12-dimension QA with 1M context.',
    contextWindow: 1048576,
    enabledForCourseGeneration: true,
    enabledForCopilot: true,
    isDefault: true,
    recommendedBadge: 'Primary (Gemini Flash)',
  },
  {
    id: PRIMARY_GROQ_MODEL,
    provider: 'groq',
    displayName: 'GPT OSS 120B (Groq Secondary)',
    description:
      'High-capability 120B reasoning model on Groq LPU used for complex fallback and structured synthesis.',
    contextWindow: 131072,
    enabledForCourseGeneration: true,
    enabledForCopilot: true,
    isDefault: false,
    recommendedBadge: 'Groq High-Capability',
  },
  {
    id: SECONDARY_GROQ_MODEL,
    provider: 'groq',
    displayName: 'GPT OSS 20B (Groq Fast / Lightweight)',
    description:
      'Low-latency 20B Groq model for lightweight Copilot tasks, quick rewrites, brief analysis, and fast failover.',
    contextWindow: 131072,
    enabledForCourseGeneration: true,
    enabledForCopilot: true,
    recommendedBadge: 'Secondary / Lightweight',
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
    id: 'qwen/qwen3.8-27b',
    provider: 'groq',
    displayName: 'Qwen 3.8 27B (Groq Separate Quota)',
    description:
      'Active 27B reasoning and structured JSON model on Groq with its own quota pool.',
    contextWindow: 131072,
    enabledForCourseGeneration: true,
    enabledForCopilot: true,
    recommendedBadge: 'Quota Failover',
  },
];

const VALID_GROQ_MODEL_IDS = new Set([
  ...STATIC_MODEL_REGISTRY.filter(m => m.provider === 'groq').map(m => m.id),
  'qwen/qwen3-32b',
]);

export function isDeprecatedModelId(modelId?: string | null): boolean {
  const normalized = String(modelId || '').trim();
  if (!normalized) return false;
  return (
    DEPRECATED_GROQ_MODELS.has(normalized) ||
    DEPRECATED_GEMINI_MODELS.has(normalized) ||
    /^gemini-(?:1\.5|2\.0|2\.5)-/i.test(normalized)
  );
}

let warnedGeminiSecretInModelEnv = false;

export function resolveGeminiModel(): string {
  const explicitPrimary = normalizeEnvModelValue(
    process.env.GEMINI_MODEL || process.env.GEMINI_FLASH_MODEL
  );
  if (explicitPrimary) {
    if (looksLikeApiKeyOrSecret(explicitPrimary)) {
      if (!warnedGeminiSecretInModelEnv) {
        warnedGeminiSecretInModelEnv = true;
        console.warn(
          `[modelRegistry] GEMINI_MODEL appears to contain an API key instead of a model ID; falling back to "${GEMINI_DEFAULT_MODEL}".`
        );
      }
      return GEMINI_DEFAULT_MODEL;
    }
    if (isDeprecatedModelId(explicitPrimary)) {
      throw new InvalidModelConfigError(
        `Invalid GEMINI_MODEL configuration ("${explicitPrimary}"). Model is deprecated; configure "${GEMINI_DEFAULT_MODEL}".`,
        explicitPrimary
      );
    }
    if (!/^[a-z0-9][a-z0-9._-]{2,80}$/i.test(explicitPrimary)) {
      throw new InvalidModelConfigError(
        `Invalid GEMINI_MODEL configuration ("${explicitPrimary}"). Configure a valid Gemini Flash model such as "${GEMINI_DEFAULT_MODEL}".`,
        explicitPrimary
      );
    }
    return explicitPrimary;
  }

  const legacyBackup = normalizeEnvModelValue(process.env.GEMINI_BACKUP_MODEL);
  if (!legacyBackup) return GEMINI_DEFAULT_MODEL;
  if (looksLikeApiKeyOrSecret(legacyBackup) || isDeprecatedModelId(legacyBackup)) {
    return GEMINI_DEFAULT_MODEL;
  }
  return legacyBackup;
}

export function isValidRegisteredModel(provider: AIProvider, modelId?: string | null): boolean {
  const normalized = String(modelId || '').trim();
  if (!normalized) return false;
  if (isDeprecatedModelId(normalized)) return false;
  if (provider === 'groq') {
    return VALID_GROQ_MODEL_IDS.has(normalized);
  }
  return /^[a-z0-9][a-z0-9._-]{2,80}$/i.test(normalized);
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
    /^AQ\.[A-Za-z0-9_-]{12,}$/.test(v) ||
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
  const primary =
    provider === 'groq'
      ? resolvePrimaryGroqModel()
      : provider === 'gemini'
      ? resolveGeminiModel()
      : String(requestedModel || '').trim();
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
      provider === 'gemini'
        ? `Gemini model "${candidate}" is deprecated. Select "${GEMINI_DEFAULT_MODEL}".`
        : `Model "${candidate}" is deprecated and no longer supported on standard Groq developer-tier access. Select "${PRIMARY_GROQ_MODEL}" (primary) or "${SECONDARY_GROQ_MODEL}" (secondary).`,
      candidate
    );
  }
  if (provider === 'groq' && !VALID_GROQ_MODEL_IDS.has(candidate)) {
    throw new InvalidModelConfigError(
      `Invalid Groq model configuration: "${candidate}" is not a supported model. Use "${PRIMARY_GROQ_MODEL}" or "${SECONDARY_GROQ_MODEL}".`,
      candidate
    );
  }
  if (provider === 'gemini' && !/^[a-z0-9][a-z0-9._-]{2,80}$/i.test(candidate)) {
    throw new InvalidModelConfigError(
      `Invalid Gemini model configuration: "${candidate}" is not a valid Gemini model ID. Use "${GEMINI_DEFAULT_MODEL}".`,
      candidate
    );
  }
  return candidate;
}

export const HIGH_TPM_GROQ_FALLBACK_MODELS = [
  'qwen/qwen3.8-27b',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'llama-3.3-70b-versatile',
] as const;

export function getGroqBackupModels(excludeModel?: string): string[] {
  const secondary = resolveSecondaryGroqModel();
  const excluded = excludeModel?.trim();
  const ordered = Array.from(
    new Set([secondary, SECONDARY_GROQ_MODEL, PRIMARY_GROQ_MODEL])
  ).filter(id => !isDeprecatedModelId(id) && (!excluded || id !== excluded));
  return ordered;
}

export function getHighTpmGroqFallbackModels(excludeModels: Iterable<string> = []): string[] {
  const excluded = new Set(Array.from(excludeModels).map(m => m.trim()).filter(Boolean));
  return HIGH_TPM_GROQ_FALLBACK_MODELS.filter(
    id => !isDeprecatedModelId(id) && !excluded.has(id)
  );
}

export function getRegisteredModels(provider?: AIProvider): AIModelMeta[] {
  if (provider) {
    return STATIC_MODEL_REGISTRY.filter(m => m.provider === provider);
  }
  return STATIC_MODEL_REGISTRY;
}

export function getDefaultModelForProvider(provider: AIProvider): string {
  if (provider === 'gemini') {
    return resolveGeminiModel();
  }
  return resolvePrimaryGroqModel();
}

export function getBackupModelForProvider(
  provider: AIProvider,
  excludeModel?: string
): string {
  if (provider === 'gemini') {
    return resolveGeminiModel();
  }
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
