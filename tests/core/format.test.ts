import { expect, test } from 'vite-plus/test';

import type { ExtractedText } from '../../src/core/browser-wire.ts';
import { RefusedError } from '../../src/core/errors.ts';
import {
	clampScreenshotClip,
	coordinatesFor,
	formatAxFallback,
	formatPageFacts,
	formatPageOutline,
	formatPageText,
	jpegDimensions,
	joinBrowserText,
	projectBrowserText,
	toBase64
} from '../../src/core/format.ts';
import { createPrivacyVault, createTextProjector } from '../../src/core/privacy.ts';
import type { AxFallbackItem } from '../../src/shared/browser-semantics.ts';

const NONE = { _tag: 'None' } as const;
const NO_ADVERTISED_REFS = new Set<string>();

function identity(text: string): string {
	return text;
}

const IDENTITY_HOST = { publicText: identity, publicUrl: identity };
const IDENTITY_PROJECTOR = {
	redact: identity,
	project: identity,
	projectUrl: identity,
	projectError: <E>(error: E) => error
};

function segmented(...segments: Extract<ExtractedText, { _tag: 'Segmented' }>['segments']): ExtractedText {
	return { _tag: 'Segmented', segments };
}

test('format-bug5-ax-and-text-redaction-before-clip', () => {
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
	expect(ax({ role: 'textbox', name: 'API Token', value: longSecret })).toBe('');
	expect(ax({ role: 'textbox', name: 'Notes', value: whitespaceSecret })).toBe('');
	expect(ax({ role: 'textbox', name: 'Notes', value: 'alpha beta gamma-secret-99' })).toBe('');
	expect(ax({ role: 'heading', name: 'Quarterly Revenue', value: '$420,000' })).toBe(
		'Accessibility:\nheading "Quarterly Revenue" = "$420,000"'
	);
	expect(ax({ role: 'button', name: 'Save data', value: '' })).toBe('Accessibility:\nbutton "Save data"');

	const cases: readonly [ExtractedText, string, ReadonlySet<string>?][] = [
		[{ _tag: 'Plain', value: 'Notes: alpha beta gamma-secret-99' }, 'Notes: [private]'],
		[{ _tag: 'Plain', value: 'lead-secret-77 and trail-secret-88' }, '[private] and [private]'],
		[segmented({ sep: 'None', text: 'tok_AAAAAAAAAAAA', raw: longSecret }), '[private]'],
		[
			segmented(
				{ sep: 'None', text: 'Order A' },
				{ sep: 'Break', text: 'PublishedBtn', ref: 'r1e1' },
				{ sep: 'Space', text: 'DroppedBtn', ref: 'r1e2' }
			),
			'Order A\nDroppedBtn',
			new Set(['r1e1'])
		]
	];
	for (const [text, expected, refs = NO_ADVERTISED_REFS] of cases) {
		expect(formatPageText(projector, text, refs)).toBe('\nText:\n' + expected);
	}
});

test('format-jpeg-dimensions-and-clip-clamp', () => {
	const viewport = { width: 1440, height: 900 };
	const source = Buffer.from('00ffd8ffff01ffe00002ffc0000b08038405a001011100ffd900', 'hex');
	const jpeg = source.subarray(1, -1);
	expect(jpegDimensions(jpeg).unwrap()).toEqual(viewport);
	for (const bytes of [source, jpeg.subarray(0, -3), Buffer.from('ffd8ffc0000b08038405a002011100ffd9', 'hex')]) {
		const corrupt = jpegDimensions(bytes);
		const error = corrupt.isErr() && corrupt.error;
		expect(error).toBeInstanceOf(RefusedError);
		expect(error && error.message).toBe('Screenshot dimensions unavailable.');
	}
	expect(clampScreenshotClip({ x: -5, y: 899, width: 2000, height: 50 }, viewport)).toEqual({
		x: 0,
		y: 899,
		width: 1440,
		height: 1
	});
	expect(toBase64(jpeg)).toBe(jpeg.toString('base64'));
	expect(coordinatesFor(viewport)).toBe(
		'Screenshot: 1440 × 900 pixels. Use pixel coordinates from the top-left, not a 0–1000 scale.'
	);
});

test('format-facts-preserves-error-badge-under-600-cap', () => {
	const selects = Array.from({ length: 5 }, (_, index) => ({
		label: 'Select ' + index + 'x'.repeat(120),
		selected: 'x'.repeat(40),
		options: ['a'.repeat(40), 'b'.repeat(40)],
		more: 1
	}));
	const output = formatPageFacts(IDENTITY_PROJECTOR, {
		fields: { _tag: 'Fields', value: { selects } },
		pending: 0,
		errors: { _tag: 'Delta', value: { browser: 2, network: 1, latest: 'GET /api -> 500' } }
	});
	expect(output).toHaveLength(600);
	expect(output.startsWith('\nFacts: select "Select 0')).toBe(true);
	expect(output.endsWith('Errors: 2 browser, 1 network (GET /api -> 500) — read diagnostics.')).toBe(true);
});

test('format-respects viewport, AX byte and line limits', () => {
	const vault = createPrivacyVault();
	const projector = createTextProjector(vault, IDENTITY_HOST);
	vault.registerPrivate('tok-secret');
	const long = 'x'.repeat(1497);
	expect(formatPageText(projector, segmented({ sep: 'None', text: long + 'tok-other' }), NO_ADVERTISED_REFS)).toBe(
		'\nText:\n' + long + '[private]\n[truncated]'
	);

	for (const name of ['x', '🫐'.repeat(100)]) {
		const item = { role: 'button', name, value: '' };
		const result = formatAxFallback(projector, {
			_tag: 'Captured',
			items: Array.from({ length: 81 }, () => item),
			truncated: false
		});
		expect(result.split('\n')).toHaveLength(name === 'x' ? 82 : 11);
		expect(result.endsWith('\n[truncated]')).toBe(true);
		expect(Buffer.byteLength(result)).toBeLessThanOrEqual(4096);
	}
	expect(formatPageOutline(projector, [{ kind: 'h1', label: '   Public\n title   ', pct: 30 }])).toBe(
		'Outline: h1 "Public title"@30%'
	);
});

test('format-applies joined facts at shifted offsets after host projection', () => {
	const first = { fields: NONE, pending: 2, errors: NONE };
	const second = {
		fields: { _tag: 'Fields', value: { dialog: 'Sign in' } },
		pending: 0,
		errors: NONE
	} as const;
	const joined = joinBrowserText(
		[
			{ output: 'first', factInserts: [{ at: 5, sample: first }] },
			{ output: 'second', factInserts: [{ at: 6, sample: second }] }
		],
		'\n',
		'tail'
	);
	expect(joined).toEqual({
		output: 'first\nsecond\ntail',
		factInserts: [
			{ at: 5, sample: first },
			{ at: 12, sample: second }
		]
	});
	const projector = createTextProjector(createPrivacyVault(), {
		publicText: (text) => text.toUpperCase(),
		publicUrl: identity
	});
	expect(projectBrowserText(projector, joined)).toBe(
		'FIRST\nFacts: loading (2 pending)\nSECOND\nFacts: dialog "SIGN IN"\nTAIL'
	);
});
