import { defineConfig } from 'vitest/config';

// Integration tests: our tracing setup against a real Jaeger, started in Docker by Testcontainers
// (see `@blog/integration-test-helpers`). They have their own config and their own command
// (`npm run test:integration`), because they need Docker and take seconds: `npm test` stays fast
// and works on a machine without Docker; CI runs these in its `integration` job.
export default defineConfig(() => ({
  root: import.meta.dirname,
  // Its own cache folder, so the unit and integration configs never share Vite's cached results.
  // Named after the project, like `gateway-integration` and `redis-integration`.
  cacheDir: '../../node_modules/.vite/libs/observability-integration',
  test: {
    // Shown in the output, so a failure says which project and which kind of test it was.
    name: 'observability-integration',
    watch: false,
    globals: true,
    environment: 'node',
    // Only these files. The unit config excludes the same pattern, so every test runs in exactly
    // one of the two.
    include: ['src/**/*.integration.spec.ts'],
    reporters: ['default'],
    // `beforeAll` starts the Jaeger containers. The first run on a machine also downloads the
    // Jaeger image (about 170 MB), which can take far longer than Vitest's default 10 s; after
    // that a container starts in a second or two.
    hookTimeout: 120_000,
    // A test waits for Jaeger's sampling decision and its search (up to 10 s in `findSpans`),
    // longer than Vitest's default 5 s.
    testTimeout: 30_000,
    // No coverage: the 80% gate on changed lines is measured by the unit tests alone.
  },
}));
