import type { IncomingMessage, ServerResponse } from 'node:http';
import request from 'supertest';
import { context, INVALID_SPAN_CONTEXT, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { RPCType, setRPCMetadata } from '@opentelemetry/core';
import { correlationMiddleware } from './correlation-middleware.ts';
import { getCorrelationId } from './correlation.ts';
// Shared test helpers (`@blog/observability/testing` for other projects).
import { UUID_V7_PATTERN } from '../../testing.ts';

/*
 * A tiny Node request handler instead of an Express app: this library does not depend on Express,
 * and supertest can send real HTTP requests to a plain handler too. Express itself is covered by
 * the gateway's tests.
 *
 * The function passed as `next` stands for "the rest of the request" (other middleware, the
 * route). It answers with the correlation id it can see, so a test can compare it with the
 * `X-Request-Id` header and prove that the rest of the request ran inside the id's context.
 */
const middleware = correlationMiddleware();
const handler = (req: IncomingMessage, res: ServerResponse) =>
  middleware(req, res, () => {
    res.end(JSON.stringify({ seenId: getCorrelationId() ?? null }));
  });

describe('correlationMiddleware', () => {
  it('sends a UUIDv7 correlation id back in the X-Request-Id header', async () => {
    // The client gets the id, so a user reporting a problem can quote it and we can find every
    // log line of that exact request.
    const response = await request(handler).get('/');
    expect(response.headers['x-request-id']).toMatch(UUID_V7_PATTERN);
  });

  it('runs the rest of the request with the same correlation id', async () => {
    // Protects `runWithCorrelationId(correlationId, next)`: if `next()` were called outside the
    // context, `seenId` would be null and no log line of the request would carry the id.
    const response = await request(handler).get('/');
    // `JSON.parse` returns `any`; the cast states the shape our handler above sends.
    const { seenId } = JSON.parse(response.text) as { seenId: string | null };
    expect(seenId).toEqual(response.headers['x-request-id']);
  });

  it('ignores an X-Request-Id sent by the client', async () => {
    // The id must always be ours. A client-chosen value could be very long, reuse someone else's
    // id to confuse an investigation, or be shaped to mislead whoever reads the logs.
    // (A value with a line break cannot even be sent: Node's HTTP client and server both reject
    // it, because that is its own attack, HTTP header injection.)
    //
    // `.set()` comes after `.get()` because of how supertest builds a request:
    // - `request(handler)` only knows *where* to send requests. It has methods named after the
    //   HTTP methods (`.get`, `.post`, ...), but no `.set`: there is no request yet to add a
    //   header to. Calling `request(handler).set(...)` fails with "set is not a function".
    // - `.get('/')` creates the request (method and path). That request object has `.set()` for
    //   headers, `.send()` for a body, and so on, each returning the same request so they chain.
    // - Nothing is sent until the request is awaited. So every `.set()` must be chained on
    //   before the `await` finishes the chain.
    const response = await request(handler)
      .get('/')
      .set('X-Request-Id', 'chosen-by-the-client');
    expect(response.headers['x-request-id']).not.toBe('chosen-by-the-client');
    expect(response.headers['x-request-id']).toMatch(UUID_V7_PATTERN);
  });

  it('gives every request a new correlation id', async () => {
    // One id per request is what makes it useful: a reused id would mix two requests' log lines.
    const response1 = await request(handler).get('/');
    const response2 = await request(handler).get('/');
    expect(response1.headers['x-request-id']).not.toBe(
      response2.headers['x-request-id'],
    );
  });

  it('takes exactly three parameters, so Express treats it as normal middleware', () => {
    // Express counts a middleware's parameters (`fn.length`): with four, it becomes an error
    // handler and is skipped on every normal request. TypeScript cannot catch this, so this test
    // does. See "How Express tells normal middleware from error handlers" in docs/technologies.md.
    expect(correlationMiddleware().length).toBe(3);
  });

  describe('tracing', () => {
    // Without a context manager, `context.with(...)` runs the function but makes nothing active,
    // so the middleware would never see the request span set up below. The SDK registers one in
    // the real gateway; here no SDK runs, so the tests register it themselves, and remove it
    // afterwards so the other tests in this file run as before.
    beforeAll(() => {
      context.setGlobalContextManager(
        new AsyncLocalStorageContextManager().enable(),
      );
    });

    afterAll(() => {
      context.disable();
    });

    /**
     * Calls the middleware directly, without supertest: these tests check what it does to the
     * span, not the HTTP response. It never reads the request and only calls `res.setHeader`, so
     * two small stand-ins are enough; the casts tell TypeScript to accept them as Node's full
     * types. Returns the recorded `setHeader` and `next`.
     */
    function runMiddleware() {
      const setHeader = vi.fn();
      const next = vi.fn();
      middleware(
        {} as IncomingMessage,
        { setHeader } as unknown as ServerResponse,
        next,
      );
      return { setHeader, next };
    }

    it('puts the correlation id on the request span', () => {
      // Protects the `setAttribute` line: it is what lets the `X-Request-Id` a user quotes find
      // the request's trace in Jaeger (Search, Tags `blog.correlation_id=<id>`).
      //
      // A span with no SDK behind it: a real `Span` object that records nothing, so no cast is
      // needed. The spy records what the middleware sets on it.
      const span = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
      const setAttribute = vi.spyOn(span, 'setAttribute');
      // Makes it the request span the way the HTTP instrumentation does: through the RPC metadata
      // in the context, which is where the middleware looks for it.
      const withRequestSpan = setRPCMetadata(context.active(), {
        type: RPCType.HTTP,
        span,
      });

      const { setHeader } = context.with(withRequestSpan, runMiddleware);

      // The same id on the span as in the header, not just any id.
      //
      // How the id is read: a `vi.fn()` records every call in `mock.calls`, a list with one entry
      // per call, and each entry is the list of arguments of that call. The middleware calls
      // `res.setHeader('X-Request-Id', id)` once, so:
      // - `mock.calls[0]` is that first call, `['X-Request-Id', '<the id>']`,
      // - `[1]` is its second argument, the id (`[0]` would be the header name).
      // The `?.` keeps a broken middleware that never called `setHeader` from crashing here with
      // "Cannot read properties of undefined": `correlationId` is then `undefined`, and the
      // `toMatch` below fails with a clear message instead.
      // `unknown`, because a `vi.fn()` without a type accepts any arguments; `toMatch` checks it
      // is a string.
      const correlationId: unknown = setHeader.mock.calls[0]?.[1];
      expect(correlationId).toMatch(UUID_V7_PATTERN);
      expect(setHeader).toHaveBeenCalledWith('X-Request-Id', correlationId);
      expect(setAttribute).toHaveBeenCalledWith(
        'blog.correlation_id',
        correlationId,
      );
    });

    it('does nothing when there is no request span (tracing off)', () => {
      // Protects the `?.` before `.span`. With tracing off there is no RPC metadata in the
      // context (here: the plain active context), and without the `?.` every request would
      // throw "Cannot read properties of undefined" and get a 500. A throw fails this test.
      const { next } = runMiddleware();
      // The request still goes on to the next middleware.
      expect(next).toHaveBeenCalledOnce();
    });
  });
});
