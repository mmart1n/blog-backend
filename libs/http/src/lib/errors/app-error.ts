import { ErrorCode, type ValidationIssue } from '@blog/contracts';

export interface AppErrorOptions {
  /** The HTTP status the client gets, for example 404. Always 4xx or 5xx. */
  status: number;
  /** The stable code the FE branches on (see `@blog/contracts`). */
  code: ErrorCode;
  /** Explanation of this particular occurrence, for the client ("No route for GET /nope."). */
  detail?: string;
  /**
   * The original error, when this one wraps it: for example a database error turned into an
   * `AppError`. It is kept for the log (pino writes the whole cause chain, stack traces included),
   * but never sent to the client. `unknown`, not `Error`: JavaScript can throw anything, a string
   * or a plain object too, and `Error`'s own `cause` is typed the same way.
   */
  cause?: unknown;
}

/**
 * An error we throw on purpose, because we know what went wrong and what the client should be
 * told. It carries everything the error middleware needs to build the `problem+json` response:
 * the HTTP status and the stable code.
 *
 * Anything that is *not* an `AppError` (a bug, a crashed dependency) is unexpected: the
 * middleware answers it with a generic `500 INTERNAL_ERROR` and reveals nothing about it.
 * So throwing an `AppError` is how code says "this is safe and useful to show the client".
 *
 * There is no `title` here on purpose. The title ("Route not found") depends only on the code,
 * and soon also on the language (EN or BG). The error middleware looks it up by code, so the text
 * lives in one place instead of in every `throw`.
 *
 * Usually thrown through a subclass that fixes the status, such as `NotFoundError`.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly detail?: string;

  // The fields are declared above and assigned here, instead of the shorter parameter properties
  // (`constructor(readonly status: number)`). Parameter properties generate code, so Node cannot
  // run them by just stripping the types, and `erasableSyntaxOnly` forbids them.
  constructor(options: AppErrorOptions) {
    // `message` is what logs and stack traces show: the detail if there is one, else the code.
    // `cause` goes to `Error` itself (the standard ES2022 option), so every tool that knows
    // about error causes, pino included, finds it.
    super(options.detail ?? options.code, { cause: options.cause });
    this.status = options.status;
    this.code = options.code;
    this.detail = options.detail;
    // `new.target` is the class actually being created, so a `NotFoundError` is named
    // 'NotFoundError' without repeating this line in every subclass. Logs then show
    // "NotFoundError: No route for GET /nope." instead of a generic "Error: ...".
    this.name = new.target.name;
  }
}

/**
 * 404: the thing the client asked for does not exist.
 *
 * The status is fixed by the class, so the code that throws cannot pick a wrong one. The code is
 * still passed in, because "not found" comes in kinds the FE may handle differently:
 * `ROUTE_NOT_FOUND` now, `POST_NOT_FOUND` with the posts (M7), and so on.
 *
 *   throw new NotFoundError(ErrorCode.ROUTE_NOT_FOUND, 'No route for GET /nope.');
 */
export class NotFoundError extends AppError {
  constructor(code: ErrorCode, detail?: string) {
    super({ status: 404, code, detail });
  }
}

/**
 * 403: we know what the client asked for, and the answer is no. Unlike 401, logging in (again)
 * would not change it.
 *
 * Like `NotFoundError`, a category: the status is fixed and the code says which rule refused.
 * `ORIGIN_NOT_ALLOWED` now; later a user calling an admin-only endpoint (M5) or editing someone
 * else's comment (M9).
 *
 *   throw new ForbiddenError(ErrorCode.ORIGIN_NOT_ALLOWED);
 */
export class ForbiddenError extends AppError {
  constructor(code: ErrorCode, detail?: string) {
    super({ status: 403, code, detail });
  }
}

/**
 * 401: we don't know who you are, so log in first. The name is historical: "unauthorized" sounds
 * like "not allowed", but that is 403. After a login, the same request can work.
 *
 * The code says why, for example `AUTH_SESSION_INVALIDATED`: there was a login, but it has ended.
 *
 *   throw new UnauthorizedError(ErrorCode.AUTH_SESSION_INVALIDATED);
 */
export class UnauthorizedError extends AppError {
  constructor(code: ErrorCode, detail?: string) {
    super({ status: 401, code, detail });
  }
}

/**
 * The request broke its schema: thrown by `parseRequest`, answered as 400 `VALIDATION_FAILED`.
 * It carries one issue per wrong field, which the error middleware sends as the problem's
 * `errors` list, so the client learns which fields are wrong and why, all in one answer.
 */
export class ValidationError extends AppError {
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    super({ status: 400, code: ErrorCode.VALIDATION_FAILED });
    this.issues = issues;
  }
}

/**
 * 429: the client sent too many requests in the limit's time window (ADR 0006). Nothing is wrong
 * with the request itself: the same request, sent again after the wait, will work.
 *
 * Not 403. A 403 says "no, and asking again won't help", so a client would give up for good
 * instead of waiting. 429 is the status that means "wait", and the one clients and libraries
 * know to retry after the `Retry-After` header.
 *
 * The code is fixed, unlike `NotFoundError`: "too many" comes in one kind only. Which limit was
 * hit (login, search, ...) is in the response's `RateLimit-Policy` header, not in the code.
 *
 * `Retry-After` is not part of this error. The rate-limit library sets it on the response before
 * it hands over to us, and the error middleware leaves headers that are already set alone.
 *
 *   throw new TooManyRequestsError();
 */
export class TooManyRequestsError extends AppError {
  constructor(detail?: string) {
    super({ status: 429, code: ErrorCode.RATE_LIMITED, detail });
  }
}

/**
 * 503: the request is fine, but something it depends on is down right now, so it was refused
 * without being processed. Retrying later is safe, and may work.
 *
 * Not 500, which says "a bug on our side": nothing crashed, the refusal is on purpose. Not 429
 * either: the client did nothing wrong, and telling it to slow down would be a lie.
 *
 * A category, like `NotFoundError`: the status is fixed and the code says what is down.
 * `RATE_LIMIT_UNAVAILABLE` now (fail closed: Redis is down, and an endpoint such as login must
 * not run without its limit, or brute force would be unlimited during the outage). Later an open
 * circuit breaker (M6, the first gRPC calls) gets its own code.
 *
 * `cause` is the error that made the dependency count as down (for example Redis's
 * `ClientOfflineError`). The client never sees it, but without it the log line would show a 503
 * with no reason at all.
 *
 *   throw new ServiceUnavailableError(ErrorCode.RATE_LIMIT_UNAVAILABLE, { cause: err });
 */
export class ServiceUnavailableError extends AppError {
  constructor(
    code: ErrorCode,
    options: { detail?: string; cause?: unknown } = {},
  ) {
    super({ status: 503, code, ...options });
  }
}
