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
