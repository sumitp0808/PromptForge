import express from 'express';
import type { LlmGateway } from './llm/llmGateway.js';
import { createEvalSuiteRouter } from './eval/evalSuiteRoutes.js';
import type { EvalSuiteStore } from './eval/evalSuiteStore.js';
import { createRunRouter } from './runs/runRoutes.js';
import type { RunRouteDependencies } from './runs/runRoutes.js';
import { createRunStatusRouter } from './runs/runStatusRoutes.js';
import type { RunStatusRouteDependencies } from './runs/runStatusRoutes.js';

type AppOptions = {
  checkDb: () => Promise<boolean>;
  frontendOrigin?: string;
  createEvalSuite?: EvalSuiteStore['create'];
  suggestionGateway?: Pick<LlmGateway, 'generateMeta'>;
  runs?: RunRouteDependencies;
  runStatus?: RunStatusRouteDependencies;
};

export function createApp({ checkDb, frontendOrigin, createEvalSuite, suggestionGateway, runs, runStatus }: AppOptions) {
  const app = express();
  if (frontendOrigin) {
    app.use((request, response, next) => {
      response.vary('Origin');
      if (request.get('Origin') !== frontendOrigin) {
        next();
        return;
      }

      response.set('Access-Control-Allow-Origin', frontendOrigin);
      if (request.method === 'OPTIONS' && request.get('Access-Control-Request-Method')) {
        response.set('Access-Control-Allow-Methods', 'GET, HEAD, POST');
        response.set('Access-Control-Allow-Headers', 'Content-Type');
        response.status(204).end();
        return;
      }
      next();
    });
  }
  if (runStatus) app.use(createRunStatusRouter(runStatus));
  // These routers handle their own JSON parse failures.
  if (createEvalSuite || suggestionGateway) app.use(createEvalSuiteRouter(createEvalSuite, suggestionGateway));
  if (runs) app.use(createRunRouter(runs));
  app.use(express.json());

  app.get('/health', async (_request, response) => {
    let dbIsUp = false;
    try {
      dbIsUp = await checkDb();
    } catch {
      // A failed ping is reported as a degraded health response.
    }

    response.status(dbIsUp ? 200 : 503).json({
      status: dbIsUp ? 'ok' : 'degraded',
      db: dbIsUp ? 'up' : 'down',
      uptime: process.uptime(),
    });
  });

  return app;
}
