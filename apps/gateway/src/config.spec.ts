import { ConfigError } from '@blog/config';
import { loadConfig } from './config.ts';

describe('loadConfig', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses defaults', () => {
    expect(loadConfig().PORT).toBe(3000);
  });

  it('rejects an invalid PORT', () => {
    vi.stubEnv('PORT', 'abc');
    expect(() => loadConfig()).toThrow(ConfigError);
  });
});
