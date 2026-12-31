import express from 'express';
import request from 'supertest';
import type { StartedRedisContainer } from '@testcontainers/redis';
import { ErrorCode } from '@blog/contracts';
import { errorHandler } from '@blog/http';
import {
  restartRedis,
  startRedis,
  stopRedis,
} from '@blog/integration-test-helpers';
import { createLogger } from '@blog/observability';
import { captureLogger } from '@blog/observability/testing';
import { createRedisClient, type RedisClient } from '@blog/redis';
import { createApp, type AppOptions } from '../app.ts';
import { createAuthLimiters } from './auth-limits.ts';
import { createRedisStore } from './rate-limiter.ts';

// What the unit tests can't show: the limiter against a real Redis. The unit tests count in a
// `MemoryStore` and fake the outage with a store that throws. Here the counts really go through
// the Lua script in Redis, and the outage is a real stopped container, so the error the limiter
// sees is the real `ClientOfflineError` from the Redis client. Needs Docker: run with
// `npm run test:integration`.

// Most tests check status codes, not logging, so the logger writes nothing.
const silentLogger = createLogger({
  service: 'gateway',
  level: 'silent',
  pretty: false,
});

// The site's own origin, as in `app.spec.ts`. Only GETs are sent here, so the CSRF check never
// asks for it, but `createApp` needs the list.
const TEST_ORIGIN = 'https://localhost';

// The same message `createRateLimiter` writes when it lets a request through unchecked.
const FAIL_OPEN_MESSAGE = 'Rate limit not checked, Redis unavailable';

/**
 * The whole gateway, as `main.ts` builds it, with its counts in the given Redis. The default
 * limit is 1 a minute, so the second request from the same IP address is the 429.
 */
function buildGateway(redis: RedisClient, options: Partial<AppOptions> = {}) {
  return createApp({
    logger: silentLogger,
    // `createApp` needs these two, but no test here calls an auth route, so they do nothing. `login`
    // and `create` would have to return something, so they fail instead of making it up.
    sessionStore: {
      create: () => Promise.reject(new Error('Not used in these tests')),
      find: () => Promise.resolve(undefined),
      touch: () => Promise.resolve(false),
      delete: () => Promise.resolve(undefined),
      deleteAllForUser: () => Promise.resolve(),
    },
    cognito: {
      register: () => Promise.resolve(),
      confirm: () => Promise.resolve(),
      resendCode: () => Promise.resolve(),
      login: () => Promise.reject(new Error('Not used in these tests')),
      revokeToken: () => Promise.resolve(),
      shutdown: () => undefined,
    },
    allowedOrigins: [TEST_ORIGIN],
    corsOrigins: [],
    // The real store from `main.ts`, so the key prefix (`rl:default:`) and the Lua script are
    // what production uses.
    rateLimitStore: (name) => createRedisStore(redis, name),
    rateLimitDefaultPerMinute: 1,
    ...options,
  });
}

/**
 * A small app with only `POST /login` behind the real login limits, with its counts in the given
 * Redis. Not the whole gateway: its login needs Cognito, and these tests are only about counting.
 */
function buildLoginApp(redis: RedisClient) {
  const app = express();
  // `req.ip` comes from `X-Forwarded-For`, so a test can choose the IP address of each request.
  app.set('trust proxy', 1);
  app.use(express.json());
  app.post(
    '/login',
    ...createAuthLimiters({
      endpoint: 'login',
      rateLimitStore: (name) => createRedisStore(redis, name),
      logger: silentLogger,
    }),
    (_req, res) => {
      res.json({ ok: true });
    },
  );
  app.use(errorHandler());
  return app;
}

/** Sends one login for Ann from the given IP address. */
function sendLogin(app: express.Express, ip: string) {
  return request(app)
    .post('/login')
    .set('X-Forwarded-For', ip)
    .send({ email: 'ann@example.com' });
}

/** Where Redis keeps Ann's login count: the limiter's prefix, then the SHA-256 of her email. */
const ANN_LOGIN_KEY =
  'rl:login-email:71d4f55f72fa128dfb468a1a3901507c804b74316488744d769d7f4b16696476';

/** Starts Redis from `@blog/integration-test-helpers` and a connected Redis client for it. */
async function startRedisWithClient() {
  // The same Redis version as compose, with a password, so the password in the URL is tested
  // too (see `@blog/integration-test-helpers`).
  const container = await startRedis();
  const redis = createRedisClient({
    url: container.getConnectionUrl(),
    name: 'gateway-integration-test',
    logger: captureLogger().logger,
  });
  await redis.connect();
  return { container, redis };
}

describe('rate limiting against a real Redis', () => {
  let container: StartedRedisContainer;
  let redis: RedisClient;

  // One container for the whole block: starting one per test would cost about a second each.
  beforeAll(async () => {
    ({ container, redis } = await startRedisWithClient());
  });

  // Deletes every key, so each test starts with no counts. Without it, the requests of one test
  // would count against the limit of 1 in the next, and every test after the first would get a
  // 429 for the wrong reason.
  beforeEach(async () => {
    await redis.flushAll();
  });

  // `?.`: if `start()` failed (Docker not running), this would otherwise add a second,
  // confusing error after the real one.
  afterAll(async () => {
    redis?.destroy();
    await container?.stop();
  });

  // Why the counts live in Redis at all. With an in-memory count, each gateway instance (two
  // containers in Kubernetes, say) would have its own, so someone could send twice the limit by
  // landing on both. Two apps here, one Redis: the second request sees the first one's count.
  it('shares one count between two gateway instances', async () => {
    const first = buildGateway(redis);
    const second = buildGateway(redis);

    await request(first).get('/api/v1/health').expect(200);
    const res = await request(second).get('/api/v1/health');

    expect(res.status).toBe(429);
  });

  // Why `main.ts` creates the app only after the Redis client has connected. Creating a limiter
  // makes its store load its Lua script at once. A Redis client that was never connected refuses
  // that ("The client is closed"), and the library logs it as an `error`: before the fix, this
  // happened on every start, even with Redis up. If a new version of the library loads the
  // script lazily instead, this test fails, and the order in `main.ts` no longer matters.
  it('logs an error when the app is created before the Redis client connects', async () => {
    const log = captureLogger();
    const unconnected = createRedisClient({
      url: container.getConnectionUrl(),
      name: 'gateway-integration-test',
      logger: captureLogger().logger,
    });

    buildGateway(unconnected, { logger: log.logger });
    // The store's `init` runs without being awaited, and its failure is logged a few microtasks
    // later. `setImmediate` runs after all of them.
    await new Promise((resolve) => setImmediate(resolve));

    expect(log.parsedLines()).toContainEqual(
      expect.objectContaining({
        level: 50,
        msg: 'express-rate-limit: async error during store initialization.',
      }),
    );
  });

  // The order `main.ts` uses: connected first, then the app. The script loads at startup, and
  // nothing is logged at `error` or above (pino's level 50), so a deploy raises no false alert.
  // The request makes sure the script load has finished before the lines are checked.
  it('logs no error when the app is created after the Redis client connects', async () => {
    const log = captureLogger();
    const app = buildGateway(redis, { logger: log.logger });

    await request(app).get('/api/v1/health').expect(200);

    const errors = log
      .parsedLines<{ level: number }>()
      .filter((line) => line.level >= 50);
    expect(errors).toEqual([]);
  });

  // The attack: whoever sends the request writes their own `X-Forwarded-For`, with a new fake
  // address each time, hoping each one counts as a new person with a fresh limit. nginx appends
  // the real address on the right, and with 1 trusted hop Express reads only that rightmost
  // entry (`req.ip`). The left part is ignored, so both requests are `203.0.113.7`.
  it('gives no fresh limit when the left part of X-Forwarded-For is faked', async () => {
    const app = buildGateway(redis, { trustProxyHops: 1 });

    await request(app)
      .get('/api/v1/health')
      .set('X-Forwarded-For', '9.9.9.9, 203.0.113.7')
      .expect(200);
    const res = await request(app)
      .get('/api/v1/health')
      .set('X-Forwarded-For', '8.8.8.8, 203.0.113.7');

    expect(res.status).toBe(429);
  });

  // With no proxy in front (`TRUST_PROXY_HOPS=0`), the header is not read at all: the key is the
  // address of the connection itself. Two completely different values, so that if the header
  // were read, they would be two keys and the second request would pass. Only "ignored"
  // explains the 429.
  it('ignores X-Forwarded-For entirely when no proxy is trusted', async () => {
    const app = buildGateway(redis, { trustProxyHops: 0 });

    await request(app)
      .get('/api/v1/health')
      .set('X-Forwarded-For', '1.1.1.1')
      .expect(200);
    const res = await request(app)
      .get('/api/v1/health')
      .set('X-Forwarded-For', '2.2.2.2');

    expect(res.status).toBe(429);
  });

  it('shares the count of one email between two gateway instances', async () => {
    const first = buildLoginApp(redis);
    const second = buildLoginApp(redis);

    // Someone guesses Ann's password from a new IP address every time, and the requests land on
    // both gateways in turn. If each gateway had its own count, neither would get past 3, and the
    // attacker would have 10 guesses instead of 5.
    for (let i = 1; i <= 5; i++) {
      const app = i % 2 === 0 ? second : first;
      await sendLogin(app, `203.0.113.${i}`).expect(200);
    }
    const sixth = await sendLogin(second, '203.0.113.6');

    expect(sixth.status).toBe(429);
  });

  it('stores the email only as a hash', async () => {
    const app = buildLoginApp(redis);

    await sendLogin(app, '203.0.113.1').expect(200);

    // Everything in Redis after one login: a count for the IP address and one for the email. The
    // whole list, so a new key that contains the readable email would fail this test too.
    const keys = await redis.keys('*');
    expect(keys.sort()).toEqual([ANN_LOGIN_KEY, 'rl:login-ip:203.0.113.1']);
  });

  it('lets Redis delete the count of an email after 15 minutes', async () => {
    const app = buildLoginApp(redis);

    await sendLogin(app, '203.0.113.1').expect(200);

    // `ttl` ("time to live") is how many seconds are left until Redis deletes the key. For a key
    // that is never deleted it answers -1: Ann's 5 logins would then have to last forever.
    const secondsLeft = await redis.ttl(ANN_LOGIN_KEY);
    expect(secondsLeft).toBeGreaterThan(0);
    expect(secondsLeft).toBeLessThanOrEqual(15 * 60);
  });
});

describe('rate limiting when Redis goes away and comes back', () => {
  let container: StartedRedisContainer;
  let restarted: StartedRedisContainer | undefined;
  let redis: RedisClient;

  // A container per test, because each test stops its Redis, and the next one needs it running.
  // No `flushAll`: a new container starts empty.
  beforeEach(async () => {
    ({ container, redis } = await startRedisWithClient());
  });

  // `stop()` on a container that `stopRedis` already stopped does nothing, so this is safe
  // either way. `restarted` goes back to `undefined`, so a test that has no restart can't try to
  // stop the container of the test before it.
  afterEach(async () => {
    redis?.destroy();
    await container?.stop();
    await restarted?.stop();
    restarted = undefined;
  });

  // ADR 0006: the default limit fails open. An outage of Redis must not take the whole API down
  // with it; for a few minutes without a limit, the warn line per request is the trace. A limit
  // of 1, yet all three pass: nothing was counted.
  it('lets requests through while Redis is down, with the default limit (fail open)', async () => {
    const log = captureLogger();
    const app = buildGateway(redis, { logger: log.logger });

    // Resolves once the Redis client has noticed Redis is gone (its first `error` event), so the
    // requests below really meet a Redis client that is offline.
    await stopRedis(container, redis);

    for (let i = 0; i < 3; i++) {
      await request(app).get('/api/v1/health').expect(200);
    }

    // One warn line per request, and the error in it is the real one from the Redis client, not
    // a fake from a test store. The gateway also writes its request lines into the same logger,
    // so only the rate-limit lines are picked out.
    const warnings = log
      .parsedLines()
      .filter((line) => line['msg'] === FAIL_OPEN_MESSAGE);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatchObject({
      level: 40,
      limiter: 'default',
      err: { type: 'ClientOfflineError' },
    });
  });

  it('answers 503 while Redis is down when the limiter fails closed', async () => {
    const app = buildLoginApp(redis);

    await stopRedis(container, redis);

    const res = await sendLogin(app, '203.0.113.1');

    // ADR 0006: the auth endpoints fail closed. Letting the login through, as the default limit
    // does in the test above, would allow unlimited password guesses until Redis is back.
    expect(res.status).toBe(503);
    expect(res.body.code).toBe(ErrorCode.RATE_LIMIT_UNAVAILABLE);
  });

  // The store runs its counting as a Lua script that Redis keeps in memory, and it calls the
  // script by its hash (`EVALSHA`). A restarted Redis has forgotten every script and answers
  // `NOSCRIPT`. `rate-limit-redis` then loads the script again and retries. Without that, every
  // request after a Redis restart would fail: the default limit would stay open (no limit at
  // all) and the closed ones would answer 503 until the gateway itself was restarted.
  it('counts again after a Redis restart, when its Lua script is gone', async () => {
    const app = buildGateway(redis);

    // The first request loads the script into this Redis and counts 1 of 1.
    await request(app).get('/api/v1/health').expect(200);

    // Kept for `restartRedis`, which brings Redis back on this same port, so the Redis client's
    // URL stays right.
    const port = container.getPort();
    await stopRedis(container, redis);
    // Resolves once the Redis client has reconnected by itself (its `ready` event).
    restarted = await restartRedis(port, redis);

    // The new Redis is empty: no script, and no count either (without persistence, a restart
    // loses every key). So the count starts again from 0: the first request passes, and the
    // second is over the limit, which proves the script runs again.
    await request(app).get('/api/v1/health').expect(200);
    const res = await request(app).get('/api/v1/health');

    expect(res.status).toBe(429);
  });
});
