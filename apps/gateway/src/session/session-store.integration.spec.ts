import { randomBytes } from 'node:crypto';
import type { StartedRedisContainer } from '@testcontainers/redis';
import {
  restartRedis,
  startRedis,
  stopRedis,
} from '@blog/integration-test-helpers';
import { captureLogger } from '@blog/observability/testing';
import { createRedisClient, type RedisClient } from '@blog/redis';
import { createSessionEncryption } from './session-encryption.ts';
import { hashSessionId } from './session-id.ts';
import { createSessionStore, type SessionStore } from './session-store.ts';

// What the unit tests can't show. Their Redis is a fake that gives every answer we want, so a wrong
// key or a wrong command could still pass there. Here every command goes to a real Redis in Docker.
// Run with `npm run test:integration`.

const DAY_S = 86_400;
const DAY_MS = DAY_S * 1_000;

const ann = {
  userId: 'ann-id',
  email: 'ann@example.com',
  givenName: 'Ann',
  familyName: 'Smith',
  role: 'user' as const,
  accessToken: 'secret-access-token',
  refreshToken: 'secret-refresh-token',
  rememberMe: false,
};
const bob = { ...ann, userId: 'bob-id', email: 'bob@example.com' };

function buildRedisClient(container: StartedRedisContainer) {
  return createRedisClient({
    url: container.getConnectionUrl(),
    name: 'gateway',
    logger: captureLogger().logger,
  });
}

function buildStore(redis: RedisClient) {
  return createSessionStore({
    redis,
    encryption: createSessionEncryption(randomBytes(32)),
    logger: captureLogger().logger,
  });
}

function sessionKey(sessionId: string) {
  return `session:${hashSessionId(sessionId)}`;
}

/** Finds a session that must be there. `find` alone may return `undefined`, which `touch` refuses. */
async function findExisting(store: SessionStore, sessionId: string) {
  const session = await store.find(sessionId);
  if (session === undefined) {
    throw new Error('The test expected this session to exist');
  }
  return session;
}

describe('the session store against a real Redis', () => {
  let container: StartedRedisContainer;
  let redis: RedisClient;
  let store: SessionStore;

  beforeAll(async () => {
    container = await startRedis();
    redis = buildRedisClient(container);
    await redis.connect();
  });

  // `?.`: if the start failed (Docker not running), this would otherwise add a second, confusing
  // error after the real one.
  afterAll(async () => {
    redis?.destroy();
    await container?.stop();
  });

  // An empty Redis for each test, so that no test sees the sessions of another one.
  beforeEach(async () => {
    await redis.flushAll();
    store = buildStore(redis);
  });

  it('finds a session that it has created', async () => {
    const { sessionId, csrfToken } = await store.create(ann);

    await expect(store.find(sessionId)).resolves.toEqual({
      ...ann,
      csrfToken,
      createdAt: expect.any(Number),
    });
  });

  it('leaves nothing readable in Redis', async () => {
    const { sessionId, csrfToken } = await store.create(ann);

    // Everything that someone with access to Redis could see: all keys, the session and the set.
    const everything = [
      ...(await redis.keys('*')),
      await redis.get(sessionKey(sessionId)),
      ...(await redis.sMembers('user-sessions:ann-id')),
    ].join('\n');

    // First make sure that we have looked at the right place.
    expect(everything).toContain(sessionKey(sessionId));
    for (const secret of [sessionId, csrfToken, 'secret-', ann.email]) {
      expect(everything).not.toContain(secret);
    }
  });

  it.each([
    { rememberMe: false, days: 1 },
    { rememberMe: true, days: 30 },
  ])(
    'keeps an unused session for $days day(s) (remember me: $rememberMe)',
    async ({ rememberMe, days }) => {
      const { sessionId } = await store.create({ ...ann, rememberMe });

      // `TTL` tells how many seconds are left. A slow test run may take a few seconds off, so we check
      // a small range and not one exact number.
      const ttl = await redis.ttl(sessionKey(sessionId));
      expect(ttl).toBeGreaterThan(days * DAY_S - 60);
      expect(ttl).toBeLessThanOrEqual(days * DAY_S);

      // The set must live at least as long as any session in it. Otherwise "log out everywhere" could
      // not find that session anymore.
      const setTtl = await redis.ttl('user-sessions:ann-id');
      expect(setTtl).toBeGreaterThan(365 * DAY_S - 60);
    },
  );

  it('starts the idle time again with touch', async () => {
    const { sessionId } = await store.create(ann);
    const session = await findExisting(store, sessionId);
    // As if the session had not been used for almost a day.
    await redis.expire(sessionKey(sessionId), 100);

    await expect(store.touch(sessionId, session)).resolves.toBe(true);

    const ttl = await redis.ttl(sessionKey(sessionId));
    expect(ttl).toBeGreaterThan(DAY_S - 60);
  });

  it('never extends a session past 365 days after the login', async () => {
    const { sessionId } = await store.create({ ...ann, rememberMe: true });
    const session = await findExisting(store, sessionId);

    // As if the login was 364 days ago. "Remember me" would give 30 days, but only one is left. Without
    // this limit, a stolen session id could be used forever.
    await store.touch(sessionId, {
      ...session,
      createdAt: Date.now() - 364 * DAY_MS,
    });

    await expect(redis.ttl(sessionKey(sessionId))).resolves.toBeLessThanOrEqual(
      DAY_S,
    );
  });

  it('does not bring a deleted session back with touch', async () => {
    const { sessionId } = await store.create(ann);
    const session = await findExisting(store, sessionId);

    // Ann logs out in one tab, while a request from another tab has already read the session.
    await store.delete(sessionId);

    await expect(store.touch(sessionId, session)).resolves.toBe(false);
    await expect(store.find(sessionId)).resolves.toBeUndefined();
  });

  it('forgets an expired session at the next login, and keeps the other devices', async () => {
    const phone = await store.create(ann);
    const laptop = await store.create(ann);
    // Let Redis itself delete the phone's session, as it does after 24 hours. Here after 1 ms.
    await redis.pExpire(sessionKey(phone.sessionId), 1);
    await vi.waitFor(async () => {
      expect(await store.find(phone.sessionId)).toBeUndefined();
    });

    const tablet = await store.create(ann);

    // Sorted, because a set has no order.
    const hashes = await redis.sMembers('user-sessions:ann-id');
    expect(hashes.sort()).toEqual(
      [laptop, tablet].map((login) => hashSessionId(login.sessionId)).sort(),
    );
  });

  it('refuses a session that was copied from another user', async () => {
    const annLogin = await store.create({ ...ann, role: 'admin' });
    const bobLogin = await store.create(bob);

    // The attack: Bob can write to Redis and copies the admin's session over his own. The encryption
    // is still intact, but the value only works under the key it was made for.
    await redis.copy(
      sessionKey(annLogin.sessionId),
      sessionKey(bobLogin.sessionId),
      { REPLACE: true },
    );

    await expect(store.find(bobLogin.sessionId)).resolves.toBeUndefined();
  });

  it('deletes one session and keeps the other devices logged in', async () => {
    const phone = await store.create(ann);
    const laptop = await store.create(ann);

    await store.delete(phone.sessionId);

    await expect(store.find(phone.sessionId)).resolves.toBeUndefined();
    await expect(store.find(laptop.sessionId)).resolves.toBeDefined();
    await expect(redis.sMembers('user-sessions:ann-id')).resolves.toEqual([
      hashSessionId(laptop.sessionId),
    ]);
  });

  it('deletes every session of one user, and none of another user', async () => {
    const phone = await store.create(ann);
    const laptop = await store.create(ann);
    const bobLogin = await store.create(bob);

    await store.deleteAllForUser('ann-id');

    await expect(store.find(phone.sessionId)).resolves.toBeUndefined();
    await expect(store.find(laptop.sessionId)).resolves.toBeUndefined();
    await expect(store.find(bobLogin.sessionId)).resolves.toBeDefined();
    // We never delete the set ourselves. Redis does it when the last hash is gone.
    await expect(redis.exists('user-sessions:ann-id')).resolves.toBe(0);
  });

  it('never loses a login that happens during "log out everywhere"', async () => {
    // Which of the two comes first is chance, so we try it 50 times. Both results are fine: the new
    // session was deleted too, or it still works. What must never happen is a session that works but
    // is not in the set, because the next "log out everywhere" could not end it.
    for (let round = 0; round < 50; round += 1) {
      await store.create(ann);

      const [login] = await Promise.all([
        store.create(ann),
        store.deleteAllForUser('ann-id'),
      ]);

      const works = await redis.exists(sessionKey(login.sessionId));
      const inSet = await redis.sIsMember(
        'user-sessions:ann-id',
        hashSessionId(login.sessionId),
      );
      expect(inSet).toBe(works);
    }
  });
});

describe('when Redis goes away and comes back', () => {
  let redis: RedisClient | undefined;
  let restarted: StartedRedisContainer | undefined;

  afterEach(async () => {
    redis?.destroy();
    await restarted?.stop();
  });

  it('fails every call with our 503, then works again by itself', async () => {
    const container = await startRedis();
    const port = container.getPort();
    // A local `const`, so TypeScript knows that it is set. `redis` is only for `afterEach`.
    const client = buildRedisClient(container);
    redis = client;
    await client.connect();
    const store = buildStore(client);
    const { sessionId } = await store.create(ann);
    const session = await findExisting(store, sessionId);

    await stopRedis(container, client);

    // Above all, `find` must not say "no such session". Everyone on the site would be logged out.
    const unavailable = { status: 503, code: 'AUTH_UNAVAILABLE' };
    await expect(store.create(ann)).rejects.toMatchObject(unavailable);
    await expect(store.find(sessionId)).rejects.toMatchObject(unavailable);
    await expect(store.touch(sessionId, session)).rejects.toMatchObject(
      unavailable,
    );
    await expect(store.delete(sessionId)).rejects.toMatchObject(unavailable);
    await expect(store.deleteAllForUser('ann-id')).rejects.toMatchObject(
      unavailable,
    );

    restarted = await restartRedis(port, client);

    // The new Redis is empty, so the old session is gone, and the user must log in again. That works
    // without a restart of the gateway.
    await expect(store.find(sessionId)).resolves.toBeUndefined();
    const newLogin = await store.create(ann);
    await expect(store.find(newLogin.sessionId)).resolves.toBeDefined();
  });
});
