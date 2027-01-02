import { Result } from 'better-result';

import type { PointerOutcome } from '../shared/browser-semantics.ts';
import type { CleanupStack } from './cleanup.ts';
import type {
	DispatchPermit,
	DriverBinding,
	DriverBindingState,
	InputCleanup,
	PhysicalWriteFailure,
	PreparedWrite,
	WriteAuthorizationCheck,
	WriteTarget
} from './driver.ts';
import { driverFailure, pageChangedError, refusedError, stoppedFrom } from './errors.ts';
import type { DriverError, PageChangedError, UnitProgress } from './errors.ts';
import type { JsonValue } from './format.ts';
import { isFiniteNumber, isRecord } from './guards.ts';
import { createStateCell, invokeObserver } from './signal.ts';

export const UNSUPPORTED = { _tag: 'Unsupported' } as const;
export const NONE = { _tag: 'None' } as const;

export function io<A>(work: () => Promise<A>) {
	return Result.tryPromise({ try: work, catch: driverFailure });
}

export function feed<A>(label: string) {
	const listeners = new Set<(event: A) => void>();
	function subscribe(listener: (event: A) => void) {
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	}
	function publish(event: A) {
		for (const listener of Array.from(listeners)) {
			invokeObserver(label, listener, event);
		}
	}
	function hasListeners() {
		return listeners.size > 0;
	}
	return { subscribe, publish, hasListeners };
}

type FeedState<E> =
	| { readonly _tag: 'Buffering'; readonly events: E[] }
	| { readonly _tag: 'Forwarding' }
	| { readonly _tag: 'Closed' };

export function deferUnsubscribe(stack: CleanupStack, step: string, unsubscribe: () => void): void {
	stack.defer(step, function stop() {
		unsubscribe();
		return Result.ok();
	});
}

export function bufferFeed<T>(stack: CleanupStack, witness: () => Result<T, PageChangedError>) {
	type Deliver = (live: T) => void;
	let state: FeedState<Deliver> = { _tag: 'Buffering', events: [] };
	function deliver(event: Deliver): void {
		const current = witness();
		if (current.isOk()) {
			event(current.value);
		}
	}
	function transition(
		event: { readonly _tag: 'Receive'; readonly value: Deliver } | { readonly _tag: 'Start' | 'Close' }
	): void {
		const before = state;
		if (event._tag === 'Close') {
			state = { _tag: 'Closed' };
		} else if (event._tag === 'Receive') {
			if (before._tag === 'Buffering') {
				before.events.push(event.value);
			} else if (before._tag === 'Forwarding') {
				deliver(event.value);
			}
		} else if (before._tag === 'Buffering') {
			for (const next of before.events) {
				if (state !== before) {
					return;
				}
				deliver(next);
			}
			if (state === before) {
				state = { _tag: 'Forwarding' };
			}
		}
	}

	deferUnsubscribe(stack, 'close buffered feed', () => transition({ _tag: 'Close' }));
	function listen<A>(
		step: string,
		subscribe: (listener: (value: A) => void) => () => void,
		onEvent: (live: T, event: A) => void
	): void {
		deferUnsubscribe(
			stack,
			step,
			subscribe((value) => transition({ _tag: 'Receive', value: (live) => onEvent(live, value) }))
		);
	}
	return { listen, start: () => transition({ _tag: 'Start' }) };
}

export function bufferBinding(upstream: DriverBinding, stack: CleanupStack) {
	const view = createStateCell<DriverBindingState>({ _tag: 'Starting' });
	const feed = bufferFeed(stack, () => Result.ok());
	feed.listen<DriverBindingState>(
		'unsubscribe acquired browser binding',
		(listen) => upstream.subscribe(listen),
		(_, next) => view.set(next)
	);
	const binding: DriverBinding = { current: view.get.bind(view), subscribe: view.subscribe.bind(view) };
	return { binding, start: feed.start };
}

export function listen<A, K extends string>(
	stack: { defer(step: string, fn: () => Result<void, never>): void },
	target: { on(event: K, listener: (event: A) => void): object; off(event: K, listener: (event: A) => void): object },
	name: K,
	listener: (event: A) => void
) {
	target.on(name, listener);
	stack.defer(`remove ${name} listener`, () => {
		target.off(name, listener);
		return Result.ok();
	});
}

export function taskGroup(onFailure: (error: ReturnType<typeof stoppedFrom>) => void) {
	const pending = new Set<Promise<void>>();
	function track<A>(task: Promise<A>): Promise<A> {
		const joined = task
			.then(
				() => {},
				(cause) => onFailure(stoppedFrom(cause))
			)
			.finally(() => {
				pending.delete(joined);
			});
		pending.add(joined);
		return task;
	}
	async function drain() {
		while (pending.size > 0) {
			await Promise.all(pending);
		}
	}
	return { track, drain };
}

type Submission<A> = (permit: DispatchPermit) => Promise<Result<A, PhysicalWriteFailure>>;
const SINGLE = { _tag: 'Single' } as const;
const STANDARD = { _tag: 'Standard' } as const;
export const NO_CLEANUP = { _tag: 'NotRequired' } as const;

export function notApplied(cause: DriverError): PhysicalWriteFailure {
	return { cause, disposition: { _tag: 'NotApplied' }, cleanup: { _tag: 'None' } };
}

export function uncertain(cause: DriverError, units: UnitProgress = SINGLE): PhysicalWriteFailure {
	return { cause, disposition: { _tag: 'Uncertain', units }, cleanup: { _tag: 'None' } };
}

export function prepared<A>(
	target: WriteTarget,
	ready: () => Result<void, DriverError>,
	submit: Submission<A>,
	cleanup: InputCleanup = NO_CLEANUP,
	check: WriteAuthorizationCheck = STANDARD
): PreparedWrite<A> {
	const base = { target, check, submit: authorized };
	return cleanup._tag === 'Required' ? { ...base, _tag: 'Input', cleanup } : { ...base, _tag: 'NonInput', cleanup };

	function authorized(permit: DispatchPermit) {
		const status = ready();
		if (status.isErr()) {
			return Promise.resolve(Result.err(notApplied(status.error)));
		}
		return permit.target.lease === target.lease && permit.target.activeId === target.activeId
			? submit(permit)
			: Promise.resolve(Result.err(notApplied(pageChangedError())));
	}
}

export function applied<A>(work: () => Promise<A>): Submission<A> {
	return async () => (await io(work)).mapError((cause) => uncertain(cause));
}

type Position =
	| { readonly _tag: 'Resolved'; readonly tier: 'Direct' | 'RowBound'; readonly x: number; readonly y: number }
	| Extract<PointerOutcome, { _tag: 'BlockedBeforeInput' }>;

export function decodePosition(raw: JsonValue | undefined): Result<Position, DriverError> {
	if (isRecord(raw)) {
		const { _tag, tier, x, y, reason } = raw;
		if (
			_tag === 'Resolved' &&
			(tier === 'Direct' || tier === 'RowBound') &&
			isFiniteNumber(x) &&
			isFiniteNumber(y)
		) {
			return Result.ok({ _tag, tier, x, y });
		}
		if (
			_tag === 'BlockedBeforeInput' &&
			(reason === 'StaleOrChanged' || reason === 'Disabled' || reason === 'Obscured')
		) {
			return Result.ok({ _tag, reason });
		}
	}
	return Result.err(refusedError('Invalid checked click position.'));
}

export function decodeFileVerdict(raw: JsonValue | undefined, refused: string): Result<void, PhysicalWriteFailure> {
	if (raw === true) {
		return Result.ok();
	}
	if (raw === false) {
		return Result.err(notApplied(refusedError(refused)));
	}
	return Result.err(uncertain(refusedError('Invalid file dispatch verdict.')));
}

export function decodePermissionState(raw: JsonValue | undefined): Result<PermissionState, DriverError> {
	return raw === 'prompt' || raw === 'granted' || raw === 'denied'
		? Result.ok(raw)
		: Result.err(refusedError('Invalid clipboard permission state.'));
}
