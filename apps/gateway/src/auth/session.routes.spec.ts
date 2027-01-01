import { parseSetCookie } from 'cookie';
import express from 'express';
import request, { type Response } from 'supertest';
import { ErrorCode } from '@blog/contracts';
import { errorHandler, ServiceUnavailableError } from '@blog/http';
import type { SessionCheck } from '../session/load-session.ts';
import { sessionRoutes } from './session.routes.ts';

// The routes with their real controllers. What `loadSession` and `enforceSession` would find is
// written to the request by one line. The whole way, with cookies, is tested in `app.spec.ts`.

const ANONYMOUS: SessionCheck = { status: 'anonymous' };

const UNKNOWN: SessionCheck = {
  status: 'unknown',
  error: new ServiceUnavailableError(ErrorCode.AUTH_UNAVAILABLE),
};

function activeWith({ rememberMe }: { rememberMe: boolean }): SessionCheck {
  return {
    status: 'active',
    sessionId: 'session-id-1',
    session: {
      userId: 'user-1',
      email: 'ann@example.com',
      givenName: 'Ann',
      familyName: 'Lee',
      role: 'user',
      csrfToken: 'csrf-1',
      accessToken: 'access-token-1',
      refreshToken: 'refresh-token-1',
      rememberMe,
      createdAt: 1_800_000_000_000,
    },
  };
}

function buildApp(sessionCheck: SessionCheck) {
  const app = express();
  app.use((req, _res, next) => {
    req.sessionCheck = sessionCheck;
    next();
  });
  app.use(sessionRoutes());
  app.use(errorHandler());
  return app;
}

/** The cookies of an answer, without the attributes that `session-cookies.spec.ts` already tests. */
function readCookies(res: Response) {
  const headers = (res.headers['set-cookie'] ?? []) as unknown as string[];
  return headers.map((header) => {
    const { name, value, maxAge } = parseSetCookie(header);
    return { name, value, maxAge };
  });
}

const THIRTY_DAYS_IN_S = 30 * 24 * 60 * 60;

describe('GET /user-info', () => {
  it('returns the user, and nothing else from the session', async () => {
    const app = buildApp(activeWith({ rememberMe: true }));

    const res = await request(app).get('/user-info');

    expect(res.status).toBe(200);
    // `toEqual` fails for every field too many, so no token and no CSRF value can get out.
    expect(res.body).toEqual({
      user: {
        id: 'user-1',
        email: 'ann@example.com',
        givenName: 'Ann',
        familyName: 'Lee',
        role: 'user',
      },
    });
  });

  it('answers null for an anonymous visitor', async () => {
    const res = await request(buildApp(ANONYMOUS)).get('/user-info');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: null });
    expect(readCookies(res)).toEqual([]);
  });

  it('does not say "nobody" while Redis is down', async () => {
    const res = await request(buildApp(UNKNOWN)).get('/user-info');

    // With `user: null`, the page would show Ann as logged out during every short outage.
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('AUTH_UNAVAILABLE');
  });

  it.each([
    {
      name: 'a logged-in user',
      sessionCheck: activeWith({ rememberMe: true }),
    },
    { name: 'an anonymous visitor', sessionCheck: ANONYMOUS },
  ])('is never cached for $name', async ({ sessionCheck }) => {
    const res = await request(buildApp(sessionCheck)).get('/user-info');

    // Both ways are bad: a stranger sees Ann's name, or Ann still sees "nobody" after her login.
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('POST /heartbeat', () => {
  it('answers 204 without a body', async () => {
    const app = buildApp(activeWith({ rememberMe: true }));

    const res = await request(app).post('/heartbeat');

    expect(res.status).toBe(204);
    expect(res.text).toBe('');
  });

  it('needs a login', async () => {
    const res = await request(buildApp(ANONYMOUS)).post('/heartbeat');

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('AUTH_REQUIRED');
  });
});

describe('the cookies of both routes', () => {
  it.each([
    { method: 'get', path: '/user-info' },
    { method: 'post', path: '/heartbeat' },
  ] as const)('are sent again by $path', async ({ method, path }) => {
    const remembered = buildApp(activeWith({ rememberMe: true }));
    const notRemembered = buildApp(activeWith({ rememberMe: false }));

    // The same values as before. With new ones, another tab would still send the old CSRF value.
    // With "remember me", the 30 days start again.
    expect(readCookies(await request(remembered)[method](path))).toEqual([
      { name: '__Host-sid', value: 'session-id-1', maxAge: THIRTY_DAYS_IN_S },
      { name: '__Host-csrf', value: 'csrf-1', maxAge: THIRTY_DAYS_IN_S },
    ]);
    // Without it, the cookies must still end with the browser.
    expect(readCookies(await request(notRemembered)[method](path))).toEqual([
      { name: '__Host-sid', value: 'session-id-1', maxAge: undefined },
      { name: '__Host-csrf', value: 'csrf-1', maxAge: undefined },
    ]);
  });
});
