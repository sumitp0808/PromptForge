import { expect, it, vi } from 'vitest';
import { FakeClock } from '../src/llm/clock.js';
import { LlmError } from '../src/llm/errors.js';
import { MockProvider, scriptedResponses } from '../src/llm/mockProvider.js';
import { ResilientProvider } from '../src/llm/resilientProvider.js';
import type { ResilientProviderOptions } from '../src/llm/resilientProvider.js';

const request = { model: 'target', prompt: 'hello' };

function setup(items: Array<string | LlmError>, options: Partial<ResilientProviderOptions> = {}) {
  const clock = new FakeClock();
  const respond = scriptedResponses(items);
  const attempts: Array<{ model: string; time: number }> = [];
  const inner = new MockProvider((req, index) => {
    attempts.push({ model: req.model, time: clock.now() });
    return respond(req, index);
  });
  const provider = new ResilientProvider(inner, {
    rpmByModel: { target: 60_000 },
    random: () => 0,
    ...options,
    clock,
  });
  return { clock, inner, provider, attempts };
}

async function advance(clock: FakeClock, ms: number): Promise<void> {
  clock.advance(ms);
  // Let the clock, limiter, and provider promise continuations run.
  for (let turn = 0; turn < 12; turn++) await Promise.resolve();
}

it('reserves concurrent calls in order at 12 rpm', async () => {
  const { clock, provider, attempts } = setup(['A', 'B', 'C'], { rpmByModel: { target: 12 } });
  const first = provider.generate(request);
  const second = provider.generate(request);
  const third = provider.generate(request);

  await expect(first).resolves.toMatchObject({ text: 'A' });
  await advance(clock, 4999);
  expect(attempts).toHaveLength(1);
  await advance(clock, 1);
  await expect(second).resolves.toMatchObject({ text: 'B' });
  await advance(clock, 4999);
  expect(attempts).toHaveLength(2);
  await advance(clock, 1);
  await expect(third).resolves.toMatchObject({ text: 'C' });
  expect(attempts.map(({ time }) => time)).toEqual([0, 5000, 10_000]);
});

it('keeps each model on its own schedule', async () => {
  const { clock, provider, attempts } = setup(['A', 'B', 'C', 'D'], {
    rpmByModel: { target: 12, meta: 24 },
  });
  const meta = { ...request, model: 'meta' };

  await provider.generate(request);
  const secondTarget = provider.generate(request);
  await provider.generate(meta);
  const secondMeta = provider.generate(meta);

  await advance(clock, 2500);
  await expect(secondMeta).resolves.toMatchObject({ text: 'C' });
  await advance(clock, 2500);
  await expect(secondTarget).resolves.toMatchObject({ text: 'D' });
  expect(attempts).toEqual([
    { model: 'target', time: 0 },
    { model: 'meta', time: 0 },
    { model: 'meta', time: 2500 },
    { model: 'target', time: 5000 },
  ]);
});

it('retries a retryable failure and returns the successful response', async () => {
  const { clock, provider, inner } = setup([new LlmError('timeout', 'Timed out'), 'ok']);
  const result = provider.generate(request);

  await advance(clock, 0);
  expect(inner.callCount).toBe(1);
  await advance(clock, 1);
  await expect(result).resolves.toMatchObject({ text: 'ok', model: request.model });
  expect(inner.callCount).toBe(2);
});

it('honors retryAfterMs exactly on a retryable error, even above the jitter cap', async () => {
  const error = new LlmError('server_error', 'Unavailable', { retryAfterMs: 1750 });
  const random = vi.fn(() => 0.75);
  const { clock, provider, attempts } = setup([error, 'ok'], { maxDelayMs: 100, random });
  const result = provider.generate(request);

  await advance(clock, 0);
  await advance(clock, 1749);
  expect(attempts).toHaveLength(1);
  await advance(clock, 1);
  await expect(result).resolves.toMatchObject({ text: 'ok' });
  expect(attempts.map(({ time }) => time)).toEqual([0, 1750]);
  expect(random).not.toHaveBeenCalled();
});

it('applies fixed full jitter to exponential delays and caps them before sampling', async () => {
  const error = new LlmError('timeout', 'Timed out');
  const { clock, provider, attempts } = setup([error, error, error, 'ok'], {
    baseDelayMs: 100,
    maxDelayMs: 250,
    random: () => 0.4,
  });
  const result = provider.generate(request);

  await advance(clock, 0);
  for (const [index, delay] of [40, 80, 100].entries()) {
    await advance(clock, delay - 1);
    expect(attempts).toHaveLength(index + 1);
    await advance(clock, 1);
    expect(attempts).toHaveLength(index + 2);
  }
  await expect(result).resolves.toMatchObject({ text: 'ok' });
  expect(attempts.map(({ time }) => time)).toEqual([0, 40, 120, 220]);
});

it.each([
  { maxRetries: undefined, expectedAttempts: 4 },
  { maxRetries: 2, expectedAttempts: 3 },
  { maxRetries: 0, expectedAttempts: 1 },
])('throws the last error after $expectedAttempts attempts', async ({ maxRetries, expectedAttempts }) => {
  const first = new LlmError('timeout', 'Timed out');
  const last = new LlmError('server_error', 'Unavailable');
  const items = Array.from({ length: expectedAttempts }, (_, index) =>
    index === expectedAttempts - 1 ? last : first);
  const { clock, provider, inner } = setup(items, { maxRetries });
  const rejected = expect(provider.generate(request)).rejects.toBe(last);

  await advance(clock, 0);
  for (let attempt = 1; attempt < expectedAttempts; attempt++) await advance(clock, 1);
  await rejected;
  expect(inner.callCount).toBe(expectedAttempts);
});

it.each(['daily_quota_exhausted', 'aborted'] as const)('immediately propagates %s', async (kind) => {
  const error = new LlmError(kind, 'Request failed');
  const { provider, inner } = setup([error, 'unused']);

  await expect(provider.generate(request)).rejects.toBe(error);
  expect(inner.callCount).toBe(1);
});

it('rejects a model without a configured RPM before calling the provider', async () => {
  const { provider, inner } = setup(['unused']);

  await expect(provider.generate({ ...request, model: 'toString' }))
    .rejects.toMatchObject({ name: 'LlmError', kind: 'bad_request' });
  expect(inner.callCount).toBe(0);
});

it('reserves a slot for each retry', async () => {
  const error = new LlmError('server_error', 'Unavailable');
  const { clock, provider, attempts } = setup([error, error, 'ok'], { rpmByModel: { target: 12 } });
  const result = provider.generate(request);

  await advance(clock, 0);
  await advance(clock, 4999);
  expect(attempts).toHaveLength(1);
  await advance(clock, 1);
  await advance(clock, 4999);
  expect(attempts).toHaveLength(2);
  await advance(clock, 1);
  await expect(result).resolves.toMatchObject({ text: 'ok' });
  expect(attempts.map(({ time }) => time)).toEqual([0, 5000, 10_000]);
});

it('aborts a slot wait and leaves the reservation occupied', async () => {
  const { clock, provider, attempts } = setup(['first', 'next'], { rpmByModel: { target: 12 } });
  const controller = new AbortController();
  await provider.generate(request);
  const waiting = provider.generate(request, { signal: controller.signal });
  const rejected = expect(waiting).rejects.toMatchObject({ kind: 'aborted' });
  const next = provider.generate(request);

  controller.abort();
  await rejected;
  await advance(clock, 5000);
  expect(attempts).toHaveLength(1);
  await advance(clock, 5000);
  await expect(next).resolves.toMatchObject({ text: 'next' });
  expect(attempts.map(({ time }) => time)).toEqual([0, 10_000]);
});

it('aborts during backoff before making another attempt', async () => {
  const error = new LlmError('rate_limited', 'Slow down', { retryAfterMs: 1000 });
  const { clock, provider, inner } = setup([error, 'unused']);
  const controller = new AbortController();
  const result = provider.generate(request, { signal: controller.signal });
  const rejected = expect(result).rejects.toMatchObject({ kind: 'aborted' });

  await advance(clock, 0);
  await advance(clock, 100);
  expect(inner.callCount).toBe(1);
  controller.abort();
  await rejected;
  await advance(clock, 2000);
  expect(inner.callCount).toBe(1);
});
