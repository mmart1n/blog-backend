import type { z } from 'zod';
import { ConfigError } from './config-error.js';
import { processEnv } from './env.js';

/**
 * Validates environment variables against a zod schema and returns a frozen, typed config.
 * Throws {@link ConfigError} naming every invalid variable (never its value).
 *
 * @param schema zod object schema, usually composed from the exported env schemas.
 * @param env variables to read, defaults to `process.env`.
 */
export function defineConfig<T extends z.ZodObject>(
  schema: T,
  env: Record<string, string | undefined> = processEnv(),
): Readonly<z.output<T>> {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => ({
        variable: issue.path.map(String).join('.') || '(root)',
        message: issue.message,
      })),
    );
  }
  return Object.freeze(result.data);
}
