import { useEffect, useState } from 'react';
import { apiUrl } from './apiUrl.js';
import { OptimizationResult } from './OptimizationResult.js';
import type { OptimizationScores } from './OptimizationResult.js';

const statusLabels = {
  queued: 'Queued',
  baseline_running: 'Baseline running',
  baseline_completed: 'Baseline completed',
  optimization_running: 'Optimization running',
  optimization_completed: 'Optimization completed',
  failed: 'Failed',
} as const;

type RunStatus = keyof typeof statusLabels;
const terminal = new Set<RunStatus>(['baseline_completed', 'optimization_completed', 'failed']);
const failureCodes = new Set([
  'suite_not_found', 'case_limit_exceeded', 'run_budget_exhausted', 'aborted', 'evaluation_failed', 'worker_interrupted',
]);
const errorKinds = new Set([
  'rate_limited', 'daily_quota_exhausted', 'run_budget_exhausted', 'timeout', 'server_error', 'bad_request',
  'auth', 'safety_blocked', 'aborted', 'unknown',
]);
const phases = new Set(['baseline_scoring', 'meta_proposal', 'variant_scoring', 'held_out_comparison']);

type Usage = {
  vendorAttempts: number;
  cacheHits: number;
  inputTokens: number;
  outputTokens: number;
  attemptsWithoutCompleteUsage: number;
  estimatedCostUsd: number | null;
};

type RunSnapshot = {
  runId: string;
  status: RunStatus;
  failureCode?: string;
  phase?: string;
  errorKind?: string;
  scores?: OptimizationScores;
  usage?: Usage;
};
type Feed = 'connecting' | 'live' | 'reconnecting' | 'closed' | 'failed';
type RunView =
  | { kind: 'loading' | 'missing' | 'error' }
  | { kind: 'ready'; run: RunSnapshot; feed: Feed };

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function knownCode(value: unknown, allowed: Set<string>): string | undefined {
  if (typeof value === 'string' && allowed.has(value)) return value;
}

function readScores(value: unknown): OptimizationScores | undefined {
  const summary = record(value);

  function splitValues(value: unknown) {
    const values = record(value);
    const optimization = values?.optimization;
    const heldOut = values?.heldOut;
    if (typeof optimization === 'number' && Number.isFinite(optimization)
      && typeof heldOut === 'number' && Number.isFinite(heldOut)) {
      return { optimization, heldOut };
    }
  }

  const baseline = splitValues(summary?.baseline);
  const winner = splitValues(summary?.winner);
  const splitSizes = splitValues(summary?.splitSizes);
  const heldOutDifference = summary?.heldOutDifference;
  if (baseline && winner && splitSizes && typeof heldOutDifference === 'number' && Number.isFinite(heldOutDifference)) {
    return { baseline, winner, splitSizes, heldOutDifference };
  }
}

function readUsage(value: unknown): Usage | undefined {
  const usage = record(value);
  if (!usage) return;
  const tokens = record(usage.vendorTokens);
  const { vendorAttempts, cacheHits, attemptsWithoutCompleteUsage, estimatedCostUsd } = usage;
  const inputTokens = tokens?.inputTokens;
  const outputTokens = tokens?.outputTokens;
  const valid = (count: unknown): count is number => typeof count === 'number' && Number.isFinite(count) && count >= 0;
  if (valid(vendorAttempts) && valid(cacheHits) && valid(attemptsWithoutCompleteUsage)
    && valid(inputTokens) && valid(outputTokens)) {
    return {
      vendorAttempts, cacheHits, attemptsWithoutCompleteUsage, inputTokens, outputTokens,
      estimatedCostUsd: valid(estimatedCostUsd) ? estimatedCostUsd : null,
    };
  }
}

function readSnapshot(value: unknown, expectedId: string): RunSnapshot {
  const data = record(value);
  if (!data || typeof data.runId !== 'string' || data.runId.toLowerCase() !== expectedId.toLowerCase()
    || typeof data.status !== 'string' || !Object.hasOwn(statusLabels, data.status)) {
    throw new Error('Invalid run status response');
  }

  const diagnostic = record(data.optimizationFailure);
  return {
    runId: data.runId,
    status: data.status as RunStatus,
    failureCode: knownCode(data.failureCode, failureCodes),
    phase: knownCode(diagnostic?.phase, phases),
    errorKind: knownCode(diagnostic?.errorKind, errorKinds),
    scores: readScores(data.optimizationSummary),
    usage: readUsage(data.accounting),
  };
}

function useRunStatus(runId: string) {
  const [view, setView] = useState<RunView>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  function retry() {
    setAttempt((number) => number + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    const url = apiUrl(`/runs/${encodeURIComponent(runId)}`);
    let stream: EventSource | undefined;

    function closeStream() {
      const current = stream;
      stream = undefined;
      current?.close();
    }

    function stop() {
      controller.abort();
      closeStream();
    }

    function restore(event: PageTransitionEvent) {
      if (event.persisted) setAttempt((number) => number + 1);
    }

    function setFeed(feed: Feed) {
      setView((current) => current.kind === 'ready' ? { ...current, feed } : current);
    }

    function show(run: RunSnapshot, feed: Feed) {
      if (terminal.has(run.status)) {
        closeStream();
        setView({ kind: 'ready', run, feed: 'closed' });
      } else {
        setView({ kind: 'ready', run, feed });
      }
    }

    function subscribe() {
      const source = new EventSource(url + '/events');
      stream = source;
      const current = () => !controller.signal.aborted && stream === source;
      const stopWithError = () => {
        if (!current()) return;
        closeStream();
        setFeed('failed');
      };

      source.addEventListener('open', () => {
        if (current()) setFeed('live');
      });
      source.addEventListener('error', () => {
        if (!current()) return;
        if (source.readyState === EventSource.CLOSED) stopWithError();
        else setFeed('reconnecting');
      });
      source.addEventListener('stream_error', stopWithError);
      source.addEventListener('status', (event) => {
        if (!current()) return;
        try {
          if (!(event instanceof MessageEvent) || typeof event.data !== 'string') throw new Error('Invalid status event');
          show(readSnapshot(JSON.parse(event.data), runId), 'live');
        } catch {
          stopWithError();
        }
      });
    }

    async function load() {
      setView({ kind: 'loading' });
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (response.status === 404) {
          setView({ kind: 'missing' });
          return;
        }
        if (!response.ok) throw new Error('Run status request failed');

        const data: unknown = await response.json();
        if (controller.signal.aborted) return;
        const run = readSnapshot(data, runId);
        show(run, 'connecting');
        if (!terminal.has(run.status)) {
          try {
            subscribe();
          } catch {
            setFeed('failed');
          }
        }
      } catch {
        if (!controller.signal.aborted) setView({ kind: 'error' });
      }
    }

    window.addEventListener('pagehide', stop);
    window.addEventListener('pageshow', restore);
    void load();
    return () => {
      stop();
      window.removeEventListener('pagehide', stop);
      window.removeEventListener('pageshow', restore);
    };
  }, [runId, attempt]);

  return { view, retry };
}

const currency = new Intl.NumberFormat('en', { style: 'currency', currency: 'USD', maximumSignificantDigits: 4 });

function RunUsage({ usage }: { usage: Usage }) {
  return (
    <section className="editor status-card run-result" aria-labelledby="usage-heading">
      <h2 id="usage-heading">Run usage</h2>
      <dl className="diagnostics">
        <div><dt>Vendor attempts</dt><dd>{usage.vendorAttempts}</dd></div>
        <div><dt>Cache hits</dt><dd>{usage.cacheHits}</dd></div>
        <div><dt>Reported vendor input tokens</dt><dd>{usage.inputTokens}</dd></div>
        <div><dt>Reported vendor output tokens</dt><dd>{usage.outputTokens}</dd></div>
        <div><dt>Attempts without complete usage</dt><dd>{usage.attemptsWithoutCompleteUsage}</dd></div>
        {usage.estimatedCostUsd !== null && (
          <div><dt>Estimated cost (USD)</dt><dd>{currency.format(usage.estimatedCostUsd)}</dd></div>
        )}
      </dl>
      {usage.estimatedCostUsd === null && <p className="help">Cost unavailable.</p>}
    </section>
  );
}

export function RunStatusPage({ runId }: { runId: string }) {
  const { view, retry } = useRunStatus(runId);

  return (
    <main className="shell run-status-page">
      <div className="page-heading status-heading">
        <div>
          <h1>Run status</h1>
          <p className="run-identity">Run ID <code>{view.kind === 'ready' ? view.run.runId : runId}</code></p>
        </div>
        <a href="/" className="button secondary">New run</a>
      </div>
      <section className="editor status-card" aria-label="Saved run status">
        {view.kind === 'loading' && <p role="status">Loading run status...</p>}
        {view.kind === 'missing' && <p role="alert">Run not found.</p>}
        {view.kind === 'error' && (
          <>
            <p role="alert" className="form-error">Could not load run status.</p>
            <button type="button" className="button secondary" onClick={retry}>Retry status</button>
          </>
        )}
        {view.kind === 'ready' && (
          <>
            <div className="status-line" role="status">
              <h2>Current status</h2>
              <span className={'status-pill ' + view.run.status}>{statusLabels[view.run.status]}</span>
              {view.feed === 'connecting' && <p className="help">Connecting to live updates...</p>}
              {view.feed === 'live' && <p className="help">Live updates connected.</p>}
              {view.feed === 'reconnecting' && <p className="help">Reconnecting to live updates...</p>}
            </div>
            {view.feed === 'failed' && (
              <div className="feed-error">
                <p role="alert" className="form-error">Live updates stopped. Reload the saved status to reconnect.</p>
                <button type="button" className="button secondary" onClick={retry}>Retry status</button>
              </div>
            )}
            {(view.run.failureCode || view.run.phase || view.run.errorKind) && (
              <dl className="diagnostics">
                {view.run.failureCode && <div><dt>Failure code</dt><dd><code>{view.run.failureCode}</code></dd></div>}
                {view.run.phase && <div><dt>Phase</dt><dd><code>{view.run.phase}</code></dd></div>}
                {view.run.errorKind && <div><dt>Error kind</dt><dd><code>{view.run.errorKind}</code></dd></div>}
              </dl>
            )}
          </>
        )}
      </section>
      {view.kind === 'ready' && view.run.usage && <RunUsage usage={view.run.usage} />}
      {view.kind === 'ready' && view.run.status === 'optimization_completed' && (
        <OptimizationResult key={view.run.runId} runId={view.run.runId} scores={view.run.scores} />
      )}
    </main>
  );
}
