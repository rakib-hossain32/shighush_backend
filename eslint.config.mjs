import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import eslintConfigPrettier from 'eslint-config-prettier';

/**
 * ESLint 9 flat config (plain .mjs so it loads without jiti).
 * Formatting is Prettier's job (eslint-config-prettier disables the
 * conflicting stylistic rules); correctness rules stay on:
 * recommended JS + TypeScript sets, no explicit any, no unused vars,
 * no console outside scripts/tests.
 */
export default tseslint.config(
	{
		ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'uploads/**'],
	},
	js.configs.recommended,
	...tseslint.configs.recommended,
	{
		files: ['src/**/*.ts', 'api/**/*.ts', 'tests/**/*.ts', 'vitest.config.ts'],
		rules: {
			'@typescript-eslint/no-explicit-any': 'error',
			'@typescript-eslint/no-unused-vars': [
				'error',
				{
					argsIgnorePattern: '^_',
					varsIgnorePattern: '^_',
					caughtErrorsIgnorePattern: '^_',
				},
			],
			'no-console': 'error',
			'prefer-const': 'error',
			eqeqeq: ['error', 'always', { null: 'ignore' }],
			'no-var': 'error',
			'no-throw-literal': 'error',
		},
	},
	{
		// CLI scripts and tests legitimately write to the console.
		files: ['src/scripts/**/*.ts', 'tests/**/*.ts'],
		rules: {
			'no-console': 'off',
		},
	},
	eslintConfigPrettier,
);
