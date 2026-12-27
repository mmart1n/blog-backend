import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { captureLogger } from '@blog/observability/testing';
import { CircuitOpenError } from './circuit-breaker.ts';
import {
  createProtectedDependency,
  type ProtectedDependencyOptions,
} from './protected-dependency.ts';

// An error that remembers what the service answered. Every real caller needs something like this,
// because `isRetryable`, `isFailure` and `requestedDelayMs` only get to see the error.
class HttpError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | undefined;

  constructor(response: Response) {
    super(`HTTP ${response.status}`);
    this.status = response.status;
    const retryAfter = response.headers.get('Retry-After');
    // The header is in seconds, our code works in milliseconds.
    this.retryAfterMs =
      retryAfter === null ? undefined : Number(retryAfter) * 1_000;
  }
}

describe('createProtectedDependency against a real HTTP server', () => {
  // Plays the users service.
  let server: Server;
  let url: string;
  // How many requests really reached the server.
  let requests: number;
  // How the server answers. Each test sets it, some also change it halfway, so that the service
  // breaks or recovers.
  let answer: (request: IncomingMessage, response: ServerResponse) => void;

  const healthy = (_request: IncomingMessage, response: ServerResponse) => {
    response.end('ok');
  };

  beforeEach(async () => {
    requests = 0;
    answer = healthy;
    server = createServer((request, response) => {
      requests += 1;
      answer(request, response);
    });
    // Port 0 means "any free port", so the test never clashes with a service that is running.
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    // `fetch` keeps its connections open for the next request, and `close` waits until all of them
    // have ended. So we end them first.
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  // A 4xx means "your request is wrong": the service is healthy, and the same request fails the
  // same way again. Everything else can pass: a 5xx, a dropped connection, a timeout.
  const isServiceProblem = (error: unknown) =>
    !(error instanceof HttpError) || error.status >= 500;

  const createUsers = (overrides: Partial<ProtectedDependencyOptions> = {}) =>
    createProtectedDependency({
      name: 'users',
      logger: captureLogger().logger,
      isRetryable: isServiceProblem,
      isFailure: isServiceProblem,
      requestedDelayMs: (error) =>
        error instanceof HttpError ? error.retryAfterMs : undefined,
      baseDelayMs: 1,
      attemptTimeoutMs: 200,
      ...overrides,
    });

  const getUser = async (signal: AbortSignal) => {
    const response = await fetch(url, { signal });
    if (!response.ok) {
      // For `fetch`, a 500 is a normal answer and not an error. Without this line, the breaker would
      // count it as a success and never open.
      throw new HttpError(response);
    }
    return response.text();
  };

  it('hides a dropped connection from the caller', async () => {
    // The server runs `answer` for every request. This one is for the 1st request only.
    answer = (request) => {
      // `socket` is the connection to the caller. `destroy` cuts it without sending an answer, as if
      // the service was restarted at this moment. On our side, `fetch` fails with an error.
      request.socket.destroy();
      // From the next request on, the server answers normally again.
      answer = healthy;
    };

    // What happens in this one call: the 1st try fails, because the connection was cut. A dropped
    // connection can pass, and reading a user is safe to repeat, so `retry` tries again. The 2nd
    // try gets 'ok'. The caller sees only this 'ok' and never learns about the failure.
    await expect(
      createUsers().execute(getUser, { idempotent: true }),
    ).resolves.toBe('ok');

    // Proves that there really was a 1st try that failed: the server got 2 requests for 1 call.
    expect(requests).toBe(2);
  });

  it('does not save a comment twice when the answer gets lost', async () => {
    // Plays the database of the service.
    const savedComments: string[] = [];
    // For every request: save the comment, then cut the connection before the answer is sent. So the
    // service did its work, and only we don't hear about it.
    answer = (request) => {
      savedComments.push('Nice post!');
      request.socket.destroy();
    };
    // `execute` creates the signal and passes it in. It would fire after 200 ms, but here the
    // connection is cut long before that.
    const createComment = (signal: AbortSignal) =>
      fetch(url, { method: 'POST', body: 'Nice post!', signal });

    // There is no `idempotent: true`, because creating a comment is not safe to repeat. So there is
    // only one try, and its error goes to the caller.
    //
    // The error is not quite true, because the comment was saved. But we can't know that: "not saved"
    // and "saved, but the answer got lost" look the same from our side.
    await expect(createUsers().execute(createComment)).rejects.toThrow();

    // Saved once. With a retry, the same comment would be in this list 3 times.
    expect(savedComments).toEqual(['Nice post!']);
  });

  it('hangs up on a stuck request and tries again', async () => {
    // Called when the server notices that we hung up on the 1st request.
    const weHungUp = vi.fn();
    // For the 1st request only.
    answer = (_request, response) => {
      // There is no `response.end(...)` here, so this request never gets an answer: the service is
      // stuck. All the server does is listen for the end of the connection.
      response.on('close', weHungUp);
      // From the next request on, the server answers normally again.
      answer = healthy;
    };

    // What happens in this one call: the 1st try waits for an answer that never comes. After 200 ms
    // (`attemptTimeoutMs`) its signal fires, and `fetch` hangs up. `retry` starts the 2nd try, and
    // that one gets 'ok'.
    await expect(
      createUsers().execute(getUser, { idempotent: true }),
    ).resolves.toBe('ok');

    // The 'ok' alone does not prove that we hung up. We could also have left the 1st request open and
    // just stopped waiting for it. During an outage, thousands of such open requests would pile up.
    //
    // The server notices the end of the connection a moment later than we do. `waitFor` repeats the
    // check until it passes.
    await vi.waitFor(() => expect(weHungUp).toHaveBeenCalledTimes(1));
  });

  it('cancels only the slow call, not a healthy one next to it', async () => {
    // The server has two addresses: `/slow` never gets an answer, everything else gets one after
    // 100 ms.
    answer = (request, response) => {
      if (request.url === '/slow') {
        return;
      }
      setTimeout(() => response.end('ok'), 100);
    };
    // One dependency, so both calls below go through the same breaker.
    const users = createUsers();
    // `get('/slow')` does not send anything yet. It returns the work, and `execute` runs it.
    const get = (path: string) => async (signal: AbortSignal) =>
      (await fetch(`${url}${path}`, { signal })).text();

    // At 0 ms: the slow call starts. There is no `await`, so the test goes on while it is running.
    // `catch` keeps the name of its error for the check below.
    const slow = users.execute(get('/slow')).catch((error) => error.name);
    await sleep(150);
    // At 150 ms: the healthy call starts. It needs 100 ms, so it is running until 250 ms.
    const healthyCall = users.execute(get('/healthy'));

    // At 200 ms: the time of the slow call is over, and it is cancelled.
    await expect(slow).resolves.toBe('TimeoutError');
    // The healthy call was running at that moment, and it still gets its answer at 250 ms, because
    // every call has its own signal. With opossum's `abortController`, all calls share one signal,
    // and this one would have been cancelled too.
    await expect(healthyCall).resolves.toBe('ok');
  });

  it('waits as long as Retry-After says', async () => {
    // When each request arrived, in milliseconds.
    const requestTimes: number[] = [];
    answer = (_request, response) => {
      requestTimes.push(performance.now());
      // One time in the list means that this is the 1st request.
      if (requestTimes.length === 1) {
        // 503 Service Unavailable: "I can't answer right now". `Retry-After: 1` adds "come back in
        // 1 second".
        response.writeHead(503, { 'Retry-After': '1' }).end();
        return;
      }
      response.end('ok');
    };

    // What happens in this one call: the 1st try gets the 503. `getUser` turns it into an
    // `HttpError`, which remembers the wait. `retry` asks for it through `requestedDelayMs`, waits
    // 1 second, and the 2nd try gets 'ok'.
    await expect(
      createUsers().execute(getUser, { idempotent: true }),
    ).resolves.toBe('ok');

    // The time between the two requests. If we ignored the header, it would be only a few ms, because
    // our own random wait is 1 ms at most here (`baseDelayMs`). The check says 950 and not 1,000,
    // because a timer can fire a little early compared to this clock.
    const [first = 0, second = 0] = requestTimes;
    expect(second - first).toBeGreaterThanOrEqual(950);
  });

  it('leaves a broken service alone and notices by itself when it is back', async () => {
    // The service is broken: every request gets a 500.
    answer = (_request, response) => {
      response.writeHead(500).end();
    };
    // The breaker opens after 3 failures and stays open for 500 ms.
    const users = createUsers({ volumeThreshold: 3, resetTimeoutMs: 500 });

    // 1. The breaker opens. One call is enough, because it makes 3 tries and all of them fail.
    await expect(users.execute(getUser, { idempotent: true })).rejects.toThrow(
      'HTTP 500',
    );
    expect(requests).toBe(3);

    // 2. The breaker is open. 20 more calls get their error at once, and the server still counts 3
    // requests: not one of the 20 reached it. So a broken service has time to recover.
    for (let i = 0; i < 20; i++) {
      await expect(
        users.execute(getUser, { idempotent: true }),
      ).rejects.toBeInstanceOf(CircuitOpenError);
    }
    expect(requests).toBe(3);

    // 3. The service is repaired. Our side does not know that yet, and nobody tells it.
    answer = healthy;

    // 4. We keep calling, once every 50 ms. The calls are refused until the 500 ms are over. Then the
    // breaker lets one call through as a test, it works, and the breaker closes. `waitFor` repeats
    // the call until it works, and fails the test if that takes longer than 5 s.
    await vi.waitFor(
      async () => {
        await expect(users.execute(getUser)).resolves.toBe('ok');
      },
      { timeout: 5_000, interval: 50 },
    );
  });

  it('passes a 404 on, without a retry and without opening the breaker', async () => {
    // 404 Not Found: this user does not exist. The service is healthy, it just has nothing to give.
    answer = (_request, response) => {
      response.writeHead(404).end();
    };
    // 3 failures would open the breaker, and the 5 calls below all end with an error.
    const users = createUsers({ volumeThreshold: 3 });

    for (let i = 0; i < 5; i++) {
      // Every call gets the 404 itself. If the 404s counted as failures, the 4th call would get a
      // `CircuitOpenError` here.
      await expect(
        users.execute(getUser, { idempotent: true }),
      ).rejects.toThrow('HTTP 404');
    }

    // 5 calls made exactly 5 requests, so nothing was repeated. Asking again would not make the user
    // exist.
    expect(requests).toBe(5);
  });
});
