import type { ErrorRequestHandler, RequestHandler } from 'express';
import {
  ERROR_DOCS_URL,
  ErrorCode,
  PROBLEM_CONTENT_TYPE,
  type ProblemDetails,
} from '@blog/contracts';
import { getCorrelationId } from '@blog/observability';
import { AppError, NotFoundError } from './app-error.ts';

/**
 * The short, human-readable summary for each code (the `title` field of problem+json).
 *
 * Typed as `Record<ErrorCode, string>` on purpose: when someone adds a new code to
 * `errorCodeSchema`, the build fails here until it has a title. A plain object would silently
 * answer with `title: undefined`.
 *
 * English only for now; the next PR (localized errors) picks the language from `Accept-Language`.
 */
const TITLES: Record<ErrorCode, string> = {
  ROUTE_NOT_FOUND: 'Route not found',
  INTERNAL_ERROR: 'Internal server error',
};

/**
 * Turns an `AppError` into the RFC 9457 body the client receives.
 *
 * - `type` links to the code's section in `docs/errors.md`: `ROUTE_NOT_FOUND` becomes
 *   `.../errors.md#route_not_found`. GitHub builds a heading's anchor by lowercasing it and
 *   keeping letters, digits, `-` and `_`, so a `## ROUTE_NOT_FOUND` heading gets exactly that
 *   anchor. A developer who gets the error can open the link and read what it means.
 * - `instance` identifies this one occurrence. We use the correlation id, so a user who reports
 *   "I got an error, instance urn:uuid:0199..." gives us exactly the id to search the logs for.
 *   `urn:uuid:` makes it a valid URI, which RFC 9457 asks for.
 */
function toProblem(error: AppError): ProblemDetails {
  // `toLowerCase`, not `toLocaleLowerCase`: the locale version follows the server's language
  // settings. On a machine set to Turkish, "I" lowercases to a dotless "ı", so `INTERNAL_ERROR`
  // would become `ınternal_error` and the link would break. Ids and anchors are not human text,
  // so they must not depend on the locale.
  const anchor = error.code.toLowerCase();
  const correlationId = getCorrelationId();

  return {
    type: `${ERROR_DOCS_URL}#${anchor}`,
    title: TITLES[error.code],
    status: error.status,
    code: error.code,
    detail: error.detail,
    // Outside a request (no correlation id) we leave `instance` out rather than send
    // "urn:uuid:undefined". `undefined` fields are dropped by `res.json`, as is an empty `detail`.
    instance: correlationId ? `urn:uuid:${correlationId}` : undefined,
  };
}

/**
 * Mount after every route: a request that reaches it matched nothing.
 *
 * It does not answer itself; it hands a `NotFoundError` to the error handler, so every error
 * response, 404 included, is built in one place and looks the same.
 */
export function notFoundHandler(): RequestHandler {
  return (_req, _res, next) => {
    next(new NotFoundError(ErrorCode.ROUTE_NOT_FOUND));
  };
}

/**
 * The single error middleware: mount it last, after `notFoundHandler()`.
 *
 * Express recognises an error handler only by its 4 parameters, so all four stay even though
 * `req` is unused. With 3, Express would treat it as a normal middleware and never pass it errors.
 *
 * Express 5 sends it every error: one thrown in a route, one passed to `next(err)`, and a rejected
 * promise from an async route.
 */
export function errorHandler(): ErrorRequestHandler {
  // `err` is `unknown`, not `Error`: JavaScript can throw anything (`throw 'oops'`,
  // `throw { code: 1 }`), so we must not assume it has `.message` or `.stack`.
  return (err: unknown, _req, res, next) => {
    // Part of the response is already on the wire (for example a stream failed halfway), so we
    // cannot send a status and a new body any more. Express's default handler closes the
    // connection, which tells the client the response is incomplete.
    if (res.headersSent) {
      return next(err);
    }

    // Our own errors are safe to show: we wrote their code and detail for the client.
    // Anything else (a bug, a driver error) becomes a generic 500 with no detail, because its
    // message can leak internals: SQL, file paths, hostnames. The original stays as `cause`.
    const error =
      err instanceof AppError
        ? err
        : new AppError({
            status: 500,
            code: ErrorCode.INTERNAL_ERROR,
            cause: err,
          });

    // "Log once": we do not write our own log line. pino-http already writes one line per
    // request, and when `res.err` is set it attaches that error, with its stack, to that line.
    // We give it the ORIGINAL error, which keeps the real class name and stack (e.g.
    // "PrismaClientKnownRequestError at ..."), not our generic wrapper.
    // Only for 5xx: a 4xx is the client's mistake and expected, so a stack would only be noise.
    if (error.status >= 500) {
      res.err = err instanceof Error ? err : error;
    }

    // `.type()` before `.json()`: `.json()` sets `application/json` only when no Content-Type is
    // set yet, so this order keeps `application/problem+json`.
    res.status(error.status).type(PROBLEM_CONTENT_TYPE).json(toProblem(error));
  };
}
