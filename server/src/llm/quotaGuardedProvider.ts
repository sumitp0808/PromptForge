import { throwIfAborted } from './clock.js';
import { isLlmError, LlmError, LlmErrorKind } from './errors.js';
import type { QuotaLedger } from './quotaLedger.js';
import type { ModelPrice } from './runAccounting.js';
import type { CallOptions, LlmProvider, LlmRequest, LlmResponse } from './types.js';

export class QuotaGuardedProvider implements LlmProvider {
  constructor(
    private readonly inner: LlmProvider,
    private readonly ledger: QuotaLedger,
    private readonly prices: ReadonlyMap<string, ModelPrice> = new Map(),
  ) {}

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

    const finish = opts?.accounting?.beginAttempt(this.prices.get(req.model));
    try {
      const response = await this.inner.generate(req, opts);
      finish?.({ usage: response.usage, complete: !response.usageIncomplete });
      return response;
    } catch (error) {
      const vendorError = isLlmError(error) ? error : undefined;
      finish?.(vendorError?.vendorUsage,
        vendorError && LlmErrorKind.includes(vendorError.kind) ? vendorError.kind : 'unknown');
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
