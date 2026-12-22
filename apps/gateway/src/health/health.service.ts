/*
 * Health probes. Docker and Kubernetes ask a container two different questions:
 *
 * | Probe     | Route           | Question                            | If it fails                |
 * |-----------|-----------------|-------------------------------------|----------------------------|
 * | liveness  | `/health/live`  | Is the process alive, or stuck?     | the container is restarted |
 * | readiness | `/health/ready` | Can it serve requests right now?    | no traffic is sent to it   |
 *
 * The difference matters. Liveness checks no dependencies at all: if Redis goes down, restarting
 * the gateway would not fix Redis, and restarting every replica at once would only make the outage
 * worse.
 *
 * Readiness is for problems that only THIS instance has, so traffic can go to the others. A
 * dependency that every instance shares does not belong in it. If Redis went into readiness, one
 * Redis outage would make every gateway "not ready" at the same moment, the load balancer would
 * have nowhere to send traffic, and the whole site would be down (even reading posts, which does
 * not need Redis). Instead the gateway stays ready, and only the features that use Redis fail,
 * fast, with an error (the client is built to fail fast, see `libs/redis`). ADR 0017.
 */

/**
 * One test of whether this instance can serve, for example "not shutting down". It resolves when
 * all is fine and throws (rejects) when it is not.
 *
 * Checks are passed in from outside (`main.ts`, or a test) rather than built here: dependency
 * injection. The health code then stays generic, it runs whatever functions it is given and does
 * not know what it is checking. `main.ts` wires the real checks, and tests pass fakes, such as a
 * check that always throws, to prove the 503.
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
 * With no checks registered the service counts as ready: `[].some(...)` is false. The gateway
 * registers one today: "not shutting down", so a load balancer stops sending traffic before the
 * server closes (`createShutdown` in `libs/http`). Redis is deliberately not a check (see the top
 * of this file).
 */
export const ready = async (
  checks: readonly ReadinessCheck[],
): Promise<HealthReport> => {
  const results = await Promise.allSettled(checks.map((check) => check()));
  const failed = results.some((result) => result.status === 'rejected');
  return { status: failed ? 'unavailable' : 'ok' };
};
