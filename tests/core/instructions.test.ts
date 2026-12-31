import { createHash } from 'node:crypto';

import { Result } from 'better-result';
import { expect, test, vi } from 'vite-plus/test';

import { normalizePolicy } from '../../src/core/config.ts';
import { stoppedError } from '../../src/core/errors.ts';
import { buildBrowserInstructions } from '../../src/core/instructions.ts';
import { MCP_INIT_INSTRUCTIONS } from '../../src/core/tool-schema.ts';
import { asReferenceText, base, contract, driverConfig, goldenPolicies } from '../fixtures/policy.ts';

const GOLDENS = [
	'c1f7fad409ff02b946356dc6d577035b12695dcb3d9ab735396e5ba69f513ca8',
	'6e7be51c9117a69b5d29d98f5300a3e9c8567f21fa38dbb1cefd5a930489d7ca',
	'1bd5e04a59852dde88dec4a04dff793cf6f0d6e2ead6845caa6d0102faa693a4',
	'bd41b026ad2bd1ceefb9426449023aeb30bf9a32d16bdc4dcf08311b72b87461',
	'4b7b143c215f9c7948c43a4b36eb86734d94380d2f01d28d8d944b1a2135c0df',
	'3e7f4b9ac8abe4184ef95a64f5ffecc6336d673e7097853c96d03cbfe2e932c8',
	'f9dd0e64f9eaef5f7106b71defd2d5740986ccc77a335773de7492ce9fbb1ff9',
	'759b9ac51e0d82942efc95a9713afe5de05d9dd3ad0a867d68fdb398adcc761c',
	'bd8a0274b550c1f187237f7a1564d8ea247b36e3c2193182561b2207647e2610',
	'3e7f4b9ac8abe4184ef95a64f5ffecc6336d673e7097853c96d03cbfe2e932c8',
	'6d22c8fc9f7a1057775974644a0fbc7e28de41e817d5ae0752ec944ed11100a4',
	'759b9ac51e0d82942efc95a9713afe5de05d9dd3ad0a867d68fdb398adcc761c'
];

test('instructions-reference-byte-exact-parity', () => {
	const hashes: string[] = [];
	for (const policy of goldenPolicies()) {
		const text = asReferenceText(buildBrowserInstructions(policy));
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
		'`browser.observe()`'
	]) {
		expect(instructions).not.toContain(phrase);
	}
	expect(acquire).toHaveBeenCalledTimes(0);
});
