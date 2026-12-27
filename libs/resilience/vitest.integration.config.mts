import { defineConfig } from 'vitest/config';

export default defineConfig(() => ({
  root: import.meta.dirname,
  // Its own cache folder, so the unit and integration configs never share Vite's cached results.
  cacheDir: '../../node_modules/.vite/libs/resilience-integration',
  test: {
    // Shown in the output, so a failure says which project and which kind of test it was.
    name: 'resilience-integration',
    watch: false,
    globals: true,
    environment: 'node',
    // Only these files. The unit config excludes the same pattern, so every test runs in exactly
    // one of the two. These use a real HTTP server and real connections, but no Docker.
    include: ['src/**/*.integration.spec.ts'],
    reporters: ['default'],
    // The recovery test waits up to 5 s for the breaker to close, which is already Vitest's default
    // limit for a whole test.
    testTimeout: 15_000,
    // No coverage: the 80% gate on changed lines is measured by the unit tests alone.
  },
}));
