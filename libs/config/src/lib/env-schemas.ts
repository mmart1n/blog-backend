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

/**
 * Where a service sends its trace spans: the base URL of an OTLP receiver (Jaeger locally, a
 * Collector in prod), such as `http://localhost:4318`. 4318 is the OTLP-over-HTTP port. Optional
 * on purpose: unset means tracing is off, so unit tests, CI and a quick start need no Jaeger.
 * The name is the standard OpenTelemetry one, so anyone who knows OTel recognises it.
 */
export const tracingEnvSchema = z.object({
  OTEL_EXPORTER_OTLP_ENDPOINT: z
    .url({
      // `http` or `https` only. Refuses `localhost:4318`, which a URL parser reads as the scheme
      // `localhost`, and `grpc://...`: we send OTLP over HTTP, not gRPC (port 4317).
      protocol: /^https?$/,
      // A real host name is required, so `http://` with no host is refused.
      hostname: z.regexes.hostname,
      // The rule and an example, so a typo gives a startup error that says how to fix it.
      error:
        'must be an http:// or https:// URL with a host, such as http://localhost:4318',
    })
    // Not set: `undefined`, and tracing stays off. Set but empty (`OTEL_EXPORTER_OTLP_ENDPOINT=`)
    // is refused, because an empty value is more likely a mistake than a way to turn tracing off.
    .optional(),
});

/**
 * Where a service reports unexpected errors: Sentry (ADR 0021). Optional on purpose, like tracing:
 * unset means nothing is sent, so unit tests, CI and a developer without a Sentry account run the
 * plain service.
 */
export const errorReportingEnvSchema = z.object({
  // The DSN ("data source name") is the address of one Sentry project, with a key in it:
  // https://<key>@o<org>.ingest.de.sentry.io/<project>. The key only allows sending errors to
  // that project, not reading them, but anyone who has it can fill the project's monthly quota
  // with junk. So the real one lives in `.env` only, never in the repo.
  SENTRY_DSN: z
    .url({
      // `https` only: Sentry accepts errors over HTTPS only, and the key must not travel in
      // clear text.
      protocol: /^https$/,
      // A real host name is required, so `https://` with no host is refused.
      hostname: z.regexes.hostname,
      // The rule and an example of the shape, so a pasted wrong URL gives a startup error that
      // says how to fix it. Never the value itself: the DSN holds the key, and config errors end
      // up in the logs.
      error:
        'must be an https:// URL with a host, such as https://<key>@o<org>.ingest.de.sentry.io/<project>',
    })
    // Not set: `undefined`, and nothing is reported. Set but empty (`SENTRY_DSN=`) is refused,
    // as for tracing: an empty value usually means a deploy step that should have filled it in
    // failed, and silently running without error reporting is the worst outcome, because nobody
    // notices that errors stopped arriving. (Compose passes it with `SENTRY_DSN:` and no value,
    // which leaves it unset rather than empty when `.env` has none.)
    .optional(),
  // Shown on every error in Sentry, so local experiments can be filtered out of prod's errors.
  // Only our three environments: a typo such as `prd` stops the service at startup, instead of
  // quietly creating a fourth environment in Sentry that no filter or alert covers.
  SENTRY_ENVIRONMENT: z.enum(['local', 'dev', 'prod']).default('local'),
});

/** Where the AWS services are, for every service of ours that calls one (Cognito, S3, SQS, ...). */
export const awsEnvSchema = z.object({
  // For example `eu-central-1`. No default on purpose: with a wrong region, the service would start
  // and then fail at its first AWS call.
  // `.min(1)`, because `AWS_REGION=` in `.env` is an empty text, not a missing value, and a plain
  // `z.string()` accepts an empty text.
  AWS_REGION: z.string().min(1),
  // The address to send AWS calls to instead of the real AWS. Two cases:
  // - Locally it is Floci, our local AWS: `http://localhost:4566`, or `http://floci:4566` from
  //   inside a container.
  // - On real AWS it is not set. The AWS SDK then finds the right address from the region.
  // The name is the standard AWS one, so anyone who knows the AWS tools recognises it.
  AWS_ENDPOINT_URL: z
    .url({
      // `http` or `https` only. Refuses `localhost:4566`, which a URL parser reads as the scheme
      // `localhost`. `http` is allowed because Floci has no certificate.
      protocol: /^https?$/,
      // A real host name is required, so `http://` with no host is refused.
      hostname: z.regexes.hostname,
      // The rule and an example, so a typo gives a startup error that says how to fix it.
      error:
        'must be an http:// or https:// URL with a host, such as http://localhost:4566',
    })
    // Not set is fine (real AWS). Set but empty (`AWS_ENDPOINT_URL=`) is refused: it is more likely
    // a forgotten value, and local calls would then go to the real AWS without anyone noticing.
    .optional(),
});
