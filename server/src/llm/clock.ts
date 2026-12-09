import { setTimeout as delay } from 'node:timers/promises';
import { LlmError } from './errors.js';

export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

function abortedError(): LlmError {
  return new LlmError('aborted', 'The caller cancelled the request');
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortedError();
}

const MAX_TIMER_MS = 2_147_483_647;

export const realClock: Clock = {
  now: () => performance.now(),
  async sleep(ms, signal) {
    throwIfAborted(signal);
    const deadline = realClock.now() + ms;

    try {
      // Node timers accept whole milliseconds and have a maximum delay.
      for (let remaining = ms; remaining > 0; remaining = deadline - realClock.now()) {
        await delay(Math.min(Math.ceil(remaining), MAX_TIMER_MS), undefined, { signal });
      }
    } catch (error) {
      throwIfAborted(signal);
      throw error;
    }

    throwIfAborted(signal);
  },
};

type PendingSleep = { dueAt: number; resolve: () => void };

export class FakeClock implements Clock {
  private time = 0;
  private readonly pending = new Set<PendingSleep>();

  now(): number {
    return this.time;
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (!(ms > 0)) return;

    return new Promise<void>((resolve, reject) => {
      const entry: PendingSleep = {
        dueAt: this.time + ms,
        resolve: () => {
          cleanup();
          resolve();
        },
      };
      const onAbort = () => {
        cleanup();
        reject(abortedError());
      };
      const cleanup = () => {
        this.pending.delete(entry);
        signal?.removeEventListener('abort', onAbort);
      };

      this.pending.add(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError('Advance must be finite and non-negative');
    this.time += ms;

    const due = [...this.pending]
      .filter((entry) => entry.dueAt <= this.time)
      .sort((a, b) => a.dueAt - b.dueAt);
    for (const entry of due) entry.resolve();
  }
}
