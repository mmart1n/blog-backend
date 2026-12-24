import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import {
  findSpans,
  otlpEndpoint,
  startJaeger,
} from '@blog/integration-test-helpers';
import type { StartedTestContainer } from 'testcontainers';

// Tests the tail-sampling rules in docker/jaeger/config.yaml (ADR 0020) against a real Jaeger
// started with that same file. What they protect: errors and slow requests are always kept, a
// normal request is kept only at the configured share, and a typo in the file can't silently
// drop every normal trace (`jaeger validate` does not catch a misspelled policy block; the 100%
// test does).
//
// The spans are made up by the test, not sent by the gateway: what is under test is the config
// file, and a made-up span can be a 503 or take a second without a route that fails or is slow.

// The service name the test spans are sent under. Jaeger searches per service.
const SERVICE = 'tail-sampling-test';

/**
 * A tracer provider that sends to one Jaeger only. Two Jaegers (0% and 100%) need two providers,
 * which is why this is not `startTracing`: that registers a global provider, OpenTelemetry allows
 * one global per process, and a second registration is ignored without a word (it returns
 * `false`), so its spans would never reach the second Jaeger. A provider that is never
 * `.register()`ed touches no global state.
 */
function createProvider(jaeger: StartedTestContainer): TracerProvider {
  return new TracerProvider({
    // Without a resource the spans would arrive as `unknown_service:node`.
    resource: resourceFromAttributes({ 'service.name': SERVICE }),
    spanProcessors: [
      // Sends each span as soon as it ends, instead of collecting them for 5 s like the
      // `BatchSpanProcessor` in `startTracing`. A test wants its span in Jaeger now.
      new SimpleSpanProcessor({
        // The exporter takes the full URL; only `startTracing` appends `/v1/traces` for us.
        exporter: new OTLPTraceExporter({
          url: otlpEndpoint(jaeger) + '/v1/traces',
        }),
      }),
    ],
  });
}

interface TestSpan {
  /** Unique per test, so each test finds only its own span; one Jaeger gets spans from several. */
  testCase: string;
  /** 200 for a normal request, 503 for a server failure (the `errors` policy reads 500-599). */
  statusCode: number;
  /** How long the span lasts. Leave out for a fast span; over 500 ms counts as slow. */
  durationMs?: number;
}

/** Sends one span, a trace of its own, and waits until it has reached Jaeger. */
async function sendSpan(
  provider: TracerProvider,
  { testCase, statusCode, durationMs = 0 }: TestSpan,
): Promise<void> {
  const tracer = provider.getTracer(SERVICE);
  const span = tracer.startSpan('GET', {
    attributes: {
      'test.case': testCase,
      // A number, as the HTTP instrumentation records it. The `errors` policy is a
      // `numeric_attribute` rule, so the string '503' would not match it.
      'http.response.status_code': statusCode,
    },
    // `end()` below records the current time as the end. Starting the span `durationMs` in the
    // past makes it last that long without the test waiting for it.
    startTime: Date.now() - durationMs,
  });
  span.end();
  // `end()` starts the send but does not wait for it. Without this, the search that follows could
  // run before the span has even left the process.
  await provider.forceFlush();
}

/** Every span Jaeger stored for one test case: `[]` if the trace was dropped. */
function findCase(jaeger: StartedTestContainer, testCase: string) {
  return findSpans(jaeger, {
    service: SERVICE,
    attributes: { 'test.case': testCase },
  });
}

describe('tail sampling in docker/jaeger/config.yaml', () => {
  // Without `| undefined`: set in `beforeAll`, and the tests only run if it succeeded. If it fails
  // halfway, they are still `undefined` at runtime, which is what the `?.` in `afterAll` is for.
  let jaegerAt0: StartedTestContainer;
  let jaegerAt100: StartedTestContainer;
  let providerAt0: TracerProvider;
  let providerAt100: TracerProvider;

  beforeAll(async () => {
    // In parallel: the two containers do not depend on each other.
    [jaegerAt0, jaegerAt100] = await Promise.all([
      startJaeger({ samplePercent: 0 }),
      startJaeger({ samplePercent: 100 }),
    ]);

    providerAt0 = createProvider(jaegerAt0);
    providerAt100 = createProvider(jaegerAt100);
  });

  afterAll(async () => {
    // Providers first: shutting one down sends any span it still holds, so its Jaeger must still
    // be running.
    await providerAt0?.shutdown();
    await providerAt100?.shutdown();
    await Promise.all([jaegerAt0?.stop(), jaegerAt100?.stop()]);
  });

  // At 0% a normal trace is never kept, so a kept trace here can only come from the `errors` or
  // `slow` policy. `toHaveLength(1)`: each test trace is exactly one span, so this also catches a
  // span stored twice.
  it('keeps a 5xx trace even at 0%', async () => {
    await sendSpan(providerAt0, { testCase: 'error-at-0', statusCode: 503 });

    expect(await findCase(jaegerAt0, 'error-at-0')).toHaveLength(1);
  });

  it('keeps a slow trace even at 0%', async () => {
    await sendSpan(providerAt0, {
      testCase: 'slow-at-0',
      statusCode: 200,
      durationMs: 1_000,
    });

    expect(await findCase(jaegerAt0, 'slow-at-0')).toHaveLength(1);
  });

  // Proving that something is missing: a search that finds nothing proves little on its own,
  // since Jaeger could be broken or not have decided yet. So a 503 marker goes along. Once the
  // marker is found, this Jaeger works and has decided on the normal span, sent before it, too.
  // The second search still waits the full 10 s of `findSpans` before it returns `[]`, which is
  // why this test takes about 12 s.
  it('drops a fast, successful trace at 0%', async () => {
    await sendSpan(providerAt0, {
      testCase: 'normal-at-0',
      statusCode: 200,
    });

    await sendSpan(providerAt0, {
      testCase: 'marker-at-0',
      statusCode: 503,
    });

    expect(await findCase(jaegerAt0, 'marker-at-0')).toHaveLength(1);
    expect(await findCase(jaegerAt0, 'normal-at-0')).toEqual([]);
  });

  // The guard against a broken `share-of-the-rest` policy. A misspelled block in the config file
  // (`probalistic:`) passes `jaeger validate` and makes the policy act like 0%: the three tests
  // above still pass, and only this one fails.
  it('keeps a fast, successful trace at 100%', async () => {
    await sendSpan(providerAt100, {
      testCase: 'normal-at-100',
      statusCode: 200,
    });

    expect(await findCase(jaegerAt100, 'normal-at-100')).toHaveLength(1);
  });
});
