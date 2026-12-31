import { write } from 'node:fs';

import { Result } from 'better-result';

import { PKG_NAME } from './constants.ts';
import type { AbortPhase, AbortedError, DriverError } from './errors.ts';
import { abortedFrom, formatUnknownError, stoppedError, stoppedFrom } from './errors.ts';
import { isThenable } from './guards.ts';

export type StateListener<S> = (state: S) => void;

export type WaitCancel = { readonly _tag: 'None' } | { readonly _tag: 'Signal'; readonly signal: AbortSignal };

type SubHandle =
	| { readonly _tag: 'Installing' }
	| { readonly _tag: 'Registered'; readonly unsub: () => void }
	| { readonly _tag: 'Disposed' };

export type Bounded<A> =
	| { readonly _tag: 'Settled'; readonly value: A }
	| { readonly _tag: 'Rejected'; readonly cause: unknown }
	| { readonly _tag: 'TimedOut' };

export type StateNotification =
	| { readonly _tag: 'Unchanged' }
	| { readonly _tag: 'Changed'; readonly notify: () => void };

export type StateCommit = () => StateNotification;

export interface StateCell<S> {
	get(): S;
	stageSet(next: S): StateCommit;
	set(next: S): boolean;
	update(fn: (prev: S) => S): S;
	subscribe(listener: StateListener<S>): () => void;
	waitUntil(
		predicate: (state: S) => boolean,
		cancel?: WaitCancel,
		phase?: AbortPhase
	): Promise<Result<S, AbortedError>>;
	listenerCount(): number;
}

export const NO_CANCEL: WaitCancel = { _tag: 'None' };
const UNCHANGED: StateNotification = { _tag: 'Unchanged' };

export function writeStderrFallback(label: string, cause: unknown): void {
	try {
		write(2, `[${PKG_NAME}] ${label}: ${formatUnknownError(cause)}\n`, () => {});
	} catch {}
}

export function invokeObserver<A>(label: string, fn: (value: A) => void, value: A): void {
	try {
		const result: unknown = fn(value);
		if (isThenable(result)) {
			void Promise.resolve(result).catch((error) => writeStderrFallback(`async ${label} rejection`, error));
		}
	} catch (error) {
		writeStderrFallback(`${label} threw`, error);
	}
}

export async function unlessCancelled<A>(
	cancel: WaitCancel,
	phase: AbortPhase,
	work: Promise<Result<A, DriverError>>
): Promise<Result<A, DriverError>> {
	if (cancel._tag === 'None') {
		return work;
	}
	const admitted = checkCancel(cancel, phase);
	if (admitted.isErr()) {
		return admitted;
	}
	const { signal } = cancel;
	const cancelled = Promise.withResolvers<Result<never, AbortedError>>();
	function abort() {
		cancelled.resolve(Result.err(abortedFrom(phase, signal.reason)));
	}
	signal.addEventListener('abort', abort, { once: true });
	try {
		return await Promise.race([work, cancelled.promise]);
	} finally {
		signal.removeEventListener('abort', abort);
	}
}

export function normalizeWaitCancel(signal: AbortSignal | undefined): WaitCancel {
	return signal === undefined ? NO_CANCEL : asSignal(signal);
}

export function asSignal(signal: AbortSignal): WaitCancel {
	return { _tag: 'Signal', signal };
}

export function signalOf(cancel: WaitCancel, owner: AbortSignal): AbortSignal {
	return cancel._tag === 'Signal' ? AbortSignal.any([cancel.signal, owner]) : owner;
}

export function checkCancel(cancel: WaitCancel, phase: AbortPhase): Result<void, AbortedError> {
	return cancel._tag === 'Signal' && cancel.signal.aborted
		? Result.err(abortedFrom(phase, cancel.signal.reason))
		: Result.ok();
}

export async function awaitBounded<A>(work: Promise<A>, ms: number): Promise<Bounded<A>> {
	const timeout = Promise.withResolvers<Bounded<A>>();
	const timer = setTimeout(() => timeout.resolve({ _tag: 'TimedOut' }), Math.max(0, ms));
	try {
		return await Promise.race([
			work.then<Bounded<A>, Bounded<A>>(
				(value) => ({ _tag: 'Settled', value }),
				(cause) => ({ _tag: 'Rejected', cause })
			),
			timeout.promise
		]);
	} finally {
		clearTimeout(timer);
	}
}

export async function boundedStep(
	step: string,
	ms: number,
	run: () => Promise<Result<void, DriverError>>,
	failed: (step: string, error: DriverError) => void
): Promise<void> {
	async function start() {
		return run();
	}
	function report(result: Result<void, DriverError>): void {
		if (result.isErr()) {
			failed(step, result.error);
		}
	}
	function reportRejected(cause: unknown): void {
		failed(step, stoppedFrom(cause));
	}
	const work = start();
	const bounded = await awaitBounded(work, ms);
	switch (bounded._tag) {
		case 'Settled':
			report(bounded.value);
			break;
		case 'Rejected':
			reportRejected(bounded.cause);
			break;
		case 'TimedOut':
			failed(step, stoppedError(`${step} timed out after ${ms} ms.`));
			void work.then(report, reportRejected);
			break;
	}
}

export function createSubscriptionOwner(install: (dispose: () => void) => () => void): void {
	let state: SubHandle = { _tag: 'Installing' };

	function transition(event: { _tag: 'Installed'; unsub: () => void } | { _tag: 'Dispose' }): void {
		const before = state;
		if (event._tag === 'Installed') {
			if (before._tag === 'Disposed') {
				invokeObserver('subscription.unsubscribe', event.unsub, undefined);
			} else {
				state = { _tag: 'Registered', unsub: event.unsub };
			}
		} else if (before._tag !== 'Disposed') {
			state = { _tag: 'Disposed' };
			if (before._tag === 'Registered') {
				invokeObserver('subscription.unsubscribe', before.unsub, undefined);
			}
		}
	}

	function dispose(): void {
		transition({ _tag: 'Dispose' });
	}

	try {
		transition({ _tag: 'Installed', unsub: install(dispose) });
	} catch (cause) {
		dispose();
		throw cause;
	}
}

interface SubscriberEntry<S> {
	readonly listener: StateListener<S>;
	lastDeliveredSeq: number;
}

interface QueuedNotification<S> {
	readonly seq: number;
	readonly value: S;
}

type DeliveryPhase = { readonly _tag: 'Idle' } | { readonly _tag: 'Delivering' };
type CommitState<S> =
	| { readonly _tag: 'Prepared' | 'Notified' }
	| { readonly _tag: 'Applied'; readonly item: QueuedNotification<S> };

function unchanged(): StateNotification {
	return UNCHANGED;
}

export function createStateCell<S>(initial: S): StateCell<S> {
	let current = initial;
	let seq = 0;
	let delivery: DeliveryPhase = { _tag: 'Idle' };
	const entries = new Set<SubscriberEntry<S>>();
	const queue: QueuedNotification<S>[] = [];

	function transition(event: 'Start' | 'Done'): void {
		delivery = event === 'Start' ? { _tag: 'Delivering' } : { _tag: 'Idle' };
	}

	function drain(): void {
		if (delivery._tag === 'Delivering') {
			return;
		}
		transition('Start');
		try {
			for (const item of queue) {
				for (const entry of entries) {
					if (item.seq > entry.lastDeliveredSeq) {
						entry.lastDeliveredSeq = item.seq;
						invokeObserver('StateCell.listener', entry.listener, item.value);
					}
				}
			}
		} finally {
			queue.length = 0;
			transition('Done');
		}
	}

	function stageSet(next: S): StateCommit {
		if (Object.is(current, next)) {
			return unchanged;
		}
		let state: CommitState<S> = { _tag: 'Prepared' };

		function transitionCommit(event: 'Apply' | 'Notify'): StateNotification {
			if (event === 'Apply' && state._tag === 'Prepared') {
				current = next;
				state = { _tag: 'Applied', item: { seq: ++seq, value: next } };
				return { _tag: 'Changed', notify };
			}
			if (event === 'Notify' && state._tag === 'Applied') {
				queue.push(state.item);
				state = { _tag: 'Notified' };
				drain();
			}
			return UNCHANGED;
		}

		function notify(): void {
			transitionCommit('Notify');
		}

		return function commit() {
			return transitionCommit('Apply');
		};
	}

	function set(next: S): boolean {
		const notification = stageSet(next)();
		if (notification._tag === 'Unchanged') {
			return false;
		}
		notification.notify();
		return true;
	}

	function subscribe(listener: StateListener<S>): () => void {
		const entry = { listener, lastDeliveredSeq: seq };
		entries.add(entry);
		invokeObserver('StateCell.subscribe', listener, current);
		return function unsubscribe() {
			entries.delete(entry);
		};
	}

	function waitUntil(predicate: (state: S) => boolean, cancel = NO_CANCEL, phase: AbortPhase = 'Read') {
		const admitted = checkCancel(cancel, phase);
		if (admitted.isErr()) {
			return Promise.resolve(admitted);
		}
		const deferred = Promise.withResolvers<Result<S, AbortedError>>();

		createSubscriptionOwner(function install(dispose) {
			function abort(): void {
				if (cancel._tag === 'Signal') {
					dispose();
					deferred.resolve(Result.err(abortedFrom(phase, cancel.signal.reason)));
				}
			}
			if (cancel._tag === 'Signal') {
				cancel.signal.addEventListener('abort', abort, { once: true });
			}
			const unsubscribe = subscribe(function listener(state) {
				try {
					if (!predicate(state)) {
						return;
					}
					deferred.resolve(Result.ok(state));
				} catch (cause) {
					deferred.reject(cause);
				}
				dispose();
			});
			return function detach() {
				unsubscribe();
				if (cancel._tag === 'Signal') {
					cancel.signal.removeEventListener('abort', abort);
				}
			};
		});
		return deferred.promise;
	}

	return {
		get() {
			return current;
		},
		stageSet,
		set,
		update(fn) {
			set(fn(current));
			return current;
		},
		subscribe,
		waitUntil,
		listenerCount() {
			return entries.size;
		}
	};
}
