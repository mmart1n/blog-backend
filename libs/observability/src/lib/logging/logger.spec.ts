import type { LoggerOptions } from './logger.ts';
import { createLogger } from './logger.ts';
import { runWithCorrelationId } from '../correlation/correlation.ts';

/**
 * Builds a logger that writes into an array instead of stdout, so a test can read what was
 * logged. pino accepts any object with a `write(line)` method as its destination.
 */
function captureLogger(options: Partial<LoggerOptions> = {}) {
  const lines: string[] = [];
  const logger = createLogger({
    service: 'test-service',
    level: 'info',
    pretty: false,
    destination: {
      write: (line: string) => {
        lines.push(line);
      },
    },
    ...options,
  });
  // `output` is everything written, as one string, for "this secret appears nowhere" checks.
  // `parsed` turns each line back into an object, for checks on single fields.
  return {
    logger,
    output: () => lines.join(''),
    parsed: () =>
      lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('createLogger', () => {
  // The next two tests protect ADR 0006, "Secrets in logs and errors": no cookie, token or
  // password may reach a log line. They check the secret *values*, not the keys: that also
  // catches a secret leaking under some other key we did not think of.
  // How the scrubber itself works is tested in `scrub.spec.ts`. These tests check that the
  // logger actually uses both layers, the scrubber and pino's `redact` paths.
  it('hides secret headers and secret fields at any depth', () => {
    const { logger, output } = captureLogger();

    logger.info(
      {
        req: {
          headers: {
            cookie: '__Host-sid=s3cret',
            authorization: 'Bearer abc.def',
          },
        },
        user: { profile: { password: 'hunter2' } },
      },
      'signed in',
    );

    expect(output()).not.toContain('s3cret');
    expect(output()).not.toContain('abc.def');
    expect(output()).not.toContain('hunter2');
    expect(output()).toContain('[REDACTED]');
  });

  it('hides secret fields on a child logger', () => {
    // pino never runs child logger fields through the scrubber, so only the `redact` paths
    // protect them. Without those paths, this token was written in plain text.
    const { logger, output } = captureLogger();

    logger.child({ idToken: 'child-secret' }).info('child line');

    expect(output()).not.toContain('child-secret');
    expect(output()).toContain('[REDACTED]');
  });

  it('writes the service and hostname on every line, but no pid', () => {
    // `service` tells the services apart once all logs end up in one place. `pid` is dropped
    // because inside a container it is always 1.
    const { logger, parsed } = captureLogger();

    logger.info('hello');

    const [line] = parsed();
    expect(line).toMatchObject({ service: 'test-service', msg: 'hello' });
    expect(line).toHaveProperty('hostname');
    expect(line).not.toHaveProperty('pid');
  });

  it('writes the time as a readable ISO date', () => {
    const { logger, parsed } = captureLogger();

    logger.info('hello');

    expect(parsed()[0]?.['time']).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
    );
  });

  it('skips lines below the configured level', () => {
    // `LOG_LEVEL` must work: with `warn`, everyday `info` lines are not written at all.
    const { logger, parsed } = captureLogger({ level: 'warn' });

    logger.info('skipped');
    logger.warn('written');

    expect(parsed().map((line) => line['msg'])).toEqual(['written']);
  });

  it('keeps error details, including the error code', () => {
    // Errors must stay useful for debugging: `code` is deliberately not on the secret list.
    const { logger, parsed } = captureLogger();
    const error = Object.assign(new Error('connect failed'), {
      code: 'ECONNREFUSED',
    });

    logger.error({ err: error }, 'database down');

    expect(parsed()[0]?.['err']).toMatchObject({
      type: 'Error',
      message: 'connect failed',
      code: 'ECONNREFUSED',
    });
  });

  it('adds the correlation id to lines logged inside a request', () => {
    // Protects the mixin: services and repositories get the request's id on their log lines
    // without passing it around. Lines outside a request (startup) must not get an empty field.
    const { logger, parsed } = captureLogger();

    runWithCorrelationId('abc', () => logger.info('inside'));
    logger.info('outside');

    const [inside, outside] = parsed();
    expect(inside).toMatchObject({ msg: 'inside', correlationId: 'abc' });
    expect(outside).not.toHaveProperty('correlationId');
  });
});
