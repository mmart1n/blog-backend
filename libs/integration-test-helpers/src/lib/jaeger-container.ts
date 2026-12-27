import path from 'node:path';
import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from 'testcontainers';

// The same tag and digest as `compose.yaml`, so the tests run the Jaeger that dev runs. The digest
// pins the exact image: a tag can be moved to another image, a digest cannot.
const IMAGE =
  'jaegertracing/jaeger:2.23.0@sha256:3823829974ccfc2485d2e48b165579091f32295022ae80ca49704e2f4834116e';

// The repo's Jaeger config, the same file compose mounts, so the tests run the tail sampling that
// dev runs (ADR 0020). Four levels up from this file's folder is the repo root:
// src/lib -> src -> integration-test-helpers -> libs -> root. The built copy in dist/lib sits at
// the same depth, so the path is right whichever of the two runs.
const CONFIG_FILE = path.resolve(
  import.meta.dirname,
  '../../../../docker/jaeger/config.yaml',
);

// Where the file goes inside the container, the path `--config` names (as in compose).
const CONFIG_FILE_IN_CONTAINER = '/etc/jaeger/config.yaml';

// The two ports inside the container: OTLP over HTTP, where services send their spans, and the
// UI, whose query API the tests use to read them back.
const OTLP_HTTP_PORT = 4318;
const QUERY_PORT = 16686;

// How long `findSpans` keeps asking. Jaeger does not store a trace as soon as its spans arrive:
// the tail sampler holds it until it decides, about 1 s after the trace's root span arrived (up to
// 5 s if the root never comes). Search finds it shortly after that. 10 s leaves room for a slow CI
// machine. It is also how long a search for a trace that was dropped takes to give up.
const SEARCH_TIMEOUT_MS = 10_000;
const SEARCH_INTERVAL_MS = 100;

// How far back and forward a search looks. Jaeger requires a time window. A wide one costs
// nothing (the container only holds this test run's spans), and a narrow one could miss spans
// from a request sent a few seconds before the search.
const SEARCH_WINDOW_MS = 60_000;

export interface FindSpansQuery {
  service: string;
  /** Only traces with a span that has all of these attributes. Leave out for every trace. */
  attributes?: Record<string, string>;
}

/** One attribute of a span, as Jaeger returns it. Only string values are read by our tests. */
export interface SpanAttribute {
  key: string;
  value?: { stringValue?: string };
}

/** The parts of a span the tests read. Jaeger returns many more fields. */
export interface JaegerSpan {
  name: string;
  traceId: string;
  attributes?: SpanAttribute[];
}

export interface StartJaegerOptions {
  /**
   * The share of normal traces (fast, not 5xx) Jaeger keeps, 0 to 100. Errors and slow traces
   * are kept at any value. Default 100, as in `npm run dev`: every trace is stored, which is
   * what a test that looks for one specific trace needs.
   */
  samplePercent?: number;
}

// Jaeger's v3 API answers in the OTLP shape: spans grouped by the service that sent them
// (`resourceSpans`), then by the library that created them (`scopeSpans`).
interface TracesResponse {
  result?: {
    resourceSpans?: { scopeSpans?: { spans?: JaegerSpan[] }[] }[];
  };
}

/**
 * Starts an empty Jaeger in Docker, set up like compose's (our config file, tail sampling), and
 * waits until its query API answers. Spans are kept in memory, so each start begins with none.
 * Stop it with `container.stop()` when done.
 */
export function startJaeger({
  samplePercent = 100,
}: StartJaegerOptions = {}): Promise<StartedTestContainer> {
  return (
    new GenericContainer(IMAGE)
      // Copied in before the container starts. Compose mounts the file instead (`volumes:`); a
      // copy is the usual Testcontainers way, and nothing can change the repo's file through it.
      .withCopyFilesToContainer([
        { source: CONFIG_FILE, target: CONFIG_FILE_IN_CONTAINER },
      ])
      // Our config replaces Jaeger's built-in one, as compose's `command:` does.
      .withCommand([`--config=${CONFIG_FILE_IN_CONTAINER}`])
      .withExposedPorts(OTLP_HTTP_PORT, QUERY_PORT)
      // The same two variables as compose's `environment:`. Container env values are text, hence
      // `String`. `always_off` stops Jaeger tracing itself, which would only fill its log with
      // "connection refused" errors (see compose.yaml).
      .withEnvironment({
        TRACE_SAMPLE_PERCENT: String(samplePercent),
        OTEL_TRACES_SAMPLER: 'always_off',
      })
      // The UI port, because the tests talk to the query API there. The OTLP receiver starts in
      // the same process, before the UI is served.
      .withWaitStrategy(Wait.forHttp('/', QUERY_PORT))
      .start()
  );
}

/** The value for a service's `OTEL_EXPORTER_OTLP_ENDPOINT`, to send its spans to this Jaeger. */
export function otlpEndpoint(jaeger: StartedTestContainer): string {
  return `http://${jaeger.getHost()}:${jaeger.getMappedPort(OTLP_HTTP_PORT)}`;
}

/**
 * Every span of the traces that match the query, like a search in the Jaeger UI. Keeps asking for
 * up to 5 s until it finds some, and returns an empty list if it never does.
 */
export async function findSpans(
  jaeger: StartedTestContainer,
  query: FindSpansQuery,
): Promise<JaegerSpan[]> {
  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  for (;;) {
    const spans = await searchOnce(jaeger, query);
    if (spans.length > 0 || Date.now() >= deadline) {
      return spans;
    }
    await new Promise((resolve) => setTimeout(resolve, SEARCH_INTERVAL_MS));
  }
}

/** The value of one string attribute of a span, or `undefined` when the span does not have it. */
export function spanAttribute(
  span: JaegerSpan,
  key: string,
): string | undefined {
  return span.attributes?.find((attribute) => attribute.key === key)?.value
    ?.stringValue;
}

async function searchOnce(
  jaeger: StartedTestContainer,
  { service, attributes }: FindSpansQuery,
): Promise<JaegerSpan[]> {
  const now = Date.now();
  const params = new URLSearchParams({
    'query.service_name': service,
    'query.start_time_min': new Date(now - SEARCH_WINDOW_MS).toISOString(),
    'query.start_time_max': new Date(now + SEARCH_WINDOW_MS).toISOString(),
  });
  if (attributes) {
    // As JSON, which is how the v3 API takes attribute filters.
    params.set('query.attributes', JSON.stringify(attributes));
  }

  const queryApi = `http://${jaeger.getHost()}:${jaeger.getMappedPort(QUERY_PORT)}`;
  const response = await fetch(`${queryApi}/api/v3/traces?${params}`);

  // Jaeger answers 404 when no trace matches, not 200 with an empty list. Early on that only
  // means the spans are not searchable yet, so `findSpans` asks again.
  if (response.status === 404) {
    return [];
  }
  // Any other error is a broken query (a wrong parameter name, for example), which asking again
  // would not fix. Failing with Jaeger's own message says what is wrong.
  if (!response.ok) {
    throw new Error(
      `Jaeger search failed (${response.status}): ${await response.text()}`,
    );
  }

  // `json()` returns `any`; the cast states the shape described above.
  const body = (await response.json()) as TracesResponse;
  return (body.result?.resourceSpans ?? []).flatMap((resourceSpan) =>
    (resourceSpan.scopeSpans ?? []).flatMap(
      (scopeSpan) => scopeSpan.spans ?? [],
    ),
  );
}
