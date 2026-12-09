import mongoose from 'mongoose';
import { copyCacheResponse, DEFAULT_RESPONSE_CACHE_TTL_MS } from './responseCacheStore.js';
import type { ResponseCacheOptions, ResponseCacheStore } from './responseCacheStore.js';
import type { LlmResponse } from './types.js';

type CacheDocument = { _id: string; response: LlmResponse; expiresAt: Date };

export class MongoResponseCacheStore implements ResponseCacheStore {
  private readonly wallNow: () => number;
  private readonly ttlMs: number;
  private ttlIndex?: Promise<string>;

  constructor({ wallNow = Date.now, ttlMs = DEFAULT_RESPONSE_CACHE_TTL_MS }: ResponseCacheOptions = {}) {
    this.wallNow = wallNow;
    this.ttlMs = ttlMs;
  }

  async get(key: string): Promise<LlmResponse | undefined> {
    const entry = await this.collection().findOne({ _id: key });
    return entry && entry.expiresAt.getTime() > this.wallNow() ? entry.response : undefined;
  }

  async set(key: string, response: LlmResponse): Promise<void> {
    const collection = this.collection();
    this.ttlIndex ??= collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch((error: unknown) => {
      this.ttlIndex = undefined;
      throw error;
    });
    await this.ttlIndex;

    const expiresAt = new Date(this.wallNow() + this.ttlMs);
    await collection.updateOne(
      { _id: key },
      { $set: { response: copyCacheResponse(response), expiresAt } },
      { upsert: true },
    );
  }

  private collection() {
    const db = mongoose.connection.db;
    if (!db) throw new Error('MongoDB is not connected');
    return db.collection<CacheDocument>('llm_response_cache');
  }
}
