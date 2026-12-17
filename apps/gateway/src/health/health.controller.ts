import type { Request, RequestHandler, Response } from 'express';
import * as healthService from './health.service.ts';

export const live = (_req: Request, res: Response): void => {
  res.json(healthService.live());
};

export const ready =
  (checks: readonly healthService.ReadinessCheck[]): RequestHandler =>
  async (_req, res) => {
    const report = await healthService.ready(checks);
    res.status(report.status === 'ok' ? 200 : 503).json(report);
  };
