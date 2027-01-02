/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/// <reference lib="es2024.string" />

import type { Result } from 'better-result';

import type { AxFallbackResult, AxRequest, PointerOutcome } from '../shared/browser-semantics.ts';
import type { DriverCastBridge } from './cast.ts';
import type { Finalizer } from './cleanup.ts';
import type { PreparedFormField, PreparedFormTarget } from './commands.ts';
import type { DisplayMode, OperationAllowance, ResolvedSessionPolicy } from './config.ts';
import type { AppTargetHost, SavedSiteStatePayload, ViewerDirectFiles, ViewerPersonInput } from './control.ts';
import type {
	AcquireError,
	CleanupAttachment,
	CleanupFailedError,
	CleanupStepFailure,
	CommandProgress,
	DriverError,
	PageChangedError,
	PageCrashedError,
	UnitProgress
} from './errors.ts';
import type { JsonRecord } from './format.ts';
import type { PageFunctionId, PageFunctionResult, PageFunctions } from './page-functions.ts';
import type { CheckedClickRequest, DirectPointerAction, PhysicalTravelIntent } from './page.ts';
import type { JournalPublisher, PrivacyVault } from './privacy.ts';
import type {
	ControlSnapshot,
	DocumentGrant,
	DocumentGrantStatus,
	DocumentId,
	DocumentIdentity,
	DriverPublication,
	OwnerId,
	Prompt,
	PromptDecision,
	PromptDispatchOutcome,
	ViewportSize
} from './session-machine.ts';
import type { Activity, DomQuietCall, QuietOperation } from './settle.ts';
import type { WaitCancel } from './signal.ts';
import type { ActStep, ClipChoice } from './tool-schema.ts';

export type Feature<A> = { readonly _tag: 'Unsupported' } | { readonly _tag: 'Available'; readonly operations: A };

export interface DriverCapabilities {
	readonly operations: OperationAllowance;
	readonly uploadTransport: UploadTransport;
	readonly permissionWrites: 'Owned' | 'Denied';
	readonly storageWrites: 'Owned' | 'Denied';
}

export interface DriverAcquireContext {
	readonly signal: AbortSignal;
	readonly policy: ResolvedSessionPolicy;
	readonly privacy: PrivacyVault;
	readonly journal: JournalPublisher;
	readonly appTarget: AppTargetHost;
	readonly sourceRevision: () => number;
	readonly steering: () => ControlSnapshot['steering'];
}

export interface DriverSessionSource {
	readonly _tag: 'Driver';
	readonly declared: DriverCapabilities;
	acquire(ctx: DriverAcquireContext): Promise<Result<AcquiredBrowser, AcquireError>>;
}

export type PublicOwnershipMetadata =
	| { readonly _tag: 'Launched'; readonly profile: 'Temporary' | 'Persistent'; readonly display: DisplayMode }
	| { readonly _tag: 'Attached'; readonly kind: 'Direct' | 'Consent'; readonly endpointLocal: 'Loopback' | 'Remote' }
	| { readonly _tag: 'BorrowedPlaywright'; readonly kind: 'Browser' | 'Context' | 'Page' }
	| { readonly _tag: 'HostDriver'; readonly kind: string };

export interface BrowserChildReplacer {
	replaceChild(params: {
		readonly targetMode: DisplayMode;
		readonly targetUrl: string;
		readonly signal: AbortSignal;
	}): PendingReplacement;
}

export interface PendingReplacement {
	readonly settled: Promise<Result<void, AcquireError>>;
	retire(): Promise<Result<void, CleanupFailedError>>;
}

export type ReplacementSupport =
	| { readonly _tag: 'Unavailable' }
	| { readonly _tag: 'Available'; readonly replacer: BrowserChildReplacer };

export type DriverBindingState =
	| { readonly _tag: 'Starting' }
	| {
			readonly _tag: 'Live';
			readonly childId: number;
			readonly driver: BrowserDriver;
			readonly ownership: PublicOwnershipMetadata;
	  }
	| { readonly _tag: 'Replacing'; readonly childId: number }
	| { readonly _tag: 'Terminated'; readonly reason: string };

export interface DriverBinding {
	current(): DriverBindingState;
	subscribe(listener: (state: DriverBindingState) => void): () => void;
}

export interface AcquiredBrowser {
	readonly binding: DriverBinding;
	readonly ownership: PublicOwnershipMetadata;
	readonly replacement: ReplacementSupport;
	close(): Promise<Result<void, CleanupFailedError>>;
}

export type AcquireDocument = (signal: AbortSignal) => Promise<Result<DocumentLease, DriverError>>;

export interface DocumentLease {
	readonly id: number;
	readonly grant: DocumentGrant;
	readonly driver: DocumentDriver;
	dispose(): Promise<Result<void, CleanupFailedError>>;
}

export interface BindingAuthority {
	status(grant: DocumentGrant): DocumentGrantStatus;
	verify(grant: DocumentGrant, required: 'Installing' | 'Active'): Result<void, PageChangedError>;
}

export type DriverSelection =
	| { readonly _tag: 'Starting' }
	| {
			readonly _tag: 'Selected';
			readonly selectionId: number;
			readonly generation: DocumentId;
			readonly grant: DocumentGrant;
			readonly acquire: AcquireDocument;
	  }
	| { readonly _tag: 'Recovering'; readonly generation: DocumentId; readonly error: PageCrashedError }
	| { readonly _tag: 'Unavailable' | 'Failed'; readonly error: DriverError }
	| { readonly _tag: 'Closed'; readonly reason: string };

export type NavigationArrival =
	| { readonly _tag: 'Current' }
	| { readonly _tag: 'Native'; readonly selectionId: number }
	| { readonly _tag: 'Remote'; readonly grant: DocumentGrant };

export type TravelResult = { readonly movement: 'moved' | 'none'; readonly arrival: NavigationArrival };

export type NavigationResult = { readonly movement: TravelResult['movement']; readonly document: DocumentIdentity };

export interface TabView {
	readonly index: number;
	readonly title: string;
	readonly url: string;
	readonly selected: boolean;
}

export interface Point {
	readonly x: number;
	readonly y: number;
}

export type RefResolutionMode = 'Strict' | 'AllowDirectRebind';

export type ResolvedRef =
	| { readonly _tag: 'Resolved'; readonly x: number; readonly y: number }
	| { readonly _tag: 'Unavailable'; readonly reason: BlockedReason };

type BlockedBeforeInput = Extract<PointerOutcome, { readonly _tag: 'BlockedBeforeInput' }>;
type BlockedReason = BlockedBeforeInput['reason'];

export type FoundRef =
	| { readonly _tag: 'Found'; readonly ref: string }
	| { readonly _tag: 'Missing' }
	| BlockedBeforeInput
	| { readonly _tag: 'Ambiguous'; readonly count: number }
	| { readonly _tag: 'IncompleteScan' };

export interface FindInPageMatch {
	readonly text: string;
	readonly pct: number;
	readonly visible: boolean;
	readonly point: { readonly _tag: 'None' } | { readonly _tag: 'Point'; readonly value: Point };
}

export interface FindInPageResult {
	readonly count: number;
	readonly matches: readonly FindInPageMatch[];
	readonly scrolled: boolean;
	readonly truncated?: true;
}

export interface RegionRead {
	readonly found: 'Yes' | 'No';
	readonly text: string;
	readonly truncated: 'Yes' | 'No';
}

export type WriteAuthorizationCheck =
	| { readonly _tag: 'Standard' }
	| { readonly _tag: 'CheckedPublication'; readonly expected: DriverPublication }
	| {
			readonly _tag: 'CredentialField';
			readonly expectedOrigin: string;
			readonly expectedRef: string;
			readonly expectedEpoch: number;
			readonly field: DriverFieldIdentity;
	  }
	| {
			readonly _tag: 'ChooserOffer';
			readonly chooserId: number;
			readonly claimId: number;
			readonly expectedGeneration: DocumentId;
			readonly expectedOwner: OwnerId;
	  }
	| { readonly _tag: 'SiteState' }
	| { readonly _tag: 'PersonInput'; readonly expectedGeneration: DocumentId; readonly expectedOwner: OwnerId };

export interface WriteTarget {
	readonly activeId: number;
	readonly lease: DocumentLease;
	readonly document: DocumentIdentity;
}

export type WriteUnitMetadata = {
	readonly stepIndex: number;
	readonly op: string;
	readonly units: UnitProgress;
	readonly deadlineMs: number;
};

export type InputCleanup =
	| { readonly _tag: 'NotRequired' }
	| {
			readonly _tag: 'Required';
			readonly release: Finalizer<DriverError>;
	  };

export type PhysicalDisposition =
	| { readonly _tag: 'NotApplied' }
	| { readonly _tag: 'Applied' | 'Uncertain'; readonly units: UnitProgress };

export interface PhysicalWriteFailure {
	readonly cause: DriverError;
	readonly disposition: PhysicalDisposition;
	readonly cleanup: CleanupAttachment;
}

export interface DispatchPermit {
	readonly id: number;
	readonly target: WriteTarget;
	readonly deadline: number;
	readonly signal: AbortSignal;
	confirmProgress(applied: number): void;
}

export type PhysicalSubmission<A> = {
	readonly submit: (permit: DispatchPermit) => Promise<Result<A, PhysicalWriteFailure>>;
} & (
	| { readonly _tag: 'Input'; readonly cleanup: Extract<InputCleanup, { readonly _tag: 'Required' }> }
	| { readonly _tag: 'NonInput'; readonly cleanup: InputCleanup }
);

export type PhysicalOpState =
	| { readonly _tag: 'Idle' }
	| ({ readonly _tag: 'Prepared' | 'Applied' | 'SubmittedUncertain' } & WriteUnitMetadata)
	| ({ readonly _tag: 'Submitted' | 'ReleasingInput'; readonly permitId: number } & WriteUnitMetadata);

export type UnitEvent<Physical> =
	| ({ readonly _tag: 'Prepare' } & WriteUnitMetadata)
	| { readonly _tag: 'Submit'; readonly permitId: number; readonly physical: Physical }
	| { readonly _tag: 'Applied'; readonly permitId: number; readonly applied: number }
	| { readonly _tag: 'ReleaseInput'; readonly permitId: number }
	| { readonly _tag: 'Finish'; readonly permitId: number; readonly disposition: PhysicalDisposition }
	| { readonly _tag: 'CompleteStep' }
	| { readonly _tag: 'SetPartialOutput'; readonly text: string }
	| { readonly _tag: 'CleanupDeadline'; readonly deadline: number }
	| { readonly _tag: 'Cleanup'; readonly failures: readonly CleanupStepFailure[] };

export type PreparedWrite<A> = PhysicalSubmission<A> & {
	readonly target: WriteTarget;
	readonly check: WriteAuthorizationCheck;
};

export type WriteUnitSpec<A> = WriteUnitMetadata & PreparedWrite<A>;

export interface WriteGate {
	readonly signal: AbortSignal;
	runUnit<A>(spec: WriteUnitSpec<A>): Promise<Result<A, DriverError>>;
	progress(): CommandProgress;
	completeStep(): void;
}

export type UploadTransport =
	| { readonly _tag: 'LocalPath' }
	| { readonly _tag: 'DataTransfer' }
	| { readonly _tag: 'Unsupported' };

export type FileMultiplicity = 'Single' | 'Multiple';

export interface AuthorizedUploadFile {
	readonly name: string;
	readonly mimeType: string;
	readonly byteCount: number;
}

export type AuthorizedUploadFiles =
	| {
			readonly _tag: 'LocalPaths';
			readonly files: readonly (AuthorizedUploadFile & { readonly stagedPath: string })[];
	  }
	| {
			readonly _tag: 'TransferredBytes';
			readonly files: readonly (AuthorizedUploadFile & { readonly bytes: Uint8Array })[];
	  };

export interface DriverFieldIdentity {
	readonly leaseId: number;
	readonly contextId: string;
	readonly elementId: string;
}

export interface BoundElement {
	readonly identity: DriverFieldIdentity;
	release(): Promise<Result<void, DriverError>>;
}

export type PreparedUploadTarget =
	| { readonly _tag: 'Direct'; readonly element: BoundElement; readonly multiplicity: FileMultiplicity }
	| { readonly _tag: 'Indirect'; readonly click: PreparedWrite<PointerOutcome> };

export interface PreparedField {
	readonly element: BoundElement;
	readonly value: string;
	readonly target: PreparedFormTarget;
	readonly check: WriteAuthorizationCheck;
}

export type PreparedForm = { dispose(): Promise<Result<void, CleanupFailedError>> } & (
	| { readonly _tag: 'Fields'; readonly fields: readonly PreparedField[] }
	| { readonly _tag: 'Atomic'; write(submit: boolean): PreparedWrite<void> }
);

export type EvaluatorOp = Exclude<PageFunctionId, 'domQuiet'>;

export type EvaluatorArgs<K extends EvaluatorOp> = Parameters<PageFunctions[K]>;

export type EvaluationContext =
	| { readonly _tag: 'Read'; readonly cancel: WaitCancel }
	| { readonly _tag: 'Write'; readonly gate: WriteGate; readonly unit: WriteUnitMetadata };

export type DriverEvaluationContext =
	| Extract<EvaluationContext, { readonly _tag: 'Read' }>
	| (Extract<EvaluationContext, { readonly _tag: 'Write' }> & { readonly target: WriteTarget });

export type PhysicalRequest =
	| { readonly _tag: 'Travel'; readonly intent: PhysicalTravelIntent }
	| { readonly _tag: 'Pointer'; readonly action: DirectPointerAction }
	| { readonly _tag: 'Drag'; readonly start: Point; readonly moves: readonly Point[] }
	| { readonly _tag: 'Keyboard'; readonly action: 'Type' | 'Press'; readonly text: string }
	| { readonly _tag: 'Field'; readonly field: PreparedField }
	| { readonly _tag: 'Files'; readonly target: BoundElement; readonly files: AuthorizedUploadFiles }
	| { readonly _tag: 'Tab'; readonly index: number }
	| { readonly _tag: 'Resize'; readonly viewport: ViewportSize }
	| {
			readonly _tag: 'Media';
			readonly options: Pick<Extract<ActStep, { readonly _tag: 'ActMedia' }>, 'colorScheme' | 'reducedMotion'>;
	  }
	| { readonly _tag: 'ClipboardAccess'; readonly state: 'granted' | 'denied' | 'reset' }
	| { readonly _tag: 'TemporaryClipboard' }
	| { readonly _tag: 'RestoreSite'; readonly state: SavedSiteStatePayload }
	| { readonly _tag: 'ViewerInput'; readonly input: ViewerPersonInput }
	| { readonly _tag: 'ViewerFiles'; readonly destination: ViewerDirectFiles; readonly files: AuthorizedUploadFiles };

export type PhysicalReply<R extends PhysicalRequest> = R extends { readonly _tag: 'Travel' }
	? TravelResult
	: R extends { readonly _tag: 'Pointer' }
		? PointerOutcome
		: R extends { readonly _tag: 'Tab' | 'TemporaryClipboard' }
			? string
			: void;

export interface DocumentDriver {
	readonly availability: 'Available' | 'AppUnavailable';
	readonly agentOverlay: Feature<{ show(visibility: 'Shown' | 'Hidden'): Promise<Result<void, DriverError>> }>;
	readonly sourceRevision: number;
	readonly capabilities: DriverCapabilities;
	readonly accessibility: Feature<{
		capture(request: AxRequest, cancel: WaitCancel): Promise<Result<AxFallbackResult, DriverError>>;
	}>;
	readonly screencast: Feature<DriverCastBridge>;
	readonly choosers: Feature<{
		subscribe(fn: (chooser: DriverChooser) => void): () => void;
		intercept(demand: 'On' | 'Off'): Promise<Result<void, DriverError>>;
	}>;
	publication(): DriverPublication;
	subscribePublication(listener: (publication: DriverPublication) => void): () => void;
	activityNow(): Activity;
	subscribeActivity(listener: (activity: Activity) => void): () => void;
	readonly navigationStop: Feature<{ readonly stop: () => Promise<Result<void, DriverError>> }>;
	subscribePrompts(listener: (prompt: DriverPrompt) => void): () => void;
	evaluate<K extends EvaluatorOp>(
		op: K,
		args: EvaluatorArgs<K>,
		ctx: DriverEvaluationContext
	): Promise<Result<PageFunctionResult<K>, DriverError>>;
	startQuiet(call: DomQuietCall, cancel: WaitCancel): QuietOperation;
	image(clip: ClipChoice, cancel: WaitCancel): Promise<Result<Uint8Array, DriverError>>;
	readClipboard(cancel: WaitCancel): Promise<Result<string, DriverError>>;
	readSiteState(cancel: WaitCancel): Promise<Result<SavedSiteStatePayload, DriverError>>;
	hoverIcon(point: Point, cancel: WaitCancel): Promise<Result<string, DriverError>>;
	checkedClickRef(
		target: WriteTarget,
		request: CheckedClickRequest,
		gate: WriteGate
	): Promise<Result<PointerOutcome, DriverError>>;
	prepareUploadTarget(
		target: WriteTarget,
		point: Point,
		cancel: WaitCancel
	): Promise<Result<PreparedUploadTarget, DriverError>>;
	prepareMutation<R extends PhysicalRequest>(
		target: WriteTarget,
		request: R,
		signal: AbortSignal
	): Promise<Result<PreparedWrite<PhysicalReply<R>>, DriverError>>;
	prepareForm(
		target: WriteTarget,
		mode: 'Strict' | 'Fallback',
		fields: readonly PreparedFormField[],
		signal: AbortSignal
	): Promise<Result<PreparedForm, DriverError>>;
}

export interface CursorEvent {
	readonly generation: DocumentId;
	readonly point: Point;
	readonly icon: string;
	readonly click: 'Click' | 'Move';
	readonly glideMs: number;
}

export interface ReplacedTab {
	commit(previousUpstream: string): Promise<void>;
	restore(): Promise<void>;
}

export interface BrowserDriver {
	readonly capabilities: DriverCapabilities;
	readonly bindingAuthority: BindingAuthority;
	readonly tabs: Feature<{ list(cancel: WaitCancel): Promise<Result<readonly TabView[], DriverError>> }>;
	readonly tabReplacement: Feature<{
		replaceTab(address: string, signal: AbortSignal): Promise<Result<ReplacedTab, DriverError>>;
	}>;
	readonly downloads: Feature<{ subscribe(listener: (download: DriverDownload) => void): () => void }>;
	subscribeSelection(listener: (selection: DriverSelection) => void): () => void;
	subscribeDiagnostics(listener: (event: DriverDiagnostic) => void): () => void;
	subscribeCursor(listener: (event: CursorEvent) => void): () => void;
	close(): Promise<Result<void, CleanupFailedError>>;
}

export type DiagnosticSource = 'browser' | 'network';

export interface DriverDiagnostic {
	readonly source: DiagnosticSource;
	readonly entry: JsonRecord;
}

export interface DriverChooser {
	readonly id: number;
	readonly multiplicity: FileMultiplicity;
	readonly accept: string;
	apply(files: AuthorizedUploadFiles, permit: DispatchPermit): Promise<Result<void, PhysicalWriteFailure>>;
}

export interface DriverDownload {
	readonly guid: string;
	readonly suggestedFilename: string;
	readonly source:
		| { readonly _tag: 'LocalFile'; readonly path: (cancel: WaitCancel) => Promise<Result<string, DriverError>> }
		| {
				readonly _tag: 'Stream';
				readonly open: (cancel: WaitCancel) => Promise<Result<AsyncIterable<Uint8Array>, DriverError>>;
		  };
	cancel(): Promise<Result<void, DriverError>>;
	releaseSource(): Promise<Result<void, DriverError>>;
}

export interface DriverPrompt {
	readonly prompt: Omit<Prompt, 'id' | 'generation'>;
	dispatch(decision: PromptDecision): Promise<Result<PromptDispatchOutcome, DriverError>>;
	readonly retirement: { readonly _tag: 'None' } | { readonly _tag: 'Watch'; readonly done: Promise<void> };
}
