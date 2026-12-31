import type { RequestHandler } from 'express';
import { ErrorCode } from '@blog/contracts';
import { ForbiddenError } from '../errors/app-error.ts';

// CSRF (cross-site request forgery): a page on another site makes the visitor's browser send a
// request to our API, for example a hidden form that POSTs to `/api/v1/comments`. The browser
// attaches our cookies by itself, so without a defence the request runs as the logged-in user.
//
// The defence here: browsers add an `Origin` header to such requests, naming the site that made
// them, and a page cannot change it. So a write whose `Origin` is not on our allowlist is refused.
// This also covers login CSRF (an attacker logging the victim into the attacker's account), where
// the M5 cookie and token check cannot help because there is no session yet.
//
// Not the same thing as CORS. CORS decides which sites may *read* our responses; it does not stop
// a request from being *sent*. Only a check like this one does.

/**
 * Methods that only read. They are never checked: CSRF is about making a browser *do* something.
 * The list names the safe methods rather than the unsafe ones, so an unexpected method
 * (`PROPFIND`, a typo) is treated as a write and checked. `HEAD` is GET without the body, and
 * Express answers it with the GET routes. Node gives `req.method` in uppercase.
 */
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Whether requests with this method only read. */
// Exported, because the gateway's session check needs the same rule: only writes must send the CSRF
// value. With a second list there, the two could disagree one day.
export function isSafeMethod(method: string): boolean {
  return SAFE_METHODS.has(method);
}

/**
 * Whether a request's `Origin` header is on the allowlist. Exported on its own so the WebSocket
 * handshake (M13), which has no Express middleware, uses the same rule.
 */
export function isAllowedOrigin(
  origin: string | undefined,
  allowedOrigins: readonly string[],
): boolean {
  // Missing is refused (ADR 0015): browsers send `Origin` on writes, so only non-browser clients
  // (curl, Postman) leave it out, and they can add it.
  //
  // Exact match only. "Starts with" would let `https://localhost.evil.com` through, and
  // "includes" would let `https://evil.com/?https://localhost` through: both are sites an
  // attacker can own.
  return origin !== undefined && allowedOrigins.includes(origin);
}

/**
 * Middleware that refuses a write unless its `Origin` is in `allowedOrigins`: `403
 * ORIGIN_NOT_ALLOWED`. The list is required, and an empty one refuses every write, so a forgotten
 * list fails closed (nothing allowed), never open (everything allowed).
 */
export function requireAllowedOrigin(
  allowedOrigins: readonly string[],
): RequestHandler {
  return (req, _res, next) => {
    if (
      isSafeMethod(req.method) ||
      isAllowedOrigin(req.headers.origin, allowedOrigins)
    ) {
      // Allowed: hand the request on. Without this call Express would wait forever, and every
      // legitimate write would hang until the client gave up.
      return next();
    }

    next(new ForbiddenError(ErrorCode.ORIGIN_NOT_ALLOWED));
  };
}
