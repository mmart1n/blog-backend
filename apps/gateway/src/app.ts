import express, { type Express } from 'express';
import { probeRoutes, publicHealthRoutes } from './health/health.routes.ts';
import type { ReadinessCheck } from './health/health.service.ts';

export interface AppOptions {
  readinessChecks?: readonly ReadinessCheck[];
}

export function createApp(options: AppOptions = {}): Express {
  const app = express();
  // Don't advertise the framework: drops the default `X-Powered-By: Express` header.
  app.disable('x-powered-by');

  const checks = options.readinessChecks ?? [];
  app.use('/health', probeRoutes(checks));
  app.use('/api/v1/health', publicHealthRoutes(checks));

  return app;
}
