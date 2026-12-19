import type { IncomingMessage, ServerResponse } from 'node:http';
import request from 'supertest';
import { correlationMiddleware } from '../correlation/correlation-middleware.ts';
import { createLogger } from './logger.ts';
import { requestLogger } from './request-logger.ts';

/** The shape of the line `requestLogger` writes, so tests read fields without casts. */
interface RequestLogLine {
  level: number;
  correlationId?: string;
  responseTime: number;
  req: { id: string; method: string; url: string; userAgent?: string };
  res: { statusCode: number };
}

// The logger writes into this array instead of stdout, so each test can read what was logged.
// It is emptied before every test (`beforeEach` below), so tests cannot see each other's lines.
const lines: string[] = [];
const logger = createLogger({
  service: 'test-service',
  level: 'info',
  pretty: false,
  destination: {
    write: (line: string) => {
      lines.push(line);
    },
  },
});

/*
 * A tiny Node request handler with the same middleware order as the gateway: correlation first,
 * then request logging, then "the route". The route answers with the status code taken from the
 * path, so one handler covers every case: `GET /status/404` answers 404, anything else 200.
 * Plain Node instead of Express keeps Express out of this library; the gateway's tests cover
 * the real Express app.
 */
const correlation = correlationMiddleware();
const logRequests = requestLogger(logger);
const handler = (req: IncomingMessage, res: ServerResponse) =>
  correlation(req, res, () =>
    logRequests(req, res, () => {
      res.statusCode = Number(req.url?.split('/status/')[1]) || 200;
      res.end();
    }),
  );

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

describe('requestLogger', () => {
  beforeEach(() => {
    lines.length = 0;
  });

  it('writes one line per request with method, url, status and response time', async () => {
    // The point of request logging: every request leaves a record of what was asked, what was
    // answered and how long it took, without any route having to log it.
    await request(handler).get('/status/201');

    const line = onlyLine();
    expect(line.req).toMatchObject({ method: 'GET', url: '/status/201' });
    expect(line.res).toEqual({ statusCode: 201 });
    expect(line.responseTime).toBeTypeOf('number');
  });

  it('uses the correlation id as the request id', async () => {
    // One id per request everywhere: in the `X-Request-Id` header the client gets, in `req.id`
    // and in `correlationId`. Without `genReqId`, pino-http would add its own counter (1, 2, 3)
    // as a second, different id.
    const response = await request(handler).get('/');

    const line = onlyLine();
    expect(line.req.id).toBe(response.headers['x-request-id']);
    expect(line.correlationId).toBe(line.req.id);
  });

  // One test per status class, from a table: the same steps, only the inputs differ.
  // pino writes levels as numbers: info 30, warn 40, error 50.
  it.each([
    { status: 500, level: 'error', pinoLevel: 50 },
    { status: 404, level: 'warn', pinoLevel: 40 },
    { status: 202, level: 'info', pinoLevel: 30 },
  ])(
    'logs $status responses at $level level',
    async ({ status, pinoLevel }) => {
      // Server faults (5xx) must stand out as errors, client mistakes (4xx) as warnings, so
      // alerts can trigger on errors without firing for every bad request.
      await request(handler).get(`/status/${status}`);

      expect(onlyLine().level).toBe(pinoLevel);
    },
  );

  it('does not log health probes', async () => {
    // Docker and Kubernetes call the probes every few seconds; logging them would bury the real
    // requests under thousands of identical lines.
    await request(handler).get('/health/live');

    expect(lines).toHaveLength(0);
  });

  it('still logs the public health endpoint', async () => {
    // Only the probes are skipped. `/api/v1/health` is a real API call and must stay visible.
    await request(handler).get('/api/v1/health');

    expect(lines).toHaveLength(1);
  });

  it('logs no request headers except the user agent', async () => {
    // Protects the allowlist serializer (ADR 0006, "Secrets in logs and errors"): the session
    // cookie and the bearer token must never reach a log line, and neither must any header we
    // did not choose to log on purpose.
    await request(handler)
      .get('/')
      .set('Cookie', '__Host-sid=s3cret')
      .set('Authorization', 'Bearer abc.def')
      .set('User-Agent', 'test-agent');

    // Checked on the raw output, not the parsed fields: that also catches a secret leaking under
    // some other key.
    expect(lines.join('')).not.toContain('s3cret');
    expect(lines.join('')).not.toContain('abc.def');
    const line = onlyLine();
    expect(line.req).not.toHaveProperty('headers');
    expect(line.req.userAgent).toBe('test-agent');
  });

  it('takes exactly three parameters, so Express treats it as normal middleware', () => {
    // Express counts a middleware's parameters: with four it would become an error handler and be
    // skipped on every normal request (see docs/technologies.md).
    expect(requestLogger(logger).length).toBe(3);
  });
});
