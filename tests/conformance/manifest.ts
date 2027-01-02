import assert from 'node:assert/strict';

import type { JsonRecord } from '../../src/core/format.ts';

type Adapter = 'Playwright' | 'DirectCdp' | 'Pure' | 'ReferencePageMode';

export type Outcome = {
	readonly id: string;
	readonly turnCount?: number;
	readonly calls?: readonly JsonRecord[];
	readonly extra?: JsonRecord;
} & (
	| { readonly pass: true; readonly detail: string; readonly error?: never }
	| { readonly pass: false; readonly detail?: string; readonly error?: string }
);

export interface ManifestRow {
	readonly id: string;
	readonly profile: 'A' | 'B' | 'C' | 'Pure';
	readonly adapters: readonly Adapter[];
	readonly phases: readonly number[];
	readonly expected: { readonly kind: 'Pass' } | { readonly kind: 'Negative'; readonly fields: JsonRecord };
	readonly fixture: string;
}

const pass = Object.freeze({ kind: 'Pass' as const });
const closedShadow = Object.freeze({
	kind: 'Negative' as const,
	fields: Object.freeze({ hasText: false, buttonRefFound: false, clicked: false, noCrash: true })
});
const unsupportedDocument = Object.freeze({
	kind: 'Negative' as const,
	fields: Object.freeze({
		hasText: false,
		readOutput: 'The turn ended, so this step did not run.',
		recovery: 'Verified'
	})
});
const shadow = 'shadow shadow-rich iframe iframe-rich closed-shadow canvas-ax svg plain json';
function applicable(adapters: readonly Adapter[], phases: readonly number[]) {
	return { adapters: Object.freeze(adapters), phases: Object.freeze(phases) };
}
const native = applicable(['Playwright', 'DirectCdp'], [2, 3]);
const applicability = {
	A: native,
	B: native,
	C: applicable(['ReferencePageMode'], [5]),
	Pure: applicable(['Pure'], [1, 2, 3])
};

function group(profile: ManifestRow['profile'], prefix: string, ids: string): ManifestRow[] {
	return ids.split(/\s+/).map((name) => {
		const id = prefix + name;
		const expected =
			prefix === 'shadow-ax/page/' && name === 'closed-shadow'
				? closedShadow
				: prefix === 'shadow-ax/page/' && ['svg', 'plain', 'json'].includes(name)
					? unsupportedDocument
					: pass;
		return Object.freeze({ id, profile, ...applicability[profile], expected, fixture: id });
	});
}

const rows = [
	...group('A', 'text-first/', 'prices-flow same-url-form-none'),
	...group('B', 'text-first/', 'builder-completion-no-jpeg'),
	...group('A', 'settle/', 'pushstate-0 xhr-50 spa-400 click-nav-2200 longpoll script-12-loop'),
	...group('A', 'refs-delta/', 'same-url-form-6-turns pushstate-6-turns'),
	...group('A', 'shadow-ax/native/', shadow),
	...group('C', 'shadow-ax/page/', shadow),
	...group(
		'A',
		'regressions/',
		`nav back forward reload spa slow lazy scroll click double right hover drag shortcut
			whole-form validation wizard alert confirm prompt tab download upload diagnostics
			workflow-morning-inbound-script workflow-morning-inbound-act`
	),
	...group(
		'Pure',
		'',
		'bug5-ax-redaction-before-clip bug18-screenshot-history-inline-and-epoch bug20-delta-instructions'
	),
	...group(
		'A',
		'',
		`bug1-credential-origin-fence bug2-virtualized-row-ref-recycling bug3-rowbound-non-downgrade
			bug4-21-partial-dom-scan r2-b5-native-overlapping-cutoff bug6-slow-ttfb-click-nav
			bug9-empty-observation-epoch-retention bug10-viewport-resize-preserves-epoch bug11-overflow-clipped-text
			bug13-14-contents-and-shadow-settle r2-b1-hidden-input-row-no-reuse r3-b10-short-clip-and-find-scrollport
			r3-b13-late-shadow-mid-wait r3-b14-fourth-child-canvas-ax r2-b10-contents-find
			r2-b12-zero-area-iframe bug17-child-frame-canvas-ax condition-wait-text-appears condition-wait-loading-gone
			condition-wait-already-present condition-wait-hidden-gone condition-wait-spans-redirect
			condition-wait-script-pushback condition-wait-dialog-act condition-wait-dialog-script`
	),
	...group(
		'C',
		'',
		`bug7-pagemode-streamed-longpoll bug8-pagemode-iframe-dialog bug15-pagemode-hidden-iframe
			r2-b7-pagemode-slow-ttfb-click bug16-pagemode-iframe-dependent-form`
	)
];
assert.equal(rows.length, 88);
const ids = new Set<string>();
for (const { id } of rows) {
	ids.add(id);
}
assert.equal(ids.size, rows.length, 'Duplicate manifest IDs');
export const manifest: readonly ManifestRow[] = Object.freeze(rows);

const gate: Readonly<Record<number, Adapter>> = { 2: 'Playwright', 3: 'DirectCdp', 5: 'ReferencePageMode' };

export function phasePlan(rows: readonly ManifestRow[], phase: number, adapter: Adapter): readonly ManifestRow[] {
	return rows.filter(
		(row) =>
			row.phases.includes(phase) &&
			(adapter === 'Pure'
				? row.profile === 'Pure'
				: gate[phase] === adapter && (row.adapters.includes(adapter) || row.profile === 'Pure'))
	);
}

export function assertExactIds(expected: readonly string[], actual: readonly string[]): void {
	const want = new Set(expected);
	assert.equal(want.size, expected.length, 'Duplicate expected outcome IDs');
	const seen = new Set(actual);
	assert.equal(seen.size, actual.length, 'Duplicate outcome');
	const missing = expected.filter((id) => !seen.has(id));
	const extra = actual.filter((id) => !want.has(id));
	assert(missing.length === 0 && extra.length === 0, `Missing [${missing.join()}]; extra [${extra.join()}]`);
}

export function assertOutcome(row: ManifestRow, result: Outcome): void {
	assert.equal(result.id, row.id, 'Mismatched outcome ID');
	assert(!Object.hasOwn(result, 'skipped'), 'Outcome was marked skipped');
	const reason = result.detail ?? result.error ?? row.id;
	assert.equal(result.pass, row.expected.kind === 'Pass', reason);
	if (row.expected.kind === 'Negative') {
		assert.deepStrictEqual(result.extra, row.expected.fields, reason);
	}
}

export function assertOutcomes(plan: readonly ManifestRow[], results: readonly Outcome[]): void {
	assertExactIds(
		plan.map(({ id }) => id),
		results.map(({ id }) => id)
	);
	const byId = new Map<string, Outcome>();
	for (const result of results) {
		byId.set(result.id, result);
	}
	const failures: string[] = [];
	for (const row of plan) {
		const result = byId.get(row.id);
		assert(result, 'Missing outcome: ' + row.id);
		try {
			assertOutcome(row, result);
		} catch (error) {
			failures.push(`${row.id}: ${result.detail ?? result.error ?? ''} (${String(error)})`);
		}
	}
	assert.equal(failures.length, 0, failures.join('\n'));
}
