import { randomBytes } from 'node:crypto';
import { captureLogger } from '@blog/observability/testing';
import type { RedisClient } from '@blog/redis';
import { createSessionEncryption } from './session-encryption.ts';
import { hashSessionId } from './session-id.ts';
import { createSessionStore } from './session-store.ts';
import type { Session } from './session.schema.ts';

// These tests use a fake Redis: an object with the same functions, whose answers each test chooses.
// So they need no Docker, and they can cause what is hard to cause with a real Redis, such as a
// damaged session. Whether our commands do the right thing in a real Redis is checked in
// `session-store.integration.spec.ts`.

const encryption = createSessionEncryption(randomBytes(32));

const input = {
  userId: 'ann-id',
  email: 'ann@example.com',
  givenName: 'Ann',
  familyName: 'Smith',
  role: 'user' as const,
  accessToken: 'secret-access-token',
  refreshToken: 'secret-refresh-token',
  rememberMe: false,
};

const session: Session = {
  ...input,
  csrfToken: 'csrf-value',
  createdAt: Date.now(),
};

function setup() {
  // The commands between `multi()` and `exec()`. Each one returns the same object, as in the real
  // Redis client, so that the next call can be attached to it.
  const block = {
    set: vi.fn().mockReturnThis(),
    sAdd: vi.fn().mockReturnThis(),
    expire: vi.fn().mockReturnThis(),
    del: vi.fn().mockReturnThis(),
    sRem: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue(['OK', 1, 1]),
  };
  // Without other instructions, this Redis is empty and works.
  const redis = {
    get: vi.fn().mockResolvedValue(null),
    getDel: vi.fn().mockResolvedValue(null),
    expire: vi.fn().mockResolvedValue(1),
    sMembers: vi.fn().mockResolvedValue([]),
    exists: vi.fn().mockResolvedValue(1),
    sRem: vi.fn().mockResolvedValue(1),
    multi: vi.fn(() => block),
  };
  const log = captureLogger();
  const store = createSessionStore({
    // The fake has only the functions that the store uses, so TypeScript doesn't accept it as a whole
    // Redis client. `as unknown as` tells it to trust us.
    redis: redis as unknown as RedisClient,
    encryption,
    logger: log.logger,
  });

  return { store, redis, block, log };
}

describe('create', () => {
  it('stores the session under the hash of its id', async () => {
    const { store, block } = setup();

    const { sessionId } = await store.create(input);

    // Never the id itself. Whoever sees the keys in Redis could put it into a cookie and be Ann.
    const hash = hashSessionId(sessionId);
    expect(block.set).toHaveBeenCalledWith(
      `session:${hash}`,
      expect.any(String),
      { expiration: { type: 'EX', value: 86_400 } },
    );
    expect(block.sAdd).toHaveBeenCalledWith('user-sessions:ann-id', hash);
    expect(block.expire).toHaveBeenCalledWith(
      'user-sessions:ann-id',
      31_536_000,
    );
  });

  it('stores the whole session, and only encrypted', async () => {
    const { store, redis, block } = setup();

    const { sessionId, csrfToken } = await store.create(input);
    const stored = block.set.mock.calls[0]?.[1];

    // Written as normal text, the value would start with `{` and contain the field names.
    expect(stored).not.toContain('accessToken');

    // `find` can read what `create` has stored, and nothing is lost on the way.
    redis.get.mockResolvedValue(stored);
    await expect(store.find(sessionId)).resolves.toEqual({
      ...input,
      csrfToken,
      createdAt: expect.any(Number),
    });
  });

  it('removes only the hashes of expired sessions from the user set', async () => {
    const { store, redis } = setup();
    redis.sMembers.mockResolvedValue(['phone', 'old', 'laptop']);
    redis.exists.mockImplementation(async (key: string) =>
      key === 'session:old' ? 0 : 1,
    );

    await store.create(input);

    // If a living session were removed here, "log out everywhere" would miss that device.
    expect(redis.sRem).toHaveBeenCalledExactlyOnceWith('user-sessions:ann-id', [
      'old',
    ]);
  });

  it('removes nothing if no session has expired', async () => {
    const { store, redis } = setup();

    await store.create(input);

    // The first login of a user. Redis refuses `SREM` with an empty list, so nobody could log in.
    expect(redis.sRem).not.toHaveBeenCalled();
  });
});

describe('find', () => {
  it('returns undefined for an unknown id, without a log line', async () => {
    const { store, log } = setup();

    await expect(store.find('unknown')).resolves.toBeUndefined();

    // An expired session is normal. A warning for each one would hide the real problems.
    expect(log.lines).toHaveLength(0);
  });

  it.each([
    { what: 'was damaged', stored: () => 'damaged' },
    {
      what: 'was encrypted with another key',
      stored: (hash: string) =>
        createSessionEncryption(randomBytes(32)).encrypt(
          JSON.stringify(session),
          hash,
        ),
    },
    {
      what: 'is not JSON',
      stored: (hash: string) => encryption.encrypt('secret-text', hash),
    },
    {
      what: 'has a missing field',
      stored: (hash: string) =>
        encryption.encrypt(
          JSON.stringify({ ...session, refreshToken: undefined }),
          hash,
        ),
    },
  ])('treats a session that $what as missing', async ({ stored }) => {
    const { store, redis, log } = setup();
    redis.get.mockResolvedValue(stored(hashSessionId('some-id')));

    // Not an error: the user would get a 500 on every request until the session expires.
    await expect(store.find('some-id')).resolves.toBeUndefined();

    // Level 40 is pino's `warn`.
    expect(log.onlyLine()).toMatchObject({
      level: 40,
      msg: 'Stored session could not be read, treating it as missing',
    });
    // The error of `JSON.parse` contains the start of the text. All our secrets here start with
    // `secret`, so this fails if somebody adds the error to the log line.
    expect(log.output()).not.toContain('secret');
  });
});

describe('touch', () => {
  it.each([
    { what: 'exists', answer: 1, expected: true },
    { what: 'is gone', answer: 0, expected: false },
  ])('returns $expected if the session $what', async ({ answer, expected }) => {
    const { store, redis } = setup();
    redis.expire.mockResolvedValue(answer);

    await expect(store.touch('some-id', session)).resolves.toBe(expected);

    expect(redis.expire).toHaveBeenCalledWith(
      `session:${hashSessionId('some-id')}`,
      86_400,
    );
  });
});

describe('delete', () => {
  it('deletes the session, returns it and takes its hash out of the user set', async () => {
    const { store, redis } = setup();
    const hash = hashSessionId('some-id');
    redis.getDel.mockResolvedValue(
      encryption.encrypt(JSON.stringify(session), hash),
    );

    // The logout needs the refresh token in it. This is the last chance to get it, because the
    // session no longer exists in Redis.
    await expect(store.delete('some-id')).resolves.toEqual(session);

    expect(redis.getDel).toHaveBeenCalledWith(`session:${hash}`);
    // The user id was only inside the session, so this also shows that the session was read.
    expect(redis.sRem).toHaveBeenCalledExactlyOnceWith(
      'user-sessions:ann-id',
      hash,
    );
  });

  it('still returns the session if its hash could not be taken out of the user set', async () => {
    const { store, redis, log } = setup();
    const hash = hashSessionId('some-id');
    redis.getDel.mockResolvedValue(
      encryption.encrypt(JSON.stringify(session), hash),
    );
    // Redis deletes the session, and then the connection breaks.
    redis.sRem.mockRejectedValue(new Error('Socket closed'));

    // The user is logged out, so this is not an error for them. And the logout needs the session: the
    // refresh token in it must still be cancelled at Cognito. With a 503, the token would be lost,
    // because a second logout finds no session.
    await expect(store.delete('some-id')).resolves.toEqual(session);

    // 40 is `warn`: nothing is broken for the user, but we want to know about it.
    expect(log.onlyLine()).toMatchObject({
      level: 40,
      msg: 'Session hash could not be removed at logout',
    });
    // The log line has the error in it, but nothing from the session.
    expect(log.output()).not.toContain(session.refreshToken);
  });

  it('does nothing for an unknown id', async () => {
    const { store, redis, log } = setup();

    // Someone who logs out in two tabs sends the second logout for a session that is gone. They are
    // logged out, as they wanted, so it must not be an error.
    await expect(store.delete('unknown')).resolves.toBeUndefined();

    expect(redis.sRem).not.toHaveBeenCalled();
    expect(log.lines).toHaveLength(0);
  });

  it('also deletes a session that can not be read', async () => {
    const { store, redis, log } = setup();
    redis.getDel.mockResolvedValue('damaged');

    // `GETDEL` has deleted it already. Only the hash stays in the set, because we don't know the user.
    await expect(store.delete('some-id')).resolves.toBeUndefined();

    expect(redis.sRem).not.toHaveBeenCalled();
    expect(log.onlyLine()).toMatchObject({
      level: 40,
      msg: 'Stored session could not be read, treating it as missing',
    });
  });
});

describe('deleteAllForUser', () => {
  it('deletes the sessions by key and takes their hashes out of the set', async () => {
    const { store, redis, block } = setup();
    redis.sMembers.mockResolvedValue(['phone', 'laptop']);

    await store.deleteAllForUser('ann-id');

    // `del` needs keys, `sRem` needs hashes. With hashes, `del` would delete nothing and give no
    // error: every device would stay logged in, also the one of a thief.
    //
    // "Exactly once" also shows that the set itself is not deleted. A login at the same moment would
    // be lost from it.
    expect(block.del).toHaveBeenCalledExactlyOnceWith([
      'session:phone',
      'session:laptop',
    ]);
    expect(block.sRem).toHaveBeenCalledExactlyOnceWith('user-sessions:ann-id', [
      'phone',
      'laptop',
    ]);
    // Without `exec`, the commands are only collected and never sent.
    expect(block.exec).toHaveBeenCalledOnce();
  });

  it('sends nothing if the user has no sessions', async () => {
    const { store, redis } = setup();

    // Redis refuses `DEL` and `SREM` with an empty list. A password reset by someone who is not
    // logged in anywhere would fail.
    await expect(store.deleteAllForUser('ann-id')).resolves.toBeUndefined();

    expect(redis.multi).not.toHaveBeenCalled();
  });
});

describe('when Redis is down', () => {
  it.each([
    {
      name: 'create',
      run: (store: ReturnType<typeof setup>['store']) => store.create(input),
    },
    {
      name: 'find',
      run: (store: ReturnType<typeof setup>['store']) => store.find('some-id'),
    },
    {
      name: 'touch',
      run: (store: ReturnType<typeof setup>['store']) =>
        store.touch('some-id', session),
    },
    {
      name: 'delete',
      run: (store: ReturnType<typeof setup>['store']) =>
        store.delete('some-id'),
    },
    {
      name: 'deleteAllForUser',
      run: (store: ReturnType<typeof setup>['store']) =>
        store.deleteAllForUser('ann-id'),
    },
  ])('$name fails with our 503', async ({ run }) => {
    const { store, redis } = setup();
    const outage = new Error('The client is offline');
    redis.sMembers.mockRejectedValue(outage);
    redis.get.mockRejectedValue(outage);
    redis.getDel.mockRejectedValue(outage);
    redis.expire.mockRejectedValue(outage);

    // Above all, `find` must not return `undefined` here. That would mean "not logged in", and a short
    // outage would log out everyone. `cause` keeps the real reason for the log.
    await expect(run(store)).rejects.toMatchObject({
      status: 503,
      code: 'AUTH_UNAVAILABLE',
      cause: outage,
    });
  });

  it('create fails if the session could not be stored', async () => {
    const { store, block } = setup();
    // The connection breaks at the last step, after the cleaning has worked.
    block.exec.mockRejectedValue(new Error('Socket closed'));

    // If `create` ignored this, the user would get cookies for a session that may not exist.
    await expect(store.create(input)).rejects.toMatchObject({
      status: 503,
      code: 'AUTH_UNAVAILABLE',
    });
  });
});
