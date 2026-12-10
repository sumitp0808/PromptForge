import mongoose from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EvalSuiteStore } from '../src/eval/evalSuiteStore.js';
import type { EvalCase, EvalSuite } from '../src/eval/types.js';
import { RunStore } from '../src/runs/runStore.js';
import type { CreateRun } from '../src/runs/runStore.js';

function stubCollection(modelName: string) {
  const { collection } = mongoose.model(modelName);
  const records = new Map<string, Uint8Array>();
  const insert = vi.spyOn(collection, 'insertOne').mockImplementation(async (doc) => {
    if (!doc._id) throw new Error('Mongoose did not assign a document ID');
    records.set(String(doc._id), mongoose.mongo.BSON.serialize(doc));
    return { acknowledged: true, insertedId: doc._id };
  });
  const find = vi.spyOn(collection, 'findOne').mockImplementation(async (filter) => {
    const bytes = records.get(String(filter._id));
    return bytes ? mongoose.mongo.BSON.deserialize(bytes) : null;
  });
  return { insert, find };
}

afterEach(() => vi.restoreAllMocks());

const suite: EvalSuite = {
  cases: [
    { id: ' Case B ', input: '  Extract these facts.\n', kind: 'extraction', expected: {
      entries: [null, {}, [], { inner: [false, 0, ''] }],
      fields: { empty: {}, nil: null, list: [], ['__proto__']: { preserved: true }, '$value': 'x', 'a.b': 1 },
    } },
    { id: 'Case A', input: '\t Classify this.  ', kind: 'classification', expected: '  ReView \n' },
  ],
};
const runInput: CreateRun = {
  suiteId: new mongoose.Types.ObjectId().toHexString(),
  baselinePrompt: '\n  Preserve the exact baseline.  \t',
  targetModel: '  Target-Model  ',
  maxTargetCalls: 42,
};

describe('EvalSuiteStore', () => {
  it('round-trips cases in order with original whitespace and nested JSON intact', async () => {
    const { insert } = stubCollection('EvalSuiteSnapshot');
    const store = new EvalSuiteStore();

    const saved = await store.create(suite);
    expect(insert).toHaveBeenCalledOnce();
    expect(saved.id).toMatch(/^[0-9a-f]{24}$/);
    expect(saved.createdAt).toBeInstanceOf(Date);
    expect(saved.cases).toStrictEqual(suite.cases.map((item) => ({ ...item, provenance: 'manual' })));

    const loaded = await store.getById(saved.id);
    expect(loaded).toStrictEqual(saved);
    expect(Object.getPrototypeOf(loaded)).toBe(Object.prototype);
  });

  it('persists edited suggestions and loads pre-provenance cases as manual', async () => {
    const { insert, find } = stubCollection('EvalSuiteSnapshot');
    const store = new EvalSuiteStore();
    const suggested: EvalCase = {
      id: 'accepted', input: 'Edited input', kind: 'extraction', expected: { items: [null, {}] }, provenance: 'suggested',
    };
    const saved = await store.create({ cases: [...suite.cases, suggested] });
    expect(insert.mock.calls[0][0].cases).toMatchObject([
      { provenance: 'manual' }, { provenance: 'manual' }, { provenance: 'suggested' },
    ]);
    expect((await store.getById(saved.id))?.cases.at(-1)).toEqual(suggested);

    find.mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(saved.id), createdAt: saved.createdAt,
      cases: [{ id: 'legacy', input: 'Old case', kind: 'classification', expectedJson: '"YES"' }],
    });
    expect((await store.getById(saved.id))?.cases[0]).toEqual({
      id: 'legacy', input: 'Old case', kind: 'classification', expected: 'YES', provenance: 'manual',
    });
  });

  it('creates a separate snapshot for a revision and leaves the original intact', async () => {
    stubCollection('EvalSuiteSnapshot');
    const store = new EvalSuiteStore();
    const original = await store.create(suite);
    const cases = [{ id: 'Case A', input: 'Revised input', kind: 'classification', expected: 'Accept' }] as const;

    const revised = await store.create({ cases });
    expect(revised.id).not.toBe(original.id);
    expect(revised.cases).toStrictEqual(cases.map((item) => ({ ...item, provenance: 'manual' })));
    await expect(store.getById(original.id)).resolves.toStrictEqual(original);
  });

  it('returns undefined for missing or malformed IDs', async () => {
    const { find } = stubCollection('EvalSuiteSnapshot');
    const store = new EvalSuiteStore();

    await expect(store.getById(new mongoose.Types.ObjectId().toHexString())).resolves.toBeUndefined();
    await expect(store.getById('invalid')).resolves.toBeUndefined();
    expect(find).toHaveBeenCalledOnce();
  });

  it('rejects empty suites and duplicate case IDs before writing', async () => {
    const { insert } = stubCollection('EvalSuiteSnapshot');
    const store = new EvalSuiteStore();

    await expect(store.create({ cases: [] })).rejects.toThrow(/at least one case/i);
    await expect(store.create({ cases: [...suite.cases, suite.cases[0]] })).rejects.toThrow(/duplicate eval case ID/i);
    expect(insert).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'classification', expected: ' \t ', message: /nonblank expected label/i },
    { kind: 'classification', expected: { label: 'review' }, message: /nonblank expected label/i },
    { kind: 'extraction', expected: 'review', message: /nonempty expected JSON object/i },
    { kind: 'extraction', expected: [], message: /nonempty expected JSON object/i },
    { kind: 'extraction', expected: null, message: /nonempty expected JSON object/i },
    { kind: 'extraction', expected: {}, message: /nonempty expected JSON object/i },
    { kind: 'extraction', expected: { value: undefined }, message: /nonempty expected JSON object/i },
    { kind: 'extraction', expected: { value: Infinity }, message: /nonempty expected JSON object/i },
    { kind: 'extraction', expected: { value: new Date(0) }, message: /nonempty expected JSON object/i },
  ])('rejects invalid expected values for $kind before writing', async ({ kind, expected, message }) => {
    const { insert } = stubCollection('EvalSuiteSnapshot');
    const item = { id: 'case', input: 'input', kind, expected } as EvalCase;

    await expect(new EvalSuiteStore().create({ cases: [item] })).rejects.toThrow(message);
    expect(insert).not.toHaveBeenCalled();
  });
});

describe('RunStore', () => {
  it('starts queued, preserves submitted fields and timestamps, and does not look up the suite', async () => {
    const { find: findSuite } = stubCollection('EvalSuiteSnapshot');
    const { insert } = stubCollection('EvalRun');
    const store = new RunStore();

    const saved = await store.create(runInput);
    expect(saved).toMatchObject({ ...runInput, status: 'queued' });
    expect(saved.id).toMatch(/^[0-9a-f]{24}$/);
    expect(saved.createdAt).toBeInstanceOf(Date);
    expect(saved.updatedAt).toEqual(saved.createdAt);
    expect(insert).toHaveBeenCalledOnce();
    expect(findSuite).not.toHaveBeenCalled();
    const loaded = await store.getById(saved.id);
    expect(loaded).toStrictEqual(saved);
    expect(Object.getPrototypeOf(loaded)).toBe(Object.prototype);
  });

  it('returns undefined for missing or malformed IDs', async () => {
    const { find } = stubCollection('EvalRun');
    const store = new RunStore();

    await expect(store.getById(new mongoose.Types.ObjectId().toHexString())).resolves.toBeUndefined();
    await expect(store.getById('invalid')).resolves.toBeUndefined();
    expect(find).toHaveBeenCalledOnce();
  });

  const invalidRuns: Array<{ input: Partial<CreateRun>; message: RegExp }> = [
    { input: { baselinePrompt: ' \t ' }, message: /baseline prompt must be nonblank/i },
    { input: { targetModel: '' }, message: /target model must be nonblank/i },
    { input: { suiteId: 'abcdefghijkl' }, message: /valid MongoDB ObjectId/i },
    ...[0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((maxTargetCalls) => ({
      input: { maxTargetCalls }, message: /positive safe integer/i,
    })),
  ];

  it.each(invalidRuns)('rejects invalid run input before writing ($input)', async ({ input, message }) => {
    const { insert } = stubCollection('EvalRun');

    await expect(new RunStore().create({ ...runInput, ...input })).rejects.toThrow(message);
    expect(insert).not.toHaveBeenCalled();
  });
});
