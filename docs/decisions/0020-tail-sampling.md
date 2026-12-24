# 0020: Tail sampling in Jaeger

Status: accepted

## Context
ADR 0019 keeps every trace. Most requests are fast and successful, so in a real system most stored traces are the same normal request over and over: they cost storage (and money, with a hosted backend priced per span) and bury the few traces someone actually opens, the failing and the slow ones. Sampling means keeping only some traces. It can be decided in two places:

- **Head sampling,** in the service, when a request starts. It is cheap (a dropped request records nothing), but at that moment nobody knows yet whether the request will fail or be slow, so it drops errors at the same rate as everything else.
- **Tail sampling,** after the trace has finished, where all its spans come together. It can keep every error and every slow trace, but it has to hold each trace's spans in memory until it decides.

This ADR replaces the "every trace is kept for now" point of ADR 0019.

## Decision
- **Tail sampling in Jaeger itself.** Jaeger v2 is built on the OpenTelemetry Collector and includes its `tail_sampling` processor, so this is a config file (`docker/jaeger/config.yaml`), mounted read-only and passed with `--config`. The services' SDKs keep sending 100% of their spans: if the gateway dropped a trace at the start, Jaeger could never keep it as an error.
- **A trace is kept if any of three rules says so:**
  - `errors`: a span with an HTTP status from 500 to 599.
  - `slow`: the trace took longer than 500 ms.
  - `share-of-the-rest`: a share of all other traces, chosen by hashing the trace id, so every span of a trace gets the same answer.
- **"Error" means a 5xx status, not the span status `ERROR`.** The Express instrumentation marks a middleware span `ERROR` whenever it calls `next(err)`, which every `AppError` response does (404, 400, 401, ...), and a Redis span is `ERROR` on a harmless `NOSCRIPT` retry. With the span status, every 4xx would be kept, and a bot scanning random URLs would fill the store. 4xx are the caller's mistakes and are sampled like normal requests.
- **The share is `TRACE_SAMPLE_PERCENT`:** 100 in `npm run dev` (compose's default, so every request can be looked at while debugging) and 10 in `npm run stack`, which exports it like `GATEWAY_UPSTREAM` (prod-like). Compose recreates Jaeger when the value changes.
- **A decision 1 s after the root span arrives, at the latest 5 s after the first span** (`decision_wait_after_root_received`, `decision_wait`). The root span ends last, so by then a trace is almost always complete, and it shows up in the UI about 1 s later than before.
- **Jaeger does not trace itself** (`OTEL_TRACES_SAMPLER=always_off` on the container). Its own spans would go to `localhost:4317` inside its container, where nothing listens, and fill its log with errors.
- **The rules are tested against a real Jaeger** started with the same file (`libs/observability`, `tail-sampling.integration.spec.ts`): errors and slow traces are kept at 0%, a normal trace is dropped at 0% and kept at 100%. `jaeger validate` does not catch a misspelled policy block (the policy then silently acts like 0%); the 100% test does.

## Consequences
- In `npm run stack`, about 9 in 10 normal requests have no trace. Their log lines still carry a `traceId`, which then leads nowhere in Jaeger. The logs remain the full record; traces are the sample.
- Switching between `npm run stack` and `npm run dev` recreates Jaeger, which empties its in-memory traces.
- Jaeger holds every trace in memory for up to 5 s before deciding, which is a little more memory under load, and nothing locally.
- All spans of a trace must reach the same Jaeger, or no instance sees the whole trace. With several instances (M15, Kubernetes), a first layer of Collectors needs the load-balancing exporter, which routes by trace id. With one instance now, nothing is needed.
- Jaeger reads its config only at startup: after editing the file, `docker compose restart jaeger`. A Jaeger upgrade can rename settings, so it also needs the integration tests (see `.github/dependabot.yml`).
- No cost: no new container, no new package for the services (`@opentelemetry/resources` is a dev dependency for the test, and was already installed through `sdk-node`).

## Alternatives considered
- **Head sampling in the SDK (`TraceIdRatioBasedSampler`):** simpler and cheaper, but it drops errors at the same rate as normal requests, and the errors are what traces are for.
- **An OpenTelemetry Collector container in front of Jaeger:** the usual production setup, and the same `tail_sampling` processor. Locally it is one more container that does what Jaeger already does. In production, sampling belongs in the Collector the services send to (ADR 0019); this file's policies move there as they are.
- **The span status `ERROR` as the error rule:** keeps every 4xx, as explained above.
- **Sampling only in prod, 100% everywhere locally:** the stack mode exists to run what production runs, and the integration tests need the real rules anyway.
