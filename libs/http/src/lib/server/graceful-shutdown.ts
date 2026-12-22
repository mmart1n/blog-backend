import type { Server } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from '@blog/observability';

// Graceful shutdown: when the service is told to stop (a deploy, Ctrl+C), it finishes the requests
// it already has, closes what it uses, and only then exits. Without it, a user saving a comment
// during a deploy would get an error. The words used here (drain, deadline, readiness) are
// explained in `docs/node-runtime.md`.

// The longest a whole shutdown may take. It must stay below Docker's grace period (15s in
// `compose.yaml`): after that Docker kills the process, and we could not log why it was stuck.
export const SHUTDOWN_TIMEOUT_MS = 10_000;

export const DEFAULT_DRAIN_DELAY_MS = 0;

// How often to close connections that have become idle while the server is closing.
const IDLE_CHECK_INTERVAL_MS = 100;

/** Something to close during shutdown, for example a Redis client. */
export interface Resource {
  /** Shown in the log when closing fails. */
  name: string;
  /**
   * Closes it. `Promise<unknown>` means "we wait for it, but do not care what it returns", so
   * any closer fits, for example `() => redis.close()` (node-redis; it lets commands already
   * sent finish) or `() => prisma.$disconnect()`.
   */
  closeFn: () => Promise<unknown>;
}

export interface ShutdownOptions {
  server: Server;
  logger: Logger;
  /** Closed one after another, in this order, after the last request has finished. */
  resources: Resource[];
  /**
   * How long to keep serving after readiness starts to fail, before the server closes.
   *
   * Imagine the service runs behind a load balancer (for example an AWS ALB):
   * 1. The service is told to stop, and `/health/ready` starts to answer 503.
   * 2. The load balancer does not know yet. It asks only every few seconds, so for a moment it
   *    still sends new requests here.
   * 3. During this delay the server keeps accepting and answering them, as if nothing happened.
   * 4. The load balancer sees the 503 and sends new requests to the other instances.
   * 5. The delay ends. Only now does the server stop taking new connections, and nobody notices.
   *
   * Without the delay, the requests from step 2 would reach a closed server and fail.
   *
   * Make it a bit longer than the load balancer needs to notice. But keep it well below
   * `SHUTDOWN_TIMEOUT_MS` (10s): that clock is already running during the delay. With a delay of
   * 5s, only 5s are left to finish the requests and close the resources.
   *
   * 0 (the default) is right when nothing in front of the service checks readiness, like our
   * local nginx.
   */
  drainDelayMs?: number;
  /** Ends the process: `process.exit`. Passed in, so a test can record the code instead. */
  exitFn: (code: number) => void;
}

/** Prepares the shutdown of one service. Nothing stops until `stop()` is called. */
export function createShutdown(options: ShutdownOptions) {
  const drainDelayMs = options.drainDelayMs ?? DEFAULT_DRAIN_DELAY_MS;

  // The server is closed like any other resource, so a failure is handled in one place. It comes
  // first: the others are still needed by the requests that are finishing.
  const resourcesToClose: Resource[] = [
    { name: 'http server', closeFn: () => closeServer(options.server) },
    ...options.resources,
  ];

  // Remembers whether we are stopping. Both functions below see this same variable (a closure).
  // It lives in here and not at the top of the file, so every call, and every test, has its own.
  let closing = false;

  return {
    /** A readiness check: fails once the service is stopping, so `/health/ready` answers 503. */
    async checkReady() {
      if (closing) {
        throw new Error('shutting down');
      }
    },

    /** Stops the service. Only the first call counts, so pressing Ctrl+C twice is harmless. */
    async stop(signal: string) {
      if (closing) {
        return;
      }

      // Set before the first `await`. Otherwise a second signal could get past the check above
      // while this call is waiting.
      closing = true;
      options.logger.info({ signal }, 'shutting down');

      // The steps below and the deadline can both want to exit. The first one wins. In production
      // `process.exit` ends everything anyway; in a test, where `exitFn` only records the code,
      // the other one would still come later and add a second, wrong exit.
      let exited = false;
      const exitOnce = (code: number) => {
        if (exited) {
          return;
        }
        exited = true;
        clearTimeout(deadline);
        options.exitFn(code);
      };

      // The deadline covers every step below. If a request or a resource hangs, we give up and
      // exit with 1 ourselves, with a log line that says why.
      // No `unref()` on this timer. That would tell Node not to stay alive for it, and with the
      // server closed and a resource hanging, Node would quietly leave with 0, like a clean stop.
      const deadline = setTimeout(() => {
        options.logger.error(
          { timeoutMs: SHUTDOWN_TIMEOUT_MS },
          'shutdown timed out, forcing exit',
        );
        exitOnce(1);
      }, SHUTDOWN_TIMEOUT_MS);

      await sleep(drainDelayMs);

      let failed = false;
      for (const { name, closeFn } of resourcesToClose) {
        // Inside the loop, so one resource that fails to close does not keep the others open.
        try {
          await closeFn();
        } catch (error) {
          failed = true;
          options.logger.error(
            { err: error, resource: name },
            'failed to close resource',
          );
        }
      }

      exitOnce(failed ? 1 : 0);
    },
  };
}

/** Takes no new connections, and resolves when the last request has been answered. */
function closeServer(server: Server): Promise<void> {
  // A stop can come before `listen`, for example Ctrl+C while the gateway waits for Redis at
  // startup. That server has no connections and nothing to close, but `server.close()` would
  // fail with `ERR_SERVER_NOT_RUNNING`, and a normal stop would exit with 1, like a crash.
  if (!server.listening) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    // `close()` waits until every connection is gone, and closes those that are idle right now.
    // It misses one kind: a connection still busy at this moment goes back to idle when its
    // request is done, and then stays open for `keepAliveTimeout` (65s). nginx keeps such
    // connections all the time, so many deploys would hit the deadline. We therefore keep closing
    // the idle ones until none are left. Busy connections are never touched.
    const idleCheck = setInterval(
      () => server.closeIdleConnections(),
      IDLE_CHECK_INTERVAL_MS,
    );

    server.close((error) => {
      clearInterval(idleCheck);
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}
