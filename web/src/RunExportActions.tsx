import { useEffect, useRef, useState } from 'react';
import { apiUrl } from './apiUrl.js';
import { promptDiff } from './promptDiff.js';

type Export = { json: string; baseline: string | null; winner: string | null };

function readExport(json: string, runId: string): Export {
  const data: unknown = JSON.parse(json);
  if (!data || typeof data !== 'object' || !('schemaVersion' in data) || data.schemaVersion !== 1
    || !('runId' in data) || data.runId !== runId) throw new Error('Invalid run export');
  return {
    json,
    baseline: 'baselinePrompt' in data && typeof data.baselinePrompt === 'string' ? data.baselinePrompt : null,
    winner: 'selectedPrompt' in data && typeof data.selectedPrompt === 'string' ? data.selectedPrompt : null,
  };
}

function downloadExport(runId: string, json: string) {
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'promptforge-' + runId + '.json';
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

export function RunExportActions({ runId }: { runId: string }) {
  const [saved, setSaved] = useState<Export>();
  const [compare, setCompare] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);

  async function act(action: 'compare' | 'download') {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setFailed(false);
    try {
      let result = saved;
      if (!result) {
        const response = await fetch(apiUrl(`/runs/${encodeURIComponent(runId)}/export`), { signal: controller.signal });
        if (!response.ok) throw new Error('Run export request failed');
        result = readExport(await response.text(), runId);
      }
      if (controller.signal.aborted) return;
      setSaved(result);
      if (action === 'compare') setCompare(true);
      else downloadExport(runId, result.json);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      request.current = undefined;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return (
    <section className="editor status-card run-result" aria-labelledby="export-heading">
      <h2 id="export-heading">Reproduce this run</h2>
      <div className="export-actions">
        <button type="button" className="button secondary" disabled={pending || compare}
          onClick={() => void act('compare')}>Compare prompts</button>
        <button type="button" className="button secondary" disabled={pending}
          onClick={() => void act('download')}>Download JSON</button>
      </div>
      {pending && <p className="help" role="status">Loading run export...</p>}
      {failed && <p className="form-error" role="alert">Could not open the run export. Try again.</p>}
      {compare && saved && (
        saved.baseline === null || saved.winner === null ? <p className="help">Prompt comparison unavailable.</p>
          : saved.baseline === saved.winner ? <p className="help">The prompt was unchanged.</p>
            : <ol className="prompt-diff" aria-label="Baseline to winner prompt changes">
                {promptDiff(saved.baseline, saved.winner).map(({ kind, text }, index) => (
                  <li key={index} className={kind}>
                    <span aria-label={kind}>{kind === 'removed' ? '\u2212' : kind === 'added' ? '+' : ' '}</span>
                    <span>{text}</span>
                  </li>
                ))}
              </ol>
      )}
    </section>
  );
}
