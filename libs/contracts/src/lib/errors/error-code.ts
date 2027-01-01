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
  // 404: no route matches the method and path (an unknown URL, or a typo in it).
  'ROUTE_NOT_FOUND',
  // 500: anything unexpected on our side. The client never learns what went wrong (that could leak
  // internals); the real error is in the log, findable by the problem's `instance`.
  'INTERNAL_ERROR',
  // 400: a body, query or path value broke its schema: missing, wrong type, out of range, or a
  // field the endpoint does not accept. The problem's `errors` list says which field and why.
  'VALIDATION_FAILED',
  // 400: the body claims to be JSON but cannot be parsed (a missing quote, a trailing comma).
  'MALFORMED_JSON',
  // 413: the body is over the size limit. Rejected before it is read into memory in full.
  'PAYLOAD_TOO_LARGE',
  // 415: the body is compressed in a way we do not accept (`Content-Encoding` other than `gzip`,
  // `deflate`, `br` or `identity`). Send it uncompressed or with one of those.
  'UNSUPPORTED_CONTENT_ENCODING',
  // 415: the `charset` in `Content-Type` is one we cannot decode, such as `charset=bogus`.
  // Send the body as UTF-8 (or leave the charset out, which means UTF-8 for JSON).
  'UNSUPPORTED_CHARSET',
  // 400 (or another 4xx, if the parser chose one): any other body the parser refuses: cut off
  // halfway (connection dropped), a length that does not match `Content-Length`, a corrupt gzip
  // body. The client's mistake, not ours, so it is never a 500. The request can be sent again,
  // correctly this time.
  'BAD_REQUEST',
  // 400: a value in the URL path has a broken `%` escape, such as `/posts/%E0%A4%A`, so it cannot
  // be decoded. Encode path values with `encodeURIComponent` and send the request again.
  'MALFORMED_URL',
  // 403: a write (POST, PUT, PATCH, DELETE) came without an `Origin` on the allowlist: the CSRF
  // defence. Our own FE never gets it; a forged request from another site always does.
  'ORIGIN_NOT_ALLOWED',
  // 429: too many requests in the limit's time window. The FE waits for `Retry-After` seconds;
  // the same request works again after that.
  'RATE_LIMITED',
  // 503: Redis is down, so the limit cannot be checked, and this endpoint refuses rather than run
  // without it (fail closed: login, password reset, new translations). Nothing was processed, so
  // retrying later is safe.
  'RATE_LIMIT_UNAVAILABLE',
  // 400: The confirmation code was refused, whatever the reason: wrong, too old, unknown email,
  // or already confirmed. Different codes for these would show who is registered.
  'AUTH_CODE_INVALID',
  // 503: something that we need for accounts and logins is down, so we can't do it right now. Either
  // Cognito, which knows the accounts, or Redis, which has the sessions. One code for both, because
  // the FE does the same in both cases: ask the user to try again later. It must not treat the user
  // as logged out, because the session may still be there when Redis is back.
  'AUTH_UNAVAILABLE',
  // 401: the login was refused, whatever the reason: wrong password, unknown email, email not
  // confirmed yet, or a password that must be reset first. Different codes for these would show who
  // is registered. The FE can offer both ways out next to the error: "Forgot password" and "Send me
  // a new code". This 401 only comes from a login. It doesn't mean that a session has ended.
  'AUTH_CREDENTIALS_INVALID',
  // 401: the browser sent cookies, but they are no valid login (anymore): the session has expired or
  // was ended, or one of the two cookies is missing. The answer clears both cookies, so the next
  // request is anonymous. Any route can answer this, also one that needs no login.
  'AUTH_SESSION_INVALIDATED',
  // 403: a write from a logged-in user came without the `X-CSRF-Token` header, or with a wrong value.
  // Nothing was changed, and the user stays logged in. Our own FE only gets this if it has a bug or
  // sent an old value.
  'CSRF_TOKEN_INVALID',
  // 401: this endpoint needs a login, and the request came without one. Unlike
  // `AUTH_SESSION_INVALIDATED`, there was no login that has ended. The FE shows the login page.
  'AUTH_REQUIRED',
  // 403: the user is logged in, but their role may not do this, for example a normal user who tries
  // to create a post. Logging in again doesn't help.
  'AUTH_ROLE_REQUIRED',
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
