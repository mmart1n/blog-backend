export type ReadinessCheck = () => Promise<void>;

export interface HealthReport {
  status: 'ok' | 'unavailable';
}

/** Liveness only says the process is up, so it checks no dependencies. */
export const live = (): HealthReport => ({ status: 'ok' });

/**
 * Readiness runs the registered checks (Redis in M3, and so on).
 * With none registered the service is ready.
 */
export const ready = async (
  checks: readonly ReadinessCheck[],
): Promise<HealthReport> => {
  const results = await Promise.allSettled(checks.map((check) => check()));
  const failed = results.some((result) => result.status === 'rejected');
  return { status: failed ? 'unavailable' : 'ok' };
};
