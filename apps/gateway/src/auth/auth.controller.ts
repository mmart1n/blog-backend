import type { RequestHandler } from 'express';
import { parseRequest } from '@blog/http';
import type { Cognito } from './cognito.ts';
import {
  confirmSchema,
  registerSchema,
  resendCodeSchema,
} from './auth.schemas.ts';

// All three functions work the same way: check the body, call Cognito, answer.
//
// There is no `try`/`catch` here. `parseRequest` throws a 400 for a bad body, and `cognito` throws
// our own errors. Express 5 passes everything that an `async` handler throws to the error
// middleware, which builds the answer.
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
