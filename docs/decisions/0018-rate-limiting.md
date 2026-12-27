# 0018: Rate limiting in the gateway

Status: accepted

## Context
ADR 0006 sets the rules: the limits per route group, counts in Redis, the IP address taken from `X-Forwarded-For` only for the trusted proxy hops, `429` with `Retry-After`, and which limits fail closed or open when Redis is down. ADR 0017 sets up the Redis client underneath, which rejects every command at once during an outage (`ClientOfflineError`). This ADR is about how the gateway does it: which libraries, how the limiters share Redis, and where the fail-open or fail-closed choice is made. M4 adds only the default limit (300 a minute for everything under `/api`); the stricter ones come with their routes (login in M5, comments in M9, translations in M12).

## Decision
- **`express-rate-limit` with `rate-limit-redis` as its store.** The first is the usual Express middleware: it counts, sets the headers and calls our handler when a limit is reached. The second keeps the counts in Redis, so every gateway instance shares one count per IP address. It counts with a Lua script that Redis runs as one step, so two requests arriving at the same moment can't both read the old count.
- **One factory, `createRateLimiter`, in `apps/gateway/src/rate-limit/`.** Each limit is a `RateLimitPolicy`: a name, a limit, a window and a fail mode. Routes get a limiter from a policy and never set up `express-rate-limit` themselves, so every limit answers the same way.
- **One store per limiter, with the key prefix `rl:<name>:`** (for example `rl:default:203.0.113.7`). Two limiters can then never count into the same key, and `KEYS rl:login:*` in `redis-cli` shows one limiter's counts. `express-rate-limit` also refuses a store shared by two limiters (`ERR_ERL_STORE_REUSE`).
- **A fixed window.** The count starts at the first request and resets when the window ends. Someone can send up to twice the limit across the edge of two windows. That is accepted: it costs one Redis call per request, and the limits are there against floods and guessing, not to meter exact use.
- **The key is `req.ip`,** which Express takes from `X-Forwarded-For` by counting `TRUST_PROXY_HOPS` entries from the right, so the left entries, which whoever sends the request can write, never count. IPv6 addresses are grouped by their first 56 bits (the library's default), because one home connection usually gets a whole block of addresses and could otherwise pick a new one for every request. From M5, the default limit will key a logged-in user by their user id instead (ADR 0006).
- **Fail open or closed is decided in our wrapper,** not with the library's `passOnStoreError` option. When the store fails, the wrapper either logs one `warn` line and lets the request through (open), or answers `503 RATE_LIMIT_UNAVAILABLE` (closed). With `passOnStoreError: true`, the library would log at `error` for every request, so one Redis outage would become hundreds of Sentry events. With `false`, it passes Redis's own error on, and our error middleware would turn it into a plain `500`.
- **The default limit fails open; login, register, confirm, password reset and new translations will fail closed** (ADR 0006). A Redis outage should not take the whole API down, but it must not allow unlimited password guessing or paid translations either.
- **Headers:** the IETF draft-8 headers `RateLimit` (`"default"; r=297; t=42`: 297 requests left, the window resets in 42 s) and `RateLimit-Policy` (`"default"; q=300; w=60`), plus `Retry-After` on the `429`. The older `X-RateLimit-*` headers are off. CORS exposes the three, so a FE on another origin could read them.
- **The probes are not limited.** `/health/live` and `/health/ready` sit outside `/api`, so Docker or Kubernetes checking every few seconds never uses up anyone's limit.
- **The limiter runs after CORS and the `Origin` check, before body parsing.** A preflight `OPTIONS` is answered by CORS and never counted. A refused request costs no JSON parsing.

## Consequences
- Each new limit is one policy plus a route, with its fail mode chosen there and then.
- The counts live only in Redis memory. A Redis restart resets every count to 0, which at worst gives everyone one fresh window.
- After a Redis restart the Lua script is gone too (`NOSCRIPT`). `rate-limit-redis` loads it again and retries by itself; an integration test checks it.
- During a Redis outage, the default limit writes one `warn` line per request. That shows the length of the outage in the logs without turning each request into an error event.
- Integration tests run the gateway against a real Redis in Testcontainers: a count shared by two instances, a faked `X-Forwarded-For`, fail open, fail closed and a Redis restart. Their helpers live in `libs/integration-test-helpers`.

## Alternatives considered
- **`rate-limiter-flexible`:** more algorithms and its own fail-over options, but it is not Express middleware, so the headers, the `429` and the store wiring would be ours to write. `express-rate-limit` is the one most Express projects use.
- **Writing it ourselves with `INCR` and `EXPIRE`:** about twenty lines, but two commands that aren't one step, plus the header formats and IPv6 grouping to get right. The library already does all of it.
- **A sliding window or token bucket:** smoother at the edge of a window, but more Redis work per request for a gain these limits don't need.
- **Limiting in nginx (`limit_req`):** fast, but nginx counts per instance in its own memory, so two proxies would double the limit. It also knows nothing about users or routes from M5 on, and it can't answer with our `problem+json`.
- **`passOnStoreError`:** see the decision above: an `error` per request when on, a raw `500` when off.
- **Limits on the probes:** nothing to protect there, and a limit could fail a health check and restart a healthy container.
