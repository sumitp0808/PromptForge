import { expect, it, vi } from 'vitest';
import { runOptimization } from '../src/eval/runOptimization.js';
import { splitEvalSuite } from '../src/eval/splitEvalSuite.js';
import type { EvalSuite } from '../src/eval/types.js';
import { AttemptBudget } from '../src/llm/attemptBudget.js';
import { LlmError } from '../src/llm/errors.js';
import type { LlmGateway } from '../src/llm/llmGateway.js';

const baseline = 'Baseline prompt';
const seed = 'fixed-test-seed';
const suite: EvalSuite = {
  cases: Array.from({ length: 9 }, (_, i) => ({
    id: 'case-' + i, input: 'Case input ' + i, kind: 'classification', expected: 'yes',
  })),
};
const split = splitEvalSuite(suite, seed);
const usage = { inputTokens: 1, outputTokens: 1 };
const reply = (text: string, model = 'target') => ({ text, model, usage });

type Scores = { optimization: number; heldOut: number };
type Candidate = Scores & { prompt: string };

function setup(baselineScores: Scores, candidates: Candidate[]) {
  const scores = new Map<string, Scores>([[baseline, baselineScores], ...candidates.map((candidate) =>
    [candidate.prompt, candidate] as const)]);
  const generateTarget = vi.fn<LlmGateway['generateTarget']>().mockImplementation(async ({ system, prompt }) => {
    const score = system === undefined ? undefined : scores.get(system);
    if (!score) throw new Error('Unexpected prompt in test fixture');
    const optimizationIndex = split.optimization.cases.findIndex(({ input }) => input === prompt);
    const heldOutIndex = split.heldOut.cases.findIndex(({ input }) => input === prompt);
    if (optimizationIndex < 0 && heldOutIndex < 0) throw new Error('Unexpected case in test fixture');
    const correct = optimizationIndex >= 0 ? optimizationIndex < score.optimization : heldOutIndex < score.heldOut;
    return reply(correct ? 'yes' : 'no');
  });
  const generateMeta = vi.fn<LlmGateway['generateMeta']>();
  for (const { prompt } of candidates) {
    generateMeta.mockResolvedValueOnce(reply(JSON.stringify({ variants: [{ prompt, rationale: 'Fix failures' }] }), 'meta'));
  }
  generateMeta.mockResolvedValue(reply('{"variants":[]}', 'meta'));
  return { generateTarget, generateMeta };
}

const improving = Array.from({ length: 5 }, (_, i) => ({
  prompt: 'Revision ' + (i + 1), optimization: i + 1, heldOut: 1,
}));

it.each([{ maxRounds: undefined, limit: 4 }, { maxRounds: 2, limit: 2 }])(
  'stops after $limit improving rounds at the configured or default limit',
  async ({ maxRounds, limit }) => {
    const gateway = setup({ optimization: 0, heldOut: 2 }, improving);

    const result = await runOptimization(suite, baseline, seed, gateway, undefined, maxRounds);

    expect(result.rounds).toHaveLength(limit);
    expect(gateway.generateMeta).toHaveBeenCalledTimes(limit);
    expect(result.prompt).toBe(improving[limit - 1].prompt);
    expect(result.winner.optimization.score).toBe(limit / 6);
  },
);

it.each([-1, 5, 1.5, NaN, Infinity])('rejects an invalid round limit (%s) before any gateway calls', async (maxRounds) => {
  const gateway = setup({ optimization: 0, heldOut: 1 }, improving);

  await expect(runOptimization(suite, baseline, seed, gateway, undefined, maxRounds)).rejects.toThrow(/integer from 0 to 4/i);
  expect(gateway.generateTarget).not.toHaveBeenCalled();
  expect(gateway.generateMeta).not.toHaveBeenCalled();
});

it.each([
  { label: 'zero rounds requested', optimization: 0, maxRounds: 0 },
  { label: 'a perfect baseline', optimization: 6, maxRounds: 4 },
])('evaluates an unchanged prompt only once on held-out with $label', async ({ optimization, maxRounds }) => {
  const gateway = setup({ optimization, heldOut: 1 }, improving);

  const result = await runOptimization(suite, baseline, seed, gateway, undefined, maxRounds);

  expect(result.rounds).toEqual([]);
  expect(result.prompt).toBe(baseline);
  expect(result.winner.optimization).toBe(result.baseline.optimization);
  expect(result.winner.heldOut).toBe(result.baseline.heldOut);
  expect(result.heldOutDifference).toBe(0);
  expect(gateway.generateMeta).not.toHaveBeenCalled();
  expect(gateway.generateTarget.mock.calls.map(([request]) => request.prompt)).toEqual(
    [...split.optimization.cases, ...split.heldOut.cases].map(({ input }) => input),
  );
});

it('stops after the first perfect revision', async () => {
  const gateway = setup({ optimization: 0, heldOut: 1 }, [{ ...improving[0], optimization: 6 }, improving[1]]);

  const result = await runOptimization(suite, baseline, seed, gateway);

  expect(result.rounds).toHaveLength(1);
  expect(result.prompt).toBe(improving[0].prompt);
  expect(result.winner.optimization.score).toBe(1);
  expect(gateway.generateMeta).toHaveBeenCalledOnce();
});

it('carries the winning result forward and stops at the first round without improvement', async () => {
  const first = { ...improving[0], optimization: 2 };
  const gateway = setup({ optimization: 0, heldOut: 2 }, [
    first, { ...improving[1], optimization: 2 }, { ...improving[2], optimization: 6 },
  ]);

  const result = await runOptimization(suite, baseline, seed, gateway);

  expect(result.prompt).toBe(first.prompt);
  expect(result.rounds).toHaveLength(2);
  expect(result.rounds.map(({ prompt }) => prompt)).toEqual([first.prompt, first.prompt]);
  expect(result.winner.optimization).toBe(result.rounds[0].result);
  expect(result.rounds[1].result).toBe(result.rounds[0].result);
  const secondMeta = JSON.parse(gateway.generateMeta.mock.calls[1][0].prompt);
  expect(secondMeta.currentPrompt).toBe(first.prompt);
  expect(secondMeta.failures.map((item: { input: string }) => item.input))
    .toEqual(split.optimization.cases.slice(2).map(({ input }) => input));
  expect(gateway.generateTarget.mock.calls.filter(([request]) =>
    request.system === first.prompt && split.optimization.cases.some(({ input }) => input === request.prompt),
  )).toHaveLength(split.optimization.cases.length);
});

it('selects only on optimization, reports a negative unrounded held-out difference, and forwards the same options', async () => {
  const gateway = setup({ optimization: 0, heldOut: 2 }, improving);
  const opts = { signal: new AbortController().signal, targetAttemptBudget: new AttemptBudget(20) };
  const result = await runOptimization(suite, baseline, seed, gateway, opts, 1);
  const winner = improving[0].prompt;

  expect(result.prompt).toBe(winner);
  expect(result.baseline.heldOut.score).toBe(2 / 3);
  expect(result.winner.heldOut.score).toBe(1 / 3);
  expect(result.heldOutDifference).toBe(1 / 3 - 2 / 3);
  expect(result.winner.optimization.score).toBe(1 / 6);
  expect(gateway.generateTarget.mock.calls.map(([request]) => request)).toEqual([
    ...split.optimization.cases.map(({ input }) => ({ system: baseline, prompt: input })),
    ...split.optimization.cases.map(({ input }) => ({ system: winner, prompt: input })),
    ...split.heldOut.cases.map(({ input }) => ({ system: baseline, prompt: input })),
    ...split.heldOut.cases.map(({ input }) => ({ system: winner, prompt: input })),
  ]);
  const [request, metaOptions] = gateway.generateMeta.mock.calls[0];
  expect(JSON.parse(request.prompt).failures.map((item: { input: string }) => item.input))
    .toEqual(split.optimization.cases.map(({ input }) => input));
  expect(metaOptions).toBe(opts);
  expect(gateway.generateTarget.mock.calls.every(([, options]) => options === opts)).toBe(true);
});

it('propagates budget exhaustion during held-out comparison without proceeding to the winner', async () => {
  const gateway = setup({ optimization: 0, heldOut: 2 }, improving);
  const normalGenerate = gateway.generateTarget.getMockImplementation();
  if (!normalGenerate) throw new Error('Expected a target fixture');
  const error = new LlmError('run_budget_exhausted', 'Limit reached');
  gateway.generateTarget.mockImplementation((request, opts) => {
    if (request.prompt === split.heldOut.cases[0].input) return Promise.reject(error);
    return normalGenerate(request, opts);
  });

  await expect(runOptimization(suite, baseline, seed, gateway, undefined, 1)).rejects.toBe(error);
  expect(gateway.generateTarget.mock.calls.at(-1)?.[0]).toEqual({ system: baseline, prompt: split.heldOut.cases[0].input });
  expect(gateway.generateTarget).toHaveBeenCalledTimes(2 * split.optimization.cases.length + 1);
});

it('stops on cancellation after a final held-out response even if the gateway returned it', async () => {
  const controller = new AbortController();
  const gateway = setup({ optimization: 6, heldOut: 3 }, []);
  const normalGenerate = gateway.generateTarget.getMockImplementation();
  if (!normalGenerate) throw new Error('Expected a target fixture');
  gateway.generateTarget.mockImplementation((request, opts) => {
    if (request.prompt === split.heldOut.cases.at(-1)?.input) controller.abort();
    return normalGenerate(request, opts);
  });

  await expect(runOptimization(suite, baseline, seed, gateway, { signal: controller.signal }))
    .rejects.toMatchObject({ kind: 'aborted' });
  expect(gateway.generateTarget).toHaveBeenCalledTimes(suite.cases.length);
  expect(gateway.generateMeta).not.toHaveBeenCalled();
});
