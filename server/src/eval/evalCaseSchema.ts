import { z } from 'zod';
import type { JsonObject } from '../grading/extractionGrader.js';

function isExtractionAnswer(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const pending: unknown[] = Object.values(value);
  if (pending.length === 0) return false;

  // Keep own JSON keys intact by validating values without rebuilding objects.
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === null || typeof item === 'string' || typeof item === 'boolean') continue;
    if (typeof item === 'number' && Number.isFinite(item)) continue;
    if (typeof item !== 'object') return false;
    for (const child of Object.values(item)) pending.push(child);
  }
  return true;
}

export const nonblankString = z.string().refine((value) => value.trim().length > 0);
const fields = { input: z.string() };
const classification = { ...fields, kind: z.literal('classification'), expected: nonblankString };
const extraction = { ...fields, kind: z.literal('extraction'), expected: z.custom<JsonObject>(isExtractionAnswer) };

export const suggestedCaseSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...classification, input: nonblankString }),
  z.strictObject({ ...extraction, input: nonblankString }),
]);

const persisted = { id: nonblankString, provenance: z.enum(['manual', 'suggested']).optional() };
const caseSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...persisted, ...classification }),
  z.strictObject({ ...persisted, ...extraction }),
]);

export const uniqueCasesSchema = z.array(caseSchema)
  .refine((cases) => new Set(cases.map(({ id }) => id)).size === cases.length);

export const evalSuiteSchema = z.strictObject({
  cases: uniqueCasesSchema.refine((cases) => cases.length > 0
    && (cases.every(({ provenance }) => provenance !== 'suggested')
      || cases.filter(({ provenance }) => provenance !== 'suggested').length >= 2)),
});
