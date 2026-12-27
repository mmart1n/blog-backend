# 0021: Error reporting with Sentry

Status: accepted

## Context
The logs (ADR 0016) record every error, and the traces (ADR 0019) show where a request spent its time. Neither tells anyone that something broke: an unexpected error is one line among thousands, found only by someone who already knows to search for it. Error reporting fills that gap. It collects unexpected errors in one place, groups repeats of the same bug into one issue with a count, shows the stack trace, and can alert. It is the "something is wrong, here is where" tool, next to the logs ("what happened") and the traces ("how long, and in which step").

## Decision
- **Sentry, the hosted service, on the free Developer plan** (one user, 5,000 errors a month, 30 days of history), in Sentry's EU region (`ingest.de.sentry.io`). The SDK is `@sentry/node`.
- **Errors only.** Sentry also sells tracing, profiling, session replay and logs. Tracing stays in Jaeger and the logs stay in pino; with both in Sentry too, every request would be recorded twice and the quota would go to the wrong data. Sentry does keep the trace id of each error (`openTelemetryIntegration`, which reads the active OpenTelemetry span without letting Sentry set up OpenTelemetry itself), so an error links to its trace in Jaeger.
- **On only with `SENTRY_DSN`.** Without it (tests, CI, a fresh clone) Sentry is never started and nothing leaves the machine. `SENTRY_ENVIRONMENT` (`local`, `dev`, `prod`, default `local`) tells the environments apart in one Sentry project. Compose passes `SENTRY_DSN` through from `.env` only if it is set there.
- **What is reported, from two places only:**
  - every 5xx answer, from the error handler (`libs/http`), which already sees every error. It gets a `reportError` callback, so `libs/http` does not depend on Sentry. 4xx answers are the client's mistakes and are never reported (and a client error must never be a 500, see ADR 0013).
  - every crash (`uncaughtException`, `unhandledRejection`), from the crash handlers (`libs/observability`, ADR 0016).
- **Each report carries the tags `service` and, for a request, `correlationId`,** the id the client gets in `X-Request-Id`. A user who quotes that id leads straight to the error.
- **Minimal data, chosen one by one.** `defaultIntegrations: false`, and only `linkedErrors`, `dedupe`, `functionToString`, `nodeContext`, `systemError` and `openTelemetryIntegration`. The defaults would add about 30 more, among them: request bodies and headers (`Http`), the source code around every frame (`ContextLines`), the values of local variables (`LocalVariables`), and their own process listeners for crashes (`OnUncaughtException`). `dataCollection` is switched off entirely, and `beforeSend` runs every event through the same secret scrubbing as the logs.
- **A crash waits for its report, at most 2 s.** `report` only queues the error, so the crash handler calls `close(2000)` and exits after it, whatever the outcome: a crashed process must never hang.
- **A stop waits for queued reports, at most 2 s.** Error reporting is one of the resources `createShutdown` closes (ADR 0016). If not everything went out in time, the stop logs `failed to close resource` and exits with 1, the same as tracing.
- **Stack traces point at the TypeScript.** `tsc` writes source maps (`sourceMap` in `tsconfig.base.json`), and the image starts Node with `--enable-source-maps`, so `error.stack` names `src/app.ts:209`, not `dist/app.js`. Sentry reads that stack, so no upload of the maps is needed. The maps hold no source code.
- **Its own entry point, `@blog/observability/error-reporting`.** Sentry is a large package, and `libs/redis` imports the main index of `libs/observability`; only `main.ts` loads Sentry.

## Consequences
- 5,000 errors a month is the budget. Sentry groups repeats into one issue, but each one counts. A client cannot spend it (client errors are 4xx, ADR 0013), but an outage can: once M5 adds fail-closed rate limits, every request during a Redis outage is a reported 503. Sentry's spike protection and a sample rate are the tools if that ever matters (M14).
- An error is visible in Sentry only for 30 days, and only to the owner. The logs keep the full record.
- Sentry shows the file and line of each frame, but not the code around it (no `ContextLines`, no source in the maps): open the file to see it.
- The gateway now sends data to one outside host. It is not on the SSRF allowlist: the SDK sends its requests itself, to the address in the DSN, which comes from our config (ADR 0023).
- The DSN can only send events, not read them, but it is still kept out of the repo: anyone with it could fill the project with fake errors.
- About 37 MB more in the gateway image, from the SDK's dependencies. No install scripts.
- Production builds should upload their source maps to Sentry with a release name (M16), so the stack also links to the commit.

## Alternatives considered
- **Self-hosted Sentry:** the same product without the quota, but about 20 containers (Kafka, ClickHouse, ...) and several GB of memory. Too heavy for a demo on one Mac.
- **GlitchTip,** a small self-hosted service that speaks Sentry's protocol: a real option, but one more service to run and back up, for a demo that only needs a few errors a month.
- **Alerts from the logs** (a query on `level >= 50` in the log store): no extra tool, but no grouping, no counts, no "new since the last release", and we have no log store yet.
- **The SDK with its defaults:** a few lines less, but it sends request bodies, headers, source code and local variable values, and adds its own crash listeners next to ours.
- **Sentry for tracing too:** one tool instead of two, but Jaeger is the tracing tool here (ADR 0019), and the free plan's span quota is small.
- **Sentry's own crash handling** (`OnUncaughtException`): it would be a second listener next to `registerCrashHandlers`, with its own idea of when to exit. One place that logs, reports and exits is easier to reason about.
