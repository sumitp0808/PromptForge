import { expect, it, vi } from 'vitest';
import { FakeClock } from '../src/llm/clock.js';
import { LlmError } from '../src/llm/errors.js';
import { createLlmGateway } from '../src/llm/llmGateway.js';
import type { LlmGatewayConfig } from '../src/llm/llmGateway.js';
import { MockProvider, scriptedResponses } from '../src/llm/mockProvider.js';
import { pacificDay } from '../src/llm/pacificDay.js';
import { InMemoryQuotaStore } from '../src/llm/quotaStore.js';
import { InMemoryResponseCacheStore } from '../src/llm/responseCacheStore.js';

const config: LlmGatewayConfig = {
  TARGET_MODEL: 'target',
  SWAP_MODEL: 'swap',
  META_MODELS: ['meta-a', 'meta-b'],
  TARGET_RPM: 60_000,
  META_RPM: 60_000,
  TARGET_DAILY_GUARD: 20,
  META_DAILY_GUARD: 10,
};

const request = { prompt: 'Classify case A', responseFormat: 'json' as const };
const exhausted = (message: string) => new LlmError('daily_quota_exhausted', message);

function setup(respond: ConstructorParameters<typeof MockProvider>[0], overrides: Partial<LlmGatewayConfig> = {}) {
  const clock = new FakeClock();
  let wallMs = Date.parse('2026-07-15T12:00:00Z');
  const wallNow = () => wallMs;
  const quotaStore = new InMemoryQuotaStore();
  const cacheStore = new InMemoryResponseCacheStore({ wallNow });
  const provider = new MockProvider((req, index) => {
    // Advance by one slot at the default test RPM between vendor attempts.
    clock.advance(1);
    return respond(req, index);
  });
  const gateway = createLlmGateway({ ...config, ...overrides }, {
    provider, quotaStore, cacheStore, clock, wallNow, random: () => 0,
  });

  return { gateway, provider, quotaStore, clock,
    day: () => pacificDay(wallNow()),
    nextDay: () => { wallMs += 24 * 60 * 60 * 1000; },
  };
}

it.each([undefined, ' ', ''])('requires a Gemini key when the base provider is not injected', (key) => {
  expect(() => createLlmGateway({ ...config, GEMINI_API_KEY: key }))
    .toThrow(expect.objectContaining({ kind: 'auth', message: 'Gemini API key is missing' }));
});

it('routes target and swap to their configured models and forwards options unchanged', async () => {
  const { gateway, provider } = setup(scriptedResponses(['target reply', 'swap reply']));
  const generate = vi.spyOn(provider, 'generate');
  const opts = { signal: new AbortController().signal };

  await expect(gateway.generateTarget(request, opts)).resolves.toMatchObject({ model: 'target', text: 'target reply' });
  await expect(gateway.generateSwap(request, opts)).resolves.toMatchObject({ model: 'swap', text: 'swap reply' });
  expect(provider.calls).toEqual([{ ...request, model: 'target' }, { ...request, model: 'swap' }]);
  expect(generate.mock.calls[0][1]).toBe(opts);
  expect(generate.mock.calls[1][1]).toBe(opts);
});

it.each([
  { method: 'generateTarget', model: 'target' },
  { method: 'generateSwap', model: 'swap' },
] as const)('$method propagates daily exhaustion without falling back', async ({ method, model }) => {
  const error = exhausted('Vendor quota exhausted');
  const { gateway, provider } = setup(scriptedResponses([error, 'unused']));

  await expect(gateway[method](request)).rejects.toBe(error);
  expect(provider.calls.map((call) => call.model)).toEqual([model]);
});

it('tries meta models in order, skips duplicates, and returns the target response when needed', async () => {
  const { gateway, provider, quotaStore } = setup(
    scriptedResponses([exhausted('B exhausted'), exhausted('A exhausted'), 'target reply']),
    { META_MODELS: ['meta-b', 'meta-b', 'meta-a', 'meta-b'] },
  );
  const reserve = vi.spyOn(quotaStore, 'tryReserve');
  const generate = vi.spyOn(provider, 'generate');
  const opts = { signal: new AbortController().signal };

  await expect(gateway.generateMeta(request, opts)).resolves.toMatchObject({ model: 'target', text: 'target reply' });
  expect(reserve.mock.calls.map(([model]) => model)).toEqual(['meta-b', 'meta-a', 'target']);
  expect(provider.calls.map((call) => call.model)).toEqual(['meta-b', 'meta-a', 'target']);
  const signal = generate.mock.calls[0][1]?.signal;
  expect(signal).toBeDefined();
  expect(generate.mock.calls.every(([, options]) => options?.signal === signal)).toBe(true);
});

it('skips the vendor for an exhausted local model and advances to the next meta model', async () => {
  const { gateway, provider, quotaStore, day } = setup(scriptedResponses(['B reply']));
  await quotaStore.markExhausted('meta-a', day(), config.META_DAILY_GUARD);

  await expect(gateway.generateMeta(request)).resolves.toMatchObject({ model: 'meta-b', text: 'B reply' });
  expect(provider.calls.map((call) => call.model)).toEqual(['meta-b']);
  expect(await quotaStore.used('meta-a', day())).toBe(config.META_DAILY_GUARD);
});

it('preserves the last quota error when every candidate is exhausted', async () => {
  const last = exhausted('Target exhausted');
  const { gateway, provider } = setup(scriptedResponses([exhausted('A exhausted'), exhausted('B exhausted'), last]));

  await expect(gateway.generateMeta(request)).rejects.toBe(last);
  expect(provider.calls.map((call) => call.model)).toEqual(['meta-a', 'meta-b', 'target']);
});

it('preserves a non-quota error after retries and does not try another model', async () => {
  const first = new LlmError('server_error', 'Unavailable');
  const last = new LlmError('timeout', 'Last attempt timed out');
  const { gateway, provider } = setup(scriptedResponses([first, first, first, last, 'unused']));

  await expect(gateway.generateMeta(request)).rejects.toBe(last);
  expect(provider.calls.map((call) => call.model)).toEqual(['meta-a', 'meta-a', 'meta-a', 'meta-a']);
});

it.each(['timeout', 'aborted'] as const)('ends meta retries during a vendor-directed backoff with %s', async (kind) => {
  const busy = new LlmError('server_error', 'Unavailable', { retryAfterMs: 300_000 });
  const { gateway, provider, clock } = setup(scriptedResponses([busy, 'unused']));
  const sleep = vi.spyOn(clock, 'sleep');
  const caller = new AbortController();
  const assertion = expect(gateway.generateMeta(request, { signal: caller.signal })).rejects.toMatchObject({ kind });

  await vi.waitFor(() => expect(sleep).toHaveBeenCalledWith(300_000, expect.any(AbortSignal)));
  if (kind === 'timeout') clock.advance(90_000);
  else caller.abort();
  await assertion;
  expect(provider.callCount).toBe(1);
});

it('checks cancellation before the first meta candidate', async () => {
  const { gateway, provider, quotaStore, clock } = setup(scriptedResponses(['unused']));
  const reserve = vi.spyOn(quotaStore, 'tryReserve');
  const sleep = vi.spyOn(clock, 'sleep');

  await expect(gateway.generateMeta(request, { signal: AbortSignal.abort() })).rejects.toMatchObject({ kind: 'aborted' });
  expect(sleep).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
  expect(provider.callCount).toBe(0);
});

it('checks cancellation again between exhausted meta candidates', async () => {
  const controller = new AbortController();
  const { gateway, provider, quotaStore } = setup(() => {
    controller.abort();
    throw exhausted('Vendor quota exhausted');
  });
  const reserve = vi.spyOn(quotaStore, 'tryReserve');

  await expect(gateway.generateMeta(request, { signal: controller.signal })).rejects.toMatchObject({ kind: 'aborted' });
  expect(reserve.mock.calls.map(([model]) => model)).toEqual(['meta-a']);
  expect(provider.calls.map((call) => call.model)).toEqual(['meta-a']);
});

it('counts a retry separately and bypasses the limiter, ledger, and vendor on a repeat', async () => {
  const { gateway, provider, quotaStore, clock, day } = setup(
    scriptedResponses([new LlmError('server_error', 'Unavailable'), 'success']),
  );
  const response = await gateway.generateTarget(request);
  const sleep = vi.spyOn(clock, 'sleep');
  const reserve = vi.spyOn(quotaStore, 'tryReserve');

  expect(response.text).toBe('success');
  await expect(gateway.generateTarget(request)).resolves.toEqual(response);
  expect(sleep).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
  expect(await quotaStore.used('target', day())).toBe(2);
  expect(provider.callCount).toBe(2);
});

it('shares cached responses and uses the smaller RPM for an overlapping model', async () => {
  const { gateway, provider, clock } = setup(scriptedResponses(['first', 'second']), {
    META_MODELS: ['target', 'meta-b'], META_RPM: 12,
  });
  const response = await gateway.generateTarget(request);
  const sleep = vi.spyOn(clock, 'sleep');
  await expect(gateway.generateMeta(request)).resolves.toEqual(response);
  expect(sleep).toHaveBeenCalledTimes(1); // Only the meta deadline timer, with no rate-limit wait.

  const pending = gateway.generateMeta({ ...request, prompt: 'Another case' });
  await Promise.resolve();
  expect(sleep).toHaveBeenCalledWith(4999, expect.any(AbortSignal));
  expect(provider.callCount).toBe(1);
  clock.advance(4999);
  await expect(pending).resolves.toMatchObject({ text: 'second', model: 'target' });
  expect(provider.callCount).toBe(2);
});

it('tries a primary model again when it becomes available even with a cached fallback', async () => {
  const { gateway, provider, nextDay } = setup(
    scriptedResponses([exhausted('Primary exhausted today'), 'fallback', 'primary']),
    { META_MODELS: ['meta-a'] },
  );

  await expect(gateway.generateMeta(request)).resolves.toMatchObject({ model: 'target', text: 'fallback' });
  nextDay();
  await expect(gateway.generateTarget(request)).resolves.toMatchObject({ model: 'target', text: 'fallback' });
  await expect(gateway.generateMeta(request)).resolves.toMatchObject({ model: 'meta-a', text: 'primary' });
  expect(provider.calls.map((call) => call.model)).toEqual(['meta-a', 'target', 'meta-a']);
});
