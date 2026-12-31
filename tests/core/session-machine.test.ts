import assert from 'node:assert/strict';

import { Result } from 'better-result';
import { expect, expectTypeOf, test } from 'vite-plus/test';

import type { AccountingAttribution, CallerIdentity } from '../../src/core/config.ts';
import { normalizeCallContext } from '../../src/core/config.ts';
import { BROWSER_TOOL_IDS } from '../../src/core/constants.ts';
import { createWriteGate } from '../../src/core/control.ts';
import type { HostControl } from '../../src/core/control.ts';
import type { CallError } from '../../src/core/errors.ts';
import { CleanupFailedError, PageChangedError, refusedError } from '../../src/core/errors.ts';
import { commitCaptureHistory, initialObservationHistory, refTransition } from '../../src/core/ref-machine.ts';
import {
	activeHoldOf,
	admissionError,
	clockOf,
	decide,
	displacedReplyText,
	driveOf,
	grantStatus,
	initialSession,
	installedGrantOf,
	interruptedBatchOutput,
	ownedGrantOf,
	projectControl,
	selectPeer,
	shutdownBlocker,
	verifyGrant,
	transition,
	MANUAL_MODE_MESSAGE,
	NO_PROMPT_MESSAGE,
	PENDING_PROMPT_MESSAGE,
	STALE_MESSAGE,
	TRANSFERRED_MESSAGE,
	USER_CONTROLLING_OUTPUT
} from '../../src/core/session-machine.ts';
import type {
	AgentIntent,
	AttributedTurn,
	ClockDemand,
	CommitIdentity,
	DocumentIdentity,
	DriveInstalled,
	JobClaim,
	JobIntent,
	PeerChange,
	MovementRequest,
	PageSlotView,
	PreparedEvidenceProduct,
	Prompt,
	PromptId,
	PromptSettlement,
	SessionEvent,
	SessionTransitionResult,
	Peer,
	PeerId,
	SessionMachineConfig,
	SessionState
} from '../../src/core/session-machine.ts';
import { createStateCell } from '../../src/core/signal.ts';
import {
	fixtureDocument,
	liveBinding,
	observed,
	readySlot,
	sessionFixture,
	targetAt,
	unexpected
} from '../fixtures/core.ts';

const config: SessionMachineConfig = {
	view: { _tag: 'Standalone' },
	askUser: 'Enabled',
	modeSwitch: 'Enabled',
	initialDisplay: 'Headless',
	accountingMode: 'Shared',
	recordingMode: 'TextOnly',
	devRole: 'None'
};

function peer(id: number): Peer {
	// SAFETY: The fixture assigns its own peer IDs.
	return { id: id as PeerId, document: 1, targetEpoch: 1 };
}

test('initial-session-selects-ledger-and-surface-from-policy', function () {
	const standalone = initialSession(config);
	expect(standalone).toMatchObject({
		serial: 0,
		targetEpoch: 0,
		visibilityVersion: 0,
		remote: { _tag: 'Disabled' },
		ledger: {
			_tag: 'Shared',
			entry: { _tag: 'Open', counters: { steps: 0, observations: 0, actions: 0, snapshots: 0 } }
		}
	});
	expect(projectControl(standalone)).toMatchObject({ owner: { _tag: 'Person' }, steering: 'agent' });
	const page = initialSession({ ...config, accountingMode: 'Scoped', view: { _tag: 'Page', forms: 'Direct' } });
	expect(page).toMatchObject({ remote: { _tag: 'Idle' }, ledger: { _tag: 'Unselected' } });
	expect(projectControl(page)).toMatchObject({ owner: { _tag: 'Person' }, steering: 'person' });
});

test('remote-selectors-pick-highest-visible-peer-and-check-grant-phase', function () {
	const s = hello(hello(hello(sought(), 3), 9), 5);
	expect(selectPeer(s)).toEqual({ _tag: 'Selected', peer: peer(9) });
	const { adopting, grant, slot } = adoption(s);
	const installed = send(adopting, { _tag: 'DriveInstalled', grant, document: slot.document }, slot);
	const redrive = apply(startMove(installed, { _tag: 'Activate', turn }, slot), slot).remote;
	const { drive } = grant;

	expect(driveOf(adopting.remote)).toEqual({ _tag: 'Active', drive });
	expect(installedGrantOf(adopting.remote)).toEqual({ _tag: 'None' });
	expect(ownedGrantOf(adopting.remote)).toEqual({ _tag: 'Installed', grant });
	expect(grantStatus(adopting.remote, grant)).toBe('Installing');
	expect(grantStatus(redrive, grant)).toBe('Active');
	expect(verifyGrant(redrive, grant, 'Installing')).toMatchObject({ error: { _tag: 'PageChanged' } });
});

test('closing-projection-hides-authority-and-retains-movement-obligation', function () {
	const state = stop(retireOldChild(apply(startMove(initialSession(config), headed))), 'closed');
	expect(shutdownBlocker(state)).toEqual({ _tag: 'AuthorityMoving' });
	expect(projectControl(state)).toMatchObject({
		phase: { _tag: 'Closing', reason: 'closed' },
		owner: { _tag: 'Moving', towards: 'person' },
		steering: 'person',
		prompt: { _tag: 'None' }
	});
});

test('displaced-batch-uses-one-completed-line-and-next-step-index', function () {
	const text = displacedReplyText({
		_tag: 'Present',
		value: {
			_tag: 'Batch',
			total: 2,
			promptHandling: 'StopOnPrompt',
			lines: [{ output: 'Step 0 completed.', factInserts: [] }]
		}
	});
	expect(text).toBe('Step 0 completed.\n' + interruptedBatchOutput(1));
});

test('displaced-script-shows-a-log-block-of-empty-text', function () {
	const shown = displacedReplyText({
		_tag: 'Present',
		value: { _tag: 'Script', calls: 1, logs: { _tag: 'Open', block: '' } }
	});
	const silent = displacedReplyText({
		_tag: 'Present',
		value: { _tag: 'Script', calls: 1, logs: { _tag: 'Empty' } }
	});
	expect(shown).toBe(silent + '\nLogs:\n');
	expect(silent).not.toContain('Logs:');
});

const shared: AccountingAttribution = { _tag: 'Shared' };
const scoped: AccountingAttribution = { _tag: 'Session', id: 's1' };
const caller: CallerIdentity = { _tag: 'Session', sessionId: 's1', callId: 'call' };
const turn: AttributedTurn = { session: 's1', order: 1, attribution: shared };
const notSaved = { _tag: 'NotSaved' } as const;
const idle = Result.ok<PromptSettlement>({ _tag: 'Idle' });
const failed = refusedError('failed');
const finishOk = { _tag: 'FinishClose', result: Result.ok(undefined) } as const;
const closeTask = Promise.resolve(finishOk.result);
const noPage = { _tag: 'Starting', version: 0 } as const;
const write = { _tag: 'Write', command: 'write' } as const;
const headed = { _tag: 'SwitchMode', targetMode: 'Headed', caller, attribution: shared, command: 'headed' } as const;
const headless = { ...headed, targetMode: 'Headless', command: 'headless' } as const;

const generation = fixtureDocument(1).generation;
const target = targetAt(1);
const document: DocumentIdentity = {
	generation,
	publication: 1,
	framePublication: 1,
	sourceRevision: 0,
	url: 'https://example.test/signed-in',
	viewport: { width: 800, height: 600 },
	grant: { _tag: 'Native', grantId: 1, contextId: 'native' }
};
const nativeSlot = readySlot(document);
const pageConfig: SessionMachineConfig = { ...config, modeSwitch: 'Disabled', view: { _tag: 'Page', forms: 'Direct' } };

function applied(s: SessionState, event: SessionEvent, slot: PageSlotView = nativeSlot, now = 0) {
	const result = transition(s, event, slot, now);
	if (result._tag !== 'Changed' && result._tag !== 'Accepted') {
		throw new Error(
			`Expected ${event._tag} to apply: ${result._tag === 'Refused' ? result.error.message : result._tag}`
		);
	}
	return result;
}

function send(s: SessionState, event: SessionEvent, slot: PageSlotView = nativeSlot, now = 0): SessionState {
	return applied(s, event, slot, now).next;
}

function startMove(s: SessionState, op: MovementRequest, slot: PageSlotView = nativeSlot, now = 0): SessionState {
	return send(s, { _tag: 'Move', expected: s.owner.claim, op }, slot, now);
}

function apply(s: SessionState, slot: PageSlotView = nativeSlot): SessionState {
	return send(s, { _tag: 'Apply', claim: s.owner.claim }, slot);
}

function retireOldChild(s: SessionState): SessionState {
	return send(s, { _tag: 'CommitOldChildRetiring', claim: s.owner.claim, targetUrl: document.url });
}

function confirmNewChild(s: SessionState, slot: PageSlotView = nativeSlot): SessionState {
	return send(s, { _tag: 'ConfirmNewChildLive', claim: s.owner.claim }, slot);
}

function settleReplacement(s: SessionState, outcome: Result<void, CallError>): SessionState {
	return send(s, { _tag: 'ReplacementSettled', claim: s.owner.claim, outcome });
}

function arrive(s: SessionState, slot: PageSlotView = nativeSlot): SessionState {
	return send(s, { _tag: 'Arrive', claim: s.owner.claim, site: notSaved }, slot);
}

function move(s: SessionState, op: MovementRequest, slot: PageSlotView = nativeSlot): SessionState {
	const started = startMove(s, op, slot);
	let applying = apply(started, slot);
	if (applying.remote._tag === 'Binding' && applying.remote.mode._tag === 'Redrive') {
		applying = send(applying, { _tag: 'DriveAcked', drive: applying.remote.drive }, slot);
	}
	return arrive(applying, slot);
}

function decideHere<A>(s: SessionState, intent: AgentIntent<A>, attribution: AccountingAttribution = shared) {
	return decide(s, caller, attribution, s.owner.claim, intent);
}

function deliverInitial(
	s: SessionState,
	slot: Extract<PageSlotView, { _tag: 'Ready' }> = nativeSlot,
	attribution = shared
) {
	return applied(
		s,
		{
			_tag: 'Deliver',
			recipient: { epoch: s.owner.claim, attribution },
			content: { _tag: 'InitialScreenshot', document: slot.document }
		},
		slot
	);
}

function job(s: SessionState, jobId: number, intent: JobIntent, attribution: AccountingAttribution = shared): JobClaim {
	return { ...intent, jobId, epoch: s.owner.claim, attribution, by: 'agent' };
}

function prompt(id: number): Prompt {
	return {
		// SAFETY: The fixture allocates its prompt IDs.
		id: id as PromptId,
		generation,
		kind: 'alert',
		address: document.url,
		message: `Prompt ${id}`,
		defaultValue: ''
	};
}

function openPrompt(s: SessionState, offer: Prompt) {
	const result = applied(s, { _tag: 'OpenPrompt', prompt: offer });
	assert(result._tag === 'Changed' && result.opening._tag === 'Opened', 'Expected an opening.');
	return { ...result, openingId: result.opening.openingId };
}

function pendingClock(s: SessionState): ClockDemand {
	const found = clockOf(s.remote);
	assert(found._tag === 'Clock', 'Expected a clock.');
	return found.clock;
}

function sought(target = 1, now = 0): SessionState {
	return send(initialSession(pageConfig), { _tag: 'Seek', target, wait: 'Activation' }, noPage, now);
}

function peerEvent(s: SessionState, id: number, sequence: number, change: PeerChange, now = 0): SessionState {
	return send(s, { _tag: 'Peer', peer: peer(id), sequence, change }, noPage, now);
}

function hello(s: SessionState, id: number): SessionState {
	return peerEvent(s, id, 1, { _tag: 'Hello', visibility: 'Visible' });
}

function adoption(s: SessionState) {
	assert(s.remote._tag === 'Binding', 'Expected a binding.');
	const adopting = send(s, { _tag: 'DriveAcked', drive: s.remote.drive }, noPage);
	assert(adopting.remote._tag === 'Adopting', 'Expected initial adoption.');
	const { grant } = adopting.remote;
	const nextDocument: DocumentIdentity = { ...document, grant };
	const slot = { _tag: 'Ready', version: 1, document: nextDocument } as const;
	const event: DriveInstalled = { _tag: 'DriveInstalled', grant, document: nextDocument };
	return { adopting, event, slot, grant };
}

function attached(s = hello(sought(), 9)) {
	const offered = adoption(s);
	const state = send(offered.adopting, offered.event, offered.slot);
	return { ...offered, state };
}

function stop(s: SessionState, reason = 'shutdown'): SessionState {
	return send(s, { _tag: 'Stop', reason, closeTask });
}

function expectRefused(result: SessionTransitionResult | ReturnType<typeof decideHere>, message: string): void {
	expect(result).toMatchObject({ _tag: 'Refused', error: { _tag: 'Refused', message } });
}

test('native-shared-activate-initial-observe', function () {
	const observing = move(initialSession(config), { _tag: 'Activate', turn });
	expect(observing).toMatchObject({ remote: { _tag: 'Disabled' }, owner: { _tag: 'Driving', start: 'Observing' } });
	expect(decideHere(observing, write)).toMatchObject({ _tag: 'Refused', error: { message: STALE_MESSAGE } });
	const ready = deliverInitial(observing);
	expect(ready).toMatchObject({
		_tag: 'Accepted',
		count: 1,
		next: {
			owner: { _tag: 'Driving', start: 'Ready' },
			ledger: { entry: { counters: { observations: 1 } } }
		}
	});
});

test('native-scoped-first-admit-without-activate', function () {
	const s = initialSession({ ...config, accountingMode: 'Scoped' });
	expect(s.ledger._tag).toBe('Unselected');
	const decision = decideHere(s, write, scoped);
	assert(decision._tag === 'Run', 'Expected standalone admission.');
	const work = job(s, 1, decision.intent, scoped);
	const running = send(s, { _tag: 'Admit', job: work });
	expect(running).toMatchObject({
		lastTurn: { _tag: 'None' },
		ledger: {
			_tag: 'Selected',
			key: 's1',
			entry: { _tag: 'Open', counters: { steps: 0, observations: 0, actions: 0, snapshots: 0 } }
		}
	});
	const settled = send(running, { _tag: 'Exit', job: work, exit: idle });
	expect(decideHere(settled, write, { _tag: 'Session', id: 's2' })).toEqual({ _tag: 'Transfer', key: 's2' });
	const transferred = move(settled, { _tag: 'Transfer', key: 's2' });
	expect(transferred.ledger).toMatchObject({ _tag: 'Selected', key: 's2', retired: new Set(['s1']) });
	expectRefused(decideHere(transferred, write, scoped), TRANSFERRED_MESSAGE);
});

test('released-standalone-turn-refused', function () {
	const ready = deliverInitial(move(initialSession(config), { _tag: 'Activate', turn })).next;
	const released = move(ready, { _tag: 'Release', turn });
	expect(released).toMatchObject({ lastTurn: { _tag: 'Released' }, owner: { _tag: 'Person' } });
	expectRefused(decideHere(released, write), STALE_MESSAGE);
	const streamed = initialSession({ ...config, view: { _tag: 'Streamed', site: 'Web' } });
	expectRefused(decideHere(streamed, write), STALE_MESSAGE);
});

test('a draining person Yield is held for the displaced turn', function () {
	const driving = deliverInitial(move(initialSession(config), { _tag: 'Activate', turn })).next;
	const work = job(driving, 1, { access: 'Write' });
	const running = send(driving, { _tag: 'Admit', job: work });
	const hold = { id: 'take-back', by: 'person', reason: 'taking over', origin: driving.owner.claim } as const;
	const draining = startMove(running, { _tag: 'Yield', hold });
	expect(draining).toMatchObject({ owner: { _tag: 'Moving', phase: 'Draining' }, work: { _tag: 'Running' } });
	expect(activeHoldOf(draining.owner)).toMatchObject({ _tag: 'Held', hold });
	for (const ticket of [driving.owner.claim, draining.owner.claim]) {
		expect(decide(draining, caller, shared, ticket, write)).toEqual({
			_tag: 'Held',
			output: USER_CONTROLLING_OUTPUT
		});
		expect(decide(draining, { ...caller, sessionId: 'other' }, shared, ticket, write)).toMatchObject({
			_tag: 'Refused'
		});
	}
});

test.each(['activated', 'standalone', 'standalone scoped'] as const)(
	'held %s: no agent reaches physical submission until Return',
	async function (handoff) {
		const driving = handoff === 'activated';
		const accounting = { _tag: handoff === 'standalone scoped' ? 'Scoped' : 'Shared', maxSteps: 320 } as const;
		const callers = ['s1', 's2', undefined].map((sessionId) =>
			normalizeCallContext({ sessionId }, accounting, () => 'call')
		);
		const [initiator] = callers;
		assert(initiator !== undefined);
		const { attribution } = initiator;
		const initial = initialSession({ ...config, accountingMode: accounting._tag });
		const claim = job(initial, 1, { access: 'Write' }, attribution);
		const before = driving
			? deliverInitial(move(initial, { _tag: 'Activate', turn })).next
			: send(send(initial, { _tag: 'Admit', job: claim }), { _tag: 'Exit', job: claim, exit: idle });
		const held = move(before, {
			_tag: 'Yield',
			hold: { id: 'handoff', by: driving ? 'person' : 'agent', reason: 'sign in', origin: before.owner.claim }
		});
		expect(held.ledger).toBe(before.ledger);
		const personPrompt = openPrompt(held, prompt(1));
		expect(projectControl(held).steering).toBe('person');
		const intents: readonly AgentIntent<string>[] = [
			{ _tag: 'Read', command: 'read' },
			write,
			{ _tag: 'Commit', command: 'commit' },
			{ _tag: 'Resolve', command: 'resolve' },
			headed,
			headless
		];
		let submissions = 0;
		function runUnit(s: SessionState, job: JobClaim) {
			const gate = createWriteGate({
				job,
				getState: () => s,
				signal: new AbortController().signal,
				onLateCleanup: unexpected,
				page: {
					verifyWriteTarget: (target) => verifyGrant(s.remote, target.document.grant, 'Active'),
					retireLease: unexpected
				}
			});
			return gate.runUnit({
				_tag: 'NonInput',
				stepIndex: 0,
				op: 'test',
				units: { _tag: 'Single' },
				deadlineMs: 1000,
				target: { ...target, document, lease: { ...target.lease, grant: document.grant } },
				check: { _tag: 'Standard' },
				cleanup: { _tag: 'NotRequired' },
				async submit() {
					submissions++;
					return Result.ok();
				}
			});
		}
		for (const context of callers) {
			for (const intent of intents) {
				const state = intent._tag === 'Resolve' ? personPrompt.next : held;
				const decision = decide(state, context.caller, context.attribution, state.owner.claim, intent);
				expect(decision).toMatchObject(
					driving && context !== initiator
						? { _tag: 'Refused' }
						: { _tag: 'Held', output: USER_CONTROLLING_OUTPUT }
				);
			}
		}
		expect((await runUnit(held, claim)).isErr()).toBe(true);
		expect(submissions).toBe(0);
		for (const access of ['Read', 'Write', 'Commit'] as const) {
			expect(
				transition(held, { _tag: 'Admit', job: job(held, 3, { access }, attribution) }, nativeSlot, 0)
			).toMatchObject({ _tag: 'Refused' });
		}
		const resolve = job(held, 3, { access: 'Resolve', openingId: personPrompt.openingId }, attribution);
		expect(transition(personPrompt.next, { _tag: 'Admit', job: resolve }, nativeSlot, 0)).toMatchObject({
			_tag: 'Refused'
		});
		for (const by of ['person', 'host'] as const) {
			const resolver: JobClaim = { ...resolve, by };
			const admitted = send(personPrompt.next, { _tag: 'Admit', job: resolver });
			expect(admitted.work).toMatchObject({ jobs: [{ by }] });
			const claimed = send(admitted, {
				_tag: 'Resolve',
				resolver,
				openingId: personPrompt.openingId,
				nextPrompt: { _tag: 'Keep' }
			});
			assert(claimed.work._tag === 'Prompted');
			expect(claimed.work.opening.response).toBe(claimed.pendingDispatches.get(personPrompt.openingId));
		}
		const returned = move(held, { _tag: 'Return', answer: { _tag: 'Answer', text: 'done' }, site: 'KeepSite' });
		expect(projectControl(returned).steering).toBe('agent');
		const decision = decide(returned, initiator.caller, attribution, returned.owner.claim, write);
		assert(decision._tag === 'Run');
		const admitted = job(returned, 2, decision.intent, attribution);
		expect((await runUnit(send(returned, { _tag: 'Admit', job: admitted }), admitted)).isOk()).toBe(true);
		expect(submissions).toBe(1);
	}
);

test('manual headless return requires matching scoped attribution even with an idle person prompt', function () {
	const initial = initialSession({ ...config, accountingMode: 'Scoped', initialDisplay: 'Headed' });
	const read = job(initial, 1, { access: 'Read' }, scoped);
	const selected = send(send(initial, { _tag: 'Admit', job: read }), { _tag: 'Exit', job: read, exit: idle });
	const manual = move(selected, { ...headed, attribution: scoped });
	const withPrompt = openPrompt(manual, prompt(1)).next;
	const request = { ...headless, attribution: scoped };
	for (const s of [manual, withPrompt]) {
		const disallowed: readonly [CallerIdentity, AccountingAttribution][] = [
			[
				{ ...caller, sessionId: 's2' },
				{ _tag: 'Session', id: 's2' }
			],
			[{ _tag: 'Anonymous', callId: 'anon' }, { _tag: 'MissingSession' }]
		];
		for (const [who, account] of disallowed) {
			expect(decide(s, who, account, s.owner.claim, request)._tag).toBe('Refused');
		}
		expect(decideHere(s, request, scoped)).toMatchObject({ _tag: 'RunSwitchMode' });
		const applying = apply(startMove(s, request));
		const live = confirmNewChild(retireOldChild(applying));
		const returned = arrive(live);
		expect(returned).toMatchObject({ owner: { _tag: 'Person' }, display: 'Headless', work: { _tag: 'Idle' } });
		expect(returned.ledger).toBe(s.ledger);
	}
});

test('scoped mode movement rejects mismatched ownership and does not select a key on rollback', function () {
	const initial = initialSession({ ...config, accountingMode: 'Scoped' });
	const starting = startMove(initial, { ...headed, attribution: scoped });
	const applying = apply(starting);
	expect(applying.ledger).toBe(initial.ledger);
	const rolledBack = send(applying, { _tag: 'Abort', claim: applying.owner.claim, error: failed });
	expect(rolledBack.ledger).toBe(initial.ledger);
	expect(rolledBack.owner._tag).toBe('Person');

	const manual = arrive(confirmNewChild(retireOldChild(applying)));
	expect(manual.ledger).toMatchObject({ _tag: 'Selected', key: 's1' });
	for (const attribution of [{ _tag: 'Session', id: 's2' }, { _tag: 'MissingSession' }] as const) {
		expect(
			transition(
				manual,
				{
					_tag: 'Move',
					expected: manual.owner.claim,
					op: { ...headless, attribution }
				},
				nativeSlot,
				0
			)
		).toMatchObject({ _tag: 'Refused' });
	}
});

test.each(['Headed', 'Headless'] as const)(
	'mode-first scoped sign-in from %s delivers only to its owner',
	async function (initialDisplay) {
		for (const promptState of ['Idle', 'Prompted'] as const) {
			let replacements = 0;
			let observations = 0;
			let dismissals = 0;
			const { session, readTarget, authority, open } = sessionFixture({
				initialDisplay,
				policy: { accounting: { _tag: 'Scoped', maxSteps: 320 } },
				replacement(install, bind) {
					return {
						_tag: 'Available',
						replacer: {
							replaceChild() {
								const target = targetAt(++replacements + 1);
								bind(liveBinding(target.activeId));
								install(target);
								return { settled: Promise.resolve(Result.ok()), retire: unexpected };
							}
						}
					};
				},
				commands: {
					async perform({ kind }) {
						expect(kind).toBe('Observe');
						observations++;
						return Result.ok(observed(readTarget()));
					}
				}
			});
			try {
				function select(mode: 'headed' | 'headless', sessionId?: string) {
					return session.dispatch(
						BROWSER_TOOL_IDS.act,
						{ steps: [{ action: 'session_mode', mode }] },
						{ sessionId }
					);
				}
				expect((await select('headed', 's1')).isOk()).toBe(true);
				const beforeReturn = initialDisplay === 'Headed' ? 0 : 1;
				expect(replacements).toBe(beforeReturn);
				if (promptState === 'Prompted') {
					open(1, async (decision) => {
						expect(decision).toEqual({ _tag: 'Dismiss' });
						dismissals++;
						return Result.ok({ _tag: 'Consumed' });
					});
					expect(authority.cell.get().work._tag).toBe('Prompted');
				}
				expect((await select('headless', 's2')).unwrap()).toEqual({ _tag: 'Done', output: STALE_MESSAGE });
				for (const intruder of ['', undefined]) {
					expect((await select('headless', intruder)).isErr()).toBe(true);
				}
				expect(replacements).toBe(beforeReturn);
				expect(observations).toBe(0);
				expect(authority.cell.get().ledger).toMatchObject({ _tag: 'Selected', key: 's1' });
				expect((await select('headless', 's1')).unwrap()).toMatchObject({
					output: expect.stringContaining('Dashboard state'),
					screenshot: 'DQ4P'
				});
				expect(replacements).toBe(beforeReturn + 1);
				expect(observations).toBe(1);
				expect(dismissals).toBe(promptState === 'Prompted' ? 1 : 0);
				expect(authority.cell.get()).toMatchObject({
					owner: { _tag: 'Person' },
					work: { _tag: 'Idle' },
					ledger: { key: 's1', entry: { counters: { observations: 1 } } }
				});
			} finally {
				expect((await session.close()).isOk()).toBe(true);
			}
		}
	}
);

test('hold-closures-retained-and-acked-after-release', function () {
	const remote = attached();
	const driving = deliverInitial(move(remote.state, { _tag: 'Activate', turn }, remote.slot), remote.slot).next;
	const held = move(
		driving,
		{ _tag: 'Yield', hold: { id: 'one', by: 'agent', reason: 'sign in', origin: driving.owner.claim } },
		remote.slot
	);
	const returned = move(
		held,
		{ _tag: 'Return', answer: { _tag: 'Answer', text: 'done' }, site: 'KeepSite' },
		remote.slot
	);
	const heldAgain = move(
		returned,
		{ _tag: 'Yield', hold: { id: 'two', by: 'person', reason: 'sign in', origin: returned.owner.claim } },
		remote.slot
	);
	const waiting = peerEvent(heldAgain, 9, 2, { _tag: 'Hidden' }, 1_000);
	const hideClock = pendingClock(waiting);
	const lost = send(waiting, { _tag: 'Expired', clock: hideClock }, noPage, hideClock.deadline);
	expect(lost.holds).toMatchObject({
		_tag: 'Released',
		closures: [
			{ seq: 1, outcome: 'returned', note: 'done' },
			{ seq: 2, outcome: 'cancelled', note: '' }
		]
	});
	expect(send(lost, { _tag: 'AckClosures', turn, through: 1 }).holds).toMatchObject({
		_tag: 'Released',
		latestSeq: 2,
		closures: [{ seq: 2 }]
	});
	const activate = startMove(hello(sought(), 9), { _tag: 'Activate', turn }, noPage);
	const reset = send(activate, { _tag: 'Abort', claim: activate.owner.claim, error: failed }, noPage);
	const resetClock = pendingClock(reset);
	expect(send(reset, { _tag: 'Expired', clock: resetClock }, noPage, resetClock.deadline).owner).toBe(reset.owner);
	const release = startMove(driving, { _tag: 'Release', turn }, remote.slot);
	const lostPeer = peerEvent(release, 9, 2, { _tag: 'Hidden' }, 1_000);
	const releaseClock = pendingClock(lostPeer);
	const releasedByLoss = send(lostPeer, { _tag: 'Expired', clock: releaseClock }, noPage, releaseClock.deadline);
	expect(releasedByLoss.owner).toBe(release.owner);
	expect(releasedByLoss.remote._tag).toBe('Gone');
	const releaseApplying = send(releasedByLoss, { _tag: 'Apply', claim: release.owner.claim }, noPage);
	expect(arrive(releaseApplying, noPage).owner._tag).toBe('Person');
});

test('mode-switch-no-deadlock-and-irreversible-abort', function () {
	const initial = initialSession(config);
	const idlePrompt = openPrompt(initial, prompt(1));
	expectRefused(decideHere(idlePrompt.next, headed), PENDING_PROMPT_MESSAGE);
	expectRefused(decideHere(initial, { _tag: 'Resolve', command: 'resolve' }), NO_PROMPT_MESSAGE);

	const start = startMove(initial, headed);
	const applying = apply(start);
	const abort = { _tag: 'Abort', claim: start.owner.claim, error: failed } as const;
	expect(send(applying, abort)).toMatchObject({
		owner: { _tag: 'Person', claim: start.owner.claim },
		display: 'Headless'
	});
	expectRefused(
		transition(applying, { _tag: 'Arrive', claim: start.owner.claim, site: notSaved }, nativeSlot, 0),
		'Replacement browser child is not live.'
	);
	const irreversible = retireOldChild(applying);
	expectRefused(
		transition(irreversible, abort, noPage, 0),
		'Mode switch failed after retiring previous browser: failed'
	);
	const closing = stop(irreversible);
	expect(shutdownBlocker(closing)._tag).toBe('AuthorityMoving');
	expect(transition(closing, finishOk, noPage, 0)._tag).toBe('Superseded');
	const drained = settleReplacement(closing, Result.err(failed));
	const cleanup = Result.err(new CleanupFailedError({ message: 'retirement failed', failures: [] }));
	const stopped = send(drained, { _tag: 'FinishClose', result: cleanup }).phase;
	expect(stopped).toMatchObject({ _tag: 'Stopped', reason: 'shutdown' });
	assert(stopped._tag === 'Stopped', 'Expected the stored close result.');
	expect(stopped.closeResult).toBe(cleanup);

	const manual = move(initialSession({ ...config, initialDisplay: 'Headed' }), headed);
	expectRefused(decideHere(manual, write), MANUAL_MODE_MESSAGE);

	expect(decideHere(manual, headless)).toMatchObject({ _tag: 'RunSwitchMode' });
	const resume = startMove(manual, headless);
	const prepared = apply(resume);
	expect(send(prepared, { _tag: 'Abort', claim: resume.owner.claim, error: failed })).toMatchObject({
		owner: { _tag: 'Manual', claim: resume.owner.claim },
		display: 'Headed'
	});
});

test('prompt-successor-and-resolver-exit', function () {
	const initial = initialSession(config);
	const predecessor = job(initial, 1, { access: 'Write' });
	const running = send(initial, { _tag: 'Admit', job: predecessor });
	const first = openPrompt(running, prompt(1));
	const resolver = job(first.next, 2, { access: 'Resolve', openingId: first.openingId });
	const admitted = send(first.next, { _tag: 'Admit', job: resolver });
	const resolve = { _tag: 'Resolve', resolver, openingId: first.openingId, nextPrompt: { _tag: 'Keep' } } as const;
	const dispatching = send(admitted, resolve);
	expect(transition(dispatching, resolve, nativeSlot, 0)._tag).toBe('Refused');
	const exited = send(dispatching, { _tag: 'Exit', job: resolver, exit: idle });
	expect(exited.pendingDispatches.size).toBe(1);
	expect(exited.work).toMatchObject({ opening: { response: { _tag: 'Dispatching', resolver } } });
	const forgotten = send(exited, { _tag: 'ForgetExecution', jobId: resolver.jobId });
	const successor = openPrompt(forgotten, prompt(2));
	expect(successor.directives).toMatchObject([
		{
			_tag: 'PresentPrompt',
			jobId: 2,
			presented: { kind: 'Successor', opening: { openingId: successor.openingId } }
		}
	]);
	expect(decideHere(successor.next, write)).toEqual({ _tag: 'Drain' });
	expect(decideHere(successor.next, { _tag: 'Resolve', command: 'resolve' })).toMatchObject({
		_tag: 'Run',
		intent: { access: 'Resolve', openingId: successor.openingId }
	});

	const resolver2 = job(successor.next, 3, { access: 'Resolve', openingId: successor.openingId });
	const successorAdmitted = send(successor.next, { _tag: 'Admit', job: resolver2 });
	expect(successorAdmitted.work).toMatchObject({ _tag: 'Prompted', jobs: [predecessor, resolver2] });
	const answer = {
		_tag: 'Answered',
		openingId: first.openingId,
		resolverId: 2,
		outcome: { _tag: 'Consumed' }
	} as const;
	const settled = send(successorAdmitted, answer);
	expect(settled.pendingDispatches.size).toBe(0);
	expect(settled.ledger).toMatchObject({ entry: { counters: { actions: 1 } } });
	expect(settled.work).toBe(successorAdmitted.work);
	expect(transition(settled, answer, nativeSlot, 0)).toEqual({ _tag: 'Superseded' });

	const retired = applied(dispatching, { _tag: 'RetirePrompt', prompt: prompt(1) });
	expect(retired.directives).toHaveLength(0);
	const notDispatched = { ...answer, outcome: { _tag: 'NotDispatched', error: failed } } as const;
	const retiredAnswer = send(retired.next, notDispatched);
	expect(retiredAnswer.pendingDispatches.size).toBe(0);
	expect(projectControl(retiredAnswer).prompt).toEqual({ _tag: 'None' });
	expect(send(dispatching, notDispatched).work).toMatchObject({
		_tag: 'Prompted',
		opening: { response: { _tag: 'Open' } }
	});

	const closing = applied(successorAdmitted, { _tag: 'Stop', reason: 'shutdown', closeTask });
	expect(closing.directives).toEqual([{ _tag: 'DismissPhysicalPrompt', openingId: successor.openingId }]);
	expect(admissionError(closing.next, 'Automation')).toMatchObject({ _tag: 'Error', error: { _tag: 'Stopped' } });
	expect(transition(closing.next, { _tag: 'Admit', job: resolver2 }, nativeSlot, 0)).toMatchObject({
		_tag: 'Refused'
	});
	const newResolve = { ...resolve, resolver: resolver2, openingId: successor.openingId };
	expect(transition(closing.next, newResolve, nativeSlot, 0)).toMatchObject({ _tag: 'Refused' });
	const afterStop = prompt(3);
	expect(transition(closing.next, { _tag: 'OpenPrompt', prompt: afterStop }, nativeSlot, 0)).toEqual({
		_tag: 'Superseded'
	});
	expect(send(closing.next, notDispatched).work._tag).toBe('Draining');

	const stoppedDispatching = stop(dispatching);
	expect(shutdownBlocker(stoppedDispatching)._tag).toBe('WorkActive');
	const stoppedSettled = send(stoppedDispatching, notDispatched);
	expect(projectControl(stoppedSettled).prompt).toEqual({ _tag: 'None' });
	expect(stoppedSettled.pendingDispatches.size).toBe(0);
});

test('remote-authority', function () {
	expectTypeOf<DriveInstalled>().not.toExtend<Parameters<HostControl['reportRemoteEvent']>[0]>();
	const peers = hello(hello(hello(sought(), 3), 9), 5);
	expect(peers.remote).toMatchObject({ _tag: 'Binding', drive: { peer: { id: 9 } } });
	const adopted = attached(peers);
	expect(adopted.state.visibilityVersion).toBe(1);
	const activeCheck = verifyGrant(adopted.state.remote, adopted.grant, 'Installing');
	expect(activeCheck.isErr()).toBe(true);
	if (activeCheck.isErr()) {
		expect(activeCheck.error).toBeInstanceOf(PageChangedError);
	}

	const activating = startMove(adopted.state, { _tag: 'Activate', turn }, adopted.slot);
	expect(activating.remote).toBe(adopted.state.remote);
	const applying = apply(activating, adopted.slot);
	assert(applying.remote._tag === 'Binding', 'Expected an agent redrive.');
	expect(applying.remote).toMatchObject({ mode: { _tag: 'Redrive' }, drive: { steering: 'agent' } });
	const ack = applied(applying, { _tag: 'DriveAcked', drive: applying.remote.drive }, adopted.slot);
	expect(ack.directives).toHaveLength(0);
	expect(ack.next.visibilityVersion).toBe(1);
	assert(ack.next.remote._tag === 'Attached', 'Redrive must not acquire a new grant.');
	expect(ack.next.remote.grant).toBe(adopted.grant);
	const driving = arrive(ack.next, adopted.slot);
	const hiddenOthers = peerEvent(peerEvent(driving, 3, 2, { _tag: 'Hidden' }, 100), 5, 2, { _tag: 'Hidden' }, 100);
	const lostLast = applied(
		hiddenOthers,
		{ _tag: 'Peer', peer: peer(9), sequence: 2, change: { _tag: 'Hidden' } },
		noPage,
		100
	);
	expect(lostLast.directives).toEqual([{ _tag: 'RevokeGrant', grant: adopted.grant }]);
	const clock = pendingClock(lostLast.next);
	expect(clock.deadline).toBe(5_100);
	const recovery = attached(peerEvent(lostLast.next, 9, 3, { _tag: 'Visible' }, 4_000));
	expect(transition(recovery.state, { _tag: 'Expired', clock }, recovery.slot, 5_100)).toEqual({
		_tag: 'Superseded'
	});
	const expired = applied(lostLast.next, { _tag: 'Expired', clock }, noPage, 5_100);
	expect(expired.next.remote).toMatchObject({ _tag: 'Gone' });
	expect(expired.next.visibilityVersion).toBe(lostLast.next.visibilityVersion + 1);
	expect(transition(expired.next, { _tag: 'Expired', clock }, noPage, 5_101)._tag).toBe('Superseded');

	const waiting = sought(0);
	const oldClock = pendingClock(waiting);
	const extended = startMove(waiting, { _tag: 'Activate', turn }, noPage, 2_000);
	const extendedClock = pendingClock(extended);
	expect(extendedClock).not.toBe(oldClock);
	expect(extendedClock).toEqual({ id: oldClock.id, deadline: 7_000 });
	expect(transition(extended, { _tag: 'Expired', clock: oldClock }, noPage, 5_000)).toEqual({
		_tag: 'Superseded'
	});

	const stale = adoption(hello(sought(), 9));
	const switched = send(stale.adopting, { _tag: 'Target', target: 2 }, noPage);
	expect(transition(switched, stale.event, stale.slot, 0)).toEqual({ _tag: 'Superseded' });
	expect(transition(stale.adopting, stale.event, noPage, 0)).toEqual({ _tag: 'Superseded' });
	expect(
		transition(
			stale.adopting,
			{ ...stale.event, document: { ...stale.event.document, sourceRevision: 77 } },
			stale.slot,
			0
		)._tag
	).toBe('Superseded');
});

test('replacement-and-shutdown', function () {
	const s = startMove(initialSession(config), headed);
	const applying = apply(s);
	const url = document.url;
	expect(
		transition(
			applying,
			{ _tag: 'CommitOldChildRetiring', claim: s.owner.claim, targetUrl: url + '/stale' },
			nativeSlot,
			0
		)
	).toMatchObject({ _tag: 'Refused', error: { _tag: 'PageChanged' } });
	const irreversible = retireOldChild(applying);
	expect(irreversible.owner).toMatchObject({
		op: { strategy: { commit: { _tag: 'OldChildRetiring', targetUrl: url } } }
	});

	const closing = stop(irreversible);
	expect(closing.owner._tag).toBe('Moving');
	expect(transition(closing, finishOk, noPage, 0)._tag).toBe('Superseded');
	expect(transition(closing, { _tag: 'Admit', job: job(closing, 1, { access: 'Write' }) }, noPage, 0)._tag).toBe(
		'Refused'
	);
	const drained = settleReplacement(closing, Result.ok());
	expect(send(drained, finishOk, noPage).owner._tag).toBe('Stopped');
	const newChild = {
		...nativeSlot,
		version: 2,
		document: { ...document, grant: { _tag: 'Native', grantId: 2, contextId: 'replacement' } }
	} as const;
	const live = confirmNewChild(irreversible, newChild);
	expect(arrive(live, newChild)).toMatchObject({ owner: { _tag: 'Manual' }, display: 'Headed' });

	const inPlace = startMove(initialSession({ ...config, initialDisplay: 'Headed' }), headed);
	const inPlaceApplying = apply(inPlace);
	expect(inPlaceApplying.owner).toMatchObject({
		_tag: 'Moving',
		op: { _tag: 'SwitchMode', strategy: { _tag: 'InPlaceToManual' } }
	});
	expect(arrive(inPlaceApplying)).toMatchObject({ owner: { _tag: 'Manual' }, display: 'Headed' });
});

test('evidence-publication', function () {
	const remote = attached();
	const claim = job(remote.state, 1, { access: 'Commit' });
	const running = send(remote.state, { _tag: 'Admit', job: claim }, remote.slot);
	const identity: CommitIdentity = {
		jobId: claim.jobId,
		epoch: claim.epoch,
		attribution: claim.attribution,
		callId: 'c1',
		turn: 1,
		status: 'done'
	};
	const product: PreparedEvidenceProduct = {
		productId: 1,
		document: remote.slot.document,
		identity,
		token: { tokenId: 'opaque', payload: 'prepared' },
		counters: { steps: 0, observations: 0, actions: 0, snapshots: 0 }
	};
	const publish = { _tag: 'Publish', job: claim, product } as const;
	const revoked = peerEvent(running, 9, 2, { _tag: 'Hidden' }, 0);
	expect(transition(revoked, publish, remote.slot, 0)).toMatchObject({ error: { _tag: 'PageChanged' } });
	const changedSource = { ...remote.slot, document: { ...remote.slot.document, sourceRevision: 1 } };
	expect(transition(running, publish, changedSource, 0)).toMatchObject({ error: { _tag: 'PageChanged' } });
	expect(transition(running, { ...publish, job: { ...claim } }, remote.slot, 0)).toMatchObject({
		_tag: 'Refused'
	});
	const wrongCounters = { ...product, counters: { ...product.counters, observations: 1 } };
	expect(transition(running, { ...publish, product: wrongCounters }, remote.slot, 0)).toMatchObject({
		_tag: 'Refused'
	});
	for (const mismatch of [
		{ ...identity, jobId: 4 },
		{ ...identity, attribution: scoped }
	]) {
		expect(
			transition(running, { ...publish, product: { ...product, identity: mismatch } }, remote.slot, 0)
		).toMatchObject({ _tag: 'Refused' });
	}

	const started = transition(running, publish, remote.slot, 0);
	assert(started._tag === 'Changed', 'Expected publication.');
	expect(started.next.ledger).toMatchObject({ entry: { _tag: 'Publishing', product } });
	expect(transition(started.next, publish, remote.slot, 0)._tag).toBe('Refused');
	const closing = stop(started.next);
	expect(closing.ledger).toBe(started.next.ledger);

	const settle = {
		_tag: 'PublicationSettled',
		jobId: claim.jobId,
		productId: product.productId,
		outcome: { _tag: 'Failed', error: failed }
	} as const;
	expect(transition(closing, finishOk, noPage, 0)._tag).toBe('Superseded');
	expect(transition(closing, { ...settle, productId: 2 }, noPage, 0)._tag).toBe('Superseded');
	const exit = { _tag: 'Exit', job: claim, exit: idle } as const;
	const exitedFirst = send(closing, exit);
	expect(shutdownBlocker(exitedFirst)).toEqual({ _tag: 'PublishingEvidence' });
	expect(transition(exitedFirst, finishOk, noPage, 0)._tag).toBe('Superseded');
	const settledFirst = send(closing, settle);
	expect(settledFirst.ledger).toMatchObject({ entry: { _tag: 'Failed', counters: product.counters } });
	assert(
		settledFirst.ledger._tag !== 'Unselected' && settledFirst.ledger.entry._tag === 'Failed',
		'Expected the stored publication error.'
	);
	expect(settledFirst.ledger.entry.error).toBe(failed);
	expect(transition(settledFirst, settle, nativeSlot, 0)._tag).toBe('Superseded');
	expect(transition(settledFirst, finishOk, noPage, 0)._tag).toBe('Superseded');
	expect(send(send(settledFirst, exit), finishOk).phase._tag).toBe('Stopped');
	const succeeded = send(started.next, { ...settle, outcome: { _tag: 'Committed' } });
	expect(succeeded.ledger).toMatchObject({ entry: { _tag: 'Committed', status: identity.status } });

	for (const recordingMode of ['TextOnly', 'RecordsBrowser'] as const) {
		const s = initialSession({ ...config, recordingMode });
		const observed = send(s, {
			_tag: 'Deliver',
			recipient: { epoch: s.owner.claim, attribution: shared },
			content: { _tag: 'TextObservation' }
		});
		expect(observed.ledger).toMatchObject({
			entry: { counters: { observations: recordingMode === 'TextOnly' ? 1 : 0 } }
		});
	}
	const scopedStart = initialSession({ ...config, accountingMode: 'Scoped' });
	const s1 = { ...turn, attribution: scoped };
	const scopedObserving = move(scopedStart, { _tag: 'Activate', turn: s1 });
	expect(scopedObserving.ledger).toMatchObject({
		_tag: 'Selected',
		key: 's1',
		entry: { counters: { observations: 0 } }
	});
	const scopedReady = deliverInitial(scopedObserving, nativeSlot, scoped).next;
	const sameKey = move(scopedReady, { _tag: 'Activate', turn: { ...s1, order: 2 } });
	expect(sameKey.ledger).toBe(scopedReady.ledger);
	expect(deliverInitial(sameKey, nativeSlot, scoped)).toMatchObject({ count: 2 });
	const transferred = move(sameKey, { _tag: 'Transfer', key: 's2' });
	const retry = transition(
		transferred,
		{ _tag: 'Move', expected: transferred.owner.claim, op: { _tag: 'Activate', turn: { ...s1, order: 3 } } },
		nativeSlot,
		0
	);
	expectRefused(retry, TRANSFERRED_MESSAGE);
	expect(transferred.ledger).toMatchObject({
		key: 's2',
		entry: { counters: { observations: 0 } },
		retired: new Set(['s1'])
	});
});

test('production observation delivery commits neither history nor accounting when either witness is stale', async function () {
	let sample = 1;
	let witness: 'Current' | 'Stale' = 'Stale';
	const captures = createStateCell(initialObservationHistory());
	const { session, authority, readTarget } = sessionFixture({
		page: {
			stageHistory(next) {
				return captures.stageSet(next);
			}
		},
		commands: {
			async perform() {
				const target = readTarget();
				const document = witness === 'Stale' ? targetAt(2).document : target.document;
				return Result.ok({
					...observed(target),
					document,
					publication: {
						_tag: 'Outward',
						propose() {
							return commitCaptureHistory(captures.get(), {
								ticketSample: sample,
								document,
								refMode: 'Auto',
								projection: { _tag: 'SuppressedByPrivacy' },
								screenshotUpdate: { _tag: 'Clear' },
								outlineUpdate: { _tag: 'Shown', pathAndQuery: '/new' },
								errorUpdate: { browser: 7, network: 8 }
							});
						}
					}
				});
			}
		}
	});
	const s = authority.cell.get();
	const offer = openPrompt(s, prompt(1));
	const history = {
		...captures.get(),
		refs: refTransition(captures.get().refs, {
			_tag: 'Reserve',
			sample: 2,
			owner: s.owner.claim,
			document: readTarget().document
		})
	};
	captures.set(history);
	const seen: number[][] = [];
	const unsubscribe = authority.cell.subscribe((value) => {
		assert(value.ledger._tag === 'Shared');
		const observation = [value.ledger.entry.counters.observations, captures.get().errorWatermark.browser];
		const last = seen.at(-1);
		if (last === undefined || last[0] !== observation[0] || last[1] !== observation[1]) {
			seen.push(observation);
		}
	});
	function observe() {
		return session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' });
	}
	try {
		expect(
			transition(
				offer.next,
				{
					_tag: 'Deliver',
					recipient: { epoch: s.owner.claim, attribution: shared },
					content: { _tag: 'Prompt', openingId: offer.openingId }
				},
				noPage,
				0
			)
		).toEqual({ _tag: 'Superseded' });
		sample = 2;
		expect((await observe()).isErr()).toBe(true);
		witness = 'Current';
		sample = 1;
		expect((await observe()).isErr()).toBe(true);
		expect(authority.cell.get().ledger).toBe(s.ledger);
		expect(captures.get()).toBe(history);
		expect(history).toMatchObject({
			refs: { _tag: 'Sampling', sample: 2 },
			lastScreen: { _tag: 'None' },
			outline: { _tag: 'None' },
			errorWatermark: { browser: 0, network: 0 }
		});
		expect(seen).toEqual([[0, 0]]);
		sample = 2;
		expect((await observe()).unwrap()).toMatchObject({ _tag: 'Done', screenshot: 'DQ4P' });
		expect(seen).toEqual([
			[0, 0],
			[1, 7]
		]);
	} finally {
		unsubscribe();
		expect((await session.close()).isOk()).toBe(true);
	}
});

test('execution-limits-and-prompt-presentation', function () {
	const s = initialSession(config);
	const claim = job(s, 1, { access: 'Write' });
	const running = send(s, { _tag: 'Admit', job: claim });
	const counter = { _tag: 'Reserve', job: claim, counter: 'steps', limit: 1, error: failed } as const;
	const counted = applied(running, counter);
	expect(counted).toMatchObject({ _tag: 'Accepted', count: 1 });
	expectRefused(transition(counted.next, counter, nativeSlot, 0), 'failed');
	expect(counted.next.ledger).toMatchObject({ entry: { counters: { steps: 1, actions: 0 } } });
	expect(applied(counted.next, { _tag: 'ChargeAction', job: claim })).toMatchObject({ _tag: 'Accepted', count: 1 });

	const script = send(counted.next, { _tag: 'Dispatch', job: claim, dispatch: { _tag: 'BeginScript' } });
	const log = {
		_tag: 'Dispatch',
		job: claim,
		dispatch: { _tag: 'SetScriptLog', logs: { _tag: 'Open', block: 'é'.repeat(2_048) } }
	} as const;
	const logging = send(script, log);
	expect(logging.executions.get(1)).toMatchObject({ _tag: 'Script', logs: log.dispatch.logs });
	expectRefused(
		transition(
			logging,
			{ ...log, dispatch: { ...log.dispatch, logs: { _tag: 'Open', block: log.dispatch.logs.block + 'x' } } },
			nativeSlot,
			0
		),
		'Script log exceeds 4096 bytes.'
	);

	const suppressed = openPrompt(logging, prompt(1));
	expect(suppressed.directives).toHaveLength(0);
	expect(transition(suppressed.next, { _tag: 'OpenPrompt', prompt: prompt(1) }, nativeSlot, 0)).toEqual({
		_tag: 'Superseded'
	});
	const other = prompt(2);
	expect(transition(suppressed.next, { _tag: 'OpenPrompt', prompt: other }, nativeSlot, 0)).toEqual({
		_tag: 'Superseded'
	});
	const finalized = applied(suppressed.next, { _tag: 'FinishScript', job: claim, prefix: 'script report' });
	expect(finalized.directives).toMatchObject([
		{
			_tag: 'PresentPrompt',
			jobId: 1,
			presented: {
				kind: 'Initial',
				prefix: { _tag: 'Prefix', text: 'script report' }
			}
		}
	]);
	const changed = applied(finalized.next, { _tag: 'Document' }, noPage);
	expect(changed.directives).toEqual([{ _tag: 'DismissPhysicalPrompt', openingId: suppressed.openingId }]);
	expect(transition(changed.next, { _tag: 'Document' }, noPage, 0)._tag).toBe('Superseded');
	expect(send(changed.next, { _tag: 'Exit', job: claim, exit: idle }).work._tag).toBe('Idle');
});

test('drive-failure-falls-back-and-revokes-only-the-failed-grant', function () {
	const peers = hello(hello(hello(sought(), 3), 9), 5);
	const high = adoption(peers);
	const fallback = applied(high.adopting, { _tag: 'DriveFailed', drive: high.grant.drive }, noPage);
	expect(fallback.directives).toEqual([{ _tag: 'RevokeGrant', grant: high.grant }]);
	expect(fallback.next.remote).toMatchObject({ _tag: 'Binding', drive: { peer: { id: 5 } } });
	expect(transition(fallback.next, { _tag: 'DriveFailed', drive: high.grant.drive }, noPage, 0)).toEqual({
		_tag: 'Superseded'
	});
	const only = adoption(hello(sought(), 9));
	const failedLast = applied(only.adopting, { _tag: 'DriveFailed', drive: only.grant.drive }, noPage);
	expect(failedLast.directives).toEqual([{ _tag: 'RevokeGrant', grant: only.grant }]);
	expect(failedLast.next.remote._tag).toBe('Gone');
});

test('already-headed-activation-switches-to-manual-without-a-replacement', function () {
	const s = initialSession({ ...config, initialDisplay: 'Headed' });
	const active = deliverInitial(move(s, { _tag: 'Activate', turn })).next;
	const switching = startMove(active, headed);
	expect(switching.owner).toMatchObject({ op: { strategy: { _tag: 'InPlaceToManual' } } });
	const applying = apply(switching);
	const manual = arrive(applying);
	expect(manual).toMatchObject({
		owner: { _tag: 'Manual' },
		display: 'Headed',
		holds: { _tag: 'Open' }
	});
	const { next: waiting } = openPrompt(manual, prompt(1));
	for (const intruder of [
		{ ...caller, sessionId: 's2' },
		{ _tag: 'Anonymous', callId: 'anonymous' }
	] as const) {
		expectRefused(
			transition(
				waiting,
				{ _tag: 'Move', expected: waiting.owner.claim, op: { ...headless, caller: intruder } },
				nativeSlot,
				0
			),
			STALE_MESSAGE
		);
	}
	const host = { ...job(manual, 1, { access: 'Write' }), by: 'host' } as const;
	expectRefused(transition(manual, { _tag: 'Admit', job: host }, nativeSlot, 0), MANUAL_MODE_MESSAGE);
	expect(send(manual, { _tag: 'Admit', job: { ...host, by: 'person' } }).work._tag).toBe('Running');
	expect(startMove(waiting, headless).owner).toMatchObject({ _tag: 'Moving', op: headless });
});

test('pending-prompt-dispatch-is-a-shutdown-blocker-even-after-exit', function () {
	const offer = openPrompt(initialSession(config), prompt(1));
	const resolver = job(offer.next, 1, { access: 'Resolve', openingId: offer.openingId });
	const admitted = send(offer.next, { _tag: 'Admit', job: resolver });
	const claimed = send(admitted, {
		_tag: 'Resolve',
		resolver,
		openingId: offer.openingId,
		nextPrompt: { _tag: 'Keep' }
	});
	const exited = send(claimed, { _tag: 'Exit', job: resolver, exit: idle });
	const closing = stop(send(exited, { _tag: 'RetirePrompt', prompt: prompt(1) }));
	expect(closing.work._tag).toBe('Idle');
	expect(shutdownBlocker(closing)).toEqual({ _tag: 'PendingDispatch' });
	expect(transition(closing, finishOk, noPage, 0)._tag).toBe('Superseded');
	const drained = send(closing, {
		_tag: 'Answered',
		openingId: offer.openingId,
		resolverId: resolver.jobId,
		outcome: { _tag: 'FailedAfterDispatch', error: failed }
	});
	expect(drained.pendingDispatches.size).toBe(0);
	expect(drained.ledger).toMatchObject({ entry: { counters: { actions: 0 } } });
	expect(send(drained, finishOk).phase._tag).toBe('Stopped');
});

test('a move refuses a mode switch and a transfer for a released turn', function () {
	const s = initialSession({ ...config, accountingMode: 'Scoped' });
	const released = startMove(s, { _tag: 'Release', turn });
	for (const op of [
		{ ...headed, attribution: scoped },
		{ _tag: 'Transfer', key: 's2' }
	] as const) {
		expect(startMove(s, op).owner._tag).toBe('Moving');
		expectRefused(
			transition(released, { _tag: 'Move', expected: released.owner.claim, op }, nativeSlot, 0),
			STALE_MESSAGE
		);
	}
});

test('a move refuses a mode switch over an open prompt', function () {
	const { next: prompted } = openPrompt(initialSession(config), prompt(1));
	expectRefused(
		transition(prompted, { _tag: 'Move', expected: prompted.owner.claim, op: headed }, nativeSlot, 0),
		PENDING_PROMPT_MESSAGE
	);
});
