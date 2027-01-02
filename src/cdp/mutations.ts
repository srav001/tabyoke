import { Result } from 'better-result';

import { createCleanupStack } from '../core/cleanup.ts';
import type { CleanupStack } from '../core/cleanup.ts';
import type { PreparedFormField } from '../core/commands.ts';
import type { AgentOverlayPolicy, CursorPacing, ViewPolicy } from '../core/config.ts';
import { CRASH_RECOVERY_TIMEOUT_MS } from '../core/constants.ts';
import type { SavedSiteStatePayload } from '../core/control.ts';
import {
	NO_CLEANUP,
	decodeFileVerdict,
	decodePermissionState,
	notApplied,
	prepared,
	uncertain
} from '../core/driver-support.ts';
import type {
	AuthorizedUploadFiles,
	DriverCapabilities,
	PhysicalReply,
	PhysicalRequest,
	Point,
	PreparedUploadTarget,
	PreparedWrite,
	TravelResult,
	WriteAuthorizationCheck,
	WriteGate,
	UploadTransport,
	WriteTarget
} from '../core/driver.ts';
import type { RefusedError, DriverError } from '../core/errors.ts';
import { UnsupportedCapabilityError, attachmentOf, pageChangedError, refusedError } from '../core/errors.ts';
import type { JsonRecord } from '../core/format.ts';
import { isString } from '../core/guards.ts';
import type { CheckedClickRequest } from '../core/page.ts';
import { reportPrivateOperationFailure } from '../core/privacy.ts';
import { asSignal, awaitBounded, checkCancel, createStateCell } from '../core/signal.ts';
import type { WaitCancel } from '../core/signal.ts';
import { RENDERER_HELPERS_SOURCE } from '../generated/injected-sources.ts';
import type { PointerOutcome } from '../shared/browser-semantics.ts';
import { BROWSER_ROUTE } from './connection.ts';
import type { CdpConnection, TargetRoute } from './connection.ts';
import type { DocumentContext } from './document.ts';
import { chooserHost } from './events.ts';
import {
	assignFiles,
	checkedClickRef,
	chooserOwner,
	discard,
	encodeFiles,
	formOwner,
	inputOwner,
	MAKE_FILES,
	protocolRealm,
	RELEASE_RETAINED,
	releaseRetained,
	retainSelector,
	uploadTransportOffered
} from './input.ts';
import type {
	CursorStep,
	DocumentPort,
	FrameRealm,
	HeldObject,
	InputOwner,
	LeaseIdentity,
	Reply,
	Retained,
	Send
} from './input.ts';
import {
	consumeEvent,
	decodeEvaluation,
	decodeLifecycle,
	decodeNavigate,
	decodeRequestId,
	decodeScriptRegistration,
	decodeSession,
	decodeTarget,
	decodeTargetId
} from './protocol.ts';
import type { DocumentAuthority, DocumentRead } from './reads.ts';
import type { Tab } from './tab.ts';
import { prepareTravel, travel, travelTab } from './travel.ts';
import type { TravelTab } from './travel.ts';

type MediaOptions = Extract<PhysicalRequest, { _tag: 'Media' }>['options'];

export interface WritePage {
	readonly send: Send;
	readonly browser: Send;
	readonly target: JsonRecord;
	url(): string;
	readonly travel: { readonly tab: TravelTab; readonly read: DocumentRead };
	readonly arrival: DocumentAuthority['arrival'];
	readonly tab: DocumentAuthority['tab'];
	resize(viewport: Extract<PhysicalRequest, { _tag: 'Resize' }>['viewport']): Reply<void>;
	media(options: MediaOptions): Reply<void>;
	restoreSite(state: SavedSiteStatePayload, cleanup: CleanupStack, deadline: number): Reply<void>;
}

const CLIPBOARD = ['clipboard-read', 'clipboard-write'] as const;
const DRAG_EVENTS = ['dragEnter', 'dragOver', 'drop'] as const;
const STALE_PASTE = 'The prepared paste target is no longer focused.';

function readOrigin(url: string) {
	const parsed = URL.parse(url);
	return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
		? Result.ok(parsed.origin)
		: Result.err(refusedError('Clipboard permissions require a page with an HTTP or HTTPS origin.'));
}

async function focusedInput(frames: readonly FrameRealm[]): Reply<Retained> {
	for (const frame of frames) {
		const retained = await frame.retain(`(${RENDERER_HELPERS_SOURCE.focusedInput})()`);
		if (retained.isOk() ? retained.value._tag === 'Held' : !frame.detached()) {
			return retained;
		}
	}
	return Result.ok({ _tag: 'Missing' });
}

async function paste(object: HeldObject, files: AuthorizedUploadFiles) {
	const assigned = await assignFiles(object, files, STALE_PASTE, 'Any');
	if (assigned.isErr()) {
		return assigned;
	}
	const reply = await object.call(
		`(node, types) => (${RENDERER_HELPERS_SOURCE.pasteFiles})(node, types)`,
		files.files.map((file) => file.mimeType)
	);
	return reply.isErr() ? Result.err(uncertain(reply.error)) : decodeFileVerdict(reply.value, STALE_PASTE);
}

function dropScript(at: Point, modifiers: number, files: AuthorizedUploadFiles & { _tag: 'TransferredBytes' }) {
	return `(() => {
		const dom = window[Symbol.for('tabyoke.dom-walk')];
		const { element: target, localX, localY } = dom.piercePoint(${at.x}, ${at.y});
		if (!target) throw new Error('The drop target is unavailable.');
		const dataTransfer = new DataTransfer();
		for (const file of (${MAKE_FILES})(${JSON.stringify(encodeFiles(files.files))})) dataTransfer.items.add(file);
		const mods = ${modifiers};
		for (const type of ['dragenter', 'dragover', 'drop']) target.dispatchEvent(new DragEvent(type, {
			dataTransfer, bubbles: true, cancelable: true, composed: true,
			clientX: localX, clientY: localY, altKey: !!(mods & 1), ctrlKey: !!(mods & 2),
			metaKey: !!(mods & 4), shiftKey: !!(mods & 8)
		}));
	})()`;
}

function offered(
	request: PhysicalRequest,
	{ uploadTransport, permissionWrites, storageWrites }: DriverCapabilities
): Result<void, UnsupportedCapabilityError> {
	function withheld(capability: string, message: string) {
		return Result.err(new UnsupportedCapabilityError({ capability, message }));
	}
	switch (request._tag) {
		case 'Files':
		case 'ViewerFiles':
			return uploadTransportOffered(request.files, uploadTransport);
		case 'ClipboardAccess':
		case 'TemporaryClipboard':
			return permissionWrites === 'Owned'
				? Result.ok()
				: withheld(
						'clipboard permission writes',
						'This browser connection does not allow changing clipboard permissions.'
					);
		case 'RestoreSite':
			return storageWrites === 'Owned'
				? Result.ok()
				: withheld('site state writes', 'This browser connection does not allow restoring saved site state.');
		default:
			return Result.ok();
	}
}

export function documentWrites(
	port: DocumentPort,
	page: WritePage,
	input: InputOwner,
	capabilities: DriverCapabilities,
	lease: LeaseIdentity,
	scope: CleanupStack
) {
	const forms = formOwner(port, lease);

	async function reachBound(element: Parameters<(typeof forms)['bound']>[0], stop: AbortSignal) {
		const box = forms.bound(element);
		if (box.isErr()) {
			return Result.err(notApplied(box.error));
		}
		// EDGE_CASE: The page can navigate while the pointer glides to the box.
		const ready = (await input.reachElement(box.value, stop)).andThen(() => port.ready());
		return ready.isErr() ? Result.err(notApplied(ready.error)) : Result.ok(box.value);
	}

	function inputOperation<A>(
		target: WriteTarget,
		submit: (
			operation: ReturnType<InputOwner['operation']>,
			permit: Parameters<PreparedWrite<A>['submit']>[0]
		) => ReturnType<PreparedWrite<A>['submit']>,
		retention: 'Viewer' | 'Transient' = 'Transient'
	) {
		const operation = input.operation(lease.leaseId, retention);
		return prepared(target, port.ready, (permit) => submit(operation, permit), {
			_tag: 'Required',
			release: operation.release
		});
	}

	function pointer(target: WriteTarget, action: Extract<PhysicalRequest, { _tag: 'Pointer' }>['action']) {
		return inputOperation(target, (operation, permit) => operation.pointer(action, permit));
	}

	async function browserContext(signal: AbortSignal) {
		const info = await port.read(asSignal(signal), async () =>
			(await page.browser('Target.getTargetInfo', page.target)).andThen(decodeTarget)
		);
		if (info.isErr()) {
			return info;
		}
		const { browserContextId } = info.value;
		return browserContextId._tag === 'Present'
			? Result.ok({ browserContextId: browserContextId.value })
			: Result.err(
					new UnsupportedCapabilityError({
						capability: 'scoped clipboard permissions',
						message: 'This browser target does not support scoped clipboard permissions.'
					})
				);
	}

	async function setPermission(context: JsonRecord, name: string, setting: string): Reply<void> {
		const reply = await page.browser('Browser.setPermission', { ...context, permission: { name }, setting });
		return reply.map(discard);
	}

	async function prepareMutation<R extends PhysicalRequest>(
		target: WriteTarget,
		request: R,
		signal: AbortSignal
	): Promise<Result<PreparedWrite<PhysicalReply<R>>, DriverError>>;
	async function prepareMutation(
		target: WriteTarget,
		request: PhysicalRequest,
		signal: AbortSignal
	): Promise<Result<PreparedWrite<void | string | PointerOutcome | TravelResult>, DriverError>> {
		const cancel = asSignal(signal);
		const admitted = offered(request, capabilities).andThen(() => port.admit(target, cancel));
		if (admitted.isErr()) {
			return admitted;
		}
		switch (request._tag) {
			case 'Travel': {
				const { tab, read } = page.travel;
				return (await prepareTravel(tab, request.intent, read, signal)).map((destination) =>
					prepared(target, port.ready, (grant) => travel(tab, destination, grant, page.arrival))
				);
			}
			case 'Pointer':
				return Result.ok(pointer(target, request.action));
			case 'Drag':
				return Result.ok(
					inputOperation(target, (operation, grant) => operation.drag(request.start, request.moves, grant))
				);
			case 'Keyboard':
				return input
					.keys(request.action, request.text)
					.map((plan) => inputOperation(target, (operation, grant) => operation.keyboard(plan, grant)));
			case 'Field':
				return Result.ok(
					prepared(
						target,
						port.ready,
						async ({ signal: stop }) =>
							(await reachBound(request.field.element, stop)).andThenAsync(() =>
								forms.fill(request.field, stop)
							),
						NO_CLEANUP,
						request.field.check
					)
				);
			case 'Files':
				return Result.ok(
					prepared(target, port.ready, async ({ signal: stop }) =>
						(await reachBound(request.target, stop)).andThenAsync((box) =>
							assignFiles(
								box,
								request.files,
								'The retained file box cannot accept these files.',
								'Connected'
							)
						)
					)
				);
			case 'Tab':
				return page.tab(request.index).andThen(effect);
			case 'Resize':
				return effect(() => page.resize(request.viewport));
			case 'Media':
				return effect(() => page.media(request.options));
			case 'ClipboardAccess': {
				const context = await browserContext(signal);
				if (context.isErr()) {
					return context;
				}
				const { state } = request;
				return effect(() =>
					Result.gen(async function* () {
						// EDGE_CASE: As in the reference harness, every origin's permissions are cleared first.
						const cleared = await page.browser('Browser.resetPermissions', context.value);
						yield* cleared;
						if (state === 'reset') {
							return Result.ok();
						}
						const origin = yield* readOrigin(page.url());
						for (const name of CLIPBOARD) {
							yield* Result.await(setPermission({ ...context.value, origin }, name, state));
						}
						return Result.ok();
					})
				);
			}
			case 'TemporaryClipboard': {
				const origin = readOrigin(page.url());
				if (origin.isErr()) {
					return origin;
				}
				const owner = await browserContext(signal);
				if (owner.isErr()) {
					return owner;
				}
				const context = { ...owner.value, origin: origin.value };
				const state = await port.read(cancel, () =>
					port
						.frames()[0]
						.evaluate(
							"navigator.permissions.query({ name: 'clipboard-read' }).then((status) => status.state)"
						)
				);
				const previous = state.andThen(decodePermissionState);
				if (previous.isErr()) {
					return previous;
				}
				return scopedEffect((cleanup) =>
					Result.gen(async function* () {
						yield* Result.await(page.send('Page.bringToFront', {}));
						cleanup.defer('restore clipboard permission', () =>
							setPermission(context, CLIPBOARD[0], previous.value)
						);
						yield* Result.await(setPermission(context, CLIPBOARD[0], 'granted'));
						const text = yield* Result.await(port.frames()[0].evaluate('navigator.clipboard.readText()'));
						return isString(text) ? Result.ok(text) : Result.err(refusedError('Invalid clipboard text.'));
					})
				);
			}
			case 'RestoreSite':
				return scopedEffect((cleanup, deadline) => page.restoreSite(request.state, cleanup, deadline), {
					_tag: 'SiteState'
				});
			case 'ViewerInput':
				return Result.ok(
					inputOperation(target, (operation, grant) => operation.person(request.input, grant), 'Viewer')
				);
			case 'ViewerFiles': {
				const { destination, files } = request;
				if (destination._tag === 'Paste') {
					const focused = await port.read(cancel, () => focusedInput(port.frames()), RELEASE_RETAINED);
					if (focused.isErr()) {
						return focused;
					}
					const captured = focused.value;
					if (captured._tag === 'Missing') {
						return Result.err(refusedError('The focused frame is no longer available.'));
					}
					return Result.ok(
						prepared(
							target,
							port.ready,
							async (grant) => {
								const active = checkCancel(asSignal(grant.signal), 'Write');
								return active.isErr()
									? Result.err(notApplied(active.error))
									: paste(captured.object, files);
							},
							{ _tag: 'Required', release: () => releaseRetained(captured) }
						)
					);
				}
				return effect(async () => {
					const at = input.viewportPoint(destination.x, destination.y);
					if (files._tag === 'TransferredBytes') {
						const dropped = await port.frames()[0].evaluate(dropScript(at, destination.modifiers, files));
						return dropped.map(discard);
					}
					const data = {
						items: [],
						files: files.files.map((file) => file.stagedPath),
						dragOperationsMask: 1
					};
					for (const type of DRAG_EVENTS) {
						const sent = await page.send('Input.dispatchDragEvent', {
							...at,
							modifiers: destination.modifiers,
							type,
							data
						});
						if (sent.isErr()) {
							return Result.err(sent.error);
						}
					}
					return Result.ok();
				});
			}
		}

		function effect<A>(work: () => Reply<A>) {
			return Result.ok(prepared(target, port.ready, async () => (await work()).mapError(uncertain)));
		}

		function scopedEffect<A>(
			work: (cleanup: CleanupStack, deadline: number) => Reply<A>,
			check?: WriteAuthorizationCheck
		) {
			return Result.ok(
				prepared(
					target,
					port.ready,
					async ({ deadline }) => {
						const cleanup = createCleanupStack({ _tag: 'StderrOnly' });
						const primary = await work(cleanup, deadline);
						const closed = await cleanup.close();
						if (primary.isErr()) {
							return Result.err({ ...uncertain(primary.error), cleanup: attachmentOf(closed) });
						}
						return closed.isOk()
							? Result.ok(primary.value)
							: Result.err({ ...uncertain(closed.error), cleanup: attachmentOf(closed) });
					},
					NO_CLEANUP,
					check
				)
			);
		}
	}

	async function prepareForm(
		target: WriteTarget,
		mode: 'Strict' | 'Fallback',
		fields: readonly PreparedFormField[],
		signal: AbortSignal
	) {
		const admitted = port.admit(target, asSignal(signal));
		return admitted.isErr() ? admitted : forms.prepareForm(mode, fields, signal);
	}

	async function prepareUploadTarget(
		target: WriteTarget,
		point: Point,
		cancel: WaitCancel
	): Promise<Result<PreparedUploadTarget, DriverError>> {
		const admitted = port.admit(target, cancel);
		return admitted.isErr()
			? admitted
			: forms.prepareUploadTarget(point, cancel, () =>
					pointer(target, { _tag: 'Click', target: point, button: 'left', count: 1, modifiers: 0 })
				);
	}

	scope.defer('release retained input', () => input.release(lease.leaseId, { _tag: 'Document' }));
	return {
		prepareMutation,
		prepareForm,
		prepareUploadTarget,
		checkedClickRef: (target: WriteTarget, request: CheckedClickRequest, gate: WriteGate) =>
			checkedClickRef(port, input, lease.leaseId, target, request, gate)
	};
}

type Media = { readonly _tag: 'Unset' } | { readonly _tag: 'Set'; readonly params: JsonRecord };
type MediaEvent = { readonly _tag: 'Emulate'; readonly params: JsonRecord };

// EDGE_CASE: Emulated media is per renderer, so it is applied to every frame session of the tab.
function mediaOwner(tab: Tab) {
	const routes = new Map<TargetRoute, Promise<void>>();
	let media: Media = { _tag: 'Unset' };

	function transition({ params }: MediaEvent) {
		media = { _tag: 'Set', params };
	}

	async function apply(route: TargetRoute, detached: Promise<void>, params: JsonRecord): Reply<void> {
		const reply = await tab.call(route, 'Emulation.setEmulatedMedia', params);
		if (reply.isOk() || (await awaitBounded(detached, 0))._tag === 'Settled') {
			return Result.ok();
		}
		return Result.err(reply.error);
	}

	const unsubscribe = tab.subscribeRoutes(({ route, detached }) => {
		routes.set(route, detached);
		void detached.then(() => routes.delete(route));
		if (media._tag === 'Set') {
			void apply(route, detached, media.params).then((applied) => {
				if (applied.isErr()) {
					reportPrivateOperationFailure('emulate media in a new frame');
				}
			});
		}
	});
	tab.stack.defer('stop emulating media in new frames', () => {
		unsubscribe();
		return Result.ok();
	});

	return async function emulate({ colorScheme, reducedMotion }: MediaOptions): Reply<void> {
		const params = {
			features: [
				{ name: 'prefers-color-scheme', value: colorScheme },
				{ name: 'prefers-reduced-motion', value: reducedMotion }
			]
		};
		transition({ _tag: 'Emulate', params });
		const applied = await Promise.all(Array.from(routes, ([route, detached]) => apply(route, detached, params)));
		return Result.all(applied).map(() => tab.confirmMediaChange());
	};
}

function restorer(connection: CdpConnection, tab: Tab) {
	function closeTarget(targetId: string) {
		return tab.call(BROWSER_ROUTE, 'Target.closeTarget', { targetId });
	}

	async function acquire<A>(
		method: string,
		params: JsonRecord,
		cancel: WaitCancel,
		decode: (reply: JsonRecord) => Result<A, RefusedError>,
		release: (late: A) => Promise<Result<JsonRecord, DriverError>>
	) {
		const reply = await connection.sendAcquisition({
			route: BROWSER_ROUTE,
			method,
			params,
			cancel,
			cleanup: {
				_tag: 'Cleanup',
				release: async (late) => (await decode(late).andThenAsync(release)).map(discard)
			}
		});
		return reply.andThen(decode);
	}

	// EDGE_CASE: Local storage is writable only from a document of its origin.
	return function restoreSite(
		{ origin, cookies, localStorage }: SavedSiteStatePayload,
		cleanup: CleanupStack,
		deadline: number
	): Reply<void> {
		return Result.gen(async function* () {
			yield* Result.await(
				tab.call(BROWSER_ROUTE, 'Storage.setCookies', { cookies: cookies.map((cookie) => ({ ...cookie })) })
			);
			if (origin._tag !== 'Origin' || localStorage.length === 0) {
				return Result.ok();
			}
			const cancel = asSignal(
				AbortSignal.timeout(
					Math.ceil(Math.max(0, Math.min(CRASH_RECOVERY_TIMEOUT_MS, deadline - performance.now())))
				)
			);
			const { targetId } = yield* Result.await(
				acquire(
					'Target.createTarget',
					{ url: 'about:blank', background: true },
					cancel,
					decodeTargetId,
					(late) => closeTarget(late.targetId)
				)
			);
			cleanup.defer('close private site state page', async () => (await closeTarget(targetId)).map(discard));
			const { sessionId } = yield* Result.await(
				acquire('Target.attachToTarget', { targetId, flatten: true }, cancel, decodeSession, (late) =>
					tab.call(BROWSER_ROUTE, 'Target.detachFromTarget', { sessionId: late.sessionId })
				)
			);
			const route = { _tag: 'Target', sessionId } as const;
			const loaded = createStateCell<ReadonlySet<string>>(new Set());
			const unsubscribe = connection.subscribeTargetEvents(sessionId, (method, params) => {
				if (method === 'Page.lifecycleEvent') {
					consumeEvent(method, decodeLifecycle(params).map(arrive));
				} else if (method === 'Fetch.requestPaused') {
					consumeEvent(method, decodeRequestId(params).map(fulfill));
				}
			});
			function arrive({ name, loaderId }: { name: string; loaderId: string }) {
				if (name === 'DOMContentLoaded') {
					loaded.set(new Set(loaded.get()).add(loaderId));
				}
			}
			function fulfill({ requestId }: { requestId: string }) {
				const responseHeaders = [{ name: 'Content-Type', value: 'text/html' }];
				void tab.call(route, 'Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders });
			}
			cleanup.defer('stop private page events', () => {
				unsubscribe();
				return Result.ok();
			});
			yield* Result.await(tab.call(route, 'Fetch.enable', {}, cancel));
			yield* Result.await(tab.call(route, 'Page.enable', {}, cancel));
			yield* Result.await(tab.call(route, 'Page.setLifecycleEventsEnabled', { enabled: true }, cancel));
			yield* Result.await(tab.call(route, 'Runtime.runIfWaitingForDebugger', {}, cancel));
			const navigated = yield* Result.await(
				tab
					.call(route, 'Page.navigate', { url: origin.url }, cancel)
					.then((reply) => reply.andThen(decodeNavigate))
			);
			if (navigated._tag === 'Failed') {
				return Result.err(refusedError(navigated.message));
			}
			const unloaded = refusedError('The private site state page did not load.');
			if (navigated._tag !== 'Started' || navigated.loader._tag !== 'NewDocument') {
				return Result.err(unloaded);
			}
			const { id } = navigated.loader;
			const arrived = await loaded.waitUntil((loaders) => loaders.has(id), cancel, 'Write');
			if (arrived.isErr()) {
				return Result.err(unloaded);
			}
			const written = yield* Result.await(
				tab.call(
					route,
					'Runtime.evaluate',
					{ expression: `(${RENDERER_HELPERS_SOURCE.restoreLocalStorage})(${JSON.stringify(localStorage)})` },
					cancel
				)
			);
			const evaluation = yield* decodeEvaluation(written);
			return evaluation._tag === 'Returned'
				? Result.ok()
				: Result.err(refusedError('Chromium could not write the saved site storage.'));
		});
	};
}

export function mutationOwners(
	connection: CdpConnection,
	tab: Tab,
	pacing: CursorPacing,
	overlay: AgentOverlayPolicy,
	cursor: (step: CursorStep) => void,
	uploadTransport: UploadTransport,
	closing: WaitCancel,
	view: ViewPolicy
) {
	const input = inputOwner(
		{
			send: (method, params) => tab.call(tab.route, method, params),
			platform: process.platform,
			generation: () => tab.generation(),
			viewport: () => tab.publication.get().viewport,
			drag: { _tag: 'Protocol' }
		},
		pacing,
		overlay,
		cursor
	);
	return {
		input,
		chooser: chooserOwner(chooserHost(tab, uploadTransport, closing), view),
		media: mediaOwner(tab),
		restoreSite: restorer(connection, tab)
	};
}

export function documentMutations(
	{ tab, scope, capabilities, authority, lease, read }: DocumentContext,
	owners: ReturnType<typeof mutationOwners>
) {
	const generation = tab.generation();
	function send(method: string, params: JsonRecord) {
		return tab.call(tab.route, method, params);
	}

	function frameRealm(frameId: string): FrameRealm {
		const world = tab.currentWorld(frameId);
		if (world._tag === 'Absent') {
			return protocolRealm(
				() => Promise.resolve(Result.err(pageChangedError())),
				0,
				() => true
			);
		}
		const { key } = world.value;
		return protocolRealm(
			(method, params) => tab.call(key.route, method, params),
			key.contextId,
			() => {
				const now = tab.currentWorld(frameId);
				return now._tag === 'Absent' || now.value.key !== key;
			}
		);
	}

	const port: DocumentPort = {
		read,
		frames() {
			const [main, ...children] = tab.frameIds();
			const realms: [FrameRealm, ...FrameRealm[]] = [frameRealm(main)];
			for (const id of children) {
				if (tab.currentWorld(id)._tag === 'Present') {
					realms.push(frameRealm(id));
				}
			}
			return realms;
		},
		select: (selector) => retainSelector(frameRealm(tab.mainFrame), selector),
		admit: (target, cancel) =>
			checkCancel(cancel, 'Write')
				.andThen(authority.current)
				.andThen(() =>
					target.document.generation === generation ? Result.ok() : Result.err(pageChangedError())
				),
		ready: authority.current,
		witness() {
			const realm = frameRealm(tab.mainFrame);
			return () => (realm.detached() ? 'Replaced' : 'Current');
		},
		activationToken: () => tab.activationToken(),
		async register(source, resources) {
			const added = await tab.call(tab.route, 'Page.addScriptToEvaluateOnNewDocument', {
				source,
				runImmediately: true
			});
			return added.andThen(decodeScriptRegistration).map(({ identifier }) => {
				resources.defer('remove activation registration', async () =>
					(await tab.call(tab.route, 'Page.removeScriptToEvaluateOnNewDocument', { identifier })).map(discard)
				);
			});
		}
	};

	const page: WritePage = {
		send,
		browser: (method, params) => tab.call(BROWSER_ROUTE, method, params),
		target: { targetId: tab.targetId },
		url: () => tab.publication.get().url,
		travel: { tab: travelTab(tab, send), read },
		arrival: authority.arrival,
		tab: authority.tab,
		async resize(viewport) {
			const resized = await tab.call(tab.route, 'Emulation.setDeviceMetricsOverride', {
				...viewport,
				deviceScaleFactor: 1,
				mobile: false
			});
			return resized.map(() => tab.resize(viewport));
		},
		media: owners.media,
		restoreSite: owners.restoreSite
	};

	return {
		...documentWrites(port, page, owners.input, capabilities, lease, scope),
		agentOverlay: owners.input.agentOverlay,
		choosers: owners.chooser.feature(lease.leaseId, generation, authority.current)
	};
}
