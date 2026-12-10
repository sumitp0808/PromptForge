import type { CaseDraft, CaseEdits } from './caseDraft.js';

export function CaseFields({ draft, error, onChange }: {
  draft: CaseDraft;
  error?: string;
  onChange: (changes: CaseEdits) => void;
}) {
  const { id, kind, input, expectedLabel, expectedJson } = draft;
  return (
    <div className="case-fields">
      <div className="case-kind">
        <label htmlFor={id + '-kind'}>Case type</label>
        <select id={id + '-kind'} value={kind} onChange={(event) => {
          onChange({ kind: event.target.value === 'extraction' ? 'extraction' : 'classification' });
        }}>
          <option value="classification">Classification</option>
          <option value="extraction">Structured extraction</option>
        </select>
      </div>
      <div>
        <label htmlFor={id + '-input'}>Input</label>
        <textarea id={id + '-input'} placeholder="Enter a case input" required
          value={input} onChange={(event) => onChange({ input: event.target.value })} />
      </div>
      {kind === 'classification' ? (
        <div>
          <label htmlFor={id + '-expected'}>Expected label</label>
          <input id={id + '-expected'} placeholder="e.g. TRUE" required
            value={expectedLabel} onChange={(event) => onChange({ expectedLabel: event.target.value })} />
        </div>
      ) : (
        <div>
          <label htmlFor={id + '-expected'}>Expected JSON object</label>
          <textarea id={id + '-expected'} className="expected-json" required
            placeholder={'{"name":"Ada"}'} spellCheck={false}
            aria-invalid={error ? true : undefined} aria-describedby={error ? id + '-error' : undefined}
            value={expectedJson} onChange={(event) => onChange({ expectedJson: event.target.value })} />
        </div>
      )}
      {error && <p id={id + '-error'} className="form-error case-error" role="alert">{error}</p>}
    </div>
  );
}
