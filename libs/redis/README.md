# @blog/redis

The one way every service gets a Redis client (node-redis, the `@redis/client` package). The gateway uses Redis for rate limits, sessions and the response cache, notifications for pub/sub, and the worker for the scheduled-job lock. They all build their client here, so they all behave alike when Redis is slow or gone.

What `createRedisClient({ url, name, logger })` gives you:

- **Unconnected.** The caller decides when to call `connect()`, which keeps retrying until Redis answers. The gateway waits for it only briefly at startup, then starts anyway.
- **Never crashes the service.** Connection errors are logged, not thrown. The client reconnects by itself, with a growing delay capped at 2 s, plus random jitter.
- **Fails fast.** While Redis is unreachable, a command is refused at once with `ClientOfflineError` instead of waiting, so requests don't hang during an outage.
- **Named.** `CLIENT LIST` on the server shows which service each connection belongs to.

Close it on shutdown with `client.close()`, which lets commands already sent finish. `destroy()` closes at once.

How Redis itself works, and the interview questions about it: [`docs/learning/redis.md`](../../docs/learning/redis.md).

## Tests

`npx nx test redis`. The unit tests need no Redis: they use a port where nothing listens.
