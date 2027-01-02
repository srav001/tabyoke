import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';

import { Panic, Result } from 'better-result';
import type { Err } from 'better-result';

import { changesDocument } from '../generated/injected-sources.ts';
import type {
	DownloadLookupMode,
	DownloadView,
	DownloadViewState,
	PointerOutcome
} from '../shared/browser-semantics.ts';
import { sameDriverPublication, shouldSkipAxFallback } from '../shared/browser-semantics.ts';
import type { PageFacts, RefQuery } from './browser-wire.ts';
import type { CleanupStack } from './cleanup.ts';
import type { PreparedFormField } from './commands.ts';
import type {
	AccountingAttribution,
	DownloadStagingPolicy,
	NavigationPolicy,
	OperationAllowance,
	ResolvedUploadPolicy,
	ValidatedUploadFile,
	ViewPolicy
} from './config.ts';
import {
	AX_TIMEOUT_MS,
	BROWSER_MAX_CONTENT_OUTPUT_BYTES,
	BROWSER_PAGE_HIDDEN,
	DOWNLOAD_CANCEL_TIMEOUT_MS,
	DOWNLOAD_CAPTURE_TIMEOUT_MS,
	DOWNLOAD_MAX_COUNT,
	DOWNLOAD_PENDING_WAIT_MS,
	LEASE_RETIRE_TIMEOUT_MS,
	MIME_TYPES,
	NAVIGATION_RESPONSE_TIMEOUT_MS,
	PAGE_DIALOG_TEXT_MAX,
	MAX_UPLOAD_FILES,
	MAX_URL_CHARS,
	MAX_WAIT_MS,
	PILOT_SITE_STATE_MAX,
	SETTLE_NAVIGATION_BUDGET_MS,
	WRITE_LONG_DEADLINE_MS,
	PKG_NAME,
	READ_GATE_ABORT_WAIT_MS,
	OVERLAY_REMOVE_TIMEOUT_MS,
	WAIT_POLL_MS,
	WRITE_ORDINARY_DEADLINE_MS
} from './constants.ts';
import type { AppTargetState } from './control.ts';
import { bufferFeed, deferUnsubscribe, feed, notApplied, prepared } from './driver-support.ts';
import type {
	AcquireDocument,
	BrowserDriver,
	CursorEvent,
	DocumentDriver,
	DocumentLease,
	DriverBinding,
	DriverBindingState,
	DriverSelection,
	AuthorizedUploadFiles,
	DiagnosticSource,
	DriverDiagnostic,
	DriverDownload,
	DriverChooser,
	DriverPrompt,
	PhysicalDisposition,
	DispatchPermit,
	PhysicalWriteFailure,
	TravelResult,
	EvaluationContext,
	EvaluatorArgs,
	EvaluatorOp,
	FileMultiplicity,
	FoundRef,
	NavigationResult,
	PhysicalReply,
	PhysicalRequest,
	Point,
	PreparedForm,
	PreparedUploadTarget,
	PreparedWrite,
	RefResolutionMode,
	RegionRead,
	ReplacedTab,
	ResolvedRef,
	TabView,
	WriteAuthorizationCheck,
	WriteGate,
	WriteTarget,
	WriteUnitMetadata,
	WriteUnitSpec
} from './driver.ts';
import {
	NONE_CLEANUP,
	attachAcquisitionCleanup,
	extractCleanupFailure,
	isDocumentReplaced,
	mergeCleanupErrors,
	WAIT_TIMEOUT_MESSAGES,
	CleanupFailedError,
	PageHiddenError,
	pageChangedError,
	refusedError,
	UnsupportedCapabilityError,
	stoppedError,
	stoppedFrom,
	errorMessage,
	refusedFrom
} from './errors.ts';
import type {
	AbortedError,
	AcquisitionFailedError,
	BrowserError,
	CleanupAttachment,
	CleanupStepFailure,
	PageChangedError,
	PageCrashedError,
	RefusedError,
	StoppedError,
	DriverError,
	MoveError
} from './errors.ts';
import { clampScreenshotClip, formatAxFallback, formatPageOutline, formatPageText, jpegDimensions } from './format.ts';
import type { JsonRecord, TextProjector } from './format.ts';
import { isFiniteNumber, isString, presence } from './guards.ts';
import type { PageFunctionResult } from './page-functions.ts';
import { createEventPump, projectFrozenJson, registerSiteSecrets, reportPrivateOperationFailure } from './privacy.ts';
import type { JournalPublisher, PrivacyVault } from './privacy.ts';
import {
	commitCaptureHistory,
	initialObservationHistory,
	projectPublicRefs,
	sameScreenFingerprint,
	lookupPublishedRef,
	refIndexOf,
	refTransition,
	sameDocumentGrant,
	sameDocumentIdentity
} from './ref-machine.ts';
import type {
	CaptureCommitInput,
	CaptureCommitOutcome,
	ObservationHistory,
	PublicRef,
	PublishedRefLookup,
	RefEvent,
	RefState,
	ScreenFingerprint,
	SurfaceAuthority
} from './ref-machine.ts';
import type {
	ControlSnapshot,
	DocumentGrant,
	DocumentId,
	DocumentIdentity,
	DriveInstalled,
	DriverPublication,
	HostTurn,
	JobClaim,
	OwnerId,
	PageSlotView,
	Prompt,
	PromptId,
	RemoteGrant,
	SavedSiteState,
	ViewportSize
} from './session-machine.ts';
import { grantStatus, sameTurn, verifyGrant } from './session-machine.ts';
import { NAVIGATION_SETTLE_POLICY, runSettle } from './settle.ts';
import type { NavigationPhase, QuietProfile, SettleMode, SettlePolicy, SettleSlot } from './settle.ts';
import {
	asSignal,
	awaitBounded,
	checkCancel,
	createStateCell,
	createSubscriptionOwner,
	signalOf,
	invokeObserver
} from './signal.ts';
import type { StateCommit, WaitCancel } from './signal.ts';
import type { ClipChoice, RegionTarget, ScreenshotClip, ScreenshotMode, WaitUntil } from './tool-schema.ts';

export type PhysicalPrompt = Omit<DriverPrompt, 'prompt'> & { readonly prompt: Prompt };

export type ChooserView =
	| { readonly _tag: 'None' }
	| ({ readonly _tag: 'Open'; readonly generation: DocumentId } & Pick<
			DriverChooser,
			'id' | 'multiplicity' | 'accept'
	  >);

interface OpenChooserOffer {
	readonly chooser: DriverChooser;
	readonly target: WriteTarget;
	readonly owner: OwnerId;
}

type ChooserState =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Open'; readonly offer: OpenChooserOffer }
	| { readonly _tag: 'Claimed'; readonly offer: OpenChooserOffer; readonly claimId: number };

interface ObserveScroll {
	readonly top: number;
	readonly height: number;
	readonly view: number;
	readonly pct: number;
}

export interface FactsErrorDelta {
	readonly browser: number;
	readonly network: number;
	readonly latest?: string;
}

export interface FactsSample {
	readonly fields: { readonly _tag: 'None' } | { readonly _tag: 'Fields'; readonly value: PageFacts };
	readonly pending: number;
	readonly errors: { readonly _tag: 'None' } | { readonly _tag: 'Delta'; readonly value: FactsErrorDelta };
}

export type ObservationScreenshot =
	| {
			readonly _tag: 'Image';
			readonly bytes: Uint8Array;
			readonly imageSize: ViewportSize;
			readonly clip?: ScreenshotClip;
	  }
	| { readonly _tag: 'Omitted'; readonly reason: 'RequestedNone' | 'Unchanged' };

export type DeliveryMode =
	| { readonly _tag: 'Command' | 'Initial' | 'Diagnostics'; readonly recipient: JobClaim }
	| { readonly _tag: 'ItemsOnly'; readonly job: JobClaim }
	| { readonly _tag: 'HandBack'; readonly turn: HostTurn; readonly seq: number };

export type AcceptedProjection =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Block'; readonly text: string }
	| { readonly _tag: 'Items'; readonly items: readonly PublicRef[] };

export type RefAcceptance =
	| { readonly _tag: 'Superseded' }
	| { readonly _tag: 'Accepted'; readonly projection: AcceptedProjection };

type CapturePublication =
	| { readonly _tag: 'Evidence' }
	| { readonly _tag: 'Outward'; propose(mode: DeliveryMode): CaptureCommitOutcome };

export interface AdaptiveObservation {
	readonly document: DocumentIdentity;
	readonly publication: CapturePublication;
	readonly screenshot: ObservationScreenshot;
	readonly state: string;
	readonly title: string;
	readonly problem: string;
	readonly scroll: ObserveScroll;
	readonly facts: { readonly _tag: 'None' } | { readonly _tag: 'Sample'; readonly value: FactsSample };
	readonly text?: string;
}

export type CaptureRequest =
	| {
			readonly _tag: 'Observe';
			readonly deliveryStack: CleanupStack;
			readonly screenshotMode: ScreenshotMode;
			readonly clip: ClipChoice;
			readonly delivery: DeliveryMode;
			readonly outline: 'Auto' | 'Omit';
			readonly refs: 'Auto' | 'ItemsOnly';
	  }
	| { readonly _tag: 'IntermediateObserve' | 'Final' | 'Snapshot' | 'Look' };

export interface CheckedClickRequest {
	readonly unit: WriteUnitMetadata;
	readonly ref: string;
	readonly epoch: number;
	readonly resolve: 'Strict' | 'AllowDirectRebind';
	readonly expectedPublication: DriverPublication;
}

export type DirectPointerAction =
	| {
			readonly _tag: 'Click';
			readonly target: Point;
			readonly button: 'left' | 'right';
			readonly count: 1 | 2;
			readonly modifiers: number;
	  }
	| { readonly _tag: 'Move'; readonly x: number; readonly y: number; readonly modifiers: number }
	| { readonly _tag: 'Wheel'; readonly dx: number; readonly dy: number; readonly modifiers: number };

export type DocumentLoad =
	| Extract<NavigationIntent, { readonly _tag: 'Reload' }>
	| { readonly _tag: 'Address'; readonly url: string; readonly document: 'MayReuse' | 'New' };

export type PhysicalTravelIntent =
	| DocumentLoad
	| Extract<NavigationIntent, { readonly _tag: 'History' }>
	// EDGE_CASE: A load of the app, tried again at its address while the app does not answer.
	| { readonly _tag: 'Watched'; readonly load: DocumentLoad; readonly url: string };

export const APP_LOAD_TIMEOUT_MS = 190_000;
export const APP_MISSING = 'The app did not answer.';

export function noHistoryEntry(event: string): string {
	return 'The browser has no observable ' + event + ' history entry.';
}

export type NavigationIntent =
	| { readonly _tag: 'Address'; readonly url: string }
	| {
			readonly _tag: 'Visit';
			readonly url: { readonly _tag: 'Remembered' } | { readonly _tag: 'Explicit'; readonly url: string };
	  }
	| {
			readonly _tag: 'Design';
			readonly path: { readonly _tag: 'Current' } | { readonly _tag: 'Explicit'; readonly path: string };
			readonly load: 'Fresh' | 'Route';
	  }
	| { readonly _tag: 'Reload' }
	| { readonly _tag: 'History'; readonly direction: 'back' | 'forward' };

type ChooserEligibility = { readonly _tag: 'Eligible' } | { readonly _tag: 'Closed' };

interface AgentChooserLease {
	readonly claimId: number;
	readonly next: Promise<Result<DriverChooser, DriverError>>;
	release(): Promise<Result<void, DriverError>>;
}

export type ActiveOperationAllowance = {
	readonly _tag: 'Document' | 'BrowserOnly';
	readonly allowance: OperationAllowance;
};

const BROWSER_READS = ['ReadDownloads', 'ReadTabs', 'ReadDiagnostics'] as const;
const BROWSER_BRIDGE = ['downloads', 'tabs', 'diagnostics'] as const;
const NO_DOCUMENT_STEPS: OperationAllowance['steps'] = new Set();

export type PageController = ReturnType<typeof createPageController>;

export type TextWait = { readonly _tag: 'Already' | 'Met'; readonly waitedMs: number } | { readonly _tag: 'Dialog' };

export type DiagnosticPrefix = readonly { readonly source: DiagnosticSource; readonly through: number }[];

interface SampledDiagnostics {
	readonly entries: readonly DriverDiagnostic['entry'][];
	readonly prefix: DiagnosticPrefix;
}

export type CommitRemoteInstall = (
	event: DriveInstalled,
	ready: Extract<PageSlotView, { readonly _tag: 'Ready' }>,
	commitPage: StateCommit
) => 'Applied' | 'Superseded';

export type RememberedRoute =
	| { readonly _tag: 'Home' }
	| { readonly _tag: 'Remembered'; readonly app: number; readonly url: string };

type DocumentDriverChoosers = DocumentLease['driver']['choosers'];

type RequestKey =
	| {
			readonly _tag: 'Native';
			readonly selectionId: number;
			readonly grant: Extract<DocumentGrant, { readonly _tag: 'Native' }>;
	  }
	| { readonly _tag: 'Remote'; readonly grant: RemoteGrant };

type ActiveSlotRecord = {
	readonly activeId: number;
	readonly child: LiveChild;
	readonly key: RequestKey;
	readonly lease: DocumentLease;
	readonly stack: CleanupStack;
	readonly acquire: AcquireDocument;
};

type ReadySlot = Extract<PageSlotView, { readonly _tag: 'Ready' }> & { readonly active: ActiveSlotRecord };
type InternalSlot = Exclude<PageSlotView, { readonly _tag: 'Ready' }> | ReadySlot;
type PendingSlot =
	| { readonly _tag: 'Starting' | 'Closed' }
	| { readonly _tag: 'Recovering'; readonly generation: DocumentId; readonly error: PageCrashedError }
	| { readonly _tag: 'Unavailable'; readonly error: MoveError }
	| { readonly _tag: 'Failed'; readonly error: MoveError };
type SlotEvent = PendingSlot | { readonly _tag: 'Publish'; readonly publication: DriverPublication };

type AdoptionResult = Result<DocumentIdentity, MoveError>;

interface Acquisition {
	readonly _tag: 'Acquiring';
	readonly child: LiveChild;
	readonly key: RequestKey;
	readonly generation: DocumentId;
	readonly abort: AbortController;
	readonly done: Promise<AdoptionResult>;
}

interface LiveChild {
	readonly _tag: 'Live';
	readonly id: number;
	readonly driver: BrowserDriver;
	readonly stack: CleanupStack;
}

type LeaseTask = { readonly step: string; readonly done: Promise<Result<void, CleanupFailedError>> };
function sameKey(a: RequestKey, b: RequestKey): boolean {
	return (
		sameDocumentGrant(a.grant, b.grant) &&
		(a._tag === 'Remote' ? b._tag === 'Remote' : b._tag === 'Native' && a.selectionId === b.selectionId)
	);
}

const PAGE_UNCHANGED = { _tag: 'Unchanged' } as const;
const NONE = { _tag: 'None' } as const;

// EDGE_CASE: The viewport object belongs to the driver; readers get the slot's own frozen copy.
function freezeDocument(document: DocumentIdentity): DocumentIdentity {
	return Object.freeze({ ...document, viewport: Object.freeze({ ...document.viewport }) });
}

function installSlot(
	version: number,
	generation: DocumentId,
	active: ActiveSlotRecord,
	publication: DriverPublication
): ReadySlot {
	const { lease, key } = active;
	const document = freezeDocument({
		...publication,
		generation,
		publication: version,
		// EDGE_CASE: The driver compares its native grant by identity, so readers get a frozen copy.
		grant: key.grant._tag === 'Native' ? Object.freeze({ ...key.grant }) : key.grant,
		sourceRevision: lease.driver.sourceRevision
	});
	return { _tag: 'Ready', version, active, document };
}

function reduceSlot(state: InternalSlot, event: SlotEvent): InternalSlot {
	if (state._tag === 'Closed') {
		return state;
	}
	const version = state.version + 1;
	switch (event._tag) {
		case 'Publish':
			return state._tag === 'Ready' && !sameDriverPublication(state.document, event.publication)
				? {
						...state,
						version,
						document: freezeDocument({ ...state.document, ...event.publication, publication: version })
					}
				: state;
		case 'Starting':
			return state._tag === 'Starting' ? state : { _tag: 'Starting', version };
		default:
			return { ...event, version };
	}
}

function slotSettled(slot: InternalSlot): boolean {
	return slot._tag !== 'Starting' && slot._tag !== 'Recovering';
}

function slotError(slot: Exclude<InternalSlot, ReadySlot>): MoveError {
	switch (slot._tag) {
		case 'Failed':
		case 'Unavailable':
			return slot.error;
		case 'Closed':
			return stoppedError('The browser session is closed.');
		default:
			return pageChangedError();
	}
}

function isLiveGrant(remote: ControlSnapshot['remote'], grant: RemoteGrant): boolean {
	const status = grantStatus(remote, grant);
	return status === 'Active' || status === 'Installing';
}

function readyView({ _tag, version, document }: ReadySlot): Extract<PageSlotView, { readonly _tag: 'Ready' }> {
	return { _tag, version, document };
}
function slotView(slot: InternalSlot): PageSlotView {
	return slot._tag === 'Ready' ? readyView(slot) : slot;
}

function writeTarget(slot: ReadySlot): WriteTarget {
	return { activeId: slot.active.activeId, lease: slot.active.lease, document: slot.document };
}

function matchesDocument(a: DocumentIdentity, b: DocumentIdentity): boolean {
	return sameDocumentIdentity(a, b) && sameDriverPublication(a, b);
}

function usesLease(slot: InternalSlot, target: WriteTarget): slot is ReadySlot {
	return slot._tag === 'Ready' && slot.active.activeId === target.activeId && slot.active.lease === target.lease;
}

function matchesBinding(binding: DriverBindingState, id: number, driver: BrowserDriver): boolean {
	return binding._tag === 'Live' && binding.childId === id && binding.driver === driver;
}

function createPageSlotOwner(deps: {
	readonly binding: DriverBinding;
	readonly cleanupStack: CleanupStack;
	readonly createStack: () => CleanupStack;
	readonly getControl: () => ControlSnapshot;
	readonly subscribeControl: (fn: (view: ControlSnapshot) => void) => () => void;
	readonly commitRemoteInstall: CommitRemoteInstall;
	readonly textProjector: TextProjector;
	readonly privacy: PrivacyVault;
	readonly stageSlotEffects: (next: InternalSlot) => StateCommit;
	readonly onChooser: (target: WriteTarget, chooser: DriverChooser) => void;
	readonly onDiagnostic: (event: DriverDiagnostic) => void;
	readonly onDownload: (event: DriverDownload) => void;
	readonly view: ViewPolicy;
}) {
	const slot = createStateCell<InternalSlot>({ _tag: 'Starting', version: 0 });
	let child: LiveChild | { readonly _tag: 'None' } = { _tag: 'None' };
	let acquisition: Acquisition | { readonly _tag: 'Idle' } = { _tag: 'Idle' };
	let activeId = 0;
	let promptId = 0;
	let documentId = 0;
	const prompts = new Set<(prompt: PhysicalPrompt) => void>();
	const cursors = new Set<(event: CursorEvent) => void>();
	let cursorSource:
		| { readonly _tag: 'None' }
		| { readonly _tag: 'Listening'; readonly child: LiveChild; readonly detach: () => void } = NONE;
	const openTasks = new Set<LeaseTask>();
	const failures: CleanupStepFailure[] = [];
	const retired = new WeakMap<DocumentLease, { readonly activeId: number; readonly task: LeaseTask }>();

	function transitionAcquisition(
		event: { readonly _tag: 'Start' | 'Finish'; readonly request: Acquisition } | { readonly _tag: 'Cancel' }
	): void {
		const prior = acquisition;
		switch (event._tag) {
			case 'Start':
				acquisition = event.request;
				break;
			case 'Finish':
				if (acquisition === event.request) {
					acquisition = { _tag: 'Idle' };
				}
				return;
			case 'Cancel':
				acquisition = { _tag: 'Idle' };
				break;
		}
		if (prior._tag === 'Acquiring') {
			prior.abort.abort(pageChangedError());
		}
	}

	function track(step: string, work: () => Promise<Result<void, CleanupFailedError>>): LeaseTask {
		const done = Promise.resolve()
			.then(work)
			.catch(function failed(cause: unknown) {
				return Result.err(cleanupFailure(step, stoppedFrom(cause)));
			})
			.then(function finish(outcome: Result<void, CleanupFailedError>) {
				// PERF: The task outlives its run in the retired leases, so its result is stored projected.
				const result = outcome.mapError((error) => deps.textProjector.projectError(error));
				if (result.isErr()) {
					failures.push(...result.error.failures);
				}
				openTasks.delete(task);
				return result;
			});
		const task = { step, done };
		openTasks.add(task);
		return task;
	}

	function cleanupFailure(step: string, error: StoppedError): CleanupFailedError {
		return new CleanupFailedError({ message: error.message, failures: [{ step, kind: 'Error', error }] });
	}

	async function joinTask(
		task: LeaseTask,
		mode: 'ReturnOutcome' | 'ReportWaitFailure' = 'ReturnOutcome'
	): Promise<Result<void, CleanupFailedError>> {
		const result = await awaitBounded(task.done, LEASE_RETIRE_TIMEOUT_MS);
		if (result._tag === 'Settled') {
			return mode === 'ReturnOutcome' ? result.value : Result.ok();
		}
		return Result.err(cleanupFailure(task.step, stoppedError('Document cleanup did not settle.')));
	}

	const notifications = createEventPump((notify: () => void) => notify());

	function stageTransition(next: InternalSlot): StateCommit {
		const previous = slot.get();
		if (previous === next) {
			return slot.stageSet(previous);
		}
		const commit = slot.stageSet(next);
		const effects = deps.stageSlotEffects(next);

		return apply;
		function apply(): ReturnType<StateCommit> {
			const notification = commit();
			if (notification._tag === 'Unchanged') {
				return notification;
			}
			const effectNotification = effects();
			if (previous._tag === 'Ready' && (next._tag !== 'Ready' || next.active !== previous.active)) {
				const { active } = previous;
				const task = track('retire document lease', () => active.stack.close());
				retired.set(active.lease, { activeId: active.activeId, task });
			}
			return { _tag: 'Changed', notify };

			function notify(): void {
				notifications.enqueue(function ordered() {
					notifyCommit(notification);
					notifyCommit(effectNotification);
				});
			}
		}
	}

	function projected(event: SlotEvent): SlotEvent {
		switch (event._tag) {
			case 'Recovering':
				return { ...event, error: deps.textProjector.projectError(event.error) };
			case 'Unavailable':
			case 'Failed':
				return { ...event, error: deps.textProjector.projectError(event.error) };
			default:
				return event;
		}
	}

	function transition(event: SlotEvent): void {
		notifyCommit(stageTransition(reduceSlot(slot.get(), projected(event)))());
	}

	function witness(): PageSlotView {
		return slotView(slot.get());
	}

	function subscribeSlot(listener: (view: PageSlotView) => void): () => void {
		return slot.subscribe(function next(state) {
			listener(slotView(state));
		});
	}

	function subscribePrompts(listener: (prompt: PhysicalPrompt) => void): () => void {
		prompts.add(listener);
		return () => {
			prompts.delete(listener);
		};
	}

	function subscribeCursor(this: void, listener: (event: CursorEvent) => void): () => void {
		if (slot.get()._tag !== 'Closed') {
			cursors.add(listener);
			syncCursorSource();
		}
		return function unsubscribe() {
			cursors.delete(listener);
			syncCursorSource();
		};
	}

	// PERF: A driver reads the cursor under the pointer only while it is heard, so the page hears it only while someone does.
	function syncCursorSource(): void {
		if (cursorSource._tag === 'Listening' && (cursorSource.child !== child || cursors.size === 0)) {
			cursorSource.detach();
			cursorSource = NONE;
		}
		if (cursorSource._tag === 'None' && child._tag === 'Live' && cursors.size > 0) {
			const live = child;
			const detach = live.driver.subscribeCursor((event) => publishCursor(live, event));
			cursorSource = { _tag: 'Listening', child: live, detach };
		}
	}

	function publishCursor(live: LiveChild, event: CursorEvent): void {
		const snapshot = Object.freeze({ ...event, point: Object.freeze({ ...event.point }) });
		function matches(current: ReadySlot): boolean {
			return current.active.child === live && current.document.generation === snapshot.generation;
		}
		notifications.enqueue(function deliverCursor() {
			for (const listener of Array.from(cursors)) {
				if (ready(matches).isErr()) {
					return;
				}
				invokeObserver('session cursor', listener, snapshot);
			}
		});
	}

	function selectedChild(live: LiveChild): boolean {
		return child === live && matchesBinding(deps.binding.current(), live.id, live.driver);
	}

	function verifyActive(active: ActiveSlotRecord): Result<void, PageChangedError> {
		return selectedChild(active.child)
			? active.child.driver.bindingAuthority.verify(active.key.grant, 'Active')
			: Result.err(pageChangedError());
	}

	function ready(matches: (slot: ReadySlot) => boolean): Result<ReadySlot, PageChangedError> {
		const current = slot.get();
		return current._tag === 'Ready' && matches(current)
			? verifyActive(current.active).map(() => current)
			: Result.err(pageChangedError());
	}

	function resolveWriteTarget(document: DocumentIdentity) {
		return ready((current) => matchesDocument(current.document, document)).map(writeTarget);
	}

	function isCurrent(target: WriteTarget): boolean {
		return ready(
			(current) => usesLease(current, target) && matchesDocument(current.document, target.document)
		).isOk();
	}

	// EDGE_CASE: A read bound to a document whose page crashed says so while the replacement loads.
	function superseded(target: WriteTarget): PageChangedError | PageCrashedError {
		const current = slot.get();
		return current._tag === 'Recovering' && current.generation === target.document.generation
			? current.error
			: pageChangedError();
	}

	function publish(target: WriteTarget, mode: 'Latest' | 'Exact' = 'Latest'): Result<WriteTarget, PageChangedError> {
		const checked = ready(
			(current) => usesLease(current, target) && current.document.generation === target.document.generation
		);
		if (checked.isErr()) {
			return checked;
		}
		const current = checked.value;
		const publication = target.lease.driver.publication();
		if (slot.get() !== current || verifyActive(current.active).isErr()) {
			return Result.err(pageChangedError());
		}
		transition({ _tag: 'Publish', publication });
		return ready(
			(latest) =>
				latest.active === current.active &&
				(mode === 'Latest' || matchesDocument(latest.document, target.document))
		).map(writeTarget);
	}

	function verifyCurrent(
		target: WriteTarget,
		expected: DriverPublication = target.document
	): Result<void, PageChangedError> {
		const publication = target.lease.driver.publication();
		return isCurrent(target) &&
			sameDriverPublication(target.document, publication) &&
			sameDriverPublication(expected, publication)
			? Result.ok()
			: Result.err(pageChangedError());
	}

	function currentTarget(generation: DocumentId): Result<WriteTarget, PageChangedError> {
		const view = slot.get();
		return view._tag === 'Ready' && view.document.generation === generation
			? publish(writeTarget(view))
			: Result.err(pageChangedError());
	}

	// EDGE_CASE: A native document is still there after its lease fails, so a new lease replaces the retired one.
	async function retireLease(target: WriteTarget): Promise<Result<void, CleanupFailedError>> {
		const current = slot.get();
		if (usesLease(current, target)) {
			// EDGE_CASE: Sent first, so the retiring lease's own commands are not held behind a pending navigation.
			const { navigationStop } = target.lease.driver;
			const stopped =
				navigationStop._tag === 'Available' ? navigationStop.operations.stop() : Promise.resolve(Result.ok());
			const { child: live, key, acquire } = current.active;
			if (key._tag === 'Native' && deps.getControl().phase._tag === 'Active') {
				transitionAcquisition({ _tag: 'Cancel' });
				startAcquisition(live, key, current.document.generation, acquire);
			} else {
				transition({
					_tag: 'Unavailable',
					error: stoppedError('The browser document is no longer available.')
				});
			}
			// EDGE_CASE: A frozen browser never answers the stop, and close retires leases before it kills the process.
			await awaitBounded(stopped, LEASE_RETIRE_TIMEOUT_MS);
		}
		const entry = presence(retired, target.lease);
		return entry._tag === 'Present' && entry.value.activeId === target.activeId
			? joinTask(entry.value.task)
			: Result.ok();
	}

	function forwardPrompt(generation: DocumentId, raw: DriverPrompt): void {
		const prompt: PhysicalPrompt = {
			prompt: {
				...raw.prompt,
				// SAFETY: This owner mints monotonically increasing prompt identities.
				id: ++promptId as PromptId,
				generation,
				address: deps.privacy.redactUrl(raw.prompt.address, 'OriginAndPath').slice(0, MAX_URL_CHARS),
				message: deps.privacy.redact(raw.prompt.message, PAGE_DIALOG_TEXT_MAX),
				defaultValue: deps.privacy.redact(raw.prompt.defaultValue, PAGE_DIALOG_TEXT_MAX)
			},
			dispatch(decision) {
				return raw.dispatch(decision);
			},
			retirement: raw.retirement
		};
		for (const listener of Array.from(prompts)) {
			invokeObserver('page.prompt', listener, prompt);
		}
	}

	function mayInstall(live: LiveChild, key: RequestKey): Result<void, PageChangedError> {
		return !selectedChild(live)
			? Result.err(pageChangedError())
			: key._tag === 'Native'
				? live.driver.bindingAuthority.verify(key.grant, 'Active')
				: verifyGrant(deps.getControl().remote, key.grant, 'Installing');
	}

	function requestIsCurrent(request: Acquisition): boolean {
		return acquisition === request && mayInstall(request.child, request.key).isOk();
	}

	async function install(request: Acquisition, acquire: AcquireDocument): Promise<AdoptionResult> {
		if (!requestIsCurrent(request)) {
			return Result.err(pageChangedError());
		}
		const acquired = await acquire(request.abort.signal);
		if (acquired.isErr()) {
			const cleanup = extractCleanupFailure(acquired.error);
			if (cleanup._tag === 'Failed') {
				failures.push(...deps.textProjector.projectError(cleanup.error).failures);
			}
			return acquired;
		}
		const lease = acquired.value;
		const stack = deps.createStack();
		stack.defer('dispose document lease', () => lease.dispose());
		const active: ActiveSlotRecord = {
			activeId: ++activeId,
			child: request.child,
			key: request.key,
			lease,
			stack,
			acquire
		};
		const installed =
			requestIsCurrent(request) && sameDocumentGrant(request.key.grant, lease.grant)
				? commitInstall(request, active)
				: Result.err(pageChangedError());
		return installed.isOk()
			? publishDocument(installed.value)
			: Result.err(
					attachAcquisitionCleanup(
						installed.error,
						await joinTask(track('dispose uninstalled lease', () => stack.close()))
					)
				);
	}

	function commitInstall(request: Acquisition, active: ActiveSlotRecord): Result<WriteTarget, PageChangedError> {
		const { lease, stack } = active;
		const feed = bufferFeed(stack, () => ready((current) => current.active === active).map(writeTarget));
		const { driver } = lease;
		feed.listen<DriverPublication>(
			'unsubscribe publication',
			(listen) => driver.subscribePublication(listen),
			(target) => publish(target)
		);
		feed.listen<DriverPrompt>(
			'unsubscribe prompt',
			(listen) => driver.subscribePrompts(listen),
			(target, prompt) => forwardPrompt(target.document.generation, prompt)
		);
		const { choosers } = driver;
		if (choosers._tag === 'Available') {
			feed.listen<DriverChooser>(
				'unsubscribe chooser',
				(listen) => choosers.operations.subscribe(listen),
				deps.onChooser
			);
		}

		const publication = lease.driver.publication();
		if (!requestIsCurrent(request)) {
			return Result.err(pageChangedError());
		}
		const next = installSlot(slot.get().version + 1, request.generation, active, publication);
		const commit = stageTransition(next);
		if (request.key._tag === 'Remote') {
			const applied = deps.commitRemoteInstall(
				{ _tag: 'DriveInstalled', grant: request.key.grant, document: next.document },
				readyView(next),
				commit
			);
			if (applied === 'Superseded') {
				return Result.err(pageChangedError());
			}
		} else {
			notifyCommit(commit());
		}
		feed.start();
		return Result.ok(writeTarget(next));
	}

	function startAcquisition(
		live: LiveChild,
		key: RequestKey,
		generation: DocumentId,
		acquire: AcquireDocument
	): Acquisition {
		if (acquisition._tag === 'Acquiring' && acquisition.child === live && sameKey(acquisition.key, key)) {
			return acquisition;
		}
		const done = Promise.resolve().then(async function run() {
			try {
				const result = await install(request, acquire);
				if (
					result.isErr() &&
					acquisition === request &&
					key._tag === 'Native' &&
					slot.get()._tag === 'Starting'
				) {
					transition({ _tag: 'Failed', error: result.error });
				}
				return result;
			} finally {
				transitionAcquisition({ _tag: 'Finish', request });
			}
		});
		const request: Acquisition = {
			_tag: 'Acquiring',
			child: live,
			key,
			generation,
			abort: new AbortController(),
			done
		};
		track('join document acquisition', async function join() {
			await done;
			return Result.ok();
		});
		transitionAcquisition({ _tag: 'Start', request });
		if (key._tag === 'Native' && acquisition === request) {
			transition({ _tag: 'Starting' });
		}
		return request;
	}

	function onSelection(live: LiveChild, selection: DriverSelection): void {
		if (selection._tag === 'Selected') {
			if (selection.grant._tag !== 'Native') {
				return;
			}
			const key = { _tag: 'Native', selectionId: selection.selectionId, grant: selection.grant } as const;
			const current = slot.get();
			if (current._tag !== 'Ready' || !sameKey(current.active.key, key)) {
				startAcquisition(live, key, selection.generation, selection.acquire);
			}
		} else {
			transitionAcquisition({ _tag: 'Cancel' });
			transition(
				selection._tag === 'Closed' ? { _tag: 'Failed', error: stoppedError(selection.reason) } : selection
			);
		}
	}

	function dropChild(): void {
		const previous = child;
		child = { _tag: 'None' };
		syncCursorSource();
		transitionAcquisition({ _tag: 'Cancel' });
		if (previous._tag === 'Live') {
			track('unsubscribe browser child', () => previous.stack.close());
		}
	}

	function transitionBinding(binding: DriverBindingState): void {
		if (
			slot.get()._tag === 'Closed' ||
			(child._tag === 'Live' && matchesBinding(binding, child.id, child.driver))
		) {
			return;
		}
		dropChild();
		if (binding._tag === 'Terminated') {
			transition({ _tag: 'Failed', error: stoppedError(binding.reason) });
			return;
		}
		transition({ _tag: 'Starting' });
		if (
			binding._tag !== 'Live' ||
			slot.get()._tag === 'Closed' ||
			!matchesBinding(deps.binding.current(), binding.childId, binding.driver)
		) {
			return;
		}

		const stack = deps.createStack();
		const live: LiveChild = { _tag: 'Live', id: binding.childId, driver: binding.driver, stack };
		child = live;
		syncCursorSource();
		const feed = bufferFeed(stack, () => (child === live ? Result.ok(live) : Result.err(pageChangedError())));
		const { driver } = live;
		feed.listen<DriverSelection>(
			'unsubscribe selection',
			(listen) => driver.subscribeSelection(listen),
			onSelection
		);
		feed.listen<DriverDiagnostic>(
			'unsubscribe diagnostics',
			(listen) => driver.subscribeDiagnostics(listen),
			(_, event) => deps.onDiagnostic(event)
		);
		if (driver.downloads._tag === 'Available') {
			const { operations } = driver.downloads;
			feed.listen<DriverDownload>(
				'unsubscribe downloads',
				(listen) => operations.subscribe(listen),
				(_, event) => deps.onDownload(event)
			);
		}
		feed.start();
	}

	function revokeRemoteGrant(grant: RemoteGrant): void {
		if (acquisition._tag === 'Acquiring' && sameDocumentGrant(acquisition.key.grant, grant)) {
			transitionAcquisition({ _tag: 'Cancel' });
		}
		const current = slot.get();
		if (current._tag === 'Ready' && sameDocumentGrant(current.document.grant, grant)) {
			transition({ _tag: 'Starting' });
		}
	}

	async function installRemote(
		grant: RemoteGrant,
		acquire: AcquireDocument,
		cancel: WaitCancel
	): Promise<AdoptionResult> {
		const checked = checkCancel(cancel, 'Acquire');
		if (checked.isErr()) {
			return checked;
		}
		const live = child;
		const { remote } = deps.getControl();
		if (
			live._tag !== 'Live' ||
			!selectedChild(live) ||
			remote._tag !== 'Adopting' ||
			!sameDocumentGrant(remote.grant, grant)
		) {
			return Result.err(pageChangedError());
		}
		const kind = { _tag: 'Remote', grant: remote.grant } as const;
		// SAFETY: The page owner mints a new identity for each remote document generation.
		const generation = --documentId as DocumentId;
		const request = startAcquisition(live, kind, generation, acquire);
		if (cancel._tag === 'None') {
			return request.done;
		}
		const cancelled = Promise.withResolvers<{ readonly _tag: 'Cancelled'; readonly error: AbortedError }>();
		const { signal } = cancel;
		function stop(): void {
			const stopped = checkCancel(cancel, 'Acquire');
			if (stopped.isErr()) {
				if (acquisition === request) {
					transitionAcquisition({ _tag: 'Cancel' });
				}
				cancelled.resolve({ _tag: 'Cancelled', error: stopped.error });
			}
		}
		signal.addEventListener('abort', stop, { once: true });
		stop();
		try {
			const outcome = await Promise.race([
				request.done.then((result) => ({ _tag: 'Delivered', result }) as const),
				cancelled.promise
			]);
			if (outcome._tag === 'Delivered') {
				return outcome.result;
			}
			const joined = await awaitBounded(request.done, LEASE_RETIRE_TIMEOUT_MS);
			return joined._tag === 'Settled'
				? combineFailures(outcome.error, cleanupFrom(joined.value))
				: withCleanup(
						Result.err(outcome.error),
						Result.err(stoppedError('Remote acquisition did not settle.')),
						'join remote adoption'
					);
		} finally {
			signal.removeEventListener('abort', stop);
		}
	}

	function publishDocument(target: WriteTarget): AdoptionResult {
		return publish(target).map(({ document }) => document);
	}

	async function readDocument(cancel: WaitCancel): Promise<AdoptionResult> {
		const checked = checkCancel(cancel, 'Read');
		if (checked.isErr()) {
			return checked;
		}
		// EDGE_CASE: A Page view document that no native acquisition is loading may never come: the person's tab is hidden.
		if (
			deps.view._tag === 'Page' &&
			slot.get()._tag === 'Starting' &&
			(acquisition._tag === 'Idle' || acquisition.key._tag === 'Remote')
		) {
			const { visibilityVersion } = deps.getControl();
			return Result.err(new PageHiddenError({ message: BROWSER_PAGE_HIDDEN, visibilityVersion }));
		}
		const wait = await slot.waitUntil(slotSettled, cancel);
		if (wait.isErr()) {
			return wait;
		}
		const current = wait.value;
		return current._tag === 'Ready' ? publishDocument(writeTarget(current)) : Result.err(slotError(current));
	}

	async function close(): Promise<Result<void, CleanupFailedError>> {
		dropChild();
		transition({ _tag: 'Closed' });
		cursors.clear();
		const pending = await Promise.all(Array.from(openTasks, (task) => joinTask(task, 'ReportWaitFailure')));
		const all = failures.concat(pending.flatMap((result) => (result.isErr() ? result.error.failures : [])));
		return all.length === 0
			? Result.ok()
			: Result.err(new CleanupFailedError({ message: 'Browser page cleanup failed.', failures: all }));
	}

	deps.cleanupStack.defer('close page slot', close);
	const bindings = bufferFeed(deps.cleanupStack, () => Result.ok());
	function start(): void {
		bindings.listen<DriverBindingState>(
			'unsubscribe browser binding',
			(listener) => deps.binding.subscribe(listener),
			(_, state) => transitionBinding(state)
		);
		bindings.start();
	}

	function current(): Result<WriteTarget, MoveError> {
		const current = slot.get();
		return current._tag === 'Ready'
			? verifyActive(current.active).map(() => writeTarget(current))
			: Result.err(slotError(current));
	}

	function currentOperationAllowance(): Result<ActiveOperationAllowance, MoveError> {
		const target = current();
		if (target.isOk()) {
			return Result.ok({ _tag: 'Document', allowance: target.value.lease.driver.capabilities.operations });
		}
		if (child._tag !== 'Live' || !selectedChild(child)) {
			return target;
		}
		const { reads, bridge } = child.driver.capabilities.operations;
		const browserReads = new Set<(typeof BROWSER_READS)[number]>();
		for (const op of BROWSER_READS) {
			if (reads.has(op)) {
				browserReads.add(op);
			}
		}
		const browserBridge = new Set<(typeof BROWSER_BRIDGE)[number]>();
		for (const op of BROWSER_BRIDGE) {
			if (bridge.has(op)) {
				browserBridge.add(op);
			}
		}
		return Result.ok({
			_tag: 'BrowserOnly',
			allowance: { steps: NO_DOCUMENT_STEPS, reads: browserReads, bridge: browserBridge }
		});
	}

	async function arrival(
		expected: TravelResult['arrival'],
		target: WriteTarget,
		cancel: WaitCancel
	): Promise<AdoptionResult> {
		const checked = checkCancel(cancel, 'Write');
		if (checked.isErr()) {
			return checked;
		}
		if (expected._tag === 'Current') {
			return publishDocument(target);
		}
		const stopped = new AbortController();
		const interruption = createStateCell<Result<void, MoveError>>(Result.ok());
		function interrupt(error: MoveError): void {
			if (interruption.get().isOk()) {
				interruption.set(Result.err(error));
				stopped.abort(error);
			}
		}
		function changed({ remote }: ControlSnapshot): void {
			if (expected._tag !== 'Remote') {
				return;
			}
			if (remote._tag === 'Gone') {
				interrupt(remote.error);
			} else if (expected.grant._tag !== 'Remote' || !isLiveGrant(remote, expected.grant)) {
				interrupt(pageChangedError());
			}
		}
		const timer = setTimeout(
			() => interrupt(refusedError('Navigation arrival timed out.')),
			WRITE_LONG_DEADLINE_MS
		);
		const unsubscribe = deps.subscribeControl(changed);
		try {
			const result = await slot.waitUntil(
				function arrived(candidate) {
					if (candidate._tag !== 'Ready') {
						return slotSettled(candidate);
					}
					return expected._tag === 'Remote'
						? sameDocumentGrant(candidate.document.grant, expected.grant)
						: candidate.active.key._tag === 'Native' &&
								candidate.active.key.selectionId >= expected.selectionId;
				},
				asSignal(signalOf(cancel, stopped.signal))
			);
			const caller = checkCancel(cancel, 'Write');
			if (caller.isErr()) {
				return caller;
			}
			changed(deps.getControl());
			const interrupted = interruption.get();
			if (interrupted.isErr()) {
				return interrupted;
			}
			if (result.isErr()) {
				return result;
			}
			const selected = result.value;
			if (
				selected._tag !== 'Ready' ||
				(expected._tag === 'Native' &&
					(selected.active.key._tag !== 'Native' || selected.active.key.selectionId !== expected.selectionId))
			) {
				return Result.err(pageChangedError());
			}
			return publishDocument(writeTarget(selected));
		} finally {
			unsubscribe();
			clearTimeout(timer);
		}
	}

	return {
		start,
		current,
		currentOperationAllowance,
		arrival,
		witness,
		subscribeSlot,
		subscribePrompts,
		subscribeCursor,
		resolveWriteTarget,
		isCurrent,
		superseded,
		verifyCurrent,
		currentTarget,
		publish,
		retireLease,
		readDocument,
		installRemote,
		revokeRemoteGrant
	};
}

function notifyCommit(result: ReturnType<StateCommit>): void {
	if (result._tag === 'Changed') {
		result.notify();
	}
}

type ChooserEvent =
	| { readonly _tag: 'Offer'; readonly offer: OpenChooserOffer }
	| { readonly _tag: 'Claim'; readonly id: number; readonly generation: DocumentId; readonly claimId: number }
	| { readonly _tag: 'Finish'; readonly claimId: number; readonly disposition: PhysicalDisposition }
	| { readonly _tag: 'Refresh'; readonly eligible: (offer: OpenChooserOffer) => ChooserEligibility };

const NOT_APPLIED = { _tag: 'NotApplied' } as const;

function verifyFileCount(multiplicity: FileMultiplicity, files: AuthorizedUploadFiles): Result<void, RefusedError> {
	return multiplicity === 'Single' && files.files.length > 1
		? Result.err(refusedError('The selected file input does not accept multiple files.'))
		: Result.ok();
}

function sameChooser(offer: OpenChooserOffer, id: number, generation: DocumentId): boolean {
	return offer.chooser.id === id && offer.target.document.generation === generation;
}

export function createPageChooser(
	eligibility: (offer: OpenChooserOffer) => ChooserEligibility,
	invalidateScreen: (generation: DocumentId) => void
) {
	let claimId = 0;
	const state = createStateCell<ChooserState>(NONE);
	function subscribe(listener: (view: ChooserView) => void): () => void {
		let shown: 'Unsent' | ChooserView['_tag'] = 'Unsent';
		return state.subscribe(function publish(chooser) {
			const view: ChooserView =
				chooser._tag === 'Open'
					? {
							_tag: 'Open',
							generation: chooser.offer.target.document.generation,
							id: chooser.offer.chooser.id,
							multiplicity: chooser.offer.chooser.multiplicity,
							accept: chooser.offer.chooser.accept
						}
					: NONE;
			const visible = view._tag === 'Open' || shown !== 'None';
			shown = view._tag;
			if (visible) {
				listener(view);
			}
		});
	}
	function reduce(previous: ChooserState, event: ChooserEvent): ChooserState {
		switch (event._tag) {
			case 'Offer':
				return eligibility(event.offer)._tag === 'Eligible' ? { _tag: 'Open', offer: event.offer } : previous;
			case 'Claim':
				return previous._tag === 'Open' &&
					sameChooser(previous.offer, event.id, event.generation) &&
					eligibility(previous.offer)._tag === 'Eligible'
					? { _tag: 'Claimed', offer: previous.offer, claimId: event.claimId }
					: previous;
			case 'Finish':
				if (previous._tag !== 'Claimed' || previous.claimId !== event.claimId) {
					return previous;
				}
				return event.disposition._tag === 'NotApplied' && eligibility(previous.offer)._tag === 'Eligible'
					? { _tag: 'Open', offer: previous.offer }
					: NONE;
			case 'Refresh':
				return previous._tag !== 'None' && event.eligible(previous.offer)._tag === 'Closed' ? NONE : previous;
		}
	}

	function stage(event: ChooserEvent): StateCommit {
		return state.stageSet(reduce(state.get(), event));
	}

	function transition(event: ChooserEvent): ChooserState {
		const applied = stage(event)();
		const chooser = state.get();
		notifyCommit(applied);
		return chooser;
	}

	function verify(
		check: Extract<WriteAuthorizationCheck, { readonly _tag: 'ChooserOffer' }>
	): Result<void, PageChangedError> {
		const current = state.get();
		return current._tag === 'Claimed' &&
			current.claimId === check.claimId &&
			sameChooser(current.offer, check.chooserId, check.expectedGeneration) &&
			current.offer.owner === check.expectedOwner &&
			eligibility(current.offer)._tag === 'Eligible'
			? Result.ok()
			: Result.err(pageChangedError());
	}

	async function applyOffer(
		generation: DocumentId,
		id: number,
		files: AuthorizedUploadFiles,
		gate: WriteGate
	): Promise<Result<void, MoveError>> {
		const claim = ++claimId;
		const claimed = transition({ _tag: 'Claim', id, generation, claimId: claim });
		if (claimed._tag !== 'Claimed' || claimed.claimId !== claim) {
			return Result.err(refusedError('The file box is closed.'));
		}
		const { offer } = claimed;
		const check = {
			_tag: 'ChooserOffer',
			chooserId: id,
			claimId: claim,
			expectedGeneration: generation,
			expectedOwner: offer.owner
		} as const;
		let disposition: PhysicalDisposition = NOT_APPLIED;
		try {
			const count = verifyFileCount(offer.chooser.multiplicity, files);
			if (count.isErr()) {
				return count;
			}
			return await gate.runUnit({
				_tag: 'NonInput',
				target: offer.target,
				check,
				cleanup: { _tag: 'NotRequired' },
				stepIndex: 0,
				op: 'choose',
				units: { _tag: 'Single' },
				deadlineMs: WRITE_LONG_DEADLINE_MS,
				async submit(permit) {
					disposition = { _tag: 'Uncertain', units: { _tag: 'Single' } };
					const applied = await offer.chooser.apply(files, permit);
					disposition = applied.isErr()
						? applied.error.disposition
						: { _tag: 'Applied', units: { _tag: 'Single' } };
					return applied;
				}
			});
		} finally {
			if (disposition._tag !== 'NotApplied') {
				invalidateScreen(generation);
			}
			transition({ _tag: 'Finish', claimId: claim, disposition });
		}
	}

	return { subscribe, transition, stage, verify, applyOffer };
}

type DiagnosticRing = { readonly rows: readonly JsonRecord[]; readonly total: number; readonly latest: string };
type DiagnosticRings = Readonly<Record<DiagnosticSource, DiagnosticRing>>;
const DIAGNOSTIC_RING_CAPACITY = 100;
const DOWNLOAD_NAME_MAX_CHARS = 180;
const EMPTY_DIAGNOSTICS: DiagnosticRing = { rows: Object.freeze([]), total: 0, latest: '' };

function summarizeDiagnostic(source: DiagnosticSource, entry: JsonRecord): string {
	if (source === 'browser') {
		return isString(entry.message) ? entry.message.replace(/\s+/g, ' ').trim() : '';
	}
	const method = isString(entry.method) ? entry.method.trim() : '';
	const url = isString(entry.url) ? entry.url : '';
	const address = classifyUrl(url);
	const path = address._tag === 'Invalid' ? url : address.url.pathname;
	const target = method && path ? method + ' ' + path : method || path;
	if (isFiniteNumber(entry.status)) {
		return target ? target + ' -> ' + entry.status : 'HTTP ' + entry.status;
	}
	if (isString(entry.error)) {
		const reason = entry.error.replace(/\s+/g, ' ').trim();
		return target ? target + ' -> ' + reason : reason;
	}
	return target;
}

export function createPageDiagnostics(projector: TextProjector, journal: JournalPublisher) {
	const rings = createStateCell<DiagnosticRings>({ browser: EMPTY_DIAGNOSTICS, network: EMPTY_DIAGNOSTICS });

	function projectValue(value: string, key: string): string {
		return key === 'url'
			? projector.projectUrl(value, 'OriginAndPath').slice(0, MAX_URL_CHARS)
			: projector.project(value).slice(0, 2000);
	}

	function append(event: DriverDiagnostic): void {
		const entry = Object.freeze({
			...projectFrozenJson(event.entry, (key) => projector.project(key), projectValue),
			capturedAt: new Date().toISOString()
		});
		const current = rings.get();
		const { rows, total } = current[event.source];
		rings.set({
			...current,
			[event.source]: {
				rows: Object.freeze([...rows.slice(1 - DIAGNOSTIC_RING_CAPACITY), entry]),
				total: total + 1,
				latest: summarizeDiagnostic(event.source, entry)
			}
		});
		journal.append(event.source + '_error', entry, SHARED);
	}

	function sampleDiagnostics(source: DiagnosticSource): SampledDiagnostics {
		const { rows, total } = rings.get()[source];
		return { entries: rows, prefix: rows.length > 0 ? [{ source, through: total }] : [] };
	}

	function stageDiagnostics(prefix: DiagnosticPrefix): StateCommit {
		const redeem = oneUseReceipt();
		return apply;
		function apply(): ReturnType<StateCommit> {
			const committed = redeem();
			if (committed._tag === 'Unchanged' || prefix.length === 0) {
				return PAGE_UNCHANGED;
			}
			const next = { ...rings.get() };
			for (const { source, through } of prefix) {
				const ring = next[source];
				const cut = through - ring.total + ring.rows.length;
				if (cut > 0) {
					next[source] = { ...ring, rows: Object.freeze(ring.rows.slice(cut)) };
				}
			}
			rings.set(next);
			return committed;
		}
	}

	function snapshot(watermark: ObservationHistory['errorWatermark']) {
		const current = rings.get();
		const browser = current.browser.total - watermark.browser;
		const network = current.network.total - watermark.network;
		const latest = (network > 0 ? current.network.latest : '') || (browser > 0 ? current.browser.latest : '');
		const errors: FactsSample['errors'] =
			browser > 0 || network > 0
				? { _tag: 'Delta', value: latest ? { browser, network, latest } : { browser, network } }
				: { _tag: 'None' };
		return { errors, counts: { browser: current.browser.total, network: current.network.total } };
	}

	function clear(): ObservationHistory['errorWatermark'] {
		const { browser, network } = rings.get();
		rings.set({
			browser: { ...browser, rows: EMPTY_DIAGNOSTICS.rows },
			network: { ...network, rows: EMPTY_DIAGNOSTICS.rows }
		});
		return { browser: browser.total, network: network.total };
	}

	return { append, sampleDiagnostics, stageDiagnostics, snapshot, clear };
}

function noop(): void {}

export function normalizeFoundRef(result: PageFunctionResult<'findRef'>): FoundRef {
	return result._tag === 'NotFound'
		? { _tag: 'Missing' }
		: result._tag === 'Found'
			? { _tag: 'Found', ref: result.ref }
			: result;
}

const EMPTY_SCROLL: ObserveScroll = { top: 0, height: 0, view: 0, pct: 0 };
const APP_DOWN = 'The app did not answer, so the browser shows its error page.';
const EMPTY_ADVERTISED_REFS: ReadonlySet<string> = new Set();
type Sampling = Extract<RefState, { readonly _tag: 'Sampling' }>;
type ObserveRequest = Extract<CaptureRequest, { readonly _tag: 'Observe' }>;
type CaptureMedia =
	| { readonly _tag: 'NoMedia' | 'AdaptiveMedia' }
	| { readonly _tag: 'FreshMedia'; readonly clip: ClipChoice };
type CapturePlan<Reservation> = { readonly media: CaptureMedia } & (
	| { readonly _tag: 'Evidence'; readonly request: CaptureRequest }
	| { readonly _tag: 'Outward'; readonly request: ObserveRequest; readonly reservation: Reservation }
);
const EVIDENCE = { _tag: 'Evidence' } as const;
const REQUESTED_NONE = { _tag: 'Omitted', reason: 'RequestedNone' } as const;
const EMPTY_EVIDENCE = {
	publication: EVIDENCE,
	state: '',
	title: '',
	problem: '',
	scroll: EMPTY_SCROLL,
	facts: NONE
};

function captureMedia(request: CaptureRequest): CaptureMedia {
	if (request._tag !== 'Observe') {
		return { _tag: 'FreshMedia', clip: NONE };
	}
	return request.screenshotMode === 'None'
		? { _tag: 'NoMedia' }
		: request.screenshotMode === 'Auto' && request.clip._tag === 'None'
			? { _tag: 'AdaptiveMedia' }
			: { _tag: 'FreshMedia', clip: request.clip };
}

async function diagnose(
	target: WriteTarget,
	projector: TextProjector,
	cancel: WaitCancel
): Promise<Result<string, MoveError>> {
	const checked = checkCancel(cancel, 'Read');
	if (checked.isErr()) {
		return checked;
	}
	if (installedAvailability(target)._tag === 'AppUnavailable') {
		return Result.ok(APP_DOWN);
	}
	const result = await target.lease.driver.evaluate('viteProblem', [], { _tag: 'Read', cancel });
	if (result.isErr()) {
		return result.error._tag === 'Refused' ? Result.ok('') : result;
	}
	const { value } = result;
	return Result.ok(
		value ? 'Vite error, hidden from the person: ' + projector.project(value).trim().slice(0, 1000) : ''
	);
}

function settleSupersededRead<A, E extends BrowserError>(
	result: Result<A, E>,
	cause: AbortedError | PageChangedError | PageCrashedError
) {
	return result.isErr() &&
		(extractCleanupFailure(result.error)._tag === 'Failed' ||
			(cause._tag !== 'PageCrashed' && (result.error._tag === 'Aborted') === (cause._tag === 'Aborted')))
		? result
		: Result.err(cause);
}

function cleanupFrom<A, E extends BrowserError>(result: Result<A, E>): CleanupAttachment {
	return result.isErr() ? extractCleanupFailure(result.error) : NONE_CLEANUP;
}

function combineFailures<A, E extends BrowserError>(primary: E, ...attachments: readonly CleanupAttachment[]) {
	const cleanup = mergeCleanupErrors(...attachments);
	return Result.err<A, E | AbortedError | AcquisitionFailedError>(
		cleanup._tag === 'Failed' ? attachAcquisitionCleanup(primary, Result.err(cleanup.error)) : primary
	);
}

function withCleanup<A, E extends BrowserError>(
	primary: Result<A, E>,
	released: Result<void, BrowserError>,
	step: string
) {
	return released.isOk() ? primary : Result.err(withCleanupError(primary, released.error, step));
}

function withCleanupError<A, E extends BrowserError>(primary: Result<A, E>, released: BrowserError, step: string) {
	const { error } = cleanupAttachment(step, released);
	return primary.isErr() ? attachAcquisitionCleanup(primary.error, Result.err(error)) : error;
}

function cleanupAttachment(step: string, error: BrowserError): Extract<CleanupAttachment, { _tag: 'Failed' }> {
	const existing = extractCleanupFailure(error);
	return existing._tag === 'Failed'
		? existing
		: {
				_tag: 'Failed',
				error: new CleanupFailedError({ message: error.message, failures: [{ step, kind: 'Error', error }] })
			};
}

const REF_UNAVAILABLE: ResolvedRef = { _tag: 'Unavailable', reason: 'StaleOrChanged' };
const STALE_REF_CLICK: PointerOutcome = { _tag: 'BlockedBeforeInput', reason: 'StaleOrChanged' };
const REGION_NOT_FOUND: RegionRead = { found: 'No', truncated: 'No', text: '' };

type ParsedUrl =
	| { readonly _tag: 'Invalid' }
	| { readonly _tag: 'Other'; readonly url: URL }
	| { readonly _tag: 'HttpOrigin'; readonly url: URL; readonly origin: string };

function classifyUrl(raw: string, base?: string): ParsedUrl {
	const url = URL.parse(raw, base);
	if (url === null) {
		return { _tag: 'Invalid' };
	}
	return url.protocol === 'http:' || url.protocol === 'https:'
		? { _tag: 'HttpOrigin', url, origin: url.origin }
		: { _tag: 'Other', url };
}

export function approvedAppOrigin(app: AppTargetState, raw: string) {
	const current = classifyUrl(raw);
	if (app._tag === 'AppTarget' && app.target._tag === 'Stable' && current._tag === 'HttpOrigin') {
		const { upstream, publicOrigin } = app.target.spec;
		for (const approved of [classifyUrl(upstream), classifyUrl(publicOrigin)]) {
			if (approved._tag === 'HttpOrigin' && current.origin === approved.origin) {
				return current;
			}
		}
	}
	return { _tag: 'Unapproved' } as const;
}

function installedAvailability(target: WriteTarget) {
	const address = classifyUrl(target.document.url);
	return target.lease.driver.availability === 'AppUnavailable' ||
		(address._tag === 'Other' && address.url.protocol === 'chrome-error:')
		? ({ _tag: 'AppUnavailable' } as const)
		: address;
}

interface PageRefSurface {
	readonly slot: Pick<
		ReturnType<typeof createPageSlotOwner>,
		| 'witness'
		| 'subscribeSlot'
		| 'resolveWriteTarget'
		| 'isCurrent'
		| 'superseded'
		| 'publish'
		| 'verifyCurrent'
		| 'currentTarget'
		| 'readDocument'
	>;
	readonly surfaceAuthority: () => SurfaceAuthority;
	readonly getAppTarget: () => AppTargetState;
	readonly deliveryOwner: (
		mode: DeliveryMode
	) => { readonly _tag: 'Denied' } | { readonly _tag: 'Eligible'; readonly owner: OwnerId };
	readonly textProjector: TextProjector;
	readonly diagnostics: ReturnType<typeof createPageDiagnostics>['snapshot'];
}

function hasAuthority(authority: SurfaceAuthority, owner: OwnerId, grant: DocumentGrant): boolean {
	return authority._tag === 'Current' && authority.owner === owner && sameDocumentGrant(authority.grant, grant);
}

function createPageRefHistory(surface: PageRefSurface) {
	const history = createStateCell<ObservationHistory>(initialObservationHistory());
	let lastAuthority: SurfaceAuthority = { _tag: 'Revoked' };
	let sample = 0;

	function advance(event: RefEvent): void {
		const current = history.get();
		const refs = refTransition(current.refs, event);
		if (refs !== current.refs) {
			history.set({ ...current, refs });
		}
	}

	function stageSlot(slot: PageSlotView): StateCommit {
		const current = history.get();
		const refs = refTransition(current.refs, { _tag: 'InvalidateSlot', slot });
		const { lastScreen } = current;
		return history.stageSet({
			...current,
			refs,
			lastScreen:
				slot._tag === 'Ready' &&
				lastScreen._tag === 'Delivered' &&
				lastScreen.fingerprint.generation === slot.document.generation
					? lastScreen
					: { _tag: 'None' }
		});
	}

	function clearScreen(generation: DocumentId): void {
		const previous = history.get();
		if (previous.lastScreen._tag === 'Delivered' && previous.lastScreen.fingerprint.generation === generation) {
			history.set({ ...previous, lastScreen: { _tag: 'None' } });
		}
	}

	function skipDiagnostics(errorWatermark: ObservationHistory['errorWatermark']): void {
		history.set({ ...history.get(), errorWatermark });
	}

	function refreshSurface(): void {
		const authority = surface.surfaceAuthority();
		if (
			lastAuthority._tag === 'Current'
				? hasAuthority(authority, lastAuthority.owner, lastAuthority.grant)
				: authority._tag === 'Revoked'
		) {
			return;
		}
		lastAuthority = authority;
		advance({ _tag: 'InvalidateSurface', authority });
	}

	async function read<A>(
		target: WriteTarget,
		cancel: WaitCancel,
		run: (driver: DocumentLease['driver'], scoped: WaitCancel) => Promise<Result<A, MoveError>>,
		discard: (value: A) => Promise<Result<void, MoveError>> = async () => Result.ok()
	): Promise<Result<A, MoveError>> {
		const cancelled = checkCancel(cancel, 'Read');
		if (cancelled.isErr()) {
			return cancelled;
		}
		const replaced = new AbortController();
		const unsubscribe = surface.slot.subscribeSlot(function changed() {
			if (!surface.slot.isCurrent(target)) {
				replaced.abort(surface.slot.superseded(target));
			}
		});
		try {
			if (!surface.slot.isCurrent(target)) {
				return Result.err(surface.slot.superseded(target));
			}
			const result = await run(target.lease.driver, asSignal(signalOf(cancel, replaced.signal)));
			const stopped = checkCancel(cancel, 'Read');
			if (stopped.isOk() && surface.slot.publish(target, 'Exact').isOk()) {
				return result;
			}
			const cause = stopped.isErr() ? stopped.error : surface.slot.superseded(target);
			if (result.isOk()) {
				return withCleanup(Result.err(cause), await discard(result.value), 'release superseded read');
			}
			return settleSupersededRead(result, cause);
		} finally {
			unsubscribe();
		}
	}

	function publishedRefEpoch(document: DocumentIdentity, ref: string): PublishedRefLookup {
		const authority = surface.surfaceAuthority();
		const refs = history.get().refs;
		return refs._tag === 'Published' && hasAuthority(authority, refs.owner, document.grant)
			? lookupPublishedRef(refs, document, ref)
			: { _tag: 'Missing' };
	}

	function findRef(
		generation: DocumentId,
		query: RefQuery,
		cancel: WaitCancel
	): Promise<Result<FoundRef, MoveError>> {
		return Result.gen(async function* () {
			const target = yield* surface.slot.currentTarget(generation);
			const { document } = target;
			const authority = surface.surfaceAuthority();
			if (authority._tag !== 'Current' || !sameDocumentGrant(authority.grant, document.grant)) {
				return Result.err(pageChangedError());
			}
			const before = history.get().refs;
			const reserved =
				before._tag === 'Published' &&
				before.owner === authority.owner &&
				sameDocumentIdentity(before.document, document)
					? before
					: reserve(document, authority.owner);
			try {
				const raw = yield* Result.await(evaluateRead(target, 'findRef', [query, reserved.epoch], cancel));
				if (
					!hasAuthority(surface.surfaceAuthority(), authority.owner, authority.grant) ||
					history.get().refs !== reserved
				) {
					return Result.err(pageChangedError());
				}
				const found = normalizeFoundRef(raw);
				if (found._tag === 'Found') {
					advance(
						reserved._tag === 'Published'
							? { _tag: 'Advertise', document, epoch: reserved.epoch, ref: found.ref }
							: {
									_tag: 'Accept',
									sample: reserved.sample,
									document,
									advertised: new Set([found.ref]),
									maxId: refIndexOf(found.ref),
									mode: { _tag: 'Lookup' }
								}
					);
				}
				return Result.ok(found);
			} finally {
				if (reserved._tag === 'Sampling') {
					advance({ _tag: 'Cancel', sample: reserved.sample });
				}
			}
		});
	}

	function evaluateRead<K extends EvaluatorOp>(
		target: WriteTarget,
		op: K,
		args: EvaluatorArgs<K>,
		cancel: WaitCancel
	) {
		return read(target, cancel, (driver, scoped) => driver.evaluate(op, args, { _tag: 'Read', cancel: scoped }));
	}

	async function readAtRef<A>(
		target: WriteTarget,
		ref: string,
		missing: A,
		run: (epoch: number) => Promise<Result<A, MoveError>>
	): Promise<Result<A, MoveError>> {
		const published = publishedRefEpoch(target.document, ref);
		if (published._tag === 'Missing') {
			return Result.ok(missing);
		}
		const result = await run(published.epoch);
		if (result.isErr()) {
			return result;
		}
		const after = publishedRefEpoch(target.document, ref);
		return after._tag === 'Found' && after.epoch === published.epoch ? result : Result.err(pageChangedError());
	}

	function resolveRef(
		generation: DocumentId,
		ref: string,
		mode: RefResolutionMode,
		cancel: WaitCancel
	): Promise<Result<ResolvedRef, MoveError>> {
		return Result.gen(async function* () {
			const target = yield* surface.slot.currentTarget(generation);
			return readAtRef<ResolvedRef>(target, ref, REF_UNAVAILABLE, async (epoch) =>
				(await evaluateRead(target, 'resolveRef', [{ ref, epoch }, mode], cancel)).map((value) =>
					value._tag === 'Resolved'
						? { _tag: 'Resolved', x: value.x, y: value.y }
						: { _tag: 'Unavailable', reason: value.reason }
				)
			);
		});
	}

	function readRegion(
		document: DocumentIdentity,
		region: RegionTarget,
		cancel: WaitCancel
	): Promise<Result<RegionRead, MoveError>> {
		return Result.gen(async function* () {
			const target = yield* surface.slot.resolveWriteTarget(document);
			return region._tag === 'Scope'
				? evaluate(target, [{ scope: region.scope }])
				: readAtRef(target, region.ref, REGION_NOT_FOUND, (epoch) =>
						evaluate(target, [{ scope: 'page', ref: { ref: region.ref, epoch } }])
					);
		});

		async function evaluate(target: WriteTarget, args: EvaluatorArgs<'readRegion'>) {
			const result = await evaluateRead(target, 'readRegion', args, cancel);
			return result.map(({ text, found, truncated }): RegionRead => ({
				text,
				found: found ? 'Yes' : 'No',
				truncated: truncated ? 'Yes' : 'No'
			}));
		}
	}

	function verifyCredentialField(
		target: WriteTarget,
		check: Extract<WriteAuthorizationCheck, { readonly _tag: 'CredentialField' }>
	): Result<void, PageChangedError> {
		if (
			target.lease.id !== check.field.leaseId ||
			(target.document.grant._tag === 'Native' && target.document.grant.contextId !== check.field.contextId)
		) {
			return Result.err(pageChangedError());
		}
		const origin = approvedAppOrigin(surface.getAppTarget(), target.document.url);
		const published = publishedRefEpoch(target.document, check.expectedRef);
		return origin._tag === 'HttpOrigin' &&
			origin.origin === check.expectedOrigin &&
			published._tag === 'Found' &&
			published.epoch === check.expectedEpoch
			? Result.ok()
			: Result.err(pageChangedError());
	}

	function reserve(document: DocumentIdentity, owner: OwnerId) {
		const next = ++sample;
		advance({ _tag: 'Reserve', owner, document, sample: next });
		const refs = history.get().refs;
		if (refs._tag !== 'Sampling') {
			throw new Panic({ message: 'The ref reducer did not reserve the sample.' });
		}
		return refs;
	}

	function planCapture(request: CaptureRequest): Result<CapturePlan<OwnerId>, PageChangedError> {
		const media = captureMedia(request);
		if (request._tag !== 'Observe' || request.delivery._tag === 'Diagnostics') {
			return Result.ok({ ...EVIDENCE, request, media });
		}
		const owner = surface.deliveryOwner(request.delivery);
		return owner._tag === 'Eligible'
			? Result.ok({ _tag: 'Outward', request, media, reservation: owner.owner })
			: Result.err(pageChangedError());
	}

	function canDeliver(request: ObserveRequest, owner: OwnerId): boolean {
		const latest = surface.deliveryOwner(request.delivery);
		return latest._tag === 'Eligible' && latest.owner === owner;
	}

	function capture(request: CaptureRequest, cancel: WaitCancel): Promise<Result<AdaptiveObservation, MoveError>> {
		return Result.gen(async function* () {
			yield* checkCancel(cancel, 'Read');
			const plan = yield* planCapture(request);
			if (request._tag !== 'Snapshot') {
				return attempt(plan, yield* Result.await(surface.slot.readDocument(cancel)), 'Retry');
			}
			const initial = surface.slot.witness();
			return initial._tag === 'Ready' ? attempt(plan, initial.document, 'Retry') : Result.err(pageChangedError());
		});

		async function attempt(
			plan: CapturePlan<OwnerId>,
			initial: DocumentIdentity,
			retry: 'Retry' | 'Last'
		): Promise<Result<AdaptiveObservation, MoveError>> {
			if (plan._tag === 'Outward' && !canDeliver(plan.request, plan.reservation)) {
				return Result.err(pageChangedError());
			}
			const selected = surface.slot.currentTarget(initial.generation);
			if (selected.isErr()) {
				return selected;
			}
			const target = selected.value;
			if (!sameDocumentGrant(initial.grant, target.document.grant)) {
				return Result.err(pageChangedError());
			}
			const attemptPlan =
				plan._tag === 'Outward' ? { ...plan, reservation: reserve(target.document, plan.reservation) } : plan;
			function cancelTicket(): Result<void, MoveError> {
				if (attemptPlan._tag === 'Outward') {
					advance({ _tag: 'Cancel', sample: attemptPlan.reservation.sample });
				}
				return Result.ok();
			}
			if (attemptPlan._tag === 'Outward') {
				attemptPlan.request.deliveryStack.defer('cancel observation reservation', cancelTicket);
			}
			const result = await read(target, cancel, (_driver, scoped) =>
				sampleObservation(target, attemptPlan, scoped)
			);
			if (result.isOk() && (plan._tag === 'Evidence' || canDeliver(plan.request, plan.reservation))) {
				return result;
			}
			cancelTicket();
			return result.isOk()
				? Result.err(pageChangedError())
				: retry === 'Retry' && result.error._tag === 'PageChanged' && !surface.slot.isCurrent(target)
					? attempt(plan, initial, 'Last')
					: result;
		}
	}

	async function sampleObservation(
		target: WriteTarget,
		plan: CapturePlan<Sampling>,
		cancel: WaitCancel
	): Promise<Result<AdaptiveObservation, MoveError>> {
		const {
			document,
			lease: { driver }
		} = target;
		const { request, media: imagePlan } = plan;
		const publicText = surface.textProjector;
		const availability = installedAvailability(target);
		if (request._tag === 'Snapshot' && availability._tag === 'AppUnavailable') {
			return Result.err(pageChangedError());
		}
		const clip =
			imagePlan._tag === 'FreshMedia' && imagePlan.clip._tag === 'Clip'
				? { _tag: 'Clip' as const, rect: clampScreenshotClip(imagePlan.clip.rect, document.viewport) }
				: NONE;

		function image(): Promise<Result<ObservationScreenshot, MoveError>> {
			return Result.gen(async function* () {
				yield* checkCancel(cancel, 'Read');
				const bytes = yield* Result.await(driver.image(clip, cancel));
				const imageSize = yield* jpegDimensions(bytes);
				const shot = { _tag: 'Image', bytes, imageSize } as const;
				return Result.ok(clip._tag === 'Clip' ? { ...shot, clip: clip.rect } : shot);
			});
		}

		if (request._tag === 'Final' || request._tag === 'Snapshot') {
			const screenshot = await image();
			if (screenshot.isErr()) {
				return screenshot;
			}
			return Result.ok({ ...EMPTY_EVIDENCE, document, screenshot: screenshot.value });
		}

		async function digest() {
			const args: EvaluatorArgs<'pageDigest'> =
				plan._tag === 'Outward'
					? [
							undefined,
							{
								_tag: 'Sample',
								epoch: plan.reservation.epoch,
								sample: plan.reservation.sample,
								acceptedSample: plan.reservation.acceptedSample
							},
							imagePlan._tag === 'NoMedia' && plan.request.refs === 'Auto'
						]
					: [];
			const decoded = await driver.evaluate('pageDigest', args, { _tag: 'Read', cancel });
			if (decoded.isErr()) {
				return decoded.error._tag === 'Refused' ? Result.ok({ _tag: 'Unmeasured' } as const) : decoded;
			}
			const checked = checkCancel(cancel, 'Read');
			if (checked.isErr()) {
				return checked;
			}
			const raw = decoded.value;
			const { axFallback, facts, refs = [] } = raw;
			const fields: FactsSample['fields'] = facts === undefined ? NONE : { _tag: 'Fields', value: facts };
			const candidates =
				plan._tag === 'Outward'
					? refs.map(({ ref, tier, role, name, row, isNew, hint }) => ({
							ref,
							tier,
							role,
							name,
							row,
							isNew,
							hint: hint === undefined ? NONE : { _tag: 'Hint' as const, text: hint }
						}))
					: [];
			const measured = {
				_tag: 'Measured',
				raw,
				fields,
				dialog: facts?.dialog ?? '',
				candidates,
				pending: driver.activityNow().count,
				ax: ''
			} as const;
			const ax = driver.accessibility;
			if (
				axFallback._tag === 'Skip' ||
				ax._tag === 'Unsupported' ||
				availability._tag === 'AppUnavailable' ||
				shouldSkipAxFallback(document.url)
			) {
				return Result.ok(measured);
			}

			const deadline = new AbortController();
			const cutoff = Promise.withResolvers<{ readonly _tag: 'Deadline' }>();
			const timer = setTimeout(function expire() {
				if (checkCancel(cancel, 'Read').isOk()) {
					deadline.abort('Accessibility capture timed out.');
					cutoff.resolve({ _tag: 'Deadline' });
				}
			}, AX_TIMEOUT_MS);
			const capture = ax.operations.capture(axFallback, asSignal(signalOf(cancel, deadline.signal)));
			try {
				const winner = await Promise.race([
					capture.then((result) => ({ _tag: 'Captured', result }) as const),
					cutoff.promise
				]);
				if (winner._tag === 'Deadline') {
					void capture.then(function late(result) {
						if (result.isErr() && extractCleanupFailure(result.error)._tag === 'Failed') {
							reportPrivateOperationFailure('Accessibility capture cleanup');
						}
					});
					return Result.ok(measured);
				}
				const { result } = winner;
				if (result.isErr()) {
					return result.error._tag === 'Refused' ? Result.ok(measured) : result;
				}
				return Result.ok({ ...measured, ax: formatAxFallback(publicText, result.value) });
			} finally {
				clearTimeout(timer);
			}
		}

		const shot = imagePlan._tag === 'FreshMedia' ? image() : Result.ok(REQUESTED_NONE);
		const [data, problem, parallel] = await Promise.all([
			digest(),
			request._tag === 'Look' ? diagnose(target, publicText, cancel) : Result.ok(''),
			shot
		]);
		if (data.isErr()) {
			return combineFailures(data.error, cleanupFrom(problem), cleanupFrom(parallel));
		}
		if (problem.isErr()) {
			return combineFailures(problem.error, cleanupFrom(parallel));
		}
		if (parallel.isErr()) {
			return parallel;
		}
		const current = history.get();
		const payload = data.value;
		const measurement =
			payload._tag === 'Measured' && plan._tag === 'Outward' && clip._tag === 'None'
				? {
						_tag: 'Measured' as const,
						fingerprint: {
							owner: plan.reservation.owner,
							generation: document.generation,
							framePublication: document.framePublication,
							url: document.url,
							domRevision: payload.raw.domRevision,
							scrollTop: payload.raw.top,
							scrollLeft: payload.raw.left,
							width: document.viewport.width,
							height: document.viewport.height,
							dialog: payload.dialog
						} satisfies ScreenFingerprint
					}
				: NONE;
		const media =
			imagePlan._tag === 'AdaptiveMedia'
				? measurement._tag === 'Measured' &&
					current.lastScreen._tag === 'Delivered' &&
					sameScreenFingerprint(measurement.fingerprint, current.lastScreen.fingerprint)
					? Result.ok({ _tag: 'Omitted', reason: 'Unchanged' } as const)
					: await image()
				: parallel;
		if (media.isErr()) {
			return media;
		}

		const pathAndQuery = publicText.projectUrl(document.url, 'PathAndQuery').slice(0, MAX_URL_CHARS);
		const diagnostics = surface.diagnostics(current.errorWatermark);
		const refMode = request._tag === 'Observe' ? request.refs : 'Auto';
		const errors = request._tag === 'Observe' ? diagnostics.errors : NONE;
		const { state, title, outlineLine, scroll, fields, pending } = describe();
		const facts =
			fields._tag === 'Fields' || errors._tag === 'Delta' || pending > 0
				? ({ _tag: 'Sample', value: { fields, errors, pending } } as const)
				: NONE;
		const projection =
			plan._tag === 'Outward' && payload._tag === 'Measured'
				? projectPublicRefs({
						candidates: payload.candidates,
						epoch: plan.reservation.epoch,
						previousMaxId: plan.reservation.maxId,
						baseline: refMode === 'ItemsOnly' ? NONE : plan.reservation.baseline,
						projectText: publicText.project
					})
				: ({ _tag: 'SuppressedByPrivacy' } as const);

		function describe() {
			if (payload._tag === 'Unmeasured') {
				return {
					title: '',
					state: 'Page state unavailable.',
					outlineLine: '',
					scroll: EMPTY_SCROLL,
					fields: NONE,
					pending: 0
				};
			}
			const { raw, fields, pending, ax } = payload;
			const headings = raw.headings.map((value) => publicText.redact(value, 28));
			const { top, height, view } = raw;
			const pct = height > view ? Math.max(0, Math.min(100, Math.round((top / (height - view)) * 100))) : 0;
			const outlineLine =
				request._tag === 'Observe' &&
				request.outline === 'Auto' &&
				refMode === 'Auto' &&
				(current.outline._tag === 'None' ||
					current.outline.generation !== document.generation ||
					current.outline.pathAndQuery !== pathAndQuery)
					? formatPageOutline(publicText, raw.outline ?? [])
					: '';
			const state = `Page state: ${pathAndQuery.slice(0, 80)} | title ${JSON.stringify(publicText.redact(raw.title, 50))} | scrollY ${top} of ${height}, viewport ${view}, atTop ${top < 1}, atBottom ${top >= height - view - 1} | headings ${JSON.stringify(headings)}`;
			return {
				state: ax ? state + '\n' + ax : state,
				title: raw.title,
				outlineLine,
				scroll: { top, height, view, pct },
				fields,
				pending
			};
		}

		const advertised = projection._tag === 'Projected' ? projection.advertised : EMPTY_ADVERTISED_REFS;
		const text = payload._tag === 'Measured' ? formatPageText(publicText, payload.raw.text, advertised) : '';

		const screenshotUpdate: CaptureCommitInput['screenshotUpdate'] =
			refMode === 'ItemsOnly' || media.value._tag === 'Omitted'
				? { _tag: 'Keep' }
				: measurement._tag === 'Measured'
					? { _tag: 'Set', fingerprint: measurement.fingerprint }
					: { _tag: 'Clear' };
		const publication: CapturePublication =
			plan._tag === 'Outward'
				? {
						_tag: 'Outward',
						propose(mode) {
							if (
								!sameDelivery(mode, plan.request.delivery) ||
								!canDeliver(plan.request, plan.reservation.owner) ||
								surface.slot.verifyCurrent(target).isErr()
							) {
								return { _tag: 'Superseded' };
							}
							return commitCaptureHistory(history.get(), {
								ticketSample: plan.reservation.sample,
								document,
								refMode,
								projection,
								screenshotUpdate,
								outlineUpdate: outlineLine ? { _tag: 'Shown', pathAndQuery } : { _tag: 'Keep' },
								errorUpdate: diagnostics.counts
							});
						}
					}
				: EVIDENCE;
		const observation: AdaptiveObservation = {
			document,
			screenshot: media.value,
			publication,
			state: state + (outlineLine ? '\n' + outlineLine : ''),
			title,
			problem: problem.value,
			scroll,
			facts
		};
		return Result.ok(text ? { ...observation, text } : observation);
	}

	return {
		read,
		evaluateRead,
		stageHistory: history.stageSet.bind(history),
		stageSlot,
		refreshSurface,
		clearScreen,
		skipDiagnostics,
		capture,
		findRef,
		resolveRef,
		readRegion,
		publishedRefEpoch,
		verifyCredentialField
	};
}

function sameDelivery(a: DeliveryMode, b: DeliveryMode): boolean {
	switch (a._tag) {
		case 'ItemsOnly':
			return b._tag === 'ItemsOnly' && a.job === b.job;
		case 'HandBack':
			return b._tag === 'HandBack' && a.seq === b.seq && sameTurn(a.turn, b.turn);
		case 'Command':
		case 'Initial':
		case 'Diagnostics':
			return b._tag === a._tag && a.recipient === b.recipient;
	}
}

type DownloadPayload = Omit<Extract<DownloadViewState, { readonly _tag: 'Completed' }>, '_tag' | 'path' | 'content'> & {
	readonly content:
		| { readonly _tag: 'Binary' }
		| { readonly _tag: 'Text'; readonly sample: string; readonly truncated: boolean };
};

type DownloadPaths = { readonly tempPath: string; readonly finalPath: string };
type WrittenDownload = DownloadPayload & DownloadPaths;
type DownloadTerminal =
	| Exclude<DownloadViewState, { readonly _tag: 'Capturing' | 'Completed' }>
	| ({ readonly _tag: 'Completed'; readonly path: string } & DownloadPayload);
type DownloadState =
	| {
			readonly _tag: 'Capturing';
			readonly abort: AbortController;
			readonly timer: ReturnType<typeof setTimeout>;
			readonly ioDone: Promise<Result<WrittenDownload, MoveError>>;
			readonly offer: DriverDownload;
			readonly paths: Promise<Result<DownloadPaths, MoveError>>;
	  }
	| { readonly _tag: 'Finalizing' }
	| DownloadTerminal;

type DownloadFinalization =
	| { readonly _tag: 'Complete'; readonly payload: WrittenDownload }
	| {
			readonly _tag: 'Abort';
			readonly terminal: Extract<DownloadTerminal, { readonly _tag: 'Failed' | 'Cancelled' }>;
	  };

interface DownloadRecord {
	readonly downloadId: string;
	readonly capturedAt: string;
	readonly suggestedFilename: string;
	state: DownloadState;
}

const SHARED = { _tag: 'Shared' } as const;

function safeFilename(name: string, fallback: string, budget = 255, characters = Infinity): string {
	const label = basename(name.replaceAll('\\', '/'))
		.replace(/[^\p{Letter}\p{Number}._-]/gu, '_')
		.slice(0, characters);
	let bytes = 0;
	let end = 0;
	for (const char of label) {
		bytes += Buffer.byteLength(char);
		if (bytes > budget) {
			break;
		}
		end += char.length;
	}
	const clipped = label.slice(0, end);
	return clipped && clipped !== '.' && clipped !== '..' ? clipped : fallback;
}

function downloadMime(name: string, content: DownloadPayload['content']): string {
	return (
		MIME_TYPES[extname(name).toLowerCase()] ?? (content._tag === 'Text' ? 'text/plain' : 'application/octet-stream')
	);
}

function refusedOperation<A>(operation: () => Promise<A>, cancel: WaitCancel = { _tag: 'None' }) {
	return Result.tryPromise({
		try: operation,
		catch(cause) {
			const active = checkCancel(cancel, 'Write');
			return active.isErr() ? active.error : refusedFrom(cause);
		}
	});
}

function removeTree(path: string) {
	return refusedOperation(() => rm(path, { recursive: true, force: true }));
}

function createStagingNamespace<A, Owner>(allocate: () => Promise<Result<A, MoveError>>) {
	type Allocation = Promise<Result<A, MoveError>>;
	type Directory =
		| { readonly _tag: 'Uncreated' }
		| { readonly _tag: 'Allocating'; readonly done: Allocation }
		| { readonly _tag: 'Ready'; readonly value: A };
	type Phase = 'Open' | 'Closing' | 'Closed';
	type Reserve = { readonly _tag: 'Reserve'; readonly owner: Owner };
	type Event =
		| Reserve
		| { readonly _tag: 'Release'; readonly owner: Owner }
		| { readonly _tag: 'Allocated'; readonly result: Result<A, MoveError> }
		| { readonly _tag: 'Close' | 'Joined' | 'Prune' };

	const owners = new Set<Owner>();
	let directory: Directory = { _tag: 'Uncreated' };
	let phase: Phase = 'Open';

	function transition(event: Reserve): Allocation;
	function transition(event: Exclude<Event, Reserve>): Directory;
	function transition(event: Event): Allocation | Directory {
		switch (event._tag) {
			case 'Reserve': {
				owners.add(event.owner);
				switch (directory._tag) {
					case 'Ready':
						return Promise.resolve(Result.ok(directory.value));
					case 'Allocating':
						return directory.done;
					case 'Uncreated': {
						const done = allocate().then(function allocated(result) {
							transition({ _tag: 'Allocated', result });
							return result;
						});
						directory = { _tag: 'Allocating', done };
						return done;
					}
				}
			}
			case 'Release':
				owners.delete(event.owner);
				break;
			case 'Allocated':
				directory = event.result.isOk() ? { _tag: 'Ready', value: event.result.value } : { _tag: 'Uncreated' };
				break;
			case 'Close':
				phase = 'Closing';
				break;
			case 'Joined':
				phase = 'Closed';
				break;
			case 'Prune':
				if (phase === 'Closed' && owners.size === 0 && directory._tag === 'Ready') {
					const allocated = directory;
					directory = { _tag: 'Uncreated' };
					return allocated;
				}
		}
		return { _tag: 'Uncreated' };
	}

	return {
		transition,
		phase: (): Phase => phase,
		directory: (): Directory => directory,
		pending: (): ReadonlySet<Owner> => owners
	};
}

export function createPageDownloads(
	policy: DownloadStagingPolicy,
	stack: CleanupStack,
	journal: JournalPublisher,
	projector: TextProjector,
	privacy: PrivacyVault
) {
	const records = createStateCell<readonly DownloadRecord[]>([]);
	const finalizations = new Set<Promise<void>>();
	const failures: CleanupStepFailure[] = [];
	const staging = createStagingNamespace<{ root: string; dir: string; staged: string }, string>(allocate);

	async function allocate() {
		const parent = policy._tag === 'ConfiguredDir' ? policy.baseDir : tmpdir();
		const allocated = await refusedOperation(async function allocateRoot() {
			await mkdir(parent, { recursive: true, mode: 0o700 });
			return mkdtemp(join(parent, PKG_NAME + '-downloads-'));
		});
		if (allocated.isErr()) {
			return allocated;
		}
		const root = allocated.value;
		const dir = join(root, 'files');
		const staged = join(root, '.staging');
		const created = await refusedOperation(async function createSubdirectories() {
			await mkdir(dir, { mode: 0o700 });
			await mkdir(staged, { mode: 0o700 });
			return { root, dir, staged };
		});
		return created.isOk()
			? created
			: withCleanup(created, await removeTree(root), 'remove incomplete download namespace');
	}

	async function write(
		offer: DriverDownload,
		paths: Promise<Result<DownloadPaths, MoveError>>,
		signal: AbortSignal
	): Promise<Result<WrittenDownload, MoveError>> {
		return Result.gen(async function* () {
			const location = yield* Result.await(paths);
			const cancel = asSignal(signal);
			yield* checkCancel(cancel, 'Read');
			const source =
				offer.source._tag === 'LocalFile'
					? yield* Result.await(offer.source.path(cancel))
					: yield* Result.await(offer.source.open(cancel));
			yield* checkCancel(cancel, 'Read');
			const fd = yield* Result.await(refusedOperation(() => open(location.tempPath, 'wx', 0o600)));
			const hash = createHash('sha256');
			const sample = Buffer.alloc(BROWSER_MAX_CONTENT_OUTPUT_BYTES);
			let byteCount = 0;
			const streamed = await refusedOperation(async function streamToFile() {
				const stream = isString(source) ? createReadStream(source, { signal }) : source;
				for await (const chunk of stream) {
					if (signal.aborted) {
						break;
					}
					hash.update(chunk);
					if (byteCount < sample.length) {
						sample.set(chunk.subarray(0, sample.length - byteCount), byteCount);
					}
					byteCount += chunk.length;
					await fd.writeFile(chunk);
				}
			});
			const active = checkCancel(cancel, 'Read');
			yield* withCleanup(
				active.isErr() ? active : streamed,
				await refusedOperation(() => fd.close()),
				'close staged download'
			);

			const prefix = sample.subarray(0, byteCount);
			const truncated = byteCount > sample.length;
			const decoded =
				extname(offer.suggestedFilename).toLowerCase() === '.pdf' || prefix.includes(0)
					? Result.err('Binary')
					: Result.try(function decode() {
							return new TextDecoder('utf-8', { fatal: true }).decode(prefix, { stream: truncated });
						});
			const content: DownloadPayload['content'] = decoded.isErr()
				? { _tag: 'Binary' }
				: {
						_tag: 'Text',
						sample: decoded.value,
						truncated
					};
			return Result.ok({
				...location,
				byteCount,
				sha256: hash.digest('hex'),
				mimeType: downloadMime(offer.suggestedFilename, content),
				content
			});
		});
	}

	function transition(row: DownloadRecord, event: DownloadFinalization | DownloadTerminal): void {
		const before = row.state;
		if (event._tag !== 'Abort' && event._tag !== 'Complete') {
			if (before._tag !== 'Finalizing') {
				return;
			}
			const terminal = event._tag === 'Failed' ? { ...event, error: projector.projectError(event.error) } : event;
			row.state = terminal;
			records.set([...records.get()]);
			const details: JsonRecord =
				terminal._tag === 'Completed'
					? {
							byteCount: terminal.byteCount,
							sha256: terminal.sha256,
							mimeType: terminal.mimeType,
							textContentAvailable: terminal.content._tag === 'Text',
							contentTruncated: terminal.content._tag === 'Text' && terminal.content.truncated
						}
					: terminal._tag === 'Failed'
						? { error: errorMessage(terminal.error) }
						: { reason: projector.project(terminal.reason) };
			journal.append(
				'download_' + terminal._tag.toLowerCase(),
				{ downloadId: row.downloadId, ...details },
				SHARED
			);
			return;
		}
		if (before._tag !== 'Capturing') {
			return;
		}

		row.state = { _tag: 'Finalizing' };
		clearTimeout(before.timer);
		finalizeOwned(
			row.downloadId,
			(error) =>
				transition(
					row,
					event._tag === 'Abort' && event.terminal._tag === 'Cancelled'
						? event.terminal
						: { _tag: 'Failed', error }
				),
			async function finalize(join) {
				if ((await finish(row, before, event, join)) === 'Safe' || (await before.paths).isErr()) {
					staging.transition({ _tag: 'Release', owner: row.downloadId });
				}
			},
			event._tag === 'Abort' && event.terminal._tag === 'Failed' ? Result.err(event.terminal.error) : Result.ok()
		);
	}

	async function finish(
		row: DownloadRecord,
		before: Extract<DownloadState, { readonly _tag: 'Capturing' }>,
		event: DownloadFinalization,
		join: Join
	): Promise<'Safe' | 'Unsafe'> {
		const { offer } = before;
		if (event._tag === 'Abort') {
			before.abort.abort(event.terminal._tag === 'Failed' ? event.terminal.error : event.terminal.reason);
			const [cancelled, written] = await Promise.all([
				join('cancel browser download', offer.cancel(), DOWNLOAD_CANCEL_TIMEOUT_MS, 'Cleanup'),
				join('join browser download', before.ioDone, READ_GATE_ABORT_WAIT_MS, 'Writer')
			]);
			const writerCleanup = cleanupFrom(written);
			if (writerCleanup._tag === 'Failed') {
				for (const failure of writerCleanup.error.failures) {
					reportCleanup(row.downloadId, failure.step, failure.error);
				}
			}
			if (cancelled.isErr()) {
				return 'Unsafe';
			}
		}
		if (
			(await join('release download source', offer.releaseSource(), READ_GATE_ABORT_WAIT_MS, 'Cleanup')).isErr()
		) {
			return 'Unsafe';
		}
		if (event._tag === 'Abort') {
			const paths = await before.paths;
			if (paths.isOk()) {
				await removeTemporary(paths.value.tempPath, join);
			}
			transition(row, event.terminal);
			return 'Safe';
		}
		const { tempPath, finalPath, ...payload } = event.payload;
		if (row.state._tag !== 'Finalizing') {
			await removeTemporary(tempPath, join);
			return 'Safe';
		}
		const moved = await refusedOperation(() => rename(tempPath, finalPath));
		if (moved.isErr()) {
			await removeTemporary(tempPath, join, moved);
		}
		transition(
			row,
			moved.isOk() ? { _tag: 'Completed', path: finalPath, ...payload } : { _tag: 'Failed', error: moved.error }
		);
		return 'Safe';
	}

	type Join = <A>(
		step: string,
		work: Promise<Result<A, MoveError>>,
		ms: number,
		kind: 'Writer' | 'Cleanup',
		primary?: Result<void, MoveError>
	) => Promise<Result<A, MoveError>>;

	function removeTemporary(path: string, join: Join, primary?: Err<void, MoveError>) {
		return join(
			'remove staged download',
			refusedOperation(() => rm(path, { force: true })),
			READ_GATE_ABORT_WAIT_MS,
			'Cleanup',
			primary
		);
	}

	function reportCleanup(id: string, step: string, error: BrowserError) {
		const kept = projector.projectError(
			new CleanupFailedError({ message: error.message, failures: [{ step, kind: 'Error', error }] })
		);
		failures.push(...kept.failures);
		journal.append('download_cleanup_failed', { downloadId: id, error: kept.message }, SHARED);
	}

	function finalizeOwned(
		id: string,
		publish: (error: MoveError) => void,
		run: (join: Join) => Promise<void>,
		primary: Result<void, MoveError> = Result.ok()
	): void {
		const done = Promise.withResolvers<void>();
		function report(step: string, error: MoveError, original = primary): void {
			reportCleanup(id, step, error);
			publish(original.isErr() ? withCleanupError(original, error, step) : error);
			done.resolve();
		}
		async function join<A>(
			step: string,
			work: Promise<Result<A, MoveError>>,
			ms: number,
			kind: 'Writer' | 'Cleanup',
			original = primary
		) {
			const bounded = await awaitBounded(work, ms);
			if (bounded._tag === 'TimedOut') {
				report(step, stoppedError(step + ' did not settle.'), original);
			}
			const result = bounded._tag === 'Settled' ? bounded.value : await work;
			if (result.isErr() && kind !== 'Writer') {
				report(step, result.error, original);
			}
			return result;
		}

		finalizations.add(done.promise);
		void run(join)
			.catch(function failed(cause: unknown) {
				report('finalize browser download', refusedFrom(cause));
			})
			.finally(async function finished() {
				finalizations.delete(done.promise);
				await removeSafeStaging();
				done.resolve();
			});
	}

	function offerDownload(offer: DriverDownload): void {
		const filename = projector.project(offer.suggestedFilename);
		const all = records.get();
		if (all.length >= DOWNLOAD_MAX_COUNT || staging.phase() !== 'Open') {
			finalizeOwned('rejected', noop, async function reject(join) {
				const cancelled = await join(
					'cancel rejected download',
					offer.cancel(),
					DOWNLOAD_CANCEL_TIMEOUT_MS,
					'Cleanup'
				);
				if (cancelled.isOk()) {
					await join('release rejected download', offer.releaseSource(), READ_GATE_ABORT_WAIT_MS, 'Cleanup');
				}
			});
			journal.append(
				'download_rejected',
				{
					reason: all.length >= DOWNLOAD_MAX_COUNT ? 'download_limit_reached' : 'closed',
					maxDownloads: DOWNLOAD_MAX_COUNT
				},
				SHARED
			);
			return;
		}
		const downloadId = 'download-' + String(all.length + 1).padStart(3, '0');
		const paths = staging.transition({ _tag: 'Reserve', owner: downloadId }).then(function resolve(directory) {
			return directory.map(function allocatePaths(location) {
				const physicalName = safeFilename(
					projector.redact(offer.suggestedFilename),
					'download',
					254 - Buffer.byteLength(downloadId),
					DOWNLOAD_NAME_MAX_CHARS
				);
				return {
					tempPath: join(location.staged, downloadId + '.tmp'),
					finalPath: join(location.dir, downloadId + '-' + physicalName)
				};
			});
		});
		const abort = new AbortController();
		const writer = write(offer, paths, abort.signal);
		const timer = setTimeout(function expire() {
			transition(row, {
				_tag: 'Abort',
				terminal: { _tag: 'Failed', error: refusedError('Browser download timed out.') }
			});
		}, DOWNLOAD_CAPTURE_TIMEOUT_MS);
		const row: DownloadRecord = {
			downloadId,
			capturedAt: new Date().toISOString(),
			suggestedFilename: filename,
			state: { _tag: 'Capturing', abort, timer, offer, paths, ioDone: writer }
		};
		records.set([...all, row]);
		journal.append('download_started', { downloadId, suggestedFilename: row.suggestedFilename }, SHARED);
		void writer.then(function complete(result) {
			transition(
				row,
				result.isOk()
					? { _tag: 'Complete', payload: result.value }
					: { _tag: 'Abort', terminal: { _tag: 'Failed', error: result.error } }
			);
		});
	}

	async function downloads(
		mode: DownloadLookupMode,
		cancel: WaitCancel
	): Promise<Result<{ readonly items: readonly DownloadView[]; readonly total: number }, AbortedError>> {
		function selected(downloadId: string) {
			return mode._tag === 'ListAll' || downloadId === mode.downloadId;
		}
		const timeout = new AbortController();
		const timer = setTimeout(() => timeout.abort(), DOWNLOAD_PENDING_WAIT_MS);
		try {
			await records.waitUntil(
				function done(all) {
					return all.every(
						(row) =>
							!selected(row.downloadId) ||
							(row.state._tag !== 'Capturing' && row.state._tag !== 'Finalizing')
					);
				},
				asSignal(signalOf(cancel, timeout.signal))
			);
			const checked = checkCancel(cancel, 'Read');
			if (checked.isErr()) {
				return checked;
			}
			const all = records.get();
			const items: DownloadView[] = [];
			for (const { downloadId, capturedAt, suggestedFilename, state } of all) {
				if (selected(downloadId)) {
					items.push(
						Object.freeze({
							downloadId,
							capturedAt,
							suggestedFilename: privacy.redact(suggestedFilename),
							state: Object.freeze(stateView(state))
						})
					);
				}
			}
			return Result.ok({ items: Object.freeze(items), total: all.length });
		} finally {
			clearTimeout(timer);
		}
	}

	function stateView(state: DownloadState): DownloadViewState {
		switch (state._tag) {
			case 'Capturing':
			case 'Finalizing':
				return { _tag: 'Capturing' };
			case 'Failed':
				return { _tag: 'Failed', error: projector.projectError(state.error) };
			case 'Completed': {
				const { content } = state;
				return {
					...state,
					content: Object.freeze(
						content._tag === 'Text'
							? {
									_tag: 'Text',
									text: projector.project(
										content.truncated
											? projector.redact(content.sample, Infinity, 'Prefix')
											: content.sample
									),
									truncated: content.truncated
								}
							: { ...content }
					)
				};
			}
			case 'Cancelled':
				return { ...state, reason: projector.project(state.reason) };
		}
	}

	async function close(): Promise<Result<void, CleanupFailedError>> {
		staging.transition({ _tag: 'Close' });
		for (const row of records.get()) {
			transition(row, { _tag: 'Abort', terminal: { _tag: 'Cancelled', reason: 'The browser session closed.' } });
		}
		await Promise.all(finalizations);
		staging.transition({ _tag: 'Joined' });
		await removeSafeStaging();
		const directory = staging.directory();
		if (policy._tag === 'SessionTemp' && directory._tag === 'Ready') {
			await removeDirectory(directory.value.dir);
		}

		return failures.length === 0
			? Result.ok()
			: Result.err(
					new CleanupFailedError({
						message: 'Browser download cleanup failed.',
						failures: failures.slice()
					})
				);
	}

	async function removeSafeStaging(): Promise<void> {
		const directory = staging.transition({ _tag: 'Prune' });
		if (directory._tag === 'Ready') {
			await removeDirectory(policy._tag === 'SessionTemp' ? directory.value.root : directory.value.staged);
		}
	}

	async function removeDirectory(dir: string): Promise<void> {
		const removed = await removeTree(dir);
		if (removed.isErr()) {
			reportCleanup('staging', 'remove download directory', removed.error);
		}
	}

	stack.defer('close downloads', close);
	return { offerDownload, downloads };
}

function createUploadStager(
	policy: ResolvedUploadPolicy,
	stack: CleanupStack,
	slot: Pick<ReturnType<typeof createPageSlotOwner>, 'current' | 'isCurrent'>
) {
	type Batch = Promise<Result<AuthorizedUploadFiles, MoveError>>;
	// EDGE_CASE: A browser running as another user in the same group reads shared staging.
	const layout =
		policy._tag !== 'Denied' && policy.staging._tag === 'Shared'
			? { parent: policy.staging.baseDir, directoryMode: 0o750, fileMode: 0o640 }
			: { parent: tmpdir(), directoryMode: 0o700, fileMode: 0o600 };
	// EDGE_CASE: `mkdtemp` creates 0700 and the umask narrows `mkdir`, so each directory's mode is set after it exists.
	async function temporaryDirectory(prefix: string) {
		const directory = await mkdtemp(prefix);
		await chmod(directory, layout.directoryMode);
		return directory;
	}
	const staging = createStagingNamespace<string, Batch>(function allocate() {
		return refusedOperation(() => temporaryDirectory(join(layout.parent, PKG_NAME + '-uploads-')));
	});

	function stageUploads(raw: readonly string[], signal: AbortSignal): Batch {
		const cancel = asSignal(signal);
		return Result.gen(async function* () {
			yield* checkCancel(cancel, 'Write');
			const captured = yield* slot.current();
			const transport = captured.lease.driver.capabilities.uploadTransport;
			if (policy._tag === 'Denied' || transport._tag === 'Unsupported') {
				return Result.err(refusedError('File uploads are not allowed.'));
			}
			if (raw.length === 0 || raw.length > MAX_UPLOAD_FILES) {
				return Result.err(refusedError('Select between 1 and ' + MAX_UPLOAD_FILES + ' files.'));
			}
			if (staging.phase() !== 'Open') {
				return Result.err(stoppedError('The browser session is closed.'));
			}
			const work: Batch = Promise.resolve().then(() => stageBatch(directory, policy, transport._tag, captured));
			const directory = staging.transition({ _tag: 'Reserve', owner: work });
			return work.finally(function release() {
				staging.transition({ _tag: 'Release', owner: work });
			});
		});

		async function stageBatch(
			dir: Promise<Result<string, MoveError>>,
			authority: Exclude<ResolvedUploadPolicy, { readonly _tag: 'Denied' }>,
			transport: 'LocalPath' | 'DataTransfer',
			target: WriteTarget
		): Batch {
			const root = await dir;
			const active = checkCancel(cancel, 'Write');
			if (active.isErr()) {
				return active;
			}
			if (root.isErr()) {
				return root;
			}
			const validate =
				authority._tag === 'Host'
					? (path: string) =>
							refusedOperation(() => authority.validate(path, signal), cancel).then(Result.flatten)
					: await authorizeRoots(authority.roots, cancel);
			const batch = await refusedOperation(() => temporaryDirectory(join(root.value, 'batch-')), cancel);
			if (batch.isErr()) {
				return batch;
			}
			const result = await collect(batch.value, validate, transport, target);
			return result.isOk() && result.value._tag === 'LocalPaths'
				? result
				: withCleanup(result, await removeTree(batch.value), 'remove staged upload batch');
		}

		function collect(
			batch: string,
			validate: (path: string) => Promise<Result<ValidatedUploadFile, MoveError>>,
			transport: 'LocalPath' | 'DataTransfer',
			target: WriteTarget
		): Batch {
			return Result.gen(async function* () {
				type File<Tag extends AuthorizedUploadFiles['_tag']> = Extract<
					AuthorizedUploadFiles,
					{ readonly _tag: Tag }
				>['files'][number];
				const files =
					transport === 'LocalPath'
						? { _tag: 'LocalPaths' as const, files: new Array<File<'LocalPaths'>>() }
						: { _tag: 'TransferredBytes' as const, files: new Array<File<'TransferredBytes'>>() };
				for (const [index, path] of raw.entries()) {
					yield* checkCancel(cancel, 'Write');
					const file = yield* Result.await(validate(path));
					const source = yield* Result.await(refusedOperation(() => stat(file.path), cancel));
					if (!source.isFile()) {
						return Result.err(refusedError('Only regular files can be uploaded.'));
					}
					const directory = join(batch, String(index));
					const stagedPath = join(directory, safeFilename(file.name, 'upload'));
					yield* Result.await(
						refusedOperation(async function copyIntoStage() {
							await mkdir(directory, { mode: layout.directoryMode });
							await chmod(directory, layout.directoryMode);
							await copyFile(file.path, stagedPath);
							await chmod(stagedPath, layout.fileMode);
						}, cancel)
					);
					const { name, mimeType } = file;
					if (files._tag === 'LocalPaths') {
						const staged = yield* Result.await(refusedOperation(() => stat(stagedPath), cancel));
						files.files.push({ name, mimeType, stagedPath, byteCount: staged.size });
					} else {
						const bytes = yield* Result.await(
							refusedOperation(() => readFile(stagedPath, { signal }), cancel)
						);
						files.files.push({ name, mimeType, bytes, byteCount: bytes.length });
					}
				}
				yield* checkCancel(cancel, 'Write');
				return slot.isCurrent(target) ? Result.ok(files) : Result.err(pageChangedError());
			});
		}
	}

	stack.defer('close upload staging', async function close() {
		staging.transition({ _tag: 'Close' });
		await Promise.all(staging.pending());
		staging.transition({ _tag: 'Joined' });
		const directory = staging.transition({ _tag: 'Prune' });
		return directory._tag === 'Ready' ? removeTree(directory.value) : Result.ok();
	});
	// EDGE_CASE: A browser reads a path-staged file when the page does, so only a failed upload's batch is removed early.
	async function discardUploads<A, E extends BrowserError>(files: AuthorizedUploadFiles, failed: Result<A, E>) {
		return files._tag === 'LocalPaths'
			? withCleanup(
					failed,
					await removeTree(dirname(dirname(files.files[0]!.stagedPath))),
					'remove staged upload batch'
				)
			: failed;
	}
	return { stageUploads, discardUploads };
}

async function authorizeRoots(roots: readonly string[], cancel: WaitCancel) {
	const canonicalRoots: string[] = [];
	for (const root of roots) {
		const resolved = await refusedOperation(() => realpath(root));
		if (resolved.isOk()) {
			canonicalRoots.push(resolved.value);
		}
	}
	return validate;
	async function validate(path: string): Promise<Result<ValidatedUploadFile, MoveError>> {
		const resolved = await refusedOperation(() => realpath(path), cancel);
		if (resolved.isErr()) {
			return resolved;
		}
		const canonical = resolved.value;
		for (const root of canonicalRoots) {
			const local = relative(root, canonical);
			if (local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local)) {
				return Result.ok({
					path: canonical,
					name: basename(path),
					mimeType: downloadMime(path, { _tag: 'Binary' })
				});
			}
		}
		return Result.err(refusedError('The upload is outside the permitted roots.'));
	}
}

function createChooserRouter(
	slot: Pick<ReturnType<typeof createPageSlotOwner>, 'current' | 'isCurrent'>,
	control: () => ControlSnapshot,
	viewer: ReturnType<typeof createPageChooser>,
	stack: CleanupStack,
	report: (error: DriverError) => void
) {
	type Completion = Promise<Result<void, DriverError>>;
	type Claim = {
		readonly id: number;
		readonly target: WriteTarget;
		readonly next: PromiseWithResolvers<Result<DriverChooser, DriverError>>;
		readonly timer: ReturnType<typeof setTimeout>;
		readonly detach: () => void;
		state:
			| { readonly _tag: 'Waiting' }
			| { readonly _tag: 'Offered' }
			| { readonly _tag: 'Ended'; readonly error: DriverError; readonly joined: Completion };
	};
	type On = {
		readonly _tag: 'On';
		readonly target: WriteTarget;
		readonly operations: Extract<DocumentDriverChoosers, { readonly _tag: 'Available' }>['operations'];
	};
	const off = { _tag: 'Off' } as const;
	let owner: { readonly _tag: 'Idle' | 'Closed' } | { readonly _tag: 'Agent'; readonly claim: Claim } = {
		_tag: 'Idle'
	};
	let confirmed: On | typeof off = off;
	let sequence = 0;
	let queue: Completion = Promise.resolve(Result.ok());

	function demand(): On | typeof off {
		const { phase, steering } = control();
		if (
			owner._tag === 'Closed' ||
			phase._tag !== 'Active' ||
			(steering !== 'person' && (owner._tag !== 'Agent' || owner.claim.state._tag === 'Ended'))
		) {
			return off;
		}
		const live = slot.current();
		if (live.isErr()) {
			return off;
		}
		const capability = live.value.lease.driver.choosers;
		return capability._tag === 'Available'
			? { _tag: 'On', target: live.value, operations: capability.operations }
			: off;
	}

	function reconcile(): Completion {
		queue = queue.then(async function update() {
			// EDGE_CASE: A closing session's interception ends with its CDP session; a command would wait behind a pending load.
			if (control().phase._tag !== 'Active') {
				return Result.ok();
			}
			const next = demand();
			if (next._tag === 'On') {
				return confirmed._tag === 'On' && confirmed.target.lease === next.target.lease
					? Result.ok()
					: intercept(next, 'On');
			}
			return confirmed._tag === 'On' ? intercept(confirmed, 'Off') : Result.ok();
		});
		return queue;
	}

	async function intercept(demand: On, action: 'On' | 'Off') {
		const operation = await awaitBounded(demand.operations.intercept(action), LEASE_RETIRE_TIMEOUT_MS);
		const result =
			operation._tag === 'Settled'
				? operation.value
				: Result.err(refusedError('File chooser interception did not settle.'));
		if (action === 'On' && result.isErr()) {
			// EDGE_CASE: The command may still land, so it is turned off behind it.
			void demand.operations.intercept('Off');
		}
		return transition({
			_tag: 'InterceptSettled',
			next: action === 'On' && result.isOk() ? demand : off,
			result
		});
	}

	function agentAllowed(target: WriteTarget): boolean {
		const { steering, phase } = control();
		return steering === 'agent' && phase._tag === 'Active' && slot.isCurrent(target);
	}

	function transition(
		event:
			| { readonly _tag: 'Begin' | 'Joined'; readonly claim: Claim }
			| { readonly _tag: 'Offer'; readonly target: WriteTarget; readonly chooser: DriverChooser }
			| { readonly _tag: 'End'; readonly claim: Claim; readonly error: DriverError }
			| { readonly _tag: 'Refresh' | 'Close' }
			| {
					readonly _tag: 'InterceptSettled';
					readonly next: On | typeof off;
					readonly result: Result<void, DriverError>;
			  }
	): Completion {
		const before = owner;
		switch (event._tag) {
			case 'InterceptSettled':
				confirmed = event.next;
				if (event.result.isErr()) {
					report(event.result.error);
				}
				return Promise.resolve(event.result);
			case 'Begin':
				owner = { _tag: 'Agent', claim: event.claim };
				return reconcile();
			case 'Offer':
				if (before._tag === 'Idle') {
					viewer.transition({
						_tag: 'Offer',
						offer: { chooser: event.chooser, target: event.target, owner: control().owner.claim }
					});
				} else if (before._tag === 'Agent') {
					const { claim } = before;
					if (
						claim.state._tag === 'Waiting' &&
						event.target.lease === claim.target.lease &&
						matchesDocument(event.target.document, claim.target.document)
					) {
						claim.state = { _tag: 'Offered' };
						clearTimeout(claim.timer);
						claim.next.resolve(Result.ok(event.chooser));
					}
				}
				return queue;
			case 'Joined':
				if (before._tag === 'Agent' && before.claim === event.claim) {
					owner = { _tag: 'Idle' };
				}
				return queue;
			case 'End': {
				const { claim, error } = event;
				if (claim.state._tag === 'Ended') {
					return claim.state.joined;
				}
				const joined = reconcile().then(function released(result) {
					void transition({ _tag: 'Joined', claim });
					claim.next.resolve(Result.err(error));
					return result;
				});
				claim.state = { _tag: 'Ended', error, joined };
				clearTimeout(claim.timer);
				claim.detach();
				return joined;
			}
			case 'Close':
			case 'Refresh':
				if (event._tag === 'Close') {
					owner = { _tag: 'Closed' };
				}
				return before._tag === 'Agent' && (event._tag === 'Close' || !agentAllowed(before.claim.target))
					? transition({ _tag: 'End', claim: before.claim, error: pageChangedError() })
					: reconcile();
		}
	}

	async function beginAgentUpload(
		target: WriteTarget,
		cancel: WaitCancel
	): Promise<Result<AgentChooserLease, DriverError>> {
		const checked = checkCancel(cancel, 'Write');
		if (checked.isErr()) {
			return checked;
		}
		if (owner._tag !== 'Idle' || !agentAllowed(target)) {
			return Result.err(pageChangedError());
		}
		if (target.lease.driver.choosers._tag === 'Unsupported') {
			return Result.err(refusedError('The browser does not support file choosers.'));
		}

		const claim: Claim = {
			id: ++sequence,
			target,
			next: Promise.withResolvers(),
			state: { _tag: 'Waiting' },
			timer: setTimeout(() => end(refusedError('The file box did not open.')), WRITE_ORDINARY_DEADLINE_MS),
			detach: cancel._tag === 'Signal' ? () => cancel.signal.removeEventListener('abort', abort) : noop
		};
		function end(error: DriverError): void {
			void transition({ _tag: 'End', claim, error });
		}
		function abort(): void {
			const stopped = checkCancel(cancel, 'Write');
			if (stopped.isErr()) {
				end(stopped.error);
			}
		}
		if (cancel._tag === 'Signal') {
			cancel.signal.addEventListener('abort', abort, { once: true });
		}
		const enabled = await transition({ _tag: 'Begin', claim });
		if (claim.state._tag === 'Ended') {
			const { error, joined } = claim.state;
			const released = await joined;
			if (enabled.isOk()) {
				return withCleanup(Result.err(error), released, 'disable file chooser interception');
			}
			return error._tag === 'Aborted'
				? withCleanup(Result.err(error), enabled, 'enable file chooser interception')
				: enabled;
		}
		if (enabled.isErr()) {
			await transition({ _tag: 'End', claim, error: enabled.error });
			return enabled;
		}
		return Result.ok({
			claimId: claim.id,
			next: claim.next.promise,
			release: () => transition({ _tag: 'End', claim, error: pageChangedError() })
		});
	}

	stack.defer('stop file chooser interception', () => transition({ _tag: 'Close' }));
	return {
		beginAgentUpload,
		owns: (claimId: number) =>
			owner._tag === 'Agent' && owner.claim.id === claimId && owner.claim.state._tag === 'Offered',
		refresh: () => {
			void transition({ _tag: 'Refresh' });
		},
		offer: (target: WriteTarget, chooser: DriverChooser) => {
			void transition({ _tag: 'Offer', target, chooser });
		}
	};
}
type PageControllerDependencies = Omit<
	Parameters<typeof createPageSlotOwner>[0],
	'stageSlotEffects' | 'onChooser' | 'onDiagnostic' | 'onDownload'
> &
	Pick<PageRefSurface, 'getAppTarget' | 'deliveryOwner'> & {
		readonly navigation: NavigationPolicy;
		readonly uploads: ResolvedUploadPolicy;
		readonly downloads: DownloadStagingPolicy;
		readonly privacy: PrivacyVault;
		readonly journal: JournalPublisher;
		readonly devRoutes: 'Enabled' | 'Disabled';
		readonly routes: ReturnType<typeof createRouteMemory>;
	};

// EDGE_CASE: A new document starts without an overlay, so each lease is painted again.
function createOverlayOwner(
	slot: Pick<ReturnType<typeof createPageSlotOwner>, 'current'>,
	control: () => ControlSnapshot,
	cleanupStack: CleanupStack
) {
	type Painted = {
		readonly _tag: 'Shown' | 'Retry';
		readonly lease: DocumentLease;
		readonly operations: Extract<DocumentDriver['agentOverlay'], { readonly _tag: 'Available' }>['operations'];
	};
	let overlay: { readonly _tag: 'Bare' } | Painted = { _tag: 'Bare' };
	let removed: Promise<unknown> = Promise.resolve();

	function hide(): void {
		if (overlay._tag === 'Bare') {
			return;
		}
		removed = overlay.operations.show('Hidden');
		overlay = { _tag: 'Bare' };
	}

	function show(lease: DocumentLease): void {
		if (overlay._tag === 'Shown' && overlay.lease === lease) {
			return;
		}
		if (overlay._tag !== 'Bare' && overlay.lease !== lease) {
			const before = overlay.lease.grant;
			const after = lease.grant;
			// EDGE_CASE: A navigation drops the old document, so only another tab still holds its overlay.
			if (before._tag !== 'Native' || after._tag !== 'Native' || before.contextId !== after.contextId) {
				hide();
			}
		}
		const { agentOverlay } = lease.driver;
		if (agentOverlay._tag === 'Unsupported') {
			return;
		}
		const { operations } = agentOverlay;
		const shown: Painted = { _tag: 'Shown', lease, operations };
		overlay = shown;
		// EDGE_CASE: A dialog or a pending navigation holds this reply, so nothing waits for it.
		void operations.show('Shown').then((painted) => {
			// EDGE_CASE: A draw can reach the page although its reply does not, so a failed one is still removed.
			if (overlay === shown && painted.isErr()) {
				overlay = { ...shown, _tag: 'Retry' };
			}
		});
	}

	function refresh(): void {
		const { phase, steering } = control();
		// EDGE_CASE: A handoff keeps what is drawn until its destination is known.
		if (phase._tag === 'Active' && steering === 'handoff') {
			return;
		}
		if (phase._tag !== 'Active' || steering !== 'agent') {
			hide();
			return;
		}
		const live = slot.current();
		if (live.isOk()) {
			show(live.value.lease);
		}
	}

	// EDGE_CASE: A page can outlive the session, so the close waits briefly for the removal.
	cleanupStack.defer('remove agent overlay', async () => {
		hide();
		await awaitBounded(removed, OVERLAY_REMOVE_TIMEOUT_MS);
		return Result.ok();
	});

	return { refresh };
}

export function createPageController(deps: PageControllerDependencies) {
	const diagnostics = createPageDiagnostics(deps.textProjector, deps.journal);
	const downloadStore = createPageDownloads(
		deps.downloads,
		deps.cleanupStack,
		deps.journal,
		deps.textProjector,
		deps.privacy
	);
	let token = 0;
	let lastVisit = '';

	const slot = createPageSlotOwner({
		...deps,
		stageSlotEffects,
		onChooser: (target, event) => router.offer(target, event),
		onDiagnostic: diagnostics.append,
		onDownload: downloadStore.offerDownload
	});
	const refs = createPageRefHistory({
		slot,
		surfaceAuthority,
		...deps,
		diagnostics: diagnostics.snapshot
	});
	const viewer = createPageChooser(chooserEligibility, refs.clearScreen);
	const router = createChooserRouter(slot, deps.getControl, viewer, deps.cleanupStack, function report(error) {
		deps.journal.append(
			'chooser_interception_failed',
			{ error: deps.textProjector.projectError(error).message },
			SHARED
		);
	});
	const overlay = createOverlayOwner(slot, deps.getControl, deps.cleanupStack);
	const { stageUploads, discardUploads } = createUploadStager(deps.uploads, deps.cleanupStack, slot);

	function surfaceAuthority(): SurfaceAuthority {
		const current = slot.current();
		const control = deps.getControl();
		if (current.isErr() || control.phase._tag !== 'Active' || control.steering !== 'agent') {
			return { _tag: 'Revoked' };
		}
		return { _tag: 'Current', owner: control.owner.claim, grant: current.value.document.grant };
	}

	function chooserEligibility(
		offer: OpenChooserOffer,
		control = deps.getControl(),
		target = slot.verifyCurrent(offer.target)
	): ChooserEligibility {
		return control.phase._tag === 'Active' &&
			control.steering === 'person' &&
			control.owner.claim === offer.owner &&
			target.isOk()
			? { _tag: 'Eligible' }
			: { _tag: 'Closed' };
	}

	function stageSlotEffects(next: InternalSlot): StateCommit {
		const history = refs.stageSlot(slotView(next));
		const control = deps.getControl();
		const chooser = viewer.stage({
			_tag: 'Refresh',
			eligible(offer) {
				const target =
					usesLease(next, offer.target) && matchesDocument(next.document, offer.target.document)
						? Result.ok()
						: Result.err(pageChangedError());
				return chooserEligibility(offer, control, target);
			}
		});
		const address =
			next._tag === 'Ready' ? installedAvailability(writeTarget(next)) : ({ _tag: 'Invalid' } as const);
		const remember = deps.routes.stage(next, address);
		return apply;
		function apply(): ReturnType<StateCommit> {
			const staged = history();
			const choice = chooser();
			remember();
			return { _tag: 'Changed', notify };
			function notify(): void {
				notifyCommit(staged);
				notifyCommit(choice);
				if (address._tag === 'HttpOrigin' && next._tag === 'Ready') {
					const visit = deps.privacy.redactUrl(next.document.url, 'OriginAndPath').slice(0, MAX_URL_CHARS);
					if (visit.length > 0 && visit !== lastVisit) {
						lastVisit = visit;
						deps.journal.append('page_visit', { url: visit }, SHARED);
					}
				}
				refs.refreshSurface();
				router.refresh();
				overlay.refresh();
			}
		}
	}

	function verifyWriteTarget(target: WriteTarget, check: WriteAuthorizationCheck): Result<void, DriverError> {
		const verified = slot.verifyCurrent(
			target,
			check._tag === 'CheckedPublication' ? check.expected : target.document
		);
		if (verified.isErr()) {
			return verified;
		}
		switch (check._tag) {
			case 'Standard':
			case 'CheckedPublication':
				return verified;
			case 'CredentialField':
				return refs.verifyCredentialField(target, check);
			case 'ChooserOffer':
				return viewer.verify(check);
			case 'PersonInput': {
				const control = deps.getControl();
				return control.steering === 'person' &&
					control.owner.claim === check.expectedOwner &&
					target.document.generation === check.expectedGeneration
					? verified
					: Result.err(pageChangedError());
			}
			case 'SiteState':
				return target.document.grant._tag === 'Native' &&
					target.lease.driver.capabilities.storageWrites === 'Owned'
					? verified
					: Result.err(refusedError('Site sign-in storage is not owned by this browser.'));
		}
	}

	// EDGE_CASE: A travel that failed while its load is still pending leaves it running, as page.goto does in the reference harness.
	const travelLeft = feed<void>('page.travelLeft');

	let stoppedLoads = 0;

	// EDGE_CASE: A navigation with no response holds every command of its page, so a job stops it.
	function watchNavigation(operation: AbortSignal): () => void {
		if (operation.aborted) {
			const current = slot.current();
			if (current.isOk()) {
				const { navigationStop } = current.value.lease.driver;
				if (navigationStop._tag === 'Available') {
					void navigationStop.operations.stop();
				}
			}
			return () => {};
		}
		type Followed = {
			readonly driver: DocumentDriver;
			readonly stop: () => Promise<Result<void, DriverError>>;
			readonly detach: () => void;
		};
		type Watch =
			| { readonly _tag: 'Detached' }
			| { readonly _tag: 'Released' }
			| ({ readonly _tag: 'Idle' } & Followed)
			| ({
					readonly _tag: 'Armed';
					readonly since: number;
					readonly timer: ReturnType<typeof setTimeout>;
			  } & Followed)
			| ({ readonly _tag: 'Left'; readonly timer: ReturnType<typeof setTimeout> } & Followed);
		let state: Watch = { _tag: 'Detached' };

		function expireAfter(ms: number) {
			return setTimeout(() => transition({ _tag: 'Expired' }), ms);
		}

		function leave(watch: Watch): void {
			if (watch._tag === 'Armed' || watch._tag === 'Left') {
				clearTimeout(watch.timer);
			}
			if (watch._tag !== 'Detached' && watch._tag !== 'Released') {
				watch.detach();
			}
		}

		function transition(
			event:
				| { readonly _tag: 'Slot' | 'Left' | 'Expired' | 'Aborted' | 'Release' }
				| { readonly _tag: 'Phase'; readonly phase: NavigationPhase }
		): void {
			const before = state;
			if (before._tag === 'Released') {
				return;
			}
			switch (event._tag) {
				case 'Slot': {
					const current = slot.current();
					if (current.isOk() && before._tag !== 'Detached' && before.driver === current.value.lease.driver) {
						return;
					}
					leave(before);
					state = { _tag: 'Detached' };
					if (current.isOk() && current.value.lease.driver.navigationStop._tag === 'Available') {
						const { driver } = current.value.lease;
						const { stop } = current.value.lease.driver.navigationStop.operations;
						createSubscriptionOwner(function install(detach) {
							state = { _tag: 'Idle', driver, stop, detach };
							return driver.subscribeActivity((activity) =>
								transition({ _tag: 'Phase', phase: activity.navigation })
							);
						});
					}
					return;
				}
				case 'Phase':
					if (event.phase === 'Provisional') {
						if (before._tag === 'Idle') {
							const timer = expireAfter(NAVIGATION_RESPONSE_TIMEOUT_MS);
							state = { ...before, _tag: 'Armed', since: performance.now(), timer };
						}
					} else if (before._tag === 'Armed' || before._tag === 'Left') {
						clearTimeout(before.timer);
						state = { _tag: 'Idle', driver: before.driver, stop: before.stop, detach: before.detach };
					}
					return;
				case 'Left':
					if (before._tag === 'Armed') {
						clearTimeout(before.timer);
						const timer = expireAfter(
							before.since + 2 * NAVIGATION_RESPONSE_TIMEOUT_MS - performance.now()
						);
						state = {
							_tag: 'Left',
							driver: before.driver,
							stop: before.stop,
							detach: before.detach,
							timer
						};
					}
					return;
				case 'Expired':
					if (before._tag === 'Armed' || before._tag === 'Left') {
						state = { _tag: 'Idle', driver: before.driver, stop: before.stop, detach: before.detach };
						stoppedLoads += 1;
						void before.stop();
					}
					return;
				case 'Aborted':
				case 'Release':
					state = { _tag: 'Released' };
					operation.removeEventListener('abort', aborted);
					unsubscribe();
					unfollow();
					leave(before);
					if (event._tag === 'Aborted' && before._tag !== 'Detached') {
						void before.stop();
					}
			}
		}
		function aborted() {
			transition({ _tag: 'Aborted' });
		}

		const unsubscribe = slot.subscribeSlot(() => transition({ _tag: 'Slot' }));
		const unfollow = travelLeft.subscribe(() => transition({ _tag: 'Left' }));
		operation.addEventListener('abort', aborted, { once: true });
		return () => transition({ _tag: 'Release' });
	}

	function settleSlot(): SettleSlot {
		const current = slot.current();
		if (current.isErr()) {
			return { _tag: 'NotReady' };
		}
		const target = current.value;
		const driver = target.lease.driver;
		return {
			_tag: 'Ready',
			activeId: target.activeId,
			document: target.document,
			activityNow: () => driver.activityNow(),
			subscribeActivity: (listener) => driver.subscribeActivity(listener),
			publish: () => slot.publish(target).map(noop),
			startQuiet: (call, cancel) => ({
				...driver.startQuiet(call, cancel),
				retireLease: () => slot.retireLease(target)
			})
		};
	}

	async function actionPolicy(cancel: WaitCancel): Promise<Result<SettlePolicy, MoveError>> {
		const checked = checkCancel(cancel, 'Settle');
		if (checked.isErr()) {
			return checked;
		}
		const current = slot.current().andThen(slot.publish);
		if (current.isErr()) {
			return Result.ok(NAVIGATION_SETTLE_POLICY);
		}
		const { document, lease } = current.value;
		return Result.ok({
			_tag: 'Action',
			generation: document.generation,
			framePublication: document.framePublication,
			baseline: lease.driver.activityNow()
		});
	}

	async function settleFor(
		mode: SettleMode,
		limitMs: number,
		policy: SettlePolicy,
		quietProfile: QuietProfile,
		cancel: WaitCancel,
		attribution: AccountingAttribution
	): Promise<Result<void, MoveError>> {
		const { owner, steering } = deps.getControl();
		const outcome = await runSettle({
			limitMs,
			mode,
			policy,
			quietProfile,
			cancelSignal: cancel,
			getSlot: settleSlot,
			subscribeSlot: (listener) => slot.subscribeSlot(() => listener(settleSlot())),
			subscribeEnded(onEnded) {
				return deps.subscribeControl(function changed(state) {
					if (
						state.phase._tag !== 'Active' ||
						state.owner.claim !== owner.claim ||
						state.steering !== steering
					) {
						onEnded();
					}
				});
			},
			nextToken: () => ++token,
			onJournal: (record) => deps.journal.append('settle', { ...record }, attribution)
		});
		return outcome._tag === 'Aborted' ? Result.err(outcome.error) : Result.ok();
	}

	function settle(
		limitMs: number,
		policy: SettlePolicy,
		profile: QuietProfile,
		cancel: WaitCancel,
		attribution: AccountingAttribution = SHARED
	) {
		return settleFor({ _tag: 'Quiet' }, limitMs, policy, profile, cancel, attribution);
	}

	async function waitForChange(
		limitMs: number,
		cancel: WaitCancel,
		attribution: AccountingAttribution = SHARED
	): Promise<Result<void, MoveError>> {
		const policy = await actionPolicy(cancel);
		return policy.isErr()
			? policy
			: settleFor({ _tag: 'Change' }, limitMs, policy.value, 'Action', cancel, attribution);
	}

	async function waitForText(
		until: Extract<WaitUntil, { readonly _tag: 'Shown' | 'Gone' }>,
		cancel: WaitCancel
	): Promise<Result<TextWait, MoveError>> {
		const started = performance.now();
		const end = started + MAX_WAIT_MS;
		const args: EvaluatorArgs<'findInPage'> = [{ query: until.text, scroll: false, measure: false }];
		const dialog = new AbortController();
		const woken = signalOf(cancel, dialog.signal);
		function pause(ms: number): Promise<void> {
			if (woken.aborted) {
				return Promise.resolve();
			}
			const paused = Promise.withResolvers<void>();
			const timer = setTimeout(wake, ms);
			function wake() {
				clearTimeout(timer);
				woken.removeEventListener('abort', wake);
				paused.resolve();
			}
			woken.addEventListener('abort', wake, { once: true });
			return paused.promise;
		}
		async function readText(): Promise<Result<'Present' | 'Absent' | 'Incomplete', MoveError>> {
			let current = slot.current();
			if (current.isErr()) {
				const remaining = end - performance.now();
				if (remaining <= 0) {
					return Result.ok('Incomplete');
				}
				const deadline = new AbortController();
				const timer = setTimeout(() => deadline.abort(), remaining);
				const ready = await slot.readDocument(asSignal(AbortSignal.any([woken, deadline.signal])));
				clearTimeout(timer);
				const live = checkCancel(cancel, 'Settle');
				if (live.isErr()) {
					return live;
				}
				if (ready.isErr()) {
					return woken.aborted || deadline.signal.aborted ? Result.ok('Incomplete') : ready;
				}
				current = slot.current();
				if (current.isErr()) {
					return current;
				}
			}
			// EDGE_CASE: Chromium holds the replies of a document whose navigation is pending, and aborting a held read stops the load.
			if (current.value.lease.driver.activityNow().navigation === 'Provisional') {
				return Result.ok('Incomplete');
			}
			return (
				await slot
					.publish(current.value)
					.andThenAsync((target) => refs.evaluateRead(target, 'findInPage', args, cancel))
			).map(({ count, truncated }) => (count > 0 ? 'Present' : truncated ? 'Incomplete' : 'Absent'));
		}
		const unsubscribe = deps.subscribeControl(({ prompt }) => {
			if (prompt._tag !== 'None') {
				dialog.abort();
			}
		});
		let met: 'Already' | 'Met' = slot.current().isOk() ? 'Already' : 'Met';
		try {
			for (;;) {
				const live = checkCancel(cancel, 'Settle');
				if (live.isErr()) {
					return live;
				}
				if (dialog.signal.aborted) {
					return Result.ok({ _tag: 'Dialog' });
				}
				const found = await readText();
				if (found.isErr() && !isDocumentReplaced(found.error)) {
					return found;
				}
				// EDGE_CASE: A read held by a dialog answers after it closes.
				if (dialog.signal.aborted) {
					continue;
				}
				const probe = found.isOk() ? found.value : 'Incomplete';
				if (probe === (until._tag === 'Shown' ? 'Present' : 'Absent')) {
					return Result.ok({ _tag: met, waitedMs: performance.now() - started });
				}
				const remaining = end - performance.now();
				if (remaining <= 0) {
					const message =
						probe === 'Incomplete'
							? `Waited ${MAX_WAIT_MS / 1_000} s: ${until._tag === 'Shown' ? 'the text did not show' : 'could not confirm the text is gone'} (partial scan: page still loading or over the element limit).`
							: WAIT_TIMEOUT_MESSAGES[until._tag];
					return Result.err(refusedError(message));
				}
				await pause(Math.min(WAIT_POLL_MS, remaining));
				met = 'Met';
			}
		} finally {
			unsubscribe();
		}
	}

	async function evaluate<K extends EvaluatorOp>(
		document: DocumentIdentity,
		op: K,
		args: EvaluatorArgs<K>,
		ctx: EvaluationContext
	): Promise<Result<PageFunctionResult<K>, MoveError>> {
		const mutates = changesDocument(op, args);
		const target = slot.resolveWriteTarget(document);
		if (target.isErr()) {
			return target;
		}
		if (ctx._tag === 'Read') {
			return mutates
				? Result.err(refusedError('This read cannot modify the document.'))
				: refs.evaluateRead(target.value, op, args, ctx.cancel);
		}
		const result = await target.value.lease.driver.evaluate(op, args, { ...ctx, target: target.value });
		if (
			result.isOk() &&
			mutates &&
			(op === 'findInPage'
				? // SAFETY: evaluate returns the result of the operation it was asked for.
					(result.value as PageFunctionResult<'findInPage'>).scrolled
				: op !== 'revealRef' ||
					// SAFETY: evaluate returns the result of the operation it was asked for.
					(result.value as PageFunctionResult<'revealRef'>)._tag === 'Revealed')
		) {
			refs.clearScreen(document.generation);
		}
		return result;
	}

	async function onDocument<A, E extends BrowserError>(
		generation: DocumentId,
		work: () => Promise<Result<A, E>>
	): Promise<Result<A, E | MoveError>> {
		const current = slot.currentTarget(generation);
		if (current.isErr()) {
			return current;
		}
		const result = await work();
		return result.isErr() ? result : verifyGeneration(current.value.document).map(() => result.value);
	}

	function verifyGeneration(expected: DocumentIdentity): Result<WriteTarget, PageChangedError> {
		return slot
			.currentTarget(expected.generation)
			.andThen((target) =>
				sameDocumentGrant(target.document.grant, expected.grant)
					? Result.ok(target)
					: Result.err(pageChangedError())
			);
	}

	async function prepare<A>(
		target: WriteTarget,
		check: WriteAuthorizationCheck,
		work: () => Promise<Result<A, MoveError>>,
		dispose: (value: A) => Promise<Result<void, MoveError>>
	): Promise<Result<A, MoveError>> {
		const admission = verifyWriteTarget(target, check);
		if (admission.isErr()) {
			return admission;
		}
		const prepared = await work();
		if (prepared.isErr()) {
			return prepared;
		}
		const live = slot.verifyCurrent(target);
		return live.isErr()
			? withCleanup(Result.err(live.error), await dispose(prepared.value), 'dispose superseded preparation')
			: prepared;
	}

	async function prepareMutation<R extends PhysicalRequest>(
		target: WriteTarget,
		request: R,
		signal: AbortSignal
	): Promise<Result<PreparedWrite<PhysicalReply<R>>, MoveError>> {
		const restoration =
			request._tag === 'RestoreSite' ? ({ _tag: 'SiteState' } as const) : ({ _tag: 'Standard' } as const);
		const { driver } = target.lease;
		const prepared = await prepare(target, restoration, prepareRequest, (write) => releaseInput(write.cleanup));
		if (prepared.isErr()) {
			return prepared;
		}
		const write = prepared.value;
		return Result.ok({
			...write,
			check:
				restoration._tag === 'SiteState'
					? restoration
					: request._tag === 'Field'
						? request.field.check
						: write.check,
			// EDGE_CASE: A load is the one interruptible write, so a scoped cancel stops it through its permit.
			submit:
				request._tag === 'Travel'
					? (permit) => write.submit({ ...permit, signal: AbortSignal.any([signal, permit.signal]) })
					: clearingScreen(target, write)
		});

		async function prepareRequest() {
			if (
				(request._tag === 'ClipboardAccess' || request._tag === 'TemporaryClipboard') &&
				driver.capabilities.permissionWrites !== 'Owned'
			) {
				return Result.err(
					request._tag === 'TemporaryClipboard'
						? new UnsupportedCapabilityError({
								capability: 'permissionWrites',
								message: 'Temporary clipboard access is not supported by this browser.'
							})
						: refusedError('Clipboard permissions are not owned by this browser.')
				);
			}
			if (request._tag === 'RestoreSite') {
				registerSiteSecrets(deps.privacy, request.state);
			}
			return driver.prepareMutation(target, request, signal);
		}
	}

	function clearingScreen<A>(target: WriteTarget, write: PreparedWrite<A>): PreparedWrite<A>['submit'] {
		return async function submit(permit) {
			const result = await write.submit(permit);
			if (result.isOk() || result.error.disposition._tag !== 'NotApplied') {
				refs.clearScreen(target.document.generation);
			}
			return result;
		};
	}

	function restoreSite(
		state: Extract<PhysicalRequest, { readonly _tag: 'RestoreSite' }>['state'],
		gate: WriteGate,
		unit: WriteUnitMetadata
	): Promise<Result<void, MoveError>> {
		return Result.gen(async function* () {
			const { origin, localStorage } = state;
			const address = origin._tag === 'Origin' ? classifyUrl(origin.url) : ({ _tag: 'Invalid' } as const);
			if (address._tag !== 'HttpOrigin' && localStorage.length > 0) {
				return Result.err(refusedError('Site sign-in origin is invalid.'));
			}
			const site = {
				...state,
				origin:
					address._tag === 'HttpOrigin'
						? ({ _tag: 'Origin', url: address.origin } as const)
						: ({ _tag: 'None' } as const)
			};
			const document = yield* Result.await(slot.readDocument(asSignal(gate.signal)));
			const target = yield* slot.resolveWriteTarget(document);
			return submitMutation(target, { _tag: 'RestoreSite', state: site }, gate, unit);
		});
	}

	function submitMutation<R extends PhysicalRequest>(
		target: WriteTarget,
		request: R,
		gate: WriteGate,
		unit: WriteUnitMetadata,
		authorization:
			| { readonly _tag: 'Prepared' }
			| { readonly _tag: 'Override'; readonly check: WriteAuthorizationCheck } = { _tag: 'Prepared' }
	): Promise<Result<PhysicalReply<R>, MoveError>> {
		return Result.gen(async function* () {
			const cancel = asSignal(gate.signal);
			yield* checkCancel(cancel, 'Write');
			const prepared = yield* Result.await(prepareMutation<R>(target, request, gate.signal));
			const active = checkCancel(cancel, 'Write');
			if (active.isErr()) {
				return withCleanup(
					Result.err(active.error),
					await releaseInput(prepared.cleanup),
					'release prepared input'
				);
			}
			return submitPrepared(
				{
					...prepared,
					...unit,
					check: authorization._tag === 'Override' ? authorization.check : prepared.check
				},
				gate
			);
		});
	}

	function submitPrepared<A>(spec: WriteUnitSpec<A>, gate: WriteGate) {
		if (spec.cleanup._tag === 'NotRequired') {
			return gate.runUnit<A>(spec);
		}
		const release = onceRelease(spec.cleanup);
		return releaseAfter(
			() => gate.runUnit<A>({ ...spec, cleanup: { _tag: 'Required', release } }),
			release,
			'release prepared input'
		);
	}

	async function submitForm(
		write: PreparedWrite<void>,
		gate: WriteGate,
		unit: WriteUnitMetadata
	): Promise<Result<void, MoveError>> {
		const active = checkCancel(asSignal(gate.signal), 'Write');
		if (active.isErr()) {
			return withCleanup(Result.err(active.error), await releaseInput(write.cleanup), 'release prepared input');
		}
		return submitPrepared({ ...write, ...unit, submit: clearingScreen(write.target, write) }, gate);
	}

	async function prepareForm(
		target: WriteTarget,
		mode: 'Strict' | 'Fallback',
		fields: readonly PreparedFormField[],
		signal: AbortSignal
	): Promise<Result<PreparedForm, MoveError>> {
		return prepare(
			target,
			{ _tag: 'Standard' },
			() => target.lease.driver.prepareForm(target, mode, fields, signal),
			(form) => form.dispose()
		);
	}

	async function checkedClickRef(
		target: WriteTarget,
		request: CheckedClickRequest,
		gate: WriteGate
	): Promise<Result<PointerOutcome, MoveError>> {
		const verified = verifyWriteTarget(target, {
			_tag: 'CheckedPublication',
			expected: request.expectedPublication
		});
		const published = refs.publishedRefEpoch(target.document, request.ref);
		const clicked: Result<PointerOutcome, MoveError> = verified.isErr()
			? Result.err(verified.error)
			: published._tag !== 'Found' || published.epoch !== request.epoch
				? Result.ok(STALE_REF_CLICK)
				: await target.lease.driver.checkedClickRef(target, request, gate);
		if (clicked.isErr()) {
			return clicked.error._tag === 'PageChanged' ? Result.ok(STALE_REF_CLICK) : clicked;
		}
		if (clicked.value._tag !== 'BlockedBeforeInput') {
			refs.clearScreen(target.document.generation);
		}
		return clicked;
	}

	async function tabs(cancel: WaitCancel): Promise<Result<readonly TabView[], MoveError>> {
		const binding = deps.binding.current();
		if (binding._tag !== 'Live') {
			return Result.err(pageChangedError());
		}
		const tabs = binding.driver.tabs;
		if (tabs._tag === 'Unsupported') {
			return Result.err(refusedError('Tabs are not available for this page.'));
		}
		const replaced = new AbortController();
		const signal = signalOf(cancel, replaced.signal);
		const unsubscribe = deps.binding.subscribe(function changed(next) {
			if (!matchesBinding(next, binding.childId, binding.driver)) {
				replaced.abort(pageChangedError());
			}
		});
		try {
			const listed = await tabs.operations.list(asSignal(signal));
			const caller = checkCancel(cancel, 'Read');
			if (caller.isErr()) {
				return settleSupersededRead(listed, caller.error);
			}
			return matchesBinding(deps.binding.current(), binding.childId, binding.driver)
				? listed
				: settleSupersededRead(listed, pageChangedError());
		} finally {
			unsubscribe();
		}
	}

	function readGeneration<A>(
		generation: DocumentId,
		cancel: WaitCancel,
		read: (driver: DocumentLease['driver'], scoped: WaitCancel) => Promise<Result<A, MoveError>>
	) {
		const current = slot.currentTarget(generation);
		return current.isErr() ? Promise.resolve(current) : refs.read(current.value, cancel, read);
	}

	async function readSiteState(cancel: WaitCancel): Promise<Result<SavedSiteState, MoveError>> {
		const selected = slot.current();
		const notSaved = Result.ok({ _tag: 'NotSaved' } as const);
		if (selected.isErr() || selected.value.document.grant._tag !== 'Native') {
			return notSaved;
		}
		const target = selected.value;
		const read = await refs.read(target, cancel, (driver, scoped) => driver.readSiteState(scoped));
		if (read.isErr()) {
			return read.error._tag === 'PageChanged' ? notSaved : read;
		}
		const state = read.value;
		if (state.origin._tag === 'None') {
			return notSaved;
		}
		for (const localStorage of [state.localStorage, []]) {
			if (state.cookies.length === 0 && localStorage.length === 0) {
				break;
			}
			const payload = { ...state, localStorage };
			if (Buffer.byteLength(JSON.stringify(JSON.stringify(payload))) > PILOT_SITE_STATE_MAX) {
				continue;
			}
			registerSiteSecrets(deps.privacy, payload);
			return slot.verifyCurrent(target).isOk() ? Result.ok({ _tag: 'Saved', state: payload }) : notSaved;
		}
		return notSaved;
	}

	async function problem(cancel: WaitCancel): Promise<Result<string, MoveError>> {
		const checked = checkCancel(cancel, 'Read');
		if (checked.isErr()) {
			return checked;
		}
		const current = slot.current();
		return current.isErr()
			? Result.ok(deps.textProjector.projectError(current.error).message)
			: refs.read(current.value, cancel, (_driver, scoped) =>
					diagnose(current.value, deps.textProjector, scoped)
				);
	}

	function clearDiagnostics(): void {
		refs.skipDiagnostics(diagnostics.clear());
	}

	function watched(target: WriteTarget, load: DocumentLoad): PhysicalTravelIntent {
		if (deps.view._tag !== 'Streamed' || deps.getControl().steering === 'handoff') {
			return load;
		}
		const url = load._tag === 'Address' ? load.url : target.document.url;
		const site = navigationAuthority(deps.navigation, deps.getAppTarget(), deps.routes.current());
		if (site._tag !== 'App') {
			return load;
		}
		const address = classifyUrl(url);
		const upstream = classifyUrl(site.upstream);
		return address._tag === 'HttpOrigin' && upstream._tag === 'HttpOrigin' && address.origin === upstream.origin
			? { _tag: 'Watched', load, url }
			: load;
	}

	function travel(
		target: WriteTarget,
		load: Exclude<PhysicalTravelIntent, { _tag: 'Watched' }>,
		gate: WriteGate,
		unit: WriteUnitMetadata
	) {
		return Result.gen(async function* () {
			const intent = load._tag === 'History' ? load : watched(target, load);
			// EDGE_CASE: A watched load, or a Page view's travel, waits for the app up to APP_LOAD_TIMEOUT_MS.
			const waitsForApp = intent._tag === 'Watched' || target.document.grant._tag === 'Remote';
			const submitted = await submitMutation(
				target,
				{ _tag: 'Travel', intent },
				gate,
				waitsForApp ? { ...unit, deadlineMs: unit.deadlineMs + APP_LOAD_TIMEOUT_MS } : unit
			);
			if (submitted.isErr() && target.lease.driver.activityNow().navigation === 'Provisional') {
				travelLeft.publish();
			}
			const { arrival, movement } = yield* submitted;
			const document = yield* Result.await(slot.arrival(arrival, target, asSignal(gate.signal)));
			return Result.ok({ movement, document });
		});
	}

	function replaceTab(
		address: string,
		gate: WriteGate,
		unit: WriteUnitMetadata,
		stage: (tab: ReplacedTab) => void
	): Promise<Result<void, MoveError>> {
		return Result.gen(async function* () {
			const current = yield* Result.await(slot.readDocument(asSignal(gate.signal)));
			const target = yield* slot.resolveWriteTarget(current);
			const binding = deps.binding.current();
			if (binding._tag !== 'Live') {
				return Result.err(pageChangedError());
			}
			const replacement = binding.driver.tabReplacement;
			if (replacement._tag === 'Unsupported') {
				return Result.err(refusedError('This page cannot switch to another app.'));
			}
			return gate.runUnit({
				...prepared(
					target,
					() => Result.ok(),
					async function replace(permit) {
						// EDGE_CASE: The new tab is not the watched one, so the caller's cancel stops its load here.
						const signal = AbortSignal.any([gate.signal, permit.signal]);
						const replaced = await replacement.operations.replaceTab(address, signal);
						// EDGE_CASE: A cancel after the switch fails the unit, so the tab is handed over before the unit ends.
						return replaced.map(stage).mapError(notApplied);
					}
				),
				...unit
			});
		});
	}

	function refreshNavigationTarget(expected: DocumentIdentity, original: string, destination: string) {
		return verifyGeneration(expected).andThen(function authorize(target) {
			const { url } = target.document;
			return url === original || url === destination ? Result.ok(target) : Result.err(pageChangedError());
		});
	}

	function navigate(
		intent: NavigationIntent,
		gate: WriteGate,
		unit: WriteUnitMetadata,
		attribution: AccountingAttribution = SHARED
	): Promise<Result<NavigationResult, MoveError>> {
		const cancel = asSignal(gate.signal);
		return Result.gen(async function* () {
			const current = yield* Result.await(slot.readDocument(cancel));
			let target = yield* slot.resolveWriteTarget(current);
			const plan: NavigationPlan =
				intent._tag === 'History'
					? { _tag: 'Travel', intent }
					: yield* navigationDestination(
							intent,
							current.url,
							deps.navigation,
							deps.getAppTarget(),
							deps.routes.current(),
							deps.view
						);
			if (plan._tag === 'Current') {
				return Result.ok({ movement: 'none' as const, document: current });
			}
			if (plan._tag === 'Travel') {
				return travel(target, plan.intent, gate, unit);
			}
			const { url } = plan;

			if (deps.devRoutes === 'Enabled') {
				const check = await evaluate(current, 'staleRoutes', [], { _tag: 'Read', cancel });
				const stale = yield* (
					check.isErr() && check.error._tag === 'Refused' ? Result.ok<boolean, MoveError>(false) : check
				).map(rendererRoute);
				if (stale._tag === 'RouteSucceeded') {
					const reload = yield* Result.await(travel(target, { _tag: 'Reload' }, gate, unit));
					yield* Result.await(
						settle(SETTLE_NAVIGATION_BUDGET_MS, NAVIGATION_SETTLE_POLICY, 'Action', cancel, attribution)
					);
					target = yield* refreshNavigationTarget(reload.document, current.url, url.href);
					if (target.document.url === url.href) {
						return Result.ok({ movement: 'moved' as const, document: target.document });
					}
				}
			}
			const routed = yield* Result.await(routeTo(target.document, url, gate, unit));
			if (routed._tag === 'RouteSucceeded') {
				return slot.publish(target).map(({ document }) => ({ movement: 'moved' as const, document }));
			}
			target = yield* refreshNavigationTarget(target.document, current.url, url.href);
			return travel(target, { _tag: 'Address', url: url.href, document: 'MayReuse' }, gate, unit);
		});
	}

	async function routeTo(
		document: DocumentIdentity,
		url: URL,
		gate: WriteGate,
		unit: WriteUnitMetadata
	): Promise<Result<ReturnType<typeof rendererRoute>, MoveError>> {
		type Proof =
			| { readonly _tag: 'Unconfirmed' }
			| { readonly _tag: 'NotApplied'; readonly cause: RefusedError }
			| Extract<CleanupAttachment, { _tag: 'Failed' }>;
		const proof = createStateCell<Proof>({ _tag: 'Unconfirmed' });
		const result = await evaluate(document, 'routeTo', [url.pathname + url.search + url.hash], {
			_tag: 'Write',
			unit,
			gate: { ...gate, runUnit }
		});
		const receipt = proof.get();
		if (receipt._tag === 'Failed') {
			return Result.err(
				result.isErr() ? attachAcquisitionCleanup(result.error, Result.err(receipt.error)) : receipt.error
			);
		}
		if (result.isOk()) {
			return Result.ok(rendererRoute(result.value));
		}
		return receipt._tag === 'NotApplied' && receipt.cause === result.error
			? checkCancel(asSignal(gate.signal), 'Write').map(() => rendererRoute(false))
			: Result.err(result.error);

		async function runUnit<A>(spec: WriteUnitSpec<A>) {
			const { cleanup } = spec;
			const physical = createStateCell<{ _tag: 'Pending' } | { _tag: 'Failed'; error: PhysicalWriteFailure }>({
				_tag: 'Pending'
			});
			const input = createStateCell<
				{ _tag: 'Pending' | 'Released' } | Extract<CleanupAttachment, { _tag: 'Failed' }>
			>({ _tag: cleanup._tag === 'Required' ? 'Pending' : 'Released' });
			const prepared = { ...spec, submit };
			const outcome = await gate.runUnit<A>(
				cleanup._tag === 'Required' ? { ...prepared, cleanup: { _tag: 'Required', release } } : prepared
			);
			const sent = physical.get();
			const joined = input.get();
			const attached = mergeCleanupErrors(
				sent._tag === 'Failed' ? sent.error.cleanup : NONE_CLEANUP,
				joined._tag === 'Failed' ? joined : NONE_CLEANUP
			);
			if (attached._tag === 'Failed') {
				proof.set(attached);
			} else if (
				sent._tag === 'Failed' &&
				joined._tag === 'Released' &&
				sent.error.disposition._tag === 'NotApplied' &&
				sent.error.cause._tag === 'Refused'
			) {
				proof.set({ _tag: 'NotApplied', cause: sent.error.cause });
			}
			return outcome;

			async function submit(permit: DispatchPermit) {
				const sent = await spec.submit(permit);
				if (sent.isErr()) {
					physical.set({ _tag: 'Failed', error: sent.error });
				}
				return sent;
			}

			async function release() {
				const released = await releaseInput(cleanup);
				input.set(released.isErr() ? cleanupAttachment('release input', released.error) : { _tag: 'Released' });
				return released;
			}
		}
	}

	function applyUpload(
		target: WriteTarget,
		point: Point,
		files: AuthorizedUploadFiles,
		gate: WriteGate,
		unit: WriteUnitMetadata
	): Promise<Result<void, MoveError>> {
		const cancel = asSignal(gate.signal);
		const fileUnit = { ...unit, deadlineMs: WRITE_LONG_DEADLINE_MS, units: { _tag: 'Single' } as const };
		return Result.gen(async function* () {
			const upload = yield* Result.await(
				refs.read(
					target,
					cancel,
					(driver, scoped) => driver.prepareUploadTarget(target, point, scoped),
					releaseUpload
				)
			);
			return upload._tag === 'Direct'
				? releaseAfter(
						() => direct(upload),
						() => releaseUpload(upload)
					)
				: applyChooser(upload.click);
		});

		function direct(upload: Extract<PreparedUploadTarget, { readonly _tag: 'Direct' }>) {
			return Result.gen(async function* () {
				yield* verifyFileCount(upload.multiplicity, files);
				return submitMutation(target, { _tag: 'Files', target: upload.element, files }, gate, fileUnit);
			});
		}
		function applyChooser(click: PreparedWrite<PointerOutcome>) {
			const releaseClick = onceRelease(click.cleanup);
			const spec: WriteUnitSpec<PointerOutcome> = {
				...click,
				...unit,
				units: { _tag: 'Multi', applied: 0, total: 2 }
			};
			const owned =
				click.cleanup._tag === 'Required'
					? { ...spec, cleanup: { _tag: 'Required' as const, release: releaseClick } }
					: spec;
			return releaseAfter(async function run() {
				const agent = await router.beginAgentUpload(target, cancel);
				return agent.isErr()
					? Result.err<void, DriverError>(agent.error)
					: releaseAfter(
							() => indirect(owned, agent.value),
							() => agent.value.release()
						);
			}, releaseClick);
		}

		function indirect(click: WriteUnitSpec<PointerOutcome>, agent: AgentChooserLease) {
			return Result.gen(async function* () {
				const clicked = yield* Result.await(gate.runUnit(click));
				if (clicked._tag !== 'Activated') {
					return Result.err(refusedError('The file box did not open.'));
				}
				refs.clearScreen(target.document.generation);
				const chooser = yield* Result.await(agent.next);
				yield* verifyFileCount(chooser.multiplicity, files);
				return submitPrepared(
					{
						...fileUnit,
						units: { _tag: 'Multi', applied: 1, total: 2 },
						target,
						_tag: 'NonInput',
						cleanup: { _tag: 'NotRequired' },
						check: { _tag: 'Standard' },
						async submit(permit) {
							if (!router.owns(agent.claimId)) {
								return Result.err({
									cause: pageChangedError(),
									disposition: NOT_APPLIED,
									cleanup: { _tag: 'None' }
								});
							}
							const applied = await chooser.apply(files, permit);
							if (applied.isOk() || applied.error.disposition._tag !== 'NotApplied') {
								refs.clearScreen(target.document.generation);
							}
							return applied;
						}
					},
					gate
				);
			});
		}
	}

	async function releaseAfter<A, E extends BrowserError>(
		work: () => Promise<Result<A, E>>,
		release: () => Promise<Result<void, DriverError>>,
		step = 'release upload resources'
	) {
		let cleanup: Result<void, DriverError>;
		let result: Result<A, E>;
		try {
			result = await work();
		} finally {
			cleanup = await release();
		}
		return withCleanup(result, cleanup, step);
	}

	slot.start();
	deferUnsubscribe(
		deps.cleanupStack,
		'unsubscribe page authority',
		deps.subscribeControl(function changed() {
			refs.refreshSurface();
			viewer.transition({ _tag: 'Refresh', eligible: chooserEligibility });
			router.refresh();
			overlay.refresh();
		})
	);

	const submitNonRestore: <R extends Exclude<PhysicalRequest, { readonly _tag: 'RestoreSite' }>>(
		target: WriteTarget,
		request: R,
		gate: WriteGate,
		unit: WriteUnitMetadata,
		authorization?:
			| { readonly _tag: 'Prepared' }
			| { readonly _tag: 'Override'; readonly check: WriteAuthorizationCheck }
	) => Promise<Result<PhysicalReply<R>, MoveError>> = submitMutation;

	return {
		witness: slot.witness,
		document: slot.readDocument,
		subscribeSlot: slot.subscribeSlot,
		subscribePrompts: slot.subscribePrompts,
		subscribeCursor: slot.subscribeCursor,
		currentOperationAllowance: slot.currentOperationAllowance,
		currentDriverPublication: () => slot.current().map(({ lease }) => lease.driver.publication()),
		resolveWriteTarget: slot.resolveWriteTarget,
		verifyWriteTarget,
		retireLease: slot.retireLease,
		settle,
		waitForChange,
		waitForText,
		actionPolicy,
		settleSlot,
		watchNavigation,
		stoppedLoads: () => stoppedLoads,
		evaluate,
		navigate,
		replaceTab,
		onDocument,
		capture: refs.capture,
		stageHistory: refs.stageHistory,
		stageUploads,
		discardUploads,
		beginAgentUpload: router.beginAgentUpload,
		applyUpload,
		choose: viewer.applyOffer,
		subscribeChooser: viewer.subscribe,
		downloads: downloadStore.downloads,
		sampleDiagnostics: diagnostics.sampleDiagnostics,
		stageDiagnostics: diagnostics.stageDiagnostics,
		readRegion: refs.readRegion,
		resolveRef: refs.resolveRef,
		findRef: refs.findRef,
		publishedRefEpoch: refs.publishedRefEpoch,
		checkedClickRef,
		prepareMutation,
		submitMutation: submitNonRestore,
		restoreSite,
		prepareForm,
		submitForm,
		tabs,
		hoverIcon: (generation: DocumentId, x: number, y: number, cancel: WaitCancel) =>
			readGeneration(generation, cancel, (driver, scoped) => driver.hoverIcon({ x, y }, scoped)),
		readClipboard: (generation: DocumentId, cancel: WaitCancel) =>
			readGeneration(generation, cancel, (driver, scoped) => driver.readClipboard(scoped)),
		readSiteState,
		rememberedRoute: deps.routes.rememberedRoute,
		clearDiagnostics,
		problem,
		adoptRemoteDocument: slot.installRemote,
		revokeRemoteGrant: slot.revokeRemoteGrant
	};
}

function onceRelease(cleanup: PreparedWrite<never>['cleanup']) {
	const redeem = oneUseReceipt();
	return release;
	async function release(): Promise<Result<void, DriverError>> {
		return redeem()._tag === 'Changed' ? releaseInput(cleanup) : Result.ok();
	}
}

function oneUseReceipt(): StateCommit {
	return createStateCell<'Owned' | 'Redeemed'>('Owned').stageSet('Redeemed');
}

async function releaseUpload(upload: PreparedUploadTarget): Promise<Result<void, DriverError>> {
	return upload._tag === 'Direct' ? upload.element.release() : releaseInput(upload.click.cleanup);
}

async function releaseInput(cleanup: PreparedWrite<never>['cleanup']): Promise<Result<void, DriverError>> {
	return cleanup._tag === 'Required' ? cleanup.release() : Result.ok();
}

export function createRouteMemory(getAppTarget: () => AppTargetState) {
	let route: RememberedRoute = { _tag: 'Home' };

	function current(): RememberedRoute {
		return route;
	}

	function stage(slot: PageSlotView, address: ReturnType<typeof installedAvailability>): () => void {
		const next = routeFor(route, slot, getAppTarget(), address);
		return function commit() {
			route = next;
		};
	}

	function rememberedRoute(): RememberedRoute {
		const app = getAppTarget();
		return route._tag === 'Remembered' && app._tag === 'AppTarget' && route.app === shownSpec(app).app
			? route
			: { _tag: 'Home' };
	}

	function recoveryAddress(url: string): string {
		const app = getAppTarget();
		return app._tag === 'AppTarget' ? preferred(url, routeUrl(route, shownSpec(app))) : url;
	}

	return { current, stage, rememberedRoute, recoveryAddress };
}

function preferred(here: string, remembered: string): string {
	return here === 'about:blank' || here.startsWith('chrome-error:') ? remembered : here;
}

function shownSpec({ target }: Extract<AppTargetState, { readonly _tag: 'AppTarget' }>) {
	return target._tag === 'Stable' ? target.spec : target.previous;
}

function routeUrl(route: RememberedRoute, spec: { readonly app: number; readonly address: string }): string {
	return route._tag === 'Remembered' && route.app === spec.app ? route.url : spec.address;
}

function routeFor(
	previous: RememberedRoute,
	slot: PageSlotView,
	app: AppTargetState,
	address: ReturnType<typeof installedAvailability>
): RememberedRoute {
	if (slot._tag !== 'Ready' || app._tag !== 'AppTarget' || app.target._tag !== 'Stable') {
		return previous;
	}
	const { spec } = app.target;
	const { grant, url } = slot.document;
	if (
		address._tag !== 'HttpOrigin' ||
		address.origin !== spec.upstream ||
		(grant._tag === 'Remote' && grant.drive.peer.targetEpoch !== spec.epoch)
	) {
		return previous;
	}
	return { _tag: 'Remembered', app: spec.app, url };
}

function rendererRoute(value: boolean) {
	return value ? ({ _tag: 'RouteSucceeded' } as const) : ({ _tag: 'RouteDidNotApply' } as const);
}

type NavigationPlan =
	| { readonly _tag: 'Current' }
	| { readonly _tag: 'Travel'; readonly intent: Exclude<PhysicalTravelIntent, { _tag: 'Watched' }> }
	| { readonly _tag: 'Route'; readonly url: URL };

function navigationDestination(
	intent: Exclude<NavigationIntent, { readonly _tag: 'History' }>,
	here: string,
	policy: NavigationPolicy,
	app: AppTargetState,
	route: RememberedRoute,
	view: ViewPolicy
): Result<NavigationPlan, MoveError> {
	if (intent._tag === 'Design' && intent.load === 'Route' && intent.path._tag === 'Current') {
		return Result.ok({ _tag: 'Current' });
	}
	const current = classifyUrl(here);
	const destination = navigationAuthority(policy, app, route);
	const remembered = destination._tag === 'App' ? destination.home : here;
	const fresh = intent._tag === 'Design' && intent.load === 'Fresh';
	// EDGE_CASE: A reload of the shown page or its remembered route passes no address check, as in the reference harness.
	if (intent._tag === 'Reload' || (intent._tag === 'Design' && intent.path._tag === 'Current')) {
		const address = preferred(here, remembered);
		return Result.ok({
			_tag: 'Travel',
			intent:
				address === here
					? { _tag: 'Reload' }
					: { _tag: 'Address', url: address, document: fresh ? 'New' : 'MayReuse' }
		});
	}
	const invalid = { _tag: 'Invalid' } as const;
	const upstream = destination._tag === 'App' ? classifyUrl(destination.upstream) : invalid;
	const onApp = upstream._tag === 'HttpOrigin' && current._tag === 'HttpOrigin' && current.origin === upstream.origin;
	const request =
		intent._tag === 'Address'
			? intent.url
			: intent._tag === 'Visit' && intent.url._tag === 'Explicit'
				? intent.url.url
				: intent._tag === 'Design' && intent.path._tag === 'Explicit'
					? intent.path.path
					: remembered;
	const base = upstream._tag !== 'Invalid' && (!onApp || intent._tag === 'Design') ? upstream : current;
	const parsed = classifyUrl(request, base._tag === 'Invalid' ? undefined : base.url.href);
	if (parsed._tag === 'Invalid') {
		return Result.err(refusedError('Invalid URL'));
	}
	const { url } = parsed;
	const publicOrigin = destination._tag === 'App' ? classifyUrl(destination.publicOrigin) : invalid;
	if (publicOrigin._tag === 'HttpOrigin' && url.origin === publicOrigin.origin && upstream._tag === 'HttpOrigin') {
		url.protocol = upstream.url.protocol;
		url.hostname = upstream.url.hostname;
		url.port = upstream.url.port;
	}
	const sameApp = upstream._tag === 'HttpOrigin' && url.origin === upstream.origin;
	if (policy._tag === 'AppOnly' && !sameApp) {
		return Result.err(
			refusedError(
				'This browser shows only the app at ' +
					policy.upstream +
					'. Open its pages by their path, such as /orders.'
			)
		);
	}
	if (parsed._tag === 'Other' && view._tag !== 'Standalone') {
		return Result.err(refusedError('This browser opens only http and https addresses.'));
	}
	if (intent._tag === 'Design' && intent.load === 'Route' && url.href === here) {
		return Result.ok({ _tag: 'Current' });
	}
	if (view._tag !== 'Standalone' && !fresh && onApp && sameApp && url.href !== here) {
		return Result.ok({ _tag: 'Route', url });
	}
	return Result.ok({
		_tag: 'Travel',
		intent:
			url.href === here && fresh
				? { _tag: 'Reload' }
				: { _tag: 'Address', url: url.href, document: fresh ? 'New' : 'MayReuse' }
	});
}

function navigationAuthority(policy: NavigationPolicy, app: AppTargetState, route: RememberedRoute) {
	if (app._tag === 'AppTarget') {
		const spec = app.target._tag === 'Stable' ? app.target.spec : app.target.candidate;
		const { upstream, publicOrigin } = spec;
		return { _tag: 'App', home: routeUrl(route, spec), upstream, publicOrigin } as const;
	}
	return policy._tag === 'WebHttpOnly'
		? ({ _tag: 'Web' } as const)
		: ({
				_tag: 'App',
				home: policy.upstream,
				upstream: policy.upstream,
				publicOrigin: policy.publicOrigin
			} as const);
}
