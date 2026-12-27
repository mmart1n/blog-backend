import { ClientOfflineError } from '@redis/client';
import { captureLogger } from '@blog/observability/testing';
import { createRedisClient, type RedisClient } from './redis-client.ts';

// These tests need no Redis. Port 1 is never open, so a connection attempt there is refused at
// once, on every machine and in CI. `localhost:6379` would hit whatever Redis happens to run
// locally, and the result would depend on the machine.
const PASSWORD = 'secret';
const REDIS_URL = `redis://:${PASSWORD}@127.0.0.1:1`;

// Every test builds the same client, so each one only shows what it is about. `level` is `debug`
// only for the test that needs to see the lines hidden at the normal `info` level.
function setup(level: 'info' | 'debug' = 'info') {
  const log = captureLogger({ level });
  const client = createRedisClient({
    url: REDIS_URL,
    name: 'test-service',
    logger: log.logger,
  });
  return { client, log };
}

describe('createRedisClient', () => {
  // Kept so the offline test can stop its retry loop even when its assertion fails. A client
  // left retrying would keep the test process alive.
  let opened: RedisClient | undefined;

  afterEach(() => {
    opened?.destroy();
    opened = undefined;
  });

  // Without an `'error'` listener, Node throws the error, and the crash handlers end the
  // service. This is the line that keeps one Redis hiccup from killing the gateway. Level 50 is
  // pino's `error`.
  it('logs a connection error instead of crashing', () => {
    const { client, log } = setup();

    expect(() =>
      client.emit('error', new Error('connect ECONNREFUSED')),
    ).not.toThrow();
    expect(log.onlyLine()).toMatchObject({
      level: 50,
      msg: 'Redis connection error',
      err: { message: 'connect ECONNREFUSED' },
    });
  });

  // Log flooding. During an outage the client fails again every 2 s; at the normal level, only
  // the first failure may reach the logs (and Sentry), not one error line per attempt.
  it('logs only the first error of an outage', () => {
    const { client, log } = setup();

    client.emit('error', new Error('connect ECONNREFUSED'));
    client.emit('error', new Error('connect ECONNREFUSED'));
    client.emit('error', new Error('connect ECONNREFUSED'));

    expect(log.onlyLine()).toMatchObject({ level: 50 });
  });

  // The repeats are hidden, not lost: with `LOG_LEVEL=debug` they are there, numbered, for when
  // an outage has to be looked into. Level 20 is pino's `debug`.
  it('logs the repeated errors at debug level', () => {
    const { client, log } = setup('debug');

    client.emit('error', new Error('connect ECONNREFUSED'));
    client.emit('error', new Error('connect ECONNREFUSED'));

    expect(log.parsedLines().map((line) => line.level)).toEqual([50, 20]);
    expect(log.parsedLines()[1]).toMatchObject({ attempt: 2 });
  });

  // `ready` resets the count. Without the reset, every outage after the first would be silent at
  // the `info` level, and nobody would learn Redis had gone down again.
  it('logs the first error of the next outage again', () => {
    const { client, log } = setup();

    client.emit('error', new Error('connect ECONNREFUSED'));
    client.emit('ready');
    client.emit('error', new Error('connect ECONNREFUSED'));

    expect(log.parsedLines().map((line) => line.level)).toEqual([50, 30, 50]);
  });

  // The line that shows in the logs when an outage ended.
  it('logs when the connection is ready', () => {
    const { client, log } = setup();

    client.emit('ready');

    expect(log.onlyLine()).toMatchObject({
      level: 30,
      msg: 'Connected to Redis',
    });
  });

  // The fail-fast rule. A real connect attempt that fails, so the client is open but not ready,
  // exactly as during an outage. With the offline queue on (the default), `set` would wait
  // until Redis came back and the test would time out; here it is refused at once. An
  // unconnected client would not prove this: it refuses every command anyway, with
  // `ClientClosedError`.
  it('fails commands at once while Redis is unreachable', async () => {
    const { client } = setup();
    opened = client;
    const firstError = new Promise((resolve) => client.once('error', resolve));

    // Not awaited: `connect()` keeps retrying until Redis answers, which here is never. The
    // `catch` keeps its final rejection (on `destroy()`) from becoming an unhandled rejection.
    client.connect().catch(() => undefined);
    await firstError;

    await expect(client.set('key', '1')).rejects.toThrow(ClientOfflineError);
  });

  // `CLIENT LIST` on the server then shows which service each connection belongs to.
  it('names the connection after the service', () => {
    const { client } = setup();

    expect(client.options.name).toBe('test-service');
  });

  // The caller decides when to connect: the gateway waits for Redis only briefly at startup.
  it('does not connect by itself', () => {
    const { client } = setup();

    expect(client.isOpen).toBe(false);
  });

  // The URL holds the password. `output()` checks every line, not only one of them.
  it('never logs the URL with its password', () => {
    const { client, log } = setup();

    client.emit('error', new Error('connect ECONNREFUSED'));
    client.emit('ready');

    expect(log.lines).toHaveLength(2);
    expect(log.output()).not.toContain(PASSWORD);
  });
});
