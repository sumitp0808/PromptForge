import { expect, it, vi } from 'vitest';
import { cacheKey } from '../src/llm/cacheKey.js';
import { CachedProvider } from '../src/llm/cachedProvider.js';
import { LlmError } from '../src/llm/errors.js';
import { MockProvider, scriptedResponses } from '../src/llm/mockProvider.js';
import { pacificDay } from '../src/llm/pacificDay.js';
import { QuotaGuardedProvider } from '../src/llm/quotaGuardedProvider.js';
import { QuotaLedger } from '../src/llm/quotaLedger.js';
import { InMemoryQuotaStore } from '../src/llm/quotaStore.js';
import { InMemoryResponseCacheStore } from '../src/llm/responseCacheStore.js';
import type { LlmRequest, LlmResponse } from '../src/llm/types.js';

const request: LlmRequest = { model: 'target', prompt: 'Classify this case: A' };
const cachedResponse: LlmResponse = {
  text: 'cached', model: request.model, usage: { inputTokens: 10, outputTokens: 2 },
};

it('returns a cache hit with original usage and consumes only one quota reservation', async () => {
  const wallNow = () => Date.parse('2026-07-15T12:00:00Z');
  const quota = new InMemoryQuotaStore();
  const ledger = new QuotaLedger(quota, { target: 1 }, wallNow);
  const inner = new MockProvider(scriptedResponses(['first']));
  const provider = new CachedProvider(new QuotaGuardedProvider(inner, ledger), new InMemoryResponseCacheStore({ wallNow }));

  const response = await provider.generate(request);
  expect(response.usage).toEqual({ inputTokens: 6, outputTokens: 2 });
  await expect(provider.generate({ ...request })).resolves.toEqual(response);
  expect(provider.name).toBe(inner.name);
  expect(inner.callCount).toBe(1);
  expect(await quota.used(request.model, pacificDay(wallNow()))).toBe(1);
});

it('produces a stable SHA-256 digest independent of request property order', () => {
  const key = cacheKey('mock', request);
  expect(key).toMatch(/^[0-9a-f]{64}$/);
  expect(cacheKey('mock', { prompt: request.prompt, model: request.model })).toBe(key);
});

const changes: Array<{ field: string; request: Partial<LlmRequest> }> = [
  { field: 'model', request: { model: 'other' } },
  { field: 'embedded case text', request: { prompt: 'Classify this case: B' } },
  { field: 'system', request: { system: '' } },
  { field: 'temperature', request: { temperature: 0 } },
  { field: 'maxOutputTokens', request: { maxOutputTokens: 100 } },
  { field: 'JSON mode', request: { responseFormat: 'json' } },
  { field: 'explicit text mode', request: { responseFormat: 'text' } },
];

it.each(changes)('includes $field in cache identity', ({ request: change }) => {
  expect(cacheKey('mock', { ...request, ...change })).not.toBe(cacheKey('mock', request));
});

it('includes provider namespace in cache identity', () => {
  expect(cacheKey('provider-a', request)).not.toBe(cacheKey('provider-b', request));
});

it('hits just before the seven-day expiry and misses at the expiry', async () => {
  let now = Date.parse('2026-07-15T12:00:00Z');
  const inner = new MockProvider(scriptedResponses(['first', 'refreshed']));
  const provider = new CachedProvider(inner, new InMemoryResponseCacheStore({ wallNow: () => now }));

  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'first' });
  now += 7 * 24 * 60 * 60 * 1000 - 1;
  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'first' });
  expect(inner.callCount).toBe(1);

  now += 1;
  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'refreshed' });
  expect(inner.callCount).toBe(2);
});

it('propagates the original provider failure and only caches the subsequent success', async () => {
  const error = new LlmError('server_error', 'Unavailable');
  const inner = new MockProvider(scriptedResponses([error, 'success']));
  const store = new InMemoryResponseCacheStore();
  const write = vi.spyOn(store, 'set');
  const provider = new CachedProvider(inner, store);

  await expect(provider.generate(request)).rejects.toBe(error);
  expect(write).not.toHaveBeenCalled();
  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'success' });
  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'success' });
  expect(inner.callCount).toBe(2);
});

it('treats a read failure as a miss and forwards the original options', async () => {
  const store = new InMemoryResponseCacheStore();
  vi.spyOn(store, 'get').mockRejectedValueOnce(new Error('Read failed'));
  const inner = new MockProvider(scriptedResponses(['live']));
  const generate = vi.spyOn(inner, 'generate');
  const provider = new CachedProvider(inner, store);
  const opts = { signal: new AbortController().signal };

  const response = await provider.generate(request, opts);
  expect(response.text).toBe('live');
  expect(generate.mock.calls[0][0]).toBe(request);
  expect(generate.mock.calls[0][1]).toBe(opts);
  await expect(provider.generate(request)).resolves.toEqual(response);
  expect(inner.callCount).toBe(1);
});

it('returns a successful response even when writing it fails', async () => {
  const store = new InMemoryResponseCacheStore();
  vi.spyOn(store, 'set').mockRejectedValueOnce(new Error('Write failed'));
  const inner = new MockProvider(scriptedResponses(['first', 'second']));
  const provider = new CachedProvider(inner, store);

  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'first' });
  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'second' });
  expect(inner.callCount).toBe(2);
});

it('skips the cache and inner provider when already aborted', async () => {
  const store = new InMemoryResponseCacheStore();
  const lookup = vi.spyOn(store, 'get');
  const write = vi.spyOn(store, 'set');
  const inner = new MockProvider(() => 'unused');
  const provider = new CachedProvider(inner, store);

  await expect(provider.generate(request, { signal: AbortSignal.abort() })).rejects.toMatchObject({ kind: 'aborted' });
  expect(lookup).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(inner.callCount).toBe(0);
});

it.each(['hit', 'miss', 'read failure'] as const)('rejects an abort during a lookup that yields a %s', async (outcome) => {
  const store = new InMemoryResponseCacheStore();
  const lookup = vi.spyOn(store, 'get').mockImplementationOnce(async () => {
    await Promise.resolve();
    if (outcome === 'read failure') throw new Error('Read failed');
    return outcome === 'hit' ? cachedResponse : undefined;
  });
  const inner = new MockProvider(() => 'unused');
  const provider = new CachedProvider(inner, store);
  const controller = new AbortController();

  const result = provider.generate(request, { signal: controller.signal });
  expect(lookup).toHaveBeenCalledOnce();
  controller.abort();
  await expect(result).rejects.toMatchObject({ kind: 'aborted' });
  expect(inner.callCount).toBe(0);
});
