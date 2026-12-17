import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

const SHUTDOWN_TIMEOUT_MS = 10_000;

const config = loadConfig();
const server = createApp().listen(config.PORT, () => {
  console.log(`gateway listening on :${config.PORT} (${config.NODE_ENV})`);
});

// Graceful shutdown: stop taking new connections, let in-flight requests finish, then exit.
function shutdown(signal: string): void {
  console.log(`${signal} received, shutting down`);

  // Start a 10s countdown (SHUTDOWN_TIMEOUT_MS) the moment shutdown begins.
  // - If server.close() finishes first, the process exits with 0 and this never fires.
  // - If it doesn't (a stuck request or keep-alive connection keeps it waiting),
  //   the timer fires and we exit with 1 ourselves, before Docker/Kubernetes
  //   run out of patience and SIGKILL us.
  const force = setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS);
  force.unref(); // Don't let this timer alone keep the process alive after a clean close.

  // Stops accepting new connections. The callback runs once existing ones have ended.
  server.close((error) => {
    // Exit 0 on a clean close, 1 if closing failed.
    process.exit(error ? 1 : 0);
  });
}

// SIGTERM is what Docker and Kubernetes send to stop a container.
process.on('SIGTERM', () => shutdown('SIGTERM'));
// SIGINT is Ctrl+C in a local terminal.
process.on('SIGINT', () => shutdown('SIGINT'));
