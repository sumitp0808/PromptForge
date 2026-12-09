import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { RunRecord, RunStore } from '../src/runs/runStore.js';

const runId = '507f1f77bcf86cd799439012';
const route = '/runs/' + runId + '/optimization';
const createdAt = new Date('2026-07-15T12:00:00Z');
const enqueuedAt = new Date('2026-07-15T12:05:00Z');
const queued: RunRecord = {
  id: runId, suiteId: '507f1f77bcf86cd799439011', status: 'queued',
  baselinePrompt: 'Private baseline', targetModel: 'target', maxTargetCalls: 10, createdAt, updatedAt: createdAt,
};
const expectedResponse = { runId, status: 'queued', enqueuedAt: enqueuedAt.toISOString() };

function setup(initial: RunRecord | null = queued) {
  let saved = initial;
  const enqueueOptimization = vi.fn<RunStore['enqueueOptimization']>()
    .mockImplementation(async (id, seed, maxRounds) => {
      if (!saved || saved.id !== id.toLowerCase() || saved.status !== 'queued' || saved.optimizationQueue) return undefined;
      saved = { ...saved, optimizationQueue: { seed, maxRounds, enqueuedAt } };
      return saved;
    });
  const getById = vi.fn<RunStore['getById']>().mockImplementation(async (id) =>
    saved?.id === id.toLowerCase() ? saved : undefined);
  const app = createApp({
    checkDb: async () => true,
    runs: {
      getSuiteById: vi.fn(), createRun: vi.fn(), targetModel: 'target', maxTargetCallsPerRun: 10,
      optimization: { enqueueOptimization, getById },
    },
  });
  return { app, enqueueOptimization, getById, currentRun: () => saved };
}

it.each([
  { body: { seed: '  seed-v1  ' }, maxRounds: 4 },
  { body: { seed: 0, maxRounds: 0 }, maxRounds: 0 },
  { body: { seed: 2.5, maxRounds: 4 }, maxRounds: 4 },
])('queues an eligible run and returns only its ID, queued status, and timestamp', async ({ body, maxRounds }) => {
  const { app, enqueueOptimization, getById } = setup();
  const inputId = runId.toUpperCase();
  const response = await request(app).post('/runs/' + inputId + '/optimization').send(body).expect(202);

  expect(response.body).toEqual(expectedResponse);
  expect(enqueueOptimization).toHaveBeenCalledExactlyOnceWith(inputId, body.seed, maxRounds);
  expect(getById).not.toHaveBeenCalled();
});

it.each([
  { label: 'short ID', path: '/runs/short/optimization', body: { seed: 'seed-v1' } },
  { label: 'non-hex ID', path: '/runs/' + 'z'.repeat(24) + '/optimization', body: { seed: 'seed-v1' } },
  { label: 'ID with a trailing newline', path: '/runs/' + runId + '%0A/optimization', body: { seed: 'seed-v1' } },
  { label: 'malformed ID encoding', path: '/runs/%ZZ/optimization', body: { seed: 'seed-v1' } },
  { label: 'missing seed', path: route, body: {} },
  { label: 'blank seed', path: route, body: { seed: ' \t ' } },
  { label: 'null seed', path: route, body: { seed: null } },
  { label: 'object seed', path: route, body: { seed: { private: 'must-not-echo' } } },
  { label: 'boolean seed', path: route, body: { seed: true } },
  { label: 'negative round limit', path: route, body: { seed: 'seed', maxRounds: -1 } },
  { label: 'round limit above four', path: route, body: { seed: 'seed', maxRounds: 5 } },
  { label: 'fractional round limit', path: route, body: { seed: 'seed', maxRounds: 1.5 } },
  { label: 'string round limit', path: route, body: { seed: 'seed', maxRounds: '2' } },
  { label: 'null round limit', path: route, body: { seed: 'seed', maxRounds: null } },
  { label: 'unknown field', path: route, body: { seed: 'seed', prompt: 'must-not-echo' } },
  { label: 'array body', path: route, body: [{ seed: 'seed' }] },
])('rejects $label without calling either store method', async ({ path, body }) => {
  const { app, enqueueOptimization, getById } = setup();

  const response = await request(app).post(path).send(body).expect(400);
  expect(response.body).toEqual({ error: 'Invalid run request' });
  expect(enqueueOptimization).not.toHaveBeenCalled();
  expect(getById).not.toHaveBeenCalled();
});

it.each([
  { label: 'malformed JSON', body: '{"seed":"must-not-echo",}' },
  { label: 'a non-finite number', body: '{"seed":1e999}' },
])('rejects $label with generic JSON before calling either method', async ({ body }) => {
  const { app, enqueueOptimization, getById } = setup();

  const response = await request(app).post(route).type('json').send(body).expect(400);
  expect(response.body).toEqual({ error: 'Invalid run request' });
  expect(enqueueOptimization).not.toHaveBeenCalled();
  expect(getById).not.toHaveBeenCalled();
});

it('returns 404 for a missing run after the atomic enqueue matches nothing', async () => {
  const { app, enqueueOptimization, getById } = setup(null);

  const response = await request(app).post(route).send({ seed: 'missing' }).expect(404);
  expect(response.body).toEqual({ error: 'Run not found' });
  expect(enqueueOptimization).toHaveBeenCalledExactlyOnceWith(runId, 'missing', 4);
  expect(getById).toHaveBeenCalledExactlyOnceWith(runId);
  expect(enqueueOptimization.mock.invocationCallOrder[0]).toBeLessThan(getById.mock.invocationCallOrder[0]);
});

it('returns 409 on a repeat and preserves the original settings and position', async () => {
  const { app, getById, currentRun } = setup();
  await request(app).post(route).send({ seed: 'original', maxRounds: 1 }).expect(202);
  const originalEntry = currentRun()?.optimizationQueue;
  expect(originalEntry).toEqual({ seed: 'original', maxRounds: 1, enqueuedAt });

  const repeat = await request(app).post(route).send({ seed: 'new', maxRounds: 4 }).expect(409);
  expect(repeat.body).toEqual({ error: 'Run cannot be enqueued' });
  expect(getById).toHaveBeenCalledExactlyOnceWith(runId);
  expect(currentRun()?.optimizationQueue).toBe(originalEntry);
});

it.each(['baseline_running', 'optimization_running', 'baseline_completed', 'optimization_completed', 'failed'] as const)(
  'returns 409 for a %s run',
  async (status) => {
    const { app, getById, currentRun } = setup({ ...queued, status });

    const response = await request(app).post(route).send({ seed: 'ignored' }).expect(409);
    expect(response.body).toEqual({ error: 'Run cannot be enqueued' });
    expect(getById).toHaveBeenCalledExactlyOnceWith(runId);
    expect(currentRun()).not.toHaveProperty('optimizationQueue');
  },
);

it.each(['enqueueOptimization', 'getById'] as const)('returns a generic 503 when %s fails', async (method) => {
  const { app, enqueueOptimization, getById } = setup(null);
  const failure = new Error('driver error: mongodb://fake-user:fake-password@private-host');
  const operations = { enqueueOptimization, getById };
  operations[method].mockRejectedValueOnce(failure);

  const response = await request(app).post(route).send({ seed: 'seed' }).expect(503);
  expect(response.body).toEqual({ error: 'Run persistence is unavailable' });
  expect(response.text).not.toContain('fake-password');
  expect(enqueueOptimization).toHaveBeenCalledOnce();
  expect(getById).toHaveBeenCalledTimes(method === 'getById' ? 1 : 0);
});
