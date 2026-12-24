import {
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
