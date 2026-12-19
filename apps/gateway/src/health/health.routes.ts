import { Router } from 'express';
import * as healthController from './health.controller.ts';
import type { ReadinessCheck } from './health.service.ts';

/**
 * Probe routes for orchestrators (Docker, Kubernetes), outside the public `/api/v1` API.
 * The proxy forwards only `/api/*`, so these are reachable internally only.
 *
 * The routes always exist, whatever `checks` holds. `checks` only decides what `/ready` answers;
 * `/live` ignores it on purpose (see `health.service.ts`).
 */
export const probeRoutes = (checks: readonly ReadinessCheck[]): Router => {
  const router = Router();
  router.get('/live', healthController.live);
  router.get('/ready', healthController.ready(checks));
  return router;
};

/**
 * Public health route under `/api/v1`, for uptime monitors and the FE. It answers like readiness,
 * from the same checks: "can the API serve requests right now?"
 */
export const publicHealthRoutes = (
  checks: readonly ReadinessCheck[],
): Router => {
  const router = Router();
  router.get('/', healthController.ready(checks));
  return router;
};
