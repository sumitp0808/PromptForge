import { expect, it } from 'vitest';
import { splitEvalSuite } from '../src/eval/splitEvalSuite.js';
import type { EvalSuite } from '../src/eval/types.js';

function makeSuite(count: number): EvalSuite {
  return {
    cases: Array.from({ length: count }, (_, index) => ({
      id: 'case-' + index,
      input: 'Case ' + index,
      kind: 'classification',
      expected: 'accept',
    })),
  };
}

function ids(suite: EvalSuite): string[] {
  return suite.cases.map(({ id }) => id);
}

it('reproduces membership with the same seed and uses the supplied seed', () => {
  const suite = makeSuite(18);
  const first = splitEvalSuite(suite, 'seed-a');

  expect(splitEvalSuite(makeSuite(18), 'seed-a')).toEqual(first);
  expect(ids(splitEvalSuite(suite, 'seed-b').heldOut).sort()).not.toEqual(ids(first.heldOut).sort());
});

it('keeps membership when input is reordered and retains the new input order in each split', () => {
  const suite = makeSuite(18);
  const reordered = { cases: [...suite.cases].reverse() };
  const original = splitEvalSuite(suite, 17);
  const split = splitEvalSuite(reordered, 17);

  expect(ids(split.optimization)).toEqual(ids(original.optimization).reverse());
  expect(ids(split.heldOut)).toEqual(ids(original.heldOut).reverse());
});

it('includes every case exactly once and leaves the source order and cases unchanged', () => {
  const suite = makeSuite(18);
  const original = makeSuite(18);
  for (const item of suite.cases) Object.freeze(item);
  Object.freeze(suite.cases);
  Object.freeze(suite);

  const { optimization, heldOut } = splitEvalSuite(suite, 'seed-a');
  const combined = [...ids(optimization), ...ids(heldOut)];

  expect(new Set(combined).size).toBe(combined.length);
  expect(combined.sort()).toEqual(ids(suite).sort());
  expect(suite).toEqual(original);

  const optimizationIds = new Set(ids(optimization));
  const heldOutIds = new Set(ids(heldOut));
  expect(optimization.cases).toEqual(suite.cases.filter(({ id }) => optimizationIds.has(id)));
  expect(heldOut.cases).toEqual(suite.cases.filter(({ id }) => heldOutIds.has(id)));
});

it.each([
  { count: 18, optimizationCount: 12, heldOutCount: 6 },
  { count: 2, optimizationCount: 1, heldOutCount: 1 },
  { count: 5, optimizationCount: 3, heldOutCount: 2 },
])('splits $count cases into $optimizationCount optimization and $heldOutCount held out', ({
  count, optimizationCount, heldOutCount,
}) => {
  const { optimization, heldOut } = splitEvalSuite(makeSuite(count), 'seed-a');
  expect(optimization.cases).toHaveLength(optimizationCount);
  expect(heldOut.cases).toHaveLength(heldOutCount);
});

it.each([0, 1])('rejects a suite with %i cases', (count) => {
  expect(() => splitEvalSuite(makeSuite(count), 'seed-a')).toThrow(/at least two manual cases/i);
});

it('rejects duplicate IDs even if the case inputs differ', () => {
  const { cases } = makeSuite(3);
  const duplicate = { ...cases[0], input: 'Different input' };
  expect(() => splitEvalSuite({ cases: [...cases, duplicate] }, 'seed-a')).toThrow(/unique case IDs/i);
});
