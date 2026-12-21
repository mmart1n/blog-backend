import { EventEmitter } from 'node:events';
import { captureLogger } from '../../testing.ts';
import { registerCrashHandlers } from './crash-handlers.ts';

function setup() {
  // Stands in for `process`, which is an `EventEmitter` too. `events.emit(...)` then plays the
  // part of Node reporting a crash, without a real one that would end the test process.
  const events = new EventEmitter();
  const exitCodes: number[] = [];
  const log = captureLogger();
  registerCrashHandlers({
    logger: log.logger,
    events,
    exitFn: (code) => exitCodes.push(code),
  });

  return { events, exitCodes, log };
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
});
