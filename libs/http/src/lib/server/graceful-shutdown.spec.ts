import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { captureLogger } from '@blog/observability/testing';
import {
  createShutdown,
  SHUTDOWN_TIMEOUT_MS,
  type Resource,
} from './graceful-shutdown.ts';
import { setServerTimeouts } from './server-timeouts.ts';

// These tests use a real HTTP server, because what we protect (requests that finish, connections
// that are refused) is decided by Node, and a fake server would only prove our own assumptions.

interface SetupOptions {
  handler?: RequestListener;
  resources?: Resource[];
}

// The shutdown of a given server, with a logger and exits we can read. Used by `setup` and by
// the one test whose server never listens.
function shutdownOf(server: Server, resources: Resource[]) {
  // Records every exit instead of ending the test process. A list, not one number, so a second
  // exit would be noticed: `[0]` means "exactly one exit, with 0".
  const exitCodes: number[] = [];
  const log = captureLogger();
  const shutdown = createShutdown({
    server,
    logger: log.logger,
    resources,
    exitFn: (code) => exitCodes.push(code),
  });
  return { shutdown, exitCodes, log };
}

// Each test starts its own server, because stopping it is the whole point of the test. Always a
// listening one, so `url` is always a real address.
async function setup({
  handler = (_req, res) => res.end('ok'),
  resources = [],
}: SetupOptions = {}) {
  const server = createServer(handler);
  // The real timeouts: the 65s keep-alive is what could hold up a shutdown.
  setServerTimeouts(server);
  // Port 0 means "any free port", so the tests never clash with a running service.
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  return {
    server,
    url: `http://127.0.0.1:${port}`,
    ...shutdownOf(server, resources),
  };
}

describe('createShutdown', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Readiness must fail as soon as the shutdown begins, not when it is done: that is how a load
  // balancer learns to send its traffic elsewhere.
  it('is ready until the shutdown starts', async () => {
    const { shutdown } = await setup();
    await expect(shutdown.checkReady()).resolves.toBeUndefined();

    // No `await` yet: we want to look while the shutdown is still running.
    const shutdownPromise = shutdown.stop('SIGTERM');
    await expect(shutdown.checkReady()).rejects.toThrow();

    await shutdownPromise;
  });

  // The reason graceful shutdown exists: a user saving something during a deploy gets their answer.
  // It also protects the idle check in `closeServer`. `fetch` keeps its connection open after the
  // answer, like nginx does, and without the check this test times out.
  it('answers an in-flight request before it exits', async () => {
    const { server, shutdown, exitCodes, url } = await setup({
      handler: (_req, res) => {
        setTimeout(() => res.end('saved'), 200);
      },
    });

    const answer = fetch(url); // No `await`: the request must still be running.
    await once(server, 'request'); // Now the server has it.
    await shutdown.stop('SIGTERM'); // Has to wait for the answer.

    // The text, not only the status: the status arrives before the body, so a connection cut off
    // halfway could still show 200.
    expect(await (await answer).text()).toBe('saved');
    expect(exitCodes).toEqual([0]);
  });

  it('refuses new connections after the shutdown', async () => {
    const { shutdown, url } = await setup();

    // Wait for the whole stop. Right after it starts, the server is still open for a moment, and
    // the test would pass or fail by luck.
    await shutdown.stop('SIGTERM');

    await expect(fetch(url)).rejects.toThrow();
  });

  // The order matters when one resource needs another one to close cleanly.
  it('closes the resources in the given order', async () => {
    const closed: string[] = [];
    const { shutdown, exitCodes } = await setup({
      resources: [
        { name: 'redis', closeFn: async () => closed.push('redis') },
        { name: 'prisma', closeFn: async () => closed.push('prisma') },
      ],
    });

    await shutdown.stop('SIGTERM');

    expect(closed).toEqual(['redis', 'prisma']);
    expect(exitCodes).toEqual([0]);
  });

  // One broken resource must not leave the others open, and must not look like a clean stop. The
  // log line has to name it, or we would only see "exit 1" and not know why.
  it('closes the other resources when one fails, and exits with 1', async () => {
    const closed: string[] = [];
    const { shutdown, exitCodes, log } = await setup({
      resources: [
        {
          name: 'redis',
          closeFn: async () => {
            throw new Error('boom');
          },
        },
        { name: 'prisma', closeFn: async () => closed.push('prisma') },
      ],
    });

    await shutdown.stop('SIGTERM');

    expect(closed).toEqual(['prisma']);
    expect(exitCodes).toEqual([1]);
    expect(log.parsedLines()).toContainEqual(
      expect.objectContaining({ resource: 'redis' }),
    );
  });

  it('still closes the resources when the server fails to close', async () => {
    const closed: string[] = [];
    const { server, shutdown, exitCodes } = await setup({
      resources: [
        { name: 'redis', closeFn: async () => closed.push('redis') },
        { name: 'prisma', closeFn: async () => closed.push('prisma') },
      ],
    });

    // Makes only the shutdown's own `close()` fail. `Once`: the cleanup call below is the real
    // one, which closes the server that is still listening.
    vi.spyOn(server, 'close').mockImplementationOnce((callback) => {
      callback?.(new Error('close failed'));
      return server;
    });

    await shutdown.stop('SIGTERM');

    expect(closed).toEqual(['redis', 'prisma']);
    expect(exitCodes).toEqual([1]);

    await new Promise((resolve) => server.close(resolve));
  });

  // The gateway waits for Redis before `listen`. Ctrl+C during that wait is a normal stop, not a
  // crash: it must exit with 0 and still close the resources. Without the `listening` check,
  // `server.close()` fails with `ERR_SERVER_NOT_RUNNING` and the exit code becomes 1.
  it('exits with 0 when stopped before the server listens', async () => {
    const closed: string[] = [];
    // A server that never listens has no connections, so no timeouts to set and nothing to clean
    // up.
    const { shutdown, exitCodes } = shutdownOf(createServer(), [
      { name: 'redis', closeFn: async () => closed.push('redis') },
      { name: 'prisma', closeFn: async () => closed.push('prisma') },
    ]);

    await shutdown.stop('SIGTERM');

    expect(closed).toEqual(['redis', 'prisma']);
    expect(exitCodes).toEqual([0]);
  });

  // A resource that hangs must not hold the process until Docker kills it without a log line.
  it('exits with 1 when a resource never closes', async () => {
    // A promise that never resolves: Redis hangs forever.
    const closeFn = vi.fn(() => new Promise(() => undefined));
    const { log, shutdown, exitCodes } = await setup({
      resources: [{ name: 'redis', closeFn }],
    });

    // Replaces `setTimeout` with a clock that we move by hand, so the test does not really wait
    // 10 seconds. Only these two functions: the server still needs the real ones. Before `stop`,
    // because that is where the deadline is set.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    // No `await`: Redis never closes, so this never finishes, and the test would hang here.
    // `void` tells the reader that this is on purpose.
    void shutdown.stop('SIGTERM');

    // Wait until the shutdown is stuck on Redis, so the deadline fires for that reason.
    await vi.waitFor(() => expect(closeFn).toHaveBeenCalled());

    // Jump 10 seconds ahead: the deadline fires now.
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS);

    expect(exitCodes).toEqual([1]);
    expect(log.parsedLines()).toContainEqual(
      expect.objectContaining({
        msg: expect.stringContaining('shutdown timed out'),
      }),
    );
  });

  // Ctrl+C pressed twice, or Docker and a person stopping it at the same time.
  it('shuts down once when stopped twice', async () => {
    const { shutdown, exitCodes } = await setup();

    await Promise.all([shutdown.stop('SIGINT'), shutdown.stop('SIGINT')]);

    expect(exitCodes).toEqual([0]);
  });
});
