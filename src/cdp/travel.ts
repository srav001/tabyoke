import { setTimeout as sleep } from 'node:timers/promises';

import { Result } from 'better-result';

import { NAVIGATION_RESPONSE_TIMEOUT_MS } from '../core/constants.ts';
import { notApplied, uncertain } from '../core/driver-support.ts';
import type { DispatchPermit, PhysicalWriteFailure, TravelResult } from '../core/driver.ts';
import type { DriverError, RefusedError } from '../core/errors.ts';
import { hostDefect, pageChangedError, refusedError } from '../core/errors.ts';
import { APP_LOAD_TIMEOUT_MS, APP_MISSING, noHistoryEntry } from '../core/page.ts';
import type { PhysicalTravelIntent } from '../core/page.ts';
import type { DriverPublication } from '../core/session-machine.ts';
import { asSignal, awaitBounded } from '../core/signal.ts';
import type { StateCell } from '../core/signal.ts';
import type { Send } from './input.ts';
import { decodeHistory, decodeNavigate } from './protocol.ts';
import type { DocumentRead } from './reads.ts';
import type { NavigationEvent } from './tab-state.ts';
import type { Tab } from './tab.ts';

const APP_RETRY_MS = 1_000;

export interface TravelTab extends Pick<Tab, 'mainFrame' | 'navigation' | 'loader' | 'stopNavigation'> {
	readonly publication: Pick<StateCell<DriverPublication>, 'get'>;
	readonly send: Send;
}

export function travelTab(tab: Omit<TravelTab, 'send'>, send: Send): TravelTab {
	return { ...tab, send };
}

async function history(tab: TravelTab) {
	return (await tab.send('Page.getNavigationHistory', {})).andThen(decodeHistory);
}

export type TravelDestination =
	| Exclude<PhysicalTravelIntent, { _tag: 'History' }>
	| {
			readonly _tag: 'History';
			readonly direction: 'back' | 'forward';
			readonly id: number;
			readonly url: string;
	  };

export async function prepareTravel(
	tab: TravelTab,
	intent: PhysicalTravelIntent,
	read: DocumentRead,
	signal: AbortSignal
): Promise<Result<TravelDestination, DriverError>> {
	if (intent._tag !== 'History') {
		return Result.ok(intent);
	}
	const result = await read(asSignal(signal), () => history(tab));
	return result.andThen((entries): Result<TravelDestination, DriverError> => {
		const next = entries[intent.direction];
		return next._tag === 'Absent'
			? Result.err(refusedError(noHistoryEntry(intent.direction)))
			: Result.ok({ _tag: 'History', direction: intent.direction, ...next.value });
	});
}

function answered(cause: DriverError): PhysicalWriteFailure {
	return { ...uncertain(cause), disposition: { _tag: 'Applied', units: { _tag: 'Single' } } };
}

// EDGE_CASE: The reference harness's travel errors are Playwright's, so the model reads the same words.
function travelError(destination: Exclude<TravelDestination, { _tag: 'Watched' }>, detail: string): RefusedError {
	const api =
		destination._tag === 'Address'
			? 'goto'
			: destination._tag === 'Reload'
				? 'reload'
				: destination.direction === 'back'
					? 'goBack'
					: 'goForward';
	const net = detail.startsWith('net::');
	const suffix = !net
		? ''
		: destination._tag === 'Address'
			? ` at ${destination.url}`
			: detail === 'net::ERR_ABORTED'
				? '; maybe frame was detached?'
				: '';
	const log =
		destination._tag === 'Address' ? `navigating to "${destination.url}", waiting` : 'waiting for navigation';
	return refusedError(`page.${api}: ${detail}${suffix}\nCall log:\n  - ${log} until "domcontentloaded"\n`);
}

function unanswered(error: DriverError): boolean {
	return error._tag === 'Refused' && /net::ERR_(?!ABORTED)/.test(error.message);
}

interface LoadErrors<E> {
	cause(error: E): DriverError;
	refused(error: RefusedError): E;
}

export async function watchedLoad<A, E>(
	load: (stop: AbortSignal) => Promise<Result<A, E>>,
	retry: (stop: AbortSignal) => Promise<Result<A, E>>,
	departed: AbortSignal,
	errors: LoadErrors<E>
): Promise<Result<A, E>> {
	const budget = new AbortController();
	const missing = Promise.withResolvers<Result<A, E>>();
	const timer = setTimeout(() => {
		budget.abort(APP_MISSING);
		missing.resolve(Result.err(errors.refused(refusedError(APP_MISSING))));
	}, APP_LOAD_TIMEOUT_MS);
	const stop = AbortSignal.any([departed, budget.signal]);
	async function attempts() {
		let loaded = await load(stop);
		while (loaded.isErr() && unanswered(errors.cause(loaded.error))) {
			await sleep(APP_RETRY_MS, undefined, { signal: stop }).catch(() => {});
			if (stop.aborted) {
				break;
			}
			loaded = await retry(stop);
		}
		return loaded;
	}
	try {
		return await Promise.race([attempts(), missing.promise]);
	} finally {
		clearTimeout(timer);
	}
}

type Arrival = () => Result<TravelResult['arrival'], ReturnType<typeof pageChangedError>>;
type Match =
	| { readonly _tag: 'Loader'; readonly id: string }
	| { readonly _tag: 'History' | 'Within'; readonly url: string };
type Witness = Extract<Match, { _tag: 'Loader' }> | { readonly _tag: 'Within'; readonly url: string };
type DocumentRequest = { readonly _tag: 'Unseen' } | { readonly _tag: 'Seen'; readonly id: string };
interface TravelState {
	readonly halt: 'None' | 'Stopped';
	readonly progress: Progress;
}
type Progress =
	| { readonly _tag: 'Buffering'; readonly events: NavigationEvent[] }
	| { readonly _tag: 'AwaitStart'; readonly url: string }
	| { readonly _tag: 'Matching'; readonly match: Match; readonly request: DocumentRequest }
	| { readonly _tag: 'AwaitReload' }
	| { readonly _tag: 'ReloadStarted'; readonly loader: string; readonly request: DocumentRequest }
	| { readonly _tag: 'Committed'; readonly loader: string }
	| { readonly _tag: 'Arrived'; readonly witness: Witness }
	| { readonly _tag: 'Rejected'; readonly error: DriverError };

export function travel(
	tab: TravelTab,
	destination: TravelDestination,
	permit: DispatchPermit,
	arrival: Arrival
): Promise<Result<TravelResult, PhysicalWriteFailure>> {
	if (destination._tag !== 'Watched') {
		return move(tab, destination, permit, arrival);
	}
	const { load, url } = destination;
	return watchedLoad(
		(signal) => move(tab, load, { ...permit, signal }, arrival),
		async (signal) => {
			const again = { _tag: 'Address', url, document: 'MayReuse' } as const;
			const loaded = await move(tab, again, { ...permit, signal }, arrival);
			return loaded.mapError((failure) =>
				failure.disposition._tag === 'NotApplied' ? answered(failure.cause) : failure
			);
		},
		permit.signal,
		{ cause: (failure) => failure.cause, refused: answered }
	);
}

async function move(
	tab: TravelTab,
	destination: Exclude<TravelDestination, { _tag: 'Watched' }>,
	permit: DispatchPermit,
	arrival: Arrival
): Promise<Result<TravelResult, PhysicalWriteFailure>> {
	function failed(cause: DriverError) {
		return Result.err(answered(cause));
	}
	function lost(cause: DriverError) {
		return Result.err(uncertain(cause));
	}
	const previousLoader = tab.loader();
	const previousUrl = tab.publication.get().url;
	const settled = Promise.withResolvers<void>();
	const rejected: Progress = { _tag: 'Rejected', error: pageChangedError() };
	let state: TravelState = {
		halt: 'None',
		progress:
			destination._tag === 'Reload'
				? { _tag: 'AwaitReload' }
				: destination._tag === 'History'
					? { _tag: 'AwaitStart', url: destination.url }
					: { _tag: 'Buffering', events: [] }
	};
	function current() {
		return state.progress;
	}

	function reduce(state: Progress, event: NavigationEvent): Progress {
		switch (state._tag) {
			case 'Buffering':
				state.events.push(event);
				return state;
			case 'AwaitStart':
				return event._tag === 'Started'
					? { _tag: 'Matching', match: { _tag: 'History', url: state.url }, request: { _tag: 'Unseen' } }
					: state;
			case 'AwaitReload':
				if (event._tag === 'Started') {
					return event.mode === 'Reload' && event.url === previousUrl && event.loader !== previousLoader
						? { _tag: 'ReloadStarted', loader: event.loader, request: { _tag: 'Unseen' } }
						: rejected;
				}
				return event._tag === 'Commit' || event._tag === 'Within' ? rejected : state;
			case 'ReloadStarted':
				switch (event._tag) {
					case 'Started':
						return event.loader === state.loader ? state : rejected;
					case 'Within':
						return rejected;
					case 'Commit':
						return event.loader === state.loader ? { _tag: 'Committed', loader: state.loader } : rejected;
					case 'Request':
						return event.loader === state.loader
							? { ...state, request: { _tag: 'Seen', id: event.request } }
							: state;
					case 'Failed':
						return isFailureOf(state.request, event)
							? { _tag: 'Rejected', error: refused(event.error) }
							: state;
					default:
						return state;
				}
			case 'Matching': {
				const { match, request } = state;
				if (event._tag === 'Request' && match._tag === 'History' && event.loader !== previousLoader) {
					return { ...state, request: { _tag: 'Seen', id: event.request } };
				}
				if (isFailureOf(request, event)) {
					return { _tag: 'Rejected', error: refused(event.error) };
				}
				if (
					event._tag === 'Commit' &&
					((match._tag === 'Loader' && match.id === event.loader) ||
						(match._tag === 'History' && event.loader !== previousLoader))
				) {
					return { _tag: 'Committed', loader: event.loader };
				}
				return event._tag === 'Within' &&
					match._tag !== 'Loader' &&
					event.url === match.url &&
					event.loader === previousLoader
					? { _tag: 'Arrived', witness: { _tag: 'Within', url: event.url } }
					: state;
			}
			case 'Committed':
				if (event._tag === 'Ready' && event.loader === state.loader) {
					return { _tag: 'Arrived', witness: { _tag: 'Loader', id: state.loader } };
				}
				return competing(event, state.loader) ? rejected : state;
			case 'Arrived':
				return state.witness._tag === 'Loader' && competing(event, state.witness.id) ? rejected : state;
			case 'Rejected':
				return state;
		}
	}
	// EDGE_CASE: Chromium names a failed document request by id only.
	function isFailureOf(
		request: DocumentRequest,
		event: NavigationEvent
	): event is Extract<NavigationEvent, { _tag: 'Failed' }> {
		return event._tag === 'Failed' && request._tag === 'Seen' && request.id === event.request;
	}
	function competing(event: NavigationEvent, loader: string) {
		return (
			(event._tag === 'Started' || event._tag === 'Commit' || event._tag === 'Within') && event.loader !== loader
		);
	}
	function transition(
		event: NavigationEvent | { readonly _tag: 'Match'; readonly match: Match } | { readonly _tag: 'Replied' }
	) {
		if (event._tag === 'Stopped') {
			state = { ...state, halt: 'Stopped' };
			return;
		}
		const before = current();
		let next: Progress;
		if (event._tag === 'Match') {
			next =
				before._tag === 'Buffering'
					? before.events.reduce<Progress>(reduce, {
							_tag: 'Matching',
							match: event.match,
							request: { _tag: 'Unseen' }
						})
					: before;
		} else if (event._tag === 'Replied') {
			// EDGE_CASE: Chromium reports a main-frame navigation before it answers, so without one only child frames move.
			next =
				before._tag === 'AwaitStart'
					? { _tag: 'Arrived', witness: { _tag: 'Within', url: previousUrl } }
					: before;
		} else {
			next = reduce(before, event);
		}
		state = { ...state, progress: next };
		if (next._tag === 'Arrived' || next._tag === 'Rejected') {
			settled.resolve();
		}
	}
	// EDGE_CASE: Chromium fails a stopped navigation with the ERR_ABORTED a dismissed beforeunload gives.
	function refused(message: string) {
		return refusedError(
			message === 'net::ERR_ABORTED' && state.halt === 'Stopped'
				? 'The navigation was stopped before the server answered; the previous page is shown.'
				: travelError(destination, message).message
		);
	}
	function stop() {
		void tab.stopNavigation();
	}
	async function arrive(): Promise<Result<void, PhysicalWriteFailure>> {
		if (destination._tag === 'Address') {
			const reply = (await tab.send('Page.navigate', { url: destination.url })).andThen(decodeNavigate);
			if (reply.isErr()) {
				return lost(reply.error);
			}
			const navigation = reply.value;
			if (navigation._tag === 'Download') {
				return failed(travelError(destination, 'Download is starting'));
			}
			if (navigation._tag === 'Failed') {
				const error = refused(navigation.message);
				return navigation.dispatched === 'No' ? Result.err(notApplied(error)) : failed(error);
			}
			if (navigation.frameId !== tab.mainFrame) {
				return failed(pageChangedError());
			}
			const { loader } = navigation;
			const match: Match =
				loader._tag === 'SameDocument'
					? { _tag: 'Within', url: destination.url }
					: { _tag: 'Loader', id: loader.id };
			if (destination.document === 'New' && match._tag === 'Within') {
				return failed(refusedError('Chromium did not load a new document.'));
			}
			transition({ _tag: 'Match', match });
		} else {
			const reply = await (destination._tag === 'Reload'
				? tab.send('Page.reload', { loaderId: previousLoader, ignoreCache: false })
				: tab.send('Page.navigateToHistoryEntry', { entryId: destination.id }));
			if (reply.isErr()) {
				return lost(reply.error);
			}
			transition({ _tag: 'Replied' });
		}
		await settled.promise;
		return Result.ok();
	}
	permit.signal.addEventListener('abort', stop, { once: true });
	const detach = tab.navigation.subscribe(transition);
	try {
		const waited = await awaitBounded(arrive(), NAVIGATION_RESPONSE_TIMEOUT_MS);
		if (waited._tag === 'Rejected') {
			return lost(hostDefect(waited.cause));
		}
		if (waited._tag === 'TimedOut') {
			// EDGE_CASE: As with page.goto in the reference harness, the wait gives up and the load goes on.
			return failed(travelError(destination, `Timeout ${NAVIGATION_RESPONSE_TIMEOUT_MS}ms exceeded.`));
		}
		if (waited.value.isErr()) {
			return Result.err(waited.value.error);
		}
		if (destination._tag === 'History' && current()._tag === 'Arrived') {
			const verified = await history(tab);
			if (verified.isErr()) {
				return lost(verified.error);
			}
			if (verified.value.current.id !== destination.id) {
				return failed(pageChangedError());
			}
		}
		const final = current();
		if (final._tag !== 'Arrived') {
			return failed(final._tag === 'Rejected' ? final.error : pageChangedError());
		}
		const { witness } = final;
		if (
			witness._tag === 'Loader'
				? tab.loader() !== witness.id
				: tab.loader() !== previousLoader || tab.publication.get().url !== witness.url
		) {
			return failed(pageChangedError());
		}
		return arrival()
			.map((value): TravelResult => ({ movement: 'moved', arrival: value }))
			.mapError(answered);
	} finally {
		permit.signal.removeEventListener('abort', stop);
		detach();
	}
}
