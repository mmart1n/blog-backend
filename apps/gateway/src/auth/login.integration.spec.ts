import { randomBytes } from 'node:crypto';
import {
  InitiateAuthCommand,
  type CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import type { StartedRedisContainer } from '@testcontainers/redis';
import { parseSetCookie } from 'cookie';
import type { Express } from 'express';
import { MemoryStore } from 'express-rate-limit';
import request, { type Response } from 'supertest';
import type { StartedTestContainer } from 'testcontainers';
import {
  flociEndpoint,
  latestEmailCode,
  restartRedis,
  startFloci,
  startRedis,
  stopRedis,
  TEST_COGNITO,
} from '@blog/integration-test-helpers';
import { captureLogger } from '@blog/observability/testing';
import { createRedisClient, type RedisClient } from '@blog/redis';
import { createApp } from '../app.ts';
import { createSessionEncryption } from '../session/session-encryption.ts';
import {
  createSessionStore,
  type SessionStore,
} from '../session/session-store.ts';
import { createCognito, createCognitoClient, type Cognito } from './cognito.ts';
import { createSecretHash } from './secret-hash.ts';

// Login and logout through the whole gateway, with a real Cognito (Floci) and a real Redis. The unit
// tests replace both with stand-ins that answer what we think they answer. These show that the parts
// really fit together: the real ID token, the real session in Redis, the real cancelled token.
//
// Needs Docker: run with `npm run test:integration`.

const TEST_ORIGIN = 'https://localhost';
const PASSWORD = 'Correct-horse-9';
const ADMIN = {
  email: TEST_COGNITO.adminEmail,
  password: TEST_COGNITO.adminPassword,
};

describe('login and logout', () => {
  let floci: StartedTestContainer;
  let redisContainer: StartedRedisContainer;
  let cognitoClient: CognitoIdentityProviderClient;
  let cognito: Cognito;
  let redis: RedisClient;
  let sessionStore: SessionStore;
  let app: Express;
  let userCount = 0;

  const log = captureLogger();

  // One container of each for all tests, because starting them takes a few seconds.
  beforeAll(async () => {
    [floci, redisContainer] = await Promise.all([startFloci(), startRedis()]);

    // Everything below is built the same way as in `main.ts`.
    cognitoClient = createCognitoClient({
      region: TEST_COGNITO.region,
      endpoint: flociEndpoint(floci),
    });
    cognito = createCognito({
      client: cognitoClient,
      clientId: TEST_COGNITO.clientId,
      clientSecret: TEST_COGNITO.clientSecret,
      logger: log.logger,
    });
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
    // No sessions of an earlier test.
    await redis.flushDb();
    log.clear();
    // A new app for each test, so each one starts with empty counts. All requests come from the same
    // IP address, and the limit of 5 logins would soon block the later tests.
    app = createApp({
      logger: log.logger,
      cognito,
      sessionStore,
      allowedOrigins: [TEST_ORIGIN],
      corsOrigins: [],
      rateLimitStore: () => new MemoryStore(),
      rateLimitDefaultPerMinute: 1000,
    });
  });

  // `?.`: if a container did not start, a second error here would hide the real one.
  afterAll(async () => {
    cognito?.shutdown();
    cognitoClient?.destroy();
    redis?.destroy();
    await Promise.all([floci?.stop(), redisContainer?.stop()]);
  });

  function post(path: string, body?: object) {
    return request(app)
      .post(`/api/v1/auth/${path}`)
      .set('Origin', TEST_ORIGIN)
      .send(body);
  }

  function login(credentials: { email: string; password: string }) {
    return post('login', { ...credentials, rememberMe: false });
  }

  function logout(sessionId: string) {
    return post('logout').set('Cookie', `__Host-sid=${sessionId}`);
  }

  /** The value of one cookie that an answer sets. */
  function cookieValue(res: Response, name: string): string {
    // A list, although the types say `string`: each cookie has its own `Set-Cookie` header.
    const headers = (res.headers['set-cookie'] ?? []) as unknown as string[];
    const cookie = headers
      .map((header) => parseSetCookie(header))
      .find((parsed) => parsed.name === name);
    if (cookie?.value === undefined) {
      throw new Error(`The answer sets no cookie ${name}`);
    }
    return cookie.value;
  }

  /** Reads the session that belongs to an answer. It must be there. */
  async function findSession(res: Response) {
    const session = await sessionStore.find(cookieValue(res, '__Host-sid'));
    if (session === undefined) {
      throw new Error('The test expected this session to exist');
    }
    return session;
  }

  /** Registers a new user, without confirming the email. Returns the address. */
  async function register(names = { givenName: 'Ann', familyName: 'Lee' }) {
    // An address that no other test uses, because all tests share one user pool.
    userCount += 1;
    const email = `ann-${userCount}@example.com`;
    await post('register', { email, password: PASSWORD, ...names }).expect(202);
    return email;
  }

  /** Asks Cognito for new tokens. Works only as long as the refresh token is not cancelled. */
  function refresh(session: { userId: string; refreshToken: string }) {
    return cognitoClient.send(
      new InitiateAuthCommand({
        ClientId: TEST_COGNITO.clientId,
        AuthFlow: 'REFRESH_TOKEN_AUTH',
        AuthParameters: {
          REFRESH_TOKEN: session.refreshToken,
          // Made with the user id here, and not with the email as at the login.
          SECRET_HASH: createSecretHash({
            username: session.userId,
            clientId: TEST_COGNITO.clientId,
            clientSecret: TEST_COGNITO.clientSecret,
          }),
        },
      }),
    );
  }

  it('logs in a new user after registering and confirming the email', async () => {
    const names = { givenName: 'Мартин', familyName: 'Щерев' };
    const email = await register(names);
    const code = await latestEmailCode(floci, email);
    await post('confirm', { email, confirmationCode: code }).expect(204);

    const res = await login({ email, password: PASSWORD });

    // The names went from our form into Cognito, into the ID token and back out. In Cyrillic, because
    // a wrong text encoding on the way would not show with `Ann`.
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user: { id: expect.any(String), email, ...names, role: 'user' },
    });
  });

  it('knows the admin by the group in the real token', async () => {
    const res = await login(ADMIN);

    expect(res.body.user.role).toBe('admin');
  });

  it('stores a session that fits the two cookies', async () => {
    const res = await login(ADMIN);

    const session = await findSession(res);
    expect(session).toMatchObject({
      userId: res.body.user.id,
      email: ADMIN.email,
      role: 'admin',
      rememberMe: false,
      // PR 7 compares these two on every request. If they were different, no request would pass.
      csrfToken: cookieValue(res, '__Host-csrf'),
    });
    // The refresh token really works, so later we can get new access tokens with it.
    const { AuthenticationResult } = await refresh(session);
    expect(AuthenticationResult?.AccessToken).toBeDefined();
  });

  it('keeps the email and the tokens unreadable in Redis', async () => {
    const res = await login(ADMIN);

    const session = await findSession(res);
    const key = (await redis.keys('session:*')).at(0) ?? '';
    const stored = await redis.get(key);

    // First make sure that there is something to check.
    expect(stored).toEqual(expect.any(String));
    // Whoever gets a copy of Redis must not be able to use it: not the id in the key, and nothing in
    // the value.
    expect(key).not.toContain(cookieValue(res, '__Host-sid'));
    for (const secret of [
      session.email,
      session.accessToken,
      session.refreshToken,
      session.csrfToken,
    ]) {
      expect(stored).not.toContain(secret);
    }
  });

  it('refuses a login the same way, whatever the reason', async () => {
    const unconfirmed = await register();

    const wrongPassword = await login({ ...ADMIN, password: PASSWORD });
    const unknownEmail = await login({
      email: 'nobody@example.com',
      password: PASSWORD,
    });
    const notConfirmed = await login({
      email: unconfirmed,
      password: PASSWORD,
    });

    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.body.code).toBe('AUTH_CREDENTIALS_INVALID');
    // The whole body is compared, because a different text would show who is registered just as well.
    // Only `instance` may differ: it is the id of the request.
    const sameAnswer = { ...wrongPassword.body, instance: expect.any(String) };
    for (const res of [unknownEmail, notConfirmed]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual(sameAnswer);
    }
    // Nobody is logged in: no cookies, and no session in Redis.
    for (const res of [wrongPassword, unknownEmail, notConfirmed]) {
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(await redis.keys('*')).toEqual([]);
  });

  it('ends the session and cancels its refresh token at logout', async () => {
    const loggedIn = await login(ADMIN);
    const session = await findSession(loggedIn);
    const sessionId = cookieValue(loggedIn, '__Host-sid');

    const res = await logout(sessionId);

    expect(res.status).toBe(204);
    expect(cookieValue(res, '__Host-sid')).toBe('');
    expect(cookieValue(res, '__Host-csrf')).toBe('');
    await expect(sessionStore.find(sessionId)).resolves.toBeUndefined();
    // Cognito refuses the token now. Even someone who had copied it before could not use it.
    await expect(refresh(session)).rejects.toMatchObject({
      name: 'NotAuthorizedException',
    });
  });

  it('answers a second logout with the same 204', async () => {
    const sessionId = cookieValue(await login(ADMIN), '__Host-sid');
    await logout(sessionId).expect(204);

    // For example from another tab that still had the old cookie.
    await logout(sessionId).expect(204);
  });

  it('leaves the other devices logged in at logout', async () => {
    const phone = await login(ADMIN);
    const laptop = await login(ADMIN);
    // Each login gets its own values. With the same id on both, one logout would end both.
    expect(cookieValue(phone, '__Host-sid')).not.toBe(
      cookieValue(laptop, '__Host-sid'),
    );

    await logout(cookieValue(phone, '__Host-sid')).expect(204);

    // The session on the laptop is still there, and Cognito still accepts its token.
    const { AuthenticationResult } = await refresh(await findSession(laptop));
    expect(AuthenticationResult?.AccessToken).toBeDefined();
  });

  it('answers 503 while Redis is down, and works again afterwards', async () => {
    const sessionId = cookieValue(await login(ADMIN), '__Host-sid');
    const port = redisContainer.getPort();
    await stopRedis(redisContainer, redis);

    const failedLogin = await login(ADMIN);
    const failedLogout = await logout(sessionId);

    // No cookies are set or cleared. After the logout, the browser still has the session id, so a
    // later request can end the session.
    for (const res of [failedLogin, failedLogout]) {
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('AUTH_UNAVAILABLE');
      expect(res.headers['set-cookie']).toBeUndefined();
    }

    // The same gateway goes on without a restart.
    redisContainer = await restartRedis(port, redis);
    await login(ADMIN).expect(200);
  });

  it('writes no secret into the log', async () => {
    const loggedIn = await login(ADMIN);
    const session = await findSession(loggedIn);
    const sessionId = cookieValue(loggedIn, '__Host-sid');
    await login({ ...ADMIN, password: PASSWORD }).expect(401);
    await logout(sessionId).expect(204);

    // First make sure that the lines are there. This also covers the line of each request, which
    // contains its headers, and with them the cookies.
    expect(log.output()).toContain('User logged in');
    expect(log.output()).toContain('Login refused');
    expect(log.output()).toContain('User logged out');
    for (const secret of [
      ADMIN.email,
      ADMIN.password,
      PASSWORD,
      sessionId,
      session.csrfToken,
      session.accessToken,
      session.refreshToken,
    ]) {
      expect(log.output()).not.toContain(secret);
    }
  });
});
