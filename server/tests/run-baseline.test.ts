import mongoose from 'mongoose';
import { afterEach, expect, it, vi } from 'vitest';
import type { EvalSuiteSnapshot } from '../src/eval/evalSuiteStore.js';
import { LlmError } from '../src/llm/errors.js';
import type { LlmGateway } from '../src/llm/llmGateway.js';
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
  const createGateway = vi.fn((_model: string) => ({ generateTarget }));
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
  expect(generateTarget.mock.calls).toEqual([
    [{ prompt: 'First case input', system: savedPrompt }, opts],
    [{ prompt: 'Second case input', system: savedPrompt, responseFormat: 'json' }, opts],
  ]);
  expect(generateTarget.mock.calls.every(([, options]) => options === opts)).toBe(true);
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
