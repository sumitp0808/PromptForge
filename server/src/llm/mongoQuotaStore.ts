import mongoose from 'mongoose';
import { quotaId } from './quotaStore.js';
import type { QuotaDecision, QuotaStore } from './quotaStore.js';

type QuotaDocument = {
  _id: string;
  model: string;
  day: string;
  count: number;
  expireAt: Date;
};

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function expiresAt(): Date {
  return new Date(Date.now() + RETENTION_MS);
}

export class MongoQuotaStore implements QuotaStore {
  private ttlIndex?: Promise<string>;

  async tryReserve(model: string, day: string, limit: number): Promise<QuotaDecision> {
    if (limit <= 0) return { allowed: false, used: 0 };

    const collection = await this.writableCollection();
    const _id = quotaId(model, day);
    try {
      const updated = await collection.findOneAndUpdate(
        { _id, count: { $lt: limit } },
        { $inc: { count: 1 }, $setOnInsert: { model, day, expireAt: expiresAt() } },
        { upsert: true, returnDocument: 'after' },
      );
      if (!updated) throw new Error('MongoDB returned no updated quota document');
      return { allowed: true, used: updated.count };
    } catch (error) {
      if (!(error instanceof mongoose.mongo.MongoServerError) || error.code !== 11000) throw error;

      const existing = await collection.findOne({ _id }, { projection: { count: 1 } });
      return { allowed: false, used: existing?.count ?? 0 };
    }
  }

  async used(model: string, day: string): Promise<number> {
    const document = await this.collection().findOne({ _id: quotaId(model, day) }, { projection: { count: 1 } });
    return document?.count ?? 0;
  }

  async markExhausted(model: string, day: string, limit: number): Promise<void> {
    const collection = await this.writableCollection();
    await collection.updateOne(
      { _id: quotaId(model, day) },
      { $max: { count: Math.max(0, limit) }, $setOnInsert: { model, day, expireAt: expiresAt() } },
      { upsert: true },
    );
  }

  async deleteDay(model: string, day: string): Promise<void> {
    await this.collection().deleteOne({ _id: quotaId(model, day), model, day });
  }

  private collection() {
    const db = mongoose.connection.db;
    if (!db) throw new Error('MongoDB is not connected');
    return db.collection<QuotaDocument>('llm_daily_quotas');
  }

  private async writableCollection() {
    const collection = this.collection();
    this.ttlIndex ??= collection.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }).catch((error: unknown) => {
      this.ttlIndex = undefined;
      throw error;
    });
    await this.ttlIndex;
    return collection;
  }
}
