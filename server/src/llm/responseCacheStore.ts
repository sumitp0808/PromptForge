import type { LlmResponse } from './types.js';

export interface ResponseCacheStore {
  get(key: string): Promise<LlmResponse | undefined>;
  set(key: string, response: LlmResponse): Promise<void>;
}

export type ResponseCacheOptions = {
  wallNow?: () => number;
  ttlMs?: number;
};

export const DEFAULT_RESPONSE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function copyCacheResponse({ text, model, usage }: LlmResponse): LlmResponse {
  return { text, model, usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } };
}

export class InMemoryResponseCacheStore implements ResponseCacheStore {
  private readonly entries = new Map<string, { response: LlmResponse; expiresAt: number }>();
  private readonly wallNow: () => number;
  private readonly ttlMs: number;

  constructor({ wallNow = Date.now, ttlMs = DEFAULT_RESPONSE_CACHE_TTL_MS }: ResponseCacheOptions = {}) {
    this.wallNow = wallNow;
    this.ttlMs = ttlMs;
  }

  async get(key: string): Promise<LlmResponse | undefined> {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.wallNow()) {
      this.entries.delete(key);
      return undefined;
    }
    return copyCacheResponse(entry.response);
  }

  async set(key: string, response: LlmResponse): Promise<void> {
    this.entries.set(key, { response: copyCacheResponse(response), expiresAt: this.wallNow() + this.ttlMs });
  }
}
