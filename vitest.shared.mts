import type { ViteUserConfig } from 'vitest/config';

// Coverage settings shared by every project's vitest.config.mts.
const workspaceRoot = import.meta.dirname;

export const coverage: NonNullable<ViteUserConfig['test']>['coverage'] = {
  provider: 'v8',
  reportsDirectory: './test-output/vitest/coverage',
  // Report every source file, so a file that no test imports counts as uncovered.
  include: ['src/**/*.ts'],
  // main.ts files only wire things together and start the process.
  exclude: ['src/**/*.spec.ts', 'src/**/main.ts'],
  // lcov paths relative to the repo root, which is what diff-cover and Sonar expect.
  reporter: ['text', ['lcov', { projectRoot: workspaceRoot }]],
};
