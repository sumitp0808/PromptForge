import mongoose, { Schema } from 'mongoose';
import { optimizationPhases } from '../eval/types.js';
import type { OptimizationPhase, SplitMembership } from '../eval/types.js';
import { LlmErrorKind } from '../llm/errors.js';
import type { RunAccountingSummary } from '../llm/runAccounting.js';
import type { LlmUsage } from '../llm/types.js';
import type { QueuedOptimizationJob } from './optimizationWorker.js';

export type CreateRun = {
  suiteId: string;
  baselinePrompt: string;
  targetModel: string;
  maxTargetCalls: number;
};

const runStatuses = [
  'queued', 'baseline_running', 'baseline_completed', 'optimization_running', 'optimization_completed', 'failed',
] as const;
const failureCodes = [
  'suite_not_found', 'case_limit_exceeded', 'run_budget_exhausted', 'aborted', 'evaluation_failed', 'worker_interrupted',
] as const;

export type RunStatus = (typeof runStatuses)[number];
export type RunFailureCode = (typeof failureCodes)[number];
export type BaselineSummary = { score: number; caseCount: number; usage: LlmUsage };
export type OptimizationFailure = { phase: OptimizationPhase; errorKind: LlmErrorKind };

type SplitScores = { optimization: number; heldOut: number };

export type OptimizationSummary = {
  selectedPrompt: string;
  seed: string | number;
  maxRounds?: number;
  splitMembership?: SplitMembership;
  roundScores: number[];
  baseline: SplitScores;
  winner: SplitScores;
  splitSizes: { optimization: number; heldOut: number };
  heldOutDifference: number;
};

export type OptimizationQueueEntry = Pick<QueuedOptimizationJob, 'seed' | 'maxRounds'> & { enqueuedAt: Date };

export type RunRecord = CreateRun & {
  id: string;
  status: RunStatus;
  createdAt: Date;
  updatedAt: Date;
  baselineSummary?: BaselineSummary;
  optimizationSummary?: OptimizationSummary;
  optimizationFailure?: OptimizationFailure;
  optimizationQueue?: OptimizationQueueEntry;
  failureCode?: RunFailureCode;
  accounting?: RunAccountingSummary;
};

type WorkerLease = { token: string; expiresAt: Date };

type StoredRun = Omit<RunRecord, 'id' | 'suiteId'> & {
  suiteId: mongoose.Types.ObjectId;
  workerLease?: WorkerLease;
};

function activeWorkerLease(token: string) {
  return {
    'workerLease.token': token,
    $expr: { $gt: ['$workerLease.expiresAt', '$$NOW'] },
  };
}

const baselineSchema = new Schema<BaselineSummary>({
  score: { type: Number, required: true, min: 0, max: 1 },
  caseCount: { type: Number, required: true, min: 1 },
  usage: {
    inputTokens: { type: Number, required: true },
    outputTokens: { type: Number, required: true },
  },
}, { _id: false, id: false });

const splitScoresSchema = new Schema<SplitScores>({
  optimization: { type: Number, min: 0, max: 1, required: true },
  heldOut: { type: Number, min: 0, max: 1, required: true },
}, { _id: false, id: false });

const membershipSchema = new Schema<SplitMembership>({
  optimization: { type: [String], required: true },
  heldOut: { type: [String], required: true },
}, { _id: false, id: false });

const accountingSchema = new Schema<RunAccountingSummary>({
  vendorAttempts: { type: Number, required: true, min: 0 },
  cacheHits: { type: Number, required: true, min: 0 },
  vendorTokens: {
    inputTokens: { type: Number, required: true, min: 0 },
    outputTokens: { type: Number, required: true, min: 0 },
  },
  attemptsWithoutCompleteUsage: { type: Number, required: true, min: 0 },
  estimatedCostUsd: { type: Number, min: 0 },
}, { _id: false, id: false });

const optimizationSchema = new Schema<OptimizationSummary>({
  selectedPrompt: { type: String, required: true },
  seed: { type: Schema.Types.Mixed, required: true },
  maxRounds: { type: Number, min: 0, max: 4, validate: Number.isInteger },
  splitMembership: membershipSchema,
  roundScores: { type: [Number], required: true },
  baseline: { type: splitScoresSchema, required: true },
  winner: { type: splitScoresSchema, required: true },
  splitSizes: {
    optimization: { type: Number, min: 1, required: true },
    heldOut: { type: Number, min: 1, required: true },
  },
  heldOutDifference: { type: Number, min: -1, max: 1, required: true },
}, { _id: false, id: false });

const optimizationFailureSchema = new Schema<OptimizationFailure>({
  phase: { type: String, enum: optimizationPhases, required: true },
  errorKind: { type: String, enum: LlmErrorKind, required: true },
}, { _id: false, id: false });

function isValidSeed(seed: unknown): boolean {
  return typeof seed === 'string' ? seed.trim().length > 0 : typeof seed === 'number' && Number.isFinite(seed);
}

const optimizationQueueSchema = new Schema<OptimizationQueueEntry>({
  seed: { type: Schema.Types.Mixed, required: true, validate: isValidSeed },
  maxRounds: { type: Number, required: true, min: 0, max: 4, validate: Number.isInteger },
  enqueuedAt: { type: Date, required: true },
}, { _id: false, id: false });

const workerLeaseSchema = new Schema<WorkerLease>({
  token: { type: String, required: true },
  expiresAt: { type: Date, required: true },
}, { _id: false, id: false });

const runSchema = new Schema<StoredRun>({
  suiteId: { type: Schema.Types.ObjectId, ref: 'EvalSuiteSnapshot', required: true },
  baselinePrompt: { type: String, required: true },
  targetModel: { type: String, required: true },
  maxTargetCalls: { type: Number, required: true },
  status: { type: String, enum: runStatuses, required: true },
  baselineSummary: baselineSchema,
  optimizationSummary: optimizationSchema,
  accounting: accountingSchema,
  optimizationFailure: optimizationFailureSchema,
  optimizationQueue: optimizationQueueSchema,
  workerLease: workerLeaseSchema,
  failureCode: { type: String, enum: failureCodes },
}, { timestamps: true, versionKey: false });

runSchema.index({ status: 1, 'optimizationQueue.enqueuedAt': 1, _id: 1 });
runSchema.index({ status: 1, 'workerLease.expiresAt': 1 });

const RunModel = mongoose.model('EvalRun', runSchema);

function toRecord(doc: StoredRun & { _id: mongoose.Types.ObjectId }): RunRecord {
  const record: RunRecord = {
    id: doc._id.toHexString(),
    suiteId: doc.suiteId.toHexString(),
    baselinePrompt: doc.baselinePrompt,
    targetModel: doc.targetModel,
    maxTargetCalls: doc.maxTargetCalls,
    status: doc.status,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };

  if (doc.baselineSummary) {
    const { score, caseCount, usage } = doc.baselineSummary;
    record.baselineSummary = {
      score, caseCount, usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
    };
  }
  if (doc.optimizationSummary) {
    const { selectedPrompt, seed, maxRounds, splitMembership, roundScores, baseline, winner, splitSizes, heldOutDifference } =
      doc.optimizationSummary;
    record.optimizationSummary = {
      selectedPrompt,
      seed,
      ...(maxRounds !== undefined && { maxRounds }),
      ...(splitMembership && { splitMembership: {
        optimization: [...splitMembership.optimization], heldOut: [...splitMembership.heldOut],
      } }),
      roundScores: [...roundScores],
      baseline: { optimization: baseline.optimization, heldOut: baseline.heldOut },
      winner: { optimization: winner.optimization, heldOut: winner.heldOut },
      splitSizes: { optimization: splitSizes.optimization, heldOut: splitSizes.heldOut },
      heldOutDifference,
    };
  }
  if (doc.optimizationFailure) {
    const { phase, errorKind } = doc.optimizationFailure;
    record.optimizationFailure = { phase, errorKind };
  }
  if (doc.optimizationQueue) {
    const { seed, maxRounds, enqueuedAt } = doc.optimizationQueue;
    record.optimizationQueue = { seed, maxRounds, enqueuedAt };
  }
  if (doc.failureCode) record.failureCode = doc.failureCode;
  if (doc.accounting) {
    const { vendorAttempts, cacheHits, vendorTokens, attemptsWithoutCompleteUsage, estimatedCostUsd } = doc.accounting;
    record.accounting = {
      vendorAttempts, cacheHits, attemptsWithoutCompleteUsage, estimatedCostUsd: estimatedCostUsd ?? null,
      vendorTokens: { inputTokens: vendorTokens.inputTokens, outputTokens: vendorTokens.outputTokens },
    };
  }
  return record;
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

  async enqueueOptimization(id: string, seed: QueuedOptimizationJob['seed'], maxRounds: number): Promise<RunRecord | undefined> {
    if (!isValidSeed(seed)) throw new Error('The optimization seed must be a nonblank string or a finite number.');
    if (!Number.isInteger(maxRounds) || maxRounds < 0 || maxRounds > 4) {
      throw new RangeError('maxRounds must be an integer from 0 to 4.');
    }
    if (!mongoose.isObjectIdOrHexString(id)) return undefined;

    const doc = await RunModel.findOneAndUpdate(
      { _id: id, status: 'queued', optimizationQueue: { $exists: false } },
      { $set: { optimizationQueue: { seed, maxRounds, enqueuedAt: new Date() } } },
      { returnDocument: 'after', runValidators: true },
    ).lean().exec();
    return doc ? toRecord(doc) : undefined;
  }

  async findNextOptimizationJob(): Promise<QueuedOptimizationJob | undefined> {
    const doc = await RunModel.findOne(
      { status: 'queued', 'optimizationQueue.enqueuedAt': { $exists: true } },
      { _id: 1, optimizationQueue: 1 },
    ).sort({ 'optimizationQueue.enqueuedAt': 1, _id: 1 }).lean().exec();
    if (!doc?.optimizationQueue) return undefined;

    const { seed, maxRounds } = doc.optimizationQueue;
    return { runId: doc._id.toHexString(), seed, maxRounds };
  }

  claimBaseline(id: string): Promise<RunRecord | undefined> {
    return this.transition(id, 'queued', { status: 'baseline_running' });
  }

  completeBaseline(id: string, baselineSummary: BaselineSummary, accounting?: RunAccountingSummary): Promise<RunRecord | undefined> {
    return this.transition(id, 'baseline_running', { status: 'baseline_completed', baselineSummary, accounting });
  }

  failBaseline(id: string, failureCode: RunFailureCode, accounting?: RunAccountingSummary): Promise<RunRecord | undefined> {
    return this.transition(id, 'baseline_running', { status: 'failed', failureCode, accounting });
  }

  claimOptimization(id: string): Promise<RunRecord | undefined> {
    return this.transition(id, 'queued', { status: 'optimization_running' });
  }

  async claimWorkerOptimization(id: string, token: string, leaseMs: number): Promise<RunRecord | undefined> {
    if (!mongoose.isObjectIdOrHexString(id)) return undefined;
    const doc = await RunModel.findOneAndUpdate(
      {
        _id: id, status: 'queued', workerLease: { $exists: false },
        'optimizationQueue.enqueuedAt': { $exists: true },
      },
      [{ $set: {
        status: 'optimization_running',
        workerLease: { token: { $literal: token }, expiresAt: { $add: ['$$NOW', leaseMs] } },
      } }],
      { returnDocument: 'after' },
    ).lean().exec();
    return doc ? toRecord(doc) : undefined;
  }

  async renewWorkerOptimization(id: string, token: string, leaseMs: number): Promise<boolean> {
    if (!mongoose.isObjectIdOrHexString(id)) return false;
    const result = await RunModel.updateOne(
      { _id: id, status: 'optimization_running', ...activeWorkerLease(token) },
      [{ $set: { 'workerLease.expiresAt': { $add: ['$$NOW', leaseMs] } } }],
      { timestamps: false },
    ).exec();
    return result.matchedCount === 1;
  }

  async recoverExpiredOptimizationRuns(): Promise<void> {
    await RunModel.updateMany(
      {
        status: 'optimization_running',
        'workerLease.expiresAt': { $type: 'date' },
        $expr: { $lte: ['$workerLease.expiresAt', '$$NOW'] },
      },
      { $set: { status: 'failed', failureCode: 'worker_interrupted' }, $unset: { workerLease: 1 } },
      { runValidators: true },
    ).exec();
  }

  completeOptimization(
    id: string, optimizationSummary: OptimizationSummary, token?: string, accounting?: RunAccountingSummary,
  ): Promise<RunRecord | undefined> {
    return this.transition(id, 'optimization_running', { status: 'optimization_completed', optimizationSummary, accounting }, token);
  }

  failOptimization(
    id: string, failureCode: RunFailureCode, failure?: OptimizationFailure, token?: string, accounting?: RunAccountingSummary,
  ): Promise<RunRecord | undefined> {
    return this.transition(id, 'optimization_running', {
      status: 'failed', failureCode, accounting,
      ...(failure && { optimizationFailure: { phase: failure.phase, errorKind: failure.errorKind } }),
    }, token);
  }

  private async transition(
    id: string,
    from: 'queued' | 'baseline_running' | 'optimization_running',
    changes: Pick<StoredRun, 'status' | 'baselineSummary' | 'optimizationSummary' | 'optimizationFailure' | 'failureCode' | 'accounting'>,
    token?: string,
  ): Promise<RunRecord | undefined> {
    if (!mongoose.isObjectIdOrHexString(id)) return undefined;
    const filter = { _id: id, status: from };
    const ownership = from === 'optimization_running'
      ? token === undefined ? { workerLease: { $exists: false } } : activeWorkerLease(token)
      : {};
    const doc = await RunModel.findOneAndUpdate(
      { ...filter, ...ownership },
      { $set: changes, ...(token !== undefined && { $unset: { workerLease: 1 } }) },
      { returnDocument: 'after', runValidators: true },
    ).lean().exec();
    return doc ? toRecord(doc) : undefined;
  }
}
