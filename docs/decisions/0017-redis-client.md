# 0017: Redis client and behaviour when Redis is down

Status: accepted

## Context
The gateway is the first service to use Redis (sessions, rate limits, cache; later also pub/sub in `notifications` and job locks in `worker`, ADR 0005). Every service needs the same answers: which client library, what happens while Redis is unreachable, whether the service may start without it, and whether Redis takes part in readiness. ADR 0006 already says which features fail closed or open when Redis is down; this ADR is about the connection underneath.

## Decision
- **`@redis/client` (node-redis), created only through `createRedisClient` in `libs/redis`.** It is the client the Redis docs use. The `redis` package is the same client plus modules (JSON, search, time series, Bloom) we do not use, so we depend on the core package directly. One client per service, no pool: Redis runs commands one after another, so one connection carries many concurrent requests.
- **Fail fast while disconnected (`disableOfflineQueue: true`).** A command during an outage is rejected at once with `ClientOfflineError`, and the caller applies ADR 0006 (fail closed or open). With the default queue, every request that touches Redis would hang for the whole outage.
- **The library's default reconnect strategy:** retry forever, delay doubling up to 2 s, plus up to 200 ms of random jitter so many instances do not reconnect at the same moment.
- **Start without Redis after a short wait.** `main.ts` waits up to 3 s (`connectWithin`), then listens anyway and keeps connecting in the background. A service that exits when Redis is late would restart in a loop and serve nothing at all.
- **Redis is not a readiness check.** Every instance shares the same Redis, so an outage would make all of them "not ready" at once and take the whole site down, including pages that do not need Redis. Readiness stays for problems of one instance only.
- **One error log per outage.** The first failed attempt logs at `error`, the retries at `debug`, and `Connected to Redis` (info) marks the end. Without this, an outage writes about 30 error lines a minute, each one a Sentry event.
- **Closed on shutdown with `close()`** (lets sent commands finish), after the HTTP server, as a `resources` entry of `createShutdown` (ADR 0016).
- **One Redis for everything, with `maxmemory-policy noeviction`.** Every key the code writes has a TTL, and memory is sized well above use. When ElastiCache is set up, its parameter group must set `noeviction`, because its default (`volatile-lru`) silently deletes keys with a TTL when memory runs low: that would log users out and reset rate limits. Locally the Redis default is already `noeviction`.

## Consequences
- Every feature that uses Redis has to handle `ClientOfflineError` (or any rejection) as ADR 0006 says. Rate limiting (M4) is the first, in ADR 0018.
- For up to 3 s at startup, and during an outage, the features that use Redis fail while the rest of the site works.
- Nothing in the readiness probe shows a Redis outage. It shows in the logs: the one `error` line, which also becomes a Sentry event once Sentry is added (M4).
- With `noeviction`, a full Redis refuses writes (`OOM` errors) instead of deleting keys. That fails loudly, and is the reason memory is sized with a margin.
- The client's behaviour is covered by integration tests against a real Redis in Testcontainers, including an outage and recovery.

## Alternatives considered
- **`ioredis`:** popular and capable, but it is in maintenance mode, and the Redis docs recommend node-redis for new code.
- **The `redis` umbrella package:** the same client and API, plus modules we would never load.
- **Exit when Redis is not reachable at startup:** simpler, but turns a Redis outage into a restart loop of every service.
- **Redis in readiness:** stops traffic to instances that cannot reach Redis, which helps only if some instances can. With one shared Redis, it turns a partial outage into a full one.
- **Keep the offline queue:** no errors during short blips, but requests hang during real outages and memory grows with every queued command.
- **Separate Redis instances for cache and sessions,** so cache keys could use eviction: more to run and pay for. The cache stays small and every key has a TTL, so one instance is enough for this project.
