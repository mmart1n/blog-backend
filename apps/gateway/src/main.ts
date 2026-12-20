import { createLogger } from '@blog/observability';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

const SHUTDOWN_TIMEOUT_MS = 10_000;

const config = loadConfig();

// The one logger of this service. It is created here, at startup, and passed to whatever needs it.
// Pretty output only in development: in production the lines must stay JSON for the log system,
// and `pino-pretty` is not even installed in the image.
const logger = createLogger({
  service: 'gateway',
  level: config.LOG_LEVEL,
  pretty: config.NODE_ENV === 'development',
});

const server = createApp({
  logger,
  trustProxyHops: config.TRUST_PROXY_HOPS,
  // Who may send writes: our own site first, then any other site allowed to call the API.
  allowedOrigins: [config.PUBLIC_ORIGIN, ...config.CORS_ALLOWED_ORIGINS],
  // Who may read answers from another origin: only the other sites.
  corsOrigins: config.CORS_ALLOWED_ORIGINS,
}).listen(config.PORT, () => {
  // The data goes in the object and the message stays a fixed text. Every start then logs the same
  // message, so you can search for it, and filter by `port` or `env` as fields.
  logger.info({ port: config.PORT, env: config.NODE_ENV }, 'gateway listening');
});

// Graceful shutdown: stop taking new connections, let in-flight requests finish, then exit.
function shutdown(signal: string): void {
  logger.info({ signal }, 'shutting down');

  // Start a 10s countdown (SHUTDOWN_TIMEOUT_MS) the moment shutdown begins.
  // - If server.close() finishes first, the process exits with 0 and this never fires.
  // - If it doesn't (a stuck request or keep-alive connection keeps it waiting),
  //   the timer fires and we exit with 1 ourselves, before Docker/Kubernetes
  //   run out of patience and SIGKILL us.
  const force = setTimeout(() => {
    // Without this line, a forced exit would look exactly like a crash in the logs.
    logger.error(
      { timeoutMs: SHUTDOWN_TIMEOUT_MS },
      'shutdown timed out, forcing exit',
    );
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  force.unref(); // Don't let this timer alone keep the process alive after a clean close.

  // Stops accepting new connections. The callback runs once existing ones have ended.
  server.close((error) => {
    if (error) {
      // `err` is the key pino's error serializer looks for: under that name the error is written
      // with its type, message and stack. Under any other key it would be logged as `{}`.
      logger.error({ err: error }, 'shutdown failed');
    }

    // Exit 0 on a clean close, 1 if closing failed.
    process.exit(error ? 1 : 0);
  });
}

// SIGTERM is what Docker and Kubernetes send to stop a container.
process.on('SIGTERM', () => shutdown('SIGTERM'));
// SIGINT is Ctrl+C in a local terminal.
process.on('SIGINT', () => shutdown('SIGINT'));
