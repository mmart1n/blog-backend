import type { ErrorRequestHandler, RequestHandler } from 'express';
import {
  ERROR_DOCS_URL,
  ErrorCode,
  type Locale,
  PROBLEM_CONTENT_TYPE,
  type ProblemDetails,
} from '@blog/contracts';
import { getCorrelationId } from '@blog/observability';
import { AppError, NotFoundError, ValidationError } from './app-error.ts';
import { ERROR_TITLES } from './error-titles.ts';
import { negotiateLocale } from '../i18n/negotiate-locale.ts';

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
function toProblem(error: AppError, locale: Locale): ProblemDetails {
  // `toLowerCase`, not `toLocaleLowerCase`: the locale version follows the server's language
  // settings. On a machine set to Turkish, "I" lowercases to a dotless "ı", so `INTERNAL_ERROR`
  // would become `ınternal_error` and the link would break. Ids and anchors are not human text,
  // so they must not depend on the locale.
  const anchor = error.code.toLowerCase();
  const correlationId = getCorrelationId();

  return {
    type: `${ERROR_DOCS_URL}#${anchor}`,
    title: ERROR_TITLES[locale][error.code],
    status: error.status,
    code: error.code,
    detail: error.detail,
    // Outside a request (no correlation id) we leave `instance` out rather than send
    // "urn:uuid:undefined". `undefined` fields are dropped by `res.json`, as is an empty `detail`.
    instance: correlationId ? `urn:uuid:${correlationId}` : undefined,
    // Only a validation error lists its wrong fields; every other error leaves the field out.
    errors: error instanceof ValidationError ? error.issues : undefined,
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
  return (err: unknown, req, res, next) => {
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

    // The title is in the client's language (`Accept-Language`, en or bg, anything else en).
    // `code` stays the same in every language, so clients never depend on the wording.
    const locale = negotiateLocale(req);
    // `Vary: Accept-Language` tells every cache on the way (browser, CDN) that this URL has a
    // different answer per language. Without it, a cache could store the Bulgarian error and
    // serve it to an English user. `res.vary` appends to an existing `Vary` (CORS will add
    // `Origin`), where `res.set('Vary', ...)` would overwrite it.
    res.vary('Accept-Language');
    // Says which language the client actually got, which may differ from what it asked for when
    // we fell back to English.
    res.set('Content-Language', locale);

    // `.type()` before `.json()`: `.json()` sets `application/json` only when no Content-Type is
    // set yet, so this order keeps `application/problem+json`.
    res
      .status(error.status)
      .type(PROBLEM_CONTENT_TYPE)
      .json(toProblem(error, locale));
  };
}
