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

// Throwaway: deliberately untested, to prove the coverage gate blocks it. Do not merge.
export function untested(value: number): number {
  const next = value + 1;
  const doubled = next * 2;
  return doubled;
}

// Throwaway: a lint error, to prove the lint gate blocks it.
export function loose(value: any): unknown {
  return value;
}
