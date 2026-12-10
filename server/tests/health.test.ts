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

it('allows the configured frontend origin on API responses and JSON preflight requests', async () => {
  const frontendOrigin = 'https://web.example';
  const app = createApp({ checkDb: async () => true, frontendOrigin });
  await request(app).get('/health').set('Origin', frontendOrigin)
    .expect(200).expect('Access-Control-Allow-Origin', frontendOrigin).expect('Vary', 'Origin');
  await request(app).options('/runs').set('Origin', frontendOrigin)
    .set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'content-type')
    .expect(204).expect('Access-Control-Allow-Origin', frontendOrigin)
    .expect('Access-Control-Allow-Methods', 'GET, HEAD, POST').expect('Access-Control-Allow-Headers', 'Content-Type');
  await request(app).get('/health').set('Origin', 'https://other.example').expect(200)
    .expect((response) => expect(response.headers).not.toHaveProperty('access-control-allow-origin'));
});
