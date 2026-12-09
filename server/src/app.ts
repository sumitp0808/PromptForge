import express from 'express';

export function createApp({ checkDb }: { checkDb: () => Promise<boolean> }) {
  const app = express();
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
