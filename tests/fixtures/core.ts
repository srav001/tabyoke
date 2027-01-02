import { promiseHooks } from 'node:v8';

import { Result } from 'better-result';

import { createCleanupStack } from '../../src/core/cleanup.ts';
import type { CleanupReporter } from '../../src/core/cleanup.ts';
import { createCommandExecutor } from '../../src/core/commands.ts';
import type { ScriptCommandRunner } from '../../src/core/commands.ts';
import { isLoopbackHost } from '../../src/core/config.ts';
import type { DisplayMode, ResolvedSessionPolicy, ResolvedSource } from '../../src/core/config.ts';
import { createSessionAuthorityOwner, createSessionController } from '../../src/core/control.ts';
import type { AppTargetHost, CommandExecutor, CommandReply } from '../../src/core/control.ts';
import type {
	BrowserDriver,
	DocumentDriver,
	DriverBindingState,
	EvaluatorOp,
	ReplacementSupport,
	WriteTarget
} from '../../src/core/driver.ts';
import { PageChangedError } from '../../src/core/errors.ts';
import type { TextProjector } from '../../src/core/format.ts';
import type { PageFunctionResult } from '../../src/core/page-functions.ts';
import type { AdaptiveObservation, PageController, PhysicalPrompt } from '../../src/core/page.ts';
import { createJournalPublisher, createPrivacyVault, createTextProjector } from '../../src/core/privacy.ts';
import type { JournalPublisher, PrivacyVault } from '../../src/core/privacy.ts';
import { initialObservationHistory } from '../../src/core/ref-machine.ts';
import type { DocumentId, DocumentIdentity, PageSlotView, PeerId, PromptId } from '../../src/core/session-machine.ts';
import { verifyGrant } from '../../src/core/session-machine.ts';
import { NAVIGATION_SETTLE_POLICY } from '../../src/core/settle.ts';
import { asSignal, checkCancel, createStateCell } from '../../src/core/signal.ts';
import { resolveToolPlan } from '../../src/core/tool-schema.ts';

export function unexpected(): never {
	throw new Error('Unexpected operation in test fixture.');
}

export const documentDriver: DocumentDriver = {
	availability: 'Available',
	sourceRevision: 0,
	capabilities: {
		operations: { steps: new Set(), reads: new Set(), bridge: new Set() },
		uploadTransport: { _tag: 'Unsupported' },
		permissionWrites: 'Denied',
		storageWrites: 'Denied'
	},
	agentOverlay: { _tag: 'Unsupported' },
	accessibility: { _tag: 'Unsupported' },
	screencast: { _tag: 'Unsupported' },
	choosers: { _tag: 'Unsupported' },
	publication: unexpected,
	subscribePublication: unexpected,
	activityNow: unexpected,
	subscribeActivity: unexpected,
	navigationStop: { _tag: 'Available', operations: { stop: async () => Result.ok() } },
	subscribePrompts: unexpected,
	evaluate: unexpected,
	startQuiet: unexpected,
	image: unexpected,
	readClipboard: unexpected,
	readSiteState: unexpected,
	hoverIcon: unexpected,
	checkedClickRef: unexpected,
	prepareUploadTarget: unexpected,
	prepareMutation: unexpected,
	prepareForm: unexpected
};

export const browserDriver: BrowserDriver = {
	capabilities: documentDriver.capabilities,
	bindingAuthority: { status: unexpected, verify: unexpected },
	tabs: { _tag: 'Unsupported' },
	tabReplacement: { _tag: 'Unsupported' },
	downloads: { _tag: 'Unsupported' },
	subscribeSelection: unexpected,
	subscribeDiagnostics: unexpected,
	subscribeCursor: unexpected,
	close: unexpected
};

function identity(text: string): string {
	return text;
}

export function createFixtureProjector(privacy: PrivacyVault) {
	return createTextProjector(privacy, { publicText: identity, publicUrl: identity });
}

const DEFAULT_VIEWPORT = { width: 1200, height: 800 };

export function fixtureDocument(id = 1, overrides: Partial<DocumentIdentity> = {}): DocumentIdentity {
	return {
		// SAFETY: Fixture IDs never leave a test session.
		generation: id as DocumentId,
		publication: 1,
		framePublication: 1,
		sourceRevision: 0,
		url: 'https://example.test/',
		viewport: DEFAULT_VIEWPORT,
		grant: { _tag: 'Native', grantId: id, contextId: 'fixture' },
		...overrides
	};
}

export function targetAt(id: number): WriteTarget {
	const document = fixtureDocument(id);
	return {
		activeId: id,
		document,
		lease: { id, grant: document.grant, driver: documentDriver, dispose: unexpected }
	};
}

export function readySlot(document: DocumentIdentity, version = 1): Extract<PageSlotView, { _tag: 'Ready' }> {
	return { _tag: 'Ready', document, version };
}

export function fixtureSource(viewport = DEFAULT_VIEWPORT, initialDisplay: DisplayMode = 'Headless'): ResolvedSource {
	return {
		_tag: 'Connection',
		config: {
			_tag: 'Launch',
			executablePath: '/fixture/browser',
			args: [],
			initialDisplay,
			headless: { flag: '--headless', args: [] },
			profile: { _tag: 'Persistent', name: 'fixture' },
			startupTimeoutMs: 1_000,
			viewport
		},
		cursorPacing: 'None'
	};
}

export function fixturePolicy(overrides: Partial<ResolvedSessionPolicy> = {}): ResolvedSessionPolicy {
	return {
		source: fixtureSource(),
		allowance: {
			steps: new Set(['ActClick', 'ActDialog', 'ActSessionMode', 'ActWait']),
			reads: new Set(['ReadObserve', 'ReadDiagnostics']),
			bridge: new Set()
		},
		view: { _tag: 'Standalone' },
		profile: 'ChromeDirect',
		defaultScreenshot: 'Auto',
		scripting: 'Withheld',
		pointer: 'Off',
		edge: 'Off',
		askUser: 'Enabled',
		modeSwitch: 'Enabled',
		accounting: { _tag: 'Shared', maxSteps: 320 },
		navigation: { _tag: 'WebHttpOnly' },
		uploads: { _tag: 'Denied' },
		downloads: { _tag: 'SessionTemp' },
		credentials: { _tag: 'Disabled' },
		sourceConstants: { _tag: 'Disabled' },
		recoveryUrl: { _tag: 'CurrentUrl' },
		completion: { _tag: 'Disabled' },
		scriptRuntime: { _tag: 'Unavailable', reason: 'test' },
		...overrides
	};
}

// EDGE_CASE: A ref step reveals its target first; every fixture target counts as on screen.
const evaluateInPlace: PageController['evaluate'] = async function evaluate<K extends EvaluatorOp>(
	_document: DocumentIdentity,
	op: K
) {
	// SAFETY: Only revealRef is answered, and InPlace is one of its results.
	return op === 'revealRef' ? Result.ok({ _tag: 'InPlace' } as PageFunctionResult<K>) : unexpected();
};

export function fixturePage(overrides: Partial<PageController>): PageController {
	const prepareMutation = overrides.prepareMutation ?? unexpected;
	return {
		witness: unexpected,
		document: unexpected,
		subscribeSlot: unexpected,
		subscribePrompts: unexpected,
		subscribeCursor: unexpected,
		subscribeChooser: unexpected,
		resolveWriteTarget: unexpected,
		verifyWriteTarget: unexpected,
		retireLease: unexpected,
		watchNavigation: () => () => {},
		stoppedLoads: () => 0,
		currentDriverPublication: unexpected,
		currentOperationAllowance() {
			return Result.ok({ _tag: 'Document', allowance: documentDriver.capabilities.operations });
		},
		async settle() {
			return Result.ok();
		},
		waitForChange: unexpected,
		waitForText: unexpected,
		async actionPolicy() {
			return Result.ok(NAVIGATION_SETTLE_POLICY);
		},
		settleSlot: unexpected,
		evaluate: evaluateInPlace,
		navigate: unexpected,
		replaceTab: unexpected,
		restoreSite: unexpected,
		onDocument(_generation, work) {
			return work();
		},
		capture: unexpected,
		stageHistory: unexpected,
		stageUploads: unexpected,
		async discardUploads(_files, failed) {
			return failed;
		},
		beginAgentUpload: unexpected,
		applyUpload: unexpected,
		choose: unexpected,
		downloads: unexpected,
		sampleDiagnostics: unexpected,
		stageDiagnostics: unexpected,
		readRegion: unexpected,
		resolveRef: unexpected,
		findRef: unexpected,
		publishedRefEpoch: unexpected,
		checkedClickRef: unexpected,
		prepareForm: unexpected,
		submitForm: unexpected,
		prepareMutation,
		async submitMutation(target, request, gate, unit, authorization = { _tag: 'Prepared' }) {
			const prepared = await prepareMutation(target, request, gate.signal);
			const active = checkCancel(asSignal(gate.signal), 'Write');
			return prepared.isErr()
				? prepared
				: active.isErr()
					? active
					: gate.runUnit({
							...prepared.value,
							...unit,
							check: authorization._tag === 'Override' ? authorization.check : prepared.value.check
						});
		},
		tabs: unexpected,
		hoverIcon: unexpected,
		readClipboard: unexpected,
		readSiteState: unexpected,
		rememberedRoute: unexpected,
		clearDiagnostics: unexpected,
		problem: unexpected,
		adoptRemoteDocument: unexpected,
		revokeRemoteGrant() {},
		...overrides
	};
}

export function liveBinding(childId: number, source = fixtureSource()): DriverBindingState {
	const ownership: Extract<DriverBindingState, { _tag: 'Live' }>['ownership'] =
		source._tag === 'Driver'
			? { _tag: 'HostDriver', kind: 'fixture' }
			: source.config._tag === 'Launch'
				? { _tag: 'Launched', profile: source.config.profile._tag, display: source.config.initialDisplay }
				: source.config._tag === 'ConsentAttach'
					? { _tag: 'Attached', kind: 'Consent', endpointLocal: 'Loopback' }
					: {
							_tag: 'Attached',
							kind: 'Direct',
							endpointLocal: isLoopbackHost(new URL(source.config.endpoint).hostname)
								? 'Loopback'
								: 'Remote'
						};
	return {
		_tag: 'Live',
		childId,
		driver: browserDriver,
		ownership
	};
}

export const NON_INPUT = {
	_tag: 'NonInput',
	check: { _tag: 'Standard' },
	cleanup: { _tag: 'NotRequired' }
} as const;

export function capturedImage(
	document: DocumentIdentity,
	bytes: Uint8Array = new Uint8Array([1]),
	publication: AdaptiveObservation['publication'] = { _tag: 'Evidence' }
): AdaptiveObservation {
	return {
		document,
		publication,
		screenshot: { _tag: 'Image', bytes, imageSize: document.viewport },
		state: '',
		title: '',
		problem: '',
		scroll: { top: 0, height: 0, view: 0, pct: 0 },
		facts: { _tag: 'None' }
	};
}

const castStub = { acquireRecorder: unexpected, acquireViewer: unexpected, status: unexpected };

export function observed(target: WriteTarget): Extract<CommandReply, { _tag: 'Observed' }> {
	return {
		_tag: 'Observed',
		document: target.document,
		publication: {
			_tag: 'Outward',
			propose() {
				return { _tag: 'Accepted', next: initialObservationHistory(), projection: { _tag: 'None' } };
			}
		},
		bytes: new Uint8Array([13, 14, 15]),
		url: target.document.url,
		reply: { output: 'Dashboard state', factInserts: [] },
		screenshotBase64: 'DQ4P'
	};
}

type SessionFixtureInput = {
	readonly commands: CommandExecutor | 'Real';
	readonly page?: Partial<PageController>;
	readonly policy?: Partial<ResolvedSessionPolicy>;
	readonly initialDisplay?: DisplayMode;
	readonly appTarget?: Pick<AppTargetHost, 'current' | 'subscribe' | 'retarget'>;
	readonly replacement?: (
		slot: (target: WriteTarget) => void,
		bind: (state: DriverBindingState) => void
	) => ReplacementSupport;
	readonly scriptRunner?:
		| { readonly _tag: 'Disabled' }
		| {
				readonly _tag: 'Enabled';
				readonly create: (
					page: PageController,
					policy: ResolvedSessionPolicy,
					textProjector: TextProjector,
					journal: JournalPublisher
				) => ScriptCommandRunner;
		  };
	readonly onDriverClose?: () => void;
	readonly cleanupReporter?: CleanupReporter;
};

export function sessionFixture(input: SessionFixtureInput) {
	function installed(target: WriteTarget) {
		return { target, slot: readySlot(target.document, target.activeId) };
	}
	const browser = createStateCell(installed(targetAt(1)));
	function readTarget(): WriteTarget {
		return browser.get().target;
	}
	const policy = fixturePolicy({
		source: fixtureSource(DEFAULT_VIEWPORT, input.initialDisplay),
		...input.policy
	});
	const binding = createStateCell<DriverBindingState>(liveBinding(1, policy.source));
	const promptListeners = new Set<(prompt: PhysicalPrompt) => void>();
	const reporter = input.cleanupReporter ?? { _tag: 'StderrOnly' };
	const deferred = createCleanupStack(reporter);
	deferred.defer('driver', function close() {
		input.onDriverClose?.();
		return Result.ok();
	});
	function install(next: WriteTarget): void {
		browser.set(installed(next));
	}
	const history = createStateCell(initialObservationHistory());
	const page = fixturePage({
		witness() {
			return browser.get().slot;
		},
		document() {
			return Promise.resolve(Result.ok(readTarget().document));
		},
		subscribeSlot(listener) {
			return browser.subscribe(({ slot }) => listener(slot));
		},
		subscribePrompts(listener) {
			promptListeners.add(listener);
			return function unsubscribe() {
				promptListeners.delete(listener);
			};
		},
		resolveWriteTarget(document) {
			const target = readTarget();
			return target.document === document
				? Result.ok(target)
				: Result.err(new PageChangedError({ message: 'Changed.' }));
		},
		verifyWriteTarget(it) {
			return it === readTarget()
				? verifyGrant(authority.cell.get().remote, it.document.grant, 'Active')
				: Result.err(new PageChangedError({ message: 'Changed.' }));
		},
		async retireLease() {
			return Result.ok();
		},
		currentOperationAllowance() {
			return Result.ok({ _tag: 'Document', allowance: policy.allowance });
		},
		stageHistory(next) {
			return history.stageSet(next);
		},
		...input.page
	});
	const privacy = createPrivacyVault();
	const textProjector = createFixtureProjector(privacy);
	const journal = createJournalPublisher({
		accountingMode: policy.accounting._tag,
		privacy,
		onJournal: { _tag: 'None' }
	});
	const authority = createSessionAuthorityOwner(policy, 'None');
	let ids = 0;
	const appTarget = input.appTarget ?? {
		current() {
			return { _tag: 'StaticWeb' };
		},
		subscribe() {
			return function unsubscribe() {};
		},
		retarget: unexpected
	};
	const runner = input.scriptRunner ?? { _tag: 'Disabled' };
	const deps = { policy, page, privacy, textProjector, journal, appTarget };
	const { session, commitRemoteInstall } = createSessionController({
		...deps,
		plan: resolveToolPlan(policy),
		cast: castStub,
		commands:
			input.commands === 'Real'
				? createCommandExecutor({
						...deps,
						scriptRunner:
							runner._tag === 'Enabled'
								? {
										_tag: 'Enabled',
										runner: runner.create(page, policy, textProjector, journal)
									}
								: runner
					})
				: input.commands,
		authority,
		binding: { current: () => binding.get(), subscribe: (listener) => binding.subscribe(listener) },
		replacement: input.replacement?.(install, (next) => binding.set(next)) ?? { _tag: 'Unavailable' },
		cleanupStack: deferred,
		cleanupReporter: reporter,
		nextCallId() {
			return String(++ids);
		}
	});
	function open(
		promptId: number,
		handle: PhysicalPrompt['dispatch'],
		kind: PhysicalPrompt['prompt']['kind'] = 'alert'
	) {
		// SAFETY: Unique per test document.
		const id = promptId as PromptId;
		const {
			document: { generation, url: address }
		} = readTarget();
		const prompt: PhysicalPrompt = {
			prompt: { id, generation, address, kind, message: String(promptId), defaultValue: '' },
			dispatch: handle,
			retirement: { _tag: 'None' }
		};
		for (const listener of promptListeners) {
			listener(prompt);
		}
	}
	function connectPeer(targetEpoch: number): () => void {
		const unsubscribe = session.host.subscribeRemoteDemand(function connect(demand) {
			if (demand._tag === 'Drive') {
				session.host.reportRemoteEvent({ _tag: 'DriveAcked', drive: demand.drive });
			} else if (demand._tag === 'Adopt') {
				const { grant } = demand;
				const target = readTarget();
				const document = { ...target.document, grant };
				const next = installed({ ...target, document, lease: { ...target.lease, grant } });
				commitRemoteInstall({ _tag: 'DriveInstalled', grant, document }, next.slot, browser.stageSet(next));
			}
		});
		// SAFETY: This fixture owns its one peer ID.
		const id = 1 as PeerId;
		session.host.reportRemoteEvent({
			_tag: 'Peer',
			peer: { id, document: 1, targetEpoch },
			sequence: 1,
			change: { _tag: 'Hello', visibility: 'Visible' }
		});
		return unsubscribe;
	}

	function terminate(reason: string): void {
		binding.set({ _tag: 'Terminated', reason });
	}

	return {
		session,
		terminate,
		authority,
		connectPeer,
		install,
		open,
		privacy,
		textProjector,
		journal,
		readTarget
	};
}

// EDGE_CASE: Bun does not implement `node:v8` promise hooks.
export const REACTIONS_OBSERVABLE = process.versions.bun === undefined;

export function observeReactions<A>(promise: Promise<A>) {
	let count = 0;
	const unhook = promiseHooks.onInit(function countReaction(_child, parent) {
		if (parent === promise) {
			count += 1;
		}
	});
	return {
		count() {
			return count;
		},
		[Symbol.dispose]() {
			unhook();
		}
	};
}
