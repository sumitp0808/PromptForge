import mongoose from 'mongoose';
import { afterEach, expect, it, vi } from 'vitest';
import type { EvalSuiteSnapshot } from '../src/eval/evalSuiteStore.js';
import { AttemptBudget } from '../src/llm/attemptBudget.js';
import { FakeClock } from '../src/llm/clock.js';
import { LlmError } from '../src/llm/errors.js';
import { createLlmGateway } from '../src/llm/llmGateway.js';
import type { LlmGateway } from '../src/llm/llmGateway.js';
import { MockProvider, scriptedResponses } from '../src/llm/mockProvider.js';
import { pacificDay } from '../src/llm/pacificDay.js';
import { InMemoryQuotaStore } from '../src/llm/quotaStore.js';
import { InMemoryResponseCacheStore } from '../src/llm/responseCacheStore.js';
import { runBaseline } from '../src/runs/runBaseline.js';
import { RunStore } from '../src/runs/runStore.js';

const runId = '507f1f77bcf86cd799439012';
const suiteId = '507f1f77bcf86cd799439011';
const savedPrompt = '  Baseline prompt saved with whitespace.\n';
const targetModel = 'saved-target-model';
const createdAt = new Date('2026-07-15T12:00:00Z');
const suite: EvalSuiteSnapshot = {
  id: suiteId,
  createdAt,
  cases: [
    { id: 'a', kind: 'classification', input: 'First case input', expected: 'correct' },
    { id: 'b', kind: 'extraction', input: 'Second case input', expected: { a: 1, b: 2, c: 3 } },
  ],
};
const summary = { score: (1 + 1 / 3) / 2, caseCount: 2, usage: { inputTokens: 18, outputTokens: 5 } };

function setup(maxTargetCalls = 2) {
  const store = new RunStore();
  const { collection } = mongoose.model('EvalRun');
  let doc = {
    _id: new mongoose.Types.ObjectId(runId),
    suiteId: new mongoose.Types.ObjectId(suiteId),
    baselinePrompt: savedPrompt,
    targetModel,
    maxTargetCalls,
    status: 'queued',
    createdAt,
    updatedAt: createdAt,
  };
  const update = vi.spyOn(collection, 'findOneAndUpdate').mockImplementation(async (filter, change) => {
    if (String(filter._id) !== runId || (filter.status !== undefined && filter.status !== doc.status)) return null;
    if (Array.isArray(change)) throw new Error('Unexpected update pipeline in test stub');
    doc = { ...doc, ...change.$set };
    return doc;
  });
  vi.spyOn(collection, 'findOne').mockImplementation(async (filter) => String(filter._id) === runId ? doc : null);

  const getSuiteById = vi.fn<(id: string) => Promise<EvalSuiteSnapshot | undefined>>().mockResolvedValue(suite);
  const generateTarget = vi.fn<LlmGateway['generateTarget']>()
    .mockResolvedValueOnce({ text: 'correct', model: targetModel, usage: { inputTokens: 7, outputTokens: 2 } })
    .mockResolvedValueOnce({ text: '{"a":1}', model: targetModel, usage: { inputTokens: 11, outputTokens: 3 } });
  const createGateway = vi.fn<(model: string) => Pick<LlmGateway, 'generateTarget'>>(() => ({ generateTarget }));
  const deps = {
    claimBaseline: store.claimBaseline.bind(store),
    completeBaseline: store.completeBaseline.bind(store),
    failBaseline: store.failBaseline.bind(store),
    getSuiteById,
    createGateway,
  };
  return { store, deps, update, getSuiteById, createGateway, generateTarget };
}

afterEach(() => vi.restoreAllMocks());

it('uses the saved suite, target and prompt and atomically persists the baseline summary', async () => {
  const { store, deps, update, getSuiteById, createGateway, generateTarget } = setup();
  const opts = { signal: new AbortController().signal };

  const outcome = await runBaseline(runId, deps, opts);
  expect(outcome).toMatchObject({
    status: 'baseline_completed',
    run: { id: runId, status: 'baseline_completed', baselineSummary: summary },
  });
  expect(getSuiteById).toHaveBeenCalledExactlyOnceWith(suiteId);
  expect(update.mock.invocationCallOrder[0]).toBeLessThan(getSuiteById.mock.invocationCallOrder[0]);
  expect(createGateway).toHaveBeenCalledExactlyOnceWith(targetModel);
  expect(generateTarget.mock.calls.map(([request]) => request)).toEqual([
    { prompt: 'First case input', system: savedPrompt },
    { prompt: 'Second case input', system: savedPrompt, responseFormat: 'json' },
  ]);
  const firstOptions = generateTarget.mock.calls[0][1];
  expect(firstOptions?.signal).toBe(opts.signal);
  expect(firstOptions?.targetAttemptBudget).toBeInstanceOf(AttemptBudget);
  expect(generateTarget.mock.calls[1][1]).toBe(firstOptions);
  const [, action] = update.mock.calls[1];
  expect(action).toMatchObject({ $set: { status: 'baseline_completed', baselineSummary: summary } });
  expect(action).not.toHaveProperty('$set.cases');
  expect(update).toHaveBeenNthCalledWith(2,
    { _id: new mongoose.Types.ObjectId(runId), status: 'baseline_running' },
    expect.any(Object),
    expect.objectContaining({ returnDocument: 'after' }),
  );
  expect(await store.getById(runId)).toMatchObject({ status: 'baseline_completed', baselineSummary: summary });
});

it('permits only one concurrent execution claim and evaluates the suite once', async () => {
  const { deps, getSuiteById, createGateway, generateTarget } = setup();

  const attempts = await Promise.all([runBaseline(runId, deps), runBaseline(runId, deps)]);
  expect(attempts.map(({ status }) => status).sort()).toEqual(['baseline_completed', 'not_claimed']);
  expect(getSuiteById).toHaveBeenCalledOnce();
  expect(createGateway).toHaveBeenCalledOnce();
  expect(generateTarget).toHaveBeenCalledTimes(2);
});

it('filters every RunStore transition by both run ID and source status', async () => {
  const { store, update } = setup();

  await expect(store.completeBaseline(runId, summary)).resolves.toBeUndefined();
  await expect(store.claimBaseline(runId)).resolves.toMatchObject({ status: 'baseline_running' });
  await expect(store.claimBaseline(runId)).resolves.toBeUndefined();
  await expect(store.failBaseline(runId, 'evaluation_failed')).resolves.toMatchObject({
    status: 'failed', failureCode: 'evaluation_failed',
  });
  await expect(store.completeBaseline(runId, summary)).resolves.toBeUndefined();

  expect(update.mock.calls.map(([filter]) => ({ ...filter, _id: String(filter._id) }))).toEqual([
    { _id: runId, status: 'baseline_running' },
    { _id: runId, status: 'queued' },
    { _id: runId, status: 'queued' },
    { _id: runId, status: 'baseline_running' },
    { _id: runId, status: 'baseline_running' },
  ]);
});

it('fails a run with a missing suite without creating a gateway', async () => {
  const { store, deps, getSuiteById, createGateway, generateTarget } = setup();
  getSuiteById.mockResolvedValueOnce(undefined);

  await expect(runBaseline(runId, deps)).rejects.toThrow(/saved eval suite snapshot was not found/i);
  expect(await store.getById(runId)).toMatchObject({ status: 'failed', failureCode: 'suite_not_found' });
  expect(createGateway).not.toHaveBeenCalled();
  expect(generateTarget).not.toHaveBeenCalled();
});

it('fails a run when its planned case count exceeds the cap', async () => {
  const { store, deps, createGateway, generateTarget } = setup(1);

  await expect(runBaseline(runId, deps)).rejects.toThrow(/case count exceeds/i);
  expect(await store.getById(runId)).toMatchObject({ status: 'failed', failureCode: 'case_limit_exceeded' });
  expect(createGateway).not.toHaveBeenCalled();
  expect(generateTarget).not.toHaveBeenCalled();
});

it('leaves an already-aborted run unclaimed', async () => {
  const { store, deps, update, getSuiteById, generateTarget } = setup();

  await expect(runBaseline(runId, deps, { signal: AbortSignal.abort() })).rejects.toMatchObject({ kind: 'aborted' });
  expect(update).not.toHaveBeenCalled();
  expect(getSuiteById).not.toHaveBeenCalled();
  expect(generateTarget).not.toHaveBeenCalled();
  expect(await store.getById(runId)).toMatchObject({ status: 'queued' });
});

it('persists cancellation during evaluation and stops before the next case', async () => {
  const { store, deps, generateTarget } = setup();
  const controller = new AbortController();
  generateTarget.mockReset().mockImplementationOnce(async () => {
    controller.abort();
    return { text: 'correct', model: targetModel, usage: { inputTokens: 1, outputTokens: 1 } };
  });

  await expect(runBaseline(runId, deps, { signal: controller.signal })).rejects.toMatchObject({ kind: 'aborted' });
  expect(generateTarget).toHaveBeenCalledOnce();
  expect(await store.getById(runId)).toMatchObject({ status: 'failed', failureCode: 'aborted' });
});

it('persists only a failure code and propagates the original gateway error', async () => {
  const { store, deps, update, generateTarget } = setup();
  const error = new LlmError('timeout', 'Raw vendor message should not be stored');
  generateTarget.mockReset().mockRejectedValueOnce(error);

  await expect(runBaseline(runId, deps)).rejects.toBe(error);
  expect(generateTarget).toHaveBeenCalledOnce();
  const [, action] = update.mock.calls[1];
  expect(action).toMatchObject({ $set: { status: 'failed', failureCode: 'evaluation_failed' } });
  expect(JSON.stringify(action)).not.toContain(error.message);
  expect(await store.getById(runId)).not.toHaveProperty('baselineSummary');
});

it('surfaces a completion write failure without reporting completion or trying to overwrite it', async () => {
  const { store, deps, update, generateTarget } = setup();
  const error = new Error('Completion write failed');
  generateTarget.mockReset().mockImplementationOnce(async () => {
    update.mockRejectedValueOnce(error);
    return { text: 'correct', model: targetModel, usage: { inputTokens: 1, outputTokens: 1 } };
  }).mockResolvedValueOnce({ text: '{}', model: targetModel, usage: { inputTokens: 1, outputTokens: 1 } });

  await expect(runBaseline(runId, deps)).rejects.toBe(error);
  expect(update).toHaveBeenCalledTimes(2);
  expect(await store.getById(runId)).toMatchObject({ status: 'baseline_running' });
});

it('surfaces a failure write error in place of the original evaluation error', async () => {
  const { deps, update, generateTarget } = setup();
  const error = new Error('Failure write failed');
  generateTarget.mockReset().mockImplementationOnce(async () => {
    update.mockRejectedValueOnce(error);
    throw new LlmError('timeout', 'The request timed out');
  });

  await expect(runBaseline(runId, deps)).rejects.toBe(error);
  expect(update).toHaveBeenCalledTimes(2);
});

it('rejects when the conditional completion write matches no run', async () => {
  const { deps, update, generateTarget } = setup();
  generateTarget.mockReset().mockImplementationOnce(async () => {
    update.mockResolvedValueOnce(null);
    return { text: 'correct', model: targetModel, usage: { inputTokens: 1, outputTokens: 1 } };
  }).mockResolvedValueOnce({ text: '{}', model: targetModel, usage: { inputTokens: 1, outputTokens: 1 } });

  await expect(runBaseline(runId, deps)).rejects.toThrow(/could not persist baseline completion/i);
  expect(update).toHaveBeenCalledTimes(2);
});

function setupBudgetedGateway(items: Array<string | LlmError>) {
  const clock = new FakeClock();
  const wallNow = () => createdAt.getTime();
  const quotaStore = new InMemoryQuotaStore();
  const respond = scriptedResponses(items);
  const provider = new MockProvider((req, index) => {
    clock.advance(1);
    return respond(req, index);
  });
  const gateway = createLlmGateway({
    TARGET_MODEL: targetModel, SWAP_MODEL: 'swap', META_MODELS: ['meta'],
    TARGET_RPM: 60_000, META_RPM: 60_000, TARGET_DAILY_GUARD: 20, META_DAILY_GUARD: 20,
  }, { provider, quotaStore, cacheStore: new InMemoryResponseCacheStore({ wallNow }), clock, wallNow, random: () => 0 });
  return { gateway, provider, quotaStore };
}

it('fails on actual attempts when retries exhaust a budget that fit the planned cases', async () => {
  const { store, deps, createGateway } = setup(2);
  const { gateway, provider, quotaStore } = setupBudgetedGateway([
    new LlmError('timeout', 'First attempt timed out'), 'correct',
  ]);
  createGateway.mockReturnValue(gateway);
  const generate = gateway.generateTarget;
  let gatewayError: unknown;
  vi.spyOn(gateway, 'generateTarget').mockImplementation(async (...args) => {
    try {
      return await generate(...args);
    } catch (error) {
      gatewayError = error;
      throw error;
    }
  });

  const result = runBaseline(runId, deps);
  await expect(result).rejects.toMatchObject({ kind: 'run_budget_exhausted', retryable: false });
  await expect(result).rejects.toBe(gatewayError);
  expect(provider.calls.map(({ prompt }) => prompt)).toEqual(['First case input', 'First case input']);
  expect(await quotaStore.used(targetModel, pacificDay(createdAt.getTime()))).toBe(2);
  const run = await store.getById(runId);
  expect(run).toMatchObject({ status: 'failed', failureCode: 'run_budget_exhausted' });
  expect(run).not.toHaveProperty('baselineSummary');
});

it('gives two runs independent budgets while reusing the same gateway', async () => {
  const secondId = '507f1f77bcf86cd799439013';
  const { deps, createGateway } = setup(2);
  const { gateway, provider, quotaStore } = setupBudgetedGateway(['correct', '{}', 'correct', '{}']);
  const generate = vi.spyOn(gateway, 'generateTarget');
  createGateway.mockReturnValue(gateway);

  await expect(runBaseline(runId, deps)).resolves.toMatchObject({ status: 'baseline_completed' });
  const secondRun = {
    id: secondId, suiteId, targetModel, maxTargetCalls: 2, baselinePrompt: 'Different saved baseline',
    status: 'baseline_running', createdAt, updatedAt: createdAt,
  } as const;
  await expect(runBaseline(secondId, {
    ...deps,
    claimBaseline: vi.fn().mockResolvedValue(secondRun),
    completeBaseline: vi.fn().mockResolvedValue({ ...secondRun, status: 'baseline_completed' }),
  })).resolves.toMatchObject({ status: 'baseline_completed' });

  expect(createGateway.mock.calls).toEqual([[targetModel], [targetModel]]);
  expect(provider.callCount).toBe(4);
  expect(await quotaStore.used(targetModel, pacificDay(createdAt.getTime()))).toBe(4);
  const budgets = generate.mock.calls.map(([, opts]) => opts?.targetAttemptBudget);
  expect(budgets[0]).toBeInstanceOf(AttemptBudget);
  expect(budgets[2]).toBeInstanceOf(AttemptBudget);
  expect(budgets[0]).toBe(budgets[1]);
  expect(budgets[2]).toBe(budgets[3]);
  expect(budgets[0]).not.toBe(budgets[2]);
});
