import { createHash } from 'node:crypto';

import { Result } from 'better-result';
import { expect, test, vi } from 'vite-plus/test';

import { normalizePolicy } from '../../src/core/config.ts';
import { stoppedError } from '../../src/core/errors.ts';
import { buildBrowserInstructions } from '../../src/core/instructions.ts';
import { MCP_INIT_INSTRUCTIONS } from '../../src/core/tool-schema.ts';
import { base, contract, driverConfig, goldenPolicies } from '../fixtures/policy.ts';

const GOLDENS = [
	'32f6447dbf5b5dca896763bae30d53c80bd55f57a70ed0039f1afd2a80e7770e',
	'cf9256ca56d5d034a62b92eadb55494f1cf2b43294ceacbf7e3cc34413274ef4',
	'ad6223d80f180adb026aeadb5b94843ad143b7342aa8ab91388132ee51937416',
	'8158a3ba2c67446161df0b3062365c9e2adb5504ca98ac0e8f9eeff6492c6684',
	'5392b6a8a381798c1b6dab7966903e9f1154eae1a126cd93c991894d0643f564',
	'd1ba9dea5c58284f5401db178800710eeca7c6a0d7be4fe2e80e3d26e125cef1',
	'dd3b15d8188e0061ec9f7e06f61595cd827fb537b8fcb370c37c13b167e49b72',
	'4ac38e69f037383e5aa970333481e92a0298897631ee7d5ce8c80f9b393eb27a',
	'ce8660c85d370afadeb2e89a1945f242453403e35105108155fab02e8bc2f584',
	'd1ba9dea5c58284f5401db178800710eeca7c6a0d7be4fe2e80e3d26e125cef1',
	'421989e4d9d47cc3aa2e869c0cd940b60e229a12af5a511919a9648991fc983b',
	'4ac38e69f037383e5aa970333481e92a0298897631ee7d5ce8c80f9b393eb27a'
];

test('instructions-golden', () => {
	const hashes: string[] = [];
	for (const policy of goldenPolicies()) {
		const text = buildBrowserInstructions(policy);
		expect(text).not.toMatch(/\bcw\b/i);
		hashes.push(createHash('sha256').update(text, 'utf8').digest('hex'));
	}
	expect(hashes).toHaveLength(12);
	expect(hashes).toEqual(GOLDENS);
});

test('instructions-bug20-delta-wording', () => {
	const standalone = normalizePolicy(base).unwrap();
	const completion = normalizePolicy({ ...base, completion: { _tag: 'Enabled', contract } }).unwrap();
	for (const text of [
		buildBrowserInstructions(completion),
		buildBrowserInstructions(standalone),
		MCP_INIT_INSTRUCTIONS
	]) {
		for (const phrase of [
			'Full `Refs:` replaces the baseline',
			'retires `-` IDs',
			'adds or updates `+` IDs',
			'`Refs: unchanged.` keeps prior same-epoch'
		]) {
			expect(text).toContain(phrase);
		}
	}
});

test('instructions-promote-batches-and-scripts', () => {
	const scripted = normalizePolicy(base).unwrap();
	const withheld = normalizePolicy({ ...base, scripting: 'Withheld' }).unwrap();
	for (const text of [buildBrowserInstructions(scripted), MCP_INIT_INSTRUCTIONS]) {
		expect(text).toContain('**Minimize turns:** Batch all steps for the current screen in one call');
		expect(text).toContain('write one `browser_script` instead of sequential `browser_act` turns');
		expect(text).toContain('—navigate and call `browser.observe()` inside it to see each new screen');
		expect(text).toContain('End a batch before acting on a new view (use `browser_script` across views).');
		expect(text).toContain(
			'Live targets search the whole page, controls first, then clickable text; each action scrolls its target (a fill: its first field) into view'
		);
		expect(text).toContain('(`name`: full name in any case, or a RegExp;');
		expect(text).toContain(
			"for (const item of items) await browser.click({ role: 'button', name: 'Add to cart', row: item }); return { added: items };`"
		);
		expect(text).toContain('`refs` is `[{ ref, role, name }]` for the visible screen; pass `.ref`, not the entry.');
		expect(text).toContain('Act (each settles before returning): ');
		expect(text).not.toContain('setTimeout');
		expect(text).toContain('`browser.wait(ms)` only paces polling.');
	}
	const actOnly = buildBrowserInstructions(withheld);
	expect(actOnly).toContain(
		'Batch all steps for the current screen in one call (fill all fields, then click submit).'
	);
	expect(actOnly).not.toContain('browser_script');
});

test('instructions-mcp-init-plan-invariance', () => {
	for (const phrase of ['defaults to `"none"`', 'defaults to `"auto"`', 'Finish by calling']) {
		expect(MCP_INIT_INSTRUCTIONS).not.toContain(phrase);
	}
	expect(MCP_INIT_INSTRUCTIONS).toContain('only when their actions or modes are advertised');
});

test('instructions-mcp-init-states-text-first-rule-from-the-sdk-builder', () => {
	const tail =
		'or call `browser_read` `{ "mode": "observe" }` only when visual layout, charts, images, or visual-only content require seeing the screen.';
	const sdk = buildBrowserInstructions(normalizePolicy(base).unwrap());
	expect(sdk).toContain(
		'and visible `Text:`. Stay text-first: omit `screenshot` (defaults to `"none"`); pass `screenshot: "always"` '
	);
	expect(sdk.split(tail)).toHaveLength(2);
	expect(MCP_INIT_INSTRUCTIONS.split(tail)).toHaveLength(2);
	expect(MCP_INIT_INSTRUCTIONS).toContain('and visible `Text:`. Stay text-first: pass `screenshot: "always"` ');
	expect(MCP_INIT_INSTRUCTIONS).toContain('only `observe` returns a JPEG');
});

test('instructions-mcp-init-lists-script-api', () => {
	const found = ['browser.observe', 'browser.navigate', 'browser.click'].filter((phrase) =>
		MCP_INIT_INSTRUCTIONS.includes(phrase)
	);
	expect(found).toEqual(['browser.observe', 'browser.navigate', 'browser.click']);
});

test('instructions-omit-capabilities-withheld-by-the-plan', () => {
	const acquire = vi.fn(async () => Result.err(stoppedError('Unexpected acquire')));
	const policy = normalizePolicy({
		...base,
		defaultScreenshot: 'Auto',
		configInput: driverConfig(
			{
				steps: new Set(['ActViewport']),
				reads: new Set(['ReadText']),
				bridge: new Set(['read'])
			},
			acquire
		)
	}).unwrap();
	const instructions = buildBrowserInstructions(policy);
	expect(instructions).toContain('`viewport`');
	expect(instructions).toContain('`browser.read({ scope?, ref? })`');
	expect(instructions).toContain('`browser.log(...)`');
	for (const phrase of [
		'`navigate`',
		'`dialog`',
		'`wait`',
		'`media`',
		'`tab_switch`',
		'`downloads`',
		'`diagnostics`',
		'`browser.observe()`',
		'fill',
		'browser.click',
		'browser.find',
		'Refs and live targets',
		'instead of sequential'
	]) {
		expect(instructions).not.toContain(phrase);
	}
	expect(acquire).toHaveBeenCalledTimes(0);
});

test('instructions-read-only-script-names-no-act-tool', () => {
	const acquire = vi.fn(async () => Result.err(stoppedError('Unexpected acquire')));
	const policy = normalizePolicy({
		...base,
		configInput: driverConfig(
			{ steps: new Set(), reads: new Set(['ReadText']), bridge: new Set(['read']) },
			acquire
		)
	}).unwrap();
	const instructions = buildBrowserInstructions(policy);
	expect(instructions).toContain('**`browser_script`**: async JS with real `browser.*` calls');
	expect(instructions).toContain('`browser.log(...)` keeps breadcrumbs on error or abort; return short JSON.');
	for (const phrase of ['browser_act', 'Minimize turns', 'fill', 'browser.click', 'Targets:']) {
		expect(instructions).not.toContain(phrase);
	}
	expect(acquire).toHaveBeenCalledTimes(0);
});

test('wait guidance teaches conditions and only appears where wait is allowed', () => {
	const acquire = vi.fn(async () => Result.err(stoppedError('Unexpected acquire')));
	function instructions(
		steps: ReadonlyArray<'ActWait' | 'ActClick'>,
		bridge: ReadonlyArray<'wait' | 'click' | 'read'>
	) {
		const reads = new Set(bridge.includes('read') ? (['ReadText'] as const) : []);
		const operations = { steps: new Set(steps), reads, bridge: new Set(bridge) };
		return buildBrowserInstructions(
			normalizePolicy({ ...base, configInput: driverConfig(operations, acquire) }).unwrap()
		);
	}
	const act = '{ "action": "wait", "gone": "Loading..." }';
	const script = "Wait only while the page still shows a loader: `browser.wait({ gone: 'Loading...' })`";
	const actExamples =
		'    - Bad: `[{ "action": "click", "ref": "r1e5" }, { "action": "wait", "milliseconds": 500 }]`';
	const scriptExamples = '    - Good: `await browser.click(ref); return (await browser.read()).text;`';
	const settled = 'Actions settle before returning: never `browser.wait` after one';
	const waitOnly = instructions(['ActWait'], ['wait']);
	expect(waitOnly).toContain('Never add a `wait` step to pace, check or "be safe".');
	expect(waitOnly).toContain(act);
	expect(waitOnly).toContain('`milliseconds` only paces polling.');
	expect(waitOnly).toContain(`\n  - ${script}`);
	expect(waitOnly).toContain('a miss throws after 10 s');
	for (const phrase of [actExamples, scriptExamples, settled, 'browser.click', 'browser.read']) {
		expect(waitOnly).not.toContain(phrase);
	}
	const full = instructions(['ActWait', 'ActClick'], ['wait', 'click', 'read']);
	for (const phrase of [actExamples, scriptExamples, `${settled} to pace, check or "be safe". ${script}`]) {
		expect(full).toContain(phrase);
	}
	const withheld = instructions(['ActClick'], ['click']);
	for (const phrase of [act, script, actExamples, scriptExamples, '`wait`', 'browser.wait']) {
		expect(withheld).not.toContain(phrase);
	}
});
