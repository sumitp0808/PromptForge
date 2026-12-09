import { expect, it, vi } from 'vitest';
import { FakeClock } from '../src/llm/clock.js';
import { runOptimizationWorker } from '../src/runs/optimizationWorker.js';
import type { OptimizationWorkerDependencies } from '../src/runs/optimizationWorker.js';
import { runServerLifecycle } from '../src/serverLifecycle.js';
import type { ServerLifecycleDependencies } from '../src/serverLifecycle.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function setup() {
  const controller = new AbortController();
  const close = vi.fn<Awaited<ReturnType<ServerLifecycleDependencies['listen']>>['close']>().mockResolvedValue(undefined);
  const startWorker = vi.fn<ReturnType<ServerLifecycleDependencies['prepareWorker']>>();
  const deps = {
    connect: vi.fn<ServerLifecycleDependencies['connect']>().mockResolvedValue(undefined),
    disconnect: vi.fn<ServerLifecycleDependencies['disconnect']>().mockResolvedValue(undefined),
    listen: vi.fn<ServerLifecycleDependencies['listen']>().mockResolvedValue({ close }),
    prepareWorker: vi.fn<ServerLifecycleDependencies['prepareWorker']>().mockReturnValue(startWorker),
    logFailure: vi.fn<ServerLifecycleDependencies['logFailure']>(),
  };
  return { controller, close, startWorker, deps };
}

it('starts HTTP with the worker disabled and never prepares a gateway or starts polling', async () => {
  const { deps, controller, startWorker, close } = setup();
  const listening = deferred<void>();
  deps.listen.mockImplementationOnce(async () => {
    listening.resolve(undefined);
    return { close };
  });

  const lifecycle = runServerLifecycle(false, deps, controller.signal);
  await listening.promise;
  expect(deps.connect).toHaveBeenCalledOnce();
  expect(deps.prepareWorker).not.toHaveBeenCalled();
  expect(startWorker).not.toHaveBeenCalled();

  controller.abort();
  await expect(lifecycle).resolves.toBe(0);
  expect(close).toHaveBeenCalledOnce();
  expect(deps.disconnect).toHaveBeenCalledOnce();
});

it('prepares the gateway once before startup and starts one worker after both readiness checks', async () => {
  const { deps, controller, startWorker, close } = setup();
  const connected = deferred<void>();
  const listenCalled = deferred<void>();
  const ready = deferred<{ close: () => Promise<void> }>();
  const started = deferred<AbortSignal>();
  const workerDone = deferred<void>();
  deps.connect.mockReturnValueOnce(connected.promise);
  deps.listen.mockImplementationOnce(() => {
    listenCalled.resolve(undefined);
    return ready.promise;
  });
  startWorker.mockImplementationOnce((signal) => {
    started.resolve(signal);
    return workerDone.promise;
  });

  const lifecycle = runServerLifecycle(true, deps, controller.signal);
  expect(deps.prepareWorker).toHaveBeenCalledOnce();
  expect(deps.prepareWorker.mock.invocationCallOrder[0]).toBeLessThan(deps.connect.mock.invocationCallOrder[0]);
  expect(deps.listen).not.toHaveBeenCalled();
  expect(startWorker).not.toHaveBeenCalled();

  connected.resolve(undefined);
  await listenCalled.promise;
  expect(startWorker).not.toHaveBeenCalled();

  ready.resolve({ close });
  const signal = await started.promise;
  expect(startWorker).toHaveBeenCalledOnce();
  expect(signal.aborted).toBe(false);
  controller.abort();
  expect(signal.aborted).toBe(true);
  workerDone.resolve(undefined);
  await expect(lifecycle).resolves.toBe(0);
  expect(deps.prepareWorker).toHaveBeenCalledOnce();
});

it('fails gateway preparation before opening HTTP or MongoDB and logs only a safe code', async () => {
  const { deps, controller, startWorker } = setup();
  deps.prepareWorker.mockImplementationOnce(() => { throw new Error('Secret gateway detail'); });

  await expect(runServerLifecycle(true, deps, controller.signal)).resolves.toBe(1);
  expect(deps.logFailure).toHaveBeenCalledExactlyOnceWith('gateway_configuration_invalid');
  expect(deps.connect).not.toHaveBeenCalled();
  expect(deps.listen).not.toHaveBeenCalled();
  expect(startWorker).not.toHaveBeenCalled();
});

it('does not start a worker if shutdown was requested while HTTP was starting', async () => {
  const { deps, controller, startWorker, close } = setup();
  const listenCalled = deferred<void>();
  const ready = deferred<{ close: () => Promise<void> }>();
  deps.listen.mockImplementationOnce(() => {
    listenCalled.resolve(undefined);
    return ready.promise;
  });

  const lifecycle = runServerLifecycle(true, deps, controller.signal);
  await listenCalled.promise;
  controller.abort();
  ready.resolve({ close });

  await expect(lifecycle).resolves.toBe(0);
  expect(startWorker).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
  expect(deps.disconnect).toHaveBeenCalledOnce();
});

it.each(['HTTP', 'worker'] as const)('stops immediately and waits for both drains when %s finishes first', async (first) => {
  const { deps, controller, startWorker, close } = setup();
  const jobStarted = deferred<void>();
  const activeJob = deferred<{ status: 'optimization_completed' }>();
  const httpClosed = deferred<void>();
  const workerDrained = deferred<void>();
  const serverDrained = deferred<void>();
  const findNextJob = vi.fn<OptimizationWorkerDependencies['findNextJob']>()
    .mockResolvedValue({ runId: 'queued-run', seed: 41, maxRounds: 2 });
  const execute = vi.fn<OptimizationWorkerDependencies['execute']>().mockImplementationOnce(() => {
    jobStarted.resolve(undefined);
    return activeJob.promise;
  });
  const clock = new FakeClock();
  let httpDone = false;
  let workerDone = false;

  close.mockImplementation(async () => {
    await httpClosed.promise;
    httpDone = true;
    serverDrained.resolve(undefined);
  });
  startWorker.mockImplementation(async (signal) => {
    await runOptimizationWorker({ findNextJob, execute, clock, pollIntervalMs: 1000 }, signal);
    workerDone = true;
    workerDrained.resolve(undefined);
  });
  deps.disconnect.mockImplementation(async () => {
    expect(httpDone).toBe(true);
    expect(workerDone).toBe(true);
  });

  const lifecycle = runServerLifecycle(true, deps, controller.signal);
  await jobStarted.promise;
  controller.abort();
  controller.abort();
  expect(close).toHaveBeenCalledOnce();
  expect(startWorker.mock.calls[0][0].aborted).toBe(true);
  expect(deps.disconnect).not.toHaveBeenCalled();

  if (first === 'HTTP') {
    httpClosed.resolve(undefined);
    await serverDrained.promise;
    expect(deps.disconnect).not.toHaveBeenCalled();
    activeJob.resolve({ status: 'optimization_completed' });
  } else {
    activeJob.resolve({ status: 'optimization_completed' });
    await workerDrained.promise;
    expect(deps.disconnect).not.toHaveBeenCalled();
    httpClosed.resolve(undefined);
  }

  await expect(lifecycle).resolves.toBe(0);
  expect(close).toHaveBeenCalledOnce();
  expect(deps.disconnect).toHaveBeenCalledOnce();
  expect(findNextJob).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledExactlyOnceWith('queued-run', 41, 2);
});

it.each([false, true])('shuts down with a safe code on worker rejection (signal already received: %s)', async (stopping) => {
  const { deps, controller, startWorker, close } = setup();
  const started = deferred<AbortSignal>();
  const worker = deferred<void>();
  const closing = deferred<void>();
  const httpClosed = deferred<void>();
  startWorker.mockImplementationOnce((signal) => {
    started.resolve(signal);
    return worker.promise;
  });
  close.mockImplementationOnce(() => {
    closing.resolve(undefined);
    return httpClosed.promise;
  });

  const lifecycle = runServerLifecycle(true, deps, controller.signal);
  const workerSignal = await started.promise;
  if (stopping) controller.abort();
  worker.reject(new Error('Raw failure with a connection string'));
  await closing.promise;
  expect(workerSignal.aborted).toBe(true);
  expect(deps.disconnect).not.toHaveBeenCalled();
  httpClosed.resolve(undefined);
  controller.abort();

  await expect(lifecycle).resolves.toBe(1);
  expect(deps.logFailure).toHaveBeenCalledExactlyOnceWith('optimization_worker_failed');
  expect(close).toHaveBeenCalledOnce();
  expect(deps.disconnect).toHaveBeenCalledOnce();
});
