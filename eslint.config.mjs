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
    languageOptions: {
      parserOptions: {
        // Gives the rules the types of our code. `no-floating-promises` below needs them: the text
        // `authService.logout(sessionId)` doesn't show that it returns a promise, only its type does.
        //
        // For each file, ESLint finds the `tsconfig.json` of its project by itself. A `.ts` file
        // that no `tsconfig` includes fails the lint with "was not found by the project service".
        projectService: true,
        // The search for a `tsconfig.json` stops at this folder, the root of the repo.
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Finds a forgotten `await`. Example: the logout controller calls
      // `authService.logout(sessionId)` without `await`, and Redis is down. The user gets a 204
      // although the session still exists. The error comes later, when nobody can catch it any more,
      // so it reaches the crash handler and stops the whole service.
      //
      // To start something and not wait for it on purpose, write `void` in front of the call, and a
      // comment that says why. `void` only silences this rule, it catches no error: the function
      // must handle its own.
      '@typescript-eslint/no-floating-promises': 'error',
      // Finds a promise in a place that can't wait for it. The rule above misses these two:
      //
      // 1. A promise as a condition: `const saved = save(); if (saved) { ... }`. The `if` is always
      //    true, even when `save` would answer `false`, because a promise is an object.
      //
      // 2. An async function given to something that ignores its promise, such as `forEach`,
      //    `setInterval` or `process.on`. They don't wait for it, and nobody catches its error. For a
      //    list, use `for...of` with `await`, or `await Promise.all(list.map(...))`.
      //
      // Async route handlers are allowed: Express 5 catches their errors and calls our error handler.
      '@typescript-eslint/no-misused-promises': 'error',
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
          // Who may import whom, by the tag in each project's `package.json` (`nx.tags`). Every
          // project has one of three tags: `type:app` (a service), `type:lib` (shared code that
          // ships inside the services' images) and `type:testing` (test-only code that never
          // ships).
          // An import that breaks one of these rules is an ESLint error at the import line.
          depConstraints: [
            // An app may use shared libs, and the integration-test helpers in its test files. An
            // app may never import another app: services talk over gRPC and events, not by
            // sharing code.
            {
              sourceTag: 'type:app',
              onlyDependOnLibsWithTags: ['type:lib', 'type:testing'],
            },
            // A lib may use other libs, and the integration-test helpers in its test files
            // (`libs/redis` does, for its Redis outage test). A lib may never import an app.
            // "In its test files" is not checked here, but by `@nx/dependency-checks`: a
            // production file that imported `@blog/integration-test-helpers` would need it in its
            // project's `dependencies`, and that rule fails lint until it is added there, where a
            // reviewer sees it in the diff. That keeps Testcontainers out of the service images.
            {
              sourceTag: 'type:lib',
              onlyDependOnLibsWithTags: ['type:lib', 'type:testing'],
            },
            // `libs/integration-test-helpers` may import none of our projects, only packages from
            // npm (Testcontainers). The libs' integration tests import it, so if it imported, say,
            // `@blog/redis`, the two would depend on each other: a circular dependency. This rule
            // is the reason it has a tag of its own. Tagged `type:lib`, it would follow the rule
            // above and could import any lib.
            { sourceTag: 'type:testing', onlyDependOnLibsWithTags: [] },
          ],
        },
      ],
    },
    // Needed by `import-x/no-cycle`. By default the plugin only reads `.js` files and skips `.ts`
    // without a word: the rule would be on and never report anything.
    settings: { 'import-x/extensions': ['.ts'] },
  },
  {
    files: ['**/*.ts'],
    // Who may use plain `fetch`: the tests, which call their own local servers, and `safe-fetch.ts`,
    // which wraps it.
    //
    // A path here must start with `**/`. Nx starts ESLint inside each project, so ESLint sees
    // `src/lib/security/safe-fetch.ts`, and `libs/http/src/...` would never match.
    ignores: ['**/*.spec.ts', '**/security/safe-fetch.ts'],
    rules: {
      // SSRF (ADR 0006): plain `fetch` calls any address, and follows redirects to any other. This
      // rule is here because `createSafeFetch` protects nothing if someone forgets to use it.
      //
      // `checkGlobalObject` also catches `globalThis.fetch`. Not caught: `request` from `node:http`,
      // and packages such as axios. Watch for those in the review.
      'no-restricted-globals': [
        'error',
        {
          globals: [
            {
              name: 'fetch',
              message:
                'Use createSafeFetch from @blog/http: it only calls allowed origins (SSRF).',
            },
          ],
          checkGlobalObject: true,
        },
      ],
    },
  },
];
