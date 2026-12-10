import mongoose from 'mongoose';
import { afterEach, expect, it, vi } from 'vitest';
import { runModelSwapCli } from '../scripts/run-model-swap.js';
import { parseConfig } from '../src/config/index.js';
import type { EvalSuiteSnapshot } from '../src/eval/evalSuiteStore.js';
import { FakeClock } from '../src/llm/clock.js';
import { LlmError } from '../src/llm/errors.js';
import { createLlmGateway } from '../src/llm/llmGateway.js';
import { MockProvider } from '../src/llm/mockProvider.js';
import { InMemoryQuotaStore } from '../src/llm/quotaStore.js';
import { InMemoryResponseCacheStore } from '../src/llm/responseCacheStore.js';
import { ModelSwapStore } from '../src/runs/modelSwapStore.js';
import { runModelSwap } from '../src/runs/runModelSwap.js';
import type { ModelSwapDependencies } from '../src/runs/runModelSwap.js';
import type { RunRecord } from '../src/runs/runStore.js';

const runId = '507f1f77bcf86cd799439012';
const suiteId = '507f1f77bcf86cd799439011';
const date = new Date('2026-07-15T12:00:00Z');
const selectedPrompt = '  Saved winner\nPreserve these spaces. \n';
const originalModel = 'saved-target';
const swapModel = 'configured-swap';
const privateDetail = 'mongodb://secret:secret@example.invalid';
const config = parseConfig({
  MONGODB_URI: privateDetail, TARGET_MODEL: 'current-target', SWAP_MODEL: swapModel, META_MODELS: 'meta',
  TARGET_RPM: '60000', META_RPM: '60000',
});

const suite: EvalSuiteSnapshot = {
  id: suiteId, createdAt: date,
  cases: [
    { id: 'a', input: 'Classify A', kind: 'classification', expected: 'YES' },
    { id: 'skipped', input: 'Optimization input', kind: 'classification', expected: 'YES' },
    { id: 'b', input: 'Extract B', kind: 'extraction', expected: { count: 3 } },
  ],
};

const completed: RunRecord = {
  id: runId, suiteId, status: 'optimization_completed', targetModel: originalModel, maxTargetCalls: 3,
  baselinePrompt: 'Original baseline', createdAt: date, updatedAt: date,
  optimizationSummary: {
    selectedPrompt, seed: 'saved seed', roundScores: [1], maxRounds: 1,
    baseline: { optimization: 0, heldOut: 0 }, winner: { optimization: 1, heldOut: 1 },
    splitSizes: { optimization: 1, heldOut: 2 },
    splitMembership: { optimization: ['skipped'], heldOut: ['b', 'a'] }, heldOutDifference: 1,
  },
};

const identity = { runId, originalModel, swapModel };
const expectedComparison = { ...identity, originalScore: 1, swapScore: 0.5, caseCount: 2, difference: -0.5 };

function setup(
  respond: ConstructorParameters<typeof MockProvider>[0] = ({ prompt }) => prompt === 'Extract B' ? '{"count":3}' : 'NO',
) {
  const clock = new FakeClock();
  const provider = new MockProvider((request, index) => {
    clock.advance(1);
    return respond(request, index);
  });
  const gateway = createLlmGateway(config, {
    provider, clock, random: () => 0,
    quotaStore: new InMemoryQuotaStore(), cacheStore: new InMemoryResponseCacheStore(),
  });
  const deps = {
    runs: { getById: vi.fn<ModelSwapDependencies['runs']['getById']>().mockResolvedValue(completed) },
    suites: { getById: vi.fn<ModelSwapDependencies['suites']['getById']>().mockResolvedValue(suite) },
    checks: {
      claim: vi.fn<ModelSwapDependencies['checks']['claim']>().mockResolvedValue(true),
      complete: vi.fn<ModelSwapDependencies['checks']['complete']>().mockResolvedValue(true),
      fail: vi.fn<ModelSwapDependencies['checks']['fail']>().mockResolvedValue(undefined),
    },
    createGateway: vi.fn<ModelSwapDependencies['createGateway']>().mockReturnValue(gateway),
  };
  return { deps, provider, gateway };
}

afterEach(() => vi.restoreAllMocks());

it('uses the exact saved holdout order, winner prompt, and swap model and stores a lower score', async () => {
  const original = structuredClone(completed);
  const { deps, provider } = setup();
  await expect(runModelSwap(runId, swapModel, deps)).resolves.toEqual({ status: 'completed', comparison: expectedComparison });
  expect(deps.runs.getById).toHaveBeenCalledExactlyOnceWith(runId);
  expect(deps.suites.getById).toHaveBeenCalledExactlyOnceWith(suiteId);
  expect(deps.createGateway).toHaveBeenCalledOnce();
  expect(deps.checks.claim).toHaveBeenCalledExactlyOnceWith(identity);
  expect(deps.checks.complete).toHaveBeenCalledExactlyOnceWith(expectedComparison);
  expect(provider.calls).toEqual([
    { model: swapModel, system: selectedPrompt, prompt: 'Extract B', responseFormat: 'json' },
    { model: swapModel, system: selectedPrompt, prompt: 'Classify A' },
  ]);
  expect(completed).toEqual(original);
});

it.each([
  { name: 'no saved membership', heldOut: undefined },
  { name: 'empty saved holdout', heldOut: [] },
  { name: 'duplicate saved IDs', heldOut: ['b', 'b'] },
  { name: 'a case missing from the suite', heldOut: ['b', 'missing'] },
  { name: 'a saved case count mismatch', heldOut: ['b'] },
])('stops before claiming or creating a gateway when there is $name', async ({ heldOut }) => {
  const { deps, provider } = setup();
  deps.runs.getById.mockResolvedValue({
    ...completed, optimizationSummary: {
      ...completed.optimizationSummary!,
      splitMembership: heldOut ? { heldOut, optimization: [] } : undefined,
    },
  });
  await expect(runModelSwap(runId, swapModel, deps)).resolves.toEqual({ status: 'held_out_metadata_unavailable' });
  expect(deps.createGateway).not.toHaveBeenCalled();
  expect(deps.checks.claim).not.toHaveBeenCalled();
  expect(provider.callCount).toBe(0);
});

it('rejects missing and incomplete runs and a swap matching the saved original model', async () => {
  const { deps } = setup();
  deps.runs.getById.mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce({ ...completed, status: 'optimization_running' });

  await expect(runModelSwap(runId, swapModel, deps)).resolves.toEqual({ status: 'run_not_found' });
  await expect(runModelSwap(runId, swapModel, deps)).resolves.toEqual({ status: 'run_not_completed' });
  await expect(runModelSwap(runId, originalModel, deps)).resolves.toEqual({ status: 'swap_matches_original' });
  expect(deps.suites.getById).not.toHaveBeenCalled();
  expect(deps.createGateway).not.toHaveBeenCalled();
  expect(deps.checks.claim).not.toHaveBeenCalled();
});

it('lets only one concurrent caller claim the model pair in Mongo and blocks a later repeat', async () => {
  const { collection } = mongoose.model('ModelSwapCheck');
  const ids = new Set<string>();
  const insert = vi.spyOn(collection, 'insertOne').mockImplementation(async (document) => {
    if (!document._id) throw new Error('Expected a model-swap claim ID');
    const id = String(document._id);
    if (ids.has(id)) throw new mongoose.mongo.MongoServerError({ code: 11000, message: 'duplicate key' });
    ids.add(id);
    return { acknowledged: true, insertedId: document._id };
  });
  const update = vi.spyOn(collection, 'updateOne').mockResolvedValue({
    acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null,
  });

  const { deps, provider } = setup();
  const execute = (id = runId) => runModelSwap(id, swapModel, { ...deps, checks: new ModelSwapStore() });
  const results = await Promise.all([execute(), execute(runId.toUpperCase())]);
  expect(results.map(({ status }) => status).sort()).toEqual(['completed', 'not_claimed']);
  expect(provider.callCount).toBe(2);
  await expect(execute()).resolves.toEqual({ status: 'not_claimed' });
  expect(provider.callCount).toBe(2);

  expect(insert).toHaveBeenCalledTimes(3);
  const key = runId + ':' + swapModel;
  expect(insert.mock.calls[0][0]).toMatchObject({ _id: key, status: 'running', ...identity });
  expect(update).toHaveBeenCalledExactlyOnceWith(
    { _id: key, status: 'running' },
    { $set: { status: 'completed', originalScore: 1, swapScore: 0.5, caseCount: 2, difference: -0.5,
      updatedAt: expect.any(Date) }, $setOnInsert: { createdAt: expect.any(Date) } },
    { runValidators: true },
  );

  await expect(new ModelSwapStore().claim({ ...identity, swapModel: 'another-swap' })).resolves.toBe(true);
});

it('looks up the latest completed comparison in deterministic order', async () => {
  const find = vi.spyOn(mongoose.model('ModelSwapCheck').collection, 'findOne').mockResolvedValue({
    ...expectedComparison, status: 'completed',
  });

  await expect(new ModelSwapStore().getLatestCompleted(runId.toUpperCase())).resolves.toEqual(expectedComparison);
  expect(find).toHaveBeenCalledExactlyOnceWith(
    { runId, status: 'completed' }, expect.objectContaining({ sort: { updatedAt: -1, _id: 1 } }),
  );
});

it('spends the saved attempt cap on a retry and leaves a failed claim closed', async () => {
  const { deps, provider } = setup(() => { throw new LlmError('timeout', privateDetail); });
  deps.runs.getById.mockResolvedValue({ ...completed, maxTargetCalls: 1 });
  deps.checks.claim.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(runModelSwap(runId, swapModel, deps)).rejects.toMatchObject({ kind: 'run_budget_exhausted' });
  expect(provider.callCount).toBe(1);
  expect(deps.checks.fail).toHaveBeenCalledExactlyOnceWith(identity, {
    vendorAttempts: 1, lastProviderErrorKind: 'timeout',
  });
  expect(deps.checks.complete).not.toHaveBeenCalled();
  await expect(runModelSwap(runId, swapModel, deps)).resolves.toEqual({ status: 'not_claimed' });
  expect(provider.callCount).toBe(1);
});

it('uses one vendor attempt for two held-out cases when one already has a cached response', async () => {
  const { deps, gateway, provider } = setup();
  await gateway.generateSwap({ system: selectedPrompt, prompt: 'Extract B', responseFormat: 'json' });
  deps.runs.getById.mockResolvedValue({ ...completed, maxTargetCalls: 1 });

  await expect(runModelSwap(runId, swapModel, deps)).resolves.toEqual({ status: 'completed', comparison: expectedComparison });
  expect(provider.calls.map(({ prompt }) => prompt)).toEqual(['Extract B', 'Classify A']);
});

it('surfaces a failed completion write without marking the comparison failed', async () => {
  const { deps } = setup();
  deps.checks.complete.mockResolvedValue(false);
  await expect(runModelSwap(runId, swapModel, deps)).rejects.toThrow(/persist the model-swap comparison/);
  expect(deps.checks.fail).not.toHaveBeenCalled();
});

function cli(respond?: ConstructorParameters<typeof MockProvider>[0]) {
  const { deps, gateway, provider } = setup(respond);
  return {
    ...deps, provider,
    loadConfig: vi.fn(() => config),
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    createGateway: vi.fn(() => gateway),
    stdout: vi.fn<(line: string) => void>(),
    stderr: vi.fn<(line: string) => void>(),
  };
}

it('keeps the last provider error after two failed attempts exhaust the cap', async () => {
  const deps = cli((_request, index) => {
    throw new LlmError(index === 0 ? 'timeout' : 'server_error', privateDetail);
  });
  deps.runs.getById.mockResolvedValue({ ...completed, maxTargetCalls: 2 });

  await expect(runModelSwapCli([runId], deps)).resolves.toBe(1);
  expect(deps.provider.callCount).toBe(2);
  expect(deps.checks.fail).toHaveBeenCalledExactlyOnceWith(identity, {
    vendorAttempts: 2, lastProviderErrorKind: 'server_error',
  });
  expect(deps.stderr).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
    error: 'run_budget_exhausted', vendorAttempts: 2, lastProviderErrorKind: 'server_error',
  }));
});

it.each([
  { args: ['short'], error: 'invalid_run_id' },
  { args: [runId + '\n'], error: 'invalid_run_id' },
  { args: [runId, 'extra'], error: 'invalid_arguments' },
])('rejects arguments before loading config or connecting ($error)', async ({ args, error }) => {
  const deps = cli();
  await expect(runModelSwapCli(args, deps)).resolves.toBe(1);
  expect(deps.stderr).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ error }));
  expect(deps.loadConfig).not.toHaveBeenCalled();
  expect(deps.connect).not.toHaveBeenCalled();
});

it('returns a safe code for a duplicate check and spends no quota', async () => {
  const deps = cli();
  deps.checks.claim.mockResolvedValueOnce(false);
  await expect(runModelSwapCli([runId], deps)).resolves.toBe(1);
  expect(deps.disconnect).toHaveBeenCalledOnce();
  expect(deps.stderr).toHaveBeenCalledExactlyOnceWith('{"error":"not_claimed"}');
  expect(deps.stdout).not.toHaveBeenCalled();
  expect(deps.provider.callCount).toBe(0);
});

it('prints only the persisted comparison after disconnecting', async () => {
  const deps = cli();
  await expect(runModelSwapCli([runId], deps)).resolves.toBe(0);
  expect(deps.disconnect).toHaveBeenCalledOnce();
  expect(deps.disconnect.mock.invocationCallOrder[0]).toBeLessThan(deps.stdout.mock.invocationCallOrder[0]);
  expect(deps.stdout).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ ...expectedComparison, outcome: 'completed' }));
  expect(deps.stderr).not.toHaveBeenCalled();
});

it.each([
  { error: new LlmError('auth', privateDetail), code: 'auth' },
  { error: new Error(privateDetail), code: 'model_swap_failed' },
])('still disconnects and prints only the safe $code on failure', async ({ error, code }) => {
  const deps = cli();
  deps.checks.claim.mockRejectedValue(error);
  await expect(runModelSwapCli([runId], deps)).resolves.toBe(1);
  expect(deps.disconnect).toHaveBeenCalledOnce();
  expect(deps.stdout).not.toHaveBeenCalled();
  expect(deps.stderr).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ error: code }));
  expect(deps.provider.callCount).toBe(0);
});
