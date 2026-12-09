export type QuotaDecision = { allowed: boolean; used: number };

export interface QuotaStore {
  tryReserve(model: string, day: string, limit: number): Promise<QuotaDecision>;
  used(model: string, day: string): Promise<number>;
  markExhausted(model: string, day: string, limit: number): Promise<void>;
}

export function quotaId(model: string, day: string): string {
  return `${model}:${day}`;
}

export class InMemoryQuotaStore implements QuotaStore {
  private readonly counts = new Map<string, number>();

  async tryReserve(model: string, day: string, limit: number): Promise<QuotaDecision> {
    if (limit <= 0) return { allowed: false, used: 0 };

    const id = quotaId(model, day);
    const used = this.counts.get(id) ?? 0;
    if (used >= limit) return { allowed: false, used };

    this.counts.set(id, used + 1);
    return { allowed: true, used: used + 1 };
  }

  async used(model: string, day: string): Promise<number> {
    return this.counts.get(quotaId(model, day)) ?? 0;
  }

  async markExhausted(model: string, day: string, limit: number): Promise<void> {
    const id = quotaId(model, day);
    this.counts.set(id, Math.max(this.counts.get(id) ?? 0, limit));
  }
}
