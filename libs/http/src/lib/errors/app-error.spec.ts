import { ErrorCode, type ValidationIssue } from '@blog/contracts';
import {
  AppError,
  type AppErrorOptions,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
  ValidationError,
} from './app-error.ts';

/**
 * An `AppError` with fixed defaults, so each test passes only the option it is about:
 * `appError({ detail: 'No route' })`. The status and code do not need to match each other here:
 * these tests only check that the values given are the values kept.
 */
const appError = (overrides: Partial<AppErrorOptions> = {}) =>
  new AppError({ status: 409, code: ErrorCode.INTERNAL_ERROR, ...overrides });

describe('AppError', () => {
  it('keeps the status, code and detail it was given', () => {
    // The error middleware builds the response from exactly these three fields.
    expect(appError({ detail: 'x' })).toMatchObject({
      status: 409,
      code: 'INTERNAL_ERROR',
      detail: 'x',
    });
  });

  it('uses the detail as the message, or the code when there is no detail', () => {
    // `message` is what logs and stack traces show, so it must never be empty.
    expect(appError({ detail: 'No route' }).message).toBe('No route');
    expect(appError().message).toBe('INTERNAL_ERROR');
  });

  it('keeps the original error as its cause', () => {
    // When an error wraps another (say, a database error), the original and its stack trace
    // must survive for the log.
    const original = new Error('db down');

    expect(appError({ cause: original }).cause).toBe(original);
  });

  it('is a real Error, so code that catches errors handles it like any other', () => {
    // Anything that handles errors (Express, pino, Sentry later) expects an `Error`, with a stack
    // trace showing where it was thrown.
    const error = appError();

    expect(error).toBeInstanceOf(Error);
    expect(error.stack).toBeDefined();
  });
});

describe('NotFoundError', () => {
  // One instance is enough: its fields are `readonly`, so no test can change it for another.
  const error = new NotFoundError(ErrorCode.ROUTE_NOT_FOUND);

  it('always has status 404', () => {
    // The class fixes the status, so the code that throws cannot pick a wrong one.
    expect(error.status).toBe(404);
  });

  it('is named after its class', () => {
    // Protects `this.name = new.target.name`: logs show "NotFoundError: ..." rather than a
    // generic "Error: ...", for this class and every later subclass.
    expect(error.name).toBe('NotFoundError');
  });

  it('is an AppError, so the error middleware recognises it', () => {
    // The middleware decides "safe to show the client" by exactly this check. A subclass that
    // were not an AppError would be answered as a generic 500.
    expect(error).toBeInstanceOf(AppError);
  });
});

describe('ValidationError', () => {
  // One instance for all tests, as for NotFoundError: its fields are `readonly`.
  const issues: ValidationIssue[] = [
    { in: 'body', pointer: '#/title', code: 'too_small', detail: 'Too short' },
  ];
  const error = new ValidationError(issues);

  it('is a 400 VALIDATION_FAILED that keeps its issues', () => {
    // The status and code are fixed by the class; the issues are what the response's `errors`
    // list is built from, so losing them would send a 400 that names no field.
    expect(error.status).toBe(400);
    expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(error.issues).toEqual(issues);
  });

  it('is an AppError, so the error middleware recognises it', () => {
    // Otherwise a validation failure would be answered as a generic 500.
    expect(error).toBeInstanceOf(AppError);
  });
});

describe('TooManyRequestsError', () => {
  // One instance for all tests, as above: its fields are `readonly`.
  const error = new TooManyRequestsError();

  it('is a 429 RATE_LIMITED', () => {
    // The status is what makes clients wait and retry; a 403 would tell them to give up for good.
    // The code is what the FE branches on to show "try again in N s".
    expect(error.status).toBe(429);
    expect(error.code).toBe(ErrorCode.RATE_LIMITED);
  });

  it('is an AppError, so the error middleware recognises it', () => {
    // Otherwise every rate-limited request would be answered as a generic 500.
    expect(error).toBeInstanceOf(AppError);
  });
});

describe('ServiceUnavailableError', () => {
  // Stands in for Redis's `ClientOfflineError`, the cause in the fail-closed case.
  const cause = new Error('The client is offline');
  const error = new ServiceUnavailableError(ErrorCode.RATE_LIMIT_UNAVAILABLE, {
    cause,
  });

  it('is a 503 with the code it was given', () => {
    // The class fixes the status and takes the code, so later dependencies (an open circuit
    // breaker) reuse it with their own code. A 500 instead would say "bug" and page someone for
    // what is a known, temporary outage.
    expect(error.status).toBe(503);
    expect(error.code).toBe(ErrorCode.RATE_LIMIT_UNAVAILABLE);
  });

  it('keeps the error that made the dependency count as down as its cause', () => {
    // Without the cause, the log line would show a 503 and no reason for it. `toBe`, not
    // `toEqual`: it must be the very same object, with its own class and stack. `toEqual` would
    // also pass for a different `Error` that only has the same message.
    expect(error.cause).toBe(cause);
  });

  it('is an AppError, so the error middleware recognises it', () => {
    // Otherwise a fail-closed refusal would be answered as a generic 500.
    expect(error).toBeInstanceOf(AppError);
  });
});
