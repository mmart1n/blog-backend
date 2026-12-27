import type { ViteUserConfig } from 'vitest/config';

// Coverage settings shared by every project's vitest.config.mts.
const workspaceRoot = import.meta.dirname;

export const coverage: NonNullable<ViteUserConfig['test']>['coverage'] = {
  provider: 'v8',
  reportsDirectory: './test-output/vitest/coverage',
  // Report every source file, so a file that no test imports counts as uncovered.
  include: ['src/**/*.ts'],
  // main.ts and instrumentation.ts files only wire things together at startup. What they start is
  // covered by its own unit tests, and the files themselves by the integration tests, which start
  // the real process (`tracing.integration.spec.ts`), but those do not count toward coverage.
  exclude: ['src/**/*.spec.ts', 'src/**/main.ts', 'src/**/instrumentation.ts'],
  // lcov paths relative to the repo root, which is what diff-cover and Sonar expect.
  reporter: ['text', ['lcov', { projectRoot: workspaceRoot }]],
};
