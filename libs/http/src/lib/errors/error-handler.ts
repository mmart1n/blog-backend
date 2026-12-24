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

export interface ErrorHandlerOptions {
  /**
   * Called with every unexpected error (any 5xx), to send it to an error tracker: Sentry in the
   * services (ADR 0021). A plain function, not Sentry's own type, so this lib knows nothing about
   * Sentry: `main.ts` decides what reporting means, and tests pass a `vi.fn()` or nothing.
   * Leave it out and errors are only logged, as in a service without `SENTRY_DSN`.
   */
  reportError?: (error: unknown, context: { correlationId?: string }) => void;
}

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
 * The body parser errors we answer with their own code, by their `type`. `express.json()` reads
 * the body before any route runs, and on failure calls `next(err)` with an error carrying a `type`
 * string. Without this table they would end as 500s, although the client sent the bad body. The
 * ones not listed here get the generic `BAD_REQUEST` (see `fromClientHttpError`).
 *
 * A `Map`, not a plain object: a plain object also "has" every key it inherits from
 * `Object.prototype`, so a lookup for `type: 'constructor'` would find a function instead of
 * nothing. A `Map` holds only the entries put in it.
 */
const BODY_PARSER_ERRORS: ReadonlyMap<
  string,
  { status: number; code: ErrorCode }
> = new Map([
  // The body says it is JSON but does not parse: a missing quote, a trailing comma.
  ['entity.parse.failed', { status: 400, code: ErrorCode.MALFORMED_JSON }],
  // The body is over the `limit` given to `express.json()`. The parser stops reading at the
  // limit, so an attacker cannot fill the server's memory with one huge request.
  ['entity.too.large', { status: 413, code: ErrorCode.PAYLOAD_TOO_LARGE }],
  // `Content-Encoding` names a compression the parser cannot undo (`Content-Encoding: bogus`).
  // Only `gzip`, `deflate`, `br` and `identity` are understood.
  [
    'encoding.unsupported',
    { status: 415, code: ErrorCode.UNSUPPORTED_CONTENT_ENCODING },
  ],
  // `Content-Type` names a charset the parser cannot decode (`charset=bogus`).
  ['charset.unsupported', { status: 415, code: ErrorCode.UNSUPPORTED_CHARSET }],
]);

/**
 * A type guard: when it returns true, TypeScript treats `value` as `{ type: string }` in the code
 * that follows, so `value.type` can be read without a cast.
 */
function isObjectWithStringType(value: unknown): value is { type: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof value.type === 'string'
  );
}

/** Our `AppError` for a body parser error from the table above, or `undefined` for anything else. */
function fromBodyParserError(err: unknown): AppError | undefined {
  if (!isObjectWithStringType(err)) {
    return undefined;
  }

  // The exact lookup is what recognizes a parser error: any other `type`, say `'banana'`,
  // is not in the table and falls through to the generic 500.
  const known = BODY_PARSER_ERRORS.get(err.type);

  // No `detail`: for bad JSON the parser's message quotes the client's input
  // (`Unexpected token 'x', "{x" is not valid JSON`), and it could not be translated anyway.
  // The original stays as `cause`, for the logs only.
  return known ? new AppError({ ...known, cause: err }) : undefined;
}

/**
 * A type guard for an error that says "the client's fault, safe to show": a 4xx `status` and
 * `expose: true`. That is how the `http-errors` package marks the errors it creates, and the body
 * parser builds every error with it. It sets `expose` to `true` for every 4xx and `false` for
 * every 5xx, so checking both is a double lock: a server-side failure can never pass as the
 * client's mistake, and an error that only happens to have a `status` field is not enough.
 */
function isClientHttpError(
  value: unknown,
): value is { status: number; expose: true } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'status' in value &&
    typeof value.status === 'number' &&
    value.status >= 400 &&
    value.status <= 499 &&
    'expose' in value &&
    value.expose === true
  );
}

/**
 * The fallback for every other client error from the body parser (or any `http-errors` 4xx):
 * kept at its own status, with the generic code `BAD_REQUEST`. The table above cannot list them
 * all: a corrupt gzip body arrives with no `type` at all, and a new library version may add more.
 * Without this, each of them would be a 500 and, worse, reported to Sentry as our bug: anyone
 * could then use up the monthly error quota with one header in a `curl` loop, and real errors
 * would be dropped for the rest of the month.
 *
 * Cases this covers today: a connection dropped mid-body (`request.aborted`), a body whose length
 * does not match `Content-Length` (`request.size.invalid`), a gzip body that does not unpack.
 * Real 5xx errors from the parser (`stream.not.readable`, a bug on our side) do not pass the
 * guard, so they stay 500s and are still reported.
 */
function fromClientHttpError(err: unknown): AppError | undefined {
  if (!isClientHttpError(err)) {
    return undefined;
  }

  // No `detail`, for the same reason as above: the message is the library's, in English, and for
  // a gzip error it names zlib internals (`incorrect header check`).
  return new AppError({
    status: err.status,
    code: ErrorCode.BAD_REQUEST,
    cause: err,
  });
}

/**
 * Our `AppError` for a URL path value that cannot be decoded, or `undefined` for anything else.
 *
 * Express's router decodes each route parameter (`:slug` in `/posts/:slug`) with
 * `decodeURIComponent`. A broken `%` escape, such as `/posts/%E0%A4%A`, makes that throw a
 * `URIError`, and the router adds `status: 400` to it, but not `expose`. So the fallback above
 * refuses it, on purpose: its rule is "only what `http-errors` marked as the client's fault".
 * This check names the one case we know, instead of loosening that rule for everyone.
 *
 * Both conditions, because each alone is too broad: a `URIError` can come from our own code
 * decoding something (a bug, so a 500), and `status: 400` alone is the "another library" case.
 * Without this, any visitor could produce a 500 (and a Sentry report) by typing a bad URL.
 */
function fromRouterError(err: unknown): AppError | undefined {
  if (!(err instanceof URIError) || !('status' in err) || err.status !== 400) {
    return undefined;
  }

  // No `detail`: the router's message repeats the client's raw input (`Failed to decode param
  // '%E0%A4%A'`), which must never be echoed back.
  return new AppError({
    status: 400,
    code: ErrorCode.MALFORMED_URL,
    cause: err,
  });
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
 * promise from an async route. Because every error passes through here, this is also the one
 * place that hands unexpected ones to `reportError`.
 */
export function errorHandler({
  reportError,
}: ErrorHandlerOptions = {}): ErrorRequestHandler {
  // `err` is `unknown`, not `Error`: JavaScript can throw anything (`throw 'oops'`,
  // `throw { code: 1 }`), so we must not assume it has `.message` or `.stack`.
  return (err: unknown, req, res, next) => {
    // Part of the response is already on the wire (for example a stream failed halfway), so we
    // cannot send a status and a new body any more. Express's default handler closes the
    // connection, which tells the client the response is incomplete.
    if (res.headersSent) {
      return next(err);
    }

    // Five cases, checked in this order:
    // 1. Our own `AppError`: safe to show as is, because we wrote its code and detail for the client.
    // 2. A body parser error we know by its `type` (bad JSON, body too large, unknown encoding or
    //    charset): the client's mistake, so it gets its own 4xx code. Its message is dropped
    //    (see `fromBodyParserError`).
    // 3. A URL path value the router could not decode (a broken `%` escape): 400 `MALFORMED_URL`.
    // 4. Any other error marked as the client's fault (a 4xx with `expose: true`, such as a body
    //    cut off halfway): kept at its 4xx, with the generic `BAD_REQUEST`.
    // 5. Anything else (a bug, a driver error): a generic 500 with no detail, because its message
    //    can leak internals such as SQL, file paths or hostnames.
    // Order matters between 2 and 4: every error in the table would also pass the fallback's
    // check, and it would get the vague `BAD_REQUEST` instead of its own code. 3 and 4 never
    // match the same error (the router's has no `expose`), so their order is free.
    // In cases 2 to 5 the original error stays as `cause`, so the logs still show what happened.
    const error =
      err instanceof AppError
        ? err
        : (fromBodyParserError(err) ??
          fromRouterError(err) ??
          fromClientHttpError(err) ??
          new AppError({
            status: 500,
            code: ErrorCode.INTERNAL_ERROR,
            cause: err,
          }));

    // "Log once": we do not write our own log line. pino-http already writes one line per
    // request, and when `res.err` is set it attaches that error, with its stack, to that line.
    // We give it the ORIGINAL error, which keeps the real class name and stack (e.g.
    // "PrismaClientKnownRequestError at ..."), not our generic wrapper.
    // Only for 5xx: a 4xx is the client's mistake and expected, so a stack would only be noise.
    if (error.status >= 500) {
      res.err = err instanceof Error ? err : error;
      // Reported for the same reason, and with the same original error: its stack points at the
      // bug, our wrapper's would point here. 4xx never go to the tracker: a bot trying random
      // URLs would bury real failures under thousands of 404s (the same rule as Jaeger's tail
      // sampling). The correlation id is the request's `X-Request-Id`, so the id a user quotes
      // finds the error in Sentry as well as in the logs. `?.`: no reporter, no call.
      reportError?.(err, { correlationId: getCorrelationId() });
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
