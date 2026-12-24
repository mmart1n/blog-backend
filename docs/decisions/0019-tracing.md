# 0019: Tracing with OpenTelemetry, Jaeger locally

Status: accepted

## Context
Logs show what one service did, but not where one request spent its time across several services. From M6 a request goes from the gateway to `users` and `blog` over gRPC, and from M10 work continues in the `worker` after an SQS message. Tracing records each step of a request as a span with a start and an end, and links the spans of all services into one trace. The plan (`docs/plan.md`) names OpenTelemetry for this, with Jaeger to look at the traces locally. This ADR sets how the services start tracing, what they record, and how a trace is found from a log line or from the `X-Request-Id` a user quotes. M4 traces the gateway only; each later service gets the same setup when it is created.

## Decision
- **OpenTelemetry's Node SDK (`@opentelemetry/sdk-node`), spans sent as OTLP over HTTP in protobuf.** OTLP is the vendor-neutral protocol every tracing backend accepts (Jaeger, Grafana Tempo, AWS X-Ray through a Collector, Datadog, ...). Switching backends changes one URL, not the code.
- **Jaeger v2 locally, in compose,** with spans kept in memory. It receives OTLP itself, on port 4318, and shows the UI at http://localhost:16686. Only those two ports are open, bound to `127.0.0.1`. In production a service would send to an OpenTelemetry Collector next to it, which forwards to the chosen backend; only `OTEL_EXPORTER_OTLP_ENDPOINT` differs (the parity rule). Where that runs is decided with hosting (M14) and deployment (M16).
- **Tracing is optional.** It is on only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, read through `libs/config` like every other variable. Without it no SDK starts at all, so a developer without Jaeger, or a test, runs the plain service.
- **Started with `--import`, before the app.** `apps/<name>/src/instrumentation.ts` calls `startTracing` from `@blog/observability/tracing`, and Node loads that file with `--import` in all three ways a service starts: `nx serve`, the Dockerfile's `CMD` and `.vscode/launch.json`. The SDK can only patch modules loaded after it, and ESM `import`s at the top of `main.ts` are all loaded before any line of `main.ts` runs, so starting it from `main.ts` would be too late.
- **An ESM loader hook from `import-in-the-middle/register-hooks.mjs`.** Our code is ESM, and OTel patches packages when they are loaded, which for ESM needs a hook. This one uses `module.registerHooks` (Node 24.11.1 or newer); OTel's own `hook.mjs` uses `module.register`, which Node has deprecated.
- **Three instrumentations, chosen one by one:** HTTP (a span per request, and the `traceparent` header between services), Express (spans per middleware, and the route name on the request span) and Redis. Not the `auto-instrumentations-node` bundle, which patches dozens of libraries we don't use and fills traces with noise. Each later milestone adds the one for what it introduces (gRPC in M6, Prisma in M6, the AWS SDK in M8 and M10).
- **Traces only.** The SDK's default metrics and logs exporters are switched off (`metricReaders: []`, `logRecordProcessors: []`). Logs stay with pino. Metrics come in M14, with a store of their own.
- **Nothing secret in spans.** Redis spans record the command name only (`EVALSHA`, never its keys: a rate-limit key holds an IP address, and from M5 a key holds the session id). Redis commands outside a request (startup) and the health probes are not traced at all, so they never bury real requests.
- **A batch span processor with a 2 s export timeout.** Finished spans wait in memory and go out in groups, so a request never waits for Jaeger. The timeout is a constant, not an env var: it must stay below the 10 s shutdown deadline everywhere (ADR 0016). The SDK's defaults (up to 30 s) would let the deadline kill the process before the last spans are sent.
- **The last spans are flushed on shutdown.** `sdk.shutdown()` is the last resource in `createShutdown`, after the HTTP server and Redis, so the spans of the final requests (which used Redis) are still sent.
- **Logs and traces point at each other.**
  - Every log line written inside a span carries `traceId` and `spanId` (the logger's `mixin`), so a log line leads to its trace.
  - The correlation middleware puts the correlation id on the request's top span as `blog.correlation_id`, so the `X-Request-Id` a user quotes finds the trace in Jaeger's search.
  - The correlation id stays our own id, separate from the trace id: it works with tracing off, and it is what the client sees in `X-Request-Id` and in the `instance` field of an error (ADR 0012).
- **Every trace is kept for now.** Sampling (keeping only the slow and failing ones) follows in its own PR, as tail sampling in Jaeger. Replaced by ADR 0020.
- **Pinned versions.** `@opentelemetry/sdk-node` pins `@opentelemetry/core` and `@opentelemetry/sdk-trace` to exact versions and accepts only one minor of `@opentelemetry/api`. Ours match it exactly (`api` `~1.10.0`), and all `@opentelemetry/*` packages are updated together.

## Consequences
- A new service gets tracing with one `instrumentation.ts` and `--import` in its three start commands. Forgetting `--import` gives no error, only no traces, so the gateway's integration test starts the real process that way and fails if no trace arrives.
- Spans of the last few seconds are lost when a process is killed without `SIGTERM` (`SIGKILL`, an out-of-memory kill). The logs still have those requests.
- Jaeger keeps traces in memory: a restart of the container empties it. That is fine locally; production storage comes with the backend.
- The integration tests pull the Jaeger image (169 MB) in CI, and the coverage gate excludes `instrumentation.ts`, like `main.ts`.
- No cost now: Jaeger runs in Docker. A tracing backend in AWS (a Collector plus X-Ray, or a hosted one) is priced when deployment is planned.

## Alternatives considered
- **Sentry's own tracing:** Sentry comes in the next PR for errors, but its tracing ties the code to one vendor, and the free plan's span quota would run out under load tests. OTel keeps the backend replaceable.
- **The AWS X-Ray SDK:** AWS-only, and AWS itself recommends OpenTelemetry (its ADOT distribution) for new code. X-Ray can still be the backend, behind a Collector.
- **Grafana Tempo or Zipkin locally:** Tempo has no UI of its own and needs Grafana as a second container. Zipkin is older and receives OTLP only through extra setup. Jaeger v2 is built on the OpenTelemetry Collector and has search and the waterfall view in one container.
- **An OpenTelemetry Collector in compose, in front of Jaeger:** one more container for nothing yet, since Jaeger receives OTLP directly. Tail sampling can be configured in Jaeger itself.
- **Letting the SDK read the `OTEL_*` variables itself:** it would, but then `libs/config` would no longer be the only place that reads the environment, and a wrong value would not fail at startup with our config error. We pass the URL in code and turn off what we don't use.
- **Starting the SDK at the top of `main.ts`:** too late, as explained above.
- **`--require` instead of `--import`:** the CommonJS way to preload a file. `--import` is its ESM counterpart, and what OpenTelemetry documents for ESM apps like ours.
