import type { Request, RequestHandler } from 'express';
import { ServiceUnavailableError } from '@blog/http';
import type { Session } from './session.schema.ts';
import { readSessionCookies } from './session-cookies.ts';
import type { SessionStore } from './session-store.ts';
import { isSameSecret } from './is-same-secret.ts';

/** Who sent the request, as far as we can tell from the two cookies. */
// Each status has its own type, with exactly the fields that belong to it. So `active` always has a
// session, and TypeScript only lets us read `session` after we have checked for `active`.
//
// With one type for all, `session` would have to be optional (`session?: Session`). Then someone could
// write `{ status: 'active' }` without a session, and TypeScript would not complain.
export type SessionCheck =
  // No cookies: a visitor who is not logged in.
  | { status: 'anonymous' }
  // Both cookies belong to a session that exists.
  | { status: 'active'; sessionId: string; session: Session }
  // There are cookies, but they are no valid login: one is missing, they don't belong together, or
  // the session has expired. There is no id if only the CSRF cookie was there.
  | { status: 'broken'; sessionId: string | undefined }
  // Redis is down, so we can't know. This is not the same as "not logged in": the session may still
  // be there when Redis is back.
  | { status: 'unknown'; error: ServiceUnavailableError };

// Tells TypeScript that our requests have one more field. It adds nothing to the running program.
// Express takes its `Request` type from this package, so the field must be added here and not to
// `express`.
declare module 'express-serve-static-core' {
  interface Request {
    // Optional, because not every request is checked. The probes under `/health` are not.
    sessionCheck?: SessionCheck;
  }
}

/** Finds out which of the four cases this request is. */
async function checkSession(
  req: Request,
  sessionStore: Pick<SessionStore, 'find'>,
): Promise<SessionCheck> {
  const { sessionId, csrfToken } = readSessionCookies(req);

  // `!` is also true for an empty text, so an empty cookie counts as a missing one.
  if (!sessionId && !csrfToken) {
    return { status: 'anonymous' };
  }

  // The next two cases need no Redis: one cookie alone is never a valid login.
  if (!sessionId) {
    return { status: 'broken', sessionId: undefined };
  }

  // Happens after a logout without a network. Angular could only delete the CSRF cookie then, because
  // JavaScript can't touch the other one. The id is kept, so that the logout can be finished.
  if (!csrfToken) {
    return { status: 'broken', sessionId };
  }

  let session: Session | undefined;
  try {
    session = await sessionStore.find(sessionId);
  } catch (error: unknown) {
    // The session store throws this error if Redis is down.
    if (error instanceof ServiceUnavailableError) {
      return { status: 'unknown', error };
    }
    // Anything else is a bug. As "unknown", it would look like a Redis outage, and we would search in
    // the wrong place. Thrown again, it becomes a 500 and is reported.
    throw error;
  }

  // No such session: expired, or ended from another device. Or the CSRF cookie belongs to another
  // session. The browser always gets the two cookies together, so that never happens in normal use.
  if (!session || !isSameSecret(session.csrfToken, csrfToken)) {
    return { status: 'broken', sessionId };
  }

  return { status: 'active', sessionId, session };
}

/** Middleware that writes the result of the session check to `req.sessionCheck`. */
export function loadSession(
  // Only `find`, so this middleware can't change or end a session, not even by mistake.
  sessionStore: Pick<SessionStore, 'find'>,
): RequestHandler {
  return async (req, _res, next) => {
    req.sessionCheck = await checkSession(req, sessionStore);
    // Goes on in all four cases, also for a broken session. The rate limiter comes after this
    // middleware, so a request that was refused here would never be counted.
    next();
  };
}
