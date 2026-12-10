import mongoose, { Schema } from 'mongoose';
import { LlmErrorKind } from '../llm/errors.js';

export type ModelSwapIdentity = { runId: string; originalModel: string; swapModel: string };

type Scores = {
  originalScore: number;
  swapScore: number;
  caseCount: number;
  difference: number;
};

export type ModelSwapComparison = ModelSwapIdentity & Scores;
export type ModelSwapFailure = { vendorAttempts: number; lastProviderErrorKind?: LlmErrorKind };

type StoredCheck = ModelSwapIdentity & Partial<Scores> & {
  _id: string;
  status: 'running' | 'completed' | 'failed';
  failure?: ModelSwapFailure;
};

const checkSchema = new Schema<StoredCheck>({
  _id: { type: String, required: true },
  runId: { type: String, required: true },
  originalModel: { type: String, required: true },
  swapModel: { type: String, required: true },
  status: { type: String, enum: ['running', 'completed', 'failed'], required: true },
  originalScore: { type: Number, min: 0, max: 1 },
  swapScore: { type: Number, min: 0, max: 1 },
  caseCount: { type: Number, min: 1 },
  difference: { type: Number, min: -1, max: 1 },
  failure: new Schema<ModelSwapFailure>({
    vendorAttempts: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    lastProviderErrorKind: { type: String, enum: LlmErrorKind },
  }, { _id: false }),
}, { timestamps: true, versionKey: false });

checkSchema.index({ runId: 1, status: 1, updatedAt: -1, _id: 1 });

const ModelSwap = mongoose.model('ModelSwapCheck', checkSchema);

function checkId({ runId, swapModel }: ModelSwapIdentity) {
  return runId.toLowerCase() + ':' + swapModel;
}

export class ModelSwapStore {
  async getLatestCompleted(runId: string): Promise<ModelSwapComparison | undefined> {
    const record = await ModelSwap.findOne({ runId: runId.toLowerCase(), status: 'completed' })
      .sort({ updatedAt: -1, _id: 1 }).lean().exec();
    if (!record) return undefined;

    const { originalModel, swapModel, originalScore, swapScore, caseCount, difference } = record;
    if (originalScore === undefined || swapScore === undefined || caseCount === undefined || difference === undefined) {
      throw new Error('The saved model-swap comparison is incomplete.');
    }
    return { runId: record.runId, originalModel, swapModel, originalScore, swapScore, caseCount, difference };
  }

  async claim(identity: ModelSwapIdentity, retryFailed = false): Promise<boolean> {
    try {
      // The unique _id makes even the first claim atomic across processes.
      await ModelSwap.create({ ...identity, _id: checkId(identity), status: 'running' });
      return true;
    } catch (error) {
      if (!(error instanceof mongoose.mongo.MongoServerError) || error.code !== 11000) throw error;
      if (!retryFailed) return false;
      const result = await ModelSwap.updateOne(
        { _id: checkId(identity), status: 'failed' },
        { $set: { status: 'running' }, $unset: { failure: 1 } },
      ).exec();
      return result.matchedCount === 1;
    }
  }

  async complete(comparison: ModelSwapComparison): Promise<boolean> {
    const { originalScore, swapScore, caseCount, difference } = comparison;
    const result = await ModelSwap.updateOne(
      { _id: checkId(comparison), status: 'running' },
      { $set: { status: 'completed', originalScore, swapScore, caseCount, difference } },
      { runValidators: true },
    ).exec();
    return result.matchedCount === 1;
  }

  async fail(identity: ModelSwapIdentity, failure: ModelSwapFailure): Promise<void> {
    await ModelSwap.updateOne(
      { _id: checkId(identity), status: 'running' },
      { $set: { status: 'failed', failure } },
      { runValidators: true },
    ).exec();
  }
}
