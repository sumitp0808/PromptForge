import type { EvalSuiteStore } from '../eval/evalSuiteStore.js';
import { runOptimization } from '../eval/runOptimization.js';
import type { OptimizationPhase } from '../eval/types.js';
import { AttemptBudget } from '../llm/attemptBudget.js';
import { throwIfAborted } from '../llm/clock.js';
import { isLlmError, LlmErrorKind } from '../llm/errors.js';
import type { LlmGateway } from '../llm/llmGateway.js';
import { RunAccounting } from '../llm/runAccounting.js';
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

  const accounting = new RunAccounting();
  let failureCode: RunFailureCode = 'evaluation_failed';
  let phase: OptimizationPhase | undefined;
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
    const { prompt, rounds, baseline, winner, heldOutDifference, splitMembership } = await runOptimization(
      suite, run.baselinePrompt, seed, gateway, { ...opts, targetAttemptBudget, accounting }, maxRounds,
      (currentPhase) => { phase = currentPhase; },
    );
    throwIfAborted(signal);
    summary = {
      selectedPrompt: prompt,
      seed,
      maxRounds,
      splitMembership,
      roundScores: rounds.map(({ result }) => result.score),
      baseline: { optimization: baseline.optimization.score, heldOut: baseline.heldOut.score },
      winner: { optimization: winner.optimization.score, heldOut: winner.heldOut.score },
      splitSizes: { optimization: baseline.optimization.cases.length, heldOut: baseline.heldOut.cases.length },
      heldOutDifference,
    };
  } catch (error) {
    const errorKind = isLlmError(error) && LlmErrorKind.includes(error.kind) ? error.kind : 'unknown';
    if (errorKind === 'aborted' || errorKind === 'run_budget_exhausted') {
      failureCode = errorKind;
    }
    const failed = await deps.failOptimization(
      run.id, failureCode, phase ? { phase, errorKind } : undefined, undefined, accounting.summary(),
    );
    if (!failed) throw new Error('Could not persist optimization failure for the claimed run.');
    throw error;
  }

  // A completion write error may have occurred after MongoDB committed the update.
  const completed = await deps.completeOptimization(run.id, summary, undefined, accounting.summary());
  if (!completed) throw new Error('Could not persist optimization completion for the claimed run.');
  return { status: 'optimization_completed', run: completed };
}
