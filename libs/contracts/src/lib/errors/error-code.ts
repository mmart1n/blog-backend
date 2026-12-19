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
