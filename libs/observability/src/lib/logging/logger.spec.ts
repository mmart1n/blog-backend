import { runWithCorrelationId } from '../correlation/correlation.ts';
import {
  context,
  trace,
  TraceFlags,
  INVALID_SPAN_CONTEXT,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
// The shared test helpers, from this library's `testing` entry point (`@blog/observability/testing`
// for other projects). `captureLogger` builds a real logger with `createLogger` that writes into
// an array instead of stdout.
import { captureLogger } from '../../testing.ts';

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
    const { logger, onlyLine } = captureLogger();

    logger.info('hello');

    const line = onlyLine();
    expect(line).toMatchObject({ service: 'test-service', msg: 'hello' });
    expect(line).toHaveProperty('hostname');
    expect(line).not.toHaveProperty('pid');
  });

  it('writes the time as a readable ISO date', () => {
    const { logger, onlyLine } = captureLogger();

    logger.info('hello');

    expect(onlyLine()['time']).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it('skips lines below the configured level', () => {
    // `LOG_LEVEL` must work: with `warn`, everyday `info` lines are not written at all.
    const { logger, parsedLines } = captureLogger({ level: 'warn' });

    logger.info('skipped');
    logger.warn('written');

    expect(parsedLines().map((line) => line['msg'])).toEqual(['written']);
  });

  it('keeps error details, including the error code', () => {
    // Errors must stay useful for debugging: `code` is deliberately not on the secret list.
    const { logger, onlyLine } = captureLogger();
    const error = Object.assign(new Error('connect failed'), {
      code: 'ECONNREFUSED',
    });

    logger.error({ err: error }, 'database down');

    expect(onlyLine()['err']).toMatchObject({
      type: 'Error',
      message: 'connect failed',
      code: 'ECONNREFUSED',
    });
  });

  it('adds the correlation id to lines logged inside a request', () => {
    // Protects the mixin: services and repositories get the request's id on their log lines
    // without passing it around. Lines outside a request (startup) must not get an empty field.
    const { logger, parsedLines } = captureLogger();

    runWithCorrelationId('abc', () => logger.info('inside'));
    logger.info('outside');

    const [inside, outside] = parsedLines();
    expect(inside).toMatchObject({ msg: 'inside', correlationId: 'abc' });
    expect(outside).not.toHaveProperty('correlationId');
  });

  it('does not carry fields from one line into the next', () => {
    // Protects the mixin returning a new object on every call. pino writes each log call's fields
    // into the object the mixin returns. A shared object would collect them, and `port` from the
    // startup line would show up on every later line; a frozen one would make this call throw.
    const { logger, parsedLines } = captureLogger();

    logger.info({ port: 3000 }, 'gateway listening');
    logger.info('plain line');

    const [, second] = parsedLines();
    expect(second).not.toHaveProperty('port');
  });

  describe('trace ids', () => {
    // A unit test has no OpenTelemetry SDK. Without a context manager, `context.with(...)` makes
    // nothing active and every line would have no ids. This is the one the SDK registers itself,
    // built on `AsyncLocalStorage` like `correlation.ts`. Only for this block, and removed after
    // it, so the other tests run as they would with tracing off.
    beforeAll(() => {
      context.setGlobalContextManager(
        new AsyncLocalStorageContextManager().enable(),
      );
    });

    afterAll(() => {
      context.disable();
    });

    // Made-up ids in the real format: 32 hex characters for a trace, 16 for a span.
    const spanContext = {
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: TraceFlags.SAMPLED,
    };

    it('adds the trace id and span id to lines logged inside a span', () => {
      // Protects the link from a log line to its trace in Jaeger. Both wrappers at once also
      // proves that the trace ids and the correlation id do not overwrite each other.
      const { logger, parsedLines } = captureLogger();

      // `setSpanContext` returns a NEW context holding the span (contexts never change), and
      // `context.with` makes it the active one while the callback runs, like a traced request.
      context.with(trace.setSpanContext(context.active(), spanContext), () => {
        runWithCorrelationId('abc', () => logger.info('inside'));
      });

      const [inside] = parsedLines();
      // The exact ids, not just "some value": a mixin that swapped them would pass otherwise.
      expect(inside).toMatchObject({
        traceId: spanContext.traceId,
        spanId: spanContext.spanId,
        correlationId: 'abc',
      });
    });

    it('adds no trace fields outside a span or for an invalid span context', () => {
      // Protects the lines that have no trace: no empty fields at startup, and no all-zero ids,
      // the placeholder span that API calls get when tracing is off.
      const { logger, parsedLines } = captureLogger();

      logger.info('outside');

      context.with(
        trace.setSpanContext(context.active(), INVALID_SPAN_CONTEXT),
        () => {
          logger.info('invalid');
        },
      );

      const [outside, invalid] = parsedLines();
      expect(outside).not.toHaveProperty('traceId');
      expect(outside).not.toHaveProperty('spanId');
      expect(invalid).not.toHaveProperty('traceId');
      expect(invalid).not.toHaveProperty('spanId');
    });
  });
});
