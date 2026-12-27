import baseConfig from '../../eslint.config.mjs';

const eslintConfig = [
  ...baseConfig,
  {
    files: ['**/*.json'],
    rules: {
      '@nx/dependency-checks': [
        'error',
        {
          ignoredFiles: ['{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}'],
        },
      ],
    },
    languageOptions: {
      parser: await import('jsonc-eslint-parser'),
    },
  },
  {
    // Plain `fetch` is allowed here: this code runs only in tests, and calls our own local
    // containers, for example Jaeger for its traces. The exception is not in the root config,
    // because ESLint sees paths from inside this project, without the project's name.
    files: ['**/*.ts'],
    rules: { 'no-restricted-globals': 'off' },
  },
  {
    ignores: ['**/out-tsc'],
  },
];

export default eslintConfig;
