import { Router } from 'express';
import type { Store } from 'express-rate-limit';
import type { Logger } from '@blog/observability';
import { createAuthLimiters } from '../rate-limit/auth-limits.ts';
import * as authController from './auth.controller.ts';
import type { Cognito } from './cognito.ts';

/** The account routes. `app.ts` puts them under `/api/v1/auth`. */
// Nobody has to be logged in for these, so anyone on the internet can call them. That is why each
// one has strict limits of its own, on top of the default limit for the whole API.
export const authRoutes = ({
  cognito,
  rateLimitStore,
  logger,
}: {
  cognito: Cognito;
  /** Makes the store for one limiter, given its name. The same function `createApp` receives. */
  rateLimitStore: (name: string) => Store;
  logger: Logger;
}): Router => {
  const router = Router();

  // Express runs the functions of a route from left to right: first the two limiters (by IP address
  // and by email), then the controller. The other way round, Cognito would be called before anyone
  // counts.
  //
  // `endpoint` chooses the limit and the name of the count, so it must match the route. With
  // `register` in all three, they would share one count, and a new user who mistypes the code a few
  // times could not ask for a new one.
  router.post(
    '/register',
    ...createAuthLimiters({ endpoint: 'register', rateLimitStore, logger }),
    authController.register(cognito),
  );

  router.post(
    '/confirm',
    ...createAuthLimiters({ endpoint: 'confirm', rateLimitStore, logger }),
    authController.confirm(cognito),
  );

  router.post(
    '/resend-code',
    ...createAuthLimiters({ endpoint: 'resend-code', rateLimitStore, logger }),
    authController.resendCode(cognito),
  );

  return router;
};
