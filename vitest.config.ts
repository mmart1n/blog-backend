import { defineConfig } from 'vitest/config';

// Per-project configs live in apps/* and libs/*; this holds shared defaults.
export default defineConfig({
  test: {
    passWithNoTests: true,
    coverage: { provider: 'v8', reporter: ['text', 'lcov'] },
  },
});
