import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { EvalSuiteSnapshot, EvalSuiteStore } from '../src/eval/evalSuiteStore.js';
import { runOptimization } from '../src/eval/runOptimization.js';
import { splitEvalSuite } from '../src/eval/splitEvalSuite.js';
import type { JsonObject } from '../src/grading/extractionGrader.js';
import type { EvalCase, EvalSuite } from '../src/eval/types.js';
import { FakeClock } from '../src/llm/clock.js';
import type { LlmGateway } from '../src/llm/llmGateway.js';
import type { RunRecord } from '../src/runs/runStore.js';

const runId = '507f1f77bcf86cd799439012';
const suiteId = '507f1f77bcf86cd799439011';
const at = new Date('2026-07-15T12:00:00Z');
const manual: EvalCase[] = Array.from({ length: 6 }, (_, index) => ({
  id: 'manual-' + index, input: 'Manual input ' + index, kind: 'classification', expected: 'YES',
}));
const expected = JSON.parse('{"__proto__":{"own":true},"facts":[{},[],null,3]}') as JsonObject;
const suggested: EvalCase = { id: 'generated', input: 'Edited input', kind: 'extraction', expected, provenance: 'suggested' };
const suite: EvalSuiteSnapshot = { id: suiteId, createdAt: at, cases: [...manual, suggested] };
const usage = { inputTokens: 3, outputTokens: 2 };

it('suggests both case kinds from JSON data without persisting or enqueueing anything', async () => {
  const cases = [
    { input: 'Check a boundary', kind: 'classification', expected: ' NO ' },
    { input: 'Extract fields', kind: 'extraction', expected },
  ];
  const generateMeta = vi.fn<LlmGateway['generateMeta']>()
    .mockResolvedValue({ text: JSON.stringify({ cases }), usage, model: 'meta' });
  const createEvalSuite = vi.fn<EvalSuiteStore['create']>().mockResolvedValue(suite);
  const app = createApp({ checkDb: async () => true, createEvalSuite, suggestionGateway: { generateMeta } });
  const taskDescription = '  Test the labels or extract facts.  ';
  const examples = [manual[0], suggested];

  const response = await request(app).post('/eval-suites/suggestions').send({ taskDescription, examples }).expect(200);
  expect(response.body).toEqual({ cases });
  expect(Object.hasOwn(response.body.cases[1].expected, '__proto__')).toBe(true);
  expect(generateMeta).toHaveBeenCalledOnce();
  const [call, opts] = generateMeta.mock.calls[0];
  expect(call.responseFormat).toBe('json');
  expect(JSON.parse(call.prompt)).toEqual({
    taskDescription, examples: examples.map(({ input, kind, expected }) => ({ input, kind, expected })),
  });
  expect(opts?.signal).toBeInstanceOf(AbortSignal);
  expect(createEvalSuite).not.toHaveBeenCalled();
});

it.each([
  'not JSON',
  '{"cases":[{"kind":"classification","input":"Example","expected":" "}]}',
  '{"cases":[{"kind":"extraction","input":"Example","expected":{"n":1e999}}]}',
  JSON.stringify({ cases: Array.from({ length: 6 }, () => ({ kind: 'classification', input: 'Example', expected: 'A' })) }),
])('rejects invalid suggestions without exposing the model response', async (text) => {
  const generateMeta = vi.fn<LlmGateway['generateMeta']>().mockResolvedValue({ text, usage, model: 'meta' });
  const app = createApp({ checkDb: async () => true, suggestionGateway: { generateMeta } });
  const response = await request(app).post('/eval-suites/suggestions').send({ taskDescription: 'Task', examples: [] }).expect(503);
  expect(response.body).toEqual({ error: 'Case suggestions are unavailable' });
});

it('validates requests before suggestion or persistence and requires two manual cases when accepting suggestions', async () => {
  const generateMeta = vi.fn<LlmGateway['generateMeta']>();
  const createEvalSuite = vi.fn<EvalSuiteStore['create']>().mockResolvedValue(suite);
  const app = createApp({ checkDb: async () => true, suggestionGateway: { generateMeta }, createEvalSuite });
  await request(app).post('/eval-suites/suggestions').send({ taskDescription: ' ', examples: [] }).expect(400);
  await request(app).post('/eval-suites/suggestions').send({ taskDescription: 'Task', examples: [manual[0], manual[0]] }).expect(400);
  await request(app).post('/eval-suites').send({ cases: [manual[0], suggested] }).expect(400);
  expect(generateMeta).not.toHaveBeenCalled();
  expect(createEvalSuite).not.toHaveBeenCalled();
  await request(app).post('/eval-suites').send({ cases: suite.cases }).expect(201);
  expect(createEvalSuite).toHaveBeenCalledExactlyOnceWith({ cases: suite.cases });
});

it('keeps the manual holdout fixed and uses edited suggestions only in the optimization phase', async () => {
  const seed = 0;
  const initial = splitEvalSuite({ cases: manual }, seed);
  const suggestions = [suggested, ...Array.from({ length: 4 }, (_, index) => ({
    ...suggested, id: 'suggestion-' + index, input: 'Additional suggestion ' + index,
  }))];
  const extended: EvalSuite = { cases: [...suggestions, ...manual] };
  const split = splitEvalSuite(extended, seed);
  expect(split.heldOut).toEqual(initial.heldOut);
  expect(split.optimization.cases).toEqual([...suggestions, ...initial.optimization.cases]);
  expect(() => splitEvalSuite({ cases: [manual[0], suggested] }, seed)).toThrow(/two manual cases/);

  const generateTarget = vi.fn<LlmGateway['generateTarget']>()
    .mockResolvedValue({ text: 'wrong', usage, model: 'target' });
  const generateMeta = vi.fn<LlmGateway['generateMeta']>()
    .mockResolvedValue({ text: '{"variants":[]}', usage, model: 'meta' });
  const result = await runOptimization(extended, 'Baseline', seed, { generateTarget, generateMeta }, undefined, 1);
  expect(result.splitMembership).toEqual({
    optimization: split.optimization.cases.map(({ id }) => id), heldOut: split.heldOut.cases.map(({ id }) => id),
  });
  expect(JSON.parse(generateMeta.mock.calls[0][0].prompt).failures.map(({ input }: { input: string }) => input))
    .toEqual(split.optimization.cases.map(({ input }) => input));
  expect(result.baseline.heldOut.cases.map(({ id }) => id)).not.toContain(suggested.id);
});

function exportApp(record: RunRecord | undefined) {
  const getById = vi.fn<() => Promise<RunRecord | undefined>>().mockResolvedValue(record);
  const getSuiteById = vi.fn<EvalSuiteStore['getById']>().mockResolvedValue(suite);
  return {
    getById, getSuiteById,
    app: createApp({
      checkDb: async () => true,
      runStatus: { getById, getSuiteById, clock: new FakeClock(), shutdown: new AbortController().signal },
    }),
  };
}

const summary = {
  selectedPrompt: ' Winner\n ', seed: 0, maxRounds: 0, roundScores: [],
  splitMembership: { optimization: [suggested.id, ...manual.slice(2).map(({ id }) => id)], heldOut: [manual[0].id, manual[1].id] },
  baseline: { optimization: 0.2, heldOut: 1 },
  winner: { optimization: 0.4, heldOut: 0.5 },
  splitSizes: { optimization: 5, heldOut: 2 }, heldOutDifference: -0.5,
};
const completed: RunRecord = {
  id: runId, suiteId, baselinePrompt: '  Baseline\n', targetModel: 'target', maxTargetCalls: 12,
  status: 'optimization_completed', createdAt: at, updatedAt: at, optimizationSummary: summary,
  optimizationQueue: { enqueuedAt: at, seed: 'different queue seed', maxRounds: 4 },
  accounting: {
    vendorAttempts: 5, cacheHits: 4, vendorTokens: usage, attemptsWithoutCompleteUsage: 1, estimatedCostUsd: null,
  },
};
const path = '/runs/' + runId;

it('exports the exact snapshot and executed settings and keeps prompts and case data out of SSE', async () => {
  const { app, getSuiteById } = exportApp(completed);
  const result = await request(app).get(path + '/export').expect(200).expect('Cache-Control', 'no-store');
  expect(result.headers['content-disposition']).toBe('attachment; filename="promptforge-' + runId + '.json"');
  expect(getSuiteById).toHaveBeenCalledExactlyOnceWith(suiteId);
  expect(result.body).toEqual({
    schemaVersion: 1, runId, suiteId, suite: {
      id: suiteId, createdAt: at.toISOString(),
      cases: suite.cases.map((item) => ({ ...item, provenance: item.provenance ?? 'manual' })),
    },
    splitMembership: summary.splitMembership, baselinePrompt: completed.baselinePrompt, selectedPrompt: summary.selectedPrompt,
    targetModel: completed.targetModel, seed: 0, maxRounds: 0, maxTargetCalls: 12,
    scores: {
      roundScores: [], baseline: summary.baseline, winner: summary.winner, splitSizes: summary.splitSizes, heldOutDifference: -0.5,
    },
    accounting: completed.accounting,
  });
  const status = await request(app).get(path).expect(200);
  const events = await request(app).get(path + '/events').expect(200);
  expect(events.text).toBe('event: status\ndata: ' + JSON.stringify(status.body) + '\n\n');
  for (const field of ['selectedPrompt', 'baselinePrompt', 'suiteId', 'splitMembership', suggested.input, '__proto__']) {
    expect(events.text).not.toContain(field);
  }
});

it('marks absent legacy data unavailable and handles missing, invalid, ineligible and failed lookups', async () => {
  const old = { ...completed, accounting: undefined,
    optimizationSummary: { ...summary, maxRounds: undefined, splitMembership: undefined } };
  const { app, getById, getSuiteById } = exportApp(old);
  getSuiteById.mockResolvedValueOnce(undefined);
  const response = await request(app).get(path + '/export').expect(200);
  expect(response.body).toMatchObject({ suite: null, maxRounds: null, splitMembership: null, accounting: null, seed: 0 });
  await request(app).get('/runs/not-a-run/export').expect(400);
  getById.mockResolvedValueOnce(undefined);
  await request(app).get(path + '/export').expect(404);
  getById.mockResolvedValueOnce({ ...completed, status: 'optimization_running' });
  await request(app).get(path + '/export').expect(409);
  expect(getSuiteById).toHaveBeenCalledOnce();
  getSuiteById.mockRejectedValueOnce(new Error('private connection details'));
  const failed = await request(app).get(path + '/export').expect(503);
  expect(failed.body).toEqual({ error: 'Run persistence is unavailable' });
});
