import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setImmediate as nextImmediate } from 'node:timers/promises';

import { Result } from 'better-result';
import { expect, expectTypeOf, onTestFinished, test, vi } from 'vite-plus/test';

import { createCleanupStack } from '../../src/core/cleanup.ts';
import { writeUnitMetadata } from '../../src/core/commands.ts';
import type {
	DownloadStagingPolicy,
	OperationAllowance,
	ResolvedUploadPolicy,
	ViewPolicy
} from '../../src/core/config.ts';
import {
	BROWSER_MAX_CONTENT_OUTPUT_BYTES,
	LEASE_RETIRE_TIMEOUT_MS,
	NAVIGATION_RESPONSE_TIMEOUT_MS,
	WRITE_LONG_DEADLINE_MS
} from '../../src/core/constants.ts';
import { createWriteGate } from '../../src/core/control.ts';
import type { AppTargetState } from '../../src/core/control.ts';
import type {
	AuthorizedUploadFiles,
	BrowserDriver,
	DocumentDriver,
	DocumentLease,
	DriverEvaluationContext,
	EvaluatorArgs,
	EvaluatorOp,
	DriverBindingState,
	DriverDiagnostic,
	DriverChooser,
	DriverDownload,
	DriverSelection,
	PhysicalWriteFailure,
	PreparedWrite,
	PhysicalReply,
	PhysicalRequest,
	TravelResult,
	WriteTarget
} from '../../src/core/driver.ts';
import {
	pageChangedError,
	abortedError,
	stoppedError,
	refusedError,
	CleanupFailedError,
	PageCrashedError,
	PageHiddenError,
	NONE_CLEANUP,
	driverFailure
} from '../../src/core/errors.ts';
import { extractCleanupFailure } from '../../src/core/errors.ts';
import type { DriverError } from '../../src/core/errors.ts';
import type { JsonValue } from '../../src/core/format.ts';
import type { PageFunctionResult } from '../../src/core/page-functions.ts';
import {
	APP_LOAD_TIMEOUT_MS,
	createPageChooser,
	createRouteMemory,
	createPageController,
	createPageDiagnostics,
	createPageDownloads,
	normalizeFoundRef
} from '../../src/core/page.ts';
import type {
	AdaptiveObservation,
	CommitRemoteInstall,
	DeliveryMode,
	PhysicalTravelIntent,
	PageController
} from '../../src/core/page.ts';
import { createJournalPublisher, createPrivacyVault, createTextProjector } from '../../src/core/privacy.ts';
import type {
	AttemptId,
	ControlSnapshot,
	DocumentGrant,
	DocumentId,
	DriveId,
	DriverPublication,
	JobClaim,
	OwnerId,
	PeerId,
	PromptId,
	RemoteGrant
} from '../../src/core/session-machine.ts';
import { grantStatus, initialSession, verifyGrant } from '../../src/core/session-machine.ts';
import { EMPTY_ACTIVITY } from '../../src/core/settle.ts';
import type { Activity } from '../../src/core/settle.ts';
import { asSignal, createStateCell } from '../../src/core/signal.ts';
import { createReadGate, extractAxItems, formatDownloadsReply } from '../../src/shared/browser-semantics.ts';
import type { AxFrameResult } from '../../src/shared/browser-semantics.ts';
import { browserDriver, documentDriver, fixtureDocument, unexpected } from '../fixtures/core.ts';

const none = { _tag: 'None' } as const;
const NOT_APPLIED = { _tag: 'NotApplied' } as const;
const owner = 1 as const;
// SAFETY: Stable synthetic identity for the fixture's one owner.
const ownerId = owner as OwnerId;

function echo(text: string): string {
	return text;
}

function diagnosticFixture(accountingMode: 'Shared' | 'Scoped' = 'Shared', publicText = echo) {
	const privacy = createPrivacyVault();
	const textProjector = createTextProjector(privacy, { publicText, publicUrl: echo });
	const journal = createJournalPublisher({ accountingMode, privacy, onJournal: none });
	return { privacy, textProjector, journal };
}

function cleanupStack() {
	return createCleanupStack({ _tag: 'StderrOnly' });
}

function ownedStack() {
	const stack = cleanupStack();
	onTestFinished(async () => {
		await stack.close();
	});
	return stack;
}

function useFakeTimers(): void {
	vi.useFakeTimers();
	onTestFinished(() => {
		vi.useRealTimers();
	});
}

async function tempDir(prefix: string) {
	const parent = join(process.cwd(), 'tmp');
	await mkdir(parent, { recursive: true });
	const directory = await mkdtemp(join(parent, prefix));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

const PRIVATE_STAGING = { _tag: 'Private' } as const;

function stubTempDir(path: string): void {
	vi.stubEnv('TMPDIR', path);
	onTestFinished(function restoreEnv() {
		vi.unstubAllEnvs();
	});
}

function downloadStore(policy: DownloadStagingPolicy, publicText = echo) {
	const root = ownedStack();
	const { privacy, textProjector, journal } = diagnosticFixture('Shared', publicText);
	const store = createPageDownloads(policy, root, journal, textProjector, privacy);
	return { store, root, journal, textProjector, privacy };
}

function noOp(): void {}

function noImpl<A>(): Promise<Result<A, DriverError>> {
	return Promise.resolve(Result.err(stoppedError('Not exercised in this fixture.')));
}

function nonInput<A>(target: WriteTarget, submit: PreparedWrite<A>['submit']) {
	return { _tag: 'NonInput', target, check: { _tag: 'Standard' }, cleanup: { _tag: 'NotRequired' }, submit } as const;
}

function fixtureChoosers(
	intercept: Extract<DocumentDriver['choosers'], { _tag: 'Available' }>['operations']['intercept']
) {
	const listeners = new Set<(chooser: DriverChooser) => void>();
	const choosers = {
		_tag: 'Available',
		operations: {
			intercept,
			subscribe(listener: (chooser: DriverChooser) => void) {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			}
		}
	} as const;
	return { choosers, listeners };
}

function noopWrite(): never {
	throw new Error('Not exercised in this fixture.');
}

function testDocId(generation: number): DocumentId {
	return fixtureDocument(generation).generation;
}

function answering<Op extends EvaluatorOp>(
	expected: Op,
	answer: (
		args: EvaluatorArgs<Op>,
		ctx: DriverEvaluationContext
	) => PageFunctionResult<Op> | Promise<PageFunctionResult<Op>>
): DocumentDriver['evaluate'] {
	async function evaluate(op: EvaluatorOp, args: EvaluatorArgs<EvaluatorOp>, ctx: DriverEvaluationContext) {
		if (op !== expected) {
			return noImpl<PageFunctionResult<EvaluatorOp>>();
		}
		// SAFETY: The checked operation selects the argument tuple accepted by this fixture.
		return Result.ok(await answer(args as EvaluatorArgs<Op>, ctx));
	}
	// SAFETY: This fixture returns a result only when the requested operation matches its typed answer.
	return evaluate as DocumentDriver['evaluate'];
}

const driverCapabilities = documentDriver.capabilities;

function fixtureLease(grant: DocumentGrant, extra: Partial<DocumentDriver> = {}) {
	const publication = createStateCell<DriverPublication>({
		url: 'http://app.local/login',
		framePublication: 1,
		viewport: { width: 800, height: 600 }
	});
	const counts = { disposed: 0, unsubscribedBeforeDispose: 0 };
	const activity = createStateCell(EMPTY_ACTIVITY);
	const driver: DocumentDriver = {
		...documentDriver,
		sourceRevision: 1,
		publication: () => publication.get(),
		subscribePublication: (listener) => publication.subscribe(listener),
		activityNow: () => activity.get(),
		subscribeActivity: (listener) => activity.subscribe(listener),
		subscribePrompts: () => noOp,
		evaluate: noImpl,
		startQuiet: noopWrite,
		image: noImpl,

		...extra
	};
	const lease: DocumentLease = {
		id: grant.grantId,
		grant,
		driver,
		async dispose() {
			counts.disposed++;
			if (publication.listenerCount() === 0) {
				counts.unsubscribedBeforeDispose++;
			}
			return Result.ok();
		}
	};
	return { lease, counts, publication, activity };
}

function appSpec(app: number, publicOrigin = 'http://app.local') {
	return { epoch: app, app, address: 'http://app.local/login', upstream: 'http://app.local', publicOrigin };
}

function fixturePage(
	mode: 'StaticWeb' | 'App' | 'RefuseAdoption' = 'StaticWeb',
	options: {
		publicOrigin?: string;
		browserOperations?: OperationAllowance;
		uploads?: ResolvedUploadPolicy;
		view?: ViewPolicy;
	} = {}
) {
	const appState = createStateCell<AppTargetState>(
		mode === 'App'
			? {
					_tag: 'AppTarget',
					sourceRevision: 1,
					refreshFloor: 1,
					target: { _tag: 'Stable', spec: appSpec(1, options.publicOrigin ?? 'http://app.local') }
				}
			: { _tag: 'StaticWeb' }
	);
	function appTargetNow() {
		return appState.get();
	}
	const routes = createRouteMemory(appTargetNow);
	const selection = createStateCell<DriverSelection>({ _tag: 'Starting' });
	const control = createStateCell<ControlSnapshot>({
		phase: { _tag: 'Active' },
		display: 'Headless',
		owner: { _tag: 'Manual', claim: ownerId },
		steering: 'agent',
		visibilityVersion: 0,
		remote: { _tag: 'Idle' },
		prompt: none
	});
	const diagnostics = new Set<(event: DriverDiagnostic) => void>();
	let cursorSources = 0;
	const driver: BrowserDriver = {
		...browserDriver,
		capabilities: {
			...browserDriver.capabilities,
			operations: options.browserOperations ?? browserDriver.capabilities.operations
		},
		bindingAuthority: {
			status: (grant) => grantStatus(control.get().remote, grant),
			verify: (grant, required) => verifyGrant(control.get().remote, grant, required)
		},
		subscribeSelection: (listener) => selection.subscribe(listener),
		subscribeDiagnostics(listener) {
			diagnostics.add(listener);
			return () => {
				diagnostics.delete(listener);
			};
		},
		subscribeCursor() {
			cursorSources++;
			return () => {
				cursorSources--;
			};
		},
		close: async () => Result.ok()
	};
	const binding = createStateCell<DriverBindingState>({
		_tag: 'Live',
		childId: 1,
		driver,
		ownership: { _tag: 'HostDriver', kind: 'Fixture' }
	});
	const root = ownedStack();
	const { privacy, textProjector, journal } = diagnosticFixture('Scoped');
	function commitRemoteInstall(
		...[event, prospective, commitPage]: Parameters<CommitRemoteInstall>
	): ReturnType<CommitRemoteInstall> {
		expect(prospective.document).toBe(event.document);
		if (mode === 'RefuseAdoption') {
			return 'Superseded';
		}
		const session = control.stageSet({
			...control.get(),
			remote: { _tag: 'Attached', grant: event.grant, drive: event.grant.drive }
		})();
		const page = commitPage();
		if (session._tag === 'Changed') {
			session.notify();
		}
		if (page._tag === 'Changed') {
			page.notify();
		}
		return 'Applied';
	}
	const page = createPageController({
		navigation: { _tag: 'WebHttpOnly' },
		uploads: options.uploads ?? { _tag: 'Roots', roots: [join(process.cwd(), 'tmp')], staging: PRIVATE_STAGING },
		downloads: { _tag: 'SessionTemp' },
		privacy,
		textProjector,
		journal,
		getControl: () => control.get(),
		subscribeControl: (listener) => control.subscribe(listener),
		binding: {
			current: () => binding.get(),
			subscribe: (listener) => binding.subscribe(listener)
		},
		commitRemoteInstall,
		cleanupStack: root,
		createStack: cleanupStack,
		devRoutes: 'Disabled',
		routes,
		view: options.view ?? { _tag: 'Page', forms: 'Direct' },
		getAppTarget: appTargetNow,
		deliveryOwner() {
			return { _tag: 'Eligible', owner: control.get().owner.claim };
		}
	});
	function select(lease: DocumentLease, id: number) {
		selection.set({
			_tag: 'Selected',
			selectionId: id,
			generation: testDocId(id),
			grant: lease.grant,
			acquire: async () => Result.ok(lease)
		});
	}
	async function install(lease = fixtureLease(nativeGrant(1)).lease, id = 1) {
		select(lease, id);
		const document = (await page.document(none)).unwrap();
		return page.resolveWriteTarget(document).unwrap();
	}

	function diagnostic(event: DriverDiagnostic): void {
		for (const listener of diagnostics) {
			listener(event);
		}
	}
	function visits() {
		return journal.recent().filter((event) => event.type === 'page_visit');
	}
	return {
		page,
		root,
		control,
		binding,
		selection,
		select,
		install,
		diagnostic,
		visits,
		privacy,
		journal,
		appState,
		routes,
		cursorSources: () => cursorSources
	};
}

function remoteGrant(): RemoteGrant {
	const drive = {
		// SAFETY: Synthetic driver identity.
		id: 1 as DriveId,
		peer: {
			// SAFETY: Synthetic peer identity.
			id: 1 as PeerId,
			document: 1,
			targetEpoch: 1
		},
		// SAFETY: Synthetic attempt identity.
		attempt: 1 as AttemptId,
		owner: ownerId,
		steering: 'person'
	} as const;
	return { _tag: 'Remote', grantId: 4, drive };
}

function adopting(h: ReturnType<typeof fixturePage>, grant: RemoteGrant): void {
	h.control.set({
		...h.control.get(),
		remote: { _tag: 'Adopting', grant, drive: grant.drive, clock: { id: grant.drive.attempt, deadline: 5 } }
	});
}

function deferLease() {
	return Promise.withResolvers<Result<DocumentLease, DriverError>>();
}

test('the agent overlay shows while the agent drives a document and is removed while a person or a close does', async function () {
	const h = fixturePage();
	function overlaid(grant: number, contextId = 'native') {
		const shown: string[] = [];
		const { lease } = fixtureLease(
			{ _tag: 'Native', grantId: grant, contextId },
			{
				agentOverlay: {
					_tag: 'Available',
					operations: {
						async show(visibility) {
							shown.push(visibility);
							return Result.ok();
						}
					}
				}
			}
		);
		return { lease, shown };
	}
	function steer(steering: ControlSnapshot['steering']) {
		h.control.set({ ...h.control.get(), steering });
	}
	const first = overlaid(1);
	await h.install(first.lease, 1);
	expect(first.shown).toEqual(['Shown']);
	steer('handoff');
	steer('person');
	steer('handoff');
	steer('agent');
	expect(first.shown).toEqual(['Shown', 'Hidden', 'Shown']);
	const navigated = overlaid(2);
	await h.install(navigated.lease, 2);
	expect([first.shown.length, navigated.shown]).toEqual([3, ['Shown']]);
	const otherTab = overlaid(3, 'other');
	await h.install(otherTab.lease, 3);
	expect([navigated.shown, otherTab.shown]).toEqual([['Shown', 'Hidden'], ['Shown']]);
	h.control.set({ ...h.control.get(), phase: { _tag: 'Closing', reason: 'test' } });
	expect(otherTab.shown).toEqual(['Shown', 'Hidden']);
	await h.root.close();
});

test('the agent overlay is never removed where it was not shown, is shown again after a failure, and a close waits briefly for its removal', async function () {
	const h = fixturePage();
	const sent: string[] = [];
	let shows = 0;
	const { lease } = fixtureLease(nativeGrant(1), {
		agentOverlay: {
			_tag: 'Available',
			operations: {
				show(visibility) {
					sent.push(visibility);
					if (visibility === 'Hidden') {
						return new Promise(() => {});
					}
					shows++;
					return Promise.resolve(shows === 1 ? Result.err(refusedError('Not yet.')) : Result.ok());
				}
			}
		}
	});
	function steer(steering: ControlSnapshot['steering']) {
		h.control.set({ ...h.control.get(), steering });
	}
	steer('person');
	await h.install(lease, 1);
	expect(sent).toEqual([]);
	steer('agent');
	await nextImmediate();
	h.control.set({ ...h.control.get(), visibilityVersion: 1 });
	await nextImmediate();
	h.control.set({ ...h.control.get(), visibilityVersion: 2 });
	expect(sent).toEqual(['Shown', 'Shown']);
	const started = performance.now();
	await h.root.close();
	const waited = performance.now() - started;
	expect(sent).toEqual(['Shown', 'Shown', 'Hidden']);
	expect(waited).toBeGreaterThanOrEqual(450);
	expect(waited).toBeLessThan(2000);
});

test('an agent overlay whose draw reported a failure is still removed', async function () {
	const h = fixturePage();
	const sent: string[] = [];
	const { lease } = fixtureLease(nativeGrant(1), {
		agentOverlay: {
			_tag: 'Available',
			operations: {
				async show(visibility) {
					sent.push(visibility);
					return visibility === 'Shown' ? Result.err(refusedError('The reply was lost.')) : Result.ok();
				}
			}
		}
	});
	await h.install(lease, 1);
	await nextImmediate();
	h.control.set({ ...h.control.get(), steering: 'person' });
	expect(sent).toEqual(['Shown', 'Hidden']);
	await h.root.close();
});

test('page-atomic-remote-install', async function () {
	const h = fixturePage();
	const grant = remoteGrant();
	const fixture = fixtureLease(grant);
	const views: string[] = [];
	adopting(h, grant);
	h.control.subscribe(function changed(control) {
		if (control.remote._tag === 'Attached') {
			const ready = h.page.witness();
			expect(ready._tag).toBe('Ready');
			views.push('control');
		}
	});
	h.page.subscribeSlot(function changed(view) {
		if (view._tag === 'Ready') {
			expect(h.control.get().remote._tag).toBe('Attached');
			expect(view.document.grant).toBe(grant);
			views.push('page');
		}
	});
	const result = await h.page.adoptRemoteDocument(grant, async () => Result.ok(fixture.lease), none);
	expect(result.isOk()).toBe(true);
	expect(views).toEqual(['control', 'page']);
	expect(h.visits()).toHaveLength(1);
	expect(h.visits()[0]?.details.url).toBe('http://app.local/login');
	await h.root.close();
	expect(fixture.counts).toEqual({ disposed: 1, unsubscribedBeforeDispose: 1 });
});

test('page-atomic-remote-install-refusal-disposes-exact-lease', async function () {
	const h = fixturePage('RefuseAdoption');
	const grant = remoteGrant();
	const fixture = fixtureLease(grant);
	adopting(h, grant);
	const notices: string[] = [];
	h.page.subscribeSlot(function changed(view) {
		notices.push(view._tag);
	});
	const result = await h.page.adoptRemoteDocument(grant, async () => Result.ok(fixture.lease), none);
	expect(result.isErr() && result.error._tag).toBe('PageChanged');
	expect(notices).toEqual(['Starting']);
	expect(h.page.witness()._tag).toBe('Starting');
	expect(h.visits()).toHaveLength(0);
	expect(h.control.get().remote._tag).toBe('Adopting');
	expect(fixture.counts).toEqual({ disposed: 1, unsubscribedBeforeDispose: 1 });
	await h.root.close();
	expect(fixture.counts.disposed).toBe(1);
});

test('lease-transaction-supersedes-late-native-acquisition', async function () {
	const h = fixturePage();
	const first = fixtureLease({ _tag: 'Native', grantId: 1, contextId: 'first' });
	const second = fixtureLease({ _tag: 'Native', grantId: 2, contextId: 'second' });
	const late = deferLease();
	const entered = Promise.withResolvers<AbortSignal>();
	const generations: DocumentId[] = [];
	h.page.subscribeSlot(function changed(view) {
		if (view._tag === 'Ready') {
			generations.push(view.document.generation);
		}
	});
	h.selection.set({
		_tag: 'Selected',
		selectionId: 1,
		generation: testDocId(1),
		grant: first.lease.grant,
		acquire(signal) {
			entered.resolve(signal);
			return late.promise;
		}
	});
	const signal = await entered.promise;
	const third = fixtureLease(second.lease.grant);
	const leases = [second.lease, third.lease];
	h.selection.set({
		_tag: 'Selected',
		selectionId: 2,
		generation: testDocId(2),
		grant: second.lease.grant,
		async acquire() {
			return Result.ok(leases.shift() ?? unexpected());
		}
	});
	const target = h.page.resolveWriteTarget((await h.page.document(none)).unwrap()).unwrap();
	expect(signal.aborted).toBe(true);
	late.resolve(Result.ok(first.lease));
	await vi.waitFor(function settled() {
		expect(first.counts.disposed).toBe(1);
	});
	expect(generations).toEqual([testDocId(2)]);
	expect(second.counts.disposed).toBe(0);
	expect((await h.page.retireLease(target)).isOk()).toBe(true);
	expect((await h.page.retireLease(target)).isOk()).toBe(true);
	expect(second.counts).toEqual({ disposed: 1, unsubscribedBeforeDispose: 1 });
	const current = h.page.resolveWriteTarget((await h.page.document(none)).unwrap()).unwrap();
	expect([current.lease, current.document.generation, third.counts.disposed]).toEqual([third.lease, testDocId(2), 0]);
});

test('page-hears-the-driver-cursor-only-while-a-cursor-listener-exists', async function () {
	const h = fixturePage('App');
	await h.install();
	const heard = [h.cursorSources()];
	const first = h.page.subscribeCursor(() => {});
	const second = h.page.subscribeCursor(() => {});
	heard.push(h.cursorSources());
	first();
	heard.push(h.cursorSources());
	second();
	heard.push(h.cursorSources());
	expect(heard).toEqual([0, 1, 1, 0]);
});

test('page slot publishes a frozen copy of the native grant and leaves the driver its own object', async function () {
	const h = fixturePage();
	const { lease } = fixtureLease(nativeGrant(1), { subscribePublication: () => noOp });
	const { document } = await h.install(lease);
	expect(Object.isFrozen(document.grant)).toBe(true);
	expect(document.grant).not.toBe(lease.grant);
	expect(Object.isFrozen(lease.grant)).toBe(false);
});

test('page-settle-publishes-synchronously-without-weakening-the-write-fence', async function () {
	const h = fixturePage();
	const fake = fixtureLease(nativeGrant(1), { subscribePublication: () => noOp });
	const target = await h.install(fake.lease);
	const { document } = target;
	const settle = h.page.settleSlot();
	if (settle._tag !== 'Ready') {
		throw new Error('Expected a ready settle slot.');
	}

	const viewport = { ...document.viewport, width: document.viewport.width + 1 };
	const mismatched = h.page.resolveWriteTarget({ ...document, viewport });
	expect(mismatched.isErr() && mismatched.error._tag).toBe('PageChanged');
	fake.publication.set({ ...fake.publication.get(), viewport });

	expect(settle.publish().isOk()).toBe(true);
	expect(h.page.witness()).toMatchObject({ _tag: 'Ready', document: { viewport } });
	const stale = h.page.verifyWriteTarget(target, { _tag: 'Standard' });
	expect(stale.isErr() && stale.error._tag).toBe('PageChanged');
});

test('page-remote-adoption-abort-joins-late-lease-disposal', async function () {
	const h = fixturePage();
	const grant = remoteGrant();
	const fixture = fixtureLease(grant);
	adopting(h, grant);
	const late = deferLease();
	const entered = Promise.withResolvers<AbortSignal>();
	const abort = new AbortController();
	const pending = h.page.adoptRemoteDocument(
		grant,
		function acquire(signal) {
			entered.resolve(signal);
			return late.promise;
		},
		{ _tag: 'Signal', signal: abort.signal }
	);
	const signal = await entered.promise;
	expect(await h.page.document(none)).toMatchObject({ error: { _tag: 'PageHidden' } });
	abort.abort('fixture cancelled');
	late.resolve(Result.ok(fixture.lease));
	const result = await pending;
	expect(result.isErr() && result.error._tag).toBe('Aborted');
	expect(signal.aborted).toBe(true);
	expect(h.page.witness()._tag).toBe('Starting');
	expect(h.visits()).toHaveLength(0);
	expect(fixture.counts).toEqual({ disposed: 1, unsubscribedBeforeDispose: 1 });
});

test('page-chooser-newer-offer-and-no-uncertain-retry', async function () {
	const h = fixturePage();
	const target = await h.install(fixtureLease(nativeGrant(2)).lease);
	const { document } = target;
	const choices: number[] = [];
	const chooser = createPageChooser(function eligible() {
		return { _tag: 'Eligible' };
	}, noOp);
	chooser.subscribe(function changed(view) {
		choices.push(view._tag === 'Open' ? view.id : 0);
	});
	const known = Promise.withResolvers<Result<void, PhysicalWriteFailure>>();
	const firstSubmitted = Promise.withResolvers<void>();
	const first: DriverChooser = {
		id: 1,
		multiplicity: 'Single',
		accept: '.csv',
		apply() {
			firstSubmitted.resolve();
			return known.promise;
		}
	};
	const second: DriverChooser = {
		id: 2,
		multiplicity: 'Single',
		accept: '.csv',
		async apply() {
			return Result.err({
				cause: stoppedError('uncertain'),
				cleanup: none,
				disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } }
			});
		}
	};
	const checked = vi.fn((_target: WriteTarget, check: Parameters<PageController['verifyWriteTarget']>[1]) =>
		check._tag === 'ChooserOffer' ? chooser.verify(check) : Result.err(pageChangedError())
	);
	const gate = realGate(h.page, undefined, checked);
	const files = ONE_FILE;
	chooser.transition({ _tag: 'Offer', offer: { chooser: first, target, owner: ownerId } });
	const pending = chooser.applyOffer(document.generation, 1, files, gate);
	await firstSubmitted.promise;
	chooser.transition({ _tag: 'Offer', offer: { chooser: second, target, owner: ownerId } });
	known.resolve(
		Result.err({ cause: stoppedError('not applied'), disposition: { _tag: 'NotApplied' }, cleanup: none })
	);
	expect((await pending).isErr()).toBe(true);
	expect(choices).toEqual([0, 1, 0, 2]);
	chooser.transition({ _tag: 'Offer', offer: { chooser: first, target, owner: ownerId } });
	expect((await chooser.applyOffer(document.generation, 1, files, gate)).isErr()).toBe(true);
	expect(choices.slice(-3)).toEqual([1, 0, 1]);
	chooser.transition({ _tag: 'Offer', offer: { chooser: second, target, owner: ownerId } });
	expect((await chooser.applyOffer(document.generation, 2, files, gate)).isErr()).toBe(true);
	expect(choices.slice(-2)).toEqual([2, 0]);
	expect((await chooser.applyOffer(document.generation, 2, files, gate)).isErr()).toBe(true);
	expect(checked.mock.calls.map(([, check]) => check._tag)).toEqual(['ChooserOffer', 'ChooserOffer', 'ChooserOffer']);
});

test('page-diagnostic-prefix-retains-later-rows-and-watermark', function () {
	const { journal, textProjector, privacy } = diagnosticFixture();
	const diagnostics = createPageDiagnostics(textProjector, journal);
	privacy.registerPrivate('fixture-secret');
	for (let i = 1; i <= 100; i++) {
		diagnostics.append({ source: 'browser', entry: { message: 'fixture-secret', i } });
	}
	const sample = diagnostics.sampleDiagnostics('browser');
	expect(sample.entries).toHaveLength(100);
	expect(sample.prefix).toEqual([{ source: 'browser', through: 100 }]);
	const commit = diagnostics.stageDiagnostics(sample.prefix);
	expect(diagnostics.sampleDiagnostics('browser').entries).toHaveLength(100);
	for (let i = 101; i <= 201; i++) {
		diagnostics.append({ source: 'browser', entry: { message: 'fixture-secret', i } });
	}
	expect(commit()._tag).toBe('Changed');
	expect(commit()._tag).toBe('Unchanged');
	expect(diagnostics.sampleDiagnostics('browser').entries).toHaveLength(100);
	expect(diagnostics.snapshot({ browser: 0, network: 0 }).errors).toEqual({
		_tag: 'Delta',
		value: { browser: 201, network: 0, latest: '[private]' }
	});
	expect(JSON.stringify(journal.recent())).not.toContain('fixture-secret');
});

test('page-live-find-normalizes-five-renderer-verdicts', function () {
	expect(normalizeFoundRef({ _tag: 'Found', ref: 'r1e2', tier: 'Direct' })).toEqual({ _tag: 'Found', ref: 'r1e2' });
	expect(normalizeFoundRef({ _tag: 'NotFound' })).toEqual({ _tag: 'Missing' });
	expect(normalizeFoundRef({ _tag: 'BlockedBeforeInput', reason: 'Disabled' })).toEqual({
		_tag: 'BlockedBeforeInput',
		reason: 'Disabled'
	});
	expect(normalizeFoundRef({ _tag: 'Ambiguous', count: 12 })).toEqual({ _tag: 'Ambiguous', count: 12 });
	expect(normalizeFoundRef({ _tag: 'IncompleteScan' })).toEqual({ _tag: 'IncompleteScan' });
});

const job: JobClaim = { jobId: 1, attribution: { _tag: 'Shared' }, epoch: ownerId, by: 'agent', access: 'Read' };
const delivery: DeliveryMode = { _tag: 'Command', recipient: job };
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 40, 0, 80, 1, 1, 0x11, 0]);

function observeRequest() {
	return {
		_tag: 'Observe',
		deliveryStack: ownedStack(),
		screenshotMode: 'Auto',
		clip: none,
		delivery,
		outline: 'Auto',
		refs: 'Auto'
	} as const;
}

const ONE_FILE = {
	_tag: 'TransferredBytes',
	files: [{ name: 'manifest.csv', mimeType: 'text/csv', byteCount: 0, bytes: new Uint8Array() }]
} as const;
const ARRIVED = { movement: 'moved', arrival: { _tag: 'Current' } } as const;

async function testImage() {
	return Result.ok(jpeg);
}

async function* byteStream(text: string) {
	yield Buffer.from(text);
}

function capturedDigest(epoch: number): PageFunctionResult<'pageDigest'> {
	return {
		title: 'test',
		axFallback: { _tag: 'Skip' },
		top: 0,
		left: 0,
		height: 600,
		view: 600,
		domRevision: 1,
		headings: ['Test'],
		outline: [{ kind: 'h1', label: 'Test', pct: 0 }],
		refs: [{ ref: `r${epoch}e2`, tier: 'Direct', role: 'button', name: 'Test', row: '', isNew: true }]
	};
}

function acceptedObservation(observation: AdaptiveObservation, mode: DeliveryMode) {
	if (observation.publication._tag !== 'Outward') {
		throw new Error('Expected outward observation.');
	}
	const accepted = observation.publication.propose(mode);
	if (accepted._tag !== 'Accepted') {
		throw new Error('Expected accepted observation.');
	}
	return accepted;
}

function publishedObservation(observation: AdaptiveObservation, mode: DeliveryMode) {
	const accepted = acceptedObservation(observation, mode);
	if (accepted.next.refs._tag !== 'Published') {
		throw new Error('Expected published refs.');
	}
	return { ...accepted, refs: accepted.next.refs };
}

function commitObservation(page: PageController, observation: AdaptiveObservation, mode: DeliveryMode = delivery) {
	return page.stageHistory(acceptedObservation(observation, mode).next)();
}

test('page-capture-2-attempt-and-atomic-accept', async function () {
	const h = fixturePage();
	const firstRead = Promise.withResolvers<() => void>();
	let reads = 0;
	let images = 0;
	let cancelled = 0;
	const fake = fixtureLease(nativeGrant(1), {
		async image() {
			images++;
			return Result.ok(jpeg);
		},
		evaluate: answering('pageDigest', async function digest(args, ctx) {
			reads++;
			if (reads === 1 && ctx._tag === 'Read' && ctx.cancel._tag === 'Signal') {
				const signal = ctx.cancel.signal;
				const released = Promise.withResolvers<void>();
				function stop() {
					cancelled++;
					released.resolve();
				}
				signal.addEventListener('abort', stop, { once: true });
				firstRead.resolve(function check() {
					expect(signal.aborted).toBe(true);
				});
				await released.promise;
			}
			const epoch = reads === 1 ? 1 : 2;
			expect(args[1]).toMatchObject({ epoch });
			return capturedDigest(epoch);
		})
	});
	await h.install(fake.lease);
	h.diagnostic({ source: 'browser', entry: { message: 'error' } });
	const request = observeRequest();
	const first = h.page.capture(request, none);
	const checkCancelled = await firstRead.promise;
	fake.publication.set({ ...fake.publication.get(), framePublication: 2 });
	const observation = (await first).unwrap();
	checkCancelled();
	expect(reads).toBe(2);
	expect(cancelled).toBe(1);
	expect(images).toBe(1);
	expect(observation.document.framePublication).toBe(2);
	expect(observation.screenshot._tag === 'Image' && observation.screenshot.imageSize).toEqual({
		width: 80,
		height: 40
	});
	if (observation.publication._tag !== 'Outward') {
		throw new Error('Expected outward capture');
	}
	expect(observation.publication.propose({ ...delivery, recipient: { ...job, jobId: 2 } })).toEqual({
		_tag: 'Superseded'
	});
	const accepted = publishedObservation(observation, delivery);
	const ref = `r${accepted.refs.epoch}e2`;
	expect(h.page.publishedRefEpoch(observation.document, ref)).toEqual({ _tag: 'Missing' });
	expect(accepted.next.lastScreen._tag).toBe('Delivered');
	expect(accepted.next.outline._tag).toBe('Shown');
	expect(accepted.next.errorWatermark).toEqual({ browser: 1, network: 0 });
	const commit = h.page.stageHistory(accepted.next);
	expect(commit()._tag).toBe('Changed');
	expect(commit()._tag).toBe('Unchanged');
	expect(h.page.publishedRefEpoch(observation.document, ref)).toEqual({
		_tag: 'Found',
		epoch: accepted.refs.epoch
	});
	expect(observation.publication.propose(delivery)).toEqual({ _tag: 'Superseded' });
	const same = (await h.page.capture(request, none)).unwrap();
	expect(same.screenshot).toEqual({ _tag: 'Omitted', reason: 'Unchanged' });
	expect(images).toBe(1);
	const sameAccepted = publishedObservation(same, delivery);
	h.page.stageHistory(sameAccepted.next)();
	const itemsDelivery = { _tag: 'ItemsOnly', job } as const;
	h.diagnostic({ source: 'network', entry: { url: 'http://app.local/api?token=never-expose', status: 500 } });
	const itemsSample = (
		await h.page.capture(
			{
				...request,
				screenshotMode: 'None',
				refs: 'ItemsOnly',
				delivery: itemsDelivery
			},
			none
		)
	).unwrap();
	const items = publishedObservation(itemsSample, itemsDelivery);
	if (items.projection._tag !== 'Items') {
		throw new Error('Expected a proposed set of ref items.');
	}
	expect(items.projection.items).toHaveLength(1);
	expect(items.next.lastScreen).toBe(accepted.next.lastScreen);
	expect(items.next.outline).toBe(accepted.next.outline);
	expect(items.refs.acceptedSample).toBe(sameAccepted.refs.acceptedSample);
	expect(items.next.errorWatermark).toEqual({ browser: 1, network: 1 });
});

async function credentialTarget(h: ReturnType<typeof fixturePage>, url = 'http://app.local/login') {
	const fake = fixtureLease(nativeGrant(1), {
		evaluate: answering('findRef', () => ({ _tag: 'Found', tier: 'Direct', ref: 'r1e2' }))
	});
	fake.publication.set({ ...fake.publication.get(), url });
	const target = await h.install(fake.lease);
	const check = {
		_tag: 'CredentialField',
		expectedOrigin: new URL(url).origin,
		expectedRef: 'r1e2',
		expectedEpoch: 1,
		field: { leaseId: target.lease.id, contextId: 'native', elementId: 'password' }
	} as const;
	return { fake, target, check };
}

test('page-credential-dispatch-fence-race', async function () {
	const h = fixturePage('App');
	const { fake, target, check } = await credentialTarget(h);
	const { document } = target;
	expect(
		(await h.page.findRef(document.generation, { name: { _tag: 'Text', text: 'Password' } }, none)).unwrap()
	).toEqual({
		_tag: 'Found',
		ref: 'r1e2'
	});
	expect(h.page.verifyWriteTarget(target, check).isOk()).toBe(true);
	const stale = h.page.verifyWriteTarget(target, { ...check, expectedEpoch: 2 });
	expect(stale.isErr() && stale.error._tag).toBe('PageChanged');
	fake.publication.set({ ...fake.publication.get(), url: 'http://evil.example/login' });
	const changed = h.page.verifyWriteTarget(target, check);
	expect(changed.isErr() && changed.error._tag).toBe('PageChanged');
});

function fileOffer(
	id: string,
	byteStream: AsyncIterable<Uint8Array>,
	work: Partial<Pick<DriverDownload, 'cancel' | 'releaseSource'>> = {}
) {
	const calls = { cancel: 0, release: 0 };
	const offer: DriverDownload = {
		guid: id,
		suggestedFilename: 'manifest.csv',
		source: {
			_tag: 'Stream',
			async open() {
				return Result.ok(byteStream);
			}
		},
		async cancel() {
			calls.cancel++;
			return work.cancel ? work.cancel() : Result.ok();
		},
		async releaseSource() {
			calls.release++;
			return work.releaseSource ? work.releaseSource() : Result.ok();
		}
	};
	return { offer, calls };
}

const listAll = { _tag: 'ListAll' } as const;

test('page-download-session-temp-deleted-on-close', async function () {
	const baseDir = await tempDir('page-download-test-');
	const { root: disposable, store: session } = downloadStore({ _tag: 'SessionTemp' });
	const { root: durable, store: configured } = downloadStore({ _tag: 'ConfiguredDir', baseDir });
	const content = 'column1,column2\n1,2\n';
	const a = fileOffer('a', byteStream(content));
	const b = fileOffer('b', byteStream(content));
	session.offerDownload(a.offer);
	configured.offerDownload(b.offer);
	const [first, second] = await Promise.all([session.downloads(listAll, none), configured.downloads(listAll, none)]);
	const [x] = first.unwrap().items;
	const [y] = second.unwrap().items;
	if (x?.state._tag !== 'Completed' || y?.state._tag !== 'Completed') {
		throw new Error('Expected two completed files.');
	}
	expect(await readFile(x.state.path, 'utf8')).toBe(content);
	expect(await readFile(y.state.path, 'utf8')).toBe(content);
	expect(x.state.byteCount).toBe(Buffer.byteLength(content));
	expect(x.state.sha256).toMatch(/^[a-f0-9]{64}$/);
	expect(a.calls).toEqual({ cancel: 0, release: 1 });
	expect(b.calls).toEqual({ cancel: 0, release: 1 });
	expect(JSON.stringify([x, y])).not.toContain('tempPath');
	await disposable.close();
	await durable.close();
	await expect(readFile(x.state.path)).rejects.toMatchObject({ code: 'ENOENT' });
	expect(await readFile(y.state.path, 'utf8')).toBe(content);
});

test('page-download-retries-an-unavailable-namespace-after-concurrent-offers', async function () {
	const working = await tempDir('download-retry-');
	const baseDir = join(working, 'namespace');
	await writeFile(baseDir, 'not a directory');
	const { store, root } = downloadStore({ _tag: 'ConfiguredDir', baseDir });
	const a = fileOffer('a', byteStream('a'));
	const b = fileOffer('b', byteStream('b'));
	store.offerDownload(a.offer);
	store.offerDownload(b.offer);
	const failed = (await store.downloads(listAll, none)).unwrap();
	expect(failed.items.map((row) => row.state._tag)).toEqual(['Failed', 'Failed']);
	expect([a.calls, b.calls]).toEqual([
		{ cancel: 1, release: 1 },
		{ cancel: 1, release: 1 }
	]);
	await rm(baseDir);
	store.offerDownload(fileOffer('retry', byteStream('retry')).offer);
	const [row] = (await store.downloads({ _tag: 'Single', downloadId: 'download-003' }, none)).unwrap().items;
	if (row?.state._tag !== 'Completed') {
		throw new Error('Expected the third download to complete.');
	}
	await root.close();
	expect(await readFile(row.state.path, 'utf8')).toBe('retry');
	expect(await readdir(baseDir)).toHaveLength(1);
});

test('page-download-failing-stream-preserves-its-cause', async function () {
	const { store, root } = downloadStore({ _tag: 'SessionTemp' });
	async function* broken() {
		yield Buffer.from('partial');
		throw new Error('download pipe disconnected');
	}
	const file = fileOffer('broken', broken());
	store.offerDownload(file.offer);
	const failed = (await store.downloads(listAll, none)).unwrap();
	expect(failed.items[0]?.state).toMatchObject({
		_tag: 'Failed',
		error: { _tag: 'Refused', message: 'download pipe disconnected' }
	});
	expect(file.calls).toEqual({ cancel: 1, release: 1 });
	expect((await root.close()).isOk()).toBe(true);
});

test('page-download-rename-failure-survives-temporary-removal-failure', async function () {
	const working = await tempDir('download-cleanup-');
	const baseDir = join(working, 'staging-parent');
	const moved = join(working, 'moved');
	const { store, root } = downloadStore({ _tag: 'ConfiguredDir', baseDir });
	const file = fileOffer('blocked', byteStream('content'), {
		async releaseSource() {
			await rename(baseDir, moved);
			await writeFile(baseDir, 'blocks rename and removal');
			return Result.ok();
		}
	});
	store.offerDownload(file.offer);
	const result = (await store.downloads(listAll, none)).unwrap();
	await rm(baseDir);
	await rename(moved, baseDir);
	const [row] = result.items;
	if (row?.state._tag !== 'Failed') {
		throw new Error('Expected download failure.');
	}
	expect(row.state.error.message).toContain('rename');
	expect(extractCleanupFailure(row.state.error)).toMatchObject({
		_tag: 'Failed',
		error: {
			// EDGE_CASE: Bun reports EFAULT where Node reports ENOTDIR for a removal under a path that became a file.
			failures: [
				{ step: 'remove staged download', error: { message: expect.stringMatching(/^(ENOTDIR|EFAULT):/) } }
			]
		}
	});
	expect(file.calls).toEqual({ cancel: 0, release: 1 });
	expect((await root.close()).isErr()).toBe(true);
});

test('page-download-snapshots-mask-late-secrets-and-truncated-prefixes', async function () {
	const publicText = vi.fn((text: string) => 'P:' + text);
	const { store, privacy } = downloadStore({ _tag: 'SessionTemp' }, publicText);
	const prefix = 'privateSuffix';
	const padding = 'x'.repeat(BROWSER_MAX_CONTENT_OUTPUT_BYTES - prefix.length);
	const content = 'manifest,' + padding.slice('manifest,'.length) + prefix + 'Remainder';
	store.offerDownload(fileOffer('late-secret', byteStream(content)).offer);
	const before = (await store.downloads(listAll, none)).unwrap();
	expect(before.items[0]?.state).toMatchObject({
		_tag: 'Completed',
		content: { _tag: 'Text', text: 'P:' + content.slice(0, -'Remainder'.length), truncated: true }
	});
	privacy.registerPrivate('manifest');
	privacy.registerPrivate(prefix + 'Remainder');
	for (const mode of [listAll, { _tag: 'Single', downloadId: 'download-001' }] as const) {
		const view = (await store.downloads(mode, none)).unwrap();
		expect(view.items[0]).toMatchObject({
			suggestedFilename: 'P:[private].csv',
			state: {
				_tag: 'Completed',
				content: { text: 'P:[private],' + padding.slice('manifest,'.length) + '[private]' }
			}
		});
	}
	const [original] = before.items;
	if (original?.state._tag !== 'Completed') {
		throw new Error('Expected an immutable completed snapshot.');
	}
	expect(original.suggestedFilename).toBe('P:manifest.csv');
	expect(original.state.content).not.toHaveProperty('sample');
	expect([original, original.state, original.state.content].every(Object.isFrozen)).toBe(true);
	expect(publicText.mock.calls.filter(([text]) => text === 'manifest.csv')).toEqual([['manifest.csv']]);
});

test('page-download-snapshot-masks-a-new-secret-overlapping-an-old-one', async function () {
	const { store, privacy } = downloadStore({ _tag: 'SessionTemp' });
	privacy.registerPrivate('prefix');
	store.offerDownload(fileOffer('overlap', byteStream('prefix-suffix')).offer);
	const before = (await store.downloads(listAll, none)).unwrap();
	expect(before.items[0]?.state).toMatchObject({ content: { text: '[private]-suffix' } });
	privacy.registerPrivate('prefix-suffix');
	const after = (await store.downloads(listAll, none)).unwrap();
	expect(after.items[0]?.state).toMatchObject({ content: { text: '[private]' } });
});

test('page-download-close-joins-a-pending-namespace-allocation', async function () {
	const baseDir = await tempDir('download-allocation-close-');
	const { store, root } = downloadStore({ _tag: 'ConfiguredDir', baseDir });
	const a = fileOffer('a', byteStream('a'));
	const b = fileOffer('b', byteStream('b'));
	store.offerDownload(a.offer);
	store.offerDownload(b.offer);
	expect((await root.close()).isOk()).toBe(true);
	expect([a.calls, b.calls]).toEqual([
		{ cancel: 1, release: 1 },
		{ cancel: 1, release: 1 }
	]);
	const [namespace] = await readdir(baseDir);
	expect(await readdir(join(baseDir, namespace!))).toEqual(['files']);
	expect(await readdir(join(baseDir, namespace!, 'files'))).toEqual([]);
});

test('page-download-pending-read-abort-and-cap', async function () {
	const { store: page, journal } = downloadStore({ _tag: 'SessionTemp' });
	const release = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	async function* delayed() {
		started.resolve();
		await release.promise;
		yield Buffer.from('csv');
	}
	for (let index = 1; index <= 50; index++) {
		page.offerDownload(fileOffer(String(index), delayed()).offer);
	}
	const extra = fileOffer('51', delayed());
	page.offerDownload(extra.offer);
	expect(extra.calls.cancel).toBe(1);
	await started.promise;
	const abort = new AbortController();
	const pending = page.downloads(listAll, { _tag: 'Signal', signal: abort.signal });
	abort.abort('read cancelled');
	const stopped = await pending;
	expect(stopped.isErr() && stopped.error._tag).toBe('Aborted');
	expect(journal.recent().filter(({ type }) => type === 'download_rejected')).toHaveLength(1);
	release.resolve();
	const complete = (await page.downloads(listAll, none)).unwrap();
	expect(complete.total).toBe(50);
	expect(complete.items.filter((item) => item.state._tag === 'Completed')).toHaveLength(50);
	expect(extra.calls).toEqual({ cancel: 1, release: 1 });
});

function realGate(
	page: PageController,
	signal = new AbortController().signal,
	verifyWriteTarget: PageController['verifyWriteTarget'] = page.verifyWriteTarget,
	by: JobClaim['by'] = 'agent'
) {
	const initial = initialSession({
		view: { _tag: 'Standalone' },
		askUser: 'Enabled',
		modeSwitch: 'Enabled',
		accountingMode: 'Shared',
		recordingMode: 'TextOnly',
		initialDisplay: 'Headless',
		devRole: 'None'
	});
	const job: JobClaim = {
		access: 'Write',
		jobId: 1,
		epoch: ownerId,
		by,
		attribution: { _tag: 'Shared' }
	};
	return createWriteGate({
		job,
		signal,
		getState: () => ({
			...initial,
			owner: { _tag: 'Manual', claim: ownerId, returnTo: { _tag: 'Person' } },
			work: { _tag: 'Running', job }
		}),
		page: { verifyWriteTarget, retireLease: page.retireLease },
		onLateCleanup() {
			throw new Error('Unexpected late write cleanup in fixture.');
		}
	});
}

function nativeGrant(id: number): DocumentGrant {
	return { _tag: 'Native', grantId: id, contextId: 'native' };
}

const navUnit = { stepIndex: 0, units: { _tag: 'Single' }, op: 'navigate', deadlineMs: 1000 } as const;

test('page-atomic-form-clears-the-screen-once-applied-and-releases-unsubmitted-input', async function () {
	const h = fixturePage();
	const fake = fixtureLease(nativeGrant(1), {
		image: async () => Result.ok(jpeg),
		evaluate: answering('pageDigest', async () => capturedDigest(1))
	});
	const target = await h.install(fake.lease);
	async function screenshot() {
		return (await h.page.capture(observeRequest(), none)).unwrap().screenshot._tag;
	}
	commitObservation(h.page, (await h.page.capture(observeRequest(), none)).unwrap());
	expect(await screenshot()).toBe('Omitted');
	let submits = 0;
	let releases = 0;
	function write(result: Result<void, PhysicalWriteFailure>): PreparedWrite<void> {
		return {
			_tag: 'Input',
			target,
			check: { _tag: 'Standard' },
			cleanup: {
				_tag: 'Required',
				async release() {
					releases++;
					return Result.ok();
				}
			},
			async submit() {
				submits++;
				return result;
			}
		};
	}
	const unit = { stepIndex: 0, units: { _tag: 'Single' }, op: 'fill', deadlineMs: 1000 } as const;
	const refused = { cause: stoppedError('no box'), disposition: NOT_APPLIED, cleanup: none };
	expect((await h.page.submitForm(write(Result.err(refused)), realGate(h.page), unit)).isErr()).toBe(true);
	expect(await screenshot()).toBe('Omitted');
	const aborted = realGate(h.page, AbortSignal.abort('cancelled'));
	expect(await h.page.submitForm(write(Result.ok()), aborted, unit)).toMatchObject({ error: { _tag: 'Aborted' } });
	expect([submits, releases]).toEqual([1, 2]);
	expect((await h.page.submitForm(write(Result.ok()), realGate(h.page), unit)).isOk()).toBe(true);
	expect([submits, releases]).toEqual([2, 3]);
	expect(await screenshot()).toBe('Image');
	await h.root.close();
});

test('page-action-policy-captures-the-ready-standalone-document', async function () {
	const h = fixturePage();
	expect((await h.page.actionPolicy(none)).unwrap()).toEqual({ _tag: 'Navigation' });
	const baseline = { ...EMPTY_ACTIVITY, at: 42, revision: 7, count: 1 };
	const { lease, publication } = fixtureLease(nativeGrant(1), { activityNow: () => baseline });
	const { document } = await h.install(lease);
	publication.stageSet({ ...publication.get(), framePublication: 7 })();
	expect((await h.page.actionPolicy(none)).unwrap()).toEqual({
		_tag: 'Action',
		generation: document.generation,
		framePublication: 7,
		baseline
	});
});

test('page-navigation-arrival-does-not-replay', async function () {
	const h = fixturePage();
	const dispatched: string[] = [];
	const uncertain = {
		cause: stoppedError('uncertain travel'),
		disposition: { _tag: 'Uncertain', units: navUnit.units },
		cleanup: none
	} as const;
	const arrived = fixtureLease(nativeGrant(2), {
		prepareMutation: receiptPreparation(() => {
			dispatched.push('uncertain');
			return uncertain;
		})
	});
	let history = 'Missing';
	const document = fixtureLease(nativeGrant(1), {
		prepareMutation: receiptPreparation((intent) => {
			switch (intent._tag) {
				case 'History':
					if (history === 'Missing') {
						return { movement: 'none', arrival: { _tag: 'Current' } };
					}
					dispatched.push('history');
					h.select(arrived.lease, 2);
					return { movement: 'moved', arrival: { _tag: 'Native', selectionId: 2 } };
				case 'Address':
					dispatched.push(intent.url);
					document.publication.set({ ...document.publication.get(), url: intent.url });
					return { movement: 'moved', arrival: { _tag: 'Current' } };
				default:
					throw new Error('Unexpected travel before arrival.');
			}
		})
	});
	await h.install(document.lease);
	const gate = realGate(h.page);
	const noneSent = (await h.page.navigate({ _tag: 'History', direction: 'back' }, gate, navUnit)).unwrap();
	expect(noneSent.movement).toBe('none');
	expect(dispatched).toHaveLength(0);
	const address = (await h.page.navigate({ _tag: 'Address', url: '/next' }, gate, navUnit)).unwrap();
	expect(address.document.url).toBe('http://app.local/next');
	expect(dispatched).toEqual(['http://app.local/next']);
	history = 'Exists';
	arrived.publication.set(document.publication.get());
	const back = (await h.page.navigate({ _tag: 'History', direction: 'back' }, gate, navUnit)).unwrap();
	expect(dispatched).toEqual(['http://app.local/next', 'history']);
	expect(back.movement).toBe('moved');
	expect(back.document.generation).toBe(testDocId(2));
	expect(back.document.url).toBe(address.document.url);
	expect((await h.page.navigate({ _tag: 'Reload' }, gate, navUnit)).isErr()).toBe(true);
	expect(dispatched).toEqual(['http://app.local/next', 'history', 'uncertain']);
});

async function fixtureLocalUpload(uploads: ResolvedUploadPolicy) {
	const h = fixturePage('StaticWeb', { uploads });
	await h.install(
		fixtureLease(nativeGrant(1), {
			capabilities: { ...driverCapabilities, uploadTransport: { _tag: 'LocalPath' } }
		}).lease
	);
	return h;
}

test('page-upload-transport-preserves-name-and-hides-host-path', async function () {
	const working = await tempDir('page-upload-test-');
	const path = join(working, 'manifest.csv');
	await writeFile(path, 'field,value\n');
	const remote = fixtureLease(nativeGrant(2), {
		capabilities: { ...driverCapabilities, uploadTransport: { _tag: 'DataTransfer' } }
	});
	const signal = new AbortController().signal;
	const h = await fixtureLocalUpload({
		_tag: 'Roots',
		roots: [join(working, 'missing'), working],
		staging: PRIVATE_STAGING
	});
	const paths = (await h.page.stageUploads([path], signal)).unwrap();
	const first = paths.files[0];
	if (paths._tag !== 'LocalPaths' || first === undefined || !('stagedPath' in first)) {
		throw new Error('Expected a private staged path.');
	}
	expect(first.name).toBe('manifest.csv');
	expect(first.stagedPath).not.toBe(path);
	expect(await readFile(first.stagedPath, 'utf8')).toBe('field,value\n');
	await h.install(remote.lease, 2);
	const bytes = (await h.page.stageUploads([path], signal)).unwrap();
	expect(bytes._tag).toBe('TransferredBytes');
	expect(bytes.files).toHaveLength(1);
	expect(bytes.files[0]?.name).toBe('manifest.csv');
	expect(JSON.stringify(bytes)).not.toContain('stagedPath');
	expect(JSON.stringify(bytes)).not.toContain(working);
	await h.root.close();
	await expect(readFile(first.stagedPath)).rejects.toMatchObject({ code: 'ENOENT' });
	expect(await readFile(path, 'utf8')).toBe('field,value\n');
});

test('page-upload-discard-removes-only-the-failed-batch', async function () {
	const working = await tempDir('page-upload-discard-');
	const path = join(working, 'manifest.csv');
	await writeFile(path, 'field,value\n');
	const h = await fixtureLocalUpload({ _tag: 'Roots', roots: [working], staging: PRIVATE_STAGING });
	const signal = new AbortController().signal;
	const stagedPaths: Extract<AuthorizedUploadFiles, { _tag: 'LocalPaths' }>[] = [];
	for (const staged of await Promise.all([
		h.page.stageUploads([path], signal),
		h.page.stageUploads([path], signal)
	])) {
		const files = staged.unwrap();
		if (files._tag !== 'LocalPaths') {
			throw new Error('Expected staged paths.');
		}
		stagedPaths.push(files);
	}
	const [kept, failed] = stagedPaths;
	const refusal = Result.err(refusedError('The chooser changed.'));
	expect(await h.page.discardUploads(failed!, refusal)).toBe(refusal);
	const batch = dirname(dirname(failed!.files[0]!.stagedPath));
	await expect(stat(batch)).rejects.toMatchObject({ code: 'ENOENT' });
	expect(await readdir(dirname(batch))).toEqual([basename(dirname(dirname(kept!.files[0]!.stagedPath)))]);
});

test.skipIf(process.platform === 'win32').each([
	['Private', 0o700, 0o600],
	['Shared', 0o750, 0o640]
] as const)('page-upload-staging-modes-survive-a-closed-umask (%s)', async function (kind, directoryMode, fileMode) {
	const working = await tempDir('upload-modes-');
	const temporary = join(working, 'temporary');
	const shared = join(working, 'shared');
	await mkdir(temporary);
	await mkdir(shared);
	stubTempDir(temporary);
	const path = join(working, 'manifest.csv');
	await writeFile(path, 'field,value\n');
	const h = await fixtureLocalUpload({
		_tag: 'Roots',
		roots: [working],
		staging: kind === 'Shared' ? { _tag: 'Shared', baseDir: shared } : PRIVATE_STAGING
	});
	const previous = process.umask(0o077);
	onTestFinished(() => {
		process.umask(previous);
	});
	const staged = (await h.page.stageUploads([path], new AbortController().signal)).unwrap();
	const file = staged.files[0];
	if (file === undefined || !('stagedPath' in file)) {
		throw new Error('Expected a staged path.');
	}
	const slot = dirname(file.stagedPath);
	const batch = dirname(slot);
	const namespace = dirname(batch);
	const modes = await Promise.all(
		[namespace, batch, slot, file.stagedPath].map(async (entry) => (await stat(entry)).mode & 0o777)
	);
	expect(modes).toEqual([directoryMode, directoryMode, directoryMode, fileMode]);
	expect(dirname(namespace)).toBe(kind === 'Shared' ? shared : temporary);
	expect((await h.root.close()).isOk()).toBe(true);
	expect([await readdir(shared), await readdir(temporary)]).toEqual([[], []]);
});

test('page-upload-allocation-failure-is-handled-and-can-retry', async function () {
	const working = await tempDir('upload-retry-');
	const tmp = join(working, 'unavailable');
	stubTempDir(tmp);
	const rejection = vi.fn();
	process.on('unhandledRejection', rejection);
	onTestFinished(() => {
		process.off('unhandledRejection', rejection);
	});
	const path = join(working, 'input.csv');
	await writeFile(path, 'sample');
	const h = await fixtureLocalUpload({
		_tag: 'Roots',
		roots: [join(working, 'missing'), working],
		staging: PRIVATE_STAGING
	});
	const signal = new AbortController().signal;
	const failed = await h.page.stageUploads([path], signal);
	await nextImmediate();
	expect(failed.isErr() && failed.error.message).toContain('ENOENT');
	expect(rejection).not.toHaveBeenCalled();
	await mkdir(tmp);
	const result = (await h.page.stageUploads([path], signal)).unwrap();
	expect(result._tag).toBe('LocalPaths');
	expect(await readdir(tmp)).toHaveLength(1);
	expect((await h.root.close()).isOk()).toBe(true);
	expect(await readdir(tmp)).toEqual([]);
});

test('page-upload-close-joins-all-batches-and-keeps-one-namespace', async function () {
	const working = await tempDir('upload-close-');
	const tmp = join(working, 'allocated');
	await mkdir(tmp);
	stubTempDir(tmp);
	const path = join(working, 'input.csv');
	await writeFile(path, 'sample');
	const validate = Promise.withResolvers<void>();
	const entered = vi.fn();
	const h = await fixtureLocalUpload({
		_tag: 'Host',
		staging: PRIVATE_STAGING,
		async validate() {
			entered();
			await validate.promise;
			return Result.ok({ name: 'input.csv', path, mimeType: 'text/csv' });
		}
	});
	const signal = new AbortController().signal;
	const pending = [h.page.stageUploads([path], signal), h.page.stageUploads([path], signal)];
	onTestFinished(() => {
		validate.resolve();
	});
	await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(2));
	const closed = vi.fn();
	const closing = h.root.close().then(closed);
	await nextImmediate();
	expect(closed).not.toHaveBeenCalled();
	expect(await readdir(tmp)).toHaveLength(1);
	expect(await h.page.stageUploads([path], signal)).toMatchObject({ error: { _tag: 'Stopped' } });
	validate.resolve();
	expect((await Promise.all(pending)).every((result) => result.isOk())).toBe(true);
	await closing;
	expect(closed).toHaveBeenCalledWith(Result.ok());
	expect(await readdir(tmp)).toEqual([]);
});

test.each(['missing file', 'throwing validator', 'rejecting validator'] as const)(
	'page-upload-boundary-keeps-the-real-error (%s)',
	async function (failure) {
		const working = await tempDir('upload-boundary-');
		const path = join(working, 'missing.csv');
		const h = await fixtureLocalUpload({
			_tag: 'Host',
			staging: PRIVATE_STAGING,
			validate() {
				switch (failure) {
					case 'throwing validator':
						throw new Error(failure);
					case 'rejecting validator':
						return Promise.reject(new Error(failure));
					case 'missing file':
						return Promise.resolve(Result.ok({ name: 'missing.csv', path, mimeType: 'text/csv' }));
				}
			}
		});
		const result = await h.page.stageUploads([path], new AbortController().signal);
		expect(result.isErr() && result.error.message).toContain(failure === 'missing file' ? 'missing.csv' : failure);
	}
);

test.each(['refused', 'cancelled'] as const)(
	'page-upload-batch-removal-failure-attaches-to-primary (%s)',
	async function (failure) {
		const working = await tempDir('upload-cleanup-');
		const tmp = join(working, 'staging-parent');
		const moved = join(working, 'moved');
		await mkdir(tmp);
		stubTempDir(tmp);
		const abort = new AbortController();
		const primary = refusedError('Host refused the upload.');
		const h = await fixtureLocalUpload({
			_tag: 'Host',
			staging: PRIVATE_STAGING,
			async validate() {
				await rename(tmp, moved);
				await writeFile(tmp, 'blocks removal');
				if (failure === 'cancelled') {
					abort.abort('Upload cancelled.');
					throw new Error('Validator interrupted.');
				}
				return Result.err(primary);
			}
		});
		const result = await h.page.stageUploads(['fixture'], abort.signal);
		await rm(tmp);
		await rename(moved, tmp);
		if (result.isOk()) {
			throw new Error('Expected upload failure.');
		}
		expect(result.error.message).toBe(failure === 'refused' ? primary.message : 'Upload cancelled.');
		expect(extractCleanupFailure(result.error)).toMatchObject({
			_tag: 'Failed',
			error: {
				failures: [
					{ step: 'remove staged upload batch', error: { message: expect.stringContaining('ENOTDIR') } }
				]
			}
		});
	}
);

function deferredWriter() {
	const started = Promise.withResolvers<void>();
	const done = Promise.withResolvers<void>();
	const unblock = Promise.withResolvers<void>();
	return { bytes: bytes(), started: started.promise, done: done.promise, unblock: unblock.resolve };

	async function* bytes() {
		started.resolve();
		await unblock.promise;
		try {
			yield Buffer.from('late');
		} finally {
			done.resolve();
		}
	}
}

async function completedPath(store: ReturnType<typeof downloadStore>['store'], content: string) {
	store.offerDownload(fileOffer('ready', byteStream(content)).offer);
	const [row] = (await store.downloads(listAll, none)).unwrap().items;
	if (row?.state._tag !== 'Completed') {
		throw new Error('Expected a completed download.');
	}
	return row.state.path;
}

test.each(['deadline', 'close'] as const)(
	'page-download-10s-wait-and-exclusive-finalization-of-pending-writer (%s)',
	async function (first) {
		const baseDir = await tempDir('page-download-timeout-');
		const { store, root, journal } = downloadStore({ _tag: 'ConfiguredDir', baseDir });
		const writer = deferredWriter();
		onTestFinished(() => {
			writer.unblock();
		});
		const final = await completedPath(store, 'safe');
		const staged = join(dirname(dirname(final)), '.staging');
		useFakeTimers();
		const pending = fileOffer('stuck', writer.bytes);
		store.offerDownload(pending.offer);
		await writer.started;
		const waited = store.downloads(listAll, none);
		await vi.advanceTimersByTimeAsync(10_000);
		expect((await waited).unwrap().items[1]?.state).toEqual({ _tag: 'Capturing' });
		await vi.advanceTimersByTimeAsync(first === 'close' ? 49_999 : 50_000);
		const closing = root.close();
		await vi.advanceTimersByTimeAsync(1);
		expect(pending.calls).toEqual({ cancel: 1, release: 0 });
		await vi.advanceTimersByTimeAsync(2000);
		const closed = await closing;
		expect(closed.isErr() && closed.error._tag).toBe('CleanupFailed');
		expect(closed.isErr() && closed.error.failures).toMatchObject([{ step: 'join browser download' }]);
		expect((await store.downloads(listAll, none)).unwrap().items[1]?.state._tag).toBe(
			first === 'close' ? 'Cancelled' : 'Failed'
		);
		expect(await readdir(staged)).toHaveLength(1);
		expect(await readFile(final, 'utf8')).toBe('safe');
		writer.unblock();
		await writer.done;
		vi.useRealTimers();
		await vi.waitFor(async () => {
			await expect(readdir(staged)).rejects.toMatchObject({ code: 'ENOENT' });
		});
		expect(pending.calls).toEqual({ cancel: 1, release: 1 });
		expect(await readFile(final, 'utf8')).toBe('safe');
		expect(journal.recent().filter(({ type }) => /download_(cancelled|failed)/.test(type))).toHaveLength(1);
	}
);

function axFrame(frame: number, count: number): AxFrameResult {
	return {
		_tag: 'Captured',
		nodes: Array.from({ length: count }, (_, index) => {
			const name = frame + '-' + index;
			return { nodeId: name, parentId: none, ignored: false, role: 'button', name, value: '' };
		})
	};
}

function axLease(capture: Extract<DocumentDriver['accessibility'], { _tag: 'Available' }>['operations']['capture']) {
	return fixtureLease(nativeGrant(1), {
		image: testImage,
		evaluate: answering('pageDigest', () => ({ ...capturedDigest(0), axFallback: { _tag: 'Main' } })),
		accessibility: { _tag: 'Available', operations: { capture } }
	});
}

test('page-selected-ax-failed-frame-quota', async function () {
	const h = fixturePage();
	const captured = extractAxItems(
		[{ _tag: 'Unavailable' }, axFrame(0, 100), axFrame(1, 100), axFrame(2, 100)],
		false
	);
	expect(captured._tag === 'Captured' && captured.items.length).toBe(180);
	const entered = Promise.withResolvers<void>();
	let call = 0;
	let deadline = 0;
	let stopped = 0;
	const fake = axLease(async function capture(request, cancel) {
		expect(request._tag).toBe('Main');
		call++;
		if (call === 1) {
			return Result.ok(captured);
		}
		if (cancel._tag !== 'Signal') {
			throw new Error('Missing read cancellation');
		}
		const start = Date.now();
		const done = Promise.withResolvers<void>();
		const signal = cancel.signal;
		signal.addEventListener(
			'abort',
			function abort() {
				stopped++;
				deadline = Date.now() - start;
				done.resolve();
			},
			{ once: true }
		);
		entered.resolve();
		await done.promise;
		return Result.err(abortedError('Read', 'AX stopped'));
	});
	await h.install(fake.lease);
	const observed = (await h.page.capture({ _tag: 'IntermediateObserve' }, none)).unwrap();
	const lines = observed.state.split('\n');
	expect(lines.filter((line) => line.startsWith('button '))).toHaveLength(80);
	expect(lines.filter((line) => line.includes('truncat'))).toHaveLength(1);
	expect(Buffer.byteLength(observed.state.slice(observed.state.indexOf('\n') + 1))).toBeLessThanOrEqual(4096);
	useFakeTimers();
	const waiting = h.page.capture({ _tag: 'IntermediateObserve' }, none);
	await entered.promise;
	await vi.advanceTimersByTimeAsync(1799);
	expect(stopped).toBe(0);
	await vi.advanceTimersByTimeAsync(1);
	const timedOut = (await waiting).unwrap();
	expect(stopped).toBe(1);
	expect(deadline).toBe(1800);
	expect(timedOut.state).not.toContain('button ');
});

test('an accessibility capture of a replaced document falls back to the digest', async function () {
	const h = fixturePage();
	const capture = vi.fn(async () => Result.err(driverFailure(new Error('Inspected target navigated or closed'))));
	await h.install(axLease(capture).lease);
	expect((await h.page.capture({ _tag: 'IntermediateObserve' }, none)).isOk()).toBe(true);
	expect(capture).toHaveBeenCalledOnce();
});

test.each(['on-time', 'late'] as const)(
	'page-download-completion-claims-before-timeout-and-close (%s)',
	async function (releaseTiming) {
		const { store, root, journal } = downloadStore({ _tag: 'SessionTemp' });
		const release = Promise.withResolvers<Result<void, DriverError>>();
		const entered = Promise.withResolvers<void>();
		const download = fileOffer('closes-during-rename', byteStream('finished'), {
			releaseSource() {
				entered.resolve();
				return release.promise;
			}
		});
		useFakeTimers();
		store.offerDownload(download.offer);
		await entered.promise;
		const finished = store.downloads(listAll, none);
		const closed = vi.fn();
		const closing = root.close().then(closed);
		await vi.advanceTimersByTimeAsync(1999);
		expect(closed).not.toHaveBeenCalled();
		expect(download.calls.cancel).toBe(0);
		if (releaseTiming === 'late') {
			await vi.advanceTimersByTimeAsync(1);
			expect((await finished).unwrap().items[0]?.state._tag).toBe('Failed');
			await closing;
			expect(closed.mock.calls[0]?.[0].isErr()).toBe(true);
			release.resolve(Result.ok());
		} else {
			release.resolve(Result.ok());
			expect((await finished).unwrap().items[0]?.state._tag).toBe('Completed');
			await closing;
			expect(closed.mock.calls[0]?.[0].isOk()).toBe(true);
		}
		await vi.advanceTimersByTimeAsync(0);
		expect(download.calls).toEqual({ cancel: 0, release: 1 });
		expect(journal.recent().filter(({ type }) => /download_(completed|failed)/.test(type))).toHaveLength(1);
	}
);

test.each(['Ready', 'Failed'] as const)('page-native-install-with-real-authority ends %s', async function (expected) {
	const h = fixturePage();
	const { lease } = fixtureLease(nativeGrant(1));
	const acquire = vi.fn(async () => (expected === 'Ready' ? Result.ok(lease) : Result.err(pageChangedError())));
	h.selection.set({ _tag: 'Selected', selectionId: 1, generation: testDocId(1), grant: lease.grant, acquire });
	await vi.waitFor(() => expect(h.page.witness()._tag).toBe(expected));
	expect(acquire).toHaveBeenCalledTimes(1);
	expect((await h.page.document(none)).isOk()).toBe(expected === 'Ready');
});

function failedRelease() {
	return new CleanupFailedError({
		message: 'release failed',
		failures: [{ step: 'release', kind: 'Error', error: stoppedError('failed') }]
	});
}

test('page-capture-never-retries-a-nested-cleanup-failure', async function () {
	const h = fixturePage();
	const entered = Promise.withResolvers<void>();
	const failed = Promise.withResolvers<Result<never, DriverError>>();
	const cleanup = failedRelease();
	const gate = createReadGate({
		stop: { _tag: 'None' },
		retire: async () => Result.ok(),
		onLateError: { _tag: 'Callback', fn: noOp }
	});
	const work = vi.fn(() => {
		entered.resolve();
		return failed.promise;
	});
	function evaluate(
		_op: EvaluatorOp,
		_args: EvaluatorArgs<EvaluatorOp>,
		ctx: DriverEvaluationContext
	): Promise<Result<never, DriverError>> {
		if (ctx._tag !== 'Read') {
			return noImpl();
		}
		return gate.run({
			phase: 'Read',
			signal: ctx.cancel,
			releaseLate: none,
			work
		});
	}
	const { lease, publication } = fixtureLease(nativeGrant(1), {
		evaluate,
		image: testImage
	});
	await h.install(lease);
	const capture = h.page.capture({ _tag: 'IntermediateObserve' }, none);
	await entered.promise;
	publication.set({ ...publication.get(), framePublication: 2 });
	const cause = abortedError('Read', 'replacement', { _tag: 'Failed', error: cleanup });
	failed.resolve(Result.err(cause));
	const result = await capture;
	expect(result.isErr() && result.error._tag).toBe('Aborted');
	const attached = result.isErr() && extractCleanupFailure(result.error);
	expect(attached && attached._tag === 'Failed' && attached.error.failures.map(({ step }) => step)).toEqual([
		'release'
	]);
	expect(work).toHaveBeenCalledTimes(1);
});

test('page-on-document-keeps-primary-and-cleanup-on-replacement', async function () {
	const h = fixturePage();
	const { document } = await h.install();
	const cleanup = failedRelease();
	const cause = abortedError('Read', 'caller', { _tag: 'Failed', error: cleanup });
	const result = await h.page.onDocument(document.generation, async () => {
		await h.install(fixtureLease(nativeGrant(2)).lease, 2);
		return Result.err(cause);
	});
	expect(result.isErr() && result.error).toBe(cause);
});

test('page-ax-deadline-leaves-retirement-to-read-gate', async function () {
	const h = fixturePage();
	const pending = Promise.withResolvers<Result<ReturnType<typeof extractAxItems>, DriverError>>();
	const marker = 'private-late-ax-cleanup';
	h.privacy.registerPrivate(marker);
	const retire = vi.fn(async () => {
		await h.page.retireLease(target);
		return Result.err(stoppedError(marker));
	});
	const gate = createReadGate({ stop: { _tag: 'None' }, retire, onLateError: { _tag: 'Callback', fn: noOp } });
	const fake = axLease((_request, signal) =>
		gate.run({ phase: 'Read', signal, work: () => pending.promise, releaseLate: none })
	);
	const target = await h.install(fake.lease);
	const stderr = vi.spyOn(console, 'error').mockImplementation(noOp);
	onTestFinished(() => {
		pending.resolve(Result.ok({ _tag: 'Unavailable' }));
		stderr.mockRestore();
	});
	useFakeTimers();
	const waiting = h.page.capture({ _tag: 'IntermediateObserve' }, none);
	await vi.advanceTimersByTimeAsync(1800);
	expect((await waiting).unwrap().screenshot._tag).toBe('Image');
	expect(h.page.witness()._tag).toBe('Ready');
	expect(retire).toHaveBeenCalledTimes(0);
	await vi.advanceTimersByTimeAsync(2000);
	expect(retire).toHaveBeenCalledTimes(1);
	expect(fake.counts.disposed).toBe(1);
	// EDGE_CASE: The document is still there, so the retired lease is replaced.
	await expect.poll(() => h.page.witness()._tag).toBe('Ready');
	const replaced = h.page.resolveWriteTarget((await h.page.document(none)).unwrap()).unwrap();
	expect(replaced.activeId).toBe(target.activeId + 1);
	expect(stderr).toHaveBeenCalledWith(expect.stringContaining('Accessibility capture cleanup'));
	expect(JSON.stringify(stderr.mock.calls)).not.toContain(marker);
});

test('page-refused-digest-keeps-requested-media', async function () {
	const h = fixturePage();
	const image = vi.fn(testImage);
	await h.install(
		fixtureLease(nativeGrant(1), {
			image,
			async evaluate() {
				return Result.err(refusedError('renderer refused'));
			}
		}).lease
	);
	const request = observeRequest();
	for (const screenshotMode of ['Auto', 'Always'] as const) {
		const observation = (await h.page.capture({ ...request, screenshotMode }, none)).unwrap();
		expect(observation.state).toBe('Page state unavailable.');
		expect(observation.screenshot._tag).toBe('Image');
		const result = acceptedObservation(observation, delivery);
		expect(result.next.lastScreen._tag).toBe('None');
		expect(result.projection._tag).toBe('None');
	}
	expect(image).toHaveBeenCalledTimes(2);
});

test('page-look-propagates-diagnostic-cancellation', async function () {
	const h = fixturePage();
	const cause = abortedError('Read', 'cancelled diagnostic');
	await h.install(
		fixtureLease(nativeGrant(1), {
			image: testImage,
			evaluate(op, args, ctx) {
				return op === 'viteProblem'
					? Promise.resolve(Result.err(cause))
					: answering('pageDigest', () => capturedDigest(0))(op, args, ctx);
			}
		}).lease
	);
	const result = await h.page.capture({ _tag: 'Look' }, none);
	expect(result.isErr() && result.error).toBe(cause);
	const problem = await h.page.problem(none);
	expect(problem.isErr() && problem.error).toBe(cause);
});

test('page-unavailable-app-does-not-record-a-visit-or-route', async function () {
	const h = fixturePage('App');
	const fake = fixtureLease(nativeGrant(1), { availability: 'AppUnavailable' });
	await h.install(fake.lease);
	expect(h.visits()).toHaveLength(0);
	expect(h.page.rememberedRoute()).toEqual({ _tag: 'Home' });
	expect((await h.page.problem(none)).unwrap()).toContain('app did not answer');
});

test('page-credential-fence-accepts-public-origin-but-not-an-origin-switch', async function () {
	const h = fixturePage('App', { publicOrigin: 'http://public.local' });
	const { target, check } = await credentialTarget(h, 'http://public.local/login');
	await h.page.findRef(target.document.generation, { name: { _tag: 'Text', text: 'Password' } }, none);
	expect(h.page.verifyWriteTarget(target, check).isOk()).toBe(true);
	expect(h.page.verifyWriteTarget(target, { ...check, expectedOrigin: 'http://app.local' }).isErr()).toBe(true);
});

test('page-diagnostic-projects-url-before-removing-query', function () {
	const h = fixturePage();
	h.privacy.registerPrivate('reset-code?token=abc');
	h.diagnostic({ source: 'network', entry: { url: 'http://app.local/reset-code?token=abc' } });
	expect(h.page.sampleDiagnostics('network').entries[0]?.url).toBe('http://app.local/[private]');
	expect(JSON.stringify(h.journal.recent())).not.toContain('/reset-code');
});

test('page-diagnostic-and-journal-projection-freeze-cycles-without-dropping-shared-values', function () {
	const h = fixturePage();
	const entry: Record<string, JsonValue> = {};
	const shared = { message: 'private-marker' };
	const items: JsonValue[] = [shared];
	items.push(items, entry, shared);
	entry.items = items;
	h.privacy.registerPrivate('private-marker');
	h.diagnostic({ source: 'network', entry });
	const projected = h.page.sampleDiagnostics('network').entries[0]?.items;
	expect(projected).toEqual([{ message: '[private]' }, null, null, { message: '[private]' }]);
	expect(Object.isFrozen(projected) && Array.isArray(projected) && Object.isFrozen(projected[0])).toBe(true);
	expect(JSON.stringify(h.journal.recent())).toContain(JSON.stringify(projected));
	expect(JSON.stringify(h.journal.recent())).not.toContain('private-marker');
});

test('page-chooser-cancellation-during-enable-joins-disable-and-keeps-reason', async function () {
	const h = fixturePage();
	const enabling = Promise.withResolvers<Result<void, DriverError>>();
	const entered = Promise.withResolvers<void>();
	const calls: string[] = [];
	const { choosers } = fixtureChoosers(async function intercept(action) {
		calls.push(action);
		if (action === 'On') {
			entered.resolve();
			return enabling.promise;
		}
		return Result.ok();
	});
	const target = await h.install(fixtureLease(nativeGrant(1), { choosers }).lease);
	const abort = new AbortController();
	const waiting = h.page.beginAgentUpload(target, { _tag: 'Signal', signal: abort.signal });
	await entered.promise;
	abort.abort('chooser cancelled');
	enabling.resolve(Result.ok());
	const result = await waiting;
	expect(result.isErr() && result.error).toMatchObject({
		_tag: 'Aborted',
		phase: 'Write',
		reason: 'chooser cancelled'
	});
	expect(calls).toEqual(['On', 'Off']);
});

test('page-download-late-cancellation-still-releases-source', async function () {
	const { store, root } = downloadStore({ _tag: 'SessionTemp' });
	const writer = deferredWriter();
	const cancelled = Promise.withResolvers<Result<void, DriverError>>();
	const download = fileOffer('late-cancel', writer.bytes, { cancel: () => cancelled.promise });
	useFakeTimers();
	onTestFinished(() => {
		writer.unblock();
		cancelled.resolve(Result.ok());
	});
	store.offerDownload(download.offer);
	await writer.started;
	const closing = root.close();
	writer.unblock();
	await vi.advanceTimersByTimeAsync(1500);
	expect((await closing).isErr()).toBe(true);
	expect(download.calls).toEqual({ cancel: 1, release: 0 });
	cancelled.resolve(Result.ok());
	await vi.advanceTimersByTimeAsync(2000);
	expect(download.calls).toEqual({ cancel: 1, release: 1 });
});

type Travelled = TravelResult | PhysicalWriteFailure;

function receiptPreparation(
	travel: (intent: PhysicalTravelIntent) => Travelled | Promise<Travelled>
): DocumentDriver['prepareMutation'] {
	return prepare;
	async function prepare<R extends PhysicalRequest>(
		target: WriteTarget,
		request: R
	): Promise<Result<PreparedWrite<PhysicalReply<R>>, DriverError>> {
		if (request._tag !== 'Travel') {
			return noImpl();
		}
		const { intent } = request;
		return Result.ok(
			nonInput(target, async () => {
				const result = await travel(intent);
				if ('cause' in result) {
					return Result.err(result);
				}
				// SAFETY: This fixture only prepares Travel, whose physical reply is TravelResult.
				return Result.ok(result as PhysicalReply<R>);
			})
		);
	}
}

test.each([
	['App', { _tag: 'Page', forms: 'Direct' }, 'data:text/html,<title>Data</title>', { _tag: 'Reload' }],
	['StaticWeb', { _tag: 'Streamed', site: 'Web' }, 'about:blank', { _tag: 'Reload' }],
	[
		'App',
		{ _tag: 'Page', forms: 'Direct' },
		'about:blank',
		{ _tag: 'Address', url: 'http://app.local/login', document: 'MayReuse' }
	]
] as const)(
	'a reload of a %s %o page at %s keeps to the shown page or its route',
	async function (mode, view, url, sent) {
		const h = fixturePage(mode, { view });
		const intents: PhysicalTravelIntent[] = [];
		const fake = fixtureLease(nativeGrant(1), {
			prepareMutation: receiptPreparation((intent) => {
				intents.push(intent);
				return { movement: 'moved', arrival: { _tag: 'Current' } };
			})
		});
		fake.publication.set({ ...fake.publication.get(), url });
		await h.install(fake.lease);
		expect((await h.page.navigate({ _tag: 'Reload' }, realGate(h.page), navUnit)).isOk()).toBe(true);
		expect(intents).toEqual([sent]);
	}
);

test('page-failed-route-reacquires-publication-and-travels-once', async function () {
	const h = fixturePage('App');
	const route = vi.fn(() => {
		fake.publication.set({ ...fake.publication.get(), url: 'http://app.local/other' });
		return false;
	});
	const travel = vi.fn(() => ARRIVED);
	const fake = fixtureLease(nativeGrant(1), {
		evaluate: answering('routeTo', route),
		prepareMutation: receiptPreparation(travel)
	});
	await h.install(fake.lease);
	const result = await h.page.navigate({ _tag: 'Address', url: '/other' }, realGate(h.page), navUnit);
	expect(result.unwrap().document.url).toBe('http://app.local/other');
	expect(route).toHaveBeenCalledTimes(1);
	expect(travel.mock.calls).toHaveLength(1);
});

test('page-standalone-routing-loads-without-routeTo', async function () {
	const counts: Record<'Page' | 'Standalone', { routed: number; travelled: number }> = {
		Page: { routed: 0, travelled: 0 },
		Standalone: { routed: 0, travelled: 0 }
	};
	for (const view of [{ _tag: 'Page', forms: 'Direct' }, { _tag: 'Standalone' }] as const) {
		const h = fixturePage('App', { view });
		const route = vi.fn(() => true);
		const travel = vi.fn(() => ARRIVED);
		const fake = fixtureLease(nativeGrant(1), {
			evaluate: answering('routeTo', route),
			prepareMutation: receiptPreparation(travel)
		});
		await h.install(fake.lease);
		const result = await h.page.navigate({ _tag: 'Address', url: '/other' }, realGate(h.page), navUnit);
		expect(result.isOk()).toBe(true);
		counts[view._tag] = { routed: route.mock.calls.length, travelled: travel.mock.calls.length };
	}
	expect(counts).toEqual({ Page: { routed: 1, travelled: 0 }, Standalone: { routed: 0, travelled: 1 } });
});

test('page-non-http-address-opens-only-for-a-standalone-view', async function () {
	const addresses = ['about:blank', 'data:text/html,hi', 'file:///tmp/page.html'];
	const opened: Record<'Standalone' | 'Page' | 'Streamed', number> = { Standalone: 0, Page: 0, Streamed: 0 };
	const refusals = new Set<string>();
	for (const view of [
		{ _tag: 'Standalone' },
		{ _tag: 'Page', forms: 'Direct' },
		{ _tag: 'Streamed', site: 'Web' }
	] as const) {
		for (const url of addresses) {
			const h = fixturePage('StaticWeb', { view });
			const travel = vi.fn(() => ARRIVED);
			const fake = fixtureLease(nativeGrant(1), { prepareMutation: receiptPreparation(travel) });
			await h.install(fake.lease);
			const result = await h.page.navigate({ _tag: 'Address', url }, realGate(h.page), navUnit);
			if (result.isOk()) {
				opened[view._tag] += travel.mock.calls.length;
			} else {
				refusals.add(result.error.message);
			}
		}
	}
	expect(opened).toEqual({ Standalone: 3, Page: 0, Streamed: 0 });
	expect([...refusals]).toEqual(['This browser opens only http and https addresses.']);
});

test('page-remembered-route-survives-recovery-refresh-and-an-app-switch', async function () {
	const h = fixturePage('App');
	const url = 'http://app.local/login';
	const remembered = { _tag: 'Remembered', app: 1, url } as const;
	function recovery() {
		return ['about:blank', 'chrome-error://chromewebdata/', 'http://app.local/other'].map((here) =>
			h.routes.recoveryAddress(here)
		);
	}
	await h.install();
	expect(h.page.rememberedRoute()).toEqual(remembered);
	h.selection.set({
		_tag: 'Recovering',
		generation: testDocId(1),
		error: new PageCrashedError({ message: 'Crashed.' })
	});
	expect(h.page.witness()._tag).toBe('Recovering');
	expect(h.page.rememberedRoute()).toEqual(remembered);
	h.appState.set({
		_tag: 'AppTarget',
		sourceRevision: 9,
		refreshFloor: 9,
		target: { _tag: 'Switching', previous: appSpec(1), candidate: appSpec(2) }
	});
	expect(h.page.rememberedRoute()).toEqual(remembered);
	expect(recovery()).toEqual([url, url, 'http://app.local/other']);
	h.appState.set({
		_tag: 'AppTarget',
		sourceRevision: 9,
		refreshFloor: 9,
		target: { _tag: 'Stable', spec: { ...appSpec(2), address: 'http://app.local/second' } }
	});
	expect(h.page.rememberedRoute()).toEqual({ _tag: 'Home' });
	expect(recovery()).toEqual(['http://app.local/second', 'http://app.local/second', 'http://app.local/other']);
	h.appState.set({ _tag: 'StaticWeb' });
	expect(recovery()).toEqual(['about:blank', 'chrome-error://chromewebdata/', 'http://app.local/other']);
});

test('page-clear-diagnostics-drops-boot-errors-from-the-next-observation', async function () {
	const h = fixturePage();
	await h.install(
		fixtureLease(nativeGrant(1), { image: testImage, evaluate: answering('pageDigest', () => capturedDigest(1)) })
			.lease
	);
	function fail(message: string) {
		h.diagnostic({ source: 'browser', entry: { message } });
	}
	async function errors() {
		return (await h.page.capture(observeRequest(), none)).unwrap().facts;
	}
	fail('boot one');
	fail('boot two');
	expect(await errors()).toMatchObject({ value: { errors: { _tag: 'Delta', value: { browser: 2 } } } });
	h.page.clearDiagnostics();
	expect(h.page.sampleDiagnostics('browser').entries).toHaveLength(0);
	expect(await errors()).toEqual({ _tag: 'None' });
	fail('later');
	expect(await errors()).toMatchObject({
		value: { errors: { _tag: 'Delta', value: { browser: 1, latest: 'later' } } }
	});
});

function remoteArrival(h: ReturnType<typeof fixturePage>, onDispatch = noOp) {
	const grant = remoteGrant();
	const sent = Promise.withResolvers<void>();
	adopting(h, grant);
	h.select(
		fixtureLease(nativeGrant(1), {
			prepareMutation: receiptPreparation(() => {
				onDispatch();
				sent.resolve();
				return { movement: 'moved', arrival: { _tag: 'Remote', grant } };
			})
		}).lease,
		1
	);
	const arriving = h.page.navigate({ _tag: 'Address', url: 'https://example.test' }, realGate(h.page), navUnit);
	return { grant, sent: sent.promise, arriving };
}

test.each(['revoked', 'lost', 'redrive'] as const)('page-remote-arrival honors %s', async function (outcome) {
	const h = fixturePage();
	const loss = new PageHiddenError({ message: 'Lost peer.', visibilityVersion: 1 });
	useFakeTimers();
	const { grant, sent, arriving } = remoteArrival(h, () => {
		if (outcome === 'lost') {
			h.control.set({ ...h.control.get(), remote: { _tag: 'Gone', error: loss } });
		}
	});
	await sent;
	if (outcome === 'lost') {
		const result = await arriving;
		expect(result.isErr() && result.error).toBe(loss);
		return;
	}
	const finished = vi.fn();
	void arriving.then(finished);
	await vi.advanceTimersByTimeAsync(0);
	if (outcome === 'revoked') {
		h.control.set({ ...h.control.get(), remote: { _tag: 'Idle' } });
		await vi.advanceTimersByTimeAsync(0);
		expect(finished).toHaveBeenCalledTimes(1);
		const result = await arriving;
		expect(result.isErr() && result.error._tag).toBe('PageChanged');
	} else {
		h.control.set({
			...h.control.get(),
			remote: {
				_tag: 'Binding',
				drive: grant.drive,
				mode: { _tag: 'Redrive', grant },
				clock: { id: grant.drive.attempt, deadline: 5 }
			}
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(finished).not.toHaveBeenCalled();
		adopting(h, grant);
		const { lease } = fixtureLease(grant);
		const adopted = await h.page.adoptRemoteDocument(grant, async () => Result.ok(lease), none);
		expect((await arriving).unwrap().document).toEqual(adopted.unwrap());
	}
});

test('page-renderer-write-receives-the-resolved-target', async function () {
	const h = fixturePage();
	const received = vi.fn();
	const { lease } = fixtureLease(nativeGrant(1), {
		evaluate: answering('pageDigest', (_args, ctx) => {
			received(ctx);
			return capturedDigest(1);
		})
	});
	const target = await h.install(lease);
	const gate = realGate(h.page);
	const result = await h.page.evaluate(target.document, 'pageDigest', ['top'], {
		_tag: 'Write',
		gate,
		unit: navUnit
	});
	expect(result.isOk()).toBe(true);
	expect(received).toHaveBeenCalledExactlyOnceWith({ _tag: 'Write', target, gate, unit: navUnit });
});

test('page-find-only-invalidates-screen-after-actual-scroll', async function () {
	const h = fixturePage();
	let scrolled = false;
	const image = vi.fn(testImage);
	const fake = fixtureLease(nativeGrant(1), {
		image,
		evaluate(op, args, ctx) {
			return op === 'findInPage'
				? answering('findInPage', () => ({ count: 0, matches: [], scrolled }))(op, args, ctx)
				: answering('pageDigest', () => capturedDigest(1))(op, args, ctx);
		}
	});
	const { document: doc } = await h.install(fake.lease);
	const request = observeRequest();
	async function capture() {
		const observed = (await h.page.capture(request, none)).unwrap();
		const result = acceptedObservation(observed, delivery);
		h.page.stageHistory(result.next)();
		return observed.screenshot._tag;
	}
	expect(await capture()).toBe('Image');
	for (const next of [false, true]) {
		scrolled = next;
		await h.page.evaluate(doc, 'findInPage', [{ query: 'missing', scroll: true }], {
			_tag: 'Write',
			gate: realGate(h.page),
			unit: navUnit
		});
		expect(await capture()).toBe(next ? 'Image' : 'Omitted');
	}
	const edge = await h.page.evaluate(doc, 'pageDigest', ['top'], {
		_tag: 'Write',
		gate: realGate(h.page),
		unit: navUnit
	});
	expect(edge.isOk()).toBe(true);
	expect(await capture()).toBe('Image');
	expect(image).toHaveBeenCalledTimes(3);
});

async function publishedRefClick(checkedClickRef: DocumentDriver['checkedClickRef']) {
	const h = fixturePage();
	const fake = fixtureLease(nativeGrant(1), {
		image: testImage,
		evaluate: answering('pageDigest', () => capturedDigest(1)),
		checkedClickRef
	});
	const target = await h.install(fake.lease);
	const request = observeRequest();
	async function capture() {
		return (await h.page.capture(request, none)).unwrap();
	}
	const { next, refs } = publishedObservation(await capture(), delivery);
	h.page.stageHistory(next)();
	function click() {
		return h.page.checkedClickRef(
			target,
			{
				unit: writeUnitMetadata('click'),
				ref: `r${refs.epoch}e2`,
				epoch: refs.epoch,
				resolve: 'Strict',
				expectedPublication: target.document
			},
			realGate(h.page)
		);
	}
	return { driver: fake.lease.driver, publication: fake.publication, capture, click };
}

test('page-ref-click-driver-page-change-is-stale-and-keeps-screen', async function () {
	const driverClick = vi.fn(async () => Result.err(pageChangedError()));
	const h = await publishedRefClick(driverClick);
	expect((await h.click()).unwrap()).toEqual({ _tag: 'BlockedBeforeInput', reason: 'StaleOrChanged' });
	expect(driverClick).toHaveBeenCalledTimes(1);
	expect((await h.capture()).screenshot._tag).toBe('Omitted');
});

test('page-ref-click-moved-publication-is-stale-without-driver-input', async function () {
	const driverClick = vi.fn<DocumentDriver['checkedClickRef']>(noImpl);
	const h = await publishedRefClick(driverClick);
	vi.spyOn(h.driver, 'publication').mockReturnValue({ ...h.publication.get(), framePublication: 2 });
	expect((await h.click()).unwrap()).toEqual({ _tag: 'BlockedBeforeInput', reason: 'StaleOrChanged' });
	expect(driverClick).not.toHaveBeenCalled();
});

test('page-ref-click-passes-other-driver-errors-through', async function () {
	const refused = refusedError('Refused by the driver.');
	const h = await publishedRefClick(async () => Result.err(refused));
	const result = await h.click();
	expect(result.isErr() && result.error).toBe(refused);
});

test('page-download-filename-is-cut-to-180-characters', async function () {
	const { store } = downloadStore({ _tag: 'SessionTemp' });
	store.offerDownload({
		...fileOffer('long', byteStream('text')).offer,
		suggestedFilename: 'a'.repeat(300) + '.txt'
	});
	const result = (await store.downloads(listAll, none)).unwrap().items[0];
	if (result?.state._tag !== 'Completed') {
		throw new Error('Expected completed download');
	}
	expect(result.state.path.split('/').at(-1)).toBe('download-001-' + 'a'.repeat(180));
});

test('page-snapshot-of-an-unanswered-app-reports-a-changed-page', async function () {
	const h = fixturePage('App');
	await h.install(fixtureLease(nativeGrant(1), { availability: 'AppUnavailable' }).lease);
	const snapshot = await h.page.capture({ _tag: 'Snapshot' }, none);
	expect(snapshot.isErr() && snapshot.error._tag).toBe('PageChanged');
});

test('page-upload-refuses-several-files-for-a-single-file-input', async function () {
	const h = fixturePage();
	const target = await h.install(
		fixtureLease(nativeGrant(1), {
			async prepareUploadTarget() {
				return Result.ok({
					_tag: 'Direct',
					multiplicity: 'Single',
					element: {
						identity: { leaseId: 1, contextId: 'native', elementId: 'file' },
						release: async () => Result.ok()
					}
				});
			}
		}).lease
	);
	const file = { name: 'a.txt', mimeType: 'text/plain', byteCount: 1, bytes: Uint8Array.of(65) };
	const result = await h.page.applyUpload(
		target,
		{ x: 1, y: 1 },
		{ _tag: 'TransferredBytes', files: [file, file] },
		realGate(h.page),
		navUnit
	);
	expect(result.isErr() && result.error.message).toBe('The selected file input does not accept multiple files.');
});

test('page-download-multibyte-filename-fits-filesystem-limit', async function () {
	const { store } = downloadStore({ _tag: 'SessionTemp' });
	store.offerDownload({
		...fileOffer('multibyte', byteStream('text')).offer,
		suggestedFilename: '界'.repeat(180) + '.txt'
	});
	const result = (await store.downloads(listAll, none)).unwrap().items[0];
	if (result?.state._tag !== 'Completed') {
		throw new Error('Expected completed download');
	}
	expect(Buffer.byteLength(result.state.path.split('/').at(-1) ?? '')).toBeLessThanOrEqual(255);
	expect(await readFile(result.state.path, 'utf8')).toBe('text');
});

test('page-reentrant-install-notification-publishes-in-order', async function () {
	const h = fixturePage();
	const grant = remoteGrant();
	const { lease, publication } = fixtureLease(grant);
	const seen: number[] = [];
	adopting(h, grant);
	h.control.subscribe(function attached(control) {
		if (control.remote._tag === 'Attached') {
			expect(h.page.witness()._tag).toBe('Ready');
			publication.set({ ...publication.get(), framePublication: 2 });
		}
	});
	h.page.subscribeSlot(function observe(view) {
		if (view._tag === 'Ready') {
			seen.push(view.document.framePublication);
			if (view.document.framePublication === 2) {
				publication.set({ ...publication.get(), framePublication: 3 });
			}
		}
	});
	const result = await h.page.adoptRemoteDocument(grant, async () => Result.ok(lease), none);
	expect(result.unwrap().framePublication).toBe(3);
	expect(seen).toEqual([1, 2, 3]);
	expect(h.visits()).toHaveLength(1);
});

test('page-viewer-chooser-intercepts-and-applies-with-upload-deadline', async function () {
	const views = vi.fn();
	const { page, control, select } = fixturePage();
	page.subscribeChooser(views);
	const intercept = vi.fn(async (_demand: 'On' | 'Off') => Result.ok());
	const { choosers, listeners: feed } = fixtureChoosers(intercept);
	const apply = vi.fn(async () => Result.ok());
	const image = vi.fn(testImage);
	const fake = fixtureLease(nativeGrant(1), {
		image,
		evaluate: answering('pageDigest', () => capturedDigest(1)),
		choosers
	});
	const request = observeRequest();
	select(fake.lease, 1);
	const document = (await page.document(none)).unwrap();
	const initial = (await page.capture(request, none)).unwrap();
	commitObservation(page, initial);
	control.set({ ...control.get(), steering: 'person' });
	await vi.waitFor(() => expect(intercept.mock.calls).toEqual([['On']]));
	for (const offer of feed) {
		offer({ id: 9, multiplicity: 'Single', accept: '', apply });
	}
	expect(views).toHaveBeenLastCalledWith(expect.objectContaining({ _tag: 'Open', id: 9 }));
	const gate = realGate(page, undefined, page.verifyWriteTarget, 'host');
	const runUnit = vi.spyOn(gate, 'runUnit');
	expect((await page.choose(document.generation, 9, ONE_FILE, gate)).isOk()).toBe(true);
	expect(apply).toHaveBeenCalledTimes(1);
	expect(runUnit.mock.calls[0]?.[0].deadlineMs).toBe(60_000);
	expect(views).toHaveBeenLastCalledWith(none);
	control.set({ ...control.get(), steering: 'agent' });
	await vi.waitFor(() => expect(intercept.mock.calls).toEqual([['On'], ['Off']]));
	expect((await page.capture(request, none)).unwrap().screenshot._tag).toBe('Image');
	expect(image).toHaveBeenCalledTimes(2);
});

test('page-settle-journal-uses-owning-attribution', async function () {
	const h = fixturePage();
	await h.page.settle(0, { _tag: 'Navigation' }, 'Action', none, { _tag: 'Session', id: 'owning-session' });
	await h.page.settle(0, { _tag: 'Navigation' }, 'Action', none);
	const sessionIds = h.journal.recent().flatMap(({ type, sessionId }) => (type === 'settle' ? [sessionId] : []));
	expect(sessionIds).toEqual(['owning-session', undefined]);
});

test('page-download-filename-host-projection-is-applied-once', async function () {
	const { store } = downloadStore({ _tag: 'SessionTemp' }, (text) => 'P:' + text);
	store.offerDownload(fileOffer('one-projection', byteStream('manifest')).offer);
	const { items } = (await store.downloads(listAll, none)).unwrap();
	expect(items[0]?.suggestedFilename).toBe('P:manifest.csv');
	expect(items[0]?.state._tag === 'Completed' && items[0].state.path).toMatch(/download-001-manifest\.csv$/);
	const reply = formatDownloadsReply({ mode: listAll, items }).unwrap();
	expect(reply.entries[0]?.suggestedFilename).toBe('P:manifest.csv');
});

test('page-upload-release-preserves-a-rejected-write-and-releases-once', async function () {
	const h = fixturePage();
	const primary = refusedError('Write was not admitted.');
	const release = vi.fn(async () => Result.err(stoppedError('Element release failed.')));
	const target = await h.install(
		fixtureLease(nativeGrant(1), {
			async prepareUploadTarget() {
				return Result.ok({
					_tag: 'Direct',
					multiplicity: 'Single',
					element: { identity: { leaseId: 1, contextId: 'native', elementId: 'file' }, release }
				});
			},
			async prepareMutation(target) {
				return Result.ok(nonInput(target, noopWrite));
			}
		}).lease
	);
	const result = await h.page.applyUpload(
		target,
		{ x: 1, y: 1 },
		{ _tag: 'TransferredBytes', files: [] },
		realGate(h.page, undefined, () => Result.err(primary)),
		navUnit
	);
	if (result.isOk() || result.error._tag !== 'AcquisitionFailed') {
		throw new Error('Expected primary failure with attached cleanup.');
	}
	expect(result.error.cause).toBe(primary);
	expect(result.error.cleanup.error.failures.map(({ step }) => step)).toEqual(['release upload resources']);
	expect(release).toHaveBeenCalledTimes(1);
});

test('a page digest that lost its document gives an unmeasured observation', async function () {
	const h = fixturePage();
	const evaluate = vi.fn(async () => Result.err(driverFailure(new Error('Execution context was destroyed'))));
	await h.install(fixtureLease(nativeGrant(1), { evaluate, image: testImage }).lease);
	const capture = await h.page.capture({ _tag: 'IntermediateObserve' }, none);
	expect(capture.unwrap()).toMatchObject({ state: 'Page state unavailable.' });
});

test('page-capture-does-not-retry-without-document-supersession', async function () {
	const h = fixturePage();
	const evaluate = vi.fn(async () => Result.err(pageChangedError()));
	await h.install(fixtureLease(nativeGrant(1), { evaluate, image: testImage }).lease);
	const capture = await h.page.capture({ _tag: 'IntermediateObserve' }, none);
	expect(capture.isErr() && capture.error._tag).toBe('PageChanged');
	expect(evaluate).toHaveBeenCalledTimes(1);
});

test.each(['NotApplied', 'Uncertain', 'Unauthorized', 'CleanupFailed'] as const)(
	'page-route-only-falls-back-after-confirmed-renderer-refusal (%s)',
	async function (outcome) {
		const h = fixturePage('App');
		const refusal = refusedError('Route refused.');
		const travel = vi.fn(() => ARRIVED);
		const dispatched = vi.fn(async (): Promise<Result<never, PhysicalWriteFailure>> =>
			Result.err({
				cause: refusal,
				disposition:
					outcome === 'Uncertain' ? { _tag: 'Uncertain', units: navUnit.units } : { _tag: 'NotApplied' },
				cleanup: outcome === 'CleanupFailed' ? { _tag: 'Failed', error: failedRelease() } : none
			})
		);
		await h.install(
			fixtureLease(nativeGrant(1), {
				prepareMutation: receiptPreparation(travel),
				evaluate(_op, _args, ctx) {
					return ctx._tag === 'Write'
						? ctx.gate.runUnit({ ...ctx.unit, ...nonInput(ctx.target, dispatched) })
						: noImpl();
				}
			}).lease
		);
		const gate = realGate(h.page, undefined, (captured, check) =>
			outcome === 'Unauthorized' ? Result.err(refusal) : h.page.verifyWriteTarget(captured, check)
		);
		const routed = await h.page.navigate({ _tag: 'Address', url: '/other' }, gate, navUnit);
		expect(dispatched).toHaveBeenCalledTimes(outcome === 'Unauthorized' ? 0 : 1);
		expect(routed.isOk()).toBe(outcome === 'NotApplied');
		expect(travel).toHaveBeenCalledTimes(outcome === 'NotApplied' ? 1 : 0);
		if (outcome === 'CleanupFailed') {
			expect(routed.isErr() && extractCleanupFailure(routed.error)._tag).toBe('Failed');
		}
	}
);

test.each([
	['/edit', { _tag: 'Address', url: 'http://app.local/edit', document: 'New' }],
	['/login', { _tag: 'Reload' }],
	['/login#new', { _tag: 'Address', url: 'http://app.local/login#new', document: 'New' }]
] as const)('page-fresh-design-submits-resolved-travel (%s)', async function (path, physical) {
	const h = fixturePage('App');
	const travel = vi.fn(() => ARRIVED);
	await h.install(fixtureLease(nativeGrant(1), { prepareMutation: receiptPreparation(travel) }).lease);
	(
		await h.page.navigate(
			{ _tag: 'Design', path: { _tag: 'Explicit', path }, load: 'Fresh' },
			realGate(h.page),
			navUnit
		)
	).unwrap();
	expect(travel).toHaveBeenCalledExactlyOnceWith(physical);
});

const EMPTY_UPLOAD = { _tag: 'TransferredBytes', files: [] } as const;
const UPLOAD_POINT = { x: 1, y: 1 };

async function indirectUpload(intercept: (action: 'On' | 'Off') => Promise<Result<void, DriverError>>) {
	const h = fixturePage();
	const clicked = Promise.withResolvers<void>();
	const release = vi.fn(async () => Result.ok());
	const { choosers, listeners } = fixtureChoosers(intercept);
	const target = await h.install(
		fixtureLease(nativeGrant(1), {
			choosers,
			async prepareUploadTarget(target) {
				return Result.ok({
					_tag: 'Indirect',
					click: {
						_tag: 'Input',
						target,
						check: { _tag: 'Standard' },
						cleanup: { _tag: 'Required', release },
						async submit() {
							clicked.resolve();
							return Result.ok({ _tag: 'Activated' });
						}
					}
				});
			}
		}).lease
	);
	return { ...h, clicked: clicked.promise, release, target, listeners };
}

test('page-indirect-upload-attaches-and-reports-failed-disable-once', async function () {
	const abort = new AbortController();
	const intercept = vi.fn(async (action: 'On' | 'Off') =>
		action === 'On' ? Result.ok() : Result.err(stoppedError('Disable failed.'))
	);
	const h = await indirectUpload(intercept);
	const applying = h.page.applyUpload(h.target, UPLOAD_POINT, EMPTY_UPLOAD, realGate(h.page, abort.signal), navUnit);
	await h.clicked;
	// EDGE_CASE: Join the completed click before cancelling the chooser waiter.
	await new Promise<void>((resolve) => setImmediate(resolve));
	abort.abort('cancelled chooser');
	const result = await applying;
	expect(result.isErr() && result.error).toMatchObject({
		_tag: 'Aborted',
		phase: 'Write',
		reason: 'cancelled chooser'
	});
	if (result.isOk()) {
		throw new Error('Expected cancellation.');
	}
	const cleanup = extractCleanupFailure(result.error);
	expect(cleanup._tag === 'Failed' && cleanup.error.failures).toHaveLength(1);
	expect(intercept.mock.calls).toEqual([['On'], ['Off']]);
	expect(h.release).toHaveBeenCalledTimes(1);
	expect(h.journal.recent().filter(({ type }) => type === 'chooser_interception_failed')).toHaveLength(1);
});

test('page-rejected-download-cancel-failure-does-not-retain-staging', async function () {
	const baseDir = await tempDir('page-rejected-download-');
	const { store, root } = downloadStore({ _tag: 'ConfiguredDir', baseDir });
	for (let i = 0; i < 50; i++) {
		store.offerDownload(fileOffer(String(i), byteStream('kept')).offer);
	}
	store.offerDownload({
		...fileOffer('rejected', byteStream('unused')).offer,
		cancel: async () => Result.err(stoppedError('Cancel failed.'))
	});
	const { items } = (await store.downloads(listAll, none)).unwrap();
	expect(items).toHaveLength(50);
	expect((await root.close()).isErr()).toBe(true);
	const [namespace] = await readdir(baseDir);
	expect(await readdir(join(baseDir, namespace!))).toEqual(['files']);
	expect(await readdir(join(baseDir, namespace!, 'files'))).toHaveLength(50);
});

test('page-download-reports-late-directory-removal-failure', async function () {
	const baseDir = await tempDir('page-late-removal-');
	const { store, root, journal } = downloadStore({ _tag: 'ConfiguredDir', baseDir });
	const release = Promise.withResolvers<Result<void, DriverError>>();
	const entered = Promise.withResolvers<void>();
	let namespace = baseDir;
	onTestFinished(async () => {
		release.resolve(Result.ok());
		await chmod(namespace, 0o700);
	});
	store.offerDownload({
		...fileOffer('delayed', byteStream('unused')).offer,
		releaseSource() {
			entered.resolve();
			return release.promise;
		}
	});
	await entered.promise;
	namespace = join(baseDir, (await readdir(baseDir))[0]!);
	expect((await root.close()).isErr()).toBe(true);
	await chmod(namespace, 0o500);
	release.resolve(Result.ok());
	await vi.waitFor(() =>
		expect(journal.recent().filter(({ type }) => type === 'download_cleanup_failed')).toHaveLength(2)
	);
});

test.each(['NotApplied', 'Denied', 'Uncertain'] as const)(
	'page-indirect-upload-keeps-click-progress after %s',
	async function (outcome) {
		const intercept = vi.fn(async (_action: 'On' | 'Off') => Result.ok());
		const h = await indirectUpload(intercept);
		const deny = vi.fn(h.page.verifyWriteTarget);
		if (outcome === 'Denied') {
			deny.mockImplementationOnce(h.page.verifyWriteTarget).mockReturnValueOnce(Result.err(pageChangedError()));
		}
		const gate = realGate(h.page, undefined, deny);
		const runUnit = vi.spyOn(gate, 'runUnit');
		const apply = vi.fn(async (): Promise<Result<void, PhysicalWriteFailure>> =>
			Result.err({
				cause: pageChangedError(),
				cleanup: none,
				disposition:
					outcome === 'Uncertain'
						? { _tag: 'Uncertain', units: { _tag: 'Multi', applied: 1, total: 2 } }
						: { _tag: 'NotApplied' }
			})
		);
		const uploading = h.page.applyUpload(h.target, UPLOAD_POINT, EMPTY_UPLOAD, gate, navUnit);
		await h.clicked;
		for (const listener of h.listeners) {
			listener({ id: 1, accept: '', multiplicity: 'Single', apply });
		}
		expect((await uploading).isErr()).toBe(true);
		expect(runUnit.mock.calls.map(([spec]) => spec.units)).toEqual([
			{ _tag: 'Multi', applied: 0, total: 2 },
			{ _tag: 'Multi', applied: 1, total: 2 }
		]);
		expect(apply).toHaveBeenCalledTimes(outcome === 'Denied' ? 0 : 1);
		expect(gate.progress().currentUnit).toMatchObject({ units: { _tag: 'Multi', applied: 1, total: 2 } });
		expect(intercept.mock.calls).toEqual([['On'], ['Off']]);
		expect(h.release).toHaveBeenCalledTimes(1);
	}
);

test('page-operation-allowance-follows-the-verified-owner', async function () {
	const browser = {
		steps: new Set(['ActClick'] as const),
		reads: new Set(['ReadTabs', 'ReadObserve'] as const),
		bridge: new Set(['tabs', 'observe'] as const)
	};
	const h = fixturePage('StaticWeb', { browserOperations: browser });
	const limited = { ...driverCapabilities.operations, bridge: new Set(['observe'] as const) };
	const next = { ...driverCapabilities.operations, bridge: new Set(['find'] as const) };
	function lease(id: number, operations: typeof driverCapabilities.operations) {
		return fixtureLease(nativeGrant(id), { capabilities: { ...driverCapabilities, operations } }).lease;
	}
	expect(h.page.currentOperationAllowance().unwrap()).toEqual({
		_tag: 'BrowserOnly',
		allowance: { steps: new Set(), reads: new Set(['ReadTabs']), bridge: new Set(['tabs']) }
	});
	await h.install(lease(1, limited));
	expect(h.page.currentOperationAllowance().unwrap()).toEqual({ _tag: 'Document', allowance: limited });
	h.select(lease(2, next), 2);
	expect(h.page.currentOperationAllowance().unwrap()._tag).toBe('BrowserOnly');
	await h.page.document(none);
	expect(h.page.currentOperationAllowance().unwrap()).toEqual({ _tag: 'Document', allowance: next });
	h.binding.set({ _tag: 'Terminated', reason: 'Closed.' });
	expect(h.page.currentOperationAllowance().isErr()).toBe(true);
});

test('page-submit-mutation-excludes-site-restore', function () {
	expectTypeOf<Extract<PhysicalRequest, { readonly _tag: 'RestoreSite' }>>().not.toExtend<
		Parameters<PageController['submitMutation']>[1]
	>();
});

test.each(['http://app.local', 'http://app.local/private'] as const)(
	'page-restore-canonicalises-an-origin-with-a-path (%s)',
	async function (url) {
		const h = fixturePage();
		const submit = vi.fn(async () =>
			Result.err({
				cause: refusedError('Fixture reached submission.'),
				cleanup: none,
				disposition: NOT_APPLIED
			})
		);
		const prepared = vi.fn();
		await h.install(
			fixtureLease(nativeGrant(1), {
				capabilities: { ...driverCapabilities, storageWrites: 'Owned' },
				async prepareMutation<R extends PhysicalRequest>(target: WriteTarget, request: R) {
					if (request._tag === 'RestoreSite') {
						prepared(request);
					}
					return Result.ok(nonInput(target, submit));
				}
			}).lease
		);
		const state = { origin: { _tag: 'Origin', url }, localStorage: [], cookies: [] } as const;
		const result = await h.page.restoreSite(state, realGate(h.page), navUnit);
		expect(prepared.mock.calls).toEqual([
			[{ _tag: 'RestoreSite', state: { ...state, origin: { _tag: 'Origin', url: 'http://app.local' } } }]
		]);
		expect(submit).toHaveBeenCalledTimes(1);
		expect(result.isErr() && result.error.message).toBe('Fixture reached submission.');
	}
);

test('page-restore-refuses-storage-for-a-malformed-origin-without-waiting-for-starting-document', async function () {
	const h = fixturePage();
	const gate = realGate(h.page);
	const state = {
		origin: { _tag: 'Origin', url: 'not a url' },
		localStorage: [['key', 'value']],
		cookies: []
	} as const;
	const settled = vi.fn();
	const restore = h.page.restoreSite(state, gate, navUnit).then(settled);
	await nextImmediate();
	try {
		expect(settled).toHaveBeenCalledWith(
			expect.objectContaining({
				error: expect.objectContaining({ _tag: 'Refused', message: 'Site sign-in origin is invalid.' })
			})
		);
	} finally {
		await h.root.close();
		await restore;
	}
});

test('page-refuses-temporary-clipboard-without-owned-permissions', async function () {
	const h = fixturePage();
	const target = await h.install();
	const result = await h.page.submitMutation(target, { _tag: 'TemporaryClipboard' }, realGate(h.page), navUnit);
	expect(result.isErr() && result.error).toMatchObject({
		_tag: 'UnsupportedCapability',
		capability: 'permissionWrites',
		message: 'Temporary clipboard access is not supported by this browser.'
	});
});

test('page-releases-input-when-cancelled-during-preparation', async function () {
	const h = fixturePage();
	const abort = new AbortController();
	const release = vi.fn(async () => Result.ok());
	const target = await h.install(
		fixtureLease(nativeGrant(1), {
			async prepareMutation<R extends PhysicalRequest>(target: WriteTarget) {
				abort.abort();
				return Result.ok({
					target,
					_tag: 'Input',
					check: { _tag: 'Standard' },
					cleanup: { _tag: 'Required', release },
					submit: noopWrite
				} satisfies PreparedWrite<PhysicalReply<R>>);
			}
		}).lease
	);
	const gate = realGate(h.page, abort.signal);
	const result = await h.page.submitMutation(target, { _tag: 'Tab', index: 0 }, gate, navUnit);
	expect(result.isErr() && result.error._tag).toBe('Aborted');
	expect(release).toHaveBeenCalledTimes(1);
	expect(gate.progress()).toEqual(realGate(h.page).progress());
});

const PENDING_LOAD = { ...EMPTY_ACTIVITY, navigation: 'Provisional' } as const;

type StopLoad = () => Promise<Result<void, DriverError>>;

function stoppable(stop: StopLoad): DocumentDriver['navigationStop'] {
	return { _tag: 'Available', operations: { stop } };
}

function pendingLoad(grant: DocumentGrant, navigationStop: DocumentDriver['navigationStop']) {
	const activity = createStateCell<Activity>(PENDING_LOAD);
	return fixtureLease(grant, {
		activityNow: () => activity.get(),
		subscribeActivity: (listener) => activity.subscribe(listener),
		navigationStop
	}).lease;
}

test('page-navigation-watch-arms-one-limit-for-a-replacement-that-is-already-loading', async function () {
	const h = fixturePage();
	await h.install();
	useFakeTimers();
	const release = h.page.watchNavigation(new AbortController().signal);
	await h.install(
		pendingLoad(
			nativeGrant(2),
			stoppable(async () => Result.ok())
		),
		2
	);
	expect(vi.getTimerCount()).toBe(1);
	release();
	expect(vi.getTimerCount()).toBe(0);
});

test('page-navigation-watch-stops-a-pending-load-for-an-already-cancelled-job', async function () {
	const h = fixturePage();
	const stop = vi.fn(async () => Result.ok());
	await h.install(pendingLoad(nativeGrant(1), stoppable(stop)));
	useFakeTimers();
	h.page.watchNavigation(AbortSignal.abort('cancelled'));
	expect(stop).toHaveBeenCalledTimes(1);
	expect(vi.getTimerCount()).toBe(0);
});

test('page-navigation-watch-counts-only-the-loads-it-stops-for-no-response', async function () {
	const h = fixturePage();
	const stop = vi.fn(async () => Result.ok());
	await h.install(pendingLoad(nativeGrant(1), stoppable(stop)));
	useFakeTimers();

	h.page.watchNavigation(AbortSignal.abort('cancelled'));
	const cancel = new AbortController();
	h.page.watchNavigation(cancel.signal);
	cancel.abort('cancelled');
	h.page.watchNavigation(new AbortController().signal)();
	await vi.advanceTimersByTimeAsync(NAVIGATION_RESPONSE_TIMEOUT_MS);
	expect([stop.mock.calls.length, h.page.stoppedLoads()]).toEqual([2, 0]);

	const release = h.page.watchNavigation(new AbortController().signal);
	await vi.advanceTimersByTimeAsync(NAVIGATION_RESPONSE_TIMEOUT_MS);
	expect([stop.mock.calls.length, h.page.stoppedLoads()]).toEqual([3, 1]);
	release();
});

test('page-navigation-watch-does-not-count-a-load-that-commits', async function () {
	const h = fixturePage();
	const activity = createStateCell<Activity>(PENDING_LOAD);
	const stop = vi.fn(async () => Result.ok());
	await h.install(
		fixtureLease(nativeGrant(1), {
			activityNow: () => activity.get(),
			subscribeActivity: (listener) => activity.subscribe(listener),
			navigationStop: stoppable(stop)
		}).lease
	);
	useFakeTimers();
	const release = h.page.watchNavigation(new AbortController().signal);
	activity.set(EMPTY_ACTIVITY);
	await vi.advanceTimersByTimeAsync(NAVIGATION_RESPONSE_TIMEOUT_MS);
	expect([stop.mock.calls.length, h.page.stoppedLoads()]).toEqual([0, 0]);
	release();
});

test('page-navigation-watch-leaves-a-load-it-cannot-stop-alone', async function () {
	const h = fixturePage();
	await h.install(pendingLoad(nativeGrant(1), { _tag: 'Unsupported' }));
	useFakeTimers();
	h.page.watchNavigation(AbortSignal.abort('cancelled'));
	const release = h.page.watchNavigation(new AbortController().signal);
	expect(vi.getTimerCount()).toBe(0);
	await vi.advanceTimersByTimeAsync(NAVIGATION_RESPONSE_TIMEOUT_MS);
	expect(h.page.stoppedLoads()).toBe(0);
	release();
});

test('page-navigation-watch-counts-a-load-a-failed-travel-left-once', async function () {
	const h = fixturePage();
	const activity = createStateCell<Activity>(EMPTY_ACTIVITY);
	const stop = vi.fn(async () => Result.ok());
	await h.install(
		fixtureLease(nativeGrant(1), {
			activityNow: () => activity.get(),
			subscribeActivity: (listener) => activity.subscribe(listener),
			navigationStop: stoppable(stop),
			prepareMutation: receiptPreparation(() => ({
				cause: refusedError('Timeout'),
				disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
				cleanup: NONE_CLEANUP
			}))
		}).lease
	);
	useFakeTimers();
	const release = h.page.watchNavigation(new AbortController().signal);
	activity.set(PENDING_LOAD);
	expect((await h.page.navigate({ _tag: 'Reload' }, realGate(h.page), navUnit)).isErr()).toBe(true);
	await vi.advanceTimersByTimeAsync(NAVIGATION_RESPONSE_TIMEOUT_MS);
	expect(h.page.stoppedLoads()).toBe(0);
	await vi.advanceTimersByTimeAsync(2 * NAVIGATION_RESPONSE_TIMEOUT_MS);
	expect([stop.mock.calls.length, h.page.stoppedLoads()]).toEqual([1, 1]);
	release();
});

test('page-retirement-does-not-wait-for-a-stop-that-never-returns', async function () {
	const h = fixturePage();
	const never = new Promise<Result<void, DriverError>>(() => {});
	const fake = fixtureLease(nativeGrant(1), { navigationStop: stoppable(() => never) });
	const target = await h.install(fake.lease);
	useFakeTimers();
	const retired = h.page.retireLease(target);
	await vi.advanceTimersByTimeAsync(LEASE_RETIRE_TIMEOUT_MS);
	expect((await retired).isOk()).toBe(true);
	expect(fake.counts.disposed).toBe(1);
});

test('page-retirement-acquires-no-replacement-once-the-session-is-closing', async function () {
	const h = fixturePage();
	const acquire = vi.fn(async () => Result.ok(fixtureLease(nativeGrant(1)).lease));
	h.selection.set({
		_tag: 'Selected',
		selectionId: 1,
		generation: testDocId(1),
		grant: nativeGrant(1),
		acquire
	});
	const target = h.page.resolveWriteTarget((await h.page.document(none)).unwrap()).unwrap();
	h.control.set({ ...h.control.get(), phase: { _tag: 'Closing', reason: 'test' } });
	expect((await h.page.retireLease(target)).isOk()).toBe(true);
	expect(acquire).toHaveBeenCalledTimes(1);
});

test('page-chooser-enable-that-fails-keeps-the-lease', async function () {
	const h = fixturePage();
	const intercept = vi.fn(async (_request: 'On' | 'Off') => Result.err(refusedError('held by a load')));
	const fake = fixtureLease(nativeGrant(1), { choosers: fixtureChoosers(intercept).choosers });
	await h.install(fake.lease);
	h.control.set({ ...h.control.get(), steering: 'person' });
	await vi.waitFor(() => expect(intercept).toHaveBeenCalledWith('On'));
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(fake.counts.disposed).toBe(0);
});

test.each([
	[{ _tag: 'Reload' }, 75_000, 'moved'],
	[{ _tag: 'History', direction: 'back' }, 75_000, 'moved'],
	[{ _tag: 'Reload' }, 200_000, 'The page did not load.']
] as const)(
	'page-view travel %o waits for the app past the write deadline (%i ms)',
	async function (intent, ms, outcome) {
		const h = fixturePage('App');
		const grant = remoteGrant();
		const { lease } = fixtureLease(grant, {
			prepareMutation: receiptPreparation(async () => {
				await new Promise((resolve) => setTimeout(resolve, Math.min(ms, APP_LOAD_TIMEOUT_MS)));
				return ms < APP_LOAD_TIMEOUT_MS
					? ARRIVED
					: {
							cause: refusedError('The page did not load.'),
							disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
							cleanup: NONE_CLEANUP
						};
			})
		});
		adopting(h, grant);
		(await h.page.adoptRemoteDocument(grant, async () => Result.ok(lease), none)).unwrap();
		useFakeTimers();
		const unit = { ...navUnit, deadlineMs: WRITE_LONG_DEADLINE_MS };
		const navigating = h.page.navigate(intent, realGate(h.page), unit);
		await vi.advanceTimersByTimeAsync(ms + 1);
		const result = await navigating;
		expect(result.isOk() ? result.value.movement : result.error.message).toBe(outcome);
	}
);

test.each(['Native', 'Remote'] as const)('a scoped cancel stops a %s load through its permit', async function (kind) {
	const grant = kind === 'Remote' ? remoteGrant() : nativeGrant(1);
	const h = fixturePage(kind === 'Remote' ? 'App' : 'StaticWeb');
	const stopped: string[] = [];
	async function prepare<R extends PhysicalRequest>(
		target: WriteTarget
	): Promise<Result<PreparedWrite<PhysicalReply<R>>, DriverError>> {
		return Result.ok(
			nonInput(target, async (permit) => {
				await new Promise<void>((resolve) =>
					permit.signal.addEventListener('abort', () => resolve(), { once: true })
				);
				stopped.push(String(permit.signal.reason));
				return Result.err({
					cause: kind === 'Remote' ? pageChangedError() : refusedError('load stopped'),
					disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
					cleanup: NONE_CLEANUP
				});
			})
		);
	}
	const { lease } = fixtureLease(grant, { prepareMutation: prepare });
	if (grant._tag === 'Remote') {
		adopting(h, grant);
		(await h.page.adoptRemoteDocument(grant, async () => Result.ok(lease), none)).unwrap();
	} else {
		await h.install(lease);
	}
	useFakeTimers();
	const scoped = new AbortController();
	const gate = realGate(h.page).withCancel({ _tag: 'Signal', signal: scoped.signal });
	const navigating = h.page.navigate({ _tag: 'Reload' }, gate, navUnit);
	await vi.advanceTimersByTimeAsync(500);
	expect(stopped).toEqual([]);
	scoped.abort('scoped stop');
	await vi.advanceTimersByTimeAsync(0);
	expect(stopped).toEqual(['scoped stop']);
	expect(await navigating).toMatchObject({ error: { _tag: 'Aborted', phase: 'Write' } });
});

test('native travel outside a watched load keeps the write deadline', async function () {
	const h = fixturePage();
	await h.install(
		fixtureLease(nativeGrant(1), {
			prepareMutation: receiptPreparation(() => new Promise<TravelResult>(() => {}))
		}).lease
	);
	useFakeTimers();
	const navigating = h.page.navigate({ _tag: 'Reload' }, realGate(h.page), navUnit);
	await vi.advanceTimersByTimeAsync(navUnit.deadlineMs);
	const result = await navigating;
	expect(result.isErr() && result.error.message).toBe('The browser write timed out after submission.');
});

type ShownPoll = 'Absent' | 'Present' | 'Partial' | 'PartialMatch' | 'Replaced' | 'Destroyed' | 'Broken';
const PARTIAL = '(partial scan: page still loading or over the element limit).';
const PARTIAL_SHOWN = `Waited 10 s: the text did not show ${PARTIAL}`;
const PARTIAL_GONE = `Waited 10 s: could not confirm the text is gone ${PARTIAL}`;

async function textWait(poll: (call: number) => ShownPoll, answered: Promise<void> = Promise.resolve()) {
	useFakeTimers();
	const h = fixturePage();
	const queries: EvaluatorArgs<EvaluatorOp>[] = [];
	async function find(_op: EvaluatorOp, args: EvaluatorArgs<EvaluatorOp>) {
		queries.push(args);
		const outcome = poll(queries.length);
		await answered;
		switch (outcome) {
			case 'Absent':
			case 'Present':
				return Result.ok({ count: outcome === 'Present' ? 1 : 0, matches: [], scrolled: false });
			case 'Partial':
			case 'PartialMatch':
				return Result.ok({
					count: outcome === 'PartialMatch' ? 1 : 0,
					matches: [],
					scrolled: false,
					truncated: true as const
				});
			case 'Replaced':
				return Result.err(pageChangedError());
			case 'Destroyed':
				return Result.err(driverFailure(new Error('page.evaluate: Execution context was destroyed')));
			case 'Broken':
				return Result.err(refusedError('The renderer broke.'));
		}
	}
	// SAFETY: waitForText only evaluates findInPage, whose reply this is.
	const fake = fixtureLease(nativeGrant(1), { evaluate: find as DocumentDriver['evaluate'] });
	await h.install(fake.lease);
	return { h, queries, activity: fake.activity };
}

function prompted(h: ReturnType<typeof fixturePage>): void {
	const prompt = {
		// SAFETY: Synthetic prompt identity.
		id: 1 as PromptId,
		generation: testDocId(1),
		kind: 'alert',
		message: 'Saved',
		defaultValue: '',
		address: ''
	} as const;
	h.control.set({ ...h.control.get(), prompt: { _tag: 'Open', by: 'agent', prompt } });
}

test('waitForText returns at once when the condition already holds', async () => {
	const { h, queries } = await textWait(() => 'Present');
	const shown = await h.page.waitForText({ _tag: 'Shown', text: 'Done' }, none);
	expect(shown.unwrap()).toEqual({ _tag: 'Already', waitedMs: 0 });
	expect(queries).toEqual([[{ query: 'Done', scroll: false, measure: false }]]);
	expect(vi.getTimerCount()).toBe(0);
});

test.each([
	['Shown', 'Absent', 'Present'],
	['Gone', 'Present', 'Absent']
] as const)('waitForText polls every 100 ms until the text is %s', async (_tag, before, after) => {
	const { h, queries } = await textWait((call) => (call > 3 ? after : before));
	const finished = vi.fn();
	const waiting = h.page.waitForText({ _tag, text: 'Done' }, none);
	void waiting.then(finished);
	await vi.advanceTimersByTimeAsync(299);
	expect(finished).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect((await waiting).unwrap()).toEqual({ _tag: 'Met', waitedMs: 300 });
	expect(queries).toHaveLength(4);
	expect(vi.getTimerCount()).toBe(0);
});

test.each([
	['Shown', 'Absent', 'Waited 10 s: the text did not show.'],
	['Gone', 'Present', 'Waited 10 s: the text is still there.']
] as const)('waitForText times out after 10 s when the text is never %s', async (_tag, never, message) => {
	const { h, queries } = await textWait(() => never);
	const finished = vi.fn();
	const waiting = h.page.waitForText({ _tag, text: 'Done' }, none);
	void waiting.then(finished);
	await vi.advanceTimersByTimeAsync(9_999);
	expect(finished).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(await waiting).toMatchObject({ error: { _tag: 'Refused', message } });
	expect(queries).toHaveLength(101);
	expect(vi.getTimerCount()).toBe(0);
});

test('waitForText stops its pause timer when the caller aborts', async () => {
	const { h, queries } = await textWait(() => 'Absent');
	const caller = new AbortController();
	const waiting = h.page.waitForText({ _tag: 'Shown', text: 'Done' }, asSignal(caller.signal));
	await vi.advanceTimersByTimeAsync(50);
	expect(vi.getTimerCount()).toBe(1);
	caller.abort('turn ended');
	expect(await waiting).toMatchObject({ error: { _tag: 'Aborted', reason: 'turn ended' } });
	expect(queries).toHaveLength(1);
	expect(vi.getTimerCount()).toBe(0);
});

test('waitForText keeps waiting while the document is being replaced', async () => {
	const polls = ['Replaced', 'Destroyed', 'Present'] as const;
	const { h, queries } = await textWait((call) => polls[call - 1] ?? 'Present');
	const waiting = h.page.waitForText({ _tag: 'Shown', text: 'Done' }, none);
	await vi.advanceTimersByTimeAsync(200);
	expect((await waiting).unwrap()).toEqual({ _tag: 'Met', waitedMs: 200 });
	expect(queries).toHaveLength(3);
});

test('waitForText returns any other read failure', async () => {
	const { h } = await textWait(() => 'Broken');
	expect(await h.page.waitForText({ _tag: 'Shown', text: 'Done' }, none)).toMatchObject({
		error: { _tag: 'Refused', message: 'The renderer broke.' }
	});
	expect(vi.getTimerCount()).toBe(0);
});

test('waitForText does not read while a navigation holds the document', async () => {
	const { h, queries, activity } = await textWait(() => 'Present');
	activity.set({ ...EMPTY_ACTIVITY, navigation: 'Provisional' });
	const finished = vi.fn();
	const waiting = h.page.waitForText({ _tag: 'Shown', text: 'Done' }, none);
	void waiting.then(finished);
	await vi.advanceTimersByTimeAsync(5_000);
	expect(queries).toHaveLength(0);
	expect(finished).not.toHaveBeenCalled();
	activity.set(EMPTY_ACTIVITY);
	await vi.advanceTimersByTimeAsync(100);
	expect((await waiting).unwrap()).toEqual({ _tag: 'Met', waitedMs: 5_100 });
	expect(queries).toHaveLength(1);

	activity.set({ ...EMPTY_ACTIVITY, navigation: 'Provisional' });
	const held = h.page.waitForText({ _tag: 'Shown', text: 'Done' }, none);
	await vi.advanceTimersByTimeAsync(10_000);
	expect(await held).toMatchObject({ error: { message: PARTIAL_SHOWN } });
	expect(queries).toHaveLength(1);
});

test('waitForText lets a held read answer after the deadline instead of aborting it', async () => {
	const answer = Promise.withResolvers<void>();
	const { h, queries } = await textWait(() => 'Present', answer.promise);
	const finished = vi.fn();
	const waiting = h.page.waitForText({ _tag: 'Shown', text: 'Done' }, none);
	void waiting.then(finished);
	await vi.advanceTimersByTimeAsync(30_000);
	expect(finished).not.toHaveBeenCalled();
	answer.resolve();
	expect((await waiting).unwrap()).toEqual({ _tag: 'Already', waitedMs: 30_000 });
	expect(queries).toHaveLength(1);
});

test('waitForText takes an incomplete scan as a match but never as gone', async () => {
	const shown = await textWait(() => 'PartialMatch');
	expect((await shown.h.page.waitForText({ _tag: 'Shown', text: 'Done' }, none)).unwrap()).toMatchObject({
		_tag: 'Already'
	});
	const { h, queries } = await textWait((call) => (call > 3 ? 'Absent' : 'Partial'));
	const gone = h.page.waitForText({ _tag: 'Gone', text: 'Done' }, none);
	await vi.advanceTimersByTimeAsync(300);
	expect((await gone).unwrap()).toEqual({ _tag: 'Met', waitedMs: 300 });
	expect(queries).toHaveLength(4);
});

test('waitForText stops polling when a dialog opens', async () => {
	const { h, queries } = await textWait(() => 'Absent');
	const waiting = h.page.waitForText({ _tag: 'Shown', text: 'Done' }, none);
	await vi.advanceTimersByTimeAsync(250);
	prompted(h);
	expect((await waiting).unwrap()).toEqual({ _tag: 'Dialog' });
	expect(queries).toHaveLength(3);
	expect(vi.getTimerCount()).toBe(0);
	expect((await h.page.waitForText({ _tag: 'Gone', text: 'Done' }, none)).unwrap()).toEqual({ _tag: 'Dialog' });
	expect(queries).toHaveLength(3);
});

test('waitForText ends for a dialog that held its read, even when answered long after', async () => {
	const answer = Promise.withResolvers<void>();
	const { h } = await textWait(() => 'Absent', answer.promise);
	const waiting = h.page.waitForText({ _tag: 'Shown', text: 'Done' }, none);
	await vi.advanceTimersByTimeAsync(50);
	prompted(h);
	await vi.advanceTimersByTimeAsync(30_000);
	h.control.set({ ...h.control.get(), prompt: { _tag: 'None' } });
	answer.resolve();
	expect((await waiting).unwrap()).toEqual({ _tag: 'Dialog' });
});

function startingPage() {
	useFakeTimers();
	const h = fixturePage();
	const acquired = deferLease();
	onTestFinished(() => acquired.resolve(Result.ok(fixtureLease(nativeGrant(1)).lease)));
	h.selection.set({
		_tag: 'Selected',
		selectionId: 1,
		generation: testDocId(1),
		grant: nativeGrant(1),
		acquire: () => acquired.promise
	});
	return { h, acquired };
}

test('waitForText gives up on a document that never arrives after 10 s', async () => {
	const { h } = startingPage();
	const finished = vi.fn();
	const waiting = h.page.waitForText({ _tag: 'Gone', text: 'Done' }, none);
	void waiting.then(finished);
	await vi.advanceTimersByTimeAsync(9_999);
	expect(finished).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(await waiting).toMatchObject({ error: { message: PARTIAL_GONE } });
});

test.each([
	['Shown', PARTIAL_SHOWN],
	['Gone', PARTIAL_GONE]
] as const)('waitForText %s says so when it times out on a partial scan', async (_tag, message) => {
	const { h } = await textWait(() => 'Partial');
	const waiting = h.page.waitForText({ _tag, text: 'Done' }, none);
	await vi.advanceTimersByTimeAsync(10_000);
	expect(await waiting).toMatchObject({ error: { _tag: 'Refused', message } });
	expect(vi.getTimerCount()).toBe(0);
});

test('waitForText returns the caller abort at once while the document is starting', async () => {
	const { h } = startingPage();
	const caller = new AbortController();
	const finished = vi.fn();
	const waiting = h.page.waitForText({ _tag: 'Gone', text: 'Done' }, asSignal(caller.signal));
	void waiting.then(finished);
	await vi.advanceTimersByTimeAsync(50);
	caller.abort('turn ended');
	await vi.advanceTimersByTimeAsync(0);
	expect(finished).toHaveBeenCalled();
	expect(await waiting).toMatchObject({ error: { _tag: 'Aborted', reason: 'turn ended' } });
	expect(vi.getTimerCount()).toBe(0);
});

test('waitForText counts a document that arrives during the wait as met, not already there', async () => {
	const { h, acquired } = startingPage();
	const waiting = h.page.waitForText({ _tag: 'Shown', text: 'Done' }, none);
	await vi.advanceTimersByTimeAsync(500);
	// SAFETY: waitForText only evaluates findInPage, whose reply this is.
	const evaluate = (async () => Result.ok({ count: 1, matches: [], scrolled: false })) as DocumentDriver['evaluate'];
	acquired.resolve(Result.ok(fixtureLease(nativeGrant(1), { evaluate }).lease));
	expect((await waiting).unwrap()).toEqual({ _tag: 'Met', waitedMs: 500 });
});
