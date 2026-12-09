import type { Grader } from './types.js';

export const gradeClassification: Grader<string> = (output, expected) => {
  const label = expected.trim().toLowerCase();
  if (!label) return { score: 0, reason: 'The expected label is empty.' };

  const actual = output.trim().toLowerCase();
  if (actual === label) {
    return { score: 1, reason: 'Matched label ' + JSON.stringify(label) + '.' };
  }

  return {
    score: 0,
    reason: 'Expected label ' + JSON.stringify(label) + ' but received ' + JSON.stringify(actual) + '.',
  };
};
