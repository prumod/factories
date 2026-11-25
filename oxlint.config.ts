import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  jsPlugins: ['./scripts/oxlint/plugin.ts'],
  ignorePatterns: [
    ...(cloudflare.ignorePatterns ?? []),
    '**/dist/**',
    'definitions/**',
    'scripts/**',
    'docker/**',
    'deploy/**',
  ],
  overrides: [
    {
      files: ['apps/backend/test/**'],
      rules: {
        'no-console': 'off',
      },
    },
    {
      // TanStack Router loaders intentionally use `throw redirect(...)`.
      files: ['apps/browser/src/routes/**'],
      rules: {
        'typescript/only-throw-error': 'off',
      },
    },
  ],
  rules: {
    // Active custom guardrails (zero existing violations on main)
    'factory/no-disabled-type-assertion-rules': 'error',

    // TODO(oxlint-migration): enable cherry-picked anti-slop / code-smell rules one by one
    'max-depth': 'off', // 7 existing hits
    'factory/max-ternary-depth': 'off', // 5 existing hits
    'factory/no-module-mocking': 'off', // 1 existing hit
    'factory/mysterious-name': 'off', // 2 existing hits
    'factory/long-function': 'off', // 22 existing hits
    'factory/long-parameter-list': 'off', // 23 existing hits
    'factory/no-private-fields': 'off', // 118 existing hits
    'factory/require-safety-comment-for-type-assertion': 'off', // 457 existing hits

    // TODO(oxlint-migration): pre-existing @cloudflare/oxlint-config violations on main
    // (adopted per https://github.com/cloudflare/oxlint-config#migrating-an-existing-project)
    curly: 'off',
    eqeqeq: 'off',
    'no-control-regex': 'off',
    'no-promise-executor-return': 'off',
    'no-unused-vars': 'off',
    'no-useless-assignment': 'off',
    'preserve-caught-error': 'off',
    'import/consistent-type-specifier-style': 'off',
    'import/no-namespace': 'off',
    'typescript/array-type': 'off',
    'typescript/consistent-type-imports': 'off',
    'typescript/no-explicit-any': 'off',
    'typescript/no-misused-promises': 'off',
    'typescript/no-misused-spread': 'off',
    'typescript/no-non-null-assertion': 'off',
    'typescript/no-unnecessary-type-assertion': 'off',
    'typescript/no-unsafe-argument': 'off',
    'typescript/no-unsafe-assignment': 'off',
    'typescript/no-unsafe-call': 'off',
    'typescript/no-unsafe-member-access': 'off',
    'typescript/no-unsafe-return': 'off',
    'typescript/no-unsafe-type-assertion': 'off',
    'typescript/require-array-sort-compare': 'off',
    'typescript/unbound-method': 'off',
    'typescript/use-unknown-in-catch-callback-variable': 'off',
    'unicorn/catch-error-name': 'off',
    'unicorn/consistent-function-scoping': 'off',
    'unicorn/no-abusive-eslint-disable': 'off',
    'unicorn/no-hex-escape': 'off',
    'unicorn/no-useless-promise-resolve-reject': 'off',
    'unicorn/no-useless-spread': 'off',
    'unicorn/numeric-separators-style': 'off',
    'unicorn/prefer-at': 'off',
    'unicorn/prefer-import-meta-properties': 'off',
    'unicorn/prefer-number-properties': 'off',
    'unicorn/prefer-set-has': 'off',
    'unicorn/prefer-single-call': 'off',
    'unicorn/prefer-string-raw': 'off',
    'unicorn/prefer-string-replace-all': 'off',
    'unicorn/prefer-structured-clone': 'off',
    'unicorn/prefer-top-level-await': 'off',
    'unicorn/text-encoding-identifier-case': 'off',
    'react/immutability': 'off',
    'react/incompatible-library': 'off',
    'react/jsx-key': 'off',
    'react/no-unescaped-entities': 'off',
    'react/refs': 'off',
    'react/set-state-in-effect': 'off',
    'react/use-memo': 'off',
    'react-hooks/exhaustive-deps': 'off',
    'react-hooks/rules-of-hooks': 'off',
    '@nkzw/no-instanceof': 'off',
    'quality/no-array-filter-map': 'off',
    'quality/no-chained-type-assertions': 'off',
    'quality/no-conditional-empty-object-spread': 'off',
    'quality/no-known-value-widening': 'off',
    'quality/no-object-parameters': 'off',
    'quality/no-reflect-get': 'off',
    'quality/no-unknown-returns': 'off',
    'quality/no-unknown-type-aliases': 'off',
    'quality/no-unsafe-dictionary-type': 'off',
  },
});
