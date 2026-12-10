import type { AttemptBudget } from './attemptBudget.js';
import type { RunAccounting } from './runAccounting.js';

export type LlmRequest = {
  model: string;
  prompt: string;
  system?: string;
  temperature?: number;
  maxOutputTokens?: number;
  // Real providers map 'json' to vendor JSON mode. The mock ignores it.
  responseFormat?: 'text' | 'json';
};

export type LlmUsage = {
  inputTokens: number;
  outputTokens: number;
};

export type LlmResponse = {
  text: string;
  model: string;
  usage: LlmUsage;
  usageIncomplete?: true;
};

export type CallOptions = {
  signal?: AbortSignal;
  targetAttemptBudget?: AttemptBudget;
  accounting?: RunAccounting;
};

export interface LlmProvider {
  readonly name: string;
  generate(req: LlmRequest, opts?: CallOptions): Promise<LlmResponse>;
}

// Rough estimate used only by the mock.
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
