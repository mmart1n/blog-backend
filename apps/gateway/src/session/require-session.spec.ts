import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { ErrorCode } from '@blog/contracts';
import { errorHandler, ServiceUnavailableError } from '@blog/http';
import type { SessionCheck } from './load-session.ts';
import { requireRole, requireSession } from './require-session.ts';
import type { Session } from './session.schema.ts';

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

function activeAs(role: Session['role']): SessionCheck {
  return {
    status: 'active',
    sessionId: 'session-id-1',
    session: { ...SESSION, role },
  };
}

/** Sends a request to a route that is protected by this middleware. */
function callRoute(
  middleware: RequestHandler,
  sessionCheck: SessionCheck | undefined,
) {
  const app = express();
  app.use((req, _res, next) => {
    req.sessionCheck = sessionCheck;
    next();
  });
  app.get('/protected', middleware, (_req, res) => {
    res.json({ ok: true });
  });
  app.use(errorHandler());
  return request(app).get('/protected');
}

// What both must do in the same way. `requireRole` is never used together with `requireSession`, so it
// must refuse all of these by itself.
describe.each([
  { name: 'requireSession', middleware: requireSession },
  { name: "requireRole('admin')", middleware: requireRole('admin') },
])('$name', ({ middleware }) => {
  it('asks an anonymous visitor to log in', async () => {
    const res = await callRoute(middleware, { status: 'anonymous' });

    // Not 403: after a login, the same request may work.
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('AUTH_REQUIRED');
  });

  it('answers 503 while Redis is down', async () => {
    const res = await callRoute(middleware, {
      status: 'unknown',
      error: new ServiceUnavailableError(ErrorCode.AUTH_UNAVAILABLE),
    });

    // A 401 would send a user to the login page who may still be logged in.
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('AUTH_UNAVAILABLE');
  });

  it.each<{ name: string; sessionCheck: SessionCheck | undefined }>([
    { name: 'the session was never loaded', sessionCheck: undefined },
    {
      name: 'a broken session was not stopped',
      sessionCheck: { status: 'broken', sessionId: 'session-id-1' },
    },
  ])('answers 500 if $name', async ({ sessionCheck }) => {
    const res = await callRoute(middleware, sessionCheck);

    // The route stands in the wrong place in `app.ts`. We must hear about it, and nobody may get in.
    expect(res.status).toBe(500);
  });

  it('lets the admin through', async () => {
    const res = await callRoute(middleware, activeAs('admin'));

    expect(res.status).toBe(200);
  });
});

describe('what a normal user may do', () => {
  it('passes requireSession', async () => {
    const res = await callRoute(requireSession, activeAs('user'));

    expect(res.status).toBe(200);
  });

  it("is refused by requireRole('admin')", async () => {
    const res = await callRoute(requireRole('admin'), activeAs('user'));

    // Not 401: logging in again would not help.
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('AUTH_ROLE_REQUIRED');
  });
});
