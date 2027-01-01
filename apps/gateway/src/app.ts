import express, { type Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import type { Store } from 'express-rate-limit';
import {
  correlationMiddleware,
  requestLogger,
  type Logger,
} from '@blog/observability';
import {
  errorHandler,
  notFoundHandler,
  requireAllowedOrigin,
  type ErrorHandlerOptions,
} from '@blog/http';
import { probeRoutes, publicHealthRoutes } from './health/health.routes.ts';
import type { ReadinessCheck } from './health/health.service.ts';
import { createRateLimiter } from './rate-limit/rate-limiter.ts';
import { authRoutes } from './auth/auth.routes.ts';
import type { Cognito } from './auth/cognito.ts';
import type { SessionStore } from './session/session-store.ts';
import { loadSession } from './session/load-session.ts';
import { userOrIpKey } from './rate-limit/user-or-ip-key.ts';
import { createAuthService } from './auth/auth.service.ts';
import { enforceSession } from './session/enforce-session.ts';
import { sessionRoutes } from './auth/session.routes.ts';

/**
 * The largest JSON body the API accepts. The parser stops reading at this size and answers
 * 413 `PAYLOAD_TOO_LARGE`, so one huge request cannot fill the server's memory (ADR 0006).
 *
 * 100 KB is far more than any comment or form needs. It is a constant, not an environment
 * variable: it is part of what the API accepts, the same in every environment. If long posts (M7)
 * need more, that one route gets its own larger limit.
 */
const JSON_BODY_LIMIT = '100kb';

/**
 * The time window of the default rate limit. A constant, not an environment variable: only the
 * count is tuned per environment (`RATE_LIMIT_DEFAULT_PER_MINUTE`), and the variable's name
 * promises "per minute", so the window must not be changeable separately.
 */
const MINUTE_IN_MS = 60_000;

export interface AppOptions {
  /**
   * The service's logger, created once in `main.ts`. Required, not optional: every caller has to
   * decide where logs go, so nobody can build an app that silently logs nowhere (or to a default
   * logger without our redaction). Tests pass one that writes into an array, or a silent one.
   */
  logger: Logger;
  /**
   * The sessions of logged-in users. `main.ts` passes the real one, which keeps them in Redis; tests
   * pass a stand-in, so they need no Redis. Required, like `cognito`: without it, the app would
   * start fine and fail only at the first login.
   */
  sessionStore: SessionStore;
  /**
   * Makes the store for one rate limiter, given the limiter's name (for example `default`): where
   * that limiter keeps its counts. `main.ts` passes one that makes a Redis store, so every gateway
   * instance shares the counts; tests pass `() => new MemoryStore()`, so they need no Redis.
   *
   * A function rather than a store: each limiter needs its own store (two limiters sharing one
   * would count into the same keys), and the name is written once, next to the limiter's policy.
   * With stores built in `main.ts`, the name would be written in two files that nothing keeps in
   * step, and every new limiter would need a new option.
   */
  rateLimitStore: (name: string) => Store;
  /**
   * Requests per minute under `/api` (`RATE_LIMIT_DEFAULT_PER_MINUTE`), per logged-in user or, for
   * everyone else, per IP address.
   */
  rateLimitDefaultPerMinute: number;
  /**
   * The calls to Cognito that the `/api/v1/auth` routes need. `main.ts` passes the real one; tests
   * pass a stand-in, so they need no Cognito. Required: without it, the app would start fine and
   * fail only when the first person registers.
   */
  cognito: Cognito;
  /**
   * Origins allowed to send writes (the CSRF check): the site's own origin plus any CORS origins.
   * Required, like `logger`: every caller has to say which origins it means, so none can build an
   * app that forgot the list.
   */
  allowedOrigins: readonly string[];
  /**
   * Other sites whose pages may call the API and read the answers (CORS): `CORS_ALLOWED_ORIGINS`.
   * Not the site's own origin: same-origin requests ignore CORS. Required, like `allowedOrigins`;
   * an empty list means no other site may.
   */
  corsOrigins: readonly string[];
  /**
   * Called for every unexpected error (a 5xx answer), to send it to Sentry. Leave it out (no
   * `SENTRY_DSN`, and in tests) and errors are only logged.
   */
  reportError?: ErrorHandlerOptions['reportError'];
  /**
   * What `/health/ready` and `/api/v1/health` test before answering "ok" (see
   * `health.service.ts`). Optional: with none, the app counts as ready, which is right while the
   * gateway depends on nothing. `main.ts` will pass a Redis check once the gateway uses Redis.
   */
  readinessChecks?: readonly ReadinessCheck[];
  /**
   * How many proxies in front of the gateway to trust for the client's IP (`TRUST_PROXY_HOPS`).
   * Optional: 0, trust nobody, the safe value when unsure (see the gateway's config).
   */
  trustProxyHops?: number;
}

export function createApp(options: AppOptions): Express {
  const app = express();

  // Created once, when the app starts, and used by every request. Both the logout route and the session
  // check need it, so a session always ends in the same way.
  const authService = createAuthService({
    cognito: options.cognito,
    sessionStore: options.sessionStore,
    logger: options.logger,
  });

  // Behind nginx, every connection comes from nginx, and the real client is in `X-Forwarded-For`,
  // a list that each proxy appends to. A number tells Express how many entries, counted from the
  // right, were written by proxies we run; the one before them is the client, and becomes `req.ip`.
  // Entries further left were written by the client itself, so they can say anything.
  // Never `true` ("trust every proxy"): Express would then take the leftmost entry, which the
  // client controls, and anyone could pick their own IP to dodge rate limits. 0 trusts nobody, so
  // `req.ip` is the connection's address.
  app.set('trust proxy', options.trustProxyHops ?? 0);

  // Security headers on every response, before anything else can answer, so error responses get
  // them too. helmet's defaults: `X-Content-Type-Options: nosniff` (no guessing a JSON response is
  // HTML), a strict `Content-Security-Policy`, `X-Frame-Options` against clickjacking, and others.
  // It also removes `X-Powered-By: Express`, which would tell attackers what we run and which known
  // bugs to try.
  app.use(
    helmet({
      // The one default we turn off: `Strict-Transport-Security` (HSTS), which tells the browser
      // "only use HTTPS for this host from now on". The browser remembers it for the host name and
      // ignores the port. So one visit to `https://localhost/api/...` could make it refuse
      // `http://localhost:4200`, or any other project on this machine, for a year. In production
      // the edge in front of the gateway sets the header instead (ADR 0009).
      strictTransportSecurity: false,
    }),
  );

  // Middleware runs in the order it is registered, for every request. These two come right after:
  // 1. The correlation middleware gives the request its id and runs everything after it inside
  //    that id's context. Anything registered before it would log without an id.
  // 2. Request logging reads that id (as `req.id`) and writes one line when the response is sent.
  //    Being this early, it also records requests that later middleware rejects.
  app.use(correlationMiddleware());
  app.use(requestLogger(options.logger));

  // CORS: which other sites' pages may read our answers. A browser shows a page a response from
  // another origin only if the response names that origin in `Access-Control-Allow-Origin`; before
  // some requests (JSON bodies, custom headers) it first asks with a preflight `OPTIONS`, which
  // this middleware answers itself (204). It refuses nothing: a site not on the list simply gets
  // no CORS headers, and the browser hides the answer from it. Stopping writes is the job of the
  // Origin check below. Before it, so even its 403 carries CORS headers and an allowed site can
  // read the error.
  app.use(
    cors({
      // An array, not a joined string: `cors` then echoes back the one matching origin (the
      // header may name only one) and adds `Vary: Origin`, because the answer depends on who asks.
      // A copy, because `cors` wants a mutable array.
      origin: [...options.corsOrigins],
      // Cookies cross-origin, for the M5 session. Browsers refuse this together with `*` ("any
      // site may read the logged-in user's data"), which is why the list is always explicit.
      credentials: true,
      // The request headers a listed site's FE may send. By default `cors` allows whatever the
      // preflight asks for; a list keeps it to what the API reads.
      allowedHeaders: ['Content-Type', 'Accept-Language', 'X-CSRF-Token'],
      // Response headers a page from another site may read. The browser lets such a page see only
      // a few "safe" headers (such as `Content-Type`); every other header is hidden from its
      // JavaScript unless listed here, even though it arrived. So without this list, a FE on an
      // allowed site would get our 429 but could not read when to retry.
      // - `X-Request-Id`: the correlation id, so the FE can show it in an error message.
      // - `Retry-After`: on a 429, how many seconds to wait before trying again.
      // - `RateLimit`, `RateLimit-Policy`: how many requests are left, and which limit this is.
      exposedHeaders: [
        'X-Request-Id',
        'Retry-After',
        'RateLimit',
        'RateLimit-Policy',
      ],
    }),
  );

  // The CSRF check for writes. After the two above, so a refused request has a correlation id and a
  // log line. Before the JSON parser, so a forged request is refused without spending time and
  // memory parsing its body.
  app.use(requireAllowedOrigin(options.allowedOrigins));

  // Finds out who sends the request, and only writes the result to `req.sessionCheck`. It refuses
  // nothing.
  // - After the Origin check: a forged write is refused without a trip to Redis.
  // - Before the default limit: the limiter reads the user id from `req.sessionCheck`. The other way
  //   round, there would be no error, but every logged-in user would be counted by IP address.
  // - Only `/api`: the probes must not need Redis.
  //
  // The price of this order: a request with two made-up cookies costs one lookup in Redis before the
  // limiter counts it.
  app.use('/api', loadSession(options.sessionStore));

  // The default rate limit (ADR 0006): every request under `/api` counts against
  // `RATE_LIMIT_DEFAULT_PER_MINUTE`, per user if someone is logged in, otherwise per IP address.
  // Over it: 429 with `Retry-After`. Redis down: fail open, the request goes through with a `warn`
  // line, because reading posts must keep working.
  //
  // Only `/api`. `app.use` matches by prefix, so `/api` covers `/api/v1/...` too (a `/api/*`
  // pattern is not even valid in Express 5). The probes `/health/live` and `/health/ready` stay
  // unlimited: Docker and Kubernetes call them every few seconds, and a 429 there would make a
  // healthy container look broken and get it restarted.
  //
  // Its place in the chain, each reason from one neighbour:
  // - After correlation and request logging: a 429 has a correlation id and a log line.
  // - After CORS: a 429 carries the CORS headers, so a FE on another allowed site can read it;
  //   and CORS answers preflight `OPTIONS` requests itself, so they are never counted.
  // - After the Origin check: a forged write is refused without a trip to Redis.
  // - Before the JSON parser: a request over the limit is refused before its body is read.
  // The auth routes put their stricter limiters on the route itself, so a register request counts
  // against both: the default here, and the register limits there.
  app.use(
    '/api',
    createRateLimiter({
      policy: {
        name: 'default',
        limit: options.rateLimitDefaultPerMinute,
        windowMs: MINUTE_IN_MS,
        failMode: 'open',
      },
      store: options.rateLimitStore('default'),
      logger: options.logger,
      countBy: userOrIpKey,
    }),
  );

  // Parses JSON bodies into `req.body`, before the routes so every route gets it parsed. After the
  // two above, so a rejected body (malformed JSON 400, too large 413) still has a correlation id
  // and its log line. It runs for every request sent as `application/json`, before Express knows
  // whether a route matches; other content types are left alone, and `req.body` stays undefined.
  app.use(express.json({ limit: JSON_BODY_LIMIT }));

  const checks = options.readinessChecks ?? [];
  app.use('/health', probeRoutes(checks));
  app.use('/api/v1/health', publicHealthRoutes(checks));
  // After everything above, because these routes rely on it: the Origin check has already refused
  // forms sent from other sites, and the JSON parser has filled `req.body`, where the limit per
  // email address finds the email. Before the parser, that limiter would see no email at all.
  app.use(
    '/api/v1/auth',
    authRoutes({
      cognito: options.cognito,
      rateLimitStore: options.rateLimitStore,
      logger: options.logger,
      authService,
    }),
  );

  // Acts on what `loadSession` has found: ends broken sessions, checks the CSRF header on writes and
  // extends good sessions.
  //
  // The place decides which routes are protected:
  // - The routes above are not. Register, login and logout must work with old cookies. Otherwise, Ann
  //   could not log in again after her session has expired: she would get a 401 for her old cookies.
  // - Every route below is. So put new routes here, and nobody has to remember the check.
  app.use(
    '/api/v1',
    enforceSession({
      authService,
      sessionStore: options.sessionStore,
      logger: options.logger,
    }),
  );

  // `user-info` and `heartbeat`. The second router under this address: Express tries `authRoutes`
  // above first, and comes here if no route there matches.
  app.use('/api/v1/auth', sessionRoutes());

  // These two always come last, after every route:
  // 1. A request that reaches `notFoundHandler()` matched no route above, so it is a 404. Placed
  //    before a route, it would answer 404 before that route ever got a chance.
  app.use(notFoundHandler());
  // 2. `errorHandler()` turns every error from above (a thrown error, `next(err)`, a rejected
  //    async route, the 404) into a problem+json response. Express only sends an error to error
  //    handlers registered after the place it happened, so this one must be the very last.
  //    It also hands every 5xx to `reportError` (Sentry), the one place that sees them all;
  //    4xx answers are the client's mistake, not a bug, so they are never reported.
  app.use(errorHandler({ reportError: options.reportError }));

  return app;
}
