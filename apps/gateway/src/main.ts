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

const server = createApp({
  logger,
  trustProxyHops: config.TRUST_PROXY_HOPS,
  // Who may send writes: our own site first, then any other site allowed to call the API.
  allowedOrigins: [config.PUBLIC_ORIGIN, ...config.CORS_ALLOWED_ORIGINS],
  // Who may read answers from another origin: only the other sites.
  corsOrigins: config.CORS_ALLOWED_ORIGINS,
  // `checkReady` is created further down, because it needs the server, which needs this app.
  // The arrow function solves that: it looks `checkReady` up only when `/health/ready` is called,
  // and by then it exists. Writing `[checkReady]` would need it right now, and fail.
  readinessChecks: [() => checkReady()],
}).listen(config.PORT, (err) => {
  // Express calls this also when listening failed, for example because another program already uses
  // the port. Nobody catches this error, so the crash handlers log it and exit with 1. Without
  // this check we would log "gateway listening" and then exit with 0, like a clean stop.
  if (err) {
    throw err;
  }

  // The data goes in the object and the message stays a fixed text. Every start then logs the same
  // message, so you can search for it, and filter by `port` or `env` as fields.
  logger.info({ port: config.PORT, env: config.NODE_ENV }, 'gateway listening');
});

setServerTimeouts(server);

const { checkReady, stop } = createShutdown({
  server,
  logger,
  // What to close after the last request. Nothing yet; the Redis client is the first one to come.
  resources: [],
  exitFn: process.exit,
});

// SIGTERM is what Docker and Kubernetes send to stop a container.
// `void`: `stop` returns a promise, and we leave it running on purpose. It ends the process itself.
process.on('SIGTERM', () => void stop('SIGTERM'));
// SIGINT is Ctrl+C in a local terminal.
process.on('SIGINT', () => void stop('SIGINT'));
