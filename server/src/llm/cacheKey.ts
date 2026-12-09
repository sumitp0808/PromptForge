import { createHash } from 'node:crypto';
import type { LlmRequest } from './types.js';

function numberKey(value: number | undefined): string | null {
  if (value === undefined) return null;
  return Object.is(value, -0) ? '-0' : String(value);
}

export function cacheKey(namespace: string, req: LlmRequest): string {
  const fields = [
    'llm-response-v1',
    namespace,
    req.model,
    req.prompt,
    req.system ?? null,
    numberKey(req.temperature),
    numberKey(req.maxOutputTokens),
    req.responseFormat ?? null,
  ];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
