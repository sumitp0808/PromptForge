import mongoose from 'mongoose';
import { afterEach, expect, it, vi } from 'vitest';
import { RunStore } from '../src/runs/runStore.js';
import type { OptimizationSummary, RunRecord } from '../src/runs/runStore.js';

const epoch = Date.parse('2026-07-15T12:00:00Z');
const leaseMs = 30;
const enqueuedAt = new Date(epoch);
const queue = { seed: 'seed', maxRounds: 2, enqueuedAt };
const summary: OptimizationSummary = {
  selectedPrompt: 'winner', seed: 'seed', roundScores: [1],
  baseline: { optimization: 0, heldOut: 0 }, winner: { optimization: 1, heldOut: 1 },
  splitSizes: { optimization: 1, heldOut: 1 }, heldOutDifference: 1,
};

type Row = Omit<RunRecord, 'id' | 'suiteId'> & {
  _id: mongoose.Types.ObjectId;
  suiteId: mongoose.Types.ObjectId;
  workerLease?: { token: string; expiresAt: Date };
};

function run(status: RunRecord['status'] = 'queued'): Row {
  return {
    _id: new mongoose.Types.ObjectId(), suiteId: new mongoose.Types.ObjectId(),
    baselinePrompt: 'Baseline', targetModel: 'target', maxTargetCalls: 10, status,
    createdAt: enqueuedAt, updatedAt: enqueuedAt,
  };
}

function setup(...rows: Row[]) {
  let now = epoch;
  const { collection } = mongoose.model('EvalRun');

  function matches(row: Row, filter: mongoose.mongo.Document): boolean {
    if (filter._id && String(filter._id) !== String(row._id)) return false;
    if (filter.status && filter.status !== row.status) return false;
    if (filter['optimizationQueue.enqueuedAt']?.$exists && !row.optimizationQueue) return false;
    if (filter.workerLease?.$exists === false && row.workerLease) return false;
    if (filter['workerLease.token'] !== undefined && row.workerLease?.token !== filter['workerLease.token']) return false;
    if (filter['workerLease.expiresAt']?.$type === 'date' && !row.workerLease) return false;
    const expiry = row.workerLease?.expiresAt.getTime();
    if (filter.$expr?.$gt) {
      expect(filter.$expr.$gt).toEqual(['$workerLease.expiresAt', '$$NOW']);
      return expiry !== undefined && expiry > now;
    }
    if (filter.$expr?.$lte) {
      expect(filter.$expr.$lte).toEqual(['$workerLease.expiresAt', '$$NOW']);
      return expiry !== undefined && expiry <= now;
    }
    return true;
  }

  function apply(row: Row, change: mongoose.mongo.Document | mongoose.mongo.Document[]): void {
    if (!Array.isArray(change)) {
      Object.assign(row, change.$set);
      if (change.$unset?.workerLease) delete row.workerLease;
      return;
    }
    for (const stage of change) {
      const { workerLease, 'workerLease.expiresAt': expiry, ...set } = stage.$set;
      Object.assign(row, set);
      if (workerLease) {
        row.workerLease = { token: workerLease.token.$literal, expiresAt: new Date(now + workerLease.expiresAt.$add[1]) };
      }
      if (expiry && row.workerLease) row.workerLease.expiresAt = new Date(now + expiry.$add[1]);
    }
  }

  const write = vi.spyOn(collection, 'findOneAndUpdate').mockImplementation(async (filter, change) => {
    const row = rows.find((candidate) => matches(candidate, filter));
    if (!row) return null;
    apply(row, change);
    return row;
  });

  function updateRows(filter: mongoose.mongo.Document, change: mongoose.mongo.Document | mongoose.mongo.Document[], many: boolean) {
    const matched = rows.filter((candidate) => matches(candidate, filter));
    const changed = many ? matched : matched.slice(0, 1);
    for (const row of changed) apply(row, change);
    return { acknowledged: true, matchedCount: changed.length, modifiedCount: changed.length, upsertedCount: 0, upsertedId: null };
  }

  const renew = vi.spyOn(collection, 'updateOne').mockImplementation(async (filter, change) => updateRows(filter, change, false));
  const recover = vi.spyOn(collection, 'updateMany').mockImplementation(async (filter, change) => updateRows(filter, change, true));

  return { store: new RunStore(), write, renew, recover, advance: (ms: number) => { now += ms; } };
}

afterEach(() => vi.restoreAllMocks());

it('claims only explicitly enqueued jobs and sets the lease in the same write', async () => {
  const queued: Row = { ...run(), optimizationQueue: queue };
  const manual = run();
  const { store, write } = setup(queued, manual);
  const id = queued._id.toHexString();

  await expect(store.claimWorkerOptimization(manual._id.toHexString(), 'manual', leaseMs)).resolves.toBeUndefined();
  const claimed = await store.claimWorkerOptimization(id, 'first-token', leaseMs);
  expect(claimed).toMatchObject({ status: 'optimization_running', optimizationQueue: queue });
  expect(claimed).not.toHaveProperty('workerLease');
  expect(write).toHaveBeenNthCalledWith(2,
    { _id: queued._id, status: 'queued', workerLease: { $exists: false }, 'optimizationQueue.enqueuedAt': { $exists: true } },
    expect.arrayContaining([{ $set: {
      status: 'optimization_running',
      workerLease: { token: { $literal: 'first-token' }, expiresAt: { $add: ['$$NOW', leaseMs] } },
    } }]),
    expect.objectContaining({ returnDocument: 'after' }),
  );
  await expect(store.claimWorkerOptimization(id, 'second-token', leaseMs)).resolves.toBeUndefined();
  expect(queued.workerLease).toEqual({ token: 'first-token', expiresAt: new Date(epoch + leaseMs) });
});

it('requires a matching, unexpired token to renew or make a terminal write', async () => {
  const row: Row = { ...run(), optimizationQueue: queue };
  const { store, write, renew, advance } = setup(row);
  const id = row._id.toHexString();
  await store.claimWorkerOptimization(id, 'token', leaseMs);
  const claimTime = row.updatedAt;

  advance(10);
  await expect(store.renewWorkerOptimization(id, 'wrong', leaseMs)).resolves.toBe(false);
  await expect(store.renewWorkerOptimization(id, 'token', leaseMs)).resolves.toBe(true);
  expect(renew.mock.calls[1][1]).toEqual([{ $set: { 'workerLease.expiresAt': { $add: ['$$NOW', leaseMs] } } }]);
  expect(row.workerLease?.expiresAt).toEqual(new Date(epoch + 40));
  expect(row.updatedAt).toBe(claimTime);
  await expect(store.completeOptimization(id, summary)).resolves.toBeUndefined();
  await expect(store.failOptimization(id, 'evaluation_failed', undefined, 'wrong')).resolves.toBeUndefined();

  advance(30);
  await expect(store.renewWorkerOptimization(id, 'token', leaseMs)).resolves.toBe(false);
  await expect(store.completeOptimization(id, summary, 'token')).resolves.toBeUndefined();
  await expect(store.failOptimization(id, 'aborted', undefined, 'token')).resolves.toBeUndefined();
  expect(write.mock.calls.at(-1)?.[0]).toMatchObject({
    status: 'optimization_running', 'workerLease.token': 'token', $expr: { $gt: ['$workerLease.expiresAt', '$$NOW'] },
  });
  expect(row.status).toBe('optimization_running');
});

it('recovers only expired worker runs, never requeues them, and rejects the stale token afterward', async () => {
  const expired: Row = { ...run('optimization_running'), optimizationQueue: queue,
    workerLease: { token: 'stale', expiresAt: new Date(epoch) } };
  const active: Row = { ...run('optimization_running'),
    workerLease: { token: 'active', expiresAt: new Date(epoch + 1) } };
  const manual: Row = { ...run('optimization_running'), optimizationQueue: queue };
  const { store, recover } = setup(expired, active, manual);
  await store.recoverExpiredOptimizationRuns();

  expect(recover).toHaveBeenCalledExactlyOnceWith(
    { status: 'optimization_running', 'workerLease.expiresAt': { $type: 'date' },
      $expr: { $lte: ['$workerLease.expiresAt', '$$NOW'] } },
    expect.objectContaining({ $set: expect.objectContaining({ status: 'failed', failureCode: 'worker_interrupted' }),
      $unset: { workerLease: 1 } }),
    expect.objectContaining({ runValidators: true }),
  );
  expect(expired).toMatchObject({ status: 'failed', failureCode: 'worker_interrupted' });
  expect(expired).not.toHaveProperty('workerLease');
  expect(active.status).toBe('optimization_running');
  expect(manual.status).toBe('optimization_running');

  const id = expired._id.toHexString();
  await expect(store.completeOptimization(id, summary, 'stale')).resolves.toBeUndefined();
  await expect(store.failOptimization(id, 'aborted', undefined, 'stale')).resolves.toBeUndefined();
  await expect(store.claimWorkerOptimization(id, 'new-token', leaseMs)).resolves.toBeUndefined();
  expect(expired.failureCode).toBe('worker_interrupted');

  await expect(store.completeOptimization(active._id.toHexString(), summary, 'active'))
    .resolves.toMatchObject({ status: 'optimization_completed' });
  expect(active).not.toHaveProperty('workerLease');
  await expect(store.completeOptimization(manual._id.toHexString(), summary))
    .resolves.toMatchObject({ status: 'optimization_completed' });
});
