import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/bundle/**', '**/node_modules/**', '**/*.vsix', 'coverage/**', 'website/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': ['warn', { allow: ['warn', 'error'] }],
    },
  },
  {
    // The extension must not load native modules (AGENTS.md §5): runtime imports of core only
    // via the pure `@opencode/core/rpc` entry point; types from `@opencode/core` are fine.
    files: ['packages/vscode/src/**/*.ts'],
    ignores: ['packages/vscode/src/**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@opencode/core',
              message: 'Import from @opencode/core/rpc (no native modules in the extension).',
              allowTypeImports: true,
            },
          ],
          patterns: [
            {
              group: ['@opencode/daemon*', '@opencode/cli*', 'better-sqlite3', 'drizzle-orm*'],
              message: 'Not allowed in the extension.',
              allowTypeImports: true,
            },
          ],
        },
      ],
    },
  },
);
