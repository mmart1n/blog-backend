import express from 'express';
import request from 'supertest';
import {
  ERROR_DOCS_URL,
  ErrorCode,
  PROBLEM_CONTENT_TYPE,
} from '@blog/contracts';
import { correlationMiddleware, requestLogger } from '@blog/observability';
import { captureLogger, UUID_V7_PATTERN } from '@blog/observability/testing';
import { NotFoundError } from './app-error.ts';
import { errorHandler, notFoundHandler } from './error-handler.ts';

/** The fields of pino's standard error serializer that these tests read from the log line. */
interface ErrorLogLine {
  err?: { type: string; message: string; stack: string };
}

interface BuildAppOptions {
  /** `false` builds an app without the correlation middleware, so no request has an id. */
  withCorrelation?: boolean;
}

/**
 * A small Express app wired like the gateway: correlation, then the request logger, then the
 * routes, then `notFoundHandler()` and `errorHandler()` last. Each route fails in one specific
 * way, and each test picks the route it needs.
 *
 * A new app (and a new captured logger) per test, so log lines never leak between tests.
 */
function buildApp({ withCorrelation = true }: BuildAppOptions = {}) {
  const captured = captureLogger();
  const app = express();

  if (withCorrelation) {
    app.use(correlationMiddleware());
  }
  app.use(requestLogger(captured.logger));

  // Our own error: its status, code and detail are meant for the client.
  app.get('/app-error', () => {
    throw new NotFoundError(
      ErrorCode.ROUTE_NOT_FOUND,
      'No post with this slug',
    );
  });
  // An unexpected error whose message must never reach the client.
  app.get('/plain-error', () => {
    throw new Error('secret db detail');
  });
  // The throw comes after an `await`, so it is a real promise rejection: the case Express 4 missed.
  app.get('/async-error', async () => {
    await Promise.resolve();
    throw new Error('secret db detail');
  });
  app.get('/non-error', () => {
    throw 'oops';
  });
  // The response has started (headers and a first chunk are sent) before the failure.
  app.get('/partial', (_req, res, next) => {
    res.write('partial');
    next(new Error('stream failed'));
  });

  app.use(notFoundHandler());
  app.use(errorHandler());

  return { app, captured };
}

describe('notFoundHandler', () => {
  // A request that matches no route must get our problem+json 404, not Express's default HTML
  // "Cannot GET /..." page.
  it('answers an unknown route with 404 ROUTE_NOT_FOUND', async () => {
    const { app } = buildApp();

    const response = await request(app).get('/no-such-route');

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      status: 404,
      code: ErrorCode.ROUTE_NOT_FOUND,
      title: 'Route not found',
    });
  });
});

describe('errorHandler', () => {
  // Restores every spy after each test, even one whose assertions failed halfway. A spy left in
  // place would keep `console.error` silent for every later test in this file.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('the response body', () => {
    // The FE and API clients detect an error body by this content type (RFC 9457). Protects the
    // `.type()` before `.json()` order: the other way round, it would be plain application/json.
    it('is sent as application/problem+json', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/app-error');

      expect(response.type).toBe(PROBLEM_CONTENT_TYPE);
    });

    // Our own errors are passed through as they are: the client sees the status, code and detail
    // the throwing code chose.
    it('answers an AppError with its own status, code and detail', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/app-error');

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({
        status: 404,
        code: ErrorCode.ROUTE_NOT_FOUND,
        detail: 'No post with this slug',
      });
    });

    // `type` must point at the GitHub anchor of the code's heading in docs/errors.md. GitHub
    // lowercases a heading and keeps the underscores, so `## INTERNAL_ERROR` is `#internal_error`.
    it("links type to the code's section in docs/errors.md", async () => {
      const { app } = buildApp();

      const response = await request(app).get('/plain-error');

      expect(response.body.type).toBe(`${ERROR_DOCS_URL}#internal_error`);
    });

    // `instance` lets a user report one exact failure: it is the same id as the X-Request-Id
    // header and the correlationId on every log line of that request.
    it('sets instance to the correlation id as a urn:uuid', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/app-error');
      const correlationId = response.headers['x-request-id'];

      expect(correlationId).toMatch(UUID_V7_PATTERN);
      expect(response.body.instance).toBe(`urn:uuid:${correlationId}`);
    });

    // Without an id, the field is left out rather than sent as "urn:uuid:undefined".
    it('leaves instance out when there is no correlation id', async () => {
      const { app } = buildApp({ withCorrelation: false });

      const response = await request(app).get('/app-error');

      expect(response.body).not.toHaveProperty('instance');
    });
  });

  describe('unknown errors', () => {
    // Error messages from libraries can contain SQL, file paths or hostnames. The client gets a
    // generic 500 with no detail; the real message only goes to the server log.
    it('answers with a generic 500 and never shows the original message', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/plain-error');

      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({
        status: 500,
        code: ErrorCode.INTERNAL_ERROR,
        title: 'Internal server error',
      });
      expect(response.body).not.toHaveProperty('detail');
      expect(response.text).not.toContain('secret db detail');
    });

    // Express 5 forwards a rejected promise to the error handler. Under Express 4 this request
    // would hang with no response (see "How errors from async routes reach the error handler"
    // in docs/technologies.md).
    it('handles a rejected promise from an async route', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/async-error');

      expect(response.status).toBe(500);
      expect(response.body.code).toBe(ErrorCode.INTERNAL_ERROR);
      expect(response.text).not.toContain('secret db detail');
    });

    // JavaScript can throw any value. The handler must not assume `.message` or `.stack` exist.
    it('handles a thrown value that is not an Error', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/non-error');

      expect(response.status).toBe(500);
      expect(response.body.code).toBe(ErrorCode.INTERNAL_ERROR);
    });
  });

  describe('logging', () => {
    // "Log once": the error is attached to pino-http's single request line, and it is the
    // ORIGINAL error (real class and message), not our generic 500 wrapper.
    it('attaches the original error to the request log line for a 5xx', async () => {
      const { app, captured } = buildApp();

      await request(app).get('/plain-error');

      const line = captured.onlyLine<ErrorLogLine>();
      expect(line.err).toMatchObject({
        type: 'Error',
        message: 'secret db detail',
      });
      expect(line.err?.stack).toContain('secret db detail');
    });

    // A 4xx is the client's mistake and expected; a stack trace on its log line is only noise.
    it('does not attach an error to the log line for a 4xx', async () => {
      const { app, captured } = buildApp();

      await request(app).get('/app-error');

      expect(captured.onlyLine<ErrorLogLine>().err).toBeUndefined();
    });
  });

  // Once headers are sent, a second status and body cannot be sent: trying would throw
  // ERR_HTTP_HEADERS_SENT. The handler passes the error on, and Express's default handler cuts
  // the connection, so the client sees an incomplete response instead of a wrong "success".
  it('hands the error to Express when the response has already started', async () => {
    // Express's default handler prints the error to stderr. The spy keeps the test output clean
    // and proves the error really was handed on to Express.
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const { app } = buildApp();

    await expect(request(app).get('/partial')).rejects.toThrow();
    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'stream failed' }),
    );
  });
});
