import { ErrorCode } from '@blog/contracts';
import { AppError, type AppErrorOptions, NotFoundError } from './app-error.ts';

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
