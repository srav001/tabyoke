import { Result } from 'better-result';

import { createCleanupStack } from '../core/cleanup.ts';
import type { CleanupStack } from '../core/cleanup.ts';
import { AX_TIMEOUT_MS, CONCEAL_WAIT_MS } from '../core/constants.ts';
import type { SavedSiteStatePayload, SiteCookie } from '../core/control.ts';
import { NONE, UNSUPPORTED, prepared, uncertain } from '../core/driver-support.ts';
import type {
	DocumentDriver,
	DriverCapabilities,
	DriverEvaluationContext,
	EvaluatorArgs,
	EvaluatorOp,
	Point,
	TravelResult
} from '../core/driver.ts';
import { attachAcquisitionCleanup, pageChangedError, refusedError } from '../core/errors.ts';
import type { CleanupFailedError, UnsupportedCapabilityError, DriverError } from '../core/errors.ts';
import type { JsonValue } from '../core/format.ts';
import { isFiniteNumber, isJsonArray, isList, isRecord, isString } from '../core/guards.ts';
import type { PageFunctionResult } from '../core/page-functions.ts';
import { decodeRendererReply } from '../core/renderer-reply.ts';
import { encodeDomQuietAfter, normalizeDomQuietWire } from '../core/settle.ts';
import type { StateCell, WaitCancel } from '../core/signal.ts';
import { asSignal, awaitBounded, checkCancel, signalOf, unlessCancelled } from '../core/signal.ts';
import { changesDocument, pageCall, RENDERER_HELPERS_SOURCE } from '../generated/injected-sources.ts';
import type {
	AxFallbackResult,
	AxFrameResult,
	LateReleasePolicy,
	NormalizedAxNode
} from '../shared/browser-semantics.ts';
import { createReadGate, extractAxItems, rankAxFrames, shouldSkipAxFallback } from '../shared/browser-semantics.ts';
import type { InputOwner } from './input.ts';
import type { FrameTree } from './protocol.ts';
import type { createTabState } from './tab-state.ts';

export interface DocumentAuthority {
	readonly current: () => Result<void, ReturnType<typeof pageChangedError>>;
	readonly arrival: () => Result<TravelResult['arrival'], ReturnType<typeof pageChangedError>>;
	readonly tab: (index: number) => Result<() => Promise<Result<string, DriverError>>, DriverError>;
	readonly retire: () => Promise<Result<void, CleanupFailedError>>;
}

export type DocumentRead = <A>(
	cancel: WaitCancel,
	work: (cancel: WaitCancel) => Promise<Result<A, DriverError>>,
	releaseLate?: LateReleasePolicy<A>
) => Promise<Result<A, DriverError>>;

export interface QuietRealm {
	evaluate(source: string): Promise<Result<JsonValue, DriverError>>;
	current(): boolean;
}

export interface ReadPort {
	readonly tab: Pick<
		ReturnType<typeof createTabState>['members'],
		'publication' | 'activity' | 'generation' | 'sourceRevision'
	>;
	readonly instrumentation: Result<void, UnsupportedCapabilityError>;
	readonly releaseStep: string;
	evaluate(source: string, cancel: WaitCancel): Promise<Result<JsonValue, DriverError>>;
	readonly stopNavigation: () => Promise<Result<void, DriverError>>;
	quietRealm(cancel: WaitCancel): Promise<Result<QuietRealm, DriverError>>;
	frameTree(): Promise<Result<FrameTree, DriverError>>;
	axTree(frameId: string): Promise<Result<readonly NormalizedAxNode[], DriverError>>;
	cookies(): Promise<Result<readonly SiteCookie[], DriverError>>;
	hover(point: Point, cancel: WaitCancel): Promise<Result<string, DriverError>>;
	capture(clip: Parameters<DocumentDriver['image']>[0], wanted: WaitCancel): Promise<Result<Uint8Array, DriverError>>;
	readonly concealment: InputOwner['concealment'];
}

type QuietWait =
	| { readonly _tag: 'Resolving'; readonly cancel: AbortController }
	| { readonly _tag: 'Waiting'; readonly realm: QuietRealm }
	| { readonly _tag: 'Answered' | 'Cancelled' };
type QuietEvent = { readonly _tag: 'Resolved'; readonly realm: QuietRealm } | { readonly _tag: 'Answered' | 'Cancel' };

const AX_UNAVAILABLE = { _tag: 'Unavailable' } as const;
const EMPTY_SITE: SavedSiteStatePayload = { origin: NONE, cookies: [], localStorage: [] };

function isStorageEntry(raw: JsonValue): raw is [string, string] {
	return isList(raw) && raw.length === 2 && isString(raw[0]) && isString(raw[1]);
}

export async function cursorIcon(
	evaluate: (source: string) => Promise<Result<JsonValue, DriverError>>,
	point: Point
): Promise<Result<string, DriverError>> {
	const icon = await evaluate(`(${RENDERER_HELPERS_SOURCE.hover})(${JSON.stringify(point)})`);
	return icon.andThen((value): Result<string, DriverError> =>
		isString(value) ? Result.ok(value) : Result.err(refusedError('The renderer returned an invalid cursor icon.'))
	);
}

export function documentReads(
	port: ReadPort,
	scope: CleanupStack,
	capabilities: DriverCapabilities,
	authority: Pick<DocumentAuthority, 'current' | 'retire'>
) {
	const { tab, instrumentation } = port;
	const generation = tab.generation();
	const gate = createReadGate({
		stop: { _tag: 'Navigation', fn: port.stopNavigation },
		retire: authority.retire,
		onLateError: { _tag: 'StderrOnly' }
	});
	let state: 'Live' | 'Disposed' = 'Live';
	function transition(next: 'Disposed') {
		state = next;
	}

	function ready() {
		return state === 'Live' ? authority.current() : Result.err(pageChangedError());
	}

	async function read<A>(
		cancel: WaitCancel,
		work: (cancel: WaitCancel) => Promise<Result<A, DriverError>>,
		releaseLate: LateReleasePolicy<A> = NONE
	): Promise<Result<A, DriverError>> {
		const current = ready();
		if (current.isErr()) {
			return current;
		}
		const result = await gate.run({
			phase: 'Read',
			signal: cancel,
			work: (signal) => work(asSignal(signal)),
			releaseLate
		});
		if (result.isOk() && ready().isErr()) {
			if (releaseLate._tag === 'Release') {
				const cleanup = createCleanupStack({ _tag: 'StderrOnly' });
				cleanup.defer(port.releaseStep, () => releaseLate.fn(result.value));
				return Result.err(attachAcquisitionCleanup(pageChangedError(), await cleanup.close()));
			}
			return Result.err(pageChangedError());
		}
		return result;
	}

	async function screenshot(clip: Parameters<ReadPort['capture']>[0], wanted: WaitCancel, cancel: WaitCancel) {
		const { concealment } = port;
		if (concealment._tag === 'Unsupported') {
			return port.capture(clip, wanted);
		}
		const held = concealment.operations.conceal();
		try {
			// EDGE_CASE: A dialog or a pending navigation holds the Conceal reply, so the capture waits only briefly.
			const concealed = await unlessCancelled(
				cancel,
				'Read',
				awaitBounded(held.painted, CONCEAL_WAIT_MS).then(() => Result.ok())
			);
			return await concealed.andThenAsync(() => port.capture(clip, wanted));
		} finally {
			held.reveal();
		}
	}

	function instrumentedRead<A>(
		cancel: WaitCancel,
		work: (cancel: WaitCancel) => Promise<Result<A, DriverError>>
	): Promise<Result<A, DriverError>> {
		return instrumentation.isErr() ? Promise.resolve(instrumentation) : read(cancel, work);
	}

	async function render<K extends EvaluatorOp>(op: K, args: EvaluatorArgs<K>, cancel: WaitCancel) {
		const raw = await port.evaluate(pageCall(op, args), cancel);
		return raw.andThen((value) => decodeRendererReply(op, value));
	}

	async function evaluate<K extends EvaluatorOp>(
		op: K,
		args: EvaluatorArgs<K>,
		ctx: DriverEvaluationContext
	): Promise<Result<PageFunctionResult<K>, DriverError>> {
		if (instrumentation.isErr()) {
			return instrumentation;
		}
		if (changesDocument(op, args)) {
			if (ctx._tag === 'Read') {
				return Result.err(refusedError('This read cannot modify the document.'));
			}
			const write = prepared(ctx.target, ready, async () =>
				(await render(op, args, asSignal(ctx.gate.signal))).mapError(uncertain)
			);
			return ctx.gate.runUnit({ ...ctx.unit, ...write });
		}
		return read(ctx._tag === 'Read' ? ctx.cancel : asSignal(ctx.gate.signal), (cancel) => render(op, args, cancel));
	}

	async function captureAx(
		request: Parameters<
			Extract<DocumentDriver['accessibility'], { _tag: 'Available' }>['operations']['capture']
		>[0],
		cancel: WaitCancel
	) {
		if (shouldSkipAxFallback(tab.publication.get().url)) {
			return Result.ok(AX_UNAVAILABLE);
		}
		const admitted = checkCancel(cancel, 'Read');
		if (admitted.isErr()) {
			return admitted;
		}
		const wait = asSignal(signalOf(cancel, AbortSignal.timeout(AX_TIMEOUT_MS)));
		async function capture(): Promise<Result<AxFallbackResult, DriverError>> {
			const tree = await port.frameTree();
			if (tree.isErr()) {
				return tree;
			}
			const wanted = checkCancel(wait, 'Read').andThen(ready);
			if (wanted.isErr()) {
				return wanted;
			}
			const ranked = rankAxFrames(tree.value, request);
			const slots = await Promise.all(
				ranked.frameIds.map(async (frameId): Promise<AxFrameResult> => {
					const nodes = await port.axTree(frameId);
					return nodes.isErr() ? AX_UNAVAILABLE : { _tag: 'Captured', nodes: nodes.value };
				})
			);
			return Result.ok(extractAxItems(slots, ranked.truncated));
		}
		// EDGE_CASE: Chromium cannot stop an AX capture; aborting a slow one in the read gate would close the tab.
		const result = await unlessCancelled(wait, 'Read', read(NONE, capture));
		return result.isErr() && result.error._tag === 'Aborted' && checkCancel(cancel, 'Read').isOk()
			? Result.ok(AX_UNAVAILABLE)
			: result;
	}

	function startQuiet(
		call: Parameters<DocumentDriver['startQuiet']>[0],
		cancel: WaitCancel
	): ReturnType<DocumentDriver['startQuiet']> {
		const token = call._tag === 'ProbeRevision' ? -1 : call.token;
		const admission = instrumentation.andThen(ready).andThen(() => checkCancel(cancel, 'Settle'));
		const args =
			call._tag === 'ProbeRevision'
				? [0]
				: [call.ms, encodeDomQuietAfter(call.after), call.limit, call.earliest, token];
		const resolving = new AbortController();
		let wait: QuietWait = { _tag: 'Resolving', cancel: resolving };
		function transition(event: QuietEvent) {
			if (wait._tag === 'Resolving' && event._tag === 'Cancel') {
				const { cancel: abort } = wait;
				wait = { _tag: 'Cancelled' };
				abort.abort('The quiet wait was cancelled.');
			} else if (wait._tag === 'Resolving' && event._tag === 'Resolved') {
				wait = { _tag: 'Waiting', realm: event.realm };
			} else if (wait._tag === 'Waiting' && event._tag !== 'Resolved') {
				wait = { _tag: event._tag === 'Answered' ? 'Answered' : 'Cancelled' };
			}
		}
		const result = admission.isErr()
			? Promise.resolve(admission)
			: start().then((reply) => reply.map(normalizeDomQuietWire));

		// EDGE_CASE: A commit is published before its document has a context.
		async function start(): Promise<Result<number | false, DriverError>> {
			const wanted = asSignal(signalOf(cancel, resolving.signal));
			const found = await port.quietRealm(wanted);
			const opened = found.andThen((value) => checkCancel(wanted, 'Settle').map(() => value));
			if (opened.isErr()) {
				return opened;
			}
			if (ready().isErr() || generation !== tab.generation()) {
				return Result.err(pageChangedError());
			}
			transition({ _tag: 'Resolved', realm: opened.value });
			const reply = await run(opened.value, args);
			if (reply.isOk()) {
				transition({ _tag: 'Answered' });
			}
			return reply;
		}

		async function run(
			target: QuietRealm,
			values: readonly (number | false)[]
		): Promise<Result<number | false, DriverError>> {
			const reply = await target.evaluate(pageCall('domQuiet', values));
			return reply.andThen((value): Result<number | false, DriverError> =>
				value === false || isFiniteNumber(value)
					? Result.ok(value)
					: Result.err(refusedError('The renderer returned an invalid quiet result.'))
			);
		}

		function sameRealm(target: QuietRealm) {
			return generation === tab.generation() && target.current();
		}

		return {
			token,
			result,
			physicallySettled: result.then(() => {}),
			cancelWait: instrumentation.isErr()
				? UNSUPPORTED
				: {
						_tag: 'Supported',
						async send(waitToken) {
							if (waitToken !== token) {
								return Result.ok();
							}
							const before = wait;
							transition({ _tag: 'Cancel' });
							if (before._tag !== 'Waiting' || !sameRealm(before.realm)) {
								return Result.ok();
							}
							const target = before.realm;
							const stopped = await run(target, [0, false, 0, 0, token]);
							return sameRealm(target) ? stopped.map(() => undefined) : Result.ok();
						}
					},
			retireLease: authority.retire
		};
	}

	function readSiteState(cancel: WaitCancel) {
		return instrumentedRead(cancel, async (scoped): Promise<Result<SavedSiteStatePayload, DriverError>> => {
			const local = await port.evaluate(`(${RENDERER_HELPERS_SOURCE.localSite})()`, scoped);
			if (local.isErr()) {
				return local;
			}
			const site = local.value;
			if (site === null) {
				return Result.ok(EMPTY_SITE);
			}
			if (
				!isRecord(site) ||
				!isString(site.origin) ||
				!isJsonArray(site.localStorage) ||
				!site.localStorage.every(isStorageEntry)
			) {
				return Result.err(refusedError('The renderer returned invalid site state.'));
			}
			const origin = URL.parse(site.origin);
			if (origin === null && site.origin !== 'null') {
				return Result.err(refusedError('The renderer returned an invalid site origin.'));
			}
			if (origin === null || (origin.protocol !== 'https:' && origin.protocol !== 'http:')) {
				return Result.ok(EMPTY_SITE);
			}
			const stored = await port.cookies();
			const { localStorage } = site;
			const { hostname } = origin;
			return stored.map((cookies) => ({
				origin: { _tag: 'Origin' as const, url: origin.origin },
				cookies: cookies.filter(({ domain }) => {
					const host = domain.replace(/^\./, '');
					return hostname === host || hostname.endsWith('.' + host);
				}),
				localStorage
			}));
		});
	}

	function subscribe<A>(cell: StateCell<A>, listener: (value: A) => void) {
		return cell.subscribe((value) => {
			if (ready().isOk()) {
				listener(value);
			}
		});
	}
	scope.defer('fence document lease', () => {
		transition('Disposed');
		return Result.ok();
	});

	const members = {
		capabilities,
		availability: 'Available',
		sourceRevision: tab.sourceRevision(),
		accessibility: { _tag: 'Available', operations: { capture: captureAx } },
		publication: () => tab.publication.get(),
		subscribePublication: (listener) => subscribe(tab.publication, listener),
		activityNow: () => tab.activity.get(),
		subscribeActivity: (listener) => subscribe(tab.activity, listener),
		evaluate,
		startQuiet,
		readSiteState,
		readClipboard: (cancel) =>
			instrumentedRead(cancel, async (scoped) => {
				const text = await port.evaluate('navigator.clipboard.readText()', scoped);
				return text.andThen((value): Result<string, DriverError> =>
					isString(value) ? Result.ok(value) : Result.err(refusedError('Invalid clipboard text.'))
				);
			}),
		hoverIcon: ({ x, y }, cancel) =>
			instrumentedRead(cancel, (scoped) => {
				const { width, height } = tab.publication.get().viewport;
				return port.hover({ x: x * width, y: y * height }, scoped);
			}),
		image: (clip, cancel) => read(cancel, (scoped) => screenshot(clip, NONE, scoped))
	} satisfies Partial<DocumentDriver>;

	return { ready, read, screenshot, members };
}
