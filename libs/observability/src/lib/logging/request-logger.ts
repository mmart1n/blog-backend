import type { Logger, SerializedRequest, SerializedResponse } from 'pino';
import { pinoHttp, type HttpLogger } from 'pino-http';
import { getCorrelationId } from '../correlation/correlation.ts';
import { randomUUIDv7 } from 'node:crypto';

/**
 * Express middleware that writes one log line per HTTP request, automatically, when the response
 * has been sent:
 *
 *   {"level":30,"msg":"request completed","req":{"id":"01938a7c-…","method":"POST",
 *    "url":"/api/v1/posts","userAgent":"Mozilla/5.0 …"},"res":{"statusCode":201},
 *    "responseTime":42,"correlationId":"01938a7c-…","service":"gateway",…}
 *
 * That gives every request a record of what was asked, what was answered and how long it took,
 * without any route having to log it. It uses the `logger` passed in, so the line gets the same
 * redaction, `service`, `hostname` and `correlationId` as every other line.
 *
 * Register it right after `correlationMiddleware()`: it reads the correlation id that middleware
 * created (see `genReqId` below).
 */
export function requestLogger(logger: Logger): HttpLogger {
  return pinoHttp({
    logger,

    // pino-http gives every request an id (`req.id`, written as `req.id` on the line). By default
    // it would make up its own counter (1, 2, 3, ...), which would be a second, different id for
    // the same request. Using the correlation id instead keeps one id per request everywhere: in
    // the `X-Request-Id` header, in `req.id` and in `correlationId`.
    // The fallback only matters if someone registers this middleware without
    // `correlationMiddleware()` in front of it: the line then still gets a unique id.
    genReqId: () => getCorrelationId() ?? randomUUIDv7(),

    // The level of the line depends on how the request ended, so problems stand out:
    // - `error` for a crash or a 5xx status: our fault, someone should look at it (and alerts
    //   later trigger on error lines).
    // - `warn` for a 4xx status: the client's mistake (bad input, not logged in, not found).
    //   Worth seeing, for example a spike in 401s, but nobody needs to be woken up for it.
    // - `info` for everything else.
    // `err` is checked first: a request can fail with an error even when the status still says
    // 200, for example when the connection breaks while the response is being written.
    customLogLevel: (_req, res, err) => {
      if (err || res.statusCode >= 500) {
        return 'error';
      }

      if (res.statusCode >= 400) {
        return 'warn';
      }

      return 'info';
    },

    // Docker and Kubernetes call the probes (`/health/live`, `/health/ready`) every few seconds.
    // Logging those would bury the real requests under thousands of identical lines.
    // Only the probes are skipped: note the trailing slash. The public `/api/v1/health` endpoint
    // is a real API call and is still logged.
    autoLogging: {
      ignore: (req) => req.url?.startsWith('/health/') ?? false,
    },

    // Serializers decide which fields of the request and response end up on the line.
    // By default pino-http logs every header. These write only the few fields we need: an
    // allowlist. That is safer than logging everything and hiding some (a blocklist, like the
    // logger's `redact` paths): a new secret header, say an API key, is never logged here unless
    // someone adds it on purpose. The `redact` paths stay as a second layer in case this changes.
    //
    // The parameter types matter: pino types serializers loosely, so without them `req` would be
    // `any`, and a typo like `req.methd` would compile and quietly log nothing.
    serializers: {
      req(req: SerializedRequest) {
        return {
          id: req.id,
          method: req.method,
          // The full path, even inside an Express router (pino uses `req.originalUrl` here).
          // Includes the query string, so the API must never take secrets in the query: tokens,
          // codes and passwords always go in the body or a header.
          url: req.url,
          // Which client made the call (browser, curl, a bot): useful when one of them misbehaves.
          userAgent: req.headers['user-agent'],
        };
      },
      res(res: SerializedResponse) {
        return { statusCode: res.statusCode };
      },
    },
  });
}
