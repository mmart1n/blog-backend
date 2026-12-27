import express from 'express';
import request from 'supertest';
import { errorHandler } from '../errors/error-handler.ts';
import { isAllowedOrigin, requireAllowedOrigin } from './origin-check.ts';

const ALLOWED = 'https://localhost';

// A minimal app: the check, one route that answers every method, and our error handler, so a
// refusal comes back as the real problem+json response.
function buildApp(allowedOrigins: readonly string[]) {
  const app = express();
  app.use(requireAllowedOrigin(allowedOrigins));
  app.all('/thing', (_req, res) => {
    res.json({ ok: true });
  });
  app.use(errorHandler());
  return app;
}

describe('isAllowedOrigin', () => {
  it('allows an origin on the list', () => {
    expect(isAllowedOrigin(ALLOWED, [ALLOWED])).toBe(true);
  });

  // Exact match only. The last two are the classic holes of "starts with" and "includes" checks:
  // both are addresses an attacker can own.
  it.each([
    { name: 'a missing origin', origin: undefined },
    { name: 'another site', origin: 'https://evil.com' },
    {
      name: 'a site whose name starts with ours',
      origin: 'https://localhost.evil.com',
    },
    {
      name: 'a site that mentions ours',
      origin: 'https://evil.com/?https://localhost',
    },
  ])('refuses $name', ({ origin }) => {
    expect(isAllowedOrigin(origin, [ALLOWED])).toBe(false);
  });
});

describe('requireAllowedOrigin', () => {
  const app = buildApp([ALLOWED]);

  // Every write method reaches the route when it comes from our own site. This is also the test
  // for the "hangs forever" bug: without `next()`, these requests would never get an answer.
  it.each(['post', 'put', 'patch', 'delete'] as const)(
    'lets a %s from an allowed origin through',
    async (method) => {
      const res = await request(app)[method]('/thing').set('Origin', ALLOWED);

      expect(res.status).toBe(200);
    },
  );

  // A forged write gets our normal error response, so the FE and the logs see a known code.
  it('refuses a write from another origin with a 403 ORIGIN_NOT_ALLOWED problem', async () => {
    const res = await request(app)
      .post('/thing')
      .set('Origin', 'https://evil.com');

    expect(res.status).toBe(403);
    expect(res.type).toBe('application/problem+json');
    expect(res.body.code).toBe('ORIGIN_NOT_ALLOWED');
  });

  // Option A (ADR 0015): no header is not a free pass.
  it('refuses a write without an Origin header', async () => {
    const res = await request(app).post('/thing');

    expect(res.status).toBe(403);
  });

  // The safe methods are listed, not the unsafe ones, so a method nobody thought of is checked.
  it('treats an unknown method as a write', async () => {
    const res = await request(app).propfind('/thing');

    expect(res.status).toBe(403);
  });

  // Reads change nothing, so they are never checked, even from another site.
  it.each(['get', 'head', 'options'] as const)(
    'lets a %s through from any origin',
    async (method) => {
      const client = request(app);
      const res = await client[method]('/thing').set(
        'Origin',
        'https://evil.com',
      );

      expect(res.status).toBe(200);
    },
  );

  // Fails closed: an empty list allows no write at all, never every write.
  it('refuses every write when the list is empty', async () => {
    const res = await request(buildApp([]))
      .post('/thing')
      .set('Origin', ALLOWED);

    expect(res.status).toBe(403);
  });
});
