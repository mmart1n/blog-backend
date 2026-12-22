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

  // The safe defaults are part of the security design: trust no proxy, allow no extra origins.
  it('uses defaults', () => {
    vi.stubEnv('PORT', undefined);
    vi.stubEnv('TRUST_PROXY_HOPS', undefined);
    vi.stubEnv('CORS_ALLOWED_ORIGINS', undefined);

    expect(loadConfig()).toMatchObject({
      PORT: 3000,
      TRUST_PROXY_HOPS: 0,
      CORS_ALLOWED_ORIGINS: [],
    });
  });

  it('rejects an invalid PORT', () => {
    vi.stubEnv('PORT', 'abc');
    expect(() => loadConfig()).toThrow(ConfigError);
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
});
