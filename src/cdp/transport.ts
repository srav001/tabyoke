import { constants } from 'node:buffer';
import type { Readable, Writable } from 'node:stream';

import { Result } from 'better-result';

import {
	abortedFrom,
	attachmentOf,
	CleanupFailedError,
	ConnectionFailedError,
	formatUnknownError,
	NONE_CLEANUP,
	stoppedError,
	stoppedFrom
} from '../core/errors.ts';
import type { AbortedError, CleanupAttachment, StoppedError } from '../core/errors.ts';
import { createByteFrameDecoder } from '../core/frames.ts';
import type { NulFrameDecoder } from '../core/frames.ts';
import { asSignal, awaitBounded, checkCancel, invokeObserver } from '../core/signal.ts';
import { openWebSocket, webSocketDialer } from './websocket.ts';

type CloseResult = Result<void, CleanupFailedError>;

export type TransportState =
	| { readonly _tag: 'Connecting' }
	| { readonly _tag: 'Open' }
	| { readonly _tag: 'Closing' | 'Closed'; readonly reason: string; readonly done: Promise<CloseResult> };

export interface CloseEvent {
	readonly reason: string;
	readonly kind: 'Expected' | 'Unexpected';
}

export type TransportEvent =
	| { readonly _tag: 'Message'; readonly payload: string }
	| ({ readonly _tag: 'Closed' } & CloseEvent);

export interface CdpTransport {
	state(): TransportState;
	send(payload: string): Result<void, StoppedError>;
	subscribe(listener: (event: TransportEvent) => void): () => void;
	close(reason: string): Promise<CloseResult>;
}

// EDGE_CASE: An oversized reply fails its own call, not the connection; Chromium writes the id first.
function cdpText(frame: Buffer, maxTextBytes: number): string {
	if (frame.length <= maxTextBytes) {
		return frame.toString('utf8');
	}
	const reply = /^\{"id":(\d+)/.exec(frame.toString('latin1', 0, 32));
	return reply === null ? '' : `{"id":${reply[1]},"error":{"message":"The browser reply is too large to read."}}`;
}

// EDGE_CASE: No frame cap, as in Playwright's pipe transport.
export function createNulFrameDecoder(maxTextBytes = constants.MAX_STRING_LENGTH): NulFrameDecoder {
	return createByteFrameDecoder(0, Number.POSITIVE_INFINITY, false, (frame) => cdpText(frame, maxTextBytes));
}

type OpeningInterruption = 'Aborted' | 'TimedOut';
type CloseCause = OpeningInterruption | 'Failed' | 'Requested';
type CloseStarted = { readonly _tag: CloseCause; readonly reason: string; readonly done: Promise<CloseResult> };
type OpeningOutcome = { readonly _tag: 'Opened'; readonly transport: CdpTransport } | CloseStarted;
type TransportTransition = { readonly _tag: 'Adopt' } | CloseStarted | { readonly _tag: 'FinishClose' };

function ownTransport(kind: 'Pipe' | 'WebSocket', write: (payload: string) => void, stop: () => Promise<void>) {
	const listeners = new Set<(event: TransportEvent) => void>();
	const opening = Promise.withResolvers<OpeningOutcome>();
	let state: TransportState = { _tag: 'Connecting' };

	function transition(event: TransportTransition): void {
		switch (event._tag) {
			case 'Adopt':
				if (state._tag === 'Connecting') {
					state = { _tag: 'Open' };
					opening.resolve({ _tag: 'Opened', transport });
				}
				break;
			case 'FinishClose':
				if (state._tag === 'Closing') {
					state = { ...state, _tag: 'Closed' };
				}
				break;
			default: {
				const previous = state;
				state = { _tag: 'Closing', reason: event.reason, done: event.done };
				if (previous._tag === 'Connecting') {
					opening.resolve(event);
				}
			}
		}
	}

	function emit(event: TransportEvent): void {
		for (const listener of Array.from(listeners)) {
			invokeObserver('cdp transport subscriber', listener, event);
		}
	}

	function close(reason: string, cause: CloseCause = 'Failed'): Promise<CloseResult> {
		if (state._tag === 'Closing' || state._tag === 'Closed') {
			return state.done;
		}
		const done = Promise.resolve().then(async () => {
			const result = await Result.tryPromise({
				try: stop,
				catch: (cause) => {
					const error = stoppedFrom(cause);
					return new CleanupFailedError({
						message: error.message,
						failures: [{ step: `Close CDP ${kind}`, kind: 'Error', error }]
					});
				}
			});
			transition({ _tag: 'FinishClose' });
			emit({ _tag: 'Closed', kind: cause === 'Requested' ? 'Expected' : 'Unexpected', reason });
			listeners.clear();
			return result;
		});
		transition({ _tag: cause, reason, done });
		return done;
	}

	const transport: CdpTransport = {
		state: () => state,
		send(payload) {
			if (state._tag !== 'Open') {
				return Result.err(
					stoppedError(state._tag === 'Connecting' ? 'CDP transport is connecting.' : state.reason)
				);
			}
			try {
				write(payload);
				return Result.ok();
			} catch (cause) {
				const error = stoppedFrom(cause);
				void close(error.reason);
				return Result.err(error);
			}
		},
		subscribe(listener) {
			if (state._tag !== 'Closed') {
				listeners.add(listener);
			}
			return () => {
				listeners.delete(listener);
			};
		},
		close: (reason) => close(reason, 'Requested')
	};

	return {
		transport,
		opening: opening.promise,
		adopt: () => transition({ _tag: 'Adopt' }),
		close,
		interruptOpening(cause: OpeningInterruption, reason: string) {
			if (state._tag === 'Connecting') {
				void close(reason, cause);
			}
		},
		message(payload: string) {
			if (state._tag === 'Open') {
				emit({ _tag: 'Message', payload });
			}
		}
	};
}

type PipeInput = { readonly writePipe: Writable; readonly readPipe: Readable };

export function createPipeTransport({ writePipe, readPipe }: PipeInput): CdpTransport {
	const decoder = createNulFrameDecoder();
	const streams = new Set([writePipe, readPipe]);
	const owner = ownTransport(
		'Pipe',
		(payload) => {
			writePipe.write(Buffer.from(payload + '\0'), (error) => {
				if (error) {
					void owner.close(error.message);
				}
			});
		},
		async () => {
			readPipe.off('data', onData);
			decoder.reset();
			for (const stream of streams) {
				stream.destroy();
			}
			await Promise.all(endings);
			for (const stream of streams) {
				stream.off('error', onError);
			}
			readPipe.off('end', onEnd);
		}
	);
	const endings = Array.from(streams, (stream) => {
		if (stream.closed) {
			onEnd();
			return Promise.resolve();
		}
		if (stream.destroyed || (stream === readPipe && readPipe.readableEnded)) {
			onEnd();
		}
		return new Promise<void>((settle) => {
			stream.once('close', () => {
				onEnd();
				settle();
			});
		});
	});
	function onData(chunk: Uint8Array): void {
		for (const payload of decoder.push(chunk).unwrap()) {
			owner.message(payload);
		}
	}
	function onEnd(): void {
		void owner.close('CDP pipe closed.');
	}
	function onError(error: Error): void {
		void owner.close(error.message);
	}
	for (const stream of streams) {
		stream.on('error', onError);
	}
	readPipe.on('end', onEnd).on('data', onData);
	owner.adopt();
	return owner.transport;
}

const SOCKET_CLOSE_TIMEOUT_MS = 1_000;

type WebSocketInput = { readonly endpoint: string; readonly signal: AbortSignal; readonly timeoutMs: number };

export async function connectWebSocketTransport({
	endpoint,
	signal,
	timeoutMs
}: WebSocketInput): Promise<Result<CdpTransport, ConnectionFailedError | AbortedError>> {
	function failure(message: string, cleanup: CleanupAttachment = NONE_CLEANUP, cause?: unknown) {
		return Result.err(
			new ConnectionFailedError({
				message,
				endpoint,
				cleanup,
				cause,
				hint: 'Check that the browser DevTools WebSocket is reachable.'
			})
		);
	}
	const admitted = checkCancel(asSignal(signal), 'Connect');
	if (admitted.isErr()) {
		return Result.err(admitted.error);
	}
	let socket: ReturnType<typeof openWebSocket>;
	try {
		const url = new URL(endpoint);
		const dial = await webSocketDialer(url);
		const cancelled = checkCancel(asSignal(signal), 'Connect');
		if (cancelled.isErr()) {
			return Result.err(cancelled.error);
		}
		socket = openWebSocket(url, dial, {
			open: () => owner.adopt(),
			message: (frame) => owner.message(cdpText(frame, constants.MAX_STRING_LENGTH)),
			end: (reason) => void owner.close(reason)
		});
	} catch (error) {
		return failure(formatUnknownError(error), NONE_CLEANUP, error);
	}

	const owner = ownTransport(
		'WebSocket',
		(payload) => socket.send(payload),
		async () => {
			try {
				socket.close();
				const confirmed = await awaitBounded(socket.closed, SOCKET_CLOSE_TIMEOUT_MS);
				if (confirmed._tag === 'TimedOut') {
					throw new Error('CDP WebSocket close was not confirmed.');
				}
			} finally {
				socket.destroy();
			}
		}
	);

	function onAbort(): void {
		owner.interruptOpening('Aborted', formatUnknownError(signal.reason));
	}
	signal.addEventListener('abort', onAbort, { once: true });
	const timer = setTimeout(() => {
		owner.interruptOpening('TimedOut', `CDP WebSocket opening timed out after ${timeoutMs} ms.`);
	}, timeoutMs);
	const outcome = await owner.opening.finally(() => {
		clearTimeout(timer);
		signal.removeEventListener('abort', onAbort);
	});
	if (outcome._tag === 'Opened') {
		return Result.ok(outcome.transport);
	}
	const cleanup = attachmentOf(await outcome.done);
	return outcome._tag === 'Aborted'
		? Result.err(abortedFrom('Connect', signal.reason, cleanup))
		: failure(outcome.reason, cleanup);
}
