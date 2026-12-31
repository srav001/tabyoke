import { Result } from 'better-result';

import type { CastAttempt, DriverCastBridge, RawCastFrame } from '../core/cast.ts';
import { attachAcquisitionCleanup, cleanupOf } from '../core/errors.ts';
import type { CleanupFailedError, CleanupStepFailure, DriverError } from '../core/errors.ts';
import type { JsonRecord } from '../core/format.ts';
import type { DocumentId } from '../core/session-machine.ts';
import { asSignal, awaitBounded, checkCancel, NO_CANCEL } from '../core/signal.ts';
import { BROWSER_ROUTE } from './connection.ts';
import type { CdpConnection, TargetRoute } from './connection.ts';
import type { ScreencastFrameEvent } from './protocol.ts';
import { consumeEvent, decodeScreencastFrame } from './protocol.ts';

const RECORDER_ACK_MS = 1_000 / 15;
const FLUSH_PAINT_GRACE_MS = 15;

type CastCommands = {
	readonly 'Page.startScreencast': {
		readonly format: 'jpeg';
		readonly quality: number;
		readonly everyNthFrame: number;
		readonly maxWidth?: number;
		readonly maxHeight?: number;
		readonly maxFramesInFlight?: number;
		readonly sendLastFrame?: boolean;
	};
	readonly 'Page.stopScreencast': Record<string, never>;
	readonly 'Page.screencastFrameAck': { readonly sessionId: number };
};

export interface CastSession {
	send<M extends keyof CastCommands>(method: M, params: CastCommands[M]): Promise<Result<void, DriverError>>;
	subscribeFrames(listener: (frame: ScreencastFrameEvent) => void): () => void;
	detach(): Promise<Result<void, DriverError>>;
}

export interface CastPublication {
	readonly generation: DocumentId;
	readonly url: string;
	readonly framePublication: number;
	readonly framePublishedAt: number;
}

export interface CastPage {
	openSession(): Promise<Result<CastSession, DriverError>>;
	publication(): CastPublication;
	paint(): Promise<Result<void, DriverError>>;
}

// EDGE_CASE: Chromium answers -32001 to a command on a gone session and -32602 to detaching one.
function sessionGone(error: DriverError): boolean {
	return (
		error._tag === 'Stopped' ||
		(error._tag === 'CdpProtocolError' && error.code === (error.route === 'Target' ? -32001 : -32602))
	);
}

export function connectionCastSession(
	connection: Pick<CdpConnection, 'send' | 'subscribeTargetEvents'>,
	sessionId: string
): CastSession {
	async function send(route: TargetRoute, method: string, params: JsonRecord) {
		const sent = await connection.send({ route, method, params, cancel: NO_CANCEL });
		return sent.map(() => {});
	}
	// EDGE_CASE: A closed tab already ended the cast; a failed stop would block every later cast.
	async function release(route: TargetRoute, method: string, params: JsonRecord) {
		const sent = await send(route, method, params);
		return sent.isErr() && sessionGone(sent.error) ? Result.ok() : sent;
	}
	const target = { _tag: 'Target', sessionId } as const;
	return {
		send(method, params) {
			return method === 'Page.stopScreencast' ? release(target, method, params) : send(target, method, params);
		},
		subscribeFrames(listener) {
			return connection.subscribeTargetEvents(sessionId, function received(method, params) {
				if (method === 'Page.screencastFrame') {
					consumeEvent(method, decodeScreencastFrame(params).map(listener));
				}
			});
		},
		detach() {
			return release(BROWSER_ROUTE, 'Target.detachFromTarget', { sessionId });
		}
	};
}

type Deferred = ReturnType<typeof Promise.withResolvers<void>>;

type Credit =
	| { readonly _tag: 'Settled'; readonly next: Deferred }
	| { readonly _tag: 'Owed'; readonly next: Deferred; readonly wake: Deferred; readonly sent: Deferred };

type AttemptPhase = 'Running' | 'Stopping';

function createAttempt(
	page: CastPage,
	session: CastSession,
	{ attemptId, source, pacing, callbacks }: Parameters<DriverCastBridge['startCast']>[0],
	startSettled: Promise<void>
) {
	let phase: AttemptPhase = 'Running';
	let credit: Credit = { _tag: 'Settled', next: Promise.withResolvers() };
	// EDGE_CASE: A frame can arrive with the start reply; none is delivered before the start settles.
	let deliveries = startSettled;
	const flushers = new Set<Promise<void>>();
	const done = Promise.withResolvers<Result<void, CleanupFailedError>>();
	const unsubscribe = session.subscribeFrames(receive);

	function transition(event: 'Frame' | 'Paid' | 'Stop'): void {
		const before = credit;
		if (event === 'Stop') {
			phase = 'Stopping';
			if (before._tag === 'Owed') {
				before.wake.resolve();
			}
			before.next.resolve();
		} else if (event === 'Frame') {
			before.next.resolve();
			const next = Promise.withResolvers<void>();
			// PERF: Recorder-only Chromium holds the latest paint behind one credit, returned at 15 Hz or for a flush.
			credit =
				pacing === 'RecorderOnly' && phase === 'Running'
					? { _tag: 'Owed', next, wake: Promise.withResolvers(), sent: Promise.withResolvers() }
					: { _tag: 'Settled', next };
		} else if (before._tag === 'Owed') {
			credit = { _tag: 'Settled', next: before.next };
			before.sent.resolve();
		}
	}

	function receive({ data, sessionId, timeMs }: ScreencastFrameEvent): void {
		const { generation, url, framePublication, framePublishedAt } = page.publication();
		const samples: RawCastFrame[] =
			phase === 'Running' &&
			generation === source.generation &&
			!url.startsWith('chrome-error:') &&
			timeMs >= Math.floor(framePublishedAt) + 1
				? [{ generation, framePublication, bytes: Buffer.from(data, 'base64'), timeMs }]
				: [];
		deliveries = deliveries.then(() => deliver(samples, sessionId));
	}

	async function deliver(samples: readonly RawCastFrame[], sessionId: number): Promise<void> {
		if (phase === 'Running') {
			for (const sample of samples) {
				callbacks.onFrame(attemptId, sample);
			}
		}
		transition('Frame');
		if (credit._tag === 'Owed') {
			await awaitBounded(credit.wake.promise, RECORDER_ACK_MS);
		}
		const acked = await session.send('Page.screencastFrameAck', { sessionId });
		transition('Paid');
		if (acked.isErr()) {
			void stop();
		}
	}

	let painting:
		| { readonly _tag: 'Idle' }
		| { readonly _tag: 'Painting'; readonly done: Promise<Result<void, DriverError>> } = {
		_tag: 'Idle'
	};
	function paint(): Promise<Result<void, DriverError>> {
		if (painting._tag === 'Idle') {
			painting = {
				_tag: 'Painting',
				done: page.paint().finally(() => {
					painting = { _tag: 'Idle' };
				})
			};
		}
		return painting.done;
	}

	async function flush(): Promise<void> {
		const held = credit;
		if (held._tag === 'Owed') {
			held.wake.resolve();
			await held.sent.promise;
		}
		if (phase !== 'Running') {
			return;
		}
		const next = held.next.promise;
		// EDGE_CASE: A page with nothing new to draw sends no further frame, so a paint plus a grace ends the wait.
		await Promise.race([next, paint().then(() => awaitBounded(next, FLUSH_PAINT_GRACE_MS))]);
	}

	async function requestFlush(): Promise<Result<void, DriverError>> {
		if (phase === 'Running') {
			const flushing = flush();
			flushers.add(flushing);
			await flushing;
			flushers.delete(flushing);
		}
		return Result.ok();
	}

	async function release(): Promise<Result<void, CleanupFailedError>> {
		const stopped = await session.send('Page.stopScreencast', {});
		unsubscribe();
		await deliveries;
		await Promise.all(flushers);
		const detached = await session.detach();
		const failures: CleanupStepFailure[] = [];
		if (stopped.isErr()) {
			failures.push({ step: 'stop screencast', kind: 'Error', error: stopped.error });
		}
		if (detached.isErr()) {
			failures.push({ step: 'detach screencast session', kind: 'Error', error: detached.error });
		}
		const cleanup = cleanupOf(failures);
		return cleanup._tag === 'None' ? Result.ok() : Result.err(cleanup.error);
	}

	function stop(): Promise<Result<void, CleanupFailedError>> {
		if (phase === 'Running') {
			transition('Stop');
			void release().then(done.resolve);
		}
		return done.promise;
	}

	return { id: attemptId, source, requestFlush, stop, done: done.promise } satisfies CastAttempt;
}

export function createCastBridge(page: CastPage): DriverCastBridge {
	return {
		async startCast(params) {
			const cancel = asSignal(params.signal);
			const cancelled = checkCancel(cancel, 'Connect');
			if (cancelled.isErr()) {
				return cancelled;
			}
			const opened = await page.openSession();
			if (opened.isErr()) {
				return opened;
			}
			const session = opened.value;
			const settled = Promise.withResolvers<void>();
			const attempt = createAttempt(page, session, params, settled.promise);
			function aborted(): void {
				void attempt.stop();
			}
			let started: Result<void, DriverError> = checkCancel(cancel, 'Connect');
			if (started.isOk()) {
				params.signal.addEventListener('abort', aborted);
				const { profile } = params.source;
				const sent = await session.send('Page.startScreencast', {
					format: 'jpeg',
					quality: 60,
					everyNthFrame: 1,
					...(profile._tag === 'Capped' && { maxWidth: profile.width, maxHeight: profile.height }),
					...(params.pacing === 'RecorderOnly' && { maxFramesInFlight: 1, sendLastFrame: true })
				});
				params.signal.removeEventListener('abort', aborted);
				started = checkCancel(cancel, 'Connect').andThen(() => sent);
			}
			if (started.isOk()) {
				settled.resolve();
				return Result.ok(attempt);
			}
			const stopped = attempt.stop();
			settled.resolve();
			return Result.err(attachAcquisitionCleanup(started.error, await stopped));
		}
	};
}
