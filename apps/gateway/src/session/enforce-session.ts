import type { RequestHandler } from 'express';
import { ErrorCode } from '@blog/contracts';
import {
  ForbiddenError,
  isSafeMethod,
  ServiceUnavailableError,
  UnauthorizedError,
} from '@blog/http';
import type { Logger } from '@blog/observability';
import type { AuthService } from '../auth/auth.service.ts';
import { isSameSecret } from './is-same-secret.ts';
import { clearSessionCookies } from './session-cookies.ts';
import type { SessionStore } from './session-store.ts';

/** Middleware that acts on `req.sessionCheck`, which `loadSession` has written before. */
export function enforceSession({
  authService,
  sessionStore,
  logger,
}: {
  authService: Pick<AuthService, 'logout'>;
  sessionStore: Pick<SessionStore, 'touch'>;
  logger: Logger;
}): RequestHandler {
  return async (req, res, next) => {
    // Only possible if someone removes `loadSession` from `app.ts`, or puts it after this middleware.
    // Going on would switch off the whole check, and nobody would notice. So it is a 500.
    if (req.sessionCheck === undefined) {
      throw new Error('enforceSession needs loadSession to run first');
    }

    // Fine for everything that anyone may do. Routes that need a login check that themselves.
    if (req.sessionCheck.status === 'anonymous') {
      next();
      return;
    }

    try {
      if (req.sessionCheck.status === 'broken') {
        // Usually this finishes a logout: without a network, Angular could only delete the CSRF
        // cookie, and the session still exists. If only the CSRF cookie was sent, there is no id, and
        // so nothing to end.
        if (req.sessionCheck.sessionId) {
          await authService.logout(req.sessionCheck.sessionId);
        }

        // After the logout, on purpose. If Redis is down, the line above throws, and the browser keeps
        // its cookies, so a later request can try again. Cleared first, the session would still exist,
        // and nobody could end it anymore.
        clearSessionCookies(res);

        // Also for a read that needs no login. Otherwise, Ann would get the post, and the page would go
        // on showing her as logged in, until her next comment is refused. The cookies are gone now, so
        // when Angular sends the same read again, it works.
        //
        // The error middleware keeps the headers that are already set, so the browser gets the cleared
        // cookies together with this 401.
        throw new UnauthorizedError(ErrorCode.AUTH_SESSION_INVALIDATED);
      }

      if (req.sessionCheck.status === 'active') {
        const { sessionId, session } = req.sessionCheck;

        // The CSRF check (cross-site request forgery). Another website can make Ann's browser send a
        // request with her cookies, but it can't read the value in the cookie, so it can't repeat it in
        // this header. Reads don't need it, because they change nothing.
        //
        // The session stays. A wrong header is most likely a mistake in our own Angular code, or a tab
        // that remembered an old value, and Ann should not be logged out for that.
        if (!isSafeMethod(req.method)) {
          const csrfToken = req.get('X-CSRF-Token');
          if (!csrfToken || !isSameSecret(session.csrfToken, csrfToken)) {
            throw new ForbiddenError(ErrorCode.CSRF_TOKEN_INVALID);
          }
        }

        // Starts the idle time again. After the check above, or a request that we refuse would keep the
        // session alive.
        //
        // `false`: the session has ended since `loadSession` found it, for example because Ann has
        // logged out in another tab. There is nothing left to end, only the cookies to clear.
        const sessionExists = await sessionStore.touch(sessionId, session);
        if (!sessionExists) {
          clearSessionCookies(res);
          throw new UnauthorizedError(ErrorCode.AUTH_SESSION_INVALIDATED);
        }

        // Everything is fine: the request goes on to its route.
        //
        // `next()` doesn't end this function, so the `return` is needed. Without it, the code would go
        // on below the `catch`, where only requests with an `unknown` session belong. A read would call
        // `next()` a second time, and a write would fail, although the session is valid.
        next();
        return;
      }
    } catch (error: unknown) {
      // Our own 401 and 403 from above land here too, and so does every bug. All of them go on to the
      // error middleware.
      if (!(error instanceof ServiceUnavailableError)) {
        throw error;
      }

      // Redis has gone down since `loadSession`. So we don't know anymore whether the session is
      // valid, and the routes after this one must not see it as `active`.
      req.sessionCheck = { status: 'unknown', error };
    }

    // From here on, the status is always `unknown`: Redis was already down in `loadSession`, or it has
    // failed just now. The cookies stay in both cases, because the session may still exist.

    // A write needs to know who sends it. This error is our 503, "try again later".
    if (!isSafeMethod(req.method)) {
      throw req.sessionCheck.error;
    }

    // A read goes on, because everyone may read the posts, and that must keep working while Redis is
    // down. Routes that need a login answer 503 themselves.
    //
    // `warn` and not `error`: during an outage, there is one line for each request. The one `error`
    // line comes from the Redis client.
    logger.warn(
      { err: req.sessionCheck.error },
      'Session not checked, Redis unavailable',
    );
    next();
  };
}
