import { parseSetCookie } from 'cookie';
import express from 'express';
import request, { type Response } from 'supertest';
import { ErrorCode } from '@blog/contracts';
import { errorHandler, ServiceUnavailableError } from '@blog/http';
import { captureLogger } from '@blog/observability/testing';
import type { AuthService } from '../auth/auth.service.ts';
import { enforceSession } from './enforce-session.ts';
import type { SessionCheck } from './load-session.ts';
import type { Session } from './session.schema.ts';
import type { SessionStore } from './session-store.ts';

// Real requests to a small app, so the tests see what a browser would get: the status and the cookies.
// `loadSession` is replaced by one line that writes the result a test needs.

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

const ACTIVE: SessionCheck = {
  status: 'active',
  sessionId: 'session-id-1',
  session: SESSION,
};
const BROKEN: SessionCheck = { status: 'broken', sessionId: 'session-id-1' };
const REDIS_DOWN = new ServiceUnavailableError(ErrorCode.AUTH_UNAVAILABLE);
const UNKNOWN: SessionCheck = { status: 'unknown', error: REDIS_DOWN };

function buildApp(sessionCheck: SessionCheck | undefined) {
  const log = captureLogger();
  const logout = vi.fn<AuthService['logout']>().mockResolvedValue(undefined);
  const touch = vi.fn<SessionStore['touch']>().mockResolvedValue(true);

  const app = express();
  app.use((req, _res, next) => {
    req.sessionCheck = sessionCheck;
    next();
  });
  app.use(
    enforceSession({
      authService: { logout },
      sessionStore: { touch },
      logger: log.logger,
    }),
  );
  // The route answers with the status that it sees, so a test can check what later routes get.
  app.all('/thing', (req, res) => {
    res.json({ seen: req.sessionCheck?.status });
  });
  app.use(errorHandler());

  return { app, logout, touch, log };
}

/** The names of the cookies that an answer clears. */
function readClearedCookies(res: Response) {
  const headers = (res.headers['set-cookie'] ?? []) as unknown as string[];
  // A cleared cookie is empty: `__Host-sid=; Path=/; Expires=...`.
  return headers
    .map((header) => parseSetCookie(header))
    .filter((cookie) => cookie.value === '')
    .map((cookie) => cookie.name);
}

const BOTH_COOKIES = ['__Host-sid', '__Host-csrf'];

describe('enforceSession', () => {
  it('fails with a 500 if the session was never loaded', async () => {
    const { app } = buildApp(undefined);

    const res = await request(app).get('/thing');

    // Going on would mean that nothing is checked, and nobody would notice.
    expect(res.status).toBe(500);
  });

  it.each(['get', 'post'] as const)(
    'lets an anonymous %s through',
    async (method) => {
      const { app, logout, touch } = buildApp({ status: 'anonymous' });

      const res = await request(app)[method]('/thing');

      // Without a login, there is no CSRF value to ask for, and no session to extend or end.
      expect(res.body).toEqual({ seen: 'anonymous' });
      expect(logout).not.toHaveBeenCalled();
      expect(touch).not.toHaveBeenCalled();
    },
  );

  describe('with an active session', () => {
    it('extends the session on a read, without asking for the CSRF header', async () => {
      const { app, touch } = buildApp(ACTIVE);

      const res = await request(app).get('/thing');

      expect(res.body).toEqual({ seen: 'active' });
      expect(touch).toHaveBeenCalledExactlyOnceWith('session-id-1', SESSION);
      // Only `user-info` and `heartbeat` will send the cookies again. If every answer did, a slow one
      // could arrive after a logout and bring the old cookies back.
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it.each(['post', 'put', 'patch', 'delete'] as const)(
      'accepts a %s with the right CSRF header',
      async (method) => {
        const { app, touch } = buildApp(ACTIVE);

        const write = request(app)[method]('/thing');
        const res = await write.set('X-CSRF-Token', 'csrf-1');

        expect(res.body).toEqual({ seen: 'active' });
        expect(touch).toHaveBeenCalledOnce();
      },
    );

    it.each([
      { name: 'no', header: undefined },
      { name: 'an empty', header: '' },
      { name: 'a wrong', header: 'csrf-2' },
    ])('refuses a write with $name CSRF header', async ({ header }) => {
      const { app, logout, touch } = buildApp(ACTIVE);

      const post = request(app).post('/thing');
      if (header !== undefined) {
        post.set('X-CSRF-Token', header);
      }
      const res = await post;

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('CSRF_TOKEN_INVALID');
      // The user stays logged in, but the refused request doesn't keep the session alive.
      expect(logout).not.toHaveBeenCalled();
      expect(readClearedCookies(res)).toEqual([]);
      expect(touch).not.toHaveBeenCalled();
    });

    it('answers 401 if the session has ended in the meantime', async () => {
      const { app, touch } = buildApp(ACTIVE);
      // The session was there in `loadSession`, and then Ann logged out in another tab.
      touch.mockResolvedValue(false);

      const res = await request(app).get('/thing');

      expect(res.status).toBe(401);
      expect(res.body.code).toBe('AUTH_SESSION_INVALIDATED');
      expect(readClearedCookies(res)).toEqual(BOTH_COOKIES);
    });
  });

  describe('with a broken session', () => {
    it.each(['get', 'post'] as const)(
      'ends the session on a %s and clears both cookies',
      async (method) => {
        const { app, logout } = buildApp(BROKEN);

        const res = await request(app)[method]('/thing');

        // This finishes a logout that had no network.
        expect(logout).toHaveBeenCalledExactlyOnceWith('session-id-1');
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('AUTH_SESSION_INVALIDATED');
        expect(readClearedCookies(res)).toEqual(BOTH_COOKIES);
      },
    );

    it('has nothing to end if only the CSRF cookie was sent', async () => {
      const { app, logout } = buildApp({
        status: 'broken',
        sessionId: undefined,
      });

      const res = await request(app).get('/thing');

      expect(logout).not.toHaveBeenCalled();
      expect(res.status).toBe(401);
      expect(readClearedCookies(res)).toEqual(BOTH_COOKIES);
    });

    it('does not hide a bug in the logout', async () => {
      const { app, logout } = buildApp(BROKEN);
      logout.mockRejectedValue(new TypeError('a bug'));

      const res = await request(app).get('/thing');

      // As a 401 with cleared cookies, it would look like a logout, but the session may still exist.
      expect(res.status).toBe(500);
      expect(readClearedCookies(res)).toEqual([]);
    });
  });

  // Redis can be down from the start, or fail in the middle of the check. The result must be the same.
  describe.each([
    { name: 'before the check', sessionCheck: UNKNOWN },
    { name: 'while a session is extended', sessionCheck: ACTIVE },
    { name: 'while a session is ended', sessionCheck: BROKEN },
  ])('when Redis goes down $name', ({ sessionCheck }) => {
    function buildAppWithoutRedis() {
      const result = buildApp(sessionCheck);
      result.touch.mockRejectedValue(REDIS_DOWN);
      result.logout.mockRejectedValue(REDIS_DOWN);
      return result;
    }

    it('lets a read through and says that the session is unknown', async () => {
      const { app, log } = buildAppWithoutRedis();

      const res = await request(app).get('/thing');

      // Not `active`: a route that needs a login must not trust a session that we couldn't check.
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ seen: 'unknown' });
      // The session may still exist, so the browser must keep its cookies.
      expect(readClearedCookies(res)).toEqual([]);
      // 40 is pino's number for `warn`.
      expect(log.onlyLine()).toMatchObject({
        level: 40,
        msg: 'Session not checked, Redis unavailable',
      });
    });

    it('refuses a write with a 503', async () => {
      const { app } = buildAppWithoutRedis();

      const res = await request(app)
        .post('/thing')
        .set('X-CSRF-Token', 'csrf-1');

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('AUTH_UNAVAILABLE');
      expect(readClearedCookies(res)).toEqual([]);
    });
  });
});
