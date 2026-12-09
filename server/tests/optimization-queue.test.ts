import mongoose from 'mongoose';
import { afterEach, expect, it, vi } from 'vitest';
import { RunStore } from '../src/runs/runStore.js';
import type { OptimizationQueueEntry, RunRecord, RunStatus } from '../src/runs/runStore.js';

const suiteId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');
const older = new Date('2026-07-15T12:00:00Z');
const newer = new Date('2026-07-15T12:05:00Z');
const timestampPath = 'optimizationQueue.enqueuedAt';

function run(id: number, status: RunStatus = 'queued', optimizationQueue?: OptimizationQueueEntry) {
  return {
    _id: new mongoose.Types.ObjectId(id.toString(16).padStart(24, '0')), suiteId, status,
    baselinePrompt: 'Baseline', targetModel: 'target', maxTargetCalls: 10, createdAt: older, updatedAt: older,
    ...(optimizationQueue && { optimizationQueue }),
  };
}

function setup(...records: ReturnType<typeof run>[]) {
  const model = mongoose.model('EvalRun');
  const { collection } = model;
  const update = vi.spyOn(collection, 'findOneAndUpdate').mockImplementation(async (filter, action) => {
    const doc = records.find((item) => String(item._id) === String(filter._id));
    if (!doc || (filter.status !== undefined && doc.status !== filter.status)) return null;
    if (filter.optimizationQueue?.$exists === false && Object.hasOwn(doc, 'optimizationQueue')) return null;
    if (Array.isArray(action)) throw new Error('Unexpected update pipeline');
    const changes = mongoose.mongo.BSON.deserialize(mongoose.mongo.BSON.serialize(action.$set ?? {}));
    Object.assign(doc, changes);
    return doc;
  });
  const find = vi.spyOn(collection, 'findOne').mockImplementation(async (filter, options) => {
    const matched = records.filter((doc) =>
      (filter.status === undefined || filter.status === doc.status)
      && (filter[timestampPath]?.$exists !== true || doc.optimizationQueue?.enqueuedAt !== undefined));
    const sort = options?.sort as Record<string, number> | undefined;
    matched.sort((a, b) => {
      if (sort?.[timestampPath] === 1) {
        const timeOrder = (a.optimizationQueue?.enqueuedAt.getTime() ?? 0)
          - (b.optimizationQueue?.enqueuedAt.getTime() ?? 0);
        if (timeOrder !== 0) return timeOrder;
      }
      return sort?._id === 1 ? a._id.toHexString().localeCompare(b._id.toHexString()) : 0;
    });
    return matched[0] ?? null;
  });
  return { store: new RunStore(), update, find, model };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('enqueues with a single conditional write and preserves the first settings and timestamp on repeat', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(older);
  const doc = run(1);
  const id = doc._id.toHexString();
  const { store, update } = setup(doc);
  const settings = { seed: '  first seed  ', maxRounds: 0, enqueuedAt: older };

  const first = await store.enqueueOptimization(id, settings.seed, settings.maxRounds);
  expect(first).toMatchObject({ id, status: 'queued', optimizationQueue: settings });
  expect(update).toHaveBeenNthCalledWith(1,
    { _id: doc._id, status: 'queued', optimizationQueue: { $exists: false } },
    expect.objectContaining({ $set: expect.objectContaining({ optimizationQueue: expect.objectContaining(settings) }) }),
    expect.objectContaining({ returnDocument: 'after' }),
  );

  vi.setSystemTime(newer);
  await expect(store.enqueueOptimization(id, 42, 4)).resolves.toBeUndefined();
  const saved: RunRecord | undefined = await store.getById(id);
  expect(saved?.optimizationQueue).toEqual(settings);
  await expect(store.findNextOptimizationJob()).resolves.toEqual({ runId: id, seed: settings.seed, maxRounds: 0 });
  expect(update).toHaveBeenCalledTimes(2);
});

it.each(['baseline_running', 'optimization_running', 'baseline_completed', 'optimization_completed', 'failed'] as const)(
  'does not enqueue a %s run',
  async (status) => {
    const doc = run(1, status);
    const { store, update } = setup(doc);

    await expect(store.enqueueOptimization(doc._id.toHexString(), 0, 4)).resolves.toBeUndefined();
    expect(doc).not.toHaveProperty('optimizationQueue');
    expect(update.mock.calls[0][0]).toMatchObject({ status: 'queued', optimizationQueue: { $exists: false } });
  },
);

it('accepts a numeric zero seed and the upper round limit', async () => {
  const doc = run(1);
  const { store } = setup(doc);

  await expect(store.enqueueOptimization(doc._id.toHexString(), 0, 4))
    .resolves.toMatchObject({ optimizationQueue: { seed: 0, maxRounds: 4 } });
});

it.each(['', ' \n\t ', NaN, Infinity])('rejects an invalid seed (%s) before writing', async (seed) => {
  const doc = run(1);
  const { store, update } = setup(doc);

  await expect(store.enqueueOptimization(doc._id.toHexString(), seed, 4)).rejects.toThrow(/optimization seed/i);
  expect(update).not.toHaveBeenCalled();
});

it.each([-1, 5, 1.5, NaN, Infinity])('rejects an invalid round limit (%s) before writing', async (maxRounds) => {
  const doc = run(1);
  const { store, update } = setup(doc);

  await expect(store.enqueueOptimization(doc._id.toHexString(), 'seed', maxRounds)).rejects.toThrow(/integer from 0 to 4/);
  expect(update).not.toHaveBeenCalled();
});

it('reads the oldest explicitly enqueued job, using the smaller ID to break ties', async () => {
  const early = run(4, 'queued', { seed: 42, maxRounds: 2, enqueuedAt: older });
  const sameTime = run(5, 'queued', { seed: 'second', maxRounds: 1, enqueuedAt: older });
  const late = run(1, 'queued', { seed: 'late', maxRounds: 4, enqueuedAt: newer });
  const claimed = run(2, 'optimization_running', { seed: 'claimed', maxRounds: 3, enqueuedAt: older });
  const { store, update, find, model } = setup(late, sameTime, claimed, run(3), early);
  const job = { runId: early._id.toHexString(), seed: 42, maxRounds: 2 };

  await expect(store.findNextOptimizationJob()).resolves.toEqual(job);
  await expect(store.findNextOptimizationJob()).resolves.toEqual(job);
  expect(find).toHaveBeenCalledWith(
    { status: 'queued', [timestampPath]: { $exists: true } },
    expect.objectContaining({ sort: { [timestampPath]: 1, _id: 1 } }),
  );
  expect(model.schema.indexes().map(([keys]) => Object.entries(keys))).toContainEqual(
    Object.entries({ status: 1, [timestampPath]: 1, _id: 1 }),
  );
  expect(update).not.toHaveBeenCalled();

  await store.claimOptimization(early._id.toHexString());
  await expect(store.findNextOptimizationJob()).resolves.toEqual({
    runId: sameTime._id.toHexString(), seed: 'second', maxRounds: 1,
  });
});

it('returns undefined when only manually queued, claimed, or terminal runs remain', async () => {
  const metadata = { seed: 'earlier', maxRounds: 1, enqueuedAt: older };
  const { store, update } = setup(
    run(1), run(2, 'baseline_running', metadata), run(3, 'optimization_running', metadata),
    run(4, 'baseline_completed', metadata), run(5, 'optimization_completed', metadata), run(6, 'failed', metadata),
  );

  await expect(store.findNextOptimizationJob()).resolves.toBeUndefined();
  expect(update).not.toHaveBeenCalled();
});
