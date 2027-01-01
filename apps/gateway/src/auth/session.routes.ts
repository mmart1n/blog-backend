import { Router } from 'express';
import { requireSession } from '../session/require-session.ts';
import { heartbeat, userInfo } from './auth.controller.ts';

/** The account routes that use the session. `app.ts` puts them under `/api/v1/auth`. */
// Not in `authRoutes`, although the address is the same. Those routes stand before `enforceSession`,
// because they must work with old cookies. These two stand after it.
export const sessionRoutes = (): Router => {
  const router = Router();

  // No `requireSession`: for an anonymous visitor, the answer is `user: null`.
  router.get('/user-info', userInfo);
  router.post('/heartbeat', requireSession, heartbeat);

  return router;
};
