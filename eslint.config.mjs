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
		// Module boundaries (see README Architecture):
		// - shared/ is cross-cutting only and must never import a feature
		//   module (auth middleware lives in modules/auth for this reason).
		files: ['src/shared/**/*.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					patterns: [
						{
							group: ['@/modules/*'],
							message:
								'shared/ must not import feature modules; move the code into the module or the shared type into shared/.',
						},
					],
				},
			],
		},
	},
	{
		// Services hold business logic and never see req/res: no Express
		// imports in *.service.ts (controllers parse, services decide).
		files: ['src/modules/**/*.service.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					paths: [
						{
							name: 'express',
							message:
								'Services must not import Express; take ActorContext/typed inputs and return ServiceResult.',
						},
					],
					patterns: [
						{
							group: ['@/app', '@/routes'],
							message: 'Modules must not import the composition root.',
						},
					],
				},
			],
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
