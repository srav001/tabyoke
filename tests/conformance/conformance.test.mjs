import { readFile } from 'node:fs/promises';

import { describe, expect, test } from 'vite-plus/test';

import { withFixtureServer } from './fixture-lifetime.ts';
import { assertExactIds, assertOutcomes, manifest, phasePlan } from './manifest.ts';
import { assertFullTrace, assertRecordedCase } from './oracle.ts';
import { createRegistry } from './registry.ts';

const registry = createRegistry(manifest);
const committed = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url), 'utf8'));
const recorded = JSON.parse(await readFile(new URL('./reference-recorded.json', import.meta.url), 'utf8'));

function ids(rows) {
	return rows.map(({ id }) => id);
}

function sorted(values) {
	return values.toSorted((a, b) => a.localeCompare(b));
}

describe('Conformance gate scaffolding', () => {
	test('manifest artifact and fixture definitions are the same 80 exact outcomes', () => {
		expect(committed).toEqual(manifest);
		expect(sorted(Object.keys(recorded.cases))).toEqual(sorted(ids(manifest.filter(({ id }) => id.includes('/')))));
	});

	test('phase applicability is exact; the native gates include the same 3 pure checks', () => {
		const p2 = phasePlan(manifest, 2, 'Playwright');
		const p3 = phasePlan(manifest, 3, 'DirectCdp');
		const p5 = phasePlan(manifest, 5, 'ReferencePageMode');
		const pure = phasePlan(manifest, 1, 'Pure');
		expect(pure).toHaveLength(3);
		expect(p2).toHaveLength(66);
		expect(ids(p2)).toEqual(ids(p3));
		expect(p5).toHaveLength(14);
		expect(sorted(ids([...p2, ...p5]))).toEqual(sorted(ids(manifest)));
		expect(phasePlan(manifest, 3, 'Playwright')).toEqual([]);
		expect(phasePlan(manifest, 2, 'DirectCdp')).toEqual([]);
		expect(phasePlan(manifest, 4, 'Pure')).toEqual([]);
		expect(p5.filter(({ expected }) => expected.kind === 'Negative')).toHaveLength(4);
	});

	test('rejects duplicates, omissions, extras and skipped rows', () => {
		expect(() => assertExactIds(['a', 'a'], ['a'])).toThrow(/Duplicate expected/);
		expect(() => assertExactIds(['a'], ['a', 'a'])).toThrow(/Duplicate outcome/);
		expect(() => assertExactIds(['a'], ['b'])).toThrow(/Missing \[a\]; extra \[b\]/);
		const [row] = phasePlan(manifest, 1, 'Pure');
		expect(() => assertOutcomes([row], [{ id: row.id, skipped: true, pass: true }])).toThrow(row.id);
	});

	test('negative requires exact signature, including successful recovery when required', () => {
		const negatives = manifest.filter(({ expected }) => expected.kind === 'Negative');
		const good = negatives.map(({ id, expected }) => ({ id, pass: false, extra: { ...expected.fields } }));
		expect(() => assertOutcomes(negatives, good)).not.toThrow();
		for (const result of good) {
			for (const key of Object.keys(result.extra)) {
				const bad = structuredClone(good);
				delete bad.find(({ id }) => id === result.id).extra[key];
				expect(() => assertOutcomes(negatives, bad)).toThrow(result.id);
			}
		}
	});

	test.each(phasePlan(manifest, 1, 'Pure'))('$id', async (row) => {
		assertOutcomes([row], [(await registry.get(row.fixture).run()).outcome]);
	});

	test('historical comparator matches recorded fields and rejects missing or changed measured fields', () => {
		const id = 'text-first/prices-flow';
		const row = { id, ...structuredClone(recorded.cases[id]) };
		expect(() => assertRecordedCase(recorded, row)).not.toThrow();
		row.calls[0].refsChars++;
		expect(() => assertRecordedCase(recorded, row)).toThrow(/measured-field mismatch/);
		delete row.calls[0].refsChars;
		expect(() => assertRecordedCase(recorded, row)).toThrow(/missing refsChars/);
	});

	test('full trace comparator normalizes only timing paths and rejects summary data as a full trace', () => {
		const row = {
			caseId: 'regressions/nav',
			callIndex: 0,
			rawInput: { screenshot: 'none' },
			decodedOperation: { _tag: 'Act' },
			semanticRejection: { _tag: 'None' },
			result: 'Done',
			output: 'Text: 2025-01-01T00:00:00.000Z',
			url: { _tag: 'Url', value: 'http://127.0.0.1:4311/nav' },
			refs: { _tag: 'Refs', text: 'r1e1 button' },
			image: 'RequestedNone',
			dimensions: { _tag: 'None' },
			counters: { steps: 1, observations: 1, actions: 1, snapshots: 0 },
			fixtureEvents: [{ at: '2025-01-01T00:00:00.000Z', event: 'save', data: { id: 'r1e1' } }],
			finalState: { saved: true },
			settle: [{ ms: 100, limit: 500, blocker: 'none', inflight: 0 }]
		};
		const coverage = [{ id: row.caseId, callCount: 1 }];
		const actual = structuredClone(row);
		actual.settle[0].ms = 102;
		actual.fixtureEvents[0].at = '2025-02-01T00:00:00.000Z';
		expect(() => assertFullTrace([row], [actual], coverage)).not.toThrow();
		for (const [key, value] of [
			['output', 'Text: 2025-02-01T00:00:00.000Z'],
			['refs', { _tag: 'Refs', text: 'r2e1 button' }],
			['image', 'Unchanged'],
			['finalState', { saved: false }],
			['fixtureEvents', [{ ...row.fixtureEvents[0], data: { id: 'r2e1' } }]],
			['settle', [{ ...row.settle[0], inflight: 1 }]]
		]) {
			expect(() => assertFullTrace([row], [{ ...actual, [key]: value }], coverage)).toThrow(key);
		}
		expect(() => assertFullTrace([row], [{ ...row, url: { _tag: 'Url' } }], coverage)).toThrow(/Missing url.value/);
		expect(() => assertFullTrace([row, row], [actual, actual], [{ id: row.caseId, callCount: 2 }])).toThrow(
			/Duplicate or noncontiguous full oracle call/
		);
		expect(() => assertFullTrace(recorded.cases['regressions/nav'].calls.slice(0, 1), [actual], coverage)).toThrow(
			/missing caseId/
		);
		const shifted = { ...row, callIndex: 4 };
		expect(() => assertFullTrace([shifted], [shifted], coverage)).toThrow(/noncontiguous/);
	});

	test('fixture lifetimes own both ports, reset state, and close after callbacks fail', async () => {
		const origin = 'http://127.0.0.1:4311';
		const external = 'http://127.0.0.1:4312';
		await expect(
			withFixtureServer('Main', async (fixture) => {
				const pages = await Promise.all(
					['/nav', '/workflow/morning-inbound'].map(async (path) => (await fetch(origin + path)).text())
				);
				expect(pages[1]).toContain('Morning inbound');
				expect((await fetch(external + '/cross-origin')).status).toBe(200);
				const prior = await fixture.getEvents();
				const saved = await fetch(origin + '/event', {
					method: 'POST',
					body: JSON.stringify({ event: 'fixture-test', data: { count: 2 } })
				});
				expect(saved.ok).toBe(true);
				expect(await fixture.getEvents()).toEqual([
					...prior,
					{ at: expect.any(String), event: 'fixture-test', data: { count: 2 } }
				]);
				await fixture.resetFixture();
				expect(await fixture.getEvents()).toEqual([]);
				throw new Error('intentional callback failure');
			})
		).rejects.toThrow('intentional callback failure');
		await withFixtureServer('Apps', async (fixture) => {
			expect(await fixture.getEvents()).toEqual([]);
			const response = await fetch(external + '/submit-login', { method: 'POST', body: 'probe=fixture' });
			expect(await response.text()).toContain('SIGNED_IN_EXT');
			expect(await fixture.getEvents()).toEqual([
				{ event: 'post', data: { origin: 'EXT', path: '/submit-login', body: 'probe=fixture' } }
			]);
			await fixture.resetFixture();
			expect(await fixture.getEvents()).toEqual([]);
		});
		for (const url of [origin, external]) {
			await expect(fetch(url + '/health')).rejects.toThrow();
		}
	}, 15_000);
});
