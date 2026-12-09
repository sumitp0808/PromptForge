import mongoose, { Schema } from 'mongoose';

export type CreateRun = {
  suiteId: string;
  baselinePrompt: string;
  targetModel: string;
  maxTargetCalls: number;
};

export type RunRecord = CreateRun & {
  id: string;
  status: 'queued';
  createdAt: Date;
  updatedAt: Date;
};

type StoredRun = Omit<RunRecord, 'id' | 'suiteId'> & { suiteId: mongoose.Types.ObjectId };

const runSchema = new Schema<StoredRun>({
  suiteId: { type: Schema.Types.ObjectId, ref: 'EvalSuiteSnapshot', required: true },
  baselinePrompt: { type: String, required: true },
  targetModel: { type: String, required: true },
  maxTargetCalls: { type: Number, required: true },
  status: { type: String, enum: ['queued'], required: true },
}, { timestamps: true, versionKey: false });

const RunModel = mongoose.model('EvalRun', runSchema);

function toRecord(doc: StoredRun & { _id: mongoose.Types.ObjectId }): RunRecord {
  return {
    id: doc._id.toHexString(),
    suiteId: doc.suiteId.toHexString(),
    baselinePrompt: doc.baselinePrompt,
    targetModel: doc.targetModel,
    maxTargetCalls: doc.maxTargetCalls,
    status: doc.status,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export class RunStore {
  async create({ suiteId, baselinePrompt, targetModel, maxTargetCalls }: CreateRun): Promise<RunRecord> {
    if (typeof baselinePrompt !== 'string' || !baselinePrompt.trim()) {
      throw new Error('The baseline prompt must be nonblank.');
    }
    if (typeof targetModel !== 'string' || !targetModel.trim()) {
      throw new Error('The target model must be nonblank.');
    }
    if (typeof suiteId !== 'string' || !mongoose.isObjectIdOrHexString(suiteId)) {
      throw new Error('The suite ID must be a valid MongoDB ObjectId.');
    }
    if (!Number.isSafeInteger(maxTargetCalls) || maxTargetCalls <= 0) {
      throw new Error('The maximum target calls must be a positive safe integer.');
    }

    const doc = await RunModel.create({
      suiteId: new mongoose.Types.ObjectId(suiteId),
      baselinePrompt,
      targetModel,
      maxTargetCalls,
      status: 'queued',
    });
    return toRecord(doc);
  }

  async getById(id: string): Promise<RunRecord | undefined> {
    if (!mongoose.isObjectIdOrHexString(id)) return undefined;
    const doc = await RunModel.findById(id).lean().exec();
    return doc ? toRecord(doc) : undefined;
  }
}
