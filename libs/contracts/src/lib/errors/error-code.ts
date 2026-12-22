import { z } from 'zod';

/**
 * Every error code the API can answer with, in the `code` field of a problem response.
 *
 * These are part of the contract with the FE: it decides what to show by `code`, never by the
 * message text, which is translated (EN, BG) and may be reworded at any time. So a code is only
 * ever added here, never renamed or removed: a renamed code silently breaks a client that checks
 * for the old one, and no compiler would notice.
 *
 * Each code has an entry in `docs/errors.md`, which the problem's `type` link points to.
 * Later PRs add their own codes (`VALIDATION_FAILED`, `AUTH_SESSION_INVALIDATED`, ...).
 */
export const errorCodeSchema = z.enum([
  // No route matches the method and path (an unknown URL, or a typo in it).
  'ROUTE_NOT_FOUND',
  // Anything unexpected on our side. The client never learns what went wrong (that could leak
  // internals); the real error is in the log, findable by the problem's `instance`.
  'INTERNAL_ERROR',
  // A body, query or path value broke its schema: missing, wrong type, out of range, or a field
  // the endpoint does not accept. The problem's `errors` list says which field and why.
  'VALIDATION_FAILED',
  // The body claims to be JSON but cannot be parsed (a missing quote, a trailing comma).
  'MALFORMED_JSON',
  // The body is over the size limit. Rejected before it is read into memory in full.
  'PAYLOAD_TOO_LARGE',
  // A write (POST, PUT, PATCH, DELETE) came without an `Origin` on the allowlist: the CSRF defence.
  // Our own FE never gets it; a forged request from another site always does.
  'ORIGIN_NOT_ALLOWED',
  // 429: too many requests in the limit's time window. The FE waits for `Retry-After` seconds;
  // the same request works again after that.
  'RATE_LIMITED',
  // 503: Redis is down, so the limit cannot be checked, and this endpoint refuses rather than run
  // without it (fail closed: login, password reset, new translations). Nothing was processed, so
  // retrying later is safe.
  'RATE_LIMIT_UNAVAILABLE',
]);

/**
 * `ErrorCode` is both a type and a constant, with the same name. TypeScript allows that because
 * types and values live in separate worlds, and it picks the right one from where the name is used:
 *
 *   function fail(code: ErrorCode)      // the type: 'ROUTE_NOT_FOUND' | 'INTERNAL_ERROR'
 *   fail(ErrorCode.ROUTE_NOT_FOUND)     // the constant: autocomplete, no typos
 *
 * This is the usual replacement for a TypeScript `enum`, which `erasableSyntaxOnly` forbids
 * (Node runs our TypeScript by stripping the types, and an `enum` is not just a type).
 * Both come from the zod schema above, so the list of codes is written exactly once.
 */
export type ErrorCode = z.infer<typeof errorCodeSchema>;
export const ErrorCode = errorCodeSchema.enum;
