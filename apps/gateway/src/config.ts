import { z } from 'zod';
import {
  baseEnvSchema,
  defineConfig,
  httpServerEnvSchema,
  originListSchema,
  originSchema,
  redisEnvSchema,
} from '@blog/config';

export const gatewayEnvSchema = baseEnvSchema
  .extend(httpServerEnvSchema.shape)
  // Sessions, rate limits and the response cache live in Redis.
  .extend(redisEnvSchema.shape)
  .extend({
    // The address the site is served from, as the browser sends it in `Origin`
    // (`https://localhost` locally). Writes from it are allowed. No default on purpose: a wrong
    // one would refuse every write, so a missing one stops the gateway at startup instead.
    PUBLIC_ORIGIN: originSchema,
    // Other sites allowed to call the API from a browser (CORS), and to send writes. Empty by
    // default: our own FE is on `PUBLIC_ORIGIN` and needs no CORS.
    CORS_ALLOWED_ORIGINS: originListSchema,
    // How many proxies in front of the gateway may be trusted to report the client's IP in
    // `X-Forwarded-For` (Express's `trust proxy`). 1 behind our nginx. The default is 0 because
    // the two mistakes are not equal: trusting a proxy that is not there lets any client fake its
    // IP with that header (and dodge rate limits), while not trusting one that is there only makes
    // every client look like the proxy.
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  });

export function loadConfig() {
  return defineConfig(gatewayEnvSchema);
}
