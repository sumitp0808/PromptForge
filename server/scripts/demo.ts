import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createApp } from '../src/app.js';
import type { EvalSuiteSnapshot } from '../src/eval/evalSuiteStore.js';
import { realClock } from '../src/llm/clock.js';
import { createLlmGateway } from '../src/llm/llmGateway.js';
import { MockProvider } from '../src/llm/mockProvider.js';
import { InMemoryQuotaStore } from '../src/llm/quotaStore.js';
import { InMemoryResponseCacheStore } from '../src/llm/responseCacheStore.js';
import type { ModelSwapComparison } from '../src/runs/modelSwapStore.js';
import { runModelSwap } from '../src/runs/runModelSwap.js';
import { runOptimizationJob } from '../src/runs/runOptimizationJob.js';
import { runOptimizationWorker } from '../src/runs/optimizationWorker.js';
import type { RunRecord } from '../src/runs/runStore.js';

const winner = 'Classify support requests. Return Billing for charges, invoices, or refunds. Return Access for password or sign-in issues. Otherwise return Other. Output the label only.';
const target = 'demo-target';
const swap = 'demo-swap';
const meta = 'demo-meta';
const provider = new MockProvider(async ({ model, system, prompt, responseFormat }) => {
  await realClock.sleep(350);
  if (model === meta) {
    return system?.startsWith('Suggest')
      ? JSON.stringify({ cases: [{ kind: 'classification', input: 'I need a refund for a duplicate charge.', expected: 'Billing' }] })
      : JSON.stringify({ variants: [{ prompt: winner, rationale: 'Associate common support terms with the expected labels.' }] });
  }
  if (responseFormat === 'json') return '{}';
  if (system !== winner || model === swap) return 'Other';
  if (/password|sign.?in/i.test(prompt)) return 'Access';
  if (/charge|invoice|refund/i.test(prompt)) return 'Billing';
  return 'Other';
});
const gateway = createLlmGateway({
  TARGET_MODEL: target, SWAP_MODEL: swap, META_MODELS: [meta],
  TARGET_RPM: 600, META_RPM: 600, TARGET_DAILY_GUARD: 500, META_DAILY_GUARD: 500,
}, { provider, quotaStore: new InMemoryQuotaStore(), cacheStore: new InMemoryResponseCacheStore(), random: () => 0 });

const suites = new Map<string, EvalSuiteSnapshot>();
const runs = new Map<string, RunRecord>();
const checks = new Set<string>();
const swaps = new Map<string, ModelSwapComparison>();
const id = () => randomBytes(12).toString('hex');
const getById = async (runId: string) => runs.get(runId);
const getSuiteById = async (suiteId: string) => suites.get(suiteId);
const shutdown = new AbortController();

function transition(runId: string, from: RunRecord['status'], changes: Partial<RunRecord>) {
  const current = runs.get(runId);
  if (!current || current.status !== from) return undefined;
  const updated = { ...current, ...changes, updatedAt: new Date() };
  runs.set(runId, updated);
  return updated;
}

const app = express();
app.use('/api', createApp({
  checkDb: async () => true,
  suggestionGateway: gateway,
  createEvalSuite: async (suite) => {
    const saved = { ...suite, id: id(), createdAt: new Date() };
    suites.set(saved.id, saved);
    return saved;
  },
  runs: {
    getSuiteById, targetModel: target, maxTargetCallsPerRun: 24,
    createRun: async (input) => {
      const createdAt = new Date();
      const run = { ...input, id: id(), status: 'queued' as const, createdAt, updatedAt: createdAt };
      runs.set(run.id, run);
      return run;
    },
    optimization: {
      getById,
      enqueueOptimization: async (runId, seed, maxRounds) => {
        if (runs.get(runId)?.optimizationQueue) return undefined;
        return transition(runId, 'queued', { optimizationQueue: { seed, maxRounds, enqueuedAt: new Date() } });
      },
    },
  },
  runStatus: {
    getById, getSuiteById, getModelSwap: async (runId) => swaps.get(runId), clock: realClock, shutdown: shutdown.signal,
    startModelSwap: (runId) => runModelSwap(runId, swap, {
      runs: { getById }, suites: { getById: getSuiteById }, createGateway: () => gateway,
      checks: {
        claim: async ({ runId: key }) => {
          if (checks.has(key)) return false;
          checks.add(key);
          return true;
        },
        complete: async (comparison) => { swaps.set(comparison.runId, comparison); return true; },
        fail: async ({ runId: key }) => { checks.delete(key); },
      },
    }),
  },
}));

const webDist = new URL('../../web/dist/', import.meta.url);
const html = (await readFile(new URL('index.html', webDist), 'utf8')).replace('<html ', '<html data-demo="true" ');
app.use(express.static(fileURLToPath(webDist), { index: false }));
app.get(['/', '/runs/:runId'], (_request, response) => response.type('html').send(html));

const server = app.listen(4173, '127.0.0.1');
server.on('error', (error) => {
  console.error('Demo could not start:', error.message);
  process.exitCode = 1;
  shutdown.abort();
});
server.once('listening', () => console.log('PromptForge demo at http://127.0.0.1:4173'));

const work = runOptimizationWorker({
  clock: realClock, pollIntervalMs: 250,
  findNextJob: async () => {
    for (const run of runs.values()) {
      if (run.status === 'queued' && run.optimizationQueue) {
        const { seed, maxRounds } = run.optimizationQueue;
        return { runId: run.id, seed, maxRounds };
      }
    }
  },
  execute: async (runId, seed, maxRounds) => {
    return runOptimizationJob(runId, {
      gateway, getSuiteById,
      claimOptimization: async (key) => transition(key, 'queued', { status: 'optimization_running' }),
      completeOptimization: async (key, optimizationSummary, _token, accounting) =>
        transition(key, 'optimization_running', { status: 'optimization_completed', optimizationSummary, accounting }),
      failOptimization: async (key, failureCode, optimizationFailure, _token, accounting) =>
        transition(key, 'optimization_running', { status: 'failed', failureCode, optimizationFailure, accounting }),
    }, seed, maxRounds);
  },
}, shutdown.signal);

const stop = () => { shutdown.abort(); server.close(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
await work;
