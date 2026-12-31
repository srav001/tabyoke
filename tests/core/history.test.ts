import { expect, test } from 'vite-plus/test';

import type { JsonValue } from '../../src/core/format.ts';
import { compactBrowserHistory } from '../../src/core/history.ts';
import type { HistoryEndpoint } from '../../src/core/history.ts';

const OMITTED = 'Screenshot omitted: superseded by a newer screen.';

function toolCall(id: string, name = 'browser_act') {
	return { id, type: 'function', function: { name, arguments: '{}' } };
}

function noRefs(): string {
	return '';
}

function expectTrim(endpoint: HistoryEndpoint, input: JsonValue, expected: JsonValue) {
	expect(compactBrowserHistory(endpoint, JSON.stringify(input))).toEqual({
		_tag: 'Trimmed',
		body: JSON.stringify(expected)
	});
}

function expectReset(endpoint: HistoryEndpoint, input: JsonValue, expected: JsonValue) {
	const raw = JSON.stringify(input);
	const result = compactBrowserHistory(endpoint, raw);
	expect(result._tag).toBe('Reset');
	if (result._tag === 'Reset') {
		expect(result.body).toBe(raw);
		expect(JSON.parse(result.side)).toEqual(expected);
	}
}

function refsText(refs: string, base: string): string {
	return refs ? base + '\n' + refs : base;
}

function turns(count: number, turn: (index: number, id: string) => JsonValue[], prefix = 'c'): JsonValue[] {
	const messages: JsonValue[] = [{ role: 'user', content: 'start' }];
	for (let index = 0; index < count; index++) {
		messages.push(...turn(index, prefix + index));
	}
	return messages;
}

function chatInline(count: number, refsAt: (index: number) => string, omitted = 0, stripped = 0): JsonValue[] {
	return turns(count, (index, id): JsonValue[] => {
		return [
			{ role: 'assistant', tool_calls: [toolCall(id)] },
			{
				role: 'tool',
				tool_call_id: id,
				content: [
					{
						type: 'text',
						text: refsText(index < stripped ? '' : refsAt(index), 'Page state: step ' + index)
					},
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

test('history-bug18-inline-separated-and-epoch-preservation', () => {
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
});

test('history-screenshot-indices-stay-correct-when-a-separated-ref-part-is-removed', () => {
	function messages(mode: 'Original' | 'Trimmed'): JsonValue[] {
		const content: JsonValue[] = [
			{ type: 'image_url', image_url: 'old-1' },
			{ type: 'text', text: 'Refs:\nr1e1 button "Old"' },
			{ type: 'image_url', image_url: 'old-2' }
		];
		const omitted = { type: 'text', text: OMITTED };
		return [
			{ role: 'user', content: 'start' },
			{ role: 'assistant', tool_calls: [toolCall('double')] },
			{ role: 'tool', tool_call_id: 'double', content: mode === 'Trimmed' ? [omitted, omitted] : content },
			...chatInline(5, (i) => (i === 3 ? 'Refs:\nr2e1 button "Current"' : ''), mode === 'Trimmed' ? 3 : 0).slice(
				1
			)
		];
	}
	expectTrim('/chat/completions', { messages: messages('Original') }, { messages: messages('Trimmed') });
});

test.each(['BrowserOnly', 'Mixed'] as const)(
	'history-paired-images-strip-separated-refs-keep-only-labeled-candidates (%s)',
	(group) => {
		function messages(mode: 'Original' | 'Trimmed'): JsonValue[] {
			return turns(
				7,
				(index, id): JsonValue[] => {
					const refs =
						index === 0 ? 'Refs:\nr1e1 button "Old"' : index === 5 ? 'Refs:\nr2e1 button "Current"' : '';
					const reply = [{ type: 'text', text: 'Screenshot: ' + index }];
					if (refs && (mode === 'Original' || index >= 5)) {
						reply.push({ type: 'text', text: refs });
					}
					return [
						{
							role: 'assistant',
							tool_calls:
								group === 'Mixed' ? [toolCall(id), toolCall('other-' + id, 'search')] : [toolCall(id)]
						},
						{ role: 'tool', tool_call_id: id, content: reply },
						...(group === 'Mixed' ? [{ role: 'tool', tool_call_id: 'other-' + id, content: 'other' }] : []),
						{
							role: 'user',
							content: [
								{ type: 'image_url', image_url: 'unlabeled-' + index },
								{ type: 'text', text: 'browser.jpg' },
								mode === 'Trimmed' && index < 5
									? { type: 'text', text: OMITTED }
									: { type: 'image_url', image_url: 'screen-' + index }
							]
						}
					];
				},
				'paired-'
			);
		}
		expectTrim('/chat/completions', { messages: messages('Original') }, { messages: messages('Trimmed') });
	}
);

test('history-reset-side-payload-both-endpoints', () => {
	const chat = {
		model: 'test',
		messages: chatInline(6, noRefs),
		stream: true,
		stream_options: { include_usage: true },
		max_completion_tokens: 4096
	};
	expectReset('/chat/completions', chat, {
		model: 'test',
		messages: chatInline(6, noRefs, 5).slice(0, 11),
		max_tokens: 16,
		stream: false
	});
	expectReset(
		'/responses',
		{ model: 'test', input: responseHistory(6), stream: true },
		{
			model: 'test',
			input: responseHistory(6, 5).slice(0, 11),
			max_output_tokens: 16,
			stream: false
		}
	);
});

test('history-invalid-json-returns-invalid', () => {
	for (const raw of ['{bad', '[]', 'null', '42', '"value"']) {
		expect(compactBrowserHistory('/responses', raw)).toEqual({
			_tag: 'Invalid',
			message: 'Invalid JSON request body.'
		});
	}
});

test('history-only counts configured browser tools and keeps the main request unchanged before reset', () => {
	const request = JSON.stringify({ messages: chatInline(8, noRefs) });
	expect(compactBrowserHistory('/chat/completions', request, ['another_tool'])).toEqual({ _tag: 'Unchanged' });
	expect(compactBrowserHistory('/chat/completions', JSON.stringify({ messages: chatInline(5, noRefs) }))).toEqual({
		_tag: 'Unchanged'
	});
});

const SCRIPT_REPLY = 'Script ok (1 call, 0.01s)\nLogs:\nRefs:\nr9e9 button "Logged"';
const STALE_REFS = 'Refs:\nr1e1 button "Stale"';
const LIVE_REFS = 'Refs:\nr2e1 button "Live"';

function scriptReplyHistory(endpoint: HistoryEndpoint, withStale: boolean, omit: number): JsonValue[] {
	return turns(8, (index, id): JsonValue[] => {
		const texts =
			index === 0
				? [SCRIPT_REPLY]
				: index === 5
					? ['Page state: step 5', LIVE_REFS]
					: ['Page state: step ' + index];
		if (index === 0 && withStale) {
			texts.push(STALE_REFS);
		}
		const omitted = index < omit;
		if (endpoint === '/responses') {
			const output: JsonValue[] = [];
			for (const text of texts) {
				output.push({ type: 'input_text', text });
			}
			output.push(
				omitted
					? { type: 'input_text', text: OMITTED }
					: { type: 'input_image', image_url: 'screenshot-' + index }
			);
			return [
				{ type: 'function_call', name: 'browser_act', call_id: id },
				{ type: 'function_call_output', call_id: id, output }
			];
		}
		const content: JsonValue[] = [];
		for (const text of texts) {
			content.push({ type: 'text', text });
		}
		content.push(
			omitted
				? { type: 'text', text: OMITTED }
				: { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }
		);
		return [
			{ role: 'assistant', tool_calls: [toolCall(id)] },
			{ role: 'tool', tool_call_id: id, content }
		];
	});
}

test('history-script-log-with-refs-marker-keeps-its-log-and-drops-only-the-stale-refs-part', () => {
	for (const endpoint of ['/responses', '/chat/completions'] as const) {
		const body = endpoint === '/responses' ? 'input' : 'messages';
		expectTrim(
			endpoint,
			{ [body]: scriptReplyHistory(endpoint, true, 0) },
			{ [body]: scriptReplyHistory(endpoint, false, 5) }
		);
	}
});
