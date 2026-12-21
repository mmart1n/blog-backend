import nx from '@nx/eslint-plugin';
import tseslint from 'typescript-eslint';
import { importX } from 'eslint-plugin-import-x';

export default [
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  {
    ignores: [
      '**/dist',
      '**/out-tsc',
      '**/coverage',
      '**/node_modules',
      '**/vitest.config.*.timestamp*',
    ],
  },
  {
    files: ['**/*.ts'],
    plugins: { '@typescript-eslint': tseslint.plugin, 'import-x': importX },
    rules: {
      // CLAUDE.md: no `any` without a comment explaining why (use an eslint-disable with reason).
      '@typescript-eslint/no-explicit-any': 'error',
      // No circular imports: file A imports B, and B (directly or through others) imports A. One of
      // them then runs before the other is ready, which gives errors like "Cannot access 'x' before
      // initialization", often only after someone reorders the imports. `import type` is ignored,
      // because types are gone when the code runs. Circles between two libs are caught by
      // `@nx/enforce-module-boundaries` below.
      'import-x/no-cycle': 'error',
      // CLAUDE.md: libs/config is the only place that reads process.env.
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message:
            'Read environment variables through @blog/config, not process.env.',
        },
      ],
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          allow: [],
          depConstraints: [
            { sourceTag: 'type:app', onlyDependOnLibsWithTags: ['type:lib'] },
            { sourceTag: 'type:lib', onlyDependOnLibsWithTags: ['type:lib'] },
          ],
        },
      ],
    },
    // Needed by `import-x/no-cycle`. By default the plugin only reads `.js` files and skips `.ts`
    // without a word: the rule would be on and never report anything.
    settings: { 'import-x/extensions': ['.ts'] },
  },
];
