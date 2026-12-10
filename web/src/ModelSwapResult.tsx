import { useEffect, useRef, useState } from 'react';
import { apiUrl } from './apiUrl.js';

type Comparison = {
  originalModel: string;
  swapModel: string;
  originalScore: number;
  swapScore: number;
  caseCount: number;
  difference: number;
};

type View = { kind: 'idle' | 'loading' | 'running' } | { kind: 'error'; message: string }
  | { kind: 'ready'; comparison: Comparison };

const percent = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 2 });
const points = new Intl.NumberFormat('en', { signDisplay: 'exceptZero', maximumFractionDigits: 2 });

function readComparison(value: unknown, expectedId: string): Comparison {
  if (!value || typeof value !== 'object') throw new Error('Invalid model-swap response');
  const { runId, originalModel, swapModel, originalScore, swapScore, caseCount, difference } = value as Record<string, unknown>;
  if (runId !== expectedId || typeof originalModel !== 'string' || typeof swapModel !== 'string'
    || typeof originalScore !== 'number' || !(originalScore >= 0 && originalScore <= 1)
    || typeof swapScore !== 'number' || !(swapScore >= 0 && swapScore <= 1)
    || typeof caseCount !== 'number' || !Number.isSafeInteger(caseCount) || caseCount <= 0
    || typeof difference !== 'number' || !(difference >= -1 && difference <= 1)) {
    throw new Error('Invalid model-swap response');
  }
  return { originalModel, swapModel, originalScore, swapScore, caseCount, difference };
}

export function ModelSwapResult({ runId }: { runId: string }) {
  const [view, setView] = useState<View>({ kind: 'idle' });
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);

  async function load() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setView({ kind: 'loading' });
    try {
      const response = await fetch(apiUrl(`/runs/${encodeURIComponent(runId)}/model-swap`), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (response.status === 409 && data?.error === 'comparison_in_progress') {
        setView({ kind: 'running' });
        return;
      }
      if (response.status === 503 && (data?.kind === 'server_error' || data?.kind === 'timeout')) {
        setView({ kind: 'error', message: 'The swap model is temporarily unavailable. Try again in a moment.' });
        return;
      }
      if (response.status === 409 && data?.error === 'held_out_metadata_unavailable') {
        setView({ kind: 'error', message: 'This run is missing the held-out case information needed for a comparison.' });
        return;
      }
      if (!response.ok) throw new Error('Model-swap request failed');
      const comparison = readComparison(data, runId.toLowerCase());
      if (!controller.signal.aborted) setView({ kind: 'ready', comparison });
    } catch {
      if (!controller.signal.aborted) setView({ kind: 'error', message: 'Could not generate the model comparison.' });
    } finally {
      request.current = undefined;
    }
  }

  const button = view.kind === 'running' ? 'Check again' : view.kind === 'error' ? 'Try again' : 'Compare models';
  return (
    <section className="editor status-card run-result" aria-labelledby="model-swap-heading">
      <h2 id="model-swap-heading">Model comparison</h2>
      {view.kind === 'ready' ? (
        <>
          <table className="score-table">
            <thead><tr><th scope="col">Model</th><th scope="col">Held-out score</th></tr></thead>
            <tbody>
              <tr><th scope="row">{view.comparison.originalModel} (original)</th><td>{percent.format(view.comparison.originalScore)}</td></tr>
              <tr><th scope="row">{view.comparison.swapModel} (swap)</th><td>{percent.format(view.comparison.swapScore)}</td></tr>
            </tbody>
          </table>
          <p className="score-difference">
            {view.comparison.caseCount} held-out {view.comparison.caseCount === 1 ? 'case' : 'cases'}
            {' · '}{points.format(view.comparison.difference * 100)} percentage points
          </p>
        </>
      ) : (
        <>
          {view.kind === 'loading' && <p className="help" role="status">Checking model comparison...</p>}
          {view.kind === 'running' && <p className="help" role="status">A model comparison is already in progress.</p>}
          {view.kind === 'error' && <p className="form-error" role="alert">{view.message}</p>}
          <div className="export-actions">
            <button type="button" className="button secondary" disabled={view.kind === 'loading'} onClick={() => void load()}>
              {button}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
