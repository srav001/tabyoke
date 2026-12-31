import { Buffer } from 'node:buffer';

import { Result } from 'better-result';

import type {
	AccountingAttribution,
	CallerIdentity,
	DisplayMode,
	PreparedEvidenceToken,
	ResolvedSessionPolicy,
	ViewPolicy
} from './config.ts';
import { BROWSER_PAGE_HIDDEN, REMOTE_PEER_GRACE_MS, SCRIPT_MAX_LOG_BYTES } from './constants.ts';
import type { SavedSiteStatePayload } from './control.ts';
import { pageChangedError, PageHiddenError, refusedError, stoppedError } from './errors.ts';
import type {
	CallError,
	CleanupFailedError,
	DriverError,
	PageChangedError,
	PageCrashedError,
	RefusedError,
	MoveError
} from './errors.ts';
import type { BrowserText } from './format.ts';
import { isNonEmpty, presence, validSessionId } from './guards.ts';
import type { Presence } from './guards.ts';
import { sameDocumentGrant, sameDocumentIdentity, samePeer } from './ref-machine.ts';
import { SESSION_MODE_UNAVAILABLE_ERROR } from './tool-schema.ts';

type Tag<K, F = object> = Readonly<{ _tag: K } & F>;

export type DocumentId = number & { readonly __brand: 'DocumentId' };

export type OwnerId = number & { readonly __brand: 'OwnerId' };

export type PromptId = number & { readonly __brand: 'PromptId' };

export type PeerId = number & { readonly __brand: 'PeerId' };

export type AttemptId = number & { readonly __brand: 'AttemptId' };

export type DriveId = number & { readonly __brand: 'DriveId' };

export type Steering = 'agent' | 'handoff' | 'person';

export type DevRole = 'Design' | 'Review' | 'None';

export type PromptMode = 'StopOnPrompt' | 'ExpectDialog';

export type DocumentGrantStatus = 'Installing' | 'Active' | 'Replaced' | 'Revoked';

export interface Peer {
	readonly id: PeerId;
	readonly document: number;
	readonly targetEpoch: number;
}

export interface DriveClaim {
	readonly id: DriveId;
	readonly peer: Peer;
	readonly attempt: AttemptId;
	readonly owner: OwnerId;
	readonly steering: Steering;
}

export type DocumentGrant =
	| Tag<'Native', { grantId: number; contextId: string }>
	| Tag<'Remote', { grantId: number; drive: DriveClaim }>;

export interface ViewportSize {
	readonly width: number;
	readonly height: number;
}

export interface DriverPublication {
	readonly url: string;
	readonly viewport: ViewportSize;
	readonly framePublication: number;
}

export interface DocumentIdentity extends DriverPublication {
	readonly generation: DocumentId;
	readonly publication: number;
	readonly sourceRevision: number;
	readonly grant: DocumentGrant;
}

export type PageSlotView =
	| Tag<'Starting', { version: number }>
	| Tag<'Ready', { version: number; document: DocumentIdentity }>
	| Tag<'Recovering', { version: number; generation: DocumentId; error: PageCrashedError }>
	| Tag<'Unavailable', { version: number; error: MoveError }>
	| Tag<'Failed', { version: number; error: MoveError }>
	| Tag<'Closed', { version: number }>;

export interface HostTurn {
	readonly order: number;
	readonly session: string;
}

export interface AttributedTurn extends HostTurn {
	readonly attribution: AccountingAttribution;
}

export interface HoldNotice {
	readonly id: string;
	readonly by: 'agent' | 'person';
	readonly reason: string;
}

export interface HoldRecord extends HoldNotice {
	readonly origin: OwnerId;
}

export type SavedSiteState = Tag<'NotSaved'> | Tag<'Saved', { state: SavedSiteStatePayload }>;

export type HoldAnswer = Tag<'Answer', { text: string }> | Tag<'Timeout'>;

export interface HoldReceipt {
	readonly seq: number;
	readonly id: string;
	readonly by: 'agent' | 'person';
	readonly outcome: 'returned' | 'timed_out' | 'cancelled';
	readonly note: string;
	readonly site: SavedSiteState;
}

export type HoldState =
	| Tag<'None'>
	| Tag<
			'Open' | 'Released',
			{
				turn: HostTurn;
				version: number;
				latestSeq: number;
				closures: readonly HoldReceipt[];
			}
	  >;

export interface PromptIdentity {
	readonly id: PromptId;
	readonly generation: DocumentId;
}

export interface Prompt extends PromptIdentity {
	readonly kind: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
	readonly message: string;
	readonly defaultValue: string;
	readonly address: string;
}

export type PromptDecision =
	| Tag<
			'Accept',
			{
				input: Tag<'Default'> | Tag<'Text', { text: string }>;
			}
	  >
	| Tag<'Dismiss'>;

export type PromptDispatchOutcome =
	| Tag<'Consumed'>
	| Tag<'NotDispatched', { error: DriverError }>
	| Tag<'FailedAfterDispatch', { error: DriverError }>;

export type OpeningResponse = Tag<'Open'> | PendingDispatchRecord;

export type OpeningChange = Tag<'None'> | Tag<'Opened', { openingId: number }>;

export const NONE_OPENING: OpeningChange = { _tag: 'None' };

export interface PromptOpeningRecord {
	readonly openingId: number;
	readonly prompt: Prompt;
	readonly by: 'agent' | 'person';
	readonly epoch: OwnerId;
	readonly response: OpeningResponse;
}

export type PendingDispatchRecord = Tag<'Dispatching', { resolver: JobClaim; epoch: OwnerId }>;

export type PromptSettlement = Tag<'Idle'> | Tag<'Report', { reply: BrowserText }>;

export type JobIntent =
	| { readonly access: 'Read' | 'Write' | 'Commit' }
	| { readonly access: 'Resolve'; readonly openingId: number };

export type JobClaim = JobIntent & {
	readonly jobId: number;
	readonly attribution: AccountingAttribution;
	readonly epoch: OwnerId;
	readonly by: 'agent' | 'person' | 'host';
};

export type JobExecution =
	| Tag<'Undispatched'>
	| Tag<'Write'>
	| Tag<'Filling'>
	| Tag<
			'Batch',
			{
				total: number;
				lines: readonly BrowserText[];
				promptHandling: PromptMode;
			}
	  >
	| Tag<'Script', { calls: number; logs: LogState }>
	| Tag<'ScriptFinalizing', { prefix: string }>;

export type DispatchEvent =
	| Tag<'Write'>
	| Tag<'Filling'>
	| Tag<'BeginBatch', { total: number }>
	| Tag<'BatchPromptMode', { mode: PromptMode }>
	| Tag<'StepBatch', { line: BrowserText }>
	| Tag<'BeginScript'>
	| Tag<'StepScript'>
	| Tag<'SetScriptLog', { logs: LogState }>;

export type LogState = { readonly _tag: 'Empty' } | { readonly _tag: 'Open' | 'Full'; readonly block: string };

export type TurnHistory =
	| Tag<'None'>
	| Tag<'Turn', HostTurn>
	| Tag<'Released', HostTurn>
	| Tag<'Displaced', HostTurn & { before: OwnerId }>;

export type ReplacementCommitPhase =
	| Tag<'BeforeOldChildExit'>
	| Tag<'OldChildRetiring', { targetUrl: string }>
	| Tag<'NewChildLive', { targetUrl: string }>;

export type SwitchModeStrategy = Tag<'InPlaceToManual'> | Tag<'Relaunch', { commit: ReplacementCommitPhase }>;

export type SwitchModeRequest = Tag<
	'SwitchMode',
	{ targetMode: DisplayMode; caller: CallerIdentity; attribution: AccountingAttribution }
>;

export type SwitchModeOp = SwitchModeRequest & { readonly strategy: SwitchModeStrategy };

export type MovementRequest = Exclude<MovementOp, SwitchModeOp> | SwitchModeRequest;

export type MovementOp =
	| Tag<'Activate', { turn: AttributedTurn }>
	| Tag<'Release', { turn: HostTurn }>
	| Tag<'Transfer', { key: string }>
	| Tag<'Yield', { hold: HoldRecord }>
	| Tag<'Return', { answer: HoldAnswer; site: 'CaptureSite' | 'KeepSite' }>
	| SwitchModeOp;

export type ReturnTarget = Tag<'Person'> | Tag<'Driving', { turn: AttributedTurn }>;

export type StableAuthority =
	| Tag<'Person', { claim: OwnerId }>
	| Tag<
			'Driving',
			{
				claim: OwnerId;
				turn: AttributedTurn;
				start: 'Observing' | 'Ready';
			}
	  >
	| Tag<'Held', { claim: OwnerId; hold: HoldRecord; returnTo: ReturnTarget }>
	| Tag<'Manual', { claim: OwnerId; returnTo: ReturnTarget }>
	| Tag<'ResetFailed', { claim: OwnerId; error: CallError }>;

export type MovingAuthority = Tag<
	'Moving',
	{
		claim: OwnerId;
		from: StableAuthority;
		op: MovementOp;
		phase: 'Draining' | 'Applying';
	}
>;

export type SessionAuthority = StableAuthority | MovingAuthority | Tag<'Stopped', { claim: OwnerId; reason: string }>;

export type SessionPhase =
	| Tag<'Active'>
	| Tag<
			'Closing',
			{
				reason: string;
				closeTask: Promise<Result<void, CleanupFailedError>>;
			}
	  >
	| Tag<'Stopped', { reason: string; closeResult: Result<void, CleanupFailedError> }>;

export type WorkState =
	| Tag<'Idle'>
	| Tag<'Running', { job: JobClaim }>
	| Tag<
			'Prompted',
			{
				opening: PromptOpeningRecord;
				jobs: readonly JobClaim[];
				completed: readonly Result<PromptSettlement, CallError>[];
			}
	  >
	| Tag<'Draining', { jobs: readonly [JobClaim, ...JobClaim[]] }>;

export interface SessionCounters {
	readonly steps: number;
	readonly observations: number;
	readonly actions: number;
	readonly snapshots: number;
}

export interface CommitIdentity {
	readonly jobId: number;
	readonly epoch: OwnerId;
	readonly callId: string;
	readonly turn: number;
	readonly attribution: AccountingAttribution;
	readonly status: string;
}

export interface PreparedEvidenceProduct {
	readonly productId: number;
	readonly document: DocumentIdentity;
	readonly identity: CommitIdentity;
	readonly counters: SessionCounters;
	readonly token: PreparedEvidenceToken;
}

export type PublicationOutcome = Tag<'Committed'> | Tag<'Failed', { error: RefusedError }>;

export type LedgerEntryState =
	| Tag<'Open', { counters: SessionCounters }>
	| Tag<
			'Publishing',
			{
				counters: SessionCounters;
				product: PreparedEvidenceProduct;
			}
	  >
	| Tag<'Committed', { counters: SessionCounters; status: string }>
	| Tag<'Failed', { counters: SessionCounters; error: RefusedError }>;

export type LedgerState =
	| Tag<'Shared', { entry: LedgerEntryState }>
	| Tag<'Unselected'>
	| Tag<
			'Selected',
			{
				key: string;
				entry: LedgerEntryState;
				retired: ReadonlySet<string>;
			}
	  >;

export interface ClockDemand {
	readonly id: AttemptId;
	readonly deadline: number;
}

export type BindingMode = Tag<'Initial'> | Tag<'Redrive', { grant: Extract<DocumentGrant, Tag<'Remote'>> }>;

export type RemoteSurface =
	| Tag<'Disabled'>
	| Tag<'Idle'>
	| Tag<'Waiting', { clock: ClockDemand }>
	| Tag<'Binding', { drive: DriveClaim; mode: BindingMode; clock: ClockDemand }>
	| Tag<
			'Adopting',
			{
				drive: DriveClaim;
				grant: Extract<DocumentGrant, Tag<'Remote'>>;
				clock: ClockDemand;
			}
	  >
	| Tag<
			'Attached',
			{
				drive: DriveClaim;
				grant: Extract<DocumentGrant, Tag<'Remote'>>;
			}
	  >
	| Tag<'Gone', { error: PageHiddenError }>;

export type PeerChange =
	| Tag<'Hello', { visibility: 'Visible' | 'Hidden' }>
	| Tag<'Visible'>
	| Tag<'Hidden'>
	| Tag<'Closed'>;

export type PeerState =
	| Tag<'Visible', { peer: Peer; sequence: number }>
	| Tag<'Hidden', { peer: Peer; sequence: number }>;

export type RemoteSurfaceEvent =
	| Tag<'Peer', { peer: Peer; sequence: number; change: PeerChange }>
	| Tag<'DriveAcked', { drive: DriveClaim }>
	| Tag<'DriveFailed', { drive: DriveClaim }>;

export type RemoteGrant = Extract<DocumentGrant, Tag<'Remote'>>;

export type DriveInstalled = Tag<
	'DriveInstalled',
	{
		grant: RemoteGrant;
		document: DocumentIdentity;
	}
>;

export interface SessionMachineConfig {
	readonly view: ViewPolicy;
	readonly askUser: 'Enabled' | 'Disabled';
	readonly modeSwitch: 'Enabled' | 'Disabled';
	readonly accountingMode: 'Shared' | 'Scoped';
	readonly recordingMode: 'RecordsBrowser' | 'TextOnly';
	readonly initialDisplay: DisplayMode;
	readonly devRole: DevRole;
}

export interface SessionState {
	readonly config: SessionMachineConfig;
	readonly phase: SessionPhase;
	readonly display: DisplayMode;
	readonly owner: SessionAuthority;
	readonly lastTurn: TurnHistory;
	readonly work: WorkState;
	readonly executions: ReadonlyMap<number, JobExecution>;
	readonly pendingDispatches: ReadonlyMap<number, PendingDispatchRecord>;
	readonly ledger: LedgerState;
	readonly holds: HoldState;
	readonly remote: RemoteSurface;
	readonly peers: ReadonlyMap<PeerId, PeerState>;
	readonly visibilityVersion: number;
	readonly targetEpoch: number;
	readonly serial: number;
}

export type DeliveryContent =
	| Tag<'Text'>
	| Tag<'TextObservation'>
	| Tag<'Screenshot'>
	| Tag<'InitialScreenshot', { document: DocumentIdentity }>
	| Tag<'Prompt', { openingId: number }>;

export type CounterKey = 'steps' | 'actions' | 'snapshots';

export type SessionEvent =
	| RemoteSurfaceEvent
	| DriveInstalled
	| Tag<'Target', { target: number }>
	| Tag<'Seek', { target: number; wait: 'Activation' | 'Patient' }>
	| Tag<'Expired', { clock: ClockDemand }>
	| Tag<'Move', { expected: OwnerId; op: MovementRequest }>
	| Tag<'Apply', { claim: OwnerId }>
	| Tag<'CommitOldChildRetiring', { claim: OwnerId; targetUrl: string }>
	| Tag<'ConfirmNewChildLive', { claim: OwnerId }>
	| Tag<'Arrive', { claim: OwnerId; site: SavedSiteState }>
	| Tag<'Abort', { claim: OwnerId; error: CallError }>
	| Tag<'Stop', { reason: string; closeTask: Promise<Result<void, CleanupFailedError>> }>
	| Tag<'ReplacementSettled', { claim: OwnerId; outcome: Result<void, CallError> }>
	| Tag<'FinishClose', { result: Result<void, CleanupFailedError> }>
	| Tag<'AckClosures', { turn: HostTurn; through: number }>
	| Tag<'Admit', { job: JobClaim }>
	| Tag<'Dispatch', { job: JobClaim; dispatch: DispatchEvent }>
	| Tag<'FinishScript', { job: JobClaim; prefix: string }>
	| Tag<
			'EscalatePrompt',
			{
				job: JobClaim;
				kind: 'Initial' | 'Successor';
				target: PromptOpeningTarget;
			}
	  >
	| Tag<'ForgetExecution', { jobId: number }>
	| Tag<'OpenPrompt', { prompt: Prompt }>
	| Tag<'RetirePrompt', { prompt: PromptIdentity }>
	| Tag<'Document'>
	| Tag<
			'Resolve',
			{
				resolver: JobClaim;
				openingId: number;
				nextPrompt: NextPrompt;
			}
	  >
	| Tag<
			'Answered',
			{
				openingId: number;
				resolverId: number;
				outcome: PromptDispatchOutcome;
			}
	  >
	| Tag<'Exit', { job: JobClaim; exit: Result<PromptSettlement, CallError> }>
	| Tag<
			'Deliver',
			{
				recipient: { readonly epoch: OwnerId; attribution: AccountingAttribution };
				content: DeliveryContent;
			}
	  >
	| Tag<
			'Reserve',
			{
				job: JobClaim;
				counter: CounterKey;
				limit: number;
				error: RefusedError;
			}
	  >
	| Tag<'ChargeAction', { job: JobClaim }>
	| Tag<'Publish', { job: JobClaim; product: PreparedEvidenceProduct }>
	| Tag<
			'PublicationSettled',
			{
				jobId: number;
				productId: number;
				outcome: PublicationOutcome;
			}
	  >;

export type ExecutionLookup = Presence<JobExecution>;

export type ActiveHold = Tag<'None'> | Tag<'Held', { hold: HoldRecord; returnTo: ReturnTarget; fromClaim: OwnerId }>;

export type SelectedPeer = Tag<'None'> | Tag<'Selected', { peer: Peer }>;

export type DriveLookup = Tag<'None'> | Tag<'Active', { drive: DriveClaim }>;

export type GrantLookup = Tag<'None'> | Tag<'Installed', { grant: RemoteGrant }>;

export type ClockLookup = Tag<'None'> | Tag<'Clock', { clock: ClockDemand }>;

export type FirstClosure = Tag<'None'> | Tag<'First', { receipt: HoldReceipt }>;

export type PromptPrefix = Tag<'None'> | Tag<'Prefix', { text: string }>;

export type PromptOpeningTarget = Tag<'AnyOpen'> | Tag<'Specific', { openingId: number }>;

export type NextPrompt = Tag<'Keep'> | Tag<'Set', { mode: PromptMode }>;

export type PromptActor =
	| Tag<'None'>
	| Tag<
			'Actor',
			{
				job: JobClaim;
				from: 'Dispatching' | 'Active';
				epoch: OwnerId;
			}
	  >;

export type ShutdownBlocker = {
	readonly _tag: 'Drained' | 'WorkActive' | 'PendingDispatch' | 'PublishingEvidence' | 'AuthorityMoving';
};

export interface PresentedPrompt {
	readonly opening: PromptOpeningRecord;
	readonly kind: 'Initial' | 'Successor';
	readonly prefix: PromptPrefix;
}

export type SessionDirective =
	| Tag<'PresentPrompt', { jobId: number; presented: PresentedPrompt }>
	| Tag<'DismissPhysicalPrompt', { openingId: number }>
	| Tag<'RevokeGrant', { grant: Extract<DocumentGrant, Tag<'Remote'>> }>;

export type SessionTransitionResult =
	| Tag<
			'Changed',
			{
				next: SessionState;
				directives: readonly SessionDirective[];
				opening: OpeningChange;
			}
	  >
	| Tag<
			'Accepted',
			{
				next: SessionState;
				count: number;
				directives: readonly SessionDirective[];
			}
	  >
	| Tag<'Refused', { error: CallError }>
	| Tag<'Superseded'>;

export type AgentIntent<A> =
	| Tag<'Read' | 'Write' | 'Commit' | 'Ask' | 'Resolve', { command: A }>
	| Tag<'SwitchMode', { targetMode: DisplayMode; command: A }>
	| Tag<'Invalid', { error: RefusedError }>;

export type AdmissionDecision<A> =
	| Tag<'Refused', { error: CallError }>
	| Tag<'Immediate', { output: string }>
	| Tag<'Held', { output: string }>
	| Tag<'Transfer', { key: string }>
	| Tag<'Drain'>
	| Tag<'RunSwitchMode', Omit<SwitchModeRequest, '_tag'> & { command: A }>
	| Tag<'Run', { intent: JobIntent; command: A }>;

export type PublicOwnerView =
	| Tag<'Person', { claim: OwnerId }>
	| Tag<'Manual', { claim: OwnerId }>
	| Tag<'Driving', { claim: OwnerId; turn: HostTurn }>
	| Tag<'Moving', { claim: OwnerId; towards: 'agent' | 'person' }>
	| Tag<'Moving', { claim: OwnerId; towards: 'held'; hold: HoldNotice }>
	| Tag<'Held', { claim: OwnerId; hold: HoldNotice }>
	| Tag<'Stopped', { claim: OwnerId; reason: string }>;

export type PromptView = Tag<'None'> | Tag<'Open' | 'Answering', { by: 'agent' | 'person'; prompt: Prompt }>;

export type PublicSessionPhase = Tag<'Active'> | Tag<'Closing' | 'Stopped', { reason: string }>;

export interface ControlSnapshot {
	readonly phase: PublicSessionPhase;
	readonly display: DisplayMode;
	readonly owner: PublicOwnerView;
	readonly steering: Steering;
	readonly visibilityVersion: number;
	readonly remote: RemoteSurface;
	readonly prompt: PromptView;
}

export const STALE_MESSAGE = 'The turn ended, so this step did not run.';

export const SUBMITTED_MESSAGE = 'The browser-use result has already been submitted.';

export const TRANSFERRED_MESSAGE = 'another driver session now owns the page; return what you have';

export const PENDING_PROMPT_MESSAGE =
	'Handle the pending user prompt with browser_act { "steps": [{ "action": "dialog", "decision": "accept" | "dismiss" }] } before another browser action.';

export const NO_PROMPT_MESSAGE = 'No user prompt is pending.';

export const MISSING_SESSION_MESSAGE = 'A valid OpenCode session ID is required.';

export const AUTONOMOUS_ASK_OUTPUT = "You are running autonomously and can't pass control to the user.";

export const USER_CONTROLLING_OUTPUT =
	'The user is controlling the page, so this step did not run. Wait for the next message when they hand control back.';

export const INTERRUPTED_WRITE_OUTPUT =
	'The user took control of the page while this step was running, so no screenshot was captured. Wait for the next message when they hand control back.';

export const INTERRUPTED_FORM_OUTPUT =
	'The user is controlling the page, so the rest of the form was not filled. Wait for the next message when they hand control back.';

export const MANUAL_MODE_MESSAGE =
	'Browser is in headed manual sign-in mode. Wait for the user to finish signing in, then run browser_act with { "steps": [{ "action": "session_mode", "mode": "headless" }] }.';

export const ALREADY_HEADLESS_MESSAGE = 'Browser is already in headless mode.';

export function interruptedBatchOutput(index: number): string {
	return `Stopped at index ${index}: the user is controlling the page, so the later actions did not run. Wait for the next message when they hand control back.`;
}

const ZERO_COUNTERS: SessionCounters = Object.freeze({ steps: 0, observations: 0, actions: 0, snapshots: 0 });
const FRESH_ENTRY: LedgerEntryState = Object.freeze({ _tag: 'Open', counters: ZERO_COUNTERS });

export function initialSession(config: SessionMachineConfig): SessionState {
	return {
		config,
		phase: { _tag: 'Active' },
		display: config.initialDisplay,
		// SAFETY: 0 is the initial authority claim.
		owner: { _tag: 'Person', claim: 0 as OwnerId },
		lastTurn: { _tag: 'None' },
		work: { _tag: 'Idle' },
		executions: new Map(),
		pendingDispatches: new Map(),
		ledger: config.accountingMode === 'Scoped' ? { _tag: 'Unselected' } : { _tag: 'Shared', entry: FRESH_ENTRY },
		holds: { _tag: 'None' },
		remote: { _tag: config.view._tag === 'Page' ? 'Idle' : 'Disabled' },
		peers: new Map(),
		visibilityVersion: 0,
		targetEpoch: 0,
		serial: 0
	};
}

export function isRemoteAttached(remote: RemoteSurface, slot: PageSlotView): boolean {
	return (
		remote._tag === 'Attached' &&
		slot._tag === 'Ready' &&
		slot.document.grant._tag === 'Remote' &&
		sameDocumentGrant(slot.document.grant, remote.grant)
	);
}

export function holdsSample(slot: PageSlotView, sample: DocumentIdentity): boolean {
	return slot._tag === 'Ready' && sameDocumentIdentity(slot.document, sample);
}

export function publishedAuthority(owner: SessionAuthority): Exclude<SessionAuthority, MovingAuthority> {
	return owner._tag === 'Moving' ? owner.from : owner;
}

function returnTargetOf(from: Exclude<SessionAuthority, MovingAuthority>): ReturnTarget {
	switch (from._tag) {
		case 'Driving':
			return { _tag: 'Driving', turn: from.turn };
		case 'Held':
		case 'Manual':
			return from.returnTo;
		case 'Person':
		case 'ResetFailed':
		case 'Stopped':
			return { _tag: 'Person' };
	}
}

export function destinationAuthority(moving: MovingAuthority): StableAuthority {
	const { op, from, claim } = moving;
	const returnTo = returnTargetOf(from);
	const returned: StableAuthority =
		returnTo._tag === 'Driving'
			? { _tag: 'Driving', claim, turn: returnTo.turn, start: 'Ready' }
			: { _tag: 'Person', claim };
	switch (op._tag) {
		case 'Activate':
			return { _tag: 'Driving', claim, turn: op.turn, start: 'Observing' };
		case 'Release':
			return { _tag: 'Person', claim };
		case 'Yield':
			return { _tag: 'Held', claim, hold: op.hold, returnTo };
		case 'Return':
			return returned;
		case 'Transfer':
			return { ...from, claim };
		case 'SwitchMode':
			return op.targetMode === 'Headed' ? { _tag: 'Manual', claim, returnTo } : returned;
	}
}

export function steeringOf(s: SessionState): Steering {
	if (s.phase._tag !== 'Active') {
		return 'person';
	}
	if (s.owner._tag === 'Moving' && s.owner.phase === 'Draining') {
		return 'handoff';
	}
	const next = s.owner._tag === 'Moving' ? destinationAuthority(s.owner) : s.owner;
	return next._tag === 'Driving' || (s.config.view._tag === 'Standalone' && next._tag === 'Person')
		? 'agent'
		: 'person';
}

export function isStarting(owner: SessionAuthority): boolean {
	return (
		(owner._tag === 'Driving' && owner.start === 'Observing') ||
		(owner._tag === 'Moving' && owner.op._tag === 'Activate')
	);
}

export function workJobs(work: WorkState): readonly JobClaim[] {
	switch (work._tag) {
		case 'Idle':
			return [];
		case 'Running':
			return [work.job];
		case 'Prompted':
		case 'Draining':
			return work.jobs;
	}
}

export function ownsJob(owner: SessionAuthority, job: JobClaim): boolean {
	if (job.epoch === owner.claim) {
		return true;
	}
	if (owner._tag !== 'Moving' || job.epoch !== owner.from.claim) {
		return false;
	}
	if (job.by === 'host' && owner.phase === 'Draining') {
		return true;
	}
	return job.access === 'Commit' && owner.op._tag === 'Release';
}

export function canPrepare(s: SessionState, job: JobClaim): boolean {
	return s.phase._tag === 'Active' && workJobs(s.work).includes(job) && ownsJob(s.owner, job);
}

export function sameTurn(a: HostTurn, b: HostTurn): boolean {
	return a.order === b.order && a.session === b.session;
}

export function holdsFor(s: SessionState, turn: HostTurn): HoldState {
	return s.holds._tag !== 'None' && sameTurn(s.holds.turn, turn) ? s.holds : { _tag: 'None' };
}

export function ownsClosure(s: SessionState, turn: HostTurn, seq: number): boolean {
	const h = holdsFor(s, turn);
	return (
		seq > 0 &&
		s.owner._tag === 'Driving' &&
		sameTurn(s.owner.turn, turn) &&
		h._tag === 'Open' &&
		h.latestSeq === seq
	);
}

export function sameHeldTurn(owner: SessionAuthority, caller: CallerIdentity, ticket: OwnerId): boolean {
	return matchesHeldTurn(activeHoldOf(owner), caller, ticket, owner.claim);
}

function matchesHeldTurn(held: ActiveHold, caller: CallerIdentity, ticket: OwnerId, claim: OwnerId): boolean {
	return (
		held._tag === 'Held' &&
		held.returnTo._tag === 'Driving' &&
		matchesTurnCaller(held.returnTo.turn, caller) &&
		(ticket === claim || ticket === held.fromClaim || ticket === held.hold.origin)
	);
}

export function displacedReplyText(found: ExecutionLookup): string {
	if (found._tag === 'Absent' || found.value._tag === 'Undispatched') {
		return USER_CONTROLLING_OUTPUT;
	}
	const execution = found.value;
	switch (execution._tag) {
		case 'Write':
			return INTERRUPTED_WRITE_OUTPUT;
		case 'Filling':
			return INTERRUPTED_FORM_OUTPUT;
		case 'Batch': {
			const tail =
				execution.lines.length < execution.total
					? interruptedBatchOutput(execution.lines.length)
					: INTERRUPTED_WRITE_OUTPUT;
			let output = '';
			for (const line of execution.lines) {
				output += `${line.output}\n`;
			}
			return output + tail;
		}
		case 'Script':
			return (
				`Script stopped at call #${execution.calls}: the user took control of the page. Wait for the next message when they hand control back.` +
				(execution.logs._tag === 'Empty' ? '' : `\nLogs:\n${execution.logs.block}`)
			);
		case 'ScriptFinalizing':
			return `${execution.prefix}\n${INTERRUPTED_WRITE_OUTPUT}`;
	}
}

export function sessionConfigFromPolicy(
	policy: ResolvedSessionPolicy,
	devRole: DevRole = 'None'
): SessionMachineConfig {
	return {
		view: policy.view,
		askUser: policy.askUser,
		modeSwitch: policy.modeSwitch,
		accountingMode: policy.accounting._tag,
		recordingMode: policy.completion._tag === 'Enabled' ? policy.completion.descriptor.recordingMode : 'TextOnly',
		initialDisplay:
			policy.source._tag === 'Connection' && policy.source.config._tag === 'Launch'
				? policy.source.config.initialDisplay
				: 'Headless',
		devRole
	};
}

export function executionFor(s: SessionState, jobId: number): ExecutionLookup {
	return presence(s.executions, jobId);
}

export const NOT_SAVED: SavedSiteState = Object.freeze({ _tag: 'NotSaved' });
export const EMPTY_CLOSURES: readonly HoldReceipt[] = Object.freeze([]);

function freezeSite(site: SavedSiteState): SavedSiteState {
	if (site._tag === 'NotSaved') {
		return NOT_SAVED;
	}
	const { origin, cookies, localStorage } = site.state;
	return Object.freeze({
		_tag: 'Saved',
		state: Object.freeze({
			origin: Object.freeze({ ...origin }),
			cookies: Object.freeze(cookies.map((cookie) => Object.freeze({ ...cookie }))),
			localStorage: Object.freeze(localStorage.map(([key, value]) => Object.freeze([key, value] as const)))
		})
	});
}

function without<K, V>(map: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> {
	const next = new Map(map);
	next.delete(key);
	return next;
}

export function firstClosure(holds: HoldState): FirstClosure {
	return holds._tag === 'None' || holds.closures.length === 0
		? { _tag: 'None' }
		: { _tag: 'First', receipt: holds.closures[0]! };
}

export function activeHoldOf(owner: SessionAuthority): ActiveHold {
	const from = publishedAuthority(owner);
	if (owner._tag === 'Moving' && owner.op._tag === 'Yield') {
		return { _tag: 'Held', hold: owner.op.hold, fromClaim: from.claim, returnTo: returnTargetOf(from) };
	}
	return from._tag === 'Held'
		? { _tag: 'Held', hold: from.hold, returnTo: from.returnTo, fromClaim: from.claim }
		: { _tag: 'None' };
}

export function selectPeer(s: SessionState): SelectedPeer {
	let selected: SelectedPeer = { _tag: 'None' };
	for (const state of s.peers.values()) {
		if (state._tag === 'Visible' && (selected._tag === 'None' || state.peer.id > selected.peer.id)) {
			selected = { _tag: 'Selected', peer: state.peer };
		}
	}
	return selected;
}

export function driveOf(remote: RemoteSurface): DriveLookup {
	return remote._tag === 'Binding' || remote._tag === 'Adopting' || remote._tag === 'Attached'
		? { _tag: 'Active', drive: remote.drive }
		: { _tag: 'None' };
}

export function clockOf(remote: RemoteSurface): ClockLookup {
	return remote._tag === 'Waiting' || remote._tag === 'Binding' || remote._tag === 'Adopting'
		? { _tag: 'Clock', clock: remote.clock }
		: { _tag: 'None' };
}

export function installedGrantOf(remote: RemoteSurface): GrantLookup {
	if (remote._tag === 'Attached') {
		return { _tag: 'Installed', grant: remote.grant };
	}
	if (remote._tag === 'Binding' && remote.mode._tag === 'Redrive') {
		return { _tag: 'Installed', grant: remote.mode.grant };
	}
	return { _tag: 'None' };
}

export function ownedGrantOf(remote: RemoteSurface): GrantLookup {
	return remote._tag === 'Adopting' ? { _tag: 'Installed', grant: remote.grant } : installedGrantOf(remote);
}

function ledgerEntry(ledger: LedgerState): LedgerEntryState {
	return ledger._tag === 'Unselected' ? FRESH_ENTRY : ledger.entry;
}

export function sessionCounters(s: SessionState): SessionCounters {
	return ledgerEntry(s.ledger).counters;
}

export function shutdownBlocker(s: SessionState, mode: 'All' | 'SwitchApply' = 'All'): ShutdownBlocker {
	const { work } = s;
	if (work._tag !== 'Idle' && !(mode === 'SwitchApply' && isOpenPrompt(work) && work.jobs.length === 0)) {
		return { _tag: 'WorkActive' };
	}
	if (s.pendingDispatches.size > 0) {
		return { _tag: 'PendingDispatch' };
	}
	if (ledgerEntry(s.ledger)._tag === 'Publishing') {
		return { _tag: 'PublishingEvidence' };
	}
	return { _tag: s.owner._tag === 'Moving' ? 'AuthorityMoving' : 'Drained' };
}

export function grantStatus(remote: RemoteSurface, grant: DocumentGrant): DocumentGrantStatus {
	if (grant._tag === 'Native') {
		return 'Active';
	}
	const installed = installedGrantOf(remote);
	if (installed._tag === 'Installed' && sameDocumentGrant(installed.grant, grant)) {
		return 'Active';
	}
	if (remote._tag === 'Adopting' && sameDocumentGrant(remote.grant, grant)) {
		return 'Installing';
	}
	return remote._tag === 'Gone' ? 'Revoked' : 'Replaced';
}

export function verifyGrant(
	remote: RemoteSurface,
	grant: DocumentGrant,
	required: 'Installing' | 'Active'
): Result<void, PageChangedError> {
	return grantStatus(remote, grant) === required ? Result.ok(undefined) : Result.err(pageChangedError());
}

function turnKey(turn: HostTurn): HostTurn {
	return { order: turn.order, session: turn.session };
}

export function holdNotice(hold: HoldRecord): HoldNotice {
	return Object.freeze({ id: hold.id, by: hold.by, reason: hold.reason });
}

function publicOwner(owner: SessionAuthority): PublicOwnerView {
	const { claim } = owner;
	switch (owner._tag) {
		case 'Held':
			return { _tag: 'Held', claim, hold: holdNotice(owner.hold) };
		case 'Driving':
			return owner.start === 'Observing'
				? { _tag: 'Moving', claim, towards: 'agent' }
				: { _tag: 'Driving', claim, turn: turnKey(owner.turn) };
		case 'Moving':
			if (owner.op._tag === 'Yield') {
				return { _tag: 'Moving', claim, towards: 'held', hold: holdNotice(owner.op.hold) };
			}
			return { _tag: 'Moving', claim, towards: owner.op._tag === 'Activate' ? 'agent' : 'person' };
		case 'ResetFailed':
			return { _tag: 'Person', claim };
		case 'Manual':
			return { _tag: 'Manual', claim };
		default:
			return { ...owner };
	}
}

function publicRemote(remote: RemoteSurface): RemoteSurface {
	return remote._tag === 'Binding' ? { ...remote, mode: { ...remote.mode } } : { ...remote };
}

export function projectControl(s: SessionState): ControlSnapshot {
	const { phase, owner, work, display, visibilityVersion, remote } = s;
	return {
		phase: phase._tag === 'Active' ? { ...phase } : { _tag: phase._tag, reason: phase.reason },
		display,
		owner:
			phase._tag === 'Closing' ? { _tag: 'Moving', claim: owner.claim, towards: 'person' } : publicOwner(owner),
		steering: steeringOf(s),
		visibilityVersion,
		remote: publicRemote(remote),
		prompt:
			phase._tag === 'Active' && work._tag === 'Prompted'
				? {
						_tag: work.opening.response._tag === 'Dispatching' ? 'Answering' : 'Open',
						by: work.opening.by,
						prompt: { ...work.opening.prompt }
					}
				: { _tag: 'None' }
	};
}

export function admissionError(
	{ phase, owner }: SessionState,
	activity: 'Automation' | 'Interaction' | 'Settlement'
): { readonly _tag: 'None' } | { readonly _tag: 'Error'; readonly error: CallError } {
	if (phase._tag !== 'Active') {
		return { _tag: 'Error', error: stoppedError(phase.reason) };
	}
	if (activity === 'Settlement') {
		return { _tag: 'None' };
	}
	switch (owner._tag) {
		case 'Manual':
			return activity === 'Automation'
				? { _tag: 'Error', error: refusedError(MANUAL_MODE_MESSAGE) }
				: { _tag: 'None' };
		case 'Moving':
			return { _tag: 'Error', error: refusedError(STALE_MESSAGE) };
		case 'ResetFailed':
			return { _tag: 'Error', error: owner.error };
		default:
			return { _tag: 'None' };
	}
}

function matchesTurnCaller(turn: HostTurn, caller: CallerIdentity): boolean {
	return caller._tag === 'Session' && turn.session === caller.sessionId;
}

function personOutsideTurn({ owner, lastTurn, config }: SessionState): boolean {
	return owner._tag === 'Person' && (lastTurn._tag !== 'None' || config.view._tag !== 'Standalone');
}

function outsideTurn(s: SessionState, caller: CallerIdentity): boolean {
	return s.owner._tag === 'Driving' ? !matchesTurnCaller(s.owner.turn, caller) : personOutsideTurn(s);
}

function modeSwitchError(
	s: SessionState,
	target: DisplayMode,
	caller: CallerIdentity,
	attribution: AccountingAttribution
): { readonly _tag: 'None' } | { readonly _tag: 'Error'; readonly error: RefusedError } {
	const { ledger, owner, lastTurn } = s;
	if (ledger._tag !== 'Shared') {
		if (attribution._tag !== 'Session') {
			return { _tag: 'Error', error: refusedError(MISSING_SESSION_MESSAGE) };
		}
		if (ledger._tag === 'Unselected' ? owner._tag === 'Manual' : !matchesLedger(ledger, attribution)) {
			return { _tag: 'Error', error: refusedError(STALE_MESSAGE) };
		}
	}
	if (
		(owner._tag === 'Manual' && lastTurn._tag !== 'None' && !matchesTurnCaller(lastTurn, caller)) ||
		outsideTurn(s, caller)
	) {
		return { _tag: 'Error', error: refusedError(STALE_MESSAGE) };
	}
	if (owner._tag !== 'Manual' && s.work._tag === 'Prompted') {
		return { _tag: 'Error', error: refusedError(PENDING_PROMPT_MESSAGE) };
	}
	if (s.config.modeSwitch !== 'Enabled') {
		return { _tag: 'Error', error: refusedError(SESSION_MODE_UNAVAILABLE_ERROR) };
	}
	if (target === 'Headless' && s.display === 'Headless') {
		return { _tag: 'Error', error: refusedError(ALREADY_HEADLESS_MESSAGE) };
	}
	return { _tag: 'None' };
}

export function agentIntentKind<A>(
	intent: AgentIntent<A>,
	askUser: SessionMachineConfig['askUser']
): AgentIntent<A>['_tag'] | 'AutonomousAsk' {
	return intent._tag === 'Ask' && askUser === 'Disabled' ? 'AutonomousAsk' : intent._tag;
}

export function decide<A>(
	s: SessionState,
	caller: CallerIdentity,
	attribution: AccountingAttribution,
	ticket: OwnerId,
	intent: AgentIntent<A>
): AdmissionDecision<A> {
	const { phase, owner, work, ledger, config } = s;
	function refused(message: string): AdmissionDecision<A> {
		return { _tag: 'Refused', error: refusedError(message) };
	}
	if (phase._tag !== 'Active') {
		return { _tag: 'Refused', error: stoppedError(phase.reason) };
	}
	const held = activeHoldOf(owner);
	if (held._tag === 'Held') {
		if (
			matchesHeldTurn(held, caller, ticket, owner.claim) ||
			(config.view._tag === 'Standalone' && held.returnTo._tag === 'Person')
		) {
			return { _tag: 'Held', output: USER_CONTROLLING_OUTPUT };
		}
		return refused(STALE_MESSAGE);
	}
	if (owner._tag === 'Manual') {
		if (intent._tag !== 'SwitchMode' || intent.targetMode !== 'Headless') {
			return refused(MANUAL_MODE_MESSAGE);
		}
		if (owner.claim !== ticket) {
			return refused(STALE_MESSAGE);
		}
		const failure = modeSwitchError(s, intent.targetMode, caller, attribution);
		if (failure._tag === 'Error') {
			return { _tag: 'Refused', error: failure.error };
		}
		if (work._tag === 'Running' || work._tag === 'Draining') {
			return { _tag: 'Drain' };
		}
		return { _tag: 'RunSwitchMode', targetMode: 'Headless', caller, attribution, command: intent.command };
	}
	if (isStarting(owner)) {
		return refused(STALE_MESSAGE);
	}
	const failed = admissionError(s, 'Automation');
	if (failed._tag === 'Error') {
		return { _tag: 'Refused', error: failed.error };
	}
	if (owner.claim !== ticket || outsideTurn(s, caller)) {
		return refused(STALE_MESSAGE);
	}
	if (ledger._tag !== 'Shared' && attribution._tag !== 'Session') {
		return refused(MISSING_SESSION_MESSAGE);
	}
	if (s.pendingDispatches.size > 0 && !(isOpenPrompt(work) && intent._tag === 'Resolve')) {
		return { _tag: 'Drain' };
	}
	const kind = agentIntentKind(intent, config.askUser);
	if (
		kind !== 'AutonomousAsk' &&
		ledger._tag === 'Selected' &&
		attribution._tag === 'Session' &&
		ledger.key !== attribution.id
	) {
		if (ledger.retired.has(attribution.id) || intent._tag === 'Resolve') {
			return refused(TRANSFERRED_MESSAGE);
		}
		return intent._tag === 'Invalid'
			? { _tag: 'Refused', error: intent.error }
			: { _tag: 'Transfer', key: attribution.id };
	}
	const entry = ledgerEntry(ledger);
	if (entry._tag === 'Failed') {
		return { _tag: 'Refused', error: entry.error };
	}
	if (entry._tag !== 'Open') {
		return refused(SUBMITTED_MESSAGE);
	}
	if (intent._tag === 'Invalid') {
		return { _tag: 'Refused', error: intent.error };
	}
	if (kind === 'AutonomousAsk') {
		return { _tag: 'Immediate', output: AUTONOMOUS_ASK_OUTPUT };
	}
	if (work._tag === 'Running' || work._tag === 'Draining') {
		return { _tag: 'Drain' };
	}
	if (work._tag === 'Prompted') {
		if (work.opening.response._tag === 'Dispatching') {
			return { _tag: 'Drain' };
		}
		if (intent._tag !== 'Resolve') {
			return refused(PENDING_PROMPT_MESSAGE);
		}
		if (work.opening.by !== 'agent') {
			return refused(NO_PROMPT_MESSAGE);
		}
		return {
			_tag: 'Run',
			intent: { access: 'Resolve', openingId: work.opening.openingId },
			command: intent.command
		};
	}
	if (intent._tag === 'Resolve') {
		return refused(NO_PROMPT_MESSAGE);
	}
	if (intent._tag === 'SwitchMode') {
		const failure = modeSwitchError(s, intent.targetMode, caller, attribution);
		if (failure._tag === 'Error') {
			return { _tag: 'Refused', error: failure.error };
		}
		return { _tag: 'RunSwitchMode', targetMode: intent.targetMode, caller, attribution, command: intent.command };
	}
	return { _tag: 'Run', intent: { access: intent._tag === 'Ask' ? 'Write' : intent._tag }, command: intent.command };
}

type MutableSessionState = { -readonly [K in keyof SessionState]: SessionState[K] };
type ScopedLedger = Exclude<LedgerState, { readonly _tag: 'Shared' }>;
type ActiveLedger = Exclude<LedgerState, { readonly _tag: 'Unselected' }>;
type PromptedWork = Extract<WorkState, { readonly _tag: 'Prompted' }>;

const IDLE_WORK: WorkState = { _tag: 'Idle' };
const UNDISPATCHED: JobExecution = { _tag: 'Undispatched' };
const NO_PREFIX: PromptPrefix = { _tag: 'None' };

export function samePrompt(a: PromptIdentity, b: PromptIdentity): boolean {
	return a.id === b.id && a.generation === b.generation;
}

function inDocument(slot: PageSlotView, generation: DocumentId): boolean {
	return slot._tag === 'Ready' && slot.document.generation === generation;
}

function drainingWork(jobs: readonly JobClaim[]): WorkState {
	if (!isNonEmpty(jobs)) {
		return IDLE_WORK;
	}
	return { _tag: 'Draining', jobs };
}

function selectLedgerKey(ledger: ScopedLedger, key: string): LedgerState {
	if (ledger._tag === 'Selected' && ledger.key === key) {
		return ledger;
	}
	const retired = ledger._tag === 'Selected' ? new Set(ledger.retired).add(ledger.key) : new Set<string>();
	return { _tag: 'Selected', key, entry: FRESH_ENTRY, retired };
}

function matchesLedger(ledger: ActiveLedger, attribution: AccountingAttribution): boolean {
	return ledger._tag === 'Shared'
		? attribution._tag === 'Shared'
		: attribution._tag === 'Session' && ledger.key === attribution.id;
}

export function deliveryRefusal(
	s: SessionState,
	recipient: Extract<SessionEvent, { readonly _tag: 'Deliver' }>['recipient']
): ReturnType<typeof admissionError> {
	const { owner, ledger } = s;
	const failed = admissionError(s, 'Interaction');
	if (failed._tag === 'Error') {
		return failed;
	}
	return owner.claim !== recipient.epoch ||
		(ledger._tag === 'Selected' && !matchesLedger(ledger, recipient.attribution))
		? { _tag: 'Error', error: refusedError(STALE_MESSAGE) }
		: failed;
}

function sameAttribution(a: AccountingAttribution, b: AccountingAttribution): boolean {
	return a._tag === 'Session' ? b._tag === 'Session' && a.id === b.id : a._tag === b._tag;
}

function sameCounters(a: SessionCounters, b: SessionCounters): boolean {
	return (
		a.steps === b.steps &&
		a.actions === b.actions &&
		a.observations === b.observations &&
		a.snapshots === b.snapshots
	);
}

function nextClaim(claim: OwnerId): OwnerId {
	// SAFETY: Only this reducer advances authority claims.
	return (claim + 1) as OwnerId;
}

function newClock(draft: MutableSessionState, deadline: number): ClockDemand {
	// SAFETY: Only this reducer allocates clock identities.
	const id = ++draft.serial as AttemptId;
	return Object.freeze({ id, deadline });
}

function demandClock(draft: MutableSessionState, deadline: number): ClockDemand {
	const found = clockOf(draft.remote);
	return found._tag === 'Clock' ? found.clock : newClock(draft, deadline);
}

function reconcileRemote(draft: MutableSessionState, grace: number, selected: SelectedPeer): void {
	const { remote, owner } = draft;
	const current = driveOf(remote);
	if (selected._tag === 'None') {
		if (current._tag === 'Active') {
			draft.remote = { _tag: 'Waiting', clock: demandClock(draft, grace) };
		}
		return;
	}
	const desired = steeringOf(draft);
	let mode: BindingMode = { _tag: 'Initial' };
	if (current._tag === 'Active' && samePeer(current.drive.peer, selected.peer)) {
		if (remote._tag === 'Adopting' || desired === 'handoff') {
			return;
		}
		if (current.drive.owner === owner.claim && current.drive.steering === desired) {
			return;
		}
		const installed = installedGrantOf(remote);
		if (installed._tag === 'Installed') {
			mode = { _tag: 'Redrive', grant: installed.grant };
		}
	}
	const clock = demandClock(draft, grace);
	// SAFETY: Only this reducer allocates drive identities.
	const id = ++draft.serial as DriveId;
	const drive: DriveClaim = Object.freeze({
		id,
		attempt: clock.id,
		owner: owner.claim,
		peer: selected.peer,
		steering: desired
	});
	draft.remote = { _tag: 'Binding', drive, mode, clock };
}

function transitionToGone(draft: MutableSessionState): void {
	const { owner, lastTurn } = draft;
	draft.remote = {
		_tag: 'Gone',
		error: Object.freeze(
			new PageHiddenError({ message: BROWSER_PAGE_HIDDEN, visibilityVersion: ++draft.visibilityVersion })
		)
	};
	if (owner._tag === 'ResetFailed' || (owner._tag === 'Moving' && owner.op._tag === 'Release')) {
		return;
	}
	const claim = nextClaim(owner.claim);
	const turn =
		owner._tag === 'Moving' && owner.op._tag === 'Activate'
			? { _tag: 'Turn' as const, ...turnKey(owner.op.turn) }
			: lastTurn;
	if (turn._tag === 'Turn') {
		draft.lastTurn = { ...turn, _tag: 'Displaced', before: claim };
	}
	draft.owner = { _tag: 'Person', claim };
}

function reconcileHolds(s: SessionState, draft: MutableSessionState, event: SessionEvent): void {
	const holds = draft.holds;
	if (holds !== s.holds || holds._tag !== 'Open') {
		return;
	}
	const remoteChange = s.remote._tag !== 'Gone' && draft.remote._tag === 'Gone' ? 'Lost' : 'Retained';
	if (draft.owner === s.owner && remoteChange === 'Retained' && draft.phase === s.phase) {
		return;
	}
	let next = holds;
	const was = publishedAuthority(s.owner);
	const current = publishedAuthority(draft.owner);
	if (was._tag === 'Held' && (remoteChange === 'Lost' || draft.phase._tag === 'Closing' || current._tag !== 'Held')) {
		const answer =
			event._tag === 'Arrive' && s.owner._tag === 'Moving' && s.owner.op._tag === 'Return'
				? s.owner.op.answer
				: { _tag: 'Cancel' as const };
		const receipt: HoldReceipt = Object.freeze({
			seq: holds.latestSeq + 1,
			id: was.hold.id,
			by: was.hold.by,
			outcome: answer._tag === 'Answer' ? 'returned' : answer._tag === 'Timeout' ? 'timed_out' : 'cancelled',
			note: answer._tag === 'Answer' ? answer.text : '',
			site: event._tag === 'Arrive' ? freezeSite(event.site) : NOT_SAVED
		});
		next = {
			...holds,
			version: holds.version + 1,
			latestSeq: receipt.seq,
			closures: Object.freeze([...holds.closures, receipt])
		};
	} else if (s.owner._tag === 'Moving' && draft.owner._tag !== 'Moving') {
		next = { ...holds, version: holds.version + 1 };
	}
	draft.holds =
		remoteChange === 'Lost' ||
		draft.phase._tag === 'Closing' ||
		(current._tag !== 'Held' && returnTargetOf(current)._tag !== 'Driving')
			? { ...next, _tag: 'Released' }
			: next;
}

function isResolverOf(job: JobClaim, openingId: number): boolean {
	return job.access === 'Resolve' && job.openingId === openingId;
}

function resolveJobs(work: PromptedWork, resolver: JobClaim): Result<readonly JobClaim[], RefusedError> {
	const { opening, jobs } = work;
	if (resolver.by !== 'host' && resolver.by !== opening.by) {
		return Result.err(refusedError(NO_PROMPT_MESSAGE));
	}
	if (jobs.includes(resolver)) {
		return Result.ok(jobs);
	}
	return resolver.by !== 'agent' && isResolverOf(resolver, opening.openingId)
		? Result.ok([...jobs, resolver])
		: Result.err(refusedError(NO_PROMPT_MESSAGE));
}

export function promptActor(work: WorkState): PromptActor {
	switch (work._tag) {
		case 'Idle':
			return { _tag: 'None' };
		case 'Running':
			return { _tag: 'Actor', job: work.job, epoch: work.job.epoch, from: 'Active' };
		case 'Prompted': {
			const { response } = work.opening;
			if (response._tag === 'Dispatching') {
				return { _tag: 'Actor', job: response.resolver, epoch: response.epoch, from: 'Dispatching' };
			}
			if (work.jobs.length === 0) {
				return { _tag: 'None' };
			}
			break;
		}
	}
	const job = work.jobs[work.jobs.length - 1]!;
	return { _tag: 'Actor', job, from: 'Active', epoch: job.epoch };
}

function promptParty(s: SessionState): PromptOpeningRecord['by'] {
	const { work, owner } = s;
	if (work._tag === 'Prompted' && work.opening.response._tag === 'Dispatching') {
		return work.opening.by;
	}
	if (work._tag === 'Running' && work.job.by !== 'host') {
		return work.job.by;
	}
	if (owner._tag === 'Moving') {
		return owner.from._tag === 'Driving' || s.config.view._tag === 'Standalone' ? 'agent' : 'person';
	}
	return steeringOf(s) === 'agent' ? 'agent' : 'person';
}

export function progressExecution(execution: JobExecution, event: DispatchEvent): JobExecution {
	switch (event._tag) {
		case 'BeginBatch':
			return { _tag: 'Batch', total: event.total, lines: [], promptHandling: 'StopOnPrompt' };
		case 'BatchPromptMode':
			return execution._tag === 'Batch' ? { ...execution, promptHandling: event.mode } : execution;
		case 'StepBatch':
			return execution._tag === 'Batch' ? { ...execution, lines: [...execution.lines, event.line] } : execution;
		case 'BeginScript':
			return { _tag: 'Script', calls: 0, logs: { _tag: 'Empty' } };
		case 'StepScript':
			return execution._tag === 'Script' ? { ...execution, calls: execution.calls + 1 } : execution;
		case 'SetScriptLog':
			return execution._tag === 'Script' ? { ...execution, logs: event.logs } : execution;
		default:
			return execution._tag === 'Batch' || execution._tag === 'Script' || execution._tag === 'ScriptFinalizing'
				? execution
				: event;
	}
}

const SUPERSEDED = { _tag: 'Superseded' } as const;
const CLOSING_SETTLEMENTS: ReadonlySet<SessionEvent['_tag']> = new Set([
	'Exit',
	'ForgetExecution',
	'Answered',
	'RetirePrompt',
	'ReplacementSettled',
	'PublicationSettled',
	'FinishClose'
]);
const REFUSED_WHEN_INACTIVE: ReadonlySet<SessionEvent['_tag']> = new Set([
	'Move',
	'Apply',
	'Arrive',
	'Abort',
	'Admit',
	'Resolve',
	'Dispatch',
	'Deliver',
	'Publish'
]);

export function isOpenPrompt(
	work: WorkState
): work is PromptedWork & { readonly opening: { readonly response: Tag<'Open'> } } {
	return work._tag === 'Prompted' && work.opening.response._tag === 'Open';
}

export function transition(
	s: SessionState,
	event: SessionEvent,
	slot: PageSlotView,
	now: number
): SessionTransitionResult {
	const { phase, owner, work, ledger, remote, lastTurn } = s;
	const draft: MutableSessionState = { ...s };
	const directives: SessionDirective[] = [];
	const grace = now + REMOTE_PEER_GRACE_MS;
	function refuse(error: CallError): SessionTransitionResult {
		return { _tag: 'Refused', error };
	}
	function finish(opening: OpeningChange = NONE_OPENING): SessionTransitionResult {
		if (draft.remote !== remote || draft.owner !== owner || draft.peers !== s.peers || draft.phase !== phase) {
			if (draft.phase._tag === 'Active' && draft.remote._tag !== 'Disabled' && draft.remote._tag !== 'Gone') {
				const selected = selectPeer(draft);
				if (event._tag === 'DriveFailed' && selected._tag === 'None') {
					transitionToGone(draft);
				} else {
					reconcileRemote(draft, grace, selected);
				}
			}
			const before = ownedGrantOf(remote);
			const after = ownedGrantOf(draft.remote);
			if (
				before._tag === 'Installed' &&
				(after._tag === 'None' || !sameDocumentGrant(before.grant, after.grant))
			) {
				directives.push({ _tag: 'RevokeGrant', grant: before.grant });
			}
		}
		reconcileHolds(s, draft, event);
		return { _tag: 'Changed', next: draft, directives, opening };
	}
	function increment(
		selected: ActiveLedger,
		entry: Extract<LedgerEntryState, { readonly _tag: 'Open' }>,
		counter: keyof SessionCounters
	): number {
		const count = entry.counters[counter] + 1;
		draft.ledger = {
			...selected,
			entry: { _tag: 'Open', counters: Object.freeze({ ...entry.counters, [counter]: count }) }
		};
		return count;
	}
	function tally(counter: keyof SessionCounters): SessionTransitionResult {
		if (ledger._tag === 'Unselected') {
			return SUPERSEDED;
		}
		if (ledger.entry._tag !== 'Open') {
			return refuse(refusedError(SUBMITTED_MESSAGE));
		}
		return { _tag: 'Accepted', next: draft, count: increment(ledger, ledger.entry, counter), directives };
	}
	function forgetPrompt(current: PromptedWork): void {
		if (isOpenPrompt(current)) {
			directives.push({ _tag: 'DismissPhysicalPrompt', openingId: current.opening.openingId });
		}
		draft.work = drainingWork(current.jobs);
	}
	function present(
		job: JobClaim,
		opening: PromptOpeningRecord,
		kind: PresentedPrompt['kind'],
		prefix: PromptPrefix
	): void {
		directives.push({ _tag: 'PresentPrompt', jobId: job.jobId, presented: { opening, kind, prefix } });
	}
	function presentNewPrompt(opening: PromptOpeningRecord, actor: PromptActor): void {
		if (actor._tag === 'None') {
			return;
		}
		const found = executionFor(s, actor.job.jobId);
		const execution = found._tag === 'Present' ? found.value : UNDISPATCHED;
		if (
			opening.by === 'agent' &&
			(execution._tag === 'Script' || (execution._tag === 'Batch' && execution.promptHandling === 'ExpectDialog'))
		) {
			return;
		}
		const kind =
			actor.from === 'Dispatching' ||
			(actor.job.access === 'Resolve' && (execution._tag !== 'Batch' || execution.lines.length === 0))
				? 'Successor'
				: 'Initial';
		present(
			actor.job,
			opening,
			kind,
			execution._tag === 'ScriptFinalizing' ? { _tag: 'Prefix', text: execution.prefix } : NO_PREFIX
		);
	}

	function presentOpenAgentPrompt(
		job: JobClaim,
		target: PromptOpeningTarget,
		kind: PresentedPrompt['kind'],
		prefix: PromptPrefix
	): void {
		if (
			isOpenPrompt(work) &&
			work.opening.by === 'agent' &&
			inDocument(slot, work.opening.prompt.generation) &&
			(target._tag === 'AnyOpen' || target.openingId === work.opening.openingId)
		) {
			present(job, work.opening, kind, prefix);
		}
	}

	const confirmsBatchStep = event._tag === 'Dispatch' && event.dispatch._tag === 'StepBatch';
	if (
		phase._tag !== 'Active' &&
		!(phase._tag === 'Closing' && (confirmsBatchStep || CLOSING_SETTLEMENTS.has(event._tag)))
	) {
		return REFUSED_WHEN_INACTIVE.has(event._tag) ? refuse(stoppedError(phase.reason)) : SUPERSEDED;
	}

	switch (event._tag) {
		case 'Target':
		case 'Seek': {
			if (remote._tag === 'Disabled' || event.target < s.targetEpoch) {
				return SUPERSEDED;
			}
			if (event.target > s.targetEpoch) {
				draft.targetEpoch = event.target;
				draft.peers = new Map();
				if (event._tag === 'Seek' || (remote._tag !== 'Idle' && remote._tag !== 'Gone')) {
					draft.remote = { _tag: 'Waiting', clock: newClock(draft, now + 20_000) };
				}
				return finish();
			}
			if (event._tag === 'Target' || (remote._tag !== 'Idle' && remote._tag !== 'Gone')) {
				return SUPERSEDED;
			}
			draft.remote = {
				_tag: 'Waiting',
				clock: newClock(draft, event.wait === 'Activation' ? grace : now + 60_000)
			};
			return finish();
		}
		case 'Expired': {
			const found = clockOf(remote);
			if (found._tag !== 'Clock' || found.clock !== event.clock) {
				return SUPERSEDED;
			}
			transitionToGone(draft);
			return finish();
		}
		case 'DriveInstalled':
			if (
				remote._tag !== 'Adopting' ||
				verifyGrant(remote, event.grant, 'Installing').isErr() ||
				!holdsSample(slot, event.document) ||
				!sameDocumentGrant(event.document.grant, event.grant)
			) {
				return SUPERSEDED;
			}
			draft.visibilityVersion++;
			draft.remote = { _tag: 'Attached', drive: remote.drive, grant: remote.grant };
			return finish();
		case 'DriveAcked':
		case 'DriveFailed': {
			const { drive } = event;
			if ((remote._tag !== 'Binding' && remote._tag !== 'Adopting') || remote.drive !== drive) {
				return SUPERSEDED;
			}
			if (event._tag === 'DriveFailed') {
				draft.peers = without(s.peers, drive.peer.id);
				return finish();
			}
			if (remote._tag !== 'Binding') {
				return SUPERSEDED;
			}
			draft.remote =
				remote.mode._tag === 'Redrive'
					? { _tag: 'Attached', drive, grant: remote.mode.grant }
					: {
							_tag: 'Adopting',
							drive,
							grant: Object.freeze({ _tag: 'Remote', grantId: ++draft.serial, drive }),
							clock: remote.clock
						};
			return finish();
		}
		case 'Peer': {
			const { peer, sequence, change } = event;
			if (remote._tag === 'Disabled' || peer.targetEpoch !== s.targetEpoch) {
				return SUPERSEDED;
			}
			const prior = presence(s.peers, peer.id);
			if (
				prior._tag === 'Present'
					? !samePeer(prior.value.peer, peer) || sequence <= prior.value.sequence
					: change._tag !== 'Hello'
			) {
				return SUPERSEDED;
			}
			if (change._tag === 'Closed') {
				draft.peers = without(s.peers, peer.id);
				return finish();
			}
			const visibility = change._tag === 'Hello' ? change.visibility : change._tag;
			draft.peers = new Map(s.peers).set(peer.id, {
				_tag: visibility,
				peer: prior._tag === 'Present' ? prior.value.peer : Object.freeze({ ...peer }),
				sequence
			});
			if (visibility === 'Visible' && remote._tag === 'Gone' && s.config.devRole === 'Design') {
				draft.remote = { _tag: 'Waiting', clock: newClock(draft, grace) };
			}
			return finish();
		}
		case 'Move': {
			const { op: request, expected } = event;
			if (
				owner._tag === 'Moving' ||
				owner.claim !== expected ||
				(request._tag === 'Yield' && isStarting(owner))
			) {
				return refuse(refusedError(STALE_MESSAGE));
			}
			if (
				owner._tag === 'Manual' &&
				request._tag !== 'Release' &&
				!(request._tag === 'SwitchMode' && request.targetMode === 'Headless')
			) {
				return refuse(refusedError(MANUAL_MODE_MESSAGE));
			}
			if (request._tag === 'SwitchMode') {
				const failure = modeSwitchError(s, request.targetMode, request.caller, request.attribution);
				if (failure._tag === 'Error') {
					return refuse(failure.error);
				}
			}
			const op: MovementOp =
				request._tag !== 'SwitchMode'
					? request
					: {
							...request,
							strategy:
								s.display === 'Headed' && request.targetMode === 'Headed'
									? { _tag: 'InPlaceToManual' }
									: { _tag: 'Relaunch', commit: { _tag: 'BeforeOldChildExit' } }
						};
			if ((op._tag === 'Activate' || op._tag === 'Release') && lastTurn._tag !== 'None') {
				if (op.turn.order < lastTurn.order) {
					return refuse(refusedError(STALE_MESSAGE));
				}
				if (op.turn.order === lastTurn.order) {
					if (op._tag === 'Activate' || lastTurn.session !== op.turn.session) {
						return refuse(refusedError(STALE_MESSAGE));
					}
					if (lastTurn._tag !== 'Turn') {
						return { _tag: 'Changed', next: s, directives, opening: NONE_OPENING };
					}
				} else if (op._tag === 'Release' && lastTurn._tag === 'Turn' && owner._tag !== 'ResetFailed') {
					return refuse(refusedError(STALE_MESSAGE));
				}
			}
			if (op._tag === 'Activate' && ledger._tag !== 'Shared') {
				const { session, attribution } = op.turn;
				if (attribution._tag !== 'Session' || attribution.id !== session || !validSessionId(session)) {
					return refuse(refusedError(MISSING_SESSION_MESSAGE));
				}
				if (ledger._tag === 'Selected' && ledger.retired.has(session)) {
					return refuse(refusedError(TRANSFERRED_MESSAGE));
				}
			}
			if (op._tag === 'Transfer') {
				if (personOutsideTurn(s)) {
					return refuse(refusedError(STALE_MESSAGE));
				}
				if (ledger._tag === 'Shared' || !validSessionId(op.key)) {
					return refuse(refusedError(MISSING_SESSION_MESSAGE));
				}
				if (ledger._tag === 'Selected' && ledger.retired.has(op.key)) {
					return refuse(refusedError(TRANSFERRED_MESSAGE));
				}
			}
			if (owner._tag === 'ResetFailed' && op._tag !== 'Activate') {
				return refuse(owner.error);
			}
			if (op._tag === 'Release' && (owner._tag === 'Person' || owner._tag === 'Manual')) {
				if (owner._tag === 'Manual') {
					draft.owner = { ...owner, returnTo: { _tag: 'Person' } };
				}
				draft.lastTurn = { _tag: 'Released', ...turnKey(op.turn) };
				return finish();
			}
			// SAFETY: FinishClose stops phase and owner together, and Moving was refused above.
			const from = owner as StableAuthority;
			draft.owner = { _tag: 'Moving', from, op, claim: nextClaim(owner.claim), phase: 'Draining' };
			if (op._tag === 'Activate') {
				if (remote._tag === 'Idle' || remote._tag === 'Gone') {
					draft.remote = { _tag: 'Waiting', clock: newClock(draft, grace) };
				} else if (
					(remote._tag === 'Waiting' || remote._tag === 'Binding' || remote._tag === 'Adopting') &&
					remote.clock.deadline < grace
				) {
					draft.remote = { ...remote, clock: Object.freeze({ ...remote.clock, deadline: grace }) };
				}
			}
			return finish();
		}
		case 'Apply':
		case 'Abort':
		case 'Arrive': {
			if (owner._tag !== 'Moving' || owner.claim !== event.claim) {
				return refuse(refusedError(STALE_MESSAGE));
			}
			const { op, claim, from } = owner;
			if (event._tag === 'Abort') {
				if (op._tag === 'Activate') {
					draft.owner = { _tag: 'ResetFailed', claim, error: event.error };
					draft.lastTurn = { _tag: 'Turn', ...turnKey(op.turn) };
				} else if (
					op._tag === 'SwitchMode' &&
					op.strategy._tag === 'Relaunch' &&
					op.strategy.commit._tag !== 'BeforeOldChildExit'
				) {
					return refuse(
						refusedError(`Mode switch failed after retiring previous browser: ${event.error.message}`)
					);
				} else {
					draft.owner = { ...from, claim };
				}
				return finish();
			}
			const inPhase = event._tag === 'Apply' ? 'Draining' : 'Applying';
			if (owner.phase !== inPhase) {
				return refuse(refusedError(STALE_MESSAGE));
			}
			if (
				shutdownBlocker(s, event._tag === 'Apply' && op._tag === 'SwitchMode' ? 'SwitchApply' : 'All')._tag !==
				'AuthorityMoving'
			) {
				return refuse(refusedError(PENDING_PROMPT_MESSAGE));
			}
			if (event._tag === 'Apply') {
				draft.owner = { ...owner, phase: 'Applying' };
				if (op._tag === 'Activate') {
					draft.ledger =
						ledger._tag === 'Shared'
							? { _tag: 'Shared', entry: FRESH_ENTRY }
							: selectLedgerKey(ledger, op.turn.session);
				}
				return finish();
			}
			if (
				op._tag === 'SwitchMode' &&
				op.strategy._tag === 'Relaunch' &&
				op.strategy.commit._tag !== 'NewChildLive'
			) {
				return refuse(refusedError('Replacement browser child is not live.'));
			}
			if (
				remote._tag !== 'Disabled' &&
				!(op._tag === 'Release' && remote._tag === 'Gone') &&
				!isRemoteAttached(remote, slot)
			) {
				return refuse(pageChangedError());
			}
			draft.owner = destinationAuthority(owner);
			switch (op._tag) {
				case 'SwitchMode':
					draft.display = op.targetMode;
					if (
						op.targetMode === 'Headed' &&
						ledger._tag === 'Unselected' &&
						op.attribution._tag === 'Session'
					) {
						draft.ledger = selectLedgerKey(ledger, op.attribution.id);
					}
					break;
				case 'Release':
					draft.lastTurn = { _tag: 'Released', ...turnKey(op.turn) };
					break;
				case 'Activate':
					draft.lastTurn = { _tag: 'Turn', ...turnKey(op.turn) };
					draft.holds = {
						_tag: 'Open',
						turn: turnKey(op.turn),
						version: 0,
						latestSeq: 0,
						closures: EMPTY_CLOSURES
					};
					break;
				case 'Transfer':
					if (ledger._tag !== 'Shared') {
						draft.ledger = selectLedgerKey(ledger, op.key);
					}
					break;
			}
			return finish();
		}
		case 'CommitOldChildRetiring':
		case 'ConfirmNewChildLive': {
			if (
				owner._tag !== 'Moving' ||
				owner.claim !== event.claim ||
				owner.phase !== 'Applying' ||
				owner.op._tag !== 'SwitchMode' ||
				owner.op.strategy._tag !== 'Relaunch'
			) {
				return SUPERSEDED;
			}
			const { commit } = owner.op.strategy;
			if (slot._tag !== 'Ready') {
				return refuse(pageChangedError());
			}
			let next: ReplacementCommitPhase;
			if (event._tag === 'CommitOldChildRetiring') {
				if (commit._tag !== 'BeforeOldChildExit') {
					return SUPERSEDED;
				}
				if (slot.document.url !== event.targetUrl) {
					return refuse(pageChangedError());
				}
				next = { _tag: 'OldChildRetiring', targetUrl: event.targetUrl };
				if (isOpenPrompt(work)) {
					forgetPrompt(work);
				}
			} else {
				if (commit._tag !== 'OldChildRetiring') {
					return SUPERSEDED;
				}
				next = { _tag: 'NewChildLive', targetUrl: commit.targetUrl };
			}
			draft.owner = { ...owner, op: { ...owner.op, strategy: { _tag: 'Relaunch', commit: next } } };
			return finish();
		}
		case 'Stop':
			draft.phase = { _tag: 'Closing', reason: event.reason, closeTask: event.closeTask };
			if (remote._tag !== 'Disabled') {
				draft.remote = { _tag: 'Idle' };
			}
			if (isOpenPrompt(work)) {
				forgetPrompt(work);
			}
			return finish();
		case 'ReplacementSettled':
			if (phase._tag !== 'Closing' || owner._tag !== 'Moving' || owner.claim !== event.claim) {
				return SUPERSEDED;
			}
			draft.owner = { ...owner.from, claim: owner.claim };
			return finish();
		case 'FinishClose':
			if (phase._tag !== 'Closing' || shutdownBlocker(s)._tag !== 'Drained') {
				return SUPERSEDED;
			}
			draft.phase = { _tag: 'Stopped', reason: phase.reason, closeResult: event.result };
			draft.owner = { _tag: 'Stopped', reason: phase.reason, claim: nextClaim(owner.claim) };
			return finish();
		case 'AckClosures': {
			const holds = holdsFor(s, event.turn);
			const first = firstClosure(holds);
			if (holds._tag === 'None' || first._tag === 'None' || first.receipt.seq > event.through) {
				return SUPERSEDED;
			}
			const closures = Object.freeze(holds.closures.filter((receipt) => receipt.seq > event.through));
			draft.holds = { ...holds, closures };
			return finish();
		}
		case 'Admit': {
			const { job } = event;
			if (job.epoch !== owner.claim) {
				return refuse(refusedError(STALE_MESSAGE));
			}
			if (job.by === 'agent' && activeHoldOf(owner)._tag === 'Held') {
				return refuse(refusedError(USER_CONTROLLING_OUTPUT));
			}
			const activity =
				job.by !== 'agent' && job.access === 'Resolve'
					? 'Settlement'
					: job.by === 'person'
						? 'Interaction'
						: 'Automation';
			const failed = admissionError(s, activity);
			if (failed._tag === 'Error') {
				return refuse(failed.error);
			}
			if (work._tag === 'Idle' && job.access !== 'Resolve' && s.pendingDispatches.size === 0) {
				draft.work = { _tag: 'Running', job };
			} else if (work._tag === 'Prompted' && isResolverOf(job, work.opening.openingId)) {
				draft.work = { ...work, jobs: [...work.jobs, job] };
			} else {
				return SUPERSEDED;
			}
			draft.executions = new Map(s.executions).set(job.jobId, UNDISPATCHED);
			if (ledger._tag === 'Unselected' && job.attribution._tag === 'Session') {
				draft.ledger = selectLedgerKey(ledger, job.attribution.id);
			}
			return finish();
		}
		case 'Dispatch':
		case 'FinishScript':
		case 'EscalatePrompt': {
			const { job } = event;
			if (confirmsBatchStep ? !workJobs(work).includes(job) : !canPrepare(s, job)) {
				return event._tag === 'Dispatch' ? refuse(refusedError(STALE_MESSAGE)) : SUPERSEDED;
			}
			const found = executionFor(s, job.jobId);
			if (found._tag === 'Absent') {
				return SUPERSEDED;
			}
			const execution = found.value;
			let next = execution;
			if (event._tag === 'Dispatch') {
				const { dispatch } = event;
				if (
					dispatch._tag === 'SetScriptLog' &&
					execution._tag === 'Script' &&
					dispatch.logs._tag !== 'Empty' &&
					Buffer.byteLength(dispatch.logs.block) > SCRIPT_MAX_LOG_BYTES
				) {
					return refuse(refusedError(`Script log exceeds ${SCRIPT_MAX_LOG_BYTES} bytes.`));
				}
				next = progressExecution(execution, dispatch);
			} else if (event._tag === 'FinishScript') {
				if (execution._tag !== 'Script') {
					return SUPERSEDED;
				}
				next = { _tag: 'ScriptFinalizing', prefix: event.prefix };
				presentOpenAgentPrompt(job, { _tag: 'AnyOpen' }, 'Initial', { _tag: 'Prefix', text: event.prefix });
			} else {
				if (execution._tag === 'Batch' && execution.promptHandling !== 'StopOnPrompt') {
					next = progressExecution(execution, { _tag: 'BatchPromptMode', mode: 'StopOnPrompt' });
				}
				presentOpenAgentPrompt(job, event.target, event.kind, NO_PREFIX);
				if (next === execution && directives.length === 0) {
					return SUPERSEDED;
				}
			}
			if (next !== execution) {
				draft.executions = new Map(s.executions).set(job.jobId, next);
			}
			return finish();
		}
		case 'ForgetExecution': {
			if (executionFor(s, event.jobId)._tag === 'Absent') {
				return SUPERSEDED;
			}
			draft.executions = without(s.executions, event.jobId);
			return finish();
		}
		case 'OpenPrompt': {
			const { prompt } = event;
			if (work._tag === 'Prompted' && samePrompt(work.opening.prompt, prompt)) {
				return SUPERSEDED;
			}
			if (
				!inDocument(slot, prompt.generation) ||
				ledgerEntry(ledger)._tag === 'Publishing' ||
				(isOpenPrompt(work) && work.opening.prompt.generation === prompt.generation)
			) {
				return SUPERSEDED;
			}
			const actor = promptActor(work);
			const opening: PromptOpeningRecord = {
				openingId: ++draft.serial,
				prompt,
				by: promptParty(s),
				epoch: actor._tag === 'Actor' ? actor.epoch : publishedAuthority(owner).claim,
				response: { _tag: 'Open' }
			};
			draft.work = {
				_tag: 'Prompted',
				opening,
				jobs: workJobs(work),
				completed: work._tag === 'Prompted' ? work.completed : []
			};
			presentNewPrompt(opening, actor);
			return finish({ _tag: 'Opened', openingId: opening.openingId });
		}
		case 'Resolve': {
			const { resolver, openingId, nextPrompt } = event;
			if (owner.claim !== resolver.epoch) {
				return refuse(refusedError(STALE_MESSAGE));
			}
			if (!isOpenPrompt(work) || work.opening.openingId !== openingId) {
				return refuse(refusedError(NO_PROMPT_MESSAGE));
			}
			const jobs = resolveJobs(work, resolver);
			if (jobs.isErr()) {
				return refuse(jobs.error);
			}
			const response: PendingDispatchRecord = { _tag: 'Dispatching', resolver, epoch: work.opening.epoch };
			draft.work = { ...work, jobs: jobs.value, opening: { ...work.opening, response } };
			draft.pendingDispatches = new Map(s.pendingDispatches).set(openingId, response);
			if (nextPrompt._tag === 'Set') {
				const found = executionFor(s, resolver.jobId);
				if (found._tag === 'Present' && found.value._tag === 'Batch') {
					draft.executions = new Map(s.executions).set(
						resolver.jobId,
						progressExecution(found.value, { _tag: 'BatchPromptMode', mode: nextPrompt.mode })
					);
				}
			}
			return finish();
		}
		case 'Answered': {
			const { openingId, resolverId, outcome } = event;
			const pending = presence(s.pendingDispatches, openingId);
			if (pending._tag !== 'Present' || pending.value.resolver.jobId !== resolverId) {
				return SUPERSEDED;
			}
			draft.pendingDispatches = without(s.pendingDispatches, openingId);
			if (work._tag === 'Prompted' && work.opening.response === pending.value) {
				draft.work =
					outcome._tag === 'NotDispatched' && phase._tag === 'Active'
						? { ...work, opening: { ...work.opening, response: { _tag: 'Open' } } }
						: drainingWork(work.jobs);
			}
			if (
				outcome._tag === 'Consumed' &&
				pending.value.resolver.by === 'agent' &&
				ledger._tag !== 'Unselected' &&
				ledger.entry._tag === 'Open' &&
				matchesLedger(ledger, pending.value.resolver.attribution)
			) {
				increment(ledger, ledger.entry, 'actions');
			}
			return finish();
		}
		case 'RetirePrompt':
			if (work._tag !== 'Prompted' || !samePrompt(work.opening.prompt, event.prompt)) {
				return SUPERSEDED;
			}
			forgetPrompt(work);
			return finish();
		case 'Document': {
			const grant = installedGrantOf(remote);
			if (
				grant._tag === 'Installed' &&
				!(slot._tag === 'Ready' && sameDocumentGrant(slot.document.grant, grant.grant))
			) {
				draft.remote = { _tag: 'Waiting', clock: demandClock(draft, grace) };
			}
			if (work._tag === 'Prompted' && !inDocument(slot, work.opening.prompt.generation)) {
				forgetPrompt(work);
			}
			return draft.work !== work || draft.remote !== remote ? finish() : SUPERSEDED;
		}
		case 'Exit': {
			const jobs = workJobs(work);
			const remaining = jobs.filter((job) => job !== event.job);
			if (remaining.length === jobs.length) {
				return SUPERSEDED;
			}
			draft.work =
				work._tag !== 'Prompted'
					? drainingWork(remaining)
					: {
							...work,
							jobs: remaining,
							completed: isResolverOf(event.job, work.opening.openingId)
								? work.completed
								: [...work.completed, event.exit]
						};
			return finish();
		}
		case 'Deliver': {
			const { recipient, content } = event;
			const refused = deliveryRefusal(s, recipient);
			if (refused._tag === 'Error') {
				return refuse(refused.error);
			}
			if (content._tag === 'InitialScreenshot') {
				if (owner._tag !== 'Driving' || owner.start !== 'Observing' || work._tag !== 'Idle') {
					return refuse(refusedError(STALE_MESSAGE));
				}
				if (
					!holdsSample(slot, content.document) ||
					(remote._tag !== 'Disabled' && !isRemoteAttached(remote, slot))
				) {
					return refuse(pageChangedError());
				}
				draft.owner = { ...owner, start: 'Ready' };
			}
			if (
				content._tag === 'Prompt' &&
				(work._tag !== 'Prompted' ||
					work.opening.openingId !== content.openingId ||
					!inDocument(slot, work.opening.prompt.generation))
			) {
				return SUPERSEDED;
			}
			if (
				content._tag === 'Text' ||
				content._tag === 'Prompt' ||
				(content._tag === 'TextObservation' && s.config.recordingMode === 'RecordsBrowser')
			) {
				return finish();
			}
			return tally('observations');
		}
		case 'Reserve': {
			if (!canPrepare(s, event.job)) {
				return SUPERSEDED;
			}
			const result = tally(event.counter);
			return result._tag === 'Accepted' && result.count > event.limit ? refuse(event.error) : result;
		}
		case 'ChargeAction':
			return canPrepare(s, event.job) ? tally('actions') : SUPERSEDED;
		case 'Publish': {
			const { job, product } = event;
			if (
				!canPrepare(s, job) ||
				job.access !== 'Commit' ||
				work._tag !== 'Running' ||
				ledger._tag === 'Unselected'
			) {
				return refuse(refusedError(STALE_MESSAGE));
			}
			if (ledger.entry._tag !== 'Open') {
				return refuse(refusedError(SUBMITTED_MESSAGE));
			}
			const { identity, document } = product;
			if (
				identity.jobId !== job.jobId ||
				identity.epoch !== job.epoch ||
				!sameAttribution(identity.attribution, job.attribution) ||
				!matchesLedger(ledger, job.attribution) ||
				!sameCounters(ledger.entry.counters, product.counters)
			) {
				return refuse(refusedError(STALE_MESSAGE));
			}
			if (
				!holdsSample(slot, document) ||
				(remote._tag !== 'Disabled' &&
					(document.grant._tag !== 'Remote' || grantStatus(remote, document.grant) !== 'Active'))
			) {
				return refuse(pageChangedError());
			}
			draft.ledger = {
				...ledger,
				entry: { _tag: 'Publishing', counters: ledger.entry.counters, product }
			};
			return finish();
		}
		case 'PublicationSettled': {
			const { jobId, productId, outcome } = event;
			if (
				ledger._tag === 'Unselected' ||
				ledger.entry._tag !== 'Publishing' ||
				ledger.entry.product.identity.jobId !== jobId ||
				ledger.entry.product.productId !== productId
			) {
				return SUPERSEDED;
			}
			const { counters, product } = ledger.entry;
			draft.ledger = {
				...ledger,
				entry:
					outcome._tag === 'Committed'
						? { _tag: 'Committed', counters, status: product.identity.status }
						: { _tag: 'Failed', counters, error: outcome.error }
			};
			return finish();
		}
	}
}
