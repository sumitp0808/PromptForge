type CaseKind = 'classification' | 'extraction';
type ExpectedObject = Record<string, unknown>;
type ExtractionAnswer = { value: ExpectedObject } | { error: string };

export type CaseDraft = {
  id: string;
  input: string;
  kind: CaseKind;
  expectedLabel: string;
  expectedJson: string;
  provenance: 'manual' | 'suggested';
};

export type CaseEdits = Partial<Pick<CaseDraft, 'input' | 'kind' | 'expectedLabel' | 'expectedJson'>>;
export type PreparedCase = {
  id: string;
  input: string;
  kind: CaseKind;
  expected: string | ExpectedObject;
  provenance?: 'suggested';
};

export function emptyCase(number: number): CaseDraft {
  return { id: 'case-' + number, input: '', kind: 'classification', expectedLabel: '', expectedJson: '', provenance: 'manual' };
}

function parseExtractionAnswer(text: string): ExtractionAnswer {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { error: 'Enter a valid JSON object.' };
  }

  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0) {
    return { error: 'Enter a JSON object with at least one field.' };
  }

  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === 'number' && !Number.isFinite(item)) {
      return { error: 'Use only finite numbers in the expected JSON.' };
    }
    if (item !== null && typeof item === 'object') {
      for (const child of Object.values(item)) pending.push(child);
    }
  }

  return { value: value as ExpectedObject };
}

export function prepareCase(draft: CaseDraft): { value: PreparedCase } | { error: string } {
  const { id, input, kind, expectedLabel, expectedJson, provenance } = draft;
  if (!input.trim()) return { error: 'Enter a case input.' };

  const fields = { id, input, kind, ...(provenance === 'suggested' && { provenance }) };
  if (kind === 'classification') {
    if (!expectedLabel.trim()) return { error: 'Enter an expected label.' };
    return { value: { ...fields, expected: expectedLabel } };
  }
  const answer = parseExtractionAnswer(expectedJson);
  if ('error' in answer) return answer;
  return { value: { ...fields, expected: answer.value } };
}
