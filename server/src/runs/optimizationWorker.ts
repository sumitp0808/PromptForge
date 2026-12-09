import type { Clock } from '../llm/clock.js';
import type { RunOptimizationJobOutcome } from './runOptimizationJob.js';

export type QueuedOptimizationJob = {
  runId: string;
  seed: string | number;
  maxRounds: number;
};

export type OptimizationWorkerDependencies = {
  findNextJob: () => Promise<QueuedOptimizationJob | undefined>;
  execute: (
    runId: string,
    seed: QueuedOptimizationJob['seed'],
    maxRounds: number,
  ) => Promise<Pick<RunOptimizationJobOutcome, 'status'>>;
  clock: Pick<Clock, 'sleep'>;
  pollIntervalMs: number;
};

export async function runOptimizationWorker(
  { findNextJob, execute, clock, pollIntervalMs }: OptimizationWorkerDependencies,
  shutdown: AbortSignal,
): Promise<void> {
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new RangeError('The worker poll interval must be finite and positive.');
  }

  while (!shutdown.aborted) {
    try {
      const job = await findNextJob();
      if (shutdown.aborted) return;

      if (job) {
        // Shutdown only interrupts polling. The executor owns the claim and finishes the job.
        const { status } = await execute(job.runId, job.seed, job.maxRounds);
        if (status === 'optimization_completed') continue;
      }
    } catch {
      // The next iteration asks the queue for eligible work again after the poll interval.
    }

    if (shutdown.aborted) return;
    try {
      await clock.sleep(pollIntervalMs, shutdown);
    } catch (error) {
      if (!shutdown.aborted) throw error;
    }
  }
}
