import type { Config } from '../config/index.js';
import { CachedProvider } from './cachedProvider.js';
import { realClock, throwIfAborted } from './clock.js';
import type { Clock } from './clock.js';
import { isLlmError, LlmError } from './errors.js';
import { GeminiProvider } from './geminiProvider.js';
import { MongoQuotaStore } from './mongoQuotaStore.js';
import { MongoResponseCacheStore } from './mongoResponseCacheStore.js';
import { QuotaGuardedProvider } from './quotaGuardedProvider.js';
import { dailyLimitsFromConfig, QuotaLedger } from './quotaLedger.js';
import type { QuotaStore } from './quotaStore.js';
import { ResilientProvider } from './resilientProvider.js';
import type { ResponseCacheStore } from './responseCacheStore.js';
import type { CallOptions, LlmProvider, LlmRequest, LlmResponse } from './types.js';

export type LlmGatewayConfig = Pick<Config,
  'GEMINI_API_KEY' | 'TARGET_MODEL' | 'SWAP_MODEL' | 'META_MODELS' |
  'TARGET_RPM' | 'META_RPM' | 'TARGET_DAILY_GUARD' | 'META_DAILY_GUARD' | 'LLM_PRICING_USD_JSON'>;

export type LlmGatewayOptions = {
  provider?: LlmProvider;
  quotaStore?: QuotaStore;
  cacheStore?: ResponseCacheStore;
  clock?: Clock;
  wallNow?: () => number;
  random?: () => number;
};

type GatewayRequest = Omit<LlmRequest, 'model'>;
const META_REQUEST_TIMEOUT_MS = 90_000;

export interface LlmGateway {
  bindTargetModel(model: string): Pick<LlmGateway, 'generateTarget'>;
  generateTarget(request: GatewayRequest, opts?: CallOptions): Promise<LlmResponse>;
  generateSwap(request: GatewayRequest, opts?: CallOptions): Promise<LlmResponse>;
  generateMeta(request: GatewayRequest, opts?: CallOptions): Promise<LlmResponse>;
}

function withoutTargetBudget(opts?: CallOptions): CallOptions | undefined {
  if (!opts?.targetAttemptBudget) return opts;
  const { targetAttemptBudget: _budget, ...otherOptions } = opts;
  return otherOptions;
}

function defaultProvider(apiKey: string | undefined): LlmProvider {
  if (!apiKey?.trim()) throw new LlmError('auth', 'Gemini API key is missing');
  return new GeminiProvider({ apiKey });
}

export function createLlmGateway(config: LlmGatewayConfig, options: LlmGatewayOptions = {}): LlmGateway {
  const provider = options.provider ?? defaultProvider(config.GEMINI_API_KEY);
  const clock = options.clock ?? realClock;
  const { TARGET_MODEL: target, SWAP_MODEL: swap, TARGET_RPM: targetRpm, META_RPM: metaRpm } = config;
  const rpm = new Map([[target, targetRpm], [swap, targetRpm]]);
  for (const model of config.META_MODELS) {
    rpm.set(model, Math.min(rpm.get(model) ?? metaRpm, metaRpm));
  }

  const ledger = new QuotaLedger(options.quotaStore ?? new MongoQuotaStore(), dailyLimitsFromConfig(config),
    options.wallNow);
  const prices = new Map(Object.entries(config.LLM_PRICING_USD_JSON ?? {}));
  const resilient = new ResilientProvider(new QuotaGuardedProvider(provider, ledger, prices), {
    rpmByModel: Object.fromEntries(rpm),
    clock,
    random: options.random,
  });
  const chain = new CachedProvider(resilient,
    options.cacheStore ?? new MongoResponseCacheStore({ wallNow: options.wallNow }));

  const fallbackModels = [...new Set([...config.META_MODELS, target])];
  const lastMetaModel = fallbackModels.pop() ?? target;

  async function generate(model: string, request: GatewayRequest, opts?: CallOptions): Promise<LlmResponse> {
    throwIfAborted(opts?.signal);
    return chain.generate({ ...request, model }, opts);
  }

  return {
    bindTargetModel(model) {
      if (model !== target && model !== swap) {
        throw new LlmError('bad_request', 'The saved model is not configured for target attempts');
      }
      return { generateTarget: (request, opts) => generate(model, request, opts) };
    },
    generateTarget: (request, opts) => generate(target, request, opts),
    generateSwap: (request, opts) => generate(swap, request, withoutTargetBudget(opts)),
    async generateMeta(request, opts) {
      const callerSignal = opts?.signal;
      throwIfAborted(callerSignal);
      const deadline = new AbortController();
      const timer = new AbortController();
      const signal = callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal;
      const metaOptions = { ...withoutTargetBudget(opts), signal };
      const expiration = clock.sleep(META_REQUEST_TIMEOUT_MS, timer.signal).then(
        () => deadline.abort(),
        () => { if (!timer.signal.aborted) deadline.abort(); },
      );
      try {
        let response: LlmResponse | undefined;
        for (const model of fallbackModels) {
          try {
            response = await generate(model, request, metaOptions);
            break;
          } catch (error) {
            if (!isLlmError(error) || error.kind !== 'daily_quota_exhausted') throw error;
          }
        }
        response ??= await generate(lastMetaModel, request, metaOptions);
        throwIfAborted(signal);
        return response;
      } catch (error) {
        throwIfAborted(callerSignal);
        if (deadline.signal.aborted) throw new LlmError('timeout', 'Meta model request exceeded 90 seconds', { cause: error });
        throw error;
      } finally {
        timer.abort();
        await expiration;
      }
    },
  };
}
