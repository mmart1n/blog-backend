import {
  awsEnvSchema,
  errorReportingEnvSchema,
  originListSchema,
  originSchema,
  redisEnvSchema,
  tracingEnvSchema,
} from './env-schemas.ts';

describe('originSchema', () => {
  // The forms a browser really sends in `Origin`, with and without a port.
  it.each([
    'https://localhost',
    'http://localhost:4200',
    'https://example.com',
  ])('accepts the bare origin %s', (origin) => {
    expect(originSchema.safeParse(origin).success).toBe(true);
  });

  // Each of these could never equal a browser's `Origin`, so allowing it would silently block the
  // site it was meant for. Refused here, they stop the service at startup instead.
  it.each([
    { name: 'a trailing slash', value: 'https://example.com/' },
    { name: 'a path', value: 'https://example.com/blog' },
    { name: 'no scheme', value: 'example.com' },
    { name: 'a scheme other than http or https', value: 'ftp://example.com' },
    { name: 'an uppercase host', value: 'https://Example.com' },
  ])('refuses an origin with $name', ({ value }) => {
    expect(originSchema.safeParse(value).success).toBe(false);
  });

  // zod runs the refine even after the URL check failed. With `new URL` there, this call would
  // throw and crash the startup with a stack trace instead of the config error.
  it('refuses a value that is not a URL without throwing', () => {
    expect(originSchema.safeParse('not url value').success).toBe(false);
  });
});

describe('originListSchema', () => {
  // An unset or empty variable means "no extra origins", not an error.
  it.each([undefined, ''])('gives an empty list for %s', (value) => {
    expect(originListSchema.parse(value)).toEqual([]);
  });

  // Spaces after commas and a trailing comma are normal in hand-written config.
  it('splits on commas, trims spaces and drops empty entries', () => {
    expect(originListSchema.parse('https://a.com, https://b.com,')).toEqual([
      'https://a.com',
      'https://b.com',
    ]);
  });

  // The error names the entry (`CORS_ALLOWED_ORIGINS.1`), so a long list is easy to fix. Two issues
  // for one entry: the URL check and the origin refine both report.
  it('refuses the list when one entry is not an origin, and points at that entry', () => {
    const result = originListSchema.safeParse('https://a.com,example.com');
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([[1], [1]]);
  });
});

describe('redisEnvSchema', () => {
  // The three real forms: dev mode on the host, prod-like mode in compose (the service name as
  // host), and prod with TLS (`rediss://`).
  it.each([
    'redis://:secret@localhost:6379',
    'redis://:secret@redis:6379',
    'rediss://:secret@cache.example.com:6379',
  ])('accepts %s', (url) => {
    expect(redisEnvSchema.safeParse({ REDIS_URL: url }).success).toBe(true);
  });

  // Each of these would get past startup and fail only at the first Redis command, far from the
  // config that caused it. `no host` and `a missing //` are why the schema checks `hostname`:
  // both are valid URLs with an empty host.
  it.each([
    { name: 'another scheme', value: 'http://localhost:6379' },
    { name: 'no scheme', value: 'localhost:6379' },
    { name: 'no host', value: 'redis://' },
    { name: 'a missing //', value: 'redis:secret@localhost' },
    { name: 'an empty value', value: '' },
  ])('refuses a URL with $name', ({ value }) => {
    expect(redisEnvSchema.safeParse({ REDIS_URL: value }).success).toBe(false);
  });

  // No default on purpose: a service that needs Redis must not start without knowing where it is.
  it('refuses a missing REDIS_URL', () => {
    expect(redisEnvSchema.safeParse({}).success).toBe(false);
  });

  // The URL holds the password, and a config error ends up in the startup logs (and later in
  // Sentry). If a future change made the message quote the value, for example
  // `must be a redis URL, got ${value}`, the password would leak there. `error.message` is every
  // issue as one string, so this checks all of them at once.
  it('never puts the password in the error message', () => {
    const result = redisEnvSchema.safeParse({
      REDIS_URL: 'http://:topsecret@localhost:6379',
    });
    expect(result.success).toBe(false);
    expect(result.error?.message).not.toContain('topsecret');
  });
});

describe('tracingEnvSchema', () => {
  // The value `.env.example` uses for dev mode.
  it('accepts http://localhost:4318', () => {
    expect(
      tracingEnvSchema.safeParse({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
      }).success,
    ).toBe(true);
  });

  // A wrong value stops the service at startup instead of turning tracing silently off:
  // - `localhost:4318`: the scheme is missing (a URL parser reads `localhost` as the scheme);
  // - `ftp://x`: a scheme the OTLP exporter can't send to;
  // - `''`: `OTEL_EXPORTER_OTLP_ENDPOINT=` with no value, more likely a mistake than a choice.
  it.each(['localhost:4318', 'ftp://x', ''])('refuses %s', (url) => {
    expect(
      tracingEnvSchema.safeParse({ OTEL_EXPORTER_OTLP_ENDPOINT: url }).success,
    ).toBe(false);
  });

  // Unset is allowed and means "tracing off". `{}` is what a missing variable looks like.
  it('unset gives undefined', () => {
    const result = tracingEnvSchema.safeParse({});
    // `success` first: a failed parse also has no `data`, so the second line alone would pass.
    expect(result.success).toBe(true);
    expect(result.data?.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
  });
});

// The DSNs here are made up, in the shape of a real one. Never paste a real DSN into a test: the
// repo is public, and anyone with it can send junk errors to that Sentry project.
describe('errorReportingEnvSchema', () => {
  it('accepts a DSN-shaped URL', () => {
    expect(
      errorReportingEnvSchema.safeParse({
        SENTRY_DSN: 'https://abc@o1.ingest.de.sentry.io/2',
      }).success,
    ).toBe(true);
  });

  // A wrong value stops the service at startup instead of turning error reporting silently off:
  // - `http://...`: Sentry accepts HTTPS only, and the key would travel in clear text;
  // - `not-a-url`: something else pasted by mistake;
  // - `''`: `SENTRY_DSN=` with no value, usually a deploy step that failed to fill it in.
  it.each(['http://abc@o1.ingest.de.sentry.io/2', 'not-a-url', ''])(
    'refuses %s',
    (url) => {
      expect(
        errorReportingEnvSchema.safeParse({ SENTRY_DSN: url }).success,
      ).toBe(false);
    },
  );

  // Unset is allowed and means "report nothing". `{}` is what a missing variable looks like.
  it('unset gives undefined', () => {
    const result = errorReportingEnvSchema.parse({});

    expect(result.SENTRY_DSN).toBeUndefined();
  });

  // Config errors end up in the logs, so the message must not repeat the DSN's key. The key is a
  // word that appears nowhere in our own message, so finding it would mean the value leaked.
  it('never puts the key in the error message', () => {
    const result = errorReportingEnvSchema.safeParse({
      SENTRY_DSN: 'http://topsecretkey@o1.ingest.de.sentry.io/2',
    });

    expect(result.success).toBe(false);
    expect(result.error?.message).not.toContain('topsecretkey');
  });

  // Without the variable, errors are still labelled, as `local`.
  it('SENTRY_ENVIRONMENT defaults to local', () => {
    const result = errorReportingEnvSchema.parse({
      SENTRY_DSN: 'https://abc@o1.ingest.de.sentry.io/2',
    });

    expect(result.SENTRY_ENVIRONMENT).toBe('local');
  });

  // Refused, so the service stops at startup:
  // - `staging`: a name outside local, dev and prod would create a new environment in Sentry that
  //   no filter or alert covers;
  // - `''`: `SENTRY_ENVIRONMENT=` with no value. It does not fall back to `local`: zod's
  //   `.default()` applies only when the value is missing (`undefined`), not when it is empty. As
  //   for the DSN, an empty value is more likely a mistake than a choice. (Compose can't produce
  //   it: `${SENTRY_ENVIRONMENT:-local}` treats empty like missing.)
  // The message lists the allowed values (it contains `local`), so the fix is obvious. It does not
  // repeat the wrong value, which is why the check is for `local` and not for the input.
  it.each(['staging', ''])('SENTRY_ENVIRONMENT refuses %s', (environment) => {
    const result = errorReportingEnvSchema.safeParse({
      SENTRY_DSN: 'https://abc@o1.ingest.de.sentry.io/2',
      SENTRY_ENVIRONMENT: environment,
    });

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('local');
  });
});

describe('awsEnvSchema', () => {
  it.each(['http://localhost:4566', 'http://floci:4566'])(
    'accepts the endpoint %s',
    (url) => {
      // The two addresses of Floci: from the Mac (`npm run dev`) and from inside a container
      // (`npm run stack`). The second host has no dot, which a stricter URL rule could refuse.
      const result = awsEnvSchema.safeParse({
        AWS_REGION: 'eu-central-1',
        AWS_ENDPOINT_URL: url,
      });

      expect(result.success).toBe(true);
    },
  );

  it('accepts a missing endpoint', () => {
    // This is production: without an endpoint, the AWS SDK calls the real AWS. If the variable were
    // required, no service could start there.
    const result = awsEnvSchema.safeParse({ AWS_REGION: 'eu-central-1' });

    // `success` first: a failed parse also has no `data`, so the second line alone would pass.
    expect(result.success).toBe(true);
    expect(result.data?.AWS_ENDPOINT_URL).toBeUndefined();
  });

  it.each([
    { name: 'no scheme', value: 'localhost:4566' },
    { name: 'another scheme', value: 'ftp://localhost:4566' },
    { name: 'no host', value: 'http://' },
    { name: 'an empty value', value: '' },
  ])('refuses an endpoint with $name', ({ value }) => {
    const result = awsEnvSchema.safeParse({
      AWS_REGION: 'eu-central-1',
      AWS_ENDPOINT_URL: value,
    });

    // The path proves that the endpoint is the reason. `success: false` alone would also pass if
    // something else in the test's input were wrong.
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([
      ['AWS_ENDPOINT_URL'],
    ]);
  });

  it.each([
    { name: 'a missing', value: undefined },
    { name: 'an empty', value: '' },
  ])('refuses $name AWS_REGION', ({ value }) => {
    // Two cases, because they fail for different reasons: a missing value is not a text at all,
    // while an empty one (`AWS_REGION=` in `.env`) is a text, and only `.min(1)` refuses it.
    const result = awsEnvSchema.safeParse({ AWS_REGION: value });

    expect(result.error?.issues.map((issue) => issue.path)).toEqual([
      ['AWS_REGION'],
    ]);
  });
});
