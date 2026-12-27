import { setTimeout as sleep } from 'node:timers/promises';

/**
 * The caller decides everything that depends on what is being called. This file knows nothing
 * about HTTP or gRPC, so the same `retry` works for both.
 */
export interface RetryOptions {
  /** How many tries in total, the first one included. 3 means one call and at most two retries. */
  attempts: number;
  /** The longest possible wait before the 2nd try. It doubles for every try after that. */
  baseDelayMs: number;
  /** No single wait is ever longer than this, however many tries there were. */
  maxDelayMs: number;
  /**
   * Can this failure pass by itself? A dropped connection or a 503: yes. A 400 or 404: no, the
   * same request fails the same way again, so a retry would only add load. A write must also be
   * safe to repeat: if only the answer got lost, a retry could create a second comment.
   */
  isRetryable: (error: unknown) => boolean;
  /**
   * How long the server asked us to wait, in milliseconds, or `undefined` when this error asks for
   * nothing. For HTTP the caller reads it from `Retry-After`, which is in seconds (or a date).
   *
   * A function and not a number, because the wait is only known once a call has failed.
   */
  requestedDelayMs?: (error: unknown) => number | undefined;
  /** Cancels everything: no further try starts, and a wait ends at once. */
  signal?: AbortSignal;
  /** Called before each wait, so the caller can log the retry. `attempt` is the try that failed. */
  onRetry?: (info: {
    attempt: number;
    delayMs: number;
    error: unknown;
  }) => void;
}

/**
 * Runs `work`, and tries again when it fails in a way that can pass: retry with exponential
 * backoff and full jitter. When it gives up, it throws the last error of `work` unchanged, so the
 * caller sees what really went wrong and not a general "retry failed".
 *
 * Use it at one layer only. If the gateway tries 3 times and the blog service behind it also
 * tries 3 times, one click becomes up to 9 calls to a service that is already struggling (a
 * "retry storm").
 *
 *   await retry(() => getAuthorNames(ids), {
 *     attempts: 3,
 *     baseDelayMs: 100,
 *     maxDelayMs: 2_000,
 *     isRetryable: isUnavailable,
 *   });
 */
export async function retry<T>(
  work: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    // Outside the `try` on purpose. Inside, our own `catch` would get this error, and could treat
    // the cancel as one more failure to retry.
    options.signal?.throwIfAborted();

    try {
      // `return await`, not `return`: without `await` the promise leaves the `try` before it
      // settles, so a rejection would skip the `catch` and nothing would ever be retried.
      return await work();
    } catch (error) {
      if (attempt >= options.attempts || !options.isRetryable(error)) {
        throw error;
      }

      const requestedDelayMs = options.requestedDelayMs?.(error);
      let delayMs: number;

      // Compared with `undefined`, because 0 is a real answer: "come back right away".
      if (requestedDelayMs !== undefined) {
        // Asked to wait longer than we are willing to: give up now. Coming back earlier than asked
        // adds load the server just refused, and waiting would keep the user hanging. The
        // `isFinite` check stops a `NaN` (an unreadable header), which a timer treats as 1 ms.
        if (
          !Number.isFinite(requestedDelayMs) ||
          requestedDelayMs > options.maxDelayMs
        ) {
          throw error;
        }
        // Negative when `Retry-After` was a date that has already passed.
        delayMs = Math.max(0, requestedDelayMs);
      } else {
        // Exponential backoff with a cap. With a base of 100 ms: 100, 200, 400, ...
        const backoffMs = Math.min(
          options.maxDelayMs,
          options.baseDelayMs * 2 ** (attempt - 1),
        );
        // Full jitter: a random wait between 0 and the backoff. Without it, 1,000 calls that failed
        // at the same moment would all come back at the same moment, and could knock the service
        // over again (the "thundering herd"). Only the backoff is random: a random part of the
        // server's own wait would be too early.
        delayMs = Math.random() * backoffMs;
      }

      // The cancel may have come while `work` was still running, after the check at the top of the
      // loop. Without this second check, `onRetry` would log "retrying", and then the wait below
      // would stop at once: a retry in the log that never happened.
      options.signal?.throwIfAborted();
      options.onRetry?.({ attempt, delayMs, error });

      // The second argument is the value the promise resolves with after the wait. We only want to
      // wait and need no value, so it is `undefined`. It can't be left out, because the options with
      // the signal must come third.
      await sleep(delayMs, undefined, { signal: options.signal }).catch(() => {
        // `sleep` rejects only when the signal fires, and always with a general `AbortError`. The
        // signal itself remembers why it was cancelled (`signal.reason`), and `throwIfAborted`
        // throws that. So the caller can tell "the time ran out" (`TimeoutError`) from "the user
        // left".
        options.signal?.throwIfAborted();
      });
    }
  }
}
