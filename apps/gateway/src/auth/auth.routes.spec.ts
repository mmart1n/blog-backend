import express from 'express';
import { MemoryStore } from 'express-rate-limit';
import request from 'supertest';
import { ErrorCode } from '@blog/contracts';
import { AppError, errorHandler, ServiceUnavailableError } from '@blog/http';
import { captureLogger } from '@blog/observability/testing';
import type { Session } from '../session/session.schema.ts';
import type { SessionStore } from '../session/session-store.ts';
import { authRoutes } from './auth.routes.ts';
import { createAuthService } from './auth.service.ts';

// The routes with their real limiters, schemas, controllers and service. Only Cognito and the session
// store are replaced, by functions that remember how they were called. What the real ones do is
// tested in `cognito.spec.ts` and `session-store.spec.ts`, and every rule of the schemas in
// `auth.schemas.spec.ts`.
//
// These are also the tests of `auth.controller.ts`, which has no spec file of its own. Called through
// its route, a controller shows what the visitor really gets, for example that an error it throws
// becomes a 503. With a hand-made `req` and `res`, we would only see which methods it called.

/**
 * One line per route: what a correct request looks like, and what must come out. The statuses and
 * limits are written out on purpose. Read from the code, they would agree with it even when a
 * number there is wrong.
 */
const ROUTES = [
  {
    path: '/register',
    method: 'register',
    body: {
      email: 'ann@example.com',
      password: 'Correct-horse-9',
      givenName: 'Ann',
      familyName: 'Lee',
    },
    status: 202,
    limit: 5,
  },
  {
    path: '/confirm',
    method: 'confirm',
    body: { email: 'ann@example.com', confirmationCode: '123456' },
    status: 204,
    limit: 5,
  },
  {
    path: '/resend-code',
    method: 'resendCode',
    body: { email: 'ann@example.com' },
    status: 202,
    limit: 3,
  },
] as const;

const LOGIN_ROUTE = {
  path: '/login',
  method: 'login',
  body: {
    email: 'ann@example.com',
    password: 'Correct-horse-9',
    rememberMe: false,
  },
  status: 200,
  limit: 5,
} as const;

// Login follows the same rules as the three above, except that its answer has a body. Logout is in
// neither list: it reads no body and has no limiters of its own.
const ROUTES_AND_LOGIN = [...ROUTES, LOGIN_ROUTE] as const;

/**
 * A small app with only the auth routes. Every call to the fake Cognito and the fake session store
 * succeeds.
 */
// Each test builds its own, so each one starts with empty counts. With one app for all of them, the
// sixth request in this file would get a 429.
function buildApp() {
  // Ann's session, as the store returns it when it is deleted.
  const session: Session = {
    userId: 'user-1',
    email: 'ann@example.com',
    givenName: 'Ann',
    familyName: 'Lee',
    role: 'user',
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    csrfToken: 'csrf-1',
    rememberMe: false,
    createdAt: Date.now(),
  };
  const sessionStore = {
    create: vi.fn<SessionStore['create']>(() =>
      Promise.resolve({ sessionId: 'session-id-1', csrfToken: 'csrf-1' }),
    ),
    delete: vi.fn<SessionStore['delete']>(() => Promise.resolve(session)),
    find: vi.fn<SessionStore['find']>(),
    touch: vi.fn<SessionStore['touch']>(),
    deleteAllForUser: vi.fn<SessionStore['deleteAllForUser']>(),
  };
  const cognito = {
    register: vi.fn(() => Promise.resolve()),
    confirm: vi.fn(() => Promise.resolve()),
    resendCode: vi.fn(() => Promise.resolve()),
    login: vi.fn(() =>
      Promise.resolve({
        userId: 'user-1',
        email: 'ann@example.com',
        givenName: 'Ann',
        familyName: 'Lee',
        // `as const`, or TypeScript sees any `string` here, and a role is only `admin` or `user`.
        role: 'user' as const,
        accessToken: 'access-token-1',
        refreshToken: 'refresh-token-1',
      }),
    ),
    revokeToken: vi.fn(() => Promise.resolve()),
    shutdown: vi.fn(),
  };
  const { logger } = captureLogger();
  const app = express();
  app.use(express.json());
  app.use(
    authRoutes({
      cognito,
      rateLimitStore: () => new MemoryStore(),
      logger,
      authService: createAuthService({ cognito, sessionStore, logger }),
    }),
  );
  app.use(errorHandler());

  return { app, cognito, sessionStore };
}

describe('auth routes', () => {
  // `text` is the raw body. Empty means the answer says nothing more than its status, so it can't
  // give away by accident whether the email is registered.
  it.each(ROUTES)(
    'POST $path calls Cognito and answers $status without a body',
    async ({ path, method, body, status }) => {
      const { app, cognito } = buildApp();

      const res = await request(app).post(path).send(body);

      expect(res.status).toBe(status);
      expect(res.text).toBe('');
      expect(cognito[method]).toHaveBeenCalledExactlyOnceWith(body);
    },
  );

  // The controller must pass on what `parseRequest` returns, not `req.body`. With `req.body`, Ann
  // could register as ` Ann@Example.com ` and then not find her account as `ann@example.com`.
  it.each(ROUTES_AND_LOGIN)(
    'POST $path gives Cognito the cleaned email',
    async ({ path, method, body }) => {
      const { app, cognito } = buildApp();

      await request(app)
        .post(path)
        .send({ ...body, email: ' Ann@Example.com ' });

      expect(cognito[method]).toHaveBeenCalledExactlyOnceWith(body);
    },
  );

  // One unknown field is enough to show that the route checks its body with a strict schema.
  // `role: 'admin'` is the classic try: hoping that some code passes every field on (mass
  // assignment).
  it.each(ROUTES_AND_LOGIN)(
    'POST $path refuses an unknown field before Cognito is called',
    async ({ path, method, body }) => {
      const { app, cognito } = buildApp();

      const res = await request(app)
        .post(path)
        .send({ ...body, role: 'admin' });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_FAILED');
      expect(cognito[method]).not.toHaveBeenCalled();
    },
  );
});

describe('POST /login', () => {
  it('answers with the user and sets the two cookies', async () => {
    const { app } = buildApp();

    const res = await request(app).post('/login').send(LOGIN_ROUTE.body);

    expect(res.status).toBe(200);
    // `toEqual` fails for every field too many. The tokens and the session id must not be in the
    // body: JavaScript can read the body, but not the `HttpOnly` cookie.
    expect(res.body).toEqual({
      user: {
        id: 'user-1',
        email: 'ann@example.com',
        givenName: 'Ann',
        familyName: 'Lee',
        role: 'user',
      },
    });
    // The attributes of the cookies are tested in `session-cookies.spec.ts`. Here only that each
    // value is in the right one: swapped, JavaScript could read the session id.
    expect(res.headers['set-cookie']).toEqual([
      expect.stringMatching(/^__Host-sid=session-id-1;/),
      expect.stringMatching(/^__Host-csrf=csrf-1;/),
    ]);
  });

  it.each([true, false])(
    'uses rememberMe = %s for the cookies and for the session',
    async (rememberMe) => {
      const { app, sessionStore } = buildApp();

      const res = await request(app)
        .post('/login')
        .send({ ...LOGIN_ROUTE.body, rememberMe });

      // Both must agree. If only the session lived 30 days, the browser would forget the cookies
      // when it closes, and the checkbox would do nothing.
      expect(sessionStore.create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ rememberMe }),
      );
      expect(String(res.headers['set-cookie']).includes('Max-Age')).toBe(
        rememberMe,
      );
    },
  );

  it('answers 401 and sets no cookies when Cognito refuses the login', async () => {
    const { app, cognito, sessionStore } = buildApp();
    cognito.login.mockRejectedValue(
      new AppError({ status: 401, code: ErrorCode.AUTH_CREDENTIALS_INVALID }),
    );

    const res = await request(app).post('/login').send(LOGIN_ROUTE.body);

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('AUTH_CREDENTIALS_INVALID');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(sessionStore.create).not.toHaveBeenCalled();
  });

  it('answers 503 and sets no cookies when the session can not be stored', async () => {
    const { app, sessionStore } = buildApp();
    sessionStore.create.mockRejectedValue(
      new ServiceUnavailableError(ErrorCode.AUTH_UNAVAILABLE),
    );

    const res = await request(app).post('/login').send(LOGIN_ROUTE.body);

    expect(res.status).toBe(503);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('POST /logout', () => {
  // How the browser is told to delete a cookie: empty, and expired in 1970.
  const CLEARED_COOKIES = [
    expect.stringMatching(/^__Host-sid=;.*Expires=Thu, 01 Jan 1970/),
    expect.stringMatching(/^__Host-csrf=;.*Expires=Thu, 01 Jan 1970/),
  ];

  it.each([
    { cookies: '__Host-sid=session-id-1; __Host-csrf=csrf-1' },
    // After an offline logout: Angular has already deleted the other cookie. If we asked for it, the
    // session could not be ended.
    { cookies: '__Host-sid=session-id-1' },
  ])(
    'ends the session and clears the cookies ($cookies)',
    async ({ cookies }) => {
      const { app, cognito, sessionStore } = buildApp();

      const res = await request(app).post('/logout').set('Cookie', cookies);

      expect(res.status).toBe(204);
      expect(sessionStore.delete).toHaveBeenCalledExactlyOnceWith(
        'session-id-1',
      );
      expect(cognito.revokeToken).toHaveBeenCalledExactlyOnceWith(
        'refresh-token-1',
      );
      expect(res.headers['set-cookie']).toEqual(CLEARED_COOKIES);
    },
  );

  it('answers 204 when the session has already ended', async () => {
    const { app, sessionStore } = buildApp();
    sessionStore.delete.mockResolvedValue(undefined);

    const res = await request(app)
      .post('/logout')
      .set('Cookie', '__Host-sid=session-id-1');

    // The old cookies must go here too, or the browser would send them forever.
    expect(res.status).toBe(204);
    expect(res.headers['set-cookie']).toEqual(CLEARED_COOKIES);
  });

  it('answers 204 without any cookie', async () => {
    const { app, sessionStore } = buildApp();

    const res = await request(app).post('/logout');

    expect(res.status).toBe(204);
    expect(sessionStore.delete).not.toHaveBeenCalled();
  });

  it('answers 503 and keeps the cookies while Redis is down', async () => {
    const { app, sessionStore } = buildApp();
    sessionStore.delete.mockRejectedValue(
      new ServiceUnavailableError(ErrorCode.AUTH_UNAVAILABLE),
    );

    const res = await request(app)
      .post('/logout')
      .set('Cookie', '__Host-sid=session-id-1');

    // The session still exists. Without its cookie, no later request could end it. This also fails
    // if the controller forgets its `await`: the visitor would then get a 204.
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('AUTH_UNAVAILABLE');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('has no limiters of its own', async () => {
    const { app } = buildApp();

    const res = await request(app).post('/logout');

    // The default limit of the whole API is in `app.ts`, which is not part of this small app.
    expect(res.headers['ratelimit-policy']).toBeUndefined();
  });
});

// The controllers have no `try`/`catch`: Express passes on what an `async` handler throws. These
// prove that the error really arrives, on every route. If a controller forgot its `await`, the
// visitor would get a 202 or 204 although the call failed.
describe('auth routes when Cognito fails', () => {
  it.each(ROUTES_AND_LOGIN)(
    'POST $path answers 503 while Cognito is down',
    async ({ path, method, body }) => {
      const { app, cognito } = buildApp();
      cognito[method].mockRejectedValue(
        new ServiceUnavailableError(ErrorCode.AUTH_UNAVAILABLE),
      );

      const res = await request(app).post(path).send(body);

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('AUTH_UNAVAILABLE');
    },
  );

  it('POST /confirm answers 400 for a wrong code', async () => {
    const { app, cognito } = buildApp();
    cognito.confirm.mockRejectedValue(
      new AppError({ status: 400, code: ErrorCode.AUTH_CODE_INVALID }),
    );

    const res = await request(app)
      .post('/confirm')
      .send({ email: 'ann@example.com', confirmationCode: '123456' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('AUTH_CODE_INVALID');
  });
});

// How the limiters count is tested in `rate-limit/auth-limits.spec.ts`. These prove that each route
// has them, with its own limit, and in front of the controller.
describe('auth routes over the limit', () => {
  // If the limiters came after the controller, the last request would still reach Cognito: one more
  // guess at a code, or one more email in a stranger's mailbox.
  it.each(ROUTES_AND_LOGIN)(
    'POST $path allows $limit requests, then answers 429 without calling Cognito',
    async ({ path, method, body, status, limit }) => {
      const { app, cognito } = buildApp();

      for (let i = 0; i < limit; i++) {
        await request(app).post(path).send(body).expect(status);
      }
      const blocked = await request(app).post(path).send(body);

      expect(blocked.status).toBe(429);
      expect(cognito[method]).toHaveBeenCalledTimes(limit);
    },
  );

  // The policy name contains the endpoint, and it is also the prefix of the count in Redis. So this
  // catches a copied route that kept the `endpoint` of the one above it: the two would then share
  // one count, and someone who used up "resend" could not confirm their account either.
  it.each(ROUTES_AND_LOGIN)(
    'POST $path counts under its own name',
    async ({ path, body }) => {
      const { app } = buildApp();

      const res = await request(app).post(path).send(body);

      const endpoint = path.slice(1);
      expect(res.headers['ratelimit-policy']).toContain(`"${endpoint}-ip"`);
      expect(res.headers['ratelimit-policy']).toContain(`"${endpoint}-email"`);
    },
  );
});
