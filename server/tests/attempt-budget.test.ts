import { expect, it, vi } from 'vitest';
import { AttemptBudget } from '../src/llm/attemptBudget.js';
import { FakeClock } from '../src/llm/clock.js';
import { LlmError } from '../src/llm/errors.js';
import { createLlmGateway } from '../src/llm/llmGateway.js';
import { MockProvider, scriptedResponses } from '../src/llm/mockProvider.js';
import { pacificDay } from '../src/llm/pacificDay.js';
import { QuotaGuardedProvider } from '../src/llm/quotaGuardedProvider.js';
import { QuotaLedger } from '../src/llm/quotaLedger.js';
import { InMemoryQuotaStore } from '../src/llm/quotaStore.js';
import { InMemoryResponseCacheStore } from '../src/llm/responseCacheStore.js';

const wallNow = () => Date.parse('2026-07-15T12:00:00Z');
const day = pacificDay(wallNow());
const request = { model: 'target', prompt: 'Case A' };

function setupGuard(items: Array<string | LlmError> = ['success']) {
  const store = new InMemoryQuotaStore();
  const provider = new MockProvider(scriptedResponses(items));
  const guard = new QuotaGuardedProvider(provider, new QuotaLedger(store, { target: 10 }, wallNow));
  const targetAttemptBudget = new AttemptBudget(1);
  return { store, provider, guard, targetAttemptBudget };
}

function setupGateway(items: Array<string | LlmError>) {
  const clock = new FakeClock();
  const quotaStore = new InMemoryQuotaStore();
  const respond = scriptedResponses(items);
  const provider = new MockProvider((req, index) => {
    clock.advance(1);
    return respond(req, index);
  });
  const gateway = createLlmGateway({
    TARGET_MODEL: 'target', SWAP_MODEL: 'swap', META_MODELS: ['meta'],
    TARGET_RPM: 60_000, META_RPM: 60_000, TARGET_DAILY_GUARD: 20, META_DAILY_GUARD: 20,
  }, { provider, quotaStore, cacheStore: new InMemoryResponseCacheStore({ wallNow }), clock, wallNow, random: () => 0 });
  return { gateway, provider, quotaStore, clock };
}

it.each([0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])('requires a positive safe integer budget (%s)', (limit) => {
  expect(() => new AttemptBudget(limit)).toThrow(RangeError);
});

it('caps concurrent reservations and releases each reservation at most once', async () => {
  const budget = new AttemptBudget(2);
  const results = await Promise.allSettled(Array.from({ length: 10 }, async () => budget.reserve()));
  const admitted = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);

  expect(admitted).toHaveLength(2);
  expect(results.slice(2)).toEqual(Array.from({ length: 8 }, () => expect.objectContaining({
    status: 'rejected', reason: expect.objectContaining({ kind: 'run_budget_exhausted', retryable: false }),
  })));
  admitted[0]();
  admitted[0]();
  expect(budget.reserve()).toBeTypeOf('function');
  expect(() => budget.reserve()).toThrow(expect.objectContaining({ kind: 'run_budget_exhausted' }));
});

it('reserves before awaiting quota so concurrent callers cannot both reach the ledger', async () => {
  const { store, provider, guard, targetAttemptBudget } = setupGuard();
  let unlock!: () => void;
  const pending = new Promise<void>((resolve) => { unlock = resolve; });
  const original = store.tryReserve.bind(store);
  const ledger = vi.spyOn(store, 'tryReserve').mockImplementation(async (...args) => {
    await pending;
    return original(...args);
  });

  const first = guard.generate(request, { targetAttemptBudget });
  await expect(guard.generate(request, { targetAttemptBudget })).rejects.toMatchObject({ kind: 'run_budget_exhausted' });
  expect(ledger).toHaveBeenCalledOnce();
  expect(provider.callCount).toBe(0);
  unlock();
  await expect(first).resolves.toMatchObject({ text: 'success' });
  expect(provider.callCount).toBe(1);
});

it('releases an attempt when daily quota denies the reservation', async () => {
  const { store, provider, guard, targetAttemptBudget } = setupGuard();
  await store.markExhausted('target', day, 10);

  await expect(guard.generate(request, { targetAttemptBudget })).rejects.toMatchObject({ kind: 'daily_quota_exhausted' });
  expect(provider.callCount).toBe(0);
  expect(targetAttemptBudget.reserve()).toBeTypeOf('function');
  expect(await store.used('target', day)).toBe(10);
});

it('releases an attempt on quota store failure and a later call can use it', async () => {
  const { store, provider, guard, targetAttemptBudget } = setupGuard();
  const failure = new Error('Quota store offline');
  vi.spyOn(store, 'tryReserve').mockRejectedValueOnce(failure);

  await expect(guard.generate(request, { targetAttemptBudget })).rejects.toMatchObject({ kind: 'unknown', cause: failure });
  expect(provider.callCount).toBe(0);
  await expect(guard.generate(request, { targetAttemptBudget })).resolves.toMatchObject({ text: 'success' });
  expect(provider.callCount).toBe(1);
});

it('releases an attempt on pre-vendor abort while retaining reserved daily usage', async () => {
  const { store, provider, guard, targetAttemptBudget } = setupGuard();
  const controller = new AbortController();
  const original = store.tryReserve.bind(store);
  vi.spyOn(store, 'tryReserve').mockImplementationOnce(async (...args) => {
    const reservation = await original(...args);
    controller.abort();
    return reservation;
  });

  await expect(guard.generate(request, { targetAttemptBudget, signal: controller.signal }))
    .rejects.toMatchObject({ kind: 'aborted' });
  expect(provider.callCount).toBe(0);
  expect(await store.used('target', day)).toBe(1);
  await expect(guard.generate(request, { targetAttemptBudget })).resolves.toMatchObject({ text: 'success' });
  expect(await store.used('target', day)).toBe(2);
});

it('spends the reservation after the vendor is invoked even when the vendor says the day is exhausted', async () => {
  const error = new LlmError('daily_quota_exhausted', 'Vendor quota exhausted');
  const { store, provider, guard, targetAttemptBudget } = setupGuard([error]);

  await expect(guard.generate(request, { targetAttemptBudget })).rejects.toBe(error);
  expect(provider.callCount).toBe(1);
  expect(await store.used('target', day)).toBe(10);
  expect(() => targetAttemptBudget.reserve()).toThrow(expect.objectContaining({ kind: 'run_budget_exhausted' }));
});

it('counts retries against the same cap, allows cache hits, and stops new requests before the ledger', async () => {
  const { gateway, quotaStore, provider, clock } = setupGateway([new LlmError('timeout', 'Timed out'), 'cached']);
  const opts = { targetAttemptBudget: new AttemptBudget(2) };
  const response = await gateway.generateTarget({ prompt: request.prompt }, opts);
  expect(await quotaStore.used('target', day)).toBe(2);
  expect(provider.callCount).toBe(2);

  const reserveQuota = vi.spyOn(quotaStore, 'tryReserve');
  const sleep = vi.spyOn(clock, 'sleep');
  await expect(gateway.generateTarget({ prompt: request.prompt }, opts)).resolves.toEqual(response);
  expect(sleep).not.toHaveBeenCalled();
  await expect(gateway.generateTarget({ prompt: 'Another case' }, opts))
    .rejects.toMatchObject({ kind: 'run_budget_exhausted', retryable: false });
  expect(reserveQuota).not.toHaveBeenCalled();
  expect(provider.callCount).toBe(2);
});

it('leaves the budget alone on swap and meta, including a meta fallback to the target model', async () => {
  const { gateway, provider } = setupGateway([
    'swap reply', new LlmError('daily_quota_exhausted', 'Meta quota exhausted'), 'meta fallback', 'target reply',
  ]);
  const targetAttemptBudget = new AttemptBudget(1);
  const reserve = vi.spyOn(targetAttemptBudget, 'reserve');
  const generate = vi.spyOn(provider, 'generate');
  const signal = new AbortController().signal;
  const opts = { targetAttemptBudget, signal };

  await expect(gateway.generateSwap({ prompt: 'swap' }, opts)).resolves.toMatchObject({ model: 'swap' });
  await expect(gateway.generateMeta({ prompt: 'meta' }, opts)).resolves.toMatchObject({ model: 'target' });
  expect(reserve).not.toHaveBeenCalled();
  const metaSignal = generate.mock.calls[1][1]?.signal;
  expect(metaSignal).toBeInstanceOf(AbortSignal);
  expect(generate.mock.calls.map(([, options]) => options)).toEqual([{ signal }, { signal: metaSignal }, { signal: metaSignal }]);

  await expect(gateway.generateTarget({ prompt: 'target' }, opts)).resolves.toMatchObject({ text: 'target reply' });
  expect(reserve).toHaveBeenCalledOnce();
});

it('does not fall back when a provider returns a run budget error', async () => {
  const error = new LlmError('run_budget_exhausted', 'No attempt remaining');
  const { gateway, provider } = setupGateway([error, 'unused']);

  await expect(gateway.generateMeta({ prompt: 'meta' })).rejects.toBe(error);
  expect(provider.calls.map(({ model }) => model)).toEqual(['meta']);
});
