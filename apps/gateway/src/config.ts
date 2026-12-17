import { baseEnvSchema, defineConfig, httpServerEnvSchema } from '@blog/config';

export const gatewayEnvSchema = baseEnvSchema.extend(httpServerEnvSchema.shape);

export function loadConfig() {
  return defineConfig(gatewayEnvSchema);
}
