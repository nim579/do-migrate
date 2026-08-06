import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
	eslint.configs.recommended,
	...tseslint.configs.recommended,
	{
		ignores: ['lib/**', 'node_modules/**', 'coverage/**', 'dev/**'],
	},
	{
		files: ['**/*.{ts,js,mjs}'],
		languageOptions: {
			ecmaVersion: 2022,
			sourceType: 'module',
		},
		rules: {
			indent: ['error', 'tab'],
			'linebreak-style': ['error', 'unix'],
			quotes: ['error', 'single'],
			semi: ['error', 'always'],
			'no-cond-assign': 'off',
			'no-empty': ['error', { allowEmptyCatch: true }],
			'no-console': 'warn',
			'@typescript-eslint/no-explicit-any': 'off',
		},
	},
);
