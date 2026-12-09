import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { EvalSuiteSnapshot, EvalSuiteStore } from '../src/eval/evalSuiteStore.js';
import type { EvalSuite } from '../src/eval/types.js';
import type { RunStore } from '../src/runs/runStore.js';

const createdAt = new Date('2026-07-15T12:00:00Z');
const runId = '507f1f77bcf86cd799439012';
const classification = {
  id: ' Case A ', input: ' \nPrompt input\t ', kind: 'classification', expected: '  ReView \t',
} as const;
const extraction = {
  id: 'Case A', input: '', kind: 'extraction',
  expected: {
    ['__proto__']: { outer: true },
    constructor: null,
    entries: [null, {}, [], { ['__proto__']: 'nested', 'a.b': 1, '$field': false }],
  },
} as const;
const mixedSuite: EvalSuite = { cases: [classification, extraction, { ...classification, id: 'case a' }] };

function setup() {
  const snapshots = new Map<string, EvalSuiteSnapshot>();
  const createEvalSuite = vi.fn<EvalSuiteStore['create']>().mockImplementation(async ({ cases }) => {
    const id = (snapshots.size + 1).toString(16).padStart(24, '0');
    const snapshot = { id, createdAt, cases };
    snapshots.set(id, snapshot);
    return snapshot;
  });
  const getSuiteById = vi.fn<EvalSuiteStore['getById']>().mockImplementation(async (id) => snapshots.get(id));
  const createRun = vi.fn<RunStore['create']>().mockImplementation(async (input) => ({
    ...input, id: runId, status: 'queued', createdAt, updatedAt: createdAt,
  }));
  const app = createApp({
    checkDb: async () => true,
    createEvalSuite,
    runs: { getSuiteById, createRun, targetModel: 'configured-target', maxTargetCallsPerRun: 25 },
  });
  return { app, createEvalSuite, getSuiteById, createRun };
}

it('creates a mixed suite while preserving case order, text, and own JSON keys', async () => {
  const { app, createEvalSuite } = setup();

  const response = await request(app).post('/eval-suites').send(mixedSuite).expect(201);
  expect(response.body).toEqual({ id: '000000000000000000000001', createdAt: createdAt.toISOString() });
  expect(createEvalSuite).toHaveBeenCalledOnce();
  const [submitted] = createEvalSuite.mock.calls[0];
  expect(submitted).toStrictEqual(mixedSuite);
  const extractionCase = submitted.cases[1];
  if (extractionCase.kind !== 'extraction') throw new Error('Expected an extraction case');
  expect(Object.hasOwn(extractionCase.expected, '__proto__')).toBe(true);
  expect(Object.getPrototypeOf(extractionCase.expected)).toBe(Object.prototype);
});

it('creates a new snapshot when the same suite is submitted again', async () => {
  const { app, createEvalSuite } = setup();

  const first = await request(app).post('/eval-suites').send(mixedSuite).expect(201);
  const second = await request(app).post('/eval-suites').send(mixedSuite).expect(201);
  expect(second.body.id).not.toBe(first.body.id);
  expect(createEvalSuite).toHaveBeenCalledTimes(2);
});

it.each([
  { label: 'missing cases', body: {} },
  { label: 'empty suite', body: { cases: [] } },
  { label: 'duplicate IDs', body: { cases: [classification, { ...extraction, id: classification.id }] } },
  { label: 'unknown body field', body: { ...mixedSuite, unknown: 'must-not-echo' } },
  { label: 'unknown case field', body: { cases: [{ ...classification, unknown: 'must-not-echo' }] } },
  { label: 'own __proto__ on a case', body: { cases: [{ ...classification, ['__proto__']: {} }] } },
  { label: 'blank ID', body: { cases: [{ ...classification, id: ' \t' }] } },
  { label: 'non-string ID', body: { cases: [{ ...classification, id: 3 }] } },
  { label: 'non-string input', body: { cases: [{ ...classification, input: null }] } },
  { label: 'missing input', body: { cases: [{ id: 'a', kind: 'classification', expected: 'good' }] } },
  { label: 'unknown kind', body: { cases: [{ ...classification, kind: 'unknown' }] } },
  { label: 'blank label', body: { cases: [{ ...classification, expected: ' \t' }] } },
  { label: 'non-string label', body: { cases: [{ ...classification, expected: { label: 'yes' } }] } },
  { label: 'missing expected answer', body: { cases: [{ id: 'a', input: '', kind: 'classification' }] } },
  { label: 'empty extraction object', body: { cases: [classification, { ...extraction, expected: {} }] } },
  { label: 'array extraction answer', body: { cases: [{ ...extraction, expected: [1] }] } },
  { label: 'null extraction answer', body: { cases: [{ ...extraction, expected: null }] } },
])('rejects $label without creating a snapshot', async ({ body }) => {
  const { app, createEvalSuite } = setup();

  const response = await request(app).post('/eval-suites').send(body).expect(400);
  expect(response.body).toEqual({ error: 'Invalid eval suite request' });
  expect(createEvalSuite).not.toHaveBeenCalled();
});

it.each([
  { label: 'malformed JSON', body: '{"cases":"must-not-echo",}' },
  { label: 'a non-finite number nested in an extraction answer',
    body: '{"cases":[{"id":"a","input":"","kind":"extraction","expected":{"nested":[1e999]}}]}' },
])('rejects $label with generic JSON and no write', async ({ body }) => {
  const { app, createEvalSuite } = setup();

  const response = await request(app).post('/eval-suites').type('json').send(body).expect(400);
  expect(response.body).toEqual({ error: 'Invalid eval suite request' });
  expect(createEvalSuite).not.toHaveBeenCalled();
});

it('returns a generic 503 when the store fails', async () => {
  const { app, createEvalSuite } = setup();
  createEvalSuite.mockRejectedValueOnce(new Error('driver error: mongodb://fake-user:fake-password@private-host'));

  const response = await request(app).post('/eval-suites').send(mixedSuite).expect(503);
  expect(response.body).toEqual({ error: 'Eval suite persistence is unavailable' });
});

it('uses a newly created suite ID to queue a run', async () => {
  const { app, createRun, getSuiteById } = setup();
  const suiteResponse = await request(app).post('/eval-suites').send(mixedSuite).expect(201);
  const baselinePrompt = '  baseline prompt  ';
  const suiteId: string = suiteResponse.body.id;

  const runResponse = await request(app).post('/runs').send({ suiteId, baselinePrompt }).expect(201);
  expect(getSuiteById).toHaveBeenCalledExactlyOnceWith(suiteId);
  expect(createRun).toHaveBeenCalledExactlyOnceWith({
    suiteId, baselinePrompt, targetModel: 'configured-target', maxTargetCalls: 25,
  });
  expect(runResponse.body).toMatchObject({ id: runId, suiteId, baselinePrompt, status: 'queued' });
});
