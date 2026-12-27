import { register } from 'import-in-the-middle/register-hooks.mjs';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { RedisInstrumentation } from '@opentelemetry/instrumentation-redis';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace';

// How long one send of spans may take before it is given up. It also bounds the final send in the
// graceful shutdown, which must fit inside `SHUTDOWN_TIMEOUT_MS` (10 s, `libs/http`). The SDK's
// own defaults would not: with Jaeger not running, the exporter retries for 8 s; with a network
// that does not answer, the batch processor waits 30 s, the shutdown deadline kills the process,
// and the last spans are lost anyway. 2 s is plenty for a receiver on the same network (Jaeger
// in compose, a Collector next to the service in prod), where a send takes milliseconds.
// A constant, not an env var, on purpose: the right value is the same everywhere, and it must
// stay below the shutdown deadline, which is a constant too. If prod ever sent spans straight to
// a far-away backend, OTel's standard `OTEL_BSP_EXPORT_TIMEOUT` would be the variable to add, in
// `libs/config`, capped below the deadline.
const EXPORT_TIMEOUT_MS = 2_000;

export interface TracingOptions {
  /** Shown in Jaeger's service list and on every span (`service.name`), e.g. `gateway`. */
  serviceName: string;
  /** Base URL of the OTLP-over-HTTP receiver, e.g. `http://localhost:4318`. */
  endpoint: string;
}

/**
 * The URL without its trailing slashes: `http://localhost:4318//` -> `http://localhost:4318`.
 *
 * A loop, not `url.replace(/\/+$/, '')`. That regex looks harmless but takes quadratic time: on
 * `http://x////...////a` it tries each `/` as a start, walks over all the slashes after it, then
 * fails at the `a`. Twice the slashes, four times the work: 40,000 slashes took over half a
 * second, during which Node's single thread serves nothing else. On text an attacker controls,
 * that is a denial of service (ReDoS, regular-expression denial of service). Here the URL comes
 * from our own config, but a loop is just as short, cannot be slow, and gives CodeQL (which
 * flagged the regex) nothing to warn about.
 */
function withoutTrailingSlashes(url: string): string {
  // Walks back from the end over the slashes, then cuts once. Each character is looked at once at
  // most, so the time grows only in step with the length.
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') {
    end--;
  }
  return url.slice(0, end);
}

/**
 * Starts OpenTelemetry tracing for one service (docs/learning/opentelemetry.md). Call it from the
 * file that Node loads with `--import`, before the app's own code: the patching only works for
 * modules loaded after this runs. Returns the SDK, so the service can flush the last spans on
 * shutdown (`sdk.shutdown()`).
 */
export function startTracing({
  serviceName,
  endpoint,
}: TracingOptions): NodeSDK {
  // The ESM loader hook. Our code is ESM (`import`), and an `import` of a package does not pass
  // through `require()`, where OTel patches CommonJS packages. Without the hook Express is never
  // patched: no Express spans, and the request span is a bare `GET` instead of
  // `GET /api/v1/posts/:id`. This version uses `module.registerHooks` (in-thread, needs Node
  // >= 24.11.1, and throws at startup on an older one). OTel's own `hook.mjs` uses
  // `module.register`, which Node has deprecated.
  register();

  const sdk = new NodeSDK({
    serviceName,
    // The batch span processor collects finished spans in memory and sends them in groups, every
    // 5 s or when 512 are waiting, so a request never waits for Jaeger. We create it ourselves
    // instead of passing `traceExporter`, because only then can its timeout be set (see
    // `EXPORT_TIMEOUT_MS`). In `@opentelemetry/sdk-trace` 3.x it takes ONE options object,
    // `{ exporter, ... }`. Most examples online show the 2.x form `(exporter, options)`, which
    // fails the typecheck and, at runtime, crashes on the first send.
    spanProcessors: [
      new BatchSpanProcessor({
        // The URL is given here, not read from `OTEL_EXPORTER_OTLP_ENDPOINT` by the SDK itself,
        // so `libs/config` stays the only place that reads the environment. With a `url` in code,
        // the exporter sends to exactly that URL, so we add the `/v1/traces` path that it adds
        // only when it reads the variable itself. Trailing slashes are trimmed first, so
        // `http://localhost:4318/` does not become `...4318//v1/traces`. Any path in the endpoint
        // is kept (`https://collector/otlp` -> `https://collector/otlp/v1/traces`), as the OTel
        // spec says. `-proto`: the exporter sends the spans as protobuf (a compact binary format,
        // field numbers instead of field names) over HTTP, the OTel default. The `-http` exporter
        // would send the same spans as JSON text, bigger but readable with curl.
        exporter: new OTLPTraceExporter({
          url: `${withoutTrailingSlashes(endpoint)}/v1/traces`,
          // The exporter's own limit for one send, its retries included (default 10 s). With it,
          // the exporter itself gives up: a refused connection ends in under 1 s, and no retries
          // go on after the processor below has stopped waiting.
          timeoutMillis: EXPORT_TIMEOUT_MS,
        }),
        // The processor's limit for the whole export (default 30 s). This is the one that bounds
        // the shutdown: it holds even when the connection hangs and the exporter never answers.
        exportTimeoutMillis: EXPORT_TIMEOUT_MS,
      }),
    ],
    // Traces only, for now. Without these two empty lists the SDK also starts OTLP exporters for
    // metrics and logs, which read `OTEL_EXPORTER_OTLP_ENDPOINT` from the environment by
    // themselves and post to `/v1/metrics` and `/v1/logs`. Jaeger stores traces only: it answers
    // those with 404, and the SDK drops the failures without a word. Logs go through pino.
    // Metrics (request rate, error rate, latency percentiles) come in M14 with a store of their
    // own (Prometheus and Grafana, docs/plan.md), and get configured here on purpose then.
    metricReaders: [],
    logRecordProcessors: [],
    // Only the libraries we use, instead of the "auto-instrumentations" bundle, which patches
    // dozens of libraries (fs, dns, net, ...) and fills traces with noise.
    instrumentations: [
      // One span per incoming request (server) and per outgoing HTTP call (client), and it reads
      // and writes the `traceparent` header that connects services into one trace.
      new HttpInstrumentation({
        // No traces for the health probes. Docker checks `/health/ready` every few seconds and
        // Kubernetes does too, so each probe would be a trace of its own, burying the real ones.
        ignoreIncomingRequestHook: (request) =>
          request.url?.startsWith('/health/') ?? false,
      }),
      // A span per middleware and route handler, and it names the request span after the route
      // (`GET /api/v1/posts/:id`, not the URL with the real id), which keeps cardinality low.
      new ExpressInstrumentation(),
      new RedisInstrumentation({
        // A Redis command becomes a span only inside a request. Startup commands (the rate
        // limiter's `SCRIPT LOAD`) would otherwise each be a one-span trace of their own.
        requireParentSpan: true,
        // Record the command name only (`GET`), never its arguments. By default the span gets
        // `db.query.text = "GET session:<id>"`: from M5 the key holds the session id, which works
        // like a password, and traces are not treated as secret (anyone with Jaeger access reads
        // them). Values are masked by default, but keys are not.
        dbStatementSerializer: (commandName) => commandName,
      }),
    ],
  });
  sdk.start();
  return sdk;
}
