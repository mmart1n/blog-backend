import { defineConfig } from 'vitest/config';

// Integration tests: the gateway against a real Redis, started in Docker by Testcontainers (see
// `@blog/integration-test-helpers`). Their own config and their own command
// (`npm run test:integration`), because they need Docker and take seconds: `npm test` stays fast
// and works on a machine without Docker; CI runs these in its `integration` job.
export default defineConfig(() => ({
  root: import.meta.dirname,
  // Its own cache folder, so the unit and integration configs never share Vite's cached results.
  cacheDir: '../../node_modules/.vite/apps/gateway-integration',
  test: {
    // Shown in the output, so a failure says which kind of test it was.
    name: 'gateway-integration',
    watch: false,
    globals: true,
    environment: 'node',
    // Only these files. The unit config excludes the same pattern, so every test runs in exactly
    // one of the two.
    include: ['src/**/*.integration.spec.ts'],
    reporters: ['default'],
    // `beforeAll` starts a container. The first run on a machine also downloads the Redis image,
    // which can take far longer than Vitest's default 10 s; after that it starts in about a
    // second.
    hookTimeout: 120_000,
    // The restart and outage tests wait for the Redis client to notice Redis is gone and to
    // reconnect, which takes longer than the default 5 s.
    testTimeout: 30_000,
    // No coverage: the 80% gate on changed lines is measured by the unit tests alone.
  },
}));
