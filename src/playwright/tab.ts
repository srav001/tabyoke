import { Result } from 'better-result';
import type { CDPSession, ConsoleMessage, Frame, Page, Request, Response } from 'playwright-core';

import { bootstrapSource } from '../cdp/input.ts';
import type { Send } from '../cdp/input.ts';
import {
	decodeContextCreated,
	decodeContextDestroyed,
	decodeFrameId,
	decodeFrameNavigated,
	decodeFrameTree,
	decodeLayoutMetrics,
	decodeLifecycle,
	decodeLoadingFailed,
	decodeRequest,
	decodeRequestId,
	decodeResponse,
	decodeStartedNavigating,
	decodeWithinDocument
} from '../cdp/protocol.ts';
import type { Frame as ProtocolFrame, SentRequest } from '../cdp/protocol.ts';
import { createTabState } from '../cdp/tab-state.ts';
import type { CleanupStack } from '../core/cleanup.ts';
import { createCleanupStack } from '../core/cleanup.ts';
import { feed, io, listen, taskGroup } from '../core/driver-support.ts';
import type { DriverAcquireContext, DriverDiagnostic } from '../core/driver.ts';
import type { CleanupFailedError, CleanupStepFailure, DriverError } from '../core/errors.ts';
import { cleanupOf, pageChangedError } from '../core/errors.ts';
import { presence } from '../core/guards.ts';
import type { Presence } from '../core/guards.ts';
import type { DocumentId } from '../core/session-machine.ts';
import { asSignal, createStateCell, invokeObserver, unlessCancelled } from '../core/signal.ts';
import type { WaitCancel } from '../core/signal.ts';
import type { OpenerRef, TrackedResourceClass } from '../shared/browser-semantics.ts';
import { classifyCdpResourceType } from '../shared/browser-semantics.ts';
import { detachSession, listenProtocol, protocolEvents } from './boundary.ts';
import { sessionSend } from './input.ts';

export type TabOrigin = { readonly _tag: 'Borrowed' } | { readonly _tag: 'Owned'; readonly opener: OpenerRef };

export interface TabHooks {
	nextGeneration(): DocumentId;
	commit(): void;
	diagnostic(event: DriverDiagnostic): void;
}

type Realm = { readonly _tag: 'Missing' | 'Closed' } | { readonly _tag: 'Live'; readonly id: string };
type RealmEvent =
	| { readonly _tag: 'Created' | 'Destroyed'; readonly id: string }
	| { readonly _tag: 'Cleared' }
	| { readonly _tag: 'Close' };

export function executionRealm() {
	const state = createStateCell<Realm>({ _tag: 'Missing' });
	function current() {
		return state.get();
	}
	// EDGE_CASE: Realms are compared by identity, so each loss needs a fresh object.
	function transition(event: RealmEvent) {
		const realm = state.get();
		if (realm._tag === 'Closed') {
			return;
		}
		if (event._tag === 'Close') {
			state.set({ _tag: 'Closed' });
		} else if (event._tag === 'Created') {
			state.set({ _tag: 'Live', id: event.id });
		} else if (event._tag === 'Cleared' || (realm._tag === 'Live' && realm.id === event.id)) {
			state.set({ _tag: 'Missing' });
		}
	}
	// EDGE_CASE: A commit is published before its document has a context.
	async function live(cancel: WaitCancel) {
		const found = await state.waitUntil((realm) => realm._tag !== 'Missing', cancel, 'Settle');
		return found.andThen((realm): Result<Extract<Realm, { _tag: 'Live' }>, DriverError> =>
			realm._tag === 'Live' ? Result.ok(realm) : Result.err(pageChangedError())
		);
	}
	return { current, live, transition };
}

export interface FrameRoute {
	readonly cdp: CDPSession;
	readonly lifetime: CleanupStack;
	readonly detached: Promise<void>;
	state(): 'Open' | 'Retiring' | 'Detached';
	retire(reason: 'Scope' | 'FrameDetached'): Promise<Result<void, CleanupFailedError>>;
}

type ChildRoute =
	| { readonly _tag: 'Idle' | 'Attaching' | 'Retired' }
	| { readonly _tag: 'Live'; readonly route: FrameRoute };
type ChildNavigation =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Request'; readonly id: string; readonly url: string };
interface Child {
	readonly id: string;
	readonly frame: Frame;
	route: ChildRoute;
	navigation: ChildNavigation;
}
interface ChildRequest {
	readonly id: string;
	readonly resource: TrackedResourceClass;
}
const CHILD_RESOURCES = new Map<string, TrackedResourceClass>();
for (const type of ['Document', 'Script', 'XHR', 'Fetch']) {
	CHILD_RESOURCES.set(type.toLowerCase(), classifyCdpResourceType(type));
}

function frameRoute(cdp: CDPSession, lifetime: CleanupStack, page: Page): FrameRoute {
	let state: ReturnType<FrameRoute['state']> = 'Open';
	const detached = Promise.withResolvers<void>();
	function transition(event: 'Scope' | 'FrameDetached' | 'Detach') {
		if (event === 'Detach') {
			state = 'Detached';
		} else if (state === 'Open') {
			state = 'Retiring';
		}
		if (event !== 'Scope') {
			detached.resolve();
		}
	}
	listen(lifetime, protocolEvents(cdp), 'close', () => transition('Detach'));
	// EDGE_CASE: A closed page takes its frame sessions with it, even before their close events arrive.
	listen(lifetime, page, 'close', () => transition('Detach'));
	if (page.isClosed()) {
		transition('Detach');
	}
	return {
		cdp,
		lifetime,
		detached: detached.promise,
		state: () => state,
		async retire(reason) {
			transition(reason);
			const result = await lifetime.close();
			if (result.isOk()) {
				transition('Detach');
			}
			return result;
		}
	};
}

// EDGE_CASE: A borrowed page's navigation belongs to its caller, so nothing here stops it.
function leaveNavigation(): Promise<Result<void, DriverError>> {
	return Promise.resolve(Result.ok());
}

export interface Tab extends Readonly<ReturnType<typeof createTabState>['members']> {
	readonly page: Page;
	readonly cdp: CDPSession;
	readonly origin: TabOrigin;
	readonly stack: CleanupStack;
	subscribeRoutes(listener: (route: FrameRoute) => void): () => void;
	visitRoutes(visit: (route: FrameRoute) => void): void;
	readonly mainFrame: string;
	readonly publishedAt: () => number;
	realm(): Realm;
	liveRealm: ReturnType<typeof executionRealm>['live'];
}

export async function prepareTab(
	page: Page,
	cdp: CDPSession,
	origin: TabOrigin,
	stack: CleanupStack,
	ctx: DriverAcquireContext,
	hooks: TabHooks,
	init: 'Context' | 'Page' | 'Inherited',
	admit: () => Result<void, DriverError>,
	signal: AbortSignal
): Promise<Result<Tab, DriverError>> {
	type Bootstrap = { _tag: 'Buffering'; events: (() => void)[] } | { _tag: 'Live' | 'Closed' };
	let bootstrap: Bootstrap = { _tag: 'Buffering', events: [] };
	function buffered<A>(receive: (value: A) => void) {
		return (value: A) => schedule(() => receive(value));
	}
	function schedule(event: () => void) {
		if (bootstrap._tag === 'Buffering') {
			bootstrap.events.push(event);
		} else if (bootstrap._tag === 'Live') {
			event();
		}
	}
	listenProtocol(stack, cdp, 'Page.frameNavigated', decodeFrameNavigated, buffered(onFrame));
	listenProtocol(stack, cdp, 'Page.navigatedWithinDocument', decodeWithinDocument, buffered(onWithin));
	listen(stack, protocolEvents(cdp), 'Page.frameResized', buffered(onResized));
	listenProtocol(stack, cdp, 'Network.requestWillBeSent', decodeRequest, buffered(onRequest));
	listenProtocol(
		stack,
		cdp,
		'Network.responseReceived',
		decodeResponse,
		buffered((reply) => tabState.responded(reply.requestId, reply.type, reply.mimeType))
	);
	listenProtocol(
		stack,
		cdp,
		'Network.loadingFinished',
		decodeRequestId,
		buffered(({ requestId }) => tabState.finished(requestId))
	);
	listenProtocol(
		stack,
		cdp,
		'Network.loadingFailed',
		decodeLoadingFailed,
		buffered(({ requestId, errorText }) => tabState.failed(requestId, errorText))
	);
	listen(stack, page, 'frameattached', buffered(ensureChild));
	listen(stack, page, 'framenavigated', (frame: Frame) => {
		const url = frame.url();
		schedule(() => childNavigated(frame, url));
	});
	listen(stack, page, 'framedetached', buffered(childDetached));
	listen(stack, page, 'request', buffered(childStarted));
	listen(
		stack,
		page,
		'requestfinished',
		buffered((request: Request) => childEnded(request, 'LoadingFinished'))
	);
	listen(
		stack,
		page,
		'requestfailed',
		buffered((request: Request) => childEnded(request, 'LoadingFailed'))
	);
	listen(stack, page, 'response', buffered(childResponse));

	const send = sessionSend(cdp);
	// EDGE_CASE: A crashed page its caller keeps open never answers these.
	const initial = await unlessCancelled(
		asSignal(signal),
		'Acquire',
		Result.gen(async function* () {
			yield* Result.await(
				io(async () => {
					await Promise.all([cdp.send('Page.enable'), cdp.send('Network.enable')]);
					await cdp.send('Page.setLifecycleEventsEnabled', { enabled: true });
				})
			);
			const size = page.viewportSize();
			const viewport = size === null ? yield* Result.await(nativeViewport(send)) : size;
			const tree = yield* Result.await(send('Page.getFrameTree', {}));
			const main = yield* decodeFrameTree(tree);
			return Result.ok({ main, viewport });
		})
	);
	if (initial.isErr()) {
		return initial;
	}
	const { main } = initial.value;
	const tabState = createTabState({
		viewport: initial.value.viewport,
		sourceRevision: () => ctx.sourceRevision(),
		nextGeneration: () => hooks.nextGeneration(),
		commit: () => hooks.commit(),
		send
	});
	tabState.open(main, () => {});
	const realm = executionRealm();
	const routes = feed<FrameRoute>('playwright.frame-routes');
	const mainRoute = frameRoute(cdp, stack, page);
	const children = new Map<Frame, Child>();
	const childRequests = new WeakMap<Request, ChildRequest>();
	const childFailures: CleanupStepFailure[] = [];
	const childWork = taskGroup((error) => {
		childFailures.push({ step: 'settle child frame route', kind: 'Error', error });
	});
	let childRouting: 'Inactive' | 'Active' = 'Inactive';
	let sequence = 0;
	const tab = {
		page,
		cdp,
		origin,
		stack,
		...tabState.members,
		stopNavigation: origin._tag === 'Owned' ? tabState.members.stopNavigation : leaveNavigation,
		mainFrame: main.id,
		publishedAt: tabState.publishedAt,
		subscribeRoutes(listener: (route: FrameRoute) => void) {
			const detach = routes.subscribe(listener);
			tab.visitRoutes(listener);
			return detach;
		},
		visitRoutes(visit: (route: FrameRoute) => void) {
			if (mainRoute.state() === 'Open') {
				visit(mainRoute);
			}
			for (const child of children.values()) {
				if (child.route._tag === 'Live') {
					visit(child.route.route);
				}
			}
		},
		realm: realm.current,
		liveRealm: realm.live
	};
	listenProtocol(stack, cdp, 'Page.lifecycleEvent', decodeLifecycle, tabState.lifecycle);
	listenProtocol(stack, cdp, 'Page.frameStoppedLoading', decodeFrameId, tabState.stoppedLoading);
	listenProtocol(stack, cdp, 'Page.frameStartedNavigating', decodeStartedNavigating, tabState.startedNavigating);
	let sizing = Promise.resolve();
	function onResized() {
		const viewport = page.viewportSize();
		if (viewport !== null) {
			tab.resize(viewport);
			return;
		}
		sizing = sizing.then(async () => {
			const measured = await nativeViewport(send);
			if (measured.isOk() && page.viewportSize() === null) {
				tab.resize(measured.value);
			}
		});
	}
	stack.defer('join viewport measurements', async () => {
		await sizing;
		return Result.ok();
	});

	function onFrame({ frame, type }: { frame: ProtocolFrame; type: 'Navigation' | 'BackForwardCacheRestore' }) {
		if (frame.id === main.id) {
			tabState.navigated(frame, type);
		}
	}
	function onWithin({ frameId, url }: { frameId: string; url: string }) {
		if (frameId === main.id) {
			tabState.navigatedWithin(frameId, url);
		}
	}
	function onRequest(sent: SentRequest) {
		if (sent.frame._tag === 'Absent' || sent.frame.value === main.id) {
			tabState.requested(sent);
		}
	}

	async function closeRoute(route: FrameRoute, reason: 'Scope' | 'FrameDetached' = 'Scope') {
		const result = await route.retire(reason);
		if (result.isErr()) {
			childFailures.push(...result.error.failures);
		}
	}

	type ChildEvent =
		| { _tag: 'Attach' | 'Failed' | 'Scope' | 'FrameDetached' }
		| { _tag: 'Attached' | 'Lost'; route: FrameRoute }
		| Extract<ChildNavigation, { _tag: 'Request' }>;
	function transitionChild(child: Child, event: ChildEvent) {
		const previous = child.route;
		switch (event._tag) {
			case 'Request':
				child.navigation = event;
				break;
			case 'Attach':
				if (previous._tag === 'Idle' && childRouting === 'Active') {
					child.route = { _tag: 'Attaching' };
					void childWork.track(attach(child));
				}
				break;
			case 'Attached':
				if (previous._tag === 'Attaching') {
					child.route = { _tag: 'Live', route: event.route };
					routes.publish(event.route);
				}
				break;
			case 'Failed':
				if (previous._tag === 'Attaching') {
					child.route = { _tag: 'Idle' };
				}
				break;
			case 'Lost':
				if (previous._tag === 'Live' && previous.route === event.route) {
					child.route = { _tag: 'Idle' };
					void childWork.track(closeRoute(event.route));
					transitionChild(child, { _tag: 'Attach' });
				}
				break;
			case 'Scope':
			case 'FrameDetached':
				child.route = { _tag: 'Retired' };
				if (previous._tag === 'Live') {
					void childWork.track(closeRoute(previous.route, event._tag));
				}
		}
	}

	async function attach(child: Child) {
		const { frame } = child;
		const made = await io(() => page.context().newCDPSession(frame));
		if (made.isErr()) {
			transitionChild(child, { _tag: 'Failed' });
			return;
		}
		const lifetime = createCleanupStack({ _tag: 'StderrOnly' });
		const route = frameRoute(made.value, lifetime, page);
		lifetime.defer('detach child frame session', async () =>
			route.state() === 'Detached' ? Result.ok() : detachSession(route.cdp)
		);
		listen(lifetime, protocolEvents(route.cdp), 'close', () => transitionChild(child, { _tag: 'Lost', route }));
		if (child.route._tag === 'Attaching') {
			const enabled = await io(() => route.cdp.send('Page.enable'));
			if (enabled.isOk() && route.state() === 'Open' && child.route._tag === 'Attaching') {
				transitionChild(child, { _tag: 'Attached', route });
				return;
			}
		}
		transitionChild(child, { _tag: 'Failed' });
		await closeRoute(route);
	}

	function routeChildren(event: 'Start' | 'Stop') {
		childRouting = event === 'Start' ? 'Active' : 'Inactive';
		for (const child of children.values()) {
			transitionChild(child, { _tag: event === 'Start' ? 'Attach' : 'Scope' });
		}
	}
	stack.defer('retire child frame sessions', async () => {
		routeChildren('Stop');
		await childWork.drain();
		const cleanup = cleanupOf(childFailures);
		return cleanup._tag === 'Failed' ? Result.err(cleanup.error) : Result.ok();
	});

	function ensureChild(frame: Frame): { _tag: 'Child'; value: Child } | { _tag: 'Untracked' } {
		if (frame === page.mainFrame() || frame.isDetached()) {
			return { _tag: 'Untracked' };
		}
		const prior = presence(children, frame);
		if (prior._tag === 'Present') {
			return { _tag: 'Child', value: prior.value };
		}
		const id = 'child-' + ++sequence;
		const child: Child = { id, frame, route: { _tag: 'Idle' }, navigation: { _tag: 'None' } };
		children.set(frame, child);
		tabState.navigated({ id, loaderId: id, url: frame.url() });
		return { _tag: 'Child', value: child };
	}

	function childNavigated(frame: Frame, url: string) {
		const slot = ensureChild(frame);
		if (slot._tag === 'Untracked') {
			return;
		}
		const child = slot.value;
		const { id, navigation: request } = child;
		const load = tabState.load(id);
		if (
			load._tag === 'Present' &&
			load.value._tag === 'Provisional' &&
			request._tag === 'Request' &&
			request.id === load.value.requestId &&
			request.url === url.split('#', 1)[0]
		) {
			tabState.navigated({ id, loaderId: load.value.candidate, url });
		} else {
			tabState.apply({ _tag: 'NavigatedWithinDocument', frameId: id, url });
		}
		if (child.route._tag !== 'Live') {
			transitionChild(child, { _tag: 'Attach' });
			return;
		}
		const { route } = child.route;
		// EDGE_CASE: Playwright 1.50 does not report session closure when Chromium swaps out the target.
		const probe = io(() => route.cdp.send('Page.getFrameTree')).then((valid) => {
			if (valid.isErr()) {
				transitionChild(child, { _tag: 'Lost', route });
			}
		});
		void childWork.track(probe);
	}
	function childDetached(frame: Frame) {
		const child = presence(children, frame);
		if (child._tag === 'Present') {
			transitionChild(child.value, { _tag: 'FrameDetached' });
			children.delete(frame);
			tabState.apply({ _tag: 'FrameDetached', frameId: child.value.id });
		}
	}

	// EDGE_CASE: Playwright's Frame is stable across process swaps; its requests precede a child CDP session.
	function childStarted(request: Request) {
		invokeObserver('Playwright child request', receiveChildRequest, request);
	}
	function receiveChildRequest(request: Request) {
		const type = presence(CHILD_RESOURCES, request.resourceType());
		if (type._tag === 'Absent' || type.value._tag === 'Ignored' || request.serviceWorker() !== null) {
			return;
		}
		const slot = ensureChild(request.frame());
		if (slot._tag === 'Untracked') {
			return;
		}
		const child = slot.value;
		const load = tabState.load(child.id);
		let loader = load._tag === 'Present' ? load.value.current : child.id;
		const redirect = request.redirectedFrom();
		const previous = redirect === null ? { _tag: 'Absent' as const } : presence(childRequests, redirect);
		const id = previous._tag === 'Present' ? previous.value.id : 'request-' + ++sequence;
		const resource = type.value;
		if (resource._tag === 'BlockingDocument' && request.isNavigationRequest()) {
			loader = id;
			transitionChild(child, { _tag: 'Request', id, url: request.url() });
		}
		childRequests.set(request, { id, resource });
		tabState.apply({
			_tag: 'RequestWillBeSent',
			requestId: id,
			frameId: child.id,
			loaderId: loader,
			hasExplicitFrame: 'Yes',
			resource,
			sourceRevision: ctx.sourceRevision()
		});
	}
	function childEnded(request: Request, outcome: 'LoadingFinished' | 'LoadingFailed') {
		const seen = presence(childRequests, request);
		if (seen._tag === 'Present') {
			tabState.apply({ _tag: outcome, requestId: seen.value.id });
		}
		if (outcome === 'LoadingFailed') {
			hooks.diagnostic({
				source: 'network',
				entry: {
					type: 'request_failed',
					url: request.url(),
					method: request.method(),
					error: request.failure()?.errorText ?? 'Request failed.'
				}
			});
		}
	}
	function childResponse(response: Response) {
		const active = presence(childRequests, response.request());
		if (active._tag === 'Present') {
			tabState.apply({
				_tag: 'ResponseReceived',
				requestId: active.value.id,
				resource: active.value.resource,
				mimeType: (response.headers()['content-type'] ?? '').split(';', 1)[0] ?? ''
			});
		}
		if (response.status() >= 400) {
			hooks.diagnostic({
				source: 'network',
				entry: {
					type: 'http_error',
					url: response.url(),
					method: response.request().method(),
					status: response.status(),
					statusText: response.statusText()
				}
			});
		}
	}

	if (origin._tag === 'Owned') {
		listenProtocol(stack, cdp, 'Runtime.executionContextCreated', decodeContextCreated, realmCreated);
		listenProtocol(stack, cdp, 'Runtime.executionContextDestroyed', decodeContextDestroyed, ({ uniqueId }) =>
			realm.transition({ _tag: 'Destroyed', id: uniqueId })
		);
		listen(stack, protocolEvents(cdp), 'Runtime.executionContextsCleared', () =>
			realm.transition({ _tag: 'Cleared' })
		);
	}

	function realmCreated({ uniqueId, defaultFrame }: { uniqueId: string; defaultFrame: Presence<string> }) {
		if (defaultFrame._tag === 'Present' && defaultFrame.value === main.id) {
			realm.transition({ _tag: 'Created', id: uniqueId });
		}
	}

	listen(stack, page, 'console', (message: ConsoleMessage) => {
		if (message.type() === 'error') {
			hooks.diagnostic({
				source: 'browser',
				entry: { source: 'console', message: message.text(), url: page.url() }
			});
		}
	});
	listen(stack, page, 'pageerror', (error: Error) => {
		hooks.diagnostic({ source: 'browser', entry: { source: 'page', message: error.message, url: page.url() } });
	});

	function transitionBootstrap(event: 'Seeded' | 'Close') {
		const before = bootstrap;
		if (before._tag === 'Closed') {
			return;
		}
		bootstrap = { _tag: event === 'Close' ? 'Closed' : 'Live' };
		if (event === 'Seeded' && before._tag === 'Buffering') {
			for (const replay of before.events) {
				replay();
			}
		} else if (event === 'Close') {
			tabState.shutdown();
			realm.transition({ _tag: 'Close' });
		}
	}
	stack.defer('stop tab event stream', () => {
		transitionBootstrap('Close');
		return Result.ok();
	});
	transitionBootstrap('Seeded');
	for (const frame of page.frames()) {
		ensureChild(frame);
	}

	function current() {
		const status = admit();
		return page.isClosed() ? Result.err(pageChangedError()) : status;
	}
	const connected = current();
	if (connected.isErr()) {
		return connected;
	}
	// EDGE_CASE: A dialog or unanswered navigation holds the setup until the page closes.
	function abandon() {
		void io(() => page.close());
	}
	const installed = await io(async (): Promise<Result<Tab, DriverError>> => {
		if (origin._tag === 'Owned') {
			signal.addEventListener('abort', abandon, { once: true });
			await cdp.send('Runtime.enable');
			const active = current();
			if (active.isErr()) {
				return active;
			}
			const source = bootstrapSource(ctx.policy.view);
			if (init === 'Context') {
				await page.context().addInitScript(source);
			} else if (init === 'Page') {
				await page.addInitScript(source);
			}
			const scripted = current();
			if (scripted.isErr()) {
				return scripted;
			}
			// EDGE_CASE: Only main-document failure fails the tab: a child frame can go away at any time.
			const [, ...children] = page.frames();
			const [main] = await Promise.all([
				io(() => page.mainFrame().evaluate(source)),
				Promise.all(children.map((frame) => io(() => frame.evaluate(source))))
			]);
			if (main.isErr() && !main.error.message.includes('Execution context was destroyed')) {
				return current().andThen(() => Result.err(main.error));
			}
			routeChildren('Start');
			await childWork.drain();
		}
		return current().map(() => tab);
	});
	signal.removeEventListener('abort', abandon);
	return Result.flatten(installed);
}

async function nativeViewport(send: Send) {
	return (await send('Page.getLayoutMetrics', {})).andThen(decodeLayoutMetrics).map(({ viewport }) => viewport);
}
