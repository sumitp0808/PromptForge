import { afterEach, expect, it, vi } from 'vitest';
import { runOptimizationCli } from '../scripts/run-optimization.js';
import type { OptimizationCliDependencies } from '../scripts/run-optimization.js';
import { parseConfig } from '../src/config/index.js';
import { LlmError } from '../src/llm/errors.js';
import type { LlmGateway } from '../src/llm/llmGateway.js';
import type { RunOptimizationJobOutcome } from '../src/runs/runOptimizationJob.js';
import { RunStore } from '../src/runs/runStore.js';

const runId = '507F1F77BCF86CD799439012';
const seed = '  37  ';
const validArgs = [runId, seed];
const mongoUri = 'mongodb://fake-user:fake-password@private-host/promptforge';
const config = parseConfig({ MONGODB_URI: mongoUri });
const secret = 'Raw failure: ' + mongoUri;
const createdAt = new Date('2026-07-15T12:00:00Z');
const baseline = { optimization: 0.25, heldOut: 0.75, caseData: 'private case data' };
const outcome: RunOptimizationJobOutcome = {
  status: 'optimization_completed',
  run: {
    id: runId.toLowerCase(), suiteId: '507f1f77bcf86cd799439011', status: 'optimization_completed',
    baselinePrompt: 'private baseline prompt', targetModel: 'configured-target', maxTargetCalls: 20,
    createdAt, updatedAt: createdAt,
    optimizationSummary: {
      selectedPrompt: 'private winner prompt', seed, roundScores: [0.5, 0.75],
      baseline, winner: { optimization: 0.75, heldOut: 0.5 },
      splitSizes: { optimization: 4, heldOut: 4 }, heldOutDifference: -0.25,
    },
  },
};

function setup() {
  const gateway = {
    bindTargetModel: vi.fn<LlmGateway['bindTargetModel']>(),
    generateMeta: vi.fn<LlmGateway['generateMeta']>(),
  };
  const deps = {
    loadConfig: vi.fn<OptimizationCliDependencies['loadConfig']>().mockReturnValue(config),
    connect: vi.fn<OptimizationCliDependencies['connect']>().mockResolvedValue(undefined),
    disconnect: vi.fn<OptimizationCliDependencies['disconnect']>().mockResolvedValue(undefined),
    createGateway: vi.fn<OptimizationCliDependencies['createGateway']>().mockReturnValue(gateway),
    runJob: vi.fn<OptimizationCliDependencies['runJob']>().mockResolvedValue(outcome),
    stdout: vi.fn<OptimizationCliDependencies['stdout']>(),
    stderr: vi.fn<OptimizationCliDependencies['stderr']>(),
  };
  return { deps, gateway };
}

afterEach(() => vi.restoreAllMocks());

it.each([
  { args: [], code: 'invalid_run_id' },
  { args: ['short', seed], code: 'invalid_run_id' },
  { args: ['x'.repeat(24), seed], code: 'invalid_run_id' },
  { args: [runId + '\n', seed], code: 'invalid_run_id' },
  { args: [runId], code: 'invalid_seed' },
  { args: [runId, ' \t '], code: 'invalid_seed' },
  { args: [...validArgs, '0', 'extra'], code: 'invalid_arguments' },
  ...['-1', '5', '2.5', '2.0', '1e0', '0x3', '', '  ', '3\n', 'Infinity'].map((value) => ({
    args: [...validArgs, value], code: 'invalid_max_rounds',
  })),
])('rejects invalid arguments before loading config ($code)', async ({ args, code }) => {
  const { deps } = setup();

  await expect(runOptimizationCli(args, deps)).resolves.toBe(1);
  expect(deps.stderr).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ error: code }));
  expect(deps.loadConfig).not.toHaveBeenCalled();
  expect(deps.connect).not.toHaveBeenCalled();
  expect(deps.disconnect).not.toHaveBeenCalled();
  expect(deps.createGateway).not.toHaveBeenCalled();
  expect(deps.runJob).not.toHaveBeenCalled();
  expect(deps.stdout).not.toHaveBeenCalled();
});

it.each([
  { args: validArgs, maxRounds: 4 },
  { args: [...validArgs, '0'], maxRounds: 0 },
  { args: [...validArgs, '4'], maxRounds: 4 },
])('runs one job with maxRounds $maxRounds and prints only the compact comparison', async ({ args, maxRounds }) => {
  const { deps, gateway } = setup();

  await expect(runOptimizationCli(args, deps)).resolves.toBe(0);
  expect(deps.connect).toHaveBeenCalledExactlyOnceWith(mongoUri);
  expect(deps.createGateway).toHaveBeenCalledExactlyOnceWith(config);
  expect(deps.runJob).toHaveBeenCalledExactlyOnceWith(runId, expect.objectContaining({
    gateway, claimOptimization: expect.any(Function), completeOptimization: expect.any(Function),
    failOptimization: expect.any(Function), getSuiteById: expect.any(Function),
  }), seed, maxRounds);
  expect(deps.disconnect).toHaveBeenCalledOnce();
  expect(deps.stdout).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
    runId, outcome: 'optimization_completed', roundScores: [0.5, 0.75],
    baseline: { optimization: 0.25, heldOut: 0.75 },
    winner: { optimization: 0.75, heldOut: 0.5 },
    splitSizes: { optimization: 4, heldOut: 4 }, heldOutDifference: -0.25,
  }));
  expect(deps.stderr).not.toHaveBeenCalled();
});

it('waits for disconnect to finish before printing a completed result', async () => {
  const { deps } = setup();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const disconnecting = new Promise<void>((resolve) => { started = resolve; });
  deps.disconnect.mockImplementationOnce(() => {
    started();
    return pending;
  });

  const running = runOptimizationCli(validArgs, deps);
  await disconnecting;
  expect(deps.stdout).not.toHaveBeenCalled();
  release();
  await expect(running).resolves.toBe(0);
  expect(deps.stdout).toHaveBeenCalledOnce();
});

it.each([
  { operation: 'loadConfig', code: 'invalid_config' },
  { operation: 'connect', code: 'database_connection_failed' },
  { operation: 'createGateway', code: 'optimization_failed' },
  { operation: 'runJob', code: 'optimization_failed' },
  { operation: 'disconnect', code: 'disconnect_failed' },
] as const)('reports only a safe code when $operation fails', async ({ operation, code }) => {
  const { deps } = setup();
  deps[operation].mockImplementationOnce(() => { throw new Error(secret); });

  await expect(runOptimizationCli(validArgs, deps)).resolves.toBe(1);
  expect(deps.stderr).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ error: code }));
  expect(deps.stdout).not.toHaveBeenCalled();
  expect(deps.disconnect).toHaveBeenCalledOnce();
  if (operation === 'loadConfig' || operation === 'connect') expect(deps.createGateway).not.toHaveBeenCalled();
  if (operation === 'loadConfig' || operation === 'connect' || operation === 'createGateway') {
    expect(deps.runJob).not.toHaveBeenCalled();
  }
});

it.each(['run_budget_exhausted', 'aborted', 'bad_request', 'auth'] as const)('preserves the LlmError kind %s', async (kind) => {
  const { deps } = setup();
  deps.runJob.mockRejectedValueOnce(new LlmError(kind, secret));
  deps.disconnect.mockRejectedValueOnce(new Error(secret));

  await expect(runOptimizationCli(validArgs, deps)).resolves.toBe(1);
  expect(deps.stderr).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ error: kind }));
  expect(deps.disconnect).toHaveBeenCalledOnce();
  expect(deps.stdout).not.toHaveBeenCalled();
});

it('prints the phase saved for a timeout and keeps the raw error out of the output', async () => {
  const { deps } = setup();
  const failure = { phase: 'meta_proposal', errorKind: 'timeout' } as const;
  const fail = vi.spyOn(RunStore.prototype, 'failOptimization').mockResolvedValue({
    ...outcome.run, status: 'failed', failureCode: 'evaluation_failed', optimizationFailure: failure,
  });
  deps.runJob.mockImplementationOnce(async (id, stores) => {
    await stores.failOptimization(id, 'evaluation_failed', failure);
    throw new LlmError('timeout', secret);
  });

  await expect(runOptimizationCli(validArgs, deps)).resolves.toBe(1);
  expect(fail).toHaveBeenCalledExactlyOnceWith(runId, 'evaluation_failed', failure);
  expect(deps.stderr).toHaveBeenCalledExactlyOnceWith('{"error":"timeout","phase":"meta_proposal"}');
  expect(deps.stdout).not.toHaveBeenCalled();
});

it('reports not_claimed and disconnects without printing a result', async () => {
  const { deps } = setup();
  deps.runJob.mockResolvedValueOnce({ status: 'not_claimed' });

  await expect(runOptimizationCli(validArgs, deps)).resolves.toBe(1);
  expect(deps.stderr).toHaveBeenCalledExactlyOnceWith('{"error":"not_claimed"}');
  expect(deps.disconnect).toHaveBeenCalledOnce();
  expect(deps.stdout).not.toHaveBeenCalled();
});

it('fails closed if a completed job does not return a persisted summary', async () => {
  const { deps } = setup();
  deps.runJob.mockResolvedValueOnce({ ...outcome, run: { ...outcome.run, optimizationSummary: undefined } });

  await expect(runOptimizationCli(validArgs, deps)).resolves.toBe(1);
  expect(deps.stderr).toHaveBeenCalledExactlyOnceWith('{"error":"optimization_summary_missing"}');
  expect(deps.disconnect).toHaveBeenCalledOnce();
  expect(deps.stdout).not.toHaveBeenCalled();
});
