/*
 * Health probes. Docker and Kubernetes ask a container two different questions:
 *
 * | Probe     | Route           | Question                            | If it fails                |
 * |-----------|-----------------|-------------------------------------|----------------------------|
 * | liveness  | `/health/live`  | Is the process alive, or stuck?     | the container is restarted |
 * | readiness | `/health/ready` | Can it serve requests right now?    | no traffic is sent to it   |
 *
 * The difference matters. If Redis goes down for a minute, the gateway should stop getting
 * traffic (not ready), but restarting it would not fix Redis, and restarting every replica at
 * once would only make the outage worse. That is why liveness checks no dependencies at all.
 */

/**
 * One test of something the service depends on, for example `() => redis.ping()`. It resolves
 * when the dependency is fine and throws (rejects) when it is not.
 *
 * Checks are passed in from outside (`main.ts`, or a test) rather than built here: dependency
 * injection. The health code then stays generic, it runs whatever functions it is given and does
 * not know what Redis is. `main.ts` wires the real dependencies, and tests pass fakes, such as a
 * check that always throws, to prove the 503 without a real Redis.
 */
export type ReadinessCheck = () => Promise<void>;

export interface HealthReport {
  status: 'ok' | 'unavailable';
}

/**
 * Liveness only says the process is up and can still answer, so it checks no dependencies (see
 * the table above for why).
 */
export const live = (): HealthReport => ({ status: 'ok' });

/**
 * Readiness runs every registered check. One failure is enough to answer `unavailable` (503).
 *
 * The checks run at the same time (`Promise.allSettled`), so a slow dependency does not delay the
 * others, and `allSettled` waits for all of them instead of stopping at the first failure.
 *
 * With no checks registered the service counts as ready: `[].some(...)` is false. That is the
 * gateway today, which depends on nothing yet. Checks to come: Redis (rate limiting, M4), "not
 * shutting down" so the load balancer stops sending traffic before the server closes (graceful
 * shutdown, M4), and the gRPC services (M6).
 */
export const ready = async (
  checks: readonly ReadinessCheck[],
): Promise<HealthReport> => {
  const results = await Promise.allSettled(checks.map((check) => check()));
  const failed = results.some((result) => result.status === 'rejected');
  return { status: failed ? 'unavailable' : 'ok' };
};
