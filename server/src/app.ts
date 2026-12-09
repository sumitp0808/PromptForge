import express from 'express';
import { createRunRouter } from './runs/runRoutes.js';
import type { RunRouteDependencies } from './runs/runRoutes.js';

type AppOptions = { checkDb: () => Promise<boolean>; runs?: RunRouteDependencies };

export function createApp({ checkDb, runs }: AppOptions) {
  const app = express();
  // The run router handles its own JSON parse failures.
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
