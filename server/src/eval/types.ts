import type { JsonObject } from '../grading/extractionGrader.js';
import type { GradeResult } from '../grading/types.js';
import type { LlmUsage } from '../llm/types.js';

export type EvalCase = { id: string; input: string } & (
  | { kind: 'classification'; expected: string }
  | { kind: 'extraction'; expected: JsonObject }
);

export type EvalSuite = { readonly cases: readonly EvalCase[] };

export type EvalCaseResult = GradeResult & {
  id: string;
  output: string;
  model: string;
  usage: LlmUsage;
};

export type EvalResult = {
  score: number;
  cases: EvalCaseResult[];
  // Sum of response usage, including responses served from cache.
  usage: LlmUsage;
};
