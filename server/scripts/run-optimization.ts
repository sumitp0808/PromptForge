import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { parseConfig } from '../src/config/index.js';
import type { Config } from '../src/config/index.js';
import type { OptimizationPhase } from '../src/eval/types.js';
import { connect, disconnect } from '../src/db/connection.js';
import { EvalSuiteStore } from '../src/eval/evalSuiteStore.js';
import { isLlmError, LlmErrorKind } from '../src/llm/errors.js';
import { createLlmGateway } from '../src/llm/llmGateway.js';
import { runOptimizationJob } from '../src/runs/runOptimizationJob.js';
import type { RunOptimizationJobDependencies, RunOptimizationJobOutcome } from '../src/runs/runOptimizationJob.js';
import { RunStore } from '../src/runs/runStore.js';

export type OptimizationCliDependencies = {
  loadConfig: () => Config;
  connect: typeof connect;
  disconnect: typeof disconnect;
  createGateway: (config: Config) => RunOptimizationJobDependencies['gateway'];
  runJob: typeof runOptimizationJob;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
};

function reportFailure(deps: OptimizationCliDependencies, code: string, phase?: OptimizationPhase): number {
  deps.stderr(JSON.stringify({ error: code, phase }));
  return 1;
}

function safeErrorCode(error: unknown, fallback: string): string {
  return isLlmError(error) && LlmErrorKind.includes(error.kind) ? error.kind : fallback;
}

export async function runOptimizationCli(args: readonly string[], deps: OptimizationCliDependencies): Promise<number> {
  const [runId, seed, roundsArg, ...extraArgs] = args;
  if (extraArgs.length) return reportFailure(deps, 'invalid_arguments');
  if (!runId || runId.length !== 24 || /[^0-9a-f]/i.test(runId)) {
    return reportFailure(deps, 'invalid_run_id');
  }
  if (!seed?.trim()) return reportFailure(deps, 'invalid_seed');

  const maxRounds = roundsArg === undefined ? 4 : Number(roundsArg);
  if (roundsArg !== undefined && (!roundsArg || /[^0-9]/.test(roundsArg) || maxRounds > 4)) {
    return reportFailure(deps, 'invalid_max_rounds');
  }

  let outcome: RunOptimizationJobOutcome | undefined;
  let failureCode: string | undefined;
  let failurePhase: OptimizationPhase | undefined;
  let fallbackCode = 'invalid_config';
  try {
    const config = deps.loadConfig();
    fallbackCode = 'database_connection_failed';
    await deps.connect(config.MONGODB_URI);
    fallbackCode = 'optimization_failed';
    const gateway = deps.createGateway(config);
    const runs = new RunStore();
    const suites = new EvalSuiteStore();
    outcome = await deps.runJob(runId, {
      gateway,
      claimOptimization: (id) => runs.claimOptimization(id),
      completeOptimization: (id, summary, _token, accounting) => runs.completeOptimization(id, summary, undefined, accounting),
      failOptimization: async (id, code, failure, token, accounting) => {
        const failed = accounting === undefined
          ? await runs.failOptimization(id, code, failure)
          : await runs.failOptimization(id, code, failure, token, accounting);
        failurePhase = failed?.optimizationFailure?.phase;
        return failed;
      },
      getSuiteById: (id) => suites.getById(id),
    }, seed, maxRounds);
    if (outcome.status === 'not_claimed') failureCode = 'not_claimed';
  } catch (error) {
    failureCode = safeErrorCode(error, fallbackCode);
  } finally {
    try {
      await deps.disconnect();
    } catch (error) {
      failureCode ??= safeErrorCode(error, 'disconnect_failed');
    }
  }

  if (failureCode) return reportFailure(deps, failureCode, failurePhase);
  if (outcome?.status !== 'optimization_completed' || !outcome.run.optimizationSummary) {
    return reportFailure(deps, 'optimization_summary_missing');
  }

  const { roundScores, baseline, winner, splitSizes, heldOutDifference } = outcome.run.optimizationSummary;
  deps.stdout(JSON.stringify({
    runId,
    outcome: outcome.status,
    roundScores,
    baseline: { optimization: baseline.optimization, heldOut: baseline.heldOut },
    winner: { optimization: winner.optimization, heldOut: winner.heldOut },
    splitSizes: { optimization: splitSizes.optimization, heldOut: splitSizes.heldOut },
    heldOutDifference,
  }));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runOptimizationCli(process.argv.slice(2), {
    loadConfig: () => {
      dotenv.config({ quiet: true });
      return parseConfig(process.env);
    },
    connect,
    disconnect,
    createGateway: createLlmGateway,
    runJob: runOptimizationJob,
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  });
}
