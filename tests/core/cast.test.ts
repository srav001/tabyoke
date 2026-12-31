import { Result } from 'better-result';
import { afterEach, expect, test, vi } from 'vite-plus/test';

import { castRetryDelayMs, createCastController } from '../../src/core/cast.ts';
import type { CastAttempt, CastController, DriverCastBridge, ViewerSize } from '../../src/core/cast.ts';
import { createCleanupStack } from '../../src/core/cleanup.ts';
import type { DriverBindingState } from '../../src/core/driver.ts';
import { abortedError, CleanupFailedError, stoppedError } from '../../src/core/errors.ts';
import type { DriverError } from '../../src/core/errors.ts';
import { createJournalPublisher, createPrivacyVault } from '../../src/core/privacy.ts';
import type { PageSlotView } from '../../src/core/session-machine.ts';
import { createStateCell } from '../../src/core/signal.ts';
import {
	browserDriver,
	createFixtureProjector,
	fixtureDocument,
	readySlot,
	observeReactions,
	REACTIONS_OBSERVABLE
} from '../fixtures/core.ts';

const UNCAPPED = { _tag: 'Uncapped' } as const;

function capped(width: number, height: number): ViewerSize {
	return { _tag: 'Capped', width, height };
}

function slotAt(id: number, framePublication = 1): Extract<PageSlotView, { _tag: 'Ready' }> {
	return readySlot({ ...fixtureDocument(id), framePublication, viewport: { width: 1600, height: 1000 } }, id);
}

function fixture() {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const slot = createStateCell<PageSlotView>(slotAt(1));
	const binding = createStateCell<DriverBindingState>({
		_tag: 'Live',
		childId: 1,
		driver: browserDriver,
		ownership: { _tag: 'HostDriver', kind: 'fixture' }
	});
	const starts: ReturnType<typeof opening>[] = [];
	function opening(params: Parameters<DriverCastBridge['startCast']>[0]) {
		const open = Promise.withResolvers<Result<CastAttempt, DriverError>>();
		const done = Promise.withResolvers<Result<void, DriverError>>();
		const stop = Promise.withResolvers<Result<void, DriverError>>();
		const flushes: Array<ReturnType<typeof Promise.withResolvers<Result<void, DriverError>>>> = [];
		const requestFlush = vi.fn(function requestFlush() {
			const ticket = Promise.withResolvers<Result<void, DriverError>>();
			flushes.push(ticket);
			return ticket.promise;
		});
		const stopAttempt = vi.fn(() => stop.promise);
		const attempt: CastAttempt = {
			id: params.attemptId,
			source: params.source,
			done: done.promise,
			requestFlush,
			stop: stopAttempt
		};

		function proveStop(result: Result<void, DriverError> = Result.ok()) {
			stop.resolve(result);
			done.resolve(result);
			for (const flusher of flushes) {
				flusher.resolve(result);
			}
		}
		function emit(framePublication = 1) {
			params.callbacks.onFrame(params.attemptId, {
				generation: params.source.generation,
				framePublication,
				bytes: new Uint8Array([params.attemptId]),
				timeMs: 1
			});
		}
		function finishFlush(index: number) {
			const ticket = flushes.at(index);
			if (ticket === undefined) {
				throw new Error(`Expected flush ${index} for cast ${params.attemptId}.`);
			}
			ticket.resolve(Result.ok());
		}
		return {
			params,
			open,
			attempt,
			requestFlush,
			stopAttempt,
			stopProof: stop.promise,
			proveStop,
			emit,
			finishFlush
		};
	}
	const bridge: DriverCastBridge = {
		startCast(params) {
			const record = opening(params);
			starts.push(record);
			return record.open.promise;
		}
	};
	const cleanupStack = createCleanupStack({ _tag: 'Callback', fn: vi.fn() });
	const privacy = createPrivacyVault();
	const journal = createJournalPublisher({
		accountingMode: 'Shared',
		privacy,
		onJournal: { _tag: 'None' }
	});
	const cast = createCastController({
		binding: { current: () => binding.get(), subscribe: (listener) => binding.subscribe(listener) },
		getSlot: () => slot.get(),
		subscribeSlot: (listener) => slot.subscribe(listener),
		castFor() {
			return { _tag: 'Available', operations: bridge };
		},
		journal,
		cleanupStack,
		textProjector: createFixtureProjector(privacy)
	});
	function attemptAt(index: number) {
		const record = starts.at(index);
		if (record === undefined) {
			throw new Error(`Expected attempt ${index}.`);
		}
		return record;
	}
	return { cast, slot, binding, journal, privacy, starts, close: () => cleanupStack.close(), attemptAt };
}

function stopTask(cast: CastController) {
	const status = cast.status();
	if (status._tag !== 'Stopping') {
		throw new Error('Expected cast to be stopping.');
	}
	return status.attempt;
}

afterEach(function resetClock() {
	vi.useRealTimers();
});

test('cast-failure-unavailable-and-exponential-retry', async function () {
	const { cast, attemptAt, starts, journal, close } = fixture();
	const lease = cast.acquireRecorder();
	expect(cast.status()._tag).toBe('Attaching');
	attemptAt(0).open.resolve(Result.err(stoppedError('Start failed.')));
	expect((await lease.ready()).unwrap()).toBe('Unavailable');
	expect(cast.status()._tag).toBe('Unavailable');
	expect(journal.recent().map((event) => event.type)).toEqual(['screencast_failed']);
	await vi.advanceTimersByTimeAsync(999);
	expect(starts).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(1);
	expect(cast.status()._tag).toBe('Attaching');
	attemptAt(1).open.resolve(Result.err(stoppedError('Retry failed.')));
	expect((await lease.ready()).unwrap()).toBe('Unavailable');
	await vi.advanceTimersByTimeAsync(1_999);
	expect(starts).toHaveLength(2);
	await vi.advanceTimersByTimeAsync(1);
	const second = attemptAt(2);
	second.open.resolve(Result.ok(second.attempt));
	expect((await lease.ready()).unwrap()).toBe('Live');
	expect(Array.from({ length: 7 }, (_, i) => castRetryDelayMs(i))).toEqual([
		1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000
	]);
	const closing = close();
	second.proveStop();
	expect((await closing).isOk()).toBe(true);
});

test('cast-demand-profile-and-source-key', async function () {
	const { cast, attemptAt, starts, close } = fixture();
	const recorder = cast.acquireRecorder();
	async function live(index: number, size: ViewerSize, mode: 'Streamed' | 'RecorderOnly') {
		const current = attemptAt(index);
		expect(current.params).toMatchObject({ source: { profile: size }, pacing: mode });
		current.open.resolve(Result.ok(current.attempt));
		expect((await recorder.ready()).unwrap()).toBe('Live');
		return current;
	}
	const recorderOnly = await live(0, capped(1280, 800), 'RecorderOnly');
	const first = cast.acquireViewer(capped(800, 600));
	recorderOnly.proveStop();
	await vi.advanceTimersByTimeAsync(0);
	const smaller = await live(1, capped(800, 600), 'Streamed');
	const second = cast.acquireViewer(capped(1440, 900));
	smaller.proveStop();
	await vi.advanceTimersByTimeAsync(0);
	const larger = await live(2, capped(1440, 900), 'Streamed');
	first.setSize(UNCAPPED);
	larger.proveStop();
	await vi.advanceTimersByTimeAsync(0);
	const unrestricted = await live(3, UNCAPPED, 'Streamed');
	const firstReleased = first.release();
	first.setSize(UNCAPPED);
	expect(cast.status().consumers.size).toBe(2);
	const secondReleased = second.release();
	unrestricted.proveStop();
	await vi.advanceTimersByTimeAsync(0);
	const restored = await live(4, capped(1280, 800), 'RecorderOnly');
	const recorderReleased = recorder.release();
	restored.proveStop();
	await vi.advanceTimersByTimeAsync(0);
	expect(cast.status()._tag).toBe('Waiting');
	expect(starts).toHaveLength(5);
	const keys = new Set<string>();
	for (const { params } of starts) {
		keys.add(params.source.key);
	}
	expect(keys.size).toBe(4);
	await Promise.all([firstReleased, secondReleased, recorderReleased]);
	expect((await close()).isOk()).toBe(true);
});

test.each(['opening', 'cancelled opening'] as const)(
	'cast-retains-typed-cleanup-failure-from-%s',
	async function (mode) {
		const { cast, slot, starts, attemptAt, close } = fixture();
		const lease = cast.acquireRecorder();
		const first = attemptAt(0);
		const ready = lease.ready();
		if (mode === 'cancelled opening') {
			slot.set(slotAt(2));
		}
		const before = cast.status();
		const cleanup = new CleanupFailedError({
			message: 'The cast could not be detached.',
			failures: [{ step: 'stop', kind: 'Error', error: stoppedError('Stop not confirmed.') }]
		});
		const failure = abortedError('Acquire', 'Opening aborted.', { _tag: 'Failed', error: cleanup });
		first.open.resolve(Result.err(failure));
		await vi.advanceTimersByTimeAsync(0);
		const task = stopTask(cast);
		if (before._tag === 'Stopping') {
			expect(task).toBe(before.attempt);
		}
		const results = await Promise.all([task.done, ready, lease.ready()]);
		const reported = results.map((result) => (result.isErr() ? result.error : result));
		expect(reported[0]).toMatchObject({ _tag: failure._tag, message: failure.message });
		expect(new Set(reported).size).toBe(1);
		slot.set(slotAt(3));
		await vi.advanceTimersByTimeAsync(30_000);
		expect(stopTask(cast)).toBe(task);
		expect(starts).toHaveLength(1);
		const closed = await close();
		expect(closed.isErr() && closed.error.failures.length).toBe(1);
		expect(closed.isErr() && closed.error.failures[0]?.step).toBe('screencast');
		expect(closed.isErr() && closed.error.failures[0]?.error).toBe(reported[0]);
	}
);

test.runIf(REACTIONS_OBSERVABLE)(
	'cast-cancels-100-readiness-waits-without-retaining-stop-reactions',
	async function () {
		const { cast, slot, attemptAt, close } = fixture();
		const lease = cast.acquireRecorder();
		const first = attemptAt(0);
		first.open.resolve(Result.ok(first.attempt));
		await lease.ready();
		slot.set(slotAt(2));
		const stop = stopTask(cast);
		using reactions = observeReactions(stop.done);
		try {
			const cancelled = Array.from({ length: 100 }, function waitAndCancel() {
				const cancel = new AbortController();
				const pending = lease.ready(cancel.signal);
				cancel.abort('cancelled readiness');
				return pending;
			});
			expect(await Promise.all(cancelled)).toMatchObject(
				Array.from({ length: 100 }, () => ({ error: { _tag: 'Aborted' } }))
			);
			expect(stopTask(cast)).toBe(stop);
			expect(reactions.count()).toBe(0);
		} finally {
			const closing = close();
			first.proveStop();
			expect((await closing).isOk()).toBe(true);
		}
	}
);

test.runIf(REACTIONS_OBSERVABLE)('cast-begin-stop-retains-exact-task', async function () {
	const { cast, slot, starts, attemptAt, close } = fixture();
	const lease = cast.acquireRecorder();
	const first = attemptAt(0);
	first.open.resolve(Result.ok(first.attempt));
	await lease.ready();
	using reactions = observeReactions(first.stopProof);
	slot.set(slotAt(2));
	const stop = stopTask(cast);
	const initialReactions = reactions.count();
	expect(initialReactions).toBeGreaterThan(0);
	const ready = lease.ready();
	slot.set(slotAt(3));
	slot.set(slotAt(4));
	expect(stopTask(cast)).toBe(stop);
	expect(reactions.count()).toBe(initialReactions);
	expect(first.stopAttempt).toHaveBeenCalledTimes(1);
	expect(starts).toHaveLength(1);
	first.proveStop();
	await vi.advanceTimersByTimeAsync(0);
	expect(starts).toHaveLength(2);
	const second = attemptAt(1);
	expect(second.params.source.generation).toBe(4);
	second.open.resolve(Result.ok(second.attempt));
	expect((await ready).unwrap()).toBe('Live');
	slot.set(slotAt(5));
	const failed = stoppedError('Stop could not be confirmed.');
	second.proveStop(Result.err(failed));
	const unavailable = await lease.ready();
	expect.assert(unavailable.isErr());
	expect(unavailable.error.message).toBe(failed.message);
	expect(starts).toHaveLength(2);
	const closed = await close();
	expect(
		closed.isErr() && closed.error.failures.length === 1 && closed.error.failures[0]?.error === unavailable.error
	).toBe(true);
	expect(second.stopAttempt).toHaveBeenCalledTimes(1);
});

test('cast-flusher-drained-on-close-and-stale-frame-ignored', async function () {
	const { cast, slot, attemptAt, close } = fixture();
	const lease = cast.acquireRecorder();
	const first = attemptAt(0);
	first.open.resolve(Result.ok(first.attempt));
	await lease.ready();
	const frames = vi.fn();
	const unsubscribe = lease.subscribeFrames(frames);
	first.emit();
	expect(lease.latest()._tag).toBe('Live');
	const flushes = Array.from({ length: 9 }, () => lease.flush());
	expect(first.requestFlush).toHaveBeenCalledTimes(1);
	const before = performance.now();
	slot.set(slotAt(2));
	expect((await Promise.all(flushes)).map((result) => result.unwrap()._tag)).toEqual(Array(9).fill('Idle'));
	expect(performance.now() - before).toBe(0);
	first.proveStop();
	await vi.advanceTimersByTimeAsync(0);
	const next = attemptAt(1);
	next.open.resolve(Result.ok(next.attempt));
	await lease.ready();
	const painted = lease.flush();
	expect(next.requestFlush).toHaveBeenCalledTimes(1);
	const stale = cast.status();
	const published = frames.mock.calls.length;
	first.emit();
	next.emit(0);
	expect(cast.status()).toBe(stale);
	expect(frames).toHaveBeenCalledTimes(published);
	next.finishFlush(0);
	expect((await painted).unwrap()._tag).toBe('Idle');
	expect(performance.now() - before).toBe(0);
	unsubscribe();
	const closing = close();
	next.proveStop();
	expect((await closing).isOk()).toBe(true);
});

test('cast-superseded-attempt-frame-on-same-generation-is-ignored', async function () {
	const { cast, attemptAt, close } = fixture();
	const viewer = cast.acquireViewer(capped(800, 600));
	const first = attemptAt(0);
	first.open.resolve(Result.ok(first.attempt));
	expect((await viewer.ready()).unwrap()).toBe('Live');
	const frames = vi.fn();
	const unsubscribe = viewer.subscribeFrames(frames);
	viewer.setSize(capped(1440, 900));
	first.proveStop();
	await vi.advanceTimersByTimeAsync(0);
	const second = attemptAt(1);
	expect(second.params.source.generation).toBe(first.params.source.generation);
	second.open.resolve(Result.ok(second.attempt));
	expect((await viewer.ready()).unwrap()).toBe('Live');
	const latest = viewer.latest();
	const published = frames.mock.calls.length;
	first.emit();
	expect(viewer.latest()).toBe(latest);
	expect(frames).toHaveBeenCalledTimes(published);
	second.emit();
	expect(frames).toHaveBeenCalledTimes(published + 1);
	expect(viewer.latest()).toMatchObject({ _tag: 'Live', frame: { cast: second.attempt.id } });
	unsubscribe();
	const closing = close();
	second.proveStop();
	expect((await closing).isOk()).toBe(true);
});

test('cast-cancelled-attach-joins-late-acquisition-and-release-wakes-readiness', async function () {
	const { cast, slot, starts, attemptAt, close, binding } = fixture();
	const lease = cast.acquireRecorder();
	const first = attemptAt(0);
	const waiting = lease.ready();
	const abort = new AbortController();
	const cancelled = lease.ready(abort.signal);
	abort.abort('cancelled readiness');
	expect(await cancelled).toMatchObject({ error: { _tag: 'Aborted' } });
	slot.set(slotAt(2));
	expect(first.params.signal.aborted).toBe(true);
	expect(starts).toHaveLength(1);
	const released = lease.release();
	expect((await waiting).unwrap()).toBe('Idle');
	const closing = close();
	first.open.resolve(Result.ok(first.attempt));
	await vi.advanceTimersByTimeAsync(0);
	expect(first.stopAttempt).toHaveBeenCalledTimes(1);
	expect(starts).toHaveLength(1);
	first.proveStop();
	await released;
	expect((await closing).isOk()).toBe(true);
	expect(slot.listenerCount() + binding.listenerCount()).toBe(0);
	const afterClose = cast.acquireViewer(UNCAPPED);
	afterClose.setSize(capped(1, 1));
	expect((await afterClose.ready()).unwrap()).toBe('Idle');
	expect(cast.status().consumers.size).toBe(0);
	expect(starts).toHaveLength(1);
});

async function liveRecorder() {
	const context = fixture();
	const lease = context.cast.acquireRecorder();
	const first = context.attemptAt(0);
	first.open.resolve(Result.ok(first.attempt));
	await lease.ready();
	return { ...context, lease, first };
}

function slowPaints(requestFlush: ReturnType<typeof fixture>['starts'][number]['requestFlush'], ms: number) {
	const paints = { issued: 0, outstanding: 0, peak: 0 };
	requestFlush.mockImplementation(function slowPaint() {
		paints.issued++;
		paints.peak = Math.max(paints.peak, ++paints.outstanding);
		return new Promise(function answer(resolve) {
			setTimeout(function answered() {
				paints.outstanding--;
				resolve(Result.ok());
			}, ms);
		});
	});
	return paints;
}

function tracked<A>(work: Promise<A>) {
	const settled = vi.fn();
	void work.then(settled);
	return settled;
}

test('cast-flush-10-timed-out-callers-hold-one-physical-paint', async function () {
	const { lease, first, close } = await liveRecorder();
	const paints = slowPaints(first.requestFlush, 2_000);
	const waited: number[] = [];
	for (let call = 0; call < 10; call++) {
		const started = performance.now();
		const flushed = lease.flush();
		const settled = tracked(flushed);
		await vi.advanceTimersByTimeAsync(249);
		expect(settled).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(settled).toHaveBeenCalledTimes(1);
		expect((await flushed).unwrap()._tag).toBe('Idle');
		waited.push(performance.now() - started);
		expect(paints.outstanding).toBe(1);
	}
	expect(waited).toEqual(Array(10).fill(250));
	await vi.advanceTimersByTimeAsync(10_000);
	expect(paints).toEqual({ issued: 3, outstanding: 0, peak: 1 });
	void lease.flush();
	expect(paints).toEqual({ issued: 4, outstanding: 1, peak: 1 });
	await vi.advanceTimersByTimeAsync(2_000);
	const closing = close();
	first.proveStop();
	expect((await closing).isOk()).toBe(true);
});

test('cast-flush-concurrent-callers-share-one-follow-up-paint-issued-after-the-outstanding-one', async function () {
	const { lease, first, close } = await liveRecorder();
	const abort = new AbortController();
	const leader = tracked(lease.flush());
	const cancelled = lease.flush({ _tag: 'Signal', signal: abort.signal });
	const followers = Array.from({ length: 8 }, () => tracked(lease.flush()));
	abort.abort('cancelled flush');
	expect(await cancelled).toMatchObject({ error: { _tag: 'Aborted' } });
	expect(first.requestFlush).toHaveBeenCalledTimes(1);
	first.finishFlush(0);
	await vi.advanceTimersByTimeAsync(0);
	expect(leader).toHaveBeenCalledTimes(1);
	expect(followers.filter((settled) => settled.mock.calls.length > 0)).toHaveLength(0);
	expect(first.requestFlush).toHaveBeenCalledTimes(2);
	first.finishFlush(1);
	await vi.advanceTimersByTimeAsync(0);
	expect(followers.filter((settled) => settled.mock.calls.length === 1)).toHaveLength(8);
	expect(first.requestFlush).toHaveBeenCalledTimes(2);
	const closing = close();
	first.proveStop();
	expect((await closing).isOk()).toBe(true);
});

test('cast-flush-retirement-releases-the-outstanding-paint', async function () {
	const { lease, first, slot, attemptAt, close } = await liveRecorder();
	const stuck = Promise.withResolvers<Result<void, DriverError>>();
	first.requestFlush.mockImplementation(() => stuck.promise);
	const flushes = Array.from({ length: 10 }, () => lease.flush());
	const before = performance.now();
	slot.set(slotAt(2));
	expect((await Promise.all(flushes)).map((result) => result.unwrap()._tag)).toEqual(Array(10).fill('Idle'));
	expect(performance.now() - before).toBe(0);
	first.proveStop();
	await vi.advanceTimersByTimeAsync(0);
	const next = attemptAt(1);
	next.open.resolve(Result.ok(next.attempt));
	await lease.ready();
	const current = lease.flush();
	expect(next.requestFlush).toHaveBeenCalledTimes(1);
	stuck.resolve(Result.ok());
	await vi.advanceTimersByTimeAsync(0);
	const behind = lease.flush();
	expect([first.requestFlush.mock.calls.length, next.requestFlush.mock.calls.length]).toEqual([1, 1]);
	next.finishFlush(0);
	await vi.advanceTimersByTimeAsync(0);
	expect(next.requestFlush).toHaveBeenCalledTimes(2);
	next.finishFlush(1);
	expect((await Promise.all([current, behind])).every((result) => result.isOk())).toBe(true);
	const closing = close();
	next.proveStop();
	expect((await closing).isOk()).toBe(true);
});

test('cast-leaving-unavailable-drops-its-backoff-timer', async function () {
	const { cast, attemptAt, starts, close } = fixture();
	const lease = cast.acquireRecorder();
	attemptAt(0).open.resolve(Result.err(stoppedError('Start failed.')));
	await lease.ready();
	expect(vi.getTimerCount()).toBe(1);
	await lease.release();
	expect([cast.status()._tag, vi.getTimerCount()]).toEqual(['Waiting', 0]);
	await vi.advanceTimersByTimeAsync(30_000);
	expect(starts).toHaveLength(1);
	expect((await close()).isOk()).toBe(true);
});

test('cast-release-joins-the-stop-only-when-the-last-consumer-leaves', async function () {
	for (const state of ['Live', 'Attaching'] as const) {
		const { cast, attemptAt, close } = fixture();
		const first = cast.acquireRecorder();
		const last = cast.acquireRecorder();
		const attempt = attemptAt(0);
		if (state === 'Live') {
			attempt.open.resolve(Result.ok(attempt.attempt));
			await first.ready();
		}
		expect((await first.release()).isOk()).toBe(true);
		expect(attempt.stopAttempt).toHaveBeenCalledTimes(0);
		const settled = vi.fn();
		const releases = [last.release(), last.release()];
		void Promise.all(releases).then(settled);
		if (state === 'Attaching') {
			attempt.open.resolve(Result.ok(attempt.attempt));
		}
		await vi.advanceTimersByTimeAsync(0);
		expect(attempt.stopAttempt).toHaveBeenCalledTimes(1);
		expect(settled).not.toHaveBeenCalled();
		const failed = stoppedError('Stop could not be confirmed.');
		attempt.proveStop(state === 'Live' ? Result.ok() : Result.err(failed));
		for (const result of await Promise.all(releases)) {
			expect(state === 'Live' ? result.isOk() : result.isErr() && result.error.message === failed.message).toBe(
				true
			);
		}
		expect((await close()).isOk()).toBe(state === 'Live');
	}
});

test('cast-errors-are-projected-before-ready-flush-and-release-report-them', async function () {
	const { cast, attemptAt, privacy, journal, close } = fixture();
	privacy.registerPrivate('private-token-9');
	const leaked = () => stoppedError('Stop failed for private-token-9.');
	const lease = cast.acquireRecorder();
	const attempt = attemptAt(0);
	attempt.open.resolve(Result.ok(attempt.attempt));
	await lease.ready();
	attempt.requestFlush.mockResolvedValueOnce(Result.err(leaked()));
	const flushed = await lease.flush();
	const released = lease.release();
	const late = cast.acquireRecorder();
	const ready = late.ready();
	await vi.advanceTimersByTimeAsync(0);
	attempt.proveStop(Result.err(leaked()));
	const messages = [flushed, await released, await ready].map((result) =>
		result.isErr() ? result.error.message : 'Ok'
	);
	const closed = await close();
	const redacted = 'Stop failed for [private].';
	expect(messages).toEqual([redacted, redacted, redacted]);
	expect(closed.isErr() && closed.error.failures[0]?.error.message).toBe(redacted);
	const records = journal.recent().filter(({ type }) => type === 'screencast_failed');
	expect(JSON.stringify(records)).not.toContain('private-token-9');
});

test('cast-ready-and-release-redact-a-secret-registered-after-the-failure', async function () {
	const { cast, attemptAt, privacy, close } = fixture();
	const lease = cast.acquireRecorder();
	const attempt = attemptAt(0);
	attempt.open.resolve(Result.ok(attempt.attempt));
	await lease.ready();
	const released = lease.release();
	await vi.advanceTimersByTimeAsync(0);
	attempt.proveStop(Result.err(stoppedError('Stop failed for private-token-9.')));
	await released;
	privacy.registerPrivate('private-token-9');
	const again = await lease.release();
	const ready = await cast.acquireRecorder().ready();
	const messages = [again, ready].map((result) => (result.isErr() ? result.error.message : 'Ok'));
	expect(messages).toEqual(['Stop failed for [private].', 'Stop failed for [private].']);
	expect((await close()).isOk()).toBe(false);
});

test('cast-attaching-frames-publish-at-live', async function () {
	const { cast, attemptAt, close } = fixture();
	const lease = cast.acquireRecorder();
	const published: number[] = [];
	lease.subscribeFrames((selection) => {
		if (selection._tag === 'Live') {
			published.push(selection.frame.framePublication);
		}
	});
	const first = attemptAt(0);
	first.emit();
	first.emit();
	expect(published).toEqual([]);
	first.open.resolve(Result.ok(first.attempt));
	await lease.ready();
	expect(published).toEqual([1]);
	first.proveStop();
	await lease.release();
	expect((await close()).isOk()).toBe(true);
});

test('cast-failed-start-publishes-nothing', async function () {
	const { cast, attemptAt, close } = fixture();
	const lease = cast.acquireRecorder();
	let published = 0;
	lease.subscribeFrames((selection) => {
		published += selection._tag === 'Live' ? 1 : 0;
	});
	const first = attemptAt(0);
	first.emit();
	first.open.resolve(Result.err(stoppedError('Start failed.')));
	await lease.ready();
	expect(published).toBe(0);
	await lease.release();
	expect((await close()).isOk()).toBe(true);
});

test('cast-attaching-stale-frame-does-not-replace-a-valid-early-frame', async function () {
	const { cast, attemptAt, close } = fixture();
	const lease = cast.acquireRecorder();
	const published: number[] = [];
	lease.subscribeFrames((selection) => {
		if (selection._tag === 'Live') {
			published.push(selection.frame.framePublication);
		}
	});
	const first = attemptAt(0);
	first.emit(1);
	first.emit(0);
	first.open.resolve(Result.ok(first.attempt));
	await lease.ready();
	expect(lease.latest()).toMatchObject({ _tag: 'Live', frame: { framePublication: 1 } });
	expect(published).toEqual([1]);
	first.proveStop();
	await lease.release();
	expect((await close()).isOk()).toBe(true);
});
