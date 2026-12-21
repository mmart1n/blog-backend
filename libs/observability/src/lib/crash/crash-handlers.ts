import type { EventEmitter } from 'node:events';
import type { Logger } from '../logging/logger.ts';

// The two ways an error can end up with nobody handling it:
// - `uncaughtException`: an error was thrown and no `try/catch` caught it, for example inside a
//   `setTimeout` callback.
// - `unhandledRejection`: a promise failed and nobody used `await` or `.catch()` on it.
const CRASH_EVENTS = ['uncaughtException', 'unhandledRejection'] as const;

export interface CrashHandlerOptions {
  logger: Logger;
  /**
   * Where the crash events come from: `process`. Passed in, so a test can use its own
   * `EventEmitter` and trigger a "crash" without ending the test process.
   */
  events: EventEmitter;
  /** Ends the process: `process.exit`. Passed in, so a test can record the code instead. */
  exitFn: (code: number) => void;
}

/** Logs every error nobody caught, then exits. Call it once per service, at startup. */
export function registerCrashHandlers(options: CrashHandlerOptions): void {
  for (const event of CRASH_EVENTS) {
    // `unknown`, because JavaScript can throw or reject with anything, even a plain text:
    // `Promise.reject('no connection')`.
    options.events.on(event, (error: unknown) => {
      // Node would exit by itself too, but print the error as plain text. The log system could
      // not read that as JSON: no level, no service name, nothing to search for or alert on.
      // The event is its own field and the message stays the same, so one search finds them all.
      options.logger.fatal({ err: error, event }, 'crashed, exiting');

      // Exit at once, with no graceful shutdown. After an error nobody expected, the process may
      // be in a broken state (for example a half-finished change in memory), and every further
      // answer could be wrong. Docker or Kubernetes can start a fresh one.
      // This line is needed: with a handler registered, Node no longer exits by itself, and the
      // broken process would simply carry on.
      options.exitFn(1);
    });
  }
}
