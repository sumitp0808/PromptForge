import { useRef, useState } from 'react';
import type { FormEvent } from 'react';

type CaseDraft = { id: string; input: string; expected: string };
type Step = 'suite' | 'run' | 'enqueue';
type Submission =
  | { status: 'ready'; error?: string }
  | { status: 'pending' | 'failed'; step: Step; runId?: string }
  | { status: 'queued'; runId: string };

const steps: Array<{ id: Step; label: string }> = [
  { id: 'suite', label: 'Save eval suite' },
  { id: 'run', label: 'Create run' },
  { id: 'enqueue', label: 'Queue optimization' },
];

const failureMessages: Record<Step, string> = {
  suite: 'Could not save the eval suite. Try submitting again.',
  run: 'Could not create the run. Try submitting again.',
  enqueue: 'Could not queue optimization. Retry enqueue to use the same saved run.',
};

function emptyCase(number: number): CaseDraft {
  return { id: 'case-' + number, input: '', expected: '' };
}

async function post(path: string, body: object): Promise<unknown> {
  const response = await fetch('/api' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error('The request failed');
  return response.json();
}

function returnedId(value: unknown): string {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || !value.id) {
    throw new Error('The response did not include an ID');
  }
  return value.id;
}

function SubmissionStatus({ submission }: { submission: Submission }) {
  const activeIndex = submission.status === 'ready' || submission.status === 'queued'
    ? -1
    : steps.findIndex(({ id }) => id === submission.step);
  const runId = 'runId' in submission ? submission.runId : undefined;

  return (
    <aside className="submission-panel" aria-labelledby="submission-heading">
      <h2 id="submission-heading">Submission</h2>
      <ol className="step-list">
        {steps.map(({ id, label }, index) => {
          const complete = submission.status === 'queued' || index < activeIndex;
          const active = index === activeIndex;
          const state = complete ? 'Done' : active
            ? submission.status === 'failed' ? 'Failed' : 'In progress'
            : 'Waiting';
          return (
            <li key={id} className={complete ? 'step complete' : active ? 'step active' : 'step'}>
              <span className="step-marker" aria-hidden="true">{complete ? '\u2713' : index + 1}</span>
              <span><strong>{label}</strong><span className="step-state">{state}</span></span>
            </li>
          );
        })}
      </ol>
      {runId && (
        <div className="receipt" role="status">
          <strong>{submission.status === 'queued' ? 'Run queued' : 'Run saved'}</strong>
          <span className="receipt-label">Run ID</span>
          <code>{runId}</code>
        </div>
      )}
    </aside>
  );
}

export function App() {
  const [baselinePrompt, setBaselinePrompt] = useState('');
  const [cases, setCases] = useState(() => [emptyCase(1), emptyCase(2)]);
  const [submission, setSubmission] = useState<Submission>({ status: 'ready' });
  const nextCase = useRef(3);
  const inFlight = useRef(false);

  const savedRun = 'runId' in submission ? submission.runId : undefined;
  const pending = submission.status === 'pending';
  const locked = pending || savedRun !== undefined;
  const error = submission.status === 'failed' ? failureMessages[submission.step]
    : submission.status === 'ready' ? submission.error : undefined;

  function updateCase(id: string, field: 'input' | 'expected', value: string) {
    setCases((current) => current.map((item) => item.id === id ? { ...item, [field]: value } : item));
  }

  function addCase() {
    const draft = emptyCase(nextCase.current++);
    setCases((current) => [...current, draft]);
  }

  function newRun() {
    setBaselinePrompt('');
    setCases([emptyCase(1), emptyCase(2)]);
    nextCase.current = 3;
    setSubmission({ status: 'ready' });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || submission.status === 'queued') return;
    if (!savedRun && (!baselinePrompt.trim() || cases.length < 2
      || cases.some(({ input, expected }) => !input.trim() || !expected.trim()))) {
      setSubmission({ status: 'ready', error: 'Enter a baseline prompt and fill in every case input and expected label.' });
      return;
    }

    inFlight.current = true;
    let runId = savedRun;
    let step: Step = 'suite';
    try {
      if (!runId) {
        setSubmission({ status: 'pending', step });
        const suiteId = returnedId(await post('/eval-suites', {
          cases: cases.map((item) => ({ ...item, kind: 'classification' })),
        }));

        step = 'run';
        setSubmission({ status: 'pending', step });
        runId = returnedId(await post('/runs', { suiteId, baselinePrompt }));
      }

      step = 'enqueue';
      setSubmission({ status: 'pending', step, runId });
      await post('/runs/' + encodeURIComponent(runId) + '/optimization', { seed: runId });
      setSubmission({ status: 'queued', runId });
    } catch {
      setSubmission({ status: 'failed', step, runId });
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <>
      <header className="site-header">
        <div className="shell brand">
          <span className="brand-mark" aria-hidden="true"><span /><span /></span>
          <span>PromptForge</span>
        </div>
      </header>
      <main className="shell">
        <div className="page-heading">
          <h1>Queue an optimization run</h1>
          <p>Give PromptForge a baseline prompt and examples of how it should classify inputs.</p>
        </div>
        <div className="workspace">
          <form className="editor" aria-label="Optimization run" onSubmit={submit}>
            <div className="editor-section">
              <h2><label htmlFor="baseline">Baseline prompt</label></h2>
              <p id="baseline-help" className="help">Enter the instructions the model should start with.</p>
              <textarea id="baseline" className="baseline" aria-describedby="baseline-help"
                placeholder="Classify each input and return only the label."
                required disabled={locked} value={baselinePrompt}
                onChange={(event) => setBaselinePrompt(event.target.value)} />
            </div>
            <section className="editor-section" aria-labelledby="cases-heading">
              <div className="section-heading">
                <div>
                  <h2 id="cases-heading">Classification cases</h2>
                  <p className="help">Add at least two examples with their expected labels.</p>
                </div>
                <button type="button" className="button secondary" disabled={locked} onClick={addCase}>
                  <span aria-hidden="true">+</span> Add case
                </button>
              </div>
              <div className="cases">
                {cases.map((item, index) => (
                  <fieldset className="case" key={item.id} aria-labelledby={item.id + '-title'} disabled={locked}>
                    <div className="case-heading">
                      <h3 id={item.id + '-title'}>Case {index + 1}</h3>
                      <button type="button" className="remove" aria-label={'Remove case ' + (index + 1)}
                        disabled={cases.length <= 2}
                        onClick={() => setCases((current) => current.filter(({ id }) => id !== item.id))}>
                        Remove
                      </button>
                    </div>
                    <div className="case-fields">
                      <div>
                        <label htmlFor={item.id + '-input'}>Input</label>
                        <textarea id={item.id + '-input'} placeholder="Enter a case input" required
                          value={item.input} onChange={(event) => updateCase(item.id, 'input', event.target.value)} />
                      </div>
                      <div>
                        <label htmlFor={item.id + '-expected'}>Expected label</label>
                        <input id={item.id + '-expected'} placeholder="e.g. TRUE" required
                          value={item.expected} onChange={(event) => updateCase(item.id, 'expected', event.target.value)} />
                      </div>
                    </div>
                  </fieldset>
                ))}
              </div>
            </section>
            <div className="editor-footer">
              {error && <p className="form-error" role="alert">{error}</p>}
              {submission.status === 'queued' ? (
                <button type="button" className="button secondary" onClick={newRun}>New run</button>
              ) : (
                <button type="submit" className="button primary" disabled={pending}>
                  {pending ? 'Submitting...' : savedRun ? 'Retry enqueue' : 'Queue optimization'}
                  {!pending && <span aria-hidden="true">{'\u2192'}</span>}
                </button>
              )}
            </div>
          </form>
          <SubmissionStatus submission={submission} />
        </div>
      </main>
    </>
  );
}
