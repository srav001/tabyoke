import { createHash } from 'node:crypto';

import { Result } from 'better-result';
import { expect, test, vi } from 'vite-plus/test';

import { normalizePolicy } from '../../src/core/config.ts';
import { stoppedError } from '../../src/core/errors.ts';
import { buildBrowserInstructions } from '../../src/core/instructions.ts';
import { MCP_INIT_INSTRUCTIONS } from '../../src/core/tool-schema.ts';
import { base, contract, driverConfig, goldenPolicies } from '../fixtures/policy.ts';

const GOLDENS = [
	'8364168874708798020f8737837afd70db26342754ca0198c8904c5a7e283407',
	'6895e66040400319c21eae1532c0a99bf747f3ff73ae275f15c9d5911f828997',
	'51efd0f9aa08186832b3e7aa4795b764ac0466cf8e31096ba9fade3b370ec745',
	'767ed36197e14722f402a635588740be44e7785b1ec80a08a0788792107e2ce1',
	'4979e7b18b547af9752c5e20922acfa9070381ff42297d11bfcb335a6772d79b',
	'c1b952c2c78e4f390951035770db3dd062170b64c7d04246befbea7322edb5e6',
	'aeae771857b0d66dc7c323b13839deea45e5135b3a57f62954e38d5e3fdc0f90',
	'9cda83561cde8f38cb9085fb54829dc05a2eefe33d820ece3b84262e38b11dee',
	'55c5e4feb6ce90f1b7e5edf7b73b9ca590c00cbfbd008ac93a2f99033dd93a9c',
	'c1b952c2c78e4f390951035770db3dd062170b64c7d04246befbea7322edb5e6',
	'887243a78c3587b168676ad45ed19de333c6c34caffb291d3d7f4744e4088dab',
	'9cda83561cde8f38cb9085fb54829dc05a2eefe33d820ece3b84262e38b11dee'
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
		expect(text).toContain('Act (each settles before returning; skip routine `browser.wait`)');
		expect(text).not.toContain('setTimeout');
		expect(text).not.toContain('browser.wait(ms)');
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
