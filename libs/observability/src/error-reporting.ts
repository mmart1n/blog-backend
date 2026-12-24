// Its own entry point (`@blog/observability/error-reporting`), not part of the main index. Sentry
// is large (about 37 MB installed) and loads a lot when imported. `libs/redis` and every service
// import the main index for the logger, and should not load Sentry for that. Only a service's
// `main.ts` imports this, and only uses it when `SENTRY_DSN` is set.
export * from './lib/error-reporting/start-error-reporting.ts';
