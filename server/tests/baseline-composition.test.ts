import { expect, it, vi } from 'vitest';
import type { EvalSuiteSnapshot } from '../src/eval/evalSuiteStore.js';
import { AttemptBudget } from '../src/llm/attemptBudget.js';
import { FakeClock } from '../src/llm/clock.js';
import { createLlmGateway } from '../src/llm/llmGateway.js';
import { MockProvider } from '../src/llm/mockProvider.js';
import { pacificDay } from '../src/llm/pacificDay.js';
import { InMemoryQuotaStore } from '../src/llm/quotaStore.js';
import { InMemoryResponseCacheStore } from '../src/llm/responseCacheStore.js';
import { createBaselineExecutor } from '../src/runs/runBaseline.js';
import type { BaselineSummary, RunFailureCode, RunRecord } from '../src/runs/runStore.js';

const firstId = '507f1f77bcf86cd799439012';
const secondId = '507f1f77bcf86cd799439013';
const createdAt = new Date('2026-07-15T12:00:00Z');
const wallNow = () => createdAt.getTime();
const suite: EvalSuiteSnapshot = {
  id: '507f1f77bcf86cd799439011', createdAt,
  cases: [{ id: 'a', kind: 'classification', input: 'Classify case A', expected: 'correct' }],
};

function queued(id: string, targetModel: string): RunRecord {
  return {
    id, suiteId: suite.id, targetModel, maxTargetCalls: 1, baselinePrompt: 'Baseline for ' + id,
    status: 'queued', createdAt, updatedAt: createdAt,
  };
}

function setup(...records: RunRecord[]) {
  const runs = new Map(records.map((run) => [run.id, run]));
  function transition(id: string, from: RunRecord['status'], update: Partial<RunRecord>) {
    const run = runs.get(id);
    if (!run || run.status !== from) return undefined;
    const changed = { ...run, ...update };
    runs.set(id, changed);
    return changed;
  }

  const stores = {
    claimBaseline: vi.fn(async (id: string) => transition(id, 'queued', { status: 'baseline_running' })),
    completeBaseline: vi.fn(async (id: string, baselineSummary: BaselineSummary) =>
      transition(id, 'baseline_running', { status: 'baseline_completed', baselineSummary })),
    failBaseline: vi.fn(async (id: string, failureCode: RunFailureCode) =>
      transition(id, 'baseline_running', { status: 'failed', failureCode })),
  };
  const getById = vi.fn(async (id: string) => id === suite.id ? suite : undefined);
  const clock = new FakeClock();
  const quotaStore = new InMemoryQuotaStore();
  const attemptTimes: number[] = [];
  const provider = new MockProvider(() => {
    attemptTimes.push(clock.now());
    return 'correct';
  });
  const gateway = createLlmGateway({
    TARGET_MODEL: 'current-target', SWAP_MODEL: 'current-swap', META_MODELS: ['meta'],
    TARGET_RPM: 12, META_RPM: 12, TARGET_DAILY_GUARD: 10, META_DAILY_GUARD: 10,
  }, { provider, quotaStore, cacheStore: new InMemoryResponseCacheStore({ wallNow }), clock, wallNow, random: () => 0 });

  const execute = createBaselineExecutor(gateway, stores, { getById });
  return { execute, runs, stores, getById, clock, provider, gateway, quotaStore, attemptTimes };
}

it('uses the saved swap model as a target attempt with the run budget and caller signal', async () => {
  const run = queued(firstId, 'current-swap');
  const { execute, provider, quotaStore } = setup(run);
  const generate = vi.spyOn(provider, 'generate');
  const signal = new AbortController().signal;

  await expect(execute(run.id, { signal })).resolves.toMatchObject({
    status: 'baseline_completed', run: { id: run.id, baselineSummary: { score: 1, caseCount: 1 } },
  });
  expect(provider.calls).toEqual([{ model: 'current-swap', system: run.baselinePrompt, prompt: suite.cases[0].input }]);
  const opts = generate.mock.calls[0][1];
  expect(opts?.signal).toBe(signal);
  expect(opts?.targetAttemptBudget).toBeInstanceOf(AttemptBudget);
  expect(() => opts?.targetAttemptBudget?.reserve()).toThrow(expect.objectContaining({ kind: 'run_budget_exhausted' }));
  expect(await quotaStore.used('current-swap', pacificDay(wallNow()))).toBe(1);
  expect(await quotaStore.used('current-target', pacificDay(wallNow()))).toBe(0);
});

it('shares pacing across two baseline executions while keeping their budgets separate', async () => {
  const { execute, clock, provider, attemptTimes } = setup(
    queued(firstId, 'current-target'),
    queued(secondId, 'current-target'),
  );
  const sleep = clock.sleep.bind(clock);
  const generate = vi.spyOn(provider, 'generate');
  const waiting = new Promise<number>((resolve) => {
    vi.spyOn(clock, 'sleep').mockImplementation((ms, signal) => {
      const sleeping = sleep(ms, signal);
      if (ms > 0) resolve(ms);
      return sleeping;
    });
  });

  const first = execute(firstId);
  const second = execute(secondId);
  await expect(first).resolves.toMatchObject({ status: 'baseline_completed', run: { id: firstId } });

  await expect(waiting).resolves.toBe(5000);
  clock.advance(4999);
  expect(provider.callCount).toBe(1);
  clock.advance(1);
  await expect(second).resolves.toMatchObject({ status: 'baseline_completed', run: { id: secondId } });
  expect(attemptTimes).toEqual([0, 5000]);
  const budgets = generate.mock.calls.map(([, opts]) => opts?.targetAttemptBudget);
  expect(budgets[0]).toBeInstanceOf(AttemptBudget);
  expect(budgets[1]).toBeInstanceOf(AttemptBudget);
  expect(budgets[0]).not.toBe(budgets[1]);
  for (const budget of budgets) {
    expect(() => budget?.reserve()).toThrow(expect.objectContaining({ kind: 'run_budget_exhausted' }));
  }
});

it.each(['retired-model', 'meta'])('fails an unsupported saved model %s before daily quota or vendor calls', async (model) => {
  const { execute, provider, runs, quotaStore } = setup(queued(firstId, model));
  const reserve = vi.spyOn(quotaStore, 'tryReserve');

  await expect(execute(firstId)).rejects.toMatchObject({ name: 'LlmError', kind: 'bad_request' });
  expect(runs.get(firstId)).toMatchObject({ status: 'failed', failureCode: 'evaluation_failed' });
  expect(reserve).not.toHaveBeenCalled();
  expect(provider.callCount).toBe(0);
});

it('does not load the suite or bind a target for an unclaimed run', async () => {
  const { execute, provider, gateway, getById, stores } = setup({
    ...queued(firstId, 'current-target'), status: 'baseline_running',
  });
  const bind = vi.spyOn(gateway, 'bindTargetModel');

  await expect(execute(firstId)).resolves.toEqual({ status: 'not_claimed' });
  expect(stores.claimBaseline).toHaveBeenCalledExactlyOnceWith(firstId);
  expect(getById).not.toHaveBeenCalled();
  expect(bind).not.toHaveBeenCalled();
  expect(stores.completeBaseline).not.toHaveBeenCalled();
  expect(stores.failBaseline).not.toHaveBeenCalled();
  expect(provider.callCount).toBe(0);
});
