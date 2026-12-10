import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { apiUrl } from './apiUrl.js';
import { RunStatusPage } from './RunStatusPage.js';
import { CaseFields } from './CaseFields.js';
import { CaseSuggestions } from './CaseSuggestions.js';
import { emptyCase, prepareCase } from './caseDraft.js';
import type { CaseDraft, CaseEdits, PreparedCase } from './caseDraft.js';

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

async function post(path: `/${string}`, body: object): Promise<unknown> {
  const response = await fetch(apiUrl(path), {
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
          {submission.status === 'queued' && (
            <a className="receipt-link" href={'/runs/' + encodeURIComponent(runId)}>View run status</a>
          )}
        </div>
      )}
    </aside>
  );
}

export function App() {
  const demo = document.documentElement.dataset.demo === 'true';
  const match = /^\/runs\/([^/]+)\/?$/.exec(window.location.pathname);
  let runId = match?.[1];
  if (runId) {
    try {
      runId = decodeURIComponent(runId);
    } catch {
      // Keep malformed IDs visible so the API can reject them.
    }
  }

  return (
    <>
      <header className="site-header">
        <div className="shell brand">
          <span className="brand-mark" aria-hidden="true"><span /><span /></span>
          <span>PromptForge</span>
          {demo && <span className="help">Demo · simulated model responses</span>}
        </div>
      </header>
      {runId ? <RunStatusPage key={runId} runId={runId} /> : <RunSubmission demo={demo} />}
    </>
  );
}

function initialCases(demo: boolean): CaseDraft[] {
  return demo ? [
    { ...emptyCase(1), input: 'I was charged twice for the same invoice.', expectedLabel: 'Billing' },
    { ...emptyCase(2), input: 'I forgot my password and cannot sign in.', expectedLabel: 'Access' },
    { ...emptyCase(3), input: 'Please send me this month’s invoice.', expectedLabel: 'Billing' },
    { ...emptyCase(4), input: 'My sign-in link has stopped working.', expectedLabel: 'Access' },
  ] : [emptyCase(1), emptyCase(2)];
}

function RunSubmission({ demo }: { demo: boolean }) {
  const initialPrompt = demo ? 'Classify the support request. Return one label: Billing, Access, or Other.' : '';
  const [baselinePrompt, setBaselinePrompt] = useState(initialPrompt);
  const [cases, setCases] = useState(() => initialCases(demo));
  const [extractionErrors, setExtractionErrors] = useState(new Map<string, string>());
  const [submission, setSubmission] = useState<Submission>({ status: 'ready' });
  const nextCase = useRef(demo ? 5 : 3);
  const inFlight = useRef(false);

  const savedRun = 'runId' in submission ? submission.runId : undefined;
  const pending = submission.status === 'pending';
  const manualCount = cases.filter(({ provenance }) => provenance === 'manual').length;
  const locked = pending || savedRun !== undefined;
  const error = submission.status === 'failed' ? failureMessages[submission.step]
    : submission.status === 'ready' ? submission.error : undefined;

  function clearExtractionError(id: string) {
    setExtractionErrors((current) => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }

  function updateCase(id: string, changes: CaseEdits) {
    setCases((current) => current.map((item) => item.id === id ? { ...item, ...changes } : item));
    if (changes.kind !== undefined || changes.expectedJson !== undefined) clearExtractionError(id);
  }

  function removeCase(id: string) {
    setCases((current) => current.filter((item) => item.id !== id));
    clearExtractionError(id);
  }

  function addCase() {
    const draft = emptyCase(nextCase.current++);
    setCases((current) => [...current, draft]);
  }

  function acceptSuggestion(draft: CaseDraft) {
    const id = 'case-' + nextCase.current++;
    setCases((current) => [...current, { ...draft, id, provenance: 'suggested' }]);
  }

  function newRun() {
    setBaselinePrompt(initialPrompt);
    setCases(initialCases(demo));
    setExtractionErrors(new Map());
    nextCase.current = demo ? 5 : 3;
    setSubmission({ status: 'ready' });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || submission.status === 'queued') return;
    const suiteCases: PreparedCase[] = [];
    if (!savedRun) {
      const caseErrors = new Map<string, string>();
      for (const draft of cases) {
        const parsed = prepareCase(draft);
        if ('value' in parsed) suiteCases.push(parsed.value);
        else if (draft.kind === 'extraction') caseErrors.set(draft.id, parsed.error);
      }
      setExtractionErrors(caseErrors);

      const missingFields = !baselinePrompt.trim() || manualCount < 2 || cases.some(({ input, kind, expectedLabel }) =>
        !input.trim() || (kind === 'classification' && !expectedLabel.trim()));
      if (missingFields || caseErrors.size > 0) {
        setSubmission({
          status: 'ready',
          error: missingFields ? 'Enter a baseline prompt, every case input, and an expected label for each classification case.' : undefined,
        });
        return;
      }
    }

    inFlight.current = true;
    let runId = savedRun;
    let step: Step = 'suite';
    try {
      if (!runId) {
        setSubmission({ status: 'pending', step });
        const suiteId = returnedId(await post('/eval-suites', { cases: suiteCases }));

        step = 'run';
        setSubmission({ status: 'pending', step });
        runId = returnedId(await post('/runs', { suiteId, baselinePrompt }));
      }

      step = 'enqueue';
      setSubmission({ status: 'pending', step, runId });
      await post(`/runs/${encodeURIComponent(runId)}/optimization`, { seed: runId });
      setSubmission({ status: 'queued', runId });
    } catch {
      setSubmission({ status: 'failed', step, runId });
    } finally {
      inFlight.current = false;
    }
  }

  return (
      <main className="shell">
        <div className="page-heading">
          <h1>Queue an optimization run</h1>
          <p>Give PromptForge a baseline prompt and examples of the responses it should produce.</p>
        </div>
        <div className="workspace">
          <form className="editor" aria-label="Optimization run" onSubmit={submit} noValidate>
            <div className="editor-section">
              <h2><label htmlFor="baseline">Baseline prompt</label></h2>
              <p id="baseline-help" className="help">Enter the instructions the model should start with.</p>
              <textarea id="baseline" className="baseline" aria-describedby="baseline-help"
                placeholder="Describe the task and the expected response format."
                required disabled={locked} value={baselinePrompt}
                onChange={(event) => setBaselinePrompt(event.target.value)} />
            </div>
            <section className="editor-section" aria-labelledby="cases-heading">
              <div className="section-heading">
                <div>
                  <h2 id="cases-heading">Eval cases</h2>
                  <p className="help">Add at least two manual examples with their expected answers.</p>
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
                      {item.provenance === 'suggested' && <span className="case-provenance">Suggested · Optimization only</span>}
                      <button type="button" className="remove" aria-label={'Remove case ' + (index + 1)}
                        disabled={item.provenance === 'manual' && manualCount <= 2}
                        onClick={() => removeCase(item.id)}>
                        Remove
                      </button>
                    </div>
                    <CaseFields draft={item} error={extractionErrors.get(item.id)}
                      onChange={(changes) => updateCase(item.id, changes)} />
                  </fieldset>
                ))}
              </div>
            </section>
            {!savedRun && (
              <CaseSuggestions taskDescription={baselinePrompt} cases={cases} disabled={pending} onAccept={acceptSuggestion} />
            )}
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
  );
}
