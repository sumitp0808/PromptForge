import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App.js';

const runId = '507f1f77bcf86cd799439012';
const otherRunId = '507f1f77bcf86cd799439013';
const api = '/api/runs/' + runId;

class FakeEventSource extends EventTarget {
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = 0;
  readonly close = vi.fn(() => { this.readyState = FakeEventSource.CLOSED; });

  constructor(readonly url: string) {
    super();
    FakeEventSource.instances.push(this);
  }

  emit(type: string, data?: object) {
    this.dispatchEvent(new MessageEvent(type, { data: data && JSON.stringify(data) }));
  }
}

function setup() {
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('EventSource', FakeEventSource);
  window.history.replaceState(null, '', '/runs/' + runId);
  return fetcher;
}

function snapshot(status: string, id = runId) {
  return { runId: id, status };
}

async function stream() {
  await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
  return FakeEventSource.instances[0];
}

afterEach(() => {
  cleanup();
  FakeEventSource.instances = [];
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('opens a bookmarked run URL and loads the saved status before connecting to events', async () => {
  let resolve!: (value: Response) => void;
  const initial = new Promise<Response>((done) => { resolve = done; });
  const fetcher = setup().mockReturnValueOnce(initial);
  render(<App />);

  expect(screen.getByRole('heading', { name: 'Run status' })).toBeTruthy();
  expect(screen.getByText('Loading run status...')).toBeTruthy();
  expect(screen.getByText(runId)).toBeTruthy();
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(api, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(FakeEventSource.instances).toHaveLength(0);

  resolve(Response.json(snapshot('queued')));
  expect(await screen.findByText('Queued')).toBeTruthy();
  const source = await stream();
  expect(source.url).toBe(api + '/events');
  expect(screen.getByText('Connecting to live updates...')).toBeTruthy();
});

it.each([
  { status: 404, message: 'Run not found.' },
  { status: 503, message: 'Could not load run status.' },
])('handles HTTP $status without opening an event stream', async ({ status, message }) => {
  setup().mockResolvedValueOnce(Response.json({ error: 'private error text' }, { status }));
  render(<App />);

  expect((await screen.findByRole('alert')).textContent).toBe(message);
  expect(screen.queryByText('private error text')).toBeNull();
  expect(FakeEventSource.instances).toHaveLength(0);
});

it('lets a failed initial request reload saved status', async () => {
  const fetcher = setup()
    .mockRejectedValueOnce(new Error('Network unavailable'))
    .mockResolvedValueOnce(Response.json(snapshot('baseline_completed')));
  render(<App />);

  expect((await screen.findByRole('alert')).textContent).toBe('Could not load run status.');
  fireEvent.click(screen.getByRole('button', { name: 'Retry status' }));
  expect(await screen.findByText('Baseline completed')).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(FakeEventSource.instances).toHaveLength(0);
});

it('shows safe failure codes on an already terminal snapshot and never starts a stream', async () => {
  setup().mockResolvedValueOnce(Response.json({
    ...snapshot('failed'),
    failureCode: 'evaluation_failed',
    optimizationFailure: { phase: 'meta_proposal', errorKind: 'timeout', message: 'private exception' },
    baselinePrompt: 'private prompt',
  }));
  render(<App />);

  expect(await screen.findByText('Failed')).toBeTruthy();
  expect(screen.getByText('evaluation_failed')).toBeTruthy();
  expect(screen.getByText('meta_proposal')).toBeTruthy();
  expect(screen.getByText('timeout')).toBeTruthy();
  expect(screen.queryByText('private prompt')).toBeNull();
  expect(screen.queryByText('private exception')).toBeNull();
  expect(FakeEventSource.instances).toHaveLength(0);
});

it('shows reconnecting on a network error and keeps receiving persisted updates', async () => {
  setup().mockResolvedValueOnce(Response.json(snapshot('queued')));
  render(<App />);
  const source = await stream();

  act(() => {
    source.readyState = 1;
    source.emit('open');
    source.emit('status', snapshot('optimization_running'));
  });
  expect(screen.getByText('Optimization running')).toBeTruthy();
  expect(screen.getByText('Live updates connected.')).toBeTruthy();

  act(() => {
    source.readyState = 0;
    source.emit('error');
  });
  expect(screen.getByText('Reconnecting to live updates...')).toBeTruthy();
  expect(screen.getByText('Optimization running')).toBeTruthy();
  expect(source.close).not.toHaveBeenCalled();
  act(() => {
    source.readyState = 1;
    source.emit('open');
  });
  expect(screen.queryByText('Reconnecting to live updates...')).toBeNull();
  expect(screen.getByText('Live updates connected.')).toBeTruthy();
});

it.each([
  { status: 'baseline_completed', label: 'Baseline completed' },
  { status: 'failed', label: 'Failed' },
])('applies a $status event and closes the stream exactly once', async ({ status, label }) => {
  setup().mockResolvedValueOnce(Response.json(snapshot('queued')));
  const page = render(<App />);
  const source = await stream();

  act(() => source.emit('status', snapshot(status)));
  expect(screen.getByText(label)).toBeTruthy();
  expect(source.close).toHaveBeenCalledOnce();
  act(() => source.emit('status', snapshot('queued')));
  expect(screen.queryByText('Queued')).toBeNull();
  page.unmount();
  expect(source.close).toHaveBeenCalledOnce();
});

it('reloads status before opening a new stream after stream_error', async () => {
  let resolve!: (value: Response) => void;
  const refreshed = new Promise<Response>((done) => { resolve = done; });
  const fetcher = setup().mockResolvedValueOnce(Response.json(snapshot('queued'))).mockReturnValueOnce(refreshed);
  render(<App />);
  const first = await stream();

  act(() => first.emit('stream_error', { error: 'private database detail' }));
  expect(first.close).toHaveBeenCalledOnce();
  expect(screen.getByText('Queued')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('Live updates stopped');
  expect(screen.queryByText('private database detail')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Retry status' }));
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, api]);
  expect(FakeEventSource.instances).toHaveLength(1);
  expect(screen.getByText('Loading run status...')).toBeTruthy();
  resolve(Response.json(snapshot('optimization_running')));
  expect(await screen.findByText('Optimization running')).toBeTruthy();
  expect(FakeEventSource.instances).toHaveLength(2);
  expect(FakeEventSource.instances[1].url).toBe(api + '/events');

  act(() => first.emit('status', snapshot('failed')));
  expect(screen.queryByText('Failed')).toBeNull();
});

it('closes the old stream on navigation and ignores subsequent old events', async () => {
  setup().mockResolvedValueOnce(Response.json(snapshot('queued')))
    .mockResolvedValueOnce(Response.json(snapshot('baseline_completed', otherRunId)));
  const page = render(<App />);
  const first = await stream();

  window.history.replaceState(null, '', '/runs/' + otherRunId);
  page.rerender(<App />);
  expect(await screen.findByText('Baseline completed')).toBeTruthy();
  expect(first.close).toHaveBeenCalledOnce();

  act(() => first.emit('status', snapshot('failed')));
  expect(screen.getByText(otherRunId)).toBeTruthy();
  expect(screen.queryByText('Failed')).toBeNull();
  expect(FakeEventSource.instances).toHaveLength(1);
});

it('cancels a pending fetch on navigation and ignores a response that arrives late', async () => {
  let resolve!: (value: Response) => void;
  const first = new Promise<Response>((done) => { resolve = done; });
  const fetcher = setup().mockReturnValueOnce(first)
    .mockResolvedValueOnce(Response.json(snapshot('baseline_completed', otherRunId)));
  const page = render(<App />);
  const signal = fetcher.mock.calls[0][1]?.signal;

  window.history.replaceState(null, '', '/runs/' + otherRunId);
  page.rerender(<App />);
  expect(await screen.findByText('Baseline completed')).toBeTruthy();
  expect(signal?.aborted).toBe(true);

  await act(async () => { resolve(Response.json(snapshot('queued'))); });
  expect(screen.queryByText('Queued')).toBeNull();
  expect(FakeEventSource.instances).toHaveLength(0);
});

it('closes the stream when the browser leaves the page', async () => {
  setup().mockResolvedValueOnce(Response.json(snapshot('queued')));
  render(<App />);
  const source = await stream();

  fireEvent(window, new Event('pagehide'));
  expect(source.close).toHaveBeenCalledOnce();
  act(() => source.emit('status', snapshot('failed')));
  expect(screen.queryByText('Failed')).toBeNull();
});


function completed(heldOutDifference: number) {
  return {
    ...snapshot('optimization_completed'),
    optimizationSummary: {
      baseline: { optimization: 0.375, heldOut: 0.5 },
      winner: { optimization: 0.875, heldOut: 0.5 + heldOutDifference },
      splitSizes: { optimization: 8, heldOut: 4 },
      heldOutDifference,
      selectedPrompt: 'Ignore prompts sent in status',
    },
  };
}

it.each([
  { difference: -0.5, winner: '0%', points: '-50' },
  { difference: 0, winner: '50%', points: '0' },
  { difference: 0.25, winner: '75%', points: '+25' },
])('shows both splits and a held-out difference of $points percentage points', async ({ difference, winner, points }) => {
  const fetcher = setup().mockResolvedValueOnce(Response.json(completed(difference)))
    .mockResolvedValueOnce(Response.json({ runId, selectedPrompt: 'Use the chosen labels.' }));
  render(<App />);

  expect(await screen.findByText('Use the chosen labels.')).toBeTruthy();
  const table = screen.getByRole('table');
  expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent))
    .toEqual(['Split', 'Cases', 'Baseline', 'Winner']);
  expect(within(table).getByRole('row', { name: 'Optimization 8 37.5% 87.5%' })).toBeTruthy();
  expect(within(table).getByRole('row', { name: 'Held out 4 50% ' + winner })).toBeTruthy();
  expect(screen.getByText(points + ' percentage points')).toBeTruthy();
  expect(screen.queryByText('Ignore prompts sent in status')).toBeNull();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, api + '/result']);
  expect(FakeEventSource.instances).toHaveLength(0);
});

it('fetches the selected prompt once after an SSE completion and shows scores while waiting', async () => {
  let resolve!: (value: Response) => void;
  const result = new Promise<Response>((done) => { resolve = done; });
  const fetcher = setup()
    .mockResolvedValueOnce(Response.json(snapshot('optimization_running')))
    .mockReturnValueOnce(result);
  render(<App />);
  const source = await stream();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api]);

  act(() => {
    source.emit('status', completed(-0.5));
    source.emit('status', completed(-0.5));
  });

  expect(source.close).toHaveBeenCalledOnce();
  expect(screen.getByRole('table')).toBeTruthy();
  expect(screen.getByText('Loading selected prompt...')).toBeTruthy();
  expect(screen.queryByText('Ignore prompts sent in status')).toBeNull();
  await waitFor(() => expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, api + '/result']));
  resolve(Response.json({ runId, selectedPrompt: 'Prompt from the result endpoint.' }));
  expect(await screen.findByText('Prompt from the result endpoint.')).toBeTruthy();
});

it('keeps the scores on prompt failure, retries only the result, and copies the exact prompt text', async () => {
  const selectedPrompt = '  Answer only with a label.\nUse the expected case.\n';
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

  try {
    const fetcher = setup().mockResolvedValueOnce(Response.json(completed(0)))
      .mockResolvedValueOnce(Response.json({ error: 'private database detail' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ runId, selectedPrompt }));
    render(<App />);

    expect((await screen.findByRole('alert')).textContent).toBe('Could not load the selected prompt.');
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.queryByText('private database detail')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry prompt' }));

    const copy = await screen.findByRole('button', { name: 'Copy' });
    expect(screen.getByText('Answer only with a label. Use the expected case.').textContent).toBe(selectedPrompt);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, api + '/result', api + '/result']);
    fireEvent.click(copy);
    expect(await screen.findByText('Prompt copied.')).toBeTruthy();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(selectedPrompt);
  } finally {
    if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});


it('compares the prompts and downloads the same versioned JSON export', async () => {
  const exportData = {
    schemaVersion: 1, runId, baselinePrompt: 'Shared opening\nOld instruction\nShared ending',
    selectedPrompt: 'Shared opening\nNew instruction\nShared ending',
    suite: { cases: [{ id: 'a', input: 'Case content', provenance: 'manual' }] },
  };
  const exportJson = JSON.stringify(exportData);
  const fetcher = setup().mockResolvedValueOnce(Response.json(completed(0)))
    .mockResolvedValueOnce(Response.json({ runId, selectedPrompt: exportData.selectedPrompt }))
    .mockResolvedValueOnce(new Response(exportJson));
  const createObjectURL = vi.fn<(blob: Blob) => string>().mockReturnValue('blob:run-export');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = createObjectURL;
    static revokeObjectURL = revokeObjectURL;
  });
  const links: Array<{ href: string; name: string }> = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    links.push({ href: this.href, name: this.download });
  });

  try {
    render(<App />);
    const compare = await screen.findByRole('button', { name: 'Compare prompts' });
    await screen.findByRole('button', { name: 'Copy' });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, api + '/result']);
    fireEvent.click(compare);
    const changes = within(await screen.findByRole('list', { name: 'Baseline to winner prompt changes' }));
    expect(changes.getAllByRole('listitem').map((line) => line.className))
      .toEqual(['unchanged', 'removed', 'added', 'unchanged']);
    expect(changes.getByText('Old instruction')).toBeTruthy();
    expect(changes.getByText('New instruction')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Download JSON' }));
    expect(links).toEqual([{ href: 'blob:run-export', name: 'promptforge-' + runId + '.json' }]);
    const blob = createObjectURL.mock.calls[0][0];
    expect(blob.type).toBe('application/json');
    const downloaded = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsText(blob);
    });
    expect(downloaded).toBe(exportJson);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, api + '/result', api + '/export']);
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:run-export'));
  } finally {
    click.mockRestore();
  }
});

it('starts a model swap with one click and shows a negative held-out difference', async () => {
  const fetcher = setup().mockResolvedValueOnce(Response.json(completed(0)))
    .mockResolvedValueOnce(Response.json({ runId, selectedPrompt: 'Saved prompt' }))
    .mockResolvedValueOnce(Response.json({
      runId, originalModel: 'original', swapModel: 'swap', originalScore: 1, swapScore: 0.5, caseCount: 2, difference: -0.5,
    }));
  render(<App />);
  const comparison = within(await screen.findByRole('region', { name: 'Model comparison' }));
  await screen.findByText('Saved prompt');
  expect(fetcher.mock.calls.every(([url]) => url !== api + '/model-swap')).toBe(true);

  fireEvent.click(comparison.getByRole('button', { name: 'Compare models' }));
  expect(await comparison.findByText('original (original)')).toBeTruthy();
  expect(comparison.getByRole('row', { name: 'swap (swap) 50%' })).toBeTruthy();
  expect(comparison.getByText('2 held-out cases · -50 percentage points')).toBeTruthy();
  expect(fetcher.mock.calls.filter(([url]) => url === api + '/model-swap')).toEqual([
    [api + '/model-swap', expect.objectContaining({ method: 'POST', body: '{}' })],
  ]);
});

it.each([null, 0.00125])('shows reported vendor usage and accounts for unknown cost (%s)', async (estimatedCostUsd) => {
  setup().mockResolvedValueOnce(Response.json({
    ...snapshot('failed'), accounting: {
      vendorAttempts: 4, cacheHits: 2, vendorTokens: { inputTokens: 113, outputTokens: 16 },
      attemptsWithoutCompleteUsage: estimatedCostUsd === null ? 1 : 0, estimatedCostUsd,
    },
  }));
  render(<App />);
  const usage = within(await screen.findByRole('region', { name: 'Run usage' }));
  expect(usage.getByText('Vendor attempts')).toBeTruthy();
  expect(usage.getByText('Cache hits')).toBeTruthy();
  expect(usage.getByText('113')).toBeTruthy();
  expect(usage.getByText('16')).toBeTruthy();
  if (estimatedCostUsd === null) {
    expect(usage.getByText('Cost unavailable.')).toBeTruthy();
    expect(usage.queryByText('Estimated cost (USD)')).toBeNull();
  } else {
    expect(usage.getByText('$0.00125')).toBeTruthy();
  }
});
