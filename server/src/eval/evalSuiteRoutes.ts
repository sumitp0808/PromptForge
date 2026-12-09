import { json, Router } from 'express';
import type { ErrorRequestHandler, Request, Response } from 'express';
import { z } from 'zod';
import type { JsonObject } from '../grading/extractionGrader.js';
import type { EvalSuiteStore } from './evalSuiteStore.js';

const invalidRequest = { error: 'Invalid eval suite request' };

const rejectInvalidJson: ErrorRequestHandler = (_error, _request, response, _next) => {
  response.status(400).json(invalidRequest);
};

function isExtractionAnswer(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;

  const pending: unknown[] = Object.values(value);
  if (pending.length === 0) return false;

  // The input is already parsed JSON. Inspect values without rebuilding objects or their keys.
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === null || typeof item === 'string' || typeof item === 'boolean') continue;
    if (typeof item === 'number' && Number.isFinite(item)) continue;
    if (typeof item !== 'object') return false;
    for (const child of Object.values(item)) {
      pending.push(child);
    }
  }
  return true;
}

const nonblankString = z.string().refine((value) => value.trim().length > 0);
const caseFields = { id: nonblankString, input: z.string() };
const caseSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...caseFields, kind: z.literal('classification'), expected: nonblankString }),
  z.strictObject({ ...caseFields, kind: z.literal('extraction'), expected: z.custom<JsonObject>(isExtractionAnswer) }),
]);
const suiteSchema = z.strictObject({ cases: z.array(caseSchema).min(1) })
  .refine(({ cases }) => new Set(cases.map(({ id }) => id)).size === cases.length);

export function createEvalSuiteRouter(createSuite: EvalSuiteStore['create']) {
  const router = Router();

  router.post('/eval-suites', json(), rejectInvalidJson, async (request: Request, response: Response) => {
    const parsed = suiteSchema.safeParse(request.body);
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

  return router;
}
