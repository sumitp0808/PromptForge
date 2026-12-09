import { gradeClassification } from '../grading/classificationGrader.js';
import { gradeExtraction } from '../grading/extractionGrader.js';
import { throwIfAborted } from '../llm/clock.js';
import type { LlmGateway } from '../llm/llmGateway.js';
import type { CallOptions } from '../llm/types.js';
import type { EvalCaseResult, EvalResult, EvalSuite } from './types.js';

export async function runEval(
  gateway: Pick<LlmGateway, 'generateTarget'>,
  suite: EvalSuite,
  prompt: string,
  opts?: CallOptions,
): Promise<EvalResult> {
  if (suite.cases.length === 0) throw new Error('Eval suite must contain at least one case.');

  const ids = new Set<string>();
  for (const { id } of suite.cases) {
    if (ids.has(id)) throw new Error('Duplicate eval case ID ' + JSON.stringify(id) + '.');
    ids.add(id);
  }

  const cases: EvalCaseResult[] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };
  let totalScore = 0;

  for (const testCase of suite.cases) {
    throwIfAborted(opts?.signal);
    const request = { system: prompt, prompt: testCase.input };
    const response = await gateway.generateTarget(
      testCase.kind === 'extraction' ? { ...request, responseFormat: 'json' } : request,
      opts,
    );
    const grade = testCase.kind === 'extraction'
      ? gradeExtraction(response.text, testCase.expected)
      : gradeClassification(response.text, testCase.expected);

    cases.push({
      id: testCase.id,
      output: response.text,
      model: response.model,
      ...grade,
      usage: { ...response.usage },
    });
    totalScore += grade.score;
    usage.inputTokens += response.usage.inputTokens;
    usage.outputTokens += response.usage.outputTokens;
  }

  return { score: totalScore / cases.length, cases, usage };
}
