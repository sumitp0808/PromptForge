import { throwIfAborted } from '../llm/clock.js';
import type { LlmGateway } from '../llm/llmGateway.js';
import type { CallOptions } from '../llm/types.js';
import { proposeVariants } from './proposeVariants.js';
import type { PromptVariant } from './proposeVariants.js';
import { runEval } from './runEval.js';
import type { EvalResult, EvalSuite, OptimizationPhase } from './types.js';

export type ScoredVariant = PromptVariant & { result: EvalResult };

export type OptimizationRoundResult = {
  prompt: string;
  result: EvalResult;
  candidates: ScoredVariant[];
};

export async function runOptimizationRound(
  currentPrompt: string,
  optimization: EvalSuite,
  currentResult: EvalResult,
  gateway: Pick<LlmGateway, 'generateMeta' | 'generateTarget'>,
  opts?: CallOptions,
  onPhase?: (phase: OptimizationPhase) => void,
): Promise<OptimizationRoundResult> {
  throwIfAborted(opts?.signal);
  onPhase?.('meta_proposal');
  const variants = await proposeVariants(currentPrompt, optimization, currentResult, gateway.generateMeta.bind(gateway), opts);
  throwIfAborted(opts?.signal);

  const candidates: ScoredVariant[] = [];
  let selected = { prompt: currentPrompt, result: currentResult };

  for (const variant of variants) {
    onPhase?.('variant_scoring');
    const result = await runEval(gateway, optimization, variant.prompt, opts);
    throwIfAborted(opts?.signal);
    candidates.push({ ...variant, result });
    if (result.score > selected.result.score) {
      selected = { prompt: variant.prompt, result };
    }
  }

  return { ...selected, candidates };
}
