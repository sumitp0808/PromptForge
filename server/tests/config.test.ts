import { expect, it } from 'vitest';
import { parseConfig } from '../src/config/index.js';

const mongoUri = 'mongodb://127.0.0.1:27017/promptforge';

it('parses a valid environment and applies frozen defaults', () => {
  const config = parseConfig({ MONGODB_URI: mongoUri });

  expect(config).toStrictEqual({
    NODE_ENV: 'development',
    PORT: 4000,
    MONGODB_URI: mongoUri,
    OPTIMIZATION_WORKER_ENABLED: false,
    TARGET_MODEL: 'gemini-3.5-flash-lite',
    SWAP_MODEL: 'gemini-3.1-flash-lite',
    META_MODELS: ['gemini-3.6-flash'],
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

it('normalizes the deployed frontend origin', () => {
  expect(parseConfig({ MONGODB_URI: mongoUri, FRONTENT_URL: 'https://web.example:443/' }).FRONTENT_URL)
    .toBe('https://web.example');
});

it.each(['web.example', 'ftp://web.example', 'https://web.example/runs', 'https://user@web.example'])
  ('rejects an invalid frontend origin of %s', (value) => {
    expect(() => parseConfig({ MONGODB_URI: mongoUri, FRONTENT_URL: value })).toThrow(/FRONTENT_URL/);
  });

it('accepts false without a Gemini key and parses true when gateway config is valid', () => {
  expect(parseConfig({ MONGODB_URI: mongoUri, OPTIMIZATION_WORKER_ENABLED: 'false' }).OPTIMIZATION_WORKER_ENABLED)
    .toBe(false);
  expect(parseConfig({
    MONGODB_URI: mongoUri, OPTIMIZATION_WORKER_ENABLED: 'true', GEMINI_API_KEY: 'fake-key', META_DAILY_GUARD: '0',
  }).OPTIMIZATION_WORKER_ENABLED).toBe(true);
});

it.each(['', 'yes', '1', 'TRUE'])('rejects a worker flag of %j', (value) => {
  expect(() => parseConfig({ MONGODB_URI: mongoUri, OPTIMIZATION_WORKER_ENABLED: value }))
    .toThrow(/OPTIMIZATION_WORKER_ENABLED/);
});

it.each([
  { key: 'GEMINI_API_KEY', value: '   ' },
  { key: 'TARGET_MODEL', value: '' },
  { key: 'SWAP_MODEL', value: ' ' },
  { key: 'TARGET_RPM', value: '0' },
  { key: 'META_RPM', value: '-1' },
  { key: 'TARGET_DAILY_GUARD', value: '0.5' },
  { key: 'META_DAILY_GUARD', value: '-1' },
])('rejects invalid gateway config ($key) when the worker is enabled', ({ key, value }) => {
  expect(() => parseConfig({
    MONGODB_URI: mongoUri, OPTIMIZATION_WORKER_ENABLED: 'true', GEMINI_API_KEY: 'fake-key', [key]: value,
  })).toThrow(new RegExp(key));
});

it('rejects a missing Gemini key when the worker is enabled', () => {
  expect(() => parseConfig({ MONGODB_URI: mongoUri, OPTIMIZATION_WORKER_ENABLED: 'true' })).toThrow(/GEMINI_API_KEY/);
});
