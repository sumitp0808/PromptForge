import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { RunRouteDependencies } from '../src/runs/runRoutes.js';

const suiteId = '507f1f77bcf86cd799439011';
const runId = '507f1f77bcf86cd799439012';
const baselinePrompt = ' \n  Preserve this exact prompt. \t  ';
const targetModel = 'configured-target';
const maxTargetCallsPerRun = 25;
const createdAt = new Date('2026-07-15T12:00:00Z');
const validBody = { suiteId, baselinePrompt };

function setup() {
  const getSuiteById = vi.fn<RunRouteDependencies['getSuiteById']>().mockResolvedValue({
    id: suiteId, createdAt, cases: [{ id: 'a', input: 'test', kind: 'classification', expected: 'yes' }],
  });
  const createRun = vi.fn<RunRouteDependencies['createRun']>().mockImplementation(async (input) => ({
    ...input, id: runId, status: 'queued', createdAt, updatedAt: createdAt,
  }));
  const app = createApp({
    checkDb: async () => true,
    runs: { getSuiteById, createRun, targetModel, maxTargetCallsPerRun },
  });

  return { app, getSuiteById, createRun };
}

it.each([
  { label: 'config default', body: validBody, expectedLimit: maxTargetCallsPerRun },
  { label: 'explicit limit', body: { ...validBody, maxTargetCalls: 8 }, expectedLimit: 8 },
  { label: 'explicit limit at cap', body: { ...validBody, maxTargetCalls: maxTargetCallsPerRun },
    expectedLimit: maxTargetCallsPerRun },
])('creates a queued run with the $label', async ({ body, expectedLimit }) => {
  const { app, getSuiteById, createRun } = setup();
  const response = await request(app).post('/runs').send(body).expect(201);
  const saved = { ...validBody, targetModel, maxTargetCalls: expectedLimit };

  expect(getSuiteById).toHaveBeenCalledExactlyOnceWith(suiteId);
  expect(createRun).toHaveBeenCalledExactlyOnceWith(saved);
  expect(response.body).toEqual({
    ...saved, id: runId, status: 'queued', createdAt: createdAt.toISOString(), updatedAt: createdAt.toISOString(),
  });
});

it.each([
  { label: 'short ID', body: { ...validBody, suiteId: 'must-not-echo' } },
  { label: 'non-hex ID', body: { ...validBody, suiteId: 'z'.repeat(24) } },
  { label: 'ID with a trailing newline', body: { ...validBody, suiteId: suiteId + '\n' } },
  { label: 'blank prompt', body: { ...validBody, baselinePrompt: ' \n\t' } },
  { label: 'missing prompt', body: { suiteId } },
  { label: 'zero limit', body: { ...validBody, maxTargetCalls: 0 } },
  { label: 'negative limit', body: { ...validBody, maxTargetCalls: -1 } },
  { label: 'fractional limit', body: { ...validBody, maxTargetCalls: 1.5 } },
  { label: 'string limit', body: { ...validBody, maxTargetCalls: '5' } },
  { label: 'null limit', body: { ...validBody, maxTargetCalls: null } },
  { label: 'unsafe limit', body: { ...validBody, maxTargetCalls: Number.MAX_SAFE_INTEGER + 1 } },
  { label: 'over-cap limit', body: { ...validBody, maxTargetCalls: maxTargetCallsPerRun + 1 } },
  { label: 'unknown field', body: { ...validBody, targetModel: 'must-not-echo' } },
  { label: 'array body', body: [validBody] },
])('rejects $label before calling either store', async ({ body }) => {
  const { app, getSuiteById, createRun } = setup();

  const response = await request(app).post('/runs').send(body).expect(400);
  expect(response.body).toEqual({ error: 'Invalid run request' });
  expect(getSuiteById).not.toHaveBeenCalled();
  expect(createRun).not.toHaveBeenCalled();
});

it('returns generic JSON for malformed request JSON without calling either store', async () => {
  const { app, getSuiteById, createRun } = setup();

  const response = await request(app).post('/runs').type('json')
    .send('{"baselinePrompt":"must-not-echo",}').expect(400);
  expect(response.body).toEqual({ error: 'Invalid run request' });
  expect(getSuiteById).not.toHaveBeenCalled();
  expect(createRun).not.toHaveBeenCalled();
});

it('returns 404 and does not write a run when the suite is missing', async () => {
  const { app, getSuiteById, createRun } = setup();
  getSuiteById.mockResolvedValueOnce(undefined);

  const response = await request(app).post('/runs').send(validBody).expect(404);
  expect(response.body).toEqual({ error: 'Suite snapshot not found' });
  expect(getSuiteById).toHaveBeenCalledExactlyOnceWith(suiteId);
  expect(createRun).not.toHaveBeenCalled();
});

it.each(['getSuiteById', 'createRun'] as const)('returns a generic 503 when %s fails', async (method) => {
  const { app, getSuiteById, createRun } = setup();
  const failure = new Error('driver error: mongodb://fake-user:fake-password@private-host');
  const stores = { getSuiteById, createRun };
  stores[method].mockRejectedValueOnce(failure);

  const response = await request(app).post('/runs').send(validBody).expect(503);
  expect(response.body).toEqual({ error: 'Run persistence is unavailable' });
  expect(response.text).not.toContain('fake-password');
  expect(getSuiteById).toHaveBeenCalledOnce();
  expect(createRun).toHaveBeenCalledTimes(method === 'getSuiteById' ? 0 : 1);
});

it('leaves the route unmounted for existing callers that only supply checkDb', async () => {
  const app = createApp({ checkDb: async () => true });
  await request(app).post('/runs').send(validBody).expect(404);
});
