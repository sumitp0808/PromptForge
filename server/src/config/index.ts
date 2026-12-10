import { z } from 'zod';

const envNumber = z.string().trim().min(1).pipe(z.coerce.number());
const frontendOrigin = z.string().trim().pipe(z.url({ protocol: /^https?$/ }))
  .transform((value) => new URL(value))
  .refine((url) => url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash,
    'Expected a frontend origin without credentials, a path, a query, or a fragment')
  .transform((url) => url.origin);

const modelPrices = z.record(z.string().min(1), z.strictObject({
  inputPerMillion: z.number().nonnegative(),
  outputPerMillion: z.number().nonnegative(),
}));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: envNumber.pipe(z.number().int().min(1).max(65535)).default(4000),
  FRONTENT_URL: frontendOrigin.optional(),
  MONGODB_URI: z.string().trim().min(1),
  GEMINI_API_KEY: z.string().optional(),
  LLM_PRICING_USD_JSON: z.string().transform((value, ctx) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Must be JSON' });
      return z.NEVER;
    }
  }).pipe(modelPrices).optional(),
  OPTIMIZATION_WORKER_ENABLED: z.enum(['true', 'false']).transform((value) => value === 'true').default(false),
  TARGET_MODEL: z.string().default('gemini-3.5-flash-lite'),
  SWAP_MODEL: z.string().default('gemini-3.1-flash-lite'),
  META_MODELS: z.string()
    .transform((value) => value.split(',').map((model) => model.trim()))
    .pipe(z.array(z.string().min(1)))
    .readonly()
    .prefault('gemini-3.6-flash'),
  TARGET_RPM: envNumber.default(12),
  META_RPM: envNumber.default(4),
  TARGET_DAILY_GUARD: envNumber.default(450),
  META_DAILY_GUARD: envNumber.default(18),
  MAX_TARGET_CALLS_PER_RUN: envNumber.default(200),
}).superRefine((config, ctx) => {
  if (!config.OPTIMIZATION_WORKER_ENABLED) return;

  for (const key of ['GEMINI_API_KEY', 'TARGET_MODEL', 'SWAP_MODEL'] as const) {
    if (!config[key]?.trim()) ctx.addIssue({ code: 'custom', path: [key], message: 'Must be nonblank' });
  }
  for (const key of ['TARGET_RPM', 'META_RPM'] as const) {
    if (config[key] <= 0 || !Number.isFinite(60_000 / config[key])) {
      ctx.addIssue({ code: 'custom', path: [key], message: 'Must define a positive rate' });
    }
  }
  for (const key of ['TARGET_DAILY_GUARD', 'META_DAILY_GUARD'] as const) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 0) {
      ctx.addIssue({ code: 'custom', path: [key], message: 'Must be a nonnegative safe integer' });
    }
  }
}).readonly();

export type Config = z.infer<typeof envSchema>;

export function parseConfig(env: NodeJS.ProcessEnv): Config {
  return envSchema.parse(env);
}

export let config: Config | undefined;

export function loadConfig(): Config {
  if (config) return config;

  try {
    config = parseConfig(process.env);
    return config;
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;

    const variables = new Set(error.issues.map(({ path }) => path[0]));
    console.error(`Invalid environment variables: ${[...variables].join(', ')}`);
    process.exit(1);
  }
}
