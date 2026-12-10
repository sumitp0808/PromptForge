import { expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config/index.js';
import { AttemptBudget } from '../src/llm/attemptBudget.js';
import { FakeClock } from '../src/llm/clock.js';
import { LlmError } from '../src/llm/errors.js';
import { GeminiProvider } from '../src/llm/geminiProvider.js';
import { createLlmGateway } from '../src/llm/llmGateway.js';
import { MockProvider } from '../src/llm/mockProvider.js';
import { InMemoryQuotaStore } from '../src/llm/quotaStore.js';
import { InMemoryResponseCacheStore } from '../src/llm/responseCacheStore.js';
import { RunAccounting } from '../src/llm/runAccounting.js';

const config = {
  TARGET_MODEL: 'target', SWAP_MODEL: 'swap', META_MODELS: ['meta-fast', 'meta-backup'],
  TARGET_RPM: 60_000, META_RPM: 60_000, TARGET_DAILY_GUARD: 50, META_DAILY_GUARD: 50,
  LLM_PRICING_USD_JSON: {
    target: { inputPerMillion: 1, outputPerMillion: 2 },
    'meta-fast': { inputPerMillion: 3, outputPerMillion: 4 },
    'meta-backup': { inputPerMillion: 5, outputPerMillion: 6 },
  },
};

function stores(clock: FakeClock) {
  return { clock, quotaStore: new InMemoryQuotaStore(), cacheStore: new InMemoryResponseCacheStore(), random: () => 0 };
}

it('counts retries and both sides of a meta fallback, excludes cached tokens, and records failure usage when available', async () => {
  const clock = new FakeClock();
  const vendorUsage = { usage: { inputTokens: 7, outputTokens: 3 }, complete: true };
  const provider = new MockProvider(({ model }, index) => {
    clock.advance(1);
    if (index === 0) throw new LlmError('timeout', 'retry target', { vendorUsage });
    if (model === 'meta-fast') throw new LlmError('daily_quota_exhausted', 'fall back', { vendorUsage });
    if (index === 4) throw new LlmError('bad_request', 'failure has no usage');
    return 'one two';
  });
  const gateway = createLlmGateway(config, { provider, ...stores(clock) });
  const accounting = new RunAccounting();
  const targetAttemptBudget = new AttemptBudget(2);
  const opts = { accounting, targetAttemptBudget };
  const targetRequest = { prompt: 'test' };
  await gateway.generateTarget(targetRequest, opts);
  await gateway.generateTarget(targetRequest, opts);
  await expect(gateway.generateTarget({ prompt: 'uncached' }, opts)).rejects.toMatchObject({ kind: 'run_budget_exhausted' });
  await gateway.generateMeta({ prompt: 'meta' }, opts);

  expect(provider.calls.map(({ model }) => model)).toEqual(['target', 'target', 'meta-fast', 'meta-backup']);
  expect(accounting.summary()).toEqual({
    vendorAttempts: 4, cacheHits: 1, vendorTokens: { inputTokens: 16, outputTokens: 10 },
    attemptsWithoutCompleteUsage: 0, estimatedCostUsd: expect.closeTo(0.000068, 10),
  });

  // A subsequent failure on the available fallback has no reported usage.
  await expect(gateway.generateMeta({ prompt: 'different meta' }, opts)).rejects.toMatchObject({ kind: 'bad_request' });
  expect(accounting.summary()).toEqual({
    vendorAttempts: 5, cacheHits: 1, vendorTokens: { inputTokens: 16, outputTokens: 10 },
    attemptsWithoutCompleteUsage: 1, estimatedCostUsd: null,
  });

  const other = new RunAccounting();
  await gateway.generateTarget(targetRequest, { accounting: other });
  expect(other.summary()).toEqual({
    vendorAttempts: 0, cacheHits: 1, vendorTokens: { inputTokens: 0, outputTokens: 0 },
    attemptsWithoutCompleteUsage: 0, estimatedCostUsd: null,
  });
});

it('counts reported tokens on a Gemini failure, but leaves cost unknown for partial usage', async () => {
  const clock = new FakeClock();
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
    promptFeedback: { blockReason: 'SAFETY' },
    usageMetadata: { promptTokenCount: 11 },
  }));
  const provider = new GeminiProvider({ apiKey: 'fake-secret', fetch: fetcher });
  const gateway = createLlmGateway(config, { provider, ...stores(clock) });
  const accounting = new RunAccounting();
  await expect(gateway.generateTarget({ prompt: 'question' }, { accounting })).rejects.toMatchObject({ kind: 'safety_blocked' });
  expect(accounting.summary()).toEqual({
    vendorAttempts: 1, cacheHits: 0, vendorTokens: { inputTokens: 11, outputTokens: 0 },
    attemptsWithoutCompleteUsage: 1, estimatedCostUsd: null,
  });
});

it('reports tokens without pricing and accepts explicitly configured zero rates', async () => {
  const clock = new FakeClock();
  const provider = new MockProvider(() => {
    clock.advance(1);
    return 'a';
  });
  const zeroRates = { inputPerMillion: 0, outputPerMillion: 0 };
  const gateway = createLlmGateway({ ...config, LLM_PRICING_USD_JSON: { target: zeroRates } }, { provider, ...stores(clock) });
  const unpriced = new RunAccounting();
  await gateway.generateSwap({ prompt: 'test' }, { accounting: unpriced });
  expect(unpriced.summary()).toMatchObject({
    vendorTokens: { inputTokens: 1, outputTokens: 1 }, attemptsWithoutCompleteUsage: 0, estimatedCostUsd: null,
  });
  const priced = new RunAccounting();
  await gateway.generateTarget({ prompt: 'test' }, { accounting: priced });
  expect(priced.summary().estimatedCostUsd).toBe(0);
});

it('validates optional configured model pricing without a hard-coded price table', () => {
  expect(parseConfig({ MONGODB_URI: 'fake' }).LLM_PRICING_USD_JSON).toBeUndefined();
  expect(parseConfig({ MONGODB_URI: 'fake', LLM_PRICING_USD_JSON: JSON.stringify(config.LLM_PRICING_USD_JSON) })
    .LLM_PRICING_USD_JSON).toEqual(config.LLM_PRICING_USD_JSON);
  expect(() => parseConfig({ MONGODB_URI: 'fake', LLM_PRICING_USD_JSON: 'bad JSON' })).toThrow();
  expect(() => parseConfig({
    MONGODB_URI: 'fake', LLM_PRICING_USD_JSON: '{"target":{"inputPerMillion":1,"outputPerMillion":-1}}',
  })).toThrow();
});
