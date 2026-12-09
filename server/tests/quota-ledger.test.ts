import { expect, it, vi } from 'vitest';
import { FakeClock } from '../src/llm/clock.js';
import { LlmError } from '../src/llm/errors.js';
import { MockProvider, scriptedResponses } from '../src/llm/mockProvider.js';
import { QuotaGuardedProvider } from '../src/llm/quotaGuardedProvider.js';
import { dailyLimitsFromConfig, QuotaLedger } from '../src/llm/quotaLedger.js';
import { InMemoryQuotaStore } from '../src/llm/quotaStore.js';
import { ResilientProvider } from '../src/llm/resilientProvider.js';

const request = { model: 'target', prompt: 'hello' };
const day = '2026-07-15';
const beforeMidnight = Date.parse('2026-07-16T06:59:59.999Z');

function setup(items: Array<string | LlmError>, limit = 2) {
  const store = new InMemoryQuotaStore();
  const ledger = new QuotaLedger(store, { target: limit }, () => beforeMidnight);
  const inner = new MockProvider(scriptedResponses(items));
  const provider = new QuotaGuardedProvider(inner, ledger);
  return { store, ledger, inner, provider };
}

it('reserves until the limit and keeps denied requests from the inner provider', async () => {
  const { ledger, inner, provider } = setup(['A', 'B', 'unused']);

  expect(provider.name).toBe(inner.name);
  expect(await ledger.remaining(request.model)).toBe(2);
  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'A' });
  expect(await ledger.remaining(request.model)).toBe(1);
  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'B' });
  await expect(provider.generate(request)).rejects.toMatchObject({
    kind: 'daily_quota_exhausted',
    message: expect.stringContaining('2/2'),
  });
  expect(await ledger.remaining(request.model)).toBe(0);
  expect(inner.callCount).toBe(2);
});

it('keeps model counts separate and resets capacity at Pacific midnight', async () => {
  let now = beforeMidnight;
  const store = new InMemoryQuotaStore();
  const ledger = new QuotaLedger(store, { target: 1, meta: 2 }, () => now);

  expect(await ledger.reserve('target')).toMatchObject({ allowed: true, day });
  expect(await ledger.reserve('target')).toMatchObject({ allowed: false, used: 1 });
  expect(await ledger.reserve('meta')).toMatchObject({ allowed: true, used: 1 });
  expect(await ledger.remaining('meta')).toBe(1);

  now += 1;
  expect(await ledger.remaining('target')).toBe(1);
  expect(await ledger.remaining('meta')).toBe(2);
  expect(await ledger.reserve('target')).toMatchObject({ allowed: true, used: 1, day: '2026-07-16' });
  expect(await store.used('target', day)).toBe(1);
});

it('rejects an unconfigured model before calling the store or the provider', async () => {
  const { store, provider, inner } = setup(['unused']);
  const reserve = vi.spyOn(store, 'tryReserve');

  await expect(provider.generate({ ...request, model: 'toString' })).rejects.toMatchObject({ kind: 'bad_request' });
  expect(reserve).not.toHaveBeenCalled();
  expect(inner.callCount).toBe(0);
});

it('counts a failed vendor call and propagates its error unchanged', async () => {
  const error = new LlmError('server_error', 'Unavailable');
  const { store, provider } = setup([error]);

  await expect(provider.generate(request)).rejects.toBe(error);
  expect(await store.used(request.model, day)).toBe(1);
});

it('does not reserve or call the provider if already aborted on entry', async () => {
  const { store, ledger, inner, provider } = setup(['unused']);
  const reserve = vi.spyOn(ledger, 'reserve');

  await expect(provider.generate(request, { signal: AbortSignal.abort() })).rejects.toMatchObject({ kind: 'aborted' });
  expect(reserve).not.toHaveBeenCalled();
  expect(await store.used(request.model, day)).toBe(0);
  expect(inner.callCount).toBe(0);
});

it('keeps a reservation if a caller aborts while the store is reserving it', async () => {
  const { store, inner, provider } = setup(['unused']);
  const controller = new AbortController();
  const tryReserve = store.tryReserve.bind(store);
  vi.spyOn(store, 'tryReserve').mockImplementation(async (model, date, limit) => {
    const reservation = await tryReserve(model, date, limit);
    controller.abort();
    return reservation;
  });

  await expect(provider.generate(request, { signal: controller.signal })).rejects.toMatchObject({ kind: 'aborted' });
  expect(await store.used(request.model, day)).toBe(1);
  expect(inner.callCount).toBe(0);
});

it('marks the local day exhausted when the vendor reports daily exhaustion', async () => {
  const error = new LlmError('daily_quota_exhausted', 'Vendor quota exhausted');
  const { ledger, inner, provider } = setup([error, 'unused'], 5);

  await expect(provider.generate(request)).rejects.toBe(error);
  expect(await ledger.remaining(request.model)).toBe(0);
  await expect(provider.generate(request)).rejects.toMatchObject({
    kind: 'daily_quota_exhausted',
    message: expect.stringContaining('5/5'),
  });
  expect(inner.callCount).toBe(1);
});

it('marks the reservation day when vendor exhaustion arrives after midnight', async () => {
  const error = new LlmError('daily_quota_exhausted', 'Vendor quota exhausted');
  let now = beforeMidnight;
  const store = new InMemoryQuotaStore();
  const ledger = new QuotaLedger(store, { target: 5 }, () => now);
  const inner = new MockProvider(() => { now += 1; throw error; });
  const provider = new QuotaGuardedProvider(inner, ledger);

  await expect(provider.generate(request)).rejects.toBe(error);
  expect(await store.used(request.model, day)).toBe(5);
  expect(await ledger.remaining(request.model)).toBe(5);
});

it('preserves the vendor error when writing exhaustion fails', async () => {
  const error = new LlmError('daily_quota_exhausted', 'Vendor quota exhausted');
  const { store, provider } = setup([error]);
  vi.spyOn(store, 'markExhausted').mockRejectedValue(new Error('Store unavailable'));

  await expect(provider.generate(request)).rejects.toBe(error);
  expect(await store.used(request.model, day)).toBe(1);
});

it('fails closed with the store error as the cause', async () => {
  const { store, inner, provider } = setup(['unused']);
  const cause = new Error('Store offline');
  vi.spyOn(store, 'tryReserve').mockRejectedValue(cause);

  await expect(provider.generate(request)).rejects.toMatchObject({
    kind: 'unknown', message: expect.stringMatching(/quota store is unavailable/i), cause,
  });
  expect(inner.callCount).toBe(0);
});

it('never admits more concurrent reservations than the limit', async () => {
  const { store, ledger } = setup([], 3);
  const results = await Promise.all(Array.from({ length: 20 }, () => ledger.reserve(request.model)));

  expect(results.filter(({ allowed }) => allowed).map(({ used }) => used)).toEqual([1, 2, 3]);
  expect(results.filter(({ allowed }) => !allowed)).toHaveLength(17);
  expect(await store.used(request.model, day)).toBe(3);
});

it.each([0, -1])('denies a limit of %i without incrementing usage', async (limit) => {
  const { store, ledger, inner, provider } = setup(['unused'], limit);

  await expect(ledger.reserve(request.model)).resolves.toMatchObject({ allowed: false, used: 0 });
  await expect(provider.generate(request)).rejects.toMatchObject({ kind: 'daily_quota_exhausted' });
  expect(await ledger.remaining(request.model)).toBe(0);
  expect(await store.used(request.model, day)).toBe(0);
  expect(inner.callCount).toBe(0);
});

it('raises the stored count on exhaustion and never lowers it', async () => {
  const store = new InMemoryQuotaStore();

  await store.tryReserve(request.model, day, 5);
  await store.markExhausted(request.model, day, 5);
  await store.markExhausted(request.model, day, 2);
  expect(await store.used(request.model, day)).toBe(5);
});

it.each([18, 500])('uses the smaller guard for shared models with a meta guard of %i', (metaLimit) => {
  const limits = dailyLimitsFromConfig({
    TARGET_MODEL: 'target', SWAP_MODEL: 'swap', META_MODELS: ['target', 'meta', 'meta'],
    TARGET_DAILY_GUARD: 450, META_DAILY_GUARD: metaLimit,
  });

  expect(limits).toEqual({ target: Math.min(450, metaLimit), swap: 450, meta: metaLimit });
});

it('counts each attempt when two retryable failures are followed by success', async () => {
  const clock = new FakeClock();
  const store = new InMemoryQuotaStore();
  const ledger = new QuotaLedger(store, { target: 4 }, () => beforeMidnight);
  const respond = scriptedResponses([
    new LlmError('server_error', 'Unavailable'), new LlmError('timeout', 'Timed out'), 'success',
  ]);
  const inner = new MockProvider((req, index) => {
    clock.advance(1);
    return respond(req, index);
  });
  const provider = new ResilientProvider(new QuotaGuardedProvider(inner, ledger), {
    rpmByModel: { target: 60_000 }, clock, random: () => 0,
  });

  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'success' });
  expect(inner.callCount).toBe(3);
  expect(await store.used(request.model, day)).toBe(3);
});

it('does not retry daily exhaustion under ResilientProvider', async () => {
  const error = new LlmError('daily_quota_exhausted', 'Vendor quota exhausted');
  const { ledger, inner, provider } = setup([error, 'unused']);
  const reserve = vi.spyOn(ledger, 'reserve');
  const resilient = new ResilientProvider(provider, {
    rpmByModel: { target: 60_000 }, clock: new FakeClock(), random: () => 0,
  });

  await expect(resilient.generate(request)).rejects.toBe(error);
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(inner.callCount).toBe(1);
});
