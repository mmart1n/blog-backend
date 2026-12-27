import type { EventEmitter } from 'node:events';
import {
  RedisContainer,
  type StartedRedisContainer,
} from '@testcontainers/redis';

// The same major version as `compose.yaml` runs locally, so the tests see the Redis the services
// talk to. Alpine: a small image, so the first download in CI is quick.
const IMAGE = 'redis:8-alpine';
// With a password, like every real Redis here, so the tests also cover connecting with one. A
// throwaway value: the container only lives for one test run and listens on a random local port.
const PASSWORD = 'test-password';

/**
 * Anything that reports its connection with events, which is what every Redis client does. Only
 * `once` is needed, to wait for a single `error` or `ready`.
 *
 * Not our `RedisClient` type: that lives in `@blog/redis`, and this lib may not import our libs
 * (see the README). Our `RedisClient` has `once`, so TypeScript accepts it here anyway.
 */
type ConnectionEvents = Pick<EventEmitter, 'once'>;

/**
 * Starts a fresh, empty Redis in Docker and waits until it accepts connections. Its URL, password
 * included, is `container.getConnectionUrl()`. Stop it with `container.stop()` when done.
 */
export function startRedis(): Promise<StartedRedisContainer> {
  return new RedisContainer(IMAGE).withPassword(PASSWORD).start();
}

/**
 * Takes Redis away, like an outage, and waits until the Redis client has noticed.
 * Resolves when the client has emitted its first `error`. From then on, its commands fail at once
 * with `ClientOfflineError` (ADR 0017).
 */
export async function stopRedis(
  container: StartedRedisContainer,
  redis: ConnectionEvents,
): Promise<void> {
  // The promise is created before `stop()`: the event can fire while `stop()` is still running,
  // and a listener added afterwards would miss it and wait until the test times out. Waiting for
  // the event, not a fixed delay, keeps the test fast and not flaky.
  const disconnected = new Promise((resolve) => redis.once('error', resolve));
  await container.stop();
  await disconnected;
}

/**
 * Brings Redis back on the same port, like a Redis server restarting, and waits until the Redis
 * client has reconnected by itself. Returns the new container, which the test must stop.
 *
 * The new Redis is empty: every key and every loaded Lua script is gone, as after a real restart
 * without persistence.
 */
export async function restartRedis(
  port: number,
  redis: ConnectionEvents,
): Promise<StartedRedisContainer> {
  // Before starting, for the same reason as in `stopRedis`: `ready` can fire during `start()`.
  const reconnected = new Promise((resolve) => redis.once('ready', resolve));
  // Not `container.restart()`: Docker gives a restarted container a new random port, and the Redis
  // client's URL would point at the old one forever. So a new container is published on the old
  // port (6379 inside the container, `port` outside), which looks to the client like the same
  // server coming back.
  const restarted = await new RedisContainer(IMAGE)
    .withPassword(PASSWORD)
    .withExposedPorts({ container: 6379, host: port })
    .start();
  await reconnected;
  return restarted;
}
