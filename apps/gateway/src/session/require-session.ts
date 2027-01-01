import type { Request, RequestHandler } from 'express';
import { ErrorCode } from '@blog/contracts';
import { ForbiddenError, UnauthorizedError } from '@blog/http';
import type { SessionCheck } from './load-session.ts';
import type { Session } from './session.schema.ts';

// `enforceSession` answers "is this login valid?" for every route. This file answers "does this route
// need a login?". Each route uses one of these, never both:
//
//   nothing                  everyone, for example reading a post
//   requireSession           any logged-in user, for example writing a comment
//   requireRole('admin')     only the admin, for example creating a post
//
// Nothing here asks Redis again. It only reads what the other two have written to the request.

/** A session that we have found and checked. */
// `Extract` takes the `active` type out of the four in `SessionCheck`.
export type ActiveSession = Extract<SessionCheck, { status: 'active' }>;

/** The session, or `undefined` for an anonymous visitor. For routes that work for both. */
export function getActiveSession(req: Request): ActiveSession | undefined {
  const { sessionCheck } = req;

  // Two ways to see that this route is in the wrong place in `app.ts`:
  // - No `sessionCheck`: not even `loadSession` has run.
  // - `broken`: `enforceSession` has not run. It always stops a broken session with a 401, so a route
  //   after it can never see one.
  // That is our mistake, so it is a 500. With a 401, everyone would be asked to log in again and again.
  if (!sessionCheck || sessionCheck.status === 'broken') {
    throw new Error('This route needs enforceSession to run first');
  }

  // Redis is down. This error is our 503. "Anonymous" would be wrong, because the user may still be
  // logged in.
  if (sessionCheck.status === 'unknown') {
    throw sessionCheck.error;
  }

  if (sessionCheck.status === 'anonymous') {
    return undefined;
  }

  return sessionCheck;
}

/** The session. Throws our 401 for an anonymous visitor. */
export function getRequiredSession(req: Request): ActiveSession {
  const activeSession = getActiveSession(req);
  if (!activeSession) {
    throw new UnauthorizedError(ErrorCode.AUTH_REQUIRED);
  }

  return activeSession;
}

/** Middleware for routes that need a login. */
export const requireSession: RequestHandler = (req, _res, next) => {
  // The result isn't needed here. What counts is that it throws if nobody is logged in.
  getRequiredSession(req);
  next();
};

/** Middleware for routes that need a login with this role. */
export function requireRole(role: Session['role']): RequestHandler {
  return (req, _res, next) => {
    // Nobody is logged in: 401, "log in first". After that, the visitor may well be the admin.
    const { session } = getRequiredSession(req);

    // Logged in, but with another role: 403. Logging in again would not change that.
    if (session.role !== role) {
      throw new ForbiddenError(ErrorCode.AUTH_ROLE_REQUIRED);
    }

    next();
  };
}
