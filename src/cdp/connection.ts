import { Result } from 'better-result';

import { reportCleanupError } from '../core/cleanup.ts';
import type { CleanupReporter } from '../core/cleanup.ts';
import { LEASE_RETIRE_TIMEOUT_MS } from '../core/constants.ts';
import {
	attachmentOf,
	CdpProtocolError,
	CleanupFailedError,
	cleanupOf,
	cleanupFailures,
	stoppedError,
	stoppedFrom,
	abortedFrom
} from '../core/errors.ts';
import type { AbortedError, CleanupAttachment, CleanupStepFailure, StoppedError, DriverError } from '../core/errors.ts';
import type { JsonRecord, JsonValue } from '../core/format.ts';
import { isFiniteNumber, isRecord, isString, presence } from '../core/guards.ts';
import { awaitBounded, checkCancel, invokeObserver } from '../core/signal.ts';
import type { WaitCancel } from '../core/signal.ts';
import { consumeEvent, decodeReply, decodeSession } from './protocol.ts';
import type { CdpTransport, CloseEvent, TransportEvent } from './transport.ts';

export type TargetRoute = { readonly _tag: 'Browser' } | { readonly _tag: 'Target'; readonly sessionId: string };

export const BROWSER_ROUTE: TargetRoute = { _tag: 'Browser' };

export interface CdpWireEvent {
	readonly route: TargetRoute;
	readonly method: string;
	readonly params: JsonRecord;
}

export type SendFailure = CdpProtocolError | StoppedError | AbortedError;

export interface CdpSendOptions {
	readonly route: TargetRoute;
	readonly method: string;
	readonly params: JsonRecord;
	readonly cancel: WaitCancel;
}

export type AcquisitionCleanup = {
	readonly _tag: 'Cleanup';
	release(reply: JsonRecord): Promise<Result<void, DriverError>>;
};

export interface CdpAcquisitionOptions extends CdpSendOptions {
	readonly cleanup: AcquisitionCleanup;
}

export interface CdpConnection {
	send(opts: CdpSendOptions): Promise<Result<JsonRecord, SendFailure>>;
	sendAcquisition(opts: CdpAcquisitionOptions): Promise<Result<JsonRecord, SendFailure>>;
	retireCalls(
		scope: { readonly _tag: 'All' } | { readonly _tag: 'Target'; readonly sessionId: string },
		reason: string
	): CleanupAttachment;
	subscribeEvents(listener: (event: CdpWireEvent) => void): () => void;
	subscribeTargetEvents(sessionId: string, listener: (method: string, params: JsonRecord) => void): () => void;
	subscribeSessionEnd(sessionId: string, listener: () => void): () => void;
	subscribeClose(listener: (event: CloseEvent) => void): () => void;
	inFlightCount(): number;
	close(reason: string): Promise<Result<void, CleanupFailedError>>;
}

type CallKind = { readonly _tag: 'Ordinary' } | AcquisitionCleanup;

type CallPhase =
	| {
			readonly _tag: 'InFlight';
			readonly delivery: (result: Result<JsonRecord, SendFailure>) => void;
			readonly cleanup: CallKind;
	  }
	| { readonly _tag: 'RetiredAwaitingLate'; readonly cleanup: AcquisitionCleanup }
	| { readonly _tag: 'Cleaning' | 'Settled' };

interface PendingCallRecord {
	readonly id: number;
	readonly route: TargetRoute;
	readonly method: string;
	readonly detachAbort: () => void;
	phase: CallPhase;
}

type CallEvent =
	| {
			readonly _tag: 'Reply';
			readonly reply: Extract<DecodedWireMessage, { readonly _tag: 'ReplyOk' | 'ReplyErr' }>;
	  }
	| { readonly _tag: 'Abandon'; readonly failure: AbortedError | StoppedError }
	| { readonly _tag: 'CleanupSettled'; readonly outcome: Result<void, DriverError> }
	| { readonly _tag: 'Retire' | 'Expire'; readonly reason: string };

type DecodedWireMessage =
	| { readonly _tag: 'Invalid' }
	| { readonly _tag: 'ReplyOk'; readonly id: number; readonly result: JsonRecord }
	| { readonly _tag: 'ReplyErr'; readonly id: number; readonly code: number; readonly message: string }
	| { readonly _tag: 'Event'; readonly event: CdpWireEvent }
	| { readonly _tag: 'Detach'; readonly sessionId: string; readonly event: CdpWireEvent };

type SessionState = { readonly _tag: 'Open'; readonly listeners: Set<() => void> } | { readonly _tag: 'Ended' };

type ConnectionState =
	| { readonly _tag: 'Open' }
	| {
			readonly _tag: 'Closing' | 'Closed';
			readonly reason: string;
			readonly done: Promise<Result<void, CleanupFailedError>>;
	  };

type ConnectionEvent =
	| { readonly _tag: 'Close'; readonly reason: string; readonly done: Promise<Result<void, CleanupFailedError>> }
	| { readonly _tag: 'Closed' };

const INVALID = { _tag: 'Invalid' } as const;
const ORDINARY = { _tag: 'Ordinary' } as const;
const ENDED = { _tag: 'Ended' } as const;
const CLOSING_VERBS: ReadonlySet<string> = new Set([
	'Target.closeTarget',
	'Target.detachFromTarget',
	'Page.removeScriptToEvaluateOnNewDocument'
]);

function noop(): void {}

function decodeWireMessage(payload: string): DecodedWireMessage {
	const parsed = Result.try((): JsonValue => JSON.parse(payload));
	if (parsed.isErr() || !isRecord(parsed.value)) {
		return INVALID;
	}
	const { id, method, sessionId, params, result, error } = parsed.value;
	if (isFiniteNumber(id)) {
		if (!isRecord(error)) {
			const reply = decodeReply(result);
			return reply.isOk()
				? { _tag: 'ReplyOk', id, result: reply.value }
				: { _tag: 'ReplyErr', id, code: 0, message: reply.error.message };
		}
		return {
			_tag: 'ReplyErr',
			id,
			code: isFiniteNumber(error.code) ? error.code : 0,
			message: isString(error.message) ? error.message : 'Unknown CDP error.'
		};
	}
	if (!isString(method)) {
		return INVALID;
	}
	const event: CdpWireEvent = {
		route: isString(sessionId) ? { _tag: 'Target', sessionId } : BROWSER_ROUTE,
		method,
		params: isRecord(params) ? params : {}
	};
	if (method !== 'Target.detachedFromTarget') {
		return { _tag: 'Event', event };
	}
	const detached = decodeSession(event.params);
	consumeEvent(method, detached);
	return detached.isOk() ? { _tag: 'Detach', sessionId: detached.value.sessionId, event } : INVALID;
}

export function createCdpConnection({
	transport,
	cleanupReporter
}: {
	readonly transport: CdpTransport;
	readonly cleanupReporter: CleanupReporter;
}): CdpConnection {
	const calls = new Map<number, PendingCallRecord>();
	const eventListeners = new Set<(event: CdpWireEvent) => void>();
	const closeListeners = new Set<(event: CloseEvent) => void>();
	const sessions = new Map<string, SessionState>();
	const failures: CleanupStepFailure[] = [];
	const drained = Promise.withResolvers<void>();
	let state: ConnectionState = { _tag: 'Open' };
	let lastId = 0;

	function transitionState(event: ConnectionEvent): void {
		if (event._tag === 'Close') {
			if (state._tag === 'Open') {
				state = { _tag: 'Closing', reason: event.reason, done: event.done };
			}
		} else if (state._tag === 'Closing') {
			state = { ...state, _tag: 'Closed' };
		}
	}

	function endSession(sessionId: string): void {
		const session = presence(sessions, sessionId);
		sessions.set(sessionId, ENDED);
		if (session._tag === 'Present' && session.value._tag === 'Open') {
			for (const listener of session.value.listeners) {
				invokeObserver('cdp session end subscriber', listener, undefined);
			}
			session.value.listeners.clear();
		}
	}

	function endSessions(): void {
		for (const sessionId of sessions.keys()) {
			endSession(sessionId);
		}
	}

	function forget(record: PendingCallRecord): void {
		calls.delete(record.id);
		if (state._tag === 'Closing' && calls.size === 0) {
			drained.resolve();
		}
	}

	function cleanupFailed(method: string, error: DriverError): void {
		const failure: CleanupStepFailure = { step: `CDP ${method} cleanup`, kind: 'Error', error };
		failures.push(failure);
		reportCleanupError(
			cleanupReporter,
			new CleanupFailedError({ message: 'Browser cleanup failed.', failures: [failure] })
		);
	}

	function unconfirmed(record: PendingCallRecord, reason: string): void {
		cleanupFailed(record.method, stoppedError(`Cleanup of ${record.method} is unconfirmed: ${reason}`));
	}

	async function clean(record: PendingCallRecord, cleanup: AcquisitionCleanup, value: JsonRecord) {
		const outcome = Result.flatten(
			await Result.tryPromise({ try: () => cleanup.release(value), catch: stoppedFrom })
		);
		transition(record, { _tag: 'CleanupSettled', outcome });
	}

	function transition(record: PendingCallRecord, event: CallEvent): void {
		const phase = record.phase;
		switch (phase._tag) {
			case 'InFlight': {
				record.detachAbort();
				record.phase = { _tag: 'Settled' };
				switch (event._tag) {
					case 'Reply': {
						const { reply } = event;
						forget(record);
						phase.delivery(
							reply._tag === 'ReplyOk'
								? Result.ok(reply.result)
								: Result.err(
										new CdpProtocolError({
											method: record.method,
											code: reply.code,
											message: reply.message,
											route: record.route._tag
										})
									)
						);
						break;
					}
					case 'Abandon':
						if (phase.cleanup._tag === 'Cleanup') {
							record.phase = { _tag: 'RetiredAwaitingLate', cleanup: phase.cleanup };
						} else {
							forget(record);
						}
						phase.delivery(Result.err(event.failure));
						break;
					case 'Retire':
					case 'Expire':
						if (phase.cleanup._tag === 'Cleanup') {
							unconfirmed(record, event.reason);
						}
						forget(record);
						phase.delivery(Result.err(stoppedError(event.reason)));
				}
				break;
			}
			case 'RetiredAwaitingLate':
				if (event._tag === 'Reply') {
					if (event.reply._tag === 'ReplyOk') {
						record.phase = { _tag: 'Cleaning' };
						void clean(record, phase.cleanup, event.reply.result);
					} else {
						record.phase = { _tag: 'Settled' };
						forget(record);
					}
				} else if (event._tag === 'Retire' || event._tag === 'Expire') {
					record.phase = { _tag: 'Settled' };
					unconfirmed(record, event.reason);
					forget(record);
				}
				break;
			case 'Cleaning':
				if (event._tag === 'CleanupSettled') {
					record.phase = { _tag: 'Settled' };
					if (event.outcome.isErr()) {
						cleanupFailed(record.method, event.outcome.error);
					}
					forget(record);
				} else if (event._tag === 'Expire') {
					record.phase = { _tag: 'Settled' };
					unconfirmed(record, event.reason);
					forget(record);
				}
				break;
			case 'Settled':
				break;
		}
	}

	function submit(opts: CdpSendOptions, kind: CallKind): Promise<Result<JsonRecord, SendFailure>> {
		const { route, method, params, cancel } = opts;
		if (state._tag !== 'Open' && (state._tag === 'Closed' || !CLOSING_VERBS.has(method))) {
			return Promise.resolve(Result.err(stoppedError(state.reason)));
		}
		const admitted = checkCancel(cancel, 'Rpc');
		if (admitted.isErr()) {
			return Promise.resolve(Result.err(admitted.error));
		}
		const carrier = transport.state();
		if (carrier._tag !== 'Open') {
			const reason = carrier._tag === 'Connecting' ? 'CDP transport is connecting.' : carrier.reason;
			return Promise.resolve(Result.err(stoppedError(reason)));
		}
		const reply = Promise.withResolvers<Result<JsonRecord, SendFailure>>();
		const id = ++lastId;
		const payload = JSON.stringify({
			id,
			method,
			params,
			sessionId: route._tag === 'Target' ? route.sessionId : undefined
		});
		let detachAbort: () => void = noop;
		if (cancel._tag === 'Signal') {
			const { signal } = cancel;
			function onAbort(): void {
				transition(record, {
					_tag: 'Abandon',
					failure: abortedFrom('Rpc', signal.reason)
				});
			}
			signal.addEventListener('abort', onAbort, { once: true });
			detachAbort = () => signal.removeEventListener('abort', onAbort);
		}
		const record: PendingCallRecord = {
			id,
			route,
			method,
			detachAbort,
			phase: { _tag: 'InFlight', delivery: reply.resolve, cleanup: kind }
		};
		calls.set(id, record);
		const sent = transport.send(payload);
		if (sent.isErr()) {
			// EDGE_CASE: A write that threw on an open transport may still have reached the browser.
			transition(record, { _tag: 'Retire', reason: sent.error.reason });
		}
		return reply.promise;
	}

	function retireCalls(scope: Parameters<CdpConnection['retireCalls']>[0], reason: string): CleanupAttachment {
		const before = failures.length;
		for (const record of calls.values()) {
			if (
				scope._tag === 'All' ||
				(record.route._tag === 'Target' && record.route.sessionId === scope.sessionId)
			) {
				transition(record, { _tag: 'Retire', reason });
			}
		}
		return cleanupOf(failures.slice(before));
	}

	function finish(reason: string, kind: CloseEvent['kind']): Promise<Result<void, CleanupFailedError>> {
		if (state._tag !== 'Open') {
			return state.done;
		}
		const completion = Promise.withResolvers<Result<void, CleanupFailedError>>();
		const done = completion.promise;
		transitionState({ _tag: 'Close', reason, done });

		async function drain(): Promise<void> {
			for (const record of calls.values()) {
				if (!CLOSING_VERBS.has(record.method)) {
					transition(record, { _tag: 'Abandon', failure: stoppedError(reason) });
				}
			}
			if (calls.size > 0) {
				await awaitBounded(drained.promise, LEASE_RETIRE_TIMEOUT_MS);
				for (const record of calls.values()) {
					transition(record, { _tag: 'Expire', reason: 'the close deadline expired.' });
				}
			}
			unsubscribe();
			const closed = await transport.close(reason);
			transitionState({ _tag: 'Closed' });
			endSessions();
			sessions.clear();
			for (const listener of Array.from(closeListeners)) {
				invokeObserver('cdp close subscriber', listener, { reason, kind });
			}
			closeListeners.clear();
			eventListeners.clear();
			const cleanup = cleanupOf([...failures, ...cleanupFailures(attachmentOf(closed))]);
			completion.resolve(cleanup._tag === 'Failed' ? Result.err(cleanup.error) : Result.ok());
		}

		void drain();
		return done;
	}

	function receive(event: TransportEvent): void {
		if (event._tag === 'Closed') {
			retireCalls({ _tag: 'All' }, event.reason);
			void finish(event.reason, event.kind);
			endSessions();
			return;
		}
		const message = decodeWireMessage(event.payload);
		switch (message._tag) {
			case 'ReplyOk':
			case 'ReplyErr': {
				const call = presence(calls, message.id);
				if (call._tag === 'Present') {
					transition(call.value, { _tag: 'Reply', reply: message });
				}
				break;
			}
			case 'Detach':
			case 'Event': {
				if (message._tag === 'Detach') {
					retireCalls({ _tag: 'Target', sessionId: message.sessionId }, 'CDP session detached.');
					endSession(message.sessionId);
				}
				for (const listener of Array.from(eventListeners)) {
					invokeObserver('cdp event subscriber', listener, message.event);
				}
				break;
			}
			case 'Invalid':
				break;
		}
	}

	const unsubscribe = transport.subscribe(receive);

	function subscribeEvents(listener: (event: CdpWireEvent) => void): () => void {
		if (state._tag !== 'Closed') {
			eventListeners.add(listener);
		}
		return () => {
			eventListeners.delete(listener);
		};
	}

	return {
		send: (opts) => submit(opts, ORDINARY),
		sendAcquisition: (opts) => submit(opts, opts.cleanup),
		retireCalls,
		subscribeEvents,
		subscribeTargetEvents(sessionId, listener) {
			return subscribeEvents(({ route, method, params }) => {
				if (route._tag === 'Target' && route.sessionId === sessionId) {
					listener(method, params);
				}
			});
		},
		subscribeSessionEnd(sessionId, listener) {
			const known = presence(sessions, sessionId);
			const session: SessionState =
				known._tag === 'Present'
					? known.value
					: state._tag === 'Open'
						? { _tag: 'Open', listeners: new Set() }
						: ENDED;
			if (session._tag === 'Ended') {
				invokeObserver('cdp session end subscriber', listener, undefined);
				return noop;
			}
			sessions.set(sessionId, session);
			session.listeners.add(listener);
			return () => {
				session.listeners.delete(listener);
			};
		},
		subscribeClose(listener) {
			if (state._tag !== 'Closed') {
				closeListeners.add(listener);
			}
			return () => {
				closeListeners.delete(listener);
			};
		},
		inFlightCount: () => calls.size,
		close: (reason) => finish(reason, 'Expected')
	};
}
