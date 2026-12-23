import { createServer } from 'node:http';
import { createShutdown, setServerTimeouts } from '@blog/http';
import { connectWithin, createRedisClient } from '@blog/redis';
import { createLogger, registerCrashHandlers } from '@blog/observability';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createRedisStore } from './rate-limit/rate-limiter.ts';

// How long the start waits for Redis before it listens without it. Long enough for a Redis that
// starts at the same time (a few hundred ms locally), short enough that a Redis that is really
// down does not hold the gateway back: it keeps reconnecting in the background either way.
const REDIS_STARTUP_WAIT_MS = 3_000;

const config = loadConfig();

// The one logger of this service. It is created here, at startup, and passed to whatever needs it.
// Pretty output only in development: in production the lines must stay JSON for the log system,
// and `pino-pretty` is not even installed in the image.
const logger = createLogger({
  service: 'gateway',
  level: config.LOG_LEVEL,
  pretty: config.NODE_ENV === 'development',
});

// As early as possible, so errors in the startup code below are caught too. Only the logger has to
// exist first.
registerCrashHandlers({
  logger,
  events: process,
  exitFn: process.exit,
});

// One Redis client for the whole service, shared by every request (Redis answers commands one
// after another, so one connection is enough; no pool needed). It is created here but not
// connected yet: the shutdown below must know about it first, and the connect waits until the
// signal handlers exist. `name` shows up in Redis's `CLIENT LIST`, so you can tell who is connected.
const redis = createRedisClient({
  url: config.REDIS_URL,
  name: 'gateway',
  logger,
});

// The server comes first and starts listening last. The shutdown needs the server, and the app
// needs the shutdown's readiness check, so this order gives each of them what it needs. The app
// itself is created only after the wait for Redis below. And when the first request arrives,
// everything it uses already exists.
const server = createServer();
setServerTimeouts(server);

const { checkReady, stop } = createShutdown({
  server,
  logger,
  // What to close after the last request, in this order. Redis comes after the server, because a
  // request that is still finishing may still need it. `close()`, not `destroy()`: it lets the
  // commands already sent get their answers before the connection goes.
  resources: [{ name: 'redis', closeFn: () => redis.close() }],
  exitFn: process.exit,
});

// Before `listen`, so a stop is handled during startup too. In a container, a `SIGTERM` without a
// handler is ignored, and Docker would wait and then kill the process.
// SIGTERM is what Docker and Kubernetes send to stop a container.
// `void`: `stop` returns a promise, and we leave it running on purpose. It ends the process itself.
process.on('SIGTERM', () => void stop('SIGTERM'));
// SIGINT is Ctrl+C in a local terminal.
process.on('SIGINT', () => void stop('SIGINT'));

// Wait briefly for Redis, so the first requests find it ready. If it is not there in time, start
// anyway instead of crashing: a gateway that exits whenever Redis is late would restart in a loop
// in Docker or Kubernetes, and nothing would be served at all. The client keeps reconnecting in
// the background and logs 'Connected to Redis' when it gets there; until then, commands fail at
// once (fail fast) instead of hanging.
// After the signal handlers, so Ctrl+C or SIGTERM during the wait is a normal stop with exit 0.
// The top-level `await` works because main.ts is an ES module.
const redisConnected = await connectWithin(redis, REDIS_STARTUP_WAIT_MS);
if (!redisConnected) {
  logger.warn(
    { waitedMs: REDIS_STARTUP_WAIT_MS },
    'Redis not reachable, starting without it',
  );
}

// After the wait for Redis, on purpose. Creating a rate limiter makes its store load its Lua
// script into Redis straight away (`SCRIPT LOAD`, see `createRedisStore`). Before `connect()`, the
// Redis client refuses every command ("The client is closed"), so each limiter would log an
// `error` on every start, even with Redis up: a false alert on every deploy. Created here, the
// script loads at startup whenever Redis is there. If Redis is really down, each limiter logs one
// `error`, and its store loads the script on the first request once Redis is back.
const app = createApp({
  logger,
  trustProxyHops: config.TRUST_PROXY_HOPS,
  // Who may send writes: our own site first, then any other site allowed to call the API.
  allowedOrigins: [config.PUBLIC_ORIGIN, ...config.CORS_ALLOWED_ORIGINS],
  // Who may read answers from another origin: only the other sites.
  corsOrigins: config.CORS_ALLOWED_ORIGINS,
  readinessChecks: [checkReady],
  // Rate-limit counts live in Redis, so every gateway instance shares them. Each limiter gets its
  // own store, under its own key prefix (`rl:default:...`).
  rateLimitStore: (name) => createRedisStore(redis, name),
  rateLimitDefaultPerMinute: config.RATE_LIMIT_DEFAULT_PER_MINUTE,
});

// An Express app is a function that takes a request and a response, which is exactly what the
// server passes on for every request.
server.on('request', app);

// `server.listen`, not `app.listen`: Express's version creates a second server, without our
// timeouts and unknown to the shutdown, and that one would answer the requests.
// If listening fails (for example because the port is taken), the server emits an `error` event.
// Nobody handles it, so it reaches the crash handlers: a `fatal` line and exit 1.
server.listen(config.PORT, () => {
  // The data goes in the object and the message stays a fixed text. Every start then logs the same
  // message, so you can search for it, and filter by `port` or `env` as fields.
  logger.info({ port: config.PORT, env: config.NODE_ENV }, 'gateway listening');
});
