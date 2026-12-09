import { realClock, throwIfAborted } from './clock.js';
import type { Clock } from './clock.js';
import { isLlmError } from './errors.js';
import { RateLimiter } from './rateLimiter.js';
import type { CallOptions, LlmProvider, LlmRequest, LlmResponse } from './types.js';

export type ResilientProviderOptions = {
  rpmByModel: Readonly<Record<string, number>>;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  clock?: Clock;
  random?: () => number;
};

export class ResilientProvider implements LlmProvider {
  private readonly limiter: RateLimiter;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly clock: Clock;
  private readonly random: () => number;

  constructor(private readonly inner: LlmProvider, {
    rpmByModel,
    maxRetries = 3,
    baseDelayMs = 1000,
    maxDelayMs = 30_000,
    clock = realClock,
    random = Math.random,
  }: ResilientProviderOptions) {
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
      throw new RangeError('maxRetries must be a non-negative safe integer');
    }
    if (![baseDelayMs, maxDelayMs].every((ms) => Number.isFinite(ms) && ms >= 0)) {
      throw new RangeError('Backoff delays must be finite and non-negative');
    }

    this.limiter = new RateLimiter(rpmByModel, clock);
    this.maxRetries = maxRetries;
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.clock = clock;
    this.random = random;
  }

  get name(): string {
    return this.inner.name;
  }

  async generate(req: LlmRequest, opts?: CallOptions): Promise<LlmResponse> {
    const signal = opts?.signal;

    for (let attempt = 0; ; attempt++) {
      await this.limiter.acquire(req.model, signal);
      throwIfAborted(signal);

      try {
        return await this.inner.generate(req, opts);
      } catch (error) {
        if (!isLlmError(error) || !error.retryable || attempt >= this.maxRetries) throw error;

        const delay = error.retryAfterMs ?? this.random()
          * Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** attempt);
        await this.clock.sleep(delay, signal);
      }
    }
  }
}
