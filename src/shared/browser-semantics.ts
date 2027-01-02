import { extname } from 'node:path';

import { Result } from 'better-result';

import {
	AX_MAX_FRAMES,
	AX_RAW_ITEM_CAP,
	AX_SKIPPED_ROLES,
	BROWSER_MAX_CONTENT_OUTPUT_BYTES,
	INLINE_DOWNLOAD_MAX_BYTES,
	INLINE_DOWNLOAD_MAX_ITEMS,
	LEASE_RETIRE_TIMEOUT_MS,
	LONG_POLL_CUTOFF_MS,
	MIME_TYPES,
	READ_GATE_ABORT_WAIT_MS
} from '../core/constants.ts';
import type { AbortPhase, CleanupStepFailure, DriverError, RefusedError, MoveError } from '../core/errors.ts';
import {
	cleanupOf,
	errorMessage,
	extractCleanupFailure,
	isDocumentReplaced,
	refusedError,
	stoppedFrom,
	abortedFrom
} from '../core/errors.ts';
import type { JsonValue } from '../core/format.ts';
import { isRecord, presence } from '../core/guards.ts';
import type { Presence } from '../core/guards.ts';
import { reportPrivateOperationFailure } from '../core/privacy.ts';
import type { DriverPublication } from '../core/session-machine.ts';
import type { Activity, NavigationPhase } from '../core/settle.ts';
import { EMPTY_ACTIVITY } from '../core/settle.ts';
import type { WaitCancel } from '../core/signal.ts';
import { awaitBounded, boundedStep, checkCancel } from '../core/signal.ts';

export type LateReleasePolicy<A> =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Release'; readonly fn: (value: A) => Promise<Result<void, DriverError>> };

type LateErrorReporter =
	| { readonly _tag: 'StderrOnly' }
	| { readonly _tag: 'Callback'; readonly fn: (step: string, error: DriverError) => void };

export interface ReadGate {
	run<A>(spec: {
		readonly phase: AbortPhase;
		readonly signal: WaitCancel;
		readonly work: (signal: AbortSignal) => Promise<Result<A, DriverError>>;
		readonly releaseLate: LateReleasePolicy<A>;
	}): Promise<Result<A, DriverError>>;
}

export type TrackedResourceClass =
	| { readonly _tag: 'BlockingDocument' }
	| { readonly _tag: 'BlockingScript' }
	| { readonly _tag: 'Timed' }
	| { readonly _tag: 'Ignored' };

type FrameLoad =
	| { readonly _tag: 'Committed'; readonly current: string }
	| {
			readonly _tag: 'Provisional';
			readonly current: string;
			readonly candidate: string;
			readonly requestId: string;
			readonly sourceRevision: number;
	  };

type TrackedRequest =
	| { readonly _tag: 'Timed'; readonly frame: string; readonly loader: string; readonly startedAt: number }
	| { readonly _tag: 'Blocking' | 'Streaming' | 'LongRunning'; readonly frame: string; readonly loader: string };

export type CutoffState = { readonly _tag: 'Idle' } | { readonly _tag: 'Armed'; readonly at: number };

interface NetworkState {
	readonly mainFrameId: string;
	readonly loads: ReadonlyMap<string, FrameLoad>;
	readonly requests: ReadonlyMap<string, TrackedRequest>;
	readonly inflight: number;
	readonly activityRev: number;
	readonly cutoff: CutoffState;
}

export type NetworkEvent =
	| {
			readonly _tag: 'RequestWillBeSent';
			readonly requestId: string;
			readonly frameId: string;
			readonly loaderId: string;
			readonly hasExplicitFrame: 'Yes' | 'No';
			readonly resource: Exclude<TrackedResourceClass, { readonly _tag: 'Ignored' }>;
			readonly sourceRevision: number;
	  }
	| {
			readonly _tag: 'ResponseReceived';
			readonly requestId: string;
			readonly resource: TrackedResourceClass;
			readonly mimeType: string;
	  }
	| { readonly _tag: 'LoadingFinished'; readonly requestId: string }
	| { readonly _tag: 'LoadingFailed'; readonly requestId: string }
	| { readonly _tag: 'ExpireCutoff' }
	| { readonly _tag: 'FrameAttached' }
	| { readonly _tag: 'FrameDetached'; readonly frameId: string }
	| {
			readonly _tag: 'FrameNavigated';
			readonly frameId: string;
			readonly loaderId: string;
			readonly url: string;
			readonly sourceRevision: number;
	  }
	| { readonly _tag: 'NavigatedWithinDocument'; readonly frameId: string; readonly url: string };

type NetworkDirective =
	| { readonly _tag: 'PublishActivity'; readonly activity: Activity }
	| { readonly _tag: 'PublishUrl'; readonly url: string }
	| { readonly _tag: 'FrameChanged' }
	| {
			readonly _tag: 'NewMainDocument';
			readonly url: string;
			readonly sourceRevision: number;
			readonly inflight: number;
			readonly activityRev: number;
	  };

interface NetworkTransitionResult {
	readonly next: NetworkState;
	readonly directives: readonly NetworkDirective[];
}

export type OpenerRef = { readonly _tag: 'None' } | { readonly _tag: 'Opener'; readonly tabId: string };

export interface HandoverCandidate {
	readonly tabId: string;
	readonly visibility: 'Public' | 'Private';
	readonly state: 'Live' | 'Retiring' | 'Closed';
}

type HandoverDecision =
	| { readonly _tag: 'SelectTab'; readonly tabId: string }
	| { readonly _tag: 'CloseSelection'; readonly reason: string };

export type AxRequest = { readonly _tag: 'Main' } | { readonly _tag: 'Child'; readonly urls: readonly string[] };

export interface FrameTreeNode {
	readonly id: string;
	readonly url: string;
	readonly childFrames: readonly FrameTreeNode[];
}

export interface NormalizedAxNode {
	readonly nodeId: string;
	readonly parentId: { readonly _tag: 'None' } | { readonly _tag: 'Parent'; readonly id: string };
	readonly ignored: boolean;
	readonly role: string;
	readonly name: string;
	readonly value: string;
}

export interface AxFallbackItem {
	readonly role: string;
	readonly name: string;
	readonly value: string;
}

export type AxFallbackResult =
	| { readonly _tag: 'Unavailable' }
	| {
			readonly _tag: 'Captured';
			readonly items: readonly AxFallbackItem[];
			readonly truncated: boolean;
	  };

type ActivationVerdict = { readonly _tag: 'Activated' } | { readonly _tag: 'NotActivated' };

export type PointerOutcome =
	| { readonly _tag: 'Activated' }
	| { readonly _tag: 'BlockedBeforeInput'; readonly reason: 'StaleOrChanged' | 'Disabled' | 'Obscured' }
	| { readonly _tag: 'OutcomeUnknown' };

export type DownloadLookupMode =
	| { readonly _tag: 'ListAll' }
	| { readonly _tag: 'Single'; readonly downloadId: string };

export type DownloadViewState =
	| { readonly _tag: 'Capturing' }
	| {
			readonly _tag: 'Completed';
			readonly path: string;
			readonly byteCount: number;
			readonly sha256: string;
			readonly mimeType: string;
			readonly content:
				| { readonly _tag: 'Text'; readonly text: string; readonly truncated: boolean }
				| { readonly _tag: 'Binary' };
	  }
	| { readonly _tag: 'Failed'; readonly error: MoveError }
	| { readonly _tag: 'Cancelled'; readonly reason: string };

interface DownloadFields {
	downloadId: string;
	capturedAt: string;
	suggestedFilename: string;
	state: Lowercase<DownloadViewState['_tag']>;
	mimeType: string | null;
	byteCount: number | null;
	sha256: string | null;
	error: string | null;
	text?: string;
	inspect?: string;
	content?: string;
	contentTruncated?: boolean;
}

export type DownloadEntry = Readonly<DownloadFields>;

export interface DownloadView {
	readonly downloadId: string;
	readonly capturedAt: string;
	readonly suggestedFilename: string;
	readonly state: DownloadViewState;
}

export type AxFrameResult =
	| { readonly _tag: 'Captured'; readonly nodes: readonly NormalizedAxNode[] }
	| { readonly _tag: 'Unavailable' };

export type SelectionWitness = 'Current' | 'Replaced';

type ReadRunState = 'Pending' | 'Aborted' | 'Delivered';

type ReadEvent<A> =
	| { readonly _tag: 'Abort'; readonly cause: unknown }
	| { readonly _tag: 'Reply'; readonly result: Result<A, DriverError> };

type AbandonedReadStop =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Navigation'; readonly fn: () => Promise<Result<void, DriverError>> };

export function createReadGate(params: {
	readonly stop: AbandonedReadStop;
	readonly retire: () => Promise<Result<void, DriverError>>;
	readonly abortWaitMs?: number;
	readonly onLateError: LateErrorReporter;
}): ReadGate {
	const { abortWaitMs = READ_GATE_ABORT_WAIT_MS, onLateError, retire, stop } = params;

	function run<A>(spec: {
		readonly phase: AbortPhase;
		readonly signal: WaitCancel;
		readonly work: (signal: AbortSignal) => Promise<Result<A, DriverError>>;
		readonly releaseLate: LateReleasePolicy<A>;
	}): Promise<Result<A, DriverError>> {
		const { phase, signal, work, releaseLate } = spec;
		const admitted = checkCancel(signal, phase);
		if (admitted.isErr()) {
			return Promise.resolve(admitted);
		}
		const completion = Promise.withResolvers<Result<A, DriverError>>();
		const released = Promise.withResolvers<void>();
		const controller = new AbortController();
		const failures: CleanupStepFailure[] = [];
		let state: ReadRunState = 'Pending';
		let detach = () => {};

		function report(step: string, error: DriverError) {
			if (onLateError._tag === 'StderrOnly') {
				reportPrivateOperationFailure(step);
				return;
			}
			try {
				void Promise.resolve(onLateError.fn(step, error)).catch(() => reportPrivateOperationFailure(step));
			} catch {
				reportPrivateOperationFailure(step);
			}
		}

		function cleanupFailed(step: string, error: DriverError) {
			failures.push({ step, kind: 'Error', error });
			report(step, error);
		}

		async function release(result: Result<A, DriverError>) {
			if (result.isErr()) {
				const cleanup = extractCleanupFailure(result.error);
				if (cleanup._tag === 'Failed') {
					failures.push(...cleanup.error.failures);
				}
				if (
					cleanup._tag === 'Failed' ||
					(result.error._tag !== 'Aborted' && !isDocumentReplaced(result.error))
				) {
					report('read-late-work', result.error);
				}
			} else if (releaseLate._tag === 'Release') {
				const outcome = Result.flatten(
					await Result.tryPromise({
						try: () => releaseLate.fn(result.value),
						catch: stoppedFrom
					})
				);
				if (outcome.isErr()) {
					cleanupFailed('read-late-release', outcome.error);
				}
			}
			released.resolve();
		}

		async function abandon(cause: unknown) {
			let waited = await awaitBounded(released.promise, abortWaitMs);
			if (waited._tag === 'TimedOut' && stop._tag === 'Navigation') {
				// EDGE_CASE: A read held by a navigation with no response answers once it is stopped.
				void stop.fn();
				waited = await awaitBounded(released.promise, abortWaitMs);
			}
			if (waited._tag === 'TimedOut') {
				await boundedStep('read-retire', LEASE_RETIRE_TIMEOUT_MS, retire, cleanupFailed);
			}
			completion.resolve(Result.err(abortedFrom(phase, cause, cleanupOf(failures.slice()))));
		}

		function transition(event: ReadEvent<A>) {
			if (event._tag === 'Abort') {
				if (state === 'Pending') {
					state = 'Aborted';
					detach();
					void abandon(event.cause);
					controller.abort(event.cause);
				}
			} else if (state === 'Pending') {
				state = 'Delivered';
				detach();
				completion.resolve(event.result);
			} else if (state === 'Aborted') {
				void release(event.result);
			}
		}

		if (signal._tag === 'Signal') {
			const source = signal.signal;
			const onAbort = () => transition({ _tag: 'Abort', cause: source.reason });
			source.addEventListener('abort', onAbort, { once: true });
			detach = () => source.removeEventListener('abort', onAbort);
		}
		void Result.tryPromise({ try: () => work(controller.signal), catch: stoppedFrom }).then((result) =>
			transition({ _tag: 'Reply', result: Result.flatten(result) })
		);
		return completion.promise;
	}

	return { run };
}

export function classifyCdpResourceType(rawType: string): TrackedResourceClass {
	switch (rawType) {
		case 'Document':
			return { _tag: 'BlockingDocument' };
		case 'Script':
			return { _tag: 'BlockingScript' };
		case 'Fetch':
		case 'XHR':
			return { _tag: 'Timed' };
		default:
			return { _tag: 'Ignored' };
	}
}

export function initialNetworkState(mainFrameId: string, initialLoaderId: string): NetworkState {
	return {
		mainFrameId,
		loads: new Map([[mainFrameId, { _tag: 'Committed', current: initialLoaderId }]]),
		requests: new Map(),
		inflight: 0,
		activityRev: 0,
		cutoff: { _tag: 'Idle' }
	};
}

function ownsLoader(load: Presence<FrameLoad>, loader: string): boolean {
	return (
		load._tag === 'Present' &&
		(load.value.current === loader || (load.value._tag === 'Provisional' && load.value.candidate === loader))
	);
}

function earlierCutoff(cutoff: CutoffState, at: number): CutoffState {
	return cutoff._tag === 'Idle' || at < cutoff.at ? { _tag: 'Armed', at } : cutoff;
}

function requestCutoff(requests: ReadonlyMap<string, TrackedRequest>): CutoffState {
	let cutoff: CutoffState = { _tag: 'Idle' };
	for (const request of requests.values()) {
		if (request._tag === 'Timed') {
			cutoff = earlierCutoff(cutoff, request.startedAt + LONG_POLL_CUTOFF_MS);
		}
	}
	return cutoff;
}

function writable<K, V>(current: ReadonlyMap<K, V>, original: ReadonlyMap<K, V>): Map<K, V> {
	if (current === original) {
		return new Map(original);
	}
	// SAFETY: A map other than the input is the copy this transition owns.
	return current as Map<K, V>;
}

export function networkTransition(state: NetworkState, event: NetworkEvent, now: number): NetworkTransitionResult {
	const { mainFrameId } = state;
	const directives: NetworkDirective[] = [];
	let { loads, requests, inflight, activityRev } = state;
	let cutoff = state.cutoff;

	function writeRequest(id: string, next: Presence<TrackedRequest>) {
		const map = writable(requests, state.requests);
		requests = map;
		const before = presence(map, id);
		inflight += blocks(next) - blocks(before);
		if (next._tag === 'Present') {
			map.set(id, next.value);
		} else {
			map.delete(id);
		}
		return before;
	}

	function editRequest(id: string, next: Presence<TrackedRequest>) {
		const before = writeRequest(id, next);
		if (next._tag === 'Present' && next.value._tag === 'Timed') {
			cutoff = earlierCutoff(cutoff, next.value.startedAt + LONG_POLL_CUTOFF_MS);
		} else if (
			cutoff._tag === 'Armed' &&
			before._tag === 'Present' &&
			before.value._tag === 'Timed' &&
			before.value.startedAt + LONG_POLL_CUTOFF_MS === cutoff.at
		) {
			cutoff = requestCutoff(requests);
		}
	}

	function blocks(request: Presence<TrackedRequest>): number {
		return Number(
			request._tag === 'Present' && (request.value._tag === 'Timed' || request.value._tag === 'Blocking')
		);
	}

	function navigation(): NavigationPhase {
		const load = presence(loads, mainFrameId);
		return load._tag === 'Present' && load.value._tag === 'Provisional' ? 'Provisional' : 'Committed';
	}

	function publishActivity(count = inflight) {
		directives.push({
			_tag: 'PublishActivity',
			activity: { ...EMPTY_ACTIVITY, at: now, count, revision: ++activityRev, navigation: navigation() }
		});
	}

	function updateFrameLoad(frame: string, next: Presence<FrameLoad>, scope: 'Frame' | 'MainDocument' = 'Frame') {
		const previous = navigation();
		const map = writable(loads, state.loads);
		loads = map;
		if (next._tag === 'Present') {
			map.set(frame, next.value);
		} else {
			map.delete(frame);
		}
		let frameEdit: 'Unchanged' | 'Pruned' = 'Unchanged';
		let frameInflight = inflight;
		cutoff = { _tag: 'Idle' };
		for (const [id, value] of requests) {
			const inFrame = value.frame === frame;
			const pruneFrame = inFrame && !ownsLoader(next, value.loader);
			if (pruneFrame || (!inFrame && scope === 'MainDocument')) {
				if (pruneFrame) {
					frameEdit = 'Pruned';
					frameInflight -= blocks({ _tag: 'Present', value });
				}
				writeRequest(id, { _tag: 'Absent' });
			} else if (value._tag === 'Timed') {
				cutoff = earlierCutoff(cutoff, value.startedAt + LONG_POLL_CUTOFF_MS);
			}
		}
		if (frameEdit === 'Pruned') {
			publishActivity(frameInflight);
		}
		if (navigation() !== previous) {
			publishActivity(frameInflight);
		}
	}

	switch (event._tag) {
		case 'RequestWillBeSent': {
			const { frameId: frame, requestId, resource, sourceRevision } = event;
			const before = presence(loads, frame);
			const current = before._tag === 'Present' ? before.value.current : '';
			const loader = event.hasExplicitFrame === 'Yes' ? event.loaderId : current;
			if (!ownsLoader(before, loader)) {
				if (resource._tag !== 'BlockingDocument' || loader.length === 0) {
					return { next: state, directives };
				}
				updateFrameLoad(frame, {
					_tag: 'Present',
					value: { _tag: 'Provisional', current, candidate: loader, requestId, sourceRevision }
				});
			}
			const prior = presence(requests, requestId);
			const startedAt = prior._tag === 'Present' && prior.value._tag === 'Timed' ? prior.value.startedAt : now;
			const request: TrackedRequest =
				resource._tag === 'Timed'
					? { _tag: 'Timed', frame, loader, startedAt }
					: { _tag: 'Blocking', frame, loader };
			editRequest(requestId, { _tag: 'Present', value: request });
			publishActivity();
			break;
		}
		case 'ResponseReceived': {
			if (event.resource._tag === 'Timed' && event.mimeType.toLowerCase() === 'text/event-stream') {
				const prior = presence(requests, event.requestId);
				if (prior._tag === 'Present' && prior.value._tag === 'Timed') {
					const { frame, loader } = prior.value;
					editRequest(event.requestId, { _tag: 'Present', value: { _tag: 'Streaming', frame, loader } });
					publishActivity();
				}
			}
			break;
		}
		case 'LoadingFailed':
		case 'LoadingFinished': {
			if (event._tag === 'LoadingFailed') {
				for (const [frame, load] of loads) {
					if (load._tag === 'Provisional' && load.requestId === event.requestId) {
						updateFrameLoad(frame, {
							_tag: 'Present',
							value: { _tag: 'Committed', current: load.current }
						});
					}
				}
			}
			if (presence(requests, event.requestId)._tag === 'Present') {
				editRequest(event.requestId, { _tag: 'Absent' });
				publishActivity();
			}
			break;
		}
		case 'ExpireCutoff': {
			const before = requests;
			cutoff = { _tag: 'Idle' };
			for (const [id, value] of before) {
				if (value._tag !== 'Timed') {
					continue;
				}
				const at = value.startedAt + LONG_POLL_CUTOFF_MS;
				if (at <= now) {
					writeRequest(id, {
						_tag: 'Present',
						value: { _tag: 'LongRunning', frame: value.frame, loader: value.loader }
					});
				} else {
					cutoff = earlierCutoff(cutoff, at);
				}
			}
			if (requests !== before) {
				publishActivity();
			}
			break;
		}
		case 'FrameAttached':
			return { next: state, directives: [{ _tag: 'FrameChanged' }] };
		case 'FrameDetached':
			updateFrameLoad(event.frameId, { _tag: 'Absent' });
			directives.push({ _tag: 'FrameChanged' });
			break;
		case 'FrameNavigated': {
			const { frameId, loaderId, url } = event;
			const before = presence(loads, frameId);
			if (frameId === mainFrameId && before._tag === 'Present' && before.value.current === loaderId) {
				return { next: state, directives: [{ _tag: 'PublishUrl', url }] };
			}
			const committed: FrameLoad = { _tag: 'Committed', current: loaderId };
			updateFrameLoad(
				frameId,
				{ _tag: 'Present', value: committed },
				frameId === mainFrameId ? 'MainDocument' : 'Frame'
			);
			if (frameId !== mainFrameId) {
				directives.push({ _tag: 'FrameChanged' });
				break;
			}
			const sourceRevision =
				before._tag === 'Present' && before.value._tag === 'Provisional' && before.value.candidate === loaderId
					? before.value.sourceRevision
					: event.sourceRevision;
			loads = new Map([[frameId, committed]]);
			directives.push({ _tag: 'NewMainDocument', url, sourceRevision, inflight, activityRev: ++activityRev });
			break;
		}
		case 'NavigatedWithinDocument':
			return {
				next: state,
				directives: [
					event.frameId === mainFrameId ? { _tag: 'PublishUrl', url: event.url } : { _tag: 'FrameChanged' }
				]
			};
	}

	return {
		next:
			loads === state.loads && requests === state.requests
				? state
				: {
						mainFrameId,
						loads,
						requests,
						cutoff,
						inflight,
						activityRev
					},
		directives
	};
}

export function selectHandoverTarget(params: {
	readonly closingTabId: string;
	readonly opener: OpenerRef;
	readonly candidates: readonly HandoverCandidate[];
}): HandoverDecision {
	const { candidates, closingTabId, opener } = params;
	let fallback: HandoverDecision = { _tag: 'CloseSelection', reason: 'No browser tabs are open.' };
	for (const { tabId, state, visibility } of candidates) {
		if (tabId === closingTabId || state !== 'Live' || visibility !== 'Public') {
			continue;
		}
		if (opener._tag === 'Opener' && tabId === opener.tabId) {
			return { _tag: 'SelectTab', tabId };
		}
		if (fallback._tag === 'CloseSelection') {
			fallback = { _tag: 'SelectTab', tabId };
		}
	}
	return fallback;
}

const AX_WHITESPACE = /\s+/g;
const AX_ROLE_FILTER = new Set<string>(AX_SKIPPED_ROLES);

export function shouldSkipAxFallback(rootUrl: string): boolean {
	return rootUrl === 'about:blank' || rootUrl.startsWith('chrome-error:');
}

interface RankedAxFrames {
	readonly frameIds: readonly string[];
	readonly truncated: boolean;
}

export function rankAxFrames(root: FrameTreeNode, request: AxRequest): RankedAxFrames {
	const wanted = new Set(request._tag === 'Child' ? request.urls : []);
	const priority: string[] = [];
	const other: string[] = [];
	const stack = [...root.childFrames].reverse();
	const topOrigin = URL.canParse(root.url) ? new URL(root.url).origin : '';
	while (stack.length > 0) {
		const child = stack.pop()!;
		const { url } = child;
		if (
			url === 'about:srcdoc' ||
			url === 'about:blank' ||
			(URL.canParse(url) && new URL(url).origin === topOrigin)
		) {
			(wanted.has(url) ? priority : other).push(child.id);
		}
		for (let i = child.childFrames.length - 1; i >= 0; i--) {
			stack.push(child.childFrames[i]!);
		}
	}
	const ordered = request._tag === 'Child' ? [...priority, ...other, root.id] : [root.id, ...other];
	return { frameIds: ordered.slice(0, AX_MAX_FRAMES), truncated: ordered.length > AX_MAX_FRAMES };
}

export function extractAxItems(selected: readonly AxFrameResult[], initialTruncated: boolean): AxFallbackResult {
	const items: AxFallbackItem[] = [];
	const perFrameCap = Math.floor(AX_RAW_ITEM_CAP / selected.length);
	let truncated = initialTruncated;
	for (const frame of selected) {
		if (frame._tag === 'Unavailable') {
			continue;
		}
		const ancestors = new Map<string, string>();
		let lastStatic = '';
		let frameCount = 0;
		for (const { ignored, parentId, role: rawRole, name, value, nodeId } of frame.nodes) {
			if (ignored) {
				continue;
			}
			const parent = parentId._tag === 'Parent' ? (ancestors.get(parentId.id) ?? '') : '';
			const role = rawRole.trim();
			const trimmedName = name.replace(AX_WHITESPACE, ' ').trim();
			const trimmedVal = value.replace(AX_WHITESPACE, ' ').trim();
			if (role.length === 0 || AX_ROLE_FILTER.has(role)) {
				ancestors.set(nodeId, parent);
				continue;
			}
			if (role === 'StaticText') {
				if (trimmedName.length === 0 || trimmedName === lastStatic || parent.includes(trimmedName)) {
					continue;
				}
				lastStatic = trimmedName;
			} else {
				ancestors.set(nodeId, trimmedName || parent);
				if (trimmedName.length === 0 && trimmedVal.length === 0) {
					continue;
				}
				lastStatic = '';
			}
			if (frameCount >= perFrameCap) {
				truncated = true;
				break;
			}
			items.push({ role, name, value });
			frameCount++;
		}
	}
	if (items.length === 0) {
		return { _tag: 'Unavailable' };
	}
	return { _tag: 'Captured', items, truncated };
}

export function sameDriverPublication(a: DriverPublication, b: DriverPublication): boolean {
	return (
		a.url === b.url &&
		a.framePublication === b.framePublication &&
		a.viewport.width === b.viewport.width &&
		a.viewport.height === b.viewport.height
	);
}

export function decodeActivationVerdict(raw: JsonValue | undefined): ActivationVerdict {
	return isRecord(raw) && raw._tag === 'Activated' ? { _tag: 'Activated' } : { _tag: 'NotActivated' };
}

export function resolveCheckedClickOutcome(params: {
	readonly dispatch: 'Dispatched' | 'Failed';
	readonly selection: SelectionWitness;
	readonly verdict: ActivationVerdict;
}): PointerOutcome {
	return params.dispatch === 'Dispatched' && params.selection === 'Current' && params.verdict._tag === 'Activated'
		? { _tag: 'Activated' }
		: { _tag: 'OutcomeUnknown' };
}

const STATE_NAMES = {
	Capturing: 'capturing',
	Completed: 'completed',
	Failed: 'failed',
	Cancelled: 'cancelled'
} as const satisfies { readonly [K in DownloadViewState['_tag']]: Lowercase<K> };
const INSPECT_DOWNLOAD = "Call browser_read({ mode: 'downloads', downloadId })";
export function formatDownloadsReply(params: {
	readonly mode: DownloadLookupMode;
	readonly items: readonly DownloadView[];
}): Result<{ readonly entries: readonly DownloadEntry[]; readonly output: string }, RefusedError> {
	const { mode, items } = params;
	if (mode._tag === 'Single' && items.length === 0) {
		return Result.err(refusedError('Unknown downloadId: ' + mode.downloadId));
	}

	const entries: DownloadFields[] = [];
	const inlined: DownloadFields[] = [];
	for (const { state, downloadId, capturedAt, suggestedFilename } of items) {
		const entry: DownloadFields = {
			downloadId,
			capturedAt,
			suggestedFilename,
			state: STATE_NAMES[state._tag],
			mimeType:
				state._tag === 'Completed'
					? state.mimeType
					: (MIME_TYPES[extname(suggestedFilename).toLowerCase()] ?? null),
			byteCount: state._tag === 'Completed' ? state.byteCount : null,
			sha256: state._tag === 'Completed' ? state.sha256 : null,
			error:
				state._tag === 'Failed' ? errorMessage(state.error) : state._tag === 'Cancelled' ? state.reason : null
		};
		if (state._tag === 'Completed' && state.content._tag === 'Text') {
			const { text, truncated } = state.content;
			if (mode._tag === 'Single') {
				entry.content = text;
				entry.contentTruncated = truncated;
			} else if (state.byteCount <= INLINE_DOWNLOAD_MAX_BYTES && inlined.length < INLINE_DOWNLOAD_MAX_ITEMS) {
				entry.text = text;
				inlined.push(entry);
			} else {
				entry.inspect = INSPECT_DOWNLOAD;
			}
		}
		entries.push(entry);
	}

	const [selected] = entries;
	for (;;) {
		const output = JSON.stringify({ entries }, null, 2);
		const excess = Buffer.byteLength(output) - BROWSER_MAX_CONTENT_OUTPUT_BYTES;
		if (excess <= 0) {
			return Result.ok({ entries, output: entries.length > 0 ? output : 'No downloads were captured.' });
		}
		if (mode._tag === 'Single' && selected?.content) {
			selected.content = selected.content.slice(0, Math.max(0, selected.content.length - excess)).toWellFormed();
			selected.contentTruncated = true;
			continue;
		}
		const last = inlined.pop();
		if (!last) {
			return Result.err(refusedError('Download details exceed the bounded browser-use output size.'));
		}
		delete last.text;
		last.inspect = INSPECT_DOWNLOAD;
	}
}
