import { afterEach, expect, it, vi } from 'vitest';
import { LlmError } from '../src/llm/errors.js';
import { GeminiProvider } from '../src/llm/geminiProvider.js';

const apiKey = 'fake-gemini-key-for-tests';
const request = { model: 'test-model', prompt: 'Say hello.' };
const candidate = { content: { parts: [{ text: 'hello' }] } };

function apiError(status: number, error: Record<string, unknown> = {}, headers?: HeadersInit): Response {
  return Response.json({ error }, { status, headers });
}

function quotaFailure(...quotaIds: string[]) {
  return {
    '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
    violations: quotaIds.map((quotaId) => ({ quotaId })),
  };
}

function retryInfo(retryDelay: string) {
  return { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay };
}

function providerFor(response: Response): GeminiProvider {
  return new GeminiProvider({ apiKey, fetch: async () => response });
}

function fetchUntilAborted() {
  return vi.fn<typeof fetch>((_url, init) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) throw new Error('Missing fetch signal');
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
}

afterEach(() => vi.restoreAllMocks());

it('posts the encoded model and JSON request with the API key only in the header', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ candidates: [candidate] }));
  const provider = new GeminiProvider({ apiKey, fetch: fetcher, baseUrl: 'https://gemini.example/' });

  await provider.generate({
    ...request,
    model: 'custom/model + test?',
    system: 'Be brief.',
    temperature: 0,
    maxOutputTokens: 64,
    responseFormat: 'json',
  });

  expect(provider.name).toBe('gemini');
  expect(fetcher).toHaveBeenCalledOnce();
  const [url, init] = fetcher.mock.calls[0];
  expect(url).toBe('https://gemini.example/v1beta/models/custom%2Fmodel%20%2B%20test%3F:generateContent');
  expect(init?.method).toBe('POST');
  expect(init?.redirect).toBe('manual');
  expect(new Headers(init?.headers).get('x-goog-api-key')).toBe(apiKey);
  expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
  expect(init?.body).not.toContain(apiKey);
  expect(JSON.parse(String(init?.body))).toEqual({
    contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
    systemInstruction: { parts: [{ text: 'Be brief.' }] },
    generationConfig: { temperature: 0, maxOutputTokens: 64, responseMimeType: 'application/json' },
  });
});

it('uses the default endpoint and omits absent system and generation settings', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ candidates: [candidate] }));
  const provider = new GeminiProvider({ apiKey, fetch: fetcher });

  await expect(provider.generate({ ...request, responseFormat: 'text' })).resolves.toEqual({
    text: 'hello', model: request.model, usage: { inputTokens: 0, outputTokens: 0 }, usageIncomplete: true,
  });

  const [url, init] = fetcher.mock.calls[0];
  expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent');
  expect(JSON.parse(String(init?.body))).toEqual({
    contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
  });
});

it('concatenates first-candidate text parts and counts generated text and thoughts', async () => {
  const provider = providerFor(Response.json({
    candidates: [
      { content: { parts: [{ text: 'hello' }, { functionCall: {} }, { text: ' world' }] } },
      { content: { parts: [{ text: 'second candidate' }] } },
    ],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, thoughtsTokenCount: 7 },
    modelVersion: 'vendor-version',
  }));

  await expect(provider.generate(request)).resolves.toEqual({
    text: 'hello world', model: request.model, usage: { inputTokens: 5, outputTokens: 10 },
  });
});

it.each([
  { status: 400, kind: 'bad_request' },
  { status: 401, kind: 'auth' },
  { status: 403, kind: 'auth' },
  { status: 408, kind: 'timeout' },
  { status: 500, kind: 'server_error' },
  { status: 502, kind: 'server_error' },
  { status: 503, kind: 'server_error' },
  { status: 504, kind: 'timeout' },
  { status: 302, kind: 'unknown' },
  { status: 418, kind: 'unknown' },
  { status: 501, kind: 'unknown' },
])('maps HTTP $status to $kind', async ({ status, kind }) => {
  await expect(providerFor(apiError(status)).generate(request))
    .rejects.toMatchObject({ name: 'LlmError', kind });
});

it.each([
  { details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] },
  { message: 'Your API key has expired.' },
])('maps HTTP 400 with an API key error to auth', async (error) => {
  await expect(providerFor(apiError(400, error)).generate(request)).rejects.toMatchObject({ kind: 'auth' });
});

it('maps HTTP 404 to bad_request with a model ID hint', async () => {
  await expect(providerFor(apiError(404)).generate(request))
    .rejects.toMatchObject({ kind: 'bad_request', message: expect.stringMatching(/model ID may be wrong/i) });
});

it.each([
  { label: 'per-minute', details: [quotaFailure('GenerateRequestsPerMinute')], kind: 'rate_limited' },
  { label: 'per-day', details: [quotaFailure('GenerateRequestsPerDay')], kind: 'daily_quota_exhausted' },
  {
    label: 'mixed quota violations',
    details: [quotaFailure('PerMinute'), quotaFailure('PerMinute', 'GenerateRequestspErDaY')],
    kind: 'daily_quota_exhausted',
  },
  { label: 'missing details', details: undefined, kind: 'rate_limited' },
  { label: 'unparseable details', details: 'broken', kind: 'rate_limited' },
  { label: 'unparseable violation', details: [quotaFailure(), { ...quotaFailure(), violations: [null] }],
    kind: 'rate_limited' },
])('maps a 429 with $label to $kind', async ({ details, kind }) => {
  await expect(providerFor(apiError(429, { details })).generate(request)).rejects.toMatchObject({ kind });
});

it('appends the 429 quota IDs in violation order and redacts the API key', async () => {
  const response = apiError(429, {
    message: 'Quota exceeded.',
    details: [quotaFailure('GenerateRequestsPerMinute'), quotaFailure('GenerateRequestsPerDay', apiKey)],
  });

  await expect(providerFor(response).generate(request)).rejects.toMatchObject({
    kind: 'daily_quota_exhausted',
    message: 'Gemini returned HTTP 429. Quota exceeded. [quota: GenerateRequestsPerMinute, GenerateRequestsPerDay, [redacted]]',
  });
});

it.each([
  { retryDelay: '31s', expected: 31_000 },
  { retryDelay: '7.5s', expected: 7500 },
  { retryDelay: '1.0011s', expected: 1002 },
  { retryDelay: '0s', expected: 0 },
])('prefers RetryInfo $retryDelay over the message and header', async ({ retryDelay, expected }) => {
  const response = apiError(429, { details: [retryInfo(retryDelay)], message: 'Please retry in 17.5s' },
    { 'Retry-After': '42' });

  await expect(providerFor(response).generate(request))
    .rejects.toMatchObject({ kind: 'rate_limited', retryAfterMs: expected });
});

it('falls back to the message when RetryInfo is invalid', async () => {
  const response = apiError(429, { details: [retryInfo('-1s')], message: 'Please retry in 17.5s.' },
    { 'Retry-After': '42' });

  await expect(providerFor(response).generate(request)).rejects.toMatchObject({ retryAfterMs: 17_500 });
});

it('falls back to Retry-After seconds when the body has no valid delay', async () => {
  const response = apiError(429, { details: [retryInfo('Infinitys')] }, { 'Retry-After': '3.0001' });

  await expect(providerFor(response).generate(request)).rejects.toMatchObject({ retryAfterMs: 3001 });
});

it.each(['-1', 'Infinity', 'Tue, 10 Dec 2026 00:00:00 GMT', '9'.repeat(310)])(
  'omits retryAfterMs for an invalid or non-finite header', async (header) => {
    const response = apiError(429, {}, { 'Retry-After': header });

    await expect(providerFor(response).generate(request)).rejects.toMatchObject({ retryAfterMs: undefined });
  });

it.each([
  { headers: undefined, retryAfterMs: 15_000 },
  { headers: { 'Retry-After': '30' }, retryAfterMs: 30_000 },
])('paces high-demand retries and prefers the provider hint', async ({ headers, retryAfterMs }) => {
  const response = apiError(503, { message: 'This model is currently experiencing high demand.' }, headers);

  await expect(providerFor(response).generate(request))
    .rejects.toMatchObject({ kind: 'server_error', retryAfterMs });
});

it('maps a bare 429 and an HTML 502 by status alone', async () => {
  const bare = new Response(null, { status: 429 });
  const html = new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });

  await expect(providerFor(bare).generate(request)).rejects.toMatchObject({ kind: 'rate_limited' });
  await expect(providerFor(html).generate(request)).rejects.toMatchObject({ kind: 'server_error' });
});

it('maps a prompt block to safety_blocked', async () => {
  const response = Response.json({ promptFeedback: { blockReason: 'OTHER' } });

  await expect(providerFor(response).generate(request)).rejects.toMatchObject({ kind: 'safety_blocked' });
});

it.each(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'])('maps a %s finish to safety_blocked',
  async (finishReason) => {
    const response = Response.json({ candidates: [{ ...candidate, finishReason }] });

    await expect(providerFor(response).generate(request)).rejects.toMatchObject({ kind: 'safety_blocked' });
  });

it('reports the finish reason when no candidate text was emitted', async () => {
  const response = Response.json({ candidates: [{ finishReason: 'MAX_TOKENS' }] });

  await expect(providerFor(response).generate(request))
    .rejects.toMatchObject({ kind: 'unknown', message: expect.stringContaining('MAX_TOKENS') });
});

it('maps an unreadable JSON success body to unknown', async () => {
  const response = new Response('not JSON');

  await expect(providerFor(response).generate(request)).rejects.toMatchObject({ kind: 'unknown' });
});

it('wraps fetch rejection as server_error and preserves its cause', async () => {
  const cause = new TypeError('fetch failed');
  const fetcher = vi.fn<typeof fetch>().mockRejectedValue(cause);
  const provider = new GeminiProvider({ apiKey, fetch: fetcher });

  const result = provider.generate(request);
  await expect(result).rejects.toBeInstanceOf(LlmError);
  await expect(result).rejects.toMatchObject({ kind: 'server_error', cause });
});

it('wraps a URL encoding failure before fetch is called', async () => {
  const fetcher = vi.fn<typeof fetch>();
  const provider = new GeminiProvider({ apiKey, fetch: fetcher });

  await expect(provider.generate({ ...request, model: '\uD800' }))
    .rejects.toMatchObject({ name: 'LlmError', kind: 'unknown', cause: expect.any(URIError) });
  expect(fetcher).not.toHaveBeenCalled();
});

it('rejects a pre-aborted caller without fetching', async () => {
  const fetcher = vi.fn<typeof fetch>();
  const provider = new GeminiProvider({ apiKey, fetch: fetcher });

  await expect(provider.generate(request, { signal: AbortSignal.abort() }))
    .rejects.toMatchObject({ kind: 'aborted' });
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([
  { source: 'caller', kind: 'aborted' },
  { source: 'timeout', kind: 'timeout' },
  { source: 'both signals', kind: 'aborted' },
])('maps cancellation from $source to $kind', async ({ source, kind }) => {
  const caller = new AbortController();
  const timeout = new AbortController();
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
  const fetcher = fetchUntilAborted();
  const provider = new GeminiProvider({ apiKey, fetch: fetcher, timeoutMs: 250 });
  const result = provider.generate(request, { signal: caller.signal });

  if (source !== 'caller') timeout.abort();
  if (source !== 'timeout') caller.abort();

  await expect(result).rejects.toMatchObject({ kind });
  expect(timeoutSpy).toHaveBeenCalledWith(250);
});

it('applies the default timeout without a caller signal', async () => {
  const timeout = new AbortController();
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
  const provider = new GeminiProvider({ apiKey, fetch: fetchUntilAborted() });
  const result = provider.generate(request);

  timeout.abort();

  await expect(result).rejects.toMatchObject({ kind: 'timeout' });
  expect(timeoutSpy).toHaveBeenCalledWith(60_000);
});

it('keeps the API key out of HTTP, response parsing, fetch, and abort error messages', async () => {
  const http = providerFor(apiError(400, { message: `Invalid API key ${apiKey} or ${apiKey}.` }));
  const empty = providerFor(Response.json({ candidates: [{ finishReason: apiKey }] }));
  const failedFetch = new GeminiProvider({ apiKey, fetch: async () => { throw new Error(apiKey); } });
  const aborted = new GeminiProvider({ apiKey, fetch: fetchUntilAborted() });
  const failedSetup = { ...request, get model(): string { throw new LlmError('bad_request', apiKey); } };

  for (const generate of [
    () => http.generate(request),
    () => empty.generate(request),
    () => failedFetch.generate(request),
    () => aborted.generate(request, { signal: AbortSignal.abort(new Error(apiKey)) }),
    () => http.generate(failedSetup),
  ]) {
    const result = generate();
    await expect(result).rejects.toBeInstanceOf(LlmError);
    await expect(result).rejects.toHaveProperty('message', expect.not.stringContaining(apiKey));
  }
});
