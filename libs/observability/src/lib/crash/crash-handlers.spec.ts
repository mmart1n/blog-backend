import { EventEmitter } from 'node:events';
import type { ErrorReporter } from '../error-reporting/start-error-reporting.ts';
import { captureLogger } from '../../testing.ts';
import { registerCrashHandlers } from './crash-handlers.ts';

function setup(errorReporter?: ErrorReporter) {
  // Stands in for `process`, which is an `EventEmitter` too. `events.emit(...)` then plays the
  // part of Node reporting a crash, without a real one that would end the test process.
  const events = new EventEmitter();
  const exitCodes: number[] = [];
  const log = captureLogger();
  registerCrashHandlers({
    logger: log.logger,
    events,
    exitFn: (code) => exitCodes.push(code),
    errorReporter,
  });

  return { events, exitCodes, log };
}

// A stand-in for Sentry whose `close` the test finishes by hand. The test can then look at the
// moment "the report is still being sent", and check that the process has not exited yet.
// Without the hand control, `close` would finish at once and that moment could not be tested.
function fakeReporter() {
  // Set when `close` is called; `undefined` before that.
  let finishClose: ((sent: boolean) => void) | undefined;
  const reporter = {
    report: vi.fn<ErrorReporter['report']>(),
    close: vi.fn<ErrorReporter['close']>(
      () =>
        new Promise<boolean>((resolve) => {
          finishClose = resolve;
        }),
    ),
  };
  // An arrow function, so it reads `finishClose` when the test calls it, after `close` has saved
  // its `resolve` there, not now, while it is still `undefined`.
  return { reporter, finishClose: (sent: boolean) => finishClose?.(sent) };
}

describe('registerCrashHandlers', () => {
  // Without the log line we would not know why a service died. Without the exit it would carry on
  // in a broken state: once a handler is registered, Node no longer exits by itself.
  it.each([{ event: 'uncaughtException' }, { event: 'unhandledRejection' }])(
    'logs the error and exits with 1 on $event',
    ({ event }) => {
      const { events, log, exitCodes } = setup();

      events.emit(event, new Error('boom'));

      expect(log.onlyLine()).toMatchObject({
        level: 60, // pino's number for `fatal`
        event,
        err: { message: 'boom' },
      });
      expect(exitCodes).toEqual([1]);
    },
  );

  // Some libraries reject with a plain text instead of an `Error`. A handler that reads
  // `error.message` would then log `undefined`, and the reason for the crash would be lost.
  it('also logs a rejection that is not an Error', () => {
    const { events, exitCodes, log } = setup();

    events.emit('unhandledRejection', 'no connection');

    expect(log.onlyLine()).toMatchObject({ err: 'no connection' });
    expect(exitCodes).toEqual([1]);
  });

  describe('with an error reporter', () => {
    // The crash is the error we most want in Sentry. `report` only queues it, so exiting before
    // `close` has finished sending would lose exactly that report.
    it.each([{ event: 'uncaughtException' }, { event: 'unhandledRejection' }])(
      'reports the error and exits only after close finishes, on $event',
      async ({ event }) => {
        const { reporter, finishClose } = fakeReporter();
        const { events, exitCodes, log } = setup(reporter);
        const error = new Error('boom');

        events.emit(event, error);

        // The log line is still written, so the crash is visible even when Sentry is down.
        expect(log.onlyLine()).toMatchObject({
          level: 60,
          event,
          err: { message: 'boom' },
        });
        // The same error object, with no correlation id: a crash belongs to no request.
        expect(reporter.report).toHaveBeenCalledExactlyOnceWith(error);
        expect(reporter.close).toHaveBeenCalledExactlyOnceWith(2_000);
        // Still sending, so still alive.
        expect(exitCodes).toEqual([]);

        finishClose(true);

        // The exit runs in a `.finally` callback, a moment after `close` finishes, not in this
        // same line; `vi.waitFor` retries the check until it passes (or times out).
        await vi.waitFor(() => expect(exitCodes).toEqual([1]));
      },
    );

    // `close` gives `false` when the time is up before everything was sent, for example when
    // Sentry cannot be reached. The process must exit anyway: a crashed process that waits for a
    // network that never answers would hang instead of being restarted.
    it('exits even when the report could not be sent in time', async () => {
      const { reporter, finishClose } = fakeReporter();
      const { events, exitCodes } = setup(reporter);

      events.emit('uncaughtException', new Error('boom'));
      finishClose(false);

      await vi.waitFor(() => expect(exitCodes).toEqual([1]));
    });

    // If `close` fails instead, the process must still exit, and the failure must not come back
    // as a new `unhandledRejection`. Without the `.catch` in the code, Vitest would see that
    // stray rejection and fail the run, so this test also guards the `.catch`.
    it('exits even when close fails', async () => {
      const { reporter } = fakeReporter();
      // Only for this call, `close` fails at once instead of waiting for the test.
      reporter.close.mockRejectedValueOnce(new Error('network down'));
      const { events, exitCodes } = setup(reporter);

      events.emit('uncaughtException', new Error('boom'));

      await vi.waitFor(() => expect(exitCodes).toEqual([1]));
    });
  });

  // Without `SENTRY_DSN` there is nothing to wait for. The exit must happen in the same moment,
  // like before Sentry was added: the check right after `emit` has no `await` in between.
  it('exits at once without an error reporter', () => {
    const { events, exitCodes } = setup();

    events.emit('uncaughtException', new Error('boom'));

    expect(exitCodes).toEqual([1]);
  });
});
