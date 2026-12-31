import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { StartedRedisContainer } from '@testcontainers/redis';
import type { StartedTestContainer } from 'testcontainers';
import {
  findSpans,
  otlpEndpoint,
  spanAttribute,
  startJaeger,
  startRedis,
} from '@blog/integration-test-helpers';

// What the unit tests can't show: tracing in the real gateway process. The patching of Express,
// HTTP and Redis only works when `instrumentation.ts` is loaded with `--import` before the app,
// so this file starts the gateway exactly that way, as a separate Node process, against a real
// Redis and a real Jaeger. A test then reads the spans back from Jaeger's search, the same way a
// person would in the Jaeger UI. Needs Docker: run with `npm run test:integration`.

// `apps/gateway/src` is three folders below the repo root. The gateway is started from there,
// like `nx serve` does, so the paths below and the `@blog/source` imports resolve.
const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

// The `serve` command, without `--watch` and without `--env-file-if-exists=.env`.
const GATEWAY_ARGS = [
  '--conditions=@blog/source',
  '--import',
  './apps/gateway/src/instrumentation.ts',
  'apps/gateway/src/main.ts',
];

// Any `/api` path does: a route that does not exist still runs the whole middleware chain (the
// correlation id, the rate limiter and its Redis command) and ends in our 404 handler.
const API_PATH = '/api/v1/no-such-route';

/** One JSON log line of the gateway. */
type LogLine = Record<string, unknown>;

interface RunningGateway {
  url: string;
  /** Every line the gateway has logged so far, in order. */
  logLines: LogLine[];
  /** Sends `SIGTERM`, like `docker stop`, and resolves with the exit code once it has exited. */
  stop: () => Promise<number | null>;
}

let redis: StartedRedisContainer;
let jaeger: StartedTestContainer;
// The gateway the current test started, so `afterEach` can stop it when the test fails halfway.
let gateway: RunningGateway | undefined;

beforeAll(async () => {
  // In parallel: the two containers do not depend on each other.
  [redis, jaeger] = await Promise.all([startRedis(), startJaeger()]);
});

afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;
});

afterAll(async () => {
  await Promise.all([redis?.stop(), jaeger?.stop()]);
});

/**
 * A port nothing is listening on, for the gateway to use.
 *
 * Port 0 is not a real port: it asks the OS to pick any free one. So a throwaway server listens on
 * 0, we read which port it got, and close it again. Other ways, and why not:
 * - `PORT=0` for the gateway itself: it would get a free port, but the test would not know which
 *   one. Its "gateway listening" line logs `config.PORT`, so it would say 0.
 * - A fixed port, like 3555: it could already be taken, for example by `npm run dev`, and the
 *   test would fail for a reason that has nothing to do with tracing.
 *
 * The catch: between `close()` here and the gateway's `listen()`, another program could take the
 * same port. That is very unlikely (the OS hands out free ports in turn, not the one just freed,
 * and the gap is a few milliseconds). If it happens, the gateway exits with "address in use", and
 * `startGateway` fails the test with that exit instead of hanging.
 */
async function getFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Starts the gateway as its own Node process and waits until it logs that it is listening.
 * `env` is added to the few variables every start needs.
 */
async function startGateway(
  env: Record<string, string>,
): Promise<RunningGateway> {
  const port = await getFreePort();
  const child = spawn(process.execPath, GATEWAY_ARGS, {
    cwd: REPO_ROOT,
    // A fresh environment, with only the variables listed here, not a copy of `process.env`: a
    // developer's shell variables then cannot change the result, and CI and a laptop run the same
    // test. Not even `PATH` is needed: Node is started by its full path (`process.execPath`), and
    // the gateway starts no other programs. `NODE_ENV=production` makes the log lines JSON, one
    // per line, which the test can parse (in development pino prints them in colour for people).
    env: {
      NODE_ENV: 'production',
      PORT: String(port),
      PUBLIC_ORIGIN: 'https://localhost',
      // Required at startup, but never used here: these tests send no request that calls Cognito,
      // so made-up values are enough and no Floci has to run.
      AWS_REGION: 'eu-central-1',
      COGNITO_CLIENT_ID: 'test-client',
      COGNITO_CLIENT_SECRET: 'test-secret',
      // Required too, and also not used here, because no test logs in. Any 32 bytes will do.
      SESSION_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      ...env,
    },
    // No stdin. stdout is read for the log lines. stderr goes to this terminal, so a crash of the
    // gateway shows its error in the test output.
    stdio: ['ignore', 'pipe', 'inherit'],
  });

  // Created right away, so the exit is never missed: a process that has already exited does not
  // emit `exit` again, and a listener added later would wait forever.
  const exited = once(child, 'exit');
  const logLines: LogLine[] = [];
  // Splits the gateway's stdout into lines. stdout is a stream: it arrives in chunks of bytes,
  // and a chunk does not follow line breaks. One chunk can hold two log lines and the start of a
  // third, and the rest of that third line comes in the next chunk. `JSON.parse` on a raw chunk
  // would then fail. `createInterface` from `node:readline` (Node's module for reading text line
  // by line, also used for terminal prompts) keeps the unfinished part until its line break
  // arrives, and emits one `line` event per complete line, without the `\n`.
  const lines = createInterface({ input: child.stdout });

  await new Promise<void>((resolve, reject) => {
    // A gateway that crashes on startup (a bad config, for example) never logs "listening".
    // Without this, the test would wait until Vitest's timeout and say nothing about why.
    child.once('exit', (code) =>
      reject(
        new Error(
          `the gateway exited with code ${code} before it was listening`,
        ),
      ),
    );
    lines.on('line', (text) => {
      // `JSON.parse` returns `any`; every line pino writes is one JSON object.
      const line = JSON.parse(text) as LogLine;
      logLines.push(line);
      if (line['msg'] === 'gateway listening') {
        resolve();
      }
    });
  });

  return {
    url: `http://localhost:${port}`,
    logLines,
    stop: async () => {
      // Safe to call twice (the test, then `afterEach`): `kill` on an exited process does nothing,
      // and `exited` stays resolved.
      child.kill('SIGTERM');
      const [code] = (await exited) as [number | null];
      return code;
    },
  };
}

/** The variables that turn tracing on and point it at the test's Redis and Jaeger. */
function tracingEnv(): Record<string, string> {
  return {
    REDIS_URL: redis.getConnectionUrl(),
    OTEL_EXPORTER_OTLP_ENDPOINT: otlpEndpoint(jaeger),
  };
}

/** Sends a GET and returns the response's `X-Request-Id`, the correlation id of that request. */
async function requestId(
  target: RunningGateway,
  urlPath: string,
): Promise<string> {
  const response = await fetch(`${target.url}${urlPath}`);
  const id = response.headers.get('x-request-id');
  if (!id) {
    throw new Error(`no X-Request-Id on the response to ${urlPath}`);
  }
  return id;
}

/** The spans of the one request with this correlation id, found the way a person would. */
function findRequestSpans(correlationId: string) {
  return findSpans(jaeger, {
    service: 'gateway',
    attributes: { 'blog.correlation_id': correlationId },
  });
}

describe('tracing, with the gateway started like in production (--import)', () => {
  it('sends a request trace to Jaeger, even when the gateway stops right after it', async () => {
    // Protects the whole chain: `--import` loads the SDK, the HTTP instrumentation creates the
    // `GET` span, the correlation middleware tags it, and on `SIGTERM` the shutdown flushes the
    // spans still waiting in the batch before the process exits. Without the `tracing` shutdown
    // resource, the stop would drop them, and the trace of the last requests before every deploy
    // would be missing.
    gateway = await startGateway(tracingEnv());
    const correlationId = await requestId(gateway, API_PATH);

    // Stopped right away, before the batch's 5 s timer has sent anything.
    expect(await gateway.stop()).toBe(0);

    const spans = await findRequestSpans(correlationId);
    expect(spans.map((span) => span.name)).toContain('GET');
  });

  it('links the log line, the X-Request-Id and the trace', async () => {
    // Protects the logger's mixin: a log line written during a request carries the trace id of
    // that request's trace. That is what lets a person go from a log line to its trace in Jaeger,
    // and from an `X-Request-Id` a user quotes to both.
    gateway = await startGateway(tracingEnv());
    const correlationId = await requestId(gateway, API_PATH);
    await gateway.stop();

    const [span] = await findRequestSpans(correlationId);
    const logLine = gateway.logLines.find(
      (line) =>
        line['msg'] === 'request completed' &&
        line['correlationId'] === correlationId,
    );
    expect(span).toBeDefined();
    expect(logLine).toMatchObject({ traceId: span?.traceId });
  });

  it('records Redis commands without their arguments', async () => {
    // Protects `dbStatementSerializer` in `startTracing`. By default the Redis instrumentation
    // puts the whole command on the span, keys and values included: a rate-limit key holds the
    // client's IP address, and a later session command would hold a session id. Everyone who can
    // open Jaeger would see them. Only the command's name (`EVALSHA`) must be recorded.
    gateway = await startGateway(tracingEnv());
    const correlationId = await requestId(gateway, API_PATH);
    await gateway.stop();

    const spans = await findRequestSpans(correlationId);
    const redisSpans = spans.filter((span) => span.name.startsWith('redis-'));
    // At least one, or the loop below would check nothing: the rate limiter sends a command on
    // every `/api` request.
    expect(redisSpans.length).toBeGreaterThan(0);
    for (const span of redisSpans) {
      // Only capital letters: a command name, with no space before any argument.
      expect(spanAttribute(span, 'db.query.text')).toMatch(/^[A-Z]+$/);
    }
  });

  it('does not trace health probes', async () => {
    // Protects `ignoreIncomingRequestHook`. The orchestrator asks `/health/*` every few seconds,
    // so these traces would far outnumber the real ones and hide them in Jaeger's search.
    gateway = await startGateway(tracingEnv());
    await fetch(`${gateway.url}/health/live`);
    await fetch(`${gateway.url}/health/ready`);
    // A normal request after the probes. Once its trace is in Jaeger, the probes' spans would be
    // there too: they were sent before it, by the same gateway. Without this, an empty result
    // could also mean Jaeger simply had not received anything yet.
    const correlationId = await requestId(gateway, API_PATH);
    await gateway.stop();
    expect(await findRequestSpans(correlationId)).not.toEqual([]);

    // Every span of the service, from every test in this file.
    const allSpans = await findSpans(jaeger, { service: 'gateway' });
    const healthSpans = allSpans.filter((span) =>
      JSON.stringify(span).includes('/health'),
    );
    expect(healthSpans).toEqual([]);
  });
});

describe('tracing, without OTEL_EXPORTER_OTLP_ENDPOINT', () => {
  it('starts and serves requests, with no trace ids on the log lines', async () => {
    // Protects tracing being optional (`instrumentation.ts` starts nothing without the endpoint):
    // a developer without Jaeger, or an environment that does not trace, still gets a working
    // gateway, and its log lines carry no ids that point at traces nobody recorded.
    gateway = await startGateway({ REDIS_URL: redis.getConnectionUrl() });
    const response = await fetch(`${gateway.url}/health/live`);
    await requestId(gateway, API_PATH);
    expect(await gateway.stop()).toBe(0);

    expect(response.status).toBe(200);
    const linesWithTraceId = gateway.logLines.filter(
      (line) => 'traceId' in line,
    );
    expect(linesWithTraceId).toEqual([]);
  });
});
