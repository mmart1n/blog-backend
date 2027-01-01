import { randomBytes } from 'node:crypto';
import type { StartedRedisContainer } from '@testcontainers/redis';
import { parseSetCookie } from 'cookie';
import request, { type Response } from 'supertest';
import {
  restartRedis,
  startRedis,
  stopRedis,
} from '@blog/integration-test-helpers';
import { captureLogger } from '@blog/observability/testing';
import { createRedisClient, type RedisClient } from '@blog/redis';
import { createApp, type AppOptions } from '../app.ts';
import type { Cognito } from '../auth/cognito.ts';
import { createRedisStore } from '../rate-limit/rate-limiter.ts';
import { createSessionEncryption } from './session-encryption.ts';
import { hashSessionId } from './session-id.ts';
import { createSessionStore, type SessionStore } from './session-store.ts';

// The session check through the whole gateway, with a real Redis. The unit tests replace the session
// store, so they can't show what really happens to a session in Redis, or what the Redis client does
// during a real outage.
//
// Cognito is a stand-in: after the login, the check only needs it to cancel a refresh token, and
// `login.integration.spec.ts` tests that with a real one.
//
// Needs Docker: run with `npm run test:integration`.

const TEST_ORIGIN = 'https://localhost';
const DAY_IN_S = 24 * 60 * 60;

describe('session check', () => {
  let redisContainer: StartedRedisContainer;
  let redis: RedisClient;
  let sessionStore: SessionStore;

  const log = captureLogger();
  const revokeToken = vi.fn<Cognito['revokeToken']>();

  beforeAll(async () => {
    redisContainer = await startRedis();
    redis = createRedisClient({
      url: redisContainer.getConnectionUrl(),
      name: 'gateway',
      logger: log.logger,
    });
    await redis.connect();
    sessionStore = createSessionStore({
      redis,
      encryption: createSessionEncryption(randomBytes(32)),
      logger: log.logger,
    });
  });

  beforeEach(async () => {
    // No sessions and no request counts of an earlier test.
    await redis.flushDb();
    log.clear();
    revokeToken.mockReset().mockResolvedValue(undefined);
  });

  // `?.`: if the container did not start, a second error here would hide the real one.
  afterAll(async () => {
    redis?.destroy();
    await redisContainer?.stop();
  });

  function buildGateway(options: Partial<AppOptions> = {}) {
    return createApp({
      logger: log.logger,
      cognito: {
        register: () => Promise.resolve(),
        confirm: () => Promise.resolve(),
        resendCode: () => Promise.resolve(),
        login: () => Promise.reject(new Error('Not used in these tests')),
        revokeToken,
        shutdown: () => undefined,
      },
      sessionStore,
      allowedOrigins: [TEST_ORIGIN],
      corsOrigins: [],
      rateLimitStore: (name) => createRedisStore(redis, name),
      rateLimitDefaultPerMinute: 1000,
      ...options,
    });
  }

  /** Stores a session, as a login does, and returns what the browser would get. */
  async function logIn(userId = 'ann') {
    const { sessionId, csrfToken } = await sessionStore.create({
      userId,
      email: `${userId}@example.com`,
      givenName: userId,
      familyName: 'Lee',
      role: 'user',
      accessToken: `access-token-${userId}`,
      refreshToken: `refresh-token-${userId}`,
      rememberMe: false,
    });
    return {
      sessionId,
      csrfToken,
      key: `session:${hashSessionId(sessionId)}`,
      sidCookie: `__Host-sid=${sessionId}`,
      csrfCookie: `__Host-csrf=${csrfToken}`,
      bothCookies: `__Host-sid=${sessionId}; __Host-csrf=${csrfToken}`,
    };
  }

  function getUserInfo(app: ReturnType<typeof buildGateway>, cookie: string) {
    return request(app).get('/api/v1/auth/user-info').set('Cookie', cookie);
  }

  function sendHeartbeat(
    app: ReturnType<typeof buildGateway>,
    cookie: string,
    csrfToken: string,
  ) {
    return request(app)
      .post('/api/v1/auth/heartbeat')
      .set('Origin', TEST_ORIGIN)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken);
  }

  /** The names of the cookies that an answer clears. */
  function readClearedCookies(res: Response) {
    // A list, although the types say `string`: each cookie has its own `Set-Cookie` header.
    const headers = (res.headers['set-cookie'] ?? []) as unknown as string[];
    return headers
      .map((header) => parseSetCookie(header))
      .filter((cookie) => cookie.value === '')
      .map((cookie) => cookie.name);
  }

  const BOTH_NAMES = ['__Host-sid', '__Host-csrf'];

  it('starts the idle time again with every accepted request', async () => {
    const ann = await logIn();
    // As if Ann had done nothing for almost 24 hours.
    await redis.expire(ann.key, 100);

    const res = await getUserInfo(buildGateway(), ann.bothCookies);

    expect(res.body.user.givenName).toBe('ann');
    // A few seconds less than a day is fine, the test itself takes time.
    expect(await redis.ttl(ann.key)).toBeGreaterThan(DAY_IN_S - 60);
  });

  it('does not extend the session for a wrong CSRF header', async () => {
    const ann = await logIn();
    await redis.expire(ann.key, 100);

    const res = await sendHeartbeat(buildGateway(), ann.bothCookies, 'wrong');

    expect(res.status).toBe(403);
    // The session is still there, but it still ends at the same time.
    const ttl = await redis.ttl(ann.key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(100);
  });

  it('finishes a logout that had no network', async () => {
    const phone = await logIn();
    const laptop = await logIn();

    // Angular could only delete the CSRF cookie on the phone.
    const res = await getUserInfo(buildGateway(), phone.sidCookie);

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('AUTH_SESSION_INVALIDATED');
    expect(readClearedCookies(res)).toEqual(BOTH_NAMES);
    expect(revokeToken).toHaveBeenCalledExactlyOnceWith('refresh-token-ann');
    // The phone is gone from Redis, also from Ann's list. The laptop stays logged in.
    expect(await redis.exists(phone.key)).toBe(0);
    expect(await redis.exists(laptop.key)).toBe(1);
    expect(await redis.sMembers('user-sessions:ann')).toEqual([
      hashSessionId(laptop.sessionId),
    ]);
  });

  it('ends a session only once for many requests at the same time', async () => {
    const ann = await logIn();
    const app = buildGateway();

    // A page often sends several requests at once, and after a logout without a network, all of them
    // arrive with only one cookie.
    const answers = await Promise.all(
      Array.from({ length: 5 }, () => getUserInfo(app, ann.sidCookie)),
    );

    expect(answers.map((res) => res.status)).toEqual(Array(5).fill(401));
    // Redis gives the session to only one of them (`GETDEL`), so Cognito is asked once.
    expect(revokeToken).toHaveBeenCalledOnce();
  });

  it('does not bring a session back that ends during a request', async () => {
    const ann = await logIn();
    const app = buildGateway({
      sessionStore: {
        ...sessionStore,
        // The worst moment: this request has already found the session, and before it extends it, Ann
        // logs out in another tab.
        touch: async (sessionId, session) => {
          await sessionStore.delete(sessionId);
          return sessionStore.touch(sessionId, session);
        },
      },
    });

    const res = await getUserInfo(app, ann.bothCookies);

    // If the session were written again here, Ann would be logged in although she has logged out.
    expect(await redis.exists(ann.key)).toBe(0);
    expect(res.status).toBe(401);
    expect(readClearedCookies(res)).toEqual(BOTH_NAMES);
  });

  it('counts two users behind one IP address separately, on all instances', async () => {
    const ann = await logIn('ann');
    const bob = await logIn('bob');
    // Two gateways with the same Redis, as in production.
    const first = buildGateway({ rateLimitDefaultPerMinute: 1 });
    const second = buildGateway({ rateLimitDefaultPerMinute: 1 });

    await getUserInfo(first, ann.bothCookies).expect(200);

    // Ann has used up her limit, whichever instance she reaches.
    await getUserInfo(second, ann.bothCookies).expect(429);
    await getUserInfo(second, bob.bothCookies).expect(200);
  });

  it('writes no secret into the log', async () => {
    const ann = await logIn();
    const app = buildGateway();

    await sendHeartbeat(app, ann.bothCookies, ann.csrfToken).expect(204);
    await sendHeartbeat(app, ann.bothCookies, 'wrong').expect(403);
    await getUserInfo(app, ann.sidCookie).expect(401);

    // First make sure that the lines are there.
    expect(log.output()).toContain('/api/v1/auth/heartbeat');
    expect(log.output()).toContain('User logged out');
    for (const secret of [
      ann.sessionId,
      ann.csrfToken,
      'access-token-ann',
      'refresh-token-ann',
      'ann@example.com',
    ]) {
      expect(log.output()).not.toContain(secret);
    }
  });

  it('never says "not logged in" while Redis is down', async () => {
    const ann = await logIn();
    const app = buildGateway();
    // No route here, so a 404 means that the request got past the session check, as it would for a
    // post that everyone may read.
    const read = (cookie: string) =>
      request(app).get('/api/v1/nothing').set('Cookie', cookie);
    const port = redisContainer.getPort();
    await stopRedis(redisContainer, redis);

    // Ann may still be logged in, and with only the session cookie, her logout is not finished yet. So
    // the cookies stay in all of these, and a later request can go on with them.
    for (const cookie of [ann.bothCookies, ann.sidCookie]) {
      const publicRead = await read(cookie);
      const userInfo = await getUserInfo(app, cookie);
      const write = await sendHeartbeat(app, cookie, ann.csrfToken);

      expect(publicRead.status).toBe(404);
      expect(userInfo.status).toBe(503);
      expect(write.status).toBe(503);
      for (const res of [publicRead, userInfo, write]) {
        expect(res.headers['set-cookie']).toBeUndefined();
      }
    }

    // These two need no Redis. Without the session id, there is no session that could still exist.
    const onlyCsrf = await read(ann.csrfCookie);
    expect(onlyCsrf.status).toBe(401);
    expect(readClearedCookies(onlyCsrf)).toEqual(BOTH_NAMES);
    const anonymous = await request(app).get('/api/v1/auth/user-info');
    expect(anonymous.body).toEqual({ user: null });

    // The same gateway goes on without a restart. The new Redis is empty, so Ann logs in again.
    redisContainer = await restartRedis(port, redis);
    const again = await logIn();
    await getUserInfo(app, again.bothCookies).expect(200);
  });
});
