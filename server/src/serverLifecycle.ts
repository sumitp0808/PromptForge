type HttpListener = { close: () => Promise<void> };
type StartWorker = (shutdown: AbortSignal) => Promise<void>;

export type ServerFailureCode =
  | 'gateway_configuration_invalid'
  | 'database_connection_failed'
  | 'http_listen_failed'
  | 'optimization_worker_failed'
  | 'http_close_failed'
  | 'database_disconnect_failed';

export type ServerLifecycleDependencies = {
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  listen: (shutdown: AbortSignal) => Promise<HttpListener>;
  prepareWorker: () => StartWorker;
  logFailure: (code: ServerFailureCode) => void;
};

export async function runServerLifecycle(
  workerEnabled: boolean,
  deps: ServerLifecycleDependencies,
  shutdown: AbortSignal,
): Promise<number> {
  if (shutdown.aborted) return 0;

  let startWorker: StartWorker | undefined;
  try {
    if (workerEnabled) startWorker = deps.prepareWorker();
  } catch {
    deps.logFailure('gateway_configuration_invalid');
    return 1;
  }

  const workerFailure = new AbortController();
  const signal = AbortSignal.any([shutdown, workerFailure.signal]);
  let listener: HttpListener | undefined;
  let httpClosed: Promise<void> | undefined;
  let workerDone: Promise<void> | undefined;
  let exitCode = 0;
  let startupFailure: ServerFailureCode = 'database_connection_failed';

  function reportFailure(code: ServerFailureCode): void {
    exitCode = 1;
    deps.logFailure(code);
  }

  async function closeHttp(http: HttpListener): Promise<void> {
    try {
      await http.close();
    } catch {
      reportFailure('http_close_failed');
    }
  }

  function stopAccepting(): void {
    if (listener) httpClosed ??= closeHttp(listener);
  }

  signal.addEventListener('abort', stopAccepting, { once: true });
  try {
    await deps.connect();
    if (!signal.aborted) {
      startupFailure = 'http_listen_failed';
      listener = await deps.listen(signal);
      if (!signal.aborted) {
        const stopped = new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (startWorker) {
          const start = startWorker;
          workerDone = Promise.resolve().then(async () => {
            if (!signal.aborted) await start(signal);
          }).catch(() => {
            reportFailure('optimization_worker_failed');
            workerFailure.abort();
          });
        }
        await stopped;
      }
    }
  } catch {
    reportFailure(startupFailure);
  } finally {
    signal.removeEventListener('abort', stopAccepting);
    stopAccepting();
    await Promise.all([httpClosed, workerDone]);
    try {
      await deps.disconnect();
    } catch {
      reportFailure('database_disconnect_failed');
    }
  }

  return exitCode;
}
