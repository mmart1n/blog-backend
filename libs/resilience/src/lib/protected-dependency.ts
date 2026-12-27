import { retry, type RetryOptions } from './retry.ts';
import {
  CircuitOpenError,
  createCircuitBreaker,
  type CircuitBreakerOptions,
} from './circuit-breaker.ts';

/** What can differ from call to call. */
export interface ExecuteOptions {
  // Safe to repeat? Without it there is only one try, because forgetting it must be harmless. Say
  // `createComment` is saved, but the answer gets lost on the way back: a retry would save the
  // comment twice. Forgetting it on a read only costs a retry that might have helped.
  idempotent?: boolean;
  // Fires when nobody needs the answer any more, for example because the user closed the page.
  signal?: AbortSignal;
}

/** The settings of one dependency, chosen once at startup. */
export interface ProtectedDependencyOptions
  extends
    CircuitBreakerOptions,
    // `isRetryable` is required, because no default is safe: "retry everything" would repeat a 400,
    // and "retry nothing" would switch the retries off without anyone noticing.
    Pick<RetryOptions, 'isRetryable' | 'requestedDelayMs'>,
    Partial<Pick<RetryOptions, 'attempts' | 'baseDelayMs' | 'maxDelayMs'>> {
  // The limit for one try.
  attemptTimeoutMs?: number;
  // The limit for everything together: all tries and the waits between them.
  deadlineMs?: number;
}

// Tells the breaker "the user left, the service did nothing wrong". Not exported: `execute` turns it
// back into the user's own reason, so nobody outside ever sees it.
class CallerLeftError extends Error {
  constructor(cause: unknown) {
    super('The caller left', { cause });
  }
}

/** Protects every call to one dependency: deadline, retry, circuit breaker, timeout per try. */
export function createProtectedDependency(options: ProtectedDependencyOptions) {
  // Created once and shared by all calls. A breaker made inside `execute` would start empty on every
  // call and never open.
  const breaker = createCircuitBreaker({
    ...options,
    isFailure: (error) => {
      // If users who leave counted as failures, 10 impatient ones could open the breaker, and
      // everyone else would be refused by a healthy service.
      return error instanceof CallerLeftError
        ? false
        : (options.isFailure?.(error) ?? true);
    },
  });

  return {
    /**
     * Runs `work` with all protections. `work` must pass the signal on, for example to `fetch`:
     * `users.execute((signal) => fetch(url, { signal }), { idempotent: true })`.
     */
    async execute<T>(
      work: (signal: AbortSignal) => Promise<T>,
      call: ExecuteOptions = {},
    ): Promise<T> {
      // Created once per call, outside `oneAttempt`: one clock for all tries together. 2.5 s,
      // because a user looks at a loading page for a few seconds at most, and the gateway still has
      // to answer after this.
      const deadline = AbortSignal.timeout(options.deadlineMs ?? 2_500);
      // Two reasons to stop everything: the time is over, or the user left.
      const stopAll = call.signal
        ? AbortSignal.any([deadline, call.signal])
        : deadline;

      // The recipe that `retry` repeats. Everything in here is new on each try.
      const oneAttempt = () => {
        // A signal that has fired stays fired. If all tries shared this one, the 2nd would be
        // cancelled before it started. 1 s, because a slow but healthy call takes about 200 ms: after
        // five times that, it is surely stuck.
        const attemptTimeout = AbortSignal.timeout(
          options.attemptTimeoutMs ?? 1_000,
        );
        // `fetch` takes only one signal, so this one fires as soon as any of them does.
        const signal = AbortSignal.any([stopAll, attemptTimeout]);

        return breaker.execute(async () => {
          try {
            return await work(signal);
          } catch (error) {
            // Did the work fail because the user left? The error can't tell us: `fetch` throws one
            // kind of error when it is cancelled, gRPC another. So we ask the user's own signal, which
            // fires only when the user leaves.
            //
            // `signal.aborted` would be wrong here. That one also fires when the service is stuck and
            // the 1 s runs out. We would then think that the user left, the breaker would not count
            // it, and it would never open for a stuck service.
            if (call.signal?.aborted) {
              throw new CallerLeftError(error);
            }
            throw error;
          }
        });
      };

      try {
        return await retry(oneAttempt, {
          // 3 tries get past a short hiccup. More would only add load to a service that is
          // struggling already.
          attempts: call.idempotent ? (options.attempts ?? 3) : 1,
          // The wait before the 2nd try is random, between 0 and 100 ms. Before the 3rd try it is
          // between 0 and 200 ms, because the limit doubles. That gives the service a short moment to
          // recover, and a user doesn't notice it.
          baseDelayMs: options.baseDelayMs ?? 100,
          // No wait is longer than 1 s. Our own waits end at 200 ms (see above), so in practice this
          // limits only the wait the service asks for. Example: it answers "come back in 1 s". We
          // wait, and there is still time for the next try before the 2.5 s deadline. If it asks for
          // 60 s, `retry` gives up at once, because no user waits that long.
          maxDelayMs: options.maxDelayMs ?? 1_000,
          // Reads from the error how long the service asked us to wait, for HTTP from the
          // `Retry-After` header. Only whoever creates the dependency knows what its errors look
          // like, so they pass this function. If it is missing, or the error asks for no wait,
          // `retry` uses the random waits from above.
          requestedDelayMs: options.requestedDelayMs,
          onRetry: ({ attempt, delayMs, error }) => {
            options.logger.warn(
              // The name `err` matters: pino prints the message and the stack only under that name.
              // As `error`, the line would show an empty `{}`.
              { dependency: options.name, attempt, delayMs, err: error },
              'Call failed, retrying',
            );
          },
          isRetryable: (error) =>
            // The breaker stays open for 30 s, so a retry a moment later is refused as well.
            !(error instanceof CircuitOpenError) &&
            // Nobody is waiting for the answer any more.
            !(error instanceof CallerLeftError) &&
            options.isRetryable(error),
          // When this signal fires, `retry` gives up completely. That is right in two cases: the
          // deadline is over, or the user left. `stopAll` fires in exactly these two.
          //
          // When a single try takes longer than 1 s, `retry` must not give up, it should start the
          // next try. That is why the 1 s timeout is not part of `stopAll`.
          signal: stopAll,
        });
      } catch (error) {
        if (error instanceof CallerLeftError) {
          // Throws the reason stored in the user's signal, so the caller gets back exactly what
          // they cancelled with.
          call.signal?.throwIfAborted();
        }
        throw error;
      }
    },
    /** Stops the breaker's timer. Every later call is refused. */
    shutdown(): void {
      breaker.shutdown();
    },
  };
}

/** What `createProtectedDependency` returns. */
export type ProtectedDependency = ReturnType<typeof createProtectedDependency>;
