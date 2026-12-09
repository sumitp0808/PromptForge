import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from '../src/app.js';

it('returns 200 when the database is reachable', async () => {
  const app = createApp({ checkDb: async () => true });
  const response = await request(app).get('/health').expect(200);

  expect(response.body).toEqual({ status: 'ok', db: 'up', uptime: expect.any(Number) });
});

it('returns 503 when the database is unreachable', async () => {
  const app = createApp({ checkDb: async () => false });
  const response = await request(app).get('/health').expect(503);

  expect(response.body).toEqual({ status: 'degraded', db: 'down', uptime: expect.any(Number) });
});

it('returns 503 when the database check rejects', async () => {
  const app = createApp({
    checkDb: async () => {
      throw new Error('Ping failed');
    },
  });
  const response = await request(app).get('/health').expect(503);

  expect(response.body).toEqual({ status: 'degraded', db: 'down', uptime: expect.any(Number) });
});
