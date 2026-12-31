import { Result } from 'better-result';
import { Cause, Context, Effect, Exit, Layer, Option, Queue, Scope, Sink, Stream } from 'effect';

import type { CastConsumerLease, CastReadiness, CastSelection, ViewerSize } from '../core/cast.ts';
import { createCleanupStack, reportCleanupError, reporterFor } from '../core/cleanup.ts';
import type { CleanupReporter } from '../core/cleanup.ts';
import type {
	CallOptions,
	CompletionDescriptor,
	CompletionPolicyInput,
	CredentialPolicy,
	DisplayMode,
	HostSettlementBudget,
	ObservationSlot,
	PreparedEvidenceToken,
	PrepareEvidenceInput,
	PublishedEvidenceReply,
	RecoveryUrlPolicy,
	SecretContext,
	SourceConstantPolicy,
	UploadPolicy,
	UploadStaging,
	ValidatedUploadFile
} from '../core/config.ts';
import { PKG_NAME } from '../core/constants.ts';
import type {
	AppTargetHost,
	AppTargetSpec,
	AppTargetState,
	BrowserSession,
	DoneReply,
	DriveInput,
	DriveResult,
	HandBackObservation,
	HoldWatchResult,
	HostControl,
	IdleFenceResult,
	PersonNavigation,
	RemoteDemand,
	RetargetResult,
	SavedSiteStatePayload,
	SessionReply,
	ViewerDirectFiles,
	ViewerPersonInput,
	ViewOpenResult
} from '../core/control.ts';
import type {
	AcquiredBrowser,
	CursorEvent,
	DocumentLease,
	DriverAcquireContext,
	DriverCapabilities,
	DriverSessionSource,
	PublicOwnershipMetadata
} from '../core/driver.ts';
import {
	abortedError,
	abortedFrom,
	attachAcquisitionCleanup,
	extractCleanupFailure,
	hostDefect,
	HostDefectError,
	NONE_CLEANUP,
	refusedError
} from '../core/errors.ts';
import type {
	AbortedError,
	AcquireError,
	AcquisitionFailedError,
	BrowserError,
	CallError,
	CleanupFailedError,
	DriverError,
	MoveError,
	RefusedError,
	StoppedError
} from '../core/errors.ts';
import type { ChooserView, RememberedRoute } from '../core/page.ts';
import type { JournalEvent } from '../core/privacy.ts';
import type { ScriptRuntimeSelection } from '../core/script-runtime.ts';
import type {
	ControlSnapshot,
	DocumentGrant,
	DocumentId,
	DocumentIdentity,
	HoldAnswer,
	HostTurn,
	OwnerId,
	PageSlotView,
	PromptDecision,
	PromptIdentity,
	RemoteSurfaceEvent,
	SavedSiteState,
	SessionCounters
} from '../core/session-machine.ts';
import type { SessionHooks, SessionOptions, SessionSource } from '../core/session-plan.ts';
import { asSignal, createStateCell } from '../core/signal.ts';
import type { BrowserActInput, BrowserReadInput, BrowserScriptInput, ToolPlan } from '../core/tool-schema.ts';
import { createSession } from '../session.ts';
import type { DownloadLookupMode, DownloadView } from '../shared/browser-semantics.ts';

export type EffectCallOptions = Omit<CallOptions, 'signal'>;
export type { SessionHooks };

type Typed<E> = Exclude<E, HostDefectError>;

export interface EffectCastLease {
	readonly frames: Stream.Stream<CastSelection>;
	readonly ready: Effect.Effect<CastReadiness, Typed<DriverError>>;
	readonly latest: Effect.Effect<CastSelection>;
	readonly flush: Effect.Effect<CastSelection, Typed<DriverError>>;
}

export interface EffectHostControl {
	readonly current: Effect.Effect<ControlSnapshot>;
	readonly changes: Stream.Stream<ControlSnapshot>;
	readonly remoteDemand: Stream.Stream<RemoteDemand>;
	drive(input: DriveInput): Effect.Effect<DriveResult, Typed<CallError>>;
	take(reason: string, expected: OwnerId): Effect.Effect<void, Typed<CallError>>;
	closeHold(id: string, answer: HoldAnswer): Effect.Effect<'Closed' | 'NotWaiting', Typed<CallError>>;
	watch(
		turn: HostTurn,
		version: number,
		ackSeq: number
	): Effect.Effect<HoldWatchResult, StoppedError | AbortedError | RefusedError>;
	fenceIdle(turn: HostTurn, ackSeq: number): Effect.Effect<IdleFenceResult, Typed<CallError>>;
	observeHandBack(turn: HostTurn, seq: number): Effect.Effect<HandBackObservation, Typed<CallError>>;
	answerPrompt(prompt: PromptIdentity, decision: PromptDecision): Effect.Effect<void, Typed<CallError>>;
	dismissBlockingPrompt(holdId: string): Effect.Effect<void>;
	visit(
		url: { readonly _tag: 'Remembered' } | { readonly _tag: 'Explicit'; readonly url: string }
	): Effect.Effect<string, Typed<CallError>>;
	readonly reload: Effect.Effect<void, Typed<CallError>>;
	readonly startReloadOnAttach: Effect.Effect<void, never, Scope.Scope>;
	retarget(
		url: string,
		publicUrl: { readonly _tag: 'None' } | { readonly _tag: 'Explicit'; readonly url: string }
	): Effect.Effect<RetargetResult, Typed<CallError>>;
	view(input: {
		readonly path: { readonly _tag: 'Current' } | { readonly _tag: 'Explicit'; readonly path: string };
		readonly scrollTo: { readonly _tag: 'None' } | { readonly _tag: 'Text'; readonly text: string };
		readonly patient: boolean;
	}): Effect.Effect<ViewOpenResult, Typed<CallError>>;
	readonly look: Effect.Effect<DoneReply, Typed<MoveError>>;
	readonly snapshot: Effect.Effect<DoneReply, Typed<MoveError>>;
	readonly captureSiteState: Effect.Effect<SavedSiteState, Typed<MoveError>>;
	readonly problem: Effect.Effect<string, Typed<MoveError>>;
	readonly rememberedRoute: Effect.Effect<RememberedRoute>;
	restore(state: SavedSiteStatePayload): Effect.Effect<void, Typed<CallError>>;
	readonly clearDiagnostics: Effect.Effect<void>;
	personInput(
		generation: DocumentId,
		owner: OwnerId,
		input: ViewerPersonInput
	): Effect.Effect<void, Typed<CallError>>;
	personNavigate(
		generation: DocumentId,
		owner: OwnerId,
		intent: PersonNavigation
	): Effect.Effect<void, Typed<CallError>>;
	readonly choosers: Stream.Stream<ChooserView>;
	hoverIcon(generation: DocumentId, x: number, y: number): Effect.Effect<string, Typed<MoveError>>;
	applyViewerFiles(
		generation: DocumentId,
		owner: OwnerId,
		dest: ViewerDirectFiles,
		rawPaths: readonly string[]
	): Effect.Effect<void, Typed<CallError>>;
	chooseFiles(
		generation: DocumentId,
		owner: OwnerId,
		chooserId: number,
		rawPaths: readonly string[]
	): Effect.Effect<void, Typed<CallError>>;
	readClipboardTemporary(generation: DocumentId, owner: OwnerId): Effect.Effect<string, Typed<CallError>>;
	reportRemoteEvent(event: RemoteSurfaceEvent): Effect.Effect<'Applied' | 'Superseded'>;
	adoptRemoteDocument(
		grant: Extract<DocumentGrant, { readonly _tag: 'Remote' }>,
		acquireLease: Effect.Effect<DocumentLease, DriverError, Scope.Scope>
	): Effect.Effect<DocumentIdentity, Typed<MoveError>>;
	readonly acquireRecording: Effect.Effect<EffectCastLease, never, Scope.Scope>;
	acquireViewer(sizes: Stream.Stream<ViewerSize>): Effect.Effect<EffectCastLease, RefusedError, Scope.Scope>;
}

export interface EffectAppTargetHost<R = never> {
	readonly currentAndChanges: Stream.Stream<AppTargetState, never, R>;
	retarget(
		url: string,
		publicUrl: { readonly _tag: 'None' } | { readonly _tag: 'Explicit'; readonly url: string },
		awaitTarget: (spec: AppTargetSpec) => Effect.Effect<void, Typed<MoveError>>
	): Effect.Effect<{ readonly previous: AppTargetSpec; readonly target: AppTargetSpec }, MoveError, R>;
	publicUrl(url: string): string;
	publicText(text: string): string;
}

export interface EffectCompletionContract<R = never> {
	readonly descriptor: Omit<CompletionDescriptor, 'recordingMode'>;
	readonly settlement: HostSettlementBudget;
	readonly evidenceIo:
		| { readonly _tag: 'None' }
		| {
				readonly _tag: 'Tracked';
				readonly saveObservation: (
					slot: ObservationSlot,
					bytes: Uint8Array
				) => Effect.Effect<void, RefusedError, R>;
				readonly clearEvidence: Effect.Effect<void, RefusedError, R>;
		  };
	readonly prepareEvidence: (input: PrepareEvidenceInput) => Effect.Effect<PreparedEvidenceToken, RefusedError, R>;
	readonly publishEvidence: (token: PreparedEvidenceToken) => Effect.Effect<PublishedEvidenceReply, RefusedError, R>;
}

export interface EffectHostDriverSource<R = never> {
	readonly _tag: 'EffectDriver';
	readonly declared: DriverCapabilities;
	acquire(ctx: DriverAcquireContext): Effect.Effect<AcquiredBrowser, AcquireError, Scope.Scope | R>;
}

export interface EffectSessionOptions<R = never> extends Omit<
	SessionOptions,
	| 'signal'
	| 'source'
	| 'appTarget'
	| 'completion'
	| 'credentials'
	| 'sourceConstants'
	| 'uploads'
	| 'recoveryUrl'
	| 'hooks'
> {
	readonly source: SessionSource | EffectHostDriverSource<R>;
	readonly appTarget:
		| { readonly _tag: 'StaticWeb' }
		| { readonly _tag: 'Host'; readonly host: EffectAppTargetHost<R> };
	readonly completion:
		| { readonly _tag: 'Disabled' }
		| { readonly _tag: 'Enabled'; readonly contract: EffectCompletionContract<R> };
	readonly credentials:
		| CredentialPolicy
		| { readonly _tag: 'EffectSecret'; resolve(ctx: SecretContext): Effect.Effect<string, RefusedError, R> };
	readonly sourceConstants:
		| SourceConstantPolicy
		| {
				readonly _tag: 'EffectSource';
				resolve(path: string, name: string): Effect.Effect<string, RefusedError, R>;
		  };
	readonly uploads:
		| UploadPolicy
		| {
				readonly _tag: 'EffectUpload';
				readonly staging?: UploadStaging;
				validate(path: string): Effect.Effect<ValidatedUploadFile, RefusedError, R>;
		  };
	readonly recoveryUrl:
		| RecoveryUrlPolicy
		| { readonly _tag: 'EffectRecovery'; resolve(url: string): Effect.Effect<string, RefusedError, R> };
	readonly hooks: SessionHooks;
}

export interface EffectBrowserSession {
	readonly plan: ToolPlan;
	readonly ownership: Effect.Effect<PublicOwnershipMetadata, StoppedError | RefusedError>;
	readonly scriptRuntime: ScriptRuntimeSelection;
	readonly host: EffectHostControl;
	dispatch<Raw>(tool: string, rawInput: Raw, opts?: EffectCallOptions): Effect.Effect<SessionReply, Typed<CallError>>;
	act(input: BrowserActInput, opts?: EffectCallOptions): Effect.Effect<SessionReply, Typed<CallError>>;
	read(input: BrowserReadInput, opts?: EffectCallOptions): Effect.Effect<SessionReply, Typed<CallError>>;
	script(input: BrowserScriptInput, opts?: EffectCallOptions): Effect.Effect<SessionReply, Typed<CallError>>;
	relaunchMode(mode: DisplayMode, opts?: EffectCallOptions): Effect.Effect<SessionReply, Typed<CallError>>;
	registerSecret(value: string): Effect.Effect<void>;
	readonly counters: Effect.Effect<SessionCounters>;
	downloads(mode: DownloadLookupMode): Effect.Effect<readonly DownloadView[], AbortedError>;
	readonly journal: Stream.Stream<JournalEvent>;
	readonly slots: Stream.Stream<PageSlotView>;
	readonly cursor: Stream.Stream<CursorEvent>;
	close(reason?: string): Effect.Effect<void, CleanupFailedError>;
}

export type LateDisposer<A> =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Dispose'; readonly fn: (value: A) => Promise<Result<void, CleanupFailedError>> };

type LateDefectState = { readonly _tag: 'None' } | { readonly _tag: 'Died'; readonly defect: unknown };

type Release = () => Promise<Result<void, CleanupFailedError>>;

function isTyped<E extends BrowserError>(error: E): error is Typed<E> {
	return error._tag !== 'HostDefect';
}

function fromResult<A, E extends BrowserError>(result: Result<A, E>): Effect.Effect<A, Typed<E>> {
	if (result.isOk()) {
		return Effect.succeed(result.value);
	}
	const { error } = result;
	return isTyped(error) ? Effect.fail(error) : Effect.die(error);
}

export function fromCoreTask<A, E extends BrowserError>(
	start: (signal: AbortSignal) => Promise<Result<A, E>>,
	onLateSuccess: LateDisposer<A>,
	reporter: CleanupReporter
): Effect.Effect<A, Typed<E>> {
	return Effect.callback<A, Typed<E>>((resume, signal) => {
		let lateDefect: LateDefectState = { _tag: 'None' };
		const done = start(signal).then(
			async (result) => {
				if (!signal.aborted) {
					resume(fromResult(result));
					return;
				}
				if (result.isOk()) {
					if (onLateSuccess._tag === 'Dispose') {
						const disposed = await onLateSuccess.fn(result.value);
						if (disposed.isErr()) {
							reportCleanupError(reporter, disposed.error);
						}
					}
					return;
				}
				const cleanup = extractCleanupFailure(result.error);
				if (cleanup._tag === 'Failed') {
					reportCleanupError(reporter, cleanup.error);
				}
			},
			(defect) => {
				if (signal.aborted) {
					lateDefect = { _tag: 'Died', defect };
				} else {
					resume(Effect.die(defect));
				}
			}
		);
		return Effect.promise(() => done).pipe(
			Effect.andThen(() => (lateDefect._tag === 'Died' ? Effect.die(lateDefect.defect) : Effect.void))
		);
	});
}

// EDGE_CASE: `Cause.squash` returns only one part of a composite cause, so a composite is kept as text.
function defectOf(cause: Cause.Cause<unknown>) {
	const defect = cause.reasons.length === 1 ? Cause.squash(cause) : Cause.pretty(cause);
	return defect instanceof HostDefectError ? defect : hostDefect(defect);
}

function outcomeOf<A, E>(exit: Exit.Exit<A, E>): Result<A, E | HostDefectError | AbortedError> {
	if (Exit.isSuccess(exit)) {
		return Result.ok(exit.value);
	}
	if (Cause.hasDies(exit.cause)) {
		return Result.err(defectOf(exit.cause));
	}
	const failure = Cause.findErrorOption(exit.cause);
	return Result.err(
		Option.isSome(failure)
			? failure.value
			: abortedError('Rpc', 'Host Effect interrupted.', NONE_CLEANUP, Cause.squash(exit.cause))
	);
}

function createReverseEffectBridge<R>(services: Context.Context<R>, reporter: CleanupReporter) {
	const runExit = Effect.runPromiseExitWith(services);

	async function runCancellable<A, E extends BrowserError>(
		operation: Effect.Effect<A, E, R>,
		signal: AbortSignal
	): Promise<Result<A, E | HostDefectError | AbortedError>> {
		return signal.aborted
			? Result.err(abortedFrom('Rpc', signal.reason))
			: outcomeOf(await runExit(operation, { signal }));
	}

	async function runHost<A>(
		operation: Effect.Effect<A, RefusedError, R>,
		signal: AbortSignal
	): Promise<Result<A, RefusedError>> {
		const result = await runCancellable(operation, signal);
		if (result.isOk()) {
			return Result.ok(result.value);
		}
		if (result.error._tag === 'Refused') {
			return Result.err(result.error);
		}
		// EDGE_CASE: A defect or host interruption is not a refusal; the core's host boundary receives it as a throw.
		throw result.error;
	}

	async function acquireScopedResource<A, V, E extends BrowserError>(
		acquire: Effect.Effect<A, E, Scope.Scope | R>,
		signal: AbortSignal,
		dispose: (value: A) => Promise<Result<void, CleanupFailedError>>,
		publish: (value: A, release: Release) => V
	): Promise<Result<V, E | HostDefectError | AbortedError | AcquisitionFailedError>> {
		if (signal.aborted) {
			return Result.err(abortedFrom('Rpc', signal.reason));
		}
		const scope = Scope.makeUnsafe();
		const stack = createCleanupStack(reporter);
		let scopeExit: Exit.Exit<unknown, unknown> = Exit.void;
		stack.defer('close host acquisition scope', async function closeScope() {
			const closed = await runExit(Scope.close(scope, scopeExit));
			return Exit.isSuccess(closed) ? Result.ok() : Result.err(defectOf(closed.cause));
		});
		const exit = await runExit(
			Scope.provide(acquire, scope).pipe(
				Effect.tap((value) =>
					Effect.sync(() => {
						stack.defer('dispose host resource', () => dispose(value));
					})
				)
			),
			{ signal }
		);
		const outcome = outcomeOf(exit);
		if (outcome.isOk() && !signal.aborted) {
			return Result.ok(publish(outcome.value, () => stack.close()));
		}
		// EDGE_CASE: An abort after a successful acquire still closes the host scope as interrupted.
		scopeExit = Exit.isFailure(exit) ? exit : Exit.interrupt();
		const cause = outcome.isErr() ? outcome.error : abortedFrom('Rpc', signal.reason);
		return Result.err(attachAcquisitionCleanup(cause, await stack.close()));
	}

	return { runCancellable, runHost, acquireScopedResource };
}

type ReverseBridge<R> = ReturnType<typeof createReverseEffectBridge<R>>;

function subscriptionStream<T>(
	subscribe: (listener: (value: T) => void) => () => void,
	strategy: 'sliding' | 'dropping' = 'sliding',
	bufferSize = 1
): Stream.Stream<T> {
	return Stream.callback<T>(
		(queue) =>
			Effect.acquireRelease(
				Effect.sync(() =>
					subscribe((value) => {
						Queue.offerUnsafe(queue, value);
					})
				),
				(unsubscribe) => Effect.sync(unsubscribe)
			),
		{ strategy, bufferSize }
	);
}

function coreDriver<R>(source: EffectHostDriverSource<R>, bridge: ReverseBridge<R>): DriverSessionSource {
	return {
		_tag: 'Driver',
		declared: source.declared,
		acquire(ctx) {
			return bridge.acquireScopedResource(
				source.acquire(ctx),
				ctx.signal,
				(browser) => browser.close(),
				({ binding, ownership, replacement }, close): AcquiredBrowser => ({
					binding,
					ownership,
					replacement,
					close
				})
			);
		}
	};
}

function coreAppTarget<R>(host: EffectAppTargetHost<R>, bridge: ReverseBridge<R>) {
	return Effect.gen(function* () {
		const [initial, changes] = yield* Stream.peel(host.currentAndChanges, Sink.head<AppTargetState>());
		if (Option.isNone(initial)) {
			return yield* Effect.die(new Error('The app target stream ended before its first state.'));
		}
		const cell = createStateCell(initial.value);
		yield* Stream.runForEach(changes, (state) =>
			Effect.sync(() => {
				cell.set(state);
			})
		).pipe(
			Effect.tapDefect((defect) => Effect.logError('The app target stream failed', defect)),
			Effect.forkScoped
		);
		const target: AppTargetHost = {
			current: cell.get.bind(cell),
			subscribe: cell.subscribe.bind(cell),
			retarget(url, publicUrl, awaitTarget, signal) {
				return bridge.runCancellable(
					host.retarget(url, publicUrl, (spec) =>
						Effect.promise(() => awaitTarget(spec)).pipe(Effect.flatMap(fromResult))
					),
					signal
				);
			},
			publicUrl: (url) => host.publicUrl(url),
			publicText: (text) => host.publicText(text)
		};
		return target;
	});
}

function coreCompletion<R>(
	completion: EffectSessionOptions<R>['completion'],
	bridge: ReverseBridge<R>
): CompletionPolicyInput {
	if (completion._tag === 'Disabled') {
		return completion;
	}
	const { contract } = completion;
	const { evidenceIo } = contract;
	return {
		_tag: 'Enabled',
		contract: {
			...contract.descriptor,
			settlement: contract.settlement,
			evidenceIo:
				evidenceIo._tag === 'None'
					? evidenceIo
					: {
							_tag: 'Tracked',
							saveObservation: (slot, bytes, signal) =>
								bridge.runHost(evidenceIo.saveObservation(slot, bytes), signal),
							clearEvidence: (signal) => bridge.runHost(evidenceIo.clearEvidence, signal)
						},
			prepareEvidence: (input, signal) => bridge.runHost(contract.prepareEvidence(input), signal),
			publishEvidence: (token, signal) => bridge.runHost(contract.publishEvidence(token), signal)
		}
	};
}

function coreSessionOptions<R>(options: EffectSessionOptions<R>, bridge: ReverseBridge<R>) {
	return Effect.gen(function* () {
		const { source, appTarget, completion, credentials, sourceConstants, uploads, recoveryUrl, ...plain } = options;
		const core: SessionOptions = {
			...plain,
			source: source._tag === 'EffectDriver' ? coreDriver(source, bridge) : source,
			completion: coreCompletion(completion, bridge),
			credentials:
				credentials._tag === 'EffectSecret'
					? {
							_tag: 'Host',
							resolveSecret: (ctx, signal) => bridge.runHost(credentials.resolve(ctx), signal)
						}
					: credentials,
			sourceConstants:
				sourceConstants._tag === 'EffectSource'
					? {
							_tag: 'Host',
							resolveSourceConstant: (path, name, signal) =>
								bridge.runHost(sourceConstants.resolve(path, name), signal)
						}
					: sourceConstants,
			uploads:
				uploads._tag === 'EffectUpload'
					? {
							_tag: 'Host',
							staging: uploads.staging,
							validate: (path, signal) => bridge.runHost(uploads.validate(path), signal)
						}
					: uploads,
			recoveryUrl:
				recoveryUrl._tag === 'EffectRecovery'
					? {
							_tag: 'Host',
							resolveRecoveryUrl: (url, signal) => bridge.runHost(recoveryUrl.resolve(url), signal)
						}
					: recoveryUrl
		};
		return appTarget._tag === 'StaticWeb'
			? core
			: { ...core, appTarget: yield* coreAppTarget(appTarget.host, bridge) };
	});
}

type Lift = <A, E extends BrowserError>(
	start: (signal: AbortSignal) => Promise<Result<A, E>>
) => Effect.Effect<A, Typed<E>>;

function castLease(lease: CastConsumerLease, lift: Lift): EffectCastLease {
	return {
		frames: subscriptionStream((listener) => lease.subscribeFrames(listener)),
		ready: lift((signal) => lease.ready(signal)),
		latest: Effect.sync(() => lease.latest()),
		flush: lift((signal) => lease.flush(asSignal(signal)))
	};
}

function scopedLease<L extends CastConsumerLease>(acquire: () => L): Effect.Effect<L, never, Scope.Scope> {
	// EDGE_CASE: A failed stop stays with the cast, so only the session close reports it.
	return Effect.acquireRelease(Effect.sync(acquire), (lease) => Effect.promise(() => lease.release()));
}

function effectHost<R>(host: HostControl, bridge: ReverseBridge<R>, lift: Lift): EffectHostControl {
	return {
		current: Effect.sync(() => host.current()),
		changes: subscriptionStream((listener) => host.subscribe(listener)),
		remoteDemand: subscriptionStream((listener) => host.subscribeRemoteDemand(listener)),
		drive: (input) => lift((signal) => host.drive(input, signal)),
		take: (reason, expected) => lift(() => host.take(reason, expected)),
		closeHold: (id, answer) => lift(() => host.closeHold(id, answer)),
		watch: (turn, version, ackSeq) => lift((signal) => host.watch(turn, version, ackSeq, signal)),
		fenceIdle: (turn, ackSeq) => lift(() => host.fenceIdle(turn, ackSeq)),
		observeHandBack: (turn, seq) => lift((signal) => host.observeHandBack(turn, seq, signal)),
		answerPrompt: (prompt, decision) => lift(() => host.answerPrompt(prompt, decision)),
		dismissBlockingPrompt: (holdId) =>
			lift(async (signal) => Result.ok(await host.dismissBlockingPrompt(holdId, signal))),
		visit: (url) => lift((signal) => host.visit(url, signal)),
		reload: lift((signal) => host.reload(signal)),
		startReloadOnAttach: Effect.acquireRelease(
			Effect.sync(() => host.startReloadOnAttach()),
			(stop) => Effect.sync(stop)
		).pipe(Effect.asVoid),
		retarget: (url, publicUrl) => lift((signal) => host.retarget(url, publicUrl, signal)),
		view: (input) => lift((signal) => host.view(input, signal)),
		look: lift((signal) => host.look(signal)),
		snapshot: lift((signal) => host.snapshot(signal)),
		captureSiteState: lift((signal) => host.captureSiteState(asSignal(signal))),
		problem: lift((signal) => host.problem(asSignal(signal))),
		rememberedRoute: Effect.sync(() => host.rememberedRoute()),
		restore: (state) => lift((signal) => host.restore(state, signal)),
		clearDiagnostics: Effect.sync(() => host.clearDiagnostics()),
		personInput: (generation, owner, input) => lift((signal) => host.personInput(generation, owner, input, signal)),
		personNavigate: (generation, owner, intent) =>
			lift((signal) => host.personNavigate(generation, owner, intent, signal)),
		choosers: subscriptionStream((listener) => host.subscribeChooser(listener)),
		hoverIcon: (generation, x, y) => lift((signal) => host.hoverIcon(generation, x, y, signal)),
		applyViewerFiles: (generation, owner, dest, rawPaths) =>
			lift((signal) => host.applyViewerFiles(generation, owner, dest, rawPaths, signal)),
		chooseFiles: (generation, owner, chooserId, rawPaths) =>
			lift((signal) => host.chooseFiles(generation, owner, chooserId, rawPaths, signal)),
		readClipboardTemporary: (generation, owner) =>
			lift((signal) => host.readClipboardTemporary(generation, owner, signal)),
		reportRemoteEvent: (event) => Effect.sync(() => host.reportRemoteEvent(event)),
		adoptRemoteDocument: (grant, acquireLease) =>
			lift((signal) =>
				host.adoptRemoteDocument(
					grant,
					(leaseSignal) =>
						bridge.acquireScopedResource(
							acquireLease,
							leaseSignal,
							(lease) => lease.dispose(),
							(lease, dispose): DocumentLease => ({
								id: lease.id,
								grant: lease.grant,
								driver: lease.driver,
								dispose
							})
						),
					signal
				)
			),
		acquireRecording: scopedLease(() => host.acquireRecordingCast()).pipe(
			Effect.map((lease) => castLease(lease, lift))
		),
		acquireViewer: (sizes) =>
			Effect.gen(function* () {
				const [initial, resizes] = yield* Stream.peel(sizes, Sink.head<ViewerSize>());
				if (Option.isNone(initial)) {
					return yield* Effect.fail(refusedError('The viewer size stream ended before its first size.'));
				}
				const lease = yield* scopedLease(() => host.acquireViewerCast(initial.value));
				yield* Stream.runForEach(resizes, (size) => Effect.sync(() => lease.setSize(size))).pipe(
					Effect.forkScoped
				);
				return castLease(lease, lift);
			})
	};
}

function effectSession<R>(
	session: BrowserSession,
	release: Effect.Effect<void>,
	bridge: ReverseBridge<R>,
	lift: Lift
): EffectBrowserSession {
	return {
		plan: session.plan,
		ownership: Effect.suspend(() => fromResult(session.ownership())),
		scriptRuntime: session.policy.scriptRuntime,
		host: effectHost(session.host, bridge, lift),
		dispatch: (tool, rawInput, opts) => lift((signal) => session.dispatch(tool, rawInput, { ...opts, signal })),
		act: (input, opts) => lift((signal) => session.act(input, { ...opts, signal })),
		read: (input, opts) => lift((signal) => session.read(input, { ...opts, signal })),
		script: (input, opts) => lift((signal) => session.script(input, { ...opts, signal })),
		relaunchMode: (mode, opts) => lift((signal) => session.relaunchMode(mode, { ...opts, signal })),
		registerSecret: (value) => Effect.sync(() => session.registerSecret(value)),
		counters: Effect.sync(() => session.counters()),
		downloads: (mode) => lift((signal) => session.downloads(mode, asSignal(signal))),
		journal: subscriptionStream((listener) => session.subscribeJournal(listener), 'dropping', 1024),
		slots: subscriptionStream((listener) => session.subscribeSlot(listener)),
		cursor: subscriptionStream((listener) => session.subscribeCursor(listener), 'sliding', 16),
		// EDGE_CASE: An interrupted close still joins the teardown; the session's owner reports its failure.
		close: (reason) =>
			Effect.uninterruptible(
				Effect.promise(() => session.close(reason)).pipe(
					Effect.tap(() => release),
					Effect.flatMap(fromResult)
				)
			)
	};
}

export function createSessionScoped<R = never>(
	options: EffectSessionOptions<R>
): Effect.Effect<EffectBrowserSession, Typed<AcquireError>, Scope.Scope | R> {
	return Effect.gen(function* () {
		const services = yield* Effect.context<R>();
		const reporter = reporterFor(options.hooks.onCleanupError);
		const bridge = createReverseEffectBridge(services, reporter);
		// EDGE_CASE: The session scope closes the session first, and only then ends its app target stream.
		const sessionScope = yield* Scope.fork(yield* Effect.scope);
		const session = yield* coreSessionOptions(options, bridge).pipe(
			Effect.flatMap((core) =>
				Effect.acquireRelease(
					fromCoreTask(
						(signal) => createSession({ ...core, signal }),
						{ _tag: 'Dispose', fn: (late) => late.close('interrupted-during-acquire') },
						reporter
					),
					(live) =>
						Effect.tryPromise({ try: () => live[Symbol.asyncDispose](), catch: (error) => error }).pipe(
							Effect.catch((error) => Effect.logWarning('Browser session cleanup failed', error))
						),
					{ interruptible: true }
				)
			),
			Scope.provide(sessionScope),
			Effect.onError((cause) => Scope.close(sessionScope, Exit.failCause(cause)))
		);
		// EDGE_CASE: A second close of a closing scope returns at once, so concurrent session closes join one release.
		const release = yield* Effect.cached(Scope.close(sessionScope, Exit.void));
		return effectSession(session, release, bridge, (start) => fromCoreTask(start, { _tag: 'None' }, reporter));
	});
}

export class BrowserSessionService extends Context.Service<BrowserSessionService, EffectBrowserSession>()(
	`${PKG_NAME}/BrowserSession`
) {}

export function browserSessionLayer<R = never>(
	options: EffectSessionOptions<R>
): Layer.Layer<BrowserSessionService, Typed<AcquireError>, Exclude<R, Scope.Scope>> {
	return Layer.effect(BrowserSessionService, createSessionScoped(options));
}
