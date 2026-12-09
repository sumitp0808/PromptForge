import { expect, it } from 'vitest';
import { isLlmError, LlmError, LlmErrorKind } from '../src/llm/errors.js';

const retryable: Record<LlmErrorKind, boolean> = {
  rate_limited: true,
  daily_quota_exhausted: false,
  run_budget_exhausted: false,
  timeout: true,
  server_error: true,
  bad_request: false,
  auth: false,
  safety_blocked: false,
  aborted: false,
  unknown: false,
};

it.each(LlmErrorKind)('maps %s to the expected retryable value', (kind) => {
  const error = new LlmError(kind, 'Request failed');
  expect(error.kind).toBe(kind);
  expect(error.retryable).toBe(retryable[kind]);
});

it('preserves retryAfterMs and cause', () => {
  const cause = new Error('Vendor rejected the call');
  const error = new LlmError('rate_limited', 'Too many requests', { retryAfterMs: 1000, cause });

  expect(error.retryAfterMs).toBe(1000);
  expect(error.cause).toBe(cause);
});

it('recognizes LlmError instances through the type guard', () => {
  expect(isLlmError(new LlmError('unknown', 'Request failed'))).toBe(true);
  expect(isLlmError(new Error('Request failed'))).toBe(false);
  expect(isLlmError({ name: 'LlmError', kind: 'unknown' })).toBe(false);
  expect(isLlmError(null)).toBe(false);
});

it('extends Error and has the LlmError name', () => {
  const error = new LlmError('timeout', 'Request timed out');
  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe('LlmError');
});
