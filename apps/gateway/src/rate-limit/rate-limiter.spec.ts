import express from 'express';
import { MemoryStore, type Options, type Store } from 'express-rate-limit';
import request from 'supertest';
import { ErrorCode, PROBLEM_CONTENT_TYPE } from '@blog/contracts';
import { errorHandler } from '@blog/http';
import { captureLogger } from '@blog/observability/testing';
import type { RedisClient } from '@blog/redis';
import {
  createRateLimiter,
  createRedisStore,
  type RateLimitPolicy,
} from './rate-limiter.ts';

/**
 * A store that fails the way our Redis store does during an outage: the Redis client refuses
 * every command at once while it is disconnected (`ClientOfflineError`, ADR 0017). Only
 * `increment` is ever called per request; the other two just satisfy the `Store` type.
 *
 * A function that makes a new one, not one shared object: `express-rate-limit` remembers every
 * store it was given, and logs an `error` (`ERR_ERL_STORE_REUSE`) when a second limiter gets the
 * same one, because two limiters sharing one store would count into the same keys. With a shared
 * object, that extra line would break the "exactly one log line" test, but only when another test
 * ran first.
 */
function createFailingStore(): Store {
  return {
    increment: () => Promise.reject(new Error('The client is offline')),
    decrement: () => Promise.resolve(),
    resetKey: () => Promise.resolve(),
  };
}

/**
 * An app with only the limiter on `GET /` and our error middleware after it, as in the real
 * gateway, so a 429 or 503 comes out as problem+json. The policy has small defaults (2 requests a
 * minute, fail open), so each test passes only what it is about.
 *
 * A new `MemoryStore` per call by default: the counts live in the store, so a store shared by
 * two tests would let one test's requests count against the other's limit.
 */
function buildApp(
  policy: Partial<RateLimitPolicy> = {},
  store: Store = new MemoryStore(),
) {
  const log = captureLogger();
  const app = express();

  app.get(
    '/',
    createRateLimiter({
      policy: {
        name: 'test',
        limit: 2,
        windowMs: 60_000,
        failMode: 'open',
        ...policy,
      },
      store,
      logger: log.logger,
    }),
    (_req, res) => {
      res.send('ok');
    },
  );
  app.use(errorHandler());

  return { app, log };
}

/** Sends `count` requests one after another and returns the last response. */
async function sendRequests(app: express.Express, count: number) {
  let response = await request(app).get('/');
  for (let i = 1; i < count; i += 1) {
    response = await request(app).get('/');
  }
  return response;
}

describe('createRateLimiter', () => {
  describe('with a working store', () => {
    // The limit is "this many are allowed", not "this many minus one": an off-by-one here would
    // refuse a visitor's last allowed request.
    it('lets requests through up to the limit', async () => {
      const { app } = buildApp({ limit: 2 });

      const first = await request(app).get('/');
      const second = await request(app).get('/');

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
    });

    // The FE branches on `code`, never on the text, and expects every error as problem+json.
    // Without our `handler`, the library would answer with its own plain-text 429.
    it('answers the request over the limit with 429 problem+json RATE_LIMITED', async () => {
      const { app } = buildApp({ limit: 2 });

      const response = await sendRequests(app, 3);

      expect(response.status).toBe(429);
      expect(response.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
      expect(response.body.code).toBe(ErrorCode.RATE_LIMITED);
    });

    // Without `Retry-After` the FE can only guess when to try again, which usually means at once,
    // counting against the limit again. 60: the whole window, because all three requests came
    // within the same second.
    it('tells the FE when to try again with Retry-After', async () => {
      const { app } = buildApp({ limit: 2, windowMs: 60_000 });

      const response = await sendRequests(app, 3);

      expect(response.headers['retry-after']).toBe('60');
    });

    // `identifier: policy.name`. Without it, the header names no policy, and once there are
    // several limits (login in M5) the FE could not tell which one a response is about.
    it('names the policy in the RateLimit-Policy header', async () => {
      const { app } = buildApp({ name: 'default' });

      const response = await request(app).get('/');

      expect(response.headers['ratelimit-policy']).toContain('"default"');
    });

    // `legacyHeaders: false`: one set of headers with the limit, not the same numbers twice under
    // old and new names.
    it('sends no X-RateLimit-* headers', async () => {
      const { app } = buildApp();

      const response = await request(app).get('/');

      expect(response.headers['x-ratelimit-limit']).toBeUndefined();
    });

    // Protects "build the limiter once, in the factory". A limiter built inside the middleware
    // would get a fresh count on every request: the second request would still show 1 left
    // (`r=1`), and no visitor would ever reach the limit.
    it('builds the count once, not per request', async () => {
      const { app } = buildApp({ limit: 2 });

      const second = await sendRequests(app, 2);

      expect(second.headers['ratelimit']).toContain('r=0');
    });
  });

  describe('when the store fails', () => {
    // ADR 0006: a Redis outage must not stop reading posts. The default limit lets the request
    // through without counting it.
    it('lets the request through when failMode is open', async () => {
      const { app } = buildApp({ failMode: 'open' }, createFailingStore());

      const response = await request(app).get('/');

      expect(response.status).toBe(200);
    });

    // Exactly one line per request, at `warn` (pino's level 40), not `error`: an outage must not
    // flood the error level. `onlyLine` fails on zero or two lines, so this also proves the
    // library does not log its own `error` line next to ours. The fixed message and the
    // `limiter` field are what an operator searches for.
    it('logs one warn line with the limiter name when failMode is open', async () => {
      const { app, log } = buildApp(
        { name: 'test', failMode: 'open' },
        createFailingStore(),
      );

      await request(app).get('/');

      expect(log.onlyLine()).toMatchObject({
        level: 40,
        limiter: 'test',
        msg: 'Rate limit not checked, Redis unavailable',
      });
    });

    // ADR 0006: endpoints such as login must not run without their limit, or passwords could be
    // guessed without any limit during the outage. 503, not the 500 the raw Redis error would
    // become: the request was fine and can be sent again later.
    it('answers 503 problem+json RATE_LIMIT_UNAVAILABLE when failMode is closed', async () => {
      const { app } = buildApp({ failMode: 'closed' }, createFailingStore());

      const response = await request(app).get('/');

      expect(response.status).toBe(503);
      expect(response.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
      expect(response.body.code).toBe(ErrorCode.RATE_LIMIT_UNAVAILABLE);
    });

    // Protects the order of the checks in the wrapper: our own 429 is recognised before the fail
    // mode is applied. In the wrong order, a closed limiter would answer every visitor over the
    // limit with 503 ("we are down") instead of 429 ("wait").
    it('never turns a 429 into a 503', async () => {
      const { app } = buildApp({ limit: 1, failMode: 'closed' });

      const response = await sendRequests(app, 2);

      expect(response.status).toBe(429);
    });
  });
});

// What happens inside Redis (the Lua script, `NOSCRIPT` after a restart, two gateway instances
// sharing one count) needs a real Redis: that is in the integration tests. This checks the part
// our code decides, without any Redis: the store sends its commands through the Redis client it
// was given, under the limiter's own key prefix.
describe('createRedisStore', () => {
  // If the prefix were lost or the same for every limiter, all limits would count into one key:
  // every ordinary request would also use up the 5 login attempts.
  it('counts through our Redis client, under the limiter name as prefix', async () => {
    // A fake Redis client: only `sendCommand`, the one method the store uses. It records every
    // command and answers like Redis would:
    // - `SCRIPT LOAD ...` (the store loading its Lua script): the script's hash, here 'sha'.
    // - Anything else, here the `EVALSHA` that counts: `[count, ms left in the window]`.
    // `as unknown as RedisClient`: the real type has hundreds of methods the store never calls.
    // The double cast says on purpose "this object stands in for that type".
    const sendCommand = vi.fn((args: string[]) =>
      Promise.resolve(args[0] === 'SCRIPT' ? 'sha' : [1, 60_000]),
    );
    const fakeRedis = { sendCommand } as unknown as RedisClient;
    const store = createRedisStore(fakeRedis, 'test');

    // `init` is what `express-rate-limit` calls when a limiter is built: the store loads its
    // script and learns the window. The cast: `init` wants all the limiter's options, and the
    // store reads only `windowMs`.
    await store.init?.({ windowMs: 60_000 } as Options);
    await store.increment('1.2.3.4');

    // One of the commands sent counted the key `rl:test:1.2.3.4`: our prefix, then the IP.
    expect(sendCommand.mock.calls).toContainEqual([
      expect.arrayContaining(['EVALSHA', 'rl:test:1.2.3.4']),
    ]);
  });
});
