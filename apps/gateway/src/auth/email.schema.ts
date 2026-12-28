import { z } from 'zod';

/** A valid email, cleaned: ` Ann@Example.com ` comes out as `ann@example.com`. */
// The only rule for emails in the gateway. The rate limiter and the auth routes must both use it.
// With two rules, a route could accept an email that the limiter thinks is invalid and doesn't
// count, and whoever sends it could guess that account's password without a limit.
export const emailSchema = z
  .string()
  // Clean first, check after. `z.email()` alone would refuse the email above because of its
  // spaces, which are easy to add by accident when pasting.
  .trim()
  // One spelling per person. Otherwise `Ann@example.com` and `ann@example.com` would be two
  // counts, and every other mix of capital letters would give an attacker 5 more guesses.
  .toLowerCase()
  // The longest an email address can be in practice. `z.email()` has no maximum of its own.
  .max(254)
  // `pipe` hands the cleaned text to the next schema, which checks that it looks like an email.
  .pipe(z.email());
