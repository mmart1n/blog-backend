// Its own entry point (`@blog/observability/tracing`), not part of the main index. The file that
// imports it runs before the app (`--import`), and should load as little as possible before the
// patching is in place: the main index pulls in pino and pino-http.
export * from './lib/tracing/start-tracing.ts';
