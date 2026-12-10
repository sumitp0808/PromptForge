import { json, Router } from 'express';
import type { ErrorRequestHandler, Request, Response } from 'express';
import type { LlmGateway } from '../llm/llmGateway.js';
import { evalSuiteSchema } from './evalCaseSchema.js';
import type { EvalSuiteStore } from './evalSuiteStore.js';
import { suggestCases, suggestionRequestSchema } from './suggestCases.js';

const invalidRequest = { error: 'Invalid eval suite request' };

const rejectInvalidJson: ErrorRequestHandler = (_error, _request, response, _next) => {
  response.status(400).json(invalidRequest);
};

export function createEvalSuiteRouter(createSuite?: EvalSuiteStore['create'], gateway?: Pick<LlmGateway, 'generateMeta'>) {
  const router = Router();

  if (createSuite) router.post('/eval-suites', json(), rejectInvalidJson, async (request: Request, response: Response) => {
    const parsed = evalSuiteSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json(invalidRequest);
      return;
    }

    try {
      const { id, createdAt } = await createSuite(parsed.data);
      response.status(201).json({ id, createdAt });
    } catch {
      response.status(503).json({ error: 'Eval suite persistence is unavailable' });
    }
  });

  if (gateway) router.post('/eval-suites/suggestions', json(), rejectInvalidJson, async (request: Request, response: Response) => {
    const parsed = suggestionRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json(invalidRequest);
      return;
    }

    const controller = new AbortController();
    const stop = () => controller.abort();
    response.once('close', stop);
    try {
      const cases = await suggestCases(parsed.data, gateway, { signal: controller.signal });
      if (!controller.signal.aborted) response.json({ cases });
    } catch {
      if (!controller.signal.aborted) response.status(503).json({ error: 'Case suggestions are unavailable' });
    } finally {
      response.off('close', stop);
    }
  });

  return router;
}
