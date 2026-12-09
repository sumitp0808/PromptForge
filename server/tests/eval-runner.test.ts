import { expect, it, vi } from 'vitest';
import { runEval } from '../src/eval/runEval.js';
import type { EvalSuite } from '../src/eval/types.js';
import { LlmError } from '../src/llm/errors.js';
import type { LlmGateway } from '../src/llm/llmGateway.js';
import type { LlmResponse, LlmUsage } from '../src/llm/types.js';

const prompt = 'Follow the instructions in the input.';
const suite: EvalSuite = {
  cases: [
    { id: 'first', input: 'Classify case A.', kind: 'classification', expected: 'keep' },
    { id: 'second', input: 'Extract the facts from case B.', kind: 'extraction', expected: { a: 1, b: 2, c: 3 } },
    { id: 'third', input: 'Classify case C.', kind: 'classification', expected: 'review' },
  ],
};

function reply(text: string, model = 'target', usage: LlmUsage = { inputTokens: 1, outputTokens: 1 }): LlmResponse {
  return { text, model, usage };
}

it('grades a mixed suite in order and sums unrounded scores and response usage', async () => {
  const first = reply(' KEEP ', 'served-a', { inputTokens: 7, outputTokens: 2 });
  const second = reply('{"a":1}', 'served-b', { inputTokens: 11, outputTokens: 4 });
  const third = reply('skip', 'served-a', { inputTokens: 13, outputTokens: 1 });
  let releaseFirst!: (response: LlmResponse) => void;
  const pendingFirst = new Promise<LlmResponse>((resolve) => { releaseFirst = resolve; });
  const generateTarget = vi.fn<LlmGateway['generateTarget']>()
    .mockReturnValueOnce(pendingFirst)
    .mockResolvedValueOnce(second)
    .mockResolvedValueOnce(third);
  const opts = { signal: new AbortController().signal };

  const pending = runEval({ generateTarget }, suite, prompt, opts);
  expect(generateTarget).toHaveBeenCalledOnce();
  releaseFirst(first);
  const result = await pending;

  expect(result.score).toBe((1 + 1 / 3) / 3);
  expect(result.usage).toEqual({ inputTokens: 31, outputTokens: 7 });
  expect(result.cases).toEqual([
    { id: 'first', output: first.text, model: first.model, score: 1, reason: 'Matched label "keep".', usage: first.usage },
    {
      id: 'second', output: second.text, model: second.model, score: 1 / 3,
      reason: 'Matched 1 of 3 expected fields. Missing fields "b", "c".', usage: second.usage,
    },
    {
      id: 'third', output: third.text, model: third.model, score: 0,
      reason: 'Expected label "review" but received "skip".', usage: third.usage,
    },
  ]);
});

it('sends only the tested prompt and case input, with JSON mode for extraction and the original options', async () => {
  const generateTarget = vi.fn<LlmGateway['generateTarget']>().mockResolvedValue(reply('unexpected'));
  const opts = { signal: new AbortController().signal };

  await runEval({ generateTarget }, suite, prompt, opts);

  expect(generateTarget.mock.calls.map(([request]) => request)).toStrictEqual([
    { system: prompt, prompt: 'Classify case A.' },
    { system: prompt, prompt: 'Extract the facts from case B.', responseFormat: 'json' },
    { system: prompt, prompt: 'Classify case C.' },
  ]);
  for (const [, callOptions] of generateTarget.mock.calls) expect(callOptions).toBe(opts);
});

it('grades malformed extraction output as zero and continues to the next case', async () => {
  const generateTarget = vi.fn<LlmGateway['generateTarget']>()
    .mockResolvedValueOnce(reply('keep'))
    .mockResolvedValueOnce(reply('{"a":'))
    .mockResolvedValueOnce(reply('review'));

  const result = await runEval({ generateTarget }, suite, prompt);

  expect(result.cases.map(({ score }) => score)).toEqual([1, 0, 1]);
  expect(result.cases[1].reason).toMatch(/malformed JSON/i);
  expect(result.score).toBe(2 / 3);
  expect(generateTarget).toHaveBeenCalledTimes(3);
});

it('rejects an empty suite without calling the gateway', async () => {
  const generateTarget = vi.fn<LlmGateway['generateTarget']>();

  await expect(runEval({ generateTarget }, { cases: [] }, prompt)).rejects.toThrow(/at least one case/i);
  expect(generateTarget).not.toHaveBeenCalled();
});

it('rejects duplicate IDs anywhere in the suite before calling the gateway', async () => {
  const generateTarget = vi.fn<LlmGateway['generateTarget']>();
  const duplicate = { ...suite.cases[2], id: suite.cases[0].id };

  await expect(runEval({ generateTarget }, { cases: [...suite.cases, duplicate] }, prompt))
    .rejects.toThrow(/duplicate eval case ID "first"/i);
  expect(generateTarget).not.toHaveBeenCalled();
});

it('does not call the gateway when the signal is already aborted', async () => {
  const generateTarget = vi.fn<LlmGateway['generateTarget']>();

  await expect(runEval({ generateTarget }, suite, prompt, { signal: AbortSignal.abort() }))
    .rejects.toMatchObject({ name: 'LlmError', kind: 'aborted' });
  expect(generateTarget).not.toHaveBeenCalled();
});

it('stops before the next case when the signal aborts between cases', async () => {
  const controller = new AbortController();
  const generateTarget = vi.fn<LlmGateway['generateTarget']>().mockImplementationOnce(async () => {
    controller.abort();
    return reply('keep');
  });

  await expect(runEval({ generateTarget }, suite, prompt, { signal: controller.signal }))
    .rejects.toMatchObject({ name: 'LlmError', kind: 'aborted' });
  expect(generateTarget).toHaveBeenCalledOnce();
});

it.each(['timeout', 'daily_quota_exhausted', 'aborted'] as const)(
  'preserves a gateway %s error and stops calling the gateway',
  async (kind) => {
    const error = new LlmError(kind, 'Gateway call failed');
    const generateTarget = vi.fn<LlmGateway['generateTarget']>()
      .mockResolvedValueOnce(reply('keep'))
      .mockRejectedValueOnce(error);

    await expect(runEval({ generateTarget }, suite, prompt)).rejects.toBe(error);
    expect(generateTarget).toHaveBeenCalledTimes(2);
  },
);
