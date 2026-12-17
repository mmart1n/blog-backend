import { Router } from 'express';
import * as healthController from './health.controller.ts';
import type { ReadinessCheck } from './health.service.ts';

/** Probe routes for orchestrators, outside the public `/v1` API. */
export const probeRoutes = (checks: readonly ReadinessCheck[]): Router => {
  const router = Router();
  router.get('/live', healthController.live);
  router.get('/ready', healthController.ready(checks));
  return router;
};

/** Public health route under `/v1`. */
export const publicHealthRoutes = (
  checks: readonly ReadinessCheck[],
): Router => {
  const router = Router();
  router.get('/', healthController.ready(checks));
  return router;
};
