import { ConfigError } from '@blog/config';
import { loadConfig } from './config.ts';

// `loadConfig` reads the real environment, and locally Nx loads `.env` into it, while CI has no
// `.env`. So every test sets the variables it depends on, and removes the ones whose default it
// checks (`undefined` removes a variable). Otherwise a test passes on one machine and fails on
// another, depending on what that machine's `.env` contains.
describe('loadConfig', () => {
  beforeEach(() => {
    // The required variables, so each test only has to change what it is about. Without one of
    // them, every "rejects ..." test would still pass, for the wrong reason: the missing variable
    // throws the ConfigError, not the value under test.
    vi.stubEnv('PUBLIC_ORIGIN', 'https://localhost');
    vi.stubEnv('REDIS_URL', 'redis://:secret@localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // The safe defaults are part of the security design: trust no proxy, allow no extra origins,
  // and the ADR 0006 limit when nobody tuned it.
  it('uses defaults', () => {
    vi.stubEnv('PORT', undefined);
    vi.stubEnv('TRUST_PROXY_HOPS', undefined);
    vi.stubEnv('CORS_ALLOWED_ORIGINS', undefined);
    vi.stubEnv('RATE_LIMIT_DEFAULT_PER_MINUTE', undefined);

    expect(loadConfig()).toMatchObject({
      PORT: 3000,
      TRUST_PROXY_HOPS: 0,
      RATE_LIMIT_DEFAULT_PER_MINUTE: 300,
      CORS_ALLOWED_ORIGINS: [],
    });
  });

  it('rejects an invalid PORT', () => {
    vi.stubEnv('PORT', 'abc');
    expect(() => loadConfig()).toThrow(ConfigError);
  });

  // Environment variables are always strings. `toBe(1)` fails for the string '1', so this proves
  // the value is converted, and the limiter gets a number it can compare a count with.
  // '1' on purpose: the smallest value allowed, so it also proves `.min(1)` lets it through.
  it('reads RATE_LIMIT_DEFAULT_PER_MINUTE as a number', () => {
    vi.stubEnv('RATE_LIMIT_DEFAULT_PER_MINUTE', '1');

    expect(loadConfig().RATE_LIMIT_DEFAULT_PER_MINUTE).toBe(1);
  });

  // Every value here would either 429 the whole API (0, and '' which becomes 0) or mean nothing.
  // A typo in `.env` must stop the start, not take the site down once it is running.
  it.each([
    ['0', 'would answer every request with 429'],
    ['', 'is 0 after Number()'],
    ['-5', 'is negative'],
    ['1.5', 'is not a whole number'],
    ['abc', 'is not a number'],
  ])('rejects RATE_LIMIT_DEFAULT_PER_MINUTE=%j, which %s', (value) => {
    vi.stubEnv('RATE_LIMIT_DEFAULT_PER_MINUTE', value);
    expect(() => loadConfig()).toThrow(ConfigError);
  });

  // 0 is the safe value for hops (trust no proxy), so setting it must work. 'uses defaults' cannot
  // catch a wrong minimum here: zod does not check a default against `.min()`, only a value that
  // was actually set. Checking the value, not just "does not throw": the test must also fail if
  // the 0 were turned into something else.
  it('accepts TRUST_PROXY_HOPS=0 set explicitly', () => {
    vi.stubEnv('TRUST_PROXY_HOPS', '0');

    expect(loadConfig()).toMatchObject({ TRUST_PROXY_HOPS: 0 });
  });

  // No default on purpose: a wrong public origin would refuse every write, so a missing one must
  // stop the gateway at startup instead.
  it('refuses to start without PUBLIC_ORIGIN', () => {
    vi.stubEnv('PUBLIC_ORIGIN', undefined);
    expect(() => loadConfig()).toThrow(ConfigError);
  });

  // The gateway keeps sessions and rate limits in Redis, so it must not start without knowing
  // where Redis is. The schema's own cases are tested in `libs/config`.
  it('refuses to start without REDIS_URL', () => {
    vi.stubEnv('REDIS_URL', undefined);
    expect(() => loadConfig()).toThrow(ConfigError);
  });

  // Tracing is optional: without the endpoint the gateway still starts, with tracing off. If the
  // variable became required, CI and every machine without Jaeger would fail to start.
  // `toBeUndefined` on the field, not `toMatchObject({ X: undefined })`: an unset optional
  // field is left out of the parsed object, and `toMatchObject` would demand the key exist.
  it('starts without tracing', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', undefined);
    expect(loadConfig().OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
  });

  // The gateway's schema really includes the tracing variable. If `tracingEnvSchema` were left
  // out of it, zod would drop the value and tracing would stay off even with Jaeger running.
  it('reads OTEL_EXPORTER_OTLP_ENDPOINT when set', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://localhost:4318');
    expect(loadConfig()).toMatchObject({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
    });
  });

  // The same for error reporting. Without `errorReportingEnvSchema` in the gateway's schema, zod
  // would drop both values: no errors would reach Sentry, and nothing would say why. `dev` and not
  // the default `local`, so the test proves the value was read, not defaulted.
  it('reads SENTRY_DSN and SENTRY_ENVIRONMENT when set', () => {
    vi.stubEnv('SENTRY_DSN', 'https://abc@o1.ingest.de.sentry.io/2');
    vi.stubEnv('SENTRY_ENVIRONMENT', 'dev');
    expect(loadConfig()).toMatchObject({
      SENTRY_DSN: 'https://abc@o1.ingest.de.sentry.io/2',
      SENTRY_ENVIRONMENT: 'dev',
    });
  });
});
