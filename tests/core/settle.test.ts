import { Result } from 'better-result';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import { SETTLE_CANCEL_WAIT_MS } from '../../src/core/constants.ts';
import type { DriverError } from '../../src/core/errors.ts';
import { stoppedError } from '../../src/core/errors.ts';
import { createPrivacyVault } from '../../src/core/privacy.ts';
import type { DocumentId, DocumentIdentity } from '../../src/core/session-machine.ts';
import type {
	Activity,
	DomQuietCall,
	DomQuietReply,
	NavigationPhase,
	SettleJournalRecord,
	SettleMode,
	SettleParams,
	SettlePolicy,
	SettleSlot
} from '../../src/core/settle.ts';
import {
	EMPTY_ACTIVITY,
	encodeDomQuietAfter,
	isQuietUnchanged,
	NAVIGATION_SETTLE_POLICY,
	normalizeDomQuietWire,
	runSettle,
	settleBudgetForStep,
	settleDeadlineTransition
} from '../../src/core/settle.ts';
import { createStateCell } from '../../src/core/signal.ts';
import { fixtureDocument } from '../fixtures/core.ts';

type ReadySlot = Extract<SettleSlot, { _tag: 'Ready' }>;

function document(generation: number, framePublication = 1) {
	return fixtureDocument(generation, { framePublication });
}

function feed<T>(initial: T) {
	const cell = createStateCell(initial);
	return {
		...cell,
		replaceSilently(next: T) {
			cell.stageSet(next)();
		}
	};
}

function ready(
	doc = document(1),
	initial: Activity = EMPTY_ACTIVITY,
	cancellation: 'Supported' | 'Unsupported' = 'Supported'
) {
	const activity = feed(initial);
	const publication = vi.fn(function publish(): Result<void, DriverError> {
		return Result.ok();
	});
	const send = vi.fn(async function cancel(_token: number): Promise<Result<void, DriverError>> {
		return Result.ok();
	});
	const retire = vi.fn(async function retireLease(): Promise<Result<void, DriverError>> {
		return Result.ok();
	});
	const operations: ReturnType<typeof operation>[] = [];

	function operation(call: DomQuietCall, token: number) {
		return {
			call,
			token,
			result: Promise.withResolvers<Result<DomQuietReply, DriverError>>(),
			physical: Promise.withResolvers<void>()
		};
	}

	const cancelWait =
		cancellation === 'Supported' ? ({ _tag: 'Supported', send } as const) : ({ _tag: 'Unsupported' } as const);
	const slot: ReadySlot = {
		_tag: 'Ready',
		activeId: doc.generation,
		document: doc,
		activityNow: () => activity.get(),
		subscribeActivity: (listener) => activity.subscribe(listener),
		publish: publication,
		startQuiet(call, cancel) {
			expect(cancel).toEqual({ _tag: 'None' });
			const op = operation(call, call._tag === 'Wait' ? call.token : -(operations.length + 1));
			operations.push(op);
			return {
				token: op.token,
				result: op.result.promise,
				physicallySettled: op.physical.promise,
				cancelWait,
				retireLease: retire
			};
		}
	};
	return { slot, activity, publication, send, retire, operations };
}

function action(doc: DocumentIdentity, baseline = EMPTY_ACTIVITY): SettlePolicy {
	return { _tag: 'Action', generation: doc.generation, framePublication: doc.framePublication, baseline };
}

function harness(initial: SettleSlot, mode: SettleMode = { _tag: 'Quiet' }) {
	const slots = feed(initial);
	const ended = new Set<() => void>();
	const controller = new AbortController();
	const journal = vi.fn(function append(_record: SettleJournalRecord) {});
	let token = 6;
	const params: SettleParams = {
		mode,
		limitMs: 3_000,
		policy: initial._tag === 'Ready' ? action(initial.document) : NAVIGATION_SETTLE_POLICY,
		quietProfile: 'Action',
		getSlot: () => slots.get(),
		subscribeSlot: (listener) => slots.subscribe(listener),
		subscribeEnded(listener) {
			ended.add(listener);
			return () => ended.delete(listener);
		},
		nextToken: () => ++token,
		onJournal: journal,
		cancelSignal: { _tag: 'Signal', signal: controller.signal }
	};
	return { params, slots, ended, controller, journal };
}

function answer(target: ReturnType<typeof ready>, index: number, revision: number) {
	const operation = target.operations[index]!;
	operation.physical.resolve();
	operation.result.resolve(Result.ok({ _tag: 'Quiet', revision }));
}

function expectReleased(h: ReturnType<typeof harness>, target: ReturnType<typeof ready>) {
	expect([h.ended.size, h.slots.listenerCount(), target.activity.listenerCount(), vi.getTimerCount()]).toEqual([
		0, 0, 0, 0
	]);
}

async function flush() {
	await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test('settle that starts during a pending navigation holds until the cap', async () => {
	const initial = ready(document(1), { ...EMPTY_ACTIVITY, navigation: 'Provisional', count: 1 });
	const next = runSettle(harness(initial.slot).params);
	await vi.advanceTimersByTimeAsync(36_000);
	expect(await next).toMatchObject({ _tag: 'Elapsed', journal: { ms: 36_000, limit: 36_000 } });
});

test('settle ends a cancelled navigation on the action budget, or one navigation quiet window after it', async () => {
	for (const [cancelAt, ms] of [
		[1_000, 3_000],
		[5_000, 5_330]
	] as const) {
		const a = ready(document(1), { ...EMPTY_ACTIVITY, count: 1 });
		const h = harness(a.slot);
		const outcome = runSettle(h.params);
		await vi.advanceTimersByTimeAsync(500);
		a.activity.set({ ...a.activity.get(), navigation: 'Provisional', revision: 1 });
		await vi.advanceTimersByTimeAsync(cancelAt - 500);
		a.activity.set({ ...a.activity.get(), navigation: 'Committed', revision: 2 });
		await vi.advanceTimersByTimeAsync(ms - cancelAt);
		expect(await outcome).toMatchObject({ _tag: 'Elapsed', journal: { ms, limit: ms } });
	}
});

test('settle waits for the document that replaces a landed navigation and for its client redirect', async () => {
	await vi.advanceTimersByTimeAsync(1_000);
	const a = ready(document(1), { ...EMPTY_ACTIVITY, count: 1 });
	const h = harness(a.slot);
	const outcome = runSettle(h.params);
	await vi.advanceTimersByTimeAsync(500);
	a.activity.set({ ...a.activity.get(), navigation: 'Provisional', revision: 1 });
	await vi.advanceTimersByTimeAsync(4_500);
	a.activity.set({ ...a.activity.get(), navigation: 'Committed', revision: 2 });
	h.slots.set({ _tag: 'NotReady' });
	await vi.advanceTimersByTimeAsync(2_000);
	const b = ready(document(2), { ...EMPTY_ACTIVITY, count: 1 });
	h.slots.set(b.slot);
	await vi.advanceTimersByTimeAsync(1_000);
	b.activity.set({ ...b.activity.get(), navigation: 'Provisional', revision: 1 });
	await vi.advanceTimersByTimeAsync(7_000);
	expect(h.journal).not.toHaveBeenCalled();
	b.activity.set({ ...b.activity.get(), navigation: 'Committed', revision: 2 });
	h.slots.set(ready(document(3), { ...EMPTY_ACTIVITY, count: 1 }).slot);
	await vi.advanceTimersByTimeAsync(5_999);
	expect(h.journal).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(await outcome).toMatchObject({ _tag: 'Elapsed', journal: { ms: 21_000, limit: 21_000, inflight: 1 } });
	expect(h.journal).toHaveBeenCalledOnce();
});

test('settle keeps the action budget when the page is lost without a navigation', async () => {
	const a = ready(document(1), { ...EMPTY_ACTIVITY, count: 1 });
	const h = harness(a.slot);
	const outcome = runSettle(h.params);
	await vi.advanceTimersByTimeAsync(1_000);
	h.slots.set({ _tag: 'NotReady' });
	await vi.advanceTimersByTimeAsync(2_000);
	expect(await outcome).toMatchObject({ _tag: 'Elapsed', journal: { ms: 3_000, limit: 3_000 } });
});

test('settle-blocking-gate-and-overlapping-timing', async () => {
	await vi.advanceTimersByTimeAsync(1_000);
	const a = ready(document(1), { ...EMPTY_ACTIVITY, count: 1, at: 1_000 });
	const h = harness(a.slot);
	const outcome = runSettle(h.params);
	await vi.advanceTimersByTimeAsync(50);
	expect(a.operations).toHaveLength(0);
	a.activity.set({ ...EMPTY_ACTIVITY, browserPending: 1, at: 1_050, revision: 1 });
	await vi.advanceTimersByTimeAsync(50);
	expect(a.operations).toHaveLength(0);
	a.activity.set({ ...EMPTY_ACTIVITY, at: 1_100, revision: 2 });
	expect(a.operations).toHaveLength(1);
	expect(a.operations[0]?.call).toEqual({
		_tag: 'Wait',
		ms: 150,
		earliest: 180,
		after: { _tag: 'Immediate' },
		limit: 2_900,
		token: 7
	});
	answer(a, 0, 0);
	expect(await outcome).toMatchObject({ _tag: 'Settled', journal: { ms: 100, blocker: 'none', inflight: 0 } });

	for (const [profile, ms, earliest] of [
		['Micro', 40, 40],
		['Action', 60, 80]
	] as const) {
		const slot = ready();
		const done = runSettle({ ...harness(slot.slot).params, quietProfile: profile });
		await flush();
		expect(slot.operations).toHaveLength(1);
		expect(slot.operations[0]?.call).toMatchObject({ ms, earliest });
		answer(slot, 0, 0);
		await done;
	}
	expect(vi.getTimerCount()).toBe(0);
});

test('settle-change-mode-and-freshness-recheck', async () => {
	const a = ready(document(1), { ...EMPTY_ACTIVITY, revision: 3 });
	const h = harness(a.slot, { _tag: 'Change' });
	a.publication.mockReturnValueOnce(Result.ok()).mockImplementationOnce(() => {
		a.activity.replaceSilently({ ...a.activity.get(), revision: 4 });
		return Result.ok();
	});
	const outcome = runSettle(h.params);
	await flush();
	const [probe] = a.operations;
	expect(probe?.call).toEqual({ _tag: 'ProbeRevision' });
	probe?.result.resolve(Result.ok({ _tag: 'Quiet', revision: 21 }));
	await flush();
	expect(a.operations).toHaveLength(1);
	probe?.physical.resolve();
	await flush();
	expect(a.operations[1]?.call).toMatchObject({ _tag: 'Wait', after: { _tag: 'AfterRevision', revision: 21 } });
	answer(a, 1, 22);

	await flush();
	expect(h.journal).not.toHaveBeenCalled();
	expect(a.send).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(3_000);
	expect(await outcome).toMatchObject({ _tag: 'Elapsed', journal: { blocker: 'revision or DOM' } });
});

test('settle anchors change mode to activity from a slot installed during priming', async () => {
	const a = ready();
	const b = ready(document(2), { ...EMPTY_ACTIVITY, revision: 12 });
	const h = harness(a.slot, { _tag: 'Change' });
	a.publication.mockImplementationOnce(() => {
		h.slots.set(b.slot);
		return Result.ok();
	});
	const outcome = runSettle(h.params);
	expect(a.operations).toHaveLength(0);
	expect(b.operations[0]?.call).toEqual({ _tag: 'ProbeRevision' });
	answer(b, 0, 12);
	await flush();
	expect(b.operations[1]?.call).toMatchObject({ _tag: 'Wait', after: { _tag: 'AfterRevision', revision: 12 } });
	answer(b, 1, 13);
	expect(await outcome).toMatchObject({ _tag: 'Settled' });
	expectReleased(h, b);
});

test('settle deadline transitions', () => {
	const a = document(1).generation;
	const b = document(2).generation;
	const doc = (generation: DocumentId, navigation: NavigationPhase) =>
		({ _tag: 'Ready', generation, navigation }) as const;
	const notReady = { _tag: 'NotReady' } as const;
	const cap = 40_000;
	const action = { _tag: 'Action', at: 4_000, cap, generation: a } as const;
	const navigatingA = { _tag: 'Navigating', at: cap, resumeAt: 4_000, generation: a } as const;
	const fixed = { _tag: 'Fixed', at: 5_000 } as const;
	expect(settleDeadlineTransition(action, doc(a, 'Committed'), 1_000)).toBe(action);
	expect(settleDeadlineTransition(action, notReady, 1_000)).toBe(action);
	expect(settleDeadlineTransition(action, doc(a, 'Provisional'), 1_000)).toEqual(navigatingA);
	expect(settleDeadlineTransition(navigatingA, doc(a, 'Provisional'), 2_000)).toBe(navigatingA);
	expect(settleDeadlineTransition(navigatingA, notReady, 2_000)).toBe(navigatingA);
	expect(settleDeadlineTransition(navigatingA, doc(a, 'Committed'), 2_000)).toEqual({ ...action, _tag: 'Landing' });
	const landing = settleDeadlineTransition(navigatingA, doc(a, 'Committed'), 9_000);
	expect(landing).toEqual({ _tag: 'Landing', at: 9_330, cap, generation: a });
	expect(settleDeadlineTransition(landing, doc(a, 'Committed'), 9_100)).toBe(landing);
	const held = { _tag: 'Navigating', at: cap, resumeAt: 9_330, generation: a } as const;
	expect(settleDeadlineTransition(landing, notReady, 9_100)).toEqual(held);
	expect(settleDeadlineTransition(landing, doc(a, 'Provisional'), 9_100)).toEqual(held);
	expect(settleDeadlineTransition(landing, doc(b, 'Committed'), 9_100)).toEqual({
		...action,
		at: 15_100,
		generation: b
	});
	for (const [now, at] of [
		[1_000, 7_000],
		[9_000, 15_000],
		[38_000, cap]
	] as const) {
		expect(settleDeadlineTransition(action, doc(b, 'Committed'), now)).toEqual({ ...action, at, generation: b });
		expect(settleDeadlineTransition(navigatingA, doc(b, 'Committed'), now)).toEqual({
			...action,
			at,
			generation: b
		});
		expect(settleDeadlineTransition(navigatingA, doc(b, 'Provisional'), now)).toEqual({
			...navigatingA,
			resumeAt: at,
			generation: b
		});
	}
	expect(settleDeadlineTransition({ ...action, at: 12_000 }, doc(b, 'Committed'), 1_000)).toEqual({
		...action,
		at: 12_000,
		generation: b
	});
	for (const next of [doc(b, 'Committed'), doc(b, 'Provisional'), notReady]) {
		expect(settleDeadlineTransition(fixed, next, 9_000)).toBe(fixed);
	}
});

test('settle quiet profile checks each baseline and current field independently', async () => {
	const doc = document(1);
	const patches = [
		{ count: 1 },
		{ browserPending: 1 },
		{ unattributed: 1 },
		{ navigation: 'Provisional' },
		{ uncertainty: 1 },
		{ revision: 1 }
	] as const satisfies readonly Partial<Activity>[];
	const scenarios: { policy: SettlePolicy; activity: Activity }[] = [];
	for (const patch of patches) {
		scenarios.push({ policy: action(doc, { ...EMPTY_ACTIVITY, ...patch }), activity: EMPTY_ACTIVITY });
	}
	for (const patch of patches) {
		scenarios.push({ policy: action(doc), activity: { ...EMPTY_ACTIVITY, ...patch } });
	}
	scenarios.push(
		{ policy: action(document(2)), activity: EMPTY_ACTIVITY },
		{ policy: action(document(1, 2)), activity: EMPTY_ACTIVITY },
		{ policy: NAVIGATION_SETTLE_POLICY, activity: EMPTY_ACTIVITY }
	);
	expect(isQuietUnchanged(action(doc), doc, { ...EMPTY_ACTIVITY, at: 12 })).toBe(true);
	for (const { policy, activity } of scenarios) {
		const a = ready(doc, activity);
		const h = harness(a.slot);
		expect(isQuietUnchanged(policy, doc, activity)).toBe(false);
		const outcome = runSettle({ ...h.params, policy });
		await flush();
		if (activity.count > 0 || activity.browserPending > 0) {
			expect(a.operations).toHaveLength(0);
			h.controller.abort();
		} else {
			expect(a.operations).toHaveLength(1);
			expect(a.operations[0]?.call).toMatchObject({ ms: 150, earliest: 180 });
			answer(a, 0, 1);
		}
		await outcome;
	}
});

test('settle fences a same-lease URL change during synchronous publication', async () => {
	const a = ready();
	const h = harness(a.slot);
	a.publication.mockReturnValueOnce(Result.ok()).mockImplementationOnce(() => {
		h.slots.replaceSilently({ ...a.slot, document: { ...a.slot.document, url: 'https://example.com/new' } });
		return Result.ok();
	});
	const outcome = runSettle(h.params);
	await flush();
	answer(a, 0, 1);

	await flush();
	expect(h.journal).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(3_000);
	expect(await outcome).toMatchObject({ _tag: 'Elapsed' });
});

test('settle honors displacement emitted synchronously during quiet publication', async () => {
	const a = ready();
	const h = harness(a.slot);
	a.publication.mockReturnValueOnce(Result.ok()).mockImplementationOnce(() => {
		for (const end of h.ended) {
			end();
		}
		return Result.ok();
	});
	const outcome = runSettle(h.params);
	answer(a, 0, 1);
	expect(await outcome).toMatchObject({ _tag: 'Ended', journal: { blocker: 'displaced' } });
	expectReleased(h, a);
});

function startTimedWait() {
	const target = ready();
	const run = harness(target.slot);
	return { target, run, outcome: runSettle(run.params) };
}

test('settle-abort-cancel-wait-and-wedged-retire', async () => {
	const { target: a, run: h, outcome } = startTimedWait();
	const detach = vi.spyOn(h.controller.signal, 'removeEventListener');
	await flush();
	h.controller.abort('stop');
	expect(a.send).toHaveBeenCalledExactlyOnceWith(7);
	a.operations[0]?.physical.resolve();
	expect(await outcome).toMatchObject({
		_tag: 'Aborted',
		error: { reason: 'stop', cleanup: { _tag: 'None' } },
		journal: { blocker: 'aborted' }
	});
	expect(a.retire).not.toHaveBeenCalled();
	expect(detach).toHaveBeenCalledOnce();
	expectReleased(h, a);

	const { target: b, run: i, outcome: waiting } = startTimedWait();
	await flush();
	const retired = Promise.withResolvers<Result<void, DriverError>>();
	b.retire.mockReturnValueOnce(retired.promise);
	i.controller.abort();
	await vi.advanceTimersByTimeAsync(3_999);
	expect(b.retire).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(b.retire).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(2_000);
	expect(await waiting).toMatchObject({
		_tag: 'Aborted',
		error: {
			cleanup: { _tag: 'Failed', error: { failures: [{ step: 'settle-quiet-join' }, { step: 'settle-retire' }] } }
		},
		journal: { ms: 6_000, limit: 3_000 }
	});
	expectReleased(i, b);
	retired.resolve(Result.err(stoppedError('late retirement failure')));
	await flush();
	expect(i.journal).toHaveBeenCalledOnce();
});

test('settle bounds a wedged token command against remaining time before and after expiry', async () => {
	for (const [abortAt, budget] of [
		[2_910, 90],
		[3_000, 250]
	] as const) {
		const { target: a, run: h, outcome } = startTimedWait();
		a.send.mockReturnValueOnce(Promise.withResolvers<Result<void, DriverError>>().promise);
		await vi.advanceTimersByTimeAsync(abortAt);
		if (abortAt < 3_000) {
			h.controller.abort();
		}
		expect(a.send).toHaveBeenCalledExactlyOnceWith(7);
		a.operations[0]?.physical.resolve();
		await vi.advanceTimersByTimeAsync(budget - 1);
		expect(h.journal).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect((await outcome).journal.ms).toBe(abortAt + budget);
		expect(a.retire).not.toHaveBeenCalled();
	}
});

test.each(['Supported', 'Unsupported'] as const)(
	'settle supersession joins only the captured old lease (%s)',
	async (capability) => {
		const a = ready(document(1), EMPTY_ACTIVITY, capability);
		const b = ready(document(2));
		const h = harness(a.slot);
		const outcome = runSettle({ ...h.params, nextToken: () => 7 });
		await flush();
		h.slots.set(b.slot);
		expect(a.activity.listenerCount()).toBe(0);
		expect(b.activity.listenerCount()).toBe(1);
		expect(a.send.mock.calls).toEqual(capability === 'Supported' ? [[7]] : []);
		answer(b, 0, 2);
		await vi.advanceTimersByTimeAsync(3_999);
		expect(a.retire).not.toHaveBeenCalled();
		expect(h.journal).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(a.retire).toHaveBeenCalledOnce();
		expect(await outcome).toMatchObject({ _tag: 'Settled', journal: { ms: 4_000 } });
		expect(b.retire).not.toHaveBeenCalled();
		expect(b.send).not.toHaveBeenCalled();
		a.operations[0]?.result.resolve(Result.ok({ _tag: 'Quiet', revision: 1 }));
		a.operations[0]?.physical.resolve();
		await flush();
		expect(a.publication).toHaveBeenCalledOnce();
		expect(h.journal).toHaveBeenCalledOnce();
	}
);

test('settle still extends and expires after a refused priming publication', async () => {
	for (const provisional of [false, true]) {
		const a = ready();
		const h = harness(a.slot);
		a.publication.mockReturnValueOnce(Result.err(stoppedError('priming refused')));
		const outcome = runSettle(h.params);
		await vi.advanceTimersByTimeAsync(2_500);
		if (provisional) {
			a.activity.set({ ...EMPTY_ACTIVITY, navigation: 'Provisional' });
			h.slots.set(ready(document(2)).slot);
			await vi.advanceTimersByTimeAsync(5_500);
		}
		const limit = provisional ? 8_500 : 3_000;
		await vi.advanceTimersByTimeAsync(499);
		expect(h.journal).not.toHaveBeenCalled();
		expect(a.operations).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(await outcome).toMatchObject({ _tag: 'Elapsed', journal: { limit, ms: limit } });
		expectReleased(h, a);
		expect(h.journal).toHaveBeenCalledOnce();
	}
});

test('settle disposes once on a synchronous end during slot subscription and skips a pre-aborted run', async () => {
	const a = ready();
	const h = harness(a.slot);
	const unsubscribe = vi.fn();
	const outcome = runSettle({
		...h.params,
		subscribeSlot(listener) {
			listener(a.slot);
			for (const end of h.ended) {
				end();
			}
			return unsubscribe;
		}
	});
	expect(await outcome).toMatchObject({ _tag: 'Ended', journal: { blocker: 'displaced' } });
	expect(unsubscribe).toHaveBeenCalledOnce();
	expect(a.publication).not.toHaveBeenCalled();
	expect([h.ended.size, a.activity.listenerCount(), vi.getTimerCount()]).toEqual([0, 0, 0]);
	h.controller.abort('pre-aborted');
	const subscribeEnded = vi.fn(h.params.subscribeEnded);
	expect(await runSettle({ ...h.params, subscribeEnded })).toMatchObject({
		_tag: 'Aborted',
		error: { reason: 'pre-aborted' }
	});
	expect(subscribeEnded).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

test('settle ignores failed and not-quiet probe replies', async () => {
	for (const reply of [Result.err(stoppedError('probe failed')), Result.ok({ _tag: 'NotQuiet' } as const)]) {
		const a = ready();
		const h = harness(a.slot, { _tag: 'Change' });
		const outcome = runSettle(h.params);
		await flush();
		a.operations[0]?.result.resolve(reply);
		a.operations[0]?.physical.resolve();
		await vi.advanceTimersByTimeAsync(3_000);
		expect(a.operations.map((operation) => operation.call)).toEqual([{ _tag: 'ProbeRevision' }]);
		expect(await outcome).toMatchObject({ _tag: 'Elapsed' });
		expect(a.retire).not.toHaveBeenCalled();
	}
});

test('settle boundary normalization and command budgets preserve zero revision and the reference harness limits', () => {
	expect(normalizeDomQuietWire(0)).toEqual({ _tag: 'Quiet', revision: 0 });
	expect(normalizeDomQuietWire(false)).toEqual({ _tag: 'NotQuiet' });
	expect(encodeDomQuietAfter({ _tag: 'AfterRevision', revision: 0 })).toBe(0);
	expect(encodeDomQuietAfter({ _tag: 'Immediate' })).toBe(false);
	expect(settleBudgetForStep({ _tag: 'None' })).toEqual({ _tag: 'Skip' });
	expect(settleBudgetForStep({ _tag: 'Navigation' })).toMatchObject({ limitMs: 6_000, profile: 'Action' });
	for (const profile of ['Action', 'Micro'] as const) {
		expect(settleBudgetForStep({ _tag: profile, policy: NAVIGATION_SETTLE_POLICY })).toMatchObject({
			limitMs: 3_000,
			profile
		});
	}
});

test('settle re-arms an early deadline and keeps a rejected priming publication from submitting waits', async () => {
	const a = ready();
	const h = harness(a.slot);
	a.publication.mockReturnValueOnce(Result.err(stoppedError('publication refused')));
	let now = 0;
	const outcome = runSettle({ ...h.params, clock: () => now });
	now = 2_999;
	await vi.advanceTimersByTimeAsync(3_000);
	expect(h.journal).not.toHaveBeenCalled();
	expect(a.operations).toHaveLength(0);
	expect(vi.getTimerCount()).toBe(1);
	now = 3_000;
	await vi.advanceTimersByTimeAsync(1);
	expect(await outcome).toMatchObject({ _tag: 'Elapsed', journal: { ms: 3_000, blocker: 'DOM' } });
	expect(vi.getTimerCount()).toBe(0);
});

test('settle joins acknowledged quiet independently of physical completion', async () => {
	const a = ready();
	const h = harness(a.slot);
	const outcome = runSettle(h.params);
	await flush();
	a.operations[0]?.result.resolve(Result.ok({ _tag: 'Quiet', revision: 1 }));
	await flush();
	expect(a.publication).toHaveBeenCalledTimes(2);
	expect(a.send).toHaveBeenCalledExactlyOnceWith(7);
	expect(h.journal).not.toHaveBeenCalled();
	a.operations[0]?.physical.resolve();
	expect(await outcome).toMatchObject({ _tag: 'Settled' });
	expect(a.retire).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

test('settle reports typed cleanup failures without printing registered private text', async () => {
	const vault = createPrivacyVault();
	const marker = 'private-settle-cleanup-marker';
	vault.registerPrivate(marker);
	const stderr = watchStderr();
	const a = ready();
	const h = harness(a.slot);
	a.send.mockResolvedValueOnce(Result.err(stoppedError(marker)));
	a.retire.mockRejectedValueOnce(new Error('retire rejected'));
	const outcome = runSettle(h.params);
	await flush();
	h.controller.abort();
	a.operations[0]?.physical.reject(new Error('physical reply rejected'));
	const result = await outcome;
	expect(result._tag).toBe('Aborted');
	if (result._tag === 'Aborted' && result.error.cleanup._tag === 'Failed') {
		const { failures } = result.error.cleanup.error;
		expect(failures).toHaveLength(3);
		const messages: Record<string, string> = {};
		for (const { step, error } of failures) {
			messages[step] = error.message;
		}
		expect(messages).toEqual({
			'settle-cancel-wait': marker,
			'settle-quiet-join': 'physical reply rejected',
			'settle-retire': 'retire rejected'
		});
	} else {
		throw new Error('Expected typed cleanup failures');
	}
	let log = '';
	for (const [chunk] of stderr.mock.calls) {
		log += String(chunk);
	}
	expect(log).toContain('settle-cancel-wait');
	expect(log).not.toContain(marker);
	expect(a.retire).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

test('an unanswered cancel is no failure when the quiet wait still ends', async () => {
	const stderr = watchStderr();
	const a = ready();
	const h = harness(a.slot);
	const reply = Promise.withResolvers<Result<void, DriverError>>();
	a.send.mockReturnValueOnce(reply.promise);
	const outcome = runSettle(h.params);
	await flush();
	h.controller.abort();
	await vi.advanceTimersByTimeAsync(SETTLE_CANCEL_WAIT_MS + 1);
	a.operations[0]?.physical.resolve();
	const result = await outcome;
	expect(result._tag).toBe('Aborted');
	expect(result._tag === 'Aborted' && result.error.cleanup._tag).toBe('None');
	expect(stderr.mock.calls.join('')).not.toContain('settle-cancel-wait');
	expect(a.retire).not.toHaveBeenCalled();
	reply.resolve(Result.ok());
	await flush();
	expect(vi.getTimerCount()).toBe(0);
});

test('settle abort cancels the adapter-assigned probe token', async () => {
	const a = ready();
	const h = harness(a.slot, { _tag: 'Change' });
	const outcome = runSettle(h.params);
	await flush();
	expect(a.operations[0]?.call).toEqual({ _tag: 'ProbeRevision' });
	h.controller.abort();
	expect(a.send).toHaveBeenCalledExactlyOnceWith(-1);
	a.operations[0]?.physical.resolve();
	expect(await outcome).toMatchObject({ _tag: 'Aborted' });
	expect(a.operations).toHaveLength(1);
	expect(a.retire).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

function watchStderr() {
	return vi.spyOn(console, 'error').mockImplementation(() => {});
}

function navigating(target: ReturnType<typeof ready>, revision: number) {
	target.activity.set({ ...EMPTY_ACTIVITY, navigation: 'Provisional', count: revision, revision });
}

test('settle keeps the wait of a document whose navigation is provisional', async () => {
	const stderr = watchStderr();
	const { target: a, run: h, outcome } = startTimedWait();
	const b = ready(document(2));
	await flush();
	for (const revision of [1, 2, 3]) {
		navigating(a, revision);
		await vi.advanceTimersByTimeAsync(1_200);
	}
	expect([a.operations.length, a.send.mock.calls.length, a.retire.mock.calls.length]).toEqual([1, 0, 0]);
	expect(stderr).not.toHaveBeenCalled();
	h.slots.set(b.slot);
	a.operations[0]?.result.resolve(Result.err(stoppedError('Cannot find context')));
	a.operations[0]?.physical.resolve();
	await flush();
	answer(b, 0, 1);
	expect(await outcome).toMatchObject({ _tag: 'Settled', journal: { ms: 3_600, blocker: 'none' } });
	expect([a.send.mock.calls.length, a.retire.mock.calls.length, b.operations.length]).toEqual([1, 0, 1]);
	expect(stderr).not.toHaveBeenCalled();
	expectReleased(h, b);
});

const SAME_DOCUMENT_CHANGES = ['framePublication', 'url'] as const;

function sameDocumentSlot(slot: ReadySlot, change: (typeof SAME_DOCUMENT_CHANGES)[number]): ReadySlot {
	return change === 'framePublication'
		? { ...slot, document: { ...slot.document, framePublication: slot.document.framePublication + 1 } }
		: { ...slot, document: { ...slot.document, url: 'https://example.test/moved' } };
}

async function heldThroughSameDocumentChange(change: (typeof SAME_DOCUMENT_CHANGES)[number]) {
	const wait = startTimedWait();
	const { target: a, run: h } = wait;
	await flush();
	navigating(a, 1);
	const timers = vi.getTimerCount();
	h.slots.set(sameDocumentSlot(a.slot, change));
	await flush();
	expect([a.operations.length, a.send.mock.calls.length, a.retire.mock.calls.length, vi.getTimerCount()]).toEqual([
		1,
		0,
		0,
		timers
	]);
	return wait;
}

test('a same-document slot change while provisional drops the held wait without cancelling it', async () => {
	const stderr = watchStderr();
	for (const change of SAME_DOCUMENT_CHANGES) {
		const { target: a, run: h, outcome } = await heldThroughSameDocumentChange(change);
		a.operations[0]?.physical.resolve();
		a.operations[0]?.result.resolve(Result.err(stoppedError('Cannot find context')));
		await flush();
		const b = ready(document(2));
		h.slots.set(b.slot);
		answer(b, 0, 1);
		expect(await outcome).toMatchObject({ _tag: 'Settled' });
		expect([a.send.mock.calls.length, a.retire.mock.calls.length, b.operations.length]).toEqual([0, 0, 1]);
		expectReleased(h, b);
	}
	expect(stderr).not.toHaveBeenCalled();
});

test('a same-document slot change while provisional resumes the wait after a failed navigation', async () => {
	const stderr = watchStderr();
	for (const change of SAME_DOCUMENT_CHANGES) {
		const { target: a, run: h, outcome } = await heldThroughSameDocumentChange(change);
		a.activity.set({ ...EMPTY_ACTIVITY, revision: 2 });
		await flush();
		expect([a.operations.length, a.send.mock.calls.length]).toEqual([2, 0]);
		answer(a, 0, 1);
		await flush();
		expect(h.journal).not.toHaveBeenCalled();
		answer(a, 1, 2);
		expect(await outcome).toMatchObject({ _tag: 'Settled' });
		expect([a.send.mock.calls.length, a.retire.mock.calls.length]).toEqual([0, 0]);
		expectReleased(h, a);
	}
	expect(stderr).not.toHaveBeenCalled();
});

test('settle resumes after a failed navigation', async () => {
	const stderr = watchStderr();
	const { target: b, run: i, outcome: resumed } = startTimedWait();
	await flush();
	navigating(b, 1);
	await vi.advanceTimersByTimeAsync(1_000);
	expect([b.operations.length, b.send.mock.calls.length]).toEqual([1, 0]);
	b.activity.set({ ...EMPTY_ACTIVITY, revision: 2 });
	expect([b.operations.length, b.send.mock.calls]).toEqual([2, [[7]]]);
	b.operations[0]?.physical.resolve();
	answer(b, 1, 2);
	expect(await resumed).toMatchObject({ _tag: 'Settled', journal: { ms: 1_000 } });
	expect(b.retire).not.toHaveBeenCalled();
	expect(stderr).not.toHaveBeenCalled();
	expectReleased(i, b);
});

test('settle does not join a provisional document at the deadline', async () => {
	const stderr = watchStderr();
	const { target: a, run: h, outcome } = startTimedWait();
	await flush();
	navigating(a, 1);
	await vi.advanceTimersByTimeAsync(35_999);
	expect(h.journal).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(h.journal).toHaveBeenCalledOnce();
	expect(await outcome).toMatchObject({ _tag: 'Elapsed', journal: { ms: 36_000, limit: 36_000 } });
	expect([a.operations.length, a.send.mock.calls.length, a.retire.mock.calls.length]).toEqual([1, 0, 0]);
	expect(stderr).not.toHaveBeenCalled();
	expectReleased(h, a);
});

test('settle does not join a provisional document on abort', async () => {
	const stderr = watchStderr();
	const { target: a, run: h, outcome } = startTimedWait();
	await flush();
	navigating(a, 1);
	h.controller.abort('stop');
	await flush();
	expect(h.journal).toHaveBeenCalledOnce();
	expect(await outcome).toMatchObject({
		_tag: 'Aborted',
		error: { cleanup: { _tag: 'None' } },
		journal: { ms: 0 }
	});
	expect([a.operations.length, a.send.mock.calls.length, a.retire.mock.calls.length]).toEqual([1, 0, 0]);
	expect(stderr).not.toHaveBeenCalled();
	expectReleased(h, a);
});

async function fencedThenNavigating() {
	const wait = startTimedWait();
	const { target: a } = wait;
	await flush();
	a.activity.set({ ...EMPTY_ACTIVITY, count: 1, revision: 1 });
	navigating(a, 2);
	expect([a.operations.length, a.send.mock.calls]).toEqual([1, [[7]]]);
	return wait;
}

test('a navigation starting after the cancel is never stopped and the settle ends on its commit', async () => {
	const stderr = watchStderr();
	const { target: a, run: h, outcome } = await fencedThenNavigating();
	await vi.advanceTimersByTimeAsync(3_500);
	expect([a.retire.mock.calls.length, h.journal.mock.calls.length]).toEqual([0, 0]);
	const b = ready(document(2));
	h.slots.set(b.slot);
	a.operations[0]?.physical.resolve();
	await flush();
	answer(b, 0, 1);
	expect(await outcome).toMatchObject({ _tag: 'Settled', journal: { ms: 3_500, limit: 9_500 } });
	expect(stderr).not.toHaveBeenCalled();
	expectReleased(h, b);
});

test('a navigation starting after the quiet stop keeps the lease', async () => {
	const stderr = watchStderr();
	const { target: a, run: h, outcome } = startTimedWait();
	await flush();
	a.activity.set({ ...EMPTY_ACTIVITY, count: 1, revision: 1 });
	await vi.advanceTimersByTimeAsync(2_500);
	navigating(a, 2);
	await vi.advanceTimersByTimeAsync(33_499);
	expect(h.journal).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(await outcome).toMatchObject({ _tag: 'Elapsed', journal: { ms: 36_000, limit: 36_000 } });
	expect(a.retire).not.toHaveBeenCalled();
	expect(stderr).not.toHaveBeenCalled();
	expectReleased(h, a);
});

test('settle does not join a retiring wait a navigation holds at its deadline or on abort', async () => {
	const stderr = watchStderr();
	for (const [end, result, ms] of [
		['deadline', 'Elapsed', 3_000],
		['abort', 'Aborted', 2_500]
	] as const) {
		const a = ready();
		const h = harness(a.slot);
		const outcome = runSettle({ ...h.params, policy: NAVIGATION_SETTLE_POLICY });
		await vi.advanceTimersByTimeAsync(2_500);
		a.activity.set({ ...EMPTY_ACTIVITY, count: 1, revision: 1 });
		navigating(a, 2);
		if (end === 'abort') {
			h.controller.abort('stop');
		}
		await vi.advanceTimersByTimeAsync(ms - 2_500);
		expect(h.journal).toHaveBeenCalledOnce();
		expect(await outcome).toMatchObject({ _tag: result, journal: { ms } });
		await vi.advanceTimersByTimeAsync(4_000);
		expect([a.send.mock.calls.length, a.retire.mock.calls.length]).toEqual([1, 0]);
		expectReleased(h, a);
	}
	expect(stderr).not.toHaveBeenCalled();
});
