import { hostname } from 'node:os';
import { pino, stdTimeFunctions } from 'pino';
import type { DestinationStream, LevelWithSilent, Logger } from 'pino';
import { isSpanContextValid, trace } from '@opentelemetry/api';
import { CENSOR, SECRET_FIELDS, scrubSecrets } from '../redaction/scrub.ts';
import { getCorrelationId } from '../correlation/correlation.ts';

// Re-exported so services can type a logger parameter (`logger: Logger`) by importing from
// `@blog/observability` alone. Without it, each service would need `pino` as its own dependency
// only for this type, and would be tied to the logging library this package happens to use.
export type { Logger } from 'pino';

export interface LoggerOptions {
  /**
   * The name of the service, for example `gateway`. It is written on every line. In production the
   * logs of all services end up in one place, and this field is how you filter for one of them.
   */
  service: string;

  /**
   * The least important level that still gets written. Levels from most to least important:
   * fatal, error, warn, info, debug, trace (and `silent` writes nothing). With `info`, a
   * `logger.debug(...)` call is skipped, so you can turn on detail while debugging without
   * changing code, only `LOG_LEVEL`.
   *
   * The type is pino's own list of levels, not one imported from `@blog/config`. That way this
   * library does not depend on the config library. TypeScript still checks the two match: the
   * gateway passes `config.LOG_LEVEL` here, and if config ever allowed a level pino does not
   * know, the gateway would stop compiling.
   */
  level: LevelWithSilent;

  /**
   * `true` prints readable, coloured lines (for local development), `false` prints JSON.
   *
   * The caller decides, usually with `config.NODE_ENV === 'development'`. This library cannot
   * check `NODE_ENV` itself, because only `@blog/config` may read environment variables.
   *
   * It must be `false` in production. The readable output comes from `pino-pretty`, which is a
   * dev dependency and is not installed in the Docker image, so the service would crash on start.
   */
  pretty: boolean;

  /**
   * Where the lines are written. Leave it out to write to stdout (the normal case). Tests pass
   * their own object with a `write(line)` method, to collect the lines and check them.
   */
  destination?: DestinationStream;
}

/** The ids the mixin adds to a line. An id that does not exist is left out, not `undefined`. */
interface IdsMixin {
  correlationId?: string;
  traceId?: string;
  spanId?: string;
}

/**
 * Adds the current request's ids to every log line, for example
 * `{"msg":"post created","correlationId":"01938a7c-…","traceId":"4bf92f35…","spanId":"00f0…",…}`.
 *
 * pino calls this on every single line and merges the object it returns into the line. That is
 * how a service or repository gets the ids on its logs without ever seeing the request: it just
 * calls `logger.info(...)`, and the ids come from the async context.
 * - `correlationId`: ours, from `correlation.ts`. Always there inside a request, tracing or not.
 * - `traceId` and `spanId`: from the active OpenTelemetry span, only when tracing is on. Paste the
 *   `traceId` into Jaeger's "Search by Trace ID" box to open the request's waterfall. `spanId` is
 *   the span the line was written in (a route handler, a Redis call, the request itself).
 *
 * Outside a request (startup, shutdown) there is nothing to add, so those lines have no such
 * fields. It runs on every line, so it must stay cheap: read the ids and return, nothing more.
 *
 * It returns a new object on every call, on purpose. pino writes the log call's own fields INTO
 * the returned object (`Object.assign(mixinObject, fields)`). One shared object would collect the
 * fields of every line, so `port` from the startup line would show up on all later lines; a
 * frozen shared object would make every log call with fields throw.
 */
function mixin(): IdsMixin {
  const correlationId = getCorrelationId();
  // `undefined` when no span is active: tracing off, or a line outside any request.
  const spanContext = trace.getActiveSpan()?.spanContext();
  // With tracing off, code that starts a span through the API gets a placeholder span whose ids
  // are all zeros (`00000000000000000000000000000000`). Without this check, those lines would
  // carry a trace id that leads nowhere.
  const hasValidSpan =
    spanContext !== undefined && isSpanContextValid(spanContext);

  const out: IdsMixin = {};

  if (correlationId) {
    out.correlationId = correlationId;
  }

  if (hasValidSpan) {
    out.traceId = spanContext.traceId;
    out.spanId = spanContext.spanId;
  }

  return out;
}

/*
 * Hiding secrets before a log line is written (ADR 0006, "Secrets in logs and errors").
 *
 * Why: logs are read by far more people and tools than the database (log viewers, alerts, error
 * reports, sometimes a screenshot in a ticket). A session cookie or token that lands in a log can
 * be copied and used to log in as that user. So secret values are replaced with `[REDACTED]`:
 *
 *   logger.info({ password: 'hunter2' })   writes   {"password":"[REDACTED]", ...}
 *
 * Two layers do this, because each one misses something the other catches:
 *
 * 1. The scrubber (`redaction/scrub.ts`) hides secret field names (`password`, `token`, ...) at any depth,
 *    inside arrays, in any upper or lower case. It runs on what you pass to a log call. It skips
 *    Node's request and response objects on purpose (see `redaction/scrub.ts`), so it never sees headers.
 *
 * 2. pino's `redact` option works on the final shape of the line, by exact path. It covers the
 *    two places the scrubber cannot reach:
 *    - Headers. Request logging turns the request into `{ req: { headers: { cookie, ... } } }`
 *      after the scrubber has run.
 *    - Child loggers. `logger.child({ user })` fixes fields on every line of that child, and pino
 *      deliberately never passes those fields through the scrubber (see `formatters` below).
 *      So the secret field names are listed here too, at the top level and one level down.
 *      Deeper than that, or in a different case (`Password`), a child logger field is NOT hidden:
 *      put only ids in a child logger, never objects with user data.
 *
 * Both are blocklists, lists of what to hide. A new kind of secret (say, an API key header) is
 * logged in plain text until someone adds it. That is why request logging also writes only the
 * headers it needs, and why you should log the few fields you need, never whole request bodies.
 */

export const REDACT_PATHS = [
  // Secret headers, at the exact paths where request logging writes them.
  'req.headers.cookie', // carries the session id (`__Host-sid`): enough to log in as the user
  'req.headers.authorization', // `Bearer <token>`, for example from Swagger's Authorize button
  'req.headers["x-csrf-token"]', // the CSRF value sent with every write request
  'res.headers["set-cookie"]', // the new session cookie the server sends on login
  // Secret fields of child loggers: 'password' at the top level, '*.password' one level down.
  ...SECRET_FIELDS,
  ...SECRET_FIELDS.map((field) => `*.${field}`),
];

/**
 * Creates the service's main logger.
 *
 * Call it once when the service starts and pass the logger to whatever needs it, instead of
 * every file importing one shared logger. That is dependency injection: a test can then hand in
 * a logger that writes into an array, and check what was logged.
 */
export function createLogger(options: LoggerOptions): Logger {
  const { service, level, pretty, destination } = options;

  const loggerOptions: pino.LoggerOptions = {
    level,

    // `base` holds fields pino adds to every line. By default it is `{ pid, hostname }`, and
    // setting it replaces that default:
    // - `pid` (process id) is left out. In a container the service is always process 1, so every
    //   line would say `"pid":1`, which tells you nothing.
    // - `hostname` is kept. In Docker it is the container id, in Kubernetes the pod name. When two
    //   copies of the gateway run side by side, it tells you which one wrote the line.
    // - `service` is ours, see `LoggerOptions.service`.
    base: { service, hostname: hostname() },

    // pino writes the time as milliseconds since 1970 by default ("time":1797602592345).
    // This makes it a readable date instead: "time":"2026-12-18T14:03:12.345Z".
    timestamp: stdTimeFunctions.isoTime,

    // Layer 1, the scrubber. pino calls `formatters.log` with the object passed to each log call,
    // `logger.info({ user }, 'signed in')`, just before it builds the line.
    // pino also has `formatters.bindings`, but it is no help for secrets: it runs only for `base`,
    // and pino resets it for every child logger. That is why `REDACT_PATHS` covers child loggers.
    formatters: {
      log: scrubSecrets,
    },

    // Adds `correlationId`, `traceId` and `spanId` to every line (see `mixin` above).
    mixin,

    // Layer 2, secret headers and child logger fields (see the comment above `REDACT_PATHS`).
    redact: { paths: REDACT_PATHS, censor: CENSOR },
  };

  // pino always turns a log call into one line of JSON. What follows decides where that line goes.
  // There are three cases, checked in this order.

  // 1. Tests. The test passes its own `destination`, an object with a `write(line)` method that
  //    collects the lines in an array, so the test can check what was logged (for example that a
  //    password was redacted).
  //    This is checked first on purpose: if a test passed both `destination` and `pretty: true`,
  //    case 2 would send the lines to pino-pretty instead, and the test's array would stay empty.
  if (destination) {
    return pino(loggerOptions, destination);
  }

  // 2. Local development. Raw JSON is hard to read in a terminal, so the lines go through
  //    pino-pretty, which prints them as `[14:03:12.345] INFO (gateway): hello`.
  //    pino calls this a "transport": it runs in a separate worker thread, so the service hands
  //    the line over and carries on while the formatting happens in the background. A worker
  //    thread cannot use a plain object from our thread, which is why it cannot be combined with
  //    a test's `destination` (case 1).
  if (pretty) {
    return pino({ ...loggerOptions, transport: { target: 'pino-pretty' } });
  }

  // 3. Production. Plain JSON lines on stdout. Docker or Kubernetes collects whatever a container
  //    prints to stdout and ships it to the log system, which needs JSON to search by field
  //    (for example `service = gateway AND level = error`). The service never writes log files
  //    itself ("logs as event streams", from the twelve-factor app).
  return pino(loggerOptions);
}
