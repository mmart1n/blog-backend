# @blog/observability

Everything a service needs to explain what it is doing in production: logs, request correlation, traces and error reports. Every service sets these up the same way through this library, so a request can be followed across services with one id, and secrets are redacted in one place instead of in each service.

What it provides, as M4 lands it:

- **Logging** (pino): JSON lines in production, readable output in development. Cookies, `Authorization`, passwords, tokens and codes are redacted before a line is written (ADR 0006).
- **Correlation id**: one UUIDv7 per request, kept in `AsyncLocalStorage`, so every log line of that request carries it without passing it around. It is returned to the client as `X-Request-Id`.
- **Request logging** (pino-http): one line per request, at a level chosen by status code. Health probes are not logged.
- **Tracing** (OpenTelemetry, exported to Jaeger locally), with the trace id on every log line.
- **Error reporting** (Sentry), with personal data off and secrets scrubbed before an event leaves the process.

Configuration (log level, exporter endpoints, Sentry DSN) comes from `@blog/config`. This library never reads `process.env`.
