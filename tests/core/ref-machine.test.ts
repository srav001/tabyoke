import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

import { expect, test } from 'vite-plus/test';

import { LIVE_TARGET_NAME_MAX, REF_NAME_CAP } from '../../src/core/constants.ts';
import type { CaptureCommitInput, RefBaseline, RefCandidate, RefState } from '../../src/core/ref-machine.ts';
import {
	commitCaptureHistory,
	initialObservationHistory,
	initialRefState,
	lookupPublishedRef,
	projectPublicRefs,
	refTransition
} from '../../src/core/ref-machine.ts';
import type { DocumentIdentity, OwnerId } from '../../src/core/session-machine.ts';
import { fixtureDocument, readySlot } from '../fixtures/core.ts';

// SAFETY: The fixture owns its identities.
const owner = 1 as OwnerId;
const document = fixtureDocument(1, {
	framePublication: 0,
	url: '/a',
	viewport: { width: 800, height: 600 },
	grant: { _tag: 'Native', contextId: 'test', grantId: 1 }
});

function reserve(state: RefState, sample: number): RefState {
	return refTransition(state, { _tag: 'Reserve', owner, document, sample });
}

function baseline(...lines: string[]): Extract<RefBaseline, { _tag: 'Active' }> {
	const byRef = new Map<string, string>();
	for (const line of lines) {
		byRef.set(line.slice(0, line.indexOf(' ')), line);
	}
	return { _tag: 'Active', lines: byRef };
}

function published(): RefState {
	return refTransition(reserve(initialRefState(), 1), {
		_tag: 'Accept',
		sample: 1,
		document,
		advertised: new Set(['r1e1']),
		maxId: 1,
		mode: { _tag: 'Auto', baseline: baseline('r1e1 button "One"') }
	});
}

function candidate(id: number, name: string, isNew = false): RefCandidate {
	return { ref: `r1e${id}`, role: 'button', name, isNew, tier: 'Direct', row: '', hint: { _tag: 'None' } };
}

function project(candidates: readonly RefCandidate[], previous: RefBaseline, secret = '') {
	return projectPublicRefs({
		candidates,
		baseline: previous,
		epoch: 1,
		previousMaxId: 2,
		projectText(text) {
			return secret ? text.replaceAll(secret, '[redacted]') : text;
		}
	});
}

function ready(version: number, changes: Partial<DocumentIdentity> = {}) {
	return readySlot({ ...document, ...changes }, version);
}

test('refs-repeated-same-key-publication', function () {
	const first = published();
	const stale = refTransition(first, {
		_tag: 'InvalidateSlot',
		slot: ready(2, { publication: 2 })
	});
	expect(stale).toMatchObject({ _tag: 'Stale', epoch: 1, maxId: 1, baseline: baseline('r1e1 button "One"') });
	expect(
		refTransition(stale, {
			_tag: 'InvalidateSlot',
			slot: ready(3, { publication: 3 })
		})
	).toBe(stale);
	const empty = refTransition(stale, {
		_tag: 'InvalidateSlot',
		slot: ready(4, { url: '/b' })
	});
	expect(empty).toEqual({ _tag: 'Empty', epoch: 1, acceptedSample: 1 });
	expect(reserve(empty, 2)).toMatchObject({ epoch: 2, baseline: { _tag: 'None' } });
});

test('refs-sampling-not-wiped-by-slot-change', function () {
	const sampling = reserve(initialRefState(), 5);
	expect(refTransition(sampling, { _tag: 'InvalidateSlot', slot: { _tag: 'Starting', version: 1 } })).toBe(sampling);
	expect(refTransition(sampling, { _tag: 'Cancel', sample: 4 })).toBe(sampling);
	expect(refTransition(sampling, { _tag: 'Cancel', sample: 5 })).toEqual({
		_tag: 'Empty',
		epoch: 1,
		acceptedSample: 0
	});
});

test('lookup-from-empty-and-items-only-preserve-baseline', function () {
	const empty: RefState = { _tag: 'Empty', epoch: 3, acceptedSample: 7 };
	const stale: RefState = {
		_tag: 'Stale',
		owner,
		generation: document.generation,
		url: '/a',
		epoch: 3,
		acceptedSample: 7,
		maxId: 2,
		baseline: baseline('r3e1 button "One"')
	};
	const first = reserve(empty, 8);
	const reused = reserve(stale, 8);
	const found = refTransition(first, {
		_tag: 'Accept',
		sample: 8,
		document,
		advertised: new Set(['r4e1']),
		maxId: 1,
		mode: { _tag: 'Lookup' }
	});
	expect(found).toMatchObject({
		_tag: 'Published',
		epoch: 4,
		acceptedSample: 7,
		advertised: new Set(['r4e1']),
		baseline: { _tag: 'None' }
	});
	expect(lookupPublishedRef(found, document, 'r4e1')).toEqual({ _tag: 'Found', epoch: 4 });
	const accepted = refTransition(reused, {
		_tag: 'Accept',
		sample: 8,
		document,
		advertised: new Set(['r3e5']),
		maxId: 5,
		mode: { _tag: 'Lookup' }
	});
	expect(accepted).toMatchObject({
		_tag: 'Published',
		epoch: 3,
		acceptedSample: 7,
		baseline: stale.baseline,
		advertised: new Set(['r3e5']),
		maxId: 5
	});
	const canceled = refTransition(first, { _tag: 'Cancel', sample: 8 });
	expect(canceled).toEqual({ _tag: 'Empty', epoch: 4, acceptedSample: 7 });
	expect(lookupPublishedRef(canceled, document, 'r4e1')).toEqual({ _tag: 'Missing' });

	const item = { ref: 'r3e5', name: 'Five', role: 'button' };
	const result = commitCaptureHistory(
		{ ...initialObservationHistory(), refs: reused },
		{
			ticketSample: 8,
			document,
			refMode: 'ItemsOnly',
			projection: {
				_tag: 'Projected',
				block: { _tag: 'Full', text: 'Refs:\nr3e5 button "Five"' },
				advertised: new Set(['r3e5']),
				maxId: 5,
				baseline: { _tag: 'None' },
				items: [item]
			},
			screenshotUpdate: { _tag: 'Keep' },
			outlineUpdate: { _tag: 'Keep' },
			errorUpdate: { browser: 4, network: 3 }
		}
	);
	expect(result).toMatchObject({
		_tag: 'Accepted',
		projection: { _tag: 'Items', items: [item] },
		next: {
			refs: {
				_tag: 'Published',
				acceptedSample: 7,
				baseline: stale.baseline,
				advertised: new Set(['r3e5']),
				maxId: 5
			},
			errorWatermark: { browser: 4, network: 3 }
		}
	});
});

test('refs-byte-based-delta-and-privacy-check', function () {
	const old = baseline('r1e1 button "One"', 'r1e2 button "Two"');
	expect(project([candidate(1, 'One', true), candidate(2, 'Two', true)], old)).toMatchObject({
		block: { _tag: 'Unchanged', text: 'Refs: unchanged.' }
	});
	expect(project([], old)).toMatchObject({ block: { _tag: 'Delta', text: 'Refs [delta -2 +0]:\n- r1e1 r1e2' } });
	const label = '界'.repeat(6);
	const delta = 'Refs [delta -1 +1]:\n- r1e2\n+ r1e3 button "New"';
	const full = `Refs:\nr1e1 button "${label}"\nr1e3 button "New"`;
	const candidates = [candidate(1, label), candidate(3, 'New')];
	expect(full.length).toBeLessThan(delta.length);
	expect(Buffer.byteLength(full)).toBeGreaterThan(Buffer.byteLength(delta));
	expect(project(candidates, baseline(`r1e1 button "${label}"`, 'r1e2 button "Two"'))).toMatchObject({
		block: { _tag: 'Delta', text: delta }
	});
	const tieLabel = 'x'.repeat(delta.length - 'Refs:\nr1e1 button ""\nr1e3 button "New"'.length);
	expect(
		project(
			[candidate(1, tieLabel), candidate(3, 'New')],
			baseline(`r1e1 button "${tieLabel}"`, 'r1e2 button "Two"')
		)
	).toMatchObject({ block: { _tag: 'Full', text: `Refs:\nr1e1 button "${tieLabel}"\nr1e3 button "New"` } });
	expect(project([candidate(3, 'New')], baseline())).toMatchObject({
		block: { _tag: 'Full', text: 'Refs:\nr1e3 button "New"' }
	});
	expect(project(candidates, baseline(`r1e1 button "${label}"`, 'r1e2 button "Two"'), delta)).toEqual({
		_tag: 'SuppressedByPrivacy'
	});
	expect(
		project([{ ...candidate(7, 'Open'), tier: 'RowBound', row: 'sec\u001fret' }], { _tag: 'None' }, 'secret')
	).toMatchObject({ block: { _tag: 'None' }, items: [], advertised: new Set(), maxId: 7 });
	const prefix = 'x'.repeat(REF_NAME_CAP - 2);
	expect(project([candidate(7, prefix + '😀tail')], { _tag: 'None' })).toMatchObject({
		block: { text: `Refs:\nr1e7 button "${prefix}�…"` },
		items: [{ ref: 'r1e7', name: prefix + '😀tail' }]
	});
	const long = 'y'.repeat(LIVE_TARGET_NAME_MAX + 1);
	expect(project([candidate(8, long)], { _tag: 'None' })).toMatchObject({
		items: [{ ref: 'r1e8', name: long.slice(0, LIVE_TARGET_NAME_MAX - 1) + '…' }]
	});
});

test('refs-epoch-rollover-at-9800', function () {
	const first = published();
	assert(first._tag === 'Published');
	expect(reserve({ ...first, maxId: 9_800 }, 2)).toMatchObject({
		_tag: 'Sampling',
		epoch: first.epoch + 1,
		baseline: { _tag: 'None' },
		maxId: 0
	});
});

test('capture-rejects-stale-ticket-and-cancels-private-refs', function () {
	const history = { ...initialObservationHistory(), refs: reserve(published(), 2) };
	const input: CaptureCommitInput = {
		ticketSample: 2,
		document,
		refMode: 'Auto',
		projection: { _tag: 'SuppressedByPrivacy' },
		screenshotUpdate: { _tag: 'Clear' },
		outlineUpdate: { _tag: 'Shown', pathAndQuery: '/a' },
		errorUpdate: { browser: 2, network: 1 }
	};
	expect(commitCaptureHistory(history, { ...input, ticketSample: 1 })).toEqual({ _tag: 'Superseded' });
	expect(history).toMatchObject({
		refs: { _tag: 'Sampling', sample: 2 },
		lastScreen: { _tag: 'None' },
		outline: { _tag: 'None' },
		errorWatermark: { browser: 0, network: 0 }
	});
	expect(commitCaptureHistory(history, input)).toEqual({
		_tag: 'Accepted',
		projection: { _tag: 'None' },
		next: {
			refs: { _tag: 'Empty', epoch: 1, acceptedSample: 1 },
			lastScreen: { _tag: 'None' },
			outline: { _tag: 'Shown', generation: document.generation, pathAndQuery: '/a' },
			errorWatermark: { browser: 2, network: 1 }
		}
	});
});

test('refs-advertise-and-revoke-only-the-current-surface', function () {
	const first = published();
	const moved = { ...document, sourceRevision: 1 };
	expect(refTransition(first, { _tag: 'Advertise', epoch: 1, document: moved, ref: 'r1e9' })).toBe(first);
	const next = refTransition(first, { _tag: 'Advertise', epoch: 1, document, ref: 'r1e9' });
	expect(next).toMatchObject({ maxId: 9 });
	expect(lookupPublishedRef(next, document, 'r1e9')).toEqual({ _tag: 'Found', epoch: 1 });
	expect(lookupPublishedRef(next, moved, 'r1e9')).toEqual({ _tag: 'Missing' });
	expect(
		refTransition(next, { _tag: 'InvalidateSurface', authority: { _tag: 'Current', owner, grant: document.grant } })
	).toBe(next);
	expect(refTransition(next, { _tag: 'InvalidateSurface', authority: { _tag: 'Revoked' } })).toEqual({
		_tag: 'Empty',
		epoch: 1,
		acceptedSample: 1
	});
});
