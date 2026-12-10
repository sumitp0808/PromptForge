import { expect, it, vi } from 'vitest';
import { FakeClock } from '../src/llm/clock.js';
import { LlmError } from '../src/llm/errors.js';
import type { LlmGateway } from '../src/llm/llmGateway.js';
import type { LlmResponse } from '../src/llm/types.js';
import { runOptimizationWorker } from '../src/runs/optimizationWorker.js';
import type { OptimizationWorkerDependencies } from '../src/runs/optimizationWorker.js';
import type { RunRecord } from '../src/runs/runStore.js';
import { createWorkerOptimizationExecutor } from '../src/runs/workerOptimizationExecutor.js';
import type { WorkerOptimizationDependencies } from '../src/runs/workerOptimizationExecutor.js';

const epoch = Date.parse('2026-07-15T12:00:00Z');
const runId = '507f1f77bcf86cd799439012';
const suiteId = '507f1f77bcf86cd799439011';
const token = 'worker-token';
const leaseMs = 30;
const renewalMs = 10;
const createdAt = new Date(epoch);
const activeRun: RunRecord = {
  id: runId, suiteId, status: 'optimization_running', baselinePrompt: 'Baseline', targetModel: 'target',
  maxTargetCalls: 10, createdAt, updatedAt: createdAt,
};
const reply = { model: 'target', text: 'yes', usage: { inputTokens: 1, outputTokens: 1 } };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const clock = new FakeClock();
  const waiters: Array<() => void> = [];
  const originalSleep = clock.sleep.bind(clock);
  vi.spyOn(clock, 'sleep').mockImplementation((ms, signal) => {
    const waiting = originalSleep(ms, signal);
    if (ms === renewalMs) waiters.shift()?.();
    return waiting;
  });
  const nextRenewalWait = () => new Promise<void>((resolve) => { waiters.push(resolve); });
  const started = deferred<AbortSignal>();
  const replyReady = deferred<LlmResponse>();
  const generateTarget = vi.fn<LlmGateway['generateTarget']>().mockResolvedValue(reply)
    .mockImplementationOnce(async (_request, opts) => {
      const signal = opts?.signal;
      if (!signal) throw new Error('Expected a lease cancellation signal');
      return new Promise<LlmResponse>((resolve, reject) => {
        const abort = () => reject(new LlmError('aborted', 'Lease lost'));
        signal.addEventListener('abort', abort, { once: true });
        started.resolve(signal);
        void replyReady.promise.then((response) => {
          signal.removeEventListener('abort', abort);
          resolve(response);
        });
      });
    });

  const runs = {
    claimWorkerOptimization: vi.fn<WorkerOptimizationDependencies['runs']['claimWorkerOptimization']>().mockResolvedValue(activeRun),
    renewWorkerOptimization: vi.fn<WorkerOptimizationDependencies['runs']['renewWorkerOptimization']>().mockResolvedValue(true),
    completeOptimization: vi.fn<WorkerOptimizationDependencies['runs']['completeOptimization']>()
      .mockImplementation(async (_id, optimizationSummary) => ({ ...activeRun, status: 'optimization_completed', optimizationSummary })),
    failOptimization: vi.fn<WorkerOptimizationDependencies['runs']['failOptimization']>()
      .mockImplementation(async (_id, failureCode) => ({ ...activeRun, status: 'failed', failureCode })),
  };
  const getSuiteById = vi.fn<WorkerOptimizationDependencies['getSuiteById']>().mockResolvedValue({
    id: suiteId, createdAt,
    cases: [
      { id: 'a', input: 'A', kind: 'classification', expected: 'yes' },
      { id: 'b', input: 'B', kind: 'classification', expected: 'yes' },
    ],
  });
  const execute = createWorkerOptimizationExecutor({
    runs, clock, wallNow: () => epoch + clock.now(), createToken: () => token, leaseMs, renewalMs, getSuiteById,
    gateway: { bindTargetModel: () => ({ generateTarget }), generateMeta: vi.fn() },
  });
  return { runs, clock, nextRenewalWait, started, replyReady, getSuiteById, execute, generateTarget };
}

it.each(['lost', 'failed', 'stuck'] as const)('aborts the executor when a renewal is %s and skips terminal writes', async (kind) => {
  const { runs, clock, started, execute, generateTarget } = setup();
  const renewing = deferred<void>();
  runs.renewWorkerOptimization.mockImplementationOnce(async () => {
    renewing.resolve(undefined);
    if (kind === 'failed') throw new Error('Driver unavailable');
    if (kind === 'stuck') return new Promise<boolean>(() => {});
    return false;
  });

  const rejected = expect(execute(runId, 'seed', 0)).rejects.toMatchObject({ kind: 'aborted' });
  const signal = await started.promise;
  expect(signal.aborted).toBe(false);
  clock.advance(renewalMs);
  await renewing.promise;
  if (kind === 'stuck') {
    clock.advance(leaseMs - renewalMs - 1);
    expect(signal.aborted).toBe(false);
    clock.advance(1);
  }

  await rejected;
  expect(signal.aborted).toBe(true);
  expect(runs.renewWorkerOptimization).toHaveBeenCalledExactlyOnceWith(runId, token, leaseMs);
  expect(runs.completeOptimization).not.toHaveBeenCalled();
  expect(runs.failOptimization).not.toHaveBeenCalled();
  expect(generateTarget).toHaveBeenCalledOnce();
});

it('renews throughout graceful shutdown and stops renewing after the job completes', async () => {
  const { runs, clock, started, nextRenewalWait, replyReady, execute, generateTarget } = setup();
  const shutdown = new AbortController();
  const findNextJob = vi.fn<OptimizationWorkerDependencies['findNextJob']>()
    .mockResolvedValueOnce({ runId, seed: 'saved-seed', maxRounds: 0 });
  const worker = runOptimizationWorker({ findNextJob, execute, clock, pollIntervalMs: 5 }, shutdown.signal);
  const executorSignal = await started.promise;
  shutdown.abort();

  for (let count = 1; count <= 4; count++) {
    const waiting = nextRenewalWait();
    clock.advance(renewalMs);
    await waiting;
    expect(runs.renewWorkerOptimization).toHaveBeenCalledTimes(count);
    expect(executorSignal.aborted).toBe(false);
    expect(runs.completeOptimization).not.toHaveBeenCalled();
  }
  expect(clock.now()).toBeGreaterThan(leaseMs);

  replyReady.resolve(reply);
  await worker;
  expect(findNextJob).toHaveBeenCalledOnce();
  expect(generateTarget).toHaveBeenCalledTimes(2);
  expect(runs.claimWorkerOptimization).toHaveBeenCalledExactlyOnceWith(runId, token, leaseMs);
  expect(runs.completeOptimization).toHaveBeenCalledExactlyOnceWith(runId, expect.objectContaining({ seed: 'saved-seed' }), token,
    expect.objectContaining({ vendorAttempts: 0 }));
  clock.advance(leaseMs);
  expect(runs.renewWorkerOptimization).toHaveBeenCalledTimes(4);
});

it('uses the current token for an ordinary terminal failure and stops the heartbeat', async () => {
  const { runs, clock, execute, generateTarget } = setup();
  const error = new LlmError('bad_request', 'Invalid saved request');
  generateTarget.mockReset().mockRejectedValueOnce(error);

  await expect(execute(runId, 'seed', 0)).rejects.toBe(error);
  expect(runs.failOptimization).toHaveBeenCalledExactlyOnceWith(
    runId, 'evaluation_failed', { phase: 'baseline_scoring', errorKind: 'bad_request' }, token, expect.objectContaining({ vendorAttempts: 0 }),
  );
  expect(runs.completeOptimization).not.toHaveBeenCalled();
  clock.advance(leaseMs);
  expect(runs.renewWorkerOptimization).not.toHaveBeenCalled();
});

it('does not start a heartbeat or evaluate when the worker loses the atomic claim', async () => {
  const { runs, clock, execute, getSuiteById, generateTarget } = setup();
  runs.claimWorkerOptimization.mockResolvedValueOnce(undefined);

  await expect(execute(runId, 'seed', 0)).resolves.toEqual({ status: 'not_claimed' });
  clock.advance(leaseMs);
  expect(runs.renewWorkerOptimization).not.toHaveBeenCalled();
  expect(getSuiteById).not.toHaveBeenCalled();
  expect(generateTarget).not.toHaveBeenCalled();
});

it('aborts the lease signal when a conditional completion no longer matches', async () => {
  const { runs, started, replyReady, execute } = setup();
  runs.completeOptimization.mockResolvedValueOnce(undefined);
  const rejected = expect(execute(runId, 'seed', 0)).rejects.toThrow(/could not persist optimization completion/i);
  const signal = await started.promise;

  replyReady.resolve(reply);
  await rejected;
  expect(signal.aborted).toBe(true);
  expect(runs.failOptimization).not.toHaveBeenCalled();
});
