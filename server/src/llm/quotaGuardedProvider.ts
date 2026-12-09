import { throwIfAborted } from './clock.js';
import { isLlmError, LlmError } from './errors.js';
import type { QuotaLedger } from './quotaLedger.js';
import type { CallOptions, LlmProvider, LlmRequest, LlmResponse } from './types.js';

export class QuotaGuardedProvider implements LlmProvider {
  constructor(private readonly inner: LlmProvider, private readonly ledger: QuotaLedger) {}

  get name(): string {
    return this.inner.name;
  }

  async generate(req: LlmRequest, opts?: CallOptions): Promise<LlmResponse> {
    const signal = opts?.signal;
    throwIfAborted(signal);
    const release = opts?.targetAttemptBudget?.reserve();
    let day: string;
    try {
      const reservation = await this.ledger.reserve(req.model);
      if (!reservation.allowed) {
        const { used, limit } = reservation;
        throw new LlmError('daily_quota_exhausted', `Daily quota exhausted for "${req.model}" (${used}/${limit} used)`);
      }
      throwIfAborted(signal);
      day = reservation.day;
    } catch (error) {
      release?.();
      throw error;
    }

    try {
      return await this.inner.generate(req, opts);
    } catch (error) {
      if (isLlmError(error) && error.kind === 'daily_quota_exhausted') {
        try {
          // A late response belongs to the day of its reservation.
          await this.ledger.markExhausted(req.model, day);
        } catch {
          // Preserve the vendor error if persisting the exhaustion fails.
        }
      }
      throw error;
    }
  }
}
