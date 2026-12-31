import type { Request, Response } from 'express';
import { ErrorCode } from '@blog/contracts';
import { ServiceUnavailableError } from '@blog/http';
import { isSameSecret, loadSession } from './load-session.ts';
import type { Session } from './session.schema.ts';
import type { SessionStore } from './session-store.ts';

// The session store is a stand-in here, so these tests need no Redis. They are about which of the
// four results a request gets.

const SESSION: Session = {
  userId: 'user-1',
  email: 'ann@example.com',
  givenName: 'Ann',
  familyName: 'Lee',
  role: 'user',
  csrfToken: 'csrf-1',
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
  rememberMe: true,
  createdAt: 1_800_000_000_000,
};

const BOTH_COOKIES = '__Host-sid=session-id-1; __Host-csrf=csrf-1';

function setup(cookie?: string) {
  const find = vi.fn<SessionStore['find']>().mockResolvedValue(SESSION);
  const next = vi.fn();
  // The middleware reads only the cookie header, so this is enough of a request.
  const req = { headers: { cookie } } as Request;
  const run = () => loadSession({ find })(req, {} as Response, next);

  return { find, next, req, run };
}

describe('loadSession', () => {
  it('finds the session of a request with both cookies', async () => {
    const { find, next, req, run } = setup(BOTH_COOKIES);

    await run();

    expect(find).toHaveBeenCalledExactlyOnceWith('session-id-1');
    expect(req.sessionCheck).toEqual({
      status: 'active',
      sessionId: 'session-id-1',
      session: SESSION,
    });
    // Without an argument: `next(something)` would mean an error.
    expect(next).toHaveBeenCalledExactlyOnceWith();
  });

  it.each([
    {
      name: 'no cookies',
      cookie: undefined,
      expected: { status: 'anonymous' },
    },
    {
      name: 'two empty cookies',
      cookie: '__Host-sid=; __Host-csrf=',
      expected: { status: 'anonymous' },
    },
    {
      name: 'only the session cookie',
      cookie: '__Host-sid=session-id-1',
      expected: { status: 'broken', sessionId: 'session-id-1' },
    },
    {
      name: 'an empty CSRF cookie',
      cookie: '__Host-sid=session-id-1; __Host-csrf=',
      expected: { status: 'broken', sessionId: 'session-id-1' },
    },
    {
      name: 'only the CSRF cookie',
      cookie: '__Host-csrf=csrf-1',
      expected: { status: 'broken', sessionId: undefined },
    },
  ])('needs no Redis for $name', async ({ cookie, expected }) => {
    const { find, next, req, run } = setup(cookie);

    await run();

    // Most visitors have no cookies, and reading posts must not cost a call to Redis each time.
    expect(find).not.toHaveBeenCalled();
    expect(req.sessionCheck).toEqual(expected);
    expect(next).toHaveBeenCalledExactlyOnceWith();
  });

  it('calls the login broken if there is no such session', async () => {
    const { find, next, req, run } = setup(BOTH_COOKIES);
    find.mockResolvedValue(undefined);

    await run();

    expect(req.sessionCheck).toEqual({
      status: 'broken',
      sessionId: 'session-id-1',
    });
    expect(next).toHaveBeenCalledExactlyOnceWith();
  });

  it.each([
    { name: 'of the same length', csrf: 'csrf-2' },
    // The comparison in Node throws for this one, which would be a 500 for a strange cookie.
    { name: 'of another length', csrf: 'x' },
  ])(
    'calls the login broken for a wrong CSRF cookie $name',
    async ({ csrf }) => {
      const { next, req, run } = setup(
        `__Host-sid=session-id-1; __Host-csrf=${csrf}`,
      );

      await run();

      expect(req.sessionCheck).toEqual({
        status: 'broken',
        sessionId: 'session-id-1',
      });
      expect(next).toHaveBeenCalledExactlyOnceWith();
    },
  );

  it('does not say "not logged in" while Redis is down', async () => {
    const { find, next, req, run } = setup(BOTH_COOKIES);
    const redisDown = new ServiceUnavailableError(ErrorCode.AUTH_UNAVAILABLE);
    find.mockRejectedValue(redisDown);

    await run();

    // As "broken", a short outage would log out everyone who is on the site. The error is kept for
    // the 503 that some routes will answer.
    expect(req.sessionCheck).toEqual({ status: 'unknown', error: redisDown });
    expect(next).toHaveBeenCalledExactlyOnceWith();
  });

  it('passes an unexpected error on', async () => {
    const { find, next, req, run } = setup(BOTH_COOKIES);
    const bug = new TypeError('a bug');
    find.mockRejectedValue(bug);

    // Express sends what an `async` middleware throws to the error middleware, which answers 500.
    await expect(run()).rejects.toBe(bug);
    expect(req.sessionCheck).toBeUndefined();
    expect(next).not.toHaveBeenCalled();
  });
});

describe('isSameSecret', () => {
  it.each([
    { expected: 'abc', actual: 'abc', same: true },
    { expected: 'abc', actual: 'abd', same: false },
    { expected: 'abc', actual: 'ab', same: false },
    { expected: 'abc', actual: '', same: false },
    // One character each, but `я` is two bytes long. Comparing the lengths of the texts instead of
    // the bytes would let this through to Node's comparison, which would throw.
    { expected: 'a', actual: 'я', same: false },
  ])(
    'answers $same for "$expected" and "$actual"',
    ({ expected, actual, same }) => {
      expect(isSameSecret(expected, actual)).toBe(same);
    },
  );
});
