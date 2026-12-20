import type { z } from 'zod';
import { ConfigError } from './config-error.ts';
import { processEnv } from './env.ts';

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
  // The config is read once at startup and shared by the whole service, so it must stay exactly
  // what was validated. Without the freeze, any code could change it later, for example a test
  // setting `config.PORT = 0` and leaking that into the next test, or a bug writing
  // `config.LOG_LEVEL = undefined`, and the service would run on values that never passed the
  // schema. Frozen, such a write throws a `TypeError` (modules run in strict mode), so the bug
  // shows up where it happens. The `Readonly` return type stops the same writes at compile time;
  // the freeze also covers code that gets around the types (`as any`, plain JavaScript).
  //
  // Shallow: only the top level is frozen, so a list inside (an array of allowed origins) could
  // still be changed with `push`. Fine while nothing does that; freeze nested values too if it
  // ever matters.
  return Object.freeze(result.data);
}
