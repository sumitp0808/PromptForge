import mongoose from 'mongoose';
import { afterEach, expect, it, vi } from 'vitest';
import type { EvalSuiteSnapshot } from '../src/eval/evalSuiteStore.js';
import { splitEvalSuite } from '../src/eval/splitEvalSuite.js';
import { AttemptBudget } from '../src/llm/attemptBudget.js';
import { FakeClock } from '../src/llm/clock.js';
import { LlmError } from '../src/llm/errors.js';
import { createLlmGateway } from '../src/llm/llmGateway.js';
import { MockProvider } from '../src/llm/mockProvider.js';
import { pacificDay } from '../src/llm/pacificDay.js';
import { InMemoryQuotaStore } from '../src/llm/quotaStore.js';
import { InMemoryResponseCacheStore } from '../src/llm/responseCacheStore.js';
import { createBaselineExecutor } from '../src/runs/runBaseline.js';
import { runOptimizationJob } from '../src/runs/runOptimizationJob.js';
import { RunStore } from '../src/runs/runStore.js';

const runId = '507f1f77bcf86cd799439012';
const suiteId = '507f1f77bcf86cd799439011';
const seed = 37;
const savedPrompt = '  Saved baseline prompt\n';
const savedModel = 'saved-swap';
const selectedPrompt = 'Revised prompt';
const wallNow = () => Date.parse('2026-07-15T12:00:00Z');
const suite: EvalSuiteSnapshot = {
  id: suiteId, createdAt: new Date(wallNow()),
  cases: ['a', 'b', 'c'].map((id) => ({ id, kind: 'classification', input: 'Classify ' + id, expected: 'yes' })),
};

function setup(maxTargetCalls = 6) {
  const store = new RunStore();
  const { collection } = mongoose.model('EvalRun');
  let doc = {
    _id: new mongoose.Types.ObjectId(runId), suiteId: new mongoose.Types.ObjectId(suiteId),
    baselinePrompt: savedPrompt, targetModel: savedModel, maxTargetCalls, status: 'queued',
    createdAt: suite.createdAt, updatedAt: suite.createdAt,
  };
  const update = vi.spyOn(collection, 'findOneAndUpdate').mockImplementation(async (filter, change) => {
    if (String(filter._id) !== runId || (filter.status !== undefined && filter.status !== doc.status)) return null;
    if (Array.isArray(change)) throw new Error('Unexpected update pipeline in test stub');
    doc = { ...doc, ...change.$set };
    return doc;
  });
  vi.spyOn(collection, 'findOne').mockImplementation(async (filter) => String(filter._id) === runId ? doc : null);
  const getSuiteById = vi.fn<(id: string) => Promise<EvalSuiteSnapshot | undefined>>().mockResolvedValue(suite);
  const split = splitEvalSuite(suite, seed);
  const clock = new FakeClock();
  const quotaStore = new InMemoryQuotaStore();
  const provider = new MockProvider(({ model, system, prompt }) => {
    clock.advance(1);
    if (model === 'meta') return JSON.stringify({ variants: [{ prompt: selectedPrompt, rationale: 'Raw model rationale' }] });
    if (system === savedPrompt && prompt === split.heldOut.cases[0].input) return 'yes';
    if (system === selectedPrompt && prompt === split.optimization.cases[0].input) return 'yes';
    return 'no';
  });
  const gateway = createLlmGateway({
    TARGET_MODEL: 'current-target', SWAP_MODEL: savedModel, META_MODELS: ['meta'],
    TARGET_RPM: 60_000, META_RPM: 60_000, TARGET_DAILY_GUARD: 20, META_DAILY_GUARD: 20,
  }, { provider, quotaStore, cacheStore: new InMemoryResponseCacheStore({ wallNow }), clock, wallNow, random: () => 0 });
  const deps = {
    claimOptimization: store.claimOptimization.bind(store),
    completeOptimization: store.completeOptimization.bind(store),
    failOptimization: store.failOptimization.bind(store),
    getSuiteById, gateway,
  };
  const startBaseline = createBaselineExecutor(gateway, store, { getById: getSuiteById });
  const startOptimization = () => runOptimizationJob(runId, deps, seed, 1);

  return { store, update, getSuiteById, split, gateway, deps, provider, quotaStore, startBaseline, startOptimization };
}

afterEach(() => vi.restoreAllMocks());

it('uses the saved inputs and one fresh budget, then persists only the compact optimization summary', async () => {
  const { deps, store, update, getSuiteById, split, gateway, provider } = setup();
  const bind = vi.spyOn(gateway, 'bindTargetModel');
  const meta = vi.spyOn(gateway, 'generateMeta');
  const callBase = vi.spyOn(provider, 'generate');
  const opts = { signal: new AbortController().signal, targetAttemptBudget: new AttemptBudget(1) };

  const result = await runOptimizationJob(runId, deps, seed, 1, opts);
  const summary = {
    selectedPrompt, seed, maxRounds: 1, roundScores: [0.5],
    splitMembership: {
      optimization: split.optimization.cases.map(({ id }) => id),
      heldOut: split.heldOut.cases.map(({ id }) => id),
    },
    baseline: { optimization: 0, heldOut: 1 },
    winner: { optimization: 0.5, heldOut: 0 },
    splitSizes: { optimization: 2, heldOut: 1 },
    heldOutDifference: -1,
  };

  expect(result).toMatchObject({ status: 'optimization_completed', run: { id: runId, optimizationSummary: summary } });
  expect(getSuiteById).toHaveBeenCalledExactlyOnceWith(suiteId);
  expect(update.mock.invocationCallOrder[0]).toBeLessThan(getSuiteById.mock.invocationCallOrder[0]);
  expect(bind).toHaveBeenCalledExactlyOnceWith(savedModel);
  expect(meta).toHaveBeenCalledOnce();
  expect(provider.calls.filter(({ model }) => model !== 'meta')).toEqual([
    ...split.optimization.cases.map(({ input }) => ({ model: savedModel, system: savedPrompt, prompt: input })),
    ...split.optimization.cases.map(({ input }) => ({ model: savedModel, system: selectedPrompt, prompt: input })),
    { model: savedModel, system: savedPrompt, prompt: split.heldOut.cases[0].input },
    { model: savedModel, system: selectedPrompt, prompt: split.heldOut.cases[0].input },
  ]);
  const jobOptions = meta.mock.calls[0][1];
  const budget = jobOptions?.targetAttemptBudget;
  expect(budget).toBeInstanceOf(AttemptBudget);
  expect(budget).not.toBe(opts.targetAttemptBudget);
  expect(jobOptions?.signal).toBe(opts.signal);
  expect(callBase.mock.calls.filter(([request]) => request.model !== 'meta')
    .every(([, options]) => options === jobOptions)).toBe(true);
  expect(() => budget?.reserve()).toThrow(expect.objectContaining({ kind: 'run_budget_exhausted' }));

  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls.map(([filter]) => ({ ...filter, _id: String(filter._id) }))).toEqual([
    { _id: runId, status: 'queued' }, { _id: runId, status: 'optimization_running', workerLease: { $exists: false } },
  ]);
  const [, action] = update.mock.calls[1];
  expect(action).toMatchObject({ $set: { status: 'optimization_completed', optimizationSummary: summary } });
  if (Array.isArray(action)) throw new Error('Expected a conditional update document');
  const persisted = mongoose.mongo.BSON.deserialize(mongoose.mongo.BSON.serialize(action.$set ?? {}));
  expect(persisted.optimizationSummary).toEqual(summary);
  expect(persisted.accounting).toMatchObject({ vendorAttempts: 7, cacheHits: 0, estimatedCostUsd: null });
  expect(await store.getById(runId)).toMatchObject({ status: 'optimization_completed', optimizationSummary: summary });
});

it.each(['baseline', 'optimization'] as const)('lets only the first path claim the run when %s starts first', async (first) => {
  const { startBaseline, startOptimization, getSuiteById, update, provider } = setup();
  let unblock!: () => void;
  const pending = new Promise<void>((resolve) => { unblock = resolve; });
  let started!: () => void;
  const lookup = new Promise<void>((resolve) => { started = resolve; });
  getSuiteById.mockImplementationOnce(async () => {
    started();
    await pending;
    return suite;
  });
  const starts = { baseline: () => startBaseline(runId), optimization: startOptimization };
  const second = first === 'baseline' ? 'optimization' : 'baseline';

  const firstRun = starts[first]();
  await lookup;
  await expect(starts[second]()).resolves.toEqual({ status: 'not_claimed' });
  expect(provider.callCount).toBe(0);
  unblock();
  await expect(firstRun).resolves.toMatchObject({ status: first + '_completed' });
  await expect(starts.baseline()).resolves.toEqual({ status: 'not_claimed' });
  await expect(starts.optimization()).resolves.toEqual({ status: 'not_claimed' });
  expect(getSuiteById).toHaveBeenCalledOnce();
  expect(update.mock.calls.map(([filter]) => filter.status))
    .toEqual(['queued', 'queued', first + '_running', 'queued', 'queued']);
});

it('never lets the optimization terminal writes update a baseline-running run', async () => {
  const { store, update } = setup();
  await store.claimBaseline(runId);
  const summary = {
    selectedPrompt, seed, roundScores: [],
    baseline: { optimization: 0, heldOut: 1 },
    winner: { optimization: 0, heldOut: 1 },
    splitSizes: { optimization: 2, heldOut: 1 }, heldOutDifference: 0,
  };
  await expect(store.completeOptimization(runId, summary)).resolves.toBeUndefined();
  await expect(store.failOptimization(runId, 'evaluation_failed')).resolves.toBeUndefined();
  expect(update.mock.calls.slice(1).map(([filter]) => ({ ...filter, _id: String(filter._id) }))).toEqual([
    { _id: runId, status: 'optimization_running', workerLease: { $exists: false } }, { _id: runId, status: 'optimization_running', workerLease: { $exists: false } },
  ]);
  expect(await store.getById(runId)).toMatchObject({ status: 'baseline_running' });
});

it('fails a missing suite with a fixed code and no model calls', async () => {
  const { startOptimization, getSuiteById, provider, store, update } = setup();
  getSuiteById.mockResolvedValueOnce(undefined);

  await expect(startOptimization()).rejects.toThrow(/saved eval suite snapshot was not found/i);
  expect(provider.callCount).toBe(0);
  expect(await store.getById(runId)).toMatchObject({ status: 'failed', failureCode: 'suite_not_found' });
  expect(update.mock.calls[1][0]).toMatchObject({ status: 'optimization_running' });
  expect(update.mock.calls[1][1]).toMatchObject({ $set: { status: 'failed', failureCode: 'suite_not_found' } });
});

it('leaves an already-aborted run queued without a claim', async () => {
  const { deps, update, getSuiteById, provider, store } = setup();

  await expect(runOptimizationJob(runId, deps, seed, 1, { signal: AbortSignal.abort() }))
    .rejects.toMatchObject({ kind: 'aborted' });
  expect(update).not.toHaveBeenCalled();
  expect(getSuiteById).not.toHaveBeenCalled();
  expect(provider.callCount).toBe(0);
  expect(await store.getById(runId)).toMatchObject({ status: 'queued' });
});

it('persists cancellation after a claim and leaves the vendor untouched when still loading the suite', async () => {
  const { deps, getSuiteById, provider, store } = setup();
  const controller = new AbortController();
  getSuiteById.mockImplementationOnce(async () => {
    controller.abort();
    return suite;
  });

  await expect(runOptimizationJob(runId, deps, seed, 1, { signal: controller.signal })).rejects.toMatchObject({ kind: 'aborted' });
  expect(provider.callCount).toBe(0);
  expect(await store.getById(runId)).toMatchObject({ status: 'failed', failureCode: 'aborted' });
});

it('propagates the original budget error and saves the held-out phase', async () => {
  const { startOptimization, gateway, provider, quotaStore, store, update } = setup(5);
  const bind = gateway.bindTargetModel.bind(gateway);
  let budgetError: unknown;
  vi.spyOn(gateway, 'bindTargetModel').mockImplementation((model) => {
    const target = bind(model);
    return { async generateTarget(request, opts) {
      try {
        return await target.generateTarget(request, opts);
      } catch (error) {
        budgetError = error;
        throw error;
      }
    } };
  });

  const result = startOptimization();
  await expect(result).rejects.toMatchObject({ kind: 'run_budget_exhausted' });
  await expect(result).rejects.toBe(budgetError);
  expect(provider.calls.filter(({ model }) => model === savedModel)).toHaveLength(5);
  expect(await quotaStore.used(savedModel, pacificDay(wallNow()))).toBe(5);
  expect(update.mock.calls[1][1]).toMatchObject({ $set: { status: 'failed', failureCode: 'run_budget_exhausted' } });
  const failed = await store.getById(runId);
  expect(failed?.optimizationFailure).toEqual({ phase: 'held_out_comparison', errorKind: 'run_budget_exhausted' });
  expect(failed?.accounting).toMatchObject({ vendorAttempts: provider.callCount, estimatedCostUsd: null });
  expect(failed).not.toHaveProperty('optimizationSummary');
});

it.each(['baseline_scoring', 'meta_proposal', 'variant_scoring', 'held_out_comparison'] as const)(
  'records a timeout during %s without persisting the raw error', async (phase) => {
    const { startOptimization, gateway, split, store, update } = setup();
    const timeout = new LlmError('timeout', 'Private provider error', { cause: new Error('Private cause') });
    if (phase === 'meta_proposal') {
      vi.spyOn(gateway, 'generateMeta').mockRejectedValueOnce(timeout);
    } else {
      const bind = gateway.bindTargetModel.bind(gateway);
      vi.spyOn(gateway, 'bindTargetModel').mockImplementation((model) => {
        const target = bind(model);
        return { async generateTarget(request, opts) {
          const callPhase = request.prompt === split.heldOut.cases[0].input ? 'held_out_comparison'
            : request.system === savedPrompt ? 'baseline_scoring' : 'variant_scoring';
          if (callPhase === phase) throw timeout;
          return target.generateTarget(request, opts);
        } };
      });
    }

    await expect(startOptimization()).rejects.toBe(timeout);
    const diagnostic = { phase, errorKind: 'timeout' };
    const [filter, action] = update.mock.calls[1];
    expect(filter).toMatchObject({ status: 'optimization_running' });
    expect(action).toMatchObject({ $set: {
      status: 'failed', failureCode: 'evaluation_failed', optimizationFailure: diagnostic,
    } });
    expect(JSON.stringify(action)).not.toContain('Private');
    expect(await store.getById(runId)).toMatchObject({ status: 'failed', optimizationFailure: diagnostic });
  },
);

it('surfaces a completion write failure without attempting to overwrite the run', async () => {
  const { startOptimization, store, update } = setup();
  const failure = new Error('Completion write failed');
  const write = update.getMockImplementation();
  if (!write) throw new Error('Expected a write fixture');
  update.mockImplementationOnce(write).mockRejectedValueOnce(failure);

  await expect(startOptimization()).rejects.toBe(failure);
  expect(update).toHaveBeenCalledTimes(2);
  expect(await store.getById(runId)).toMatchObject({ status: 'optimization_running' });
});
