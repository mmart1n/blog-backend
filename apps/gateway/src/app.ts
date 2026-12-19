import express, { type Express } from 'express';
import {
  correlationMiddleware,
  requestLogger,
  type Logger,
} from '@blog/observability';
import { probeRoutes, publicHealthRoutes } from './health/health.routes.ts';
import type { ReadinessCheck } from './health/health.service.ts';

export interface AppOptions {
  /**
   * The service's logger, created once in `main.ts`. Required, not optional: every caller has to
   * decide where logs go, so nobody can build an app that silently logs nowhere (or to a default
   * logger without our redaction). Tests pass one that writes into an array, or a silent one.
   */
  logger: Logger;
  /**
   * What `/health/ready` and `/api/v1/health` test before answering "ok" (see
   * `health.service.ts`). Optional: with none, the app counts as ready, which is right while the
   * gateway depends on nothing. `main.ts` will pass a Redis check once the gateway uses Redis.
   */
  readinessChecks?: readonly ReadinessCheck[];
}

export function createApp(options: AppOptions): Express {
  const app = express();
  // Don't advertise the framework: drops the default `X-Powered-By: Express` header.
  app.disable('x-powered-by');

  // Middleware runs in the order it is registered, for every request. These two come first:
  // 1. The correlation middleware gives the request its id and runs everything after it inside
  //    that id's context. Anything registered before it would log without an id.
  // 2. Request logging reads that id (as `req.id`) and writes one line when the response is sent.
  //    Being this early, it also records requests that later middleware rejects.
  app.use(correlationMiddleware());
  app.use(requestLogger(options.logger));

  const checks = options.readinessChecks ?? [];
  app.use('/health', probeRoutes(checks));
  app.use('/api/v1/health', publicHealthRoutes(checks));

  return app;
}
