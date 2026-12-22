import { z } from 'zod';

/** Variables every service understands. */
export const baseEnvSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
});

/**
 * One web origin: scheme, host and optional port, nothing else. `https://localhost` and
 * `http://localhost:4200` pass; `https://example.com/`, `https://example.com/blog`, `example.com`
 * and `ftp://example.com` do not.
 *
 * Browsers send exactly this form in the `Origin` header, and the check compares strings. A
 * config value with a trailing slash or a path could never match, so the origin you meant to allow
 * would be refused on every request, with no error anywhere. Refusing it here stops the service at
 * startup instead, naming the variable.
 */
export const originSchema = z
  // A parseable URL whose scheme is http or https (`protocol` is a regex on the scheme, without
  // the `:`). This alone refuses `example.com` and `ftp://example.com`.
  .url({ protocol: /^https?$/ })
  // The URL's `origin` is the browser's own normal form of the value: it drops the path and a
  // trailing slash, and lowercases the host. If that changes the value, the value was not a bare
  // origin. `URL.parse('https://example.com/')?.origin` is `'https://example.com'`, so it fails.
  //
  // `URL.parse`, not `new URL`: zod runs this refine even when the URL check above already failed,
  // and `new URL('example.com')` throws, which would crash the startup with a stack trace instead
  // of the usual message. `URL.parse` returns `null` for those, and `null?.origin` never matches.
  .refine((value) => URL.parse(value)?.origin === value, {
    message:
      'must be an origin such as https://example.com, with no path or trailing slash',
  });

/**
 * A comma-separated list of origins, as one environment variable, turned into an array:
 * `'https://a.com, https://b.com'` gives `['https://a.com', 'https://b.com']`. Missing or empty
 * gives `[]`. Every entry must pass `originSchema`.
 */
export const originListSchema = z
  // Missing behaves like empty: no origins.
  .string()
  .default('')
  // Plain JavaScript, no checks yet. Spaces after commas are trimmed, and empty parts (from `''`
  // or a trailing comma) are dropped, so `'a, b,'` gives `['a', 'b']`.
  .transform((value) =>
    value
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ''),
  )
  // `pipe` hands the transform's output to a second schema, which checks every entry with the
  // same rule as a single origin. A bad entry is reported with that rule's own message and its
  // position, for example `CORS_ALLOWED_ORIGINS.1: must be an origin such as ...`.
  .pipe(z.array(originSchema));

/** Variables for services that expose an HTTP server. */
export const httpServerEnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});

/**
 * Where Redis is, for every service that uses it (gateway, notifications, worker, ...). One URL
 * holds the scheme, password, host and port: `redis://:password@localhost:6379`. `rediss://` (two
 * s) turns TLS on, as ElastiCache needs in prod. No default on purpose: a guessed address would
 * only fail later, at the first command, with a less clear error.
 */
export const redisEnvSchema = z.object({
  REDIS_URL: z.url({
    // The scheme without the `:`: `redis` or `rediss`. Refuses `http://localhost:6379`, and
    // `localhost:6379`, which a URL parser reads as the scheme `localhost`.
    protocol: /^rediss?$/,
    // A real host name is required. Without this, `redis://` (no host) and
    // `redis:secret@localhost` (missing `//`, so the "host" is empty) would still count as URLs.
    hostname: z.regexes.hostname,
    // Our own message, because the value holds the password: the message names the rule, never
    // the value, so a config error in the logs leaks nothing.
    error:
      'must be a redis:// or rediss:// URL with a host, such as redis://:password@localhost:6379',
  }),
});
