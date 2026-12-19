import request from 'supertest';
import { createLogger } from '@blog/observability';
import { createApp, type AppOptions } from './app.ts';

const silentLogger = createLogger({
  service: 'gateway',
  level: 'silent',
  pretty: false,
});

const buildApp = (options: Partial<AppOptions> = {}) =>
  createApp({
    logger: silentLogger,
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

// A UUIDv7: 8-4-4-4-12 hex digits, the version digit `7` at the start of the third group, and the
// variant (8, 9, a or b) at the start of the fourth.
const UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const lines: string[] = [];
const app = createApp({
  logger: createLogger({
    service: 'gateway',
    level: 'info',
    pretty: false,
    destination: {
      write: (line: string) => {
        lines.push(line);
      },
    },
  }),
});

/** The shape of the line `requestLogger` writes, so tests read fields without casts. */
interface RequestLogLine {
  level: number;
  correlationId?: string;
  responseTime: number;
  req: { id: string; method: string; url: string; userAgent?: string };
  res: { statusCode: number };
}

/**
 * The single line written for the request, parsed. Fails the test with a clear message when
 * there is no line or more than one, instead of a confusing "cannot read property of undefined"
 * further down.
 *
 * pino-http writes its line when the response is finished, which is before supertest hands the
 * response back to the test, so the line is always there by the time this runs.
 */
function onlyLine(): RequestLogLine {
  const [line, ...rest] = lines;
  if (line === undefined || rest.length > 0) {
    throw new Error(`expected exactly one log line, got ${lines.length}`);
  }
  return JSON.parse(line) as RequestLogLine;
}

describe('gateway request logging', () => {
  beforeEach(() => {
    lines.length = 0;
  });

  it('returns a UUIDv7 correlation id in the X-Request-Id header', async () => {
    const res = await request(app).get('/api/v1/health');
    expect(res.headers['x-request-id']).toMatch(UUID_V7_PATTERN);
  });

  it('logs each API request with the same id the client received', async () => {
    const res = await request(app).get('/api/v1/health');
    const line = onlyLine();

    expect(lines).toHaveLength(1);
    expect(line.req.id).toBe(res.headers['x-request-id']);
    expect(line.correlationId).toBe(line.req.id);
  });

  it('returns a UUIDv7 correlation id in the X-Request-Id header', async () => {
    await request(app).get('/health/live');
    expect(lines).toHaveLength(0);
  });
});
