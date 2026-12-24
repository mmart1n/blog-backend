import express, { type ErrorRequestHandler } from 'express';
import request from 'supertest';
import {
  ERROR_DOCS_URL,
  ErrorCode,
  PROBLEM_CONTENT_TYPE,
  type ValidationIssue,
} from '@blog/contracts';
import { correlationMiddleware, requestLogger } from '@blog/observability';
import { captureLogger, UUID_V7_PATTERN } from '@blog/observability/testing';
import {
  AppError,
  NotFoundError,
  TooManyRequestsError,
  ValidationError,
} from './app-error.ts';
import {
  errorHandler,
  notFoundHandler,
  type ErrorHandlerOptions,
} from './error-handler.ts';

/** The fields of pino's standard error serializer that these tests read from the log line. */
interface ErrorLogLine {
  err?: { type: string; message: string; stack: string };
}

interface BuildAppOptions {
  /** `false` builds an app without the correlation middleware, so no request has an id. */
  withCorrelation?: boolean;
  /** Registered after `errorHandler()`, to see what it passes on with `next(err)`. */
  afterErrorHandler?: ErrorRequestHandler;
  /** Handed to `errorHandler()`, to see which errors it reports (Sentry, in the services). */
  reportError?: ErrorHandlerOptions['reportError'];
}

// The issue the `/validation-error` route throws, and that its response must carry unchanged.
const validationIssue: ValidationIssue = {
  in: 'body',
  pointer: '#/title',
  code: 'too_small',
  detail: 'Too short',
};

/**
 * A small Express app wired like the gateway: correlation, then the request logger, then the
 * routes, then `notFoundHandler()` and `errorHandler()` last. Each route fails in one specific
 * way, and each test picks the route it needs.
 *
 * A new app (and a new captured logger) per test, so log lines never leak between tests.
 */
function buildApp({
  withCorrelation = true,
  afterErrorHandler,
  reportError,
}: BuildAppOptions = {}) {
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
  // Something earlier (CORS, later) already set `Vary` before the request failed.
  app.get('/vary', (_req, res) => {
    res.vary('Origin');
    throw new Error('fails after another middleware set Vary');
  });
  app.get('/validation-error', () => {
    throw new ValidationError([validationIssue]);
  });
  // Echoes a JSON body. The tiny limit lets a test go over it without sending a big body.
  app.post('/json', express.json({ limit: '1kb' }), (req, res) => {
    res.json(req.body);
  });
  // An error that happens to carry a `type` we do not handle (some libraries set one).
  app.get('/typed-error', () => {
    // `Object.assign(target, extra)` copies the fields of `extra` onto `target` and returns that
    // same object. So this throws a real `Error` (message and stack, as the handler gets from a
    // library in real life) that also carries `type`: the same shape as a body-parser error. That
    // is the point of the test, because the handler must tell the two apart by the value of
    // `type`, not by whether it is there.
    // Why not simpler: `error.type = ...` on a plain `Error` does not compile, because `Error` has
    // no `type` field. A plain object `{ type: 'constructor' }` is not an `Error`, so the test
    // would no longer show what happens to a real library error. A small `class extends Error`
    // works, but is four extra lines for one test.
    // Why `'constructor'` is the value: see the test that calls this route.
    throw Object.assign(new Error('some library error'), {
      type: 'constructor',
    });
  });
  // A server-side error built the way `http-errors` builds one (body-parser's `stream.not.readable`
  // looks like this): a 5xx `status` and `expose: false`. Hand-made rather than taken from the
  // `http-errors` package, which is only a dependency of body-parser, not of ours.
  app.get('/server-http-error', () => {
    throw Object.assign(new Error('stream is not readable'), {
      status: 500,
      expose: false,
    });
  });
  // An error from some other library that carries `status: 400` for its own reasons, such as the
  // answer it got from another server, but no `expose`: nobody said it is the client's fault.
  app.get('/status-only-error', () => {
    throw Object.assign(new Error('upstream said 400'), { status: 400 });
  });
  // A route with a parameter, so Express's router decodes `:id` before the handler runs. A broken
  // `%` escape in it fails inside the router, and this handler is never reached.
  app.get('/params/:id', (req, res) => {
    res.json({ id: req.params.id });
  });
  // A `URIError` from our own code (decoding something ourselves), without the router's
  // `status: 400`. A bug on our side, so it must stay a 500.
  app.get('/own-uri-error', () => {
    decodeURIComponent('%E0%A4%A');
  });
  // Does what the rate-limit library does over the limit: sets `Retry-After` on the response
  // first, then hands an error to the error handler.
  app.get('/rate-limited', (_req, res) => {
    res.set('Retry-After', '42');
    throw new TooManyRequestsError();
  });
  // Our own 5xx on purpose: what the rate limiter answers when Redis is down and it fails closed.
  app.get('/unavailable', () => {
    throw new AppError({
      status: 503,
      code: ErrorCode.RATE_LIMIT_UNAVAILABLE,
    });
  });

  app.use(notFoundHandler());
  app.use(errorHandler({ reportError }));
  if (afterErrorHandler) {
    app.use(afterErrorHandler);
  }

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

    // Protects the `instanceof ValidationError` check in `toProblem`: the list comes back exactly as
    // thrown (no entry lost or added), and other errors get no `errors` field at all.
    it('adds the errors list to a validation error, and only to it', async () => {
      const { app } = buildApp();

      const [validation, notFound] = await Promise.all([
        request(app).get('/validation-error'),
        request(app).get('/app-error'),
      ]);

      expect(validation.body.errors).toEqual([validationIssue]);
      expect(notFound.body).not.toHaveProperty('errors');
    });

    // Protects what the rate limiter relies on: it sets `Retry-After` and then calls the error
    // handler. If the handler ever reset the response's headers (say, to "start clean"), every
    // 429 would arrive without it, and clients could only guess when to retry, which usually
    // means at once, hitting the limit again.
    it('keeps headers set before the error, such as Retry-After', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/rate-limited');

      expect(response.status).toBe(429);
      expect(response.headers['retry-after']).toBe('42');
      expect(response.body.code).toBe(ErrorCode.RATE_LIMITED);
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

  // The expected titles are plain strings, not read from ERROR_TITLES: a test that took them from
  // the same table as the code would still pass with a wrong translation.
  describe('localization', () => {
    // A Bulgarian client gets a Bulgarian title, and `Content-Language` says so.
    it('answers with the title in the language the client asked for', async () => {
      const { app } = buildApp();

      const response = await request(app)
        .get('/app-error')
        .set('Accept-Language', 'bg');

      expect(response.body.title).toBe('Адресът не е намерен');
      expect(response.headers['content-language']).toBe('bg');
    });

    // "Anything else falls back to English" (CLAUDE.md). `Content-Language` reports the language
    // actually sent, not the one asked for.
    it('falls back to English for a language we do not support', async () => {
      const { app } = buildApp();

      const response = await request(app)
        .get('/app-error')
        .set('Accept-Language', 'fr');

      expect(response.body.title).toBe('Route not found');
      expect(response.headers['content-language']).toBe('en');
    });

    // Clients branch on `code`, so translating it would break them in one language only.
    it('keeps the same code in every language', async () => {
      const { app } = buildApp();

      const [english, bulgarian] = await Promise.all([
        request(app).get('/app-error').set('Accept-Language', 'en'),
        request(app).get('/app-error').set('Accept-Language', 'bg'),
      ]);

      expect(english.body.code).toBe('ROUTE_NOT_FOUND');
      expect(bulgarian.body.code).toBe('ROUTE_NOT_FOUND');
    });

    // Without `Vary`, a cache that stored one language's answer would serve it to everyone.
    it('tells caches that the answer depends on Accept-Language', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/app-error');

      expect(response.headers['vary']).toBe('Accept-Language');
    });

    // Protects `res.vary` over `res.set('Vary', ...)`: the second would drop `Origin`, and a
    // cache could then mix up answers meant for different origins.
    it('keeps a Vary value set before the error', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/vary');

      expect(response.headers['vary']).toBe('Origin, Accept-Language');
    });
  });

  // `express.json()` fails before any route runs and hands its error to the error handler. These
  // are the client's mistakes, so they must get their 4xx, not the generic 500.
  describe('body parser errors', () => {
    // Sent as text with the JSON content type: supertest would encode an object correctly.
    // `zqx` is an unquoted value, so this is not JSON. It is also a marker the next tests search
    // for: Node's error message quotes a short body in full ('"{"a": zqx}" is not valid JSON'),
    // and nothing else in a problem response could contain it by chance. (A trailing comma would
    // be malformed too, but its message quotes nothing, so the leak test could never fail.)
    const malformedJson = () =>
      request(buildApp().app)
        .post('/json')
        .set('Content-Type', 'application/json')
        .send('{"a": zqx}');

    it('answers malformed JSON with 400 MALFORMED_JSON', async () => {
      const response = await malformedJson();

      expect(response.status).toBe(400);
      expect(response.type).toBe(PROBLEM_CONTENT_TYPE);
      expect(response.body.code).toBe(ErrorCode.MALFORMED_JSON);
    });

    // The parser's message quotes the client's input. Raw input must never be echoed back, so the
    // response has no `detail` and no trace of the marker.
    it('never sends the malformed input back', async () => {
      const response = await malformedJson();

      expect(response.body).not.toHaveProperty('detail');
      expect(response.text).not.toContain('zqx');
    });

    // The cap that stops one huge request from filling the server's memory.
    it('answers a body over the limit with 413 PAYLOAD_TOO_LARGE', async () => {
      const { app } = buildApp();

      const response = await request(app)
        .post('/json')
        .send({ text: 'x'.repeat(2000) });

      expect(response.status).toBe(413);
      expect(response.body.code).toBe(ErrorCode.PAYLOAD_TOO_LARGE);
    });

    // Only the known parser errors are mapped. Protects the `Map` lookup: with a plain object,
    // `type: 'constructor'` would find the inherited `Object` function and build a broken error.
    it('answers an error with an unknown type as a 500', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/typed-error');

      expect(response.status).toBe(500);
      expect(response.body.code).toBe(ErrorCode.INTERNAL_ERROR);
    });

    // A header the client chose makes the parser refuse the body before reading it. Each is the
    // client's mistake with its own code; before, both ended as a 500, which a client could
    // repeat in a loop to flood the logs (and, with error reporting, use up the Sentry quota).
    it.each([
      {
        name: 'a Content-Encoding the parser cannot undo',
        headers: { 'Content-Encoding': 'bogus' },
        code: ErrorCode.UNSUPPORTED_CONTENT_ENCODING,
      },
      {
        name: 'a charset the parser cannot decode',
        headers: { 'Content-Type': 'application/json; charset=bogus' },
        code: ErrorCode.UNSUPPORTED_CHARSET,
      },
    ])('answers $name with 415 $code', async ({ headers, code }) => {
      const { app } = buildApp();

      const response = await request(app)
        .post('/json')
        .set('Content-Type', 'application/json')
        .set(headers)
        .send('{"a": 1}');

      expect(response.status).toBe(415);
      expect(response.type).toBe(PROBLEM_CONTENT_TYPE);
      expect(response.body.code).toBe(code);
    });

    // The fallback: a client error that is in no table. A body that says it is gzip but is not
    // fails inside zlib, and the parser passes zlib's error on as a 400 with no `type` at all, so
    // only the `status` and `expose` check can recognize it. zlib's message (`incorrect header
    // check`) is about our internals, so it must not reach the client.
    it('answers a gzip body that does not unpack with 400 BAD_REQUEST', async () => {
      const { app } = buildApp();

      const response = await request(app)
        .post('/json')
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'gzip')
        .send('{"a": 1}');

      expect(response.status).toBe(400);
      expect(response.body.code).toBe(ErrorCode.BAD_REQUEST);
      expect(response.body).not.toHaveProperty('detail');
      expect(response.text).not.toContain('header check');
    });

    // The other side of the fallback: it must never turn our own failure into the client's.
    // - A 5xx built by `http-errors` has `expose: false`, so it stays a 500 (and is reported).
    // - A `status: 400` alone is not enough: without `expose: true`, nobody said the client
    //   caused it, so we treat it as unexpected. Otherwise any library's error with a `status`
    //   field would hide a real problem behind a 400.
    it.each([
      { name: 'a 5xx with expose: false', path: '/server-http-error' },
      { name: 'a status: 400 without expose', path: '/status-only-error' },
    ])('answers $name as a 500', async ({ path }) => {
      const { app } = buildApp();

      const response = await request(app).get(path);

      expect(response.status).toBe(500);
      expect(response.body.code).toBe(ErrorCode.INTERNAL_ERROR);
    });
  });

  // Express's router decodes route parameters before any handler runs. A visitor can type a
  // broken escape into any URL, so it must be their 400, never our 500.
  describe('router errors', () => {
    // `%E0%A4%A` is a cut-off escape: `%A` is missing its second digit. It is also the marker for
    // the leak check: the router's message quotes it (`Failed to decode param '%E0%A4%A'`).
    it('answers a path value that cannot be decoded with 400 MALFORMED_URL', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/params/%E0%A4%A');

      expect(response.status).toBe(400);
      expect(response.type).toBe(PROBLEM_CONTENT_TYPE);
      expect(response.body.code).toBe(ErrorCode.MALFORMED_URL);
      expect(response.body).not.toHaveProperty('detail');
      expect(response.text).not.toContain('%E0%A4%A');
    });

    // The other side: a correct escape is decoded and reaches the route. Proves the check only
    // catches broken values, not every `%` in a URL.
    it('decodes a correct escape and lets it through', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/params/caf%C3%A9');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ id: 'café' });
    });

    // Only the router's error, recognized by its `status: 400`, is the client's. The same
    // `URIError` from our own code has no status: a bug on our side, so a 500.
    it('answers a URIError from our own code as a 500', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/own-uri-error');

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
  // ERR_HTTP_HEADERS_SENT. The handler must pass the error on with `next(err)`; in production,
  // Express's default handler then cuts the connection, so the client sees an incomplete response
  // instead of a wrong "success".
  //
  // The test registers one more error handler after ours: it receives exactly what ours passed
  // on. (An earlier version spied on `console.error`, which Express's default handler calls.
  // But Express skips that call when NODE_ENV is `test`, so the test passed locally, where Nx
  // loads NODE_ENV=development from `.env`, and failed in CI.)
  // What goes to Sentry. Only our failures (5xx): a 4xx is the caller's mistake, and reporting it
  // would bury real bugs under bots trying random URLs, the same rule as Jaeger's tail sampling.
  describe('error reporting', () => {
    // The unexpected case Sentry exists for. The original error is passed, not our 500 wrapper,
    // so its stack trace points at the bug instead of into the error handler. The correlation id
    // is the one in the response's `X-Request-Id`, which is what a user quotes when they report
    // the problem.
    it('reports an unexpected error with the request’s correlation id', async () => {
      const reportError = vi.fn();
      const { app } = buildApp({ reportError });

      const response = await request(app).get('/plain-error');

      expect(response.status).toBe(500);
      expect(reportError).toHaveBeenCalledOnce();
      expect(reportError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'secret db detail' }),
        { correlationId: response.headers['x-request-id'] },
      );
    });

    // A rejected promise from an async route reaches the handler like a thrown error, and must be
    // reported like one.
    it('reports a rejected promise from an async route', async () => {
      const reportError = vi.fn();
      const { app } = buildApp({ reportError });

      await request(app).get('/async-error');

      expect(reportError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'secret db detail' }),
        expect.anything(),
      );
    });

    // JavaScript can throw anything. The thrown value is reported as it is; Sentry turns a
    // non-`Error` into a readable message itself.
    it('reports a thrown value that is not an Error, unchanged', async () => {
      const reportError = vi.fn();
      const { app } = buildApp({ reportError });

      await request(app).get('/non-error');

      expect(reportError).toHaveBeenCalledWith('oops', expect.anything());
    });

    // A deliberate 5xx of ours is still something broken on our side (here: Redis is down), so
    // it is reported too.
    it('reports our own 5xx AppError', async () => {
      const reportError = vi.fn();
      const { app } = buildApp({ reportError });

      const response = await request(app).get('/unavailable');

      expect(response.status).toBe(503);
      expect(reportError).toHaveBeenCalledWith(
        expect.objectContaining({ code: ErrorCode.RATE_LIMIT_UNAVAILABLE }),
        expect.anything(),
      );
    });

    // Every 4xx stays out of Sentry: our own 404, an unknown route, a validation error and a
    // rate-limit answer.
    it.each([
      ['/app-error', 404],
      ['/no-such-route', 404],
      ['/validation-error', 400],
      ['/rate-limited', 429],
    ])('does not report %s (%i)', async (path, status) => {
      const reportError = vi.fn();
      const { app } = buildApp({ reportError });

      const response = await request(app).get(path);

      expect(response.status).toBe(status);
      expect(reportError).not.toHaveBeenCalled();
    });

    // Without a reporter (tests, a service without `SENTRY_DSN`), a 500 is answered as before.
    // Every other test in this file runs that way too; this one says it on purpose.
    it('answers a 500 as usual without a reporter', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/plain-error');

      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({ code: ErrorCode.INTERNAL_ERROR });
    });
  });

  it('passes the error on when the response has already started', async () => {
    const handedOn: unknown[] = [];
    const { app } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Express needs all 4 parameters to treat this as an error handler
      afterErrorHandler: (err, _req, res, _next) => {
        handedOn.push(err);
        res.end();
      },
    });

    const response = await request(app).get('/partial');

    // The body is what the route wrote before failing; our handler added nothing to it.
    expect(response.text).toBe('partial');
    expect(handedOn).toEqual([
      expect.objectContaining({ message: 'stream failed' }),
    ]);
  });
});
