import request from 'supertest';
import { createApp } from './app.ts';

describe('gateway app', () => {
  it.each(['/health/live', '/health/ready', '/api/v1/health'])(
    'GET %s returns 200 ok',
    async (path) => {
      const res = await request(createApp()).get(path);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    },
  );

  it('returns 503 when a readiness check fails', async () => {
    const app = createApp({
      readinessChecks: [
        async () => {
          throw new Error('down');
        },
      ],
    });
    for (const path of ['/health/ready', '/api/v1/health']) {
      const res = await request(app).get(path);
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ status: 'unavailable' });
    }
  });

  it('keeps liveness up when a readiness check fails', async () => {
    const app = createApp({
      readinessChecks: [
        async () => {
          throw new Error('down');
        },
      ],
    });
    const res = await request(app).get('/health/live');
    expect(res.status).toBe(200);
  });

  it('serves the public API only under /api/v1', async () => {
    const res = await request(createApp()).get('/v1/health');
    expect(res.status).toBe(404);
  });

  it('returns 404 for unknown routes and hides the framework', async () => {
    const res = await request(createApp()).get('/nope');
    expect(res.status).toBe(404);
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});
