import { captureLogger } from '@blog/observability/testing';
import { connectWithin } from './connect-within.ts';
import { createRedisClient, type RedisClient } from './redis-client.ts';

describe('connectWithin', () => {
  // Kept so `afterEach` can stop the retry loop even when an assertion fails. A client left
  // retrying would keep the test process alive.
  let client: RedisClient | undefined;

  afterEach(() => {
    client?.destroy();
    client = undefined;
  });

  // The startup rule: a Redis that isn't there must not keep the service from starting. Port 1
  // is never open, so every attempt is refused at once, on every machine and in CI. The
  // client keeps retrying in the background (`isOpen`), so it connects as soon as Redis appears.
  it('gives up after the wait and leaves the client retrying', async () => {
    const redis = createRedisClient({
      url: 'redis://:secret@127.0.0.1:1',
      name: 'test-service',
      logger: captureLogger().logger,
    });
    client = redis;

    await expect(connectWithin(redis, 100)).resolves.toBe(false);
    expect(redis.isOpen).toBe(true);
  });
});
