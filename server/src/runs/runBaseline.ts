import type { EvalSuiteStore } from '../eval/evalSuiteStore.js';
import { runEval } from '../eval/runEval.js';
import { AttemptBudget } from '../llm/attemptBudget.js';
import { throwIfAborted } from '../llm/clock.js';
import { isLlmError } from '../llm/errors.js';
import type { LlmGateway } from '../llm/llmGateway.js';
import { RunAccounting } from '../llm/runAccounting.js';
import type { CallOptions } from '../llm/types.js';
import type { BaselineSummary, RunFailureCode, RunRecord, RunStore } from './runStore.js';

type BaselineRunStore = Pick<RunStore, 'claimBaseline' | 'completeBaseline' | 'failBaseline'>;

export type RunBaselineDependencies = BaselineRunStore & {
  getSuiteById: EvalSuiteStore['getById'];
  createGateway: (targetModel: string) => Pick<LlmGateway, 'generateTarget'>;
};

export type RunBaselineOutcome = { status: 'not_claimed' } | { status: 'baseline_completed'; run: RunRecord };

export function createBaselineExecutor(
  gateway: Pick<LlmGateway, 'bindTargetModel'>,
  runs: BaselineRunStore,
  suites: Pick<EvalSuiteStore, 'getById'>,
): (runId: string, opts?: CallOptions) => Promise<RunBaselineOutcome> {
  const deps: RunBaselineDependencies = {
    claimBaseline: (id) => runs.claimBaseline(id),
    completeBaseline: (id, summary, accounting) => runs.completeBaseline(id, summary, accounting),
    failBaseline: (id, code, accounting) => runs.failBaseline(id, code, accounting),
    getSuiteById: (id) => suites.getById(id),
    createGateway: (model) => gateway.bindTargetModel(model),
  };
  return (runId, opts) => runBaseline(runId, deps, opts);
}

export async function runBaseline(
  runId: string,
  deps: RunBaselineDependencies,
  opts?: CallOptions,
): Promise<RunBaselineOutcome> {
  const signal = opts?.signal;
  throwIfAborted(signal);
  const run = await deps.claimBaseline(runId);
  if (!run) return { status: 'not_claimed' };

  const accounting = new RunAccounting();
  let failureCode: RunFailureCode = 'evaluation_failed';
  let summary: BaselineSummary;
  try {
    throwIfAborted(signal);
    const suite = await deps.getSuiteById(run.suiteId);
    throwIfAborted(signal);
    if (!suite) {
      failureCode = 'suite_not_found';
      throw new Error('The saved eval suite snapshot was not found.');
    }
    if (suite.cases.length > run.maxTargetCalls) {
      failureCode = 'case_limit_exceeded';
      throw new Error('The suite case count exceeds the run target call limit.');
    }

    const gateway = deps.createGateway(run.targetModel);
    const targetAttemptBudget = new AttemptBudget(run.maxTargetCalls);
    const result = await runEval(gateway, suite, run.baselinePrompt, { ...opts, targetAttemptBudget, accounting });
    throwIfAborted(signal);
    summary = { score: result.score, caseCount: result.cases.length, usage: result.usage };
  } catch (error) {
    if (isLlmError(error) && (error.kind === 'aborted' || error.kind === 'run_budget_exhausted')) {
      failureCode = error.kind;
    }
    const failed = await deps.failBaseline(run.id, failureCode, accounting.summary());
    if (!failed) throw new Error('Could not persist baseline failure for the claimed run.');
    throw error;
  }

  // A completion write error may have occurred after MongoDB committed the update.
  const completed = await deps.completeBaseline(run.id, summary, accounting.summary());
  if (!completed) throw new Error('Could not persist baseline completion for the claimed run.');
  return { status: 'baseline_completed', run: completed };
}
