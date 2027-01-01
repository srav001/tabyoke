import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { runInNewContext, Script } from 'node:vm';

import { minify } from 'vite-plus';

import manifest from '../package.json' with { type: 'json' };
import * as activation from '../src/core/activation.ts';
import { LONG_POLL_CUTOFF_MS, PKG_CONFIG_ENV, PKG_NAME } from '../src/core/constants.ts';
import * as page from '../src/core/page-functions.ts';
import * as input from '../src/core/renderer-input.ts';
import { MCP_INIT_INSTRUCTIONS } from '../src/core/tool-schema.ts';

assert.equal(manifest.name, PKG_NAME, 'package.json name');

const installedDispatch = new Map([
	['pageDigest', "window[Symbol.for('tabyoke.page-digest')](..."],
	['findInPage', "window[Symbol.for('tabyoke.find-in-page')](..."]
]);

const keepNames = { function: true, class: true };

// PERF: V8 stores a script holding any non-Latin-1 character two bytes a character; every document parses these.
async function compact(source, expression = true) {
	const { code, errors } = await minify('inject.js', expression ? `_=${source}` : source, {
		compress: { keepNames },
		mangle: { keepNames }
	});
	assert.deepEqual(errors, []);
	const ascii = code.replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).trim();
	if (!expression) {
		return ascii;
	}
	assert.ok(ascii.startsWith('_=') && ascii.endsWith(';'), 'Minified expression shape');
	return ascii.slice('_='.length, -';'.length);
}

async function inventory(programs) {
	const sources = Object.create(null);
	const ids = [];
	const literals = [];
	for (const [id, program] of Object.entries(programs)) {
		assert.equal(typeof program, 'function', id);
		const source = await compact(program.toString());
		new Script('(' + source + ')');
		sources[id] = source;
		ids.push(id);
		literals.push(JSON.stringify(id));
	}
	return { sources, ids, declaration: literals.join(' | ') };
}

const { sources: pageSources, ids: pageIds, declaration: pageId } = await inventory(page.pageFunctions);
const { sources: helpers, ids: helperIds, declaration: helperId } = await inventory({ ...activation, ...input });
const bootstrap = await compact(page.browserInitBootstrap, false);
const formOption = await compact(page.findFormOption.toString());
const classifier = page.changesDocument.toString();

function guarded(key, body, preflight = '') {
	return `(() => {
	const key = Symbol.for(${JSON.stringify(key)});
	const installed = Object.getOwnPropertyDescriptor(window, key);
	if (installed && installed.value === 'Ready') return;
	if (installed) throw new Error('Incomplete browser harness installation: ' + String(key));
	${preflight}
	Object.defineProperty(window, key, { value: 'Installing', writable: true });
	try {
		${body}
		Object.defineProperty(window, key, { value: 'Ready', writable: false });
	} catch (error) {
		Object.defineProperty(window, key, { value: 'Failed', writable: false });
		throw error;
	}
})();`;
}

const nativeBody =
	bootstrap +
	`(${pageSources.domQuiet})(0);` +
	`Object.defineProperty(window, Symbol.for('tabyoke.page-digest'), { value: ${pageSources.pageDigest} });` +
	`Object.defineProperty(window, Symbol.for('tabyoke.find-in-page'), { value: ${pageSources.findInPage} });` +
	`Object.defineProperty(window, Symbol.for('tabyoke.form-option'), { value: ${formOption} });` +
	`(${helpers.installActivation})();`;
const descriptors = runInNewContext(
	'globalThis.window = globalThis;' + nativeBody + 'Object.getOwnPropertySymbols(window).map(Symbol.keyFor)',
	{
		document: {},
		performance,
		MutationObserver: class {
			observe() {}
		},
		addEventListener() {},
		removeEventListener() {}
	}
);
assert.deepEqual([pageIds.length, helperIds.length, descriptors.length], [14, 12, 8], 'Injection inventory');

const native = guarded(
	'tabyoke.installed',
	nativeBody,
	`for (const key of ${JSON.stringify(descriptors)}) {
		if (Object.getOwnPropertyDescriptor(window, Symbol.for(key))) throw new Error('Incompatible browser harness installation: ' + key);
	}`
);
const watched =
	native +
	'\n' +
	guarded(
		'tabyoke.watched-installed',
		`function addEventListener(type, install) {
			if (document.readyState === 'loading') window.addEventListener(type, install, { once: true });
			else install();
		}
		(${helpers.hideViteOverlay})();`
	);
for (const script of [watched, '(' + formOption + ')', '(' + classifier + ')']) {
	new Script(script);
}
const primitives = {
	...pageSources,
	...helpers,
	findFormOptionSource: formOption,
	browserInitBootstrapSource: bootstrap,
	'nativeInitScript()': native
};

function pieces(text, [name, ...rest]) {
	if (name === undefined) {
		return text === '' ? [] : [JSON.stringify(text)];
	}
	return text
		.split(primitives[name])
		.flatMap((part, index) => (index === 0 ? pieces(part, rest) : [name].concat(pieces(part, rest))));
}

// PERF: the bundler folds `+` of constants back into duplicate literals; it does not fold a joined array.
function composed(text, names) {
	return `[${pieces(text, names).join(', ')}].join('')`;
}

const nativeParts = [
	'browserInitBootstrapSource',
	'domQuiet',
	'pageDigest',
	'findInPage',
	'findFormOptionSource',
	'installActivation'
];
const installedCalls = Array.from(
	installedDispatch,
	([id, dispatch]) => `case ${JSON.stringify(id)}: return ${JSON.stringify(dispatch)} + rest;`
);

function record(name, ids, entries) {
	return `export const ${name} = /* @__PURE__ */ Object.freeze<Record<${ids}, string>>({ ${entries.join(', ')} });`;
}

const generated = [];
for (const [id, source] of Object.entries({ ...pageSources, ...helpers })) {
	generated.push(`const ${id} = ${JSON.stringify(source)};`);
}
generated.push(
	`export const findFormOptionSource: string = ${JSON.stringify(formOption)};`,
	`export const browserInitBootstrapSource: string = ${JSON.stringify(bootstrap)};`,
	`export function nativeInitScript(): string { return ${composed(native, nativeParts)}; }`,
	`export function watchedInitScript(): string { return ${composed(watched, ['nativeInitScript()', 'hideViteOverlay'])}; }`,
	`export function pageCall(op: ${pageId}, args: readonly unknown[]): string {
	const rest = JSON.stringify(args) + ')';
	switch (op) {
		${installedCalls.join('\n\t\t')}
		default: return '(' + pageFunctionsSource[op] + ')(...' + rest;
	}
}`,
	record('RENDERER_HELPERS_SOURCE', helperId, helperIds),
	record('pageFunctionsSource', pageId, pageIds),
	`export const cursorMarkup: string = ${JSON.stringify(page.cursorMarkup)};`,
	`export const LONG_POLL_CUTOFF_MS = ${LONG_POLL_CUTOFF_MS};`,
	`export const changesDocument: (op: ${pageId}, args: readonly unknown[]) => boolean = ${classifier};`,
	`export const refLabels: (rawName: string, rawRow: string) => { name: string; row: string } | undefined = ${page.refLabels.toString()};`,
	''
);

await mkdir(new URL('../src/generated/', import.meta.url), { recursive: true });
await writeFile(new URL('../src/generated/injected-sources.ts', import.meta.url), generated.join('\n'));
console.log(
	`Injection inventory: ${pageIds.length} page functions, ${helperIds.length} renderer helpers, ${descriptors.length} window descriptors`
);

const skillTemplate = await readFile(new URL('../skills/SKILL.template.md', import.meta.url), 'utf8');
const skill = skillTemplate
	.replaceAll('{{PKG_NAME}}', () => PKG_NAME)
	.replaceAll('{{PKG_CONFIG_ENV}}', () => PKG_CONFIG_ENV)
	.replaceAll('{{CANONICAL_WORKFLOW}}', () => MCP_INIT_INSTRUCTIONS);
assert.ok(!/\{\s*\{/.test(skill), 'SKILL.md has no unreplaced placeholders');
assert.ok(skill.startsWith(`---\nname: ${PKG_NAME}\n`), 'SKILL.md frontmatter names the package');
await writeFile(new URL('../skills/SKILL.md', import.meta.url), skill);
