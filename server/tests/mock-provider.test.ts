import { expect, it, vi } from 'vitest';
import { LlmError } from '../src/llm/errors.js';
import { MockProvider, scriptedResponses } from '../src/llm/mockProvider.js';

const request = { model: 'test-model', prompt: '12345' };

it('returns text, estimates usage, and echoes the requested model', async () => {
  const provider = new MockProvider(async () => '123456789');

  expect(provider.name).toBe('mock');
  await expect(provider.generate({ ...request, responseFormat: 'json' })).resolves.toEqual({
    text: '123456789',
    model: 'test-model',
    usage: { inputTokens: 2, outputTokens: 3 },
  });
});

it('estimates input tokens from the combined system text and prompt', async () => {
  const provider = new MockProvider(() => '');
  const response = await provider.generate({ ...request, system: 'abcde' });

  expect(response.usage).toEqual({ inputTokens: 3, outputTokens: 0 });
});

it('records requests in order and returns a read-only copy of the history', async () => {
  const provider = new MockProvider(() => 'reply');
  const first = { ...request };
  const second = { ...request, prompt: 'second' };
  await provider.generate(first);
  const firstHistory = provider.calls;
  await provider.generate(second);
  first.prompt = 'edited after the call';

  expect(firstHistory).toEqual([request]);
  expect(provider.calls).toEqual([request, second]);
  expect(Object.isFrozen(provider.calls)).toBe(true);
  expect(provider.callCount).toBe(2);

  provider.reset();

  expect(provider.calls).toEqual([]);
  expect(provider.callCount).toBe(0);
});

it('follows a script in order and counts calls whose responder throws', async () => {
  const error = new LlmError('timeout', 'Request timed out');
  const provider = new MockProvider(scriptedResponses(['first', error, 'third']));

  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'first' });
  await expect(provider.generate(request)).rejects.toBe(error);
  expect(provider.callCount).toBe(2);
  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'third' });
  expect(provider.callCount).toBe(3);
});

it('rejects an already-aborted attempt before calling the responder or recording it', async () => {
  const respond = vi.fn(() => 'reply');
  const provider = new MockProvider(respond);

  await expect(provider.generate(request, { signal: AbortSignal.abort() }))
    .rejects.toMatchObject({ name: 'LlmError', kind: 'aborted' });
  expect(respond).not.toHaveBeenCalled();
  expect(provider.calls).toEqual([]);
  expect(provider.callCount).toBe(0);

  await provider.generate(request);
  expect(respond).toHaveBeenCalledWith(request, 0);
});

it('preserves scripted responses after an already-aborted attempt', async () => {
  const provider = new MockProvider(scriptedResponses(['A', 'B']));

  await expect(provider.generate(request, { signal: AbortSignal.abort() }))
    .rejects.toMatchObject({ kind: 'aborted' });
  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'A' });
  await expect(provider.generate(request)).resolves.toMatchObject({ text: 'B' });
  expect(provider.callCount).toBe(2);
});

it('passes zero-based call indexes to the responder and restarts them on reset', async () => {
  const respond = vi.fn(() => 'reply');
  const provider = new MockProvider(respond);

  await provider.generate(request);
  await provider.generate(request);
  provider.reset();
  await provider.generate(request);

  expect(respond.mock.calls).toEqual([[request, 0], [request, 1], [request, 0]]);
});

it('throws when the script is exhausted', async () => {
  const provider = new MockProvider(scriptedResponses(['']));

  await expect(provider.generate(request)).resolves.toMatchObject({ text: '' });
  await expect(provider.generate(request)).rejects.toThrow('script exhausted');
});
