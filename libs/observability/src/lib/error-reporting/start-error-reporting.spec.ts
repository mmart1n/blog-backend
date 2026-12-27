import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import * as Sentry from '@sentry/node';
import { CENSOR } from '../redaction/scrub.ts';
import {
  startErrorReporting,
  type ErrorReporter,
} from './start-error-reporting.ts';

// Made up, in the shape of a real DSN. With the fake transport below nothing is sent anywhere,
// but a real DSN must never be in the repo anyway: it is public.
const DSN = 'https://abc@o1.ingest.de.sentry.io/2';

/** The parts of a Sentry event these tests read. A real event has many more fields. */
interface SentEvent {
  environment?: string;
  tags?: Record<string, string>;
  exception?: { values?: { type?: string; value?: string }[] };
  contexts?: Record<string, Record<string, unknown> | undefined>;
}

// Every event Sentry would have sent over the network, in order.
const sent: SentEvent[] = [];

/**
 * A transport that records instead of sending. Sentry hands its transport an "envelope": three
 * JSON lines, the envelope's header, the item's header and the event itself. So a test sees
 * exactly what would leave the process, after `beforeSend` and every integration have run.
 */
const transport: Sentry.NodeOptions['transport'] = (transportOptions) =>
  Sentry.createTransport(transportOptions, async (request) => {
    const body =
      typeof request.body === 'string'
        ? request.body
        : new TextDecoder().decode(request.body);
    // `JSON.parse` returns `any`; the cast states the shape described above.
    sent.push(JSON.parse(body.split('\n')[2] ?? '{}') as SentEvent);
    return { statusCode: 200 };
  });

describe('startErrorReporting', () => {
  let reporter: ErrorReporter | undefined;

  beforeEach(() => {
    sent.length = 0;
  });

  afterEach(async () => {
    // Sentry has one client per process, like OpenTelemetry's global provider. Closing it after
    // each test means the next test's `startErrorReporting` starts from a clean state. Closing
    // twice is harmless: `reportAndCollect` already closes it to wait for the send.
    await reporter?.close(1_000);
  });

  function start(): ErrorReporter {
    reporter = startErrorReporting({
      dsn: DSN,
      environment: 'dev',
      serviceName: 'gateway',
      transport,
    });
    return reporter;
  }

  /**
   * Reports once and returns the one event that would have been sent. `close` waits until the
   * transport has received it, so the event is there when this returns.
   */
  async function reportAndCollect(
    report: (reporter: ErrorReporter) => void,
  ): Promise<SentEvent> {
    const started = start();
    report(started);
    await started.close(1_000);
    expect(sent).toHaveLength(1);
    // `toHaveLength(1)` above guarantees it exists; the `!` only tells TypeScript.
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    return sent[0]!;
  }

  // The basics an error in Sentry must carry: what went wrong, where (environment, service) and
  // which request (the correlation id, the same id the user sees in `X-Request-Id`).
  it('sends the error with its environment, service and correlation id', async () => {
    const event = await reportAndCollect((r) =>
      r.report(new Error('boom'), { correlationId: 'c-1' }),
    );

    expect(event.exception?.values?.[0]?.value).toBe('boom');
    expect(event.environment).toBe('dev');
    expect(event.tags).toMatchObject({
      service: 'gateway',
      correlationId: 'c-1',
    });
  });

  // An error outside a request (startup, a crash) has no correlation id. It must still be sent,
  // just without that tag, rather than with an empty or "undefined" one.
  it('sends an error without a correlation id, and without that tag', async () => {
    const event = await reportAndCollect((r) => r.report(new Error('boom')));

    expect(event.exception?.values?.[0]?.value).toBe('boom');
    expect(event.tags?.['correlationId']).toBeUndefined();
  });

  // `beforeSend` runs our own redaction over every outgoing event, at any depth, with the same
  // list of secret fields as the logger. The secret is set straight through Sentry here, as any
  // later code (or an integration) could, to prove it is caught on the way out wherever it sits.
  it('scrubs secret fields before the event leaves the process', async () => {
    const event = await reportAndCollect((r) => {
      Sentry.setContext('login', {
        email: 'ana@example.com',
        password: 'hunter2',
      });
      r.report(new Error('boom'));
    });

    expect(event.contexts?.['login']).toMatchObject({ password: CENSOR });
    expect(JSON.stringify(event)).not.toContain('hunter2');
  });

  // Sentry's default integrations include its own crash handlers (`OnUncaughtException`,
  // `OnUnhandledRejection`), which would run next to ours (`registerCrashHandlers`) and could
  // exit the process on their own. They, and the `Http` and `Express` patching, stay off only
  // with `defaultIntegrations: false`. Counting the process's listeners shows whether any slipped
  // in.
  it('installs no crash handlers of its own', () => {
    const before = {
      exception: process.listenerCount('uncaughtException'),
      rejection: process.listenerCount('unhandledRejection'),
    };

    start();

    expect({
      exception: process.listenerCount('uncaughtException'),
      rejection: process.listenerCount('unhandledRejection'),
    }).toEqual(before);
  });

  describe('inside an OpenTelemetry span', () => {
    // Without a context manager, `context.with(...)` makes nothing active, so there would be no
    // span to link to (the same setup as correlation-middleware.spec.ts).
    beforeAll(() => {
      context.setGlobalContextManager(
        new AsyncLocalStorageContextManager().enable(),
      );
    });

    afterAll(() => {
      context.disable();
    });

    // The link from Sentry to Jaeger: `openTelemetryIntegration()` copies the active span's trace
    // id onto the error, so the error in Sentry leads to the request's waterfall in Jaeger. The
    // provider is never `.register()`ed: a span only needs to be active, not exported.
    it('carries the trace id of the active span', async () => {
      const span = new TracerProvider().getTracer('test').startSpan('request');

      const event = await reportAndCollect((r) =>
        context.with(trace.setSpan(context.active(), span), () =>
          r.report(new Error('boom')),
        ),
      );
      span.end();

      expect(event.contexts?.['trace']?.['trace_id']).toBe(
        span.spanContext().traceId,
      );
    });
  });
});
