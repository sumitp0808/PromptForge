import { useEffect, useRef, useState } from 'react';
import { apiUrl } from './apiUrl.js';
import { CaseFields } from './CaseFields.js';
import { emptyCase, prepareCase } from './caseDraft.js';
import type { CaseDraft, CaseEdits } from './caseDraft.js';

type Suggestion = { draft: CaseDraft; error?: string };

function readSuggestions(value: unknown): Suggestion[] {
  if (!value || typeof value !== 'object' || !('cases' in value)
    || !Array.isArray(value.cases) || value.cases.length > 5) throw new Error('Invalid suggestions');

  return value.cases.map((item: unknown, index: number) => {
    if (!item || typeof item !== 'object' || !('input' in item) || typeof item.input !== 'string'
      || !('kind' in item) || !('expected' in item)) throw new Error('Invalid suggestion');
    const draft: CaseDraft = {
      ...emptyCase(index),
      id: 'suggestion-' + index,
      input: item.input,
      provenance: 'suggested',
    };
    if (item.kind === 'classification' && typeof item.expected === 'string') {
      draft.expectedLabel = item.expected;
    } else if (item.kind === 'extraction') {
      draft.kind = 'extraction';
      draft.expectedJson = JSON.stringify(item.expected, null, 2);
    } else {
      throw new Error('Invalid suggestion');
    }
    if ('error' in prepareCase(draft)) throw new Error('Invalid suggestion');
    return { draft };
  });
}

export function CaseSuggestions({ taskDescription, cases, disabled, onAccept }: {
  taskDescription: string;
  cases: readonly CaseDraft[];
  disabled: boolean;
  onAccept: (draft: CaseDraft) => void;
}) {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [state, setState] = useState<'idle' | 'loading' | 'empty' | 'failed' | 'missing_task'>('idle');
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);

  async function load() {
    if (!taskDescription.trim()) {
      setState('missing_task');
      return;
    }
    if (request.current || suggestions.length) return;

    const controller = new AbortController();
    request.current = controller;
    setState('loading');
    try {
      const examples = cases.flatMap((draft) => {
        const result = prepareCase(draft);
        return 'value' in result ? [result.value] : [];
      });
      const response = await fetch(apiUrl('/eval-suites/suggestions'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskDescription, examples }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('Suggestion request failed');
      const received = readSuggestions(await response.json());
      if (!controller.signal.aborted) {
        setSuggestions(received);
        setState(received.length ? 'idle' : 'empty');
      }
    } catch {
      if (!controller.signal.aborted) setState('failed');
    } finally {
      request.current = undefined;
    }
  }

  function update(id: string, changes: CaseEdits) {
    setSuggestions((current) => current.map((item) =>
      item.draft.id === id ? { draft: { ...item.draft, ...changes } } : item));
  }

  function discard(id: string) {
    setSuggestions((current) => current.filter(({ draft }) => draft.id !== id));
  }

  function accept(draft: CaseDraft) {
    const result = prepareCase(draft);
    if ('error' in result) {
      setSuggestions((current) => current.map((item) =>
        item.draft.id === draft.id ? { draft, error: result.error } : item));
      return;
    }
    onAccept(draft);
    discard(draft.id);
  }

  return (
    <section className="editor-section suggestion-section" aria-labelledby="suggest-heading">
      <div className="section-heading">
        <div>
          <h2 id="suggest-heading">Case suggestions</h2>
          <p className="help">Review suggested cases before adding them. They are used only during optimization.</p>
        </div>
        <button type="button" className="button secondary" onClick={() => void load()}
          disabled={disabled || state === 'loading' || suggestions.length > 0}>
          {state === 'loading' ? 'Suggesting cases...' : 'Suggest cases'}
        </button>
      </div>
      {state === 'empty' && <p role="status" className="help">No cases were suggested.</p>}
      {state === 'missing_task' && <p role="alert" className="form-error">Enter a baseline prompt to describe the task.</p>}
      {state === 'failed' && <p role="alert" className="form-error">Could not suggest cases. Try again.</p>}
      {suggestions.length > 0 && (
        <div className="cases">
          {suggestions.map(({ draft, error }) => (
            <fieldset key={draft.id} className="case" aria-labelledby={draft.id + '-title'} disabled={disabled}>
              <div className="case-heading"><h3 id={draft.id + '-title'}>Suggestion {Number(draft.id.split('-')[1]) + 1}</h3></div>
              <CaseFields draft={draft} error={error} onChange={(changes) => update(draft.id, changes)} />
              <div className="suggestion-actions">
                <button type="button" className="button secondary" onClick={() => discard(draft.id)}>Discard</button>
                <button type="button" className="button primary" onClick={() => accept(draft)}>Accept case</button>
              </div>
            </fieldset>
          ))}
        </div>
      )}
    </section>
  );
}
