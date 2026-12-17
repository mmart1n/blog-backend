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

/** Variables for services that expose an HTTP server. */
export const httpServerEnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});
