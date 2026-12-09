import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { parseConfig } from '../src/config/index.js';
import { connect, disconnect } from '../src/db/connection.js';
import { MongoQuotaStore } from '../src/llm/mongoQuotaStore.js';
import { pacificDay } from '../src/llm/pacificDay.js';

const store = new MongoQuotaStore();
const models: string[] = [];
const day = pacificDay(Date.now());
const limit = 3;
const exhaustedLimit = 5;
let mongoUri: string | undefined;

function redact(value: string): string {
  const text = mongoUri ? value.replaceAll(mongoUri, '[redacted]') : value;
  return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\r\n]*/gi, '[redacted]');
}

function reportFailure(error: unknown): void {
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : 'Mongo quota check failed';
  console.error(JSON.stringify({ name: redact(name), message: redact(message) }));
  process.exitCode = 1;
}

try {
  dotenv.config({ quiet: true });
  try {
    mongoUri = parseConfig(process.env).MONGODB_URI;
  } catch {
    throw new Error('Invalid configuration for Mongo quota check');
  }
  await connect(mongoUri);

  for (let round = 1; round <= 10; round++) {
    const model = `quota-check-${randomUUID()}`;
    models.push(model);
    const attempts = Array.from({ length: 5 }, () => store.tryReserve(model, day, limit));
    try {
      const reservations = await Promise.all(attempts);
      const allowed = reservations.filter((reservation) => reservation.allowed).length;
      console.log(JSON.stringify({ round, allowed }));
      if (allowed !== limit) reportFailure(new Error(`Round ${round} allowed ${allowed}; expected ${limit}`));
    } catch (error) {
      reportFailure(error);
    } finally {
      await Promise.allSettled(attempts);
    }
  }

  const lastModel = models.at(-1);
  if (lastModel) {
    await store.markExhausted(lastModel, day, exhaustedLimit);
    const used = await store.used(lastModel, day);
    console.log(JSON.stringify({ used }));
    if (used !== exhaustedLimit) reportFailure(new Error(`Exhausted count was ${used}; expected ${exhaustedLimit}`));
  }
} catch (error) {
  reportFailure(error);
} finally {
  try {
    const deletions = await Promise.allSettled(models.map((model) => store.deleteDay(model, day)));
    for (const deletion of deletions) {
      if (deletion.status === 'rejected') reportFailure(deletion.reason);
    }
  } finally {
    try {
      await disconnect();
    } catch (error) {
      reportFailure(error);
    }
  }
}
