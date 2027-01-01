import { Result } from 'better-result';

import {
	LEASE_RETIRE_TIMEOUT_MS,
	NAVIGATION_RESPONSE_TIMEOUT_MS,
	SETTLE_ACTION_BUDGET_MS,
	SETTLE_CANCEL_WAIT_MS,
	SETTLE_NAVIGATION_BUDGET_MS,
	SETTLE_QUIET_ACTION,
	SETTLE_QUIET_MICRO,
	SETTLE_QUIET_NAVIGATION
} from './constants.ts';
import type { AbortedError, CleanupStepFailure, DriverError } from './errors.ts';
import { cleanupOf, stoppedError, stoppedFrom, abortedFrom } from './errors.ts';
import { createEventPump, reportPrivateOperationFailure } from './privacy.ts';
import type { DocumentId, DocumentIdentity } from './session-machine.ts';
import type { WaitCancel } from './signal.ts';
import { NO_CANCEL, awaitBounded, boundedStep, createSubscriptionOwner, invokeObserver } from './signal.ts';

export type NavigationPhase = 'Committed' | 'Provisional';

export interface Activity {
	readonly at: number;
	readonly count: number;
	readonly revision: number;
	readonly uncertainty: number;
	readonly browserPending: number;
	readonly unattributed: number;
	readonly navigation: NavigationPhase;
}

export const EMPTY_ACTIVITY: Activity = Object.freeze({
	at: 0,
	count: 0,
	revision: 0,
	uncertainty: 0,
	browserPending: 0,
	unattributed: 0,
	navigation: 'Committed'
});

export type SettlePolicy =
	| { readonly _tag: 'Navigation' }
	| {
			readonly _tag: 'Action';
			readonly generation: DocumentId;
			readonly framePublication: number;
			readonly baseline: Activity;
	  };

export const NAVIGATION_SETTLE_POLICY: SettlePolicy = Object.freeze({ _tag: 'Navigation' });

export type SettleMode = { readonly _tag: 'Quiet' } | { readonly _tag: 'Change' };

export type QuietProfile = 'Action' | 'Micro';

export type StepSettle =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Navigation' }
	| { readonly _tag: 'Action' | 'Micro'; readonly policy: SettlePolicy };

export type SettleDeadline =
	| {
			readonly _tag: 'Action' | 'Landing';
			readonly at: number;
			readonly cap: number;
			readonly generation: DocumentId;
	  }
	| { readonly _tag: 'Navigating'; readonly at: number; readonly resumeAt: number; readonly generation: DocumentId }
	| { readonly _tag: 'Fixed'; readonly at: number };

export type SettleDocument =
	| { readonly _tag: 'NotReady' }
	| { readonly _tag: 'Ready'; readonly generation: DocumentId; readonly navigation: NavigationPhase };

export type DomQuietAfter =
	| { readonly _tag: 'Immediate' }
	| { readonly _tag: 'AfterRevision'; readonly revision: number };

export type DomQuietReply = { readonly _tag: 'Quiet'; readonly revision: number } | { readonly _tag: 'NotQuiet' };

export type DomQuietCall =
	| { readonly _tag: 'ProbeRevision' }
	| {
			readonly _tag: 'Wait';
			readonly ms: number;
			readonly after: DomQuietAfter;
			readonly limit: number;
			readonly earliest: number;
			readonly token: number;
	  };

export type CancelWaitCapability =
	| { readonly _tag: 'Unsupported' }
	| {
			readonly _tag: 'Supported';
			readonly send: (token: number) => Promise<Result<void, DriverError>>;
	  };

export type SettleSlot =
	| { readonly _tag: 'NotReady' }
	| {
			readonly _tag: 'Ready';
			readonly activeId: number;
			readonly document: DocumentIdentity;
			readonly activityNow: () => Activity;
			readonly subscribeActivity: (listener: (activity: Activity) => void) => () => void;
			readonly publish: () => Result<void, DriverError>;
			readonly startQuiet: (call: DomQuietCall, cancel: WaitCancel) => QuietOperation;
	  };

export interface QuietOperation {
	readonly token: number;
	readonly result: Promise<Result<DomQuietReply, DriverError>>;
	readonly physicallySettled: Promise<void>;
	readonly cancelWait: CancelWaitCapability;
	retireLease(): Promise<Result<void, DriverError>>;
}

export type SettleBlocker = 'none' | 'document' | 'requests' | 'DOM' | 'revision or DOM' | 'aborted' | 'displaced';

export interface SettleJournalRecord {
	readonly ms: number;
	readonly limit: number;
	readonly blocker: SettleBlocker;
	readonly inflight: number;
}

export type SettleOutcome =
	| { readonly _tag: 'Settled'; readonly result: 'changed'; readonly journal: SettleJournalRecord }
	| { readonly _tag: 'Elapsed'; readonly result: 'elapsed'; readonly journal: SettleJournalRecord }
	| { readonly _tag: 'Ended'; readonly result: 'elapsed'; readonly journal: SettleJournalRecord }
	| { readonly _tag: 'Aborted'; readonly error: AbortedError; readonly journal: SettleJournalRecord };

export interface SettleParams {
	readonly limitMs: number;
	readonly mode: SettleMode;
	readonly policy: SettlePolicy;
	readonly quietProfile: QuietProfile;
	readonly getSlot: () => SettleSlot;
	readonly subscribeSlot: (listener: (slot: SettleSlot) => void) => () => void;
	readonly subscribeEnded: (onEnded: () => void) => () => void;
	readonly nextToken: () => number;
	readonly onJournal: (record: SettleJournalRecord) => void;
	readonly cancelSignal: WaitCancel;
	readonly clock?: () => number;
}

export function normalizeDomQuietWire(raw: number | false): DomQuietReply {
	return raw === false ? { _tag: 'NotQuiet' } : { _tag: 'Quiet', revision: raw };
}

export function encodeDomQuietAfter(after: DomQuietAfter): number | false {
	return after._tag === 'Immediate' ? false : after.revision;
}

export function settleBudgetForStep(step: StepSettle):
	| { readonly _tag: 'Skip' }
	| {
			readonly _tag: 'Run';
			readonly limitMs: number;
			readonly policy: SettlePolicy;
			readonly profile: QuietProfile;
	  } {
	switch (step._tag) {
		case 'None':
			return { _tag: 'Skip' };
		case 'Micro':
		case 'Action':
			return { _tag: 'Run', limitMs: SETTLE_ACTION_BUDGET_MS, policy: step.policy, profile: step._tag };
		case 'Navigation':
			return {
				_tag: 'Run',
				limitMs: SETTLE_NAVIGATION_BUDGET_MS,
				policy: NAVIGATION_SETTLE_POLICY,
				profile: 'Action'
			};
	}
}

export function settleDeadlineTransition(state: SettleDeadline, doc: SettleDocument, now: number): SettleDeadline {
	if (state._tag === 'Fixed') {
		return state;
	}
	const cap = state._tag === 'Navigating' ? state.at : state.cap;
	const resumeAt = state._tag === 'Navigating' ? state.resumeAt : state.at;
	const { generation } = state;
	if (doc._tag === 'NotReady') {
		return state._tag === 'Landing' ? { _tag: 'Navigating', at: cap, resumeAt, generation } : state;
	}
	if (doc.generation !== generation) {
		const at = Math.min(cap, Math.max(resumeAt, now + SETTLE_NAVIGATION_BUDGET_MS));
		return doc.navigation === 'Provisional'
			? { _tag: 'Navigating', at: cap, resumeAt: at, generation: doc.generation }
			: { _tag: 'Action', at, cap, generation: doc.generation };
	}
	if (doc.navigation === 'Provisional') {
		return state._tag === 'Navigating' ? state : { _tag: 'Navigating', at: cap, resumeAt, generation };
	}
	if (state._tag !== 'Navigating') {
		return state;
	}
	// EDGE_CASE: A failed navigation commits its error page, and a commit its document, just after the old document reports it ended.
	const landing = now + SETTLE_QUIET_NAVIGATION.networkMs + SETTLE_QUIET_NAVIGATION.domMs;
	return { _tag: 'Landing', at: Math.min(cap, Math.max(resumeAt, landing)), cap, generation };
}

function settleDocument(slot: SettleSlot): SettleDocument {
	return slot._tag === 'Ready'
		? { _tag: 'Ready', generation: slot.document.generation, navigation: slot.activityNow().navigation }
		: slot;
}

export function isQuietUnchanged(policy: SettlePolicy, doc: DocumentIdentity, activity: Activity): boolean {
	return (
		policy._tag === 'Action' &&
		policy.generation === doc.generation &&
		policy.framePublication === doc.framePublication &&
		policy.baseline.count === 0 &&
		policy.baseline.browserPending === 0 &&
		policy.baseline.unattributed === 0 &&
		policy.baseline.navigation === 'Committed' &&
		activity.count === 0 &&
		activity.browserPending === 0 &&
		activity.unattributed === 0 &&
		activity.navigation === 'Committed' &&
		policy.baseline.revision === activity.revision &&
		policy.baseline.uncertainty === activity.uncertainty
	);
}

export function sameSettleSlot(a: SettleSlot, b: SettleSlot): boolean {
	return (
		(a._tag === 'NotReady' && b._tag === 'NotReady') ||
		(a._tag === 'Ready' &&
			b._tag === 'Ready' &&
			a.activeId === b.activeId &&
			a.document.framePublication === b.document.framePublication &&
			a.document.url === b.document.url)
	);
}

export function sameSettleActivity(policy: SettlePolicy, doc: DocumentIdentity, a: Activity, b: Activity): boolean {
	return (
		a.revision === b.revision &&
		(a.browserPending === 0) === (b.browserPending === 0) &&
		isQuietUnchanged(policy, doc, a) === isQuietUnchanged(policy, doc, b)
	);
}

type ChangeAnchor =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Baseline'; readonly activeId: number; readonly revision: number };

type FinalizeTrigger =
	| { readonly _tag: 'Settled' | 'Expired' | 'Displaced' }
	| { readonly _tag: 'Aborted'; readonly cause: unknown };

type RunState =
	| { readonly _tag: 'Priming' | 'Finalizing' | 'Finished' }
	| { readonly _tag: 'Running'; readonly anchor: ChangeAnchor };

type ReadySlot = Extract<SettleSlot, { _tag: 'Ready' }>;
type ObservedSlot =
	| { readonly _tag: 'NotReady' }
	| { readonly _tag: 'Attaching'; readonly slot: ReadySlot }
	| ({ readonly _tag: 'Observed' } & Attempt);
type FeedName = 'abort' | 'ended' | 'slot' | 'activity';

type Attempt = {
	readonly slot: ReadySlot;
	readonly activity: Activity;
};
type PendingQuiet = {
	readonly operation: QuietOperation;
	readonly attempt: Attempt;
	readonly physical: 'Pending' | 'Settled';
};
type Probe = PendingQuiet & {
	readonly _tag: 'Probe';
	readonly reply: { readonly _tag: 'Pending' } | { readonly _tag: 'Revision'; readonly revision: number };
};
type QuietState = { readonly _tag: 'Idle' } | (PendingQuiet & { readonly _tag: 'Wait' }) | Probe;

type RunEvent =
	| { readonly _tag: 'Start' | 'SubscribeEnded' | 'SubscribeSlot' | 'Primed' | 'Expired' }
	| { readonly _tag: 'Slot'; readonly slot: SettleSlot }
	| { readonly _tag: 'Activity'; readonly witness: () => void; readonly activity: Activity }
	| { readonly _tag: 'End' | 'Finish'; readonly trigger: FinalizeTrigger }
	| { readonly _tag: 'QuietReply'; readonly attempt: Attempt; readonly result: Result<DomQuietReply, DriverError> }
	| { readonly _tag: 'Physical' | 'PhysicalFailed' | 'VerifyQuiet'; readonly attempt: Attempt };

function detached() {}

const OUTCOME = {
	Settled: { _tag: 'Settled', result: 'changed' },
	Expired: { _tag: 'Elapsed', result: 'elapsed' },
	Displaced: { _tag: 'Ended', result: 'elapsed' }
} as const;

const NOT_READY = { _tag: 'NotReady' } as const;

// EDGE_CASE: Chromium holds every reply of a document whose navigation is pending.
function navigationHolds(slot: ReadySlot): boolean {
	return slot.activityNow().navigation === 'Provisional';
}

export async function runSettle(params: SettleParams): Promise<SettleOutcome> {
	const { policy, mode, cancelSignal } = params;
	const clock = params.clock ?? (() => performance.now());
	const started = clock();
	const at = started + params.limitMs;
	const base: SettleDeadline =
		policy._tag === 'Action'
			? {
					_tag: 'Action',
					at,
					cap: started + NAVIGATION_RESPONSE_TIMEOUT_MS + SETTLE_NAVIGATION_BUDGET_MS,
					generation: policy.generation
				}
			: { _tag: 'Fixed', at };
	let deadline = settleDeadlineTransition(base, settleDocument(params.getSlot()), started);

	const completion = Promise.withResolvers<SettleOutcome>();
	const feeds: Record<FeedName, () => void> = {
		abort: detached,
		ended: detached,
		slot: detached,
		activity: detached
	};
	const stopping: { readonly slot: ReadySlot; readonly done: Promise<void> }[] = [];
	const failures: CleanupStepFailure[] = [];
	let active: QuietState = { _tag: 'Idle' };
	let state: RunState = { _tag: 'Priming' };
	let timer: ReturnType<typeof setTimeout> | undefined;
	let observed: ObservedSlot = NOT_READY;
	const { enqueue: dispatch } = createEventPump(transition);

	function attach(name: FeedName, subscribe: (dispose: () => void) => () => void) {
		createSubscriptionOwner(function install(dispose) {
			feeds[name] = dispose;
			return subscribe(dispose);
		});
	}

	function detach(name: FeedName) {
		const dispose = feeds[name];
		feeds[name] = detached;
		dispose();
	}

	function armTimer() {
		clearTimeout(timer);
		timer = setTimeout(() => dispatch({ _tag: 'Expired' }), Math.max(0, Math.ceil(deadline.at - clock())));
	}

	function extend(doc: SettleDocument) {
		const next = settleDeadlineTransition(deadline, doc, clock());
		if (next !== deadline) {
			deadline = next;
			armTimer();
		}
	}

	function cleanupFailed(step: string, error: DriverError) {
		if (state._tag !== 'Finished') {
			failures.push({ step, kind: 'Error', error });
		}
		reportPrivateOperationFailure(step);
	}

	async function stop(operation: QuietOperation, slot: ReadySlot) {
		const { cancelWait, physicallySettled, token } = operation;
		const remaining = deadline.at - clock();
		const cancelMs = remaining > 0 ? Math.min(SETTLE_CANCEL_WAIT_MS, remaining) : SETTLE_CANCEL_WAIT_MS;
		const joined = awaitBounded(physicallySettled, 2 * LEASE_RETIRE_TIMEOUT_MS);
		// EDGE_CASE: A navigation that starts after the cancel leaves it unanswered.
		const unanswered: [string, DriverError][] = [];
		const cancel =
			cancelWait._tag === 'Supported'
				? boundedStep(
						'settle-cancel-wait',
						cancelMs,
						() => cancelWait.send(token),
						(step, error) => {
							unanswered.push([step, error]);
						}
					)
				: Promise.resolve();
		const physical = await joined;
		if (physical._tag === 'TimedOut' && navigationHolds(slot)) {
			return;
		}
		if (physical._tag !== 'Settled') {
			cleanupFailed(
				'settle-quiet-join',
				physical._tag === 'Rejected'
					? stoppedFrom(physical.cause)
					: stoppedError(`Quiet wait did not settle within ${2 * LEASE_RETIRE_TIMEOUT_MS} ms.`)
			);
			await boundedStep('settle-retire', LEASE_RETIRE_TIMEOUT_MS, () => operation.retireLease(), cleanupFailed);
		}
		await cancel;
		if (physical._tag !== 'Settled') {
			for (const [step, error] of unanswered) {
				cleanupFailed(step, error);
			}
		}
	}

	function fenceWait() {
		if (active._tag === 'Idle') {
			return;
		}
		const { operation, attempt, physical } = active;
		active = { _tag: 'Idle' };
		if (physical !== 'Pending') {
			return;
		}
		const current = params.getSlot();
		if (current._tag === 'Ready' && current.activeId === attempt.slot.activeId && navigationHolds(current)) {
			return;
		}
		stopping.push({ slot: attempt.slot, done: stop(operation, attempt.slot) });
	}

	function startQuiet(attempt: Attempt, call: DomQuietCall) {
		const operation = attempt.slot.startQuiet(call, NO_CANCEL);
		const pending = { operation, attempt, physical: 'Pending' } as const;
		active =
			call._tag === 'ProbeRevision'
				? { ...pending, _tag: 'Probe', reply: { _tag: 'Pending' } }
				: { ...pending, _tag: 'Wait' };
		void operation.physicallySettled.then(
			() => dispatch({ _tag: 'Physical', attempt }),
			() => dispatch({ _tag: 'PhysicalFailed', attempt })
		);
		void operation.result.then(
			(result) => dispatch({ _tag: 'QuietReply', attempt, result }),
			(cause) => dispatch({ _tag: 'QuietReply', attempt, result: Result.err(stoppedFrom(cause)) })
		);
	}

	function startWait(attempt: Attempt, after: DomQuietAfter, now: number) {
		const { slot, activity } = attempt;
		const limit = deadline.at - now;
		if (limit <= 0) {
			return;
		}
		const { networkMs, domMs } = isQuietUnchanged(policy, slot.document, activity)
			? params.quietProfile === 'Micro'
				? SETTLE_QUIET_MICRO
				: SETTLE_QUIET_ACTION
			: SETTLE_QUIET_NAVIGATION;
		startQuiet(attempt, {
			_tag: 'Wait',
			ms: domMs,
			after,
			limit,
			earliest: Math.max(0, Math.max(started, activity.at) + networkMs - now),
			token: params.nextToken()
		});
	}

	function evaluate() {
		if (state._tag !== 'Running' || observed._tag !== 'Observed' || active._tag !== 'Idle') {
			return;
		}
		const { slot, activity: snapshot } = observed;
		const now = clock();
		if (snapshot.count !== 0 || snapshot.browserPending !== 0 || now >= deadline.at) {
			return;
		}
		const { anchor } = state;
		if (anchor._tag === 'Baseline' && anchor.activeId === slot.activeId && anchor.revision === snapshot.revision) {
			startQuiet(observed, { _tag: 'ProbeRevision' });
		} else {
			startWait(observed, { _tag: 'Immediate' }, now);
		}
	}

	function fresh(attempt: Attempt): boolean {
		const current = params.getSlot();
		return (
			current._tag === 'Ready' &&
			sameSettleSlot(attempt.slot, current) &&
			sameSettleActivity(policy, current.document, attempt.activity, current.activityNow())
		);
	}

	function advanceProbe(probe: Probe) {
		if (probe.physical !== 'Settled' || probe.reply._tag !== 'Revision') {
			return;
		}
		fenceWait();
		if (
			observed._tag === 'Observed' &&
			fresh(probe.attempt) &&
			observed.activity.count === 0 &&
			observed.activity.browserPending === 0
		) {
			startWait(observed, { _tag: 'AfterRevision', revision: probe.reply.revision }, clock());
		}
	}

	function beginFinalize(trigger: FinalizeTrigger) {
		state = { _tag: 'Finalizing' };
		clearTimeout(timer);
		detach('abort');
		detach('ended');
		detach('slot');
		detach('activity');
		fenceWait();
		const joins: Promise<void>[] = [];
		for (const { slot, done } of stopping) {
			if (!navigationHolds(slot)) {
				joins.push(done);
			}
		}
		void Promise.all(joins).then(() => dispatch({ _tag: 'Finish', trigger }));
	}

	function finish(trigger: FinalizeTrigger) {
		state = { _tag: 'Finished' };
		const finalSlot = params.getSlot();
		const snapshot = finalSlot._tag === 'Ready' ? finalSlot.activityNow() : EMPTY_ACTIVITY;
		const blocker: SettleBlocker =
			trigger._tag === 'Settled'
				? 'none'
				: trigger._tag === 'Aborted'
					? 'aborted'
					: trigger._tag === 'Displaced'
						? 'displaced'
						: finalSlot._tag === 'NotReady'
							? 'document'
							: snapshot.count !== 0 || snapshot.browserPending !== 0
								? 'requests'
								: mode._tag === 'Change'
									? 'revision or DOM'
									: 'DOM';
		const journal: SettleJournalRecord = {
			ms: clock() - started,
			limit: deadline.at - started,
			blocker,
			inflight: snapshot.count
		};
		invokeObserver('settle journal', params.onJournal, journal);
		completion.resolve(
			trigger._tag === 'Aborted'
				? { _tag: 'Aborted', error: abortedFrom('Settle', trigger.cause, cleanupOf(failures)), journal }
				: { ...OUTCOME[trigger._tag], journal }
		);
	}

	function transition(event: RunEvent) {
		if (state._tag === 'Finalizing' || state._tag === 'Finished') {
			if (state._tag === 'Finalizing' && event._tag === 'Finish') {
				finish(event.trigger);
			}
			return;
		}

		switch (event._tag) {
			case 'Start':
				armTimer();
				if (cancelSignal._tag === 'Signal') {
					const { signal } = cancelSignal;
					attach('abort', function subscribe() {
						function onAbort() {
							dispatch({
								_tag: 'End',
								trigger: { _tag: 'Aborted', cause: signal.reason }
							});
						}
						signal.addEventListener('abort', onAbort, { once: true });
						if (signal.aborted) {
							onAbort();
						}
						return () => signal.removeEventListener('abort', onAbort);
					});
				}
				return;
			case 'SubscribeEnded':
				attach('ended', () =>
					params.subscribeEnded(() => dispatch({ _tag: 'End', trigger: { _tag: 'Displaced' } }))
				);
				return;
			case 'SubscribeSlot':
				attach('slot', () => params.subscribeSlot((next) => dispatch({ _tag: 'Slot', slot: next })));
				return;
			case 'Primed':
				state = {
					_tag: 'Running',
					anchor:
						mode._tag === 'Change' && observed._tag === 'Observed'
							? {
									_tag: 'Baseline',
									activeId: observed.slot.activeId,
									revision: observed.activity.revision
								}
							: { _tag: 'None' }
				};
				evaluate();
				return;
			case 'Slot': {
				const next = event.slot;
				extend(settleDocument(next));
				if (sameSettleSlot(observed._tag === 'NotReady' ? NOT_READY : observed.slot, next)) {
					return;
				}
				observed = next._tag === 'Ready' ? { _tag: 'Attaching', slot: next } : NOT_READY;
				detach('activity');
				fenceWait();
				if (next._tag === 'Ready') {
					attach('activity', (dispose) =>
						next.subscribeActivity((snapshot) =>
							dispatch({ _tag: 'Activity', witness: dispose, activity: snapshot })
						)
					);
				}
				return;
			}
			case 'Activity': {
				if (observed._tag === 'NotReady' || feeds.activity !== event.witness) {
					return;
				}
				const next = event.activity;
				const before = observed;
				const { slot } = before;
				extend({ _tag: 'Ready', generation: slot.document.generation, navigation: next.navigation });
				observed = { _tag: 'Observed', slot, activity: next };
				if (next.navigation === 'Provisional') {
					return;
				}
				if (before._tag === 'Attaching' || !sameSettleActivity(policy, slot.document, before.activity, next)) {
					fenceWait();
					evaluate();
				}
				return;
			}
			case 'Expired':
				if (clock() < deadline.at) {
					armTimer();
				} else {
					beginFinalize({ _tag: 'Expired' });
				}
				return;
			case 'End':
				beginFinalize(event.trigger);
				return;
			case 'QuietReply':
			case 'Physical':
			case 'PhysicalFailed':
			case 'VerifyQuiet': {
				if (active._tag === 'Idle' || active.attempt !== event.attempt) {
					return;
				}
				const wait = active;
				switch (event._tag) {
					case 'Physical': {
						active = { ...wait, physical: 'Settled' };
						if (active._tag === 'Probe') {
							advanceProbe(active);
						}
						return;
					}
					case 'PhysicalFailed':
						fenceWait();
						return;
					case 'VerifyQuiet':
						if (clock() >= deadline.at) {
							beginFinalize({ _tag: 'Expired' });
						} else if (fresh(wait.attempt)) {
							beginFinalize({ _tag: 'Settled' });
						} else {
							fenceWait();
						}
						return;
					case 'QuietReply':
						if (event.result.isErr() || event.result.value._tag === 'NotQuiet') {
							fenceWait();
						} else if (wait._tag === 'Probe') {
							active = { ...wait, reply: { _tag: 'Revision', revision: event.result.value.revision } };
							advanceProbe(active);
						} else if (wait.attempt.slot.publish().isOk()) {
							dispatch({ _tag: 'VerifyQuiet', attempt: wait.attempt });
						} else {
							fenceWait();
						}
				}
				return;
			}
			case 'Finish':
				return;
		}
	}

	function prime() {
		if (state._tag === 'Priming' && (observed._tag === 'NotReady' || observed.slot.publish().isOk())) {
			dispatch({ _tag: 'Primed' });
		}
	}

	dispatch({ _tag: 'Start' });
	dispatch({ _tag: 'SubscribeEnded' });
	dispatch({ _tag: 'SubscribeSlot' });
	prime();
	return completion.promise;
}
