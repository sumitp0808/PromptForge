import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { FakeClock } from '../src/llm/clock.js';
import { LlmError } from '../src/llm/errors.js';
import type { ModelSwapStore } from '../src/runs/modelSwapStore.js';
import type { RunRecord, RunStore } from '../src/runs/runStore.js';
import { runServerLifecycle } from '../src/serverLifecycle.js';

const runId = '507f1f77bcf86cd799439012';
const statusPath = '/runs/' + runId;
const eventsPath = statusPath + '/events';
const at = new Date('2026-07-15T12:00:00Z');
const updatedAt = new Date('2026-07-15T12:05:00Z');
const secret = 'mongodb://user:private-password@example.invalid';
const queued: RunRecord = {
  id: runId, status: 'queued', suiteId: '507f1f77bcf86cd799439011',
  baselinePrompt: 'Private baseline prompt', targetModel: 'target', maxTargetCalls: 10,
  createdAt: at, updatedAt: at,
};
const running: RunRecord = { ...queued, status: 'optimization_running', updatedAt };
const failed: RunRecord = {
  ...running, status: 'failed', failureCode: 'evaluation_failed',
  optimizationFailure: { phase: 'meta_proposal', errorKind: 'timeout' },
};

it('returns only the saved model-swap scores, models, and held-out case count', async () => {
  const saved = { runId, originalModel: 'original', swapModel: 'swap', originalScore: 1, swapScore: 0.5,
    caseCount: 2, difference: -0.5 };
  const getModelSwap = vi.fn<ModelSwapStore['getLatestCompleted']>().mockResolvedValue({ ...saved, secret } as typeof saved);
  const app = createApp({ checkDb: async () => true, runStatus: {
    getById: async () => undefined, getModelSwap, clock: new FakeClock(), shutdown: new AbortController().signal,
  } });

  const response = await request(app).get(statusPath + '/model-swap').expect(200).expect('Cache-Control', 'no-store');
  expect(response.body).toEqual(saved);
  expect(getModelSwap).toHaveBeenCalledExactlyOnceWith(runId);
});

it('handles missing, invalid, and unavailable model-swap lookups without exposing raw errors', async () => {
  const getModelSwap = vi.fn<ModelSwapStore['getLatestCompleted']>().mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error(secret));
  const app = createApp({ checkDb: async () => true, runStatus: {
    getById: async () => undefined, getModelSwap, clock: new FakeClock(), shutdown: new AbortController().signal,
  } });

  await request(app).get('/runs/invalid/model-swap').expect(400, { error: 'Invalid run ID' });
  expect(getModelSwap).not.toHaveBeenCalled();
  await request(app).get(statusPath + '/model-swap').expect(404, { error: 'Model-swap comparison not found' });
  await request(app).get(statusPath + '/model-swap').expect(503, { error: 'Run persistence is unavailable' });
});

it('generates a comparison once and reuses the saved scores on subsequent requests', async () => {
  const saved = { runId, originalModel: 'original', swapModel: 'swap', originalScore: 1, swapScore: 0.5,
    caseCount: 2, difference: -0.5 };
  const getModelSwap = vi.fn<ModelSwapStore['getLatestCompleted']>()
    .mockResolvedValueOnce(undefined).mockResolvedValue(saved);
  const startModelSwap = vi.fn().mockResolvedValue({ status: 'completed', comparison: { ...saved, secret } });
  const app = createApp({ checkDb: async () => true, runStatus: {
    getById: async () => undefined, getModelSwap, startModelSwap, clock: new FakeClock(), shutdown: new AbortController().signal,
  } });
  const path = statusPath + '/model-swap';
  await request(app).post(path).expect(415);
  await request(app).post(path).send({}).expect(200, saved);
  await request(app).post(path).send({}).expect(200, saved);
  expect(startModelSwap).toHaveBeenCalledExactlyOnceWith(runId);
});

it('reports overlapping checks and exposes only the safe error kind when a check fails', async () => {
  const startModelSwap = vi.fn().mockResolvedValueOnce({ status: 'not_claimed' })
    .mockRejectedValueOnce(new LlmError('server_error', secret));
  const app = createApp({ checkDb: async () => true, runStatus: {
    getById: async () => undefined, getModelSwap: async () => undefined, startModelSwap,
    clock: new FakeClock(), shutdown: new AbortController().signal,
  } });
  await request(app).post(statusPath + '/model-swap').send({}).expect(409, { error: 'comparison_in_progress' });
  await request(app).post(statusPath + '/model-swap').send({}).expect(503, { error: 'comparison_failed', kind: 'server_error' });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function setup(record = queued) {
  const clock = new FakeClock();
  const shutdown = new AbortController();
  const getById = vi.fn<RunStore['getById']>().mockResolvedValue(record);
  const originalSleep = clock.sleep.bind(clock);
  const sleep = vi.spyOn(clock, 'sleep');

  function nextPoll() {
    return new Promise<void>((resolve) => {
      sleep.mockImplementationOnce((ms, signal) => {
        const waiting = originalSleep(ms, signal);
        resolve();
        return waiting;
      });
    });
  }

  const app = createApp({ checkDb: async () => true, runStatus: { getById, clock, shutdown: shutdown.signal } });
  return { app, clock, shutdown, getById, nextPoll, sleep, originalSleep };
}

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
});

async function startHttp(app: ReturnType<typeof createApp>) {
  const server = createServer(app);
  servers.push(server);
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a local TCP listener');

  return {
    baseUrl: 'http://127.0.0.1:' + address.port,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function openEvents(baseUrl: string) {
  const response = await fetch(baseUrl + eventsPath);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
  if (!response.body) throw new Error('Expected an event stream');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    reader,
    async next() {
      while (!buffer.includes('\n\n')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('The stream closed before the expected event');
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      const boundary = buffer.indexOf('\n\n');
      const [event, data] = buffer.slice(0, boundary).split('\n');
      buffer = buffer.slice(boundary + 2);
      return { event: event.slice('event: '.length), data: JSON.parse(data.slice('data: '.length)) };
    },
  };
}

it('uses the same allowlisted response for GET and the immediate terminal SSE event', async () => {
  const privateBaseline = { score: 0.5, caseCount: 2, usage: { inputTokens: 42, outputTokens: 4 }, raw: secret };
  const privateWinner = { optimization: 0.75, heldOut: 0, caseData: secret };
  const record = {
    ...failed,
    baselineSummary: privateBaseline,
    optimizationQueue: { seed: secret, maxRounds: 4, enqueuedAt: at },
    optimizationSummary: {
      selectedPrompt: secret, seed: secret, roundScores: [0.75],
      baseline: { optimization: 0.5, heldOut: 1 }, winner: privateWinner,
      splitSizes: { optimization: 2, heldOut: 1 }, heldOutDifference: -1,
    },
    rawError: secret,
  };
  const { app, getById, sleep } = setup(record);
  const read = await request(app).get(statusPath).expect(200);
  expect(read.body).toEqual({
    runId, status: 'failed', createdAt: at.toISOString(), updatedAt: updatedAt.toISOString(), enqueuedAt: at.toISOString(),
    baselineSummary: { score: 0.5, caseCount: 2, usage: { inputTokens: 42, outputTokens: 4 } },
    optimizationSummary: {
      roundScores: [0.75], baseline: { optimization: 0.5, heldOut: 1 },
      winner: { optimization: 0.75, heldOut: 0 }, splitSizes: { optimization: 2, heldOut: 1 }, heldOutDifference: -1,
    },
    failureCode: 'evaluation_failed', optimizationFailure: { phase: 'meta_proposal', errorKind: 'timeout' },
  });

  const streamed = await request(app).get(eventsPath).expect('Content-Type', /text\/event-stream/).expect(200);
  expect(streamed.text).toBe('event: status\ndata: ' + JSON.stringify(read.body) + '\n\n');
  expect(getById.mock.calls).toEqual([[runId], [runId]]);
  expect(sleep).not.toHaveBeenCalled();
});

it.each([
  { path: statusPath, label: 'JSON' },
  { path: eventsPath, label: 'SSE' },
  { path: statusPath + '/result', label: 'result' },
])('returns generic HTTP errors before the $label response starts', async ({ path }) => {
  const { app, getById, sleep } = setup();
  for (const invalid of ['short', 'z'.repeat(24), runId + '%0A', '%ZZ']) {
    const response = await request(app).get(path.replace(runId, invalid)).expect(400);
    expect(response.body).toEqual({ error: 'Invalid run ID' });
  }
  expect(getById).not.toHaveBeenCalled();

  getById.mockResolvedValueOnce(undefined);
  const missing = await request(app).get(path).expect(404);
  expect(missing.body).toEqual({ error: 'Run not found' });
  getById.mockRejectedValueOnce(new Error(secret));
  const unavailable = await request(app).get(path).expect(503);
  expect(unavailable.body).toEqual({ error: 'Run persistence is unavailable' });
  expect(sleep).not.toHaveBeenCalled();
});

it.each(['baseline_completed', 'optimization_completed'] as const)('closes after an initial %s event', async (status) => {
  const { app, sleep, getById } = setup({ ...running, status });

  const response = await request(app).get(eventsPath).expect(200);
  expect(response.text).toContain('"status":"' + status + '"');
  expect(getById).toHaveBeenCalledOnce();
  expect(sleep).not.toHaveBeenCalled();
});

it('emits an initial event, suppresses unchanged updates, and polls only one lookup at a time', async () => {
  const { app, clock, getById, nextPoll } = setup();
  const secondLookup = deferred<void>();
  const pendingRecord = deferred<RunRecord>();
  getById.mockResolvedValueOnce(queued).mockImplementationOnce(() => {
    secondLookup.resolve(undefined);
    return pendingRecord.promise;
  }).mockResolvedValueOnce(running).mockResolvedValueOnce(failed);
  const firstPoll = nextPoll();
  const listener = await startHttp(app);
  const stream = await openEvents(listener.baseUrl);

  await expect(stream.next()).resolves.toEqual({
    event: 'status', data: { runId, status: 'queued', createdAt: at.toISOString(), updatedAt: at.toISOString() },
  });
  await firstPoll;
  clock.advance(999);
  expect(getById).toHaveBeenCalledOnce();
  clock.advance(1);
  await secondLookup.promise;
  clock.advance(5000);
  expect(getById).toHaveBeenCalledTimes(2);

  const next = nextPoll();
  pendingRecord.resolve({ ...queued, baselinePrompt: 'A private change only' });
  await next;
  const afterChange = nextPoll();
  clock.advance(1000);
  await expect(stream.next()).resolves.toMatchObject({ event: 'status', data: { status: 'optimization_running' } });
  await afterChange;
  clock.advance(1000);
  await expect(stream.next()).resolves.toMatchObject({ event: 'status', data: { status: 'failed' } });
  await expect(stream.reader.read()).resolves.toMatchObject({ done: true });
  expect(getById).toHaveBeenCalledTimes(4);
  clock.advance(1000);
  expect(getById).toHaveBeenCalledTimes(4);
});

it('sends only a generic stream_error and closes when a lookup fails after streaming starts', async () => {
  const { app, clock, getById, nextPoll } = setup();
  getById.mockResolvedValueOnce(queued).mockRejectedValueOnce(new Error(secret));
  const poll = nextPoll();
  const listener = await startHttp(app);
  const stream = await openEvents(listener.baseUrl);
  await expect(stream.next()).resolves.toMatchObject({ event: 'status' });
  await poll;

  clock.advance(1000);
  await expect(stream.next()).resolves.toEqual({ event: 'stream_error', data: { error: 'Run status stream unavailable' } });
  await expect(stream.reader.read()).resolves.toMatchObject({ done: true });
  expect(getById).toHaveBeenCalledTimes(2);
});

it('cancels the poll wait when the client disconnects', async () => {
  const { app, clock, getById, sleep, originalSleep } = setup();
  const stopped = deferred<void>();
  sleep.mockImplementation((ms, signal) => originalSleep(ms, signal).finally(() => stopped.resolve(undefined)));
  const listener = await startHttp(app);
  const stream = await openEvents(listener.baseUrl);
  await expect(stream.next()).resolves.toMatchObject({ event: 'status' });

  await stream.reader.cancel();
  await stopped.promise;
  expect(sleep.mock.calls[0][1]?.aborted).toBe(true);
  clock.advance(1000);
  expect(getById).toHaveBeenCalledOnce();
});

it.each(['signal', 'worker failure'] as const)('closes SSE during %s shutdown even with a lookup pending', async (trigger) => {
  const { clock, getById, nextPoll } = setup();
  const shutdown = new AbortController();
  const listening = deferred<string>();
  const worker = deferred<void>();
  const lookupStarted = deferred<void>();
  const lookup = deferred<RunRecord>();
  const disconnect = vi.fn(async () => {});
  getById.mockResolvedValueOnce(queued).mockImplementationOnce(() => {
    lookupStarted.resolve(undefined);
    return lookup.promise;
  });

  const lifecycle = runServerLifecycle(trigger === 'worker failure', {
    connect: async () => {},
    disconnect,
    listen: async (signal) => {
      const app = createApp({ checkDb: async () => true, runStatus: { getById, clock, shutdown: signal } });
      const listener = await startHttp(app);
      listening.resolve(listener.baseUrl);
      return listener;
    },
    prepareWorker: () => () => worker.promise,
    logFailure: vi.fn(),
  }, shutdown.signal);
  const initialPoll = nextPoll();
  const stream = await openEvents(await listening.promise);
  await expect(stream.next()).resolves.toMatchObject({ event: 'status' });
  await initialPoll;
  clock.advance(1000);
  await lookupStarted.promise;

  if (trigger === 'worker failure') worker.reject(new Error('Unexpected worker failure'));
  else shutdown.abort();
  await expect(lifecycle).resolves.toBe(trigger === 'worker failure' ? 1 : 0);
  expect(disconnect).toHaveBeenCalledOnce();
  const closed = await stream.reader.read().then(({ done }) => done, () => true);
  expect(closed).toBe(true);

  lookup.resolve(running);
  await Promise.resolve();
  clock.advance(1000);
  expect(getById).toHaveBeenCalledTimes(2);
});


it('returns only the selected prompt and run ID for a completed optimization', async () => {
  const selectedPrompt = '  Use the evaluation labels.\nReturn only the label.\n';
  const { app, getById } = setup({
    ...queued,
    status: 'optimization_completed',
    optimizationSummary: {
      selectedPrompt, seed: secret, roundScores: [0.75],
      baseline: { optimization: 0.5, heldOut: 1 }, winner: { optimization: 0.75, heldOut: 0 },
      splitSizes: { optimization: 2, heldOut: 1 }, heldOutDifference: -1,
    },
  });

  const result = await request(app).get(statusPath + '/result').expect(200);
  expect(result.body).toEqual({ runId, selectedPrompt });
  expect(getById).toHaveBeenCalledExactlyOnceWith(runId);

  const status = await request(app).get(statusPath).expect(200);
  expect(status.body.optimizationSummary).not.toHaveProperty('selectedPrompt');
  const events = await request(app).get(eventsPath).expect(200);
  expect(events.text).toBe('event: status\ndata: ' + JSON.stringify(status.body) + '\n\n');
});

it.each(['queued', 'baseline_running', 'baseline_completed', 'optimization_running', 'failed'] as const)(
  'reports that the optimization result is unavailable for a %s run',
  async (status) => {
    const { app } = setup({ ...queued, status });
    const response = await request(app).get(statusPath + '/result').expect(409);
    expect(response.body).toEqual({ error: 'Optimization result is not ready' });
  },
);

it('reports that a completed run without an optimization summary has no ready result', async () => {
  const { app } = setup({ ...queued, status: 'optimization_completed' });
  const response = await request(app).get(statusPath + '/result').expect(409);
  expect(response.body).toEqual({ error: 'Optimization result is not ready' });
});
