import { Router } from 'express';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { z } from 'zod';
import type { Clock } from '../llm/clock.js';
import type { RunRecord, RunStore } from './runStore.js';

export type RunStatusRouteDependencies = {
  getById: RunStore['getById'];
  clock: Pick<Clock, 'sleep'>;
  shutdown: AbortSignal;
};

const idSchema = z.string().length(24).regex(/^[0-9a-f]+$/i);
const invalidId = { error: 'Invalid run ID' };
const notFound = { error: 'Run not found' };
const unavailable = { error: 'Run persistence is unavailable' };
const streamError = JSON.stringify({ error: 'Run status stream unavailable' });
const terminal = new Set<RunRecord['status']>(['baseline_completed', 'optimization_completed', 'failed']);
const pollIntervalMs = 1000;

function toRunStatus(run: RunRecord) {
  const { baselineSummary, optimizationSummary, optimizationFailure } = run;
  return {
    runId: run.id,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    enqueuedAt: run.optimizationQueue?.enqueuedAt,
    baselineSummary: baselineSummary && {
      score: baselineSummary.score,
      caseCount: baselineSummary.caseCount,
      usage: {
        inputTokens: baselineSummary.usage.inputTokens,
        outputTokens: baselineSummary.usage.outputTokens,
      },
    },
    optimizationSummary: optimizationSummary && {
      roundScores: optimizationSummary.roundScores,
      baseline: { optimization: optimizationSummary.baseline.optimization, heldOut: optimizationSummary.baseline.heldOut },
      winner: { optimization: optimizationSummary.winner.optimization, heldOut: optimizationSummary.winner.heldOut },
      splitSizes: {
        optimization: optimizationSummary.splitSizes.optimization,
        heldOut: optimizationSummary.splitSizes.heldOut,
      },
      heldOutDifference: optimizationSummary.heldOutDifference,
    },
    failureCode: run.failureCode,
    optimizationFailure: optimizationFailure && {
      phase: optimizationFailure.phase,
      errorKind: optimizationFailure.errorKind,
    },
  };
}

function readStatus({ getById }: RunStatusRouteDependencies): RequestHandler<{ runId: string }> {
  return async (request, response) => {
    const id = idSchema.safeParse(request.params.runId);
    if (!id.success) {
      response.status(400).json(invalidId);
      return;
    }

    try {
      const run = await getById(id.data);
      if (run) response.json(toRunStatus(run));
      else response.status(404).json(notFound);
    } catch {
      response.status(503).json(unavailable);
    }
  };
}

function streamStatus({ getById, clock, shutdown }: RunStatusRouteDependencies): RequestHandler<{ runId: string }> {
  return async (request, response) => {
    const id = idSchema.safeParse(request.params.runId);
    if (!id.success) {
      response.status(400).json(invalidId);
      return;
    }

    const connection = new AbortController();
    const signal = connection.signal;
    function stop(): void {
      response.off('close', stop);
      shutdown.removeEventListener('abort', closeForShutdown);
      connection.abort();
    }
    function closeForShutdown(): void {
      stop();
      // End the socket even if a lookup is pending or the client is not reading.
      response.destroy();
    }
    function send(event: 'status' | 'stream_error', data: string): void {
      response.write('event: ' + event + '\ndata: ' + data + '\n\n');
    }

    response.once('close', stop);
    shutdown.addEventListener('abort', closeForShutdown, { once: true });
    if (shutdown.aborted) {
      closeForShutdown();
      return;
    }

    let previous: string | undefined;
    try {
      while (!signal.aborted) {
        const run = await getById(id.data);
        if (signal.aborted) return;
        if (!run) {
          if (previous === undefined) response.status(404).json(notFound);
          else send('stream_error', streamError);
          return;
        }

        const data = JSON.stringify(toRunStatus(run));
        if (previous === undefined) {
          response.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
        }
        if (data !== previous) {
          send('status', data);
          previous = data;
        }
        if (terminal.has(run.status) || request.method === 'HEAD') return;
        await clock.sleep(pollIntervalMs, signal);
      }
    } catch {
      if (!signal.aborted) {
        if (response.headersSent) send('stream_error', streamError);
        else response.status(503).json(unavailable);
      }
    } finally {
      stop();
      if (!response.destroyed && !response.writableEnded) response.end();
    }
  };
}

const rejectInvalidPath: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (error instanceof URIError) response.status(400).json(invalidId);
  else next(error);
};

export function createRunStatusRouter(deps: RunStatusRouteDependencies) {
  const router = Router();
  router.get('/runs/:runId', readStatus(deps));
  router.get('/runs/:runId/events', streamStatus(deps));
  router.use(rejectInvalidPath);
  return router;
}
