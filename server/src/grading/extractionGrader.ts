import type { Grader } from './types.js';

type JsonValue = string | number | boolean | null | JsonObject | readonly JsonValue[];
export type JsonObject = { readonly [key: string]: JsonValue };

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameValue(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;

  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false;
    for (let index = 0; index < expected.length; index++) {
      if (!Object.hasOwn(actual, index) || !Object.hasOwn(expected, index)
        || !sameValue(actual[index], expected[index])) return false;
    }
    return true;
  }

  if (!isObject(actual) || !isObject(expected)) return false;
  const keys = Object.keys(expected);
  return Object.keys(actual).length === keys.length
    && keys.every((key) => Object.hasOwn(actual, key) && sameValue(actual[key], expected[key]));
}

export const gradeExtraction: Grader<JsonObject> = (output, expected) => {
  const fields = Object.keys(expected);
  if (fields.length === 0) return { score: 0, reason: 'The expected object has no fields.' };

  let actual: unknown;
  try {
    actual = JSON.parse(output);
  } catch {
    return { score: 0, reason: 'The output is malformed JSON.' };
  }

  if (!isObject(actual)) return { score: 0, reason: 'The output must be a JSON object.' };

  const missing: string[] = [];
  const mismatched: string[] = [];
  for (const field of fields) {
    if (!Object.hasOwn(actual, field)) {
      missing.push(JSON.stringify(field));
    } else if (!sameValue(actual[field], expected[field])) {
      mismatched.push(JSON.stringify(field));
    }
  }

  const matched = fields.length - missing.length - mismatched.length;
  const reasons = ['Matched ' + matched + ' of ' + fields.length + ' expected fields.'];
  if (missing.length) reasons.push('Missing fields ' + missing.join(', ') + '.');
  if (mismatched.length) reasons.push('Mismatched fields ' + mismatched.join(', ') + '.');
  return { score: matched / fields.length, reason: reasons.join(' ') };
};
