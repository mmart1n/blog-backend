// Starts tracing before the gateway's own code. Node loads this file first, with
// `node --import ./apps/gateway/src/instrumentation.ts apps/gateway/src/main.ts` (the `serve`
// target, the Dockerfile `CMD`, `.vscode/launch.json`). It cannot be the first `import` in
// main.ts instead: ESM loads every module of main.ts's import tree before it runs any of them, so
// Express and Redis would already be loaded, unpatched, by the time this code ran.
import { startTracing } from '@blog/observability/tracing';
import { loadConfig } from './config.ts';

// main.ts loads the config again. That is cheap, and a wrong value stops the gateway here with
// the same `ConfigError` it would get there.
const config = loadConfig();

// Tracing is on only when the endpoint is set (`.env` locally, compose in prod-like mode).
// Without it nothing is patched and no SDK runs; OTel API calls elsewhere then do nothing. Unit
// tests, CI and a start without Jaeger need no tracing setup at all.
export const tracing = config.OTEL_EXPORTER_OTLP_ENDPOINT
  ? startTracing({
      serviceName: 'gateway',
      endpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
    })
  : undefined;
