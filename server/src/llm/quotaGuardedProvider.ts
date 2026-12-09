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
    const { allowed, used, limit, day } = await this.ledger.reserve(req.model);

    if (!allowed) {
      throw new LlmError('daily_quota_exhausted', `Daily quota exhausted for "${req.model}" (${used}/${limit} used)`);
    }
    throwIfAborted(signal);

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
