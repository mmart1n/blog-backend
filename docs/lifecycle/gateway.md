# Gateway lifecycle

What the gateway does from start to exit, in the order it happens. It describes the current code
only, not how it got there. Where a step's code lives is in brackets; the reasons are kept short,
and the comments in that code explain the rest.

Entry point: [`apps/gateway/src/main.ts`](../../apps/gateway/src/main.ts), preceded by
[`apps/gateway/src/instrumentation.ts`](../../apps/gateway/src/instrumentation.ts), which Node
loads first. Steps 0 to 11 run once, at startup. Step 9 also describes what each request goes
through, in order. Step 6.2 runs when the gateway is told to stop.

## 0. Start tracing (`apps/gateway/src/instrumentation.ts`, `libs/observability`, `tracing/start-tracing.ts`)

| #   | What                                                                                                    | Why                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 0.1 | Node loads `instrumentation.ts` with `--import`, before `main.ts`: in `nx serve`, the Dockerfile's `CMD` and `.vscode/launch.json` | The SDK can only patch modules loaded after it starts, and every `import` of `main.ts` loads before its first line runs |
| 0.2 | It reads the config (1). Without `OTEL_EXPORTER_OTLP_ENDPOINT`, nothing else in this step happens       | Tracing is optional: no SDK, nothing patched, OTel calls elsewhere do nothing                   |
| 0.3 | Registers the ESM loader hook (`import-in-the-middle`)                                                  | Without it, `import express` is never patched: no Express spans, and no route name on the request span |
| 0.4 | Starts the SDK with three instrumentations: HTTP (skips `/health/*`), Express, Redis (command names only, and only inside a request) | Probes would bury the real traces; Redis keys hold IP addresses, user ids and the hashes of session ids |
| 0.5 | Finished spans wait in memory and go to `<endpoint>/v1/traces` (OTLP, protobuf) every 5 s; one send may take 2 s at most | A request never waits for Jaeger; the 2 s keeps the final send inside the shutdown deadline (6.2.3) |
| 0.6 | Exports the SDK as `tracing`; `main.ts` imports it and closes it last in the shutdown (6.2.7)           | The spans of the last requests are sent before the process exits                                |

## 1. Read the config (`libs/config`, `apps/gateway/src/config.ts`)

| #   | What                                                                                                    | Why                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 1.1 | Only `libs/config` reads `process.env` (ESLint rule)                                                    | One place where every value is validated; nothing reads an unchecked variable                   |
| 1.2 | zod schemas: shared pieces (`baseEnvSchema`, `httpServerEnvSchema`, `redisEnvSchema`, `awsEnvSchema`, `originSchema`, `originListSchema`) combined per service; the two Cognito values and `SESSION_ENCRYPTION_KEY` are the gateway's own | Four services share the rules, and each lists only what it uses                                  |
| 1.3 | Strings are converted (`PORT` to a number, `CORS_ALLOWED_ORIGINS` to an array)                          | The rest of the code gets typed values                                                           |
| 1.4 | Defaults only where a wrong value is harmless; `PUBLIC_ORIGIN`, `REDIS_URL`, `AWS_REGION`, `COGNITO_CLIENT_ID`, `COGNITO_CLIENT_SECRET` and `SESSION_ENCRYPTION_KEY` are required | A wrong default origin would refuse every write without any error message; a guessed Redis address would only fail at the first command, and a missing Cognito value when the first person registers |
| 1.4.1 | `AWS_ENDPOINT_URL` is optional: Floci's address locally, not set on AWS                              | Without it, the AWS SDK finds the real address by the region                                     |
| 1.5 | `REDIS_URL` must be `redis://` or `rediss://` (TLS) with a host                                         | It holds the password, so its error message names the rule, never the value                      |
| 1.5.1 | `SESSION_ENCRYPTION_KEY` must be exactly 32 bytes in base64; the config holds the bytes, not the text | It encrypts the sessions in Redis (4.4.2). A default would be in this public repo, so everyone would know the key |
| 1.6 | Invalid values stop the start with a `ConfigError` that lists every bad variable by name, never its value | Fails at startup instead of on some later request; values can be secrets                       |
| 1.7 | The result is frozen                                                                                    | Nothing can change the config after it was validated                                             |

Gateway variables: `NODE_ENV`, `LOG_LEVEL`, `PORT`, `PUBLIC_ORIGIN`, `CORS_ALLOWED_ORIGINS`,
`TRUST_PROXY_HOPS`, `REDIS_URL`, `RATE_LIMIT_DEFAULT_PER_MINUTE`, `AWS_REGION`, `AWS_ENDPOINT_URL`,
`COGNITO_CLIENT_ID`, `COGNITO_CLIENT_SECRET`, `SESSION_ENCRYPTION_KEY`,
`OTEL_EXPORTER_OTLP_ENDPOINT`, `SENTRY_DSN`, `SENTRY_ENVIRONMENT`.

## 2. Create the logger (`libs/observability`, `logging/logger.ts`)

| #   | What                                                                                     | Why                                                                                         |
| --- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 2.1 | pino, level from `LOG_LEVEL`                                                             | More detail while debugging without a code change                                           |
| 2.2 | Every line has `service` and `hostname`, but not `pid`                                   | `pid` is always 1 in a container; `hostname` tells two replicas apart                       |
| 2.3 | ISO timestamps                                                                           | Readable                                                                                    |
| 2.4 | `correlationId` added to every line (read from AsyncLocalStorage, set in 9.4)            | All the lines of one request can be found with one search, even from deep inside a service |
| 2.4.1 | With tracing on (0), `traceId` and `spanId` added to every line written inside a span; a new object on every line | A log line leads to its trace in Jaeger. pino writes the line's own fields into the returned object, so a shared one would carry them into the next line |
| 2.5 | Secret redaction, layer 1: a scrubber hides secret field names (`password`, `token`, ...) at any depth and in any case | `redact` matches exact paths only, so it would miss nested fields                          |
| 2.6 | Secret redaction, layer 2: pino `redact` paths for the cookie, authorization and CSRF headers, and for child logger fields | The scrubber cannot see these                                                               |
| 2.7 | Where lines go: a test's own stream; `pino-pretty` when `NODE_ENV=development`; JSON on stdout in production | Readable locally; the log system needs JSON; containers log to stdout, never to files      |
| 2.8 | Created once and passed to whatever needs it                                             | Tests can pass a logger that collects the lines                                             |

## 3. Start error reporting and register the crash handlers (`libs/observability`, `error-reporting/start-error-reporting.ts`, `crash/crash-handlers.ts`)

Done right after the logger, so errors in the rest of startup are caught and reported too.

| #   | What                                                                       | Why                                                                                              |
| --- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 3.1 | Only with `SENTRY_DSN`: `startErrorReporting` starts Sentry, errors only, tagged `service: gateway`, environment from `SENTRY_ENVIRONMENT` ([ADR 0021](../decisions/0021-error-reporting.md)). Without it, nothing is started | Nothing leaves the machine in tests, CI or a fresh clone |
| 3.1.1 | Only the integrations we chose (`defaultIntegrations: false`), no request data (`dataCollection` off), every event scrubbed of secrets (`beforeSend`) | The defaults would send request bodies, headers, source code and local variables |
| 3.1.2 | Each event carries the trace id of the active span (`openTelemetryIntegration`) | An error in Sentry leads to its trace in Jaeger |
| 3.2 | `uncaughtException`: an error was thrown and nothing caught it            |                                                                                                  |
| 3.3 | `unhandledRejection`: a promise failed and nobody used `await` or `.catch()` on it |                                                                                                  |
| 3.4 | Both write one `fatal` JSON line (`crashed, exiting`)                      | Node's own output is plain text, so the log system could not search it or alert on it            |
| 3.5 | With Sentry on (3.1): the crash is reported, and the process waits for the send, at most 2 s, whether it works, times out or fails | `report` only queues; exiting at once would lose the report of the crash |
| 3.6 | Then exit 1, without a graceful shutdown                                   | After an unexpected error the process may be broken; Docker or Kubernetes start a fresh one. Once a handler is registered, Node no longer exits by itself |

## 4. Create the Redis client, the Cognito client, the session store and the HTTP server (`libs/redis`, `apps/gateway/src/auth/cognito.ts`, `apps/gateway/src/session/session-store.ts`, `node:http`)

| #   | What                                                         | Why                                                                                     |
| --- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| 4.1 | One Redis client (`createRedisClient`, named `gateway`), not connected yet; it connects in 8.1 | The shutdown (6) must know it first. One client for all requests: Redis runs commands one after another, so no pool |
| 4.2 | Commands fail at once while Redis is unreachable (`ClientOfflineError`), never wait | Otherwise every request that uses Redis would hang for the whole outage ([ADR 0017](../decisions/0017-redis-client.md))     |
| 4.3 | Connection errors are logged, never thrown: the first of an outage at `error`, the retries at `debug`; `Connected to Redis` at `info` when it is back | An unhandled `'error'` event would crash the service; one line per retry (every 2 s) would flood the logs and Sentry |
| 4.4 | Reconnects by itself, forever, waiting up to 2 s plus some random jitter between attempts | A Redis restart needs no gateway restart; the jitter keeps replicas from all reconnecting at the same moment |
| 4.4.1 | The connection to Cognito (`createCognitoClient`), and our calls on top of it (`createCognito`): 5 s time limit, one circuit breaker for all calls, no retries ([ADR 0026](../decisions/0026-registration.md)). Nothing connects yet: the first call does | All requests share one breaker, so it notices an outage. The gateway starts even while Cognito is down; only the auth routes then answer 503. Unlike Redis (4.4), nothing reconnects in the background: every request simply tries again, so the routes work as soon as Cognito is back, or up to 30 s later if the breaker is open |
| 4.4.2 | The session store (`createSessionStore`), with the Redis client from 4.1 and the key from 1.5.1 ([ADR 0027](../decisions/0027-session-store.md)). It has no connection of its own, so the shutdown (6) has nothing extra to close | All instances use the same key, or one could not read the sessions of another |
| 4.5 | A plain Node server, created after the clients; `listen` comes last (11) | The shutdown needs the server, the app needs the shutdown's readiness check, and the first request finds everything ready |

## 5. Set the server timeouts (`libs/http`, `server/server-timeouts.ts`)

| #   | What                     | Value | Why                                                                                                    |
| --- | ------------------------ | ----- | ------------------------------------------------------------------------------------------------------ |
| 5.1 | `keepAliveTimeout`       | 65s   | How long an idle connection stays open between requests. Must be longer than nginx's 60s, or a request nginx sends just as Node closes the connection gets a random 502 |
| 5.2 | `headersTimeout`         | 10s   | How long a client may take to send its headers. Stops Slowloris                                        |
| 5.3 | `requestTimeout`         | 30s   | How long a client may take to send the whole request, headers and body. Stops the same attack with a slow body; must be longer than 5.2 |

These are constants, not env vars: the same in every environment.

## 6. Prepare the shutdown (`libs/http`, `server/graceful-shutdown.ts`)

`createShutdown({ server, logger, resources, exitFn })` returns two functions. Nothing stops until
`stop` is called (step 7).

### 6.1 `checkReady`

A readiness check that fails once the gateway is stopping, so `/health/ready` answers 503 and a load
balancer stops sending new requests.

### 6.2 `stop(signal)`, the graceful shutdown

| #     | What                                                                                                 | Why                                                                                                  |
| ----- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 6.2.1 | Only the first call counts; the flag is set before the first `await`                                 | Pressing Ctrl+C twice, or getting `SIGTERM` during a stop, is harmless                               |
| 6.2.2 | Logs `shutting down` with the signal                                                                 |                                                                                                      |
| 6.2.3 | Starts a 10s deadline; when it runs out, it logs the error and exits 1                                | Stays below Docker's 15s grace period, so a stuck shutdown is logged before Docker kills the process |
| 6.2.4 | Waits for the drain delay (0 by default)                                                             | Behind a load balancer, it keeps serving until the balancer has noticed the 503. Our nginx checks no readiness, so 0 |
| 6.2.5 | Closes the server: accepts no new connections and waits for the requests in progress to finish; skipped if it never listened (stopped during 8.1) | A user who saves something during a deploy gets an answer, not an error. A server that never listened has nothing to close, and the stop still exits 0 |
| 6.2.6 | Closes idle connections every 100ms while the server is closing                                     | A connection that becomes idle after `close()` would otherwise stay open for 65s (5.1) and hit the deadline |
| 6.2.7 | Then closes the `resources` one by one, in order: Redis, with `close()`; then Cognito, first our calls (`shutdown()`, stops the breaker's timer), then the connection (`destroy()`; no request is using it any more); then, with Sentry on, error reporting, with `close(2 s)`, where "not everything sent in time" counts as a failure; then, with tracing on, the SDK, with `shutdown()` | They are still needed by the requests that are finishing. `close()` lets commands already sent get their answers; `destroy()` would drop them. The SDK goes last, because it sends the spans of everything before it, the Redis commands included |
| 6.2.8 | One failure is logged, and the remaining resources are still closed                                  | One broken resource does not leave the others open                                                    |
| 6.2.9 | Exits 0, or 1 if anything failed to close; only one exit happens                                    | The deadline and the normal path cannot both exit                                                     |

## 7. Handle stop signals

| #   | What                     | Why                                                                                  |
| --- | ------------------------ | ------------------------------------------------------------------------------------ |
| 7.1 | `SIGTERM` calls `stop` (6.2) | What Docker and Kubernetes send. Without a handler, the process in a container ignores it, and Docker kills it after the grace period |
| 7.2 | `SIGINT` calls `stop` (6.2)  | Ctrl+C in a terminal                                                                 |
| 7.3 | Registered before the wait for Redis (8) and before `listen` (11) | A stop during startup is handled too, including during the up to 3s wait |

## 8. Wait briefly for Redis

| #   | What                                                                | Why                                                                     |
| --- | ------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 8.1 | `connectWithin(redis, 3s)`: waits until Redis is connected or 3s have passed | The first requests find Redis ready. After the signal handlers (7), so a stop during the wait is a normal stop |
| 8.2 | Not connected in time: logs `Redis not reachable, starting without it` (`warn`) and goes on; the client keeps connecting in the background | Exiting instead would put the gateway in a restart loop while Redis is down, and nothing would be served |
| 8.3 | The app (9) is created only after this wait                          | Creating a rate limiter makes its store load its Lua script into Redis at once (9.8.4). Before `connect()`, the Redis client refuses every command, so each limiter would log an `error` on every start, even with Redis up |

## 9. Create the Express app (`apps/gateway/src/app.ts`)

Middleware runs in the order it is registered. This is also the path every request takes.

| #    | What                                                                                                                  | Why                                                                                                     |
| ---- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 9.1  | `express()`                                                                                                           |                                                                                                         |
| 9.2  | `trust proxy` = `TRUST_PROXY_HOPS` (1 behind nginx, 0 by default), never `true`                                       | `req.ip` is then the real client. With `true`, a client could choose its own IP in `X-Forwarded-For` and dodge rate limits |
| 9.3  | `helmet` with its defaults, but HSTS turned off (each header in [9.3 in detail](#93-in-detail-helmet-headers))       | The browser remembers HSTS per host name, whatever the port, so one visit to `https://localhost` would break plain-HTTP `localhost` projects for a year. In production the edge proxy sets HSTS |
| 9.4  | Correlation middleware: a new UUIDv7 for every request, sent back as `X-Request-Id`; with tracing on, also set on the request's top span as `blog.correlation_id`; the rest of the request runs in its AsyncLocalStorage context | One id per request on every log line (2.4). The `X-Request-Id` a user quotes finds the trace in Jaeger (Tags `blog.correlation_id=<id>`). A client's own `X-Request-Id` is ignored: it could carry line breaks into the logs (log injection) |
| 9.5  | Request logger (pino-http, using the logger from 2): one line per request when the response is sent, `req.id` = correlation id | A record of every request without any route logging it                                                  |
| 9.5.1 | Level from the result: `error` for 5xx or a failure, `warn` for 4xx, `info` otherwise                               | Problems stand out; alerts can trigger on `error`                                                       |
| 9.5.2 | Skips `/health/*` (probes); `/api/v1/health` is still logged                                                        | Probes run every few seconds and would bury the real requests                                           |
| 9.5.3 | Serializers log only method, URL, user agent and status, never headers                                              | An allowlist: a new secret header is never logged by accident                                           |
| 9.6  | CORS: `origin` = `CORS_ALLOWED_ORIGINS` (empty by default), `credentials: true`, `allowedHeaders` `Content-Type`, `Accept-Language`, `X-CSRF-Token`; `exposedHeaders` `X-Request-Id`, `Retry-After`, `RateLimit`, `RateLimit-Policy` (each header in [9.6 in detail](#96-in-detail-cors-headers)) | Decides which other sites may **read** responses; it blocks nothing. Our own FE is same-origin and needs no CORS. Before 9.7 and 9.8, so an allowed site can read the 403 and the 429 too. Answers preflight `OPTIONS` itself, so 9.8 never counts them |
| 9.7  | Origin check (CSRF): every method except the safe ones (GET, HEAD, OPTIONS; why in [9.7 in detail](#97-in-detail-safe-methods)) needs an `Origin` exactly equal to `PUBLIC_ORIGIN` or a CORS origin, otherwise `403 ORIGIN_NOT_ALLOWED`; a missing `Origin` is refused | Stops another site from making the user's browser send writes with our cookies, login CSRF included. Exact match: a "starts with" check would let in `https://localhost.evil.com` |
| 9.7.1 | `loadSession`, only under `/api`: reads the two cookies, finds the session in Redis and writes the result to `req.sessionCheck`. It never refuses a request ([9.10.2 in detail](#9102-in-detail-session-check)) | 9.8 needs the user id. After 9.7, so a forged write never reaches Redis. The price: made-up cookies cost one lookup before 9.8 counts the request |
| 9.8  | Default rate limit, only under `/api`: `RATE_LIMIT_DEFAULT_PER_MINUTE` (300) requests per minute, counted in Redis. With an `active` session (9.7.1) per user, under `rl:default:user:<user id>`; otherwise per IP address (`req.ip` from 9.2), under `rl:default:<ip>`. IPv6 addresses are counted per `/56` block | People who share an address, for example in an office, don't use up each other's limit. One home connection has a whole block of IPv6 addresses, and could take a new one for every request. Every gateway instance shares one count, so abuse is slowed whichever instance it hits. The probes `/health/live` and `/health/ready` are never limited: a 429 there could get a healthy container restarted |
| 9.8.1 | Every `/api` response carries `RateLimit` and `RateLimit-Policy`; over the limit: `429 RATE_LIMITED` problem+json with `Retry-After` | The FE knows how much is left and when to retry |
| 9.8.2 | Redis down: fail open, the request goes through, one `warn` line per request (`limiter: default`) | Reading posts keeps working during a Redis outage ([ADR 0006](../decisions/0006-security-policy.md)). Not `error`: the outage's one `error` line comes from the Redis client (4.3) |
| 9.8.3 | After 9.7, before 9.9                                                                                                 | A forged write is refused without a trip to Redis; a request over the limit is refused before its body is read |
| 9.8.4 | Once, when the limiter is created: its store loads its Lua script into Redis (`SCRIPT LOAD`). If Redis is down then, one `error` line per limiter, and the store loads the script on the first request once Redis is back (it also does after a Redis restart, `NOSCRIPT`) | Calling the script by its hash (`EVALSHA`) saves sending it with every request. The reload means no gateway restart is ever needed for it |
| 9.9  | JSON body parser, 100 KB limit                                                                                        | One huge body cannot fill memory (413). After 9.7, so a forged request is refused before its body is read |
| 9.10 | Health routes: `/health/live`, `/health/ready`, `/api/v1/health` (who calls them and why in [9.10 in detail](#910-in-detail-health-routes)) | Docker and Kubernetes need to know whether to restart the container or stop sending it traffic |
| 9.10.1 | Auth routes under `/api/v1/auth`: `POST /register`, `/confirm`, `/resend-code`, `/login`, `/logout` (what each one does, step by step, in [9.10.1 in detail](#9101-in-detail-auth-routes)) | After 9.7, so another site can't send them, and after 9.9, because the limit per email reads the email from the parsed body. Before 9.10.2, so they work with old cookies: otherwise nobody could log in again after their session has expired |
| 9.10.2 | `enforceSession`, only under `/api/v1`: ends broken sessions, checks the CSRF header on writes, extends good sessions ([9.10.2 in detail](#9102-in-detail-session-check)) | Its place decides what is protected: every route after it is, without a list of routes |
| 9.10.3 | Session routes under `/api/v1/auth`: `GET /user-info`, `POST /heartbeat` ([9.10.3 in detail](#9103-in-detail-session-routes)) | Their own router, because the one in 9.10.1 stands before the check |
| 9.11 | `notFoundHandler`: anything that got this far is `404 ROUTE_NOT_FOUND`                                                |                                                                                                         |
| 9.12 | `errorHandler`, last: every error becomes `application/problem+json` (RFC 9457)                                       | Every error response has the same shape, built in one place                                             |
| 9.12.1 | Our `AppError`s are sent as they are. Body parser errors by `type`: bad JSON 400 `MALFORMED_JSON`, a too-large body 413, an unknown `Content-Encoding` or `charset` 415. A path value the router cannot decode (broken `%` escape) 400 `MALFORMED_URL`. Any other client error from the parser (4xx with `expose: true`: cut-off body, wrong `Content-Length`, corrupt gzip) keeps its 4xx as `BAD_REQUEST`. Anything else is a 500 without details | A client's bad request is never a 500. An unknown error's message can leak SQL, paths or host names |
| 9.12.2 | `type` links to the code in `docs/errors.md`; `instance` is `urn:uuid:<correlationId>`                              | A user who reports an error gives us the id to search the logs for                                      |
| 9.12.3 | `title` in the client's language, chosen by `negotiateLocale` (`libs/http`, [9.12.3 in detail](#9123-in-detail-negotiatelocale)), plus `Vary: Accept-Language` and `Content-Language` | `Vary`: a cache never serves the Bulgarian error to an English user. `Content-Language`: says which language was actually sent, which may be the fallback |
| 9.12.4 | For a 5xx, the original error goes to the request logger (`res.err`) instead of a log line of its own              | "Log once": one line per request, with the real stack                                                   |
| 9.12.4.1 | With Sentry on (3.1), a 5xx is also reported, tagged with the request's `correlationId`; a 4xx never is | Someone learns that something broke, and the id the client got finds the report. A 4xx is the client's mistake, not a bug |
| 9.12.5 | If the response has already started, the error is passed on to Express, which closes the connection. Headers set before the error (such as `Retry-After` from 9.8.1) are kept | A status and body can no longer be sent                                                                 |

### 9.3 in detail: helmet headers

These are the headers helmet 9.0.0 sends on every response, errors included. The defaults can change
when helmet is upgraded, so check a real response after an upgrade (`curl -skI https://localhost/api/v1/health`).
The gateway answers JSON, not HTML pages, so most of these matter only if a browser ever renders one
of our responses. They cost nothing and close that door. More on each header:
[`docs/http-headers.md`](../http-headers.md#security-set-by-helmet).

| Header                              | Value                                             | Why                                                                                                       |
| ----------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `Content-Security-Policy`           | see the next table                                | Tells the browser where a page may load scripts, styles and images from. The strongest second defence against XSS: an injected `<script src="https://evil.com/x.js">` is not run |
| `X-Content-Type-Options`            | `nosniff`                                         | The browser must trust `Content-Type` and not guess it. Without it, a JSON answer containing `<script>` could be guessed to be HTML and run |
| `X-Frame-Options`                   | `SAMEORIGIN`                                      | Only our own site may show us in an iframe. Stops clickjacking: an invisible frame over a fake button on another site. Older version of CSP's `frame-ancestors`, kept for old browsers |
| `Referrer-Policy`                   | `no-referrer`                                     | No `Referer` is sent when a link is followed, so our URLs (which may hold ids) do not leak to other sites |
| `Cross-Origin-Opener-Policy`        | `same-origin`                                     | A window opened by another site cannot reach ours through `window.opener`                                 |
| `Cross-Origin-Resource-Policy`      | `same-origin`                                     | Other sites cannot embed our answers without CORS (for example in an `<img>` or `<script>` tag). Protects against Spectre-style attacks that read data loaded into the attacker's page |
| `Origin-Agent-Cluster`              | `?1`                                              | Asks the browser to isolate our origin in its own process, away from other origins on the same site     |
| `X-DNS-Prefetch-Control`            | `off`                                             | The browser does not look up the hosts of links in advance; those lookups would tell a DNS observer which links a page contains |
| `X-Download-Options`                | `noopen`                                          | Old Internet Explorer: a download is saved, not opened inside our site's context                         |
| `X-Permitted-Cross-Domain-Policies` | `none`                                            | Old Flash and Acrobat: no cross-domain access to our data                                                 |
| `X-XSS-Protection`                  | `0`                                               | Turns **off** an old browser XSS filter. The filter had holes of its own that attackers could use; CSP replaces it |
| `X-Powered-By`                      | removed                                           | `Express` would tell attackers what we run and which known bugs to try                                    |
| `Strict-Transport-Security`         | not sent (turned off)                             | See 9.3 above; the edge sets it in production                                                              |

The `Content-Security-Policy` value, one directive at a time:

| Directive                                    | Meaning                                                                                                   |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `default-src 'self'`                         | Anything not listed below may load only from our own origin                                               |
| `script-src 'self'`                          | Scripts only from our own origin; no inline `<script>` blocks                                             |
| `script-src-attr 'none'`                     | No inline event handlers such as `onclick="..."`, a common XSS trick                                      |
| `style-src 'self' https: 'unsafe-inline'`    | Styles from us or any HTTPS host, inline styles allowed (styles cannot run code, so this is a softer rule) |
| `img-src 'self' data:`                       | Images from us, or embedded as `data:` URLs                                                                |
| `font-src 'self' https: data:`               | Fonts from us, any HTTPS host or `data:` URLs                                                              |
| `object-src 'none'`                          | No plugins (`<object>`, `<embed>`), an old way to run code                                                |
| `base-uri 'self'`                            | An injected `<base href="https://evil.com">` cannot redirect every relative link and script              |
| `form-action 'self'`                         | Forms may submit only to our own origin, so an injected form cannot send typed passwords elsewhere      |
| `frame-ancestors 'self'`                     | The modern version of `X-Frame-Options: SAMEORIGIN`                                                       |
| `upgrade-insecure-requests`                  | The browser loads `http://` resources of the page over `https://` instead                                 |

### 9.6 in detail: CORS headers

What the `cors` middleware (2.8.6) sends with our options. "Listed site" means an origin in
`CORS_ALLOWED_ORIGINS`. More on each header: [`docs/http-headers.md`](../http-headers.md#who-is-asking-origin-and-cors).

| Header                             | Sent when                     | Value                                    | Why                                                                                              |
| ---------------------------------- | ----------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `Access-Control-Allow-Origin`      | the request comes from a listed site | that one origin, for example `https://other.example` | The browser lets that site's page read the answer. The header can name only one origin, so `cors` echoes back the one that matched. A site not on the list gets no such header, and the browser hides the answer from it |
| `Vary`                             | always                        | `Origin`                                 | The answer differs by who asks, so a cache must not give one site's answer (with its `Allow-Origin`) to another |
| `Access-Control-Allow-Credentials` | always                        | `true`                                   | A listed site may send our cookies (the M5 session) and read the answer. Browsers refuse this together with `Allow-Origin: *`, which is why the list is always explicit. Harmless for other sites: without `Allow-Origin` the browser ignores it |
| `Access-Control-Expose-Headers`    | always                        | `X-Request-Id, Retry-After, RateLimit, RateLimit-Policy` | A page from another origin can read only a few basic response headers by default. This adds the correlation id, so a listed site's FE can show it in an error message, and the rate-limit headers, so it can read when to retry after a 429 |
| `Access-Control-Allow-Methods`     | preflight only                | `GET,HEAD,PUT,PATCH,POST,DELETE`         | The `cors` default: the methods a listed site may use                                            |
| `Access-Control-Allow-Headers`     | preflight only                | `Content-Type,Accept-Language,X-CSRF-Token` | The request headers a listed site may send: exactly the ones the API reads. Without the list, `cors` would allow whatever the preflight asks for |

A **preflight** is the `OPTIONS` request a browser sends by itself before a cross-origin request that
could do more than a plain form can (a JSON body, a custom header such as `X-CSRF-Token`). It asks
"may I send this?". `cors` answers it with `204` and the two preflight headers, and the real request
follows only if the answer allows it. No `Access-Control-Max-Age` is sent, so the browser uses its
own short default and asks again soon after.

### 9.7 in detail: safe methods

HTTP calls a method **safe** when it only reads and never changes anything on the server (RFC 9110).
The Origin check lets these through without looking at `Origin`:

| Method    | What it is                                                                    |
| --------- | ----------------------------------------------------------------------------- |
| `GET`     | Read a resource                                                               |
| `HEAD`    | `GET` without the body (only the headers); Express answers it with the GET routes |
| `OPTIONS` | Ask what is allowed; the CORS preflight (9.6)                                 |

Why they are not checked:

- **CSRF is about doing something.** A forged request is dangerous because it changes data as the
  user (posts a comment, deletes the account). A read changes nothing, and the attacker's page cannot
  see the answer anyway, because CORS (9.6) hides it.
- **Checking them would break normal use.** Browsers do not always send `Origin` on a `GET` (typing
  the URL, following a link, often a same-origin `fetch`). Requiring it would refuse our own FE.
- **The preflight must get through.** It comes before the real request, and refusing it would block
  every listed site.

The list names the safe methods, not the unsafe ones. So an unexpected method (`PROPFIND`, a typo)
counts as a write and is checked: fail closed. The price is a rule for every route we write: a
`GET` must never change data, otherwise it would bypass this check.

### 9.10 in detail: health routes

Docker and Kubernetes keep asking each container two questions, called **probes**, and act on the
answer:

| Route            | Question                                  | What it checks                                | If it fails (non-200)                                                    |
| ---------------- | ----------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------ |
| `/health/live`   | Is the process alive, or stuck?           | Nothing: if Node can answer at all, it is alive | The container is **restarted**                                         |
| `/health/ready`  | Can it serve requests right now?          | Every readiness check; today `checkReady` (6.1) | No **traffic** is sent to it until it passes again; it is not restarted |
| `/api/v1/health` | The same as `/health/ready`, from outside | The same checks                               | Nothing automatic; for uptime monitors and the FE                        |

Why liveness checks no dependencies: imagine Redis goes down and liveness checked Redis. Every
gateway replica would fail liveness at the same moment, and Kubernetes would restart all of them.
A restart cannot fix Redis, so they would come back still failing and be restarted again and again,
and the site would be down for longer than Redis was. Liveness must only fail for problems a
restart fixes, such as a stuck process.

Why readiness does not check Redis either: readiness is for problems of one replica, so traffic can
go to the others. Every replica shares the same Redis, so a Redis outage would make all of them
"not ready" at once, and the whole site would go down, even pages that do not need Redis. The
gateway stays ready instead, and only the features that use Redis fail ([ADR 0017](../decisions/0017-redis-client.md), [ADR 0006](../decisions/0006-security-policy.md)).

Why the probes live at `/health/*`, outside `/api`: the edge proxy forwards only `/api/*` to the
gateway. The probes are therefore reachable only from inside (Docker and Kubernetes call the
container directly), and nobody on the internet can call them or learn from them. Anyone who wants
the public status uses `/api/v1/health`.

### 9.10.1 in detail: auth routes

What a request goes through on its route (`auth/auth.routes.ts`), after everything in 9.1 to 9.9. The
first step that refuses it ends it; the later ones never run. Logout is different, see
[below](#logout).

| Step | What                                                                 | If it refuses                                             |
| ---- | -------------------------------------------------------------------- | --------------------------------------------------------- |
| 1    | Limit per IP address, counted in Redis under `rl:<endpoint>-ip:<ip>` | `429 RATE_LIMITED`; Redis down: `503 RATE_LIMIT_UNAVAILABLE` (fails closed, unlike 9.8.2) |
| 2    | Limit per email, counted under `rl:<endpoint>-email:<SHA-256 of the cleaned email>`. Skipped if the body has no valid email: step 3 refuses it anyway | The same two |
| 3    | The controller checks the body with a strict zod schema and cleans it (trims the email and makes it lowercase) | `400 VALIDATION_FAILED`; Cognito is not called |
| 4    | `cognito.ts` calls Cognito, through the time limit and the breaker (4.4.1) | Depends on the route, see the next table; no answer, or the breaker is open: `503 AUTH_UNAVAILABLE` |
| 5    | Only login: a new session is stored in Redis, see [below](#login)     | Redis down: `503 AUTH_UNAVAILABLE`                        |
| 6    | The controller answers: login with the user and two cookies, the others with a status and no body |                              |

| Route               | Limit, per IP address and per email | Answer | What Cognito may say without the visitor noticing                    |
| ------------------- | ----------------------------------- | ------ | -------------------------------------------------------------------- |
| `POST /register`    | 5 in 15 minutes                     | 202    | The email is taken; or the email with the code could not be sent     |
| `POST /confirm`     | 5 in 15 minutes                     | 204    | Nothing. Every refused code is the same `400 AUTH_CODE_INVALID`      |
| `POST /resend-code` | 3 in an hour                        | 202    | Nobody with this email waits for a code; or the email could not be sent |
| `POST /login`       | 5 in 15 minutes                     | 200    | Nothing. Every refused login is the same `401 AUTH_CREDENTIALS_INVALID` |

The visitor doesn't learn these, because they would show who is registered ([ADR 0026](../decisions/0026-registration.md)). They are in
the log instead: `info` for a taken email, when nobody waits, or for a refused login, `warn` for an
email that could not be sent. The email address itself is never in the line.

An error from Cognito that we don't expect, a wrong client secret included, is a 500 and goes to
Sentry (9.12.4.1).

#### Login

What happens in steps 4 to 6 (`auth/auth.service.ts`, [ADR 0028](../decisions/0028-login-and-logout.md)):

| Step | What                                                                 | Why                                                       |
| ---- | -------------------------------------------------------------------- | --------------------------------------------------------- |
| 4.1  | Cognito checks the password and sends three tokens                   | Cognito keeps the passwords, we never store one           |
| 4.2  | The user's id, email, name and role are read from the ID token, without checking its signature | It comes straight from Cognito, so nobody could have changed it |
| 5.1  | The user's expired sessions are removed from their list in Redis     | Redis can't do this by itself, so the list would only grow |
| 5.2  | A new random session id and CSRF value; the session is encrypted and stored | Always new, so nobody can give Ann a session id that they know (session fixation) |
| 6    | Logs `User logged in` with the user id, sets `__Host-sid` and `__Host-csrf`, answers 200 with the user | The tokens stay in Redis; the browser never gets them |

#### Logout

`POST /logout` has no limiters of its own (only 9.8) and ignores the body
(`auth/auth.controller.ts`, `auth/auth.service.ts`):

| Step | What                                                                 | If it fails                                               |
| ---- | -------------------------------------------------------------------- | --------------------------------------------------------- |
| 1    | Reads the session id from `__Host-sid`. No cookie: continues with step 4 | Can't fail                                            |
| 2    | Deletes the session in Redis. No such session: continues with step 4 | Redis down: `503 AUTH_UNAVAILABLE`, and the cookies stay  |
| 3    | Cancels the refresh token at Cognito, through the time limit and the breaker (4.4.1), then logs `User logged out` with the user id | One `warn` line; the logout goes on |
| 4    | Clears both cookies and answers 204                                  | Can't fail                                                |

### 9.10.2 in detail: session check

Two middlewares, with the rate limit between them ([ADR 0029](../decisions/0029-session-check.md)).

**`loadSession`** (9.7.1, `session/load-session.ts`) decides which of four cases it is. The first row
that fits wins:

| Step | The request has                                                      | `req.sessionCheck`                                        |
| ---- | -------------------------------------------------------------------- | --------------------------------------------------------- |
| 1    | Neither cookie                                                       | `anonymous`                                               |
| 2    | Only one of the two; Redis is not asked                              | `broken`                                                  |
| 3    | Both, but Redis is down                                              | `unknown`                                                 |
| 4    | Both, but there is no such session, or `__Host-csrf` is not the value stored in it | `broken`                                    |
| 5    | Both, and they fit                                                   | `active`, with the session                                |

**`enforceSession`** (9.10.2, `session/enforce-session.ts`) acts on it. A read is a GET, HEAD or
OPTIONS (9.7), everything else is a write:

| Case        | What happens                                                                                     | Cookies |
| ----------- | ------------------------------------------------------------------------------------------------ | ------- |
| `anonymous` | The request goes on                                                                              |         |
| `broken`    | With a session id: the session ends as in steps 2 and 3 of the [logout](#logout). Then `401 AUTH_SESSION_INVALIDATED`, also for a read | cleared |
| `active`, a write with a missing or wrong `X-CSRF-Token` | `403 CSRF_TOKEN_INVALID`; the session is not extended | stay    |
| `active`, everything else | The session's idle time starts again (`EXPIRE`), and the request goes on           | stay    |
| `active`, but the session has ended since 9.7.1 | `401 AUTH_SESSION_INVALIDATED`                               | cleared |
| `unknown`, or Redis goes down during one of the steps above | A read goes on, with one `warn` line; a write gets `503 AUTH_UNAVAILABLE` | stay |

After this, a route says whether it needs a login (`session/require-session.ts`). It reads only
`req.sessionCheck` and doesn't ask Redis again:

| On the route           | `active`                                        | `anonymous`         | `unknown`              |
| ---------------------- | ----------------------------------------------- | ------------------- | ---------------------- |
| nothing                | goes on                                         | goes on             | goes on (reads only)   |
| `requireSession`       | goes on                                         | `401 AUTH_REQUIRED` | `503 AUTH_UNAVAILABLE` |
| `requireRole('admin')` | goes on, or `403 AUTH_ROLE_REQUIRED` for another role; no route uses it yet | `401 AUTH_REQUIRED` | `503 AUTH_UNAVAILABLE` |

### 9.10.3 in detail: session routes

Both only have the default limit (9.8). They are the only routes that send the two cookies again, with
the same values. With "remember me", this starts their 30 days again. If every answer did it, a slow
one could arrive after a logout and bring the old cookies back.

| Route             | Needs a login | Answer                                                                          |
| ----------------- | ------------- | ------------------------------------------------------------------------------- |
| `GET /user-info`  | no            | 200 with the user, or `{ "user": null }` for an anonymous visitor, always with `Cache-Control: no-store`; Redis down: `503 AUTH_UNAVAILABLE` |
| `POST /heartbeat` | yes, and the CSRF header, like every write | 204, no body. The session itself was already extended in 9.10.2 |

### 9.12.3 in detail: `negotiateLocale`

Picks the language of the error `title` from the request's `Accept-Language` header. The FE sets
this header to the language its UI shows, so an English page gets English errors even in a browser
set to Bulgarian. Supported: `en` and `bg`. The matching is done by Express
(`req.acceptsLanguages`, built on the `negotiator` package), not by hand-written code.

| `Accept-Language`          | Result | Why                                                                              |
| -------------------------- | ------ | -------------------------------------------------------------------------------- |
| `bg`                       | `bg`   |                                                                                  |
| `bg-BG, bg;q=0.9, en;q=0.8` | `bg`   | `q` is a weight from 0 to 1 (1 when left out); the best-weighted supported language wins |
| `en;q=0.2, bg;q=0.9`       | `bg`   | The weight counts, not the position. `header.split(',')[0]` would wrongly pick `en` |
| `bg-BG`                    | `bg`   | A region (`-BG`) matches the plain language                                      |
| `bg;q=0, en`               | `en`   | `q=0` means "never this one"                                                     |
| `*`                        | `en`   | "Anything": the first supported locale, so `en` must stay first in the list     |
| missing                    | `en`   | Treated like `*`                                                                 |
| `fr`                       | `en`   | Nothing supported matches, so it falls back to the default, `en`                 |

## 10. Hand requests to the app

`server.on('request', app)`: an Express app is just a function `(req, res)`.

## 11. Listen

| #    | What                                                                | Why                                                                     |
| ---- | ------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 11.1 | `server.listen(PORT)` and log `gateway listening` with `port` and `env` | A fixed message with data in fields can be searched                     |
| 11.2 | `server.listen`, not `app.listen`                                   | `app.listen` creates a second server, without the timeouts (5) and unknown to the shutdown (6) |
| 11.3 | If listening fails (port taken), the error reaches the crash handlers (3) | A `fatal` line and exit 1                                               |

## Around the process (`compose.yaml`, prod-like mode)

| What                                                                            | Why                                                                         |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| No `ports:`; reachable only through the nginx proxy                             | Nothing can get around the edge (TLS, forwarded headers, body limit)         |
| The healthcheck calls `/health/ready` with Node's `fetch`                       | The distroless image has no shell, curl or wget                              |
| `REDIS_URL` points at the host `redis`, not `localhost`; no `depends_on`         | Inside its container, `localhost` is the gateway itself. No start order is needed, because the gateway tolerates a late Redis (8.2) |
| `stop_grace_period: 15s`                                                        | Longer than the 10s shutdown deadline (6.2.3)                                |
| `AWS_ENDPOINT_URL: http://floci:4566`                                           | The `floci` container plays Cognito, for the same reason as `REDIS_URL`. The client id and secret come from the same `.env` values that Floci creates its app client with, so they always match |
| `SESSION_ENCRYPTION_KEY` from `.env`; without it, compose refuses to start       | The same key as with `nx serve`, so a login survives switching between the two modes |
| `OTEL_EXPORTER_OTLP_ENDPOINT: http://jaeger:4318`                               | Tracing on (0), sending to the `jaeger` container by its service name, for the same reason as `REDIS_URL` |
| `SENTRY_DSN:` with no value; `SENTRY_ENVIRONMENT` defaults to `local`            | Passed through only if set in `.env` or the shell: Sentry on (3.1) for whoever has a DSN, off for everyone else |
| The image's `CMD` starts Node with `--enable-source-maps`                        | Stack traces in the logs and in Sentry name the `.ts` file and line, not the compiled `dist/*.js` |
