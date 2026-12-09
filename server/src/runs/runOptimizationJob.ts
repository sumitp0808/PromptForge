import type { EvalSuiteStore } from '../eval/evalSuiteStore.js';
import { runOptimization } from '../eval/runOptimization.js';
import { AttemptBudget } from '../llm/attemptBudget.js';
import { throwIfAborted } from '../llm/clock.js';
import { isLlmError } from '../llm/errors.js';
import type { LlmGateway } from '../llm/llmGateway.js';
import type { CallOptions } from '../llm/types.js';
import type { OptimizationSummary, RunFailureCode, RunRecord, RunStore } from './runStore.js';

export type RunOptimizationJobDependencies = Pick<RunStore,
  'claimOptimization' | 'completeOptimization' | 'failOptimization'> & {
  getSuiteById: EvalSuiteStore['getById'];
  gateway: Pick<LlmGateway, 'bindTargetModel' | 'generateMeta'>;
};

export type RunOptimizationJobOutcome = { status: 'not_claimed' } | { status: 'optimization_completed'; run: RunRecord };

export async function runOptimizationJob(
  runId: string,
  deps: RunOptimizationJobDependencies,
  seed: string | number,
  maxRounds: number,
  opts?: CallOptions,
): Promise<RunOptimizationJobOutcome> {
  const signal = opts?.signal;
  throwIfAborted(signal);
  const run = await deps.claimOptimization(runId);
  if (!run) return { status: 'not_claimed' };

  let failureCode: RunFailureCode = 'evaluation_failed';
  let summary: OptimizationSummary;
  try {
    throwIfAborted(signal);
    const suite = await deps.getSuiteById(run.suiteId);
    throwIfAborted(signal);
    if (!suite) {
      failureCode = 'suite_not_found';
      throw new Error('The saved eval suite snapshot was not found.');
    }

    const target = deps.gateway.bindTargetModel(run.targetModel);
    const gateway = {
      generateTarget: target.generateTarget.bind(target),
      generateMeta: deps.gateway.generateMeta.bind(deps.gateway),
    };
    const targetAttemptBudget = new AttemptBudget(run.maxTargetCalls);
    const { prompt, rounds, baseline, winner, heldOutDifference } = await runOptimization(
      suite, run.baselinePrompt, seed, gateway, { ...opts, targetAttemptBudget }, maxRounds,
    );
    throwIfAborted(signal);
    summary = {
      selectedPrompt: prompt,
      seed,
      roundScores: rounds.map(({ result }) => result.score),
      baseline: { optimization: baseline.optimization.score, heldOut: baseline.heldOut.score },
      winner: { optimization: winner.optimization.score, heldOut: winner.heldOut.score },
      splitSizes: { optimization: baseline.optimization.cases.length, heldOut: baseline.heldOut.cases.length },
      heldOutDifference,
    };
  } catch (error) {
    if (isLlmError(error) && (error.kind === 'aborted' || error.kind === 'run_budget_exhausted')) {
      failureCode = error.kind;
    }
    const failed = await deps.failOptimization(run.id, failureCode);
    if (!failed) throw new Error('Could not persist optimization failure for the claimed run.');
    throw error;
  }

  // A completion write error may have occurred after MongoDB committed the update.
  const completed = await deps.completeOptimization(run.id, summary);
  if (!completed) throw new Error('Could not persist optimization completion for the claimed run.');
  return { status: 'optimization_completed', run: completed };
}
