import assert from 'node:assert/strict';

import type { ExtractedText } from '../../src/core/browser-wire.ts';
import { normalizePolicy } from '../../src/core/config.ts';
import { formatAxFallback, formatPageText } from '../../src/core/format.ts';
import type { JsonValue } from '../../src/core/format.ts';
import { compactBrowserHistory } from '../../src/core/history.ts';
import type { HistoryEndpoint } from '../../src/core/history.ts';
import { buildBrowserInstructions } from '../../src/core/instructions.ts';
import { createPrivacyVault, createTextProjector } from '../../src/core/privacy.ts';
import { MCP_INIT_INSTRUCTIONS } from '../../src/core/tool-schema.ts';
import type { AxFallbackItem } from '../../src/shared/browser-semantics.ts';
import { base, contract } from '../fixtures/policy.ts';

export function definePure(register: (id: string, verify: () => void) => void): void {
	register('bug5-ax-redaction-before-clip', verifyRedaction);
	register('bug18-screenshot-history-inline-and-epoch', verifyHistory);
	register('bug20-delta-instructions', verifyInstructions);
}

const NO_ADVERTISED_REFS = new Set<string>();

const IDENTITY_HOST = { publicText: String, publicUrl: String };

function verifyRedaction() {
	const vault = createPrivacyVault();
	const projector = createTextProjector(vault, IDENTITY_HOST);
	const longSecret = 'tok_' + 'A'.repeat(240) + '_TAIL';
	const whitespaceSecret = 'alpha   beta\ngamma-secret-99';
	for (const secret of [longSecret, whitespaceSecret, ' lead-secret-77', 'trail-secret-88 ']) {
		vault.registerPrivate(secret);
	}
	function ax(item: AxFallbackItem): string {
		return formatAxFallback(projector, { _tag: 'Captured', truncated: false, items: [item] });
	}
	assert.equal(ax({ role: 'textbox', name: 'API Token', value: longSecret }), '');
	assert.equal(ax({ role: 'textbox', name: 'Notes', value: whitespaceSecret }), '');
	assert.equal(ax({ role: 'textbox', name: 'Notes', value: 'alpha beta gamma-secret-99' }), '');
	assert.equal(
		ax({ role: 'heading', name: 'Quarterly Revenue', value: '$420,000' }),
		'Accessibility:\nheading "Quarterly Revenue" = "$420,000"'
	);
	assert.equal(ax({ role: 'button', name: 'Save data', value: '' }), 'Accessibility:\nbutton "Save data"');

	const cases: readonly [ExtractedText, string, ReadonlySet<string>?][] = [
		[{ _tag: 'Plain', value: 'Notes: alpha beta gamma-secret-99' }, 'Notes: [private]'],
		[{ _tag: 'Plain', value: 'lead-secret-77 and trail-secret-88' }, '[private] and [private]'],
		[{ _tag: 'Segmented', segments: [{ sep: 'None', text: 'tok_AAAAAAAAAAAA', raw: longSecret }] }, '[private]'],
		[
			{
				_tag: 'Segmented',
				segments: [
					{ sep: 'None', text: 'Order A' },
					{ sep: 'Break', text: 'PublishedBtn', ref: 'r1e1' },
					{ sep: 'Space', text: 'DroppedBtn', ref: 'r1e2' }
				]
			},
			'Order A\nDroppedBtn',
			new Set(['r1e1'])
		]
	];
	for (const [text, expected, refs = NO_ADVERTISED_REFS] of cases) {
		assert.equal(formatPageText(projector, text, refs), '\nText:\n' + expected);
	}
}

const OMITTED = 'Screenshot omitted: superseded by a newer screen.';

function expectTrim(endpoint: HistoryEndpoint, input: JsonValue, expected: JsonValue) {
	assert.deepEqual(compactBrowserHistory(endpoint, JSON.stringify(input)), {
		_tag: 'Trimmed',
		body: JSON.stringify(expected)
	});
}

function turns(count: number, turn: (index: number, id: string) => JsonValue[]): JsonValue[] {
	const messages: JsonValue[] = [{ role: 'user', content: 'start' }];
	for (let index = 0; index < count; index++) {
		messages.push(...turn(index, 'c' + index));
	}
	return messages;
}

function chatInline(count: number, refsAt: (index: number) => string, omitted = 0, stripped = 0): JsonValue[] {
	return turns(count, (index, id): JsonValue[] => {
		const refs = index < stripped ? '' : refsAt(index);
		return [
			{
				role: 'assistant',
				tool_calls: [{ id, type: 'function', function: { name: 'browser_act', arguments: '{}' } }]
			},
			{
				role: 'tool',
				tool_call_id: id,
				content: [
					{ type: 'text', text: 'Page state: step ' + index + (refs && '\n' + refs) },
					index < omitted
						? { type: 'text', text: OMITTED }
						: { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }
				]
			}
		];
	});
}

function responseHistory(count: number, omit = 0): JsonValue[] {
	return turns(count, (index, id): JsonValue[] => {
		const refs = index === 0 ? 'Refs:\nr1e1 button "Old"' : index === 5 ? 'Refs:\nr2e1 button "Live"' : '';
		const output: ({ type: 'input_text'; text: string } | { type: 'input_image'; image_url: string })[] = [
			{ type: 'input_text', text: 'Screenshot: ' + index }
		];
		if (refs && index >= omit) {
			output.push({ type: 'input_text', text: refs });
		}
		output.push(
			index < omit
				? { type: 'input_text', text: OMITTED }
				: { type: 'input_image', image_url: 'screenshot-' + index }
		);
		return [
			{ type: 'function_call', name: 'browser_act', call_id: id },
			{ type: 'function_call_output', call_id: id, output }
		];
	});
}

function verifyHistory() {
	function differentEpoch(index: number): string {
		if (index === 0) {
			return 'Refs:\nr1e1 button "Old"';
		}
		if (index < 6) {
			return `Refs [delta -0 +1]:\n+ r1e${index + 1} button "Old ${index}"`;
		}
		return index === 6 ? 'Refs:\nr2e1 button "New Base"' : 'Refs: unchanged.';
	}
	function sameEpoch(index: number): string {
		return index === 0 ? 'Refs:\nr5e1 button "Keep Base"' : 'Refs: unchanged.';
	}
	function replacement(index: number): string {
		return index === 5 ? 'Refs:\nr5e1 button "Replaced"\nr5e2 button "New"' : sameEpoch(index);
	}
	for (const [refsAt, stripped] of [
		[differentEpoch, 5],
		[sameEpoch, 0],
		[replacement, 5]
	] as const) {
		expectTrim(
			'/chat/completions',
			{ messages: chatInline(8, refsAt) },
			{ messages: chatInline(8, refsAt, 5, stripped) }
		);
	}
	expectTrim('/responses', { input: responseHistory(8) }, { input: responseHistory(8, 5) });
}

function verifyInstructions() {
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
			assert(text.includes(phrase), phrase);
		}
	}
}
