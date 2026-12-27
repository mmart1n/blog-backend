import type { Logger } from '@blog/observability';
import Opossum from 'opossum';

export interface CircuitBreakerOptions {
  /** The dependency it protects, for example `users`. Shown in every log line and error. */
  name: string;
  logger: Logger;
  /**
   * Does this error mean the dependency is unhealthy? Without this option, every error counts.
   *
   * A 404 or a validation error does not: the service answered, and correctly. Counting those, a
   * burst of bad requests from one user would open the breaker for everyone.
   */
  isFailure?: (error: unknown) => boolean;
  /** The breaker opens when more than this percentage of the calls in the window failed. */
  errorThresholdPercentage?: number;
  /** The breaker never opens before the window holds at least this many calls. */
  volumeThreshold?: number;
  /** How long it judges back: only calls from the last `windowMs` count. */
  windowMs?: number;
  /** How long it stays open before one test call is let through. */
  resetTimeoutMs?: number;
}

/**
 * The breaker refused the call: the dependency has been failing, so it was not even asked. An
 * error of our own, so callers can recognise a refusal without knowing opossum's error codes.
 *
 * Never retry it. The breaker stays open for `resetTimeoutMs`, so a retry 100 ms later is refused
 * too.
 */
export class CircuitOpenError extends Error {
  constructor(dependency: string, cause: unknown) {
    super(`Circuit breaker for "${dependency}" is open`, { cause });
    this.name = 'CircuitOpenError';
  }
}

/**
 * A circuit breaker for one dependency. While too many calls fail, it refuses new ones at once
 * instead of letting every request wait for a service that is known to be down. After a pause it
 * lets one test call through: if that works, normal calls resume.
 *
 * Create it once, at startup, next to the client it protects. A breaker made per request starts
 * empty every time and never opens. All calls to the dependency share it, so when `getProfile`
 * finds out that the users service is down, `getAuthorNames` does not have to find out again.
 *
 *   const users = createCircuitBreaker({ name: 'users', logger });
 *   const names = await users.execute(() => getAuthorNames(ids));
 *
 * It has no time limit of its own: a call that hangs forever never fails, so the breaker would
 * never notice it. The work must bring its own timeout.
 */
export function createCircuitBreaker(options: CircuitBreakerOptions) {
  const { name, logger } = options;

  // opossum protects one fixed function. Ours takes the real call as its argument and runs it, so
  // one breaker can protect every call to the dependency.
  const breaker = new Opossum((work: () => Promise<unknown>) => work(), {
    name,
    // opossum's timer only stops the waiting, not the work. Its `abortController` option would
    // stop it, but all calls share that one controller, so a single slow call would cancel the
    // healthy ones too.
    timeout: false,
    // "More than half fail" clearly means trouble, while a few single errors do not open it.
    errorThresholdPercentage: options.errorThresholdPercentage ?? 50,
    // These two belong together: calls per second x window in seconds must be clearly above the
    // threshold in a QUIET hour, or the breaker never opens and nothing warns about it. At one
    // call every 2 seconds, 60 s hold 30 calls, well above 10. With a 10 s window it would be 5.
    volumeThreshold: options.volumeThreshold ?? 10,
    rollingCountTimeout: options.windowMs ?? 60_000,
    // Long enough for a crashed service to restart, short enough that users are not left with an
    // error for minutes after it is back.
    resetTimeout: options.resetTimeoutMs ?? 30_000,
    // Asks the opposite question: `true` means "do not count this error". `?? true` comes first:
    // without `isFailure` the answer is `undefined`, and `!undefined` would exclude every error,
    // so the breaker would never open.
    errorFilter: (error) => !(options.isFailure?.(error) ?? true),
    // opossum would also keep the duration of every call in the window, and sort them all on each
    // failure, plus run a timer to publish statistics. We use neither: durations are in the traces.
    rollingPercentilesEnabled: false,
    enableSnapshots: false,
  });

  // Only the state changes are logged. They are rare and important, while a line per call would
  // flood the log exactly during an outage.
  breaker.on('open', () => {
    logger.warn(
      { dependency: name },
      'Circuit breaker opened, calls are refused',
    );
  });

  breaker.on('halfOpen', () => {
    logger.info(
      { dependency: name },
      'Circuit breaker half-open, the next call is a test',
    );
  });

  breaker.on('close', () => {
    logger.info(
      { dependency: name },
      'Circuit breaker closed, calls are allowed',
    );
  });

  // Our own small object, not opossum's breaker: callers cannot reach its other methods, and the
  // library can be replaced by changing only this file.
  return {
    /**
     * Runs `work` through the breaker. Throws `CircuitOpenError` without running it when the
     * breaker is open, and otherwise whatever `work` throws, unchanged.
     */
    async execute<T>(work: () => Promise<T>): Promise<T> {
      try {
        // opossum was created once, for work of any type, so it returns `unknown`. The cast is
        // safe: the value comes straight from this `work`, and no fallback can replace it.
        return (await breaker.fire(work)) as T;
      } catch (error) {
        if (
          error instanceof Error &&
          'code' in error &&
          error.code === 'EOPENBREAKER'
        ) {
          throw new CircuitOpenError(name, error);
        }
        throw error;
      }
    },
    /** Stops its timers. Every later call is refused. */
    shutdown(): void {
      breaker.shutdown();
    },
  };
}

/** What `createCircuitBreaker` returns. */
export type CircuitBreaker = ReturnType<typeof createCircuitBreaker>;
