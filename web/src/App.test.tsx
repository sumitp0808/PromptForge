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
  expect(screen.getByRole('link', { name: 'View run status' }).getAttribute('href')).toBe('/runs/' + runId);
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
  expect(screen.queryByRole('link', { name: 'View run status' })).toBeNull();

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


function useExtractionCase(index: number) {
  const card = within(screen.getByRole('group', { name: 'Case ' + index }));
  fireEvent.change(card.getByLabelText('Case type'), { target: { value: 'extraction' } });
  return card;
}

it('sends a mixed suite with the extraction answer parsed and its own JSON keys preserved', async () => {
  const fetcher = setup()
    .mockResolvedValueOnce(Response.json({ id: suiteId }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ id: runId }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ runId }, { status: 202 }));
  fillForm();
  const card = useExtractionCase(2);
  const input = '  Extract the quantities mentioned in this input.  ';
  const expected = '{"items":[{"count":2},null,{},[]],"__proto__":{"own":true},"constructor":"keep"}';
  fireEvent.change(card.getByLabelText('Input'), { target: { value: input } });
  fireEvent.change(card.getByLabelText('Expected JSON object'), { target: { value: expected } });
  fireEvent.click(screen.getByRole('button', { name: 'Queue optimization' }));

  expect(await screen.findByText('Run queued')).toBeTruthy();
  expect(sentRequests(fetcher)).toEqual([
    { url: '/api/eval-suites', method: 'POST', body: {
      cases: [cases[0], { id: 'case-2', input, expected: JSON.parse(expected), kind: 'extraction' }],
    } },
    { url: '/api/runs', method: 'POST', body: { suiteId, baselinePrompt } },
    { url: '/api/runs/' + runId + '/optimization', method: 'POST', body: { seed: runId } },
  ]);
  expect(Object.hasOwn(sentRequests(fetcher)[0].body.cases[1].expected, '__proto__')).toBe(true);
});

it('defaults to classification and preserves each answer draft when switching case types', () => {
  const fetcher = setup();
  fillForm();
  const card = within(screen.getByRole('group', { name: 'Case 2' }));
  const type = card.getByLabelText<HTMLSelectElement>('Case type');
  expect(type.value).toBe('classification');
  expect(card.queryByLabelText('Expected JSON object')).toBeNull();

  useExtractionCase(2);
  expect(card.queryByLabelText('Expected label')).toBeNull();
  const json = card.getByLabelText<HTMLTextAreaElement>('Expected JSON object');
  expect(json.tagName).toBe('TEXTAREA');
  expect(json.value).toBe('');
  fireEvent.change(json, { target: { value: '{"quantity":1}' } });

  fireEvent.change(type, { target: { value: 'classification' } });
  expect(card.getByLabelText<HTMLInputElement>('Expected label').value).toBe('FALSE');
  expect(card.queryByLabelText('Expected JSON object')).toBeNull();
  useExtractionCase(2);
  expect(card.getByLabelText<HTMLTextAreaElement>('Expected JSON object').value).toBe('{"quantity":1}');
  expect(card.getByLabelText<HTMLTextAreaElement>('Input').value).toBe(cases[1].input);
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([
  { answer: '', error: 'Enter a valid JSON object.' },
  { answer: '{"incomplete":', error: 'Enter a valid JSON object.' },
  { answer: '{}', error: 'Enter a JSON object with at least one field.' },
  { answer: '[{"count":1}]', error: 'Enter a JSON object with at least one field.' },
  { answer: 'null', error: 'Enter a JSON object with at least one field.' },
  { answer: '"label"', error: 'Enter a JSON object with at least one field.' },
  { answer: '{"values":[{"amount":-1e999}]}', error: 'Use only finite numbers in the expected JSON.' },
])('blocks submission and shows a case error for $answer', ({ answer, error }) => {
  const fetcher = setup();
  fillForm();
  const card = useExtractionCase(2);
  const input = card.getByLabelText('Expected JSON object');
  fireEvent.change(input, { target: { value: answer } });
  fireEvent.click(screen.getByRole('button', { name: 'Queue optimization' }));

  const feedback = card.getByRole('alert');
  expect(feedback.textContent).toBe(error);
  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect(input.getAttribute('aria-describedby')).toBe(feedback.id);
  expect(within(screen.getByRole('group', { name: 'Case 1' })).queryByRole('alert')).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();

  fireEvent.change(input, { target: { value: '{"fixed":true}' } });
  expect(card.queryByRole('alert')).toBeNull();
});


it('lets the user edit, discard, and explicitly accept suggestions before saving a suite', async () => {
  const fetcher = setup()
    .mockResolvedValueOnce(Response.json({ cases: [
      { input: 'Generated record', kind: 'extraction', expected: { facts: [null, {}] } },
      { input: 'Discard this case', kind: 'classification', expected: 'FALSE' },
    ] }))
    .mockResolvedValueOnce(Response.json({ id: suiteId }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ id: runId }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ runId }, { status: 202 }));
  fillForm();
  fireEvent.click(screen.getByRole('button', { name: 'Suggest cases' }));

  const review = within(await screen.findByRole('group', { name: 'Suggestion 1' }));
  expect(sentRequests(fetcher)).toEqual([{
    url: '/api/eval-suites/suggestions', method: 'POST', body: { taskDescription: baselinePrompt, examples: cases },
  }]);
  expect(review.getByLabelText<HTMLSelectElement>('Case type').value).toBe('extraction');
  fireEvent.change(review.getByLabelText('Expected JSON object'), { target: { value: '{}' } });
  fireEvent.click(review.getByRole('button', { name: 'Accept case' }));
  expect(review.getByRole('alert').textContent).toContain('at least one field');

  fireEvent.change(review.getByLabelText('Input'), { target: { value: 'Edited before accepting' } });
  fireEvent.change(review.getByLabelText('Expected JSON object'), { target: { value: '{"facts":[null,{"count":2}]}' } });
  fireEvent.click(review.getByRole('button', { name: 'Accept case' }));
  const discard = within(screen.getByRole('group', { name: 'Suggestion 2' }));
  fireEvent.click(discard.getByRole('button', { name: 'Discard' }));
  const accepted = within(screen.getByRole('group', { name: 'Case 3' }));
  expect(accepted.getByText(/Optimization only/)).toBeTruthy();
  fireEvent.change(accepted.getByLabelText('Input'), { target: { value: 'Edited after accepting' } });

  expect(fetcher).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Queue optimization' }));
  expect(await screen.findByText('Run queued')).toBeTruthy();
  expect(sentRequests(fetcher).slice(1)).toEqual([
    { url: '/api/eval-suites', method: 'POST', body: { cases: [
      ...cases, { id: 'case-3', input: 'Edited after accepting', kind: 'extraction',
        expected: { facts: [null, { count: 2 }] }, provenance: 'suggested' },
    ] } },
    { url: '/api/runs', method: 'POST', body: { suiteId, baselinePrompt } },
    { url: '/api/runs/' + runId + '/optimization', method: 'POST', body: { seed: runId } },
  ]);
});

it('shows a suggestion error without interrupting the editable form', async () => {
  const fetcher = setup().mockResolvedValueOnce(Response.json({ error: 'private detail' }, { status: 503 }));
  fillForm();
  fireEvent.click(screen.getByRole('button', { name: 'Suggest cases' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Could not suggest cases. Try again.');
  expect(screen.getByLabelText<HTMLTextAreaElement>('Baseline prompt').value).toBe(baselinePrompt);
  expect(fetcher).toHaveBeenCalledOnce();
});
