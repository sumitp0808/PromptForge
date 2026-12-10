import { throwIfAborted } from '../llm/clock.js';
import type { LlmGateway } from '../llm/llmGateway.js';
import type { CallOptions } from '../llm/types.js';
import { runEval } from './runEval.js';
import { runOptimizationRound } from './runOptimizationRound.js';
import type { OptimizationRoundResult } from './runOptimizationRound.js';
import { splitEvalSuite } from './splitEvalSuite.js';
import type { EvalResult, EvalSuite, OptimizationPhase, SplitMembership } from './types.js';

type SplitResults = { optimization: EvalResult; heldOut: EvalResult };

export type OptimizationResult = {
  prompt: string;
  rounds: OptimizationRoundResult[];
  baseline: SplitResults;
  winner: SplitResults;
  heldOutDifference: number;
  splitMembership: SplitMembership;
};

export async function runOptimization(
  suite: EvalSuite,
  baselinePrompt: string,
  seed: string | number,
  gateway: Pick<LlmGateway, 'generateTarget' | 'generateMeta'>,
  opts?: CallOptions,
  maxRounds = 4,
  onPhase?: (phase: OptimizationPhase) => void,
): Promise<OptimizationResult> {
  if (!Number.isInteger(maxRounds) || maxRounds < 0 || maxRounds > 4) {
    throw new RangeError('maxRounds must be an integer from 0 to 4.');
  }

  const signal = opts?.signal;
  throwIfAborted(signal);
  const { optimization, heldOut } = splitEvalSuite(suite, seed);

  async function evaluate(split: EvalSuite, prompt: string): Promise<EvalResult> {
    const result = await runEval(gateway, split, prompt, opts);
    throwIfAborted(signal);
    return result;
  }

  onPhase?.('baseline_scoring');
  const baselineOptimization = await evaluate(optimization, baselinePrompt);
  let winnerPrompt = baselinePrompt;
  let winnerOptimization = baselineOptimization;
  const rounds: OptimizationRoundResult[] = [];

  for (let index = 0; index < maxRounds && winnerOptimization.score < 1; index++) {
    const round = await runOptimizationRound(winnerPrompt, optimization, winnerOptimization, gateway, opts, onPhase);
    rounds.push(round);
    if (round.result.score <= winnerOptimization.score) break;
    winnerPrompt = round.prompt;
    winnerOptimization = round.result;
  }

  onPhase?.('held_out_comparison');
  const baselineHeldOut = await evaluate(heldOut, baselinePrompt);
  const winnerHeldOut = winnerPrompt === baselinePrompt ? baselineHeldOut : await evaluate(heldOut, winnerPrompt);

  return {
    prompt: winnerPrompt,
    rounds,
    baseline: { optimization: baselineOptimization, heldOut: baselineHeldOut },
    winner: { optimization: winnerOptimization, heldOut: winnerHeldOut },
    heldOutDifference: winnerHeldOut.score - baselineHeldOut.score,
    splitMembership: {
      optimization: optimization.cases.map(({ id }) => id),
      heldOut: heldOut.cases.map(({ id }) => id),
    },
  };
}
