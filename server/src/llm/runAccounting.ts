import type { LlmUsage } from './types.js';
import type { LlmErrorKind } from './errors.js';

export type ModelPrice = { inputPerMillion: number; outputPerMillion: number };
export type VendorUsage = { usage: LlmUsage; complete: boolean };

export type RunAccountingSummary = {
  vendorAttempts: number;
  cacheHits: number;
  vendorTokens: LlmUsage;
  attemptsWithoutCompleteUsage: number;
  estimatedCostUsd: number | null;
};

export class RunAccounting {
  private vendorAttempts = 0;
  private lastProviderErrorKind?: LlmErrorKind;
  private cacheHits = 0;
  private readonly vendorTokens = { inputTokens: 0, outputTokens: 0 };
  private incomplete = 0;
  private unpriced = 0;
  private cost = 0;

  recordCacheHit(): void {
    this.cacheHits++;
  }

  beginAttempt(price?: ModelPrice): (report?: VendorUsage, errorKind?: LlmErrorKind) => void {
    this.vendorAttempts++;
    this.incomplete++;
    if (!price) this.unpriced++;

    return (report, errorKind) => {
      if (errorKind) this.lastProviderErrorKind = errorKind;
      if (!report) return;
      const { inputTokens, outputTokens } = report.usage;
      this.vendorTokens.inputTokens += inputTokens;
      this.vendorTokens.outputTokens += outputTokens;
      if (!report.complete) return;
      this.incomplete--;
      if (price) this.cost += inputTokens / 1_000_000 * price.inputPerMillion
        + outputTokens / 1_000_000 * price.outputPerMillion;
    };
  }

  failureDiagnostics() {
    return { vendorAttempts: this.vendorAttempts, lastProviderErrorKind: this.lastProviderErrorKind };
  }

  summary(): RunAccountingSummary {
    return {
      vendorAttempts: this.vendorAttempts,
      cacheHits: this.cacheHits,
      vendorTokens: { ...this.vendorTokens },
      attemptsWithoutCompleteUsage: this.incomplete,
      estimatedCostUsd: this.vendorAttempts > 0 && !this.incomplete && !this.unpriced && Number.isFinite(this.cost)
        ? this.cost : null,
    };
  }
}
