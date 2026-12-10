import { cacheKey } from './cacheKey.js';
import { throwIfAborted } from './clock.js';
import type { ResponseCacheStore } from './responseCacheStore.js';
import type { CallOptions, LlmProvider, LlmRequest, LlmResponse } from './types.js';

export class CachedProvider implements LlmProvider {
  constructor(private readonly inner: LlmProvider, private readonly store: ResponseCacheStore) {}

  get name(): string {
    return this.inner.name;
  }

  async generate(req: LlmRequest, opts?: CallOptions): Promise<LlmResponse> {
    const signal = opts?.signal;
    throwIfAborted(signal);
    const key = cacheKey(this.name, req);
    let cached: LlmResponse | undefined;
    try {
      cached = await this.store.get(key);
    } catch {
      // A cache outage is equivalent to a miss.
    }

    throwIfAborted(signal);
    if (cached) {
      opts?.accounting?.recordCacheHit();
      return cached;
    }

    const response = await this.inner.generate(req, opts);
    try {
      await this.store.set(key, response);
    } catch {
      // The provider already succeeded, so the response can still be returned.
    }
    return response;
  }
}
