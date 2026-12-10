import { Router } from 'express';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { z } from 'zod';
import type { EvalSuiteStore } from '../eval/evalSuiteStore.js';
import type { Clock } from '../llm/clock.js';
import { isLlmError, LlmErrorKind } from '../llm/errors.js';
import type { ModelSwapStore } from './modelSwapStore.js';
import type { ModelSwapComparison } from './modelSwapStore.js';
import type { runModelSwap } from './runModelSwap.js';
import type { RunRecord, RunStore } from './runStore.js';

export type RunStatusRouteDependencies = {
  getById: RunStore['getById'];
  getSuiteById?: EvalSuiteStore['getById'];
  getModelSwap?: ModelSwapStore['getLatestCompleted'];
  startModelSwap?: (runId: string) => ReturnType<typeof runModelSwap>;
  clock: Pick<Clock, 'sleep'>;
  shutdown: AbortSignal;
};

const idSchema = z.string().length(24).regex(/^[0-9a-f]+$/i);
const invalidId = { error: 'Invalid run ID' };
const notFound = { error: 'Run not found' };
const unavailable = { error: 'Run persistence is unavailable' };
const notReady = { error: 'Optimization result is not ready' };
const streamError = JSON.stringify({ error: 'Run status stream unavailable' });
const terminal = new Set<RunRecord['status']>(['baseline_completed', 'optimization_completed', 'failed']);
const pollIntervalMs = 1000;

function toAccounting(run: RunRecord) {
  const usage = run.accounting;
  if (!usage) return null;
  return {
    vendorAttempts: usage.vendorAttempts,
    cacheHits: usage.cacheHits,
    vendorTokens: {
      inputTokens: usage.vendorTokens.inputTokens,
      outputTokens: usage.vendorTokens.outputTokens,
    },
    attemptsWithoutCompleteUsage: usage.attemptsWithoutCompleteUsage,
    estimatedCostUsd: usage.estimatedCostUsd,
  };
}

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
    accounting: toAccounting(run) ?? undefined,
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

function readResult({ getById }: RunStatusRouteDependencies): RequestHandler<{ runId: string }> {
  return async (request, response) => {
    const id = idSchema.safeParse(request.params.runId);
    if (!id.success) {
      response.status(400).json(invalidId);
      return;
    }

    try {
      const run = await getById(id.data);
      if (!run) {
        response.status(404).json(notFound);
      } else if (run.status !== 'optimization_completed' || !run.optimizationSummary) {
        response.status(409).json(notReady);
      } else {
        response.set('Cache-Control', 'no-store').json({ runId: run.id, selectedPrompt: run.optimizationSummary.selectedPrompt });
      }
    } catch {
      response.status(503).json(unavailable);
    }
  };
}

function readExport({ getById, getSuiteById }: RunStatusRouteDependencies): RequestHandler<{ runId: string }> {
  return async (request, response) => {
    const id = idSchema.safeParse(request.params.runId);
    if (!id.success) {
      response.status(400).json(invalidId);
      return;
    }

    try {
      const run = await getById(id.data);
      if (!run) {
        response.status(404).json(notFound);
        return;
      }
      const result = run.optimizationSummary;
      if (run.status !== 'optimization_completed' || !result) {
        response.status(409).json(notReady);
        return;
      }

      const suite = await getSuiteById?.(run.suiteId);
      response.set({
        'Cache-Control': 'no-store',
        'Content-Disposition': 'attachment; filename="promptforge-' + id.data + '.json"',
      }).json({
        schemaVersion: 1,
        runId: run.id,
        suiteId: run.suiteId,
        suite: suite ? {
          id: suite.id,
          createdAt: suite.createdAt,
          cases: suite.cases.map(({ id, input, kind, expected, provenance }) =>
            ({ id, input, kind, expected, provenance: provenance ?? 'manual' })),
        } : null,
        splitMembership: result.splitMembership ?? null,
        baselinePrompt: run.baselinePrompt ?? null,
        selectedPrompt: result.selectedPrompt ?? null,
        targetModel: run.targetModel ?? null,
        seed: result.seed ?? null,
        maxRounds: result.maxRounds ?? null,
        maxTargetCalls: run.maxTargetCalls ?? null,
        scores: toRunStatus(run).optimizationSummary,
        accounting: toAccounting(run),
      });
    } catch {
      response.status(503).json(unavailable);
    }
  };
}

function publicComparison({ runId, originalModel, swapModel, originalScore, swapScore, caseCount, difference }: ModelSwapComparison) {
  return { runId, originalModel, swapModel, originalScore, swapScore, caseCount, difference };
}

function readModelSwap(getModelSwap: ModelSwapStore['getLatestCompleted']): RequestHandler<{ runId: string }> {
  return async (request, response) => {
    const id = idSchema.safeParse(request.params.runId);
    if (!id.success) {
      response.status(400).json(invalidId);
      return;
    }

    try {
      const saved = await getModelSwap(id.data);
      if (!saved) {
        response.status(404).json({ error: 'Model-swap comparison not found' });
        return;
      }
      response.set('Cache-Control', 'no-store').json(publicComparison(saved));
    } catch {
      response.status(503).json(unavailable);
    }
  };
}

function startModelSwap(getSaved: ModelSwapStore['getLatestCompleted'],
  start: NonNullable<RunStatusRouteDependencies['startModelSwap']>): RequestHandler<{ runId: string }> {
  return async (request, response) => {
    const id = idSchema.safeParse(request.params.runId);
    if (!id.success) {
      response.status(400).json(invalidId);
      return;
    }
    if (!request.is('application/json')) {
      response.status(415).json({ error: 'Expected application/json' });
      return;
    }
    response.set('Cache-Control', 'no-store');

    try {
      const saved = await getSaved(id.data);
      if (saved) {
        response.json(publicComparison(saved));
        return;
      }
      const outcome = await start(id.data);
      if (outcome.status === 'completed') {
        response.json(publicComparison(outcome.comparison));
      } else if (outcome.status === 'run_not_found') {
        response.status(404).json(notFound);
      } else if (outcome.status === 'not_claimed') {
        const completed = await getSaved(id.data);
        if (completed) response.json(publicComparison(completed));
        else response.status(409).json({ error: 'comparison_in_progress' });
      } else {
        response.status(409).json({ error: outcome.status });
      }
    } catch (error) {
      const kind = isLlmError(error) && LlmErrorKind.includes(error.kind) ? error.kind : undefined;
      response.status(503).json({ error: 'comparison_failed', kind });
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
  router.get('/runs/:runId/result', readResult(deps));
  router.get('/runs/:runId/export', readExport(deps));
  if (deps.getModelSwap) router.get('/runs/:runId/model-swap', readModelSwap(deps.getModelSwap));
  if (deps.getModelSwap && deps.startModelSwap) {
    router.post('/runs/:runId/model-swap', startModelSwap(deps.getModelSwap, deps.startModelSwap));
  }
  router.use(rejectInvalidPath);
  return router;
}
