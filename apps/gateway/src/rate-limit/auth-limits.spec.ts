import express from 'express';
import { MemoryStore, type Store } from 'express-rate-limit';
import request from 'supertest';
import { ErrorCode } from '@blog/contracts';
import { errorHandler } from '@blog/http';
import { captureLogger } from '@blog/observability/testing';
import { createAuthLimiters, type AuthEndpoint } from './auth-limits.ts';

/**
 * The limits from ADR 0006, written out again on purpose. Read from the code under test, they
 * would agree with it even when a number there is wrong.
 */
const EXPECTED_LIMITS: {
  endpoint: AuthEndpoint;
  limit: number;
  windowSeconds: number;
}[] = [
  { endpoint: 'login', limit: 5, windowSeconds: 900 },
  { endpoint: 'confirm', limit: 5, windowSeconds: 900 },
  { endpoint: 'register', limit: 5, windowSeconds: 900 },
  { endpoint: 'resend-code', limit: 3, windowSeconds: 3600 },
  { endpoint: 'forgot-password', limit: 3, windowSeconds: 3600 },
  { endpoint: 'reset-password', limit: 3, windowSeconds: 3600 },
];

/**
 * An app with one route per auth endpoint (`POST /login`, ...), each behind its two limiters, the
 * way the real routes will use them. The handler only answers "ok".
 */
function buildApp(
  rateLimitStore: (name: string) => Store = () => new MemoryStore(),
) {
  const { logger } = captureLogger();
  const app = express();

  // `req.ip` comes from `X-Forwarded-For`, so a test can choose the IP address of each request.
  app.set('trust proxy', 1);
  app.use(express.json());
  for (const { endpoint } of EXPECTED_LIMITS) {
    app.post(
      `/${endpoint}`,
      // `...` passes the two limiters one by one. Express would also accept the list itself, but
      // then TypeScript can't tell the types of `_req` and `res` below.
      ...createAuthLimiters({ endpoint, rateLimitStore, logger }),
      (_req, res) => {
        res.send('ok');
      },
    );
  }
  app.use(errorHandler());

  return app;
}

/** Sends one request to an endpoint, from the given IP address, with the given email. */
function send(
  app: express.Express,
  endpoint: AuthEndpoint,
  { ip, email }: { ip: string; email?: string },
) {
  return request(app)
    .post(`/${endpoint}`)
    .set('X-Forwarded-For', ip)
    .send({ email });
}

/** A store that fails like ours does while Redis is down. */
function createFailingStore() {
  const store = new MemoryStore();
  vi.spyOn(store, 'increment').mockRejectedValue(
    new Error('The client is offline'),
  );
  return store;
}

describe('createAuthLimiters', () => {
  it.each(EXPECTED_LIMITS)(
    'limits $endpoint to $limit requests in $windowSeconds seconds, by IP address and by email',
    async ({ endpoint, limit, windowSeconds }) => {
      const app = buildApp();

      const response = await send(app, endpoint, {
        ip: '203.0.113.1',
        email: 'ann@example.com',
      });

      // Each limiter adds its rule to this header: its name, q (how many requests) and w (the
      // window in seconds). So one request shows that both limiters ran, and with which numbers.
      const policies = response.headers['ratelimit-policy'];
      const rule = `q=${limit}; w=${windowSeconds}`;
      expect(policies).toContain(`"${endpoint}-ip"; ${rule}`);
      expect(policies).toContain(`"${endpoint}-email"; ${rule}`);
    },
  );

  it('stops many IP addresses from guessing the password of one email', async () => {
    const app = buildApp();
    const email = 'ann@example.com';

    // A new IP address every time, so the IP limiter sees one request from each and lets all of
    // them through. Only the email limiter can notice this attack.
    for (let i = 1; i <= 5; i += 1) {
      await send(app, 'login', { ip: `203.0.113.${i}`, email }).expect(200);
    }
    const sixth = await send(app, 'login', { ip: '203.0.113.6', email });

    expect(sixth.status).toBe(429);
    expect(sixth.body.code).toBe(ErrorCode.RATE_LIMITED);
  });

  it('stops one IP address from trying many emails', async () => {
    const app = buildApp();
    const ip = '203.0.113.1';

    // The opposite attack: a common password tried on one email after another. Each email gets one
    // request, so only the IP limiter can notice it.
    for (let i = 1; i <= 5; i += 1) {
      const email = `user${i}@example.com`;
      await send(app, 'login', { ip, email }).expect(200);
    }
    const sixth = await send(app, 'login', { ip, email: 'user6@example.com' });

    expect(sixth.status).toBe(429);
  });

  it('still counts requests without an email by IP address', async () => {
    const app = buildApp();
    const ip = '203.0.113.1';

    // The email limiter lets these through uncounted. Without the IP limiter, someone could send
    // any number of them.
    for (let i = 1; i <= 5; i += 1) {
      await send(app, 'login', { ip }).expect(200);
    }
    const sixth = await send(app, 'login', { ip });

    expect(sixth.status).toBe(429);
  });

  it('counts each endpoint on its own', async () => {
    const app = buildApp();
    const ann = { ip: '203.0.113.1', email: 'ann@example.com' };

    for (let i = 1; i <= 5; i += 1) {
      await send(app, 'login', ann).expect(200);
    }
    await send(app, 'login', ann).expect(429);
    const forgotPassword = await send(app, 'forgot-password', ann);

    // Someone who can't remember their password uses up the login limit, and right after that needs
    // "forgot password". With one shared count, they would be refused there too.
    expect(forgotPassword.status).toBe(200);
  });

  it('does not count a request by email when its IP address is already blocked', async () => {
    const app = buildApp();
    const attacker = '203.0.113.1';

    // The attacker uses up their own limit first, without an email. After that, they send 5 more
    // requests with Ann's email, enough to use up her limit if they were counted.
    for (let i = 1; i <= 5; i += 1) {
      await send(app, 'login', { ip: attacker }).expect(200);
    }
    for (let i = 1; i <= 5; i += 1) {
      await send(app, 'login', {
        ip: attacker,
        email: 'ann@example.com',
      }).expect(429);
    }
    const ann = await send(app, 'login', {
      ip: '203.0.113.2',
      email: 'ann@example.com',
    });

    // Fails if the email limiter runs first: a blocked computer could then go on and lock out one
    // person after another.
    expect(ann.status).toBe(200);
  });

  it.each(EXPECTED_LIMITS)(
    'answers 503 on $endpoint when either limiter cannot reach Redis',
    async ({ endpoint }) => {
      // One app per limiter, in which only that limiter's store fails. With both failing, the IP
      // limiter would always answer first, and an email limiter that fails open would go unnoticed.
      for (const failing of [`${endpoint}-ip`, `${endpoint}-email`]) {
        const app = buildApp((name) =>
          name === failing ? createFailingStore() : new MemoryStore(),
        );

        const response = await send(app, endpoint, {
          ip: '203.0.113.1',
          email: 'ann@example.com',
        });

        expect(response.status).toBe(503);
        expect(response.body.code).toBe(ErrorCode.RATE_LIMIT_UNAVAILABLE);
      }
    },
  );
});
