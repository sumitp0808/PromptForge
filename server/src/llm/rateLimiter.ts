import { realClock, throwIfAborted } from './clock.js';
import type { Clock } from './clock.js';
import { LlmError } from './errors.js';

export class RateLimiter {
  private readonly rpmByModel: Map<string, number>;
  private readonly nextSlots = new Map<string, number>();

  constructor(rpmByModel: Readonly<Record<string, number>>, private readonly clock: Clock = realClock) {
    this.rpmByModel = new Map(Object.entries(rpmByModel));
  }

  async acquire(model: string, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    const interval = 60_000 / (this.rpmByModel.get(model) ?? 0);
    if (!Number.isFinite(interval) || interval <= 0) {
      throw new LlmError('bad_request', `No valid RPM configured for model "${model}"`);
    }

    const now = this.clock.now();
    const slot = Math.max(now, this.nextSlots.get(model) ?? now);
    this.nextSlots.set(model, slot + interval);

    await this.clock.sleep(slot - now, signal);
    throwIfAborted(signal);
  }
}
