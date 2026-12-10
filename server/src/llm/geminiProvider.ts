import { isLlmError, LlmError } from './errors.js';
import type { LlmErrorKind } from './errors.js';
import type { VendorUsage } from './runAccounting.js';
import type { CallOptions, LlmProvider, LlmRequest, LlmResponse } from './types.js';

export type GeminiProviderOptions = {
  apiKey: string;
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
};

type JsonObject = Record<string, unknown>;

const SAFETY_FINISH_REASONS = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII']);
const HIGH_DEMAND_RETRY_DELAY_MS = 15_000;

function object(value: unknown): JsonObject | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as JsonObject;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function readUsage(payload: JsonObject | undefined): VendorUsage {
  const metadata = object(payload?.usageMetadata);
  const input = metadata?.promptTokenCount;
  const output = metadata?.candidatesTokenCount;
  const thoughts = metadata?.thoughtsTokenCount;
  const isCount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  return {
    usage: { inputTokens: tokenCount(input), outputTokens: tokenCount(output) + tokenCount(thoughts) },
    complete: isCount(input) && isCount(output) && (thoughts === undefined || isCount(thoughts)),
  };
}

function requestBody(req: LlmRequest) {
  const generationConfig = {
    temperature: req.temperature,
    maxOutputTokens: req.maxOutputTokens,
    responseMimeType: req.responseFormat === 'json' ? 'application/json' : undefined,
  };

  return {
    contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
    systemInstruction: req.system === undefined ? undefined : { parts: [{ text: req.system }] },
    generationConfig: Object.values(generationConfig).some((value) => value !== undefined)
      ? generationConfig
      : undefined,
  };
}

function readQuotaIds(details: Array<JsonObject | undefined>): string[] {
  return details.flatMap((detail) => {
    if (detail?.['@type'] !== 'type.googleapis.com/google.rpc.QuotaFailure') return [];
    return array(detail.violations)
      .map((violation) => object(violation)?.quotaId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
  });
}

function errorKind(status: number, details: Array<JsonObject | undefined>, reason: unknown,
  message: string, quotaIds: string[]): LlmErrorKind {
  switch (status) {
    case 429:
      return quotaIds.some((id) => /perday/i.test(id)) ? 'daily_quota_exhausted' : 'rate_limited';
    case 400:
      return reason === 'API_KEY_INVALID' || details.some((detail) => detail?.reason === 'API_KEY_INVALID')
        || /\b(?:api[\s_-]+key\b|api_key_invalid\b)/i.test(message) ? 'auth' : 'bad_request';
    case 404:
      return 'bad_request';
    case 401:
    case 403:
      return 'auth';
    case 408:
    case 504:
      return 'timeout';
    case 500:
    case 502:
    case 503:
      return 'server_error';
    default:
      return 'unknown';
  }
}

function secondsToMs(value: string | undefined): number | undefined {
  if (value === undefined || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return undefined;
  const ms = Math.ceil(Number(`${value}e3`));
  return Number.isFinite(ms) ? ms : undefined;
}

function retryDelayMs(details: Array<JsonObject | undefined>, message: string,
  headers: Headers): number | undefined {
  for (const detail of details) {
    if (detail?.['@type'] !== 'type.googleapis.com/google.rpc.RetryInfo') continue;
    if (typeof detail.retryDelay !== 'string' || !detail.retryDelay.endsWith('s')) continue;
    const ms = secondsToMs(detail.retryDelay.slice(0, -1));
    if (ms !== undefined) return ms;
  }

  const messageSeconds = /\bretry\s+in\s+((?:\d+(?:\.\d+)?|\.\d+))s\b/i.exec(message)?.[1];
  return secondsToMs(messageSeconds) ?? secondsToMs(headers.get('Retry-After')?.trim());
}

export class GeminiProvider implements LlmProvider {
  readonly name = 'gemini';
  private readonly apiKey: string;
  private readonly fetcher: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor({ apiKey, fetch: fetcher = globalThis.fetch,
    baseUrl = 'https://generativelanguage.googleapis.com', timeoutMs = 60_000 }: GeminiProviderOptions) {
    this.apiKey = apiKey;
    this.fetcher = fetcher;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
  }

  async generate(req: LlmRequest, opts?: CallOptions): Promise<LlmResponse> {
    let callerSignal: AbortSignal | undefined;
    let timeoutSignal: AbortSignal | undefined;

    try {
      callerSignal = opts?.signal;
      callerSignal?.throwIfAborted();
      timeoutSignal = AbortSignal.timeout(this.timeoutMs);
      const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
      const url = `${this.baseUrl}/v1beta/models/${encodeURIComponent(req.model)}:generateContent`;
      const body = JSON.stringify(requestBody(req));

      let response: Response;
      try {
        response = await this.fetcher(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
          body,
          signal,
          redirect: 'manual',
        });
      } catch (cause) {
        throw this.failure('server_error', 'Gemini network request failed', { cause });
      }

      signal.throwIfAborted();
      let payload: JsonObject | undefined;
      try {
        payload = object(await response.json());
      } catch (cause) {
        if (response.ok && !(cause instanceof SyntaxError)) {
          throw this.failure('server_error', 'Could not read the Gemini response', { cause });
        }
      }
      signal.throwIfAborted();

      if (!response.ok) throw this.httpError(response, payload);
      return this.parseResponse(req.model, payload);
    } catch (cause) {
      if (callerSignal?.aborted) throw this.failure('aborted', 'The caller cancelled the Gemini request');
      if (timeoutSignal?.aborted) throw this.failure('timeout', 'The Gemini request timed out');
      if (isLlmError(cause)) {
        if (this.apiKey && cause.message.includes(this.apiKey)) {
          throw this.failure(cause.kind, cause.message, cause);
        }
        throw cause;
      }
      throw this.failure('unknown', 'Could not complete the Gemini request', { cause });
    }
  }

  private httpError(response: Response, payload: JsonObject | undefined): LlmError {
    const error = object(payload?.error);
    const details = array(error?.details).map(object);
    const vendorMessage = typeof error?.message === 'string' ? error.message : '';
    const quotaIds = response.status === 429 ? readQuotaIds(details) : [];
    const kind = errorKind(response.status, details, error?.reason, vendorMessage, quotaIds);
    const hint = response.status === 404 ? ' The model ID may be wrong.' : '';
    const vendorDetail = vendorMessage ? ` ${vendorMessage}` : '';
    const quotaDetail = quotaIds.length > 0 ? ` [quota: ${quotaIds.join(', ')}]` : '';
    const message = `Gemini returned HTTP ${response.status}.${hint}${vendorDetail}${quotaDetail}`;
    const highDemand = response.status === 503 && /high demand/i.test(vendorMessage);

    return this.failure(kind, message, {
      retryAfterMs: retryDelayMs(details, vendorMessage, response.headers)
        ?? (highDemand ? HIGH_DEMAND_RETRY_DELAY_MS : undefined),
      vendorUsage: readUsage(payload),
    });
  }

  private parseResponse(model: string, payload: JsonObject | undefined): LlmResponse {
    const vendorUsage = readUsage(payload);
    const blockReason = object(payload?.promptFeedback)?.blockReason;
    const candidate = object(array(payload?.candidates)[0]);
    const finishReason = typeof candidate?.finishReason === 'string' ? candidate.finishReason : 'unspecified';
    if ((typeof blockReason === 'string' && blockReason) || SAFETY_FINISH_REASONS.has(finishReason)) {
      throw this.failure('safety_blocked', 'Gemini blocked the prompt or response', { vendorUsage });
    }

    const text = array(object(candidate?.content)?.parts).map((part) => {
      const value = object(part)?.text;
      return typeof value === 'string' ? value : '';
    }).join('');
    if (!text) throw this.failure('unknown', `Gemini returned no text (finishReason: ${finishReason})`, { vendorUsage });

    return {
      text,
      model,
      usage: vendorUsage.usage,
      ...(vendorUsage.complete ? {} : { usageIncomplete: true as const }),
    };
  }

  private failure(kind: LlmErrorKind, message: string,
    options?: { retryAfterMs?: number; cause?: unknown; vendorUsage?: VendorUsage }): LlmError {
    const redacted = this.apiKey ? message.replaceAll(this.apiKey, '[redacted]') : message;
    return new LlmError(kind, this.apiKey && redacted.includes(this.apiKey) ? '' : redacted, options);
  }
}
