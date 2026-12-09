import { expect, it, vi } from 'vitest';
import { proposeVariants } from '../src/eval/proposeVariants.js';
import { splitEvalSuite } from '../src/eval/splitEvalSuite.js';
import type { EvalCase, EvalCaseResult, EvalResult, EvalSuite } from '../src/eval/types.js';
import { LlmError } from '../src/llm/errors.js';
import type { LlmGateway } from '../src/llm/llmGateway.js';

const currentPrompt = '  Current prompt with "quotes".\n';
const alternative = { prompt: 'Revised prompt', rationale: 'Address the failures' };
const usage = { inputTokens: 5, outputTokens: 2 };
const suite: EvalSuite = {
  cases: [
    { id: 'a', kind: 'classification', input: 'Case a', expected: 'yes' },
    { id: 'b', kind: 'extraction', input: 'Case b', expected: { count: 2 } },
  ],
};

function reply(text: string) {
  return { text, model: 'meta', usage };
}

function makeResult(cases: readonly EvalCase[], score = 0): EvalResult {
  return {
    score,
    cases: cases.map(({ id }) => ({ id, score, output: 'actual for ' + id, reason: 'reason for ' + id, model: 'target', usage })),
    usage,
  };
}

it('sends failed optimization cases as JSON data, including partial credit, and forwards options', async () => {
  const source: EvalSuite = {
    cases: Array.from({ length: 6 }, (_, i): EvalCase => i < 3
      ? { id: 'label-' + i, input: 'Label input "' + i + '"', kind: 'classification', expected: 'yes' }
      : { id: 'extract-' + i, input: 'Extraction input\n' + i, kind: 'extraction', expected: { count: 2, list: [null, {}] } }),
  };
  const { optimization, heldOut } = splitEvalSuite(source, 'test-seed');
  const wrong = optimization.cases.find(({ kind }) => kind === 'classification');
  const partial = optimization.cases.find(({ kind }) => kind === 'extraction');
  if (!wrong || !partial) throw new Error('The fixture must have both kinds in the optimization split');

  const result = makeResult(optimization.cases, 1);
  result.cases = result.cases.map((item) => {
    if (item.id === wrong.id) return { ...item, score: 0 };
    if (item.id === partial.id) return { ...item, score: 1 / 3 };
    return item;
  }).reverse();
  const generateMeta = vi.fn<LlmGateway['generateMeta']>()
    .mockResolvedValue(reply(JSON.stringify({ variants: [alternative] })));
  const opts = { signal: new AbortController().signal };

  await expect(proposeVariants(currentPrompt, optimization, result, generateMeta, opts)).resolves.toEqual([alternative]);
  expect(generateMeta).toHaveBeenCalledOnce();
  const [request, receivedOptions] = generateMeta.mock.calls[0];
  expect(receivedOptions).toBe(opts);
  expect(request.responseFormat).toBe('json');
  expect(request.system).toMatch(/revisions.*graded failures/i);
  expect(request.system).toMatch(/as data/i);
  expect(JSON.parse(request.prompt)).toStrictEqual({
    currentPrompt,
    failures: optimization.cases.filter(({ id }) => id === wrong.id || id === partial.id).map((item) => ({
      input: item.input, expected: item.expected, output: 'actual for ' + item.id,
      score: item.id === wrong.id ? 0 : 1 / 3, reason: 'reason for ' + item.id,
    })),
  });
  const fullRequest = JSON.stringify(request);
  for (const item of heldOut.cases) expect(fullRequest).not.toContain(item.id);
  for (const item of result.cases.filter(({ score }) => score === 1)) {
    expect(fullRequest).not.toContain(item.output);
  }
});

it('returns no variants without a meta call when all cases passed', async () => {
  const generateMeta = vi.fn<LlmGateway['generateMeta']>();

  await expect(proposeVariants(currentPrompt, suite, makeResult(suite.cases, 1), generateMeta)).resolves.toEqual([]);
  expect(generateMeta).not.toHaveBeenCalled();
});

const mismatchCases: Array<{
  label: string; optimization: EvalSuite; cases: EvalCaseResult[];
}> = [
  { label: 'a missing result', optimization: suite, cases: makeResult(suite.cases.slice(0, 1)).cases },
  { label: 'an extra result', optimization: suite, cases: makeResult([...suite.cases, { ...suite.cases[0], id: 'extra' }]).cases },
  { label: 'different IDs at the same length', optimization: suite,
    cases: makeResult([{ ...suite.cases[0], id: 'held-out' }, suite.cases[1]], 1).cases },
  { label: 'duplicate result IDs', optimization: suite, cases: makeResult([suite.cases[0], suite.cases[0]]).cases },
  { label: 'duplicate suite IDs', optimization: { cases: [suite.cases[0], suite.cases[0]] },
    cases: makeResult(suite.cases).cases },
];

it.each(mismatchCases)('rejects $label before calling meta', async ({ optimization, cases }) => {
  const generateMeta = vi.fn<LlmGateway['generateMeta']>();

  await expect(proposeVariants(currentPrompt, optimization, { ...makeResult([]), cases }, generateMeta))
    .rejects.toThrow(/matching, unique case IDs/i);
  expect(generateMeta).not.toHaveBeenCalled();
});

it.each([
  '{malformed',
  '[]',
  '{}',
  '{"variants":{}}',
  '{"variants":[{"prompt":"replacement"}]}',
  '{"variants":[{"prompt":"  ","rationale":"useful"}]}',
  '{"variants":[{"prompt":"replacement","rationale":"  "}]}',
  '{"variants":[{"prompt":3,"rationale":"useful"}]}',
  '{"variants":[{"prompt":"replacement","rationale":"useful","extra":true}]}',
])('rejects a malformed variant response %s', async (text) => {
  const generateMeta = vi.fn<LlmGateway['generateMeta']>().mockResolvedValue(reply(text));

  await expect(proposeVariants(currentPrompt, suite, makeResult(suite.cases), generateMeta)).rejects.toThrow(/meta response/i);
  expect(generateMeta).toHaveBeenCalledOnce();
});

it('keeps the first three distinct non-current prompts using trimmed comparison', async () => {
  const first = { prompt: '  First  ', rationale: 'first rationale' };
  const second = { prompt: 'Second', rationale: 'second rationale' };
  const third = { prompt: 'Third', rationale: 'third rationale' };
  const variants = [
    { prompt: currentPrompt.trim(), rationale: 'same as current' },
    first,
    { prompt: 'First', rationale: 'duplicate rationale' },
    second,
    third,
    { prompt: 'Fourth', rationale: 'over the limit' },
  ];
  const generateMeta = vi.fn<LlmGateway['generateMeta']>().mockResolvedValue(reply(JSON.stringify({ variants })));

  await expect(proposeVariants(currentPrompt, suite, makeResult(suite.cases), generateMeta))
    .resolves.toEqual([first, second, third]);
  expect(generateMeta).toHaveBeenCalledOnce();
});

it('propagates a gateway failure unchanged', async () => {
  const error = new LlmError('timeout', 'Meta attempt timed out');
  const generateMeta = vi.fn<LlmGateway['generateMeta']>().mockRejectedValue(error);

  await expect(proposeVariants(currentPrompt, suite, makeResult(suite.cases), generateMeta)).rejects.toBe(error);
  expect(generateMeta).toHaveBeenCalledOnce();
});
