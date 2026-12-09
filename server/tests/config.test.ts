import { expect, it } from 'vitest';
import { parseConfig } from '../src/config/index.js';

const mongoUri = 'mongodb://127.0.0.1:27017/promptforge';

it('parses a valid environment and applies frozen defaults', () => {
  const config = parseConfig({ MONGODB_URI: mongoUri });

  expect(config).toStrictEqual({
    NODE_ENV: 'development',
    PORT: 4000,
    MONGODB_URI: mongoUri,
    TARGET_MODEL: 'gemini-3.5-flash-lite',
    SWAP_MODEL: 'gemini-3.1-flash-lite',
    META_MODELS: ['gemini-3.8-flash', 'gemini-3.6-flash'],
    TARGET_RPM: 12,
    META_RPM: 4,
    TARGET_DAILY_GUARD: 450,
    META_DAILY_GUARD: 18,
    MAX_TARGET_CALLS_PER_RUN: 200,
  });
  expect(Object.isFrozen(config)).toBe(true);
  expect(Object.isFrozen(config.META_MODELS)).toBe(true);
});

it('rejects a missing MONGODB_URI', () => {
  expect(() => parseConfig({})).toThrow(/MONGODB_URI/);
});

it('splits comma-separated META_MODELS', () => {
  expect(parseConfig({ MONGODB_URI: mongoUri, META_MODELS: 'a,b' }).META_MODELS)
    .toEqual(['a', 'b']);
});

it('rejects a non-numeric PORT', () => {
  expect(() => parseConfig({ MONGODB_URI: mongoUri, PORT: 'abc' })).toThrow(/PORT/);
});
