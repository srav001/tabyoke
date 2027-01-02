import { Result } from 'better-result';
import type * as PW from 'playwright-core';

import { chooserOwner } from '../cdp/input.ts';
import { cursorIcon } from '../cdp/reads.ts';
import { createBrowserTabs, SITE_STORAGE_TYPES } from '../cdp/tabs.ts';
import type { TabRecord as BrowserTabRecord } from '../cdp/tabs.ts';
import type { CleanupStack } from '../core/cleanup.ts';
import { createCleanupStack } from '../core/cleanup.ts';
import type { AgentOverlayPolicy, CursorPacing, OperationAllowance } from '../core/config.ts';
import { DEFAULT_VIEWPORT, NAVIGATION_RESPONSE_TIMEOUT_MS } from '../core/constants.ts';
import { NONE, UNSUPPORTED, feed, io, listen } from '../core/driver-support.ts';
import type {
	AcquiredBrowser,
	DriverAcquireContext,
	DriverBindingState,
	DriverCapabilities,
	DriverDownload,
	DriverSessionSource,
	PublicOwnershipMetadata
} from '../core/driver.ts';
import type { CleanupFailedError, DriverError } from '../core/errors.ts';
import { attachAcquisitionCleanup, pageChangedError, refusedError, stoppedFrom } from '../core/errors.ts';
import type { JsonRecord } from '../core/format.ts';
import { isString } from '../core/guards.ts';
import { asSignal, awaitBounded, checkCancel, signalOf, unlessCancelled } from '../core/signal.ts';
import type { WaitCancel } from '../core/signal.ts';
import { canonicalOperationVocabulary } from '../core/tool-schema.ts';
import { detachSession, listenProtocol, unsupported } from './boundary.ts';
import { chooserHost } from './chooser.ts';
import { documentDriver, pageEvaluate } from './document.ts';
import { createPlaywrightDownloadAdapter, installDialogs } from './events.ts';
import { inputOwner, sessionSend } from './input.ts';
import type { Tab, TabOrigin } from './tab.ts';
import { prepareTab } from './tab.ts';

export type PlaywrightTarget =
	| { readonly _tag: 'Browser'; readonly browser: PW.Browser; readonly contextOptions?: PW.BrowserContextOptions }
	| { readonly _tag: 'Context'; readonly context: PW.BrowserContext }
	| { readonly _tag: 'Page'; readonly page: PW.Page };

export type PlaywrightUploads = 'DataTransfer' | 'LocalPath';

export interface PlaywrightDriverOptions {
	readonly target: PlaywrightTarget;
	readonly cursorPacing?: CursorPacing;
	readonly uploads?: PlaywrightUploads;
}

export type { Instrumentation } from './boundary.ts';
export { requireInstrumentation } from './boundary.ts';

const UNPROBED = { _tag: 'Unneeded' } as const;
const NO_OVERLAY: AgentOverlayPolicy = { pointer: 'Off', edge: 'Off' };
const PAGE_ADDRESS = /^(?:https?|about):/;

function decodeWindowOpen({ url }: JsonRecord) {
	return isString(url) ? Result.ok(url) : Result.err(refusedError('Chrome reported a popup without an address.'));
}

type Probe = typeof UNPROBED | { readonly _tag: 'Probed'; readonly cdp: PW.CDPSession; readonly cleanup: CleanupStack };

function requireChromium(browser: PW.Browser) {
	const name = browser.browserType().name();
	return name === 'chromium'
		? Result.ok(UNPROBED)
		: Result.err(unsupported('chromium', `Playwright target is ${name}; Chromium is required.`));
}

async function verifyChromiumTarget(
	target: PlaywrightTarget,
	stack: CleanupStack,
	cancel: WaitCancel
): Promise<Result<Probe, DriverError>> {
	if (target._tag === 'Browser') {
		return requireChromium(target.browser);
	}
	const browser = (target._tag === 'Context' ? target.context : target.page.context()).browser();
	if (browser !== null) {
		return requireChromium(browser);
	}
	const pages = target._tag === 'Page' ? [target.page] : target.context.pages();
	const eligible = pages.find((page) => !page.isClosed());
	if (eligible === undefined) {
		return Result.err(unsupported('chromium', 'No eligible page is available for a scoped Chromium probe.'));
	}
	const cleanup = createCleanupStack({ _tag: 'StderrOnly' });
	stack.defer('close Chromium probe', () => cleanup.close());
	const probe = await io(() => eligible.context().newCDPSession(eligible));
	if (probe.isErr()) {
		const admitted = checkCancel(cancel, 'Acquire');
		return admitted.isErr() ? admitted : Result.err(unsupported('chromium', probe.error.message));
	}
	const cdp = probe.value;
	cleanup.defer('detach Chromium probe', () => detachSession(cdp));
	const admitted = checkCancel(cancel, 'Acquire');
	if (admitted.isErr()) {
		return admitted;
	}
	const checked = await io(() => cdp.send('Browser.getVersion'));
	if (checked.isErr()) {
		return Result.err(unsupported('chromium', checked.error.message));
	}
	if (target._tag === 'Page') {
		return Result.ok({ _tag: 'Probed', cdp, cleanup });
	}
	const detached = await cleanup.transfer().close();
	return detached.isErr() ? detached : Result.ok(UNPROBED);
}

async function retireOnFailure<A>(
	retire: () => Promise<Result<void, CleanupFailedError>>,
	work: () => Promise<Result<A, DriverError>>
): Promise<Result<A, DriverError>> {
	const result = Result.flatten(await Result.tryPromise({ try: work, catch: stoppedFrom }));
	return result.isErr() ? Result.err(attachAcquisitionCleanup(result.error, await retire())) : result;
}

const BROWSER_STEPS = new Set(canonicalOperationVocabulary.steps);
BROWSER_STEPS.delete('ActSessionMode');
const CONTEXT_STEPS = new Set(BROWSER_STEPS);
CONTEXT_STEPS.delete('ActClipboardAccess');
const OPERATIONS_BY_TARGET: Readonly<Record<PlaywrightTarget['_tag'], OperationAllowance>> = {
	Browser: { ...canonicalOperationVocabulary, steps: BROWSER_STEPS },
	Context: { ...canonicalOperationVocabulary, steps: CONTEXT_STEPS },
	Page: {
		steps: new Set(),
		reads: new Set(['ReadDiagnostics', 'ReadTabs']),
		bridge: new Set()
	}
};

export function playwrightCapabilities(kind: PlaywrightTarget['_tag'], uploads: PlaywrightUploads): DriverCapabilities {
	const owned = kind === 'Browser' ? 'Owned' : 'Denied';
	return {
		operations: OPERATIONS_BY_TARGET[kind],
		permissionWrites: owned,
		storageWrites: owned,
		uploadTransport: kind === 'Page' ? UNSUPPORTED : { _tag: uploads }
	};
}

function closePage(page: PW.Page) {
	return page.isClosed() ? Promise.resolve(Result.ok()) : io(() => page.close());
}

interface Live {
	readonly tab: Tab;
	readonly input: ReturnType<typeof inputOwner>;
	readonly chooser: Parameters<typeof documentDriver>[6];
}

type TabRecord = BrowserTabRecord<Live>;

const STARTING = { _tag: 'Starting' } as const;

function makeBrowserDriver(
	context: PW.BrowserContext,
	kind: PlaywrightTarget['_tag'],
	ctx: DriverAcquireContext,
	capabilities: DriverCapabilities,
	stack: CleanupStack,
	cursorPacing: CursorPacing
) {
	const ownership: PublicOwnershipMetadata = { _tag: 'BorrowedPlaywright', kind };
	const laterInit = kind === 'Browser' ? 'Inherited' : 'Page';
	const downloads = feed<DriverDownload>('playwright.download');
	const tabs = createBrowserTabs<Live>({
		view: ctx.policy.view,
		steering: ctx.steering,
		privacy: ctx.privacy,
		recoveryUrl: ctx.policy.recoveryUrl,
		journal: ctx.journal,
		appTarget: ctx.appTarget,
		stack,
		activate: ({ tab }) => io(() => tab.page.bringToFront()),
		title({ tab }, cancel) {
			const read = io(() => tab.page.title());
			// EDGE_CASE: A borrowed page's held title read cannot be stopped, so a cancel abandons it.
			return tab.origin._tag === 'Owned' ? read : unlessCancelled(cancel, 'Read', read);
		},
		stopNavigation: ({ tab }) => tab.stopNavigation(),
		document: ({ tab, input, chooser }, scope, authority, lease) =>
			documentDriver(tab, capabilities, scope, authority, lease, input, chooser),
		async openPrivate(cancel) {
			const page = await io(() => context.newPage());
			return page.isErr()
				? page
				: prepare(page.value, { _tag: 'Owned', opener: NONE }, UNPROBED, 'Private', cancel);
		},
		resize: ({ tab }, viewport) =>
			io(async () => {
				await tab.page.setViewportSize(viewport);
				tab.resize(viewport);
			}),
		load: ({ tab }, url, cancel) =>
			unlessCancelled(
				cancel,
				'Acquire',
				io(async () => {
					const response = await tab.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 0 });
					return response !== null && response.ok() ? ('Ok' as const) : ('NotOk' as const);
				})
			),
		async clearStorage({ tab }, origin) {
			const cleared = await sessionSend(tab.cdp)('Storage.clearDataForOrigin', {
				origin,
				storageTypes: SITE_STORAGE_TYPES
			});
			return cleared.map(() => {});
		},
		clearCookies: (_live, domain) => io(() => context.clearCookies({ domain })),
		closing: () => () => {}
	});
	const driver = tabs.driver(
		capabilities,
		!capabilities.operations.reads.has('ReadDownloads')
			? UNSUPPORTED
			: { _tag: 'Available', operations: { subscribe: downloads.subscribe } },
		kind === 'Page' ? 'Borrowed' : 'Owned'
	);
	const live: DriverBindingState = { _tag: 'Live', childId: 1, driver, ownership };
	function binding(state: ReturnType<typeof tabs.lifetime>): DriverBindingState {
		return state._tag === 'Closing' ? state.terminated : state._tag === 'Live' ? live : STARTING;
	}

	function prepare(
		page: PW.Page,
		origin: TabOrigin,
		probe: Probe,
		visibility: 'Public' | 'Private',
		cancel: WaitCancel = NONE,
		init: 'Context' | 'Page' | 'Inherited' = laterInit
	): Promise<Result<TabRecord, DriverError>> {
		const owned = origin._tag === 'Owned' ? ({ _tag: 'Owned', close: () => closePage(page) } as const) : origin;
		const opener = origin._tag === 'Owned' ? origin.opener : NONE;
		return tabs.open(String(tabs.nextId()), opener, owned, async (record, abort) => {
			function admission(): Result<void, DriverError> {
				return checkCancel(cancel, 'Acquire').andThen(() =>
					tabs.preparing(record) ? Result.ok() : Result.err(pageChangedError())
				);
			}
			const admitted = admission();
			if (admitted.isErr()) {
				return admitted;
			}
			const cdp = probe._tag === 'Probed' ? Result.ok(probe.cdp) : await io(() => context.newCDPSession(page));
			if (cdp.isErr()) {
				return cdp;
			}
			const scope = record.stack;
			if (probe._tag === 'Probed') {
				const transferred = probe.cleanup.transfer();
				scope.defer('detach reused Chromium probe', () => transferred.close());
			} else if (origin._tag === 'Borrowed') {
				// EDGE_CASE: Closing an owned page releases its session; a detach first can wait behind a navigation.
				scope.defer('detach page CDP session', () => detachSession(cdp.value));
			}
			const current = admission();
			if (current.isErr()) {
				return current;
			}
			listen(scope, page, 'close', () => tabs.exited(record));
			listen(record.physical, page, 'crash', () => tabs.crashed(record));
			if (origin._tag === 'Owned') {
				adoptPopups(scope, record, page, cdp.value);
			}
			const tab = await prepareTab(
				page,
				cdp.value,
				origin,
				scope,
				ctx,
				{
					nextGeneration: tabs.nextGeneration,
					commit: () => tabs.committed(record),
					diagnostic: tabs.diagnostic
				},
				init,
				admission,
				signalOf(cancel, abort)
			);
			if (tab.isErr()) {
				return tab;
			}
			const available = admission();
			if (available.isErr()) {
				return available;
			}
			const prepared = tab.value;
			// EDGE_CASE: A borrowed page belongs to its caller, so nothing is drawn on it.
			const { pointer, edge } = ctx.policy;
			const overlay = origin._tag === 'Borrowed' ? NO_OVERLAY : { pointer, edge };
			const input = inputOwner(prepared, cursorPacing, overlay, (step) =>
				tabs.presentCursor(record, step, () => cursorIcon(pageEvaluate(prepared.page), step.point))
			);
			let chooser: Live['chooser'] = UNSUPPORTED;
			let retireDialogs: () => Promise<Result<void, DriverError>> = () => Promise.resolve(Result.ok());
			if (origin._tag === 'Owned') {
				retireDialogs = installDialogs(prepared, () => tabs.promptTarget(record));
				listen(scope, page, 'download', (download: PW.Download) => {
					downloads.publish(createPlaywrightDownloadAdapter(download, String(tabs.nextId())));
				});
				chooser = {
					_tag: 'Available',
					owner: chooserOwner(chooserHost(prepared, capabilities.uploadTransport), ctx.policy.view)
				};
			}
			return Result.ok({
				live: { tab: prepared, input, chooser },
				visibility,
				retireDialogs
			});
		});
	}

	// EDGE_CASE: Playwright reports a popup only once its document answers (never on 204), so CDP announces it.
	const due = new Set<{
		readonly opener: PW.Page;
		readonly url: string;
		readonly arrive: (opened?: Promise<void>) => void;
	}>();
	function adoptPopups(scope: CleanupStack, record: TabRecord, page: PW.Page, cdp: PW.CDPSession) {
		listenProtocol(scope, cdp, 'Page.windowOpen', decodeWindowOpen, (url) => {
			if (!PAGE_ADDRESS.test(url)) {
				return;
			}
			const arrival = Promise.withResolvers<void>();
			const entry = {
				opener: page,
				url,
				arrive(opened?: Promise<void>) {
					due.delete(entry);
					arrival.resolve(opened);
				}
			};
			due.add(entry);
			tabs.announce(awaitBounded(arrival.promise, NAVIGATION_RESPONSE_TIMEOUT_MS).then(() => {}));
		});
		listen(scope, page, 'popup', (popup: PW.Page) => {
			const opened = adopt(record, popup);
			for (const entry of due) {
				if (entry.opener === page) {
					entry.arrive(opened);
					return;
				}
			}
		});
		scope.defer('drop announced popups', () => {
			for (const entry of due) {
				if (entry.opener === page) {
					entry.arrive();
				}
			}
			return Result.ok();
		});
	}
	listen(stack, context, 'response', (response: PW.Response) => {
		if (response.status() !== 204) {
			return;
		}
		for (const entry of due) {
			if (entry.url === response.url()) {
				entry.arrive();
				return;
			}
		}
	});

	function adopt(opener: TabRecord, popup: PW.Page): Promise<void> {
		const decided = tabs.popup(opener);
		if (decided.action === 'ClosePopup') {
			void tabs.background('close popup', closePage(popup));
			return Promise.resolve();
		}
		const prepared = prepare(
			popup,
			{ _tag: 'Owned', opener: { _tag: 'Opener', tabId: opener.id } },
			UNPROBED,
			'Public'
		);
		void tabs.background('prepare and foreground popup', prepared.then(decided.settle));
		return prepared.then(() => {});
	}

	listen(stack, context, 'close', () => {
		void tabs.close('Playwright context closed.');
	});
	function close() {
		return tabs.close();
	}
	return {
		close,
		async start(
			page: PW.Page,
			origin: TabOrigin,
			probe: Probe,
			cancel: WaitCancel
		): Promise<Result<AcquiredBrowser, DriverError>> {
			const init = kind === 'Browser' ? 'Context' : 'Page';
			const entry = await tabs.track(prepare(page, origin, probe, 'Public', cancel, init));
			return checkCancel(cancel, 'Acquire')
				.andThen(() => entry)
				.andThen((record) => tabs.started(record))
				.map(() => ({
					binding: {
						current: () => binding(tabs.lifetime()),
						subscribe: (listener) => tabs.watch(binding, listener)
					},
					ownership,
					replacement: { _tag: 'Unavailable' },
					close
				}));
		}
	};
}

export function playwrightDriverSource({
	target,
	cursorPacing = 'None',
	uploads = 'DataTransfer'
}: PlaywrightDriverOptions): DriverSessionSource {
	const declared = playwrightCapabilities(target._tag, uploads);

	async function acquire(ctx: DriverAcquireContext): Promise<Result<AcquiredBrowser, DriverError>> {
		const stack = createCleanupStack({ _tag: 'StderrOnly' });
		const cancel = asSignal(ctx.signal);
		const origin: TabOrigin = target._tag === 'Page' ? { _tag: 'Borrowed' } : { _tag: 'Owned', opener: NONE };
		const opened = await retireOnFailure(
			() => stack.close(),
			() =>
				Result.gen(async function* () {
					yield* checkCancel(cancel, 'Acquire');
					const probe = yield* Result.await(verifyChromiumTarget(target, stack, cancel));
					yield* checkCancel(cancel, 'Acquire');
					if (target._tag !== 'Browser') {
						const context = target._tag === 'Context' ? target.context : target.page.context();
						return Result.ok({ probe, context });
					}
					const context = yield* Result.await(
						io(() => target.browser.newContext({ viewport: DEFAULT_VIEWPORT, ...target.contextOptions }))
					);
					stack.defer('close isolated context', () => io(() => context.close()));
					yield* checkCancel(cancel, 'Acquire');
					return Result.ok({ probe, context });
				})
		);
		if (opened.isErr()) {
			return opened;
		}
		const { probe, context } = opened.value;
		const owner = makeBrowserDriver(context, target._tag, ctx, declared, stack.transfer(), cursorPacing);
		return retireOnFailure(owner.close, async () => {
			const page = target._tag === 'Page' ? Result.ok(target.page) : await io(() => context.newPage());
			return page.isErr() ? page : owner.start(page.value, origin, probe, cancel);
		});
	}

	return { _tag: 'Driver', declared, acquire };
}
