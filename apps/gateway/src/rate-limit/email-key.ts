import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { emailSchema } from '../auth/email.schema.ts';

/** The key to count a request's email under, or `undefined` if it has no valid email. */
export function emailKey(req: Request): string | undefined {
  // The limiter runs before the route checks the body, so the body can be anything.
  // `?.`: without a JSON body, `req.body` is `undefined`, and `req.body.email` would throw. The
  // limiter would take that error for a Redis outage and answer 503.
  // `unknown`: Express types the body as `any`, which turns TypeScript's checks off. With
  // `unknown`, the email can't be used before the schema below has checked it.
  const email: unknown = req.body?.email;
  const result = emailSchema.safeParse(email);

  // No email, or not a valid one: nothing to count by. This is safe because the route checks the
  // email with the same schema, so it refuses this request with a 400 and never tries a password.
  if (!result.success) {
    return undefined;
  }

  // `result.data` is the cleaned email. Hashing the one from the body instead would give
  // `Ann@Example.com` and `ann@example.com` a count each.
  //
  // A hash, because an email is personal data, and Redis keys show up in debugging tools and
  // backups. The same email always gives the same hash, which is all that counting needs.
  // It hides the email from a casual look, but not from someone who already has a list of emails:
  // they can hash each one and compare. That is accepted here, because the keys live an hour at
  // most (ADR 0018).
  return createHash('sha256').update(result.data).digest('hex');
}
