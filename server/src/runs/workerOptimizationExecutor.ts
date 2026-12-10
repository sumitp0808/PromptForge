import { randomUUID } from 'node:crypto';
import { throwIfAborted } from '../llm/clock.js';
import type { Clock } from '../llm/clock.js';
import { runOptimizationJob } from './runOptimizationJob.js';
import type { RunOptimizationJobDependencies } from './runOptimizationJob.js';
import type { RunStore } from './runStore.js';

export type WorkerOptimizationDependencies = Pick<RunOptimizationJobDependencies, 'gateway' | 'getSuiteById'> & {
  runs: Pick<RunStore, 'claimWorkerOptimization' | 'renewWorkerOptimization' | 'completeOptimization' | 'failOptimization'>;
  clock: Pick<Clock, 'sleep'>;
  wallNow?: () => number;
  createToken?: () => string;
  leaseMs?: number;
  renewalMs?: number;
};

export function createWorkerOptimizationExecutor({
  runs, gateway, getSuiteById, clock, wallNow = Date.now, createToken = randomUUID,
  leaseMs = 30_000, renewalMs = 10_000,
}: WorkerOptimizationDependencies) {
  if (!Number.isSafeInteger(leaseMs) || !Number.isSafeInteger(renewalMs) || renewalMs <= 0 || renewalMs >= leaseMs) {
    throw new RangeError('Worker lease and renewal intervals must be positive integers, with renewal shorter than the lease.');
  }

  return async (runId: string, seed: string | number, maxRounds: number) => {
    const token = createToken();
    const ownership = new AbortController();
    const heartbeat = new AbortController();
    let monitor: Promise<void> | undefined;

    async function maintainLease(deadline: number): Promise<void> {
      try {
        while (!heartbeat.signal.aborted) {
          const wait = Math.min(renewalMs, deadline - wallNow());
          if (wait > 0) await clock.sleep(wait, heartbeat.signal);
          if (heartbeat.signal.aborted) return;

          const now = wallNow();
          if (now >= deadline) {
            ownership.abort();
            return;
          }

          const timer = new AbortController();
          let renewed: boolean;
          try {
            // A stuck write cannot keep the executor running past the last confirmed lease.
            const timeoutSignal = AbortSignal.any([heartbeat.signal, timer.signal]);
            const expired = clock.sleep(deadline - now, timeoutSignal).then(() => false);
            renewed = await Promise.race([
              expired,
              Promise.resolve().then(() =>
                !heartbeat.signal.aborted && runs.renewWorkerOptimization(runId, token, leaseMs)),
            ]);
          } finally {
            timer.abort();
          }

          if (heartbeat.signal.aborted) return;
          if (!renewed || wallNow() >= deadline) {
            ownership.abort();
            return;
          }
          // Measuring from request start is conservative if MongoDB responds slowly.
          deadline = now + leaseMs;
        }
      } catch {
        if (!heartbeat.signal.aborted) ownership.abort();
      }
    }

    async function writeTerminal(write: () => ReturnType<RunStore['completeOptimization']>) {
      throwIfAborted(ownership.signal);
      const updated = await write();
      if (!updated) ownership.abort();
      return updated;
    }

    try {
      return await runOptimizationJob(runId, {
        gateway,
        getSuiteById,
        claimOptimization: async (id) => {
          const deadline = wallNow() + leaseMs;
          const run = await runs.claimWorkerOptimization(id, token, leaseMs);
          if (run) monitor = maintainLease(deadline);
          return run;
        },
        completeOptimization: (id, summary, _token, accounting) =>
          writeTerminal(() => runs.completeOptimization(id, summary, token, accounting)),
        failOptimization: (id, code, failure, _token, accounting) =>
          writeTerminal(() => runs.failOptimization(id, code, failure, token, accounting)),
      }, seed, maxRounds, { signal: ownership.signal });
    } finally {
      heartbeat.abort();
      await monitor;
    }
  };
}
