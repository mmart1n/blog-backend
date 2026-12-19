import type { IncomingMessage, ServerResponse } from 'node:http';
import request from 'supertest';
import { correlationMiddleware } from './correlation-middleware.ts';
import { getCorrelationId } from './correlation.ts';

// A UUIDv7: 8-4-4-4-12 hex digits, the version digit `7` at the start of the third group, and the
// variant (8, 9, a or b) at the start of the fourth.
const UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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
});
