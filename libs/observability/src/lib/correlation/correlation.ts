/*
 * Correlation id: one id per incoming request, written on every log line that request causes.
 * Searching the logs for it shows the whole story of one request, even with hundreds of requests
 * mixed together. The full explanation, with diagrams, is in `docs/technologies.md` under
 * "Correlation id and AsyncLocalStorage".
 *
 * This file only stores and reads the id. Creating it (a new UUIDv7) is the job of whoever
 * receives the request: the gateway's HTTP middleware, and later the gRPC and SQS entry points.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/*
 * Why AsyncLocalStorage: Node runs every request on one thread, taking turns. While request A
 * waits for the database, Node works on request B. A plain variable `let currentId` would be
 * overwritten by B, and A's next log line would carry B's id.
 *
 * AsyncLocalStorage is a box that follows one chain of async work. Whatever runs inside
 * `storage.run(value, fn)`, and everything `fn` calls or awaits later (promises, timers, database
 * calls), sees that `value`. Two requests in their own `run` each see only their own id, even
 * though they interleave on the same thread.
 *
 * Why a module-level constant is fine here, although CLAUDE.md forbids module-level state: this
 * instance holds no data itself. It is only the key to the box. Each request's id lives in that
 * request's own async context, so nothing is shared between requests. And it must be one shared
 * instance, because the code that stores the id (the middleware) and the code that reads it (the
 * logger) have to use the same key.
 */
const storage = new AsyncLocalStorage<{ correlationId: string }>();

/**
 * Runs `fn` with `correlationId` as the current request's id, and returns what `fn` returns.
 *
 * Called once at each entry point, around the handling of one request or message. Everything
 * inside, however deep or however much later, can read the id with {@link getCorrelationId}.
 *
 * `T` keeps the return type: for an async `fn` it is the Promise, so the caller can still await it.
 *
 * There is no cleanup step. When `fn` and all the async work it started have finished, nothing
 * refers to the stored id any more and the garbage collector frees it. That is why this uses
 * `run` and not `storage.enterWith(...)`, which sets a value with no clear end and can leak the
 * id into unrelated work that starts later.
 */
export function runWithCorrelationId<T>(correlationId: string, fn: () => T): T {
  return storage.run({ correlationId }, fn);
}

/**
 * The current request's correlation id, or `undefined` when the code is not running for a
 * request: for example at startup, or in a timer started from `main.ts`. `undefined` there is
 * correct, not a bug: there is no request to correlate with.
 */
export function getCorrelationId(): string | undefined {
  return storage.getStore()?.correlationId;
}
