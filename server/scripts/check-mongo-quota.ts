import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { loadConfig } from '../src/config/index.js';
import { connect, disconnect } from '../src/db/connection.js';
import { MongoQuotaStore } from '../src/llm/mongoQuotaStore.js';
import { pacificDay } from '../src/llm/pacificDay.js';

dotenv.config({ quiet: true });
const { MONGODB_URI } = loadConfig();

const store = new MongoQuotaStore();
const model = `quota-check-${randomUUID()}`;
const day = pacificDay(Date.now());
const limit = 3;
const exhaustedLimit = 5;

try {
  await connect(MONGODB_URI);
  try {
    // Start at zero so this checks concurrent increments independently of the initial upsert race.
    await store.markExhausted(model, day, 0);
    const attempts = Array.from({ length: 5 }, () => store.tryReserve(model, day, limit));
    const reservations = await Promise.all(attempts).catch(async (error: unknown) => {
      await Promise.allSettled(attempts);
      throw error;
    });
    const allowed = reservations.filter((reservation) => reservation.allowed).length;
    console.log(JSON.stringify({ allowed }));

    await store.markExhausted(model, day, exhaustedLimit);
    const used = await store.used(model, day);
    console.log(JSON.stringify({ used }));
    if (allowed !== limit || used !== exhaustedLimit) process.exitCode = 1;
  } finally {
    await store.deleteDay(model, day);
  }
} catch {
  process.exitCode = 1;
} finally {
  try {
    await disconnect();
  } catch {
    process.exitCode = 1;
  }
}
