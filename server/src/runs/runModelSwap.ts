import type { EvalSuiteStore } from '../eval/evalSuiteStore.js';
import { runEval } from '../eval/runEval.js';
import type { EvalCase, EvalSuite } from '../eval/types.js';
import { AttemptBudget } from '../llm/attemptBudget.js';
import type { LlmGateway } from '../llm/llmGateway.js';
import { RunAccounting } from '../llm/runAccounting.js';
import type { ModelSwapComparison, ModelSwapStore } from './modelSwapStore.js';
import type { RunStore } from './runStore.js';

export type ModelSwapDependencies = {
  runs: Pick<RunStore, 'getById'>;
  suites: Pick<EvalSuiteStore, 'getById'>;
  checks: Pick<ModelSwapStore, 'claim' | 'complete' | 'fail'>;
  createGateway: () => Pick<LlmGateway, 'bindTargetModel'>;
};

type ModelSwapOutcome =
  | { status: 'completed'; comparison: ModelSwapComparison }
  | { status: 'run_not_found' | 'run_not_completed' | 'swap_matches_original' | 'invalid_swap_model'
      | 'held_out_metadata_unavailable' | 'suite_not_found' | 'not_claimed' };

function selectHeldOut(suite: EvalSuite, ids: readonly string[]): EvalSuite | undefined {
  const byId = new Map(suite.cases.map((item) => [item.id, item]));
  if (byId.size !== suite.cases.length) return undefined;
  const cases: EvalCase[] = [];
  for (const id of ids) {
    const item = byId.get(id);
    if (!item) return undefined;
    cases.push(item);
  }
  return { cases };
}

export async function runModelSwap(
  runId: string, swapModel: string, deps: ModelSwapDependencies,
): Promise<ModelSwapOutcome> {
  const run = await deps.runs.getById(runId);
  if (!run) return { status: 'run_not_found' };
  if (run.status !== 'optimization_completed') return { status: 'run_not_completed' };
  if (!swapModel.trim()) return { status: 'invalid_swap_model' };
  if (run.targetModel === swapModel) return { status: 'swap_matches_original' };

  const summary = run.optimizationSummary;
  const prompt = summary?.selectedPrompt;
  const originalScore = summary?.winner?.heldOut;
  const ids = summary?.splitMembership?.heldOut;
  if (!prompt?.trim() || typeof originalScore !== 'number' || !Number.isFinite(originalScore)
    || originalScore < 0 || originalScore > 1 || !ids?.length || new Set(ids).size !== ids.length
    || (summary?.splitSizes && summary.splitSizes.heldOut !== ids.length)) {
    return { status: 'held_out_metadata_unavailable' };
  }

  const suite = await deps.suites.getById(run.suiteId);
  if (!suite) return { status: 'suite_not_found' };
  const heldOut = selectHeldOut(suite, ids);
  if (!heldOut) return { status: 'held_out_metadata_unavailable' };

  // A bound target call keeps the independent budget in the shared cache and retry chain.
  const gateway = deps.createGateway().bindTargetModel(swapModel);
  const targetAttemptBudget = new AttemptBudget(run.maxTargetCalls);
  const identity = { runId: run.id, originalModel: run.targetModel, swapModel };
  if (!await deps.checks.claim(identity)) return { status: 'not_claimed' };

  let swapScore: number;
  const accounting = new RunAccounting();
  try {
    swapScore = (await runEval(gateway, heldOut, prompt, { targetAttemptBudget, accounting })).score;
  } catch (error) {
    await deps.checks.fail(identity, accounting.failureDiagnostics());
    throw error;
  }

  const comparison = { ...identity, originalScore, swapScore, caseCount: ids.length, difference: swapScore - originalScore };
  // A failed completion write may already have committed. The claim is never reopened.
  if (!await deps.checks.complete(comparison)) throw new Error('Could not persist the model-swap comparison.');
  return { status: 'completed', comparison };
}
