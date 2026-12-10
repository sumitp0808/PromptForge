import mongoose, { Schema } from 'mongoose';
import type { JsonObject } from '../grading/extractionGrader.js';
import type { EvalCase, EvalSuite } from './types.js';

export type EvalSuiteSnapshot = EvalSuite & { readonly id: string; readonly createdAt: Date };

type StoredCase = Pick<EvalCase, 'id' | 'input' | 'kind' | 'provenance'> & { expectedJson: string };
type StoredSuite = { cases: StoredCase[]; createdAt: Date };

const caseSchema = new Schema<StoredCase>({
  id: String,
  input: String,
  kind: { type: String, required: true, enum: ['classification', 'extraction'] },
  expectedJson: { type: String, required: true },
  provenance: { type: String, enum: ['manual', 'suggested'], default: 'manual' },
}, { _id: false, id: false });

const suiteSchema = new Schema<StoredSuite>({
  cases: { type: [caseSchema], required: true },
  createdAt: { type: Date, default: Date.now, immutable: true },
}, { versionKey: false });

const SuiteModel = mongoose.model('EvalSuiteSnapshot', suiteSchema);

function isJsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isJsonValue(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || ancestors.has(value)) return false;

  ancestors.add(value);
  const valid = Array.isArray(value)
    ? Array.from(value).every((item) => isJsonValue(item, ancestors))
    : isJsonObject(value) && Object.values(value).every((item) => isJsonValue(item, ancestors));
  ancestors.delete(value);
  return valid;
}

function encodeCases(suite: EvalSuite): StoredCase[] {
  if (!Array.isArray(suite.cases) || suite.cases.length === 0) {
    throw new Error('Eval suite must contain at least one case.');
  }

  if (suite.cases.some(({ provenance }) => provenance === 'suggested')
    && suite.cases.filter(({ provenance }) => provenance !== 'suggested').length < 2) {
    throw new Error('A suite with suggestions requires at least two manual cases.');
  }

  const ids = new Set<string>();
  return suite.cases.map(({ id, input, kind, expected, provenance = 'manual' }) => {
    if (typeof id !== 'string' || typeof input !== 'string') throw new Error('Case ID and input must be strings.');
    if (ids.has(id)) throw new Error('Duplicate eval case ID ' + JSON.stringify(id) + '.');
    ids.add(id);
    if (provenance !== 'manual' && provenance !== 'suggested') throw new Error('Unknown eval case provenance.');

    switch (kind) {
      case 'classification':
        if (typeof expected !== 'string' || !expected.trim()) {
          throw new Error('Classification cases require a nonblank expected label.');
        }
        break;
      case 'extraction':
        if (!isJsonObject(expected) || Object.keys(expected).length === 0 || !isJsonValue(expected)) {
          throw new Error('Extraction cases require a nonempty expected JSON object.');
        }
        break;
      default:
        throw new Error('Unknown eval case kind.');
    }

    // Encoding as JSON preserves nested keys and empty objects through Mongoose and BSON.
    return { id, input, kind, provenance, expectedJson: JSON.stringify(expected) };
  });
}

function toSnapshot(doc: StoredSuite & { _id: mongoose.Types.ObjectId }): EvalSuiteSnapshot {
  const cases = doc.cases.map(({ id, input, kind, expectedJson, provenance = 'manual' }): EvalCase => {
    const expected: unknown = JSON.parse(expectedJson);
    return kind === 'classification'
      ? { id, input, kind, provenance, expected: expected as string }
      : { id, input, kind, provenance, expected: expected as JsonObject };
  });
  return { id: doc._id.toHexString(), createdAt: doc.createdAt, cases };
}

export class EvalSuiteStore {
  async create(suite: EvalSuite): Promise<EvalSuiteSnapshot> {
    const cases = encodeCases(suite);
    return toSnapshot(await SuiteModel.create({ cases }));
  }

  async getById(id: string): Promise<EvalSuiteSnapshot | undefined> {
    if (!mongoose.isObjectIdOrHexString(id)) return undefined;
    const doc = await SuiteModel.findById(id).lean().exec();
    return doc ? toSnapshot(doc) : undefined;
  }
}
