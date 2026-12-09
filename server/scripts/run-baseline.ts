import dotenv from 'dotenv';
import { parseConfig } from '../src/config/index.js';
import { connect, disconnect } from '../src/db/connection.js';
import { EvalSuiteStore } from '../src/eval/evalSuiteStore.js';
import { isLlmError } from '../src/llm/errors.js';
import { createLlmGateway } from '../src/llm/llmGateway.js';
import { createBaselineExecutor } from '../src/runs/runBaseline.js';
import type { RunBaselineOutcome } from '../src/runs/runBaseline.js';
import { RunStore } from '../src/runs/runStore.js';

function reportFailure(code: string): void {
  console.error(JSON.stringify({ error: code }));
  process.exitCode = 1;
}

async function executeOnce(runId: string): Promise<void> {
  let outcome: RunBaselineOutcome | undefined;
  let failureCode: string | undefined;
  let fallbackCode = 'invalid_config';
  try {
    dotenv.config({ quiet: true });
    const config = parseConfig(process.env);
    fallbackCode = 'database_connection_failed';
    await connect(config.MONGODB_URI);
    fallbackCode = 'baseline_failed';
    const gateway = createLlmGateway(config);
    const execute = createBaselineExecutor(gateway, new RunStore(), new EvalSuiteStore());
    outcome = await execute(runId);
    if (outcome.status === 'not_claimed') failureCode = 'not_claimed';
  } catch (error) {
    failureCode = isLlmError(error) ? error.kind : fallbackCode;
  } finally {
    try {
      await disconnect();
    } catch {
      failureCode ??= 'disconnect_failed';
    }
  }

  if (failureCode) {
    reportFailure(failureCode);
  } else if (outcome?.status === 'baseline_completed' && outcome.run.baselineSummary) {
    console.log(JSON.stringify({ runId, outcome: outcome.status, baselineSummary: outcome.run.baselineSummary }));
  } else {
    reportFailure('baseline_summary_missing');
  }
}

const [runId, ...extraArgs] = process.argv.slice(2);
if (!runId || runId.length !== 24 || !/^[0-9a-f]+$/i.test(runId) || extraArgs.length !== 0) {
  reportFailure('invalid_run_id');
} else {
  await executeOnce(runId);
}
