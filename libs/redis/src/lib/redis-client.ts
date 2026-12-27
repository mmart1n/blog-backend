import { createClient } from '@redis/client';
import type { Logger } from '@blog/observability';

export interface RedisClientOptions {
  /** `redis://` or `rediss://` (TLS), with the password. Never log it. */
  url: string;
  /** The service name, for example `gateway`. */
  name: string;
  logger: Logger;
}

/**
 * The one way every service gets a Redis client, so all of them behave alike when Redis is slow
 * or gone.
 *
 * It returns the client **unconnected**. The caller decides when to call `connect()`, because
 * `connect()` keeps retrying until Redis answers: the gateway waits for it only briefly and then
 * starts anyway, so a Redis outage takes away rate limits and sessions, not the whole site.
 */
export function createRedisClient({ url, name, logger }: RedisClientOptions) {
  // Failed connection attempts since the last successful connect: how far into an outage we are.
  // A local variable, so each client keeps its own count (a closure), never one shared at module
  // level.
  let errorsSinceReady = 0;

  const client = createClient({
    url,
    // Sent with `CLIENT SETNAME`, so `CLIENT LIST` on the server shows which service each
    // connection belongs to. Without it, every connection is an anonymous IP and port.
    name,
    // Fail fast. While disconnected, a command is rejected at once with `ClientOfflineError`.
    // With the default (`false`) it waits in memory until Redis is back, so every request that
    // touches Redis hangs for the whole outage, and the queue grows with each one.
    disableOfflineQueue: true,
    // No `socket.reconnectStrategy`: the default already retries forever with a growing delay
    // (backoff), capped at 2 s, plus 0 to 200 ms of random jitter, so many instances don't all
    // reconnect in the same millisecond after a Redis restart (thundering herd).
  });

  // The client emits `'error'` on every failed connection attempt. A Node EventEmitter with no
  // `'error'` listener throws the error instead, our crash handlers catch it, and one Redis
  // hiccup would kill the whole service. Logged, never thrown: the client reconnects by itself.
  //
  // `err` holds the reason (`ECONNREFUSED`, `WRONGPASS`), never the URL, so the password stays
  // out of the logs.
  //
  // One `error` per outage, the rest at `debug`. The client retries every 2 s for as long as
  // Redis is down, so logging each attempt as an error would write about 30 lines a minute,
  // send each one to Sentry and its alerts (alert fatigue: the one alert that matters drowns in
  // the noise), and bury every other line. The first error says "Redis is gone" and why;
  // 'Connected to Redis' says it is back. The attempts in between are still there with
  // `LOG_LEVEL=debug`, with their number in `attempt`.
  client.on('error', (err) => {
    errorsSinceReady += 1;
    if (errorsSinceReady === 1) {
      logger.error({ err }, 'Redis connection error');
    } else {
      logger.debug(
        { err, attempt: errorsSinceReady },
        'Redis connection error',
      );
    }
  });
  // Logged on the first connect and after every reconnect, so the logs show when an outage
  // ended. It also resets the count, so the next outage logs its first error again.
  client.on('ready', () => {
    errorsSinceReady = 0;
    logger.info('Connected to Redis');
  });

  return client;
}

/** The client type with our options, for code that receives a client as a dependency. */
export type RedisClient = ReturnType<typeof createRedisClient>;
