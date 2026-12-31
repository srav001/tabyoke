import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { Result } from 'better-result';

import { DOWNLOAD_CANCEL_TIMEOUT_MS, PROMPT_DISMISS_TIMEOUT_MS } from '../core/constants.ts';
import { NONE, feed, io } from '../core/driver-support.ts';
import type { DriverDownload, DriverPrompt, Point, UploadTransport } from '../core/driver.ts';
import type { DriverError } from '../core/errors.ts';
import { pageChangedError, refusedError, stoppedError } from '../core/errors.ts';
import { presence } from '../core/guards.ts';
import type { Presence } from '../core/guards.ts';
import { reportPrivateOperationFailure } from '../core/privacy.ts';
import type { PromptDecision, PromptDispatchOutcome } from '../core/session-machine.ts';
import { asSignal, awaitBounded, createStateCell } from '../core/signal.ts';
import type { StateCell, WaitCancel } from '../core/signal.ts';
import { BROWSER_ROUTE } from './connection.ts';
import type { CdpConnection, CdpWireEvent, TargetRoute } from './connection.ts';
import type { ChooserHost, ChooserRoute } from './input.ts';
import { consumeEvent, decodeDialogOpening, decodeDownloadProgress, decodeDownloadStart } from './protocol.ts';
import { cursorIcon } from './reads.ts';
import type { FrameRoute, Tab } from './tab.ts';

export type DialogAudience =
	| { readonly _tag: 'Unselected' }
	| { readonly _tag: 'Selected'; readonly address: string; publish(prompt: DriverPrompt): void };

interface Opening {
	readonly route: Extract<TargetRoute, { _tag: 'Target' }>;
	readonly done: PromiseWithResolvers<PromptDispatchOutcome>;
	phase: 'Open' | 'Dispatching' | 'Retired';
}
type OpeningEvent = { readonly _tag: 'Claim' } | { readonly _tag: 'Retire'; readonly outcome: PromptDispatchOutcome };

// EDGE_CASE: Chromium reports a tab's dialogs, and accepts their answer, only on the page's own session.
export function createDialogs(connection: CdpConnection, audience: () => DialogAudience, cancel: WaitCancel) {
	const openings = new Set<Opening>();

	function transition(opening: Opening, event: OpeningEvent) {
		if (event._tag === 'Claim') {
			opening.phase = 'Dispatching';
		} else {
			opening.phase = 'Retired';
			openings.delete(opening);
			opening.done.resolve(event.outcome);
		}
	}

	function claim(opening: Opening, decision: PromptDecision): Promise<PromptDispatchOutcome> {
		if (opening.phase !== 'Open') {
			return Promise.resolve({ _tag: 'NotDispatched', error: pageChangedError() });
		}
		transition(opening, { _tag: 'Claim' });
		const accept = decision._tag === 'Accept';
		void connection
			.send({
				route: opening.route,
				method: 'Page.handleJavaScriptDialog',
				params:
					decision._tag === 'Accept' && decision.input._tag === 'Text'
						? { accept, promptText: decision.input.text }
						: { accept },
				cancel
			})
			.then((reply) => {
				if (opening.phase === 'Dispatching') {
					transition(opening, {
						_tag: 'Retire',
						outcome: reply.isOk()
							? { _tag: 'Consumed' }
							: { _tag: 'FailedAfterDispatch', error: refusedError(reply.error.message, reply.error) }
					});
				}
			});
		return opening.done.promise;
	}

	function opened(route: Opening['route'], { kind, message, defaultValue }: Omit<DriverPrompt['prompt'], 'address'>) {
		const opening: Opening = { route, done: Promise.withResolvers(), phase: 'Open' };
		openings.add(opening);
		const to = audience();
		if (to._tag === 'Selected') {
			to.publish({
				prompt: { kind, address: to.address, message, defaultValue },
				async dispatch(decision) {
					return Result.ok(await claim(opening, decision));
				},
				retirement: { _tag: 'Watch', done: opening.done.promise.then(() => {}) }
			});
			return;
		}
		void claim(opening, { _tag: 'Dismiss' }).then((outcome) => {
			if (outcome._tag === 'FailedAfterDispatch') {
				reportPrivateOperationFailure('dismiss unselected dialog');
			}
		});
	}

	// EDGE_CASE: The close event names no opening: it ends the one being answered on its route, else the oldest.
	function closed(sessionId: string) {
		let target: Presence<Opening> = { _tag: 'Absent' };
		for (const opening of openings) {
			if (
				opening.route.sessionId === sessionId &&
				(target._tag === 'Absent' || (opening.phase === 'Dispatching' && target.value.phase !== 'Dispatching'))
			) {
				target = { _tag: 'Present', value: opening };
			}
		}
		if (target._tag === 'Present') {
			transition(target.value, { _tag: 'Retire', outcome: { _tag: 'Consumed' } });
		}
	}

	async function dismiss(opening: Opening): Promise<Result<void, DriverError>> {
		const joined = await awaitBounded(
			opening.phase === 'Open' ? claim(opening, { _tag: 'Dismiss' }) : opening.done.promise,
			PROMPT_DISMISS_TIMEOUT_MS
		);
		// EDGE_CASE: A dispatch that failed means its dialog or session is already gone.
		if (joined._tag === 'Settled') {
			return Result.ok();
		}
		const error = refusedError('Chromium did not confirm dialog retirement.');
		transition(opening, { _tag: 'Retire', outcome: { _tag: 'FailedAfterDispatch', error } });
		return Result.err(error);
	}

	function received({ route, method, params }: CdpWireEvent) {
		if (route._tag !== 'Target') {
			return;
		}
		if (method === 'Page.javascriptDialogOpening') {
			consumeEvent(
				method,
				decodeDialogOpening(params).map((dialog) => opened(route, dialog))
			);
		} else {
			closed(route.sessionId);
		}
	}

	async function retire() {
		return Result.all(await Promise.all(Array.from(openings, dismiss))).map(() => undefined);
	}

	return { received, retire };
}

type DownloadState = 'Pending' | 'Cancelling' | 'Completed' | 'Cancelled' | 'Lost';

function settled(state: DownloadState) {
	return state !== 'Pending' && state !== 'Cancelling';
}

function transitionDownload(state: StateCell<DownloadState>, next: DownloadState) {
	if (!settled(state.get())) {
		state.set(next);
	}
}

function createDownload(
	connection: CdpConnection,
	downloadsDir: string,
	guid: string,
	suggestedFilename: string,
	state: StateCell<DownloadState>
): DriverDownload {
	const file = join(downloadsDir, guid);
	return {
		guid,
		suggestedFilename,
		source: {
			_tag: 'LocalFile',
			async path(cancel) {
				const ended = await state.waitUntil(settled, cancel, 'Read');
				return ended.andThen((value): Result<string, DriverError> =>
					value === 'Completed'
						? Result.ok(file)
						: value === 'Cancelled'
							? Result.err(refusedError('The browser download was cancelled.'))
							: Result.err(stoppedError('The browser download was lost.'))
				);
			}
		},
		async cancel() {
			if (state.get() === 'Pending') {
				transitionDownload(state, 'Cancelling');
				// PERF: The progress event confirms the cancel, so the command reply is not awaited.
				void connection.send({
					route: BROWSER_ROUTE,
					method: 'Browser.cancelDownload',
					params: { guid },
					cancel: NONE
				});
			}
			const confirmed = await state.waitUntil(
				settled,
				asSignal(AbortSignal.timeout(DOWNLOAD_CANCEL_TIMEOUT_MS)),
				'Rpc'
			);
			if (confirmed.isOk()) {
				return Result.ok();
			}
			transitionDownload(state, 'Pending');
			return Result.err(refusedError('Browser download cancellation was not confirmed.'));
		},
		async releaseSource() {
			// EDGE_CASE: A lost download leaves Chromium's partial file behind.
			return io(async () => {
				await Promise.all([rm(file, { force: true }), rm(file + '.crdownload', { force: true })]);
			});
		}
	};
}

// EDGE_CASE: Launched browsers only: the download behaviour is browser-wide.
export function createDownloads(connection: CdpConnection, downloadsDir: string) {
	const offers = feed<DriverDownload>('cdp.download');
	const pending = new Map<string, StateCell<DownloadState>>();

	function transition(guid: string, next: 'Completed' | 'Cancelled' | 'Lost') {
		const found = presence(pending, guid);
		if (found._tag === 'Present') {
			pending.delete(guid);
			transitionDownload(found.value, next);
		}
	}

	function lose() {
		for (const guid of pending.keys()) {
			transition(guid, 'Lost');
		}
	}

	function begin({ guid, suggestedFilename }: { guid: string; suggestedFilename: string }) {
		const state = createStateCell<DownloadState>('Pending');
		pending.set(guid, state);
		offers.publish(createDownload(connection, downloadsDir, guid, suggestedFilename, state));
	}

	function progress({ guid, state }: { guid: string; state: 'inProgress' | 'completed' | 'canceled' }) {
		if (state !== 'inProgress') {
			transition(guid, state === 'completed' ? 'Completed' : 'Cancelled');
		}
	}

	const unsubscribe = connection.subscribeEvents(({ route, method, params }) => {
		if (route._tag !== 'Browser') {
			return;
		}
		if (method === 'Browser.downloadWillBegin') {
			consumeEvent(method, decodeDownloadStart(params).map(begin));
		} else if (method === 'Browser.downloadProgress') {
			consumeEvent(method, decodeDownloadProgress(params).map(progress));
		}
	});
	const unsubscribeClose = connection.subscribeClose(lose);

	function enable(cancel: WaitCancel) {
		return connection.send({
			route: BROWSER_ROUTE,
			method: 'Browser.setDownloadBehavior',
			params: { behavior: 'allowAndName', downloadPath: downloadsDir, eventsEnabled: true },
			cancel
		});
	}

	function dispose() {
		unsubscribe();
		unsubscribeClose();
		lose();
		return Result.ok();
	}

	return { subscribe: offers.subscribe, enable, dispose };
}

type ChooserRouteState = 'Open' | 'Detached';

export function chooserHost(tab: Tab, uploadTransport: UploadTransport, cancel: WaitCancel): ChooserHost {
	const routes = new Map<ChooserRoute, () => void>();

	// EDGE_CASE: A browser that stopped responding reports no detach.
	function abandon() {
		for (const transition of routes.values()) {
			transition();
		}
	}
	if (cancel._tag === 'Signal') {
		const { signal } = cancel;
		signal.addEventListener('abort', abandon, { once: true });
		tab.stack.defer('stop watching the close deadline', () => {
			signal.removeEventListener('abort', abandon);
			return Result.ok();
		});
	}

	function chooserRoute({ route, detached }: FrameRoute): ChooserRoute {
		let state: ChooserRouteState = 'Open';
		const ended = Promise.withResolvers<void>();
		function transition() {
			if (state === 'Detached') {
				return;
			}
			state = 'Detached';
			routes.delete(opened);
			ended.resolve();
		}
		const opened: ChooserRoute = {
			send: (method, params) => tab.call(route, method, params, cancel),
			isOpen: () => state === 'Open',
			detached: ended.promise,
			onFileChooser(listener) {
				const unsubscribe = tab.events.subscribe((event) => {
					if (
						event.method === 'Page.fileChooserOpened' &&
						event.route._tag === 'Target' &&
						event.route.sessionId === route.sessionId
					) {
						listener(event.params);
					}
				});
				void ended.promise.then(unsubscribe);
			}
		};
		if (cancel._tag === 'Signal' && cancel.signal.aborted) {
			transition();
		} else {
			routes.set(opened, transition);
			void detached.then(transition);
		}
		return opened;
	}

	return {
		subscribeRoutes: (listener) => tab.subscribeRoutes((route) => listener(chooserRoute(route))),
		visitRoutes(visit) {
			for (const route of routes.keys()) {
				visit(route);
			}
		},
		generation: () => tab.generation(),
		uploadTransport,
		defer: (step, finalizer) => tab.stack.defer(step, finalizer)
	};
}

export async function readCursorIcon(
	tab: Tab,
	point: Point,
	cancel: WaitCancel = NONE
): Promise<Result<string, DriverError>> {
	const world = await tab.world(tab.mainFrame, cancel);
	if (world.isErr()) {
		return world;
	}
	return cursorIcon((source) => tab.evaluate(world.value, source), point);
}
