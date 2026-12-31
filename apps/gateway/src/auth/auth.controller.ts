import type { RequestHandler } from 'express';
import { parseRequest } from '@blog/http';
import type { Cognito } from './cognito.ts';
import {
  confirmSchema,
  loginSchema,
  registerSchema,
  resendCodeSchema,
} from './auth.schemas.ts';
import type { AuthService } from './auth.service.ts';
import {
  clearSessionCookies,
  readSessionCookies,
  setSessionCookies,
} from '../session/session-cookies.ts';

// All functions work the same way: check the request, let someone else do the work, answer.
//
// There is no `try`/`catch` here. `parseRequest` throws a 400 for a bad body, and `cognito` and the
// service throw our own errors. Express 5 passes everything that an `async` handler throws to the
// error middleware, which builds the answer.
//
// That only works with `await` in front of every call that returns a promise. Without it, the handler
// is finished before the call fails. Express never hears about the error, and it reaches the crash
// handler, which stops the whole gateway.
//
// `body` is the checked and cleaned copy. `req.body` is what the visitor really sent, so it must not
// be used after this: ` Ann@Example.com ` would be another email than the one we checked.

/** `POST /api/v1/auth/register` */
export const register =
  (cognito: Cognito): RequestHandler =>
  async (req, res) => {
    const { body } = parseRequest(req, { body: registerSchema });
    await cognito.register(body);
    // 202 Accepted: we got it, but it is not finished, because the email must be confirmed first.
    // Not 201 Created: if the email is taken, nothing was created. The answer is the same in both
    // cases, so it must be true in both.
    // `end()` sends no body. `res.sendStatus(202)` would send the text "Accepted".
    res.status(202).end();
  };

/** `POST /api/v1/auth/confirm` */
export const confirm =
  (cognito: Cognito): RequestHandler =>
  async (req, res) => {
    const { body } = parseRequest(req, { body: confirmSchema });
    await cognito.confirm(body);
    // 204 No Content: done, and there is nothing to send back. The user can log in now.
    res.status(204).end();
  };

/** `POST /api/v1/auth/resend-code` */
export const resendCode =
  (cognito: Cognito): RequestHandler =>
  async (req, res) => {
    const { body } = parseRequest(req, { body: resendCodeSchema });
    await cognito.resendCode(body);
    // 202, also if no account is waiting for a code and no email was sent. A different answer would
    // show who is registered.
    res.status(202).end();
  };

/** `POST /api/v1/auth/login` */
export const login =
  (authService: AuthService): RequestHandler =>
  async (req, res) => {
    const { body } = parseRequest(req, { body: loginSchema });
    const { userInfo, sessionId, csrfToken } = await authService.login(body);

    setSessionCookies(res, { sessionId, csrfToken }, body.rememberMe);
    // The user is in the answer, so Angular can show the name at once, without a second request. The
    // session id is only in the cookie: in the body, JavaScript could read it, and `HttpOnly` would
    // be useless.
    res.status(200).json(userInfo);
  };

/** `POST /api/v1/auth/logout` */
export const logout =
  (authService: AuthService): RequestHandler =>
  async (req, res) => {
    // Only the session id, not the CSRF value. Normally every request that changes something must
    // send that value, but logout is an exception: after an offline logout, Angular has already
    // deleted the cookie with it, and the session must still end. The `Origin` check in `app.ts`
    // protects this route, so another website can't log Ann out.
    const { sessionId } = readSessionCookies(req);
    if (sessionId) {
      await authService.logout(sessionId);
    }

    // After the service, on purpose. If Redis is down, the line above throws, and the browser keeps
    // its cookies. Cleared first, the user would look logged out, but the session would still work
    // for anyone who has its id, and the user could not end it anymore.
    clearSessionCookies(res);
    // 204 every time, also without a cookie or for a session that has already ended. The user wanted
    // to be logged out, and is.
    res.status(204).end();
  };
