import { Result } from 'better-result';

import { feed } from '../core/driver-support.ts';
import type { DriverError } from '../core/errors.ts';
import { presence } from '../core/guards.ts';
import type { DocumentId, DriverPublication, ViewportSize } from '../core/session-machine.ts';
import { EMPTY_ACTIVITY } from '../core/settle.ts';
import type { Activity } from '../core/settle.ts';
import { createStateCell } from '../core/signal.ts';
import type { CutoffState, NetworkEvent } from '../shared/browser-semantics.ts';
import { classifyCdpResourceType, initialNetworkState, networkTransition } from '../shared/browser-semantics.ts';
import type { Send } from './input.ts';
import type { Frame, SentRequest } from './protocol.ts';

export type NavigationEvent =
	| {
			readonly _tag: 'Started';
			readonly loader: string;
			readonly mode: 'Reload' | 'Other';
			readonly url: string;
	  }
	| { readonly _tag: 'Request'; readonly loader: string; readonly request: string }
	| { readonly _tag: 'Failed'; readonly request: string; readonly error: string }
	| { readonly _tag: 'Commit'; readonly loader: string }
	| { readonly _tag: 'Within'; readonly loader: string; readonly url: string }
	| { readonly _tag: 'Ready'; readonly loader: string }
	| { readonly _tag: 'Stopped' };

type Halt = { readonly _tag: 'None' } | { readonly _tag: 'Sent'; readonly done: Promise<Result<void, DriverError>> };
type HaltEvent =
	| Extract<Halt, { readonly _tag: 'Sent' }>
	| { readonly _tag: 'Failed'; readonly done: Promise<Result<void, DriverError>> }
	| { readonly _tag: 'Reset' };
const NO_HALT: Halt = { _tag: 'None' };
type Readiness = { readonly _tag: 'Loading' } | { readonly _tag: 'Ready'; readonly loader: string };
const LOADING: Readiness = { _tag: 'Loading' };

type Cutoff =
	| { readonly _tag: 'Idle' | 'Stopped' }
	| { readonly _tag: 'Armed'; readonly at: number; readonly handle: ReturnType<typeof setTimeout> };
type CutoffEvent =
	| { readonly _tag: 'Sync'; readonly cutoff: CutoffState; readonly now: number }
	| { readonly _tag: 'Expire' }
	| { readonly _tag: 'Shutdown' };

export function cutoffTimer(expired: () => void) {
	let state: Cutoff = { _tag: 'Idle' };
	function transition(event: CutoffEvent) {
		if (state._tag === 'Stopped' || (event._tag === 'Expire' && state._tag !== 'Armed')) {
			return;
		}
		if (state._tag === 'Armed') {
			if (event._tag === 'Sync' && event.cutoff._tag === 'Armed' && event.cutoff.at === state.at) {
				return;
			}
			clearTimeout(state.handle);
		}
		if (event._tag === 'Shutdown') {
			state = { _tag: 'Stopped' };
		} else if (event._tag === 'Expire') {
			state = { _tag: 'Idle' };
			expired();
		} else if (event.cutoff._tag === 'Idle') {
			state = event.cutoff;
		} else {
			const { at } = event.cutoff;
			const handle = setTimeout(() => transition({ _tag: 'Expire' }), Math.ceil(at - event.now));
			state = { _tag: 'Armed', at, handle };
		}
	}
	return { transition };
}

function addressOf({ url }: Frame) {
	// EDGE_CASE: The initial document of a paused popup reports an empty address until it commits.
	return url === '' ? 'about:blank' : url;
}

export interface TabStateParams {
	readonly viewport: ViewportSize;
	readonly sourceRevision: () => number;
	nextGeneration(): DocumentId;
	commit(): void;
	readonly send: Send;
}

export function createTabState(params: TabStateParams) {
	let mainFrame = '';
	let network = initialNetworkState(mainFrame, '');
	let publishedAt = Date.now();
	let sourceRevision = params.sourceRevision();
	let generation = params.nextGeneration();
	let activation = 0;
	const publication = createStateCell<DriverPublication>({
		url: 'about:blank',
		viewport: params.viewport,
		framePublication: 0
	});
	const activity = createStateCell<Activity>(EMPTY_ACTIVITY);
	const navigation = feed<NavigationEvent>('browser.navigation');
	let readiness: Readiness = LOADING;
	let halt = NO_HALT;
	const cutoff = cutoffTimer(() => apply({ _tag: 'ExpireCutoff' }));
	activity.subscribe((next) => next.navigation !== 'Provisional' && transitionHalt({ _tag: 'Reset' }));

	function publishFrameChange(viewport: ViewportSize) {
		publishedAt = Date.now();
		publication.update((prev) => ({ ...prev, viewport, framePublication: prev.framePublication + 1 }));
	}

	function apply(event: NetworkEvent) {
		const now = performance.now();
		const { next, directives } = networkTransition(network, event, now);
		network = next;
		cutoff.transition({ _tag: 'Sync', cutoff: next.cutoff, now });
		for (const directive of directives) {
			switch (directive._tag) {
				case 'PublishActivity':
					activity.set(directive.activity);
					break;
				case 'PublishUrl':
					publication.update((prev) => ({ ...prev, url: directive.url }));
					break;
				case 'FrameChanged':
					publishFrameChange(publication.get().viewport);
					break;
				case 'NewMainDocument': {
					generation = params.nextGeneration();
					sourceRevision = directive.sourceRevision;
					publishedAt = Date.now();
					const publish = publication.stageSet({
						...publication.get(),
						url: directive.url,
						framePublication: 0
					});
					const active = activity.stageSet({
						...EMPTY_ACTIVITY,
						at: now,
						count: directive.inflight,
						revision: directive.activityRev
					});
					const announcePublication = publish();
					const announceActivity = active();
					params.commit();
					if (announcePublication._tag === 'Changed') {
						announcePublication.notify();
					}
					if (announceActivity._tag === 'Changed') {
						announceActivity.notify();
					}
					break;
				}
			}
		}
	}

	function load(frameId: string) {
		return presence(network.loads, frameId);
	}

	function loader() {
		const main = load(mainFrame);
		return main._tag === 'Present' ? main.value.current : '';
	}

	function open(frame: Frame, seed: () => void) {
		mainFrame = frame.id;
		network = initialNetworkState(frame.id, frame.loaderId);
		seed();
		publication.set({ url: addressOf(frame), viewport: publication.get().viewport, framePublication: 0 });
	}

	function navigated(frame: Frame, type: 'Navigation' | 'BackForwardCacheRestore' = 'Navigation') {
		apply({
			_tag: 'FrameNavigated',
			frameId: frame.id,
			loaderId: frame.loaderId,
			url: addressOf(frame),
			sourceRevision: params.sourceRevision()
		});
		if (frame.id !== mainFrame) {
			return;
		}
		readiness = LOADING;
		navigation.publish({ _tag: 'Commit', loader: frame.loaderId });
		// EDGE_CASE: A back/forward cache restore is already loaded and sends no DOMContentLoaded.
		if (type === 'BackForwardCacheRestore') {
			ready(frame.loaderId);
		}
	}

	function ready(loaderId: string) {
		if (readiness._tag === 'Loading' || readiness.loader !== loaderId) {
			readiness = { _tag: 'Ready', loader: loaderId };
			navigation.publish({ _tag: 'Ready', loader: loaderId });
		}
	}

	function navigatedWithin(frameId: string, url: string) {
		apply({ _tag: 'NavigatedWithinDocument', frameId, url });
		if (frameId === mainFrame) {
			navigation.publish({ _tag: 'Within', loader: loader(), url });
		}
	}

	function lifecycle({ frameId, loaderId, name }: { frameId: string; loaderId: string; name: string }) {
		if (frameId === mainFrame && name === 'DOMContentLoaded') {
			ready(loaderId);
		}
	}

	// EDGE_CASE: Chromium sends no DOMContentLoaded for a document whose load a failed navigation interrupted.
	function stoppedLoading({ frameId }: { readonly frameId: string }) {
		if (frameId === mainFrame) {
			ready(loader());
		}
	}

	function startedNavigating(started: Record<'frameId' | 'loaderId' | 'navigationType' | 'url', string>) {
		if (started.frameId === mainFrame) {
			navigation.publish({
				_tag: 'Started',
				loader: started.loaderId,
				url: started.url,
				mode: started.navigationType.startsWith('reload') ? 'Reload' : 'Other'
			});
		}
	}

	// EDGE_CASE: Chromium holds every renderer command while a navigation has no response; only a stop releases them.
	function stopNavigation(): Promise<Result<void, DriverError>> {
		if (activity.get().navigation !== 'Provisional') {
			return Promise.resolve(Result.ok());
		}
		if (halt._tag === 'Sent') {
			return halt.done;
		}
		navigation.publish({ _tag: 'Stopped' });
		const done = params.send('Page.stopLoading', {}).then((reply) => reply.map(() => {}));
		transitionHalt({ _tag: 'Sent', done });
		void done.then((result) => result.isErr() && transitionHalt({ _tag: 'Failed', done }));
		return done;
	}

	function transitionHalt(event: HaltEvent) {
		if (event._tag === 'Sent') {
			halt = event;
		} else if (event._tag === 'Reset' || (halt._tag === 'Sent' && halt.done === event.done)) {
			halt = NO_HALT;
		}
	}

	function requested({ requestId, loaderId, frame, type }: SentRequest) {
		const frameId = frame._tag === 'Present' ? frame.value : mainFrame;
		if (type === 'Document' && frameId === mainFrame) {
			transitionHalt({ _tag: 'Reset' });
			if (frame._tag === 'Present') {
				navigation.publish({ _tag: 'Request', loader: loaderId, request: requestId });
			}
		}
		const resource = classifyCdpResourceType(type);
		if (resource._tag !== 'Ignored') {
			apply({
				_tag: 'RequestWillBeSent',
				requestId,
				resource,
				frameId,
				hasExplicitFrame: frame._tag === 'Present' ? 'Yes' : 'No',
				loaderId,
				sourceRevision: params.sourceRevision()
			});
		}
	}

	function responded(requestId: string, type: string, mimeType: string) {
		apply({ _tag: 'ResponseReceived', requestId, resource: classifyCdpResourceType(type), mimeType });
	}

	function finished(requestId: string) {
		apply({ _tag: 'LoadingFinished', requestId });
	}

	function failed(requestId: string, error: string) {
		navigation.publish({ _tag: 'Failed', request: requestId, error });
		apply({ _tag: 'LoadingFailed', requestId });
	}

	function resize(viewport: ViewportSize) {
		const current = publication.get().viewport;
		if (viewport.width !== current.width || viewport.height !== current.height) {
			publishFrameChange(viewport);
		}
	}

	function confirmMediaChange() {
		publishFrameChange(publication.get().viewport);
	}

	const members = {
		publication,
		activity,
		navigation,
		generation: () => generation,
		sourceRevision: () => sourceRevision,
		activationToken: () => ++activation,
		loader,
		stopNavigation,
		resize,
		confirmMediaChange
	};

	return {
		members,
		apply,
		mainFrame: () => mainFrame,
		load,
		publishedAt: () => publishedAt,
		open,
		navigated,
		navigatedWithin,
		lifecycle,
		stoppedLoading,
		startedNavigating,
		requested,
		responded,
		finished,
		failed,
		shutdown: () => cutoff.transition({ _tag: 'Shutdown' })
	};
}
