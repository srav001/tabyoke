import { Result } from 'better-result';

import type { CleanupStack } from '../core/cleanup.ts';
import { NONE, feed } from '../core/driver-support.ts';
import type { DriverDiagnostic } from '../core/driver.ts';
import type { RefusedError, DriverError } from '../core/errors.ts';
import { pageChangedError, refusedError } from '../core/errors.ts';
import type { JsonRecord, JsonValue } from '../core/format.ts';
import { presence } from '../core/guards.ts';
import type { Presence } from '../core/guards.ts';
import { reportPrivateOperationFailure } from '../core/privacy.ts';
import type { DocumentId, ViewportSize } from '../core/session-machine.ts';
import { createStateCell } from '../core/signal.ts';
import type { WaitCancel } from '../core/signal.ts';
import { BROWSER_ROUTE } from './connection.ts';
import type { CdpConnection, CdpWireEvent, TargetRoute } from './connection.ts';
import {
	consumeEvent,
	decodeAttachedTarget,
	decodeConsoleCall,
	decodeContextCreated,
	decodeContextDestroyed,
	decodeExceptionThrown,
	decodeFrameDetached,
	decodeFrameId,
	decodeFrameNavigated,
	decodeFrameTree,
	decodeLifecycle,
	decodeLoadingFailed,
	decodeLogEntry,
	decodeRequest,
	decodeRequestId,
	decodeResponse,
	decodeSession,
	decodeStartedNavigating,
	decodeValue,
	decodeWithinDocument
} from './protocol.ts';
import type { Frame, FrameTree } from './protocol.ts';
import type { CastPage } from './screencast.ts';
import { connectionCastSession } from './screencast.ts';
import { createTabState } from './tab-state.ts';

export interface TabHooks {
	nextGeneration(): DocumentId;
	commit(): void;
	crashed(): void;
	diagnostic(event: DriverDiagnostic): void;
	// EDGE_CASE: Never buffered: an open dialog blocks the preparation that would replay it.
	dialog(event: CdpWireEvent): void;
}

export interface World {
	readonly route: TargetRoute;
	readonly sessionId: string;
	readonly contextId: number;
	readonly uniqueId: string;
}

export interface FrameWorld {
	readonly _tag: 'Preparing' | 'Ready';
	readonly key: World;
}

type Worlds = { readonly _tag: 'Open'; readonly frames: ReadonlyMap<string, FrameWorld> } | { readonly _tag: 'Closed' };

type WorldEvent =
	| { readonly _tag: 'Begin' | 'Installed'; readonly frame: string; readonly key: World }
	| { readonly _tag: 'Destroyed'; readonly uniqueId: string }
	| { readonly _tag: 'Cleared'; readonly sessionId: string }
	| { readonly _tag: 'Detached'; readonly frame: string }
	| { readonly _tag: 'Close' };

export interface FrameRoute {
	readonly route: Extract<TargetRoute, { _tag: 'Target' }>;
	readonly detached: Promise<void>;
}

export interface Tab extends Readonly<ReturnType<typeof createTabState>['members']> {
	readonly targetId: string;
	readonly route: TargetRoute;
	readonly stack: CleanupStack;
	readonly mainFrame: string;
	readonly events: ReturnType<typeof feed<CdpWireEvent>>;
	readonly castPage: CastPage;
	subscribeRoutes(listener: (route: FrameRoute) => void): () => void;
	frameIds(): readonly [string, ...string[]];
	call(
		route: TargetRoute,
		method: string,
		params?: JsonRecord,
		cancel?: WaitCancel
	): Promise<Result<JsonRecord, DriverError>>;
	currentWorld(frameId: string): Presence<FrameWorld>;
	world(frameId: string, cancel: WaitCancel): Promise<Result<World, DriverError>>;
	evaluate(world: World, expression: string, cancel?: WaitCancel): Promise<Result<JsonValue, DriverError>>;
}

type SessionFeed = { readonly _tag: 'Buffering'; readonly events: CdpWireEvent[] } | { readonly _tag: 'Live' };
type SessionEvent = { readonly _tag: 'Received'; readonly event: CdpWireEvent } | { readonly _tag: 'Replay' };
type FirstCommit = { readonly _tag: 'Waiting' | 'Committed' };

interface Session {
	readonly route: Extract<TargetRoute, { _tag: 'Target' }>;
	readonly detached: PromiseWithResolvers<void>;
	feed: SessionFeed;
	unwatch: () => void;
}

function unwatched() {}

const LIVE = { _tag: 'Live' } as const;
const PREPARED = { _tag: 'Live', cancel: NONE } as const;
const WAITING: FirstCommit = { _tag: 'Waiting' };
const COMMITTED: FirstCommit = { _tag: 'Committed' };
const REPLAY = { _tag: 'Replay' } as const;
const FRAME_TARGETS = [{ type: 'iframe' }];

export interface TabParams {
	readonly connection: CdpConnection;
	readonly targetId: string;
	readonly sessionId: string;
	readonly viewport: ViewportSize;
	readonly initSource: () => string;
	readonly sourceRevision: () => number;
	readonly hooks: TabHooks;
	readonly stack: CleanupStack;
	readonly cancel: WaitCancel;
}

// EDGE_CASE: Resumes the target even if preparation fails: nothing is awaited before runIfWaitingForDebugger.
export async function prepareTab(params: TabParams): Promise<Result<Tab, DriverError>> {
	const { connection, targetId, viewport, initSource, sourceRevision: revisionNow, hooks, stack } = params;
	const main: Session = {
		route: { _tag: 'Target', sessionId: params.sessionId },
		detached: Promise.withResolvers(),
		feed: { _tag: 'Buffering', events: [] },
		unwatch: unwatched
	};
	const sessions = new Map([[params.sessionId, main]]);
	const routes = feed<FrameRoute>('cdp.frame-routes');
	const events = feed<CdpWireEvent>('cdp.tab-events');
	const worlds = createStateCell<Worlds>({ _tag: 'Open', frames: new Map() });
	const frames = new Map<string, string>();
	const requests = new Map<
		string,
		{ readonly url: string; readonly method: string; readonly frameId: string; readonly loaderId: string }
	>();
	type Setup =
		| {
				readonly _tag: 'Joining';
				readonly tasks: Promise<Result<void, DriverError>>[];
				readonly cancel: WaitCancel;
		  }
		| typeof PREPARED;
	let setup: Setup = { _tag: 'Joining', tasks: [], cancel: params.cancel };
	const firstCommit = createStateCell(WAITING);

	function transitionSetup(next: typeof PREPARED) {
		setup = next;
	}

	async function call(
		route: TargetRoute,
		method: string,
		args: JsonRecord = {},
		cancel: WaitCancel = NONE
	): Promise<Result<JsonRecord, DriverError>> {
		const reply = await connection.send({ route, method, params: args, cancel });
		return reply.mapError((error): DriverError =>
			error._tag === 'CdpProtocolError' ? refusedError(error.message, error) : error
		);
	}

	function run(world: World, expression: string, cancel: WaitCancel) {
		return call(
			world.route,
			'Runtime.evaluate',
			{
				expression,
				contextId: world.contextId,
				returnByValue: true,
				awaitPromise: true,
				userGesture: true
			},
			cancel
		);
	}

	async function evaluate(world: World, expression: string, cancel: WaitCancel = NONE) {
		const reply = await run(world, expression, cancel);
		return reply.andThen(decodeValue);
	}

	function transitionWorld(event: WorldEvent) {
		worlds.update((state): Worlds => {
			if (state._tag === 'Closed') {
				return state;
			}
			if (event._tag === 'Close') {
				return { _tag: 'Closed' };
			}
			const next = new Map(state.frames);
			switch (event._tag) {
				case 'Begin':
					next.set(event.frame, { _tag: 'Preparing', key: event.key });
					break;
				case 'Installed': {
					const current = presence(next, event.frame);
					if (current._tag === 'Absent' || current.value.key !== event.key) {
						return state;
					}
					next.set(event.frame, { _tag: 'Ready', key: event.key });
					break;
				}
				case 'Detached':
					next.delete(event.frame);
					break;
				default:
					for (const [frame, { key }] of state.frames) {
						if (
							event._tag === 'Cleared'
								? key.sessionId === event.sessionId
								: key.uniqueId === event.uniqueId
						) {
							next.delete(frame);
						}
					}
			}
			return { _tag: 'Open', frames: next };
		});
	}

	function currentWorld(frameId: string): Presence<FrameWorld> {
		const state = worlds.get();
		return state._tag === 'Open' ? presence(state.frames, frameId) : { _tag: 'Absent' };
	}

	async function world(frameId: string, cancel: WaitCancel): Promise<Result<World, DriverError>> {
		const ready = await worlds.waitUntil(
			(state) => {
				if (state._tag === 'Closed') {
					return true;
				}
				const found = presence(state.frames, frameId);
				return found._tag === 'Present' && found.value._tag === 'Ready';
			},
			cancel,
			'Read'
		);
		if (ready.isErr()) {
			return ready;
		}
		const current = currentWorld(frameId);
		return current._tag === 'Present' ? Result.ok(current.value.key) : Result.err(pageChangedError());
	}

	function join(task: Promise<Result<void, DriverError>>, step: string, alive: () => boolean) {
		const settled = task.then((result) => (result.isErr() && alive() ? result : Result.ok()));
		if (setup._tag === 'Joining') {
			setup.tasks.push(settled);
			return;
		}
		void settled.then((result) => {
			if (result.isErr()) {
				reportPrivateOperationFailure(step);
			}
		});
	}

	function bootstrap(frame: string, key: World) {
		transitionWorld({ _tag: 'Begin', frame, key });
		const installed = run(key, initSource(), setup.cancel).then((reply): Result<void, DriverError> => {
			// EDGE_CASE: A document that rejects the bootstrap still answers reads that do not use it.
			transitionWorld({ _tag: 'Installed', frame, key });
			if (reply.isOk() && decodeValue(reply.value).isErr()) {
				reportPrivateOperationFailure('install the page helpers');
			}
			return reply.isErr() && reply.error._tag === 'Aborted' ? Result.err(reply.error) : Result.ok();
		});
		if (setup._tag === 'Joining') {
			setup.tasks.push(installed);
		}
	}

	const tabState = createTabState({
		viewport,
		sourceRevision: revisionNow,
		nextGeneration: () => hooks.nextGeneration(),
		commit: () => hooks.commit(),
		send: (method, params) => call(main.route, method, params)
	});
	const { publication } = tabState.members;

	function requestFailed({ url, method }: { readonly url: string; readonly method: string }, error: string) {
		diagnostic('network', { type: 'request_failed', url, method, error });
	}

	// EDGE_CASE: Chromium reports no end for a replaced document's requests, bar the navigation (requestId = loaderId).
	function abandonRequests(frameId: string, keptLoader: string) {
		for (const [requestId, request] of requests) {
			if (request.frameId === frameId && request.loaderId !== keptLoader && request.loaderId !== requestId) {
				requests.delete(requestId);
				requestFailed(request, 'net::ERR_ABORTED');
			}
		}
	}

	// EDGE_CASE: A main commit reports no detach for old frames; a cache restore announced its contexts first.
	function dropReplacedFrames() {
		for (const [frame, owner] of frames) {
			if (
				frame !== tabState.mainFrame() &&
				owner === main.route.sessionId &&
				currentWorld(frame)._tag === 'Absent'
			) {
				frames.delete(frame);
				abandonRequests(frame, '');
			}
		}
	}

	function commitFirst(frameId: string) {
		if (frameId === tabState.mainFrame()) {
			firstCommit.set(COMMITTED);
		}
	}

	function diagnostic(source: DriverDiagnostic['source'], entry: JsonRecord) {
		hooks.diagnostic({ source, entry });
	}

	function apply(session: Session, { method, params: data }: CdpWireEvent): Result<void, RefusedError> {
		const { sessionId } = session.route;
		switch (method) {
			case 'Page.frameAttached':
				return decodeFrameId(data).map(({ frameId }) => {
					frames.set(frameId, sessionId);
					tabState.apply({ _tag: 'FrameAttached' });
				});
			case 'Page.frameNavigated':
				return decodeFrameNavigated(data).map(({ frame, type }) => {
					frames.set(frame.id, sessionId);
					abandonRequests(frame.id, frame.loaderId);
					if (frame.id === tabState.mainFrame() && frame.loaderId !== tabState.members.loader()) {
						dropReplacedFrames();
					}
					tabState.navigated(frame, type);
					commitFirst(frame.id);
				});
			case 'Page.frameStoppedLoading':
				return decodeFrameId(data).map((stopped) => {
					tabState.stoppedLoading(stopped);
					commitFirst(stopped.frameId);
				});
			case 'Page.frameDetached':
				return decodeFrameDetached(data).map(({ frameId, fate }) => {
					if (fate === 'Removed') {
						frames.delete(frameId);
						abandonRequests(frameId, '');
						transitionWorld({ _tag: 'Detached', frame: frameId });
						tabState.apply({ _tag: 'FrameDetached', frameId });
					}
				});
			case 'Page.navigatedWithinDocument':
				return decodeWithinDocument(data).map(({ frameId, url }) => tabState.navigatedWithin(frameId, url));
			case 'Page.lifecycleEvent':
				return decodeLifecycle(data).map(tabState.lifecycle);
			case 'Page.frameStartedNavigating':
				return decodeStartedNavigating(data).map(tabState.startedNavigating);
			case 'Network.requestWillBeSent':
				return decodeRequest(data).map((sent) => {
					const { requestId, loaderId, frame, url, method: verb } = sent;
					const frameId = frame._tag === 'Present' ? frame.value : tabState.mainFrame();
					requests.set(requestId, { url, method: verb, frameId, loaderId });
					tabState.requested(sent);
				});
			case 'Network.responseReceived':
				return decodeResponse(data).map(({ requestId, type, url, status, statusText, mimeType }) => {
					tabState.responded(requestId, type, mimeType);
					const request = presence(requests, requestId);
					if (status >= 400 && request._tag === 'Present') {
						diagnostic('network', {
							type: 'http_error',
							url,
							method: request.value.method,
							status,
							statusText
						});
					}
				});
			case 'Network.loadingFinished':
				return decodeRequestId(data).map(({ requestId }) => {
					requests.delete(requestId);
					tabState.finished(requestId);
				});
			case 'Network.loadingFailed':
				return decodeLoadingFailed(data).map(({ requestId, errorText }) => {
					const request = presence(requests, requestId);
					requests.delete(requestId);
					tabState.failed(requestId, errorText);
					if (request._tag === 'Present') {
						requestFailed(request.value, errorText);
					}
				});
			case 'Runtime.executionContextCreated':
				return decodeContextCreated(data).map(({ id, uniqueId, defaultFrame }) => {
					if (defaultFrame._tag === 'Present') {
						frames.set(defaultFrame.value, sessionId);
						bootstrap(defaultFrame.value, { route: session.route, sessionId, contextId: id, uniqueId });
					}
				});
			case 'Runtime.executionContextDestroyed':
				return decodeContextDestroyed(data).map(({ uniqueId }) =>
					transitionWorld({ _tag: 'Destroyed', uniqueId })
				);
			case 'Runtime.executionContextsCleared':
				transitionWorld({ _tag: 'Cleared', sessionId });
				break;
			case 'Runtime.consoleAPICalled':
				return decodeConsoleCall(data).map((call) => {
					if (call._tag === 'Error') {
						diagnostic('browser', { source: 'console', message: call.message, url: publication.get().url });
					}
				});
			case 'Log.entryAdded':
				return decodeLogEntry(data).map(({ level, source, text }) => {
					if (level === 'error' && source !== 'worker') {
						diagnostic('browser', { source: 'console', message: text, url: publication.get().url });
					}
				});
			case 'Runtime.exceptionThrown':
				return decodeExceptionThrown(data).map(({ message }) =>
					diagnostic('browser', { source: 'page', message, url: publication.get().url })
				);
			case 'Inspector.targetCrashed':
				if (session === main) {
					hooks.crashed();
				}
				break;
		}
		return Result.ok();
	}

	function handle(session: Session, event: CdpWireEvent) {
		const applied = apply(session, event);
		consumeEvent(event.method, applied);
		if (applied.isOk()) {
			events.publish(event);
		}
	}

	function detach(sessionId: string) {
		const session = presence(sessions, sessionId);
		if (session._tag === 'Absent') {
			return;
		}
		sessions.delete(sessionId);
		session.value.unwatch();
		for (const [frame, owner] of frames) {
			if (owner === sessionId) {
				frames.delete(frame);
				abandonRequests(frame, '');
				tabState.apply({ _tag: 'FrameDetached', frameId: frame });
			}
		}
		transitionWorld({ _tag: 'Cleared', sessionId });
		session.value.detached.resolve();
	}

	function seed(sessionId: string, tree: FrameTree, visit: (frame: Frame) => void) {
		frames.set(tree.id, sessionId);
		visit(tree);
		for (const child of tree.childFrames) {
			seed(sessionId, child, visit);
		}
	}

	function transitionSession(session: Session, input: SessionEvent) {
		const current = session.feed;
		if (input._tag === 'Replay') {
			session.feed = LIVE;
			if (current._tag === 'Buffering') {
				for (const event of current.events) {
					handle(session, event);
				}
			}
		} else if (current._tag === 'Buffering') {
			current.events.push(input.event);
		} else {
			handle(session, input.event);
		}
	}

	// PERF: All commands are written before any await: a paused target answers nothing until resumed.
	function enable(session: Session, extra: readonly (readonly [method: string, params: JsonRecord])[]) {
		const { route } = session;
		const commands: readonly (readonly [string, JsonRecord])[] = [
			['Page.enable', {}],
			['Network.enable', {}],
			['Runtime.enable', {}],
			['Log.enable', {}],
			['Page.setLifecycleEventsEnabled', { enabled: true }],
			[
				'Target.setAutoAttach',
				{ autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: FRAME_TARGETS }
			],
			['Page.addScriptToEvaluateOnNewDocument', { source: initSource() }],
			...extra
		];
		const { cancel } = setup;
		const sent = commands.map(([method, args]) => call(route, method, args, cancel));
		const tree = call(route, 'Page.getFrameTree', {}, cancel).then((reply) => reply.andThen(decodeFrameTree));
		sent.push(call(route, 'Runtime.runIfWaitingForDebugger', {}, cancel));
		return Promise.all([tree, ...sent]).then(([frameTree, ...replies]) =>
			Result.all(replies).andThen(() => frameTree)
		);
	}

	async function openFrame(session: Session) {
		const enabled = await enable(session, []);
		if (enabled.isErr()) {
			return enabled;
		}
		seed(session.route.sessionId, enabled.value, (frame) => {
			// EDGE_CASE: A frame paused before its first document has nothing to commit.
			if (frame.url !== '') {
				tabState.navigated(frame);
			}
		});
		transitionSession(session, REPLAY);
		routes.publish({ route: session.route, detached: session.detached.promise });
		return Result.ok();
	}

	function received(event: CdpWireEvent) {
		if (event.route._tag !== 'Target') {
			return;
		}
		const session = presence(sessions, event.route.sessionId);
		if (session._tag === 'Absent') {
			return;
		}
		if (event.method === 'Page.javascriptDialogOpening' || event.method === 'Page.javascriptDialogClosed') {
			hooks.dialog(event);
		}
		// EDGE_CASE: A paused frame blocks its parent, so an attach never waits behind a buffered feed.
		if (event.method === 'Target.attachedToTarget') {
			consumeEvent(event.method, decodeAttachedTarget(event.params).map(attachFrame));
		} else {
			transitionSession(session.value, { _tag: 'Received', event });
		}
	}

	function attachFrame({ sessionId }: { readonly sessionId: string }) {
		const child: Session = {
			route: { _tag: 'Target', sessionId },
			detached: Promise.withResolvers(),
			feed: { _tag: 'Buffering', events: [] },
			unwatch: unwatched
		};
		sessions.set(sessionId, child);
		child.unwatch = connection.subscribeSessionEnd(sessionId, () => detach(sessionId));
		join(openFrame(child), 'attach a child frame', () => presence(sessions, sessionId)._tag === 'Present');
	}

	const unsubscribe = connection.subscribeEvents(received);
	main.unwatch = connection.subscribeSessionEnd(params.sessionId, () => {
		main.detached.resolve();
		transitionWorld({ _tag: 'Close' });
	});
	stack.defer('stop tab event stream', () => {
		unsubscribe();
		tabState.shutdown();
		transitionWorld({ _tag: 'Close' });
		for (const session of sessions.values()) {
			session.unwatch();
			session.detached.resolve();
		}
		sessions.clear();
		return Result.ok();
	});

	async function paint() {
		const current = await world(tabState.mainFrame(), NONE);
		if (current.isErr()) {
			return current;
		}
		const painted = await evaluate(current.value, 'new Promise((done) => requestAnimationFrame(() => done(0)))');
		return painted.map(() => {});
	}

	const tab: Tab = {
		targetId,
		route: main.route,
		stack,
		get mainFrame() {
			return tabState.mainFrame();
		},
		...tabState.members,
		events,
		castPage: {
			async openSession() {
				function session(reply: JsonRecord) {
					return decodeSession(reply).map(({ sessionId }) => connectionCastSession(connection, sessionId));
				}
				const attached = await connection.sendAcquisition({
					route: BROWSER_ROUTE,
					method: 'Target.attachToTarget',
					params: { targetId, flatten: true },
					cancel: NONE,
					cleanup: {
						_tag: 'Cleanup',
						release: (reply) => session(reply).andThenAsync((late) => late.detach())
					}
				});
				return attached.andThen(session);
			},
			publication() {
				const { url, framePublication } = publication.get();
				return {
					generation: tabState.members.generation(),
					url,
					framePublication,
					framePublishedAt: tabState.publishedAt()
				};
			},
			paint
		},
		subscribeRoutes(listener) {
			const unsubscribeRoutes = routes.subscribe(listener);
			for (const session of sessions.values()) {
				if (session.feed._tag === 'Live') {
					listener({ route: session.route, detached: session.detached.promise });
				}
			}
			return unsubscribeRoutes;
		},
		frameIds() {
			const main = tabState.mainFrame();
			const ids: [string, ...string[]] = [main];
			for (const id of frames.keys()) {
				if (id !== main) {
					ids.push(id);
				}
			}
			return ids;
		},
		call,
		currentWorld,
		world,
		evaluate
	};

	const enabled = await enable(main, [
		['Inspector.enable', {}],
		['Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false }],
		['Emulation.setFocusEmulationEnabled', { enabled: true }]
	]);
	if (enabled.isErr()) {
		return enabled;
	}
	const frameTree = enabled.value;
	tabState.open(frameTree, () =>
		seed(main.route.sessionId, frameTree, (frame) => {
			if (frame.id !== frameTree.id) {
				tabState.navigated(frame);
			}
		})
	);
	function navigationRequested({ method, params: data }: CdpWireEvent) {
		if (method !== 'Page.frameRequestedNavigation') {
			return false;
		}
		const named = decodeFrameId(data);
		consumeEvent(method, named);
		return named.isOk() && named.value.frameId === frameTree.id;
	}
	// EDGE_CASE: A popup reports before its first document commits; wait for the navigation already requested.
	const requested =
		frameTree.url === '' && main.feed._tag === 'Buffering' && main.feed.events.some(navigationRequested);
	if (!requested) {
		firstCommit.set(COMMITTED);
	}
	transitionSession(main, REPLAY);
	const committed = await firstCommit.waitUntil(({ _tag }) => _tag === 'Committed', params.cancel, 'Acquire');
	if (committed.isErr()) {
		return committed;
	}
	for (let index = 0; setup._tag === 'Joining' && index < setup.tasks.length; index++) {
		const joined = await setup.tasks[index]!;
		if (joined.isErr()) {
			return joined;
		}
	}
	transitionSetup(PREPARED);
	return Result.ok(tab);
}
