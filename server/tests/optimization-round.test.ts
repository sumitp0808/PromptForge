import { expect, it, vi } from 'vitest';
import { runOptimizationRound } from '../src/eval/runOptimizationRound.js';
import { splitEvalSuite } from '../src/eval/splitEvalSuite.js';
import type { PromptVariant } from '../src/eval/proposeVariants.js';
import type { EvalCase, EvalResult, EvalSuite } from '../src/eval/types.js';
import { AttemptBudget } from '../src/llm/attemptBudget.js';
import { LlmError } from '../src/llm/errors.js';
import type { LlmGateway } from '../src/llm/llmGateway.js';

const currentPrompt = 'Current prompt';
const optimization: EvalSuite = {
  cases: [
    { id: 'label', input: 'Choose the label', kind: 'classification', expected: 'yes' },
    { id: 'extract', input: 'Extract the values', kind: 'extraction', expected: { a: 1, b: 2, c: 3 } },
  ],
};
const variants = [
  { prompt: 'First revision', rationale: 'First fix' },
  { prompt: 'Second revision', rationale: 'Second fix' },
  { prompt: 'Third revision', rationale: 'Third fix' },
];
const usage = { inputTokens: 2, outputTokens: 1 };

function reply(text: string, model = 'target') {
  return { text, model, usage };
}

function prior(scores: number[], suite = optimization): EvalResult {
  return {
    score: scores.reduce((sum, score) => sum + score, 0) / scores.length,
    cases: suite.cases.map(({ id }, index) => ({
      id, score: scores[index], output: 'previous output', reason: 'previous grade', model: 'target', usage,
    })),
    usage,
  };
}

function setup(proposals: PromptVariant[], outputs: string[] = []) {
  const generateMeta = vi.fn<LlmGateway['generateMeta']>()
    .mockResolvedValue(reply(JSON.stringify({ variants: proposals }), 'meta'));
  const generateTarget = vi.fn<LlmGateway['generateTarget']>();
  for (const output of outputs) generateTarget.mockResolvedValueOnce(reply(output));
  return { generateMeta, generateTarget };
}

it('selects the highest unrounded improvement and returns all scored candidates with rationales', async () => {
  const current = prior([0, 1 / 3]);
  const gateway = setup(variants, ['yes', '{"a":1}', 'yes', '{"a":1,"b":2}', 'no', '{}']);

  const round = await runOptimizationRound(currentPrompt, optimization, current, gateway);

  expect(round.prompt).toBe(variants[1].prompt);
  expect(round.result).toBe(round.candidates[1].result);
  expect(round.result.score).toBe((1 + 2 / 3) / 2);
  expect(round.candidates.map(({ prompt, rationale, result }) => ({ prompt, rationale, score: result.score }))).toEqual([
    { ...variants[0], score: (1 + 1 / 3) / 2 },
    { ...variants[1], score: (1 + 2 / 3) / 2 },
    { ...variants[2], score: 0 },
  ]);
});

it('keeps the first improving candidate when two share the highest score', async () => {
  const gateway = setup(variants, ['no', '{}', 'yes', '{"a":1}', 'yes', '{"a":1}']);

  const round = await runOptimizationRound(currentPrompt, optimization, prior([0, 1 / 3]), gateway);

  expect(round.prompt).toBe(variants[1].prompt);
  expect(round.result).toBe(round.candidates[1].result);
  expect(round.candidates[2].result.score).toBe(round.result.score);
});

it.each([
  { label: 'ties the current score', outputs: ['yes', '{"a":1}'], score: (1 + 1 / 3) / 2 },
  { label: 'scores lower', outputs: ['no', '{}'], score: 0 },
])('keeps the current prompt and its existing result when the candidate $label', async ({ outputs, score }) => {
  const current = prior([1, 1 / 3]);
  const gateway = setup([variants[0]], outputs);

  const round = await runOptimizationRound(currentPrompt, optimization, current, gateway);

  expect(round.prompt).toBe(currentPrompt);
  expect(round.result).toBe(current);
  expect(round.candidates[0].result.score).toBe(score);
  expect(gateway.generateTarget).toHaveBeenCalledTimes(optimization.cases.length);
});

it.each([
  { scores: [1, 1], metaCalls: 0, proposals: variants },
  { scores: [0, 0], metaCalls: 1, proposals: [] },
])('skips target calls when there are no candidates ($metaCalls meta calls)', async ({ scores, metaCalls, proposals }) => {
  const current = prior(scores);
  const gateway = setup(proposals);

  const round = await runOptimizationRound(currentPrompt, optimization, current, gateway);

  expect(round).toEqual({ prompt: currentPrompt, result: current, candidates: [] });
  expect(round.result).toBe(current);
  expect(gateway.generateMeta).toHaveBeenCalledTimes(metaCalls);
  expect(gateway.generateTarget).not.toHaveBeenCalled();
});

it('calls meta first and scores every proposal sequentially on the same optimization inputs and options', async () => {
  const source: EvalSuite = {
    cases: Array.from({ length: 4 }, (_, i): EvalCase =>
      ({ id: 'case-' + i, input: 'Input ' + i, kind: 'classification', expected: 'yes' })),
  };
  const { optimization: selectedSuite, heldOut } = splitEvalSuite(source, 'round-test');
  const current = prior(selectedSuite.cases.map(() => 0), selectedSuite);
  const gateway = setup(variants.slice(0, 2));
  let release!: (response: ReturnType<typeof reply>) => void;
  const firstResponse = new Promise<ReturnType<typeof reply>>((resolve) => { release = resolve; });
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => { started = resolve; });
  gateway.generateTarget.mockResolvedValue(reply('yes')).mockImplementationOnce(() => {
    started();
    return firstResponse;
  });
  const opts = { signal: new AbortController().signal, targetAttemptBudget: new AttemptBudget(6) };

  const pending = runOptimizationRound(currentPrompt, selectedSuite, current, gateway, opts);
  await firstStarted;
  expect(gateway.generateMeta).toHaveBeenCalledOnce();
  expect(gateway.generateMeta.mock.calls[0][1]).toBe(opts);
  expect(gateway.generateMeta.mock.invocationCallOrder[0]).toBeLessThan(gateway.generateTarget.mock.invocationCallOrder[0]);
  expect(gateway.generateTarget).toHaveBeenCalledOnce();
  release(reply('yes'));
  const round = await pending;

  expect(round.candidates).toHaveLength(2);
  expect(gateway.generateTarget.mock.calls.map(([request]) => request)).toEqual(
    variants.slice(0, 2).flatMap(({ prompt }) => selectedSuite.cases.map(({ input }) => ({ system: prompt, prompt: input }))),
  );
  for (const [, options] of gateway.generateTarget.mock.calls) expect(options).toBe(opts);
  const metaRequest = gateway.generateMeta.mock.calls[0][0].prompt;
  for (const { input } of heldOut.cases) expect(metaRequest).not.toContain(input);
});

it('propagates a meta gateway failure unchanged without calling target', async () => {
  const gateway = setup(variants);
  const error = new LlmError('daily_quota_exhausted', 'Meta quota exhausted');
  gateway.generateMeta.mockRejectedValueOnce(error);

  await expect(runOptimizationRound(currentPrompt, optimization, prior([0, 0]), gateway)).rejects.toBe(error);
  expect(gateway.generateTarget).not.toHaveBeenCalled();
});

it.each(['server_error', 'run_budget_exhausted', 'aborted'] as const)(
  'propagates target %s without returning a prior candidate or starting another',
  async (kind) => {
    const gateway = setup(variants, ['yes', '{"a":1}']);
    const error = new LlmError(kind, 'Stopped during the second candidate');
    gateway.generateTarget.mockRejectedValueOnce(error);

    await expect(runOptimizationRound(currentPrompt, optimization, prior([0, 0]), gateway)).rejects.toBe(error);
    expect(gateway.generateTarget.mock.calls.map(([request]) => request.system))
      .toEqual([variants[0].prompt, variants[0].prompt, variants[1].prompt]);
  },
);

it('stops an already-aborted round before making any gateway calls', async () => {
  const gateway = setup(variants);

  await expect(runOptimizationRound(currentPrompt, optimization, prior([0, 0]), gateway, { signal: AbortSignal.abort() }))
    .rejects.toMatchObject({ kind: 'aborted' });
  expect(gateway.generateMeta).not.toHaveBeenCalled();
  expect(gateway.generateTarget).not.toHaveBeenCalled();
});

it('stops on cancellation after scoring a candidate even if a fake gateway returns a response', async () => {
  const gateway = setup(variants, ['yes']);
  const controller = new AbortController();
  gateway.generateTarget.mockImplementationOnce(async () => {
    controller.abort();
    return reply('{"a":1}');
  });

  await expect(runOptimizationRound(currentPrompt, optimization, prior([0, 0]), gateway, { signal: controller.signal }))
    .rejects.toMatchObject({ kind: 'aborted' });
  expect(gateway.generateTarget).toHaveBeenCalledTimes(2);
});
