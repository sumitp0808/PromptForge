import { LlmError } from './errors.js';
import { estimateTokens } from './types.js';
import type { CallOptions, LlmProvider, LlmRequest, LlmResponse } from './types.js';

type Respond = (req: LlmRequest, callIndex: number) => string | Promise<string>;

export class MockProvider implements LlmProvider {
  readonly name = 'mock';
  private readonly recordedCalls: Readonly<LlmRequest>[] = [];
  private nextCallIndex = 0;

  constructor(private readonly respond: Respond) {}

  async generate(req: LlmRequest, opts?: CallOptions): Promise<LlmResponse> {
    if (opts?.signal?.aborted) {
      throw new LlmError('aborted', 'The caller cancelled the request');
    }

    const callIndex = this.nextCallIndex++;
    const request = Object.freeze({ ...req });
    this.recordedCalls.push(request);
    const text = await this.respond(req, callIndex);

    return {
      text,
      model: request.model,
      usage: {
        inputTokens: estimateTokens((request.system ?? '') + request.prompt),
        outputTokens: estimateTokens(text),
      },
    };
  }

  get calls(): readonly Readonly<LlmRequest>[] {
    return Object.freeze([...this.recordedCalls]);
  }

  get callCount(): number {
    return this.recordedCalls.length;
  }

  reset(): void {
    this.recordedCalls.length = 0;
    this.nextCallIndex = 0;
  }
}

export function scriptedResponses(items: Array<string | LlmError>): Respond {
  return (_req, callIndex) => {
    const item = items[callIndex];
    if (typeof item === 'string') return item;
    if (item instanceof LlmError) throw item;
    throw new Error('script exhausted');
  };
}
