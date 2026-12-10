import { useEffect, useState } from 'react';
import { apiUrl } from './apiUrl.js';
import { ModelSwapResult } from './ModelSwapResult.js';
import { RunExportActions } from './RunExportActions.js';

type SplitValues = { optimization: number; heldOut: number };

export type OptimizationScores = {
  baseline: SplitValues;
  winner: SplitValues;
  splitSizes: SplitValues;
  heldOutDifference: number;
};

type PromptState = { kind: 'loading' | 'error' } | { kind: 'ready'; text: string };
const percent = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 2 });
const points = new Intl.NumberFormat('en', { signDisplay: 'exceptZero', maximumFractionDigits: 2 });
const splits = [
  { key: 'optimization', label: 'Optimization' },
  { key: 'heldOut', label: 'Held out' },
] as const;

export function OptimizationResult({ runId, scores }: { runId: string; scores?: OptimizationScores }) {
  const [prompt, setPrompt] = useState<PromptState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [copyFeedback, setCopyFeedback] = useState('');

  useEffect(() => {
    const controller = new AbortController();

    async function load() {
      // Avoid a duplicate request when React replays the effect in development.
      await Promise.resolve();
      if (controller.signal.aborted) return;

      try {
        const response = await fetch(apiUrl(`/runs/${encodeURIComponent(runId)}/result`), {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('Result request failed');
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || !('runId' in data) || data.runId !== runId
          || !('selectedPrompt' in data) || typeof data.selectedPrompt !== 'string') {
          throw new Error('Invalid result response');
        }
        if (!controller.signal.aborted) setPrompt({ kind: 'ready', text: data.selectedPrompt });
      } catch {
        if (!controller.signal.aborted) setPrompt({ kind: 'error' });
      }
    }

    void load();
    return () => controller.abort();
  }, [runId, attempt]);

  function retry() {
    setPrompt({ kind: 'loading' });
    setAttempt((number) => number + 1);
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopyFeedback('Prompt copied.');
    } catch {
      setCopyFeedback('Could not copy the prompt. You can select and copy the text manually.');
    }
  }

  return (
    <>
      <section className="editor status-card run-result" aria-labelledby="comparison-heading">
        <h2 id="comparison-heading">Score comparison</h2>
        {scores ? (
          <>
            <table className="score-table">
              <thead>
                <tr><th scope="col">Split</th><th scope="col">Cases</th><th scope="col">Baseline</th><th scope="col">Winner</th></tr>
              </thead>
              <tbody>
                {splits.map(({ key, label }) => (
                  <tr key={key}>
                    <th scope="row">{label}</th>
                    <td>{scores.splitSizes[key]}</td>
                    <td>{percent.format(scores.baseline[key])}</td>
                    <td>{percent.format(scores.winner[key])}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="score-difference">
              Held-out difference <strong>{points.format(scores.heldOutDifference * 100)} percentage points</strong>
            </p>
          </>
        ) : <p className="help">Score comparison unavailable.</p>}
      </section>
      <section className="editor status-card run-result" aria-labelledby="prompt-heading">
        <div className="prompt-heading">
          <h2 id="prompt-heading">Selected prompt</h2>
          {prompt.kind === 'ready' && (
            <button type="button" className="button secondary" onClick={() => void copy(prompt.text)}>Copy</button>
          )}
        </div>
        {prompt.kind === 'loading' && <p role="status" className="help">Loading selected prompt...</p>}
        {prompt.kind === 'error' && (
          <>
            <p role="alert" className="form-error">Could not load the selected prompt.</p>
            <button type="button" className="button secondary" onClick={retry}>Retry prompt</button>
          </>
        )}
        {prompt.kind === 'ready' && <pre className="selected-prompt">{prompt.text}</pre>}
        {copyFeedback && <p role="status" className="help">{copyFeedback}</p>}
      </section>
      <ModelSwapResult runId={runId} />
      <RunExportActions runId={runId} />
    </>
  );
}
