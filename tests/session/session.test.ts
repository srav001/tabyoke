import { execFile } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setImmediate as nextImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';

import { Result } from 'better-result';
import { expect, expectTypeOf, onTestFinished, test, vi } from 'vite-plus/test';

import { BROWSER_TOOL_IDS, PKG_CONFIG_ENV } from '../../src/core/constants.ts';
import type {
	AcquiredBrowser,
	BrowserDriver,
	DocumentDriver,
	DocumentLease,
	DriverAcquireContext,
	DriverBindingState,
	DriverCapabilities,
	DriverDiagnostic,
	DriverDownload,
	DriverPrompt,
	DriverSelection,
	DriverSessionSource,
	EvaluationContext
} from '../../src/core/driver.ts';
import {
	abortedError,
	CleanupFailedError,
	commandCause,
	extractCleanupFailure,
	PageChangedError,
	PageCrashedError,
	refusedError,
	refusedFrom
} from '../../src/core/errors.ts';
import type { BrowserError, DriverError } from '../../src/core/errors.ts';
import type { JsonValue } from '../../src/core/format.ts';
import { isString } from '../../src/core/guards.ts';
import type { PageFunctionResult } from '../../src/core/page-functions.ts';
import { grantStatus, verifyGrant } from '../../src/core/session-machine.ts';
import type {
	DocumentGrant,
	DocumentIdentity,
	PeerId,
	PromptDispatchOutcome,
	PromptId,
	PageSlotView,
	RemoteSurface
} from '../../src/core/session-machine.ts';
import { EMPTY_ACTIVITY } from '../../src/core/settle.ts';
import { NO_CANCEL, createStateCell } from '../../src/core/signal.ts';
import type { WaitCancel } from '../../src/core/signal.ts';
import { canonicalOperationVocabulary } from '../../src/core/tool-schema.ts';
import {
	createPrivacyVault,
	createSession,
	decodeRendererReply,
	driveOf,
	EMPTY_ACTIVITY as rootActivity,
	encodeDomQuietAfter,
	installedGrantOf,
	normalizeDomQuietWire,
	pageChangedError,
	planTools,
	resolveSessionPlan,
	sameDocumentGrant,
	sameDriverPublication
} from '../../src/index.ts';
import type {
	AppTargetHost,
	BrowserSession,
	CompletionDescriptorInput,
	HostControl,
	CursorEvent,
	PlanCompletion,
	PlanPolicy,
	PlanToolsInput,
	RefusedError,
	RemoteGrant,
	SessionOptions,
	ToolProfile
} from '../../src/index.ts';
import { HEADLESS_SHELL } from '../fixtures/browser.ts';
import { browserDriver, documentDriver, fixtureDocument, unexpected } from '../fixtures/core.ts';
import { contract } from '../fixtures/policy.ts';

const none = { _tag: 'None' } as const;
const shared = { _tag: 'Shared' } as const;
const listAll = { _tag: 'ListAll' } as const;
const secret = 'private-sdk-fixture-secret';
const clipboardMarker = 'sdk-registered-clipboard-marker';
const tab = { index: 1, url: 'https://example.test/', title: 'Fixture', selected: true };
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 40, 0, 80, 1, 1, 0x11, 0]);
const attach = { _tag: 'Attach', endpoint: 'ws://127.0.0.1:1', endpointPolicy: { _tag: 'LoopbackOnly' } } as const;

function noop(): void {}

function feed<T>() {
	const listeners = new Set<(event: T) => void>();
	return {
		subscribe(this: void, listener: (event: T) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		send(event: T) {
			for (const listener of listeners) {
				listener(event);
			}
		},
		size: () => listeners.size
	};
}

const digest: PageFunctionResult<'pageDigest'> = {
	title: 'Fixture',
	axFallback: { _tag: 'Skip' },
	top: 0,
	left: 0,
	height: 800,
	view: 800,
	domRevision: 1,
	headings: ['Test'],
	outline: [],
	refs: []
};

function fakeDriver(
	options: {
		readonly tabs?: BrowserDriver['tabs'];
		readonly verifyNative?: () => boolean;
		readonly clipboard?: DocumentDriver['readClipboard'];
		readonly siteState?: DocumentDriver['readSiteState'];
		readonly beforeDigest?: (cancel: WaitCancel) => Promise<Result<void, DriverError>>;
		readonly screencast?: DocumentDriver['screencast'];
		readonly onAcquire?: (
			ctx: DriverAcquireContext,
			browser: AcquiredBrowser
		) => Promise<Result<AcquiredBrowser, DriverError>>;
		readonly close?: AcquiredBrowser['close'];
	} = {}
) {
	const {
		tabs = { _tag: 'Unsupported' },
		verifyNative = () => true,
		clipboard = async () => Result.ok(secret),
		beforeDigest = async () => Result.ok(),
		screencast = { _tag: 'Unsupported' },
		siteState = unexpected,
		onAcquire = async (_ctx, browser) => Result.ok(browser),
		close = async () => Result.ok()
	} = options;
	const diagnostics = feed<DriverDiagnostic>();
	const downloads = feed<DriverDownload>();
	const cursor = feed<CursorEvent>();
	const prompts = feed<DriverPrompt>();
	const selected = fixtureDocument();
	const publication = createStateCell({
		url: selected.url,
		viewport: selected.viewport,
		framePublication: selected.framePublication
	});
	const activity = createStateCell(EMPTY_ACTIVITY);
	const selection = createStateCell<DriverSelection>({
		_tag: 'Selected',
		selectionId: 1,
		generation: selected.generation,
		grant: selected.grant,
		acquire: async () => Result.ok(lease(selected.grant))
	});
	const remote = createStateCell<() => RemoteSurface>(() => ({ _tag: 'Idle' }));
	let digests = 0;
	let images = 0;
	let quiets = 0;
	const operations: DocumentDriver['capabilities']['operations'] = {
		steps: new Set(['ActWait', 'ActDialog', 'ActFill']),
		reads: new Set(['ReadObserve', 'ReadDiagnostics', 'ReadTabs', 'ReadDownloads', 'ReadClipboard']),
		bridge: new Set(['observe', 'clipboard', 'tabs', 'downloads'])
	};
	const capabilities = { ...documentDriver.capabilities, operations };
	async function evaluate(op: string, _args: readonly JsonValue[], context: EvaluationContext) {
		if (op !== 'pageDigest' || context._tag !== 'Read') {
			return unexpected();
		}
		digests++;
		return (await beforeDigest(context.cancel)).map(() => digest);
	}
	const driver: DocumentDriver = {
		...documentDriver,
		capabilities,
		screencast,
		publication: () => publication.get(),
		subscribePublication: (listener) => publication.subscribe(listener),
		activityNow: () => activity.get(),
		subscribeActivity: (listener) => activity.subscribe(listener),
		subscribePrompts: prompts.subscribe,
		// SAFETY: This fake accepts only pageDigest, and returns its exact typed result.
		evaluate: evaluate as DocumentDriver['evaluate'],
		startQuiet() {
			quiets++;
			return {
				token: quiets,
				result: Promise.resolve(Result.ok({ _tag: 'Quiet', revision: 0 })),
				physicallySettled: Promise.resolve(),
				cancelWait: { _tag: 'Unsupported' },
				async retireLease() {
					return Result.ok();
				}
			};
		},
		async image() {
			images++;
			return Result.ok(jpeg);
		},
		readClipboard: clipboard,
		readSiteState: siteState
	};
	const releases = vi.fn(async () => Result.ok());
	function lease(grant: DocumentGrant): DocumentLease {
		return { id: grant.grantId, grant, driver, dispose: releases };
	}
	const backing: BrowserDriver = {
		...browserDriver,
		capabilities,
		bindingAuthority: {
			status: (grant) => grantStatus(remote.get()(), grant),
			verify: (grant, required) =>
				grant._tag === 'Native' && !verifyNative()
					? Result.err(new PageChangedError({ message: 'Grant revoked.' }))
					: verifyGrant(remote.get()(), grant, required)
		},
		tabs,
		downloads: { _tag: 'Available', operations: { subscribe: downloads.subscribe } },
		subscribeSelection: (listener) => selection.subscribe(listener),
		subscribeDiagnostics: diagnostics.subscribe,
		subscribeCursor: cursor.subscribe
	};
	const binding = createStateCell<DriverBindingState>({
		_tag: 'Live',
		childId: 1,
		ownership: { _tag: 'HostDriver', kind: 'Fake' },
		driver: backing
	});
	const closes = vi.fn(close);
	const source: DriverSessionSource = {
		_tag: 'Driver',
		declared: capabilities,
		async acquire(ctx) {
			ctx.privacy.registerPrivate(secret);
			ctx.journal.append('sdk_startup', { text: secret }, shared);
			const browser: AcquiredBrowser = {
				binding: { current: () => binding.get(), subscribe: (listener) => binding.subscribe(listener) },
				ownership: { _tag: 'HostDriver', kind: 'Fake' },
				replacement: { _tag: 'Unavailable' },
				close: closes
			};
			return onAcquire(ctx, browser);
		}
	};
	return {
		source,
		binding,
		selection,
		selected,
		diagnostics,
		downloads,
		cursor,
		prompts,
		remote,
		lease,
		releases,
		closes,
		digests: () => digests,
		images: () => images
	};
}

async function browserChildren() {
	const listed = await promisify(execFile)('pgrep', ['-P', String(process.pid), '-f', 'chrome-headless-shell']).catch(
		// EDGE_CASE: pgrep exits 1 when nothing matches.
		(error: { readonly code: number; readonly stdout: string }) => {
			expect(error.code).toBe(1);
			return error;
		}
	);
	return listed.stdout.split('\n').filter(Boolean);
}

async function ok() {
	return Result.ok();
}

async function* bytes(text: string) {
	yield Buffer.from(text);
}

async function open(options: SessionOptions) {
	const session = (await createSession({ scripting: 'Withheld', ...options })).unwrap();
	onTestFinished(() => session.close().then(noop));
	return session;
}

async function testDir() {
	await mkdir('tmp', { recursive: true });
	const dir = await mkdtemp(join('tmp', 'sdk-'));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test('rejected async slot observers do not produce unhandled rejections', async function () {
	const fake = fakeDriver();
	const session = await open({ source: fake.source });
	await nextImmediate();
	const seen: string[] = [];
	session.subscribeSlot(async function notify(slot) {
		seen.push(slot._tag);
		throw new Error('Rejected observer: ' + slot._tag);
	});
	(await session.close()).unwrap();
	await nextImmediate();
	expect(seen).toEqual(['Ready', 'Closed']);
});

test('config precedence: explicit drivers bypass file discovery; valid CDP configs never fall back', async function () {
	const dir = await testDir();
	const config = join(dir, 'config.json');
	const missing = join(dir, 'missing.json');
	await writeFile(config, JSON.stringify({ version: 1, connection: attach }), { mode: 0o600 });
	vi.stubEnv(PKG_CONFIG_ENV, config);
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	expect(await createSession({ source: { _tag: 'ConfigFile', path: missing } })).toMatchObject({
		error: { _tag: 'ConfigError', path: missing }
	});
	expect(await createSession()).toMatchObject({ error: { _tag: 'ConnectionFailed' } });
	expect(await createSession({ source: { _tag: 'Connection', config: attach } })).toMatchObject({
		error: { _tag: 'ConnectionFailed' }
	});
	vi.stubEnv(PKG_CONFIG_ENV, missing);
	const fake = fakeDriver();
	const session = await open({ source: fake.source, uploads: { _tag: 'Roots', roots: [dir] } });
	expect(session.policy.uploads).toEqual({ _tag: 'Roots', roots: [dir], staging: { _tag: 'Private' } });
	expect(session.ownership().unwrap()).toEqual({ _tag: 'HostDriver', kind: 'Fake' });
});

test('a Launch connection source runs a read and an act on real Chromium and leaves no child process', async function () {
	const server = createServer((_request, response) => {
		response.setHeader('content-type', 'text/html');
		response.end('<title>Direct</title><button onclick="document.title = `Pressed`">Press</button>');
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	onTestFinished(() => void server.close());
	const address = server.address();
	if (address === null || isString(address)) {
		throw new Error('Expected a TCP listener.');
	}
	const session = await open({
		source: {
			_tag: 'Connection',
			config: {
				_tag: 'Launch',
				executablePath: HEADLESS_SHELL,
				args: ['--user-data-dir={profileDir}'],
				initialDisplay: 'Headless',
				headless: { flag: '--headless', args: [] },
				profile: { _tag: 'Temporary' },
				startupTimeoutMs: 20_000,
				viewport: { width: 800, height: 600 }
			}
		}
	});
	const spawned = await browserChildren();
	expect(spawned).toHaveLength(1);
	const url = `http://127.0.0.1:${address.port}/`;
	(await session.act({ steps: [{ action: 'navigate', url }] }, { sessionId: 'agent' })).unwrap();
	const read = (await session.read({ mode: 'text' }, { sessionId: 'agent' })).unwrap();
	expect(read.output).toContain('Press');
	(await session.close()).unwrap();
	const left = await browserChildren();
	console.log(`direct-cdp session: ${spawned.length} browser spawned, ${left.length} child processes after close`);
	expect(left).toEqual([]);
});

test('navigate settles on the page a document sends the visit to, during or just after its load', async function () {
	const pages: Record<string, string> = {
		'/hop': '<script>location.replace("/end")</script>',
		'/ready': '<script>addEventListener("DOMContentLoaded", () => location.replace("/end"))</script>',
		'/late':
			'<script>addEventListener("DOMContentLoaded", () => setTimeout(() => location.assign("/end"), 50))</script>',
		'/end': '<title>End</title><p>Arrived</p>'
	};
	const server = createServer((request, response) => {
		response.setHeader('content-type', 'text/html');
		response.end(pages[request.url ?? '/'] ?? '<title>Start</title>');
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	onTestFinished(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	if (address === null || isString(address)) {
		throw new Error('Expected a TCP listener.');
	}
	const session = await open({
		scripting: 'Enabled',
		source: {
			_tag: 'Connection',
			config: {
				_tag: 'Launch',
				executablePath: HEADLESS_SHELL,
				args: ['--user-data-dir={profileDir}'],
				initialDisplay: 'Headless',
				headless: { flag: '--headless', args: [] },
				profile: { _tag: 'Temporary' },
				startupTimeoutMs: 20_000,
				viewport: { width: 800, height: 600 }
			}
		}
	});
	const origin = `http://127.0.0.1:${address.port}`;
	for (const path of ['/hop', '/ready', '/late']) {
		const acted = (
			await session.act({ steps: [{ action: 'navigate', url: origin + path }] }, { sessionId: 'agent' })
		).unwrap();
		expect(acted.output).toContain('Page state: /end');
		const scripted = (
			await session.script(
				{ code: `return await browser.navigate(${JSON.stringify(origin + path)});` },
				{ sessionId: 'agent' }
			)
		).unwrap();
		expect(scripted.output).toMatch(/^Script ok/);
		expect(scripted.output).toContain(`"url": "${origin}/end"`);
		expect(scripted.output).toContain('Page state: /end');
	}
	(await session.close()).unwrap();
});

test('policy-configured-vs-live and accounting: same plan, live refusal, shared caller, no privileged step charge', async function () {
	const allowed = vi.fn(async () => Result.ok([tab]));
	const live = fakeDriver({ tabs: { _tag: 'Available', operations: { list: allowed } } });
	const missing = fakeDriver();
	const first = await open({ source: live.source });
	const second = await open({ source: missing.source });
	expect(first.plan.signature).toBe(second.plan.signature);
	expect(first.plan.decode(BROWSER_TOOL_IDS.read, { mode: 'tabs' }).unwrap()).toEqual({ _tag: 'ReadTabs' });
	expect(JSON.parse((await first.read({ mode: 'tabs' }, { sessionId: 'agent' })).unwrap().output)).toEqual({
		tabs: [{ index: tab.index, active: true, title: tab.title, url: tab.url }]
	});
	expect(await second.read({ mode: 'tabs' }, { sessionId: 'agent' })).toMatchObject({
		error: { _tag: 'CommandFailed', cause: { _tag: 'Refused', message: 'Tabs are not available for this page.' } }
	});
	expect(allowed).toHaveBeenCalledOnce();
	expect(first.counters()).toEqual({ steps: 1, observations: 0, actions: 0, snapshots: 0 });
	const events = vi.fn();
	first.subscribeJournal(events);
	const sharedReads = events.mock.calls.filter(([event]) => event.type === 'tabs_read');
	expect(sharedReads).toHaveLength(1);
	expect(sharedReads[0]?.[0]).not.toHaveProperty('sessionId');
	expect(await first.relaunchMode('Headed', { sessionId: 'agent' })).toMatchObject({
		error: { _tag: 'Refused', message: expect.stringContaining('persistent profile') }
	});
	expect(first.counters().steps).toBe(1);
	const scoped = await open({ source: live.source, accounting: { _tag: 'Scoped', maxSteps: 320 } });
	expect(await scoped.read({ mode: 'tabs' })).toMatchObject({
		error: { _tag: 'Refused' }
	});
	expect(allowed).toHaveBeenCalledOnce();
	expect(scoped.counters().steps).toBe(0);
	(await scoped.read({ mode: 'tabs' }, { sessionId: 'agent' })).unwrap();
	const scopedEvents = vi.fn();
	scoped.subscribeJournal(scopedEvents);
	const scopedReads = scopedEvents.mock.calls.filter(([event]) => event.type === 'tabs_read');
	expect(scopedReads).toEqual([[expect.objectContaining({ sessionId: 'agent' })]]);
});

test('policy profiles reject mismatches and expose only configured actions', async function () {
	const fake = fakeDriver();
	const direct = await open({ source: fake.source, view: { _tag: 'Page', forms: 'Direct' } });
	const planning = await open({ source: fake.source, view: { _tag: 'Page', forms: 'Planning' } });
	expect(direct.policy.profile).toBe('PageDirect');
	expect(planning.policy.profile).toBe('PagePlanning');
	expect(direct.plan.signature).not.toBe(planning.plan.signature);
	expect(direct.policy.allowance.steps.has('ActClick')).toBe(false);
	expect(planning.policy.allowance.steps.has('ActClick')).toBe(false);
	expect(await createSession({ source: fake.source, profile: 'PagePlanning' })).toMatchObject({
		error: { _tag: 'ConfigError' }
	});
});

const planCapabilities: DriverCapabilities = {
	...documentDriver.capabilities,
	operations: canonicalOperationVocabulary,
	uploadTransport: { _tag: 'LocalPath' },
	permissionWrites: 'Owned'
};
const planSource: DriverSessionSource = { _tag: 'Driver', declared: planCapabilities, acquire: unexpected };
const qaDescriptor = {
	toolId: 'qa_submit_result',
	statuses: ['passed', 'failed', 'blocked'],
	observationRequiredStatuses: ['passed'],
	passingEvidenceStatuses: [],
	recordingSkippedStatuses: [],
	snapshots: 'Disabled',
	account: 'Disabled',
	unopened: 'Disabled'
} as const;

test('plan-tools-matches-session-plan', async function () {
	const completions = [
		{ descriptor: qaDescriptor, scripting: 'Withheld', defaultScreenshot: 'Auto' },
		{ descriptor: { ...qaDescriptor, summaryMaxLength: 2000 }, scripting: 'Enabled', defaultScreenshot: 'None' },
		{
			descriptor: {
				...qaDescriptor,
				toolId: 'capture_submit_result',
				statuses: ['captured', 'blocked'],
				observationRequiredStatuses: ['captured'],
				snapshots: 'Enabled',
				account: 'Enabled',
				unopened: 'Enabled'
			},
			scripting: 'Enabled',
			defaultScreenshot: 'None'
		}
	] as const;
	const views = [
		{ view: { _tag: 'Standalone' }, askUser: 'Disabled' },
		{ view: { _tag: 'Page', forms: 'Direct' }, askUser: 'Enabled' },
		{ view: { _tag: 'Page', forms: 'Planning' }, askUser: 'Enabled' },
		{ view: { _tag: 'Streamed', site: 'Web' }, askUser: 'Enabled' }
	] as const;
	const signatures: string[] = [];
	for (const { descriptor, scripting, defaultScreenshot } of completions) {
		for (const view of views) {
			const options = {
				...view,
				scripting,
				defaultScreenshot
			} as const;
			const session = (
				await resolveSessionPlan({
					...options,
					source: planSource,
					uploads: { _tag: 'Roots', roots: ['/tmp'] },
					credentials: { _tag: 'Host', resolveSecret: unexpected },
					sourceConstants: { _tag: 'Host', resolveSourceConstant: unexpected },
					completion: { _tag: 'Enabled', contract: { ...contract, ...descriptor } }
				})
			).unwrap();
			const planned = planTools({
				...options,
				capabilities: planCapabilities,
				uploads: 'Offered',
				credentials: 'Host',
				sourceConstants: 'Host',
				completion: { _tag: 'Enabled', descriptor }
			}).unwrap();
			expect(planned.tools).toEqual(session.tools);
			expect(planned.instructions).toBe(session.instructions);
			expect(planned.scriptGuide).toBe(session.scriptGuide);
			expect(planned.scriptGuide === '').toBe(scripting === 'Withheld');
			signatures.push(planned.signature);
		}
	}
	expect(signatures).toHaveLength(12);
	expect(new Set(signatures).size).toBe(12);
	for (const marker of ['"upload"', '"secret"', '"sourcePath"', '"viewport"']) {
		expect(signatures[0]).toContain(marker);
	}
	const defaults = planTools({ capabilities: planCapabilities, scripting: 'Enabled' }).unwrap();
	const sessionDefaults = (await resolveSessionPlan({ source: planSource })).unwrap();
	expect(defaults.tools).toEqual(sessionDefaults.tools);
	expect(defaults.instructions).toBe(sessionDefaults.instructions);
	expect(defaults.signature).not.toContain('"upload"');
});

const allowedRoots = { _tag: 'Roots', roots: ['/tmp'] } as const;
const noRoots = { _tag: 'Roots', roots: [] } as const;
const denied = { _tag: 'Denied' } as const;

test.each([
	{ name: 'roots', plan: 'Offered', live: allowedRoots },
	{ name: 'empty roots', plan: 'Denied', live: noRoots },
	{ name: 'denied', plan: 'Denied', live: denied },
	{ name: 'host', plan: 'Offered', live: { _tag: 'Host', validate: unexpected } }
] as const)('plan-tools upload offer matches the session upload policy: $name', async function ({ plan, live }) {
	const planned = planTools({ capabilities: planCapabilities, scripting: 'Enabled', uploads: plan }).unwrap();
	const session = (await resolveSessionPlan({ source: planSource, uploads: live })).unwrap();
	expect(planned.signature.includes('"upload"')).toBe(plan === 'Offered');
	expect(planned.tools).toEqual(session.tools);
	expect(planned.instructions).toBe(session.instructions);
});

test('plan-tools withholds every script surface', async function () {
	const planned = planTools({ capabilities: planCapabilities, scripting: 'Withheld' }).unwrap();
	const session = (await resolveSessionPlan({ source: planSource, scripting: 'Withheld' })).unwrap();
	for (const plan of [planned, session]) {
		expect(plan.scriptGuide).toBe('');
		expect(plan.instructions).not.toContain(BROWSER_TOOL_IDS.script);
		expect(plan.tools.map((tool) => tool.name)).not.toContain(BROWSER_TOOL_IDS.script);
	}
});

test.each<{
	readonly message: string;
	readonly descriptor?: Partial<CompletionDescriptorInput>;
	readonly profile?: ToolProfile;
}>([
	{ descriptor: { summaryMaxLength: 0 }, message: 'summaryMaxLength' },
	{ descriptor: { statuses: [''] }, message: 'unique, non-empty' },
	{ profile: 'PagePlanning', message: 'incompatible with the session view' }
])('plan-tools and the session plan reject alike: $message', async function (row) {
	const { message, descriptor: override = {}, profile } = row;
	const descriptor = { ...qaDescriptor, ...override };
	const session = await resolveSessionPlan({
		profile,
		source: planSource,
		completion: { _tag: 'Enabled', contract: { ...contract, ...descriptor } }
	});
	const planned = planTools({
		profile,
		scripting: 'Enabled',
		capabilities: planCapabilities,
		completion: { _tag: 'Enabled', descriptor }
	});
	expect.assert(planned.isErr() && session.isErr());
	expect(planned.error._tag).toBe('ConfigError');
	expect(planned.error.message).toContain(message);
	expect(session.error).toMatchObject({ _tag: 'ConfigError', message: planned.error.message });
});

test('root types describe the planning seam', function () {
	expectTypeOf<PlanToolsInput['scripting']>().toEqualTypeOf<'Enabled' | 'Withheld'>();
	expectTypeOf<PlanToolsInput['uploads']>().toEqualTypeOf<'Offered' | 'Denied' | undefined>();
	expectTypeOf<PlanPolicy['completion']>().toEqualTypeOf<PlanCompletion>();
});

const remoteDrive = {
	id: 3,
	peer: { id: 1, document: 10, targetEpoch: 2 },
	attempt: 4,
	owner: 5,
	steering: 'agent'
} as const;

function remoteGrant(drive: {
	readonly id: number;
	readonly peer: Readonly<Record<'id' | 'document' | 'targetEpoch', number>>;
	readonly attempt: number;
	readonly owner: number;
	readonly steering: RemoteGrant['drive']['steering'];
}): RemoteGrant {
	// SAFETY: Branded ids are plain numbers, and every caller passes the fields of one drive claim.
	return { _tag: 'Remote', grantId: 7, drive } as RemoteGrant;
}

test.each([
	{ change: 'nothing', drive: structuredClone(remoteDrive), same: true },
	{ change: 'id', drive: { ...remoteDrive, id: 9 }, same: false },
	{ change: 'peer id', drive: { ...remoteDrive, peer: { ...remoteDrive.peer, id: 9 } }, same: false },
	{ change: 'peer document', drive: { ...remoteDrive, peer: { ...remoteDrive.peer, document: 9 } }, same: false },
	{ change: 'peer epoch', drive: { ...remoteDrive, peer: { ...remoteDrive.peer, targetEpoch: 9 } }, same: false },
	{ change: 'attempt', drive: { ...remoteDrive, attempt: 9 }, same: false },
	{ change: 'owner', drive: { ...remoteDrive, owner: 9 }, same: false },
	{ change: 'steering', drive: { ...remoteDrive, steering: 'person' }, same: false }
] as const)('a cloned remote grant compares by value: $change changed', function ({ drive, same }) {
	expect(sameDocumentGrant(remoteGrant(remoteDrive), remoteGrant(drive))).toBe(same);
});

test('root exports give a host the one renderer decoder and wire helpers', function () {
	expect(decodeRendererReply('pageDigest', digest).unwrap()).toEqual(digest);
	const refused = decodeRendererReply('pageDigest', {});
	expect.assert(refused.isErr());
	expectTypeOf(refused.error).toEqualTypeOf<RefusedError>();
	expect(refused.error).toMatchObject({
		_tag: 'Refused',
		message: 'The renderer returned an invalid result for pageDigest.'
	});
	expect(pageChangedError()).toBeInstanceOf(PageChangedError);
	expect(encodeDomQuietAfter({ _tag: 'AfterRevision', revision: 4 })).toBe(4);
	expect(normalizeDomQuietWire(false)).toEqual({ _tag: 'NotQuiet' });
	expect(rootActivity).toBe(EMPTY_ACTIVITY);
	expect(driveOf({ _tag: 'Idle' })).toEqual({ _tag: 'None' });
	expect(installedGrantOf({ _tag: 'Idle' })).toEqual({ _tag: 'None' });
	const publication = { url: tab.url, viewport: { width: 80, height: 40 }, framePublication: 1 };
	expect(sameDriverPublication(publication, { ...publication, framePublication: 2 })).toBe(false);
	const grant = { _tag: 'Native', grantId: 1, contextId: 'a' } as const;
	expect(sameDocumentGrant(grant, { ...grant, contextId: 'b' })).toBe(false);
});

test('raw dispatch and typed projections reach the same owner', async function () {
	const fake = fakeDriver({ tabs: { _tag: 'Available', operations: { list: async () => Result.ok([tab]) } } });
	const session = await open({ source: fake.source });
	const input = { mode: 'tabs' };
	expect(
		(
			await session.dispatch(BROWSER_TOOL_IDS.read, runInNewContext('({ mode: "tabs" })'), { callId: 'raw' })
		).unwrap()
	).toEqual((await session.read(input, { callId: 'typed' })).unwrap());
	type Cyclic = { mode: string; child?: Cyclic };
	const cyclic: Cyclic = { mode: 'tabs' };
	cyclic.child = cyclic;
	expect((await session.dispatch(BROWSER_TOOL_IDS.read, cyclic)).isErr()).toBe(true);
	const getMode = vi.fn(() => 'tabs');
	const accessor = Object.defineProperty({}, 'mode', { get: getMode });
	expect((await session.dispatch(BROWSER_TOOL_IDS.read, accessor)).isErr()).toBe(true);
	expect(getMode).not.toHaveBeenCalled();
	const proxyTrap = vi.fn(unexpected);
	const sparse = [1];
	sparse[2] = 2;
	for (const malformed of [
		new Proxy(input, { getOwnPropertyDescriptor: proxyTrap }),
		Object.assign(new Date(), input),
		{ ...input, [Symbol()]: true },
		{ ...input, extra: sparse }
	]) {
		expect((await session.dispatch(BROWSER_TOOL_IDS.read, malformed)).isErr()).toBe(true);
	}
	expect(proxyTrap).not.toHaveBeenCalled();
	expect((await session.act({ steps: [{ action: 'wait', milliseconds: -1 }] })).isErr()).toBe(true);
	expect(session.counters().steps).toBe(2);
});

test('public counters cannot reset the scoped step limit', async function () {
	const list = vi.fn(async () => Result.ok([tab]));
	const fake = fakeDriver({ tabs: { _tag: 'Available', operations: { list } } });
	const session = await open({ source: fake.source, accounting: { _tag: 'Scoped', maxSteps: 1 } });
	const before = session.counters();
	function read() {
		return session.read({ mode: 'tabs' }, { sessionId: 'agent' });
	}
	(await read()).unwrap();
	const snapshot = session.counters();
	expect(Reflect.set(snapshot, 'steps', 0)).toBe(false);
	expect(before.steps).toBe(0);
	expect(snapshot.steps).toBe(1);
	expect((await read()).isErr()).toBe(true);
	expect(list).toHaveBeenCalledOnce();
});

const privateHost = 'internal-host.invalid';
const staticTarget: AppTargetHost = {
	current: () => ({ _tag: 'StaticWeb' }),
	subscribe(listener) {
		listener(this.current());
		return noop;
	},
	retarget: unexpected,
	publicText: String,
	publicUrl: String
};
const mappedTarget: AppTargetHost = {
	...staticTarget,
	publicText: (text) => text.replaceAll('[mapped]', '[projected twice]').replaceAll(privateHost, '[mapped]')
};

function stableApp(origin: string): AppTargetHost {
	const spec = { app: 1, epoch: 1, address: `${origin}/home`, upstream: origin, publicOrigin: origin };
	return {
		...staticTarget,
		current: () => ({ _tag: 'AppTarget', sourceRevision: 0, refreshFloor: 0, target: { _tag: 'Stable', spec } })
	};
}

const countingHost: AppTargetHost = {
	...staticTarget,
	publicText: (text) => text.replaceAll('Fixture', 'Fixture+'),
	publicUrl: (url) => `${url}+`
};

test('a prompt reply projects its address and message once', async function () {
	const fake = fakeDriver();
	const session = await open({ source: fake.source, appTarget: countingHost, defaultScreenshot: 'None' });
	await nextImmediate();
	function prompt(dispatch: DriverPrompt['dispatch']): DriverPrompt {
		const address = 'https://example.test/page?q=1';
		return {
			prompt: { address, kind: 'confirm', message: 'Fixture asks?', defaultValue: '' },
			dispatch,
			retirement: none
		};
	}
	fake.prompts.send(
		prompt(async function accept() {
			fake.prompts.send(prompt(async () => Result.ok({ _tag: 'Consumed' })));
			return Result.ok({ _tag: 'Consumed' });
		})
	);
	expect((await session.act({ steps: [{ action: 'dialog', decision: 'accept' }] })).unwrap()).toMatchObject({
		_tag: 'Prompt',
		url: 'https://example.test/page+',
		output: expect.stringContaining('"message": "Fixture+ asks?"')
	});
});

test('a driver error keeps its cause at every exit without the secrets it quotes', async function () {
	function planted() {
		const error = new Error(`broke on ${secret}`, { cause: new Error(`under\n${secret}`) });
		error.stack = `${error.stack}\n    at ${secret} (driver.ts:1:1)`;
		return Object.assign(error, { token: secret });
	}
	async function fail(): Promise<never> {
		throw planted();
	}
	async function refuse() {
		return Result.err(refusedFrom(planted()));
	}
	const acquisition = await createSession({ source: fakeDriver({ onAcquire: fail }).source, scripting: 'Withheld' });
	const session = await open({
		source: fakeDriver({
			siteState: refuse,
			tabs: { _tag: 'Available', operations: { list: refuse } },
			close: fail
		}).source
	});
	await nextImmediate();
	const exits = [
		acquisition,
		await session.host.captureSiteState(NO_CANCEL),
		await session.read({ mode: 'tabs' }, { sessionId: 'agent' }),
		await session.close()
	];
	expect(exits.map((result) => result.isErr())).toEqual([true, true, true, true]);
	const errors = exits.map((result) => {
		expect.assert(result.isErr());
		return result.error;
	});
	for (const error of errors) {
		expect(JSON.stringify(error)).toContain('broke on');
		expect(JSON.stringify(error)).not.toContain(secret);
		expect(String(error.stack)).not.toContain(secret);
	}
	expect(String(errors[0]?.stack)).toContain('Caused by: Error: broke on');
});

test('a recovering slot projects its crash error', async function () {
	const fake = fakeDriver();
	const session = await open({ source: fake.source, appTarget: countingHost });
	const errors: string[] = [];
	session.subscribeSlot(function slot(view) {
		if (view._tag === 'Recovering') {
			errors.push(view.error.message);
		}
	});
	await nextImmediate();
	fake.selection.set({
		_tag: 'Recovering',
		generation: fake.selected.generation,
		error: new PageCrashedError({ message: 'The Fixture tab crashed.' })
	});
	await nextImmediate();
	expect(errors).toEqual(['The Fixture+ tab crashed.']);
});

test('a hand-back observation and a script observation each project titles once', async function () {
	const tabs = {
		_tag: 'Available',
		operations: {
			list: async () =>
				Result.ok([{ index: 0, title: 'Fixture', url: 'https://example.test/tab', selected: true }])
		}
	} as const;
	const fake = fakeDriver({ tabs });
	const session = await open({
		source: fake.source,
		view: { _tag: 'Streamed', site: 'App' },
		appTarget: countingHost,
		askUser: 'Enabled',
		scripting: 'Enabled',
		defaultScreenshot: 'None'
	});
	const turn = { session: 'agent', order: 1 };
	(await session.host.drive({ _tag: 'Activate', turn, attribution: shared })).unwrap();
	const scripted = await session.script(
		{ code: 'return (await browser.observe()).title.length;', screenshot: 'none' },
		{ sessionId: turn.session }
	);
	expect(scripted.unwrap().output).toContain(`Return:\n${'Fixture+'.length}`);
	(await session.host.take('take control', session.host.current().owner.claim)).unwrap();
	const { owner } = session.host.current();
	expect.assert(owner._tag === 'Held');
	(await session.host.closeHold(owner.hold.id, { _tag: 'Answer', text: 'back' })).unwrap();
	const watched = (await session.host.watch(turn, 0, 0)).unwrap();
	expect.assert(watched._tag === 'watching');
	const [receipt] = watched.closures;
	expect.assert(receipt);
	const handed = (await session.host.observeHandBack(turn, receipt.seq)).unwrap();
	expect(handed).toMatchObject({
		_tag: 'Observed',
		title: 'Fixture+',
		output: expect.stringContaining('title "Fixture+"'),
		view: { _tag: 'Streamed', tabs: [{ title: 'Fixture+', url: 'https://example.test/tab+' }] }
	});
});

test('the driver recovers a blank or error page to the remembered route before the host resolver', async function () {
	const acquired: DriverAcquireContext[] = [];
	const fake = fakeDriver({
		async onAcquire(ctx, browser) {
			acquired.push(ctx);
			return Result.ok(browser);
		}
	});
	const { origin, href } = new URL(fake.selected.url);
	const session = await open({
		source: fake.source,
		appTarget: stableApp(origin),
		recoveryUrl: { _tag: 'Host', resolveRecoveryUrl: async (url) => Result.ok(`${url}#host`) }
	});
	const policy = acquired[0]?.policy.recoveryUrl;
	expect.assert(policy?._tag === 'Host');
	const { signal } = new AbortController();
	const recovered: string[] = [];
	for (const url of ['about:blank', 'chrome-error://chromewebdata/', `${origin}/other`]) {
		recovered.push((await policy.resolveRecoveryUrl(url, signal)).unwrap());
	}
	expect(recovered).toEqual([`${href}#host`, `${href}#host`, `${origin}/other#host`]);
	expect(session.policy.recoveryUrl._tag).toBe('Host');
});

test('host.clearDiagnostics drops the errors the host loaded past', async function () {
	const fake = fakeDriver();
	const session = await open({ source: fake.source });
	async function errors() {
		return (await session.read({ mode: 'diagnostics', source: 'browser' }, { sessionId: 'agent' })).unwrap().output;
	}
	fake.diagnostics.send({ source: 'browser', entry: { message: 'boot failure' } });
	session.host.clearDiagnostics();
	const cleared = await errors();
	fake.diagnostics.send({ source: 'browser', entry: { message: 'later failure' } });
	const later = await errors();
	expect(cleared).not.toContain('boot failure');
	expect(later).toContain('later failure');
	expect(later).not.toContain('boot failure');
});

test('a Standalone session loads an app page instead of routing it in the client', async function () {
	const requests: string[] = [];
	const server = createServer((request, response) => {
		requests.push(request.url ?? '');
		response.setHeader('content-type', 'text/html');
		response.end(
			'<title>App</title><main></main><script>addEventListener("popstate", () => { document.querySelector("main").textContent = "routed " + location.pathname; });</script>'
		);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	onTestFinished(() => void server.close());
	const address = server.address();
	if (address === null || isString(address)) {
		throw new Error('Expected a TCP listener.');
	}
	const origin = `http://127.0.0.1:${address.port}`;
	const session = await open({
		source: {
			_tag: 'Connection',
			config: {
				_tag: 'Launch',
				executablePath: HEADLESS_SHELL,
				args: ['--user-data-dir={profileDir}'],
				initialDisplay: 'Headless',
				headless: { flag: '--headless', args: [] },
				profile: { _tag: 'Temporary' },
				startupTimeoutMs: 20_000,
				viewport: { width: 800, height: 600 }
			}
		},
		appTarget: stableApp(origin)
	});
	for (const url of ['/first', '/second']) {
		(await session.act({ steps: [{ action: 'navigate', url }] }, { sessionId: 'agent' })).unwrap();
	}
	const read = (await session.read({ mode: 'text' }, { sessionId: 'agent' })).unwrap();
	expect(requests.filter((url) => url !== '/favicon.ico')).toEqual(['/first', '/second']);
	expect(read.output).not.toContain('routed');
	(await session.close()).unwrap();
});

function blockedClose(message: string) {
	const release = Promise.withResolvers<void>();
	const error = new CleanupFailedError({
		message: 'Fake cleanup failed',
		failures: [{ step: 'driver', error: refusedError(message), kind: 'Error' }]
	});
	async function close() {
		await release.promise;
		return Result.err(error);
	}
	return { release: release.resolve, close };
}

test('browser.tabs uses the same public active field as browser_read', async function () {
	const fake = fakeDriver({ tabs: { _tag: 'Available', operations: { list: async () => Result.ok([tab]) } } });
	const session = await open({ source: fake.source, scripting: 'Enabled' });
	const { output } = (await session.script({ code: 'return await browser.tabs();', screenshot: 'none' })).unwrap();
	expect(output).toContain('"active": true');
	expect(output).not.toContain('"selected"');
});

test('acquisition cancellation is projected before and during policy resolution', async function () {
	const acquire = vi.fn(unexpected);
	const fake = fakeDriver({ onAcquire: acquire });
	for (const when of ['Already', 'DuringPolicy'] as const) {
		const active = new AbortController();
		if (when === 'Already') {
			active.abort(privateHost);
		}
		const result = createSession({ source: fake.source, appTarget: mappedTarget, signal: active.signal });
		active.abort(privateHost);
		expect(await result).toMatchObject({ error: { _tag: 'Aborted', reason: '[mapped]' } });
	}
	expect(acquire).not.toHaveBeenCalled();
});

test.each(['Join', 'After'] as const)(
	'terminal projection and disposal share one cleanup notification (%s)',
	async function (when) {
		const { release, close } = blockedClose(privateHost);
		const fake = fakeDriver({ close });
		const report = vi.fn();
		const session = await open({ source: fake.source, appTarget: mappedTarget, hooks: { onCleanupError: report } });
		const ended = Promise.withResolvers<string>();
		session.onTerminated(ended.resolve);
		fake.binding.set({ _tag: 'Terminated', reason: privateHost });
		expect(session.ownership()).toMatchObject({ error: { _tag: 'Stopped', message: '[mapped]' } });
		if (when === 'After') {
			release();
			await ended.promise;
		} else {
			await nextImmediate();
		}
		const disposed = session[Symbol.asyncDispose]().catch((error: DriverError) => error);
		release();
		const closed = await session.close();
		expect.assert(closed.isErr());
		expect(await disposed).toBe(closed.error);
		expect(await ended.promise).toBe('[mapped]');
		expect(session.ownership()).toMatchObject({ error: { _tag: 'Stopped', message: '[mapped]' } });
		expect(closed.error.failures).toMatchObject([{ error: { message: '[mapped]' } }]);
		expect(report).toHaveBeenCalledOnce();
		expect(report.mock.calls[0]?.[0]).toBe(closed.error);
		expect(fake.closes).toHaveBeenCalledOnce();
	}
);

test('late success and driver cleanup failures join once before an aborted acquire returns', async function () {
	const entered = Promise.withResolvers<void>();
	const permitAcquire = Promise.withResolvers<void>();
	const permitClose = Promise.withResolvers<void>();
	const closing = Promise.withResolvers<void>();
	const signal = new AbortController();
	const failure = new CleanupFailedError({
		message: 'Fake cleanup failed',
		failures: [{ step: 'fake release', kind: 'Error', error: refusedError(secret) }]
	});
	const fake = fakeDriver({
		async onAcquire(ctx, browser) {
			expect(ctx.signal).toBe(signal.signal);
			entered.resolve();
			await permitAcquire.promise;
			return Result.ok(browser);
		},
		async close() {
			closing.resolve();
			await permitClose.promise;
			return Result.err(failure);
		}
	});
	const settled = vi.fn();
	const creation = createSession({ source: fake.source, signal: signal.signal }).then(settled);
	await entered.promise;
	signal.abort(secret);
	expect(fake.closes).not.toHaveBeenCalled();
	expect(settled).not.toHaveBeenCalled();
	permitAcquire.resolve();
	await closing.promise;
	expect(settled).not.toHaveBeenCalled();
	permitClose.resolve();
	await creation;
	expect(fake.closes).toHaveBeenCalledOnce();
	const result = settled.mock.calls[0]?.[0];
	expect(result).toMatchObject({ error: { _tag: 'Aborted', phase: 'Acquire' } });
	expect(extractCleanupFailure(result.error)).toMatchObject({
		_tag: 'Failed',
		error: { failures: [{ step: 'fake release' }] }
	});
	expect(JSON.stringify(result)).not.toContain(secret);
	expect(fake.binding.listenerCount()).toBe(0);
});

test('pre-aborted signals never acquire and startup terminal loss never exposes a live handle', async function () {
	const onAcquire = vi.fn(async (_ctx: DriverAcquireContext, browser: AcquiredBrowser) => Result.ok(browser));
	const fake = fakeDriver({ onAcquire });
	expect(await createSession({ source: fake.source, signal: AbortSignal.abort('cancelled') })).toMatchObject({
		error: { _tag: 'Aborted', phase: 'Acquire' }
	});
	expect(onAcquire).not.toHaveBeenCalled();
	fake.binding.set({ _tag: 'Terminated', reason: secret });
	const failed = await createSession({ source: fake.source });
	expect(failed).toMatchObject({ error: { _tag: 'Stopped' } });
	expect(JSON.stringify(failed)).not.toContain(secret);
	expect(onAcquire).toHaveBeenCalledOnce();
	expect(fake.closes).toHaveBeenCalledOnce();
	expect(fake.binding.listenerCount()).toBe(0);
});

test('terminal loss fences ownership and closes every feed once; late subscriptions receive the terminal reason', async function () {
	const fake = fakeDriver();
	const session = await open({ source: fake.source });
	const ended = Promise.withResolvers<string>();
	const first = vi.fn(ended.resolve);
	const slots = vi.fn();
	const cursors = vi.fn();
	session.onTerminated(first);
	session.subscribeSlot(slots);
	session.subscribeCursor(cursors);
	await nextImmediate();
	expect(slots).toHaveBeenLastCalledWith(expect.objectContaining({ _tag: 'Ready' }));
	fake.cursor.send({
		generation: fixtureDocument(2).generation,
		point: { x: 1, y: 2 },
		icon: 'arrow',
		click: 'Move',
		glideMs: 0
	});
	fake.cursor.send({
		generation: fake.selected.generation,
		point: { x: 1, y: 2 },
		icon: 'arrow',
		click: 'Move',
		glideMs: 0
	});
	expect(cursors).toHaveBeenCalledOnce();
	fake.binding.set({ _tag: 'Terminated', reason: 'Browser lost' });
	expect(session.ownership()).toMatchObject({ error: { _tag: 'Stopped' } });
	expect(await ended.promise).toBe('Browser lost');
	const late = vi.fn();
	session.onTerminated(late);
	expect(late).toHaveBeenCalledExactlyOnceWith('Browser lost');
	expect(first).toHaveBeenCalledExactlyOnceWith('Browser lost');
	expect(slots).toHaveBeenLastCalledWith(expect.objectContaining({ _tag: 'Closed' }));
	expect(fake.cursor.size()).toBe(0);
	expect(fake.diagnostics.size()).toBe(0);
	expect(fake.downloads.size()).toBe(0);
	expect(fake.prompts.size()).toBe(0);
	expect(fake.binding.listenerCount()).toBe(0);
	expect(fake.releases).toHaveBeenCalledOnce();
	expect(fake.closes).toHaveBeenCalledOnce();
});

test('cursor replacement during delivery cuts off the old child before the next listener', async function () {
	const old = fakeDriver();
	const next = fakeDriver();
	const session = await open({ source: old.source });
	const live = next.binding.get();
	expect.assert(live._tag === 'Live');
	const seen: string[] = [];
	session.subscribeCursor(function replace(event) {
		seen.push('first:' + event.icon);
		if (event.icon === 'old') {
			old.binding.set({ ...live, childId: 2 });
		}
	});
	session.subscribeCursor(function receive(event) {
		seen.push('second:' + event.icon);
	});

	await nextImmediate();
	const event: CursorEvent = {
		generation: old.selected.generation,
		point: { x: 1, y: 2 },
		icon: 'old',
		click: 'Move',
		glideMs: 0
	};
	old.cursor.send(event);
	expect(seen).toEqual(['first:old']);

	await nextImmediate();
	old.cursor.send(event);
	next.cursor.send({ ...event, generation: next.selected.generation, icon: 'new' });
	expect(seen).toEqual(['first:old', 'first:new', 'second:new']);

	(await session.close()).unwrap();
	next.cursor.send({ ...event, generation: next.selected.generation, icon: 'closed' });
	expect(seen).toHaveLength(3);
	expect([old.cursor.size(), next.cursor.size(), old.binding.listenerCount()]).toEqual([0, 0, 0]);
});

test.each(['ExplicitOnly', 'JoinDisposal', 'DisposeAfterClose'] as const)(
	'explicit close returns its typed failure and only disposal requests notification (%s)',
	async function (when) {
		const report = vi.fn();
		const { release, close } = blockedClose('Fake close refused');
		const fake = fakeDriver({ close });
		const session = await open({ source: fake.source, hooks: { onCleanupError: report } });
		const closed = session.close();
		expect(session.close()).toBe(closed);
		const disposal =
			when === 'JoinDisposal'
				? session[Symbol.asyncDispose]().catch((error: DriverError) => error)
				: Promise.resolve(undefined);
		release();
		const result = await closed;
		expect.assert(result.isErr());
		expect(result.error).toMatchObject({ _tag: 'CleanupFailed', failures: [{ step: 'driver' }] });
		if (when === 'JoinDisposal') {
			expect(await disposal).toBe(result.error);
		} else {
			expect(report).not.toHaveBeenCalled();
			if (when === 'DisposeAfterClose') {
				await expect(session[Symbol.asyncDispose]()).rejects.toBe(result.error);
			}
		}
		if (when !== 'ExplicitOnly') {
			expect(report).toHaveBeenCalledOnce();
			expect(report.mock.calls[0]?.[0]).toBe(result.error);
		}
		expect(fake.closes).toHaveBeenCalledOnce();
	}
);

test('a stored close failure is projected again for a secret registered after it', async function () {
	const secret = 'late-close-secret';
	const { release, close } = blockedClose('close ' + secret);
	release();
	const session = await open({ source: fakeDriver({ close }).source });
	const first = await session.close();
	expect.assert(first.isErr());
	expect(JSON.stringify(first.error.failures)).toContain(secret);
	session.registerSecret(secret);
	const again = await session.close();
	expect.assert(again.isErr());
	expect(JSON.stringify(again.error.failures)).not.toContain(secret);
	const disposed: unknown = await session[Symbol.asyncDispose]().catch((error: unknown) => error);
	expect.assert(disposed instanceof CleanupFailedError);
	expect(JSON.stringify(disposed.failures)).not.toContain(secret);
});

test('privacy and acceptance: startup journal replays once, diagnostics consume once, projector failures are closed', async function () {
	const appTarget: AppTargetHost = {
		...staticTarget,
		publicText(text) {
			return text.includes('projection fault trigger') ? unexpected() : text;
		},
		publicUrl: unexpected
	};
	const fake = fakeDriver();
	const session = await open({ source: fake.source, appTarget });
	const events = vi.fn();
	const slots = vi.fn();
	session.subscribeJournal(events);
	session.subscribeSlot(slots);
	expect(events.mock.calls.filter(([event]) => event.type === 'sdk_startup')).toHaveLength(1);
	expect(events).toHaveBeenCalledWith(
		expect.objectContaining({ type: 'sdk_startup', details: { text: '[private]' } })
	);
	await nextImmediate();
	expect(slots).toHaveBeenLastCalledWith(
		expect.objectContaining({ document: expect.objectContaining({ url: '[private]' }) })
	);
	fake.diagnostics.send({ source: 'browser', entry: { level: 'error', text: 'projection fault trigger ' + secret } });
	const first = (await session.read({ mode: 'diagnostics', source: 'browser' })).unwrap();
	const second = (await session.read({ mode: 'diagnostics', source: 'browser' })).unwrap();
	expect(JSON.parse(first.output)).toMatchObject({ entries: [{ text: '[private]' }] });
	expect(first.output).not.toContain(secret);
	expect(first.output).not.toEqual(second.output);
	expect(session.counters()).toMatchObject({ steps: 2, observations: 0 });
});

test('observation delivery and authority transfer use one shared steering witness', async function () {
	const acquire = vi.fn(async (ctx: DriverAcquireContext, browser: AcquiredBrowser) => {
		expect(ctx.steering()).toBe('person');
		return Result.ok(browser);
	});
	const fake = fakeDriver({ onAcquire: acquire });
	const session = await open({
		source: fake.source,
		view: { _tag: 'Streamed', site: 'Web' },
		defaultScreenshot: 'None'
	});
	const context = acquire.mock.calls[0]?.[0];
	expect.assert(context);
	expect(context.policy).toBe(session.policy);
	const turn = { session: 'agent', order: 1 };
	expect((await session.host.drive({ _tag: 'Activate', turn, attribution: shared })).unwrap()._tag).toBe('Activated');
	expect(context.steering()).toBe('agent');
	expect(fake.digests()).toBe(1);
	expect(fake.images()).toBe(1);
	expect((await session.read({ mode: 'observe' }, { sessionId: turn.session })).unwrap()).toMatchObject({
		_tag: 'Done',
		screenshot: Buffer.from(jpeg).toString('base64')
	});
	expect(fake.images()).toBe(2);
	expect(session.counters().observations).toBe(2);
	expect((await session.host.drive({ _tag: 'Release', turn })).unwrap()._tag).toBe('Released');
	expect(context.steering()).toBe('person');
	expect((await session.read({ mode: 'observe' }, { sessionId: turn.session })).unwrap()).toMatchObject({
		_tag: 'Done',
		output: expect.stringContaining('turn ended')
	});
	expect(fake.images()).toBe(2);
});

test('remote adoption commits the installed grant and ready slot before either public feed notifies', async function () {
	const fake = fakeDriver();
	const session = await open({
		source: fake.source,
		view: { _tag: 'Page', forms: 'Direct' },
		defaultScreenshot: 'None'
	});
	fake.remote.set(() => session.host.current().remote);
	const installs: Promise<Result<DocumentIdentity, BrowserError>>[] = [];
	const changes: {
		readonly feed: 'Control' | 'Nested' | 'Slot' | 'Attached';
		readonly grant: DocumentGrant | 'Missing';
	}[] = [];
	session.subscribeSlot(function slot(view) {
		if (view._tag === 'Ready' && view.document.grant._tag === 'Remote') {
			const control = session.host.current().remote;
			changes.push({ feed: 'Slot', grant: view.document.grant });
			changes.push({ feed: 'Attached', grant: control._tag === 'Attached' ? control.grant : 'Missing' });
		}
	});
	session.host.subscribe(function control(view) {
		if (view.remote._tag === 'Attached' && !changes.some((change) => change.feed === 'Control')) {
			changes.push({ feed: 'Control', grant: view.remote.grant });
			const release = session.subscribeSlot(function witness(slot) {
				changes.push({ feed: 'Nested', grant: slot._tag === 'Ready' ? slot.document.grant : 'Missing' });
			});
			release();
		}
	});
	session.host.subscribeRemoteDemand(function demand(event) {
		if (event._tag === 'Drive') {
			session.host.reportRemoteEvent({ _tag: 'DriveAcked', drive: event.drive });
		} else if (event._tag === 'Adopt') {
			installs.push(
				session.host.adoptRemoteDocument(
					{ ...event.grant },
					async () => Result.ok(fake.lease({ ...event.grant })),
					new AbortController().signal
				)
			);
		}
	});
	// SAFETY: This test owns its only peer ID.
	const id = 1 as PeerId;
	session.host.reportRemoteEvent({
		_tag: 'Peer',
		peer: { id, document: 1, targetEpoch: 0 },
		sequence: 1,
		change: { _tag: 'Hello', visibility: 'Visible' }
	});
	const turn = { session: 'remote', order: 1 };
	expect((await session.host.drive({ _tag: 'Activate', turn, attribution: shared })).unwrap()._tag).toBe('Activated');
	const [install] = await Promise.all(installs);
	expect.assert(install);
	const adopted = install.unwrap();
	expect.assert(adopted.grant._tag === 'Remote');
	expect(Reflect.set(adopted.grant, 'grantId', -1)).toBe(false);
	expect(Reflect.set(adopted.grant.drive.peer, 'document', -1)).toBe(false);
	expect(changes.map((change) => change.feed)).toEqual(['Control', 'Nested', 'Slot', 'Attached']);
	for (const change of changes) {
		expect(change.grant).toBe(adopted.grant);
	}
	const published = structuredClone(session.host.current());
	expect(Reflect.set(adopted, 'url', 'tampered')).toBe(false);
	expect(Reflect.set(adopted.viewport, 'width', 432)).toBe(false);
	const fed = vi.fn();
	const stop = session.host.subscribe(fed);
	for (const view of [session.host.current(), fed.mock.calls[0]?.[0]]) {
		Reflect.set(view.remote, 'grant', { ...adopted.grant, grantId: -1 });
		Reflect.set(view.owner, 'claim', -1);
		Reflect.set(view.phase, '_tag', 'Stopped');
		Reflect.set(view.prompt, '_tag', 'Open');
	}
	stop();
	expect(session.host.current()).toEqual(published);
	expect((await session.read({ mode: 'observe' }, { sessionId: turn.session })).unwrap()._tag).toBe('Done');
	expect((await session.host.drive({ _tag: 'Release', turn })).unwrap()._tag).toBe('Released');
});

async function* fileChunks() {
	yield Buffer.from('SDK download fixture');
}

test.each(['SessionTemp', 'ConfiguredDir'] as const)('download lifetime: %s', async function (kind) {
	const dir = await testDir();
	const fake = fakeDriver();
	const session = await open(
		kind === 'ConfiguredDir' ? { source: fake.source, downloadsDir: dir } : { source: fake.source }
	);
	const releaseSource = vi.fn(async () => Result.ok());
	const cancel = vi.fn(async () => Result.ok());
	fake.downloads.send({
		guid: 'fixture-file',
		suggestedFilename: 'fixture.txt',
		source: { _tag: 'Stream', open: async () => Result.ok(fileChunks()) },
		cancel,
		releaseSource
	});
	const [download] = (await session.downloads(listAll, none)).unwrap();
	expect.assert(download?.state._tag === 'Completed');
	const { path } = download.state;
	expect(await readFile(path, 'utf8')).toBe('SDK download fixture');
	expect(releaseSource).toHaveBeenCalledOnce();
	expect(cancel).not.toHaveBeenCalled();
	expect((await session.read({ mode: 'downloads' })).unwrap().output).not.toContain(path);
	(await session.close()).unwrap();
	if (kind === 'SessionTemp') {
		await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
	} else {
		expect(await readFile(path, 'utf8')).toBe('SDK download fixture');
	}
});

test('download rows and tool replies project public text once without changing the file', async function () {
	const fake = fakeDriver();
	const session = await open({ source: fake.source, appTarget: mappedTarget });
	const raw = privateHost + ' / ' + secret;
	for (const offer of [
		{ guid: 'completed', suggestedFilename: privateHost + '.txt', open: async () => Result.ok(bytes(raw)) },
		{ guid: 'failed', suggestedFilename: 'failed.txt', open: async () => Result.err(refusedError(raw)) }
	]) {
		fake.downloads.send({
			guid: offer.guid,
			suggestedFilename: offer.suggestedFilename,
			source: { _tag: 'Stream', open: offer.open },
			cancel: ok,
			releaseSource: ok
		});
	}
	const rows = (await session.downloads(listAll, none)).unwrap();
	const [completed, failed] = rows;
	expect.assert(completed?.state._tag === 'Completed' && failed?.state._tag === 'Failed');
	expect(Reflect.set(failed.state.error, 'message', 'Tampered')).toBe(false);
	const { path, byteCount, sha256 } = completed.state;
	expect(path).toMatch(/download-001-internal-host\.invalid\.txt$/);
	expect(await readFile(path, 'utf8')).toBe(raw);
	expect(byteCount).toBe(Buffer.byteLength(raw));
	const text = '[mapped] / [private]';
	expect(rows).toMatchObject([
		{ suggestedFilename: '[mapped].txt', state: { _tag: 'Completed', content: { text } } },
		{ state: { _tag: 'Failed', error: { message: text } } }
	]);
	const list = (await session.read({ mode: 'downloads' })).unwrap().output;
	expect(JSON.parse(list)).toMatchObject({
		entries: [
			{ suggestedFilename: '[mapped].txt', byteCount, sha256, text },
			{ state: 'failed', error: text }
		]
	});
	const detail = (await session.read({ mode: 'downloads', downloadId: completed.downloadId })).unwrap().output;
	expect(JSON.parse(detail)).toMatchObject({ entries: [{ content: text, contentTruncated: false }] });
	for (const output of [list, detail]) {
		expect(output).not.toContain(path);
		expect(output).not.toContain(raw);
		expect(output).not.toContain('[projected twice]');
	}
});

test('download delivery masks late secrets, publishes public journal text and reaches the guest projected once', async function () {
	const fake = fakeDriver();
	const session = await open({ source: fake.source, scripting: 'Enabled', appTarget: mappedTarget });
	const late = 'late-registered-download-marker';
	const events: string[] = [];
	session.subscribeJournal(function observe(event) {
		if (event.type === 'downloads_read') {
			session.registerSecret(late);
		} else if (event.type === 'download_failed' || event.type === 'download_cancelled') {
			events.push(JSON.stringify(event.details));
		}
	});
	const filler = privateHost.repeat(100);
	const truncated = filler + 'x'.repeat(65_536 - filler.length - 10) + late;
	for (const offer of [
		{ guid: 'small', suggestedFilename: privateHost + '.txt', open: async () => Result.ok(bytes(late)) },
		{ guid: 'large', suggestedFilename: 'large.txt', open: async () => Result.ok(bytes(truncated)) },
		{ guid: 'failed', suggestedFilename: late + '.txt', open: async () => Result.err(refusedError(privateHost)) }
	]) {
		fake.downloads.send({
			guid: offer.guid,
			suggestedFilename: offer.suggestedFilename,
			source: { _tag: 'Stream', open: offer.open },
			cancel: ok,
			releaseSource: ok
		});
	}
	const list = (await session.read({ mode: 'downloads' })).unwrap().output;
	expect(JSON.parse(list)).toMatchObject({
		entries: [
			{ suggestedFilename: '[mapped].txt', text: '[private]' },
			{ suggestedFilename: 'large.txt' },
			{ suggestedFilename: '[private].txt', error: '[mapped]' }
		]
	});
	const detail = (await session.read({ mode: 'downloads', downloadId: 'download-002' })).unwrap().output;
	expect(JSON.parse(detail).entries[0].content).toMatch(/x\[private\]$/);
	for (const output of [list, detail]) {
		expect(output).not.toContain('late-regis');
		expect(output).not.toContain(privateHost);
		expect(output).not.toContain('[projected twice]');
	}
	expect(events).toEqual([JSON.stringify({ downloadId: 'download-003', error: '[mapped]' })]);
	expect(await session.read({ mode: 'downloads', downloadId: 'missing' })).toMatchObject({
		error: { _tag: 'CommandFailed', cause: { message: 'Unknown downloadId: missing' } }
	});
	const guest = (
		await session.script({
			code: 'const [a, , c] = (await browser.downloads()).entries; return [a.suggestedFilename, a.text, c.error].map((text) => (text.startsWith("[projected twice]") ? "twice" : text.startsWith("[mapped]") || text.startsWith("[private]") ? "once" : "raw"));',
			screenshot: 'none'
		})
	).unwrap().output;
	expect(guest).not.toContain('twice');
	expect(guest).not.toContain('raw');
	expect(guest.match(/once/g)).toHaveLength(3);
});

test('production script runner uses enabled bridge without charging the wrapper as an action', async function () {
	const fake = fakeDriver({ clipboard: async () => Result.ok(clipboardMarker) });
	const session = await open({ source: fake.source, scripting: 'Enabled' });
	expect(session.policy.scriptRuntime._tag).not.toBe('Unavailable');
	session.registerSecret(clipboardMarker);
	const scriptOnly = await session.script({ code: 'return 7;', screenshot: 'none' });
	expect(scriptOnly.unwrap().output).toContain('7');
	expect(session.counters()).toMatchObject({ steps: 0, actions: 0 });
	const result = await session.script({
		code: 'const data = await browser.clipboard(); await browser.log(data); return data;',
		screenshot: 'none'
	});
	expect(result.unwrap().output).toContain('[private]');
	expect(result.unwrap().output).not.toContain(clipboardMarker);
	expect(session.counters()).toMatchObject({ steps: 1, actions: 0, snapshots: 0 });
});

test('a failed host feed cannot strand an acquired driver', async function () {
	const fake = fakeDriver();
	const appTarget: AppTargetHost = {
		...staticTarget,
		subscribe: unexpected
	};
	expect(await createSession({ source: fake.source, appTarget })).toMatchObject({
		error: { _tag: 'Refused', message: expect.stringContaining('initialize session feeds') }
	});
	expect(fake.binding.listenerCount()).toBe(0);
	expect(fake.closes).toHaveBeenCalledOnce();
});

test.each(['accept', 'dismiss'] as const)(
	'prompt dispatch cutover: %s joins before backing close',
	async function (decision) {
		const fake = fakeDriver();
		const session = await open({ source: fake.source });
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<Result<PromptDispatchOutcome, DriverError>>();
		const dispatch = vi.fn(function dispatch() {
			entered.resolve();
			return gate.promise;
		});
		await nextImmediate();
		fake.prompts.send({
			prompt: { address: fake.selected.url, kind: 'confirm', message: 'Continue?', defaultValue: '' },
			dispatch,
			retirement: none
		});
		const responding = session.act({ steps: [{ action: 'dialog', decision }], screenshot: 'none' });
		await entered.promise;
		const closes = vi.fn();
		const closing = session.close().then(closes);
		await nextImmediate();
		expect(closes).not.toHaveBeenCalled();
		expect(fake.closes).not.toHaveBeenCalled();
		gate.resolve(Result.ok({ _tag: 'Consumed' }));
		await responding;
		await closing;
		expect(dispatch).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ _tag: decision === 'accept' ? 'Accept' : 'Dismiss' })
		);
		expect(fake.prompts.size()).toBe(0);
		expect(fake.closes).toHaveBeenCalledOnce();
	}
);

test('cancelling an admitted script clipboard read delivers one real abort signal and one cleanup', async function () {
	const entered = Promise.withResolvers<void>();
	const cancelled = vi.fn();
	const fake = fakeDriver({
		clipboard(cancel) {
			expect.assert(cancel._tag === 'Signal');
			return new Promise(function pending(resolve) {
				cancel.signal.addEventListener(
					'abort',
					function abort() {
						cancelled();
						resolve(Result.err(abortedError('Read', 'Fixture clipboard aborted')));
					},
					{ once: true }
				);
				entered.resolve();
			});
		}
	});
	const session = await open({ source: fake.source, scripting: 'Enabled' });
	const caller = new AbortController();
	const read = session.script(
		{ code: 'await browser.clipboard(); return "not delivered";', screenshot: 'none' },
		{ signal: caller.signal }
	);
	await entered.promise;
	caller.abort('Fixture script aborted');
	expect(await read).toMatchObject({ error: { _tag: 'CommandFailed', cause: { _tag: 'Aborted' } } });
	expect(cancelled).toHaveBeenCalledOnce();
	await session.close();
	expect(fake.closes).toHaveBeenCalledOnce();
});

test('abort before final observation preserves the batch prefix while close joins the tracked save', async function () {
	const saving = Promise.withResolvers<void>();
	const saved = Promise.withResolvers<void>();
	const finalDigest = Promise.withResolvers<void>();
	const saveObservation = vi.fn(async function save() {
		saving.resolve();
		await saved.promise;
		return Result.ok();
	});
	const digestGate = createStateCell<'Open' | 'Block'>('Open');
	const fake = fakeDriver({
		async beforeDigest(cancel) {
			if (digestGate.get() === 'Open') {
				return Result.ok();
			}
			const waiting = digestGate.waitUntil((state) => state === 'Open', cancel);
			finalDigest.resolve();
			return (await waiting).map(noop);
		}
	});
	const session = await open({
		source: fake.source,
		completion: {
			_tag: 'Enabled',
			contract: {
				...contract,
				settlement: { operationMs: 1_000, retirementMs: 100 },
				evidenceIo: { _tag: 'Tracked', saveObservation, clearEvidence: async () => Result.ok() }
			}
		}
	});
	(await session.read({ mode: 'observe' })).unwrap();
	await saving.promise;
	digestGate.set('Block');
	const caller = new AbortController();
	const batch = session.act(
		{
			steps: [
				{ action: 'wait', milliseconds: 1 },
				{ action: 'wait', milliseconds: -1 }
			],
			screenshot: 'none'
		},
		{ signal: caller.signal }
	);
	await finalDigest.promise;
	caller.abort('Fixture abort before final observation');
	expect(await batch).toMatchObject({
		error: {
			_tag: 'CommandFailed',
			cause: { _tag: 'Aborted' },
			progress: { completedSteps: 1, partialOutput: expect.stringContaining('wait') }
		}
	});
	expect(fake.images()).toBe(1);
	const finished = vi.fn();
	const closing = session.close().then(finished);
	await nextImmediate();
	expect(finished).not.toHaveBeenCalled();
	expect(fake.closes).not.toHaveBeenCalled();
	saved.resolve();
	await closing;
	expect(saveObservation).toHaveBeenCalledOnce();
	expect(fake.closes).toHaveBeenCalledOnce();
});

test('screencast shares one physical attempt on the exact selected lease and stops before backing cleanup', async function () {
	const done = Promise.withResolvers<Result<void, DriverError>>();
	const stop = vi.fn(async function stop() {
		done.resolve(Result.ok());
		return done.promise;
	});
	const fake = fakeDriver({
		screencast: {
			_tag: 'Available',
			operations: {
				async startCast({ attemptId, source }) {
					return Result.ok({ id: attemptId, source, stop, done: done.promise, requestFlush: unexpected });
				}
			}
		}
	});
	const session = await open({ source: fake.source });
	await nextImmediate();
	const viewer = session.host.acquireViewerCast({ _tag: 'Capped', width: 320, height: 240 });
	expect((await viewer.ready()).unwrap()).toBe('Live');
	const recorder = session.host.acquireRecordingCast();
	expect((await recorder.ready()).unwrap()).toBe('Live');
	expect(stop).not.toHaveBeenCalled();
	await viewer.release();
	(await session.close()).unwrap();
	expect(stop).toHaveBeenCalledOnce();
	expect(fake.closes).toHaveBeenCalledOnce();
	expect((await recorder.ready()).unwrap()).toBe('Idle');
});

test('pre-aborted read, dispatch and downloads project their admission failure', async function () {
	const list = vi.fn(async () => Result.ok([tab]));
	const fake = fakeDriver({ tabs: { _tag: 'Available', operations: { list } } });
	const session = await open({ source: fake.source, appTarget: mappedTarget });
	const signal = AbortSignal.abort(secret + ' ' + privateHost);
	const errors = await Promise.all([
		session.downloads(listAll, { _tag: 'Signal', signal }),
		session.read({ mode: 'tabs' }, { signal }),
		session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'tabs' }, { signal })
	]);
	for (const result of errors) {
		expect(result).toMatchObject({ error: { _tag: 'Aborted', reason: '[private] [mapped]' } });
	}
	expect(list).not.toHaveBeenCalled();
});

test.each(['Transfer', 'Admitted', 'Queued', 'Closing'] as const)(
	'a caller cancellation is projected exactly once through %s settlement',
	async function (point) {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const list = vi.fn(async function listTabs() {
			entered.resolve();
			await release.promise;
			return Result.ok([tab]);
		});
		const fake = fakeDriver({ tabs: { _tag: 'Available', operations: { list } } });
		const session = await open({
			source: fake.source,
			appTarget: mappedTarget,
			accounting: { _tag: 'Scoped', maxSteps: 20 }
		});
		await nextImmediate();
		const caller = new AbortController();
		const raw = privateHost + ' / ' + secret;
		const first = session.read({ mode: 'tabs' }, { sessionId: 'a', signal: caller.signal });
		await entered.promise;
		let reads;
		if (point === 'Transfer') {
			release.resolve();
			expect((await first).isOk()).toBe(true);
			const stop = session.host.subscribe(function abortWhileMoving(view) {
				if (view.owner._tag === 'Moving') {
					caller.abort(raw);
				}
			});
			onTestFinished(stop);
			reads = [session.read({ mode: 'tabs' }, { sessionId: 'b', signal: caller.signal })];
		} else {
			const second = session.read({ mode: 'tabs' }, { sessionId: 'a', signal: caller.signal });
			await nextImmediate();
			if (point === 'Closing') {
				void session.close(raw);
			} else {
				caller.abort(raw);
			}
			release.resolve();
			reads = [point === 'Admitted' ? first : second];
		}
		for (const result of await Promise.all(reads)) {
			const error = result.isErr() ? commandCause(result.error) : result;
			expect(JSON.stringify(error)).toContain('[mapped] / [private]');
			expect(JSON.stringify(result)).not.toContain(privateHost);
			expect(JSON.stringify(result)).not.toContain(secret);
			expect(JSON.stringify(result)).not.toContain('[projected twice]');
		}
		await first;
		expect(list).toHaveBeenCalledOnce();
		expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
	}
);

test('typed calls normalize an absent screenshot without relaxing raw JSON', async function () {
	const fake = fakeDriver();
	const session = await open({ source: fake.source, scripting: 'Enabled' });
	const act = { steps: [{ action: 'wait', milliseconds: 5 }] } as const;
	const script = { code: 'return 7;' };
	expect((await session.act(act)).isOk()).toBe(true);
	expect((await session.act({ ...act, screenshot: undefined })).isOk()).toBe(true);
	expect((await session.script(script)).isOk()).toBe(true);
	expect((await session.script({ ...script, screenshot: undefined })).isOk()).toBe(true);
	expect((await session.dispatch(BROWSER_TOOL_IDS.act, { ...act, screenshot: undefined })).isErr()).toBe(true);
	expect((await session.dispatch(BROWSER_TOOL_IDS.script, { ...script, screenshot: undefined })).isErr()).toBe(true);
});

test('cursor events are detached, immutable, and delivered in publication order', async function () {
	const fake = fakeDriver();
	const session = await open({ source: fake.source });
	await nextImmediate();
	const point = { x: 120, y: 10 };
	const event: CursorEvent = {
		generation: fake.selected.generation,
		icon: 'arrow',
		point,
		click: 'Move',
		glideMs: 0
	};
	const seen: string[] = [];
	const attempts: boolean[] = [];
	const first: CursorEvent[] = [];
	const second: CursorEvent[] = [];
	session.subscribeCursor((value) => {
		first.push(value);
		seen.push('a:' + value.icon);
		if (value.icon === 'arrow') {
			attempts.push(Reflect.set(value.point, 'x', 240), Reflect.set(value, 'icon', 'changed'));
			fake.cursor.send({ ...event, icon: 'pointer' });
		}
	});
	session.subscribeCursor((value) => {
		second.push(value);
		seen.push('b:' + value.icon);
	});
	fake.cursor.send(event);
	expect(attempts).toEqual([false, false]);
	expect(seen).toEqual(['a:arrow', 'b:arrow', 'a:pointer', 'b:pointer']);
	expect(first[0]).toBe(second[0]);
	expect(first[0]?.point).not.toBe(point);
	expect(point.x).toBe(120);
	expect(Object.isFrozen(point)).toBe(false);
});

test('watch publishes a frozen hold notice and frozen closure receipts', async function () {
	const fake = fakeDriver({
		siteState: async () =>
			Result.ok({
				origin: { _tag: 'Origin', url: 'https://example.test' },
				cookies: [
					{
						name: 'sid',
						value: 'v',
						domain: 'example.test',
						path: '/',
						expires: -1,
						httpOnly: true,
						secure: true,
						sameSite: 'Lax'
					}
				],
				localStorage: [['k', 'v']]
			})
	});
	const session = await open({ source: fake.source, view: { _tag: 'Streamed', site: 'Web' }, askUser: 'Enabled' });
	const turn = { session: 'agent', order: 1 };
	(await session.host.drive({ _tag: 'Activate', turn, attribution: shared })).unwrap();
	(await session.host.take('user wants control', session.host.current().owner.claim)).unwrap();

	const held = (await session.host.watch(turn, 0, 0)).unwrap();
	expect.assert(held._tag === 'held');
	expect(Object.keys(held.input)).toEqual(['id', 'by', 'reason']);
	expect(Reflect.set(held.input, 'id', 'tampered')).toBe(false);
	expect((await session.host.closeHold(held.input.id, { _tag: 'Answer', text: 'back' })).unwrap()).toBe('Closed');

	const returned = (await session.host.watch(turn, held.version, 0)).unwrap();
	expect.assert(returned._tag === 'watching');
	const [receipt] = returned.closures;
	expect.assert(receipt?.site._tag === 'Saved');
	const { state } = receipt.site;
	const [cookie] = state.cookies;
	const [entry] = state.localStorage;
	expect.assert(cookie && entry);
	const { closures } = returned;
	const { site } = receipt;
	for (const value of [
		closures,
		receipt,
		site,
		state,
		state.origin,
		state.cookies,
		cookie,
		state.localStorage,
		entry
	]) {
		expect(Object.isFrozen(value)).toBe(true);
	}
	expect((await session.host.watch(turn, returned.version - 1, receipt.seq)).unwrap().closures).toEqual([]);
	expect(Object.isFrozen((await session.host.watch(turn, returned.version - 1, 0)).unwrap().closures)).toBe(true);

	(await session.host.take('again', session.host.current().owner.claim)).unwrap();
	const second = (await session.host.watch(turn, returned.version, 0)).unwrap();
	expect.assert(second._tag === 'held');
	(await session.host.closeHold(second.input.id, { _tag: 'Timeout' })).unwrap();
	const [unsaved] = (await session.host.watch(turn, second.version, 0)).unwrap().closures;
	expect.assert(unsaved?.site._tag === 'NotSaved');
	expect(Reflect.set(unsaved.site, '_tag', 'Poisoned')).toBe(false);
});

test('resolveSessionPlan returns the plan createSession uses, without acquiring a browser', async function () {
	const acquire = vi.fn(async (_ctx: DriverAcquireContext, browser: AcquiredBrowser) => Result.ok(browser));
	const options = { source: fakeDriver({ onAcquire: acquire }).source } as const;
	const planned = (await resolveSessionPlan(options)).unwrap();
	expect(acquire).not.toHaveBeenCalled();
	const session = await open({ ...options, scripting: 'Enabled' });
	expect(planned.tools).toEqual(session.plan.tools);
	expect(planned.instructions).toBe(session.plan.instructions);
	expect(planned.signature).toBe(session.plan.signature);
});

test.each([
	['Driver', 'Already', '[mapped]'],
	['Driver', 'DuringPolicy', '[mapped]'],
	['ConfigFile', 'Already', '[mapped]'],
	['ConfigFile', 'DuringPolicy', '[mapped]']
] as const)('resolveSessionPlan and createSession report the same abort (%s, %s)', async function (tag, when, reason) {
	const source =
		tag === 'Driver' ? fakeDriver().source : ({ _tag: 'ConfigFile', path: join('tmp', 'absent.json') } as const);
	const active = new AbortController();
	if (when === 'Already') {
		active.abort(privateHost);
	}
	const options = { source, appTarget: mappedTarget, signal: active.signal };
	const planned = resolveSessionPlan(options);
	const created = createSession(options);
	active.abort(privateHost);
	const expected = { error: { _tag: 'Aborted', phase: 'Acquire', reason } };
	expect(await created).toMatchObject(expected);
	expect(await planned).toMatchObject(expected);
});

test('cursor delivery stops when the current grant is revoked by an observer', async function () {
	let permit = true;
	const fake = fakeDriver({ verifyNative: () => permit });
	const session = await open({ source: fake.source });
	await nextImmediate();
	const first = vi.fn(function revoke() {
		permit = false;
	});
	const next = vi.fn();
	session.subscribeCursor(first);
	session.subscribeCursor(next);
	const event: CursorEvent = {
		generation: fake.selected.generation,
		point: { x: 1, y: 2 },
		icon: 'arrow',
		click: 'Move',
		glideMs: 0
	};
	fake.cursor.send(event);
	fake.cursor.send(event);
	expect(first).toHaveBeenCalledOnce();
	expect(next).not.toHaveBeenCalled();
});

test('slot observers cannot mutate the slot, viewport or native grant', async function () {
	const fake = fakeDriver();
	const session = await open({ source: fake.source });
	await nextImmediate();
	const ready = Promise.withResolvers<Extract<PageSlotView, { _tag: 'Ready' }>>();
	session.subscribeSlot((slot) => {
		if (slot._tag === 'Ready') {
			ready.resolve(slot);
		}
	});
	const slot = await ready.promise;
	const { viewport, grant } = slot.document;
	expect(Reflect.set(viewport, 'width', 600)).toBe(false);
	expect(Reflect.set(grant, 'grantId', -1)).toBe(false);
	expect(Object.isFrozen(slot.document)).toBe(true);
	expect(Object.isFrozen(slot)).toBe(true);
	const recovering = vi.fn();
	session.subscribeSlot(recovering);
	fake.selection.set({
		_tag: 'Recovering',
		generation: slot.document.generation,
		error: new PageCrashedError({ message: 'Crashed.' })
	});
	const view = recovering.mock.lastCall?.[0];
	expect(view).toMatchObject({ _tag: 'Recovering' });
	expect(Reflect.set(view, '_tag', 'Closed')).toBe(false);
	const nested = { step: 'select', kind: 'Error', error: refusedError('Selection failed.') } as const;
	const failure = new CleanupFailedError({ message: 'Selection failed.', failures: [nested] });
	fake.selection.set({ _tag: 'Failed', error: failure });
	const failed = recovering.mock.lastCall?.[0];
	expect.assert(failed?._tag === 'Failed' && failed.error._tag === 'CleanupFailed');
	expect(Reflect.set(failed.error, 'message', 'Tampered')).toBe(false);
	expect(Reflect.set(failed.error.failures, 0, nested)).toBe(false);
	expect(Reflect.set(failed.error.failures[0]?.error ?? {}, 'message', 'Tampered')).toBe(false);
	expect(failed.error.failures === failure.failures).toBe(false);
	expect(Object.isFrozen(nested)).toBe(false);
});

test.each([
	['Design', 'Binding'],
	['Review', 'Gone'],
	['None', 'Gone']
] as const)(
	'dev %s: a visible peer after the page is gone leaves the remote %s',
	async function (dev, expected) {
		const fake = fakeDriver();
		const session = await open({ source: fake.source, view: { _tag: 'Page', forms: 'Direct' }, dev });
		// SAFETY: This test owns both peer IDs.
		const id = 1 as PeerId;
		function peer(sequence: number, change: 'Hello' | 'Closed', peerId = id): void {
			session.host.reportRemoteEvent({
				_tag: 'Peer',
				peer: { id: peerId, document: 1, targetEpoch: 0 },
				sequence,
				change: change === 'Hello' ? { _tag: 'Hello', visibility: 'Visible' } : { _tag: 'Closed' }
			});
		}
		peer(1, 'Hello');
		peer(2, 'Closed');
		await vi.waitFor(() => expect(session.host.current().remote._tag).toBe('Gone'), { timeout: 10_000 });
		// SAFETY: This test owns both peer IDs.
		peer(3, 'Hello', 2 as PeerId);
		expect(session.host.current().remote._tag).toBe(expected);
	},
	20_000
);

test('a caller privacy vault is the one redaction owner of the session', async function () {
	const vault = createPrivacyVault();
	vault.registerPrivate('Fixture');
	const masked = await open({ source: fakeDriver().source, privacy: vault });
	const plain = await open({ source: fakeDriver().source });
	const read = { mode: 'observe' } as const;
	const call = { sessionId: 'agent' };
	const [hidden, shown] = [(await masked.read(read, call)).unwrap(), (await plain.read(read, call)).unwrap()];
	expect(shown.output).toContain('Fixture');
	expect(hidden.output).not.toContain('Fixture');
	masked.registerSecret('session-registered-secret');
	expect(vault.redact('token session-registered-secret')).not.toContain('session-registered-secret');
});

const planted = `${privateHost} / ${secret}`;
const agentTurn = { session: 'agent', order: 1 };

function plantedError() {
	const error = new Error(planted, { cause: new Error(`under ${planted}`) });
	error.stack = `${error.stack}\n    at ${planted} (driver.ts:1:1)`;
	return Object.assign(error, { token: planted });
}

type Exit = (session: BrowserSession, signal: AbortSignal | undefined) => Promise<Result<unknown, BrowserError>>;
type ResultMembers<T> = {
	[K in keyof T]: T[K] extends (...args: never[]) => Result<unknown, unknown> | Promise<Result<unknown, unknown>>
		? K
		: never;
}[keyof T];
type ExitName =
	| Exclude<ResultMembers<BrowserSession>, 'close'>
	| ResultMembers<HostControl>
	| 'recordingReady'
	| 'viewerFlush';

function cancelOf(signal: AbortSignal | undefined): WaitCancel {
	return signal === undefined ? NO_CANCEL : { _tag: 'Signal', signal };
}

function claim(session: BrowserSession) {
	return session.host.current().owner.claim;
}

function generationOf() {
	return fixtureDocument().generation;
}

const exits = {
	ownership: async (session) => session.ownership(),
	dispatch: (session, signal) => session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'tabs' }, { signal }),
	act: (session, signal) => session.act({ steps: [{ action: 'wait', ms: 1 }] }, { signal }),
	read: (session, signal) => session.read({ mode: 'tabs' }, { signal }),
	script: (session, signal) => session.script({ code: 'return 1;' }, { signal }),
	relaunchMode: (session, signal) => session.relaunchMode('Headed', { signal }),
	downloads: (session, signal) => session.downloads(listAll, cancelOf(signal)),
	drive: (session, signal) => session.host.drive({ _tag: 'Activate', turn: agentTurn, attribution: shared }, signal),
	take: (session) => session.host.take('Help.', claim(session)),
	closeHold: (session) => session.host.closeHold('hold', { _tag: 'Timeout' }),
	watch: (session, signal) => session.host.watch(agentTurn, 0, 0, signal),
	fenceIdle: (session) => session.host.fenceIdle(agentTurn, 0),
	observeHandBack: (session, signal) => session.host.observeHandBack(agentTurn, 0, signal),
	answerPrompt: (session) =>
		// SAFETY: No prompt is open, so any ID is stale.
		session.host.answerPrompt({ id: 1 as PromptId, generation: generationOf() }, { _tag: 'Dismiss' }),
	visit: (session, signal) => session.host.visit({ _tag: 'Explicit', url: 'https://example.test/' }, signal),
	reload: (session, signal) => session.host.reload(signal),
	retarget: (session, signal) => session.host.retarget('https://example.test/', none, signal),
	view: (session, signal) => session.host.view({ path: { _tag: 'Current' }, scrollTo: none, patient: false }, signal),
	look: (session, signal) => session.host.look(signal),
	snapshot: (session, signal) => session.host.snapshot(signal),
	captureSiteState: (session, signal) => session.host.captureSiteState(cancelOf(signal)),
	problem: (session, signal) => session.host.problem(cancelOf(signal)),
	restore: (session, signal) => session.host.restore({ origin: none, cookies: [], localStorage: [] }, signal),
	personInput: (session, signal) =>
		session.host.personInput(generationOf(), claim(session), { _tag: 'InsertText', text: 'a' }, signal),
	personNavigate: (session, signal) =>
		session.host.personNavigate(generationOf(), claim(session), { _tag: 'Reload' }, signal),
	hoverIcon: (session, signal) => session.host.hoverIcon(generationOf(), 0, 0, signal),
	applyViewerFiles: (session, signal) =>
		session.host.applyViewerFiles(generationOf(), claim(session), { _tag: 'Paste' }, [], signal),
	chooseFiles: (session, signal) => session.host.chooseFiles(generationOf(), claim(session), 1, [], signal),
	readClipboardTemporary: (session, signal) =>
		session.host.readClipboardTemporary(generationOf(), claim(session), signal),
	adoptRemoteDocument: (session, signal) =>
		session.host.adoptRemoteDocument(remoteGrant(remoteDrive), unexpected, signal ?? new AbortController().signal),
	recordingReady: (session, signal) => session.host.acquireRecordingCast().ready(signal),
	viewerFlush: (session, signal) =>
		session.host.acquireViewerCast({ _tag: 'Capped', width: 1, height: 1 }).flush(cancelOf(signal))
} satisfies Record<ExitName, Exit>;

// EDGE_CASE: These two only fail once the session is inside a turn.
const inTurn: Record<string, () => Promise<Result<unknown, BrowserError>>> = {
	async fenceIdle() {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		async function list() {
			entered.resolve();
			await release.promise;
			return Result.ok([tab]);
		}
		const session = await drivenSession(fakeDriver({ tabs: { _tag: 'Available', operations: { list } } }));
		const running = session.read({ mode: 'tabs' }, { sessionId: agentTurn.session });
		await entered.promise;
		const fenced = session.host.fenceIdle(agentTurn, 0);
		await nextImmediate();
		const closed = session.close(planted);
		release.resolve();
		await Promise.all([running, closed]);
		return fenced;
	},
	async observeHandBack() {
		const session = await drivenSession(fakeDriver());
		(await session.host.take('Help.', claim(session))).unwrap();
		const { owner } = session.host.current();
		expect.assert(owner._tag === 'Held');
		(await session.host.closeHold(owner.hold.id, { _tag: 'Timeout' })).unwrap();
		const [closure] = (await session.host.watch(agentTurn, 0, 0)).unwrap().closures;
		expect.assert(closure);
		return session.host.observeHandBack(agentTurn, closure.seq, AbortSignal.abort(plantedError()));
	}
};

async function drivenSession(fake: ReturnType<typeof fakeDriver>) {
	const session = await open({ source: fake.source, appTarget: mappedTarget, askUser: 'Enabled' });
	(await session.host.drive({ _tag: 'Activate', turn: agentTurn, attribution: shared })).unwrap();
	return session;
}

test.each(Object.entries(exits))('%s errors leave projected once, causes included', async function (name, run) {
	const list = async () => Result.ok([tab]);
	const source = () => fakeDriver({ tabs: { _tag: 'Available', operations: { list } } }).source;
	const scripting = 'Enabled';
	const cancelled = await open({ source: source(), appTarget: mappedTarget, scripting });
	const stopped = await open({ source: source(), appTarget: mappedTarget, scripting });
	await nextImmediate();
	const results: Result<unknown, BrowserError>[] = [await run(cancelled, AbortSignal.abort(plantedError()))];
	await stopped.close(planted);
	results.push(await run(stopped, undefined));
	const turnExit = inTurn[name];
	if (turnExit !== undefined) {
		results.push(await turnExit());
	}
	const quoted = results.flatMap(function projectedText(result) {
		if (result.isOk()) {
			return [];
		}
		const { error } = result;
		const text = JSON.stringify(error) + String(error.stack) + String(error.cause);
		expect(text).not.toContain(privateHost);
		expect(text).not.toContain(secret);
		expect(text).not.toContain('[projected twice]');
		return text.includes('[mapped] / [private]') ? [error._tag] : [];
	});
	expect(quoted).not.toEqual([]);
});

test('the stop reason and failed slot leave projected once', async function () {
	const fake = fakeDriver();
	const session = await open({ source: fake.source, appTarget: mappedTarget });
	await nextImmediate();
	const seen: string[] = [];
	session.host.subscribe(function snapshot({ phase }) {
		if (phase._tag !== 'Active') {
			seen.push(phase.reason);
		}
	});
	session.subscribeSlot(function slot(view) {
		if (view._tag === 'Failed') {
			seen.push(view.error.message);
		}
	});
	session.onTerminated((reason) => seen.push(reason));
	fake.binding.set({ _tag: 'Terminated', reason: planted });
	await session.close();
	session.onTerminated((reason) => seen.push(reason));
	const { phase } = session.host.current();
	expect.assert(phase._tag !== 'Active');
	seen.push(phase.reason);
	expect(seen.length).toBeGreaterThan(4);
	expect(new Set(seen)).toEqual(new Set(['[mapped] / [private]']));
});

function failingEvidence(): SessionOptions['completion'] {
	return {
		_tag: 'Enabled',
		contract: {
			...qaDescriptor,
			summaryMaxLength: 300,
			evidenceIo: {
				_tag: 'Tracked',
				saveObservation: ok,
				async clearEvidence() {
					throw plantedError();
				}
			},
			prepareEvidence: unexpected,
			publishEvidence: unexpected,
			settlement: { operationMs: 1_000, retirementMs: 1_000 }
		}
	};
}

test.each([
	'visit',
	'retarget',
	'view',
	'restore',
	'personInput',
	'personNavigate',
	'applyViewerFiles',
	'chooseFiles',
	'readClipboardTemporary'
] as const)('%s answers a failed reset projected', async function (name) {
	const completion = failingEvidence();
	const session = await open({ source: fakeDriver().source, appTarget: mappedTarget, completion });
	await nextImmediate();
	const reset = await session.host.drive({ _tag: 'Activate', turn: agentTurn, attribution: shared });
	expect.assert(reset.isErr());
	const result = await exits[name](session, undefined);
	expect.assert(result.isErr());
	const text = JSON.stringify(result.error) + String(result.error.stack) + String(result.error.cause);
	expect(text).not.toContain(privateHost);
	expect(text).not.toContain(secret);
	expect(text).not.toContain('[projected twice]');
	expect(text).toContain('[mapped] / [private]');
});

test.each(['itself', 'each other'])('causes that are %s end the chain instead of overflowing', async function (cycle) {
	const first = new Error(planted);
	const second = new Error(planted, { cause: first });
	first.cause = cycle === 'itself' ? first : second;
	const fake = fakeDriver({
		async onAcquire() {
			throw first;
		}
	});
	const created = await createSession({ source: fake.source, appTarget: mappedTarget });
	expect.assert(created.isErr());
	const { cause } = created.error;
	expect.assert(cause instanceof Error);
	expect(Object.isFrozen(cause)).toBe(true);
	expect(String(created.error.stack) + String(cause.stack)).not.toContain(privateHost);
	expect(JSON.stringify(created.error)).not.toContain(secret);
});

test("a caller's abort error stays the cause, projected and frozen", async function () {
	const session = await open({ source: fakeDriver().source, appTarget: mappedTarget });
	const result = await session.read({ mode: 'tabs' }, { signal: AbortSignal.abort(plantedError()) });
	expect.assert(result.isErr());
	const { cause } = result.error;
	expect.assert(cause instanceof Error);
	expect(cause.message).toBe('[mapped] / [private]');
	expect(Object.isFrozen(cause)).toBe(true);
});
