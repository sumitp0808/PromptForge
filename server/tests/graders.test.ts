import { describe, expect, it } from 'vitest';
import { gradeClassification } from '../src/grading/classificationGrader.js';
import { gradeExtraction } from '../src/grading/extractionGrader.js';

describe('gradeClassification', () => {
  it('matches after trimming and lowercasing both labels', () => {
    const result = gradeClassification('\n APPLE \t', '  Apple ');
    expect(result.score).toBe(1);
    expect(result.reason).toContain('Matched label "apple"');
  });

  it.each(['orange', 'apple because it is a fruit', 'apple.'])('rejects the full label %s', (output) => {
    const result = gradeClassification(output, 'apple');
    expect(result.score).toBe(0);
    expect(result.reason).toContain('Expected label "apple"');
    expect(result.reason).toContain(JSON.stringify(output));
  });

  it('scores an empty expected label as zero even when the output is also empty', () => {
    const result = gradeClassification('', ' \t ');
    expect(result.score).toBe(0);
    expect(result.reason).toMatch(/expected label is empty/i);
  });
});

describe('gradeExtraction', () => {
  it('matches nested objects regardless of key order and supports arrays, primitives, and null', () => {
    const result = gradeExtraction(
      '{"quantity":2,"product":{"attributes":{"weight":null,"vegan":true},"tags":["fruit",{"code":"a"}]}}',
      { product: { tags: ['fruit', { code: 'a' }], attributes: { vegan: true, weight: null } }, quantity: 2 },
    );
    expect(result).toEqual({ score: 1, reason: 'Matched 2 of 2 expected fields.' });
  });

  it('gives unrounded partial credit and distinguishes missing fields from mismatches', () => {
    const result = gradeExtraction('{"name":"apple","count":2}', { name: 'apple', count: 1, ripe: true });
    expect(result.score).toBe(1 / 3);
    expect(result.reason).toContain('Matched 1 of 3 expected fields.');
    expect(result.reason).toContain('Missing fields "ripe".');
    expect(result.reason).toContain('Mismatched fields "count".');
  });

  it('ignores extra top-level fields but compares nested objects in full', () => {
    expect(gradeExtraction('{"fruit":"apple","extra":true}', { fruit: 'apple' }).score).toBe(1);
    expect(gradeExtraction('{"fruit":{"name":"apple","extra":true}}', { fruit: { name: 'apple' } }).score).toBe(0);
  });

  it('requires array order to match', () => {
    const result = gradeExtraction('{"tags":["b","a"]}', { tags: ['a', 'b'] });
    expect(result.score).toBe(0);
    expect(result.reason).toContain('Mismatched fields "tags".');
  });

  it('requires value types to match', () => {
    const result = gradeExtraction('{"count":"2"}', { count: 2 });
    expect(result.score).toBe(0);
    expect(result.reason).toContain('Mismatched fields "count".');
  });

  it('matches an explicit null but reports an absent null field as missing', () => {
    expect(gradeExtraction('{"value":null}', { value: null }).score).toBe(1);
    const result = gradeExtraction('{}', { value: null });
    expect(result.score).toBe(0);
    expect(result.reason).toContain('Missing fields "value".');
  });

  it('matches only own properties, including own keys named like prototype properties', () => {
    const result = gradeExtraction('{"__proto__":{"value":1}}', {
      ['__proto__']: { value: 1 }, toString: 'expected',
    });
    expect(result.score).toBe(1 / 2);
    expect(result.reason).toContain('Missing fields "toString".');
  });

  it('gives zero for malformed JSON', () => {
    const result = gradeExtraction('{"count":', { count: 1 });
    expect(result.score).toBe(0);
    expect(result.reason).toMatch(/malformed JSON/i);
  });

  it.each(['[]', 'null', '1', 'true', '"apple"'])('gives zero for a non-object root %s', (output) => {
    const result = gradeExtraction(output, { fruit: 'apple' });
    expect(result.score).toBe(0);
    expect(result.reason).toMatch(/must be a JSON object/i);
  });

  it('gives zero when the expected object has no fields', () => {
    const result = gradeExtraction('{"fruit":"apple"}', {});
    expect(result.score).toBe(0);
    expect(result.reason).toMatch(/expected object has no fields/i);
  });
});
