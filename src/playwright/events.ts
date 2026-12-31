import { once } from 'node:events';
import type { Readable } from 'node:stream';

import { Result } from 'better-result';
import type { Dialog, Download } from 'playwright-core';

import type { DialogAudience } from '../cdp/events.ts';
import { decodeDialogClosed, decodeDialogOpening } from '../cdp/protocol.ts';
import type { DialogFrame } from '../cdp/protocol.ts';
import { DOWNLOAD_CANCEL_TIMEOUT_MS, PROMPT_DISMISS_TIMEOUT_MS } from '../core/constants.ts';
import { NONE, io, listen } from '../core/driver-support.ts';
import type { DriverDownload } from '../core/driver.ts';
import type { DriverError } from '../core/errors.ts';
import { pageChangedError, refusedError } from '../core/errors.ts';
import { reportPrivateOperationFailure } from '../core/privacy.ts';
import type { PromptDecision, PromptDispatchOutcome } from '../core/session-machine.ts';
import { awaitBounded } from '../core/signal.ts';
import { createReadGate } from '../shared/browser-semantics.ts';
import { listenProtocol } from './boundary.ts';
import type { Tab } from './tab.ts';

interface Opening {
	readonly dialog: Dialog;
	readonly kind: string;
	readonly done: PromiseWithResolvers<PromptDispatchOutcome>;
	wire: DialogFrame;
	status: 'Open' | 'Dispatching' | 'Retired';
}
type Openings =
	| { readonly _tag: 'Idle' }
	| { readonly _tag: 'Pending'; readonly kind: string; readonly frame: string }
	| { readonly _tag: 'Captured'; readonly entries: Set<Opening> };
type OpeningEvent =
	| { readonly _tag: 'ProtocolOpen'; readonly kind: string; readonly wire: DialogFrame }
	| { readonly _tag: 'ProtocolClose'; readonly wire: DialogFrame }
	| { readonly _tag: 'Capture'; readonly opening: Opening }
	| { readonly _tag: 'Claim'; readonly opening: Opening }
	| { readonly _tag: 'Retire'; readonly opening: Opening; readonly outcome: PromptDispatchOutcome };

const UNPAIRED = { _tag: 'Unpaired' } as const;

export function installDialogs(tab: Tab, audience: () => DialogAudience) {
	let openings: Openings = { _tag: 'Idle' };

	function transition(event: OpeningEvent) {
		switch (event._tag) {
			case 'ProtocolOpen':
				if (openings._tag === 'Captured') {
					if (event.wire._tag === 'Correlated') {
						let match: { _tag: 'None' | 'Many' } | { _tag: 'One'; opening: Opening } = { _tag: 'None' };
						for (const opening of openings.entries) {
							if (opening.wire._tag === 'Unpaired') {
								match = match._tag === 'None' ? { _tag: 'One', opening } : { _tag: 'Many' };
								if (match._tag === 'Many') {
									break;
								}
							}
						}
						if (match._tag === 'One' && match.opening.kind === event.kind) {
							match.opening.wire = event.wire;
						}
					}
				} else {
					openings =
						openings._tag === 'Idle' && event.wire._tag === 'Correlated'
							? { _tag: 'Pending', kind: event.kind, frame: event.wire.frame }
							: { _tag: 'Idle' };
				}
				break;
			case 'ProtocolClose':
				if (openings._tag === 'Captured') {
					if (event.wire._tag === 'Correlated') {
						for (const opening of openings.entries) {
							const { wire } = opening;
							if (wire._tag === 'Correlated' && wire.frame === event.wire.frame) {
								transition({ _tag: 'Retire', opening, outcome: { _tag: 'Consumed' } });
								break;
							}
						}
					}
				} else if (
					openings._tag === 'Pending' &&
					(event.wire._tag === 'Unpaired' || openings.frame === event.wire.frame)
				) {
					openings = { _tag: 'Idle' };
				}
				break;
			case 'Capture': {
				const { opening } = event;
				if (openings._tag === 'Captured') {
					openings.entries.add(opening);
				} else {
					if (openings._tag === 'Pending' && openings.kind === opening.kind) {
						opening.wire = { _tag: 'Correlated', frame: openings.frame };
					}
					openings = { _tag: 'Captured', entries: new Set([opening]) };
				}
				break;
			}
			case 'Claim':
				event.opening.status = 'Dispatching';
				break;
			case 'Retire': {
				const { opening, outcome } = event;
				opening.status = 'Retired';
				if (openings._tag === 'Captured') {
					openings.entries.delete(opening);
					if (openings.entries.size === 0) {
						openings = { _tag: 'Idle' };
					}
				}
				opening.done.resolve(outcome);
			}
		}
	}

	function claim(opening: Opening, decision: PromptDecision): Promise<PromptDispatchOutcome> {
		if (opening.status !== 'Open') {
			return Promise.resolve({ _tag: 'NotDispatched', error: pageChangedError() });
		}
		transition({ _tag: 'Claim', opening });
		const { dialog } = opening;
		void io(() =>
			decision._tag === 'Dismiss'
				? dialog.dismiss()
				: dialog.accept(decision.input._tag === 'Text' ? decision.input.text : undefined)
		).then((result) => {
			if (opening.status === 'Dispatching') {
				transition({
					_tag: 'Retire',
					opening,
					outcome: result.isOk()
						? { _tag: 'Consumed' }
						: {
								_tag: 'FailedAfterDispatch',
								error:
									opening.wire._tag === 'Unpaired'
										? refusedError('Playwright could not confirm the unpaired dialog was handled.')
										: result.error
							}
				});
			}
		});
		return opening.done.promise;
	}

	async function dispose(opening: Opening) {
		const { status } = opening;
		if (status === 'Retired') {
			return Result.ok();
		}
		if (tab.page.isClosed()) {
			transition({
				_tag: 'Retire',
				opening,
				outcome: { _tag: 'FailedAfterDispatch', error: pageChangedError() }
			});
			return Result.ok();
		}
		const joined = await awaitBounded(
			status === 'Dispatching' ? opening.done.promise : claim(opening, { _tag: 'Dismiss' }),
			PROMPT_DISMISS_TIMEOUT_MS
		);
		if (joined._tag === 'Settled') {
			return joined.value._tag === 'Consumed' || tab.page.isClosed()
				? Result.ok()
				: Result.err(joined.value.error);
		}
		const error = refusedError('Playwright did not confirm dialog retirement.');
		transition({ _tag: 'Retire', opening, outcome: { _tag: 'FailedAfterDispatch', error } });
		return Result.err(error);
	}

	function opened(dialog: Dialog) {
		const kind = dialog.type();
		const opening: Opening = {
			dialog,
			kind,
			done: Promise.withResolvers(),
			wire: UNPAIRED,
			status: 'Open'
		};
		transition({ _tag: 'Capture', opening });
		const to = audience();
		if (
			to._tag === 'Selected' &&
			(kind === 'alert' || kind === 'confirm' || kind === 'prompt' || kind === 'beforeunload')
		) {
			to.publish({
				prompt: { kind, address: to.address, message: dialog.message(), defaultValue: dialog.defaultValue() },
				async dispatch(decision) {
					return Result.ok(await claim(opening, decision));
				},
				retirement: { _tag: 'Watch', done: opening.done.promise.then(() => {}) }
			});
			return;
		}
		void dispose(opening).then((result) => {
			if (result.isErr()) {
				reportPrivateOperationFailure('dismiss unselected Playwright dialog');
			}
		});
	}

	listenProtocol(tab.stack, tab.cdp, 'Page.javascriptDialogOpening', decodeDialogOpening, ({ kind, wire }) =>
		transition({ _tag: 'ProtocolOpen', kind, wire })
	);
	listenProtocol(tab.stack, tab.cdp, 'Page.javascriptDialogClosed', decodeDialogClosed, ({ wire }) =>
		transition({ _tag: 'ProtocolClose', wire })
	);
	listen(tab.stack, tab.page, 'dialog', opened);

	return async function retire() {
		const pending = openings._tag === 'Captured' ? Array.from(openings.entries, dispose) : [];
		return Result.all(await Promise.all(pending)).map(() => undefined);
	};
}

type SourceState =
	| { readonly _tag: 'Pending' }
	| { readonly _tag: 'Opening'; readonly done: Promise<Result<Readable, DriverError>> }
	| { readonly _tag: 'Releasing'; readonly done: Promise<Result<void, DriverError>> };

export function createPlaywrightDownloadAdapter(download: Download, guid: string): DriverDownload {
	type Cancellation = { _tag: 'Idle' } | { _tag: 'Cancelling'; done: Promise<Result<void, DriverError>> };
	interface DownloadState {
		readonly source: SourceState;
		readonly cancellation: Cancellation;
	}
	let state: DownloadState = { source: { _tag: 'Pending' }, cancellation: { _tag: 'Idle' } };
	function transition(event: Exclude<SourceState, { _tag: 'Pending' }> | Exclude<Cancellation, { _tag: 'Idle' }>) {
		state = event._tag === 'Cancelling' ? { ...state, cancellation: event } : { ...state, source: event };
	}

	function cancel() {
		if (state.cancellation._tag === 'Cancelling') {
			return state.cancellation.done;
		}
		const done = awaitBounded(
			io(() => download.cancel()),
			DOWNLOAD_CANCEL_TIMEOUT_MS
		).then((outcome) =>
			outcome._tag === 'Settled'
				? outcome.value
				: Result.err(refusedError('Browser download cancellation was not confirmed.'))
		);
		transition({ _tag: 'Cancelling', done });
		return done;
	}

	function releaseSource() {
		if (state.source._tag === 'Releasing') {
			return state.source.done;
		}
		const previous = state.source;
		const done = Promise.resolve().then(release);
		transition({ _tag: 'Releasing', done });
		return done;

		async function release() {
			if (previous._tag === 'Opening') {
				const stream = await previous.done;
				if (stream.isOk()) {
					const stopped = await closeStream(stream.value);
					if (stopped.isErr()) {
						return stopped;
					}
				}
			}
			return io(() => download.delete());
		}
	}

	const read = createReadGate({ stop: NONE, retire: cancel, onLateError: { _tag: 'StderrOnly' } });
	return {
		guid,
		suggestedFilename: download.suggestedFilename(),
		cancel,
		releaseSource,
		source: {
			_tag: 'Stream',
			open(signal) {
				return read.run({
					phase: 'Read',
					signal,
					work() {
						if (state.source._tag !== 'Pending' || state.cancellation._tag !== 'Idle') {
							return Promise.resolve(
								Result.err(refusedError('The download source is no longer available.'))
							);
						}
						const done = io(() => download.createReadStream());
						transition({ _tag: 'Opening', done });
						return done;
					},
					releaseLate: NONE
				});
			}
		}
	};
}

async function closeStream(stream: Readable) {
	if (stream.closed) {
		return Result.ok();
	}
	return io(async () => {
		const closed = once(stream, 'close');
		stream.destroy();
		await closed;
	});
}
