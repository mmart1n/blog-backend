import { z } from 'zod';
import { ConfigError } from './config-error.js';
import { defineConfig } from './define-config.js';
import { baseEnvSchema, httpServerEnvSchema } from './env-schemas.js';

const schema = baseEnvSchema.extend(httpServerEnvSchema.shape);

describe('defineConfig', () => {
  it('applies defaults when variables are missing', () => {
    expect(defineConfig(schema, {})).toEqual({
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      PORT: 3000,
    });
  });

  it('coerces and returns typed values', () => {
    const config = defineConfig(schema, {
      NODE_ENV: 'production',
      LOG_LEVEL: 'debug',
      PORT: '8080',
    });
    expect(config.PORT).toBe(8080);
    expect(config.NODE_ENV).toBe('production');
  });

  it('returns a frozen object', () => {
    const config = defineConfig(schema, {});
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('reads process.env by default', () => {
    vi.stubEnv('PORT', '4321');
    try {
      expect(defineConfig(schema).PORT).toBe(4321);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('throws ConfigError listing every invalid variable', () => {
    let error: unknown;
    try {
      defineConfig(schema, { NODE_ENV: 'staging', PORT: 'abc' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const names = (error as ConfigError).issues.map((i) => i.variable);
    expect(names).toEqual(expect.arrayContaining(['NODE_ENV', 'PORT']));
  });

  it('never includes the offending value in the error message', () => {
    const secret = 'super-secret-value-123';
    const strict = z.object({ API_KEY: z.string().min(64) });
    let message = '';
    try {
      defineConfig(strict, { API_KEY: secret });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('API_KEY');
    expect(message).not.toContain(secret);
  });

  it('rejects out-of-range ports', () => {
    expect(() => defineConfig(schema, { PORT: '70000' })).toThrow(ConfigError);
  });
});
