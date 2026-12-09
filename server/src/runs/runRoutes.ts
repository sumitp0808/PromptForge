import { json, Router } from 'express';
import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import type { EvalSuiteStore } from '../eval/evalSuiteStore.js';
import type { RunStore } from './runStore.js';

type OptimizationRouteDependencies = Pick<RunStore, 'enqueueOptimization' | 'getById'>;

export type RunRouteDependencies = {
  getSuiteById: EvalSuiteStore['getById'];
  createRun: RunStore['create'];
  targetModel: string;
  maxTargetCallsPerRun: number;
  optimization?: OptimizationRouteDependencies;
};

const invalidRequest = { error: 'Invalid run request' };
const persistenceUnavailable = { error: 'Run persistence is unavailable' };
const objectIdSchema = z.string().length(24).regex(/^[0-9a-f]+$/i);

const enqueueSchema = z.strictObject({
  seed: z.union([z.string().refine((seed) => seed.trim().length > 0), z.number().finite()]),
  maxRounds: z.number().int().min(0).max(4).default(4),
});

const rejectInvalidJson: ErrorRequestHandler = (_error, _request, response, _next) => {
  response.status(400).json(invalidRequest);
};

const rejectInvalidPath: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (error instanceof URIError) {
    response.status(400).json(invalidRequest);
  } else {
    next(error);
  }
};

function createEnqueueHandler(deps: OptimizationRouteDependencies): RequestHandler<{ runId: string }> {
  return async (request, response) => {
    const id = objectIdSchema.safeParse(request.params.runId);
    const body = enqueueSchema.safeParse(request.body);
    if (!id.success || !body.success) {
      response.status(400).json(invalidRequest);
      return;
    }

    try {
      const { seed, maxRounds } = body.data;
      const saved = await deps.enqueueOptimization(id.data, seed, maxRounds);
      if (saved) {
        if (!saved.optimizationQueue) {
          response.status(503).json(persistenceUnavailable);
          return;
        }

        response.status(202).json({ runId: saved.id, status: 'queued', enqueuedAt: saved.optimizationQueue.enqueuedAt });
        return;
      }

      const existing = await deps.getById(id.data);
      if (!existing) {
        response.status(404).json({ error: 'Run not found' });
        return;
      }
      response.status(409).json({ error: 'Run cannot be enqueued' });
    } catch {
      response.status(503).json(persistenceUnavailable);
    }
  };
}

export function createRunRouter(deps: RunRouteDependencies) {
  const router = Router();
  const bodySchema = z.strictObject({
    suiteId: objectIdSchema,
    baselinePrompt: z.string().refine((prompt) => prompt.trim().length > 0),
    maxTargetCalls: z.number().int().positive().max(deps.maxTargetCallsPerRun)
      .prefault(deps.maxTargetCallsPerRun),
  });

  router.post('/runs', json(), rejectInvalidJson, async (request: Request, response: Response) => {
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json(invalidRequest);
      return;
    }

    try {
      const suite = await deps.getSuiteById(parsed.data.suiteId);
      if (!suite) {
        response.status(404).json({ error: 'Suite snapshot not found' });
        return;
      }

      const run = await deps.createRun({ ...parsed.data, targetModel: deps.targetModel });
      response.status(201).json(run);
    } catch {
      response.status(503).json(persistenceUnavailable);
    }
  });

  if (deps.optimization) {
    router.post('/runs/:runId/optimization', json(), rejectInvalidJson, createEnqueueHandler(deps.optimization));
    router.use(rejectInvalidPath);
  }

  return router;
}
