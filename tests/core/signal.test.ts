import assert from 'node:assert/strict';

import { Result } from 'better-result';
import { afterEach, expect, test, vi } from 'vite-plus/test';

import type { BrowserError } from '../../src/core/errors.ts';
import { refusedError } from '../../src/core/errors.ts';
import {
	asSignal,
	awaitBounded,
	boundedStep,
	checkCancel,
	createStateCell,
	createSubscriptionOwner,
	normalizeWaitCancel,
	signalOf
} from '../../src/core/signal.ts';

function spiedSignal() {
	const controller = new AbortController();
	return { controller, removed: vi.spyOn(controller.signal, 'removeEventListener') };
}

test('signal adapters preserve owner identity and cancellation reasons', function () {
	const owner = new AbortController();
	const caller = new AbortController();
	expect(signalOf(normalizeWaitCancel(undefined), owner.signal)).toBe(owner.signal);
	expect(normalizeWaitCancel(caller.signal)).toEqual(asSignal(caller.signal));
	const linked = signalOf(asSignal(caller.signal), owner.signal);
	caller.abort('caller');
	expect(linked.reason).toBe('caller');
	expect(owner.signal.aborted).toBe(false);
	const other = new AbortController();
	const ownerLinked = signalOf(asSignal(other.signal), owner.signal);
	owner.abort('owner');
	expect(ownerLinked.reason).toBe('owner');
	expect(other.signal.aborted).toBe(false);
});

test('checkCancel returns a typed error only for an aborted signal', function () {
	const caller = new AbortController();
	const cancel = asSignal(caller.signal);
	expect(checkCancel(normalizeWaitCancel(undefined), 'Read').isOk()).toBe(true);
	expect(checkCancel(cancel, 'Read').isOk()).toBe(true);
	caller.abort(new Error('caller cancelled'));
	expect(checkCancel(cancel, 'Write')).toMatchObject({
		error: { _tag: 'Aborted', phase: 'Write', reason: 'caller cancelled' }
	});
});

test('signal-atomic-subscribe-and-reentrant-order', () => {
	const cell = createStateCell(0);
	const a: number[] = [];
	const b: number[] = [];
	const subscriptions: (() => void)[] = [];
	const first = cell.subscribe((value) => {
		a.push(value);
		if (value === 1) {
			cell.set(2);
			subscriptions.push(
				cell.subscribe((value) => {
					b.push(value);
				})
			);
		}
	});
	cell.set(1);
	expect(a).toEqual([0, 1, 2]);
	expect(b).toEqual([2]);
	expect(cell.listenerCount()).toBe(2);
	first();
	for (const dispose of subscriptions) {
		dispose();
	}
	expect(cell.listenerCount()).toBe(0);
});

test('signal-throwing-listener-isolated', () => {
	const cell = createStateCell(0);
	const values: number[] = [];
	const unsubscribe = cell.subscribe(() => {
		throw new Error('isolated listener');
	});
	const healthy = cell.subscribe((value) => {
		values.push(value);
	});
	expect(() => cell.set(1)).not.toThrow();
	expect(values).toEqual([0, 1]);
	unsubscribe();
	healthy();
});

test('signal-wait-until-abort-zero-leaks', async () => {
	const cell = createStateCell(0);
	const { controller: aborter, removed } = spiedSignal();
	const waiting = cell.waitUntil((x) => x === 5, normalizeWaitCancel(aborter.signal), 'Settle');
	aborter.abort(new Error('cancelled wait'));
	expect(await waiting).toMatchObject({ error: { _tag: 'Aborted', phase: 'Settle', reason: 'cancelled wait' } });
	expect(cell.listenerCount()).toBe(0);
	expect(removed).toHaveBeenCalledTimes(1);
	const { controller: success, removed: successRemoved } = spiedSignal();
	const wait = cell.waitUntil((x) => x === 5, normalizeWaitCancel(success.signal));
	cell.set(5);
	success.abort();
	expect((await wait).unwrap()).toBe(5);
	expect(cell.listenerCount()).toBe(0);
	expect(successRemoved).toHaveBeenCalledTimes(1);
});

afterEach(function restoreTimers() {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

test('signal-bounded-wait-observes-late-rejection-and-clears-each-timer', async () => {
	vi.useFakeTimers();
	const cleared = vi.spyOn(globalThis, 'clearTimeout');
	const failed = new Error('rejected');
	expect(await awaitBounded(Promise.resolve(5), 10)).toEqual({ _tag: 'Settled', value: 5 });
	expect(await awaitBounded(Promise.reject(failed), 10)).toEqual({ _tag: 'Rejected', cause: failed });
	const task = Promise.withResolvers<number>();
	const stopped = vi.fn();
	const late = task.promise.catch((cause) => {
		stopped(cause);
		throw cause;
	});
	const bounded = awaitBounded(late, 10);
	await vi.advanceTimersByTimeAsync(10);
	expect(await bounded).toEqual({ _tag: 'TimedOut' });
	expect(stopped).toHaveBeenCalledTimes(0);
	task.reject(failed);
	await vi.advanceTimersByTimeAsync(0);
	expect(stopped).toHaveBeenCalledExactlyOnceWith(failed);
	expect(cleared).toHaveBeenCalledTimes(3);
	expect(vi.getTimerCount()).toBe(0);
});

test('bounded step reports result errors and thrown failures exactly once', async function () {
	const report = vi.fn<(step: string, error: BrowserError) => void>();
	const error = refusedError('physical release failed');
	await boundedStep('release', 10, async () => Result.ok(), report);
	expect(report).not.toHaveBeenCalled();
	await boundedStep('release', 10, async () => Result.err(error), report);
	expect(report).toHaveBeenNthCalledWith(1, 'release', expect.any(Error));
	expect(report.mock.calls[0]?.[1]).toBe(error);
	await boundedStep(
		'release',
		10,
		function throwDuringStart() {
			throw new Error('start failed');
		},
		report
	);
	expect(report).toHaveBeenNthCalledWith(
		2,
		'release',
		expect.objectContaining({ _tag: 'Stopped', reason: 'start failed' })
	);
	expect(report).toHaveBeenCalledTimes(2);
});

test.each(['Err', 'Rejected', 'Ok'] as const)(
	'bounded step reports timeout and observes late %s',
	async function (outcome) {
		vi.useFakeTimers();
		const report = vi.fn<(step: string, error: BrowserError) => void>();
		const task = Promise.withResolvers<Result<void, ReturnType<typeof refusedError>>>();
		const run = vi.fn(() => task.promise);
		const bounded = boundedStep('release', 20, run, report);
		await vi.advanceTimersByTimeAsync(20);
		await bounded;
		expect(run).toHaveBeenCalledTimes(1);
		expect(report).toHaveBeenCalledTimes(1);
		expect(report).toHaveBeenNthCalledWith(
			1,
			'release',
			expect.objectContaining({
				_tag: 'Stopped',
				reason: 'release timed out after 20 ms.'
			})
		);
		const error = refusedError('late failure');
		switch (outcome) {
			case 'Err':
				task.resolve(Result.err(error));
				break;
			case 'Rejected':
				task.reject(new Error('late rejection'));
				break;
			case 'Ok':
				task.resolve(Result.ok());
				break;
		}
		await vi.advanceTimersByTimeAsync(0);
		expect(vi.getTimerCount()).toBe(0);
		expect(report).toHaveBeenCalledTimes(outcome === 'Ok' ? 1 : 2);
		if (outcome !== 'Ok') {
			const call = report.mock.calls[1];
			assert(call !== undefined);
			expect(call[0]).toBe('release');
			if (outcome === 'Err') {
				expect(call[1]).toBe(error);
			} else {
				expect(call[1]).toMatchObject({ _tag: 'Stopped', reason: 'late rejection' });
			}
		}
	}
);

test('signal-reentrant-synchronous-registration-and-removal', async () => {
	const cell = createStateCell(1);
	expect((await cell.waitUntil((x) => x === 1)).unwrap()).toBe(1);
	expect(cell.listenerCount()).toBe(0);

	const { controller, removed } = spiedSignal();
	const result = await cell.waitUntil(() => {
		controller.abort('during predicate');
		return true;
	}, normalizeWaitCancel(controller.signal));
	expect(result).toMatchObject({ error: { _tag: 'Aborted', reason: 'during predicate' } });
	expect(removed).toHaveBeenCalledTimes(1);
	expect(cell.listenerCount()).toBe(0);

	const removedValues: number[] = [];
	const newValues: number[] = [];
	let detach = () => {};
	const sub = cell.subscribe((x) => {
		if (x === 2) {
			detach();
			cell.set(3);
			detach = cell.subscribe((value) => {
				newValues.push(value);
			});
		}
	});
	detach = cell.subscribe((x) => {
		removedValues.push(x);
	});
	cell.set(2);
	expect(removedValues).toEqual([1]);
	expect(newValues).toEqual([3]);
	expect(cell.listenerCount()).toBe(2);
	sub();
	detach();
	expect(cell.listenerCount()).toBe(0);
});

test('signal-pre-aborted-and-predicate-defect-cleanup', async () => {
	const cell = createStateCell(0);
	const controller = new AbortController();
	const added = vi.spyOn(controller.signal, 'addEventListener');
	controller.abort('stopped');
	const predicate = vi.fn(() => true);
	expect(await cell.waitUntil(predicate, normalizeWaitCancel(controller.signal), 'Settle')).toMatchObject({
		error: { _tag: 'Aborted', phase: 'Settle', reason: 'stopped', cause: 'stopped' }
	});
	expect(predicate).toHaveBeenCalledTimes(0);
	expect(cell.listenerCount()).toBe(0);
	expect(added).not.toHaveBeenCalled();

	const { controller: next, removed: detached } = spiedSignal();
	const defect = new Error('predicate defect');
	await expect(
		cell.waitUntil(() => {
			throw defect;
		}, normalizeWaitCancel(next.signal))
	).rejects.toBe(defect);
	expect(cell.listenerCount()).toBe(0);
	expect(detached).toHaveBeenCalledTimes(1);
});

test('signal-shared-subscription-owner', () => {
	const cell = createStateCell(0);
	const cleanup = vi.fn();
	const install = vi.fn(function install(dispose: () => void) {
		const unsub = cell.subscribe(() => {
			dispose();
			dispose();
		});
		expect(cleanup).toHaveBeenCalledTimes(0);
		return () => {
			unsub();
			cleanup();
			dispose();
		};
	});
	createSubscriptionOwner(install);
	expect(install).toHaveBeenCalledTimes(1);
	expect(cleanup).toHaveBeenCalledTimes(1);
	expect(cell.listenerCount()).toBe(0);

	const disposers: (() => void)[] = [];
	const order: string[] = [];
	createSubscriptionOwner((dispose) => {
		disposers.push(dispose);
		return () => {
			order.push('registered');
			dispose();
		};
	});
	createSubscriptionOwner((outer) => {
		disposers.push(outer);
		createSubscriptionOwner((inner) => {
			disposers.push(inner);
			for (const dispose of disposers) {
				dispose();
			}
			expect(order).toEqual(['registered']);
			return () => {
				order.push('inner');
			};
		});
		expect(order).toEqual(['registered', 'inner']);
		return () => {
			order.push('outer');
		};
	});
	for (const dispose of disposers) {
		dispose();
	}
	expect(order).toEqual(['registered', 'inner', 'outer']);

	const boom = new Error('installation');
	const rolledBack = vi.fn();
	const previousDisposers = disposers.length;
	expect(() =>
		createSubscriptionOwner((dispose) => {
			disposers.push(dispose);
			const unsubscribe = cell.subscribe(() => {});
			try {
				throw boom;
			} finally {
				unsubscribe();
				rolledBack();
			}
		})
	).toThrow(boom);
	assert(disposers.length === previousDisposers + 1);
	expect(cell.listenerCount()).toBe(0);
	disposers[disposers.length - 1]!();
	expect(rolledBack).toHaveBeenCalledTimes(1);
	expect(cell.listenerCount()).toBe(0);
});

test('signal-staged-commit-is-atomic-and-single-use', () => {
	const a = createStateCell(0);
	const b = createStateCell(0);
	const seen: number[][] = [];
	const end = a.subscribe((value) => {
		seen.push([value, b.get()]);
	});
	a.stageSet(7);
	const commit = a.stageSet(1);
	expect(a.get()).toBe(0);
	const notice = commit();
	expect(a.get()).toBe(1);
	expect(seen).toEqual([[0, 0]]);
	const bNotice = b.stageSet(2)();
	expect(commit()._tag).toBe('Unchanged');
	assert(notice._tag === 'Changed' && bNotice._tag === 'Changed');
	notice.notify();
	notice.notify();
	bNotice.notify();
	expect(seen).toEqual([
		[0, 0],
		[1, 2]
	]);
	expect(a.set(1)).toBe(false);
	expect(a.update((x) => x + 1)).toBe(2);
	expect(a.get()).toBe(2);
	end();
});
