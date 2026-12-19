import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUIDv7 } from 'node:crypto';
import { runWithCorrelationId } from './correlation.ts';

/**
 * Express middleware that gives every incoming HTTP request its correlation id. It is the
 * gateway's entry point for the id (see `correlation.ts` and `docs/technologies.md`).
 *
 * For each request it:
 * 1. creates a new id,
 * 2. sends it back to the client in the `X-Request-Id` response header, so a user reporting a
 *    problem can quote it, and we can find every log line of that exact request,
 * 3. runs the rest of the request inside that id's context, so every log line written while
 *    handling it carries `correlationId`.
 *
 * Register it first, before every other middleware: anything registered before it runs outside
 * the context, and its log lines get no id.
 *
 * It is a factory (`app.use(correlationMiddleware())`, with the parentheses), like Express's own
 * `express.json()`. All our middleware has that shape, so nobody has to remember which ones need
 * `()`, and an option can be added later without changing the places that use it.
 */
export function correlationMiddleware() {
  // Node's own request and response types, not Express's: this library then does not need Express
  // as a dependency. Express's `Request` and `Response` extend these, so `app.use(...)` accepts it.
  //
  // Exactly three parameters, on purpose. Express counts them to decide what a middleware is:
  // with a fourth one it would become an error handler and be skipped on every normal request
  // (see "How Express tells normal middleware from error handlers" in `docs/technologies.md`).
  return (_req: IncomingMessage, res: ServerResponse, next: () => void) => {
    // Always a new id. An `X-Request-Id` sent by the client is ignored on purpose: a value the
    // client chooses could be anything, for example a very long string, or one with line breaks
    // that fakes extra lines in the log (log injection).
    // UUIDv7 starts with a timestamp, so ids sort by time, like every other id in this project.
    const correlationId = randomUUIDv7();

    // Set before `next()`: once a route has sent the response, headers can no longer be changed,
    // and Node throws an error if you try.
    res.setHeader('X-Request-Id', correlationId);

    // `next` itself is the function that runs inside the context. Everything after this
    // middleware (other middleware, the route, the services it calls, and everything they await)
    // runs within `next`, so all of it sees the id. Calling `next()` after this line instead would
    // run the rest of the request outside the context, and no log line would carry the id.
    runWithCorrelationId(correlationId, next);
  };
}
