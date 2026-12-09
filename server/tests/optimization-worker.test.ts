import { expect, it, vi } from 'vitest';
import { FakeClock } from '../src/llm/clock.js';
import { runOptimizationWorker } from '../src/runs/optimizationWorker.js';
import type { OptimizationWorkerDependencies, QueuedOptimizationJob } from '../src/runs/optimizationWorker.js';

const firstJob: QueuedOptimizationJob = { runId: 'first-run', seed: 'first-seed', maxRounds: 1 };
const secondJob: QueuedOptimizationJob = { runId: 'second-run', seed: 42, maxRounds: 4 };
const completed = { status: 'optimization_completed' } as const;
const pollIntervalMs = 50;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const clock = new FakeClock();
  const originalSleep = clock.sleep.bind(clock);
  const sleep = vi.spyOn(clock, 'sleep');
  const findNextJob = vi.fn<OptimizationWorkerDependencies['findNextJob']>().mockResolvedValue(undefined);
  const execute = vi.fn<OptimizationWorkerDependencies['execute']>().mockResolvedValue(completed);
  const controller = new AbortController();

  function nextSleep() {
    return new Promise<void>((resolve) => {
      sleep.mockImplementationOnce((ms, signal) => {
        const waiting = originalSleep(ms, signal);
        resolve();
        return waiting;
      });
    });
  }

  const deps = { clock, findNextJob, execute, pollIntervalMs };
  return { clock, sleep, findNextJob, execute, controller, nextSleep, deps };
}

it('runs jobs sequentially and immediately looks for more work after completion', async () => {
  const { deps, findNextJob, execute, sleep, nextSleep, controller } = setup();
  const firstStarted = deferred<void>();
  const firstDone = deferred<typeof completed>();
  findNextJob.mockResolvedValueOnce(firstJob).mockResolvedValueOnce(secondJob);
  execute.mockImplementationOnce(() => {
    firstStarted.resolve(undefined);
    return firstDone.promise;
  });
  const idle = nextSleep();

  const loop = runOptimizationWorker(deps, controller.signal);
  await firstStarted.promise;
  expect(findNextJob).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledExactlyOnceWith(firstJob.runId, firstJob.seed, firstJob.maxRounds);
  expect(sleep).not.toHaveBeenCalled();

  firstDone.resolve(completed);
  await idle;
  expect(findNextJob).toHaveBeenCalledTimes(3);
  expect(execute.mock.calls).toEqual([
    [firstJob.runId, firstJob.seed, firstJob.maxRounds],
    [secondJob.runId, secondJob.seed, secondJob.maxRounds],
  ]);
  expect(sleep).toHaveBeenCalledExactlyOnceWith(pollIntervalMs, controller.signal);
  controller.abort();
  await loop;
});

it.each(['empty queue', 'lost claim', 'lookup failure', 'executor failure'] as const)(
  'waits one polling interval after %s and then processes a later job',
  async (scenario) => {
    const { deps, clock, sleep, findNextJob, execute, nextSleep, controller } = setup();
    const laterStarted = deferred<number>();

    if (scenario === 'lookup failure') {
      findNextJob.mockRejectedValueOnce(new Error('Queue unavailable'));
    } else if (scenario === 'empty queue') {
      findNextJob.mockResolvedValueOnce(undefined);
    } else {
      findNextJob.mockResolvedValueOnce(firstJob);
      if (scenario === 'lost claim') {
        execute.mockResolvedValueOnce({ status: 'not_claimed' });
      } else {
        execute.mockRejectedValueOnce(new Error('Job failed'));
      }
    }
    findNextJob.mockResolvedValueOnce(secondJob);
    const laterDone = deferred<typeof completed>();
    execute.mockImplementationOnce(() => {
      laterStarted.resolve(clock.now());
      return laterDone.promise;
    });

    const backoff = nextSleep();
    const loop = runOptimizationWorker(deps, controller.signal);
    await backoff;
    expect(sleep).toHaveBeenCalledExactlyOnceWith(pollIntervalMs, controller.signal);
    clock.advance(pollIntervalMs - 1);
    await Promise.resolve();
    expect(findNextJob).toHaveBeenCalledOnce();

    clock.advance(1);
    await expect(laterStarted.promise).resolves.toBe(pollIntervalMs);
    expect(execute.mock.calls).toEqual(scenario === 'lost claim' || scenario === 'executor failure'
      ? [[firstJob.runId, firstJob.seed, firstJob.maxRounds], [secondJob.runId, secondJob.seed, secondJob.maxRounds]]
      : [[secondJob.runId, secondJob.seed, secondJob.maxRounds]]);

    controller.abort();
    laterDone.resolve(completed);
    await loop;
    expect(findNextJob).toHaveBeenCalledTimes(2);
  },
);

it('wakes an idle worker on shutdown without advancing the clock or polling again', async () => {
  const { deps, clock, findNextJob, execute, nextSleep, controller } = setup();
  const idle = nextSleep();

  const loop = runOptimizationWorker(deps, controller.signal);
  await idle;
  controller.abort();
  await expect(loop).resolves.toBeUndefined();

  expect(clock.now()).toBe(0);
  expect(findNextJob).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
});

it('waits for the in-flight job on shutdown without polling or taking another job', async () => {
  const { deps, findNextJob, execute, sleep, controller } = setup();
  const started = deferred<void>();
  const jobDone = deferred<typeof completed>();
  findNextJob.mockResolvedValueOnce(firstJob).mockResolvedValueOnce(secondJob);
  execute.mockImplementationOnce(() => {
    started.resolve(undefined);
    return jobDone.promise;
  });
  const exited = vi.fn();

  const loop = runOptimizationWorker(deps, controller.signal).then(exited);
  await started.promise;
  controller.abort();
  await Promise.resolve();
  expect(exited).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledExactlyOnceWith(firstJob.runId, firstJob.seed, firstJob.maxRounds);

  jobDone.resolve(completed);
  await loop;
  expect(exited).toHaveBeenCalledOnce();
  expect(findNextJob).toHaveBeenCalledOnce();
  expect(sleep).not.toHaveBeenCalled();
});

it('does not start a job returned by a lookup that finishes after shutdown', async () => {
  const { deps, findNextJob, execute, sleep, controller } = setup();
  const pendingLookup = deferred<QueuedOptimizationJob>();
  findNextJob.mockReturnValueOnce(pendingLookup.promise);

  const loop = runOptimizationWorker(deps, controller.signal);
  expect(findNextJob).toHaveBeenCalledOnce();
  controller.abort();
  pendingLookup.resolve(firstJob);
  await loop;

  expect(execute).not.toHaveBeenCalled();
  expect(sleep).not.toHaveBeenCalled();
});

it.each([0, -1, Infinity])('rejects a polling interval of %s before consulting the queue', async (interval) => {
  const { deps, findNextJob, controller } = setup();

  await expect(runOptimizationWorker({ ...deps, pollIntervalMs: interval }, controller.signal)).rejects.toThrow(RangeError);
  expect(findNextJob).not.toHaveBeenCalled();
});
