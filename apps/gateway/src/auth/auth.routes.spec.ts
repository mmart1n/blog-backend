import express from 'express';
import { MemoryStore } from 'express-rate-limit';
import request from 'supertest';
import { ErrorCode } from '@blog/contracts';
import { AppError, errorHandler, ServiceUnavailableError } from '@blog/http';
import { captureLogger } from '@blog/observability/testing';
import { authRoutes } from './auth.routes.ts';

// The three routes with their real limiters, schemas and controllers. Only Cognito is replaced, by
// functions that remember how they were called. What the real Cognito calls do is tested in
// `cognito.spec.ts`, and every rule of the schemas in `auth.schemas.spec.ts`.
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

/** A small app with only the auth routes. Every call to the fake Cognito succeeds. */
// Each test builds its own, so each one starts with empty counts. With one app for all of them, the
// sixth request in this file would get a 429.
function buildApp() {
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
  const app = express();
  app.use(express.json());
  app.use(
    authRoutes({
      cognito,
      rateLimitStore: () => new MemoryStore(),
      logger: captureLogger().logger,
    }),
  );
  app.use(errorHandler());

  return { app, cognito };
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
  it.each(ROUTES)(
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
  it.each(ROUTES)(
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

// The controllers have no `try`/`catch`: Express passes on what an `async` handler throws. These
// prove that the error really arrives, on every route. If a controller forgot its `await`, the
// visitor would get a 202 or 204 although the call failed.
describe('auth routes when Cognito fails', () => {
  it.each(ROUTES)(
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
  it.each(ROUTES)(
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
  it.each(ROUTES)(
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
