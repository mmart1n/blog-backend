import { configDefaults, defineConfig } from 'vitest/config';
import { coverage } from '../../vitest.shared.mts';

export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/libs/resilience',
  test: {
    name: 'resilience',
    watch: false,
    globals: true,
    environment: 'node',
    include: ['{src,tests}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
    // Integration tests run only with `vitest.integration.config.mts`. `exclude` replaces Vitest's
    // default list instead of adding to it, so the defaults (`node_modules`, `dist`, ...) are
    // spread in first.
    exclude: [...configDefaults.exclude, '**/*.integration.spec.ts'],
    reporters: ['default'],
    coverage,
  },
}));
