import { Result } from 'better-result';

import { createCleanupStack } from '../core/cleanup.ts';
import type { OperationAllowance } from '../core/config.ts';
import { CRASH_RECOVERY_TIMEOUT_MS, LEASE_RETIRE_TIMEOUT_MS } from '../core/constants.ts';
import { NONE, UNSUPPORTED } from '../core/driver-support.ts';
import type { BrowserDriver, DriverCapabilities } from '../core/driver.ts';
import type { DriverError } from '../core/errors.ts';
import {
	attachAcquisitionCleanup,
	cleanupFailures,
	pageChangedError,
	refusedError,
	stoppedError,
	stoppedFrom
} from '../core/errors.ts';
import { isString, presence } from '../core/guards.ts';
import type { Presence } from '../core/guards.ts';
import type { DirectAcquisitionMode, DirectCdpDriverOptions } from '../core/launcher.ts';
import { asSignal, checkCancel, createStateCell, signalOf } from '../core/signal.ts';
import type { WaitCancel } from '../core/signal.ts';
import { canonicalOperationVocabulary } from '../core/tool-schema.ts';
import type { OpenerRef } from '../shared/browser-semantics.ts';
import { BROWSER_ROUTE } from './connection.ts';
import type { CdpWireEvent, TargetRoute } from './connection.ts';
import { documentDriver } from './document.ts';
import { createDialogs, createDownloads, readCursorIcon } from './events.ts';
import { bootstrapSource } from './input.ts';
import { mutationOwners } from './mutations.ts';
import {
	consumeEvent,
	decodeAttachedTarget,
	decodeCookies,
	decodeNavigate,
	decodeResponse,
	decodeSession,
	decodeTarget,
	decodeTargetId
} from './protocol.ts';
import type { AttachedTarget, TargetInfo } from './protocol.ts';
import { prepareTab } from './tab.ts';
import type { Tab } from './tab.ts';
import { createBrowserTabs, opens, SITE_STORAGE_TYPES } from './tabs.ts';
import type { TabRecord as BrowserTabRecord } from './tabs.ts';

const SHARED_STEPS = new Set(canonicalOperationVocabulary.steps);
SHARED_STEPS.delete('ActSessionMode');
SHARED_STEPS.delete('ActClipboardAccess');
const SHARED_READS = new Set(canonicalOperationVocabulary.reads);
SHARED_READS.delete('ReadDownloads');
const SHARED_BRIDGE = new Set(canonicalOperationVocabulary.bridge);
SHARED_BRIDGE.delete('downloads');
const SHARED_OPERATIONS: OperationAllowance = { steps: SHARED_STEPS, reads: SHARED_READS, bridge: SHARED_BRIDGE };

// EDGE_CASE: An attached browser belongs to the person: no permission or storage writes, no local paths.
function capabilitiesOf(mode: DirectAcquisitionMode): DriverCapabilities {
	return mode._tag === 'Launched'
		? {
				operations: canonicalOperationVocabulary,
				permissionWrites: 'Owned',
				storageWrites: 'Owned',
				uploadTransport: { _tag: 'LocalPath' }
			}
		: {
				operations: SHARED_OPERATIONS,
				permissionWrites: 'Denied',
				storageWrites: 'Denied',
				uploadTransport: { _tag: 'DataTransfer' }
			};
}

interface Live {
	readonly tab: Tab;
	readonly owners: ReturnType<typeof mutationOwners>;
}

type TabRecord = BrowserTabRecord<Live>;

type Attachment = { readonly _tag: 'Paused'; readonly sessionId: string } | { readonly _tag: 'Request' };
type AutoAttach = 'Enabling' | 'Settled';
const REQUEST = { _tag: 'Request' } as const;

function createDriverOwner(options: DirectCdpDriverOptions) {
	const { connection, mode, view, cursorPacing: pacing, overlay } = options;
	const capabilities = capabilitiesOf(mode);
	const stack = createCleanupStack({ _tag: 'StderrOnly' });
	const overdue = new AbortController();
	const closing = asSignal(overdue.signal);
	let autoAttach: AutoAttach = 'Settled';
	function transitionAutoAttach(event: 'Enable' | 'Answered') {
		autoAttach = event === 'Enable' ? 'Enabling' : 'Settled';
	}
	const downloads =
		mode._tag === 'Launched'
			? ({ _tag: 'Available', owner: createDownloads(connection, mode.downloadsDir) } as const)
			: UNSUPPORTED;
	if (downloads._tag === 'Available') {
		stack.defer('stop download tracking', downloads.owner.dispose);
	}
	const tabs = createBrowserTabs<Live>({
		view,
		steering: options.steering,
		privacy: options.privacy,
		recoveryUrl: options.recoveryUrl,
		journal: options.journal,
		appTarget: options.appTarget,
		stack,
		activate: ({ tab }) => send(BROWSER_ROUTE, 'Target.activateTarget', { targetId: tab.targetId }),
		async title({ tab }, cancel) {
			const world = await tab.world(tab.mainFrame, cancel);
			if (world.isErr()) {
				return world;
			}
			const title = await tab.evaluate(world.value, 'document.title');
			return title.andThen((text): Result<string, DriverError> =>
				isString(text) ? Result.ok(text) : Result.err(refusedError('The page reported an invalid title.'))
			);
		},
		stopNavigation: ({ tab }) => tab.stopNavigation(),
		document: ({ tab, owners }, scope, authority, lease) =>
			documentDriver(tab, capabilities, scope, authority, lease, owners),
		openPrivate: (cancel) => createPage('Private', cancel),
		async resize({ tab }, viewport, cancel) {
			const resized = await tab.call(
				tab.route,
				'Emulation.setDeviceMetricsOverride',
				{ ...viewport, deviceScaleFactor: 1, mobile: false },
				cancel
			);
			return resized.map(() => tab.resize(viewport));
		},
		load: ({ tab }, url, cancel) => load(tab, url, cancel),
		async clearStorage({ tab }, origin) {
			const cleared = await tab.call(tab.route, 'Storage.clearDataForOrigin', {
				origin,
				storageTypes: SITE_STORAGE_TYPES
			});
			return cleared.map(() => {});
		},
		clearCookies: ({ tab }, domain) => clearCookies(tab, domain),
		// EDGE_CASE: A browser that stopped responding answers nothing, and is killed only after this close.
		closing(fail) {
			const expiry = setTimeout(() => {
				const error = stoppedError(
					`The browser did not answer within ${LEASE_RETIRE_TIMEOUT_MS} ms of closing.`
				);
				const retired = connection.retireCalls({ _tag: 'All' }, error.message);
				fail({ step: 'close direct CDP driver', kind: 'Error', error }, ...cleanupFailures(retired));
				overdue.abort(error.message);
			}, LEASE_RETIRE_TIMEOUT_MS);
			return () => clearTimeout(expiry);
		}
	});

	async function send(route: TargetRoute, method: string, params: Record<string, string | boolean>) {
		const reply = await connection.send({ route, method, params, cancel: closing });
		return reply.map(() => {});
	}

	function unreachable(error: DriverError) {
		return error._tag === 'Stopped' || error._tag === 'Aborted';
	}

	function detach(sessionId: string) {
		return send(BROWSER_ROUTE, 'Target.detachFromTarget', { sessionId });
	}

	async function closeTarget(targetId: string): Promise<Result<void, DriverError>> {
		const closed = await send(BROWSER_ROUTE, 'Target.closeTarget', { targetId });
		// EDGE_CASE: -32602: the target is already gone.
		return closed.isErr() &&
			((closed.error._tag === 'CdpProtocolError' && closed.error.code === -32602) ||
				(unreachable(closed.error) && mode._tag === 'Launched'))
			? Result.ok()
			: closed;
	}

	function prepare(
		targetId: string,
		opener: OpenerRef,
		attachment: Attachment,
		visibility: 'Private' | 'Public',
		cancel: WaitCancel
	) {
		const page = { _tag: 'Owned', close: () => closeTarget(targetId) } as const;
		return tabs.open(targetId, opener, page, async (record, abort) => {
			const signal = signalOf(cancel, abort);
			const dialogs = createDialogs(connection, () => tabs.promptTarget(record), closing);
			let sessionId: string;
			if (attachment._tag === 'Paused') {
				sessionId = attachment.sessionId;
			} else {
				const attached = await connection.sendAcquisition({
					route: BROWSER_ROUTE,
					method: 'Target.attachToTarget',
					params: { targetId, flatten: true },
					cancel: asSignal(signal),
					cleanup: {
						_tag: 'Cleanup',
						release: (late) => decodeSession(late).andThenAsync((opened) => detach(opened.sessionId))
					}
				});
				const session = attached.andThen(decodeSession);
				if (session.isErr()) {
					return session;
				}
				sessionId = session.value.sessionId;
			}
			const tab = await prepareTab({
				connection,
				targetId,
				sessionId,
				viewport: mode.viewport,
				initSource: () => bootstrapSource(view),
				sourceRevision: options.sourceRevision,
				stack: record.stack,
				cancel: asSignal(signal),
				hooks: {
					nextGeneration: tabs.nextGeneration,
					commit: () => tabs.committed(record),
					crashed: () => tabs.crashed(record),
					diagnostic: tabs.diagnostic,
					dialog: dialogs.received
				}
			});
			if (tab.isErr()) {
				return tab;
			}
			if (!tabs.preparing(record)) {
				return Result.err(pageChangedError());
			}
			const prepared = tab.value;
			const owners = mutationOwners(
				connection,
				prepared,
				pacing,
				overlay,
				(step) => tabs.presentCursor(record, step, () => readCursorIcon(prepared, step.point)),
				capabilities.uploadTransport,
				closing,
				view
			);
			return Result.ok({ live: { tab: prepared, owners }, visibility, retireDialogs: dialogs.retire });
		});
	}

	async function createPage(
		visibility: 'Private' | 'Public',
		cancel: WaitCancel
	): Promise<Result<TabRecord, DriverError>> {
		const created = await connection.sendAcquisition({
			route: BROWSER_ROUTE,
			method: 'Target.createTarget',
			params: { url: 'about:blank' },
			cancel,
			cleanup: {
				_tag: 'Cleanup',
				release: (late) => decodeTargetId(late).andThenAsync(({ targetId }) => closeTarget(targetId))
			}
		});
		const target = created.andThen(decodeTargetId);
		return target.isErr() ? target : prepare(target.value.targetId, NONE, REQUEST, visibility, cancel);
	}

	async function clearCookies(tab: Tab, domain: RegExp): Promise<Result<void, DriverError>> {
		const cookies = (await tab.call(BROWSER_ROUTE, 'Storage.getCookies')).andThen(decodeCookies);
		if (cookies.isErr()) {
			return cookies;
		}
		for (const { name, domain: host, path } of cookies.value) {
			if (!domain.test(host)) {
				continue;
			}
			const deleted = await tab.call(tab.route, 'Network.deleteCookies', { name, domain: host, path });
			if (deleted.isErr()) {
				return deleted;
			}
		}
		return Result.ok();
	}

	// EDGE_CASE: A script or meta redirect can replace the first document before ready; its status still counts.
	async function load(tab: Tab, url: string, cancel: WaitCancel): Promise<Result<'Ok' | 'NotOk', DriverError>> {
		const seen = createStateCell<{ readonly commits: readonly string[]; readonly ready: readonly string[] }>({
			commits: [],
			ready: []
		});
		const statuses = new Map<string, number>();
		const unwatchNavigation = tab.navigation.subscribe((event) => {
			if (event._tag === 'Commit') {
				seen.update((state) => ({ ...state, commits: [...state.commits, event.loader] }));
			} else if (event._tag === 'Ready') {
				seen.update((state) => ({ ...state, ready: [...state.ready, event.loader] }));
			}
		});
		// EDGE_CASE: Chromium names a document's request by its loader.
		const unwatchResponses = tab.events.subscribe(({ method, params }) => {
			if (method === 'Network.responseReceived') {
				decodeResponse(params).map(({ requestId, status }) => statuses.set(requestId, status));
			}
		});
		try {
			const reply = (await tab.call(tab.route, 'Page.navigate', { url }, cancel)).andThen(decodeNavigate);
			if (reply.isErr()) {
				return reply;
			}
			const navigation = reply.value;
			if (navigation._tag !== 'Started') {
				return Result.err(
					refusedError(navigation._tag === 'Failed' ? navigation.message : 'page.goto: Download is starting')
				);
			}
			const { loader } = navigation;
			// EDGE_CASE: A move within a document has no response of its own.
			if (loader._tag === 'SameDocument') {
				return Result.ok('NotOk');
			}
			const loaded = await seen.waitUntil(
				({ commits, ready }) => {
					const first = commits.indexOf(loader.id);
					return (
						ready.includes(loader.id) ||
						(first >= 0 && commits.some((id, index) => index >= first && ready.includes(id)))
					);
				},
				cancel,
				'Acquire'
			);
			return loaded.map(() => {
				const status = presence(statuses, loader.id);
				return status._tag === 'Present' && status.value >= 200 && status.value < 300 ? 'Ok' : 'NotOk';
			});
		} finally {
			unwatchNavigation();
			unwatchResponses();
		}
	}

	function adopter({ targetId, type, opener }: TargetInfo): Presence<TabRecord> {
		if (type !== 'page' || opener._tag === 'None' || tabs.find(targetId)._tag === 'Present') {
			return { _tag: 'Absent' };
		}
		const found = tabs.find(opener.tabId);
		return found._tag === 'Present' && opens(found.value) ? found : { _tag: 'Absent' };
	}

	function popup(opener: TabRecord, targetId: string, attachment: Attachment) {
		const { action, settle } = tabs.popup(opener);
		if (action === 'ClosePopup') {
			// EDGE_CASE: A popup closed while still paused leaves its opener's renderer blocked.
			if (attachment._tag === 'Paused') {
				resume(attachment.sessionId);
			}
			void tabs.background('close popup', closeTarget(targetId));
			return;
		}
		const prepared = prepare(
			targetId,
			{ _tag: 'Opener', tabId: opener.id },
			attachment,
			'Public',
			asSignal(tabs.signal)
		);
		void tabs.background('prepare popup', prepared.then(settle));
	}

	// PERF: Not awaited: a detach or close sent behind it retires the session and its pending call.
	function resume(sessionId: string) {
		void send({ _tag: 'Target', sessionId }, 'Runtime.runIfWaitingForDebugger', {});
	}

	// EDGE_CASE: A paused target stays blocked until this session resumes it, so a rejected one is resumed first.
	function release(sessionId: string) {
		resume(sessionId);
		void tabs.background('detach unowned target', detach(sessionId));
	}

	// EDGE_CASE: Auto-attach also reports every existing tab, unpaused; only paused targets are new popups.
	function attached({ sessionId, start, target }: AttachedTarget) {
		if (start !== 'Paused') {
			if (autoAttach === 'Enabling') {
				void tabs.background('detach unowned target', detach(sessionId));
			}
			return;
		}
		const opener = adopter(target);
		if (opener._tag === 'Present') {
			popup(opener.value, target.targetId, { _tag: 'Paused', sessionId });
		} else {
			release(sessionId);
		}
	}

	function discovered(target: TargetInfo) {
		const opener = adopter(target);
		if (opener._tag === 'Present') {
			popup(opener.value, target.targetId, REQUEST);
		}
	}

	function destroyed({ targetId }: { targetId: string }) {
		const found = tabs.find(targetId);
		if (found._tag === 'Present') {
			tabs.exited(found.value);
		}
	}

	function received({ route, method, params }: CdpWireEvent) {
		if (route._tag !== 'Browser') {
			return;
		}
		if (method === 'Target.targetDestroyed') {
			consumeEvent(method, decodeTargetId(params).map(destroyed));
		} else if (method === 'Target.attachedToTarget' && mode._tag === 'Launched') {
			consumeEvent(method, decodeAttachedTarget(params).map(attached));
		} else if (method === 'Target.targetCreated' && mode._tag !== 'Launched') {
			consumeEvent(method, decodeTarget(params).map(discovered));
		}
	}

	const driver = tabs.driver(
		capabilities,
		downloads._tag === 'Available'
			? { _tag: 'Available', operations: { subscribe: downloads.owner.subscribe } }
			: UNSUPPORTED,
		'Owned'
	);

	async function start(): Promise<Result<BrowserDriver, DriverError>> {
		const cancel = asSignal(tabs.signal);
		const unsubscribe = connection.subscribeEvents(received);
		const unsubscribeClose = connection.subscribeClose(() => {
			void tabs.close('Browser connection closed.');
		});
		stack.defer('stop browser events', () => {
			unsubscribe();
			unsubscribeClose();
			return Result.ok();
		});
		const discovering = await connection.send({
			route: BROWSER_ROUTE,
			method: 'Target.setDiscoverTargets',
			params: { discover: true },
			cancel
		});
		if (discovering.isErr()) {
			return discovering;
		}
		if (downloads._tag === 'Available') {
			const enabled = await downloads.owner.enable(cancel);
			if (enabled.isErr()) {
				return enabled;
			}
		}
		if (mode._tag === 'Launched') {
			// EDGE_CASE: Left on, auto-attach would pause every later popup with nobody to resume it.
			stack.defer('stop browser auto-attach', async () => {
				const stopped = await send(BROWSER_ROUTE, 'Target.setAutoAttach', {
					autoAttach: false,
					waitForDebuggerOnStart: false,
					flatten: true
				});
				return stopped.isErr() && unreachable(stopped.error) ? Result.ok() : stopped;
			});
			transitionAutoAttach('Enable');
			const attaching = await connection.send({
				route: BROWSER_ROUTE,
				method: 'Target.setAutoAttach',
				params: {
					autoAttach: true,
					waitForDebuggerOnStart: true,
					flatten: true,
					filter: [{ type: 'page' }]
				},
				cancel
			});
			transitionAutoAttach('Answered');
			if (attaching.isErr()) {
				return attaching;
			}
		}
		const first = await tabs.track(createPage('Public', cancel));
		if (first.isErr()) {
			return first;
		}
		const record = first.value;
		if (record.state._tag !== 'Live') {
			return Result.err(pageChangedError());
		}
		const { tab } = record.state.live;
		options.attached();
		const { initialAddress } = options;
		if (initialAddress._tag === 'Restore') {
			const restored = await load(
				tab,
				initialAddress.url,
				asSignal(AbortSignal.any([tabs.signal, AbortSignal.timeout(CRASH_RECOVERY_TIMEOUT_MS)]))
			);
			const current = checkCancel(cancel, 'Acquire');
			if (current.isErr()) {
				return current;
			}
			if (restored.isErr()) {
				options.journal.append(
					'page_restore_navigation_failed',
					{ error: options.privacy.redact(restored.error.message) },
					{ _tag: 'Shared' }
				);
			}
		}
		return tabs.started(record).map(() => driver);
	}

	return { start, close: () => tabs.close() };
}

export async function createDirectCdpDriver(
	options: DirectCdpDriverOptions
): Promise<Result<BrowserDriver, DriverError>> {
	const owner = createDriverOwner(options);
	options.cleanupStack.defer('close direct CDP driver', () => owner.close());
	const started = Result.flatten(await Result.tryPromise({ try: owner.start, catch: stoppedFrom }));
	return started.isErr() ? Result.err(attachAcquisitionCleanup(started.error, await owner.close())) : started;
}
