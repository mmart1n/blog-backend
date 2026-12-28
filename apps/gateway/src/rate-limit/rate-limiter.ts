import { ErrorCode } from '@blog/contracts';
import {
  AppError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from '@blog/http';
import type { Logger } from '@blog/observability';
import type { RedisClient } from '@blog/redis';
import type { RequestHandler, Request } from 'express';
import { rateLimit, type Store } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';

/**
 * One limit from ADR 0006: how many requests per time window, and what to do when Redis is down.
 *
 * The default limit is `{ name: 'default', limit: 300, windowMs: 60_000, failMode: 'open' }`;
 * login (M5) will be `{ name: 'login', limit: 5, windowMs: 15 * 60_000, failMode: 'closed' }`.
 */
export interface RateLimitPolicy {
  /**
   * Short and stable, for example `default` or `login`. It becomes the Redis key prefix, the
   * name in the `RateLimit-Policy` response header, and the `limiter` field of the log line.
   */
  name: string;
  /** How many requests one key (an IP address, or an email) gets per window. The next gets 429. */
  limit: number;
  /**
   * The window in milliseconds. The count starts at a key's first request and is deleted after
   * this long, so the next request starts again from 1.
   */
  windowMs: number;
  /**
   * What happens to a request when Redis cannot be reached, so its count cannot be checked.
   * Each limiter decides by its own policy, so during one outage a request to read posts can pass
   * the `default` limiter (open) while a login request is refused by the `login` limiter (closed).
   * - `open`: let it through, with a `warn` log line. A Redis outage must not stop people from
   *   reading posts; the limit there only protects against heavy traffic.
   * - `closed`: refuse it with 503. For endpoints where "no limit" is the danger itself: login
   *   (unlimited password guessing during the outage) and new translations (paid per request).
   */
  failMode: 'open' | 'closed';
}

interface RateLimiterOptions {
  policy: RateLimitPolicy;
  /**
   * Where the counts live: `createRedisStore` in the app, an in-memory store in unit tests.
   * Passed in rather than built here, so unit tests can count without a Redis, or use a store
   * that fails on purpose to test the fail modes.
   */
  store: Store;
  logger: Logger;
  /**
   * What to count by: takes a request and returns the key to count it under, for example a hash of
   * the email in the body. Leave it out to count by IP address.
   *
   * `undefined` means "this request has nothing to count by" (no email in the body): it goes
   * through uncounted. The function must not throw on a strange request, such as one without a
   * body: the limiter would take that error for a Redis outage.
   */
  countBy?: (req: Request) => string | undefined;
}

/** The counts in Redis, under keys starting with `rl:<name>:`. One store per limiter. */
export function createRedisStore(redis: RedisClient, name: string): Store {
  // In Redis, not in the gateway's memory: every gateway instance then shares one count per IP
  // address. With a count in each instance's memory, two instances would let every IP address
  // send twice the limit, and a gateway restart would reset every count to 0.
  //
  // How the store counts: a small Lua script that Redis runs as one step, "create the key with
  // value 1 and an expiry of `windowMs`, or if it exists add 1". As one step, two gateway
  // instances counting the same IP address at the same moment cannot lose a request.
  // The store loads the script into Redis once and then calls it by its hash. A restarted Redis
  // has forgotten the script and answers `NOSCRIPT`; the store then loads it again and retries,
  // so counting goes on without a gateway restart. The same retry covers a gateway that started
  // while Redis was still down.
  return new RedisStore({
    // Keeps the limiters' counts apart: `rl:default:203.0.113.7` and `rl:login:203.0.113.7` are
    // two counts for the same IP address. With one shared prefix, every ordinary request would
    // also count against the 5 login attempts. `express-rate-limit` refuses one store shared by
    // two limiters for the same reason.
    prefix: `rl:${name}:`,
    // The store sends its commands through our one shared Redis client, so there is no second
    // connection to Redis, and the Redis client's settings apply (fail at once while Redis is
    // unreachable, ADR 0017).
    // The cast: node-redis types a reply as anything Redis can return, while the store's type only
    // allows what its own Lua scripts return (numbers, strings, lists of them). Those scripts are
    // the only commands the store sends, so the narrower type is true here.
    sendCommand: (...args: string[]) =>
      redis.sendCommand(args) as Promise<RedisReply>,
  });
}

/** Express middleware that applies one `RateLimitPolicy`, per IP address or per `countBy` key. */
export function createRateLimiter({
  policy,
  store,
  logger,
  countBy,
}: RateLimiterOptions): RequestHandler {
  // Built once, here, never inside the middleware below: a new limiter per request would mean a
  // new store per request, each loading its script into Redis again.
  const limiter = rateLimit({
    // Which count a request belongs to. Two cases:
    //
    // 1. If `countBy` function is not provided: both options (`skip` and `keyGenerator`) stay `undefined`,
    //    and the library counts by `req.ip`. That is only right if `trust proxy` is right (`TRUST_PROXY_HOPS`,
    //    set in `app.ts`). Too few hops: every request seems to come from nginx, and all visitors share one limit.
    //    If `trust proxy` is set to `true`: whoever sends the request could write any IP address into
    //    `X-Forwarded-For` and get a fresh limit with every request. The library counts IPv6 addresses by their
    //    first 56 bits: one home internet connection usually gets a whole block of them, so counting each address
    //    alone could be dodged by switching to the next one. A `keyGenerator` of our own for IP addresses would lose that.
    //
    // 2. With `countBy`: the library asks `skip` first. `true` means "don't count this request,
    //    let it through", and Redis is never asked, so it passes even during an outage. Without
    //    this, all requests that have no email would share one count, and strangers would use up
    //    each other's limit.
    skip: countBy ? (req) => countBy(req) === undefined : undefined,
    //    Requests without a key were already skipped above, so `key` is never `undefined` here.
    //    TypeScript can't know that, so we have to say what happens if it is.
    //    We throw, because it would mean that `skip` is broken, and the error shows up in the log.
    //    Returning '' instead of throwing an Error would also satisfy TypeScript, but then a broken `skip`
    //    would go unnoticed, while everyone without an email shares one count, under the key ''.
    keyGenerator: countBy
      ? (req) => {
          const key = countBy(req);
          if (key === undefined) {
            throw new Error('Rate limiter: no key for a request not skipped');
          }
          return key;
        }
      : undefined,
    windowMs: policy.windowMs,
    limit: policy.limit,
    // The name shown in the `RateLimit-Policy` header (see `standardHeaders`), so the FE can tell
    // which limit a response is about: `default` or, later, `login`.
    identifier: policy.name,
    // Which headers tell the FE about the limit. With 'draft-8', every response under `/api` gets
    // two headers, in the format of an IETF draft that is on its way to becoming the standard:
    //
    //   RateLimit-Policy: "default"; q=300; w=60
    //     The rule: this limit is called "default", 300 requests (q, quota) per 60 seconds (w).
    //   RateLimit: "default"; r=297; t=42
    //     The state right now: 297 requests left (r, remaining), and the count resets in 42
    //     seconds (t).
    //
    // So the FE can slow down before it reaches the limit instead of after. Once over the limit,
    // the 429 response also carries `Retry-After: 42`: the older, standard header that says "wait
    // this many seconds". HTTP libraries and browsers' fetch wrappers know that one, so it is the
    // one the FE should use to decide when to try again.
    standardHeaders: 'draft-8',
    // Without this, every response would also carry `X-RateLimit-Limit`, `X-RateLimit-Remaining`
    // and `X-RateLimit-Reset`: the same numbers under older, unofficial names that many APIs used
    // before the draft. Sending both would give the FE two sets of headers to keep in step for
    // the same information.
    legacyHeaders: false,
    store,
    // Over the limit, the library would send its own plain-text 429. Handing an error to `next`
    // instead makes it a problem+json response from our error middleware, like every other error,
    // in the language the FE asked for. The `Retry-After` header set before this survives.
    handler: (_req, _res, next) => {
      next(new TooManyRequestsError());
    },
    // The library's own messages go to our logger instead of `console`. Plain console text has
    // no correlation id, and none of our redaction of secrets. Both levels map to ours:
    // - `error`: something is wrong and the limit may not work as meant. Two cases:
    //   - At startup, the library checks our setup and finds a mistake, for example `trust proxy`
    //     set to `true`, so every IP address could be faked.
    //   - The store could not load its Lua script, which it does as soon as the limiter is
    //     created. One line per limiter; the store loads it on the first request once Redis is
    //     back. This is why `main.ts` creates the app only after the Redis client has connected:
    //     before that, the Redis client refuses every command, and this `error` would appear on
    //     every start, even with Redis up.
    // - `warn`: a notice about our own options that still work, for example an option the
    //   library has deprecated, or one whose meaning changed between versions (`limit: 0`
    //   used to mean "no limit", now it blocks every request). Worth fixing at the next upgrade.
    // Each of these checks logs at most once per limiter, never once per request.
    logger: {
      error: (err, msg) => logger.error({ err }, msg),
      warn: (err, msg) => logger.warn({ err }, msg),
    },
  });

  // Why we wrap the limiter instead of using it directly: what should happen when Redis is down.
  // `express-rate-limit` has an option for that, `passOnStoreError`, and neither of its two values
  // does what ADR 0006 asks:
  // - `true` lets the request through, but logs at `error`, once per request. A Redis outage would
  //   then write an error line for every request (and later send each one to Sentry), burying the
  //   one error line that matters, the Redis client's "Redis connection error".
  // - `false` hands Redis's own error to Express's `next`. Our error middleware does not know that
  //   error, so it answers 500 `INTERNAL_ERROR` ("a bug on our side"), not 503
  //   `RATE_LIMIT_UNAVAILABLE` ("down for now, try again later").
  // So the option stays at `false`, and this wrapper turns Redis's error into what the policy
  // says: a `warn` line and pass (open), or a 503 (closed).
  //
  // How the wrapper gets the limiter's decision: the limiter never returns it. It calls the `next`
  // it is given: `next()` to let the request through, `next(err)` otherwise. So the limiter gets
  // our own callback instead of Express's `next`, and only our callback calls Express's `next`,
  // exactly once. Calling both would answer one request twice ("Cannot set headers after they
  // are sent").
  // `void`: the limiter also returns a promise, which only resolves when it is done. Every error
  // already reaches our callback, so there is nothing to wait for.
  return (req, res, next) => {
    void limiter(req, res, (err?: unknown) => {
      // Under the limit.
      if (err === undefined) {
        next();
        return;
      }

      // Our own 429 from `handler` above. Checked before the fail modes, or every 429 would turn
      // into a 503 (closed) or be let through as if Redis were down (open).
      if (err instanceof AppError) {
        next(err);
        return;
      }

      // Anything else is the store failing: Redis is unreachable (`ClientOfflineError` from the
      // Redis client) or answered with an error.
      // Fail open: one `warn` line per request let through without a limit. `warn`, not `error`,
      // so an outage does not flood the error level (and Sentry, later): the one `error` line of
      // the outage comes from the Redis client (ADR 0017). A fixed message, with the limiter's
      // name as a field, so one search finds every unlimited request of every limiter.
      if (policy.failMode === 'open') {
        logger.warn(
          { err, limiter: policy.name },
          'Rate limit not checked, Redis unavailable',
        );
        next();
        return;
      }

      // Fail closed: refuse with 503, which tells the FE the request itself was fine and can be
      // sent again later. The Redis error stays as `cause`, so the request's log line shows why.
      next(
        new ServiceUnavailableError(ErrorCode.RATE_LIMIT_UNAVAILABLE, {
          cause: err,
        }),
      );
    });
  };
}
