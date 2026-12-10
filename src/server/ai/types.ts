import type { AIProvider } from '../../types.js';

export interface AIRequest {
  provider?: AIProvider;
  model?: string;
  operation?: string;
  routingMode?: 'smart' | 'manual';
  taskCategory?: 'default' | 'long_form_content' | 'qa';
  preferBackupModel?: boolean;
  failedPrimaryModel?: string;
  bypassCache?: boolean;
  systemInstruction?: string;
  prompt: string;
  responseFormat?: 'json' | 'text';
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  reasoningEffort?: 'none' | 'default' | 'low' | 'medium' | 'high';
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
}

export interface AIResponse {
  text: string;
  provider: AIProvider;
  model: string;
  finishReason?: string;
  failoverUsed?: boolean;
  failoverFrom?: AIProvider;
  cacheHit?: boolean;
  tokenSource?: 'provider_reported' | 'estimated';
  triedModels?: string[];
  durationMs: number;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
}

export interface AIProviderAdapter {
  provider: AIProvider;
  name: string;
  isConfigured(): boolean;
  getKeyCount(): number;
  execute(request: AIRequest): Promise<AIResponse>;
}

