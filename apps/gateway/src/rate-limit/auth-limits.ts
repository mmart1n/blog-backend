import type { Logger } from '@blog/observability';
import type { RequestHandler } from 'express';
import type { Store } from 'express-rate-limit';
import { emailKey } from './email-key.ts';
import { createRateLimiter, type RateLimitPolicy } from './rate-limiter.ts';

const FIFTEEN_MINUTES_IN_MS = 15 * 60_000;
const HOUR_IN_MS = 60 * 60_000;

/** The limit of each auth endpoint (ADR 0006), used once per IP address and once per email. */
// Constants, not environment variables: nobody needs other numbers in another environment.
//
// One count per endpoint, not one for all of them. A new user who registers, mistypes the code
// twice, confirms and logs in has already sent 5 requests, and a shared count would block them on
// the next one.
const AUTH_LIMITS = {
  // Here the danger is guessing: a password, or the code from the email.
  login: { limit: 5, windowMs: FIFTEEN_MINUTES_IN_MS },
  confirm: { limit: 5, windowMs: FIFTEEN_MINUTES_IN_MS },
  // Creating accounts in bulk. Each one also sends an email with a code.
  register: { limit: 5, windowMs: FIFTEEN_MINUTES_IN_MS },
  // Each request sends an email. Without a strict limit, anyone could fill a stranger's mailbox.
  'resend-code': { limit: 3, windowMs: HOUR_IN_MS },
  'forgot-password': { limit: 3, windowMs: HOUR_IN_MS },
  // Guessing the reset code, which is as good as knowing the password.
  'reset-password': { limit: 3, windowMs: HOUR_IN_MS },
} as const;

/** `'login' | 'confirm' | ...`, read from the table above, so a typo doesn't compile. */
export type AuthEndpoint = keyof typeof AUTH_LIMITS;

interface AuthLimitersOptions {
  endpoint: AuthEndpoint;
  /** Makes the store for one limiter, given its name. The same function `createApp` receives. */
  rateLimitStore: (name: string) => Store;
  logger: Logger;
}

/** The two limiters of one auth endpoint, to put in front of its handler, in this order. */
// Call it once per endpoint, when the routes are created, never inside a request handler.
export function createAuthLimiters({
  endpoint,
  rateLimitStore,
  logger,
}: AuthLimitersOptions): RequestHandler[] {
  // What both limiters share. `closed`: while Redis is down, they answer 503 instead of allowing
  // unlimited guesses. Written once, so no endpoint can forget it.
  const rule: Omit<RateLimitPolicy, 'name'> = {
    ...AUTH_LIMITS[endpoint],
    failMode: 'closed',
  };

  // Each limiter needs its own name, or both would count under the same Redis prefix. A name is
  // used twice below, in the policy (response header, logs) and for the store (Redis prefix), so
  // that a name found in the log can also be found in Redis: `rl:login-ip:203.0.113.7`.
  const ipName = `${endpoint}-ip`;
  const emailName = `${endpoint}-email`;

  // Why two limiters? Each one stops an attack that the other can't see:
  // - By IP address: one computer tries a common password on thousands of emails. Each email gets
  //   only one try, so the email limit is never reached.
  // - By email: thousands of computers guess the password of one account. Each IP address sends
  //   only a few requests, so the IP limit is never reached.
  const ipLimiter = createRateLimiter({
    policy: { ...rule, name: ipName },
    store: rateLimitStore(ipName),
    logger,
  });
  const emailLimiter = createRateLimiter({
    policy: { ...rule, name: emailName },
    store: rateLimitStore(emailName),
    logger,
    countBy: emailKey,
  });

  // Express runs them in this order, and a refused request stops at the first one. So an IP address
  // that is already blocked can't use up the email limits of other people. The other way round, one
  // computer could go on sending requests with one email after another, and lock all of them out.
  return [ipLimiter, emailLimiter];
}
