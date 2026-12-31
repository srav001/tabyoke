import { Result } from 'better-result';

import type { CleanupStack } from './cleanup.ts';
import { DEFAULT_RECORDER_VIEWPORT } from './constants.ts';
import type { DriverBinding, Feature } from './driver.ts';
import { extractCleanupFailure, UnsupportedCapabilityError, stoppedError } from './errors.ts';
import type { AbortedError, DriverError } from './errors.ts';
import type { TextProjector } from './format.ts';
import { presence } from './guards.ts';
import type { JournalPublisher } from './privacy.ts';
import type { DocumentId, PageSlotView } from './session-machine.ts';
import type { WaitCancel } from './signal.ts';
import { checkCancel, normalizeWaitCancel, invokeObserver } from './signal.ts';

export type CastId = number & { readonly __brand: 'CastId' };

export type ViewerSize =
	| { readonly _tag: 'Uncapped' }
	| { readonly _tag: 'Capped'; readonly width: number; readonly height: number };

export interface RawCastFrame {
	readonly generation: DocumentId;
	readonly framePublication: number;
	readonly bytes: Uint8Array;
	readonly timeMs: number;
}

export interface CastFrame extends RawCastFrame {
	readonly cast: CastId;
}

export type CastSelection = { readonly _tag: 'Idle' } | { readonly _tag: 'Live'; readonly frame: CastFrame };

export interface CastSourceSelected {
	readonly _tag: 'Selected';
	readonly generation: DocumentId;
	readonly profile: ViewerSize;
	readonly key: string;
}

export type CastSource = { readonly _tag: 'Idle' } | CastSourceSelected;

export type CastDemand = { readonly _tag: 'Recorder' } | { readonly _tag: 'Viewer'; readonly size: ViewerSize };

export interface CastAttempt {
	readonly id: number;
	readonly source: CastSourceSelected;
	requestFlush(): Promise<Result<void, DriverError>>;
	stop(): Promise<Result<void, DriverError>>;
	readonly done: Promise<Result<void, DriverError>>;
}

export interface CastStopTask {
	readonly id: number;
	readonly done: Promise<Result<void, DriverError>>;
}

type CastPaintTicket = PromiseWithResolvers<Result<void, DriverError>>;

export type CastPaint =
	| { readonly _tag: 'Idle' }
	| { readonly _tag: 'Painting'; readonly current: CastPaintTicket }
	| { readonly _tag: 'FollowUp'; readonly current: CastPaintTicket; readonly next: CastPaintTicket };

export type CastControllerState = {
	readonly scope: 'Open' | 'Closed';
	readonly consumers: ReadonlyMap<symbol, CastDemand>;
} & (
	| { readonly _tag: 'Waiting' | 'Idle' }
	| {
			readonly _tag: 'Attaching';
			readonly attempt: CastOpening;
			readonly failures: number;
			readonly selection: CastSelection;
	  }
	| {
			readonly _tag: 'Live';
			readonly attempt: CastAttempt;
			readonly selection: CastSelection;
			readonly paint: CastPaint;
	  }
	| {
			readonly _tag: 'Unavailable';
			readonly source: CastSourceSelected;
			readonly failures: number;
			readonly retry:
				| { readonly _tag: 'Backoff'; readonly timer: ReturnType<typeof setTimeout> }
				| { readonly _tag: 'Due' };
	  }
	| {
			readonly _tag: 'Stopping';
			readonly attempt: CastStopTask;
			readonly desired: CastSource;
			readonly outcome: { readonly _tag: 'Pending' } | { readonly _tag: 'Failed'; readonly error: DriverError };
	  }
);

export interface CastOpening {
	readonly id: number;
	readonly source: CastSourceSelected;
	readonly cancel: AbortController;
	readonly done: Promise<Result<CastAttempt, DriverError>>;
}

export type CastReadiness = 'Idle' | 'Live' | 'Unavailable';

export interface DriverCastCallbacks {
	readonly onFrame: (attemptId: number, frame: RawCastFrame) => void;
}

export interface DriverCastBridge {
	startCast(params: {
		readonly attemptId: number;
		readonly source: CastSourceSelected;
		readonly pacing: 'Streamed' | 'RecorderOnly';
		readonly callbacks: DriverCastCallbacks;
		readonly signal: AbortSignal;
	}): Promise<Result<CastAttempt, DriverError>>;
}

export interface CastConsumerLease {
	latest(): CastSelection;
	subscribeFrames(listener: (selection: CastSelection) => void): () => void;
	ready(signal?: AbortSignal): Promise<Result<CastReadiness, DriverError>>;
	flush(cancel?: WaitCancel): Promise<Result<CastSelection, DriverError>>;
	release(): Promise<Result<void, DriverError>>;
}

export interface CastController {
	acquireRecorder(this: void): CastConsumerLease;
	acquireViewer(this: void, initialSize: ViewerSize): CastConsumerLease & { setSize(size: ViewerSize): void };
	status(): CastControllerState;
}

export type CastEvent =
	| { readonly _tag: 'Acquire'; readonly id: symbol; readonly demand: CastDemand }
	| { readonly _tag: 'Resize'; readonly id: symbol; readonly size: ViewerSize }
	| { readonly _tag: 'Release'; readonly id: symbol }
	| { readonly _tag: 'Close' }
	| { readonly _tag: 'Select'; readonly source: CastSource }
	| { readonly _tag: 'BeginStop'; readonly task: CastStopTask; readonly desired: CastSource }
	| { readonly _tag: 'Attach'; readonly opening: CastOpening }
	| { readonly _tag: 'Ready'; readonly attempt: CastAttempt }
	| { readonly _tag: 'Frame'; readonly attemptId: number; readonly frame: CastFrame }
	| {
			readonly _tag: 'AttemptClosed';
			readonly attemptId: number;
			readonly failures: number;
			readonly timer: ReturnType<typeof setTimeout>;
	  }
	| { readonly _tag: 'RetryDue' }
	| { readonly _tag: 'StopSettled'; readonly task: CastStopTask; readonly result: Result<void, DriverError> }
	| { readonly _tag: 'RequestPaint'; readonly attempt: CastAttempt; readonly ticket: CastPaintTicket }
	| { readonly _tag: 'PaintSettled'; readonly attempt: CastAttempt };

const IDLE = { _tag: 'Idle' } as const;
const RECORDER_DEFAULT_SIZE: ViewerSize = Object.freeze({ _tag: 'Capped', ...DEFAULT_RECORDER_VIEWPORT });
const CAST_RETRY_BASE_MS = 1_000;
const CAST_RETRY_MAX_MS = 30_000;
const CAST_FLUSH_TIMEOUT_MS = 250;

type AggregatedSize = { readonly _tag: 'Empty' } | ViewerSize;

type CastProfile = { readonly profile: ViewerSize; readonly pacing: 'Streamed' | 'RecorderOnly' };

function demandProfile(sizes: ReadonlyMap<symbol, CastDemand>): CastProfile {
	let aggregate: AggregatedSize = { _tag: 'Empty' };
	for (const demand of sizes.values()) {
		if (demand._tag === 'Recorder') {
			continue;
		}
		const { size } = demand;
		if (size._tag === 'Uncapped') {
			return { profile: size, pacing: 'Streamed' };
		}
		aggregate =
			aggregate._tag === 'Empty'
				? size
				: {
						_tag: 'Capped',
						width: Math.max(aggregate.width, size.width),
						height: Math.max(aggregate.height, size.height)
					};
	}
	return aggregate._tag === 'Empty'
		? { profile: RECORDER_DEFAULT_SIZE, pacing: 'RecorderOnly' }
		: { profile: aggregate, pacing: 'Streamed' };
}

export function selectCastSource(slot: PageSlotView, profile: ViewerSize): CastSource {
	if (slot._tag !== 'Ready' || slot.document.grant._tag !== 'Native') {
		return IDLE;
	}
	const { generation, viewport } = slot.document;
	const cap = profile._tag === 'Capped' ? `${profile.width}x${profile.height}` : 'uncapped';
	return { _tag: 'Selected', generation, profile, key: `${generation}:${viewport.width}x${viewport.height}:${cap}` };
}

export function sameCastSource(a: CastSource, b: CastSource): boolean {
	return a._tag === 'Idle' ? b._tag === 'Idle' : b._tag === 'Selected' && a.key === b.key;
}

export function castRetryDelayMs(failureCount: number): number {
	return Math.min(CAST_RETRY_MAX_MS, CAST_RETRY_BASE_MS * 2 ** failureCount);
}

export function castTransition(state: CastControllerState, event: CastEvent): CastControllerState {
	const { scope, consumers } = state;
	switch (event._tag) {
		case 'Acquire':
			return scope === 'Open' ? { ...state, consumers: new Map(consumers).set(event.id, event.demand) } : state;
		case 'Resize':
		case 'Release': {
			const owned = presence(consumers, event.id);
			if (owned._tag === 'Absent' || (event._tag === 'Resize' && owned.value._tag !== 'Viewer')) {
				return state;
			}
			const remaining = new Map(consumers);
			if (event._tag === 'Release') {
				remaining.delete(event.id);
			} else {
				remaining.set(event.id, { _tag: 'Viewer', size: event.size });
			}
			return { ...state, consumers: remaining };
		}
		case 'Close':
			return { ...state, scope: 'Closed', consumers: new Map() };
		case 'Select':
			switch (state._tag) {
				case 'Attaching':
				case 'Live':
					return state;
				case 'Stopping':
					return sameCastSource(state.desired, event.source) ? state : { ...state, desired: event.source };
				case 'Unavailable':
					if (sameCastSource(state.source, event.source)) {
						return state;
					}
			}
			return { _tag: event.source._tag === 'Idle' ? 'Waiting' : 'Idle', scope, consumers };
		case 'BeginStop':
			return (state._tag === 'Attaching' || state._tag === 'Live') && state.attempt.id === event.task.id
				? {
						_tag: 'Stopping',
						scope,
						consumers,
						attempt: event.task,
						desired: event.desired,
						outcome: { _tag: 'Pending' }
					}
				: state;
		case 'Attach':
			return scope === 'Open' &&
				(state._tag === 'Idle' ||
					(state._tag === 'Unavailable' && sameCastSource(state.source, event.opening.source)))
				? {
						_tag: 'Attaching',
						scope,
						consumers,
						attempt: event.opening,
						failures: state._tag === 'Unavailable' ? state.failures : 0,
						selection: IDLE
					}
				: state;
		case 'Ready':
			return state._tag === 'Attaching' &&
				state.attempt.id === event.attempt.id &&
				sameCastSource(state.attempt.source, event.attempt.source)
				? {
						_tag: 'Live',
						scope,
						consumers,
						attempt: event.attempt,
						selection: state.selection,
						paint: IDLE
					}
				: state;
		case 'Frame':
			return (state._tag === 'Attaching' || state._tag === 'Live') &&
				state.attempt.id === event.attemptId &&
				state.attempt.source.generation === event.frame.generation
				? { ...state, selection: { _tag: 'Live', frame: event.frame } }
				: state;
		case 'AttemptClosed':
			return (state._tag === 'Attaching' || state._tag === 'Live') && state.attempt.id === event.attemptId
				? {
						_tag: 'Unavailable',
						scope,
						consumers,
						source: state.attempt.source,
						failures: event.failures,
						retry: { _tag: 'Backoff', timer: event.timer }
					}
				: state;
		case 'RetryDue':
			return state._tag === 'Unavailable' ? { ...state, retry: { _tag: 'Due' } } : state;
		case 'StopSettled':
			if (state._tag !== 'Stopping' || state.attempt !== event.task || state.outcome._tag !== 'Pending') {
				return state;
			}
			return event.result.isErr()
				? { ...state, outcome: { _tag: 'Failed', error: event.result.error } }
				: { _tag: state.desired._tag === 'Idle' ? 'Waiting' : 'Idle', scope, consumers };
		case 'RequestPaint':
			if (state._tag !== 'Live' || state.attempt !== event.attempt || state.paint._tag === 'FollowUp') {
				return state;
			}
			return {
				...state,
				paint:
					state.paint._tag === 'Idle'
						? { _tag: 'Painting', current: event.ticket }
						: { _tag: 'FollowUp', current: state.paint.current, next: event.ticket }
			};
		case 'PaintSettled':
			if (state._tag !== 'Live' || state.attempt !== event.attempt) {
				return state;
			}
			return {
				...state,
				paint: state.paint._tag === 'FollowUp' ? { _tag: 'Painting', current: state.paint.next } : IDLE
			};
	}
}

type CastControllerDeps = {
	readonly getSlot: () => PageSlotView;
	readonly subscribeSlot: (listener: (slot: PageSlotView) => void) => () => void;
	readonly binding: DriverBinding;
	readonly castFor: (source: CastSourceSelected) => Feature<DriverCastBridge>;
	readonly journal: JournalPublisher;
	readonly cleanupStack: CleanupStack;
	readonly textProjector: TextProjector;
};

type CastOwner = Extract<CastControllerState, { _tag: 'Attaching' | 'Live' }>;
type CastListener = () => void;

export function createCastController(deps: CastControllerDeps): CastController {
	let state: CastControllerState = { _tag: 'Waiting', scope: 'Open', consumers: new Map() };
	let sequence = 0;
	const listeners = new Set<CastListener>();

	function transition(event: CastEvent): CastControllerState {
		const previous = state;
		state = castTransition(state, event);
		if (previous._tag === 'Unavailable' && previous.retry._tag === 'Backoff' && state._tag !== 'Unavailable') {
			clearTimeout(previous.retry.timer);
		}
		return previous;
	}

	function notify(): void {
		for (const listener of Array.from(listeners)) {
			invokeObserver('cast selection', listener, undefined);
		}
	}

	function matches(frame: RawCastFrame): boolean {
		const slot = deps.getSlot();
		return (
			slot._tag === 'Ready' &&
			slot.document.grant._tag === 'Native' &&
			slot.document.generation === frame.generation &&
			slot.document.framePublication === frame.framePublication
		);
	}

	function latest(): CastSelection {
		return state._tag === 'Live' && state.selection._tag === 'Live' && matches(state.selection.frame)
			? state.selection
			: IDLE;
	}

	function project<E extends DriverError>(error: E): E {
		return deps.textProjector.projectError(error);
	}

	function cancelledRead(cancel: WaitCancel): Result<void, AbortedError> {
		return checkCancel(cancel, 'Read').mapError(project);
	}

	function reportFailure(error: DriverError): void {
		deps.journal.append('screencast_failed', { error: error.message }, { _tag: 'Shared' });
	}

	function retryDue(): void {
		transition({ _tag: 'RetryDue' });
		reconcile();
	}

	function fail(owner: CastOwner, reason: DriverError): void {
		const failures = owner._tag === 'Attaching' ? owner.failures : 0;
		const timer = setTimeout(retryDue, castRetryDelayMs(failures));
		transition({ _tag: 'AttemptClosed', attemptId: owner.attempt.id, failures: failures + 1, timer });
		reconcile();
		reportFailure(project(reason));
	}

	async function stopAttempt(owner: CastOwner): Promise<Result<void, DriverError>> {
		if (owner._tag === 'Live') {
			return stopLive(owner.attempt);
		}
		owner.attempt.cancel.abort('Screencast source changed.');
		const opened = await owner.attempt.done;
		return opened.isOk()
			? stopLive(opened.value)
			: extractCleanupFailure(opened.error)._tag === 'Failed'
				? opened
				: Result.ok();
	}

	async function stopLive(attempt: CastAttempt): Promise<Result<void, DriverError>> {
		const stopped = await attempt.stop();
		const done = await attempt.done;
		return stopped.isErr() ? stopped : done;
	}

	function beginStop(
		owner: CastOwner,
		desired: CastSource,
		stop: (owner: CastOwner) => Promise<Result<void, DriverError>> = stopAttempt
	): void {
		const { promise, resolve } = Promise.withResolvers<Result<void, DriverError>>();
		const task = { id: owner.attempt.id, done: promise };
		transition({ _tag: 'BeginStop', task, desired });
		if (state._tag !== 'Stopping' || state.attempt !== task) {
			return;
		}
		void stop(owner).then(function settled(stopped) {
			const result = stopped.mapError(project);
			transition({ _tag: 'StopSettled', task, result });
			resolve(result);
			reconcile();
			if (result.isErr()) {
				reportFailure(result.error);
			}
		});
	}

	async function start(
		opening: CastOpening,
		pacing: 'Streamed' | 'RecorderOnly',
		resolve: (result: Result<CastAttempt, DriverError>) => void
	): Promise<void> {
		const { id, source, cancel } = opening;
		function onFrame(attemptId: number, raw: RawCastFrame): void {
			if (!matches(raw)) {
				return;
			}
			// SAFETY: The controller allocated this cast identifier.
			const frame = { ...raw, cast: attemptId as CastId };
			// EDGE_CASE: A static page draws once, possibly before this attempt is Live.
			if (transition({ _tag: 'Frame', attemptId, frame }) !== state && state._tag === 'Live') {
				notify();
			}
		}
		const feature = deps.castFor(source);
		const result =
			feature._tag === 'Unsupported'
				? Result.err(
						new UnsupportedCapabilityError({
							capability: 'screencast',
							message: 'Screencast is not supported by this browser.'
						})
					)
				: await feature.operations.startCast({
						attemptId: id,
						source,
						pacing,
						callbacks: { onFrame },
						signal: cancel.signal
					});
		resolve(result);
		if (state._tag !== 'Attaching' || state.attempt !== opening) {
			return;
		}
		if (result.isErr()) {
			if (extractCleanupFailure(result.error)._tag === 'Failed') {
				beginStop(state, IDLE, async () => result);
			} else {
				fail(state, result.error);
			}
			return;
		}
		const { value: attempt } = result;
		void attempt.done.then(function closed(done) {
			if (state._tag !== 'Live' || state.attempt !== attempt) {
				return;
			}
			if (done.isErr()) {
				beginStop(state, IDLE, async () => done);
			} else {
				fail(state, stoppedError('Screencast ended.'));
			}
		});
		transition({ _tag: 'Ready', attempt });
		notify();
	}

	function attach(source: CastSourceSelected, pacing: 'Streamed' | 'RecorderOnly'): void {
		const { promise, resolve } = Promise.withResolvers<Result<CastAttempt, DriverError>>();
		const opening = { id: ++sequence, source, cancel: new AbortController(), done: promise };
		transition({ _tag: 'Attach', opening });
		void start(opening, pacing, resolve);
	}

	function reconcile(): void {
		const binding = deps.binding.current();
		const { profile, pacing } = demandProfile(state.consumers);
		let desired: CastSource = IDLE;
		if (binding._tag === 'Live' && state.consumers.size > 0) {
			const selected = selectCastSource(deps.getSlot(), profile);
			if (selected._tag === 'Selected') {
				desired = { ...selected, key: `${binding.childId}:${selected.key}:${pacing}` };
			}
		}
		transition({ _tag: 'Select', source: desired });
		const current = state;
		if (current._tag === 'Attaching' || current._tag === 'Live') {
			if (!sameCastSource(current.attempt.source, desired)) {
				beginStop(current, desired);
			}
		} else if (
			desired._tag === 'Selected' &&
			(current._tag === 'Idle' || (current._tag === 'Unavailable' && current.retry._tag === 'Due'))
		) {
			attach(desired, pacing);
		}
		notify();
	}

	function requestPaint(attempt: CastAttempt, ticket: CastPaintTicket): void {
		void attempt.requestFlush().then(function painted(result) {
			transition({ _tag: 'PaintSettled', attempt });
			ticket.resolve(result);
			if (state._tag === 'Live' && state.attempt === attempt && state.paint._tag === 'Painting') {
				requestPaint(attempt, state.paint.current);
			}
		});
	}

	type ResolveWait<A> = (result: Result<A, DriverError>) => void;

	async function awaitChange<A>(
		cancel: WaitCancel,
		check: (resolve: ResolveWait<A>) => void,
		start: (resolve: ResolveWait<A>) => () => void = () => () => {}
	): Promise<Result<A, DriverError>> {
		const cancelled = cancelledRead(cancel);
		if (cancelled.isErr()) {
			return cancelled;
		}
		const { promise, resolve } = Promise.withResolvers<Result<A, DriverError>>();
		function changed(): void {
			check(resolve);
		}
		function abort(): void {
			const result = cancelledRead(cancel);
			if (result.isErr()) {
				resolve(result);
			}
		}
		listeners.add(changed);
		if (cancel._tag === 'Signal') {
			cancel.signal.addEventListener('abort', abort);
		}
		const cleanup = start(resolve);
		try {
			changed();
			return await promise;
		} finally {
			cleanup();
			listeners.delete(changed);
			if (cancel._tag === 'Signal') {
				cancel.signal.removeEventListener('abort', abort);
			}
		}
	}

	function changeDemand(event: Extract<CastEvent, { _tag: 'Acquire' | 'Resize' | 'Release' }>): void {
		if (transition(event) !== state) {
			reconcile();
		}
	}

	function acquire(demand: CastDemand): CastConsumerLease & { setSize(size: ViewerSize): void } {
		const id = Symbol();
		function ownership() {
			return presence(state.consumers, id);
		}

		function release(): Promise<Result<void, DriverError>> {
			changeDemand({ _tag: 'Release', id });
			return state.consumers.size === 0 && state._tag === 'Stopping'
				? state.attempt.done.then((result) => result.mapError(project))
				: Promise.resolve(Result.ok());
		}

		function selection(): CastSelection {
			return ownership()._tag === 'Present' ? latest() : IDLE;
		}

		function subscribeFrames(listener: (value: CastSelection) => void): () => void {
			let previous = selection();
			function changed() {
				const next = selection();
				if (previous !== next) {
					previous = next;
					invokeObserver('cast frame', listener, next);
				}
				if (ownership()._tag === 'Absent') {
					unsubscribe();
				}
			}
			function unsubscribe() {
				listeners.delete(changed);
			}
			if (ownership()._tag === 'Present') {
				listeners.add(changed);
			}
			invokeObserver('cast frame', listener, previous);
			return unsubscribe;
		}

		function ready(signal?: AbortSignal): Promise<Result<CastReadiness, DriverError>> {
			return awaitChange(normalizeWaitCancel(signal), function check(resolve) {
				if (ownership()._tag === 'Absent') {
					resolve(Result.ok('Idle'));
				} else if (state._tag === 'Stopping') {
					if (state.outcome._tag === 'Failed') {
						resolve(Result.err(project(state.outcome.error)));
					}
				} else if (state._tag !== 'Attaching') {
					resolve(Result.ok(state._tag === 'Waiting' ? 'Idle' : state._tag));
				}
			});
		}

		async function flush(cancel: WaitCancel = { _tag: 'None' }): Promise<Result<CastSelection, DriverError>> {
			const cancelled = cancelledRead(cancel);
			if (cancelled.isErr()) {
				return cancelled;
			}
			if (ownership()._tag === 'Absent' || state._tag !== 'Live') {
				return Result.ok(IDLE);
			}
			const { attempt, paint } = state;
			const ticket: CastPaintTicket = paint._tag === 'FollowUp' ? paint.next : Promise.withResolvers();
			transition({ _tag: 'RequestPaint', attempt, ticket });
			if (paint._tag === 'Idle') {
				requestPaint(attempt, ticket);
			}
			function current(): Result<CastSelection, DriverError> {
				return Result.ok(state._tag === 'Live' && state.attempt === attempt ? selection() : IDLE);
			}
			return awaitChange(
				cancel,
				function check(resolve) {
					if (ownership()._tag === 'Absent' || state._tag !== 'Live' || state.attempt !== attempt) {
						resolve(current());
					}
				},
				function start(resolve) {
					const timeout = setTimeout(() => resolve(current()), CAST_FLUSH_TIMEOUT_MS);
					void ticket.promise.then((painted) =>
						resolve(painted.isErr() ? Result.err(project(painted.error)) : current())
					);
					return () => clearTimeout(timeout);
				}
			);
		}

		function setSize(size: ViewerSize): void {
			changeDemand({ _tag: 'Resize', id, size });
		}

		changeDemand({ _tag: 'Acquire', id, demand });
		return { latest: selection, subscribeFrames, ready, flush, release, setSize };
	}

	const unsubscribeSlot = deps.subscribeSlot(reconcile);
	const unsubscribeBinding = deps.binding.subscribe(reconcile);
	deps.cleanupStack.defer('screencast', function close() {
		transition({ _tag: 'Close' });
		unsubscribeSlot();
		unsubscribeBinding();
		reconcile();
		return state._tag === 'Stopping' ? state.attempt.done : Result.ok();
	});

	return {
		acquireRecorder() {
			return acquire({ _tag: 'Recorder' });
		},
		acquireViewer(size) {
			return acquire({ _tag: 'Viewer', size });
		},
		status() {
			return state;
		}
	};
}
