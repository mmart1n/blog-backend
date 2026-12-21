import express, { type Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import {
  correlationMiddleware,
  requestLogger,
  type Logger,
} from '@blog/observability';
import {
  errorHandler,
  notFoundHandler,
  requireAllowedOrigin,
} from '@blog/http';
import { probeRoutes, publicHealthRoutes } from './health/health.routes.ts';
import type { ReadinessCheck } from './health/health.service.ts';

/**
 * The largest JSON body the API accepts. The parser stops reading at this size and answers
 * 413 `PAYLOAD_TOO_LARGE`, so one huge request cannot fill the server's memory (ADR 0006).
 *
 * 100 KB is far more than any comment or form needs. It is a constant, not an environment
 * variable: it is part of what the API accepts, the same in every environment. If long posts (M7)
 * need more, that one route gets its own larger limit.
 */
const JSON_BODY_LIMIT = '100kb';

export interface AppOptions {
  /**
   * The service's logger, created once in `main.ts`. Required, not optional: every caller has to
   * decide where logs go, so nobody can build an app that silently logs nowhere (or to a default
   * logger without our redaction). Tests pass one that writes into an array, or a silent one.
   */
  logger: Logger;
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
      // Response headers a cross-origin page may read beyond the few basic ones, so its FE can
      // show the correlation id in an error message.
      exposedHeaders: ['X-Request-Id'],
    }),
  );

  // The CSRF check for writes. After the two above, so a refused request has a correlation id and a
  // log line. Before the JSON parser, so a forged request is refused without spending time and
  // memory parsing its body.
  app.use(requireAllowedOrigin(options.allowedOrigins));

  // Parses JSON bodies into `req.body`, before the routes so every route gets it parsed. After the
  // two above, so a rejected body (malformed JSON 400, too large 413) still has a correlation id
  // and its log line. It runs for every request sent as `application/json`, before Express knows
  // whether a route matches; other content types are left alone, and `req.body` stays undefined.
  app.use(express.json({ limit: JSON_BODY_LIMIT }));

  const checks = options.readinessChecks ?? [];
  app.use('/health', probeRoutes(checks));
  app.use('/api/v1/health', publicHealthRoutes(checks));

  // These two always come last, after every route:
  // 1. A request that reaches `notFoundHandler()` matched no route above, so it is a 404. Placed
  //    before a route, it would answer 404 before that route ever got a chance.
  // 2. `errorHandler()` turns every error from above (a thrown error, `next(err)`, a rejected
  //    async route, the 404) into a problem+json response. Express only sends an error to error
  //    handlers registered after the place it happened, so this one must be the very last.
  app.use(notFoundHandler());
  app.use(errorHandler());

  return app;
}
