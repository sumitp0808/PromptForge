import dotenv from 'dotenv';
import { createApp } from './app.js';
import { loadConfig } from './config/index.js';
import { connect, disconnect, ping } from './db/connection.js';
import { EvalSuiteStore } from './eval/evalSuiteStore.js';
import { realClock } from './llm/clock.js';
import { createLlmGateway } from './llm/llmGateway.js';
import type { LlmGateway } from './llm/llmGateway.js';
import { logger } from './logger.js';
import { ModelSwapStore } from './runs/modelSwapStore.js';
import { runModelSwap } from './runs/runModelSwap.js';
import { runOptimizationWorker } from './runs/optimizationWorker.js';
import { createWorkerOptimizationExecutor } from './runs/workerOptimizationExecutor.js';
import { RunStore } from './runs/runStore.js';
import { runServerLifecycle } from './serverLifecycle.js';

dotenv.config({ quiet: true });
const config = loadConfig();
const { MONGODB_URI, PORT, TARGET_MODEL, MAX_TARGET_CALLS_PER_RUN, OPTIMIZATION_WORKER_ENABLED } = config;

const suites = new EvalSuiteStore();
const runs = new RunStore();
const modelSwaps = new ModelSwapStore();
let gateway: LlmGateway | undefined;
const getGateway = () => gateway ??= createLlmGateway(config);
const buildApp = (signal: AbortSignal) => createApp({
  checkDb: ping,
  frontendOrigin: config.FRONTENT_URL,
  createEvalSuite: (suite) => suites.create(suite),
  suggestionGateway: { generateMeta: (request, options) => getGateway().generateMeta(request, options) },
  runStatus: {
    getById: (id) => runs.getById(id),
    getSuiteById: (id) => suites.getById(id),
    getModelSwap: (id) => modelSwaps.getLatestCompleted(id),
    startModelSwap: (id) => runModelSwap(id, config.SWAP_MODEL, {
      runs, suites, createGateway: getGateway,
      checks: {
        claim: (identity) => modelSwaps.claim(identity, true),
        complete: (comparison) => modelSwaps.complete(comparison),
        fail: (identity, failure) => modelSwaps.fail(identity, failure),
      },
    }),
    clock: realClock,
    shutdown: signal,
  },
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
      const gateway = getGateway();
      const execute = createWorkerOptimizationExecutor({
        gateway, runs, getSuiteById: (id) => suites.getById(id), clock: realClock,
      });
      return (signal) => runOptimizationWorker({
        findNextJob: async () => {
          await runs.recoverExpiredOptimizationRuns();
          return runs.findNextOptimizationJob();
        },
        execute,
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
