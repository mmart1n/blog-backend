import { ConfigError } from '@blog/config';
import { loadConfig } from './config.ts';

// `loadConfig` reads the real environment, and locally Nx loads `.env` into it, while CI has no
// `.env`. So every test sets the variables it depends on, and removes the ones whose default it
// checks (`undefined` removes a variable). Otherwise a test passes on one machine and fails on
// another, depending on what that machine's `.env` contains.
describe('loadConfig', () => {
  beforeEach(() => {
    // The one required variable, so each test only has to change what it is about.
    vi.stubEnv('PUBLIC_ORIGIN', 'https://localhost');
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
});
