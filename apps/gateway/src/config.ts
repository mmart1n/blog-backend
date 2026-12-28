import { z } from 'zod';
import {
  awsEnvSchema,
  baseEnvSchema,
  defineConfig,
  errorReportingEnvSchema,
  httpServerEnvSchema,
  originListSchema,
  originSchema,
  redisEnvSchema,
  tracingEnvSchema,
} from '@blog/config';

/** How the gateway identifies itself to Cognito, the AWS service that stores users and passwords. */
// Here and not in `@blog/config`, because only the gateway registers users and logs them in. In the
// shared lib, another service could end up asking for a secret that it never uses.
const cognitoEnvSchema = z.object({
  // The id of our app in Cognito, for example `blog-gateway`. Not a secret.
  COGNITO_CLIENT_ID: z.string().min(1),
  // Proves to Cognito that a call comes from our gateway. Without it, anyone who knows the client id
  // could guess passwords at Cognito directly, around our rate limits.
  // Required, so a missing secret stops the gateway at startup. Otherwise the first person who
  // tries to register would find the mistake. The startup error names the variable, never its value.
  COGNITO_CLIENT_SECRET: z.string().min(1),
});

export const gatewayEnvSchema = baseEnvSchema
  .extend(httpServerEnvSchema.shape)
  // Sessions, rate limits and the response cache live in Redis.
  .extend(redisEnvSchema.shape)
  .extend(tracingEnvSchema.shape)
  .extend(errorReportingEnvSchema.shape)
  .extend(awsEnvSchema.shape)
  .extend(cognitoEnvSchema.shape)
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
    // How many requests one client may send per minute to `/api` routes without a stricter limit
    // of their own (ADR 0006). "Default" means "the limit for everything else", not "the default
    // value". A variable, so the limit can be tuned without a release.
    // Only the count can change, never the minute: the window is in the name, so it can't quietly
    // become an hour in one environment.
    // At least 1, unlike `TRUST_PROXY_HOPS` above, where 0 is the safe value. Here 0 would answer
    // every request with 429, so a typo would take the whole API down. That includes an empty
    // value (`RATE_LIMIT_DEFAULT_PER_MINUTE=`): `z.coerce` uses `Number()`, and `Number('')` is 0.
    // With `.min(1)` both stop the start with a `ConfigError` instead.
    RATE_LIMIT_DEFAULT_PER_MINUTE: z.coerce.number().int().min(1).default(300),
  });

export function loadConfig() {
  return defineConfig(gatewayEnvSchema);
}
