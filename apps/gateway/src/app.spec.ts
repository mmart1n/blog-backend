import request from 'supertest';
import { createLogger } from '@blog/observability';
import {
  captureLogger,
  UUID_V7_PATTERN,
  type RequestLogLine,
} from '@blog/observability/testing';
import { createApp, type AppOptions } from './app.ts';

// These tests check routes, not logging, so the logger writes nothing.
const silentLogger = createLogger({
  service: 'gateway',
  level: 'silent',
  pretty: false,
});

// The site's own origin in these tests. Every write must send it, or the CSRF check refuses it
// before the test reaches what it is about.
const TEST_ORIGIN = 'https://localhost';

const buildApp = (options: Partial<AppOptions> = {}) =>
  createApp({
    logger: silentLogger,
    allowedOrigins: [TEST_ORIGIN],
    ...options,
  });

describe('gateway app', () => {
  it.each(['/health/live', '/health/ready', '/api/v1/health'])(
    'GET %s returns 200 ok',
    async (path) => {
      const res = await request(buildApp()).get(path);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    },
  );

  it('returns 503 when a readiness check fails', async () => {
    const app = buildApp({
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
    const app = buildApp({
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
    const res = await request(buildApp()).get('/v1/health');
    expect(res.status).toBe(404);
  });

  it('returns 404 for unknown routes and hides the framework', async () => {
    const res = await request(buildApp()).get('/nope');
    expect(res.status).toBe(404);
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('gateway request logging', () => {
  // The library's own tests prove each middleware works on its own. These prove the gateway
  // registered them, and in the right order: correlation first, then request logging.
  const { logger, lines, onlyLine, clear } = captureLogger({
    service: 'gateway',
  });
  const app = createApp({ logger, allowedOrigins: [TEST_ORIGIN] });

  beforeEach(() => {
    clear();
  });

  it('returns a UUIDv7 correlation id in the X-Request-Id header', async () => {
    const res = await request(app).get('/api/v1/health');

    expect(res.headers['x-request-id']).toMatch(UUID_V7_PATTERN);
  });

  it('logs each API request with the same id the client received', async () => {
    // If request logging were registered before the correlation middleware, it would find no id
    // and make up its own, and the line would not match the header the client got.
    const res = await request(app).get('/api/v1/health');

    const line = onlyLine<RequestLogLine>();
    expect(line.req.id).toBe(res.headers['x-request-id']);
    expect(line.correlationId).toBe(line.req.id);
  });

  it('does not log health probes', async () => {
    // Docker calls the probes every few seconds; they must not flood the log.
    await request(app).get('/health/live');

    expect(lines).toHaveLength(0);
  });
});

// The library's tests (libs/http) check every error case in detail. These prove the gateway
// registered the handlers in the right place. The values are plain strings on purpose: this is the
// contract the FE receives, so renaming a constant by mistake must fail here.
describe('gateway errors', () => {
  // `notFoundHandler()` only passes a NotFoundError on; the problem+json body is built by
  // `errorHandler()`. So this one request proves both are registered, after the routes.
  it('answers an unknown route with a problem+json 404', async () => {
    const res = await request(buildApp()).get('/api/v1/no-such-route');

    expect(res.status).toBe(404);
    expect(res.type).toBe('application/problem+json');
    expect(res.body.code).toBe('ROUTE_NOT_FOUND');
  });

  // Proves the order: the error handler runs inside the correlation middleware's context. If it
  // were registered before it, there would be no id and `instance` would be missing.
  it("puts the request's X-Request-Id into instance", async () => {
    const res = await request(buildApp()).get('/api/v1/no-such-route');

    expect(res.body.instance).toBe(`urn:uuid:${res.headers['x-request-id']}`);
  });
});

// The library tests (libs/http) cover how each body error is answered. These prove the gateway
// registered the parser with its limit, inside the correlation context. The parser runs before
// routing, so any URL works, even one with no route: the body is rejected before a 404 could be.
describe('gateway JSON bodies', () => {
  // Malformed JSON is the client's mistake: 400, not a 500.
  it('answers malformed JSON with 400 MALFORMED_JSON', async () => {
    const res = await request(buildApp())
      .post('/api/v1/anything')
      .set('Origin', TEST_ORIGIN)
      .set('Content-Type', 'application/json')
      .send('{"a": zqx}');

    expect(res.status).toBe(400);
    expect(res.type).toBe('application/problem+json');
    expect(res.body.code).toBe('MALFORMED_JSON');
    expect(res.body.instance).toBe(`urn:uuid:${res.headers['x-request-id']}`);
  });

  // The 100 KB cap (ADR 0006): just over it is refused, before the body is read in full.
  it('answers a body over 100 KB with 413 PAYLOAD_TOO_LARGE', async () => {
    const res = await request(buildApp())
      .post('/api/v1/anything')
      .set('Origin', TEST_ORIGIN)
      .send({ text: 'x'.repeat(100 * 1024) });

    expect(res.status).toBe(413);
    expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
  });

  // The other side of the limit: a normal body is parsed, and the request goes on to routing.
  // With no route at this URL, that means our 404, which proves the parser let it through.
  it('lets a body under the limit through to routing', async () => {
    const res = await request(buildApp())
      .post('/api/v1/anything')
      .set('Origin', TEST_ORIGIN)
      .send({ text: 'x'.repeat(1024) });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('ROUTE_NOT_FOUND');
  });
});

// helmet's own tests prove each header is right. These prove the gateway registered it before
// anything that can answer, errors included.
describe('gateway security headers', () => {
  it.each([
    { name: 'a normal response', path: '/health/live' },
    { name: 'an error response', path: '/api/v1/no-such-route' },
  ])('sets the security headers on $name', async ({ path }) => {
    const res = await request(buildApp()).get(path);

    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeDefined();
  });

  it('does not say it runs on Express', async () => {
    const res = await request(buildApp()).get('/');

    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('gateway trusted proxies', () => {
  it('trusts no proxy when none is configured', () => {
    expect(buildApp().get('trust proxy')).toBe(0);
  });

  it('trusts exactly the configured number of proxies', () => {
    expect(buildApp({ trustProxyHops: 1 }).get('trust proxy')).toBe(1);
  });
});

// The library tests (libs/http) cover every origin case. This proves the gateway registered the
// check, and before the JSON parser.
describe('gateway origin check', () => {
  // Broken JSON from another site: if the parser ran first, the answer would be 400
  // MALFORMED_JSON. 403 proves the forged request is refused before its body is even parsed.
  it('refuses a forged write before parsing its body', async () => {
    const res = await request(buildApp())
      .post('/api/v1/anything')
      .set('Origin', 'https://evil.com')
      .set('Content-Type', 'application/json')
      .send('{"a": zqx}');

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ORIGIN_NOT_ALLOWED');
  });
});
