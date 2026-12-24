import type { EventEmitter } from 'node:events';
import type { Logger } from '../logging/logger.ts';
// `import type` disappears when TypeScript compiles, so this file (part of the main index) still
// loads no Sentry code. Only `main.ts` loads it, through `@blog/observability/error-reporting`.
import type { ErrorReporter } from '../error-reporting/start-error-reporting.ts';

// The two ways an error can end up with nobody handling it:
// - `uncaughtException`: an error was thrown and no `try/catch` caught it, for example inside a
//   `setTimeout` callback.
// - `unhandledRejection`: a promise failed and nobody used `await` or `.catch()` on it.
const CRASH_EVENTS = ['uncaughtException', 'unhandledRejection'] as const;

// How long a crashing process waits for its error to reach Sentry before it exits anyway. Enough
// for one HTTPS request; short, because after an error nobody expected the process may be in a
// broken state (Node's docs say to exit soon), and the orchestrator should start a fresh one.
const CRASH_REPORT_TIMEOUT_MS = 2_000;

export interface CrashHandlerOptions {
  logger: Logger;
  /**
   * Where the crash events come from: `process`. Passed in, so a test can use its own
   * `EventEmitter` and trigger a "crash" without ending the test process.
   */
  events: EventEmitter;
  /** Ends the process: `process.exit`. Passed in, so a test can record the code instead. */
  exitFn: (code: number) => void;
  /**
   * Sends the crash to Sentry before the process exits (ADR 0021). Leave it out (no
   * `SENTRY_DSN`) and the crash is only logged, and the process exits at once.
   */
  errorReporter?: ErrorReporter;
}

/**
 * Logs every error nobody caught, sends it to Sentry when a reporter is given, then exits.
 * Call it once per service, at startup.
 */
export function registerCrashHandlers(options: CrashHandlerOptions): void {
  for (const event of CRASH_EVENTS) {
    // `unknown`, because JavaScript can throw or reject with anything, even a plain text:
    // `Promise.reject('no connection')`.
    options.events.on(event, (error: unknown) => {
      // Node would exit by itself too, but print the error as plain text. The log system could
      // not read that as JSON: no level, no service name, nothing to search for or alert on.
      // The event is its own field and the message stays the same, so one search finds them all.
      options.logger.fatal({ err: error, event }, 'crashed, exiting');

      const errorReporter = options.errorReporter;
      if (!errorReporter) {
        // Exit at once, with no graceful shutdown. After an error nobody expected, the process may
        // be in a broken state (for example a half-finished change in memory), and every further
        // answer could be wrong. Docker or Kubernetes can start a fresh one.
        // This line is needed: with a handler registered, Node no longer exits by itself, and the
        // broken process would simply carry on.
        options.exitFn(1);
        return;
      }

      // `report` only queues the error; Sentry sends it in the background. Exiting right after it
      // would end the process before the send, and the crash, the error we most want to see,
      // would be the one that never arrives. So `close` waits for the queue to empty, at most
      // `CRASH_REPORT_TIMEOUT_MS`, and the process exits after that whatever the outcome: sent,
      // timed out, or failed. A crashed process must never hang. No correlation id: a crash is
      // outside any request, or has escaped from one. A second crash during the wait runs this
      // again; that is harmless, because the first `exitFn` ends the process.
      errorReporter.report(error);
      void errorReporter
        .close(CRASH_REPORT_TIMEOUT_MS)
        // A failed send must not become a new "unhandled rejection", a second crash about the
        // crash. Treat it like a send that ran out of time: give up on the report, exit anyway.
        // What `catch` returns becomes the promise's result, so the failure stops here. Nothing
        // reads the `false` (`finally` never sees a value); it only keeps `close`'s meaning,
        // "not sent". `() => {}` would work too, but our ESLint forbids empty functions.
        .catch(() => false)
        .finally(() => options.exitFn(1));
    });
  }
}
