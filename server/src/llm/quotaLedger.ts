import type { Config } from '../config/index.js';
import { LlmError } from './errors.js';
import { pacificDay } from './pacificDay.js';
import type { QuotaDecision, QuotaStore } from './quotaStore.js';

type Reservation = QuotaDecision & { day: string; limit: number };
type DailyLimitConfig = Pick<Config,
  'TARGET_MODEL' | 'SWAP_MODEL' | 'META_MODELS' | 'TARGET_DAILY_GUARD' | 'META_DAILY_GUARD'>;

export function dailyLimitsFromConfig(config: DailyLimitConfig): Record<string, number> {
  const limits = new Map([
    [config.TARGET_MODEL, config.TARGET_DAILY_GUARD],
    [config.SWAP_MODEL, config.TARGET_DAILY_GUARD],
  ]);
  for (const model of config.META_MODELS) {
    limits.set(model, Math.min(limits.get(model) ?? config.META_DAILY_GUARD, config.META_DAILY_GUARD));
  }
  return Object.fromEntries(limits);
}

export class QuotaLedger {
  private readonly limits: Map<string, number>;

  constructor(private readonly store: QuotaStore, limits: Readonly<Record<string, number>>,
    private readonly wallNow: () => number = Date.now) {
    this.limits = new Map(Object.entries(limits));
  }

  async reserve(model: string): Promise<Reservation> {
    const limit = this.limitFor(model);
    const day = pacificDay(this.wallNow());
    const decision = await this.withStore(() => this.store.tryReserve(model, day, limit));
    return { ...decision, day, limit };
  }

  async remaining(model: string): Promise<number> {
    const limit = this.limitFor(model);
    if (limit <= 0) return 0;

    const day = pacificDay(this.wallNow());
    const used = await this.withStore(() => this.store.used(model, day));
    return Math.max(0, limit - used);
  }

  async markExhausted(model: string, day = pacificDay(this.wallNow())): Promise<void> {
    const limit = this.limitFor(model);
    await this.withStore(() => this.store.markExhausted(model, day, limit));
  }

  private limitFor(model: string): number {
    const limit = this.limits.get(model);
    if (limit === undefined) throw new LlmError('bad_request', `No daily quota configured for model "${model}"`);
    return limit;
  }

  private async withStore<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (cause) {
      throw new LlmError('unknown', 'The quota store is unavailable', { cause });
    }
  }
}
