import { MemoryStore, type Store } from 'express-rate-limit';
import request from 'supertest';
import { ErrorCode } from '@blog/contracts';
import { ServiceUnavailableError } from '@blog/http';
import { createLogger } from '@blog/observability';
import {
  captureLogger,
  UUID_V7_PATTERN,
  type RequestLogLine,
} from '@blog/observability/testing';
import { createApp, type AppOptions } from './app.ts';
import type { Cognito } from './auth/cognito.ts';
import type { Session } from './session/session.schema.ts';
import type { SessionStore } from './session/session-store.ts';

// These tests check routes, not logging, so the logger writes nothing.
const silentLogger = createLogger({
  service: 'gateway',
  level: 'silent',
  pretty: false,
});

// The site's own origin in these tests. Every write must send it, or the CSRF check refuses it
// before the test reaches what it is about.
const TEST_ORIGIN = 'https://localhost';

// Stands in for Cognito: every call succeeds and does nothing, and every login is Ann's. So these
// tests need no Cognito, and no email is sent. The real calls are tested in `auth/cognito.spec.ts`.
const fakeCognito: Cognito = {
  register: () => Promise.resolve(),
  confirm: () => Promise.resolve(),
  resendCode: () => Promise.resolve(),
  login: () =>
    Promise.resolve({
      userId: 'user-1',
      email: 'ann@example.com',
      givenName: 'Ann',
      familyName: 'Lee',
      role: 'user',
      accessToken: 'access-token-1',
      refreshToken: 'refresh-token-1',
    }),
  revokeToken: () => Promise.resolve(),
  shutdown: () => undefined,
};

// Stands in for the sessions in Redis: every login gets the same two cookie values, and there is
// never a session to find or delete. The real store is tested in `session/session-store.spec.ts`.
const fakeSessionStore: SessionStore = {
  create: () =>
    Promise.resolve({ sessionId: 'session-id-1', csrfToken: 'csrf-1' }),
  find: () => Promise.resolve(undefined),
  touch: () => Promise.resolve(false),
  delete: () => Promise.resolve(undefined),
  deleteAllForUser: () => Promise.resolve(),
};

// For the tests where someone is logged in.
const ANNS_SESSION: Session = {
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

const buildApp = (options: Partial<AppOptions> = {}) =>
  createApp({
    logger: silentLogger,
    cognito: fakeCognito,
    sessionStore: fakeSessionStore,
    allowedOrigins: [TEST_ORIGIN],
    corsOrigins: [],
    // Counts in memory, so these tests need no Redis. A new store for every limiter, because
    // `express-rate-limit` refuses one store shared by two limiters. A limit no test here comes
    // near, so only the rate-limit tests ever see a 429.
    rateLimitStore: () => new MemoryStore(),
    rateLimitDefaultPerMinute: 1000,
    ...options,
  });

describe('gateway app', () => {
  it.each(['/health/live', '/health/ready', '/api/v1/health'])(
    'GET %s returns 200 ok',
    async (path) => {
      const res = await request(buildApp()).get(path);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    },
  );

  it('returns 503 when a readiness check fails', async () => {
    const app = buildApp({
      readinessChecks: [
        async () => {
          throw new Error('down');
        },
      ],
    });
    for (const path of ['/health/ready', '/api/v1/health']) {
      const res = await request(app).get(path);
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ status: 'unavailable' });
    }
  });

  it('keeps liveness up when a readiness check fails', async () => {
    const app = buildApp({
      readinessChecks: [
        async () => {
          throw new Error('down');
        },
      ],
    });
    const res = await request(app).get('/health/live');
    expect(res.status).toBe(200);
  });

  it('serves the public API only under /api/v1', async () => {
    const res = await request(buildApp()).get('/v1/health');
    expect(res.status).toBe(404);
  });

  it('returns 404 for unknown routes and hides the framework', async () => {
    const res = await request(buildApp()).get('/nope');
    expect(res.status).toBe(404);
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('gateway request logging', () => {
  // The library's own tests prove each middleware works on its own. These prove the gateway
  // registered them, and in the right order: correlation first, then request logging.
  const { logger, lines, onlyLine, clear } = captureLogger({
    service: 'gateway',
  });
  const app = createApp({
    logger,
    cognito: fakeCognito,
    sessionStore: fakeSessionStore,
    allowedOrigins: [TEST_ORIGIN],
    corsOrigins: [],
    rateLimitStore: () => new MemoryStore(),
    rateLimitDefaultPerMinute: 1000,
  });

  beforeEach(() => {
    clear();
  });

  it('returns a UUIDv7 correlation id in the X-Request-Id header', async () => {
    const res = await request(app).get('/api/v1/health');

    expect(res.headers['x-request-id']).toMatch(UUID_V7_PATTERN);
  });

  it('logs each API request with the same id the client received', async () => {
    // If request logging were registered before the correlation middleware, it would find no id
    // and make up its own, and the line would not match the header the client got.
    const res = await request(app).get('/api/v1/health');

    const line = onlyLine<RequestLogLine>();
    expect(line.req.id).toBe(res.headers['x-request-id']);
    expect(line.correlationId).toBe(line.req.id);
  });

  it('does not log health probes', async () => {
    // Docker calls the probes every few seconds; they must not flood the log.
    await request(app).get('/health/live');

    expect(lines).toHaveLength(0);
  });
});

// The library's tests (libs/http) check every error case in detail. These prove the gateway
// registered the handlers in the right place. The values are plain strings on purpose: this is the
// contract the FE receives, so renaming a constant by mistake must fail here.
describe('gateway errors', () => {
  // `notFoundHandler()` only passes a NotFoundError on; the problem+json body is built by
  // `errorHandler()`. So this one request proves both are registered, after the routes.
  it('answers an unknown route with a problem+json 404', async () => {
    const res = await request(buildApp()).get('/api/v1/no-such-route');

    expect(res.status).toBe(404);
    expect(res.type).toBe('application/problem+json');
    expect(res.body.code).toBe('ROUTE_NOT_FOUND');
  });

  // Proves the order: the error handler runs inside the correlation middleware's context. If it
  // were registered before it, there would be no id and `instance` would be missing.
  it("puts the request's X-Request-Id into instance", async () => {
    const res = await request(buildApp()).get('/api/v1/no-such-route');

    expect(res.body.instance).toBe(`urn:uuid:${res.headers['x-request-id']}`);
  });
});

// The library tests (libs/http) check which errors are reported. These prove the gateway passes
// its `reportError` on to the error handler: without that line in `app.ts`, every test of the
// library would still pass, and no error would ever reach Sentry.
describe('gateway error reporting', () => {
  // The 5xx comes from the rate limiter's store. A store that fails with our own 503 is passed on
  // unchanged (the limiter lets our `AppError`s through), so it travels the real path into the
  // error handler, with no mock of the handler itself.
  function failingStore(): Store {
    return {
      increment: () =>
        Promise.reject(
          new ServiceUnavailableError(ErrorCode.RATE_LIMIT_UNAVAILABLE),
        ),
      decrement: () => Promise.resolve(),
      resetKey: () => Promise.resolve(),
    };
  }

  it("reports a 5xx with the request's correlation id", async () => {
    const reportError = vi.fn();
    const app = buildApp({ reportError, rateLimitStore: failingStore });

    const res = await request(app).get('/api/v1/health');

    expect(res.status).toBe(503);
    // The same id the client got in `X-Request-Id`, so a user quoting it finds this report.
    expect(reportError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: ErrorCode.RATE_LIMIT_UNAVAILABLE }),
      { correlationId: res.headers['x-request-id'] },
    );
  });

  // A 404 is the client's mistake, not a bug: reporting it would fill Sentry with typos.
  it('does not report a 404', async () => {
    const reportError = vi.fn();

    await request(buildApp({ reportError })).get('/api/v1/no-such-route');

    expect(reportError).not.toHaveBeenCalled();
  });
});

// The library tests (libs/http) cover how each body error is answered. These prove the gateway
// registered the parser with its limit, inside the correlation context. The parser runs before
// routing, so any URL works, even one with no route: the body is rejected before a 404 could be.
describe('gateway JSON bodies', () => {
  // Malformed JSON is the client's mistake: 400, not a 500.
  it('answers malformed JSON with 400 MALFORMED_JSON', async () => {
    const res = await request(buildApp())
      .post('/api/v1/anything')
      .set('Origin', TEST_ORIGIN)
      .set('Content-Type', 'application/json')
      .send('{"a": zqx}');

    expect(res.status).toBe(400);
    expect(res.type).toBe('application/problem+json');
    expect(res.body.code).toBe('MALFORMED_JSON');
    expect(res.body.instance).toBe(`urn:uuid:${res.headers['x-request-id']}`);
  });

  // The 100 KB cap (ADR 0006): just over it is refused, before the body is read in full.
  it('answers a body over 100 KB with 413 PAYLOAD_TOO_LARGE', async () => {
    const res = await request(buildApp())
      .post('/api/v1/anything')
      .set('Origin', TEST_ORIGIN)
      .send({ text: 'x'.repeat(100 * 1024) });

    expect(res.status).toBe(413);
    expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
  });

  // The other side of the limit: a normal body is parsed, and the request goes on to routing.
  // With no route at this URL, that means our 404, which proves the parser let it through.
  it('lets a body under the limit through to routing', async () => {
    const res = await request(buildApp())
      .post('/api/v1/anything')
      .set('Origin', TEST_ORIGIN)
      .send({ text: 'x'.repeat(1024) });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('ROUTE_NOT_FOUND');
  });
});

// helmet's own tests prove each header is right. These prove the gateway registered it before
// anything that can answer, errors included.
describe('gateway security headers', () => {
  it.each([
    { name: 'a normal response', path: '/health/live' },
    { name: 'an error response', path: '/api/v1/no-such-route' },
  ])('sets the security headers on $name', async ({ path }) => {
    const res = await request(buildApp()).get(path);

    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  // HSTS is one of helmet's defaults, so it comes back if someone simplifies our call to a plain
  // `helmet()`. Browsers could then refuse `http://localhost` on every port, for every project on
  // the machine. The edge in front of the gateway sets the header in production (ADR 0009).
  it.each([
    { name: 'a normal response', path: '/health/live' },
    { name: 'an error response', path: '/api/v1/no-such-route' },
  ])('leaves HSTS to the edge on $name', async ({ path }) => {
    const res = await request(buildApp()).get(path);

    expect(res.headers['strict-transport-security']).toBeUndefined();
  });

  it('does not say it runs on Express', async () => {
    const res = await request(buildApp()).get('/');

    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('gateway trusted proxies', () => {
  it('trusts no proxy when none is configured', () => {
    expect(buildApp().get('trust proxy')).toBe(0);
  });

  it('trusts exactly the configured number of proxies', () => {
    expect(buildApp({ trustProxyHops: 1 }).get('trust proxy')).toBe(1);
  });
});

// The library tests (libs/http) cover every origin case. This proves the gateway registered the
// check, and before the JSON parser.
describe('gateway origin check', () => {
  // Broken JSON from another site: if the parser ran first, the answer would be 400
  // MALFORMED_JSON. 403 proves the forged request is refused before its body is even parsed.
  it('refuses a forged write before parsing its body', async () => {
    const res = await request(buildApp())
      .post('/api/v1/anything')
      .set('Origin', 'https://evil.com')
      .set('Content-Type', 'application/json')
      .send('{"a": zqx}');

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ORIGIN_NOT_ALLOWED');
  });
});

// The routes themselves are tested in `auth/auth.routes.spec.ts`. These prove the gateway put them
// at the right address and in the right place: after the Origin check and the JSON parser, before
// the 404 handler.
describe('gateway auth routes', () => {
  const EMAIL = 'ann@example.com';

  // If the routes stood before the parser, `req.body` would be empty and the answer a 400. If they
  // stood after the 404 handler, or at another address, it would be a 404.
  it('serves them under /api/v1/auth, with the body parsed', async () => {
    const resendCode = vi.fn(fakeCognito.resendCode);
    const app = buildApp({ cognito: { ...fakeCognito, resendCode } });

    const res = await request(app)
      .post('/api/v1/auth/resend-code')
      .set('Origin', TEST_ORIGIN)
      .send({ email: EMAIL });

    expect(res.status).toBe(202);
    expect(resendCode).toHaveBeenCalledExactlyOnceWith({ email: EMAIL });
  });

  // Nobody is logged in here, but the check still matters: without it, any website could make its
  // visitors' browsers register accounts or send codes, each from another IP address, so our limit
  // per IP address would not stop it.
  it('refuses a request from another site before Cognito is called', async () => {
    const resendCode = vi.fn(fakeCognito.resendCode);
    const app = buildApp({ cognito: { ...fakeCognito, resendCode } });

    const res = await request(app)
      .post('/api/v1/auth/resend-code')
      .set('Origin', 'https://evil.com')
      .send({ email: EMAIL });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ORIGIN_NOT_ALLOWED');
    expect(resendCode).not.toHaveBeenCalled();
  });

  it.each([
    { origin: 'https://evil.com' },
    // A subdomain of our own site, for example an old one that was hacked. `SameSite` doesn't help
    // here: for the browser this is the same site, so it sends our cookies along.
    { origin: 'https://old-shop.localhost' },
    { origin: undefined },
  ])('refuses a logout from the origin $origin', async ({ origin }) => {
    const deleteSession = vi.fn(fakeSessionStore.delete);
    const app = buildApp({
      sessionStore: { ...fakeSessionStore, delete: deleteSession },
    });

    const logout = request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', '__Host-sid=session-id-1');
    if (origin !== undefined) {
      logout.set('Origin', origin);
    }
    const res = await logout;

    // Logout doesn't ask for the CSRF value, so this check is all that protects it. Without it, any
    // website could log our users out.
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ORIGIN_NOT_ALLOWED');
    expect(deleteSession).not.toHaveBeenCalled();
  });
});

// The `cors` package's own tests cover the protocol. These prove the gateway configured it:
// only listed sites, with cookies, and the headers our FE needs.
describe('gateway CORS', () => {
  const LISTED = 'https://admin.example.com';
  const app = buildApp({
    allowedOrigins: [TEST_ORIGIN, LISTED],
    corsOrigins: [LISTED],
  });

  // The header names exactly the asking site (one origin, never a joined list), and cookies are
  // allowed, which the M5 session needs.
  it('lets a listed site read the answer, with cookies', async () => {
    const res = await request(app).get('/api/v1/health').set('Origin', LISTED);

    expect(res.headers['access-control-allow-origin']).toBe(LISTED);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  // CORS refuses by saying nothing: the request still runs (a read changes nothing), but without
  // this header the browser hides the answer from the other site's page.
  it('gives another site no CORS headers, so its browser hides the answer', async () => {
    const res = await request(app)
      .get('/api/v1/health')
      .set('Origin', 'https://evil.com');

    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  // `Access-Control-Request-Method` is what makes an OPTIONS request a preflight. `cors` answers it
  // itself, so it never reaches the Origin check or the 404 handler.
  it('answers a preflight from a listed site with 204', async () => {
    const res = await request(app)
      .options('/api/v1/anything')
      .set('Origin', LISTED)
      .set('Access-Control-Request-Method', 'POST');

    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(LISTED);
  });

  // Without it, a cross-origin page cannot read the correlation id it should show with an error.
  it('lets a listed site read X-Request-Id', async () => {
    const res = await request(app).get('/api/v1/health').set('Origin', LISTED);

    expect(res.headers['access-control-expose-headers']).toContain(
      'X-Request-Id',
    );
  });

  // The answer depends on who asks, so a cache (the browser's, a CDN) must keep one copy per site.
  // Without `Vary`, it keeps one per URL: after evil.com asks first, the listed site gets the stored
  // copy without its header, and its browser blocks the answer. Listed sites would break at random,
  // depending on who asked first.
  it('adds Vary: Origin, so caches keep one answer per site', async () => {
    const res = await request(app).get('/api/v1/health').set('Origin', LISTED);

    expect(res.headers['vary']).toContain('Origin');
  });
});

// The limiter itself is tested in `rate-limit/rate-limiter.spec.ts`. These prove the gateway uses
// it the way ADR 0006 asks: on `/api` only, with the right store, readable by an allowed site.
// Every test that needs a 429 asks for a limit of 1 itself, so it takes two requests, and the
// rest of this file keeps `buildApp`'s high default.
describe('gateway rate limiting', () => {
  // The limiter is registered on `/api`, so the API's own routes count. If it were registered
  // on a path that matches nothing (a typo, or `/api/*`, which Express 5 rejects), no request
  // would ever be limited and nothing else would fail.
  it('answers 429 under /api once the default limit is used up', async () => {
    const app = buildApp({ rateLimitDefaultPerMinute: 1 });

    await request(app).get('/api/v1/health');
    const res = await request(app).get('/api/v1/health');

    expect(res.status).toBe(429);
  });

  // Docker and Kubernetes call the probes every few seconds. A 429 there would make a healthy
  // container look broken and get it restarted. The second request would be over a limit of 1,
  // so a 200 proves the probes are not counted at all. And no `RateLimit` header proves the
  // limiter never even ran. Lowercase: supertest gives every header name in lowercase, so
  // `'rateLimit'` would never exist and the check would always pass.
  it.each(['/health/live', '/health/ready'])(
    'never limits the probe %s',
    async (path) => {
      const app = buildApp({ rateLimitDefaultPerMinute: 1 });

      await request(app).get(path);
      const res = await request(app).get(path);

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit']).toBeUndefined();
    },
  );

  // The policy name comes from `app.ts`. The auth routes have limits of their own, and the FE tells
  // them apart by this name. The header is on every `/api` response, so one request is enough.
  it('names the default limit in RateLimit-Policy', async () => {
    const res = await request(buildApp()).get('/api/v1/health');

    expect(res.headers['ratelimit-policy']).toContain('"default"');
  });

  // A page from another allowed site can read only a few "safe" response headers, unless CORS
  // lists the others in `Access-Control-Expose-Headers`. Without them, that site's FE would get
  // the 429 but could not read when to retry.
  // Split into a list, not `toContain` on the whole string: `'RateLimit'` is also part of
  // `'RateLimit-Policy'`, so a substring check would pass with `RateLimit` itself missing.
  it('lets a page from an allowed site read the rate-limit headers', async () => {
    const res = await request(
      buildApp({ corsOrigins: ['https://other.example'] }),
    )
      .get('/api/v1/health')
      .set('Origin', 'https://other.example');

    const exposed = String(res.headers['access-control-expose-headers']).split(
      ',',
    );
    expect(exposed).toEqual(
      expect.arrayContaining(['Retry-After', 'RateLimit', 'RateLimit-Policy']),
    );
  });

  // Before some cross-site requests, the browser first asks "may I?" with an `OPTIONS` request
  // (the preflight). CORS answers it before the limiter runs. If preflights counted, every API
  // call from an allowed site would count twice, and reach the limit at half the requests.
  // With a limit of 1, the `GET` after the preflight would get 429 if the preflight had counted.
  it('does not count CORS preflight requests', async () => {
    const app = buildApp({
      corsOrigins: ['https://other.example'],
      rateLimitDefaultPerMinute: 1,
    });

    await request(app)
      .options('/api/v1/health')
      .set('Origin', 'https://other.example')
      .set('Access-Control-Request-Method', 'GET');
    const res = await request(app)
      .get('/api/v1/health')
      .set('Origin', 'https://other.example');

    expect(res.status).toBe(200);
  });

  // `app.ts` names the limiter once and asks for its store by that name. In `main.ts`, that name
  // becomes the Redis key prefix (`rl:default:...`), so a wrong or missing name would mix the
  // counts of different limits. No request is needed: the store is asked for once, while the app
  // is built.
  it('asks for one store per limiter, by the limiter name', () => {
    const storeFactory = vi.fn(() => new MemoryStore());

    buildApp({ rateLimitStore: storeFactory });

    expect(storeFactory).toHaveBeenCalledWith('default');
  });

  it('gives two users behind one IP address a limit each', async () => {
    // All requests in this test come from the same address. The session id is the user's name here.
    const app = buildApp({
      rateLimitDefaultPerMinute: 1,
      sessionStore: {
        ...fakeSessionStore,
        find: (sessionId) =>
          Promise.resolve({ ...ANNS_SESSION, userId: sessionId }),
      },
    });
    const getAs = (user: string) =>
      request(app)
        .get('/api/v1/health')
        .set('Cookie', `__Host-sid=${user}; __Host-csrf=csrf-1`);

    const annFirst = await getAs('ann');
    const annSecond = await getAs('ann');
    const bobFirst = await getAs('bob');

    // This also proves the order in `app.ts`. If the session were loaded after the limiter, all three
    // would be counted by IP address, and Bob would get a 429 because of Ann.
    expect(annFirst.status).toBe(200);
    expect(annSecond.status).toBe(429);
    expect(bobFirst.status).toBe(200);
  });
});

// What the check decides is tested in `session/load-session.spec.ts` and
// `session/enforce-session.spec.ts`. These prove where its two halves run.
describe('gateway session check', () => {
  const BOTH_COOKIES = '__Host-sid=session-id-1; __Host-csrf=csrf-1';

  function buildAppWithFind() {
    const find = vi.fn(fakeSessionStore.find);
    const app = buildApp({ sessionStore: { ...fakeSessionStore, find } });
    return { app, find };
  }

  it('looks for the session of an API request', async () => {
    const { app, find } = buildAppWithFind();

    await request(app).get('/api/v1/health').set('Cookie', BOTH_COOKIES);

    expect(find).toHaveBeenCalledExactlyOnceWith('session-id-1');
  });

  it('never looks for a session on the probes', async () => {
    const { app, find } = buildAppWithFind();

    await request(app).get('/health/live').set('Cookie', BOTH_COOKIES);
    await request(app).get('/health/ready').set('Cookie', BOTH_COOKIES);

    // The probes must work without Redis, or an outage could get healthy containers restarted.
    expect(find).not.toHaveBeenCalled();
  });

  it('ends a broken session, but not on the auth routes', async () => {
    const { app } = buildAppWithFind();

    // There is no route here, so a 404 would mean that the check never ran.
    const other = await request(app)
      .get('/api/v1/anything')
      .set('Cookie', BOTH_COOKIES);
    const login = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', TEST_ORIGIN)
      .set('Cookie', BOTH_COOKIES)
      .send({ email: 'ann@example.com', password: 'x', rememberMe: false });

    expect(other.status).toBe(401);
    expect(other.body.code).toBe('AUTH_SESSION_INVALIDATED');
    // Otherwise, nobody could log in again after their session has expired.
    expect(login.status).toBe(200);
  });

  it('serves user-info and heartbeat to a logged-in user', async () => {
    const touch = vi.fn<SessionStore['touch']>().mockResolvedValue(true);
    const app = buildApp({
      sessionStore: {
        ...fakeSessionStore,
        find: () => Promise.resolve(ANNS_SESSION),
        touch,
      },
    });
    const heartbeat = () =>
      request(app)
        .post('/api/v1/auth/heartbeat')
        .set('Origin', TEST_ORIGIN)
        .set('Cookie', BOTH_COOKIES);

    const info = await request(app)
      .get('/api/v1/auth/user-info')
      .set('Cookie', BOTH_COOKIES);
    const withHeader = await heartbeat().set('X-CSRF-Token', 'csrf-1');
    const withoutHeader = await heartbeat();

    expect(info.body.user.givenName).toBe('Ann');
    expect(withHeader.status).toBe(204);
    // This proves that both routes stand after `enforceSession`. Before it, nobody would ask for the
    // header, and the session would never be extended.
    expect(withoutHeader.status).toBe(403);
    expect(touch).toHaveBeenCalledTimes(2);
  });

  it('refuses a forged write before it looks for the session', async () => {
    const { app, find } = buildAppWithFind();

    const res = await request(app)
      .post('/api/v1/anything')
      .set('Origin', 'https://evil.com')
      .set('Cookie', BOTH_COOKIES);

    expect(res.status).toBe(403);
    expect(find).not.toHaveBeenCalled();
  });
});
