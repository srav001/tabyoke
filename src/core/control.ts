import { randomUUID } from 'node:crypto';
import { types } from 'node:util';

import { Result } from 'better-result';

import type { DownloadLookupMode, DownloadView } from '../shared/browser-semantics.ts';
import type { CastConsumerLease, CastController, ViewerSize } from './cast.ts';
import { computeBrowserTeardownBoundMs, createCleanupStack, reportCleanupError } from './cleanup.ts';
import type { CleanupReporter, CleanupStack } from './cleanup.ts';
import { isSettledBeforeUnload, observationText, serializeDownloads, writeUnitMetadata } from './commands.ts';
import { normalizeCallContext } from './config.ts';
import type {
	AccountingAttribution,
	CallOptions,
	DisplayMode,
	HostSettlementBudget,
	NormalizedCall,
	ObservationSlot,
	PrepareEvidenceInput,
	PreparedEvidenceToken,
	ResolvedEvidenceIo,
	ResolvedSessionPolicy
} from './config.ts';
import {
	BROWSER_PAGE_HIDDEN,
	BROWSER_TOOL_IDS,
	LEASE_RETIRE_TIMEOUT_MS,
	READ_GATE_ABORT_WAIT_MS,
	PROMPT_DISMISS_TIMEOUT_MS,
	SNAPSHOT_LIMIT,
	WRITE_LONG_DEADLINE_MS,
	WRITE_ORDINARY_DEADLINE_MS
} from './constants.ts';
import type {
	AcquireDocument,
	CursorEvent,
	DispatchPermit,
	DriverBinding,
	PhysicalRequest,
	PendingReplacement,
	PublicOwnershipMetadata,
	PhysicalReply,
	ReplacementSupport,
	WriteTarget,
	PhysicalWriteFailure,
	PhysicalDisposition,
	PhysicalOpState,
	ReplacedTab,
	TabView,
	UnitEvent,
	WriteGate,
	WriteUnitSpec
} from './driver.ts';
import type {
	AbortedError,
	DriverError,
	CleanupStepFailure,
	CommandProgress,
	RefusedError,
	UnitProgress,
	CleanupAttachment,
	AbortPhase,
	BrowserError,
	CallError,
	StoppedError,
	MoveError
} from './errors.ts';
import {
	abortedError,
	attachmentOf,
	callError,
	callHost,
	CleanupFailedError,
	cleanupFailures,
	cleanupOf,
	commandCause,
	emptyCommandProgress,
	extractCleanupFailure,
	finishFailure,
	finishOperation,
	HostDefectError,
	mergeCleanupErrors,
	NONE_CLEANUP,
	pageChangedError,
	PageHiddenError,
	refusedError,
	stoppedError,
	stoppedFrom,
	refusedFrom
} from './errors.ts';
import { coordinatesFor, projectBrowserText, toBase64 } from './format.ts';
import type { BrowserText, JsonValue, TextProjector } from './format.ts';
import { isBoolean, isFiniteNumber, isList, isObject, isString, presence } from './guards.ts';
import type { Presence } from './guards.ts';
import type {
	AdaptiveObservation,
	AcceptedProjection,
	DeliveryMode,
	CaptureRequest,
	NavigationIntent,
	PhysicalPrompt,
	ChooserView,
	PageController,
	CommitRemoteInstall,
	DiagnosticPrefix,
	RefAcceptance,
	RememberedRoute
} from './page.ts';
import { APP_MISSING, noHistoryEntry } from './page.ts';
import type { JournalEvent, JournalPublisher, PrivacyVault } from './privacy.ts';
import { sameDocumentGrant } from './ref-machine.ts';
import type {
	AgentIntent,
	ClockDemand,
	CommitIdentity,
	DeliveryContent,
	DevRole,
	MovementRequest,
	NextPrompt,
	PageSlotView,
	PromptDispatchOutcome,
	PromptSettlement,
	SessionDirective,
	SessionEvent,
	SessionTransitionResult,
	ControlSnapshot,
	CounterKey,
	DispatchEvent,
	DocumentGrant,
	DocumentId,
	DocumentIdentity,
	DriveClaim,
	ExecutionLookup,
	HoldAnswer,
	HoldNotice,
	HoldReceipt,
	HostTurn,
	JobClaim,
	JobIntent,
	OwnerId,
	PreparedEvidenceProduct,
	PresentedPrompt,
	Prompt,
	PromptDecision,
	PromptIdentity,
	PromptMode,
	RemoteGrant,
	RemoteSurfaceEvent,
	SavedSiteState,
	SessionCounters,
	SessionState
} from './session-machine.ts';
import {
	EMPTY_CLOSURES,
	NOT_SAVED,
	NO_PROMPT_MESSAGE,
	PENDING_PROMPT_MESSAGE,
	STALE_MESSAGE,
	USER_CONTROLLING_OUTPUT,
	admissionError,
	agentIntentKind,
	canPrepare,
	clockOf,
	decide,
	deliveryRefusal,
	displacedReplyText,
	executionFor,
	holdNotice,
	holdsFor,
	holdsSample,
	initialSession,
	isRemoteAttached,
	isOpenPrompt,
	samePrompt,
	ownsClosure,
	ownsJob,
	projectControl,
	promptActor,
	publishedAuthority,
	sameHeldTurn,
	sameTurn,
	sessionConfigFromPolicy,
	sessionCounters,
	shutdownBlocker,
	transition as reduceSession,
	workJobs
} from './session-machine.ts';
import { NAVIGATION_SETTLE_POLICY } from './settle.ts';
import {
	NO_CANCEL,
	asSignal,
	awaitBounded,
	checkCancel,
	createStateCell,
	normalizeWaitCancel,
	signalOf,
	invokeObserver
} from './signal.ts';
import type { Bounded, StateCell, StateCommit, StateNotification, WaitCancel } from './signal.ts';
import {
	INPUT_ERROR,
	NO_MORE_STEPS,
	SESSION_MODE_UNAVAILABLE_ERROR,
	SNAPSHOT_ERROR,
	admissionOf
} from './tool-schema.ts';
import type {
	AdmissionKind,
	BrowserActInput,
	BrowserReadInput,
	BrowserScriptInput,
	Command,
	RawToolInput,
	ToolPlan
} from './tool-schema.ts';

export interface DoneReply {
	readonly _tag: 'Done';
	readonly output: string;
	readonly url?: string;
	readonly screenshot?: string;
	readonly refs?: string;
}

export interface PromptReply {
	readonly _tag: 'Prompt';
	readonly output: string;
	readonly url?: string;
}

export type SessionReply = DoneReply | PromptReply;

export type CommandReply =
	| { readonly _tag: 'Reply'; readonly reply: BrowserText; readonly url?: string }
	| {
			readonly _tag: 'Downloads';
			readonly mode: DownloadLookupMode;
			readonly items: readonly DownloadView[];
	  }
	| {
			readonly _tag: 'Report';
			readonly reply: BrowserText;
			readonly observation:
				| { readonly _tag: 'None' }
				| { readonly _tag: 'Observed'; readonly value: ObservedReply };
	  }
	| ObservedReply
	| { readonly _tag: 'Diagnostics'; readonly reply: BrowserText; readonly prefix: DiagnosticPrefix }
	| { readonly _tag: 'Prepared'; readonly product: PreparedEvidenceProduct }
	| { readonly _tag: 'Ask'; readonly reason: string };

type ObservationReplyFields = Pick<AdaptiveObservation, 'document' | 'publication'> & {
	readonly reply: BrowserText;
	readonly url: string;
};

export type ObservedReply = ObservationReplyFields &
	(
		| { readonly _tag: 'Observed'; readonly bytes: Uint8Array; readonly screenshotBase64: string }
		| { readonly _tag: 'TextObserved' }
	);

export type PromptResolution =
	| { readonly _tag: 'Idle' }
	| { readonly _tag: 'Report'; readonly reply: BrowserText }
	| { readonly _tag: 'Opened'; readonly prompt: Prompt };

export type JobProgressStatus = 'continue' | 'held' | 'ended';

export type JobPromptStatus = 'Prompted' | 'Unprompted';

type InlineDialogSettlement = {
	readonly answered: number;
	readonly dismissedBeforeUnload: 'Yes' | 'No';
} & ({ readonly _tag: 'Clean' } | { readonly _tag: 'Failed'; readonly error: BrowserError });

export type InlineDialogResult<A> = {
	readonly action: Result<A, BrowserError>;
	readonly watcher: InlineDialogSettlement;
};

const NO_INLINE_DIALOGS: InlineDialogSettlement = { _tag: 'Clean', answered: 0, dismissedBeforeUnload: 'No' };

export interface JobRuntime {
	readonly job: JobClaim;
	readonly writeGate: ControlledWriteGate;
	readonly deliveryStack: CleanupStack;
	awaitDisplacement(cancel: WaitCancel): Promise<Result<void, AbortedError>>;
	commitIdentity(): Result<CommitIdentity, RefusedError>;
	checkCurrent(): Result<void, RefusedError>;
	progress(): JobProgressStatus;
	counters(): Result<SessionCounters, RefusedError>;
	prompted(): JobPromptStatus;
	openPrompt(): PromptLookup;
	execution(): ExecutionLookup;
	reserve(counter: CounterKey): Result<number, RefusedError>;
	chargeAction(): Result<number, RefusedError>;
	dispatch(event: DispatchEvent): Result<void, RefusedError>;
	finishScript(prefix: string): 'Prompted' | 'Clean';
	escalatePrompt(
		kind: 'Initial' | 'Successor',
		target: { readonly _tag: 'AnyOpen' } | { readonly _tag: 'Specific'; readonly openingId: number }
	): void;
	awaitPrompt(after: PromptAfter, cancel: WaitCancel): Promise<Result<PromptLookup, AbortedError>>;
	answer(decision: PromptDecision, nextPrompt: PromptMode): Promise<Result<PromptResolution, CallError>>;
	answerInline(
		decision: PromptDecision
	): Promise<Result<{ readonly dismissedBeforeUnload: 'Yes' | 'No' }, BrowserError>>;
	withInlineDialogs<A>(
		decisions: readonly PromptDecision[],
		work: () => Promise<Result<A, BrowserError>>
	): Promise<InlineDialogResult<A>>;
	redeemDiagnostics(prefix: DiagnosticPrefix): Result<void, CallError>;
	acceptItemsOnly(sample: Pick<AdaptiveObservation, 'document' | 'publication'>): RefAcceptance;
}

export type CommandJobRuntime = JobRuntime & {
	prepareEvidence(input: PrepareEvidenceInput, cancel: WaitCancel): Promise<Result<PreparedEvidenceToken, CallError>>;
};

export type WorkerReply =
	| Exclude<CommandReply, { _tag: 'Prepared' }>
	| { readonly _tag: 'Published'; readonly outcome: Result<DoneReply, RefusedError> };

export type AgentOutcome =
	| { readonly _tag: 'Taken'; readonly state: SessionState }
	| { readonly _tag: 'Prompted'; readonly presented: PresentedPrompt }
	| { readonly _tag: 'Worker' }
	| { readonly _tag: 'Cancelled'; readonly error: AbortedError };

export type ExecutionKind = AdmissionKind | 'InitialObserve';

export type PromptLookup =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Open'; readonly openingId: number; readonly prompt: Prompt };

export type PromptAfter = { readonly _tag: 'None' } | { readonly _tag: 'After'; readonly prompt: PromptIdentity };

export interface AdmittedCall extends NormalizedCall {
	readonly turn: { readonly _tag: 'Unactivated' } | { readonly _tag: 'Activated'; readonly order: number };
}

export interface CommandExecutor {
	perform(params: {
		readonly call: AdmittedCall;
		readonly command: Command;
		readonly kind: ExecutionKind;
		readonly job: CommandJobRuntime;
	}): Promise<Result<CommandReply, BrowserError>>;
}

export interface AppTargetSpec {
	readonly epoch: number;
	readonly app: number;
	readonly address: string;
	readonly upstream: string;
	readonly publicOrigin: string;
}

export type AppTargetState =
	| { readonly _tag: 'StaticWeb' }
	| {
			readonly _tag: 'AppTarget';
			readonly target:
				| { readonly _tag: 'Stable'; readonly spec: AppTargetSpec }
				| { readonly _tag: 'Switching'; readonly previous: AppTargetSpec; readonly candidate: AppTargetSpec };
			readonly sourceRevision: number;
			readonly refreshFloor: number;
	  };

export interface AppTargetHost {
	current(): AppTargetState;
	subscribe(listener: (state: AppTargetState) => void): () => void;
	retarget(
		url: string,
		publicUrl: { readonly _tag: 'None' } | { readonly _tag: 'Explicit'; readonly url: string },
		awaitTarget: (spec: AppTargetSpec) => Promise<Result<void, MoveError>>,
		signal: AbortSignal
	): Promise<Result<{ readonly previous: AppTargetSpec; readonly target: AppTargetSpec }, MoveError>>;
	publicUrl(url: string): string;
	publicText(text: string): string;
}

export type ViewerPersonInput =
	| {
			readonly _tag: 'Pointer';
			readonly kind: 'down' | 'up' | 'move';
			readonly x: number;
			readonly y: number;
			readonly button: 'left' | 'right' | 'middle' | 'back' | 'forward' | 'none';
			readonly buttons: number;
			readonly modifiers: number;
			readonly clickCount: number;
	  }
	| {
			readonly _tag: 'Wheel';
			readonly x: number;
			readonly y: number;
			readonly deltaX: number;
			readonly deltaY: number;
			readonly modifiers: number;
	  }
	| {
			readonly _tag: 'Key';
			readonly kind: 'down' | 'up';
			readonly repeat: boolean;
			readonly keyCode: number;
			readonly key: string;
			readonly code: string;
			readonly location: number;
			readonly modifiers: number;
			readonly text: string;
	  }
	| { readonly _tag: 'InsertText'; readonly text: string };

export type PersonNavigation = Extract<NavigationIntent, { readonly _tag: 'Address' | 'History' | 'Reload' }>;

export type ViewerDirectFiles =
	| { readonly _tag: 'Drop'; readonly x: number; readonly y: number; readonly modifiers: number }
	| { readonly _tag: 'Paste' };

export interface SavedSiteStatePayload {
	readonly origin: { readonly _tag: 'None' } | { readonly _tag: 'Origin'; readonly url: string };
	readonly cookies: readonly SiteCookie[];
	readonly localStorage: readonly (readonly [key: string, value: string])[];
}

export interface SiteCookie {
	readonly name: string;
	readonly value: string;
	readonly domain: string;
	readonly path: string;
	readonly expires: number;
	readonly httpOnly: boolean;
	readonly secure: boolean;
	readonly sameSite: 'Strict' | 'Lax' | 'None';
}

type StagedReplacement = { readonly _tag: 'None' } | { readonly _tag: 'Staged'; readonly tab: ReplacedTab };

export type HostWriteOrigin =
	| { readonly _tag: 'Host' }
	| { readonly _tag: 'Person'; readonly owner: OwnerId; readonly generation: DocumentId };

export type DriveInput =
	| { readonly _tag: 'Activate'; readonly turn: HostTurn; readonly attribution: AccountingAttribution }
	| { readonly _tag: 'Release'; readonly turn: HostTurn };

type ImageReply = Omit<DoneReply, '_tag'> & { readonly url: string; readonly screenshot: string };
export type DriveResult =
	| ({ readonly _tag: 'Activated' } & ImageReply)
	| { readonly _tag: 'Released'; readonly output: string }
	| { readonly _tag: 'TurnEnded'; readonly output: string };

type HoldWatchVersion = { readonly version: number; readonly settled: OwnerId };
export type HoldWatchResult = { readonly closures: readonly HoldReceipt[] } & (
	| { readonly _tag: 'ended' }
	| { readonly _tag: 'page-lost'; readonly visibilityVersion: number }
	| ({ readonly _tag: 'watching' } & HoldWatchVersion)
	| ({ readonly _tag: 'held'; readonly input: HoldNotice } & HoldWatchVersion)
);

export type IdleFenceResult =
	| { readonly _tag: 'PageHidden'; readonly visibilityVersion: number; readonly output: '' }
	| { readonly _tag: 'Ended' }
	| { readonly _tag: 'Moving'; readonly movement: OwnerId }
	| { readonly _tag: 'Active'; readonly version: number; readonly latestSeq: number }
	| { readonly _tag: 'Released' };

export type RetargetResult =
	| { readonly _tag: 'AppliedDirectly'; readonly output: '' }
	| {
			readonly _tag: 'Switched';
			readonly output: '';
			readonly attachment:
				| { readonly _tag: 'Attached' }
				| { readonly _tag: 'Unavailable'; readonly reason: string };
	  };

export type ViewOpenResult = {
	readonly _tag: 'Opened';
	readonly output: 'The page is open.';
	readonly signIn: boolean;
};

export type HandBackObservation =
	| { readonly _tag: 'Changing' }
	| { readonly _tag: 'TurnEnded' }
	| (ImageReply & {
			readonly _tag: 'Observed';
			readonly view: { readonly _tag: 'Page' } | { readonly _tag: 'Streamed'; readonly tabs: readonly TabView[] };
			readonly title: string;
	  });

export type RemoteDemand =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Drive'; readonly drive: DriveClaim }
	| { readonly _tag: 'Adopt'; readonly grant: RemoteGrant };

export interface HostControl {
	current(): ControlSnapshot;
	subscribe(listener: (snapshot: ControlSnapshot) => void): () => void;
	drive(input: DriveInput, signal?: AbortSignal): Promise<Result<DriveResult, CallError>>;
	take(reason: string, expected: OwnerId): Promise<Result<void, CallError>>;
	closeHold(id: string, answer: HoldAnswer): Promise<Result<'Closed' | 'NotWaiting', CallError>>;
	watch(
		turn: HostTurn,
		version: number,
		ackSeq: number,
		signal?: AbortSignal
	): Promise<Result<HoldWatchResult, StoppedError | AbortedError | RefusedError>>;
	fenceIdle(turn: HostTurn, ackSeq: number): Promise<Result<IdleFenceResult, CallError>>;
	observeHandBack(turn: HostTurn, seq: number, signal?: AbortSignal): Promise<Result<HandBackObservation, CallError>>;
	answerPrompt(prompt: PromptIdentity, decision: PromptDecision): Promise<Result<void, CallError>>;
	dismissBlockingPrompt(holdId: string, signal: AbortSignal): Promise<void>;
	visit(
		url: { readonly _tag: 'Remembered' } | { readonly _tag: 'Explicit'; readonly url: string },
		signal?: AbortSignal
	): Promise<Result<string, CallError>>;
	reload(signal?: AbortSignal): Promise<Result<void, CallError>>;
	startReloadOnAttach(): () => void;
	retarget(
		url: string,
		publicUrl: { readonly _tag: 'None' } | { readonly _tag: 'Explicit'; readonly url: string },
		signal?: AbortSignal
	): Promise<Result<RetargetResult, CallError>>;
	view(
		input: {
			readonly path: { readonly _tag: 'Current' } | { readonly _tag: 'Explicit'; readonly path: string };
			readonly scrollTo: { readonly _tag: 'None' } | { readonly _tag: 'Text'; readonly text: string };
			readonly patient: boolean;
		},
		signal?: AbortSignal
	): Promise<Result<ViewOpenResult, CallError>>;
	look(signal?: AbortSignal): Promise<Result<DoneReply, MoveError>>;
	snapshot(signal?: AbortSignal): Promise<Result<DoneReply, MoveError>>;
	captureSiteState(cancel: WaitCancel): Promise<Result<SavedSiteState, MoveError>>;
	problem(cancel: WaitCancel): Promise<Result<string, MoveError>>;
	rememberedRoute(): RememberedRoute;
	restore(state: SavedSiteStatePayload, signal?: AbortSignal): Promise<Result<void, CallError>>;
	clearDiagnostics(): void;

	personInput(
		generation: DocumentId,
		owner: OwnerId,
		input: ViewerPersonInput,
		signal?: AbortSignal
	): Promise<Result<void, CallError>>;
	personNavigate(
		generation: DocumentId,
		owner: OwnerId,
		intent: PersonNavigation,
		signal?: AbortSignal
	): Promise<Result<void, CallError>>;
	subscribeChooser(listener: (view: ChooserView) => void): () => void;
	hoverIcon(generation: DocumentId, x: number, y: number, signal?: AbortSignal): Promise<Result<string, MoveError>>;
	applyViewerFiles(
		generation: DocumentId,
		owner: OwnerId,
		dest: ViewerDirectFiles,
		rawPaths: readonly string[],
		signal?: AbortSignal
	): Promise<Result<void, CallError>>;
	chooseFiles(
		generation: DocumentId,
		owner: OwnerId,
		chooserId: number,
		rawPaths: readonly string[],
		signal?: AbortSignal
	): Promise<Result<void, CallError>>;
	readClipboardTemporary(
		generation: DocumentId,
		owner: OwnerId,
		signal?: AbortSignal
	): Promise<Result<string, CallError>>;

	reportRemoteEvent(event: RemoteSurfaceEvent): 'Applied' | 'Superseded';
	subscribeRemoteDemand(listener: (demand: RemoteDemand) => void): () => void;
	adoptRemoteDocument(
		grant: Extract<DocumentGrant, { readonly _tag: 'Remote' }>,
		acquireLease: AcquireDocument,
		signal: AbortSignal
	): Promise<Result<DocumentIdentity, MoveError>>;

	acquireRecordingCast(): CastConsumerLease;
	acquireViewerCast(initialSize: ViewerSize): CastConsumerLease & { setSize(size: ViewerSize): void };
}

export interface BrowserSession extends AsyncDisposable {
	readonly policy: ResolvedSessionPolicy;
	readonly plan: ToolPlan;
	readonly host: HostControl;
	ownership(this: void): Result<PublicOwnershipMetadata, StoppedError | RefusedError>;
	dispatch<Raw>(
		this: void,
		tool: string,
		rawInput: Raw,
		options?: CallOptions
	): Promise<Result<SessionReply, CallError>>;
	act(this: void, input: BrowserActInput, options?: CallOptions): Promise<Result<SessionReply, CallError>>;
	read(this: void, input: BrowserReadInput, options?: CallOptions): Promise<Result<SessionReply, CallError>>;
	script(this: void, input: BrowserScriptInput, options?: CallOptions): Promise<Result<SessionReply, CallError>>;
	relaunchMode(this: void, mode: DisplayMode, options?: CallOptions): Promise<Result<SessionReply, CallError>>;
	counters(this: void): SessionCounters;
	downloads(
		this: void,
		mode: DownloadLookupMode,
		cancel: WaitCancel
	): Promise<Result<readonly DownloadView[], AbortedError>>;
	subscribeSlot(this: void, listener: (slot: PageSlotView) => void): () => void;
	subscribeJournal(this: void, listener: (event: JournalEvent) => void): () => void;
	subscribeCursor(this: void, listener: (event: CursorEvent) => void): () => void;
	registerSecret(this: void, text: string): void;
	onTerminated(this: void, listener: (reason: string) => void): () => void;
	close(this: void, reason?: string): Promise<Result<void, CleanupFailedError>>;
	[Symbol.asyncDispose](): Promise<void>;
}

type LanePermit = { release(): void };

export interface LaneMutex {
	acquire(cancel: WaitCancel, phase: 'Queue' | 'Shutdown'): Promise<Result<LanePermit, AbortedError>>;
	withPermit<A, E>(cancel: WaitCancel, work: () => Promise<Result<A, E>>): Promise<Result<A, E | AbortedError>>;
	drain(): Promise<void>;
}

export type StepCompletion = 'Action' | 'InlineDialog';

export interface ControlledWriteGate extends WriteGate {
	completeStep(step?: StepCompletion): void;
	withCancel(cancel: WaitCancel): WriteGate;
	withTargetCheck(check: TargetCheck, cancel?: WaitCancel): WriteGate;
	pendingWrite(): PendingWrite;
	stopWrite(reason: string): void;
	setPartialOutput(text: string): void;
	cleanupAttachment(): CleanupAttachment;
}

export function createLaneMutex(): LaneMutex {
	const queue = createStateCell<readonly symbol[]>([]);

	async function acquire(cancel: WaitCancel, phase: 'Queue' | 'Shutdown'): Promise<Result<LanePermit, AbortedError>> {
		const current = checkCancel(cancel, phase);
		if (current.isErr()) {
			return current;
		}
		const id = Symbol();
		function release(): void {
			queue.update((ids) => {
				const remaining = ids.filter((other) => other !== id);
				return remaining.length === ids.length ? ids : remaining;
			});
		}
		queue.update((ids) => [...ids, id]);
		const turn = await queue.waitUntil((ids) => ids[0] === id, cancel, phase);
		if (turn.isErr()) {
			release();
			return turn;
		}
		return Result.ok({ release });
	}

	async function withPermit<A, E>(
		cancel: WaitCancel,
		work: () => Promise<Result<A, E>>
	): Promise<Result<A, E | AbortedError>> {
		const permit = await acquire(cancel, 'Queue');
		if (permit.isErr()) {
			return permit;
		}
		try {
			const current = checkCancel(cancel, 'Queue');
			return current.isErr() ? current : await work();
		} finally {
			permit.value.release();
		}
	}

	async function drain(): Promise<void> {
		await queue.waitUntil((ids) => ids.length === 0);
	}

	return { acquire, withPermit, drain };
}

type TargetCheck = (target: WriteTarget, previous: GateUnit['_tag']) => Result<void, DriverError>;

function sameAttachment(a: DocumentIdentity, b: DocumentIdentity): boolean {
	return a.generation === b.generation && sameDocumentGrant(a.grant, b.grant);
}

function allowTarget(): Result<void, never> {
	return Result.ok();
}

type WriteGateParams = {
	readonly job: JobClaim;
	readonly signal: AbortSignal;
	readonly getState: () => SessionState;
	readonly page: Pick<PageController, 'verifyWriteTarget' | 'retireLease'>;
	readonly onLateCleanup: (failure: CleanupStepFailure) => void;
};

type PendingWrite =
	| { readonly _tag: 'None' }
	| {
			readonly _tag: 'Physical';
			readonly target: WriteTarget;
			readonly deadline: number;
			readonly stop: AbortController;
	  };

type GateUnit =
	| Exclude<PhysicalOpState, { permitId: number }>
	| (Extract<PhysicalOpState, { permitId: number }> & {
			readonly physical: Extract<PendingWrite, { _tag: 'Physical' }>;
	  });

type GateState = {
	readonly unit: GateUnit;
	readonly completedSteps: number;
	readonly partial: { readonly _tag: 'None' } | { readonly _tag: 'Text'; readonly text: string };
	readonly cleanup: CleanupAttachment;
};

type GateEvent =
	| Exclude<UnitEvent<Extract<PendingWrite, { _tag: 'Physical' }>>, { readonly _tag: 'CompleteStep' }>
	| { readonly _tag: 'CompleteStep'; readonly step: StepCompletion };

function confirmUnits(units: UnitProgress, applied: number): UnitProgress {
	return units._tag === 'Multi'
		? { ...units, applied: Math.min(units.total, Math.max(units.applied, applied)) }
		: units;
}

function transitionGate(state: GateState, event: GateEvent): GateState {
	const { unit } = state;
	switch (event._tag) {
		case 'Prepare': {
			if (
				state.cleanup._tag === 'Failed' ||
				(unit._tag !== 'Idle' && unit._tag !== 'Prepared' && unit._tag !== 'Applied')
			) {
				return state;
			}
			const { stepIndex, op, units, deadlineMs } = event;
			let progress = units;
			if (unit._tag !== 'Idle' && unit.stepIndex === stepIndex) {
				const applied =
					unit.units._tag === 'Multi'
						? unit.units.applied
						: unit._tag === 'Applied' && unit.units._tag === 'Single'
							? 1
							: 0;
				progress =
					units._tag === 'Multi'
						? confirmUnits({ ...units, total: Math.max(units.total, applied) }, applied)
						: applied > 0
							? {
									_tag: 'Multi',
									applied,
									total: Math.max(unit.units._tag === 'Multi' ? unit.units.total : 0, applied + 1)
								}
							: units;
			}
			return { ...state, unit: { _tag: 'Prepared', stepIndex, op, units: progress, deadlineMs } };
		}
		case 'Submit':
			return unit._tag === 'Prepared'
				? { ...state, unit: { ...unit, _tag: 'Submitted', permitId: event.permitId, physical: event.physical } }
				: state;
		case 'Applied':
			return unit._tag === 'Submitted' && unit.permitId === event.permitId
				? { ...state, unit: { ...unit, units: confirmUnits(unit.units, event.applied) } }
				: state;
		case 'CleanupDeadline':
			return unit._tag === 'Submitted' || unit._tag === 'ReleasingInput'
				? { ...state, unit: { ...unit, physical: { ...unit.physical, deadline: event.deadline } } }
				: state;
		case 'ReleaseInput':
			return unit._tag === 'Submitted' && unit.permitId === event.permitId
				? { ...state, unit: { ...unit, _tag: 'ReleasingInput' } }
				: state;
		case 'Finish': {
			if ((unit._tag !== 'Submitted' && unit._tag !== 'ReleasingInput') || unit.permitId !== event.permitId) {
				return state;
			}
			const { disposition } = event;
			const { stepIndex, op, deadlineMs } = unit;
			const tag =
				disposition._tag === 'NotApplied'
					? 'Prepared'
					: disposition._tag === 'Applied'
						? 'Applied'
						: 'SubmittedUncertain';
			const units =
				disposition._tag !== 'NotApplied' && disposition.units._tag === 'Multi'
					? confirmUnits(unit.units, disposition.units.applied)
					: unit.units;
			return { ...state, unit: { _tag: tag, stepIndex, op, deadlineMs, units } };
		}
		case 'CompleteStep':
			if (event.step === 'InlineDialog') {
				return { ...state, completedSteps: state.completedSteps + 1 };
			}
			return unit._tag === 'Idle' || unit._tag === 'Prepared' || unit._tag === 'Applied'
				? { ...state, completedSteps: state.completedSteps + 1, unit: { _tag: 'Idle' } }
				: state;
		case 'SetPartialOutput':
			return {
				...state,
				partial: event.text.length === 0 ? { _tag: 'None' } : { _tag: 'Text', text: event.text }
			};
		case 'Cleanup': {
			if (event.failures.length === 0) {
				return state;
			}
			const failures =
				state.cleanup._tag === 'Failed' ? [...state.cleanup.error.failures, ...event.failures] : event.failures;
			return { ...state, cleanup: cleanupOf(failures) };
		}
	}
}

function writeDefect(cause: unknown): HostDefectError {
	return new HostDefectError({ message: 'The browser runtime failed.', cause });
}

export function createWriteGate(params: WriteGateParams): ControlledWriteGate {
	const { signal, job, page, getState } = params;
	let state: GateState = {
		unit: { _tag: 'Idle' },
		completedSteps: 0,
		partial: { _tag: 'None' },
		cleanup: NONE_CLEANUP
	};
	let sequence = 0;

	type Preparation = Result<UnitProgress, RefusedError>;
	function transition(event: Extract<GateEvent, { _tag: 'Prepare' }>): Preparation;
	function transition(event: Exclude<GateEvent, { _tag: 'Prepare' }>): GateState;
	function transition(event: GateEvent): GateState | Preparation {
		const previous = state;
		state = transitionGate(previous, event);
		if (event._tag !== 'Prepare') {
			return state;
		}
		return state !== previous && state.unit._tag === 'Prepared'
			? Result.ok(state.unit.units)
			: Result.err(refusedError('The previous browser write has not been safely settled.'));
	}

	async function runUnit<A>(
		spec: WriteUnitSpec<A>,
		operation: AbortSignal,
		targetCheck: TargetCheck
	): Promise<Result<A, DriverError>> {
		const prior = state.unit._tag;
		const { op, units, stepIndex, deadlineMs, target, check, cleanup, submit } = spec;
		const prepared = transition({ _tag: 'Prepare', op, stepIndex, units, deadlineMs });
		if (prepared.isErr()) {
			return prepared;
		}
		const before = prepared.value;
		const controller = new AbortController();
		const id = ++sequence;
		const deadline = performance.now() + deadlineMs;
		const permit: DispatchPermit = {
			id,
			target,
			deadline,
			signal: controller.signal,
			confirmProgress(applied) {
				transition({ _tag: 'Applied', permitId: id, applied });
			}
		};
		const authorization = checkCancel(asSignal(operation), 'Write').andThen(() =>
			canPrepare(getState(), job)
				? targetCheck(target, prior).andThen(() => page.verifyWriteTarget(target, check))
				: Result.err(refusedError(STALE_MESSAGE))
		);
		if (authorization.isErr()) {
			const { error } = authorization;
			transition({ _tag: 'Cleanup', failures: cleanupFailures(extractCleanupFailure(error)) });
			return Result.err(error);
		}

		transition({
			_tag: 'Submit',
			permitId: id,
			physical: { _tag: 'Physical', target, deadline: deadline + 2 * LEASE_RETIRE_TIMEOUT_MS, stop: controller }
		});
		let physical: Bounded<Result<A, PhysicalWriteFailure>>;
		try {
			physical = await awaitBounded(submit(permit), deadline - performance.now());
		} catch (cause) {
			physical = { _tag: 'Rejected', cause };
		}
		let result: Result<A, DriverError>;
		let disposition: PhysicalDisposition = { _tag: 'Uncertain', units: before };
		const failures: CleanupStepFailure[] = [];
		switch (physical._tag) {
			case 'Settled':
				if (physical.value.isOk()) {
					const unit = state.unit;
					const confirmed = unit._tag === 'Submitted' ? unit.units : before;
					disposition = {
						_tag: 'Applied',
						units:
							confirmed._tag === 'Multi' &&
							before._tag === 'Multi' &&
							confirmed.applied === before.applied
								? confirmUnits(confirmed, confirmed.applied + 1)
								: confirmed
					};
					result = Result.ok(physical.value.value);
				} else {
					const failure = physical.value.error;
					disposition = failure.disposition;
					const current = getState();
					// EDGE_CASE: A takeover or turn end stopped this write, so it fails like the next one would.
					result = Result.err(
						current.phase._tag === 'Active' && !ownsJob(current.owner, job)
							? refusedError(STALE_MESSAGE)
							: failure.cause
					);
					if (failure.cleanup._tag === 'Failed') {
						failures.push(...failure.cleanup.error.failures);
					}
				}
				break;
			case 'Rejected':
				result = Result.err(writeDefect(physical.cause));
				break;
			case 'TimedOut': {
				const message = 'The browser write timed out after submission.';
				controller.abort(message);
				result = Result.err(abortedError('Write', message));
				break;
			}
		}

		transition({ _tag: 'ReleaseInput', permitId: id });
		transition({ _tag: 'CleanupDeadline', deadline: performance.now() + 2 * LEASE_RETIRE_TIMEOUT_MS });
		if (cleanup._tag === 'Required') {
			failures.push(...(await clean('release input', cleanup.release, recordLateCleanup)));
		}
		// EDGE_CASE: A driver that returned has nothing in flight, even when the outcome of its write is unknown.
		if (physical._tag !== 'Settled' || failures.length > 0) {
			transition({ _tag: 'CleanupDeadline', deadline: performance.now() + LEASE_RETIRE_TIMEOUT_MS });
			failures.push(...(await clean('retire write lease', () => page.retireLease(target), recordLateCleanup)));
		}
		transition({ _tag: 'Cleanup', failures });
		const { cleanup: attachment } = transition({ _tag: 'Finish', permitId: id, disposition });
		if (result.isErr()) {
			// EDGE_CASE: A driver refuses or reports a page change when a cancel or close stops its load, so report the cancel.
			if (result.error._tag !== 'Refused' && result.error._tag !== 'PageChanged') {
				return result;
			}
		} else if (attachment._tag === 'Failed') {
			return Result.err(attachment.error);
		}
		return checkCancel(asSignal(operation), 'Write').andThen(() => result);
	}

	function pendingWrite(): PendingWrite {
		const { unit } = state;
		return unit._tag === 'Submitted' || unit._tag === 'ReleasingInput' ? unit.physical : { _tag: 'None' };
	}

	function progress(): CommandProgress {
		const { unit, completedSteps, partial } = state;
		const currentUnit =
			unit._tag === 'Idle'
				? unit
				: {
						_tag:
							unit._tag === 'Submitted' || unit._tag === 'ReleasingInput'
								? ('SubmittedUncertain' as const)
								: unit._tag,
						stepIndex: unit.stepIndex,
						op: unit.op,
						units: unit.units
					};
		return partial._tag === 'Text'
			? { completedSteps, currentUnit, partialOutput: partial.text }
			: { completedSteps, currentUnit };
	}

	function recordLateCleanup(failure: CleanupStepFailure): void {
		transition({ _tag: 'Cleanup', failures: [failure] });
		params.onLateCleanup(failure);
	}

	function scope(
		operation: AbortSignal,
		targetCheck: TargetCheck = allowTarget
	): Pick<ControlledWriteGate, 'signal' | 'runUnit' | 'progress' | 'completeStep'> {
		return {
			signal: operation,
			runUnit(spec) {
				return runUnit(spec, operation, targetCheck);
			},
			progress,
			completeStep(step = 'Action') {
				transition({ _tag: 'CompleteStep', step });
			}
		};
	}

	return {
		...scope(signal),
		withCancel(cancel) {
			return scope(signalOf(cancel, signal));
		},
		withTargetCheck(check, cancel = NO_CANCEL) {
			return scope(signalOf(cancel, signal), check);
		},
		pendingWrite,
		stopWrite(reason) {
			const pending = pendingWrite();
			if (pending._tag === 'Physical') {
				pending.stop.abort(reason);
			}
		},
		setPartialOutput(text) {
			transition({ _tag: 'SetPartialOutput', text });
		},
		cleanupAttachment() {
			return state.cleanup;
		}
	};
}

async function clean(
	step: string,
	work: () => Result<void, CallError> | Promise<Result<void, CallError>>,
	late: (failure: CleanupStepFailure) => void
): Promise<readonly CleanupStepFailure[]> {
	function entries(error: CallError): readonly CleanupStepFailure[] {
		const failures = cleanupFailures(extractCleanupFailure(error));
		return failures.length > 0 ? failures : [{ step, kind: 'Error', error }];
	}
	async function run(): Promise<readonly CleanupStepFailure[]> {
		try {
			const result = await work();
			return result.isErr() ? entries(result.error) : [];
		} catch (cause) {
			return entries(stoppedFrom(cause));
		}
	}
	const task = run();
	const outcome = await awaitBounded(task, LEASE_RETIRE_TIMEOUT_MS);
	if (outcome._tag === 'Settled') {
		return outcome.value;
	}
	void task.then((failures) => failures.forEach(late));
	return entries(stoppedError(`${step} timed out after ${LEASE_RETIRE_TIMEOUT_MS} ms.`));
}

const APP_WAIT_MS = { Activation: 5_000, Brief: 5_000, Target: 20_000, Patient: 60_000, Release: 60_000 } as const;

function pageHidden(state: SessionState): PageHiddenError {
	return new PageHiddenError({ message: BROWSER_PAGE_HIDDEN, visibilityVersion: state.visibilityVersion });
}

function deliveryAuthority(s: SessionState, mode: DeliveryMode) {
	if (s.phase._tag !== 'Active') {
		return { _tag: 'Denied', error: stoppedError(s.phase.reason) } as const;
	}
	switch (mode._tag) {
		case 'HandBack':
			if (!ownsClosure(s, mode.turn, mode.seq)) {
				return { _tag: 'Denied', error: refusedError(STALE_MESSAGE) } as const;
			}
			break;
		case 'ItemsOnly':
			if (s.owner.claim !== mode.job.epoch || !workJobs(s.work).includes(mode.job)) {
				return { _tag: 'Denied', error: refusedError(STALE_MESSAGE) } as const;
			}
			break;
		default: {
			const refused = deliveryRefusal(s, mode.recipient);
			if (refused._tag === 'Error') {
				return { _tag: 'Denied', error: refused.error } as const;
			}
		}
	}
	return { _tag: 'Eligible', owner: s.owner.claim } as const;
}

export function createSessionAuthorityOwner(policy: ResolvedSessionPolicy, devRole: DevRole) {
	const cell = createStateCell(initialSession(sessionConfigFromPolicy(policy, devRole)));
	function steering(): ControlSnapshot['steering'] {
		return projectControl(cell.get()).steering;
	}
	function deliveryOwner(mode: DeliveryMode) {
		return deliveryAuthority(cell.get(), mode);
	}
	function counters(): SessionCounters {
		return sessionCounters(cell.get());
	}
	return { cell, steering, deliveryOwner, counters };
}

type TransactionProposal<A> = {
	readonly value: A;
	readonly commits: readonly StateCommit[];
	readonly afterCommit: readonly (() => void)[];
};

export function createSessionTransaction() {
	const batches = createStateCell<(() => void)[]>([]);
	batches.subscribe(function run(actions) {
		for (const action of actions) {
			invokeObserver('session transaction', action, undefined);
		}
		// EDGE_CASE: The cell keeps its last value, which would hold this batch's closures until the next one.
		actions.length = 0;
	});

	return function transact<A, E>(prepare: () => Result<TransactionProposal<A>, E>): Result<A, E> {
		const prepared = prepare();
		if (prepared.isErr()) {
			return prepared;
		}
		const { value, commits, afterCommit } = prepared.value;
		const notify: (() => void)[] = [];
		for (const commit of commits) {
			const notification = commit();
			if (notification._tag === 'Changed') {
				notify.push(notification.notify);
			}
		}
		notify.push(...afterCommit);
		if (notify.length > 0) {
			batches.set(notify);
		}
		return Result.ok(value);
	};
}

type EvidenceResult = Result<void, RefusedError>;
type EvidenceTask = Promise<EvidenceResult>;
type ClearCompletion =
	| { readonly _tag: 'Settled' | 'Unstarted'; readonly result: EvidenceResult }
	| { readonly _tag: 'Expired'; readonly error: RefusedError; readonly done: EvidenceTask };
const EVIDENCE_TIMEOUT = 'Browser evidence did not settle in time.';
const NO_CLEAR: ClearCompletion = { _tag: 'Unstarted', result: Result.ok() };
type EvidenceDeadline = { readonly _tag: 'Executing' | 'Retiring'; readonly deadline: number };
type ClearTask = {
	readonly done: EvidenceTask;
	readonly wait: Promise<ClearCompletion>;
	readonly resolve: (completion: ClearCompletion) => void;
	readonly deadline: number;
};
type EvidenceClear =
	| { readonly _tag: 'Open' }
	| (ClearTask & { readonly _tag: 'Joining' })
	| (ClearTask & { readonly _tag: 'JoinCancelled'; readonly error: RefusedError })
	| (ClearTask & { readonly _tag: 'Expired' })
	| (ClearTask & EvidenceDeadline & { readonly timer: ReturnType<typeof setTimeout> });
type EvidenceSlot =
	| { readonly _tag: 'Idle'; readonly tail: Promise<void> }
	| ({ readonly tail: Promise<void>; readonly queued: number } & (
			| { readonly _tag: 'Queued' }
			| { readonly _tag: 'Saving'; readonly deadline: number }
	  ));

interface EvidenceIoTracker {
	enqueueObservation(bytes: Uint8Array): void;
	joinPending(): Promise<EvidenceResult>;
	settleAll(): Promise<EvidenceResult>;
	remainingBoundMs(): number;
	waitForClear(): Promise<ClearCompletion>;
	clear(signal: AbortSignal): Promise<EvidenceResult>;
}

type EvidenceEvent =
	| { readonly _tag: 'Start'; readonly slot: ObservationSlot }
	| { readonly _tag: 'Enqueue'; readonly slot: ObservationSlot; readonly done: Promise<void> }
	| {
			readonly _tag: 'Settled';
			readonly slot: ObservationSlot;
			readonly done: Promise<void>;
	  }
	| { readonly _tag: 'JoinClear'; readonly state: Extract<EvidenceClear, { _tag: 'Joining' }> }
	| { readonly _tag: 'ClearReady'; readonly result: EvidenceResult }
	| { readonly _tag: 'ClearExpired' }
	| { readonly _tag: 'CancelClearJoin'; readonly cause: unknown }
	| { readonly _tag: 'ClearDeadline'; readonly phase: EvidenceDeadline }
	| { readonly _tag: 'Cleared'; readonly result: EvidenceResult };

const OBSERVATION_SLOTS = [0, 1, 2] as const;
const EMPTY_EVIDENCE_SLOT: EvidenceSlot = { _tag: 'Idle', tail: Promise.resolve() };

type EvidenceIoParams = {
	readonly evidenceIo: ResolvedEvidenceIo;
	readonly settlement: HostSettlementBudget;
	readonly journal: JournalPublisher;
	readonly projector: TextProjector;
};

export function createEvidenceIoTracker(params: EvidenceIoParams): EvidenceIoTracker {
	const { evidenceIo, settlement, journal, projector } = params;
	const capacity = settlement.operationMs + settlement.retirementMs;
	const slots: Record<ObservationSlot, EvidenceSlot> = {
		0: EMPTY_EVIDENCE_SLOT,
		1: EMPTY_EVIDENCE_SLOT,
		2: EMPTY_EVIDENCE_SLOT
	};
	let nextSlot: ObservationSlot = 0;
	let clearOwner: EvidenceClear = { _tag: 'Open' };

	function transition(event: Extract<EvidenceEvent, { _tag: 'ClearReady' }>): EvidenceResult;
	function transition(event: EvidenceEvent): void;
	function transition(event: EvidenceEvent): EvidenceResult | void {
		switch (event._tag) {
			case 'Enqueue': {
				const slot = slots[event.slot];
				slots[event.slot] =
					slot._tag === 'Idle'
						? { _tag: 'Queued', tail: event.done, queued: 0 }
						: { ...slot, tail: event.done, queued: slot.queued + 1 };
				nextSlot = event.slot === 2 ? 0 : event.slot === 0 ? 1 : 2;
				break;
			}
			case 'Start': {
				const slot = slots[event.slot];
				if (slot._tag === 'Queued') {
					slots[event.slot] = { ...slot, _tag: 'Saving', deadline: performance.now() + capacity };
				}
				break;
			}
			case 'Settled': {
				const slot = slots[event.slot];
				if (slot._tag === 'Saving') {
					slots[event.slot] =
						slot.tail === event.done
							? EMPTY_EVIDENCE_SLOT
							: { _tag: 'Queued', tail: slot.tail, queued: slot.queued - 1 };
				}
				break;
			}
			case 'JoinClear':
				clearOwner = event.state;
				break;
			case 'CancelClearJoin':
				if (clearOwner._tag === 'Joining') {
					const error = projector.projectError(refusedFrom(event.cause));
					clearOwner = { ...clearOwner, _tag: 'JoinCancelled', error };
				}
				break;
			case 'ClearReady':
				return event.result.isOk() && clearOwner._tag === 'JoinCancelled'
					? Result.err(clearOwner.error)
					: event.result;
			case 'ClearDeadline': {
				const before = clearOwner;
				if (before._tag !== 'Joining' && before._tag !== 'Executing') {
					break;
				}
				if (before._tag === 'Executing') {
					clearTimeout(before.timer);
				}
				const { wait, done, resolve } = before;
				const deadline =
					before._tag === 'Executing'
						? Math.min(before.deadline, event.phase.deadline)
						: event.phase.deadline;
				const timer = setTimeout(
					() => transition({ _tag: 'ClearExpired' }),
					Math.max(0, Math.ceil(deadline - performance.now()))
				);
				clearOwner = { ...event.phase, deadline, wait, done, resolve, timer };
				break;
			}
			case 'ClearExpired':
				if (clearOwner._tag === 'Executing' || clearOwner._tag === 'Retiring') {
					const { timer, ...task } = clearOwner;
					clearTimeout(timer);
					clearOwner = { ...task, _tag: 'Expired' };
					task.resolve({ _tag: 'Expired', error: refusedError(EVIDENCE_TIMEOUT), done: task.done });
				}
				break;
			case 'Cleared':
				if (clearOwner._tag === 'Open') {
					break;
				}
				if (clearOwner._tag === 'Executing' || clearOwner._tag === 'Retiring') {
					clearTimeout(clearOwner.timer);
					if (performance.now() >= clearOwner.deadline) {
						transition({ _tag: 'ClearExpired' });
					}
				}
				if (event.result.isOk()) {
					for (const slot of OBSERVATION_SLOTS) {
						slots[slot] = EMPTY_EVIDENCE_SLOT;
					}
					nextSlot = 0;
				}
				if (clearOwner._tag !== 'Expired') {
					const started = clearOwner._tag === 'Executing' || clearOwner._tag === 'Retiring';
					clearOwner.resolve({ _tag: started ? 'Settled' : 'Unstarted', result: event.result });
				}
				clearOwner = { _tag: 'Open' };
				break;
		}
	}

	function enqueueObservation(bytes: Uint8Array): void {
		if (evidenceIo._tag !== 'Tracked' || clearOwner._tag !== 'Open') {
			return;
		}
		const { saveObservation } = evidenceIo;
		const slot = nextSlot;
		const image = new Uint8Array(bytes);
		const done: Promise<void> = slots[slot].tail.then(async function save() {
			transition({ _tag: 'Start', slot });
			const result = await withDeadline(
				settlement.operationMs,
				'Evidence operation timed out.',
				function save(signal) {
					return callHost(() => saveObservation.call(evidenceIo.receiver, slot, image, signal));
				}
			);
			transition({ _tag: 'Settled', slot, done });
			if (result.isErr()) {
				journal.append(
					'observation_save_failed',
					{
						error: projector.projectError(result.error).message.slice(0, 2_048)
					},
					{ _tag: 'Shared' }
				);
			}
		});
		transition({ _tag: 'Enqueue', slot, done });
	}

	function writeBound(): number {
		const now = performance.now();
		let max = 0;
		for (const key of OBSERVATION_SLOTS) {
			const slot = slots[key];
			if (slot._tag !== 'Idle') {
				const remaining = slot._tag === 'Saving' ? Math.max(0, slot.deadline - now) : capacity;
				max = Math.max(max, remaining + slot.queued * capacity);
			}
		}
		return max;
	}

	function clearBoundMs(): number {
		if (clearOwner._tag === 'Open') {
			return 0;
		}
		return Math.max(0, clearOwner.deadline + (clearOwner._tag === 'Joining' ? capacity : 0) - performance.now());
	}

	function remainingBoundMs(): number {
		return Math.max(writeBound(), clearBoundMs());
	}

	async function join(
		bound: { readonly _tag: 'Until'; readonly ms: number } | { readonly _tag: 'Settlement' },
		includeClear: 'Writes' | 'All'
	): EvidenceTask {
		const writes = Promise.all(OBSERVATION_SLOTS.map((slot) => slots[slot].tail));
		// EDGE_CASE: A screenshot that failed to save is only left out of the receipt; a failed clear is reported.
		const cleared =
			includeClear === 'All' && clearOwner._tag !== 'Open' ? clearOwner.done : Promise.resolve(Result.ok());
		const all = writes.then(() => cleared);
		const joined =
			bound._tag === 'Until' ? await awaitBounded(all, bound.ms) : { _tag: 'Settled' as const, value: await all };
		return joined._tag === 'Settled' ? joined.value : evidenceWaitFailure(joined);
	}

	function joinPending(): EvidenceTask {
		return join({ _tag: 'Until', ms: remainingBoundMs() }, 'All');
	}

	function clear(signal: AbortSignal): EvidenceTask {
		if (evidenceIo._tag === 'None') {
			return Promise.resolve(Result.ok());
		}
		if (clearOwner._tag !== 'Open') {
			return Promise.resolve(Result.err(refusedError('Browser evidence is already being cleared.')));
		}
		const { clearEvidence, receiver } = evidenceIo;
		const bound = writeBound();
		const wait = Promise.withResolvers<ClearCompletion>();
		function cancelJoin(): void {
			transition({ _tag: 'CancelClearJoin', cause: signal.reason });
		}
		const done = join({ _tag: 'Until', ms: bound }, 'Writes').then(async function clearAfter(prepared) {
			signal.removeEventListener('abort', cancelJoin);
			const admitted = transition({ _tag: 'ClearReady', result: prepared });
			const result = admitted.isErr()
				? admitted
				: await withEvidenceDeadline(
						settlement,
						signal,
						'Evidence operation timed out.',
						(phase) => transition({ _tag: 'ClearDeadline', phase }),
						(active) => callHost(() => clearEvidence.call(receiver, active))
					);
			transition({ _tag: 'Cleared', result });
			return result;
		});
		transition({
			_tag: 'JoinClear',
			state: {
				_tag: 'Joining',
				wait: wait.promise,
				done,
				resolve: wait.resolve,
				deadline: performance.now() + bound
			}
		});
		const active = checkCancel(asSignal(signal), 'Write');
		if (active.isErr()) {
			transition({ _tag: 'CancelClearJoin', cause: active.error.cause });
		} else {
			signal.addEventListener('abort', cancelJoin, { once: true });
		}
		return wait.promise.then((completion) =>
			completion._tag === 'Expired' ? Result.err(completion.error) : completion.result
		);
	}

	function settleAll(): EvidenceTask {
		return join({ _tag: 'Settlement' }, 'All');
	}

	function waitForClear(): Promise<ClearCompletion> {
		return clearOwner._tag === 'Open' ? Promise.resolve(NO_CLEAR) : clearOwner.wait;
	}

	return { enqueueObservation, joinPending, clear, settleAll, remainingBoundMs, waitForClear };
}

function evidenceWaitFailure(outcome: Exclude<Bounded<EvidenceResult>, { _tag: 'Settled' }>): EvidenceResult {
	return Result.err(outcome._tag === 'TimedOut' ? refusedError(EVIDENCE_TIMEOUT) : refusedFrom(outcome.cause));
}

async function withDeadline<A>(ms: number, reason: string, work: (signal: AbortSignal) => Promise<A>): Promise<A> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(reason), ms);
	try {
		return await work(controller.signal);
	} finally {
		clearTimeout(timer);
	}
}

function withEvidenceDeadline<A>(
	settlement: HostSettlementBudget,
	owner: AbortSignal,
	reason: string,
	transition: (phase: EvidenceDeadline) => void,
	work: (signal: AbortSignal) => Promise<A>
): Promise<A> {
	const { operationMs, retirementMs } = settlement;
	return withDeadline(operationMs, reason, async function run(timeout) {
		const signal = signalOf(asSignal(owner), timeout);
		function retire(): void {
			transition({ _tag: 'Retiring', deadline: performance.now() + retirementMs });
		}
		signal.addEventListener('abort', retire, { once: true });
		try {
			transition({ _tag: 'Executing', deadline: performance.now() + operationMs + retirementMs });
			return await work(signal);
		} finally {
			signal.removeEventListener('abort', retire);
		}
	});
}

const IDLE_SETTLEMENT = { _tag: 'Idle' } as const;
const DISMISS = { _tag: 'Dismiss' } as const;
const SHARED: AccountingAttribution = { _tag: 'Shared' };
const ENDED: DoneReply = { _tag: 'Done', output: STALE_MESSAGE };
const DESIGN_RELOAD_TIMEOUT_MS = 60_000;
const DESIGN_RELOAD_TIMEOUT = 'The Design preview did not load within 60 seconds.';

function isTurnEnded({ phase }: SessionState, error: CallError): boolean {
	const cause = commandCause(error);
	return (
		phase._tag === 'Active' &&
		cause._tag === 'Refused' &&
		cause.message === STALE_MESSAGE &&
		extractCleanupFailure(error)._tag === 'None'
	);
}

function isInterrupt(error: BrowserError): boolean {
	const { _tag } = commandCause(error);
	return _tag === 'Aborted' || _tag === 'Stopped';
}

const HANDED_TO_USER: DoneReply = {
	_tag: 'Done',
	output: 'Control handed to the user. Stop calling browser tools and wait; you will get a new message with the updated page when they hand control back.'
};
const HEADED_SWITCH_OUTPUT =
	'Browser switched to headed mode for manual sign-in. Wait for the user to finish signing in, then call browser_act with { "steps": [{ "action": "session_mode", "mode": "headless" }] }.';
const HEADLESS_SWITCH_OUTPUT = 'Browser returned to headless mode.';
const PROMPT_HEADING =
	'Browser action opened a user prompt. Answer it with browser_act { "steps": [{ "action": "dialog", "decision": "accept" | "dismiss" }] } before any other browser action.';
const OBSERVE_COMMAND: Command = { _tag: 'ReadObserve', clip: { _tag: 'None' } };
const AGENT_INTENT = {
	Ask: 'Ask',
	Commit: 'Commit',
	Observe: 'Read',
	ResolvePrompt: 'Resolve',
	Invalid: 'Write',
	Write: 'Write',
	SwitchMode: 'Write'
} as const satisfies Record<AdmissionKind, AgentIntent<Command>['_tag']>;
const EMPTY_REPLY: DoneReply = { _tag: 'Done', output: '' };

type SessionControllerDeps = {
	readonly policy: ResolvedSessionPolicy;
	readonly plan: ToolPlan;
	readonly page: PageController;
	readonly cast: CastController;
	readonly commands: CommandExecutor;
	readonly privacy: PrivacyVault;
	readonly textProjector: TextProjector;
	readonly authority: ReturnType<typeof createSessionAuthorityOwner>;
	readonly journal: JournalPublisher;
	readonly appTarget: Pick<AppTargetHost, 'current' | 'subscribe' | 'retarget'>;
	readonly replacement: ReplacementSupport;
	readonly cleanupStack: CleanupStack;
	readonly cleanupReporter: CleanupReporter;
	readonly binding: DriverBinding;
	readonly nextCallId: () => string;
};

type SettledWorker<A> = {
	readonly result: Result<A, CallError>;
	readonly progress: CommandProgress;
};
type ExitResult = Result<PromptSettlement, CallError>;
type JobLifecycle = {
	readonly caller:
		| { readonly _tag: 'Caller'; readonly detach: () => void }
		| { readonly _tag: 'Session' }
		| { readonly _tag: 'Retiring' };
	readonly worker:
		| { readonly _tag: 'Running' }
		| { readonly _tag: 'PreparingEvidence' | 'Publishing'; readonly deadline: number }
		| { readonly _tag: 'Settled'; readonly exit: ExitResult };
	readonly prompt: { readonly _tag: 'Pending' } | { readonly _tag: 'Prompted'; readonly presented: PresentedPrompt };
};

type JobEvent =
	| { readonly _tag: 'Present'; readonly presented: PresentedPrompt }
	| { readonly _tag: 'Retain' }
	| { readonly _tag: 'PrepareEvidence' | 'Publish'; readonly deadline: number }
	| { readonly _tag: 'Interrupt'; readonly cause: unknown }
	| { readonly _tag: 'Retire' }
	| { readonly _tag: 'Exit'; readonly exit: ExitResult };

type JobRecord = {
	readonly job: JobClaim;
	readonly call: AdmittedCall;
	readonly lifecycle: StateCell<JobLifecycle>;
	readonly transition: (event: JobEvent) => void;
	readonly deliveryStack: CleanupStack;
	readonly commit: { readonly _tag: 'None' } | { readonly _tag: 'Commit'; readonly identity: CommitIdentity };
	readonly gate: ControlledWriteGate;
	readonly target: CapturedTarget;
	// EDGE_CASE: A takeover or turn end drains the job without aborting its signal.
	readonly displaced: AbortController;
};

type PromptPredecessors = {
	readonly predecessors: readonly JobRecord[];
	readonly completed: readonly ExitResult[];
};
type CapturedTarget = { readonly _tag: 'None' } | { readonly _tag: 'Target'; readonly value: WriteTarget };
type CapturedPrompt = { readonly handle: PhysicalPrompt; readonly target: CapturedTarget };
type PhysicalOpening = CapturedPrompt & { readonly epoch: OwnerId } & (
		| { readonly _tag: 'Open' }
		| { readonly _tag: 'Dispatching'; readonly deadline: number }
		| { readonly _tag: 'Retiring'; readonly deadline: number }
	);
type DrainSide = { readonly _tag: 'Both' | 'Agent' } | { readonly _tag: 'Before'; readonly before: OwnerId };
type AppliedTransition = Extract<SessionTransitionResult, { _tag: 'Changed' | 'Accepted' }>;
type DeliveryWitness =
	| { readonly _tag: 'NoDocument' }
	| { readonly _tag: 'Diagnostics'; readonly prefix: DiagnosticPrefix }
	| ({ readonly _tag: 'Sample' } & Pick<AdaptiveObservation, 'document' | 'publication'>);

function turnOf(state: SessionState): AdmittedCall['turn'] {
	return state.lastTurn._tag === 'None'
		? { _tag: 'Unactivated' }
		: { _tag: 'Activated', order: state.lastTurn.order };
}

function isDisplaced(s: SessionState, job: JobClaim): boolean {
	return s.phase._tag !== 'Active' || !ownsJob(s.owner, job);
}

function toExit(result: Result<WorkerReply, CallError>): ExitResult {
	return result.isErr()
		? result
		: Result.ok(result.value._tag === 'Report' ? { _tag: 'Report', reply: result.value.reply } : IDLE_SETTLEMENT);
}

function normalizeDispatchInput<Raw>(
	raw: Raw,
	optionalScreenshot: 'OmitUndefined' | 'Strict'
): Result<RawToolInput, RefusedError> {
	const path = new Set<object>();
	function record(): Record<string, JsonValue> {
		return Object.create(null);
	}
	function reject(): never {
		throw new TypeError(INPUT_ERROR);
	}
	function normalize<Value>(value: Value, screenshot: typeof optionalScreenshot = 'Strict'): JsonValue {
		if (value === null) {
			return null;
		}
		if (isString(value) || isBoolean(value) || isFiniteNumber(value)) {
			return value;
		}
		if (!isObject(value) || types.isProxy(value) || path.has(value)) {
			return reject();
		}
		const output = isList(value)
			? { _tag: 'Array' as const, data: new Array<JsonValue>(), length: value.length }
			: { _tag: 'Record' as const, data: record() };
		if (output._tag === 'Record') {
			const prototype: object | null = Object.getPrototypeOf(value);
			if (prototype !== null && (types.isProxy(prototype) || Object.getPrototypeOf(prototype) !== null)) {
				return reject();
			}
		}
		path.add(value);
		for (const key of Reflect.ownKeys(value)) {
			if (output._tag === 'Array' && key === 'length') {
				continue;
			}
			const field = Object.getOwnPropertyDescriptor(value, key);
			if (!isString(key) || !field?.enumerable || !('value' in field)) {
				return reject();
			}
			if (
				output._tag === 'Record' &&
				screenshot === 'OmitUndefined' &&
				key === 'screenshot' &&
				field.value === undefined
			) {
				continue;
			}
			const data = normalize(field.value);
			if (output._tag === 'Array') {
				if (key !== String(output.data.length)) {
					return reject();
				}
				output.data.push(data);
			} else {
				output.data[key] = data;
			}
		}
		path.delete(value);
		return output._tag === 'Array' && output.data.length !== output.length ? reject() : output.data;
	}
	return Result.try({
		try: () => (raw === undefined ? undefined : normalize(raw, optionalScreenshot)),
		catch: () => refusedError(INPUT_ERROR)
	});
}

export function createSessionController(deps: SessionControllerDeps) {
	const {
		policy,
		plan,
		page,
		cast,
		journal,
		privacy,
		textProjector,
		appTarget,
		binding,
		replacement,
		cleanupStack,
		cleanupReporter
	} = deps;
	const { cell } = deps.authority;
	const reader: { get(this: void): SessionState } = cell;
	const getState = reader.get;
	const transact = createSessionTransaction();
	const lane = createLaneMutex();
	const movement = createLaneMutex();
	const sessionAbort = new AbortController();
	const lifetime = asSignal(sessionAbort.signal);
	const jobs = new Map<number, JobRecord>();
	const openings = new Map<number, PhysicalOpening>();
	const taskUpdates = createStateCell(0);
	function taskChanged(): void {
		taskUpdates.update((version) => version + 1);
	}
	const unsubscribeTasks = cell.subscribe(function changed(s) {
		for (const { job, gate, displaced } of jobs.values()) {
			if (isDisplaced(s, job)) {
				displaced.abort();
				// EDGE_CASE: A takeover or turn end drains an accepted write, so only this abort stops its remaining steps.
				gate.stopWrite(s.phase._tag === 'Active' ? STALE_MESSAGE : s.phase.reason);
			}
		}
		taskChanged();
	});
	type CloseResult = Result<void, CleanupFailedError>;
	const recordedCleanup = new WeakSet<CleanupStepFailure>();
	const closeFailures: CleanupStepFailure[] = [];
	type CloseReport = {
		readonly notification: 'ReturnOnly' | 'Requested' | 'Notified';
	} & ({ readonly _tag: 'Collecting' } | { readonly _tag: 'Settled'; readonly result: CloseResult });
	let closeReport: CloseReport = {
		_tag: 'Collecting',
		notification: 'ReturnOnly'
	};

	function transitionCloseReport(event: { _tag: 'Notify' } | { _tag: 'Settle'; result: CloseResult }): void {
		if (event._tag === 'Notify') {
			if (closeReport.notification === 'ReturnOnly') {
				closeReport = { ...closeReport, notification: 'Requested' };
			}
		} else {
			closeReport = { _tag: 'Settled', result: event.result, notification: closeReport.notification };
		}
		if (closeReport._tag === 'Settled' && closeReport.notification === 'Requested') {
			const { result } = closeReport;
			closeReport = { ...closeReport, notification: 'Notified' };
			if (result.isErr()) {
				reportCleanupError(cleanupReporter, result.error);
			}
		}
	}

	function recordCleanup(...failures: readonly CleanupStepFailure[]): void {
		for (const failure of failures) {
			if (recordedCleanup.has(failure)) {
				continue;
			}
			recordedCleanup.add(failure);
			const kept = textProjector.projectError(
				new CleanupFailedError({ message: failure.error.message, failures: [failure] })
			);
			closeFailures.push(...kept.failures);
			if (closeReport._tag === 'Settled') {
				reportCleanupError(cleanupReporter, kept);
			}
		}
	}
	async function closeDelivery(stack: CleanupStack): Promise<CleanupAttachment> {
		const result = await stack.close();
		accountResult(result);
		return attachmentOf(result);
	}

	function accountResult<A>(result: Result<A, CallError>): void {
		if (result.isErr()) {
			recordCleanup(...cleanupFailures(extractCleanupFailure(result.error)));
		}
	}
	let lastJobId = 0;
	let unadmittedId = 0;
	let clockTimer:
		| { _tag: 'Idle' }
		| { _tag: 'Armed'; readonly demand: ClockDemand; readonly timer: ReturnType<typeof setTimeout> } = {
		_tag: 'Idle'
	};
	const completion = policy.completion;
	const evidence = createEvidenceIoTracker({
		evidenceIo: completion._tag === 'Enabled' ? completion.evidenceIo : { _tag: 'None' },
		settlement: completion._tag === 'Enabled' ? completion.settlement : { operationMs: 0, retirementMs: 0 },
		journal,
		projector: textProjector
	});
	async function watchState<A>(
		cancel: WaitCancel,
		crossed: (state: SessionState) => boolean,
		phase: AbortPhase,
		run: (
			state: Promise<Result<SessionState, AbortedError>>,
			stop: AbortController,
			linked: WaitCancel
		) => Promise<A>
	): Promise<A> {
		const stop = new AbortController();
		const linked = asSignal(signalOf(cancel, stop.signal));
		const state = cell.waitUntil(crossed, linked, phase);
		try {
			return await run(state, stop, linked);
		} finally {
			stop.abort();
			await state;
		}
	}

	function orState<A>(
		cancel: WaitCancel,
		crossed: (state: SessionState) => boolean,
		run: (cancel: WaitCancel) => Promise<A>,
		phase: AbortPhase = 'Read'
	) {
		return watchState(cancel, crossed, phase, async function race(state, _stop, linked) {
			const work = run(linked);
			const winner = await Promise.race([
				work.then((value) => ({ _tag: 'Work', value }) as const),
				state.then((result) => ({ _tag: 'State', result }) as const)
			]);
			return { winner, work };
		});
	}

	function fenced<A>(
		cancel: WaitCancel,
		crossed: (state: SessionState) => boolean,
		run: (cancel: WaitCancel) => Promise<A>
	): Promise<A> {
		return watchState(cancel, crossed, 'Read', function join(state, stop, linked) {
			void state.then(function changed(result) {
				if (result.isOk()) {
					stop.abort(STALE_MESSAGE);
				}
			});
			return run(linked);
		});
	}

	const stepLimit = refusedError(
		policy.accounting._tag === 'Scoped'
			? `This session reached its browser step limit. ${NO_MORE_STEPS}`
			: completion._tag === 'Enabled'
				? `The browser-use step limit was exceeded. Submit the result now with ${completion.descriptor.toolId}.`
				: NO_MORE_STEPS
	);
	const snapshotLimit = refusedError(SNAPSHOT_ERROR);

	function transitionClock(demand: ReturnType<typeof clockOf>): void {
		if (clockTimer._tag === 'Armed') {
			if (
				demand._tag === 'Clock' &&
				clockTimer.demand.id === demand.clock.id &&
				clockTimer.demand.deadline === demand.clock.deadline
			) {
				return;
			}
			clearTimeout(clockTimer.timer);
		}
		if (demand._tag === 'None') {
			clockTimer = { _tag: 'Idle' };
			return;
		}
		const { clock } = demand;
		const timer = setTimeout(
			function fire() {
				if (clockTimer._tag === 'Armed' && clockTimer.timer === timer) {
					apply({ _tag: 'Expired', clock: clockTimer.demand });
				}
			},
			Math.max(0, clock.deadline - performance.now())
		);
		clockTimer = { _tag: 'Armed', demand: clock, timer };
	}

	function directivesOf(directives: readonly SessionDirective[]): (() => void)[] {
		return directives.map(
			(directive) =>
				function run() {
					switch (directive._tag) {
						case 'PresentPrompt': {
							const record = presence(jobs, directive.jobId);
							if (record._tag === 'Present') {
								record.value.transition({ _tag: 'Present', presented: directive.presented });
							}
							break;
						}
						case 'RevokeGrant':
							page.revokeRemoteGrant(directive.grant);
							break;
						case 'DismissPhysicalPrompt':
							retireOpening(directive.openingId);
							break;
					}
				}
		);
	}

	function prepareTransition(
		event: SessionEvent,
		slot: PageSlotView
	): Result<TransactionProposal<AppliedTransition>, CallError> {
		const current = getState();
		const commits: StateCommit[] = [];
		if (event._tag === 'OpenPrompt') {
			const actor = promptActor(current.work);
			if (actor._tag === 'Actor' && activePromptJob(actor.job)._tag === 'Absent') {
				return Result.err(refusedError(NO_PROMPT_MESSAGE));
			}
		}
		if (event._tag === 'Publish') {
			const record = presence(jobs, event.job.jobId);
			if (
				record._tag !== 'Present' ||
				record.value.commit._tag !== 'Commit' ||
				!matchesCommit(record.value.commit.identity, event.product.identity) ||
				record.value.lifecycle.get().caller._tag === 'Retiring'
			) {
				return Result.err(refusedError(STALE_MESSAGE));
			}
			if (completion._tag === 'Enabled') {
				const { operationMs, retirementMs } = completion.settlement;
				const deadline = performance.now() + evidence.remainingBoundMs() + operationMs + retirementMs;
				commits.push(function claimPublication() {
					record.value.transition({ _tag: 'Publish', deadline });
					return { _tag: 'Unchanged' };
				});
			}
		}
		const result = reduceSession(current, event, slot, performance.now());
		if (result._tag === 'Refused' || result._tag === 'Superseded') {
			return Result.err(result._tag === 'Refused' ? result.error : refusedError(STALE_MESSAGE));
		}
		return Result.ok({
			value: result,
			commits: [...commits, cell.stageSet(result.next)],
			afterCommit: directivesOf(result.directives)
		});
	}

	function apply(event: SessionEvent): Result<AppliedTransition, CallError> {
		return transact(function prepare() {
			return prepareTransition(event, page.witness());
		});
	}

	function commitRemoteInstall(
		event: Parameters<CommitRemoteInstall>[0],
		ready: Parameters<CommitRemoteInstall>[1],
		commitPage: StateCommit
	): 'Applied' | 'Superseded' {
		const result = transact(function prepare() {
			const proposal = prepareTransition(event, ready);
			if (proposal.isErr()) {
				return proposal;
			}
			return Result.ok({ ...proposal.value, commits: [...proposal.value.commits, commitPage] });
		});
		return result.isOk() ? 'Applied' : 'Superseded';
	}

	function send(event: SessionEvent): Result<SessionState, CallError> {
		return apply(event).map((result) => result.next);
	}

	function liveCheck(expected: OwnerId): Result<SessionState, StoppedError | RefusedError> {
		const s = getState();
		return s.phase._tag !== 'Active'
			? Result.err(stoppedError(s.phase.reason))
			: s.owner.claim !== expected
				? Result.err(refusedError(STALE_MESSAGE))
				: Result.ok(s);
	}

	// EDGE_CASE: As in the reference harness, work a session stop overtakes answers the stop. A cleanup's own failure stays, and so does
	// what a lost browser answered before that stop interrupted it.
	function orStopped<A, E extends BrowserError>(result: Result<A, E>): Result<A, E | StoppedError> {
		const { phase } = getState();
		return phase._tag === 'Active' ||
			(result.isErr() && extractCleanupFailure(result.error)._tag === 'Failed') ||
			(binding.current()._tag === 'Terminated' && (result.isOk() || !isInterrupt(result.error)))
			? result
			: Result.err(stoppedError(phase.reason));
	}

	function activePromptJob(job: JobClaim): Presence<JobRecord> {
		const record = presence(jobs, job.jobId);
		if (record._tag === 'Present' && record.value.job === job) {
			const { caller, worker } = record.value.lifecycle.get();
			if (caller._tag !== 'Retiring' && worker._tag === 'Running') {
				return record;
			}
		}
		return { _tag: 'Absent' };
	}

	function eligibleOpening(job: JobClaim, s: SessionState) {
		const record = activePromptJob(job);
		return record._tag === 'Present' && canPrepare(s, job) && isOpenPrompt(s.work)
			? { _tag: 'Open' as const, work: s.work, record: record.value }
			: { _tag: 'None' as const };
	}

	function openPromptFor(job: JobClaim, s: SessionState): PromptLookup {
		const eligible = eligibleOpening(job, s);
		if (eligible._tag === 'Open' && eligible.work.opening.by === job.by) {
			const { openingId, prompt } = eligible.work.opening;
			return { _tag: 'Open', openingId, prompt };
		}
		return { _tag: 'None' };
	}

	function captureTarget(slot: PageSlotView): CapturedTarget {
		if (slot._tag === 'Ready') {
			const target = page.resolveWriteTarget(slot.document);
			if (target.isOk()) {
				return { _tag: 'Target', value: target.value };
			}
		}
		return { _tag: 'None' };
	}

	type OpeningEvent =
		| { readonly _tag: 'Register'; readonly physical: CapturedPrompt; readonly epoch: OwnerId }
		| { readonly _tag: 'Dispatch'; readonly current: PhysicalOpening }
		| { readonly _tag: 'Retire'; readonly current: PhysicalOpening }
		| {
				readonly _tag: 'Settled';
				readonly current: PhysicalOpening;
				readonly next: 'Reopen' | 'Remove';
		  };

	function transitionOpening(id: number, event: OpeningEvent): StateNotification {
		switch (event._tag) {
			case 'Register':
				openings.set(id, { ...event.physical, _tag: 'Open', epoch: event.epoch });
				break;
			case 'Dispatch':
				openings.set(id, {
					...event.current,
					_tag: 'Dispatching',
					deadline: performance.now() + WRITE_ORDINARY_DEADLINE_MS + LEASE_RETIRE_TIMEOUT_MS
				});
				break;
			case 'Retire':
				openings.set(id, {
					...event.current,
					_tag: 'Retiring',
					deadline: performance.now() + PROMPT_DISMISS_TIMEOUT_MS + LEASE_RETIRE_TIMEOUT_MS
				});
				break;
			case 'Settled':
				if (event.next === 'Reopen') {
					const { handle, target, epoch } = event.current;
					openings.set(id, { _tag: 'Open', handle, target, epoch });
				} else {
					openings.delete(id);
				}
				break;
		}
		return { _tag: 'Changed', notify: taskChanged };
	}

	function observeOpening(id: number, cancel: WaitCancel): Promise<Result<number, AbortedError>> {
		return taskUpdates.waitUntil(() => presence(openings, id)._tag === 'Absent', cancel, 'Shutdown');
	}

	function receivePrompt(handle: PhysicalPrompt): void {
		for (const physical of openings.values()) {
			if (samePrompt(physical.handle.prompt, handle.prompt)) {
				return;
			}
		}
		const { prompt } = handle;
		const slot = page.witness();
		const physical: CapturedPrompt = {
			handle,
			target:
				slot._tag === 'Ready' && slot.document.generation === prompt.generation
					? captureTarget(slot)
					: { _tag: 'None' }
		};
		const epoch = getState().owner.claim;
		const result = transact(function prepare() {
			return prepareTransition({ _tag: 'OpenPrompt', prompt }, slot).andThen(function opened(proposal) {
				const { value } = proposal;
				if (value._tag !== 'Changed' || value.opening._tag !== 'Opened') {
					return Result.err(refusedError(NO_PROMPT_MESSAGE));
				}
				const { openingId } = value.opening;
				return Result.ok({
					value: openingId,
					commits: [
						() => transitionOpening(openingId, { _tag: 'Register', physical, epoch }),
						...proposal.commits
					],
					afterCommit: proposal.afterCommit
				});
			});
		});
		if (result.isErr()) {
			const id = --unadmittedId;
			applyOpening(id, { _tag: 'Register', physical, epoch });
			retireOpening(id);
			return;
		}
		journal.append(
			'user_prompt_opened',
			{
				promptType: prompt.kind,
				message: prompt.message,
				hasDefaultValue: prompt.defaultValue.length > 0
			},
			SHARED
		);
		if (handle.retirement._tag === 'Watch') {
			void handle.retirement.done.then(function retired() {
				apply({ _tag: 'RetirePrompt', prompt });
			});
		}
	}

	async function physicalDispatch(
		physical: CapturedPrompt,
		decision: PromptDecision,
		bound: number
	): Promise<{ outcome: PromptDispatchOutcome; cleanup: CleanupAttachment }> {
		const operation = physical.handle.dispatch(decision);
		const settled = await awaitBounded(operation, bound);
		const result =
			settled._tag === 'Settled'
				? settled.value
				: Result.err(
						settled._tag === 'TimedOut'
							? refusedError('The browser prompt did not settle in time.')
							: writeDefect(settled.cause)
					);
		const outcome = result.isOk() ? result.value : ({ _tag: 'FailedAfterDispatch', error: result.error } as const);
		if (outcome._tag !== 'FailedAfterDispatch') {
			return { outcome, cleanup: NONE_CLEANUP };
		}
		const retirement =
			physical.target._tag === 'Target'
				? await retirePromptLease('retire prompt lease', physical.target.value)
				: ({ _tag: 'Unproven', cleanup: NONE_CLEANUP } as const);
		if (settled._tag === 'TimedOut' && retirement._tag === 'Unproven') {
			await operation;
		}
		return { outcome, cleanup: retirement._tag === 'Proven' ? NONE_CLEANUP : retirement.cleanup };
	}

	type PromptRetirement =
		| { readonly _tag: 'Proven' }
		| { readonly _tag: 'Unproven'; readonly cleanup: CleanupAttachment };

	async function retirePromptLease(step: string, target: WriteTarget): Promise<PromptRetirement> {
		const failures = await clean(step, () => page.retireLease(target), recordCleanup);
		recordCleanup(...failures);
		const cleanup = cleanupOf(failures);
		return cleanup._tag === 'None' ? { _tag: 'Proven' } : { _tag: 'Unproven', cleanup };
	}

	function applyOpening(id: number, event: OpeningEvent): void {
		transact(() => Result.ok({ value: undefined, commits: [() => transitionOpening(id, event)], afterCommit: [] }));
	}

	function retireOpening(id: number): void {
		const found = presence(openings, id);
		if (found._tag === 'Present' && found.value._tag === 'Open') {
			const current = found.value;
			applyOpening(id, { _tag: 'Retire', current });
			void dismiss(current);
		}
		async function dismiss(current: PhysicalOpening): Promise<void> {
			const { outcome } = await physicalDispatch(current, DISMISS, PROMPT_DISMISS_TIMEOUT_MS);
			if (outcome._tag !== 'Consumed') {
				const { error } = outcome;
				recordCleanup({ kind: 'Error', step: 'dismiss prompt', error });
				if (outcome._tag === 'NotDispatched' && current.target._tag === 'Target') {
					await retirePromptLease('retire dismissed prompt lease', current.target.value);
				}
			}
			applyOpening(id, { _tag: 'Settled', current, next: 'Remove' });
		}
	}

	type OpeningFailure =
		| { readonly _tag: 'Retained' | 'Cancelled' | 'Failed'; readonly error: CallError }
		| { readonly _tag: 'FailedAfterDispatch'; readonly error: CallError; readonly cleanup: CleanupAttachment };

	type OpeningAnswer = { readonly _tag: 'Answered'; readonly task: PromptPredecessors } | OpeningFailure;

	function presentOpeningFailure(failure: OpeningFailure, gate: ControlledWriteGate): CallError {
		return failure._tag === 'FailedAfterDispatch'
			? finishFailure(failure.error, gate.progress(), failure.cleanup, 'Refresh')
			: failure.error;
	}

	async function resolveOpening(
		job: JobClaim,
		openingId: number,
		decision: PromptDecision,
		nextPrompt: NextPrompt
	): Promise<OpeningAnswer> {
		function retained(s: SessionState): 'Retained' | 'Failed' {
			const eligible = eligibleOpening(job, s);
			return eligible._tag === 'Open' && eligible.work.opening.openingId === openingId ? 'Retained' : 'Failed';
		}
		const started = transact(function prepare() {
			const eligible = eligibleOpening(job, getState());
			const physical = presence(openings, openingId);
			if (
				eligible._tag !== 'Open' ||
				eligible.work.opening.openingId !== openingId ||
				physical._tag !== 'Present' ||
				physical.value._tag !== 'Open'
			) {
				return Result.err(refusedError(NO_PROMPT_MESSAGE));
			}
			const { work, record } = eligible;
			if (decision._tag === 'Accept' && decision.input._tag === 'Text' && work.opening.prompt.kind !== 'prompt') {
				return Result.err(refusedError('promptText is allowed only for a text prompt.'));
			}
			const next = prepareTransition({ _tag: 'Resolve', resolver: job, openingId, nextPrompt }, page.witness());
			if (next.isErr()) {
				return Result.err(next.error);
			}
			const predecessors: JobRecord[] = [];
			for (const predecessor of work.jobs) {
				if (predecessor === job || (predecessor.access === 'Resolve' && predecessor.openingId === openingId)) {
					continue;
				}
				const record = presence(jobs, predecessor.jobId);
				if (record._tag !== 'Present') {
					return Result.err(writeDefect('Missing predecessor for prompt settlement.'));
				}
				predecessors.push(record.value);
			}
			const task = { predecessors, completed: work.completed };
			const captured = physical.value;
			return Result.ok({
				value: { task, physical: captured, gate: record.gate },
				commits: [
					() => transitionOpening(openingId, { _tag: 'Dispatch', current: captured }),
					...next.value.commits
				],
				afterCommit: next.value.afterCommit
			});
		});
		if (started.isErr()) {
			const physical = presence(openings, openingId);
			const tag = physical._tag === 'Present' && physical.value._tag === 'Open' ? retained(getState()) : 'Failed';
			return { _tag: tag, error: started.error };
		}
		const { physical, gate } = started.value;
		// EDGE_CASE: Transaction notifications can cancel the resolver before the physical submission.
		const active = checkCancel(asSignal(gate.signal), 'Write').andThen(() =>
			canPrepare(getState(), job) ? Result.ok() : Result.err(refusedError(STALE_MESSAGE))
		);
		const { outcome, cleanup } = active.isErr()
			? { outcome: { _tag: 'NotDispatched', error: active.error } as const, cleanup: NONE_CLEANUP }
			: await physicalDispatch(physical, decision, WRITE_ORDINARY_DEADLINE_MS);
		const answered = transact(function prepare() {
			const next = prepareTransition(
				{ _tag: 'Answered', openingId, resolverId: job.jobId, outcome },
				page.witness()
			);
			const disposition =
				outcome._tag === 'NotDispatched'
					? retained(next.isOk() ? next.value.value.next : getState()) === 'Retained'
						? 'Reopen'
						: 'Retire'
					: 'Remove';
			function settle() {
				return transitionOpening(openingId, {
					_tag: 'Settled',
					current: physical,
					next: disposition === 'Remove' ? 'Remove' : 'Reopen'
				});
			}
			function retire() {
				if (apply({ _tag: 'RetirePrompt', prompt: physical.handle.prompt }).isErr()) {
					retireOpening(openingId);
				}
			}
			return Result.ok({
				value: { disposition, transition: next.isOk() ? 'Answered' : 'Stale' } as const,
				commits: next.isOk() ? [settle, ...next.value.commits] : [settle],
				afterCommit: [
					...(next.isOk() ? next.value.afterCommit : []),
					...(disposition === 'Retire' ? [retire] : [])
				]
			});
		}).unwrap();
		if (outcome._tag === 'FailedAfterDispatch') {
			return { ...outcome, cleanup };
		}
		if (outcome._tag === 'NotDispatched') {
			return {
				_tag:
					answered.disposition === 'Reopen'
						? 'Retained'
						: active.isErr() && active.error._tag === 'Aborted'
							? 'Cancelled'
							: 'Failed',
				error: outcome.error
			};
		}
		if (answered.transition === 'Answered') {
			journal.append(
				decision._tag === 'Accept' ? 'user_prompt_accept' : 'user_prompt_dismiss',
				{
					promptType: physical.handle.prompt.kind,
					url: physical.handle.prompt.address
				},
				job.attribution
			);
		}
		return { _tag: 'Answered', task: started.value.task };
	}

	function dismissedBeforeUnload(decision: PromptDecision, prompt: Prompt): 'Yes' | 'No' {
		return decision._tag === 'Dismiss' && prompt.kind === 'beforeunload' ? 'Yes' : 'No';
	}

	function matchesCommit(a: CommitIdentity, b: CommitIdentity): boolean {
		return a.callId === b.callId && a.turn === b.turn && a.status === b.status;
	}

	function commitDelivery(
		mode: DeliveryMode,
		content: DeliveryContent,
		witness: DeliveryWitness
	): Result<AcceptedProjection, CallError> {
		return transact(function prepare() {
			const s = getState();
			const authority = deliveryAuthority(s, mode);
			if (authority._tag === 'Denied') {
				return Result.err(authority.error);
			}
			const slot = page.witness();
			const commits: StateCommit[] = [];
			const effects: (() => void)[] = [];
			let projection: AcceptedProjection = { _tag: 'None' };
			if (mode._tag !== 'HandBack') {
				const job = mode._tag === 'ItemsOnly' ? mode.job : mode.recipient;
				const record = presence(jobs, job.jobId);
				if (record._tag !== 'Present' || record.value.job !== job) {
					return Result.err(refusedError(STALE_MESSAGE));
				}
				if (mode._tag !== 'ItemsOnly') {
					if (witness._tag !== 'Sample' || witness.publication._tag !== 'Evidence') {
						const next = prepareTransition({ _tag: 'Deliver', recipient: job, content }, slot);
						if (next.isErr()) {
							return Result.err(next.error);
						}
						commits.push(...next.value.commits);
						effects.push(...next.value.afterCommit);
					}
					if (content._tag === 'Prompt') {
						if (record.value.lifecycle.get().caller._tag !== 'Caller') {
							return Result.err(refusedError(STALE_MESSAGE));
						}
						commits.push(function retainPrompt() {
							record.value.transition({ _tag: 'Retain' });
							return { _tag: 'Unchanged' };
						});
					}
				}
			}
			if (witness._tag === 'Sample') {
				if (
					!holdsSample(slot, witness.document) ||
					s.work._tag === 'Prompted' ||
					(witness.document.grant._tag === 'Remote' && !isRemoteAttached(s.remote, slot))
				) {
					return Result.err(pageChangedError());
				}
				if (witness.publication._tag === 'Outward') {
					const accepted = witness.publication.propose(mode);
					if (accepted._tag === 'Superseded') {
						return Result.err(pageChangedError());
					}
					commits.push(page.stageHistory(accepted.next));
					projection = accepted.projection;
				}
			} else if (witness._tag === 'Diagnostics') {
				commits.push(page.stageDiagnostics(witness.prefix));
			}
			return Result.ok({ value: projection, commits, afterCommit: effects });
		});
	}

	function redeemDiagnostics(job: JobClaim, prefix: DiagnosticPrefix): Result<void, CallError> {
		return commitDelivery(
			{ _tag: 'Diagnostics', recipient: job },
			{ _tag: 'Text' },
			{ _tag: 'Diagnostics', prefix }
		).map(() => {});
	}

	function done(reply: BrowserText, url?: string, screenshot?: string): DoneReply {
		return {
			_tag: 'Done',
			output: projectBrowserText(textProjector, reply),
			...(url !== undefined && { url: textProjector.projectUrl(url, 'Full') }),
			...(screenshot !== undefined && { screenshot })
		};
	}

	type ObservationDelivery = Extract<DeliveryMode, { recipient: JobClaim }>;
	function deliverObserved(
		mode: ObservationDelivery,
		result: Extract<ObservedReply, { _tag: 'Observed' }>
	): Result<DoneReply & ImageReply, CallError>;
	function deliverObserved(mode: ObservationDelivery, result: ObservedReply): Result<DoneReply, CallError>;
	function deliverObserved(mode: ObservationDelivery, result: ObservedReply): Result<DoneReply, CallError> {
		const content: DeliveryContent =
			result._tag === 'TextObserved'
				? { _tag: 'TextObservation' }
				: mode._tag === 'Initial'
					? { _tag: 'InitialScreenshot', document: result.document }
					: { _tag: 'Screenshot' };
		const accepted = commitDelivery(mode, content, {
			_tag: 'Sample',
			document: result.document,
			publication: result.publication
		});
		if (accepted.isErr()) {
			return accepted;
		}
		if (result._tag === 'Observed') {
			evidence.enqueueObservation(result.bytes);
		}
		const url = textProjector.projectUrl(result.url, 'Full');
		if (result.publication._tag === 'Outward') {
			const observationCount = sessionCounters(getState()).observations;
			journal.append(
				'observe',
				{
					observationCount,
					url,
					textOnly: result._tag === 'TextObserved'
				},
				mode.recipient.attribution
			);
		}
		return Result.ok({
			_tag: 'Done',
			output: projectBrowserText(textProjector, result.reply),
			url,
			...(accepted.value._tag === 'Block' && { refs: accepted.value.text }),
			...(result._tag === 'Observed' && { screenshot: result.screenshotBase64 })
		});
	}

	function deliverReply(job: JobClaim, result: Exclude<WorkerReply, { _tag: 'Ask' }>): Result<DoneReply, CallError> {
		const delivery: ObservationDelivery = { _tag: 'Command', recipient: job };
		switch (result._tag) {
			case 'Downloads':
			case 'Reply':
			case 'Report':
				if (result._tag === 'Report' && result.observation._tag === 'Observed') {
					const observed = deliverObserved(delivery, result.observation.value);
					if (observed.isOk() || observed.error._tag !== 'PageChanged') {
						return observed;
					}
				}
				return commitDelivery(delivery, { _tag: 'Text' }, { _tag: 'NoDocument' }).andThen(() =>
					result._tag === 'Downloads'
						? serializeDownloads(textProjector, result.mode, result.items).map(({ output }): DoneReply => ({
								_tag: 'Done',
								output
							}))
						: Result.ok(done(result.reply, result._tag === 'Reply' ? result.url : undefined))
				);
			case 'Observed':
			case 'TextObserved':
				return deliverObserved(delivery, result);
			case 'Diagnostics':
				return redeemDiagnostics(job, result.prefix).map(() => done(result.reply));
			case 'Published':
				return result.outcome;
		}
	}

	function deliverPrompt(job: JobClaim, presented: PresentedPrompt): Result<PromptReply, CallError> {
		const { opening, prefix, kind } = presented;
		const { address, defaultValue, kind: type, message } = opening.prompt;
		const heading = kind === 'Initial' ? PROMPT_HEADING : 'Another user prompt opened.';
		const url = textProjector.projectUrl(address, 'Full');
		return commitDelivery(
			{ _tag: 'Command', recipient: job },
			{ _tag: 'Prompt', openingId: opening.openingId },
			{ _tag: 'NoDocument' }
		).map(function present() {
			journal.append('user_prompt_observed', { promptType: type, url }, job.attribution);
			const top = prefix._tag === 'Prefix' ? textProjector.project(prefix.text) + '\n' + heading : heading;
			return {
				_tag: 'Prompt',
				url,
				output:
					top +
					'\n' +
					JSON.stringify(
						{
							type,
							message: textProjector.project(message),
							defaultValue: textProjector.project(defaultValue),
							url
						},
						null,
						2
					)
			};
		});
	}

	function newRecord(
		state: SessionState,
		norm: NormalizedCall,
		intent: JobIntent,
		by: JobClaim['by'],
		metadata: { _tag: 'None' } | { _tag: 'Completion'; status: string }
	): JobRecord {
		const job: JobClaim = {
			...intent,
			epoch: state.owner.claim,
			jobId: ++lastJobId,
			by,
			attribution: norm.attribution
		};
		const workAbort = new AbortController();
		const signal = signalOf(lifetime, workAbort.signal);
		const call = { ...norm, turn: turnOf(state), cancel: asSignal(signal) };
		const cancel = norm.cancel;
		function callerAborted(): void {
			if (cancel._tag === 'Signal') {
				transition({ _tag: 'Interrupt', cause: cancel.signal.reason });
			}
		}
		const lifecycle = createStateCell<JobLifecycle>({
			caller: {
				_tag: 'Caller',
				detach() {
					if (cancel._tag === 'Signal') {
						cancel.signal.removeEventListener('abort', callerAborted);
					}
				}
			},
			worker: { _tag: 'Running' },
			prompt: { _tag: 'Pending' }
		});
		function transition(event: JobEvent): void {
			const current = lifecycle.get();
			const { caller, worker, prompt } = current;
			switch (event._tag) {
				case 'Present':
					if (worker._tag === 'Running' && prompt._tag === 'Pending') {
						lifecycle.set({ ...current, prompt: { _tag: 'Prompted', presented: event.presented } });
						taskChanged();
					}
					break;
				case 'Exit':
					lifecycle.set({
						...current,
						worker: { _tag: 'Settled', exit: event.exit }
					});
					taskChanged();
					break;
				case 'PrepareEvidence':
				case 'Publish':
					lifecycle.set({
						...current,
						worker: {
							_tag: event._tag === 'Publish' ? 'Publishing' : 'PreparingEvidence',
							deadline: event.deadline
						}
					});
					break;
				case 'Retain':
					if (caller._tag === 'Caller') {
						caller.detach();
						lifecycle.set({ ...current, caller: { _tag: 'Session' } });
					}
					break;
				case 'Interrupt':
				case 'Retire':
					if (caller._tag === 'Caller') {
						caller.detach();
					}
					lifecycle.set({ ...current, caller: { _tag: 'Retiring' } });
					if (
						event._tag === 'Interrupt' &&
						(worker._tag === 'Running' || worker._tag === 'PreparingEvidence')
					) {
						workAbort.abort(event.cause);
					}
					break;
			}
		}
		if (cancel._tag === 'Signal') {
			if (cancel.signal.aborted) {
				callerAborted();
			} else {
				cancel.signal.addEventListener('abort', callerAborted, { once: true });
			}
		}
		const commit: JobRecord['commit'] =
			metadata._tag === 'Completion'
				? {
						_tag: 'Commit',
						identity: Object.freeze({
							jobId: job.jobId,
							epoch: job.epoch,
							callId: call.caller.callId,
							turn: call.turn._tag === 'Activated' ? call.turn.order : 0,
							attribution: Object.freeze({ ...norm.attribution }),
							status: metadata.status
						})
					}
				: metadata;
		return {
			job,
			call,
			lifecycle,
			transition,
			deliveryStack: createCleanupStack(cleanupReporter),
			target: captureTarget(page.witness()),
			displaced: new AbortController(),
			commit,
			gate: createWriteGate({
				job,
				signal,
				getState,
				page,
				onLateCleanup: recordCleanup
			})
		};
	}

	async function startJob<A>(
		record: JobRecord,
		work: () => Promise<Result<A, CallError>>,
		exitFor: (result: Result<A, CallError>) => ExitResult,
		owner: 'Agent' | 'Host'
	): Promise<Result<{ done: Promise<SettledWorker<A>> }, CallError>> {
		const admitted = checkCancel(asSignal(record.gate.signal), 'Queue').andThen(function admit() {
			jobs.set(record.job.jobId, record);
			return apply({ _tag: 'Admit', job: record.job });
		});
		if (admitted.isErr()) {
			record.transition({ _tag: 'Retire' });
			jobs.delete(record.job.jobId);
			await record.deliveryStack.close();
			return admitted;
		}
		async function run(): Promise<SettledWorker<A>> {
			let result: Result<A, CallError>;
			const release = page.watchNavigation(signalOf(asSignal(record.displaced.signal), record.gate.signal));
			try {
				result = await work();
			} catch (cause) {
				result = Result.err(writeDefect(cause));
			}
			release();
			const progress = record.gate.progress();
			const cleanup = record.gate.cleanupAttachment();
			const settled =
				owner === 'Host' && cleanup._tag === 'None' ? result : finishOperation(result, progress, cleanup);
			accountResult(settled);
			const exit = exitFor(settled);
			apply({ _tag: 'Exit', job: record.job, exit });
			record.transition({ _tag: 'Exit', exit });
			return { result: settled, progress };
		}
		return Result.ok({ done: run() });
	}

	async function finalizeJob<A, B>(
		record: JobRecord,
		task: Promise<SettledWorker<A>>,
		delivery: (result: Result<A, CallError>) => Result<B, CallError> | Promise<Result<B, CallError>>,
		owner: 'Agent' | 'Host' | 'Session'
	): Promise<Result<B, CallError>> {
		const { result: worker, progress } = await task;
		let delivered: Result<B, CallError>;
		try {
			delivered = await delivery(worker);
		} catch (cause) {
			delivered = Result.err(writeDefect(cause));
		}
		const cleanup = await closeDelivery(record.deliveryStack);
		record.transition({ _tag: 'Retire' });
		jobs.delete(record.job.jobId);
		apply({ _tag: 'ForgetExecution', jobId: record.job.jobId });
		taskChanged();
		return owner === 'Session' || (owner === 'Host' && cleanup._tag === 'None')
			? delivered
			: finishOperation(delivered, progress, cleanup);
	}

	async function publish(
		record: JobRecord,
		product: PreparedEvidenceProduct
	): Promise<Result<WorkerReply, CallError>> {
		const claimed = apply({ _tag: 'Publish', job: record.job, product });
		if (claimed.isErr()) {
			return claimed;
		}
		let result: Result<DoneReply, RefusedError>;
		try {
			if (completion._tag !== 'Enabled') {
				result = Result.err(refusedError('Browser completion is disabled.'));
			} else {
				const { settlement, publishEvidence } = completion;
				const joined = await evidence.joinPending();
				if (joined.isErr()) {
					result = joined;
				} else {
					record.transition({
						_tag: 'Publish',
						deadline: performance.now() + settlement.operationMs + settlement.retirementMs
					});
					const published = await withDeadline(
						settlement.operationMs,
						'Evidence publication timed out.',
						(signal) => publishEvidence.call(completion.receiver, product.token, signal)
					);
					result = published.map((value) => ({
						_tag: 'Done',
						output: textProjector.project(value.output),
						url: textProjector.projectUrl(value.url, 'Full'),
						screenshot: toBase64(value.screenshotBytes)
					}));
				}
			}
		} catch (cause) {
			result = Result.err(refusedFrom(cause));
		}
		const recorded = apply({
			_tag: 'PublicationSettled',
			jobId: record.job.jobId,
			productId: product.productId,
			outcome: result.isOk()
				? { _tag: 'Committed' }
				: { _tag: 'Failed', error: textProjector.projectError(result.error) }
		});
		if (recorded.isErr()) {
			return recorded;
		}
		if (result.isOk()) {
			const { steps, observations, actions } = product.counters;
			journal.append(
				'complete',
				{
					status: product.identity.status,
					stepCount: steps,
					observationCount: observations,
					actionCount: actions
				},
				record.job.attribution
			);
		}
		return Result.ok({ _tag: 'Published', outcome: result });
	}

	function createJobRuntime(record: JobRecord): CommandJobRuntime {
		const { job, gate, deliveryStack } = record;
		function checkCurrent(): Result<void, RefusedError> {
			return canPrepare(getState(), job) ? Result.ok() : Result.err(refusedError(STALE_MESSAGE));
		}
		async function awaitDisplacement(cancel: WaitCancel): Promise<Result<void, AbortedError>> {
			const result = await cell.waitUntil((s) => isDisplaced(s, job), cancel);
			return result.map(() => {});
		}
		function counters(): Result<SessionCounters, RefusedError> {
			const s = getState();
			if (
				!canPrepare(s, job) ||
				s.ledger._tag === 'Unselected' ||
				(s.ledger._tag === 'Selected' &&
					(job.attribution._tag !== 'Session' || job.attribution.id !== s.ledger.key))
			) {
				return Result.err(refusedError(STALE_MESSAGE));
			}
			return Result.ok(sessionCounters(s));
		}
		function dispatchJob(dispatch: DispatchEvent): Result<void, RefusedError> {
			const result = apply({ _tag: 'Dispatch', job, dispatch });
			return result.isOk() ? Result.ok() : Result.err(refusedError(result.error.message, result.error));
		}
		function count(event: SessionEvent): Result<number, RefusedError> {
			const result = apply(event);
			return result.isErr()
				? Result.err(refusedError(result.error.message, result.error))
				: result.value._tag === 'Accepted'
					? Result.ok(result.value.count)
					: Result.err(refusedError(STALE_MESSAGE));
		}
		function escalatePrompt(
			kind: 'Initial' | 'Successor',
			target: Parameters<JobRuntime['escalatePrompt']>[1]
		): void {
			apply({ _tag: 'EscalatePrompt', job, kind, target });
		}
		function openPrompt(): PromptLookup {
			return openPromptFor(job, getState());
		}
		async function awaitPrompt(
			after: PromptAfter,
			cancel: WaitCancel
		): Promise<Result<PromptLookup, AbortedError>> {
			function eligible(s: SessionState): boolean {
				const opened = openPromptFor(job, s);
				return opened._tag === 'Open' && (after._tag === 'None' || !samePrompt(after.prompt, opened.prompt));
			}
			return (await cell.waitUntil((s) => !canPrepare(s, job) || eligible(s), cancel)).map((s) =>
				eligible(s) ? openPromptFor(job, s) : { _tag: 'None' }
			);
		}
		async function answer(
			decision: PromptDecision,
			nextPrompt: PromptMode
		): Promise<Result<PromptResolution, CallError>> {
			const opening = openPrompt();
			if (opening._tag === 'None') {
				return Result.err(refusedError(NO_PROMPT_MESSAGE));
			}
			const { openingId } = opening;
			const started = await resolveOpening(job, openingId, decision, { _tag: 'Set', mode: nextPrompt });
			if (started._tag !== 'Answered') {
				return Result.err(presentOpeningFailure(started, gate));
			}
			const { task } = started;
			const dismissed = dismissedBeforeUnload(decision, opening.prompt);
			function successor(): PromptLookup {
				const work = getState().work;
				return work._tag === 'Prompted' && work.opening.openingId !== openingId
					? { _tag: 'Open', ...work.opening }
					: { _tag: 'None' };
			}
			const ready = await taskUpdates.waitUntil(
				() =>
					successor()._tag === 'Open' ||
					task.predecessors.every((record) => record.lifecycle.get().worker._tag === 'Settled'),
				asSignal(gate.signal)
			);
			if (ready.isErr()) {
				return ready;
			}
			const next = successor();
			if (next._tag === 'Open') {
				return Result.ok({ _tag: 'Opened', prompt: next.prompt });
			}
			let result: PromptSettlement = IDLE_SETTLEMENT;
			function* exits(): Iterable<ExitResult> {
				yield* task.completed;
				for (const record of task.predecessors) {
					const { worker } = record.lifecycle.get();
					if (worker._tag === 'Settled') {
						yield worker.exit;
					}
				}
			}
			for (const exit of exits()) {
				if (exit.isOk()) {
					if (exit.value._tag === 'Report') {
						result = exit.value;
					}
					continue;
				}
				const { error } = exit;
				if (
					dismissed !== 'Yes' ||
					error._tag !== 'CommandFailed' ||
					!isSettledBeforeUnload(error, error.progress.currentUnit, error.cleanup)
				) {
					return exit;
				}
			}
			return Result.ok(result);
		}
		async function answerInline(
			decision: PromptDecision
		): Promise<Result<{ dismissedBeforeUnload: 'Yes' | 'No' }, BrowserError>> {
			const opening = openPrompt();
			if (opening._tag === 'None') {
				return Result.err(refusedError(NO_PROMPT_MESSAGE));
			}
			const answered = await resolveOpening(job, opening.openingId, decision, { _tag: 'Keep' });
			if (answered._tag === 'FailedAfterDispatch') {
				const { error, cleanup } = answered;
				const attachment =
					error._tag === 'CommandFailed' ? mergeCleanupErrors(error.cleanup, cleanup) : cleanup;
				if (attachment._tag === 'Failed') {
					// EDGE_CASE: The suspended action must settle on its own gate before dialog cleanup is attached.
					record.deliveryStack.defer('answer inline dialog', () => Result.err(attachment.error));
				}
				return Result.err(commandCause(error));
			}
			return answered._tag === 'Answered'
				? Result.ok({ dismissedBeforeUnload: dismissedBeforeUnload(decision, opening.prompt) })
				: Result.err(answered.error);
		}
		async function withInlineDialogs<A>(
			decisions: readonly PromptDecision[],
			work: () => Promise<Result<A, BrowserError>>
		): Promise<InlineDialogResult<A>> {
			if (decisions.length === 0) {
				return { action: await work(), watcher: NO_INLINE_DIALOGS };
			}
			const prepared = dispatchJob({ _tag: 'BatchPromptMode', mode: 'ExpectDialog' });
			if (prepared.isErr()) {
				return { action: prepared, watcher: NO_INLINE_DIALOGS };
			}
			const watcher = new AbortController();
			const watching = asSignal(signalOf(asSignal(watcher.signal), gate.signal));
			async function watch(): Promise<InlineDialogSettlement> {
				let answered = 0;
				let dismissed: 'Yes' | 'No' = 'No';
				for (const decision of decisions) {
					const found = await awaitPrompt({ _tag: 'None' }, watching);
					if (found.isErr() || found.value._tag === 'None' || checkCancel(watching, 'Write').isErr()) {
						break;
					}
					const { openingId, prompt } = found.value;
					const mode = answered + 1 < decisions.length ? 'ExpectDialog' : 'StopOnPrompt';
					const result = await resolveOpening(job, openingId, decision, { _tag: 'Set', mode });
					if (result._tag === 'Failed' || result._tag === 'FailedAfterDispatch') {
						return {
							_tag: 'Failed',
							error: presentOpeningFailure(result, gate),
							answered,
							dismissedBeforeUnload: dismissed
						};
					}
					if (result._tag !== 'Answered') {
						if (result._tag === 'Retained') {
							escalatePrompt(answered === 0 ? 'Initial' : 'Successor', { _tag: 'Specific', openingId });
						}
						break;
					}
					answered += 1;
					if (dismissed === 'No') {
						dismissed = dismissedBeforeUnload(decision, prompt);
					}
					if (record.lifecycle.get().prompt._tag === 'Prompted') {
						break;
					}
				}
				return { _tag: 'Clean', answered, dismissedBeforeUnload: dismissed };
			}
			const watched = watch();
			let action: Result<A, BrowserError>;
			let settlement: InlineDialogSettlement;
			try {
				action = await work();
			} finally {
				watcher.abort('step-done');
				settlement = await watched;
			}
			return { action, watcher: settlement };
		}
		function prepareEvidence(input: PrepareEvidenceInput, cancel: WaitCancel) {
			if (completion._tag !== 'Enabled') {
				return Promise.resolve(Result.err(refusedError('Browser completion is disabled.')));
			}
			const { prepareEvidence, settlement, receiver } = completion;
			const owner = signalOf(cancel, gate.signal);
			return withEvidenceDeadline(
				settlement,
				owner,
				'Evidence preparation timed out.',
				({ deadline }) => record.transition({ _tag: 'PrepareEvidence', deadline }),
				async function prepare(signal) {
					const active = checkCancel(asSignal(signal), 'Read');
					if (active.isErr()) {
						return active;
					}
					const result = await callHost(() => prepareEvidence.call(receiver, input, signal));
					return checkCancel(asSignal(signal), 'Read').andThen(() => result);
				}
			);
		}

		return {
			job,
			writeGate: gate,
			deliveryStack,
			prepareEvidence,
			awaitDisplacement,
			checkCurrent,
			counters,
			openPrompt,
			awaitPrompt,
			answer,
			answerInline,
			withInlineDialogs,
			escalatePrompt,
			dispatch: dispatchJob,
			redeemDiagnostics(prefix) {
				return redeemDiagnostics(job, prefix);
			},
			acceptItemsOnly(sample) {
				const accepted = commitDelivery(
					{ _tag: 'ItemsOnly', job },
					{ _tag: 'Text' },
					{ _tag: 'Sample', ...sample }
				);
				return accepted.isErr() ? { _tag: 'Superseded' } : { _tag: 'Accepted', projection: accepted.value };
			},
			commitIdentity() {
				return record.commit._tag === 'Commit'
					? Result.ok(record.commit.identity)
					: Result.err(refusedError(STALE_MESSAGE));
			},
			progress() {
				const s = getState();
				return canPrepare(s, job)
					? 'continue'
					: sameHeldTurn(s.owner, record.call.caller, job.epoch)
						? 'held'
						: 'ended';
			},
			prompted() {
				return record.lifecycle.get().prompt._tag === 'Prompted' ? 'Prompted' : 'Unprompted';
			},
			execution() {
				return executionFor(getState(), job.jobId);
			},
			reserve(counter) {
				return count({
					_tag: 'Reserve',
					job,
					counter,
					limit:
						counter === 'snapshots'
							? SNAPSHOT_LIMIT
							: counter === 'steps'
								? policy.accounting.maxSteps
								: Number.MAX_SAFE_INTEGER,
					error: counter === 'snapshots' ? snapshotLimit : stepLimit
				});
			},
			chargeAction() {
				return count({ _tag: 'ChargeAction', job });
			},
			finishScript(prefix) {
				apply({ _tag: 'FinishScript', job, prefix });
				return record.lifecycle.get().prompt._tag === 'Prompted' ? 'Prompted' : 'Clean';
			}
		};
	}

	async function startAgentJob(
		state: SessionState,
		norm: NormalizedCall,
		intent: JobIntent,
		command: Command,
		kind: ExecutionKind
	) {
		const metadata =
			command._tag === 'Complete'
				? ({ _tag: 'Completion', status: command.status } as const)
				: ({ _tag: 'None' } as const);
		const record = newRecord(state, norm, intent, 'agent', metadata);
		const started = await startJob(
			record,
			async function perform() {
				const result = await deps.commands.perform({
					call: record.call,
					command,
					kind,
					job: createJobRuntime(record)
				});
				if (result.isErr()) {
					return Result.err(callError(result.error, record.gate.progress()));
				}
				return result.value._tag === 'Prepared'
					? publish(record, result.value.product)
					: Result.ok(result.value);
			},
			toExit,
			'Agent'
		);
		return started.map(({ done }) => ({ record, done }));
	}

	async function runAgentJob(
		state: SessionState,
		norm: NormalizedCall,
		intent: JobIntent,
		command: Command,
		kind: AdmissionKind,
		cancel: WaitCancel
	): Promise<Result<SessionReply, CallError>> {
		const started = await startAgentJob(state, norm, intent, command, kind);
		if (started.isErr()) {
			return started;
		}
		const { record, done } = started.value;
		return completeAgent<SessionReply>(
			record,
			done,
			cancel,
			Result.ok,
			async function deliver(value) {
				return value._tag === 'Ask'
					? (await openHold(record.job.epoch, 'agent', value.reason, cancel)).map(() => HANDED_TO_USER)
					: deliverReply(record.job, value);
			},
			function failed(error) {
				if (!superseded(record.job, error)) {
					return orStopped(Result.err(error));
				}
				const s = getState();
				return sameHeldTurn(s.owner, record.call.caller, record.job.epoch)
					? Result.ok(displacedDone(s, record.job))
					: Result.err(refusedError(STALE_MESSAGE));
			}
		);
	}

	// EDGE_CASE: As in the reference harness, a job the session no longer owns cannot deliver its failure.
	function superseded(job: JobClaim, error: CallError): boolean {
		const s = getState();
		return s.phase._tag === 'Active' && !ownsJob(s.owner, job) && extractCleanupFailure(error)._tag !== 'Failed';
	}

	function displacedDone(s: SessionState, job: JobClaim): DoneReply {
		return { _tag: 'Done', output: textProjector.project(displacedReplyText(executionFor(s, job.jobId))) };
	}

	async function awaitAgentOutcome(record: JobRecord, cancel: WaitCancel): Promise<AgentOutcome> {
		// EDGE_CASE: As in the reference harness, a takeover never displaces a completion: its own outcome answers.
		function taken(s: SessionState): boolean {
			return record.job.access !== 'Commit' && sameHeldTurn(s.owner, record.call.caller, record.job.epoch);
		}
		const ready = await taskUpdates.waitUntil(() => {
			const { prompt, worker } = record.lifecycle.get();
			return prompt._tag === 'Prompted' || worker._tag === 'Settled' || taken(getState());
		}, cancel);
		if (ready.isErr()) {
			return { _tag: 'Cancelled', error: ready.error };
		}
		const state = getState();
		if (taken(state)) {
			return { _tag: 'Taken', state };
		}
		const { prompt } = record.lifecycle.get();
		return prompt._tag === 'Prompted' ? prompt : { _tag: 'Worker' };
	}

	function stopAbandonedReads(before: OwnerId): void {
		for (const record of jobs.values()) {
			if (
				record.job.access === 'Read' &&
				record.job.epoch < before &&
				record.lifecycle.get().caller._tag === 'Caller'
			) {
				record.transition({ _tag: 'Interrupt', cause: STALE_MESSAGE });
			}
		}
	}

	async function settleDrain(side: DrainSide, cancel: WaitCancel): Promise<Result<void, CallError>> {
		for (;;) {
			const cancelled = checkCancel(cancel, 'Shutdown');
			if (cancelled.isErr()) {
				return cancelled;
			}
			const s = getState();
			const { work } = s;
			const before = side._tag === 'Before' ? side.before : Infinity;
			if (isOpenPrompt(work) && work.opening.epoch < before) {
				if (side._tag === 'Agent' && work.opening.by === 'person') {
					return Result.err(refusedError(PENDING_PROMPT_MESSAGE));
				}
				apply({ _tag: 'RetirePrompt', prompt: work.opening.prompt });
				const retired = await observeOpening(work.opening.openingId, cancel);
				if (retired.isErr()) {
					return retired;
				}
				continue;
			}
			function drainingOpenings(): 'Draining' | 'Drained' {
				for (const opening of openings.values()) {
					if (opening._tag !== 'Open' && opening.epoch < before) {
						return 'Draining';
					}
				}
				return 'Drained';
			}
			if (!workJobs(work).some((job) => job.epoch < before) && drainingOpenings() === 'Drained') {
				return Result.ok();
			}
			const version = taskUpdates.get();
			const changed = await taskUpdates.waitUntil((next) => next !== version, cancel, 'Shutdown');
			if (changed.isErr()) {
				return changed;
			}
		}
	}

	async function awaitApp(
		mode: keyof typeof APP_WAIT_MS,
		target: number,
		cancel: WaitCancel
	): Promise<Result<void, MoveError>> {
		if (policy.view._tag !== 'Page') {
			return Result.ok();
		}
		if (mode !== 'Release') {
			apply({ _tag: 'Seek', target, wait: mode === 'Activation' ? 'Activation' : 'Patient' });
		}
		// EDGE_CASE: Release reports its own failures, a retarget wait that the app is missing, the others a hidden page.
		function missed(failure: MoveError): Result<void, MoveError> {
			if (mode === 'Target') {
				return Result.err(refusedError(APP_MISSING));
			}
			return Result.err(mode === 'Release' ? failure : pageHidden(getState()));
		}
		return withDeadline(APP_WAIT_MS[mode], APP_MISSING, async function wait(timeout) {
			const result = await cell.waitUntil(
				(s) =>
					s.phase._tag !== 'Active' ||
					s.targetEpoch !== target ||
					s.remote._tag === 'Gone' ||
					isRemoteAttached(s.remote, page.witness()),
				asSignal(signalOf(cancel, timeout))
			);
			if (result.isErr()) {
				return timeout.aborted ? missed(refusedError(APP_MISSING)) : result;
			}
			const s = result.value;
			if (s.phase._tag !== 'Active') {
				return missed(stoppedError(s.phase.reason));
			}
			if (s.remote._tag === 'Gone') {
				if (mode === 'Release') {
					return Result.ok();
				}
				return mode === 'Target' ? missed(s.remote.error) : Result.err(s.remote.error);
			}
			return s.targetEpoch === target ? Result.ok() : missed(pageChangedError());
		});
	}

	function appEpoch(): number {
		const app = appTarget.current();
		return app._tag === 'AppTarget'
			? (app.target._tag === 'Stable' ? app.target.spec : app.target.candidate).epoch
			: getState().targetEpoch;
	}

	function awaitHostView(mode: 'Brief' | 'Patient', signal?: AbortSignal): Promise<Result<void, CallError>> {
		return withCallerCancel(normalizeWaitCancel(signal), function attach(owned) {
			return awaitApp(mode, appEpoch(), asSignal(signalOf(owned, sessionAbort.signal)));
		});
	}

	async function readSite(claim: OwnerId, cancel: WaitCancel): Promise<Result<SavedSiteState, CallError>> {
		// EDGE_CASE: A person's own load holds this read; it is stopped at the response limit, or when the session closes.
		const release = page.watchNavigation(signalOf(cancel, sessionAbort.signal));
		try {
			for (;;) {
				const drained = await settleDrain({ _tag: 'Both' }, cancel);
				if (drained.isErr()) {
					return drained;
				}
				const checked = liveCheck(claim);
				if (checked.isErr()) {
					return checked;
				}
				const { winner, work: read } = await orState(
					cancel,
					(s) => s.phase._tag !== 'Active' || s.owner.claim !== claim || isOpenPrompt(s.work),
					(linked) =>
						trackWork({ _tag: 'Read', target: captureTarget(page.witness()) }, () =>
							page.readSiteState(linked)
						)
				);
				if (winner._tag === 'Work' && !isOpenPrompt(getState().work)) {
					const live = liveCheck(claim);
					if (live.isErr()) {
						return live;
					}
					return winner.value.isErr() && winner.value.error._tag !== 'Aborted'
						? Result.ok(NOT_SAVED)
						: winner.value;
				}
				const settled = await settleDrain({ _tag: 'Both' }, cancel);
				await read;
				if (settled.isErr()) {
					return settled;
				}
			}
		} finally {
			release();
		}
	}

	function replacementUrl(): Result<string, CallError> {
		const slot = page.witness();
		if (slot._tag !== 'Ready') {
			return Result.err(pageChangedError());
		}
		const { url } = slot.document;
		const parsed = URL.parse(url);
		if (
			parsed === null ||
			(parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
			(policy.navigation._tag === 'AppOnly' &&
				parsed.origin !== policy.navigation.upstream &&
				parsed.origin !== policy.navigation.publicOrigin)
		) {
			return Result.err(refusedError('The live browser page does not have an allowed HTTP(S) address.'));
		}
		return Result.ok(url);
	}

	async function retire(
		initial: SessionState,
		op: MovementRequest,
		cancel: WaitCancel
	): Promise<Result<SessionState, CallError>> {
		const cancelled = checkCancel(cancel, 'Queue');
		if (cancelled.isErr()) {
			return cancelled;
		}
		const moved = send({ _tag: 'Move', expected: initial.owner.claim, op });
		if (moved.isErr()) {
			return moved;
		}
		const owner = moved.value.owner;
		if (owner._tag !== 'Moving') {
			const prior = moved.value.lastTurn;
			if (op._tag === 'Release' && prior._tag === 'Displaced' && sameTurn(prior, op.turn)) {
				stopAbandonedReads(prior.before);
				return (await settleDrain({ _tag: 'Before', before: prior.before }, cancel)).map(() => moved.value);
			}
			return moved;
		}
		const { claim, op: operation } = owner;
		stopAbandonedReads(claim);
		const signal = signalOf(cancel, sessionAbort.signal);
		const movingCancel = asSignal(signal);

		async function finish(): Promise<Result<SessionState, CallError>> {
			return Result.gen(async function* () {
				yield* Result.await(settleDrain({ _tag: 'Both' }, movingCancel));
				yield* liveCheck(claim);
				if (op._tag === 'Activate') {
					yield* Result.await(evidence.clear(signal));
				}
				const site =
					op._tag === 'Return' && op.site === 'CaptureSite'
						? yield* Result.await(readSite(claim, movingCancel))
						: NOT_SAVED;
				yield* checkCancel(movingCancel, 'Write');
				yield* send({ _tag: 'Apply', claim });

				if (operation._tag === 'SwitchMode' && operation.strategy._tag === 'Relaunch') {
					if (replacement._tag !== 'Available') {
						return Result.err(refusedError(SESSION_MODE_UNAVAILABLE_ERROR));
					}
					const targetUrl = yield* replacementUrl();
					yield* checkCancel(movingCancel, 'Write');
					const previous = binding.current();
					yield* send({ _tag: 'CommitOldChildRetiring', claim, targetUrl });
					yield* checkCancel(movingCancel, 'Write');
					const pending = replacement.replacer.replaceChild({
						targetMode: operation.targetMode,
						targetUrl,
						signal
					});
					const startup =
						policy.source._tag === 'Connection' && policy.source.config._tag === 'Launch'
							? policy.source.config.startupTimeoutMs
							: 0;
					yield* Result.await(
						trackWork(
							{ _tag: 'Replacement', deadline: performance.now() + processTeardown + startup, pending },
							async function launched() {
								return (await pending.settled).mapError((error) =>
									finishFailure(error, emptyCommandProgress(), NONE_CLEANUP)
								);
							}
						)
					);
					const current = binding.current();
					yield* checkCancel(movingCancel, 'Write');
					if (current._tag !== 'Live' || (previous._tag === 'Live' && current.childId === previous.childId)) {
						return Result.err(refusedError('Replacement browser child is not live.'));
					}
					yield* Result.await(
						trackWork({ _tag: 'Read', target: captureTarget(page.witness()) }, () =>
							page.document(movingCancel)
						)
					);
					yield* send({ _tag: 'ConfirmNewChildLive', claim });
				}
				if (op._tag !== 'Release') {
					yield* Result.await(awaitApp('Activation', getState().targetEpoch, movingCancel));
				}
				for (;;) {
					yield* Result.await(settleDrain({ _tag: 'Both' }, movingCancel));
					if (op._tag === 'Release') {
						yield* Result.await(awaitApp('Release', getState().targetEpoch, movingCancel));
					}
					const arrived = send({ _tag: 'Arrive', claim, site });
					if (
						arrived.isOk() ||
						!(
							(arrived.error._tag === 'Refused' && arrived.error.message === PENDING_PROMPT_MESSAGE) ||
							(op._tag === 'Release' && arrived.error._tag === 'PageChanged')
						)
					) {
						return arrived;
					}
				}
			});
		}
		const attempted = await Result.tryPromise({
			try: finish,
			catch: function defect(cause) {
				return writeDefect(cause);
			}
		});
		const result = attempted.isOk() ? attempted.value : attempted;
		if (result.isErr()) {
			const state = getState();
			const moving = state.owner;
			if (
				state.phase._tag === 'Active' &&
				moving._tag === 'Moving' &&
				moving.claim === claim &&
				moving.op._tag === 'SwitchMode' &&
				moving.op.strategy._tag === 'Relaunch' &&
				moving.op.strategy.commit._tag !== 'BeforeOldChildExit'
			) {
				void beginClose(
					'Mode switch failed after retiring previous browser: ' + result.error.message,
					'Notify'
				);
			}
			if (getState().phase._tag === 'Closing') {
				apply({ _tag: 'ReplacementSettled', claim, outcome: result });
			} else {
				apply({ _tag: 'Abort', claim, error: textProjector.projectError(result.error) });
			}
		}
		return result;
	}

	function yieldTo(state: SessionState, by: 'agent' | 'person', reason: string, cancel: WaitCancel) {
		return retire(
			state,
			{ _tag: 'Yield', hold: { id: randomUUID(), by, reason, origin: state.owner.claim } },
			cancel
		);
	}

	async function openHold(
		expected: OwnerId,
		by: 'agent' | 'person',
		reason: string,
		cancel: WaitCancel
	): Promise<Result<SessionState, CallError>> {
		return movement.withPermit(cancel, async function yieldControl() {
			const state = liveCheck(expected);
			if (state.isErr()) {
				return state;
			}
			return yieldTo(state.value, by, reason, cancel);
		});
	}

	async function completeAgent<A>(
		record: JobRecord,
		task: Promise<SettledWorker<WorkerReply>>,
		cancel: WaitCancel,
		interrupted: (reply: SessionReply) => Result<A, CallError>,
		deliver: (reply: WorkerReply) => Result<A, CallError> | Promise<Result<A, CallError>>,
		failed: (error: CallError) => Result<A, CallError>
	): Promise<Result<A, CallError>> {
		const outcome = await awaitAgentOutcome(record, cancel);
		if (outcome._tag === 'Prompted') {
			const delivered = deliverPrompt(record.job, outcome.presented);
			if (delivered.isOk()) {
				void finalizeJob(record, task, () => Result.ok(), 'Session');
				return interrupted(delivered.value);
			}
			record.transition({ _tag: 'Interrupt', cause: delivered.error });
			apply({ _tag: 'RetirePrompt', prompt: outcome.presented.opening.prompt });
			const error = delivered.error;
			return finalizeJob(record, task, (worker) => failed(worker.isErr() ? worker.error : error), 'Agent');
		}
		if (outcome._tag === 'Taken') {
			const reply = displacedDone(outcome.state, record.job);
			record.transition({ _tag: 'Retain' });
			void finalizeJob(record, task, () => Result.ok(), 'Session');
			return interrupted(reply);
		}
		if (outcome._tag === 'Cancelled') {
			record.transition({ _tag: 'Interrupt', cause: outcome.error });
			const { work } = getState();
			const actor = promptActor(work);
			if (isOpenPrompt(work) && actor._tag === 'Actor' && actor.job === record.job) {
				apply({ _tag: 'RetirePrompt', prompt: work.opening.prompt });
			}
		}
		return finalizeJob(
			record,
			task,
			async function deliverWorker(worker) {
				if (worker.isErr()) {
					return failed(worker.error);
				}
				// EDGE_CASE: As in the reference harness, a publication's own outcome answers, whatever happened to its job since.
				if (worker.value._tag === 'Published') {
					return deliver(worker.value);
				}
				if (outcome._tag === 'Cancelled') {
					return failed(outcome.error);
				}
				const delivered = await deliver(worker.value);
				return delivered.isErr() ? failed(delivered.error) : delivered;
			},
			'Agent'
		);
	}

	function agentIntent(command: Command, kind: AdmissionKind): AgentIntent<Command> {
		const first = command._tag === 'Act' ? command.steps[0].command : command;
		if (kind === 'SwitchMode' && first._tag === 'ActSessionMode') {
			return { _tag: 'SwitchMode', targetMode: first.targetMode, command };
		}
		if (first._tag === 'InvalidArguments' && (kind === 'Invalid' || kind === 'Commit')) {
			return { _tag: 'Invalid', error: refusedError(first.message) };
		}
		return { _tag: AGENT_INTENT[kind], command };
	}

	async function permitOr<T>(
		mutex: LaneMutex,
		cancel: WaitCancel,
		predicate: (state: SessionState) => boolean,
		value: (state: SessionState) => T
	): Promise<Result<{ _tag: 'Permit'; permit: LanePermit } | { _tag: 'State'; value: T }, AbortedError>> {
		const { winner, work } = await orState(cancel, predicate, (stop) => mutex.acquire(stop, 'Queue'), 'Queue');
		const permit = await work;
		const result =
			winner._tag === 'Work'
				? winner.value.map((permit) => ({ _tag: 'Permit', permit }) as const)
				: winner.result.map((state) => ({ _tag: 'State', value: value(state) }) as const);
		const cancelled = checkCancel(cancel, 'Queue');
		if (permit.isOk() && (cancelled.isErr() || result.isErr() || result.value._tag !== 'Permit')) {
			permit.value.release();
		}
		return cancelled.isErr() ? cancelled : result;
	}

	async function withCallerCancel<A, E extends BrowserError>(
		caller: WaitCancel,
		run: (owned: WaitCancel) => Promise<Result<A, E>>
	): Promise<Result<A, E | StoppedError>> {
		// EDGE_CASE: Outside a job's exit a stop answers only what it interrupted, so the failure that caused the stop
		// keeps its own, and a caller's cancel stays one.
		function answered(result: Result<A, E>): Result<A, E | StoppedError> {
			const { phase } = getState();
			if (result.isOk() || phase._tag === 'Active' || checkCancel(caller, 'Queue').isErr()) {
				return result;
			}
			const cause = commandCause(result.error);
			return cause._tag === 'Aborted' || (cause._tag === 'Stopped' && cause.reason === phase.reason)
				? orStopped(result)
				: result;
		}
		return answered(await run(caller));
	}

	async function dispatch<Raw>(
		tool: string,
		rawInput: Raw,
		options?: CallOptions,
		optionalScreenshot: 'OmitUndefined' | 'Strict' = 'Strict'
	): Promise<Result<SessionReply, CallError>> {
		const context = normalizeCallContext(options, policy.accounting, deps.nextCallId);
		return withCallerCancel(context.cancel, async function admit(): Promise<Result<SessionReply, CallError>> {
			const cancel = asSignal(signalOf(context.cancel, sessionAbort.signal));
			const beginning = getState();
			if (beginning.phase._tag !== 'Active') {
				return Result.err(stoppedError(beginning.phase.reason));
			}
			const decoded = normalizeDispatchInput(rawInput, optionalScreenshot).andThen((input) =>
				plan.decode(tool, input)
			);
			const kind = decoded.isOk() ? admissionOf(decoded.value) : 'Invalid';
			const intent: AgentIntent<Command> = decoded.isOk()
				? agentIntent(decoded.value, kind)
				: { _tag: 'Invalid', error: decoded.error };
			let ticket = beginning.owner.claim;
			const admittedLane = await permitOr(
				// EDGE_CASE: As in the reference harness, a disabled ask does not queue behind the running call.
				agentIntentKind(intent, policy.askUser) === 'AutonomousAsk' ? createLaneMutex() : lane,
				cancel,
				(s) => sameHeldTurn(s.owner, context.caller, ticket),
				() => ({ _tag: 'Done', output: USER_CONTROLLING_OUTPUT }) as const
			);
			if (admittedLane.isErr()) {
				return Result.err(admittedLane.error);
			}
			if (admittedLane.value._tag === 'State') {
				return Result.ok(admittedLane.value.value);
			}
			try {
				const ran = await drive();
				// EDGE_CASE: A turn that ends under a running call answers like one that ended before it.
				return ran.isErr() && isTurnEnded(getState(), ran.error)
					? Result.ok(
							sameHeldTurn(getState().owner, context.caller, beginning.owner.claim)
								? { _tag: 'Done', output: USER_CONTROLLING_OUTPUT }
								: ENDED
						)
					: ran;
			} finally {
				admittedLane.value.permit.release();
			}

			// EDGE_CASE: A release or a page prompt changes what was decided without moving the claim.
			function moveFrom(expected: SessionState, op: MovementRequest) {
				type Movement = { _tag: 'Retry' } | { _tag: 'Moved'; state: SessionState };
				return movement.withPermit(cancel, async function move(): Promise<Result<Movement, CallError>> {
					return getState() !== expected
						? Result.ok({ _tag: 'Retry' })
						: (await retire(expected, op, cancel)).map((state) => ({ _tag: 'Moved', state }));
				});
			}

			async function drive(): Promise<Result<SessionReply, CallError>> {
				for (;;) {
					const s = getState();
					const decision = decide(s, context.caller, context.attribution, ticket, intent);
					switch (decision._tag) {
						case 'Refused':
							return Result.err(decision.error);
						case 'Immediate':
						case 'Held':
							return Result.ok({ _tag: 'Done', output: decision.output });
						case 'Drain': {
							const drained = await cell.waitUntil((next) => next !== s, cancel, 'Queue');
							if (drained.isErr()) {
								return Result.err(drained.error);
							}
							break;
						}
						case 'Transfer': {
							const moved = await moveFrom(s, { _tag: 'Transfer', key: decision.key });
							if (moved.isErr()) {
								return moved;
							}
							if (moved.value._tag === 'Moved') {
								ticket = moved.value.state.owner.claim;
							}
							break;
						}
						case 'RunSwitchMode': {
							const { targetMode, caller, attribution } = decision;
							const moved = await moveFrom(s, { _tag: 'SwitchMode', targetMode, caller, attribution });
							if (moved.isErr()) {
								return Result.err(finishFailure(moved.error, emptyCommandProgress(), NONE_CLEANUP));
							}
							if (moved.value._tag === 'Retry') {
								break;
							}
							if (targetMode === 'Headed') {
								return Result.ok({ _tag: 'Done', output: HEADED_SWITCH_OUTPUT });
							}
							const observed = await runAgentJob(
								moved.value.state,
								context,
								{ access: 'Read' },
								OBSERVE_COMMAND,
								'Observe',
								cancel
							);
							if (observed.isErr()) {
								return observed;
							}
							return Result.ok({
								...observed.value,
								output: HEADLESS_SWITCH_OUTPUT + '\n' + observed.value.output
							});
						}
						case 'Run':
							return await runAgentJob(s, context, decision.intent, decision.command, kind, cancel);
					}
				}
			}
		});
	}

	// EDGE_CASE: An abandoned read is waited for, stopped and waited for again before it is retired.
	const readBound = 2 * READ_GATE_ABORT_WAIT_MS + LEASE_RETIRE_TIMEOUT_MS;
	const processTeardown = computeBrowserTeardownBoundMs();
	type ShutdownWork =
		| { readonly _tag: 'Read'; readonly target: CapturedTarget }
		| { readonly _tag: 'Replacement'; readonly deadline: number; readonly pending: PendingReplacement };
	const shutdownWork = new Set<ShutdownWork>();

	async function trackWork<A, E extends CallError>(entry: ShutdownWork, run: () => Promise<Result<A, E>>) {
		shutdownWork.add(entry);
		try {
			const result = await run();
			accountResult(result);
			return result;
		} finally {
			shutdownWork.delete(entry);
			taskChanged();
		}
	}

	async function hostRead<A, E extends CallError>(
		signal: AbortSignal | undefined,
		work: (document: DocumentIdentity, cancel: WaitCancel) => Promise<Result<A, E>>
	): Promise<Result<A, E | MoveError>> {
		const s = getState();
		if (s.phase._tag !== 'Active') {
			return Result.err(stoppedError(s.phase.reason));
		}
		return withCallerCancel(normalizeWaitCancel(signal), (owned) => {
			const cancel = asSignal(signalOf(owned, sessionAbort.signal));
			return trackWork({ _tag: 'Read', target: captureTarget(page.witness()) }, () =>
				fenced(
					cancel,
					(next) => next.phase._tag !== 'Active' || next.owner.claim !== s.owner.claim,
					async function read(gated): Promise<Result<A, E | MoveError>> {
						const document = await page.document(gated);
						if (document.isErr()) {
							return Result.err(document.error);
						}
						const current = liveCheck(s.owner.claim);
						if (current.isErr()) {
							return Result.err(current.error);
						}
						const result = await page.onDocument(document.value.generation, () =>
							work(document.value, gated)
						);
						const latest = liveCheck(s.owner.claim);
						return latest.isOk() ||
							(result.isErr() && extractCleanupFailure(result.error)._tag === 'Failed')
							? result
							: Result.err(latest.error);
					}
				)
			);
		});
	}

	function hostCall(cancel: WaitCancel): NormalizedCall {
		return { caller: { _tag: 'Anonymous', callId: deps.nextCallId() }, attribution: SHARED, cancel };
	}

	async function runHostJob<A>(
		record: JobRecord,
		work: (gate: ControlledWriteGate) => Promise<Result<A, CallError>>
	): Promise<Result<A, CallError>> {
		const started = await startJob(
			record,
			() => work(record.gate),
			(value) => value.map(() => IDLE_SETTLEMENT),
			'Host'
		);
		return started.isErr() ? started : await finalizeJob(record, started.value.done, (value) => value, 'Host');
	}

	async function prepareHostWrite(
		origin: HostWriteOrigin,
		ticket: OwnerId,
		cancel: WaitCancel
	): Promise<Result<SessionState, CallError>> {
		const current = liveCheck(ticket);
		if (current.isErr()) {
			return current;
		}
		const failure = admissionError(current.value, origin._tag === 'Person' ? 'Interaction' : 'Automation');
		if (failure._tag === 'Error') {
			return Result.err(failure.error);
		}
		if (origin._tag === 'Person') {
			const slot = page.witness();
			if (current.value.owner.claim !== origin.owner || projectControl(current.value).steering !== 'person') {
				return Result.err(refusedError(STALE_MESSAGE));
			}
			if (slot._tag !== 'Ready' || slot.document.generation !== origin.generation) {
				return Result.err(pageChangedError());
			}
			const idle = await cell.waitUntil(
				(s) => s.phase._tag !== 'Active' || s.work._tag === 'Idle' || s.owner.claim !== ticket,
				cancel
			);
			return idle.isErr() ? idle : liveCheck(ticket);
		}
		const drained = await settleDrain({ _tag: 'Agent' }, cancel);
		return drained.isErr() ? drained : liveCheck(ticket);
	}

	async function writeHost<A>(
		state: SessionState,
		origin: HostWriteOrigin,
		cancel: WaitCancel,
		work: (gate: ControlledWriteGate) => Promise<Result<A, CallError>>
	): Promise<Result<A, CallError>> {
		const written = await runHostJob(
			newRecord(state, hostCall(cancel), { access: 'Write' }, origin._tag === 'Person' ? 'person' : 'host', {
				_tag: 'None'
			}),
			work
		);
		// EDGE_CASE: As in the reference harness, a person's write answers its own exit; an interrupt is the boundary's, which knows the
		// caller's cancel.
		return origin._tag === 'Person' || (written.isErr() && isInterrupt(written.error))
			? written
			: orStopped(written);
	}

	async function hostWrite<A>(
		origin: HostWriteOrigin,
		work: (gate: ControlledWriteGate) => Promise<Result<A, CallError>>,
		signal?: AbortSignal
	): Promise<Result<A, CallError>> {
		const queued = await withCallerCancel(normalizeWaitCancel(signal), function queue(owned) {
			const cancel = asSignal(signalOf(owned, sessionAbort.signal));
			const before = getState().owner.claim;
			return lane.withPermit(cancel, async function write(): Promise<Result<Result<A, CallError>, CallError>> {
				const ready = await prepareHostWrite(origin, before, cancel);
				if (ready.isErr()) {
					return Result.err(ready.error);
				}
				const exit = await writeHost(ready.value, origin, cancel, work);
				// EDGE_CASE: A person's exit is a value here, so the boundary's stop projection leaves it alone.
				return origin._tag === 'Person' || exit.isOk() ? Result.ok(exit) : Result.err(exit.error);
			});
		});
		return queued.andThen((exit) => exit);
	}

	type PersonRequest = Extract<PhysicalRequest, { _tag: 'ViewerInput' | 'ViewerFiles' | 'TemporaryClipboard' }>;
	type HostMutation<R extends PersonRequest> =
		| R
		| {
				readonly _tag: 'Stage';
				readonly request: (signal: AbortSignal) => Promise<Result<R, CallError>>;
		  };

	function submitPerson<R extends PersonRequest>(
		generation: DocumentId,
		owner: OwnerId,
		mutation: HostMutation<R>,
		signal?: AbortSignal
	): Promise<Result<PhysicalReply<R>, CallError>> {
		return hostWrite(
			{ _tag: 'Person', generation, owner },
			function perform(gate) {
				return Result.gen(async function* () {
					const slot = page.witness();
					if (slot._tag !== 'Ready' || slot.document.generation !== generation) {
						return Result.err(pageChangedError());
					}
					const target = yield* page.resolveWriteTarget(slot.document);
					const request =
						mutation._tag === 'Stage' ? yield* Result.await(mutation.request(gate.signal)) : mutation;
					const deadline =
						request._tag === 'ViewerFiles' ? WRITE_LONG_DEADLINE_MS : WRITE_ORDINARY_DEADLINE_MS;
					const written = await page.submitMutation(
						target,
						request,
						gate,
						writeUnitMetadata(request._tag, 0, deadline),
						{
							_tag: 'Override',
							check: { _tag: 'PersonInput', expectedGeneration: generation, expectedOwner: owner }
						}
					);
					return written.isErr() && request._tag === 'ViewerFiles'
						? page.discardUploads(request.files, written)
						: written;
				});
			},
			signal
		);
	}

	function drive(input: DriveInput, signal?: AbortSignal): Promise<Result<DriveResult, CallError>> {
		return withCallerCancel(normalizeWaitCancel(signal), async function driveAs(owned) {
			const ran = await driveTurn(input, asSignal(signalOf(owned, sessionAbort.signal)));
			return ran.isErr() && isTurnEnded(getState(), ran.error)
				? Result.ok({ _tag: 'TurnEnded', output: STALE_MESSAGE })
				: ran;
		});

		async function driveTurn(input: DriveInput, cancel: WaitCancel): Promise<Result<DriveResult, CallError>> {
			const op =
				input._tag === 'Activate'
					? ({ _tag: 'Activate', turn: { ...input.turn, attribution: input.attribution } } as const)
					: input;
			const moved = await movement.withPermit(cancel, function change() {
				return retire(getState(), op, cancel);
			});
			if (moved.isErr()) {
				return moved;
			}
			if (op._tag === 'Release') {
				return Result.ok({ _tag: 'Released', output: 'The person has the browser.' });
			}
			const { turn } = op;
			const norm: NormalizedCall = {
				caller: { _tag: 'Session', sessionId: turn.session, callId: deps.nextCallId() },
				attribution: turn.attribution,
				cancel
			};
			return lane.withPermit(cancel, async function observe(): Promise<Result<DriveResult, CallError>> {
				const started = await startAgentJob(
					moved.value,
					norm,
					{ access: 'Read' },
					OBSERVE_COMMAND,
					'InitialObserve'
				);
				if (started.isErr()) {
					return started;
				}
				const { record, done } = started.value;
				return completeAgent<DriveResult>(
					record,
					done,
					cancel,
					() => Result.err(refusedError(STALE_MESSAGE)),
					function activate(reply) {
						if (reply._tag !== 'Observed' || reply.publication._tag !== 'Outward') {
							return Result.err(refusedError(STALE_MESSAGE));
						}
						const delivered = deliverObserved({ _tag: 'Initial', recipient: record.job }, reply);
						if (delivered.isErr()) {
							return delivered;
						}
						return Result.ok({ ...delivered.value, _tag: 'Activated' });
					},
					(error) =>
						superseded(record.job, error)
							? Result.err(refusedError(STALE_MESSAGE))
							: orStopped(Result.err(error))
				);
			});
		}
	}

	function take(reason: string, expected: OwnerId): Promise<Result<void, CallError>> {
		return withCallerCancel(NO_CANCEL, () =>
			movement.withPermit(lifetime, async function claim() {
				const s = getState();
				const { owner } = s;
				if (
					owner._tag === 'Held' &&
					owner.hold.by === 'person' &&
					(owner.claim === expected || owner.hold.origin === expected)
				) {
					return Result.ok();
				}
				if (
					policy.askUser !== 'Enabled' ||
					owner._tag !== 'Driving' ||
					owner.start !== 'Ready' ||
					owner.claim !== expected
				) {
					return Result.err(refusedError(STALE_MESSAGE));
				}
				return (await yieldTo(s, 'person', reason, lifetime)).map(() => {});
			})
		);
	}

	function closeHold(id: string, answer: HoldAnswer): Promise<Result<'Closed' | 'NotWaiting', CallError>> {
		return withCallerCancel(NO_CANCEL, () =>
			movement.withPermit(lifetime, async function closeNotice() {
				const s = getState();
				if (s.owner._tag !== 'Held' || s.owner.hold.id !== id) {
					return Result.ok('NotWaiting');
				}
				const site =
					answer._tag === 'Answer' && policy.view._tag === 'Streamed' && policy.view.site === 'Web'
						? 'CaptureSite'
						: 'KeepSite';
				return (await retire(s, { _tag: 'Return', answer, site }, lifetime)).map(() => 'Closed');
			})
		);
	}

	async function watch(
		turn: HostTurn,
		version: number,
		ackSeq: number,
		signal?: AbortSignal
	): Promise<Result<HoldWatchResult, StoppedError | AbortedError | RefusedError>> {
		apply({ _tag: 'AckClosures', turn, through: ackSeq });
		return withCallerCancel<HoldWatchResult, StoppedError | AbortedError | RefusedError>(
			normalizeWaitCancel(signal),
			(owned) =>
				withDeadline(60_000, 'Hold watch timed out.', async function wait(timeout) {
					const result = await cell.waitUntil(
						(s) => {
							const holds = holdsFor(s, turn);
							return (
								s.phase._tag !== 'Active' ||
								holds._tag !== 'Open' ||
								s.remote._tag === 'Gone' ||
								holds.version !== version
							);
						},
						asSignal(signalOf(owned, timeout))
					);
					if (result.isErr() && !timeout.aborted) {
						return result;
					}
					const s = result.isOk() ? result.value : getState();
					if (s.phase._tag !== 'Active') {
						return Result.err(stoppedError(s.phase.reason));
					}
					const holds = holdsFor(s, turn);
					if (holds._tag === 'None') {
						return Result.ok({ _tag: 'ended', closures: EMPTY_CLOSURES });
					}
					const { closures } = holds;
					if (s.remote._tag === 'Gone') {
						return Result.ok({ _tag: 'page-lost', visibilityVersion: s.visibilityVersion, closures });
					}
					if (holds._tag === 'Released') {
						return Result.ok({ _tag: 'ended', closures });
					}
					const owner = publishedAuthority(s.owner);
					const cursor = { version: holds.version, settled: owner.claim, closures };
					return Result.ok(
						owner._tag === 'Held'
							? { ...cursor, _tag: 'held', input: holdNotice(owner.hold) }
							: { ...cursor, _tag: 'watching' }
					);
				})
		);
	}

	async function fence(turn: HostTurn, ackSeq: number): Promise<Result<IdleFenceResult, CallError>> {
		// EDGE_CASE: As in the reference harness, a fence that waits through the session's stop answers that its turn ended.
		const acquired = await permitOr(
			movement,
			NO_CANCEL,
			(s) => s.owner._tag === 'Moving',
			(s) => s
		);
		if (acquired.isErr()) {
			return acquired;
		}
		const { value } = acquired;
		try {
			const s = value._tag === 'State' ? value.value : getState();
			if (s.remote._tag === 'Gone') {
				return Result.ok({ _tag: 'PageHidden', visibilityVersion: s.visibilityVersion, output: '' });
			}
			const holds = holdsFor(s, turn);
			if (holds._tag !== 'Open') {
				return Result.ok({ _tag: 'Ended' });
			}
			if (s.owner._tag === 'Moving') {
				return Result.ok({ _tag: 'Moving', movement: s.owner.claim });
			}
			if (s.owner._tag === 'Held' || holds.latestSeq > ackSeq) {
				return Result.ok({ _tag: 'Active', version: holds.version, latestSeq: holds.latestSeq });
			}
			return (await retire(s, { _tag: 'Release', turn }, lifetime)).map(() => ({ _tag: 'Released' }));
		} finally {
			if (value._tag === 'Permit') {
				value.permit.release();
			}
		}
	}

	function fenceIdle(turn: HostTurn, ackSeq: number): Promise<Result<IdleFenceResult, CallError>> {
		return withCallerCancel(NO_CANCEL, () => fence(turn, ackSeq));
	}

	async function observeHandBack(
		turn: HostTurn,
		seq: number,
		signal?: AbortSignal
	): Promise<Result<HandBackObservation, CallError>> {
		function classify(s: SessionState): Result<HandBackObservation, CallError> {
			return s.remote._tag === 'Gone'
				? Result.err(s.remote.error)
				: Result.ok({ _tag: holdsFor(s, turn)._tag === 'Open' ? 'Changing' : 'TurnEnded' });
		}
		if (!ownsClosure(getState(), turn, seq)) {
			return classify(getState());
		}
		const delivery: DeliveryMode = { _tag: 'HandBack', turn, seq };
		const delivered = await hostRead<HandBackObservation, CallError>(
			signal,
			async function capture(_document, cancel) {
				const deliveryStack = createCleanupStack(cleanupReporter);
				const work: CaptureRequest = {
					_tag: 'Observe',
					delivery,
					deliveryStack,
					screenshotMode: 'Always',
					clip: { _tag: 'None' },
					outline: 'Auto',
					refs: 'Auto'
				};
				async function observe(): Promise<Result<HandBackObservation, CallError>> {
					const observed = await fenced(
						cancel,
						(s) => !ownsClosure(s, turn, seq),
						async function read(gated) {
							const [sample, view] = await Promise.all([
								page.capture(work, gated),
								policy.view._tag === 'Streamed'
									? page
											.tabs(gated)
											.then((result) =>
												result.map((tabs) => ({ _tag: 'Streamed', tabs }) as const)
											)
									: Result.ok({ _tag: 'Page' } as const)
							]);
							if (sample.isErr()) {
								return view.isErr()
									? finishOperation(
											Result.err(sample.error),
											emptyCommandProgress(),
											extractCleanupFailure(view.error)
										)
									: sample;
							}
							return view.isErr() ? view : Result.ok({ sample: sample.value, view: view.value });
						}
					);
					if (observed.isErr()) {
						return observed;
					}
					if (!ownsClosure(getState(), turn, seq)) {
						return classify(getState());
					}
					const { sample, view } = observed.value;
					if (sample.screenshot._tag !== 'Image') {
						return classify(getState());
					}
					const accepted = commitDelivery(delivery, { _tag: 'Screenshot' }, { _tag: 'Sample', ...sample });
					if (accepted.isErr()) {
						return classify(getState());
					}
					return Result.ok({
						_tag: 'Observed',
						view:
							view._tag === 'Streamed'
								? {
										_tag: view._tag,
										tabs: view.tabs.map((tab) => ({
											...tab,
											title: textProjector.project(tab.title),
											url: textProjector.projectUrl(tab.url, 'Full')
										}))
									}
								: view,
						output: projectBrowserText(textProjector, observationText(sample, 'Heading')),
						url: textProjector.projectUrl(sample.document.url, 'Full'),
						title: textProjector.project(sample.title),
						screenshot: toBase64(sample.screenshot.bytes),
						...(accepted.value._tag === 'Block' && { refs: accepted.value.text })
					});
				}
				let result: Result<HandBackObservation, CallError>;
				let closed: CleanupAttachment;
				try {
					result = await observe();
				} finally {
					closed = attachmentOf(await deliveryStack.close());
				}
				return closed._tag === 'None' ? result : finishOperation(result, emptyCommandProgress(), closed);
			}
		);
		if (delivered.isOk()) {
			return delivered;
		}
		const s = getState();
		return !ownsClosure(s, turn, seq) || isOpenPrompt(s.work) || delivered.error._tag === 'PageChanged'
			? classify(s)
			: delivered;
	}

	async function answerPrompt(prompt: PromptIdentity, decision: PromptDecision): Promise<Result<void, CallError>> {
		const s = getState();
		if (s.phase._tag !== 'Active') {
			return Result.err(stoppedError(s.phase.reason));
		}
		if (!isOpenPrompt(s.work) || s.work.opening.by !== 'person' || !samePrompt(s.work.opening.prompt, prompt)) {
			return Result.err(refusedError(NO_PROMPT_MESSAGE));
		}
		const { openingId } = s.work.opening;
		const record = newRecord(s, hostCall(lifetime), { access: 'Resolve', openingId }, 'person', { _tag: 'None' });
		return runHostJob(record, async function answer() {
			const answered = await resolveOpening(record.job, openingId, decision, { _tag: 'Keep' });
			return answered._tag === 'Answered'
				? Result.ok()
				: Result.err(presentOpeningFailure(answered, record.gate));
		});
	}

	async function dismissBlockingPrompt(id: string, signal: AbortSignal): Promise<void> {
		const cancel = asSignal(signalOf(asSignal(signal), sessionAbort.signal));
		for (;;) {
			const watched = await cell.waitUntil(
				(s) =>
					s.owner._tag !== 'Held' ||
					s.owner.hold.id !== id ||
					(isOpenPrompt(s.work) && s.work.opening.by === 'person'),
				cancel
			);
			if (watched.isErr() || watched.value.owner._tag !== 'Held' || watched.value.owner.hold.id !== id) {
				return;
			}
			const { work } = watched.value;
			if (!isOpenPrompt(work)) {
				return;
			}
			apply({ _tag: 'RetirePrompt', prompt: work.opening.prompt });
			await observeOpening(work.opening.openingId, cancel);
		}
	}

	async function visit(
		url: Parameters<HostControl['visit']>[0],
		signal?: AbortSignal
	): Promise<Result<string, CallError>> {
		const attached = await awaitHostView('Brief', signal);
		if (attached.isErr()) {
			return attached;
		}
		return (
			await hostWrite(
				{ _tag: 'Host' },
				async function navigate(gate) {
					return page.navigate(
						{ _tag: 'Visit', url },
						gate,
						writeUnitMetadata('visit', 0, WRITE_LONG_DEADLINE_MS)
					);
				},
				signal
			)
		).map(function route({ document }) {
			const state = appTarget.current();
			const address = URL.parse(document.url);
			if (
				address !== null &&
				state._tag === 'AppTarget' &&
				state.target._tag === 'Stable' &&
				address.origin === state.target.spec.upstream
			) {
				return textProjector.redact(address.pathname + address.search + address.hash);
			}
			return textProjector.projectUrl(document.url, 'Full');
		});
	}

	type ReloadTarget =
		| { readonly _tag: 'Current' }
		| {
				readonly _tag: 'Attachment';
				readonly generation: DocumentId;
				readonly grant: RemoteGrant;
		  };

	async function reloadAttachment(target: ReloadTarget, signal?: AbortSignal): Promise<Result<void, CallError>> {
		function eligible(): Result<
			{ readonly _tag: 'Ready'; readonly document: DocumentIdentity } | { readonly _tag: 'Skip' },
			CallError
		> {
			const s = getState();
			const slot = page.witness();
			if (s.phase._tag !== 'Active') {
				return Result.err(stoppedError(s.phase.reason));
			}
			if (slot._tag !== 'Ready' || s.remote._tag !== 'Attached' || !isRemoteAttached(s.remote, slot)) {
				return target._tag === 'Attachment' ? Result.ok({ _tag: 'Skip' }) : Result.err(pageHidden(s));
			}
			const app = appTarget.current();
			const doc = slot.document;
			return (target._tag === 'Attachment' &&
				(target.grant !== s.remote.grant || target.generation !== doc.generation)) ||
				app._tag !== 'AppTarget' ||
				doc.sourceRevision >= app.refreshFloor ||
				(app.target._tag === 'Stable' ? app.target.spec : app.target.candidate).epoch !==
					s.remote.drive.peer.targetEpoch
				? Result.ok({ _tag: 'Skip' })
				: Result.ok({ _tag: 'Ready', document: doc });
		}
		const check = eligible();
		if (check.isErr() || check.value._tag === 'Skip') {
			return check.map(() => {});
		}
		return withCallerCancel(normalizeWaitCancel(signal), function queue(owned) {
			const cancel = asSignal(signalOf(owned, sessionAbort.signal));
			const origin = { _tag: 'Host' } as const;
			return lane.withPermit(cancel, async function admit() {
				const queued = eligible();
				if (queued.isErr() || queued.value._tag === 'Skip') {
					return queued.map(() => {});
				}
				const ready = await cell.waitUntil(
					(s) => s.owner._tag !== 'Moving' || s.phase._tag !== 'Active',
					cancel
				);
				if (ready.isErr()) {
					return ready;
				}
				const prepared = await prepareHostWrite(origin, ready.value.owner.claim, cancel);
				if (prepared.isErr()) {
					return prepared;
				}
				const current = eligible();
				if (current.isErr() || current.value._tag === 'Skip') {
					return current.map(() => {});
				}
				const { document } = current.value;
				return writeHost(prepared.value, origin, cancel, async function reloadPage(gate) {
					function attachment(target: WriteTarget): Result<void, DriverError> {
						const latest = eligible();
						return latest.isOk() &&
							latest.value._tag === 'Ready' &&
							sameAttachment(document, target.document) &&
							sameAttachment(latest.value.document, target.document)
							? Result.ok()
							: Result.err(pageChangedError());
					}
					const navigated = await withDeadline(
						DESIGN_RELOAD_TIMEOUT_MS,
						DESIGN_RELOAD_TIMEOUT,
						async function bounded(timeout) {
							const reloaded = await page.navigate(
								{ _tag: 'Reload' },
								gate.withTargetCheck(attachment, asSignal(timeout)),
								writeUnitMetadata('reload', 0, WRITE_LONG_DEADLINE_MS)
							);
							return reloaded.isErr() &&
								timeout.aborted &&
								!gate.signal.aborted &&
								extractCleanupFailure(reloaded.error)._tag === 'None'
								? Result.err(refusedError(DESIGN_RELOAD_TIMEOUT))
								: reloaded;
						}
					);
					if (navigated.isErr()) {
						return navigated;
					}
					return page.onDocument(navigated.value.document.generation, () =>
						page.settle(
							WRITE_ORDINARY_DEADLINE_MS,
							NAVIGATION_SETTLE_POLICY,
							'Action',
							asSignal(gate.signal)
						)
					);
				});
			});
		});
	}

	async function reload(signal?: AbortSignal): Promise<Result<void, CallError>> {
		const attached = await awaitHostView('Brief', signal);
		return attached.isErr() ? attached : reloadAttachment({ _tag: 'Current' }, signal);
	}

	function startReloadOnAttach(): () => void {
		const subscription = new AbortController();
		let last: Presence<RemoteGrant> = { _tag: 'Absent' };
		const unsubscribe = cell.subscribe(function attached(s) {
			if (
				s.phase._tag !== 'Active' ||
				s.remote._tag !== 'Attached' ||
				(last._tag === 'Present' && last.value === s.remote.grant)
			) {
				return;
			}
			last = { _tag: 'Present', value: s.remote.grant };
			const slot = page.witness();
			if (slot._tag === 'Ready') {
				void reloadAttachment(
					{ _tag: 'Attachment', generation: slot.document.generation, grant: s.remote.grant },
					subscription.signal
				).then(function finished(result) {
					// EDGE_CASE: A reload its subscription or a session stop cut short did not fail.
					if (result.isErr() && !isInterrupt(result.error)) {
						journal.append(
							'reload_failed',
							{ error: textProjector.projectError(result.error).message },
							SHARED
						);
					}
				});
			}
		});
		function cancel(): void {
			subscription.abort('Attachment reload subscription ended.');
			unsubscribe();
			sessionAbort.signal.removeEventListener('abort', cancel);
		}
		sessionAbort.signal.addEventListener('abort', cancel);
		if (sessionAbort.signal.aborted) {
			cancel();
		}
		return cancel;
	}

	async function retarget(
		url: string,
		publicUrl: Parameters<AppTargetHost['retarget']>[1],
		signal?: AbortSignal
	): Promise<Result<RetargetResult, CallError>> {
		async function change(gate: ControlledWriteGate): Promise<Result<RetargetResult, CallError>> {
			const { remote } = getState();
			if (remote._tag === 'Gone') {
				return Result.err(remote.error);
			}
			const cancel = asSignal(gate.signal);
			let replacement: StagedReplacement = { _tag: 'None' };
			let switching: Promise<Result<void, MoveError>> = Promise.resolve(Result.ok());
			function stage(tab: ReplacedTab) {
				replacement = { _tag: 'Staged', tab };
			}
			async function end(ending: (tab: ReplacedTab) => Promise<void>) {
				const held = replacement;
				if (held._tag === 'Staged') {
					replacement = { _tag: 'None' };
					await ending(held.tab);
				}
			}
			function restore(tab: ReplacedTab) {
				return tab.restore();
			}
			async function replace(address: string) {
				await end(restore);
				return page.replaceTab(address, gate, writeUnitMetadata('retarget', 0, WRITE_LONG_DEADLINE_MS), stage);
			}
			let result: Awaited<ReturnType<AppTargetHost['retarget']>>;
			let ending = restore;
			try {
				result = await appTarget.retarget(
					url,
					publicUrl,
					async function attach(spec) {
						if (remote._tag === 'Idle') {
							return Result.ok();
						}
						if (remote._tag !== 'Disabled') {
							return awaitApp('Target', spec.epoch, cancel);
						}
						switching = switching.then(() => replace(spec.address));
						return switching;
					},
					gate.signal
				);
				if (result.isOk()) {
					const { upstream } = result.value.previous;
					ending = (tab) => tab.commit(upstream);
				}
			} finally {
				// EDGE_CASE: A host may answer while the switch it asked for is still under way.
				await switching;
				await end(ending);
			}
			if (result.isErr()) {
				return Result.err(result.error);
			}
			if (remote._tag === 'Idle') {
				return Result.ok({ _tag: 'AppliedDirectly', output: '' });
			}
			const attached =
				remote._tag === 'Disabled' ? Result.ok() : await awaitApp('Target', result.value.target.epoch, cancel);
			return Result.ok({
				_tag: 'Switched',
				output: '',
				attachment: attached.isOk()
					? { _tag: 'Attached' }
					: { _tag: 'Unavailable', reason: textProjector.projectError(attached.error).message }
			});
		}
		return hostWrite({ _tag: 'Host' }, change, signal);
	}

	function personNavigate(
		generation: DocumentId,
		owner: OwnerId,
		intent: PersonNavigation,
		signal?: AbortSignal
	): Promise<Result<void, CallError>> {
		async function move(gate: ControlledWriteGate): Promise<Result<void, CallError>> {
			const scoped = gate.withTargetCheck((target, previous) =>
				previous === 'Applied' || target.document.generation === generation
					? Result.ok()
					: Result.err(pageChangedError())
			);
			const unit = writeUnitMetadata('navigate', 0, WRITE_LONG_DEADLINE_MS);
			const moved = await page.navigate(intent, scoped, unit);
			// EDGE_CASE: A person's back or forward with nowhere to go does nothing.
			return moved.isErr() &&
				intent._tag === 'History' &&
				moved.error._tag === 'Refused' &&
				moved.error.message === noHistoryEntry(intent.direction)
				? Result.ok()
				: moved.map(() => {});
		}
		return hostWrite({ _tag: 'Person', generation, owner }, move, signal);
	}

	async function view(
		input: Parameters<HostControl['view']>[0],
		signal?: AbortSignal
	): Promise<Result<ViewOpenResult, CallError>> {
		async function open(gate: ControlledWriteGate): Promise<Result<ViewOpenResult, CallError>> {
			const cancel = asSignal(gate.signal);
			return Result.gen(async function* () {
				const document = yield* Result.await(page.document(cancel));
				const app = appTarget.current();
				const pending = app._tag === 'AppTarget' && document.sourceRevision < app.refreshFloor;
				const stale = pending || (app._tag === 'AppTarget' && app.sourceRevision > document.sourceRevision);
				const intent: NavigationIntent =
					pending && input.path._tag === 'Current'
						? { _tag: 'Reload' }
						: { _tag: 'Design', path: input.path, load: stale ? 'Fresh' : 'Route' };
				const scoped = gate.withTargetCheck((target, previous) =>
					previous === 'Applied' || sameAttachment(document, target.document)
						? Result.ok()
						: Result.err(pageChangedError())
				);
				const navigated = yield* Result.await(
					page.navigate(intent, scoped, writeUnitMetadata('view', 0, WRITE_LONG_DEADLINE_MS))
				);
				const arrived = navigated.document;
				if (navigated.movement === 'none' && !sameAttachment(document, arrived)) {
					return Result.err(pageChangedError());
				}
				return page.onDocument(arrived.generation, async function observe(): Promise<
					Result<ViewOpenResult, CallError>
				> {
					const settled = await page.settle(
						WRITE_ORDINARY_DEADLINE_MS,
						NAVIGATION_SETTLE_POLICY,
						'Action',
						cancel
					);
					if (settled.isErr()) {
						return settled;
					}
					const { scrollTo } = input;
					if (scrollTo._tag === 'Text') {
						const scrolled = await page.evaluate(arrived, 'scrollToText', [scrollTo.text], {
							_tag: 'Write',
							gate,
							unit: writeUnitMetadata('scroll to text')
						});
						if (scrolled.isErr() && scrolled.error._tag !== 'Refused') {
							return scrolled;
						}
					}
					return (await page.evaluate(arrived, 'passwordVisible', [], { _tag: 'Read', cancel })).map(
						(signIn) => ({ _tag: 'Opened', output: 'The page is open.', signIn })
					);
				});
			});
		}
		const attached = await awaitHostView(input.patient ? 'Patient' : 'Brief', signal);
		return attached.isErr() ? attached : hostWrite({ _tag: 'Host' }, open, signal);
	}

	async function hostCapture(kind: 'Look' | 'Snapshot', signal?: AbortSignal): Promise<Result<DoneReply, MoveError>> {
		const taken = await hostRead(signal, function capture(_document, cancel) {
			return page.capture({ _tag: kind }, cancel);
		});
		if (taken.isErr()) {
			return kind === 'Snapshot' && (taken.error._tag === 'PageHidden' || taken.error._tag === 'PageChanged')
				? Result.ok(EMPTY_REPLY)
				: taken;
		}
		const sample = taken.value;
		if (sample.screenshot._tag !== 'Image') {
			return Result.err(refusedError('A browser screenshot was not captured.'));
		}
		const screenshot = toBase64(sample.screenshot.bytes);
		if (kind === 'Snapshot') {
			return Result.ok({ _tag: 'Done', output: coordinatesFor(sample.screenshot.imageSize), screenshot });
		}
		const text = observationText(sample, 'Heading');
		return Result.ok(
			done(
				sample.problem.length === 0 ? text : { ...text, output: text.output + ' | ' + sample.problem },
				sample.document.url,
				screenshot
			)
		);
	}

	function restore(state: SavedSiteStatePayload, signal?: AbortSignal): Promise<Result<void, CallError>> {
		return hostWrite(
			{ _tag: 'Host' },
			function restoreSite(gate) {
				return page.restoreSite(state, gate, writeUnitMetadata('restore site'));
			},
			signal
		);
	}

	function subscribeRemoteDemand(listener: (demand: RemoteDemand) => void): () => void {
		let last: Presence<DriveClaim | RemoteGrant | 'None'> = { _tag: 'Absent' };
		return cell.subscribe(function changed({ phase, remote }) {
			const demand: RemoteDemand =
				phase._tag !== 'Active'
					? { _tag: 'None' }
					: remote._tag === 'Binding'
						? { _tag: 'Drive', drive: remote.drive }
						: remote._tag === 'Adopting'
							? { _tag: 'Adopt', grant: remote.grant }
							: { _tag: 'None' };
			const id = demand._tag === 'Drive' ? demand.drive : demand._tag === 'Adopt' ? demand.grant : 'None';
			if (last._tag === 'Absent' || last.value !== id) {
				last = { _tag: 'Present', value: id };
				listener(demand);
			}
		});
	}

	const listeners = new Set<(reason: string) => void>();
	function onTerminated(listener: (reason: string) => void): () => void {
		const { phase } = getState();
		if (phase._tag === 'Stopped') {
			invokeObserver('session terminated', listener, textProjector.project(phase.reason));
		} else {
			listeners.add(listener);
		}
		return function unsubscribe() {
			listeners.delete(listener);
		};
	}

	function ownership(): Result<PublicOwnershipMetadata, StoppedError | RefusedError> {
		const { phase } = getState();
		if (phase._tag !== 'Active') {
			return Result.err(stoppedError(phase.reason));
		}
		const current = binding.current();
		switch (current._tag) {
			case 'Live':
				return Result.ok(current.ownership);
			case 'Terminated':
				return Result.err(stoppedError(beginClose(current.reason, 'Notify').reason));
			default:
				return Result.err(refusedError('No browser is currently bound to the session.'));
		}
	}

	function close(reason = 'Session closed.'): Promise<CloseResult> {
		return beginClose(reason, 'ReturnOnly').task;
	}

	function beginClose(reason: string, notification: 'ReturnOnly' | 'Notify') {
		if (notification === 'Notify') {
			transitionCloseReport({ _tag: 'Notify' });
		}
		const { phase } = getState();
		if (phase._tag === 'Stopped') {
			return {
				reason: phase.reason,
				task: Promise.resolve(projected(phase.closeResult))
			};
		}
		if (phase._tag === 'Closing') {
			return { reason: phase.reason, task: phase.closeTask };
		}
		const closed = Promise.withResolvers<Result<void, CleanupFailedError>>();
		apply({ _tag: 'Stop', reason, closeTask: closed.promise });
		sessionAbort.abort(reason);
		void finishClose(reason, closed.resolve);
		return { reason, task: closed.promise };
	}

	async function finishClose(reason: string, resolve: (result: CloseResult) => void): Promise<void> {
		function settleClose(proof: 'Retained' | 'Complete'): void {
			const before = closeReport;
			let result: CloseResult;
			if (before._tag === 'Settled') {
				result = before.result;
			} else {
				const cleanup = cleanupOf(closeFailures);
				result = cleanup._tag === 'None' ? Result.ok() : Result.err(textProjector.projectError(cleanup.error));
			}
			if (proof === 'Complete' && send({ _tag: 'FinishClose', result }).isErr()) {
				return;
			}
			if (before._tag === 'Collecting') {
				transitionCloseReport({ _tag: 'Settle', result });
				resolve(result);
			}
			if (proof === 'Complete') {
				const terminal = [...listeners];
				listeners.clear();
				const stopped = textProjector.project(reason);
				for (const listener of terminal) {
					invokeObserver('session terminated', listener, stopped);
				}
			}
		}

		async function join<A>(step: string, task: Promise<A>, ms: number, onExpiry: () => Promise<void>): Promise<A> {
			const settled = await awaitBounded(task, ms);
			if (settled._tag === 'Settled') {
				return settled.value;
			}
			recordCleanup({
				step,
				kind: 'Error',
				error:
					settled._tag === 'TimedOut'
						? stoppedError(step + ' did not settle by its shutdown deadline.')
						: writeDefect(settled.cause)
			});
			const retirement = onExpiry();
			settleClose('Retained');
			await retirement;
			return task;
		}

		function retireOutstanding(): Promise<void> {
			const targets = new Map<WriteTarget['lease'], WriteTarget>();
			const tasks: Promise<void>[] = [];
			function add(target: WriteTarget): void {
				targets.set(target.lease, target);
			}
			for (const record of jobs.values()) {
				if (record.lifecycle.get().worker._tag !== 'Running') {
					continue;
				}
				const pending = record.gate.pendingWrite();
				if (pending._tag === 'Physical') {
					add(pending.target);
				} else if (record.target._tag === 'Target') {
					add(record.target.value);
				}
			}
			for (const work of shutdownWork) {
				if (work._tag === 'Replacement') {
					tasks.push(work.pending.retire().then(accountResult));
				} else if (work.target._tag === 'Target') {
					add(work.target.value);
				}
			}
			for (const opening of openings.values()) {
				if (opening.target._tag === 'Target') {
					add(opening.target.value);
				}
			}
			for (const target of targets.values()) {
				tasks.push(page.retireLease(target).then(accountResult));
			}
			return Promise.all(tasks).then(() => {});
		}

		function pendingPromptBound(now: number): number {
			let bound = 0;
			for (const opening of openings.values()) {
				bound = Math.max(
					bound,
					opening._tag === 'Open'
						? PROMPT_DISMISS_TIMEOUT_MS + LEASE_RETIRE_TIMEOUT_MS
						: opening.deadline - now
				);
			}
			return bound;
		}

		const now = performance.now();
		let workBound = pendingPromptBound(now);
		for (const work of shutdownWork) {
			workBound = Math.max(workBound, work._tag === 'Read' ? readBound : work.deadline - now);
		}
		for (const record of jobs.values()) {
			const { worker } = record.lifecycle.get();
			const write = record.gate.pendingWrite();
			workBound = Math.max(
				workBound,
				worker._tag === 'Publishing' || worker._tag === 'PreparingEvidence'
					? worker.deadline - now
					: write._tag === 'Physical'
						? write.deadline - now
						: worker._tag === 'Running' && record.job.access === 'Write'
							? WRITE_ORDINARY_DEADLINE_MS
							: readBound
			);
		}
		const clear = await evidence.waitForClear();
		if (clear._tag === 'Expired') {
			recordCleanup({ step: 'Join browser evidence', kind: 'Error', error: clear.error });
			settleClose('Retained');
		} else if (clear._tag === 'Settled' && clear.result.isErr()) {
			recordCleanup({ step: 'join evidence', kind: 'Error', error: clear.result.error });
		}
		await join('Join admitted browser work', drainWork(), workBound - (performance.now() - now), retireOutstanding);
		const evidenceResult =
			clear._tag === 'Expired'
				? await clear.done
				: await join(
						'Join browser evidence',
						evidence.settleAll(),
						evidence.remainingBoundMs(),
						async () => {}
					);
		if (evidenceResult.isErr()) {
			recordCleanup({ step: 'join evidence', kind: 'Error', error: evidenceResult.error });
		}
		// EDGE_CASE: Seal admission before checking the physical registry; no prompt can enter after this barrier.
		stopPromptFeed();
		await join(
			'Join browser prompts',
			taskUpdates.waitUntil(() => openings.size === 0),
			pendingPromptBound(performance.now()),
			retireOutstanding
		);
		accountResult(await cleanupStack.close());
		settleClose('Complete');

		async function drainWork(): Promise<void> {
			await Promise.all([movement.drain(), lane.drain()]);
			await taskUpdates.waitUntil(
				() => jobs.size === 0 && shutdownWork.size === 0 && shutdownBlocker(getState())._tag === 'Drained'
			);
		}
	}

	// EDGE_CASE: A cause can quote a secret, so every Result a public member answers is projected here.
	function projected<A, E extends BrowserError>(result: Result<A, E>): Result<A, E> {
		if (result.isOk()) {
			return result;
		}
		const error = textProjector.projectError(result.error);
		return error === result.error ? result : Result.err(error);
	}
	function exit<Args extends readonly unknown[], A, E extends BrowserError>(
		run: (...args: Args) => Promise<Result<A, E>>
	): (...args: Args) => Promise<Result<A, E>> {
		return async (...args) => projected(await run(...args));
	}

	function snapshot(s: SessionState): ControlSnapshot {
		const view = projectControl(s);
		return view.phase._tag === 'Active'
			? view
			: { ...view, phase: { _tag: view.phase._tag, reason: textProjector.project(view.phase.reason) } };
	}

	function projectSlot(slot: PageSlotView): PageSlotView {
		switch (slot._tag) {
			case 'Ready': {
				const { document } = slot;
				return Object.freeze({
					...slot,
					document: Object.freeze({
						...document,
						url: textProjector.projectUrl(document.url, 'PathAndQuery')
					})
				});
			}
			case 'Recovering':
				return Object.freeze({ ...slot, error: textProjector.projectError(slot.error) });
			case 'Unavailable':
			case 'Failed':
				return Object.freeze({ ...slot, error: textProjector.projectError(slot.error) });
			default:
				return Object.freeze({ ...slot });
		}
	}

	const host: HostControl = {
		current() {
			return snapshot(getState());
		},
		subscribe(listener) {
			return cell.subscribe((s) => listener(snapshot(s)));
		},
		drive: exit(drive),
		take: exit(take),
		closeHold: exit(closeHold),
		watch: exit(watch),
		fenceIdle: exit(fenceIdle),
		observeHandBack: exit(observeHandBack),
		answerPrompt: exit(answerPrompt),
		dismissBlockingPrompt,
		visit: exit(visit),
		reload: exit(reload),
		startReloadOnAttach,
		retarget: exit(retarget),
		view: exit(view),
		restore: exit(restore),
		subscribeRemoteDemand,
		look: exit((signal) => hostCapture('Look', signal)),
		snapshot: exit((signal) => hostCapture('Snapshot', signal)),
		captureSiteState: exit(page.readSiteState),
		problem: exit(page.problem),
		rememberedRoute: page.rememberedRoute,
		clearDiagnostics: page.clearDiagnostics,
		personInput: exit((generation, owner, input, signal) =>
			submitPerson(generation, owner, { _tag: 'ViewerInput', input }, signal)
		),
		personNavigate: exit(personNavigate),
		subscribeChooser: page.subscribeChooser,
		hoverIcon: exit((generation, x, y, signal) =>
			hostRead(signal, function hover(document, cancel) {
				return document.generation === generation
					? page.hoverIcon(generation, x, y, cancel)
					: Promise.resolve(Result.err(pageChangedError()));
			})
		),
		applyViewerFiles: exit((generation, owner, destination, rawPaths, signal) =>
			submitPerson(
				generation,
				owner,
				{
					_tag: 'Stage',
					async request(signal) {
						return (await page.stageUploads(rawPaths, signal)).map((files) => ({
							_tag: 'ViewerFiles',
							destination,
							files
						}));
					}
				},
				signal
			)
		),
		chooseFiles: exit((generation, owner, chooserId, rawPaths, signal) =>
			hostWrite(
				{ _tag: 'Person', generation, owner },
				async function choose(gate) {
					const files = await page.stageUploads(rawPaths, gate.signal);
					if (files.isErr()) {
						return files;
					}
					const chosen = await page.choose(generation, chooserId, files.value, gate);
					return chosen.isErr() ? page.discardUploads(files.value, chosen) : chosen;
				},
				signal
			)
		),
		readClipboardTemporary: exit((generation, owner, signal) =>
			submitPerson(generation, owner, { _tag: 'TemporaryClipboard' }, signal)
		),
		reportRemoteEvent(event) {
			return apply(event).isOk() ? 'Applied' : 'Superseded';
		},
		adoptRemoteDocument: exit((grant, acquireLease, signal) =>
			page.adoptRemoteDocument(grant, acquireLease, asSignal(signal))
		),
		acquireRecordingCast: cast.acquireRecorder,
		acquireViewerCast: cast.acquireViewer
	};
	function bind(step: string, unsubscribe: () => void): void {
		cleanupStack.defer(step, function unbind() {
			unsubscribe();
			return Result.ok();
		});
	}
	bind('session task feed', unsubscribeTasks);
	bind('session clock', () => transitionClock({ _tag: 'None' }));
	bind(
		'session state feed',
		cell.subscribe((s) => transitionClock(clockOf(s.remote)))
	);
	bind(
		'session page feed',
		page.subscribeSlot(function changed() {
			apply({ _tag: 'Document' });
		})
	);
	bind(
		'session target feed',
		appTarget.subscribe(function changed(state) {
			if (state._tag === 'AppTarget') {
				const spec = state.target._tag === 'Stable' ? state.target.spec : state.target.candidate;
				apply({ _tag: 'Target', target: spec.epoch });
			}
		})
	);
	const stopPromptFeed = page.subscribePrompts(receivePrompt);
	bind(
		'session binding feed',
		binding.subscribe(function changed(state) {
			if (state._tag === 'Terminated') {
				void beginClose(state.reason, 'Notify');
			}
		})
	);

	const call = exit(dispatch);
	const session: BrowserSession = {
		policy,
		plan,
		host,
		ownership: () => projected(ownership()),
		dispatch: (tool, rawInput, options) => call(tool, rawInput, options),
		act: (input, options) => call(BROWSER_TOOL_IDS.act, input, options, 'OmitUndefined'),
		read: (input, options) => call(BROWSER_TOOL_IDS.read, input, options),
		script: (input, options) => call(BROWSER_TOOL_IDS.script, input, options, 'OmitUndefined'),
		relaunchMode: (mode, options) =>
			call(
				BROWSER_TOOL_IDS.act,
				{ steps: [{ action: 'session_mode', mode: mode === 'Headed' ? 'headed' : 'headless' }] },
				options
			),
		counters: deps.authority.counters,
		downloads: exit(async (mode, cancel) => (await page.downloads(mode, cancel)).map(({ items }) => items)),
		subscribeSlot(listener) {
			return page.subscribeSlot((slot) => invokeObserver('session slot', listener, projectSlot(slot)));
		},
		subscribeJournal: journal.subscribe.bind(journal),
		subscribeCursor: page.subscribeCursor,
		registerSecret: privacy.registerPrivate.bind(privacy),
		onTerminated,
		close,
		async [Symbol.asyncDispose]() {
			const result = await beginClose('Session disposed.', 'Notify').task;
			if (result.isErr()) {
				throw result.error;
			}
		}
	};
	return { session, commitRemoteInstall };
}
