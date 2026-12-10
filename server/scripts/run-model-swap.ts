import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { parseConfig } from '../src/config/index.js';
import type { Config } from '../src/config/index.js';
import { connect, disconnect } from '../src/db/connection.js';
import { EvalSuiteStore } from '../src/eval/evalSuiteStore.js';
import { isLlmError, LlmErrorKind } from '../src/llm/errors.js';
import { createLlmGateway } from '../src/llm/llmGateway.js';
import { ModelSwapStore } from '../src/runs/modelSwapStore.js';
import type { ModelSwapFailure } from '../src/runs/modelSwapStore.js';
import { runModelSwap } from '../src/runs/runModelSwap.js';
import type { ModelSwapDependencies } from '../src/runs/runModelSwap.js';
import { RunStore } from '../src/runs/runStore.js';

type CliDependencies = Omit<ModelSwapDependencies, 'createGateway'> & {
  loadConfig: () => Config;
  connect: typeof connect;
  disconnect: typeof disconnect;
  createGateway: (config: Config) => ReturnType<ModelSwapDependencies['createGateway']>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
};

export async function runModelSwapCli(args: readonly string[], deps: CliDependencies): Promise<number> {
  function fail(error: string, diagnostics?: ModelSwapFailure): number {
    deps.stderr(JSON.stringify({ error, ...diagnostics }));
    return 1;
  }

  const [runId] = args;
  if (args.length > 1) return fail('invalid_arguments');
  if (!runId || runId.length !== 24 || /[^0-9a-f]/i.test(runId)) return fail('invalid_run_id');

  let outcome: Awaited<ReturnType<typeof runModelSwap>> | undefined;
  let failure: string | undefined;
  let diagnostics: ModelSwapFailure | undefined;
  let step = 'invalid_config';
  try {
    const config = deps.loadConfig();
    step = 'database_connection_failed';
    await deps.connect(config.MONGODB_URI);
    step = 'model_swap_failed';
    outcome = await runModelSwap(runId, config.SWAP_MODEL, {
      runs: deps.runs, suites: deps.suites,
      checks: {
        claim: (identity) => deps.checks.claim(identity),
        complete: (comparison) => deps.checks.complete(comparison),
        fail: async (identity, details) => {
          await deps.checks.fail(identity, details);
          diagnostics = details;
        },
      },
      createGateway: () => deps.createGateway(config),
    });
    if (outcome.status !== 'completed') failure = outcome.status;
  } catch (error) {
    failure = isLlmError(error) && LlmErrorKind.includes(error.kind) ? error.kind : step;
  } finally {
    try {
      await deps.disconnect();
    } catch {
      failure ??= 'disconnect_failed';
    }
  }

  if (failure) return fail(failure, diagnostics);
  if (outcome?.status !== 'completed') return fail('model_swap_failed');
  deps.stdout(JSON.stringify({ ...outcome.comparison, outcome: 'completed' }));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runModelSwapCli(process.argv.slice(2), {
    loadConfig: () => {
      dotenv.config({ quiet: true });
      return parseConfig(process.env);
    },
    connect,
    disconnect,
    createGateway: createLlmGateway,
    runs: new RunStore(),
    suites: new EvalSuiteStore(),
    checks: new ModelSwapStore(),
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  });
}
