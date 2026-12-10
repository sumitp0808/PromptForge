import { createHash } from 'node:crypto';
import type { EvalSuite } from './types.js';

export function splitEvalSuite(suite: EvalSuite, seed: string | number): { optimization: EvalSuite; heldOut: EvalSuite } {
  const { cases } = suite;
  const manualIds = cases.filter(({ provenance }) => provenance !== 'suggested').map(({ id }) => id);
  if (manualIds.length < 2) throw new Error('An eval split requires at least two manual cases.');

  const ids = new Set(cases.map(({ id }) => id));
  if (ids.size !== cases.length) throw new Error('An eval split requires unique case IDs.');

  const ranked = manualIds.map((id) => ({
    id,
    rank: createHash('sha256').update(JSON.stringify([typeof seed, String(seed), id])).digest(),
  }));
  ranked.sort((a, b) => {
    const order = a.rank.compare(b.rank);
    if (order !== 0 || a.id === b.id) return order;
    return a.id < b.id ? -1 : 1;
  });

  const heldOutCount = Math.max(1, Math.round(manualIds.length / 3));
  const heldOutIds = new Set(ranked.slice(0, heldOutCount).map(({ id }) => id));

  return {
    optimization: { cases: cases.filter(({ id }) => !heldOutIds.has(id)) },
    heldOut: { cases: cases.filter(({ id }) => heldOutIds.has(id)) },
  };
}
