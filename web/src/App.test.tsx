import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App.js';

const suiteId = '507f1f77bcf86cd799439011';
const runId = '507f1f77bcf86cd799439012';
const baselinePrompt = '  Return only TRUE or FALSE.  ';
const cases = [
  { id: 'case-1', input: '  2 + 2 = 4  ', expected: ' TRUE ', kind: 'classification' },
  { id: 'case-2', input: '3 + 3 = 7', expected: 'FALSE', kind: 'classification' },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup() {
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetcher);
  render(<App />);
  return fetcher;
}

function fillForm() {
  fireEvent.change(screen.getByLabelText('Baseline prompt'), { target: { value: baselinePrompt } });
  cases.forEach(({ input, expected }, index) => {
    const card = within(screen.getByRole('group', { name: 'Case ' + (index + 1) }));
    fireEvent.change(card.getByLabelText('Input'), { target: { value: input } });
    fireEvent.change(card.getByLabelText('Expected label'), { target: { value: expected } });
  });
}

function sentRequests(fetcher: ReturnType<typeof setup>) {
  return fetcher.mock.calls.map(([url, init]) => ({
    url,
    method: init?.method,
    body: JSON.parse(String(init?.body)),
  }));
}

it('saves the suite, creates the run, and queues it using the returned IDs', async () => {
  const fetcher = setup()
    .mockResolvedValueOnce(Response.json({ id: suiteId }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ id: runId, status: 'queued' }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ runId, status: 'queued' }, { status: 202 }));
  fillForm();

  fireEvent.click(screen.getByRole('button', { name: 'Queue optimization' }));

  expect(await screen.findByText('Run queued')).toBeTruthy();
  expect(screen.getByText(runId)).toBeTruthy();
  expect(sentRequests(fetcher)).toEqual([
    { url: '/api/eval-suites', method: 'POST', body: { cases } },
    { url: '/api/runs', method: 'POST', body: { suiteId, baselinePrompt } },
    { url: '/api/runs/' + runId + '/optimization', method: 'POST', body: { seed: runId } },
  ]);
});

it('retries only enqueueing after creating a saved run and seeing an enqueue failure', async () => {
  const fetcher = setup()
    .mockResolvedValueOnce(Response.json({ id: suiteId }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ id: runId, status: 'queued' }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ error: 'Run persistence is unavailable' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ runId, status: 'queued' }, { status: 202 }));
  fillForm();
  fireEvent.click(screen.getByRole('button', { name: 'Queue optimization' }));

  expect((await screen.findByRole('alert')).textContent).toContain('Could not queue optimization');
  expect(screen.getByText('Run saved')).toBeTruthy();
  expect(screen.getByText(runId)).toBeTruthy();
  expect(screen.queryByText('Run queued')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Retry enqueue' }));
  expect(await screen.findByText('Run queued')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(sentRequests(fetcher).map(({ url }) => url)).toEqual([
    '/api/eval-suites', '/api/runs', '/api/runs/' + runId + '/optimization', '/api/runs/' + runId + '/optimization',
  ]);
  expect(sentRequests(fetcher)[3]).toEqual(sentRequests(fetcher)[2]);
});

it('disables controls and ignores a duplicate submit while the first request is pending', async () => {
  let resolveSuite!: (value: Response) => void;
  const suiteResponse = new Promise<Response>((resolve) => { resolveSuite = resolve; });
  const fetcher = setup()
    .mockReturnValueOnce(suiteResponse)
    .mockResolvedValueOnce(Response.json({ id: runId }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ runId }, { status: 202 }));
  fillForm();

  const form = screen.getByRole('form', { name: 'Optimization run' });
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect((screen.getByRole<HTMLButtonElement>('button', { name: 'Submitting...' })).disabled).toBe(true);
  expect((screen.getByRole<HTMLButtonElement>('button', { name: 'Add case' })).disabled).toBe(true);

  resolveSuite(Response.json({ id: suiteId }, { status: 201 }));
  expect(await screen.findByText('Run queued')).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it.each([
  { failedStep: 'save the eval suite', calls: 1 },
  { failedStep: 'create the run', calls: 2 },
])('shows when it could not $failedStep and stops the sequence', async ({ failedStep, calls }) => {
  const fetcher = setup();
  if (calls > 1) fetcher.mockResolvedValueOnce(Response.json({ id: suiteId }, { status: 201 }));
  fetcher.mockRejectedValueOnce(new Error('Network unavailable'));
  fillForm();
  fireEvent.click(screen.getByRole('button', { name: 'Queue optimization' }));

  expect((await screen.findByRole('alert')).textContent).toContain('Could not ' + failedStep);
  expect(fetcher).toHaveBeenCalledTimes(calls);
  expect(screen.queryByRole('button', { name: 'Retry enqueue' })).toBeNull();
});

it('adds and removes cases while keeping at least two', () => {
  const fetcher = setup();
  expect(screen.getAllByRole('group')).toHaveLength(2);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Remove case 1' }).disabled).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'Add case' }));
  expect(screen.getAllByRole('group')).toHaveLength(3);
  fireEvent.click(screen.getByRole('button', { name: 'Remove case 3' }));
  expect(screen.getAllByRole('group')).toHaveLength(2);
  expect(fetcher).not.toHaveBeenCalled();
});

it('blocks a whitespace-only case before making any request', () => {
  const fetcher = setup();
  fillForm();
  const card = within(screen.getByRole('group', { name: 'Case 2' }));
  fireEvent.change(card.getByLabelText('Expected label'), { target: { value: '  ' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Optimization run' }));

  expect(screen.getByRole('alert').textContent).toContain('expected label');
  expect(fetcher).not.toHaveBeenCalled();
});
