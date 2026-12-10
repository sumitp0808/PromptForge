import type { VendorUsage } from './runAccounting.js';

export const LlmErrorKind = Object.freeze([
  'rate_limited',          // Per-minute limit. Retry after a wait.
  'daily_quota_exhausted', // Per-day limit. Retrying is pointless.
  'run_budget_exhausted',
  'timeout',
  'server_error',          // Vendor 5xx.
  'bad_request',           // Invalid request from the app.
  'auth',                  // Bad or missing key.
  'safety_blocked',        // Vendor refused the content.
  'aborted',               // Caller cancelled via AbortSignal.
  'unknown',
] as const);

export type LlmErrorKind = (typeof LlmErrorKind)[number];

export const RETRYABLE_KINDS: Readonly<Partial<Record<LlmErrorKind, true>>> = Object.freeze({
  rate_limited: true,
  timeout: true,
  server_error: true,
});

export class LlmError extends Error {
  readonly kind: LlmErrorKind;
  readonly retryable: boolean;
  // Applies to rate_limited errors.
  readonly retryAfterMs?: number;
  readonly vendorUsage?: VendorUsage;

  constructor(kind: LlmErrorKind, message: string, options?: { retryAfterMs?: number; cause?: unknown; vendorUsage?: VendorUsage }) {
    super(message, options);
    this.name = 'LlmError';
    this.kind = kind;
    this.retryable = RETRYABLE_KINDS[kind] === true;
    this.retryAfterMs = options?.retryAfterMs;
    this.vendorUsage = options?.vendorUsage;
  }
}

export function isLlmError(e: unknown): e is LlmError {
  return e instanceof LlmError;
}
