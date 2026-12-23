import { register } from 'import-in-the-middle/register-hooks.mjs';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { RedisInstrumentation } from '@opentelemetry/instrumentation-redis';

export interface TracingOptions {
  /** Shown in Jaeger's service list and on every span (`service.name`), e.g. `gateway`. */
  serviceName: string;
  /** Base URL of the OTLP-over-HTTP receiver, e.g. `http://localhost:4318`. */
  endpoint: string;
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
    // The URL is given here, not read from `OTEL_EXPORTER_OTLP_ENDPOINT` by the SDK itself, so
    // `libs/config` stays the only place that reads the environment. With a `url` in code, the
    // exporter sends to exactly that URL, so we add the `/v1/traces` path that it adds only when
    // it reads the variable itself. Trailing slashes are trimmed first, so
    // `http://localhost:4318/` does not become `...4318//v1/traces`. Any path in the endpoint is
    // kept (`https://collector/otlp` -> `https://collector/otlp/v1/traces`), as the OTel spec
    // says. `-proto`: the exporter sends the spans as protobuf (a compact binary format, field
    // numbers instead of field names) over HTTP, the OTel default. The `-http` exporter would
    // send the same spans as JSON text, bigger but readable with curl.
    traceExporter: new OTLPTraceExporter({
      url: `${endpoint.replace(/\/+$/, '')}/v1/traces`,
    }),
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
