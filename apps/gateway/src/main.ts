import { createServer } from 'node:http';
import { createShutdown, setServerTimeouts } from '@blog/http';
import { createLogger, registerCrashHandlers } from '@blog/observability';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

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

// The server comes first and starts listening last. The shutdown needs the server, and the app
// needs the shutdown's readiness check, so this order gives each of them what it needs. And when
// the first request arrives, everything it uses already exists.
const server = createServer();
setServerTimeouts(server);

const { checkReady, stop } = createShutdown({
  server,
  logger,
  // What to close after the last request. Nothing yet; the Redis client is the first one to come.
  resources: [],
  exitFn: process.exit,
});

const app = createApp({
  logger,
  trustProxyHops: config.TRUST_PROXY_HOPS,
  // Who may send writes: our own site first, then any other site allowed to call the API.
  allowedOrigins: [config.PUBLIC_ORIGIN, ...config.CORS_ALLOWED_ORIGINS],
  // Who may read answers from another origin: only the other sites.
  corsOrigins: config.CORS_ALLOWED_ORIGINS,
  readinessChecks: [checkReady],
});

// An Express app is a function that takes a request and a response, which is exactly what the
// server passes on for every request.
server.on('request', app);

// Before `listen`, so a stop is handled during startup too. In a container, a `SIGTERM` without a
// handler is ignored, and Docker would wait and then kill the process.
// SIGTERM is what Docker and Kubernetes send to stop a container.
// `void`: `stop` returns a promise, and we leave it running on purpose. It ends the process itself.
process.on('SIGTERM', () => void stop('SIGTERM'));
// SIGINT is Ctrl+C in a local terminal.
process.on('SIGINT', () => void stop('SIGINT'));

// `server.listen`, not `app.listen`: Express's version creates a second server, without our
// timeouts and unknown to the shutdown, and that one would answer the requests.
// If listening fails (for example because the port is taken), the server emits an `error` event.
// Nobody handles it, so it reaches the crash handlers: a `fatal` line and exit 1.
server.listen(config.PORT, () => {
  // The data goes in the object and the message stays a fixed text. Every start then logs the same
  // message, so you can search for it, and filter by `port` or `env` as fields.
  logger.info({ port: config.PORT, env: config.NODE_ENV }, 'gateway listening');
});
