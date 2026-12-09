import dotenv from 'dotenv';
import { createApp } from './app.js';
import { loadConfig } from './config/index.js';
import { connect, disconnect, ping } from './db/connection.js';
import { EvalSuiteStore } from './eval/evalSuiteStore.js';
import { realClock } from './llm/clock.js';
import { createLlmGateway } from './llm/llmGateway.js';
import { logger } from './logger.js';
import { runOptimizationWorker } from './runs/optimizationWorker.js';
import { runOptimizationJob } from './runs/runOptimizationJob.js';
import { RunStore } from './runs/runStore.js';
import { runServerLifecycle } from './serverLifecycle.js';

dotenv.config({ quiet: true });
const config = loadConfig();
const { MONGODB_URI, PORT, TARGET_MODEL, MAX_TARGET_CALLS_PER_RUN, OPTIMIZATION_WORKER_ENABLED } = config;

const suites = new EvalSuiteStore();
const runs = new RunStore();
const buildApp = (signal: AbortSignal) => createApp({
  checkDb: ping,
  createEvalSuite: (suite) => suites.create(suite),
  runStatus: { getById: (id) => runs.getById(id), clock: realClock, shutdown: signal },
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

const shutdown = new AbortController();
const stop = () => shutdown.abort();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

try {
  process.exitCode = await runServerLifecycle(OPTIMIZATION_WORKER_ENABLED, {
    connect: () => connect(MONGODB_URI),
    disconnect,
    listen: (signal) => new Promise((resolve, reject) => {
      const app = buildApp(signal);
      const server = app.listen(PORT, (error) => {
        if (error) {
          reject(error);
          return;
        }
        logger.info({ port: PORT }, 'HTTP server listening');
        resolve({
          close: () => new Promise<void>((closed, failed) => {
            server.close((closeError) => closeError ? failed(closeError) : closed());
          }),
        });
      });
    }),
    prepareWorker: () => {
      const gateway = createLlmGateway(config);
      const jobDeps = {
        gateway,
        claimOptimization: (id: string) => runs.claimOptimization(id),
        completeOptimization: runs.completeOptimization.bind(runs),
        failOptimization: runs.failOptimization.bind(runs),
        getSuiteById: (id: string) => suites.getById(id),
      };
      return (signal) => runOptimizationWorker({
        findNextJob: () => runs.findNextOptimizationJob(),
        execute: (id, seed, maxRounds) => runOptimizationJob(id, jobDeps, seed, maxRounds),
        clock: realClock,
        pollIntervalMs: 1000,
      }, signal);
    },
    logFailure: (code) => logger.error({ code }, 'Server lifecycle failure'),
  }, shutdown.signal);
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
}
