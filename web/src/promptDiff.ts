type DiffLine = { kind: 'removed' | 'added' | 'unchanged'; text: string };

export function promptDiff(baseline: string, winner: string): DiffLine[] {
  const before = baseline.split('\n');
  const after = winner.split('\n');
  const lines: DiffLine[] = [];
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    lines.push({ kind: 'unchanged', text: before[start++] });
  }

  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }

  const removed = before.slice(start, endBefore);
  const added = after.slice(start, endAfter);
  const width = added.length + 1;
  const size = (removed.length + 1) * width;
  // Bound the cost of matching internal lines for large rewrites.
  if (size > 100_000) {
    for (const text of removed) lines.push({ kind: 'removed', text });
    for (const text of added) lines.push({ kind: 'added', text });
  } else {
    const matches = new Uint32Array(size);
    for (let i = removed.length - 1; i >= 0; i--) {
      for (let j = added.length - 1; j >= 0; j--) {
        const k = i * width + j;
        matches[k] = removed[i] === added[j]
          ? 1 + matches[k + width + 1] : Math.max(matches[k + width], matches[k + 1]);
      }
    }

    let i = 0;
    let j = 0;
    while (i < removed.length || j < added.length) {
      const k = i * width + j;
      if (i < removed.length && j < added.length && removed[i] === added[j]) {
        lines.push({ kind: 'unchanged', text: removed[i++] });
        j++;
      } else if (i < removed.length && (j === added.length || matches[k + width] >= matches[k + 1])) {
        lines.push({ kind: 'removed', text: removed[i++] });
      } else {
        lines.push({ kind: 'added', text: added[j++] });
      }
    }
  }

  for (const text of before.slice(endBefore)) lines.push({ kind: 'unchanged', text });
  return lines;
}
