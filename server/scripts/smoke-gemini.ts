import dotenv from 'dotenv';
import { loadConfig } from '../src/config/index.js';
import { isLlmError } from '../src/llm/errors.js';
import { GeminiProvider } from '../src/llm/geminiProvider.js';
import { ResilientProvider } from '../src/llm/resilientProvider.js';
import type { LlmRequest } from '../src/llm/types.js';

dotenv.config({ quiet: true });
const { GEMINI_API_KEY: apiKey, TARGET_MODEL: model, TARGET_RPM: rpm } = loadConfig();

if (!apiKey) {
  console.error(JSON.stringify({ kind: 'auth', message: 'Gemini API key is missing' }));
  process.exit(1);
}

const provider = new ResilientProvider(new GeminiProvider({ apiKey }), {
  rpmByModel: { [model]: rpm },
  maxRetries: 0,
});
const requests: LlmRequest[] = [
  { model, prompt: 'Reply with the word hello.' },
  { model, prompt: 'Return a JSON object with a single boolean field named ok set to true.', responseFormat: 'json' },
];

for (const request of requests) {
  const startedAt = performance.now();
  try {
    const result = await provider.generate(request);
    console.log(JSON.stringify({
      text: result.text.includes(apiKey) ? '' : result.text,
      model: result.model.includes(apiKey) ? '' : result.model,
      usage: result.usage,
      latencyMs: Math.round(performance.now() - startedAt),
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(JSON.stringify({
      kind: isLlmError(error) ? error.kind : 'unknown',
      message: message.includes(apiKey) ? '' : message,
    }));
    process.exitCode = 1;
  }
}
