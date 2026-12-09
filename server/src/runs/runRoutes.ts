import { json, Router } from 'express';
import type { ErrorRequestHandler, Request, Response } from 'express';
import { z } from 'zod';
import type { EvalSuiteStore } from '../eval/evalSuiteStore.js';
import type { RunStore } from './runStore.js';

export type RunRouteDependencies = {
  getSuiteById: EvalSuiteStore['getById'];
  createRun: RunStore['create'];
  targetModel: string;
  maxTargetCallsPerRun: number;
};

const invalidRequest = { error: 'Invalid run request' };

const rejectInvalidJson: ErrorRequestHandler = (_error, _request, response, _next) => {
  response.status(400).json(invalidRequest);
};

export function createRunRouter(deps: RunRouteDependencies) {
  const router = Router();
  const bodySchema = z.strictObject({
    suiteId: z.string().length(24).regex(/^[0-9a-f]+$/i),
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
      response.status(503).json({ error: 'Run persistence is unavailable' });
    }
  });

  return router;
}
