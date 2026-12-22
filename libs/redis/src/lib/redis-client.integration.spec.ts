import { ClientOfflineError } from '@redis/client';
import {
  RedisContainer,
  type StartedRedisContainer,
} from '@testcontainers/redis';
import { captureLogger } from '@blog/observability/testing';
import { connectWithin } from './connect-within.ts';
import { createRedisClient, type RedisClient } from './redis-client.ts';

const IMAGE = 'redis:8-alpine';
const PASSWORD = 'test-password';

// What the unit tests can't show: that the client really works with a real Redis. Testcontainers
// starts one in Docker on a random free port, so it never clashes with the Redis from
// `npm run infra:up`, and removes it afterwards. If the run crashes halfway, its helper
// container (Ryuk) removes it anyway. Needs Docker: run with `npm run test:integration`.
describe('createRedisClient against a real Redis', () => {
  let container: StartedRedisContainer;
  let client: RedisClient;

  // One container for the whole file: starting one per test would cost about a second each.
  beforeAll(async () => {
    // The same image as `compose.yaml`, so the tests run against the Redis we use. With a
    // password (`--requirepass`), as in compose and ElastiCache, so the password in the URL is
    // tested too. `start()` waits until Redis logs "Ready to accept connections".
    container = await new RedisContainer(IMAGE).withPassword(PASSWORD).start();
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
    const container = await new RedisContainer(IMAGE)
      .withPassword(PASSWORD)
      .start();
    // `restart()` can't be used for this: Docker gives a restarted container a new random port,
    // and the client's URL would point at the old one forever. So the test stops this container
    // and later starts a new one on the same port, like a Redis server coming back.
    const port = container.getPort();
    // A local `const`, so TypeScript knows it is set; `client` is only for `afterEach`.
    const redis = createRedisClient({
      url: container.getConnectionUrl(),
      name: 'integration-test',
      logger: captureLogger().logger,
    });
    client = redis;
    await redis.connect();

    // Redis goes away. The promise is created before `stop()`, because the event can fire while
    // `stop()` is still running, and a listener added afterwards would miss it and wait until
    // the timeout. Waiting for the event, not a fixed delay, keeps the test fast and not flaky.
    const disconnected = new Promise((resolve) => redis.once('error', resolve));
    await container.stop();
    await disconnected;

    // While it is gone, a command is refused at once (`disableOfflineQueue`), instead of
    // waiting in memory until Redis is back.
    await expect(redis.set('key', 'value')).rejects.toThrow(ClientOfflineError);

    // Redis comes back on the same port: 6379 inside the container, published on the old port.
    const reconnected = new Promise((resolve) => redis.once('ready', resolve));
    restarted = await new RedisContainer(IMAGE)
      .withPassword(PASSWORD)
      .withExposedPorts({ container: 6379, host: port })
      .start();
    await reconnected;

    // The same client works again. The new Redis started empty: without persistence, a restart
    // loses every key, which is why Redis is never the only copy of anything important.
    await expect(redis.set('key', 'value')).resolves.toBe('OK');
  });
});
