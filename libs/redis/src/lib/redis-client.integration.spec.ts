import { ClientOfflineError } from '@redis/client';
import type { StartedRedisContainer } from '@testcontainers/redis';
import {
  restartRedis,
  startRedis,
  stopRedis,
} from '@blog/integration-test-helpers';
import { captureLogger } from '@blog/observability/testing';
import { connectWithin } from './connect-within.ts';
import { createRedisClient, type RedisClient } from './redis-client.ts';

// What the unit tests can't show: that the client really works with a real Redis. Testcontainers
// starts one in Docker on a random free port, so it never clashes with the Redis from
// `npm run infra:up`, and removes it afterwards. If the run crashes halfway, its helper
// container (Ryuk) removes it anyway. Needs Docker: run with `npm run test:integration`.
describe('createRedisClient against a real Redis', () => {
  let container: StartedRedisContainer;
  let client: RedisClient;

  // One container for the whole file: starting one per test would cost about a second each.
  beforeAll(async () => {
    // The same Redis version as compose, with a password, so the password in the URL is tested
    // too (see `@blog/integration-test-helpers`).
    container = await startRedis();
  });

  // `?.`: if `start()` failed (Docker not running), this would otherwise add a second,
  // confusing error after the real one.
  afterAll(async () => {
    await container?.stop();
  });

  // A fresh client per test, so no test can affect another through the connection.
  beforeEach(async () => {
    client = createRedisClient({
      url: container.getConnectionUrl(),
      name: 'integration-test',
      logger: captureLogger().logger,
    });
    await client.connect();
  });

  afterEach(() => {
    client?.destroy();
  });

  // The basic promise of the factory: the URL, password included, gives a working client.
  it('connects with the password and runs commands', async () => {
    await client.set('testKey', '1');

    await expect(client.get('testKey')).resolves.toBe('1');
  });

  // The unit test only saw the option we passed; here the server itself confirms the name
  // (`CLIENT GETNAME`), which is what `CLIENT LIST` will show in production.
  it('names the connection on the server', async () => {
    await expect(client.clientGetName()).resolves.toBe('integration-test');
  });

  // The other half of the startup rule: when Redis is there, `connectWithin` reports `true`, so
  // the service starts without the "Redis not reachable" warning. Its own client, because the
  // one from `beforeEach` is already connected, and `connect()` twice is an error.
  it('connectWithin reports a connection made in time', async () => {
    const fresh = createRedisClient({
      url: container.getConnectionUrl(),
      name: 'integration-test',
      logger: captureLogger().logger,
    });
    try {
      // 5 s is only the upper limit: it resolves as soon as the connection is up, in a few ms
      // here. Generous so a slow CI machine can't fail it, and below the 30 s `testTimeout`, so
      // a real problem shows as "expected true" instead of a generic timeout.
      await expect(connectWithin(fresh, 5_000)).resolves.toBe(true);
    } finally {
      // `finally`, so a failed assertion doesn't leave the client connected.
      fresh.destroy();
    }
  });
});

describe('when Redis goes away and comes back', () => {
  let client: RedisClient | undefined;
  let restarted: StartedRedisContainer | undefined;

  afterEach(async () => {
    client?.destroy();
    await restarted?.stop();
  });

  // The two promises of the issue's "Done when": a command sent while Redis is down fails at
  // once instead of hanging, and the client connects again by itself when Redis is back, with
  // no restart of the service.
  it('fails commands at once while Redis is down, then reconnects by itself', async () => {
    const container = await startRedis();
    // Kept for `restartRedis`, which brings Redis back on this same port, so the Redis client's
    // URL stays right.
    const port = container.getPort();
    // A local `const`, so TypeScript knows it is set; `client` is only for `afterEach`.
    const redis = createRedisClient({
      url: container.getConnectionUrl(),
      name: 'integration-test',
      logger: captureLogger().logger,
    });
    client = redis;
    await redis.connect();

    // Redis goes away. Resolves once the Redis client has noticed (its first `error` event).
    await stopRedis(container, redis);

    // While it is gone, a command is refused at once (`disableOfflineQueue`), instead of
    // waiting in memory until Redis is back.
    await expect(redis.set('key', 'value')).rejects.toThrow(ClientOfflineError);

    // Redis comes back on the same port. Resolves once the Redis client has reconnected by itself
    // (its `ready` event). `restarted`, so `afterEach` can stop the new container.
    restarted = await restartRedis(port, redis);

    // The same client works again. The new Redis started empty: without persistence, a restart
    // loses every key, which is why Redis is never the only copy of anything important.
    await expect(redis.set('key', 'value')).resolves.toBe('OK');
  });
});
