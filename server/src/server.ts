import dotenv from 'dotenv';
import { createApp } from './app.js';
import { loadConfig } from './config/index.js';
import { connect, disconnect, ping } from './db/connection.js';
import { EvalSuiteStore } from './eval/evalSuiteStore.js';
import { logger } from './logger.js';
import { RunStore } from './runs/runStore.js';

dotenv.config({ quiet: true });
const { MONGODB_URI, PORT, TARGET_MODEL, MAX_TARGET_CALLS_PER_RUN } = loadConfig();

try {
  await connect(MONGODB_URI);
} catch (error) {
  // Driver error messages can include connection details.
  const errorType = error instanceof Error ? error.name : 'UnknownError';
  logger.error({ errorType }, 'MongoDB connection failed');
  process.exit(1);
}

const suites = new EvalSuiteStore();
const runs = new RunStore();
const app = createApp({
  checkDb: ping,
  createEvalSuite: (suite) => suites.create(suite),
  runs: {
    getSuiteById: (id) => suites.getById(id),
    createRun: (input) => runs.create(input),
    optimization: {
      enqueueOptimization: (id, seed, maxRounds) => runs.enqueueOptimization(id, seed, maxRounds),
      getById: (id) => runs.getById(id),
    },
    targetModel: TARGET_MODEL,
    maxTargetCallsPerRun: MAX_TARGET_CALLS_PER_RUN,
  },
});
const server = app.listen(PORT, (error) => {
  if (error) {
    logger.error({ err: error, port: PORT }, 'HTTP server failed to listen');
    void disconnect().finally(() => process.exit(1));
    return;
  }

  logger.info({ port: PORT }, 'HTTP server listening');
});

let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  server.close(() => {
    void disconnect().finally(() => process.exit(0));
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
