import { defineConfig } from 'vite-plus';

const browserPorts = ['src/core/page-functions.ts', 'src/core/activation.ts', 'src/generated/**'];

const nodeEntries = {
	index: './src/index.ts',
	'effect/index': './src/effect/index.ts',
	'playwright/index': './src/playwright/index.ts'
};
const binEntries = { 'mcp/server': './src/mcp/server.ts' };
const browserEntries = {
	'browser-sources/index': './src/browser-sources/index.ts'
};
const REFLECT_RESTRICTIONS = [
	{ object: 'Reflect', property: 'get', message: 'Use typed property access on a parsed domain type.' },
	{ object: 'Reflect', property: 'apply', message: 'Call the typed function directly.' }
];
// PERF: ICU maps 4 to 10 MiB into the Node process on the first locale-aware call.
const ICU_MESSAGE = 'Locale-aware calls load ICU: compare code units or format the text directly.';
const ICU_RESTRICTIONS = [
	{ property: 'localeCompare', message: ICU_MESSAGE },
	{ property: 'toLocaleString', message: ICU_MESSAGE },
	{ property: 'toLocaleDateString', message: ICU_MESSAGE },
	{ property: 'toLocaleTimeString', message: ICU_MESSAGE },
	{ property: 'toLocaleLowerCase', message: ICU_MESSAGE },
	{ property: 'toLocaleUpperCase', message: ICU_MESSAGE },
	{ object: 'globalThis', property: 'Intl', message: ICU_MESSAGE },
	{ object: 'global', property: 'Intl', message: ICU_MESSAGE }
];
const node = { platform: 'node', fixedExtension: false } as const;
const declarations = { dtsOnly: true, generator: 'tsrs' } as const;

export default defineConfig({
	pack: [
		{
			...node,
			entry: { ...nodeEntries, ...binEntries, ...browserEntries },
			dts: false,
			unused: true,
			publint: { level: 'error' },
			// EDGE_CASE: `./skill` is a Markdown file, which TypeScript cannot resolve as a module.
			attw: { profile: 'esm-only', level: 'error', excludeEntrypoints: ['./skill'] }
		},
		// EDGE_CASE: declarations are bundled per runtime so DOM types never reach Node consumers or Node types the DOM one.
		{
			...node,
			entry: nodeEntries,
			dts: declarations,
			// EDGE_CASE: playwright-core's public declarations need the DOM lib.
			outputOptions: {
				banner: (chunk) => (chunk.fileName === 'playwright/index.d.ts' ? '/// <reference lib="dom" />' : '')
			}
		},
		{ platform: 'browser', entry: browserEntries, dts: declarations }
	],
	staged: {
		'*': 'vp check --fix'
	},
	run: {
		cache: true
	},
	test: {
		exclude: ['**/node_modules/**', 'dist/**', 'tmp/**'],
		coverage: {
			provider: 'v8',
			reportsDirectory: 'tmp/coverage',
			include: ['src/**/*.ts'],
			// EDGE_CASE: These run inside the page, where Node coverage cannot see them.
			exclude: [...browserPorts, 'src/core/renderer-input.ts'],
			reporter: ['text', 'json'],
			thresholds: {
				branches: 70,
				functions: 85,
				lines: 80,
				statements: 80
			}
		}
	},
	fmt: {
		semi: true,
		tabWidth: 4,
		useTabs: true,
		printWidth: 120,
		singleQuote: true,
		bracketSameLine: true,
		trailingComma: 'none',
		ignorePatterns: [
			'.tmp',
			'tmp',
			'dist',
			'.github/**',
			'tools/oxlint/**',
			'skills/SKILL.md',
			'skills/SKILL.template.md',
			...browserPorts
		],
		sortPackageJson: false,
		sortImports: {}
	},
	lint: {
		plugins: ['eslint', 'oxc', 'typescript', 'unicorn'],
		categories: { correctness: 'error' },
		jsPlugins: [
			{ name: 'anti-slop', specifier: './tools/oxlint/index.ts' },
			{ name: 'anti-slop-effect', specifier: './tools/oxlint/effect.ts' },
			{ name: 'code-rules', specifier: './tools/oxlint/code-rules.ts' }
		],
		options: {
			typeAware: true,
			typeCheck: true
		},
		ignorePatterns: ['dist/**', 'tmp/**', '.github/**', 'tools/oxlint/**', 'tests/types/**', ...browserPorts],
		overrides: [
			{
				files: ['src/**'],
				rules: {
					'anti-slop/no-chained-type-assertions': 'error',
					'anti-slop/no-conditional-empty-object-spread': 'error',
					'anti-slop/no-known-value-widening': 'error',
					'anti-slop/no-object-parameters': 'error',
					'anti-slop/no-runtime-typeof': ['error', { allowInTypeGuards: true }],
					'anti-slop/no-shape-in-symbol-names': 'error',
					'anti-slop/no-unknown-parameters': 'error',
					'anti-slop/no-unknown-returns': 'error',
					'anti-slop/no-unknown-type-aliases': 'error',
					'anti-slop/no-unsafe-dictionary-type': 'error',
					'anti-slop/no-widen-then-assert': 'error',
					'no-restricted-properties': ['error', ...REFLECT_RESTRICTIONS, ...ICU_RESTRICTIONS],
					'no-restricted-globals': ['error', { name: 'Intl', message: ICU_MESSAGE }]
				}
			},
			{
				files: ['src/effect/**'],
				rules: { 'anti-slop-effect/no-service-constructor-imports': 'error' }
			}
		],
		rules: {
			'anti-slop/no-module-mocking': 'error',
			'anti-slop-effect/no-unowned-fork': 'error',
			'code-rules/no-array-copy-chains': 'error',
			'code-rules/comment-prefixes': 'error',
			'no-restricted-properties': ['error', ...REFLECT_RESTRICTIONS],
			'oxc/no-accumulating-spread': 'error',
			'oxc/no-barrel-file': 'error',
			'oxc/no-map-spread': 'error',
			'typescript/no-explicit-any': 'error',
			'typescript/no-floating-promises': 'error',
			'eslint/curly': 'error'
		}
	}
});
