import { getEventListeners } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { Result } from 'better-result';
import { afterEach, expect, onTestFinished, test, vi } from 'vite-plus/test';

import { createCleanupStack } from '../../src/core/cleanup.ts';
import { createCommandExecutor } from '../../src/core/commands.ts';
import type { PublishedEvidenceReply, ResolvedCompletionPolicy, ResolvedSessionPolicy } from '../../src/core/config.ts';
import { BROWSER_TOOL_IDS, LEASE_RETIRE_TIMEOUT_MS, WRITE_ORDINARY_DEADLINE_MS } from '../../src/core/constants.ts';
import {
	createEvidenceIoTracker,
	createLaneMutex,
	createSessionAuthorityOwner,
	createSessionController,
	createSessionTransaction,
	createWriteGate
} from '../../src/core/control.ts';
import type { AppTargetHost, AppTargetState } from '../../src/core/control.ts';
import type { CommandReply, JobRuntime } from '../../src/core/control.ts';
import { uncertain } from '../../src/core/driver-support.ts';
import type {
	BrowserDriver,
	DispatchPermit,
	DocumentDriver,
	DriverBindingState,
	PhysicalWriteFailure,
	PhysicalRequest,
	PhysicalReply,
	PreparedWrite,
	WriteGate,
	WriteTarget,
	WriteUnitSpec
} from '../../src/core/driver.ts';
import type { BrowserError, DriverError } from '../../src/core/errors.ts';
import {
	abortedError,
	attachAcquisitionCleanup,
	commandCause,
	pageChangedError,
	refusedError,
	PageCrashedError,
	CdpProtocolError,
	RefusedError,
	UnsupportedCapabilityError,
	CleanupFailedError,
	NONE_CLEANUP,
	extractCleanupFailure,
	stoppedError,
	driverFailure
} from '../../src/core/errors.ts';
import type { BrowserText } from '../../src/core/format.ts';
import { createPageController, createRouteMemory } from '../../src/core/page.ts';
import type { NavigationIntent, PageController } from '../../src/core/page.ts';
import { createJournalPublisher, createPrivacyVault } from '../../src/core/privacy.ts';
import { initialObservationHistory } from '../../src/core/ref-machine.ts';
import { createScriptCommandRunner, hostRuntimeCheck, resolveScriptRuntime } from '../../src/core/script-runner.ts';
import {
	AUTONOMOUS_ASK_OUTPUT,
	grantStatus,
	initialSession,
	INTERRUPTED_WRITE_OUTPUT,
	MANUAL_MODE_MESSAGE,
	PENDING_PROMPT_MESSAGE,
	projectControl,
	STALE_MESSAGE,
	USER_CONTROLLING_OUTPUT,
	verifyGrant
} from '../../src/core/session-machine.ts';
import type {
	AttemptId,
	DocumentId,
	DriveId,
	DriverPublication,
	PeerId,
	RemoteGrant,
	JobClaim,
	OwnerId,
	PromptDispatchOutcome,
	SessionState
} from '../../src/core/session-machine.ts';
import { EMPTY_ACTIVITY } from '../../src/core/settle.ts';
import { NO_CANCEL, createStateCell } from '../../src/core/signal.ts';
import { resolveToolPlan } from '../../src/core/tool-schema.ts';
import {
	NON_INPUT,
	browserDriver,
	capturedImage,
	documentDriver,
	fixturePolicy,
	liveBinding,
	observed,
	readySlot,
	observeReactions,
	REACTIONS_OBSERVABLE,
	sessionFixture,
	targetAt,
	createFixtureProjector,
	unexpected
} from '../fixtures/core.ts';

function unit(target: WriteTarget, op: string, stepIndex = 0) {
	return {
		target,
		op,
		stepIndex,
		check: { _tag: 'Standard' },
		units: { _tag: 'Single' },
		deadlineMs: WRITE_ORDINARY_DEADLINE_MS
	} as const;
}

function fixture() {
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
		epoch: initial.owner.claim,
		by: 'agent',
		attribution: { _tag: 'Shared' }
	};
	const state: SessionState = { ...initial, work: { _tag: 'Running', job } };
	const abort = new AbortController();
	const verifyWriteTarget = vi.fn<PageController['verifyWriteTarget']>(function verify() {
		return Result.ok();
	});
	const retireLease = vi.fn(async function retire(_target: WriteTarget): Promise<Result<void, CleanupFailedError>> {
		return Result.ok();
	});
	const gate = createWriteGate({
		job,
		signal: abort.signal,
		getState() {
			return state;
		},
		page: { verifyWriteTarget, retireLease },
		onLateCleanup: unexpected
	});
	const target = targetAt(1);
	const release = vi.fn(function release() {
		return Result.ok();
	});
	const submit = vi.fn(async function submit() {
		return Result.ok('applied');
	});
	const spec: WriteUnitSpec<string> = {
		...unit(target, 'drag'),
		_tag: 'Input',
		cleanup: { _tag: 'Required', release },
		submit
	};
	return { gate, abort, job, verifyWriteTarget, retireLease, target, release, submit, spec };
}

afterEach(function resetClock() {
	vi.useRealTimers();
});

test('lane-cancellation-preserves-fifo-and-drains-all-permits', async function () {
	const lane = createLaneMutex();
	const first = (await lane.acquire(NO_CANCEL, 'Queue')).unwrap();
	const abort = new AbortController();
	const cancelled = lane.acquire({ _tag: 'Signal', signal: abort.signal }, 'Queue');
	const second = lane.acquire(NO_CANCEL, 'Queue');
	const third = lane.acquire(NO_CANCEL, 'Queue');
	const drained = vi.fn();
	void lane.drain().then(drained);
	expect(getEventListeners(abort.signal, 'abort')).toHaveLength(1);
	abort.abort('cancel waiter');
	expect(await cancelled).toMatchObject({ error: { _tag: 'Aborted', phase: 'Queue' } });
	expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
	first.release();
	const two = (await second).unwrap();
	first.release();
	expect(drained).not.toHaveBeenCalled();
	two.release();
	(await third).unwrap().release();
	await lane.drain();
	expect(drained).toHaveBeenCalledTimes(1);
});

test('lane-abort-after-grant-skips-work-and-releases-the-permit', async function () {
	const lane = createLaneMutex();
	const abort = new AbortController();
	const work = vi.fn(async function run() {
		return Result.ok();
	});
	const queued = lane.withPermit({ _tag: 'Signal', signal: abort.signal }, work);
	abort.abort('cancel grant');
	expect(await queued).toMatchObject({ error: { _tag: 'Aborted' } });
	expect(work).toHaveBeenCalledTimes(0);
	await lane.drain();
});

test('write-gate-authorization-cleanup-and-non-replay', async function () {
	const { gate, target, abort, retireLease, spec, release, verifyWriteTarget } = fixture();
	const denied = stoppedError('Credential field changed.');
	verifyWriteTarget.mockReturnValueOnce(Result.err(denied));
	const blocked = await gate.runUnit({
		...spec,
		check: {
			_tag: 'CredentialField',
			expectedOrigin: 'https://example.test',
			expectedRef: 'password',
			expectedEpoch: 1,
			field: { leaseId: target.lease.id, contextId: 'fixture', elementId: 'password' }
		}
	});
	expect(blocked).toMatchObject({ error: { _tag: 'Stopped', message: denied.message } });
	expect(spec.submit).toHaveBeenCalledTimes(0);
	expect(release).toHaveBeenCalledTimes(0);
	expect(gate.progress().currentUnit._tag).toBe('Prepared');
	const physical = Promise.withResolvers<Result<string, PhysicalWriteFailure>>();
	const sent = vi.fn(function submitDrag() {
		return physical.promise;
	});
	const releaseInput = vi.fn(function releaseButton() {
		expect(gate.progress().currentUnit._tag).toBe('SubmittedUncertain');
		return Result.ok();
	});
	const drag = gate.runUnit({ ...spec, submit: sent, cleanup: { _tag: 'Required', release: releaseInput } });
	abort.abort('cancel drag');
	expect(releaseInput).toHaveBeenCalledTimes(0);
	const cause = new CdpProtocolError({
		method: 'Input.dispatchMouseEvent',
		code: -1,
		route: 'Target',
		message: 'Lost reply.'
	});
	physical.resolve(
		Result.err({ cause, disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } }, cleanup: NONE_CLEANUP })
	);
	const failed = await drag;
	expect(failed.isErr() && failed.error === cause).toBe(true);
	expect(releaseInput).toHaveBeenCalledTimes(1);
	expect(retireLease).toHaveBeenCalledTimes(0);
	expect((await gate.runUnit({ ...spec, submit: sent })).isErr()).toBe(true);
	expect(sent).toHaveBeenCalledTimes(1);
	expect(gate.progress().currentUnit._tag).toBe('SubmittedUncertain');
});

test('wedged-submit-aborts-deadline-and-retires-only-captured-lease', async function () {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const { gate, target, retireLease, spec } = fixture();
	const order: string[] = [];
	const released = Promise.withResolvers<Result<void, never>>();
	const pending = Promise.withResolvers<Result<string, PhysicalWriteFailure>>();
	const timed = gate.runUnit({
		...spec,
		submit(permit) {
			permit.signal.addEventListener('abort', function timedOut() {
				order.push('deadline');
			});
			return pending.promise;
		},
		cleanup: {
			_tag: 'Required',
			release() {
				order.push('release');
				return released.promise;
			}
		}
	});
	await vi.advanceTimersByTimeAsync(WRITE_ORDINARY_DEADLINE_MS - 1);
	expect(order).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(order).toEqual(['deadline', 'release']);
	expect(retireLease).toHaveBeenCalledTimes(0);
	await vi.advanceTimersByTimeAsync(LEASE_RETIRE_TIMEOUT_MS);
	expect(await timed).toMatchObject({ error: { _tag: 'Aborted', phase: 'Write' } });
	expect(retireLease).toHaveBeenCalledExactlyOnceWith(target);
	expect(gate.cleanupAttachment()).toMatchObject({
		_tag: 'Failed',
		error: { failures: [{ step: 'release input' }] }
	});
	expect(gate.progress().currentUnit._tag).toBe('SubmittedUncertain');
	released.resolve(Result.ok());
	pending.resolve(Result.ok('late'));
	expect(retireLease).toHaveBeenCalledTimes(1);
});

test('physical-unit-and-delivery-finalization', async function () {
	for (const timing of ['BeforeThird', 'AfterThird', 'Authorization', 'LostReply'] as const) {
		const { gate, spec, abort, retireLease, verifyWriteTarget } = fixture();
		const cause = stoppedError('Lost third write.');
		const submitted = vi.fn(async function field(): Promise<Result<string, PhysicalWriteFailure>> {
			if (submitted.mock.calls.length === 3) {
				if (timing === 'AfterThird') {
					abort.abort('cancel after third submission');
				} else if (timing === 'LostReply') {
					return Result.err({
						cause,
						disposition: { _tag: 'Uncertain', units: { _tag: 'Multi', applied: 0, total: 3 } },
						cleanup: NONE_CLEANUP
					});
				}
			}
			return Result.ok('confirmed');
		});
		const multi: WriteUnitSpec<string> = {
			...spec,
			op: 'form',
			units: { _tag: 'Multi', applied: 0, total: 3 },
			submit: submitted
		};
		expect((await gate.runUnit(multi)).isOk()).toBe(true);
		expect((await gate.runUnit(multi)).isOk()).toBe(true);
		if (timing === 'BeforeThird') {
			abort.abort('cancel after two fields');
		} else if (timing === 'Authorization') {
			verifyWriteTarget.mockReturnValueOnce(Result.err(cause));
		}
		expect((await gate.runUnit(multi)).isErr()).toBe(true);
		expect(submitted).toHaveBeenCalledTimes(timing === 'BeforeThird' || timing === 'Authorization' ? 2 : 3);
		expect(gate.progress()).toEqual({
			completedSteps: 0,
			currentUnit: {
				_tag: timing === 'LostReply' ? 'SubmittedUncertain' : timing === 'AfterThird' ? 'Applied' : 'Prepared',
				stepIndex: 0,
				op: 'form',
				units: { _tag: 'Multi', applied: timing === 'AfterThird' ? 3 : 2, total: 3 }
			}
		});
		if (timing === 'LostReply') {
			expect((await gate.runUnit(multi)).isErr()).toBe(true);
			expect(retireLease).toHaveBeenCalledTimes(0);
			expect(submitted).toHaveBeenCalledTimes(3);
		}
	}
});

test('stale-viewer-witness-fails-before-any-physical-submission', async function () {
	const { gate, spec, target, job, verifyWriteTarget, submit } = fixture();
	// SAFETY: The fixture uses this distinct claim to simulate a stale owner.
	const stale = (job.epoch + 1) as OwnerId;
	verifyWriteTarget.mockImplementation((pinned, check) =>
		check._tag === 'PersonInput' &&
		(check.expectedOwner !== job.epoch || check.expectedGeneration !== pinned.document.generation)
			? Result.err(pageChangedError())
			: Result.ok()
	);
	for (const [owner, generation] of [
		[stale, target.document.generation],
		[job.epoch, targetAt(2).document.generation]
	] as const) {
		const result = await gate.runUnit({
			...spec,
			check: { _tag: 'PersonInput', expectedOwner: owner, expectedGeneration: generation }
		});
		expect(result).toMatchObject({ error: { _tag: 'PageChanged' } });
	}
	expect(verifyWriteTarget).toHaveBeenCalledTimes(2);
	expect(submit).toHaveBeenCalledTimes(0);
});

function plain(text: string) {
	return { output: text, factInserts: [] };
}

function reply(text: string): CommandReply {
	return { _tag: 'Reply', reply: plain(text) };
}

test('await-displacement-resolves-and-cancel-detaches-100-observers', async function () {
	const runtime = Promise.withResolvers<JobRuntime>();
	const finish = Promise.withResolvers<void>();
	const { session, authority, readTarget } = sessionFixture({
		commands: {
			async perform({ job, kind }) {
				if (kind === 'InitialObserve') {
					return Result.ok(observed(readTarget()));
				}
				runtime.resolve(job);
				await finish.promise;
				return Result.ok(reply('done'));
			}
		}
	});
	const dispatch = session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' });
	const job = await runtime.promise;
	await new Promise<void>((resolve) => setImmediate(resolve));
	const baseline = authority.cell.listenerCount();
	for (let count = 0; count < 100; count++) {
		const abort = new AbortController();
		const waiting = job.awaitDisplacement({ _tag: 'Signal', signal: abort.signal });
		expect(authority.cell.listenerCount()).toBe(baseline + 1);
		abort.abort('stop observation');
		expect(await waiting).toMatchObject({ error: { _tag: 'Aborted' } });
		expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
	}
	expect(authority.cell.listenerCount() - baseline).toBe(0);
	const displaced = job.awaitDisplacement(NO_CANCEL);
	const transfer = session.host.drive({
		_tag: 'Activate',
		turn: { session: 'next', order: 1 },
		attribution: { _tag: 'Shared' }
	});
	expect((await displaced).isOk()).toBe(true);
	finish.resolve();
	expect((await dispatch).unwrap()).toEqual({ _tag: 'Done', output: STALE_MESSAGE });
	expect((await transfer).isOk()).toBe(true);
	expect((await session.close()).isOk()).toBe(true);
	expect(authority.cell.listenerCount()).toBe(0);
});

test('command-failed-envelope-vs-stopped-report', async function () {
	const privateText = 'private-fixture-secret';
	const { session, privacy, readTarget } = sessionFixture({
		commands: {
			async perform({ command, job }) {
				job.writeGate.completeStep();
				if (command._tag !== 'Act') {
					return Result.err(stoppedError('Unexpected command.'));
				}
				if (command.steps[0].command._tag === 'ActWait') {
					return Result.ok(report('Stopped: the ref is stale.'));
				}
				const cause = new CdpProtocolError({
					message: privateText,
					method: 'Input.dispatchMouseEvent',
					route: 'Target',
					code: -1
				});
				return (
					await job.writeGate.runUnit({
						...unit(readTarget(), 'click', 1),
						...NON_INPUT,
						async submit() {
							return Result.err({
								cause,
								disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
								cleanup: NONE_CLEANUP
							});
						}
					})
				).map(() => reply('unexpected success'));
			}
		}
	});
	privacy.registerPrivate(privateText);
	const click = { action: 'click', x: 2, y: 3 };
	const wait = { action: 'wait', milliseconds: 1 };
	expect((await session.dispatch(BROWSER_TOOL_IDS.act, { steps: [wait, click, click] })).unwrap()).toEqual({
		_tag: 'Done',
		output: 'Stopped: the ref is stale.'
	});
	const failed = await session.dispatch(BROWSER_TOOL_IDS.act, { steps: [click, click, click] });
	expect(failed).toMatchObject({
		error: {
			_tag: 'CommandFailed',
			cause: { _tag: 'CdpProtocolError' },
			progress: { completedSteps: 1, currentUnit: { _tag: 'SubmittedUncertain' } }
		}
	});
	expect(JSON.stringify(failed)).not.toContain(privateText);
	expect((await session.close()).isOk()).toBe(true);
});

test('host-control-inline-dialog-without-opening-joins-its-watcher', async function () {
	const { session, authority } = sessionFixture({
		commands: {
			async perform({ job }) {
				expect(job.dispatch({ _tag: 'BeginBatch', total: 2 }).isOk()).toBe(true);
				await new Promise<void>((resolve) => setImmediate(resolve));
				const before = authority.cell.listenerCount();
				const result = await job.withInlineDialogs([{ _tag: 'Dismiss' }], async function action() {
					expect(authority.cell.listenerCount()).toBe(before + 1);
					return Result.ok(reply('action ran'));
				});
				expect(authority.cell.listenerCount()).toBe(before);
				expect(result.watcher).toMatchObject({ _tag: 'Clean', answered: 0 });
				return result.action;
			}
		}
	});
	const result = await session.dispatch(BROWSER_TOOL_IDS.act, {
		steps: [
			{ action: 'wait', milliseconds: 1 },
			{ action: 'dialog', decision: 'dismiss' }
		]
	});
	expect(result.unwrap().output).toBe('action ran');
	expect((await session.close()).isOk()).toBe(true);
});

test('switch-mode-in-place-and-irreversible-replacement', async function () {
	for (const mode of ['Success', 'Failure'] as const) {
		const target = targetAt(2);
		const replaceChild = vi.fn();
		const report = vi.fn();
		const onDriverClose = vi.fn(function close() {
			if (mode === 'Failure') {
				throw new Error('Replacement teardown failed.');
			}
		});
		const { session, install } = sessionFixture({
			initialDisplay: 'Headed',
			onDriverClose,
			cleanupReporter: { _tag: 'Callback', fn: report },
			replacement(slot, bind) {
				return {
					_tag: 'Available',
					replacer: {
						replaceChild(params) {
							replaceChild(params);
							if (mode === 'Failure') {
								bind({ _tag: 'Replacing', childId: 1 });
								return {
									settled: Promise.resolve(Result.err(stoppedError('New child refused.'))),
									retire: unexpected
								};
							}
							bind(liveBinding(2));
							slot(target);
							return { settled: Promise.resolve(Result.ok()), retire: unexpected };
						}
					}
				};
			},
			commands: {
				async perform({ kind }) {
					expect(kind).toBe('Observe');
					return Result.ok(observed(target));
				}
			}
		});
		function select(value: string) {
			return session.dispatch(BROWSER_TOOL_IDS.act, { steps: [{ action: 'session_mode', mode: value }] });
		}
		expect((await select('wrong')).isErr()).toBe(true);
		expect(replaceChild).toHaveBeenCalledTimes(0);
		expect((await select('headed')).unwrap().output).toContain('headed mode');
		expect(session.host.current().owner._tag).toBe('Manual');
		expect(replaceChild).toHaveBeenCalledTimes(0);
		const liveUrl = 'https://app.test/dashboard';
		const current = targetAt(1);
		install({ ...current, document: { ...current.document, url: liveUrl } });
		const entered = await select('headless');
		expect(replaceChild).toHaveBeenCalledTimes(1);
		expect(replaceChild).toHaveBeenCalledWith(expect.objectContaining({ targetUrl: liveUrl }));
		if (mode === 'Success') {
			expect(entered.unwrap().output).toContain('Dashboard state');
			expect(session.host.current().display).toBe('Headless');
		} else {
			expect(entered).toMatchObject({ error: { _tag: 'CommandFailed' } });
			const failed = await session.close();
			expect.assert(failed.isErr());
			expect(report).toHaveBeenCalledOnce();
			expect(report.mock.calls[0]?.[0]).toBe(failed.error);
			expect(session.host.current().phase._tag).toBe('Stopped');
			expect((await session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' })).isErr()).toBe(true);
		}
		expect((await session.close()).isOk()).toBe(mode === 'Success');
		expect(onDriverClose).toHaveBeenCalledOnce();
	}
});

const DIALOG_INPUT = { steps: [{ action: 'dialog', decision: 'accept' }] };

function report(text: string, factInserts: BrowserText['factInserts'] = []): CommandReply {
	return { _tag: 'Report', reply: { output: text, factInserts }, observation: { _tag: 'None' } };
}

async function resolvePrompt(job: JobRuntime): Promise<Result<CommandReply, BrowserError>> {
	const resolved = await job.answer({ _tag: 'Accept', input: { _tag: 'Default' } }, 'StopOnPrompt');
	return resolved.map((value) =>
		value._tag === 'Report'
			? { _tag: 'Report', reply: value.reply, observation: { _tag: 'None' } }
			: reply(value._tag)
	);
}

async function openSuccessor(
	predecessor: CommandReply,
	successor: Parameters<ReturnType<typeof sessionFixture>['open']>[1],
	onDriverClose: () => void
) {
	const original = Promise.withResolvers<Result<CommandReply, BrowserError>>();
	const started = Promise.withResolvers<void>();
	const oldDispatch = Promise.withResolvers<Result<PromptDispatchOutcome, DriverError>>();
	const resolving = Promise.withResolvers<void>();
	const { session, open, authority } = sessionFixture({
		onDriverClose,
		commands: {
			async perform({ kind, job }) {
				if (kind === 'ResolvePrompt') {
					return resolvePrompt(job);
				}
				started.resolve();
				return original.promise;
			}
		}
	});
	const first = session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' });
	await started.promise;
	open(1, function dispatch() {
		resolving.resolve();
		return oldDispatch.promise;
	});
	expect((await first).unwrap()._tag).toBe('Prompt');
	const resolution = session.dispatch(BROWSER_TOOL_IDS.act, DIALOG_INPUT);
	await resolving.promise;
	original.resolve(Result.ok(predecessor));
	await authority.cell.waitUntil((s) => s.work._tag === 'Prompted' && s.work.completed.length === 1);
	open(2, successor);
	const prompted = (await resolution).unwrap();
	return { session, open, authority, oldDispatch, prompted };
}

async function consumePrompt() {
	return Result.ok({ _tag: 'Consumed' } as const);
}

test('prompt-successor-resolver-exit-and-close-drain', async function () {
	const closedDriver = vi.fn();
	const dismissSecond = vi.fn(consumePrompt);
	const dismissThird = vi.fn(consumePrompt);
	const { session, open, authority, oldDispatch, prompted } = await openSuccessor(
		report('Original stopped report'),
		dismissSecond,
		closedDriver
	);
	expect(prompted).toMatchObject({
		_tag: 'Prompt',
		output: expect.stringContaining('Another user prompt opened.')
	});
	expect(authority.cell.get().pendingDispatches.size).toBe(1);
	const closing = session.close();
	open(3, dismissThird);
	await Promise.resolve();
	expect(closedDriver).toHaveBeenCalledTimes(0);
	expect(dismissSecond).toHaveBeenCalledTimes(1);
	expect(dismissThird).toHaveBeenCalledTimes(1);
	oldDispatch.resolve(Result.ok({ _tag: 'Consumed' }));
	expect((await closing).isOk()).toBe(true);
	expect(authority.cell.get().pendingDispatches.size).toBe(0);
	const ledger = authority.cell.get().ledger;
	expect(ledger._tag === 'Shared' && ledger.entry.counters.actions).toBe(1);
	expect(closedDriver).toHaveBeenCalledTimes(1);
});

test.each(['before shutdown', 'during shutdown'])(
	'close reports a transferred prompted write’s cleanup failure when it exits %s',
	async function (timing) {
		const submitted = Promise.withResolvers<void>();
		const physical = Promise.withResolvers<Result<void, PhysicalWriteFailure>>();
		const releaseError = stoppedError('Failed to release input after the prompt.');
		const { session, open, authority, readTarget } = sessionFixture({
			commands: {
				async perform({ job }) {
					return (
						await job.writeGate.runUnit({
							_tag: 'Input',
							cleanup: {
								_tag: 'Required',
								release() {
									return Result.err(releaseError);
								}
							},
							...unit(readTarget(), 'click', 1),
							submit() {
								submitted.resolve();
								return physical.promise;
							}
						})
					).map(() => reply('Click applied.'));
				}
			}
		});
		const action = session.dispatch(BROWSER_TOOL_IDS.act, { steps: [{ action: 'click', x: 2, y: 3 }] });
		await submitted.promise;
		open(1, async function dismiss() {
			return Result.ok({ _tag: 'Consumed' });
		});
		expect((await action).unwrap()._tag).toBe('Prompt');
		expect(authority.cell.get().executions.size).toBe(1);
		const cleared = authority.cell.waitUntil((state) => state.executions.size === 0);
		const closing = timing === 'during shutdown' ? session.close() : settledThenClose();
		physical.resolve(Result.ok());
		expect(await closing).toMatchObject({
			error: {
				_tag: 'CleanupFailed',
				failures: [{ step: 'release input', error: { _tag: 'Stopped', message: releaseError.message } }]
			}
		});

		async function settledThenClose() {
			await cleared;
			return session.close();
		}
	}
);

test('successor-resolves-with-real-predecessor-report-and-facts', async function () {
	const facts = { fields: { _tag: 'None' }, pending: 1, errors: { _tag: 'None' } } as const;
	const { session, authority, oldDispatch, prompted } = await openSuccessor(
		report('Action report.', [{ at: 14, sample: facts }]),
		consumePrompt,
		() => {}
	);
	expect(prompted._tag).toBe('Prompt');
	oldDispatch.resolve(Result.ok({ _tag: 'Consumed' }));
	await authority.cell.waitUntil((s) => s.pendingDispatches.size === 0);
	const result = (await session.dispatch(BROWSER_TOOL_IDS.act, DIALOG_INPUT)).unwrap();
	expect(result.output).toContain('Action report.');
	expect(result.output).toContain('Facts:');
	expect(result.output).not.toContain('Idle');
	expect((await session.close()).isOk()).toBe(true);
});

function completionFor(
	saveObservation: Extract<ResolvedCompletionPolicy, { _tag: 'Enabled' }>['evidenceIo'],
	publishEvidence: Extract<ResolvedCompletionPolicy, { _tag: 'Enabled' }>['publishEvidence']
): Extract<ResolvedCompletionPolicy, { _tag: 'Enabled' }> {
	return {
		_tag: 'Enabled',
		descriptor: {
			toolId: 'complete',
			statuses: ['success'],
			observationRequiredStatuses: [],
			passingEvidenceStatuses: [],
			recordingSkippedStatuses: [],
			recordingMode: 'RecordsBrowser',
			snapshots: 'Enabled',
			summaryMaxLength: 300,
			account: 'Disabled',
			unopened: 'Disabled'
		},
		evidenceIo: saveObservation,
		settlement: { operationMs: 1_000, retirementMs: 100 },
		prepareEvidence: unexpected,
		publishEvidence
	};
}

test('protected-publish-and-tracked-evidence-join', async function () {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	for (const publishing of ['Success', 'Reject', 'DifferentCall'] as const) {
		const enteredPublish = Promise.withResolvers<void>();
		const host = Promise.withResolvers<Result<PublishedEvidenceReply, RefusedError>>();
		const recorded: number[] = [];
		const order: string[] = [];
		const publisher = vi.fn(function publish() {
			expect(recorded).toEqual([0, 1]);
			order.push('publish');
			enteredPublish.resolve();
			return host.promise;
		});
		const completion = completionFor(
			{
				_tag: 'Tracked',
				async saveObservation(slot) {
					await new Promise<void>((resolve) => setTimeout(resolve, 150));
					recorded.push(slot);
					return Result.ok();
				},
				clearEvidence: unexpected
			},
			publisher
		);
		const { session, readTarget, authority } = sessionFixture({
			policy: { completion },
			onDriverClose() {
				order.push('driver close');
			},
			commands: {
				async perform({ command, job }) {
					if (command._tag !== 'Complete') {
						return Result.ok(observed(readTarget()));
					}
					const identity = job.commitIdentity().unwrap();
					const counters = job.counters().unwrap();
					return Result.ok({
						_tag: 'Prepared',
						product: {
							productId: 1,
							document: readTarget().document,
							counters,
							identity:
								publishing === 'DifferentCall' ? { ...identity, callId: 'previous call' } : identity,
							token: { tokenId: 'fixture', payload: {} }
						}
					});
				}
			}
		});
		expect((await session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' })).isOk()).toBe(true);
		expect((await session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' })).isOk()).toBe(true);
		const completionCall = session.dispatch('complete', { status: 'success', summary: 'Done.' });
		await vi.advanceTimersByTimeAsync(149);
		expect(publisher).toHaveBeenCalledTimes(0);
		await vi.advanceTimersByTimeAsync(1);
		if (publishing === 'DifferentCall') {
			expect((await completionCall).unwrap()).toEqual({ _tag: 'Done', output: STALE_MESSAGE });
			expect(publisher).toHaveBeenCalledTimes(0);
			expect((await session.close()).isOk()).toBe(true);
			continue;
		}
		await enteredPublish.promise;
		const remove = authority.cell.subscribe((s) => {
			if (
				s.ledger._tag === 'Shared' &&
				(s.ledger.entry._tag === 'Failed' || s.ledger.entry._tag === 'Committed')
			) {
				if (!order.includes(s.ledger.entry._tag)) {
					order.push(s.ledger.entry._tag);
				}
			}
		});
		const closing = session.close();
		expect(order).toEqual(['publish']);
		if (publishing === 'Reject') {
			host.reject(new Error('Host failed.'));
		} else {
			host.resolve(
				Result.ok({ output: 'published', url: 'https://example.test/', screenshotBytes: new Uint8Array([1]) })
			);
		}
		// EDGE_CASE: As in the reference harness, a claimed publication answers its own outcome through a session stop.
		const completed = await completionCall;
		expect(completed.isOk() ? completed.value : commandCause(completed.error)).toMatchObject(
			publishing === 'Reject' ? { message: 'Host failed.' } : { output: 'published' }
		);
		expect((await closing).isOk()).toBe(true);
		expect(order).toEqual(['publish', publishing === 'Reject' ? 'Failed' : 'Committed', 'driver close']);
		remove();
	}
});

test('failed-and-timed-out-evidence-joins-never-clear-or-forget-writes', async function () {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const privacy = createPrivacyVault();
	const journal = createJournalPublisher({ accountingMode: 'Shared', privacy, onJournal: { _tag: 'None' } });
	const projector = createFixtureProjector(privacy);
	const save = Promise.withResolvers<Result<void, RefusedError>>();
	const clear = vi.fn(async function clear() {
		return Result.ok();
	});
	const tracker = createEvidenceIoTracker({
		settlement: { operationMs: 100, retirementMs: 20 },
		journal,
		projector,
		evidenceIo: {
			_tag: 'Tracked',
			saveObservation(_slot, bytes) {
				expect(bytes).toEqual(new Uint8Array([1]));
				return save.promise;
			},
			clearEvidence: clear
		}
	});
	const bytes = Buffer.from([1]);
	tracker.enqueueObservation(bytes);
	bytes[0] = 99;
	await vi.advanceTimersByTimeAsync(100);
	expect(tracker.remainingBoundMs()).toBe(20);
	const clearing = tracker.clear(new AbortController().signal);
	expect(tracker.remainingBoundMs()).toBe(140);
	await vi.advanceTimersByTimeAsync(20);
	expect((await clearing).isErr()).toBe(true);
	expect(clear).toHaveBeenCalledTimes(0);
	expect(tracker.remainingBoundMs()).toBe(0);
	const joining = tracker.joinPending();
	await vi.advanceTimersByTimeAsync(120);
	expect((await joining).isErr()).toBe(true);
	save.resolve(Result.err(new RefusedError({ message: 'save failed' })));
	expect((await tracker.clear(new AbortController().signal)).isOk()).toBe(true);
	expect(clear).toHaveBeenCalledTimes(1);
	expect((await tracker.joinPending()).isOk()).toBe(true);
	expect(journal.recent()).toHaveLength(1);
});

test('session-transaction-commits-pair-before-notification-and-queues-reentry', function () {
	const first = createStateCell(0);
	const second = createStateCell(0);
	const events: string[] = [];
	const observed: [number, number][] = [];
	const reentry: boolean[] = [];
	const transact = createSessionTransaction();
	function publish(value: number) {
		return transact(() =>
			Result.ok({
				value,
				commits: [first.stageSet(value), second.stageSet(value)],
				afterCommit: [
					function committed() {
						events.push('commit' + value);
					}
				]
			})
		);
	}
	first.subscribe(function observe(value) {
		events.push('first' + value);
		observed.push([value, second.get()]);
		if (value === 1) {
			reentry.push(publish(2).isOk());
		}
	});
	second.subscribe(function observe(value) {
		events.push('second' + value);
	});
	expect(publish(1).unwrap()).toBe(1);
	expect(observed).toEqual([
		[0, 0],
		[1, 1],
		[2, 2]
	]);
	expect(reentry).toEqual([true]);
	expect(events).toEqual(['first0', 'second0', 'first1', 'second1', 'commit1', 'first2', 'second2', 'commit2']);
});

test('host reload is idle without a refresh and cancellation removes a queued attachment reload', async function () {
	const navigated: string[] = [];
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let refreshFloor = 0;
	const epoch = 1;
	const spec = {
		epoch,
		app: 1,
		address: 'https://example.test/',
		upstream: 'https://example.test',
		publicOrigin: 'https://example.test'
	};
	const { session, privacy, connectPeer, readTarget } = sessionFixture({
		policy: { view: { _tag: 'Page', forms: 'Direct' } },
		page: {
			async navigate(intent, gate, meta) {
				const target = readTarget();
				return gate.runUnit({
					...meta,
					target,
					check: { _tag: 'Standard' },
					_tag: 'NonInput',
					cleanup: { _tag: 'NotRequired' },
					async submit() {
						navigated.push(intent._tag);
						if (intent._tag === 'Visit') {
							entered.resolve();
							await release.promise;
						}
						return Result.ok({ movement: 'moved', document: target.document });
					}
				});
			},
			async prepareMutation() {
				return Result.err(
					new UnsupportedCapabilityError({
						capability: 'permissionWrites',
						message: 'Temporary clipboard access is not supported by this browser.'
					})
				);
			}
		},

		appTarget: {
			current() {
				return {
					_tag: 'AppTarget',
					sourceRevision: refreshFloor,
					refreshFloor,
					target: { _tag: 'Stable', spec }
				};
			},
			subscribe(listener) {
				listener(this.current());
				return function unsubscribe() {};
			},
			retarget: unexpected
		},
		commands: {
			async perform() {
				return Result.ok(observed(readTarget()));
			}
		}
	});
	const disconnected = connectPeer(epoch);
	const turn = { session: 'turn', order: 1 };
	expect((await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).isOk()).toBe(true);
	const oldOwner = session.host.current().owner.claim;
	expect((await session.host.drive({ _tag: 'Release', turn })).isOk()).toBe(true);
	const currentOwner = session.host.current().owner.claim;
	const visit = session.host.visit({ _tag: 'Explicit', url: spec.address });
	await entered.promise;
	expect((await session.host.reload()).isOk()).toBe(true);
	expect(navigated).toEqual(['Visit']);
	refreshFloor = 1;
	const unsubscribe = session.host.startReloadOnAttach();
	unsubscribe();
	privacy.registerPrivate('private-reload-reason');
	const caller = new AbortController();
	const queued = session.host.reload(caller.signal);
	caller.abort('private-reload-reason');
	expect(await queued).toMatchObject({ error: { _tag: 'Aborted', reason: '[private]' } });
	release.resolve();
	expect((await visit).isOk()).toBe(true);
	expect((await session.host.reload()).isOk()).toBe(true);
	expect(navigated).toEqual(['Visit', 'Reload']);
	const { generation } = readTarget().document;
	expect(
		(await session.host.personInput(generation, oldOwner, { _tag: 'InsertText', text: 'ignored' })).isErr()
	).toBe(true);
	expect(await session.host.readClipboardTemporary(generation, currentOwner)).toMatchObject({
		error: { _tag: 'UnsupportedCapability', capability: 'permissionWrites' }
	});
	disconnected();
	expect((await session.close()).isOk()).toBe(true);
});

const PAGE_APP = {
	epoch: 1,
	app: 1,
	address: 'https://example.test/',
	upstream: 'https://example.test',
	publicOrigin: 'https://example.test'
};

const ONE_PIXEL_JPEG = new Uint8Array([
	0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9
]);

async function pageViewSession(
	prepareMutation: DocumentDriver['prepareMutation'],
	overrides: Partial<ResolvedSessionPolicy> = {},
	subscribeSelection: BrowserDriver['subscribeSelection'] = () => function unsubscribe() {}
) {
	const policy = fixturePolicy({ view: { _tag: 'Page', forms: 'Direct' }, ...overrides });
	const privacy = createPrivacyVault();
	const textProjector = createFixtureProjector(privacy);
	const journal = createJournalPublisher({
		accountingMode: policy.accounting._tag,
		privacy,
		onJournal: { _tag: 'None' }
	});
	const authority = createSessionAuthorityOwner(policy, 'None');
	const app = { refreshFloor: 1 };
	function appNow(): AppTargetState {
		return {
			_tag: 'AppTarget',
			sourceRevision: 1,
			refreshFloor: app.refreshFloor,
			target: { _tag: 'Stable', spec: PAGE_APP }
		};
	}
	const appTarget = {
		current: appNow,
		subscribe(listener: (state: AppTargetState) => void) {
			listener(appNow());
			return function unsubscribe() {};
		},
		retarget: unexpected
	};
	const publication = createStateCell<DriverPublication>({
		url: PAGE_APP.address,
		framePublication: 1,
		viewport: { width: 800, height: 600 }
	});
	const activity = createStateCell(EMPTY_ACTIVITY);
	const driver: DocumentDriver = {
		...documentDriver,
		sourceRevision: 1,
		capabilities: {
			...documentDriver.capabilities,
			operations: policy.allowance,
			uploadTransport: { _tag: 'LocalPath' }
		},
		publication: () => publication.get(),
		subscribePublication: (listener) => publication.subscribe(listener),
		activityNow: () => activity.get(),
		subscribeActivity: (listener) => activity.subscribe(listener),
		subscribePrompts: () => function unsubscribe() {},
		async evaluate() {
			return Result.err(refusedError('Not measured.'));
		},
		async image() {
			return Result.ok(ONE_PIXEL_JPEG);
		},
		prepareMutation
	};
	const binding = createStateCell<DriverBindingState>({
		_tag: 'Live',
		childId: 1,
		driver: {
			...browserDriver,
			bindingAuthority: {
				status: (grant) => grantStatus(authority.cell.get().remote, grant),
				verify: (grant, required) => verifyGrant(authority.cell.get().remote, grant, required)
			},
			subscribeSelection,
			subscribeDiagnostics: () => function unsubscribe() {},
			subscribeCursor: () => function unsubscribe() {}
		},
		ownership: { _tag: 'HostDriver', kind: 'fixture' }
	});
	const bound = {
		current: () => binding.get(),
		subscribe: (listener: (state: DriverBindingState) => void) => binding.subscribe(listener)
	};
	const cleanupStack = createCleanupStack({ _tag: 'StderrOnly' });
	const page = createPageController({
		binding: bound,
		cleanupStack,
		createStack: () => createCleanupStack({ _tag: 'StderrOnly' }),
		getControl: () => projectControl(authority.cell.get()),
		subscribeControl: (listener) => authority.cell.subscribe((state) => listener(projectControl(state))),
		commitRemoteInstall: (event, ready, commitPage) => controller.commitRemoteInstall(event, ready, commitPage),
		textProjector,
		getAppTarget: appNow,
		deliveryOwner: authority.deliveryOwner,
		navigation: policy.navigation,
		uploads: policy.uploads,
		downloads: policy.downloads,
		privacy,
		journal,
		devRoutes: 'Disabled',
		routes: createRouteMemory(appNow),
		view: policy.view
	});
	let calls = 0;
	const controller = createSessionController({
		policy,
		page,
		privacy,
		textProjector,
		journal,
		appTarget,
		authority,
		plan: resolveToolPlan(policy),
		cast: { acquireRecorder: unexpected, acquireViewer: unexpected, status: unexpected },
		commands: createCommandExecutor({
			policy,
			page,
			privacy,
			textProjector,
			journal,
			appTarget,
			scriptRunner:
				policy.scripting === 'Enabled'
					? {
							_tag: 'Enabled',
							runner: createScriptCommandRunner({
								page,
								policy,
								runtimeCheck: hostRuntimeCheck,
								textProjector,
								journal
							})
						}
					: { _tag: 'Disabled' }
		}),
		binding: bound,
		replacement: { _tag: 'Unavailable' },
		cleanupStack,
		cleanupReporter: { _tag: 'StderrOnly' },
		nextCallId: () => String(++calls)
	});
	const { session } = controller;
	const disconnected = session.host.subscribeRemoteDemand(function connect(demand) {
		if (demand._tag === 'Drive') {
			session.host.reportRemoteEvent({ _tag: 'DriveAcked', drive: demand.drive });
		} else if (demand._tag === 'Adopt') {
			const { grant } = demand;
			const lease = { id: grant.grantId, grant, driver, dispose: async () => Result.ok() };
			void page.adoptRemoteDocument(grant, async () => Result.ok(lease), NO_CANCEL);
		}
	});
	session.host.reportRemoteEvent({
		_tag: 'Peer',
		// SAFETY: This fixture owns its one peer ID.
		peer: { id: 1 as PeerId, document: 1, targetEpoch: PAGE_APP.epoch },
		sequence: 1,
		change: { _tag: 'Hello', visibility: 'Visible' }
	});
	if (policy.view._tag === 'Page') {
		(await session.host.reload()).unwrap();
	}
	return {
		session,
		app,
		journal,
		page,
		async close(this: void, reason?: string) {
			disconnected();
			return await session.close(reason);
		}
	};
}

function hungTravel(
	stopped: string[],
	entered: () => void = () => {},
	failure: DriverError = pageChangedError()
): DocumentDriver['prepareMutation'] {
	return async function prepare<R extends PhysicalRequest>(
		target: WriteTarget,
		request: R
	): Promise<Result<PreparedWrite<PhysicalReply<R>>, DriverError>> {
		return Result.ok({
			...NON_INPUT,
			target,
			async submit(permit) {
				entered();
				await new Promise<void>((resolve) =>
					permit.signal.addEventListener('abort', () => resolve(), { once: true })
				);
				stopped.push(request._tag === 'Travel' ? request.intent._tag : request._tag);
				return Result.err(uncertain(failure));
			}
		});
	};
}

test('a Page view Design reload stops its load at 60 seconds with the Design text', async function () {
	const stopped: string[] = [];
	const { session, app, close } = await pageViewSession(hungTravel(stopped));
	app.refreshFloor = 2;
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	let settled: Result<void, BrowserError> | undefined;
	void session.host.reload().then((result) => {
		settled = result;
	});
	await vi.advanceTimersByTimeAsync(59_999);
	expect(stopped).toEqual([]);
	expect(settled).toBeUndefined();
	await vi.advanceTimersByTimeAsync(1);
	expect(stopped).toEqual(['Reload']);
	expect(settled).toMatchObject({
		error: { _tag: 'Refused', message: 'The Design preview did not load within 60 seconds.' }
	});
	expect((await close()).isOk()).toBe(true);
});

test.each([
	{ operation: 'visit', stops: 'Address', failure: pageChangedError() },
	{ operation: 'reload', stops: 'Reload', failure: pageChangedError() },
	{ operation: 'view', stops: 'Address', failure: pageChangedError() },
	{ operation: 'visit', stops: 'Address', failure: driverFailure(new Error('Inspected target navigated or closed')) }
] as const)(
	'a cancelled Page view $operation stops its load and reports the cancel over $failure._tag',
	async function ({ operation, stops, failure }) {
		const stopped: string[] = [];
		const { session, app, close } = await pageViewSession(hungTravel(stopped, undefined, failure));
		app.refreshFloor = operation === 'visit' ? 1 : 2;
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
		const caller = new AbortController();
		let settled: Result<unknown, BrowserError> | undefined;
		const running =
			operation === 'visit'
				? session.host.visit({ _tag: 'Explicit', url: 'https://other.test/slow' }, caller.signal)
				: operation === 'reload'
					? session.host.reload(caller.signal)
					: session.host.view(
							{ path: { _tag: 'Explicit', path: '/slow' }, scrollTo: { _tag: 'None' }, patient: false },
							caller.signal
						);
		void running.then((result) => {
			settled = result;
		});
		await vi.advanceTimersByTimeAsync(1_000);
		expect(stopped).toEqual([]);
		caller.abort('caller left');
		await vi.advanceTimersByTimeAsync(0);

		expect(stopped).toEqual([stops]);
		expect(settled).toMatchObject({ error: { _tag: 'Aborted', reason: 'caller left' } });
		expect((await close()).isOk()).toBe(true);
	}
);

test.skipIf(process.platform === 'win32')(
	'the 60s script wall limit stops a Page view browser.navigate load through its permit',
	async function () {
		const runtime = await resolveScriptRuntime();
		const stopped: string[] = [];
		const entered = Promise.withResolvers<void>();
		const { session, close } = await pageViewSession(hungTravel(stopped, entered.resolve), {
			scripting: 'Enabled',
			scriptRuntime: runtime,
			allowance: { steps: new Set(['ActNavigate']), reads: new Set(), bridge: new Set(['navigate']) }
		});
		const turn = { session: 'script-test', order: 1 };
		(await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
		const running = session.dispatch(
			BROWSER_TOOL_IDS.script,
			{ code: 'return await browser.navigate("https://other.test/slow");', screenshot: 'none' },
			{ sessionId: 'script-test' }
		);
		let loading = false;
		void entered.promise.then(() => {
			loading = true;
		});
		// EDGE_CASE: The guest process runs on real time, so the fake clock waits for its call.
		await vi.waitFor(() => expect(loading).toBe(true), { interval: 5 });
		expect(stopped).toEqual([]);
		await vi.advanceTimersByTimeAsync(60_000);

		const reply = (await running).unwrap();
		expect(stopped).toEqual(['Address']);
		expect(reply).toMatchObject({
			output: expect.stringContaining('Script aborted: exceeded 60s wall-clock limit.')
		});
		expect((await close()).isOk()).toBe(true);
	}
);

const CLOSE_REASON = 'Closed by the test.';
const CLOSED = { error: { _tag: 'Stopped', reason: CLOSE_REASON, message: CLOSE_REASON } };
type PageView = Awaited<ReturnType<typeof pageViewSession>>;
type PageViewWrite = 'visit' | 'reload' | 'view' | 'personNavigate' | 'personInput';

function documentGeneration({ page }: PageView) {
	const slot = page.witness();
	return slot._tag === 'Ready' ? slot.document.generation : unexpected();
}

test('a Page view whose tab is hidden answers a capture and a host look as a hidden page', async function () {
	const { session, page, close } = await pageViewSession(hungTravel([]));
	session.host.reportRemoteEvent({
		_tag: 'Peer',
		// SAFETY: This is the fixture's one peer ID.
		peer: { id: 1 as PeerId, document: 1, targetEpoch: PAGE_APP.epoch },
		sequence: 2,
		change: { _tag: 'Hidden' }
	});
	expect(page.witness()._tag).toBe('Starting');
	const hidden = { error: { _tag: 'PageHidden' } };
	expect(await page.capture({ _tag: 'Look' }, NO_CANCEL)).toMatchObject(hidden);
	expect(await session.host.look()).toMatchObject(hidden);
	expect((await session.host.snapshot()).isOk()).toBe(true);
	const cancelled = AbortSignal.abort('cancelled');
	const aborted = { error: { _tag: 'Aborted' } };
	expect(await session.host.look(cancelled)).toMatchObject(aborted);
	expect(await session.host.snapshot(cancelled)).toMatchObject(aborted);
	await close();
});

function pageViewWrite(
	view: PageView,
	operation: PageViewWrite,
	signal?: AbortSignal,
	generation?: DocumentId
): Promise<Result<unknown, BrowserError>> {
	const { session } = view;
	const owner = session.host.current().owner.claim;
	switch (operation) {
		case 'visit':
			return session.host.visit({ _tag: 'Explicit', url: 'https://other.test/slow' }, signal);
		case 'reload':
			return session.host.reload(signal);
		case 'view':
			return session.host.view(
				{ path: { _tag: 'Explicit', path: '/slow' }, scrollTo: { _tag: 'None' }, patient: false },
				signal
			);
		case 'personNavigate':
			return session.host.personNavigate(
				generation ?? documentGeneration(view),
				owner,
				{ _tag: 'Address', url: 'https://other.test/' },
				signal
			);
		case 'personInput':
			return session.host.personInput(
				generation ?? documentGeneration(view),
				owner,
				{ _tag: 'InsertText', text: 'x' },
				signal
			);
	}
}

test.each(['visit', 'reload', 'view'] as const)(
	'a session stop answers a %s in flight as Stopped with the close reason',
	async function (operation) {
		const stopped: string[] = [];
		const entered = Promise.withResolvers<void>();
		const view = await pageViewSession(hungTravel(stopped, entered.resolve));
		view.app.refreshFloor = 2;
		const running = pageViewWrite(view, operation);
		await entered.promise;
		const closing = view.close(CLOSE_REASON);

		expect(await running).toMatchObject(CLOSED);
		expect(stopped).toHaveLength(1);
		expect((await closing).isOk()).toBe(true);
	}
);

test.each(['personNavigate', 'personInput'] as const)(
	'a %s in flight at a session stop keeps its own exit, as the reference harness answers a person write',
	async function (operation) {
		const stopped: string[] = [];
		const entered = Promise.withResolvers<void>();
		const view = await pageViewSession(hungTravel(stopped, entered.resolve));
		const running = pageViewWrite(view, operation);
		await entered.promise;
		const closing = view.close(CLOSE_REASON);

		const answered = await running;
		expect.assert(answered.isErr());
		expect(commandCause(answered.error)).toMatchObject({ _tag: 'Aborted', reason: CLOSE_REASON });
		expect(stopped).toHaveLength(1);
		expect((await closing).isOk()).toBe(true);
	}
);

test.each(['visit', 'reload', 'view', 'personNavigate', 'personInput'] as const)(
	'a session stop answers a queued %s as Stopped with the close reason',
	async function (operation) {
		const stopped: string[] = [];
		const entered = Promise.withResolvers<void>();
		const view = await pageViewSession(hungTravel(stopped, entered.resolve));
		view.app.refreshFloor = 2;
		const running = pageViewWrite(view, 'visit');
		await entered.promise;
		const queued = pageViewWrite(view, operation);
		await new Promise<void>((resolve) => setImmediate(resolve));
		const closing = view.close(CLOSE_REASON);

		expect(await queued).toMatchObject(CLOSED);
		expect(await running).toMatchObject(CLOSED);
		expect(stopped).toHaveLength(1);
		expect((await closing).isOk()).toBe(true);
	}
);

test('a caller cancel before a session stop stays an interrupt, in flight and queued', async function () {
	const stopped: string[] = [];
	const entered = Promise.withResolvers<void>();
	const view = await pageViewSession(hungTravel(stopped, entered.resolve));
	const inFlight = new AbortController();
	const waiting = new AbortController();
	const running = pageViewWrite(view, 'visit', inFlight.signal);
	await entered.promise;
	const queued = pageViewWrite(view, 'visit', waiting.signal);
	await new Promise<void>((resolve) => setImmediate(resolve));
	waiting.abort('queued caller left');
	inFlight.abort('caller left');
	const closing = view.close(CLOSE_REASON);

	expect(await queued).toMatchObject({ error: { _tag: 'Aborted', reason: 'queued caller left' } });
	expect(await running).toMatchObject({ error: { _tag: 'Aborted', reason: 'caller left' } });
	expect((await closing).isOk()).toBe(true);
});

test('a host write that finishes after a session stop answers Stopped, a person write keeps its result', async function () {
	for (const [write, expected] of [
		['restore', CLOSED],
		['chooseFiles', { value: undefined }]
	] as const) {
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		async function finish(): Promise<Result<void, never>> {
			entered.resolve();
			await resume.promise;
			return Result.ok();
		}
		const { session, readTarget } = sessionFixture({
			commands: { perform: unexpected },
			policy: { view: { _tag: 'Streamed', site: 'Web' } },
			page: {
				restoreSite: finish,
				choose: finish,
				async stageUploads() {
					return Result.ok({ _tag: 'LocalPaths', files: [] });
				}
			}
		});
		const { generation } = readTarget().document;
		const owner = session.host.current().owner.claim;
		const running =
			write === 'restore'
				? session.host.restore({ origin: { _tag: 'None' }, cookies: [], localStorage: [] })
				: session.host.chooseFiles(generation, owner, 1, []);
		await entered.promise;
		const closing = session.close(CLOSE_REASON);
		resume.resolve();

		expect(await running).toMatchObject(expected);
		expect((await closing).isOk()).toBe(true);
	}
});

test.each(['activation', 'queued activation', 'queued agent call', 'look'] as const)(
	'a plain close answers a %s as Stopped with the close reason',
	async function (operation) {
		const entered = Promise.withResolvers<void>();
		async function hang(signal: AbortSignal) {
			entered.resolve();
			await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
			return Result.err(abortedError('Read', String(signal.reason)));
		}
		const { session } = sessionFixture({
			commands: {
				async perform({ job }) {
					return hang(job.writeGate.signal);
				}
			},
			page: {
				async capture(_work, cancel) {
					return hang(cancel._tag === 'Signal' ? cancel.signal : unexpected());
				}
			}
		});
		function activate(order: number) {
			return session.host.drive({
				_tag: 'Activate',
				turn: { session: 'turn', order },
				attribution: { _tag: 'Shared' }
			});
		}
		const running: Promise<Result<unknown, BrowserError>> =
			operation === 'look' ? session.host.look() : activate(1);
		await entered.promise;
		const queued =
			operation === 'queued activation'
				? activate(2)
				: operation === 'queued agent call'
					? session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' }, { sessionId: 'turn' })
					: running;
		await new Promise<void>((resolve) => setImmediate(resolve));
		const closing = session.close(CLOSE_REASON);

		expect(await queued).toMatchObject(CLOSED);
		// EDGE_CASE: A second activation displaces the first before the stop, which so answers for itself.
		if (operation !== 'queued activation') {
			expect(await running).toMatchObject(CLOSED);
		}
		expect((await closing).isOk()).toBe(true);
	}
);

test('every host operation after a session stop answers Stopped with the close reason', async function () {
	const view = await pageViewSession(hungTravel([]));
	const { session } = view;
	const turn = { session: 'turn', order: 1 };
	const owner = session.host.current().owner.claim;
	const generation = documentGeneration(view);
	(await view.close(CLOSE_REASON)).unwrap();
	const answered = await Promise.all([
		pageViewWrite(view, 'visit'),
		pageViewWrite(view, 'reload'),
		pageViewWrite(view, 'view'),
		pageViewWrite(view, 'personNavigate', undefined, generation),
		pageViewWrite(view, 'personInput', undefined, generation),
		session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } }),
		session.host.take('mine', owner),
		session.host.closeHold('hold', { _tag: 'Timeout' }),
		session.host.look(),
		session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' }, { sessionId: turn.session })
	]);

	for (const result of answered) {
		expect(result).toMatchObject(CLOSED);
	}
	expect(await session.host.fenceIdle(turn, 0)).toMatchObject({ value: { _tag: 'Ended' } });
});

test('closing the session during a reload on attachment journals no reload failure', async function () {
	const stopped: string[] = [];
	const { session, app, journal, close } = await pageViewSession(hungTravel(stopped));
	const journaled: string[] = [];
	journal.subscribe((event) => journaled.push(event.type));
	app.refreshFloor = 2;
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	session.host.startReloadOnAttach();
	await vi.advanceTimersByTimeAsync(1_000);
	expect(stopped).toEqual([]);
	const closing = close();
	await vi.advanceTimersByTimeAsync(0);

	expect((await closing).isOk()).toBe(true);
	expect(stopped).toEqual(['Reload']);
	expect(journaled).not.toContain('reload_failed');
});

test('a reload cancelled while its 60 second stop drains keeps reporting an abort', async function () {
	const drained = Promise.withResolvers<void>();
	const stopped: string[] = [];
	async function prepare<R extends PhysicalRequest>(
		target: WriteTarget
	): Promise<Result<PreparedWrite<PhysicalReply<R>>, DriverError>> {
		return Result.ok({
			...NON_INPUT,
			target,
			async submit(permit) {
				await new Promise<void>((resolve) =>
					permit.signal.addEventListener('abort', () => resolve(), { once: true })
				);
				stopped.push(String(permit.signal.reason));
				await drained.promise;
				return Result.err(uncertain(pageChangedError()));
			}
		});
	}
	const { session, app, close } = await pageViewSession(prepare);
	app.refreshFloor = 2;
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const caller = new AbortController();
	const reloading = session.host.reload(caller.signal);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(stopped).toEqual(['The Design preview did not load within 60 seconds.']);
	caller.abort('caller left');
	drained.resolve();

	expect(await reloading).toMatchObject({ error: { _tag: 'Aborted' } });
	expect((await close()).isOk()).toBe(true);
});

test('a Design reload timeout keeps a failed release of its preparation', async function () {
	const released = failedDisposal().error;
	const submit = vi.fn(unexpected);
	async function prepare<R extends PhysicalRequest>(
		target: WriteTarget
	): Promise<Result<PreparedWrite<PhysicalReply<R>>, DriverError>> {
		await new Promise((resolve) => setTimeout(resolve, 61_000));
		return Result.ok({
			_tag: 'NonInput',
			check: { _tag: 'Standard' },
			cleanup: { _tag: 'Required', release: async () => Result.err(released) },
			target,
			submit
		});
	}
	const { session, app, close } = await pageViewSession(prepare);
	app.refreshFloor = 2;
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const reloading = session.host.reload();
	await vi.advanceTimersByTimeAsync(61_000);
	const result = await reloading;
	expect(result.isErr() && extractCleanupFailure(result.error)._tag).toBe('Failed');
	expect(submit).toHaveBeenCalledTimes(0);
	await close();
});

test('close-during-new-child-acquisition-holds-resources-until-exit-proof', async function () {
	const started = Promise.withResolvers<void>();
	const settled = Promise.withResolvers<Result<void, DriverError>>();
	const driverClose = vi.fn();
	const failure = failedDisposal();
	const onTerminated = vi.fn();
	const { session } = sessionFixture({
		initialDisplay: 'Headed',
		onDriverClose: driverClose,
		commands: { perform: unexpected },
		replacement(_install, bind) {
			return {
				_tag: 'Available',
				replacer: {
					replaceChild() {
						bind({ _tag: 'Replacing', childId: 1 });
						started.resolve();
						return { settled: settled.promise, retire: unexpected };
					}
				}
			};
		}
	});
	session.onTerminated(onTerminated);
	expect(
		(await session.dispatch(BROWSER_TOOL_IDS.act, { steps: [{ action: 'session_mode', mode: 'headed' }] })).isOk()
	).toBe(true);
	const changed = session.dispatch(BROWSER_TOOL_IDS.act, { steps: [{ action: 'session_mode', mode: 'headless' }] });
	await started.promise;
	const closing = session.close('stop during replacement');
	expect(session.close()).toBe(closing);
	expect(session.host.current().phase._tag).toBe('Closing');
	expect(driverClose).toHaveBeenCalledTimes(0);
	expect(onTerminated).toHaveBeenCalledTimes(0);
	settled.resolve(Result.err(abortedError('Acquire', 'Replacement released its child.', failure)));
	expect(await changed).toMatchObject({ error: { cause: { _tag: 'Aborted', phase: 'Acquire' } } });
	expect(await closing).toMatchObject({ error: { failures: [{ step: failure.error.failures[0]?.step }] } });
	expect(driverClose).toHaveBeenCalledTimes(1);
	expect(onTerminated).toHaveBeenCalledExactlyOnceWith('stop during replacement');
});

test('replacement expiry retires the exact acquisition and awaits late-success proof', async function () {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const entered = Promise.withResolvers<void>();
	const settled = Promise.withResolvers<Result<void, DriverError>>();
	const proof = Promise.withResolvers<void>();
	const proofReleased = Promise.withResolvers<void>();
	const closeDriver = vi.fn();
	const old = targetAt(1);
	const late = targetAt(2);
	const retired = vi.fn();
	const retire = vi.fn(async function retireAcquisition() {
		const result = await settled.promise;
		if (result.isOk()) {
			retired(late.activeId);
		}
		await proof.promise;
		return Result.ok();
	});
	let slot: ReturnType<PageController['witness']> = readySlot(old.document);
	const { session } = sessionFixture({
		commands: { perform: unexpected },
		initialDisplay: 'Headed',
		onDriverClose: closeDriver,
		page: { witness: () => slot, resolveWriteTarget: () => Result.ok(old), retireLease: unexpected },
		replacement(_install, bind) {
			return {
				_tag: 'Available',
				replacer: {
					replaceChild() {
						slot = { _tag: 'Starting', version: 2 };
						bind({ _tag: 'Replacing', childId: old.activeId });
						entered.resolve();
						return { settled: settled.promise, retire };
					}
				}
			};
		}
	});
	session.onTerminated(() => proofReleased.resolve());
	function mode(mode: 'headed' | 'headless') {
		return session.dispatch(BROWSER_TOOL_IDS.act, { steps: [{ action: 'session_mode', mode }] });
	}
	expect((await mode('headed')).isOk()).toBe(true);
	const changing = mode('headless');
	await entered.promise;
	const closing = session.close();
	await vi.advanceTimersByTimeAsync(10_000);
	const failure = await closing;
	expect(failure).toMatchObject({ error: { failures: [{ step: 'Join admitted browser work' }] } });
	expect(retire).toHaveBeenCalledOnce();
	expect(closeDriver).not.toHaveBeenCalled();
	settled.resolve(Result.ok());
	expect((await changing).isErr()).toBe(true);
	expect(retired).toHaveBeenCalledExactlyOnceWith(late.activeId);
	expect(closeDriver).not.toHaveBeenCalled();
	proof.resolve();
	await proofReleased.promise;
	expect(closeDriver).toHaveBeenCalledOnce();
	expect(await session.close()).toBe(failure);
});

function failedDisposal() {
	const failure = {
		step: 'dispose capture or acquisition',
		kind: 'Error',
		error: stoppedError('Disposal failed.')
	} as const;
	return {
		_tag: 'Failed',
		error: new CleanupFailedError({ message: 'Disposal failed.', failures: [failure] })
	} as const;
}

test.each(['Look', 'FinalCapture'] as const)('%s keeps losing physical cleanup through close', async function (kind) {
	const entered = Promise.withResolvers<void>();
	const disposed = Promise.withResolvers<void>();
	const failure = failedDisposal();
	const { session } = sessionFixture({
		commands: 'Real',
		page: {
			async waitForChange() {
				return Result.ok();
			},
			async capture(request) {
				expect(request._tag).toBe(kind === 'Look' ? 'Look' : 'Observe');
				entered.resolve();
				await disposed.promise;
				return Result.err(abortedError('Read', 'Capture superseded.', failure));
			}
		}
	});
	const run =
		kind === 'Look'
			? session.host.look()
			: session.dispatch(BROWSER_TOOL_IDS.act, {
					steps: [{ action: 'wait', milliseconds: 50 }],
					screenshot: 'always'
				});
	await entered.promise;
	const closing = session.close();
	await new Promise<void>((resolve) => setImmediate(resolve));
	disposed.resolve();
	const result = await run;
	expect(result.isErr()).toBe(true);
	if (result.isErr()) {
		expect(extractCleanupFailure(result.error)).toMatchObject({
			_tag: 'Failed',
			error: { failures: [{ step: 'dispose capture or acquisition' }] }
		});
	}
	expect(await closing).toMatchObject({ error: { failures: [{ step: failure.error.failures[0]?.step }] } });
});

test.each([
	['ClearOnly', 'Close', 'Succeeds', 'Late', 0, 0],
	['Tracked', 'Close', 'Succeeds', 'Late', 0, 0],
	['ClearOnly', 'Loss', 'Succeeds', 'Late', 1, 1],
	['Tracked', 'Loss', 'Succeeds', 'Late', 1, 1],
	['ClearOnly', 'Dispose', 'Succeeds', 'Late', 1, 1],
	['Tracked', 'Dispose', 'Succeeds', 'Late', 1, 1],
	['Tracked', 'Dispose', 'DriverFails', 'Late', 1, 2],
	['Tracked', 'Dispose', 'ClearFails', 'Late', 1, 2],
	['ClearOnly', 'Cancel', 'Succeeds', 'Late', 0, 0],
	['Tracked', 'Cancel', 'Succeeds', 'Late', 0, 0],
	['ClearOnly', 'Close', 'Succeeds', 'Early', 0, 0],
	['Tracked', 'Close', 'Succeeds', 'Early', 0, 0],
	['ClearOnly', 'Loss', 'Succeeds', 'Early', 0, 0],
	['Tracked', 'Loss', 'Succeeds', 'Early', 0, 0],
	['ClearOnly', 'Dispose', 'Succeeds', 'Early', 0, 0],
	['Tracked', 'Dispose', 'Succeeds', 'Early', 0, 0],
	['ClearOnly', 'Close', 'ClearFails', 'Early', 0, 0],
	['Tracked', 'Close', 'ClearFails', 'Early', 0, 0],
	['ClearOnly', 'Loss', 'ClearFails', 'Early', 1, 1],
	['Tracked', 'Loss', 'ClearFails', 'Early', 1, 1],
	['ClearOnly', 'Dispose', 'ClearFails', 'Early', 1, 1],
	['Tracked', 'Dispose', 'ClearFails', 'Early', 1, 1]
] as const)(
	'%s evidence clear owns its settlement across %s (%s, %s)',
	async function (mode, trigger, settlement, timing, earlyReports, totalReports) {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
		const entered = Promise.withResolvers<AbortSignal>();
		const retired = vi.fn();
		const disposed = vi.fn(function disposeDriver() {
			if (settlement === 'DriverFails') {
				throw new Error('Late driver cleanup failed.');
			}
		});
		const report = vi.fn();
		const clearMs = timing === 'Early' ? 40 : 275;
		const budgetMs = timing === 'Early' ? clearMs : 100;
		async function clearEvidence(signal: AbortSignal) {
			entered.resolve(signal);
			await new Promise<void>((resolve) => setTimeout(resolve, clearMs));
			return settlement === 'ClearFails'
				? Result.err(new RefusedError({ message: 'Physical clear failed.' }))
				: Result.ok();
		}
		const { session, terminate } = sessionFixture({
			commands: 'Real',
			cleanupReporter: { _tag: 'Callback', fn: report },
			onDriverClose: disposed,
			page: {
				async retireLease() {
					retired();
					return Result.ok();
				}
			},
			policy: {
				completion: {
					...completionFor(
						mode === 'ClearOnly'
							? { _tag: 'ClearOnly', clearEvidence }
							: { _tag: 'Tracked', clearEvidence, saveObservation: unexpected },
						unexpected
					),
					settlement: { operationMs: 600, retirementMs: 100 }
				}
			}
		});
		const abort = new AbortController();
		const activation = vi.fn();
		const activating = session.host
			.drive(
				{
					_tag: 'Activate',
					turn: { session: 'agent', order: 1 },
					attribution: { _tag: 'Shared' }
				},
				abort.signal
			)
			.then(activation);
		const signal = await entered.promise;
		const closed = vi.fn();
		const terminated = Promise.withResolvers<string>();
		session.onTerminated(terminated.resolve);
		const closing =
			trigger === 'Dispose'
				? session[Symbol.asyncDispose]().catch(closed)
				: trigger === 'Close'
					? session.close().then(closed)
					: Promise.resolve();
		if (trigger === 'Loss') {
			terminate('Browser lost.');
		}
		if (trigger === 'Cancel') {
			abort.abort('Cancel activation');
		}
		expect(signal.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(budgetMs - 1);
		expect(closed).not.toHaveBeenCalled();
		expect(activation).not.toHaveBeenCalled();
		expect(disposed).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		if (timing === 'Late') {
			if (trigger === 'Close') {
				expect(closed).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({ error: expect.objectContaining({ _tag: 'CleanupFailed' }) })
				);
			} else if (trigger === 'Cancel') {
				expect(activation).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						error: expect.objectContaining({ message: 'Browser evidence did not settle in time.' })
					})
				);
			}
			expect(report).toHaveBeenCalledTimes(earlyReports);
			if (earlyReports > 0) {
				expect(report).toHaveBeenLastCalledWith(
					expect.objectContaining({
						failures: [
							{
								step: 'Join browser evidence',
								kind: 'Error',
								error: expect.objectContaining({ message: 'Browser evidence did not settle in time.' })
							}
						]
					})
				);
			}
			expect(disposed).not.toHaveBeenCalled();
			expect(retired).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(175);
		}
		await activating;
		expect(activation).toHaveBeenCalledWith(expect.objectContaining({ error: expect.anything() }));
		await closing;
		const result = await session.close();
		await terminated.promise;
		expect(report).toHaveBeenCalledTimes(totalReports);
		if (timing === 'Early') {
			const failed = {
				error: {
					failures: [{ step: 'join evidence', kind: 'Error', error: { message: 'Physical clear failed.' } }]
				}
			};
			expect(result).toMatchObject(settlement === 'ClearFails' ? failed : Result.ok());
			if (trigger === 'Close' || (trigger === 'Dispose' && settlement === 'ClearFails')) {
				expect(closed).toHaveBeenCalledOnce();
				expect(closed.mock.lastCall?.[0]).toBe(trigger === 'Dispose' && result.isErr() ? result.error : result);
			} else {
				expect(closed).not.toHaveBeenCalled();
			}
		}
		if (settlement !== 'Succeeds' && totalReports > 0) {
			const step = settlement === 'DriverFails' ? 'driver' : 'join evidence';
			expect(report).toHaveBeenLastCalledWith(
				expect.objectContaining({ failures: [{ step, kind: 'Error', error: expect.anything() }] })
			);
		}
		expect(disposed).toHaveBeenCalledOnce();
		expect(retired).not.toHaveBeenCalled();
	}
);

test('cancelling an evidence clear while joining saves removes the unused clear allowance', async function () {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const privacy = createPrivacyVault();
	const save = Promise.withResolvers<Result<void, RefusedError>>();
	const tracker = createEvidenceIoTracker({
		settlement: { operationMs: 600, retirementMs: 100 },
		journal: createJournalPublisher({ accountingMode: 'Shared', privacy, onJournal: { _tag: 'None' } }),
		projector: createFixtureProjector(privacy),
		evidenceIo: {
			_tag: 'Tracked',
			saveObservation() {
				return save.promise;
			},
			clearEvidence: unexpected
		}
	});
	tracker.enqueueObservation(new Uint8Array([1]));
	const abort = new AbortController();
	const clearing = tracker.clear(abort.signal);
	expect(tracker.remainingBoundMs()).toBe(1400);
	abort.abort('Cancel while joining');
	expect(tracker.remainingBoundMs()).toBe(700);
	save.resolve(Result.ok());
	expect(await clearing).toMatchObject({ error: { message: 'Cancel while joining' } });
	expect((await tracker.settleAll()).isOk()).toBe(true);
});

test('terminal-triggered close reports its typed cleanup failure exactly once', async function () {
	const report = vi.fn();
	const onDriverClose = vi.fn(function disposeDriver() {
		throw new Error('Driver cleanup failed.');
	});
	const { session, terminate } = sessionFixture({
		commands: 'Real',
		onDriverClose,
		cleanupReporter: { _tag: 'Callback', fn: report }
	});
	const terminated = Promise.withResolvers<string>();
	session.onTerminated(terminated.resolve);
	terminate('Browser lost.');
	terminate('Browser lost again.');
	expect(await terminated.promise).toBe('Browser lost.');
	const result = await session.close();
	expect(result).toMatchObject({ error: { _tag: 'CleanupFailed', failures: [{ step: 'driver' }] } });
	expect.assert(result.isErr());
	await expect(session[Symbol.asyncDispose]()).rejects.toBe(result.error);
	expect(report).toHaveBeenCalledOnce();
	expect(report.mock.calls[0]?.[0]).toBe(result.error);
	expect(onDriverClose).toHaveBeenCalledOnce();
});

test('automatic dismissal records the dispatch and retirement failures once each', async function () {
	const dispatch = vi.fn(async () => Result.err(new RefusedError({ message: 'Dismiss failed.' })));
	const retireLease = vi.fn(async () =>
		Result.err(
			new CleanupFailedError({
				message: 'Retirement failed.',
				failures: [{ step: 'lease', kind: 'Error', error: new RefusedError({ message: 'Release failed.' }) }]
			})
		)
	);
	const { session, open } = sessionFixture({ commands: 'Real', page: { retireLease } });
	open(1, dispatch);
	const closed = await session.close();
	expect.assert(closed.isErr());
	expect(closed.error.failures).toMatchObject([
		{ step: 'lease', error: { _tag: 'Refused', message: 'Release failed.' } },
		{ step: 'dismiss prompt', error: { _tag: 'Refused', message: 'Dismiss failed.' } }
	]);
	expect(dispatch).toHaveBeenCalledOnce();
	expect(retireLease).toHaveBeenCalledOnce();
});

test('prompt admitted during evidence join is dismissed before resource teardown', async function () {
	const saving = Promise.withResolvers<void>();
	const saved = Promise.withResolvers<void>();
	const dismissal = Promise.withResolvers<Result<PromptDispatchOutcome, DriverError>>();
	const closed = vi.fn();
	const { session, open, readTarget } = sessionFixture({
		commands: {
			async perform() {
				return Result.ok(observed(readTarget()));
			}
		},
		onDriverClose: closed,
		policy: {
			completion: completionFor(
				{
					_tag: 'Tracked',
					async saveObservation() {
						saving.resolve();
						await saved.promise;
						return Result.ok();
					},
					clearEvidence: unexpected
				},
				unexpected
			)
		}
	});
	expect((await session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' })).isOk()).toBe(true);
	await saving.promise;
	const closing = session.close();
	await new Promise<void>((resolve) => setImmediate(resolve));
	const dismiss = vi.fn(() => dismissal.promise);
	open(1, dismiss);
	expect(dismiss).toHaveBeenCalledExactlyOnceWith({ _tag: 'Dismiss' });
	saved.resolve();
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(closed).not.toHaveBeenCalled();
	dismissal.resolve(Result.ok({ _tag: 'Consumed' }));
	expect((await closing).isOk()).toBe(true);
	expect(closed).toHaveBeenCalledOnce();
});

test('host-evidence-prepare-cannot-mutate-the-admitted-counter-snapshot', async function () {
	const prepare = vi.fn();
	const publish = vi.fn(async function complete() {
		return Result.ok({ output: 'published', url: 'https://example.test/', screenshotBytes: new Uint8Array([1]) });
	});
	const completion = completionFor({ _tag: 'None' }, publish);
	const { session, authority, readTarget } = sessionFixture({
		commands: 'Real',
		policy: {
			completion: {
				...completion,
				async prepareEvidence(input) {
					prepare();
					Object.assign(input.counters, { steps: 99, observations: 99, actions: 99, snapshots: 99 });
					const { ledger } = authority.cell.get();
					expect(ledger._tag === 'Shared' && ledger.entry.counters).toEqual({
						steps: 0,
						observations: 0,
						actions: 0,
						snapshots: 0
					});
					return Result.ok({ tokenId: 'fixture', payload: {} });
				}
			}
		},
		page: {
			async capture() {
				const { document } = readTarget();
				return Result.ok(capturedImage(document));
			}
		}
	});
	const result = await session.dispatch('complete', { status: 'success', summary: 'Done.' });
	expect(result.unwrap().output).toBe('published');
	expect(prepare).toHaveBeenCalledTimes(1);
	expect(publish).toHaveBeenCalledTimes(1);
	expect((await session.close()).isOk()).toBe(true);
});

test('write-submit-defect-still-releases-input-before-retiring-the-lease', async function () {
	const { gate, spec, target, retireLease } = fixture();
	const order: string[] = [];
	retireLease.mockImplementationOnce(async function retired(lease) {
		expect(lease).toBe(target);
		order.push('retire');
		return Result.ok();
	});
	const result = await gate.runUnit({
		...spec,
		submit() {
			throw new Error('Unexpected driver failure.');
		},
		cleanup: {
			_tag: 'Required',
			release() {
				order.push('release');
				return Result.ok();
			}
		}
	});
	expect(result).toMatchObject({ error: { _tag: 'HostDefect', cause: { message: 'Unexpected driver failure.' } } });
	expect(order).toEqual(['release', 'retire']);
	expect(gate.progress().currentUnit._tag).toBe('SubmittedUncertain');
	expect(retireLease).toHaveBeenCalledTimes(1);
});

test('host-adopt-remote-document-keeps-typed-abort-and-cleanup', async function () {
	const cause = stoppedError('Late remote lease did not close.');
	const cleanup = new CleanupFailedError({
		message: 'Remote cleanup failed.',
		failures: [{ step: 'dispose remote lease', kind: 'Error', error: cause }]
	});
	const error = abortedError('Acquire', 'Caller cancelled.', { _tag: 'Failed', error: cleanup });
	const signal = new AbortController().signal;
	const { session, authority } = sessionFixture({
		page: {
			async adoptRemoteDocument(_grant, _acquire, cancel) {
				expect(cancel).toEqual({ _tag: 'Signal', signal });
				return Result.err(error);
			}
		},

		commands: { perform: unexpected }
	});
	// SAFETY: The fake adopter uses these one-off remote attempt, drive, and peer IDs.
	const ids = { drive: 1 as DriveId, attempt: 1 as AttemptId, peer: 1 as PeerId };
	const grant: RemoteGrant = {
		_tag: 'Remote',
		grantId: 1,
		drive: {
			id: ids.drive,
			attempt: ids.attempt,
			steering: 'person',
			owner: authority.cell.get().owner.claim,
			peer: { id: ids.peer, document: 1, targetEpoch: 1 }
		}
	};
	const adopted = await session.host.adoptRemoteDocument(grant, unexpected, signal);
	expect(adopted).toMatchObject({
		error: { _tag: 'Aborted', reason: 'Caller cancelled.', cleanup: { _tag: 'Failed', error: { failures: [{}] } } }
	});
	expect((await session.close()).isOk()).toBe(true);
});

test('returning control dismisses a blocking prompt before it joins the site read', async function () {
	const entered = Promise.withResolvers<void>();
	const blocked = Promise.withResolvers<Result<{ _tag: 'NotSaved' }, never>>();
	const readSite = vi
		.fn<PageController['readSiteState']>(function read(cancel) {
			expect(cancel._tag).toBe('Signal');
			expect(cancel._tag === 'Signal' && cancel.signal.aborted).toBe(false);
			return Promise.resolve(Result.ok({ _tag: 'NotSaved' } as const));
		})
		.mockImplementationOnce(function firstRead() {
			entered.resolve();
			return blocked.promise;
		});
	const { session, authority, readTarget, open } = sessionFixture({
		policy: { view: { _tag: 'Streamed', site: 'Web' } },
		page: { readSiteState: readSite },
		commands: {
			async perform() {
				return Result.ok(observed(readTarget()));
			}
		}
	});
	const turn = { session: 'site flow', order: 1 };
	expect((await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).isOk()).toBe(true);
	expect((await session.host.take('take control', authority.cell.get().owner.claim)).isOk()).toBe(true);
	const { owner } = authority.cell.get();
	if (owner._tag !== 'Held') {
		throw new Error('Expected the person to hold the browser.');
	}
	const returned = session.host.closeHold(owner.hold.id, { _tag: 'Answer', text: 'ready' });
	await entered.promise;
	const dismissed = vi.fn(async function dismiss() {
		const cancel = readSite.mock.calls[0]?.[0];
		expect(cancel?._tag === 'Signal' && cancel.signal.aborted).toBe(true);
		blocked.resolve(Result.ok({ _tag: 'NotSaved' }));
		return Result.ok({ _tag: 'Consumed' } as const);
	});
	open(1, dismissed);
	expect((await returned).unwrap()).toBe('Closed');
	expect(dismissed).toHaveBeenCalledTimes(1);
	expect(readSite).toHaveBeenCalledTimes(2);
	expect((await session.close()).isOk()).toBe(true);
});

test('hand-back answers Changing only for a changed page and reports other capture errors', async function () {
	const replies: unknown[] = [];
	for (const error of [pageChangedError(), refusedError('The capture failed.')]) {
		const { session, authority, readTarget } = sessionFixture({
			policy: { view: { _tag: 'Streamed', site: 'Web' } },
			page: {
				capture: async () => Result.err(error),
				tabs: async () => Result.ok([]),
				readSiteState: async () => Result.ok({ _tag: 'NotSaved' } as const)
			},
			commands: {
				async perform() {
					return Result.ok(observed(readTarget()));
				}
			}
		});
		const turn = { session: 'hand back', order: 1 };
		(await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
		(await session.host.take('take control', authority.cell.get().owner.claim)).unwrap();
		const { owner } = authority.cell.get();
		expect.assert(owner._tag === 'Held');
		(await session.host.closeHold(owner.hold.id, { _tag: 'Answer', text: 'back' })).unwrap();
		const watched = (await session.host.watch(turn, 0, 0)).unwrap();
		expect.assert(watched._tag === 'watching');
		const [receipt] = watched.closures;
		expect.assert(receipt);
		const handedBack = await session.host.observeHandBack(turn, receipt.seq);
		replies.push(handedBack.isOk() ? handedBack.value._tag : handedBack.error.message);
		(await session.close()).unwrap();
	}
	expect(replies).toEqual(['Changing', 'The capture failed.']);
});

test('driver-steering-witness-follows-later-authority-without-a-feed', async function () {
	for (const site of ['App', 'Web'] as const) {
		const { session, authority, readTarget } = sessionFixture({
			policy: { view: { _tag: 'Streamed', site } },

			commands: {
				async perform() {
					return Result.ok(observed(readTarget()));
				}
			}
		});
		const { steering } = authority;
		const count = authority.cell.listenerCount();
		const turn = { session: 'test turn', order: 1 };
		expect(steering()).toBe('person');
		expect((await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).isOk()).toBe(
			true
		);
		expect(steering()).toBe('agent');
		expect((await session.host.drive({ _tag: 'Release', turn })).isOk()).toBe(true);
		expect(steering()).toBe('person');
		expect(authority.cell.listenerCount()).toBe(count);
		expect((await session.close()).isOk()).toBe(true);
	}
});

test('cancelled admitted write reports the worker write disposition and cause', async function () {
	for (const physical of ['Applied', 'Uncertain'] as const) {
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const abort = new AbortController();
		const { session, readTarget } = sessionFixture({
			commands: {
				async perform({ job }) {
					return (
						await job.writeGate.runUnit({
							...unit(readTarget(), 'click'),
							...NON_INPUT,
							async submit() {
								entered.resolve();
								await finish.promise;
								return physical === 'Applied'
									? Result.ok()
									: Result.err({
											cause: stoppedError('lost physical acknowledgement'),
											disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
											cleanup: NONE_CLEANUP
										});
							}
						})
					).map(() => reply('done'));
				}
			}
		});
		const dispatched = session.dispatch(
			BROWSER_TOOL_IDS.act,
			{ steps: [{ action: 'click', x: 1, y: 1 }] },
			{ signal: abort.signal }
		);
		await entered.promise;
		abort.abort('request cancelled');
		await Promise.resolve();
		finish.resolve();
		expect(await dispatched).toMatchObject({
			error: {
				_tag: 'CommandFailed',
				progress: { currentUnit: { _tag: physical === 'Applied' ? 'Applied' : 'SubmittedUncertain' } },
				cause:
					physical === 'Applied'
						? { _tag: 'Aborted', phase: 'Write' }
						: { _tag: 'Stopped', message: 'lost physical acknowledgement' }
			}
		});
		await session.close();
	}
});

test('shutdown projects nested retained cleanup errors', async function () {
	const secret = 'private-test-shutdown-evidence-value';
	const { session, privacy, readTarget } = sessionFixture({
		onDriverClose() {
			throw new Error(secret);
		},
		policy: {
			completion: completionFor(
				{
					_tag: 'Tracked',
					async saveObservation() {
						return Result.err(new RefusedError({ message: secret }));
					},
					clearEvidence: unexpected
				},
				unexpected
			)
		},
		commands: {
			async perform() {
				return Result.ok(observed(readTarget()));
			}
		}
	});
	privacy.registerPrivate(secret);
	(await session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' })).unwrap();
	const closed = await session.close();
	expect(closed).toMatchObject({ error: { _tag: 'CleanupFailed', failures: [{ step: 'driver' }] } });
	expect(JSON.stringify(closed)).not.toContain(secret);
});

test('intermediate snapshot spends its reservation but cannot qualify as an observation', async function () {
	const { session, authority, readTarget } = sessionFixture({
		policy: { completion: completionFor({ _tag: 'None' }, unexpected) },
		commands: 'Real',
		page: {
			async capture(request) {
				expect(request._tag).toBe('IntermediateObserve');
				const { document, bytes } = observed(readTarget());
				return Result.ok(capturedImage(document, bytes));
			}
		}
	});
	(await session.dispatch(BROWSER_TOOL_IDS.snapshot, { summary: 'Current page' })).unwrap();
	expect(authority.cell.get().ledger).toMatchObject({
		entry: { counters: { steps: 1, snapshots: 1, observations: 0, actions: 0 } }
	});
	await session.close();
});

test('take, release and activation interrupt an abandoned read before joining', async function () {
	for (const mode of ['Take', 'Release', 'Activate'] as const) {
		const entered = Promise.withResolvers<void>();
		const interrupted = vi.fn();
		const fallback = Promise.withResolvers<void>();
		const { session, readTarget } = sessionFixture({
			commands: {
				async perform({ kind, job }) {
					if (kind === 'InitialObserve') {
						return Result.ok(observed(readTarget()));
					}
					const { signal } = job.writeGate;
					const cancelled = Promise.withResolvers<void>();
					signal.addEventListener(
						'abort',
						function abort() {
							interrupted();
							cancelled.resolve();
						},
						{ once: true }
					);
					entered.resolve();
					await Promise.race([cancelled.promise, fallback.promise]);
					return Result.err(abortedError('Read', 'Read abandoned.'));
				}
			}
		});
		const turn = { session: 'turn', order: 1 };
		const attribution = { _tag: 'Shared' } as const;
		(await session.host.drive({ _tag: 'Activate', turn, attribution })).unwrap();
		const dispatch = session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' }, { sessionId: turn.session });
		await entered.promise;
		const moving =
			mode === 'Take'
				? session.host.take('person wants control', session.host.current().owner.claim)
				: mode === 'Release'
					? session.host.drive({ _tag: 'Release', turn })
					: session.host.drive({ _tag: 'Activate', turn: { ...turn, order: 2 }, attribution });
		await new Promise<void>((resolve) => setImmediate(resolve));
		fallback.resolve();
		expect(interrupted).toHaveBeenCalledOnce();
		expect((await moving).isOk()).toBe(true);
		await dispatch;
		expect((await session.close()).isOk()).toBe(true);
	}
});

test('a displaced job stops its pending multi-step write at once and drains it as uncertain', async function () {
	const writes = {
		form: { action: 'fill', fields: [{ x: 1, y: 2, text: 'a' }], submit: true },
		drag: { action: 'drag', fromX: 1, fromY: 2, toX: 30, toY: 40 }
	} as const;
	for (const kind of ['form', 'drag'] as const) {
		for (const event of ['Take', 'Release', 'Activate', 'Close', 'None'] as const) {
			const entered = Promise.withResolvers<AbortSignal>();
			const finish = Promise.withResolvers<void>();
			const ended: string[] = [];
			const retireLease = vi.fn(async () => Result.ok());
			async function steps(permit: DispatchPermit): Promise<Result<void, PhysicalWriteFailure>> {
				permit.signal.addEventListener('abort', () => finish.resolve(), { once: true });
				entered.resolve(permit.signal);
				await finish.promise;
				return permit.signal.aborted
					? Result.err({
							cause: abortedError('Write', 'The physical input was stopped.'),
							disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
							cleanup: NONE_CLEANUP
						})
					: Result.ok();
			}
			async function observedUnit<A>(gate: WriteGate, spec: WriteUnitSpec<A>) {
				const result = await gate.runUnit(spec);
				ended.push(gate.progress().currentUnit._tag);
				return result;
			}
			const { session, readTarget } = sessionFixture({
				commands: 'Real',
				policy: {
					allowance: {
						steps: new Set(['ActFill', 'ActDrag']),
						reads: new Set(['ReadObserve']),
						bridge: new Set()
					}
				},
				page: {
					retireLease,
					async capture() {
						const { publication } = observed(readTarget());
						return Result.ok(capturedImage(readTarget().document, new Uint8Array([1]), publication));
					},
					async downloads() {
						return Result.ok({ items: [], total: 0 });
					},
					async prepareForm(target) {
						return Result.ok({
							_tag: 'Atomic',
							write: () => ({ ...NON_INPUT, target, submit: steps }),
							dispose: async () => Result.ok()
						});
					},
					submitForm(write, gate, unit) {
						return observedUnit(gate, { ...write, ...unit });
					},
					async submitMutation(target, _request, gate, unit) {
						// SAFETY: A drag reply carries no value.
						return (await observedUnit<void>(gate, {
							...NON_INPUT,
							...unit,
							target,
							submit: steps
						})) as Result<never, DriverError>;
					}
				}
			});
			const turn = { session: 'turn', order: 1 };
			const attribution = { _tag: 'Shared' } as const;
			(await session.host.drive({ _tag: 'Activate', turn, attribution })).unwrap();
			const dispatch = session.dispatch(
				BROWSER_TOOL_IDS.act,
				{ steps: [writes[kind]], screenshot: 'none' },
				{ sessionId: turn.session }
			);
			const signal = await entered.promise;
			const moving =
				event === 'Take'
					? session.host.take('person wants control', session.host.current().owner.claim)
					: event === 'Release'
						? session.host.drive({ _tag: 'Release', turn })
						: event === 'Activate'
							? session.host.drive({ _tag: 'Activate', turn: { ...turn, order: 2 }, attribution })
							: event === 'Close'
								? session.close()
								: Promise.resolve(Result.ok());
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect([kind, event, signal.aborted]).toEqual([kind, event, event !== 'None']);
			finish.resolve();
			expect((await moving).isOk()).toBe(true);
			const reply = await dispatch;
			expect([kind, event, ended, retireLease.mock.calls.length]).toEqual([
				kind,
				event,
				[event === 'None' ? 'Applied' : 'SubmittedUncertain'],
				0
			]);
			if (event === 'None') {
				expect(reply.isOk()).toBe(true);
			}
			expect((await session.close()).isOk()).toBe(true);
		}
	}
});

test('an atomic form stopped by its owner fails like its fields and keeps its cleanup', async function () {
	for (const event of [
		'Release',
		'ReleaseBeforeSubmit',
		'ReleaseThenClose',
		'ReleaseWithCrash',
		'Close',
		'Crash'
	] as const) {
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const triggers: string[] = [];
		async function submit(permit: DispatchPermit): Promise<Result<void, PhysicalWriteFailure>> {
			entered.resolve();
			await resume.promise;
			triggers.push(String(permit.signal.reason));
			return Result.err({
				cause:
					event === 'Crash' || event === 'ReleaseWithCrash'
						? new PageCrashedError({ message: 'Renderer crashed.' })
						: abortedError(
								'Write',
								event === 'ReleaseThenClose' ? 'The browser shut down.' : String(permit.signal.reason)
							),
				disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
				cleanup: NONE_CLEANUP
			});
		}
		const fixture = sessionFixture({
			commands: 'Real',
			policy: {
				allowance: { steps: new Set(['ActFill']), reads: new Set(['ReadObserve']), bridge: new Set() }
			},
			page: {
				async capture() {
					const { publication } = observed(fixture.readTarget());
					return Result.ok(capturedImage(fixture.readTarget().document, new Uint8Array([1]), publication));
				},
				async downloads() {
					return Result.ok({ items: [], total: 0 });
				},
				async prepareForm(target) {
					return Result.ok({
						_tag: 'Atomic',
						write: () => ({ ...NON_INPUT, target, submit }),
						dispose: async () => Result.ok()
					});
				},
				async submitForm(write, gate, unit) {
					if (event === 'ReleaseBeforeSubmit') {
						entered.resolve();
						await resume.promise;
					}
					const written = await gate.runUnit({ ...write, ...unit });
					return event === 'ReleaseBeforeSubmit' && written.isErr()
						? Result.err(
								attachAcquisitionCleanup(
									written.error,
									Result.err(
										new CleanupFailedError({
											message: 'release failed',
											failures: [
												{ step: 'release input', kind: 'Error', error: pageChangedError() }
											]
										})
									)
								)
							)
						: written;
				}
			}
		});
		const { session } = fixture;
		const turn = { session: 'turn', order: 1 };
		(await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
		const filling = session.dispatch(
			BROWSER_TOOL_IDS.act,
			{ steps: [{ action: 'fill', fields: [{ x: 1, y: 2, text: 'a' }] }], screenshot: 'none' },
			{ sessionId: turn.session }
		);
		await entered.promise;
		const moving =
			event === 'Close'
				? session.close('Session stopped by user.')
				: event === 'Crash'
					? Promise.resolve(fixture.terminate('Browser lost.'))
					: session.host.drive({ _tag: 'Release', turn });
		await new Promise<void>((resolve) => setImmediate(resolve));
		const closing = event === 'ReleaseThenClose' ? session.close('Session stopped by user.') : moving;
		await new Promise<void>((resolve) => setImmediate(resolve));
		resume.resolve();
		const reply = await filling;
		await moving;
		await closing;
		const answered = reply.isOk()
			? [reply.value._tag, 'output' in reply.value ? reply.value.output : '']
			: [commandCause(reply.error)._tag, reply.error.message];
		const expected = {
			Release: ['Done', STALE_MESSAGE],
			ReleaseBeforeSubmit: ['AcquisitionFailed', 'The turn ended, so this step did not run.'],
			ReleaseThenClose: ['Stopped', 'Session stopped by user.'],
			ReleaseWithCrash: ['Done', STALE_MESSAGE],
			Close: ['Stopped', 'Session stopped by user.'],
			Crash: ['PageCrashed', 'Renderer crashed.']
		}[event];
		expect([event, ...answered]).toEqual([event, ...expected]);
		expect([event, reply.isErr() ? extractCleanupFailure(reply.error)._tag : 'None']).toEqual([
			event,
			event === 'ReleaseBeforeSubmit' ? 'Failed' : 'None'
		]);
		// EDGE_CASE: The abort only triggers the stop, so its reason is the plain text of what stopped the session.
		const trigger = {
			Release: [STALE_MESSAGE],
			ReleaseBeforeSubmit: [],
			ReleaseThenClose: [STALE_MESSAGE],
			ReleaseWithCrash: [STALE_MESSAGE],
			Close: ['Session stopped by user.'],
			Crash: ['Browser lost.']
		}[event];
		expect([event, triggers]).toEqual([event, trigger]);
		await session.close();
	}
});

test('prompt delivery transfers continuation cancellation ownership to the session', async function () {
	const caller = new AbortController();
	const resumed = Promise.withResolvers<void>();
	const interrupted = vi.fn();
	const { session, open } = sessionFixture({
		commands: {
			async perform({ call, job, command }) {
				if (command._tag === 'Act') {
					return (await job.answer({ _tag: 'Accept', input: { _tag: 'Default' } }, 'StopOnPrompt')).map(() =>
						reply('Resolved.')
					);
				}
				if (call.cancel._tag !== 'Signal') {
					return unexpected();
				}
				call.cancel.signal.addEventListener('abort', interrupted, { once: true });
				open(1, async function consume() {
					resumed.resolve();
					return Result.ok({ _tag: 'Consumed' });
				});
				await resumed.promise;
				return Result.ok(reply('Read completed.'));
			}
		}
	});
	expect(
		(await session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' }, { signal: caller.signal })).unwrap()._tag
	).toBe('Prompt');
	caller.abort('Original request ended.');
	expect(interrupted).not.toHaveBeenCalled();
	expect((await session.dispatch(BROWSER_TOOL_IDS.act, DIALOG_INPUT)).isOk()).toBe(true);
	expect(interrupted).not.toHaveBeenCalled();
	expect((await session.close()).isOk()).toBe(true);
});

test('shutdown timeout starts exact lease retirement without releasing resources', async function () {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const entered = Promise.withResolvers<void>();
	const work = Promise.withResolvers<void>();
	const retired = Promise.withResolvers<void>();
	const terminated = Promise.withResolvers<void>();
	const onDriverClose = vi.fn();
	const retireLease = vi.fn(async function retire() {
		await retired.promise;
		return Result.ok();
	});
	const { session, readTarget } = sessionFixture({
		commands: { perform: unexpected },
		page: {
			async navigate() {
				entered.resolve();
				await work.promise;
				return Result.err(stoppedError('Host visit stopped.'));
			},
			retireLease
		},
		onDriverClose
	});
	session.onTerminated(() => terminated.resolve());
	const visit = session.host.visit({ _tag: 'Explicit', url: 'https://example.test/' });
	await entered.promise;
	const closing = session.close();
	await vi.advanceTimersByTimeAsync(WRITE_ORDINARY_DEADLINE_MS);
	const result = await closing;
	expect(result).toMatchObject({
		error: { _tag: 'CleanupFailed', failures: [{ step: 'Join admitted browser work', kind: 'Error' }] }
	});
	expect(retireLease).toHaveBeenCalledExactlyOnceWith(readTarget());
	expect(onDriverClose).not.toHaveBeenCalled();
	work.resolve();
	await visit;
	expect(onDriverClose).not.toHaveBeenCalled();
	retired.resolve();
	await terminated.promise;
	expect(onDriverClose).toHaveBeenCalledOnce();
	expect(await session.close()).toBe(result);
});

test('late worker and gate cleanup are kept once on both delivery and shutdown', async function () {
	for (const kind of ['CancelledRead', 'HostVisit', 'GateAndDelivery'] as const) {
		const caller = new AbortController();
		const entered = Promise.withResolvers<void>();
		const reason = 'private late release detail';
		const failure = { step: 'release retained operation', kind: 'Error', error: stoppedError(reason) } as const;
		const failed = new CleanupFailedError({ message: reason, failures: [failure] });
		const attached = { _tag: 'Failed', error: failed } as const;
		const { session, readTarget, privacy } = sessionFixture({
			page: {
				async navigate() {
					entered.resolve();
					return Result.err(abortedError('Write', 'Visit failed.', attached));
				}
			},

			commands: {
				async perform({ job, call }) {
					if (kind === 'CancelledRead') {
						if (call.cancel._tag !== 'Signal') {
							return unexpected();
						}
						const stopped = Promise.withResolvers<void>();
						call.cancel.signal.addEventListener('abort', () => stopped.resolve(), { once: true });
						entered.resolve();
						await stopped.promise;
						return Result.err(abortedError('Read', 'Interrupted read.', attached));
					}
					entered.resolve();
					job.deliveryStack.defer('release delivery', () => Result.err(failed));
					return (
						await job.writeGate.runUnit({
							_tag: 'Input',
							...unit(readTarget(), 'click'),
							cleanup: { _tag: 'Required', release: () => Result.err(failed) },
							async submit() {
								return Result.ok();
							}
						})
					).map(() => reply('Applied.'));
				}
			}
		});
		privacy.registerPrivate(reason);
		const outward =
			kind === 'HostVisit'
				? session.host.visit({ _tag: 'Explicit', url: 'https://example.test/' })
				: session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' }, { signal: caller.signal });
		await entered.promise;
		if (kind === 'CancelledRead') {
			caller.abort('Cancel read.');
		}
		const result = await outward;
		if (result.isOk()) {
			return unexpected();
		}
		const merged = extractCleanupFailure(result.error);
		expect(merged).toMatchObject({ error: { failures: [{ step: failure.step }] } });
		expect(merged._tag === 'Failed' && merged.error.failures).toHaveLength(1);
		expect(JSON.stringify(result)).not.toContain(reason);
		const closed = await session.close();
		expect(closed).toMatchObject({ error: { failures: [{ step: failure.step }] } });
		expect(JSON.stringify(closed)).not.toContain(reason);
	}
});

test('a failed late release remains owned after the bounded gate returns', async function () {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const pendingCleanup = Promise.withResolvers<Result<void, DriverError>>();
	const releaseStarted = Promise.withResolvers<void>();
	const { session, readTarget } = sessionFixture({
		commands: {
			async perform({ job }) {
				return (
					await job.writeGate.runUnit({
						...unit(readTarget(), 'click'),
						_tag: 'Input',
						cleanup: {
							_tag: 'Required',
							release() {
								releaseStarted.resolve();
								return pendingCleanup.promise;
							}
						},
						async submit() {
							return Result.ok();
						}
					})
				).map(() => reply('Applied.'));
			}
		}
	});
	const dispatched = session.dispatch(BROWSER_TOOL_IDS.act, { steps: [{ action: 'click', x: 1, y: 1 }] });
	await releaseStarted.promise;
	await vi.advanceTimersByTimeAsync(LEASE_RETIRE_TIMEOUT_MS);
	expect((await dispatched).isErr()).toBe(true);
	pendingCleanup.resolve(Result.err(stoppedError('Physical release reported failure.')));
	await vi.advanceTimersByTimeAsync(0);
	const closed = await session.close();
	expect(closed).toMatchObject({
		error: {
			failures: [
				expect.objectContaining({
					error: expect.objectContaining({ message: 'release input timed out after 2000 ms.' })
				}),
				expect.objectContaining({
					error: expect.objectContaining({ message: 'Physical release reported failure.' })
				})
			]
		}
	});
});

test('host viewer mutations use page-owned preparation and submission authorization', async function () {
	const prepares: string[] = [];
	const { session, readTarget } = sessionFixture({
		policy: { view: { _tag: 'Streamed', site: 'Web' } },

		commands: { perform: unexpected },
		page: {
			async restoreSite(_state, _gate, metadata) {
				prepares.push('RestoreSite');
				expect(metadata).toMatchObject({ stepIndex: 0, op: 'restore site', units: { _tag: 'Single' } });
				return Result.err(new RefusedError({ message: 'Site sign-in origin is invalid.' }));
			},
			async prepareMutation<R extends PhysicalRequest>(target: WriteTarget, request: R, signal: AbortSignal) {
				expect(signal.aborted).toBe(false);
				prepares.push(request._tag);
				if (request._tag !== 'ViewerInput') {
					return unexpected();
				}
				return Result.ok({
					target,
					check: { _tag: 'Standard' },
					_tag: 'NonInput',
					cleanup: { _tag: 'NotRequired' },
					async submit() {
						// SAFETY: ViewerInput's physical reply is void.
						return Result.ok(undefined as PhysicalReply<R>);
					}
				});
			}
		}
	});
	const { generation } = readTarget().document;
	const owner = session.host.current().owner.claim;
	expect((await session.host.personInput(generation, owner, { _tag: 'InsertText', text: 'test' })).isOk()).toBe(true);
	expect(
		await session.host.restore({
			origin: { _tag: 'None' },
			cookies: [],
			localStorage: [['auth', 'fixture-state']]
		})
	).toMatchObject({ error: { _tag: 'Refused', message: 'Site sign-in origin is invalid.' } });
	expect(prepares).toEqual(['ViewerInput', 'RestoreSite']);
	await session.close();
});

test.runIf(REACTIONS_OBSERVABLE)(
	'100 cancelled movement drains do not attach aggregate promise observers to one retained write',
	async function () {
		const entered = Promise.withResolvers<void>();
		const work = Promise.withResolvers<void>();
		const { session, authority, readTarget } = sessionFixture({
			commands: {
				async perform({ job }) {
					return (
						await job.writeGate.runUnit({
							...unit(readTarget(), 'click'),
							...NON_INPUT,
							async submit() {
								entered.resolve();
								await work.promise;
								return Result.ok();
							}
						})
					).map(() => reply('Applied.'));
				}
			}
		});
		const dispatch = session.dispatch(BROWSER_TOOL_IDS.act, { steps: [{ action: 'click', x: 1, y: 1 }] });
		await entered.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		const baseline = authority.cell.listenerCount();
		using reactions = observeReactions(work.promise);
		try {
			for (let attempt = 1; attempt <= 100; attempt++) {
				const abort = new AbortController();
				const movement = session.host.drive(
					{
						_tag: 'Activate',
						turn: { session: 'new', order: attempt },
						attribution: { _tag: 'Shared' }
					},
					abort.signal
				);
				await authority.cell.waitUntil((state) => state.owner._tag === 'Moving');
				await new Promise<void>((resolve) => setImmediate(resolve));
				abort.abort('No longer moving.');
				expect((await movement).isErr()).toBe(true);
				expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
				expect(authority.cell.listenerCount()).toBe(baseline);
			}
			expect(reactions.count()).toBe(0);
		} finally {
			work.resolve();
			await dispatch;
			await session.close();
		}
	}
);

test('a turn that ends under a running call answers with the ended reply, not an error', async function () {
	const { session } = sessionFixture({
		commands: {
			async perform() {
				return Result.err(refusedError(STALE_MESSAGE));
			}
		}
	});
	const reply = await session.dispatch(BROWSER_TOOL_IDS.act, { steps: [{ action: 'click', x: 1, y: 1 }] });
	expect(reply.unwrap()).toEqual({ _tag: 'Done', output: STALE_MESSAGE });
	expect((await session.close()).isOk()).toBe(true);
});

test('a beforeunload resolver forgives an applied write or an unsent travel, never an uncertain one', async function () {
	for (const [op, disposition] of [
		['click', 'Applied'],
		['click', 'Uncertain'],
		['navigate', 'NotApplied'],
		['navigate', 'Uncertain']
	] as const) {
		const answered = Promise.withResolvers<void>();
		const { session, open, readTarget } = sessionFixture({
			commands: {
				async perform({ kind, job }) {
					if (kind === 'ResolvePrompt') {
						return (await job.answer({ _tag: 'Dismiss' }, 'StopOnPrompt')).map(() => reply('Dismissed.'));
					}
					return (
						await job.writeGate.runUnit({
							...unit(readTarget(), op),
							...NON_INPUT,
							async submit() {
								open(
									1,
									async function dismiss() {
										answered.resolve();
										return Result.ok({ _tag: 'Consumed' });
									},
									'beforeunload'
								);
								await answered.promise;
								return Result.err({
									cause: new RefusedError({ message: 'ERR_ABORTED' }),
									disposition:
										disposition === 'NotApplied'
											? { _tag: disposition }
											: { _tag: disposition, units: { _tag: 'Single' } },
									cleanup: NONE_CLEANUP
								});
							}
						})
					).map(() => reply('Done.'));
				}
			}
		});
		const click = await session.dispatch(BROWSER_TOOL_IDS.act, { steps: [{ action: 'click', x: 1, y: 1 }] });
		expect(click.unwrap()._tag).toBe('Prompt');
		const resolved = await session.dispatch(BROWSER_TOOL_IDS.act, {
			steps: [{ action: 'dialog', decision: 'dismiss' }]
		});
		if (disposition !== 'Uncertain') {
			expect(resolved.unwrap().output).toBe('Dismissed.');
		} else {
			expect(resolved).toMatchObject({
				error: {
					_tag: 'CommandFailed',
					cause: { _tag: 'Refused', message: 'ERR_ABORTED' },
					progress: { currentUnit: { _tag: 'SubmittedUncertain' } }
				}
			});
		}
		expect((await session.close()).isOk()).toBe(true);
	}
});

const VIEW_SPEC = {
	app: 1,
	epoch: 1,
	address: 'https://example.test/',
	upstream: 'https://example.test',
	publicOrigin: 'https://example.test'
};
const VIEW_INPUT = { path: { _tag: 'Current' }, scrollTo: { _tag: 'None' }, patient: false } as const;

function viewFixture(view: 'Standalone' | 'Page', retarget: AppTargetHost['retarget'] = unexpected) {
	const app = { sourceRevision: 0, refreshFloor: 0, epoch: 1 };
	const intents: NavigationIntent[] = [];
	const fixture = sessionFixture({
		policy: { view: view === 'Page' ? { _tag: 'Page', forms: 'Direct' } : { _tag: 'Standalone' } },
		commands: { perform: unexpected },
		page: {
			async navigate(intent) {
				intents.push(intent);
				return Result.err(stoppedError('Counted navigation.'));
			}
		},
		appTarget: {
			current() {
				return {
					_tag: 'AppTarget',
					sourceRevision: app.sourceRevision,
					refreshFloor: app.refreshFloor,
					target: { _tag: 'Stable', spec: { ...VIEW_SPEC, epoch: app.epoch } }
				};
			},
			subscribe(listener) {
				listener(this.current());
				return () => {};
			},
			retarget
		}
	});
	return { ...fixture, app, intents };
}

test('view routes a current document and loads a stale one', async function () {
	const h = viewFixture('Standalone');
	const explicit = { _tag: 'Explicit', path: '/next' } as const;
	for (const [sourceRevision, refreshFloor, path] of [
		[0, 0, VIEW_INPUT.path],
		[1, 0, VIEW_INPUT.path],
		[1, 1, VIEW_INPUT.path],
		[1, 1, explicit]
	] as const) {
		h.app.sourceRevision = sourceRevision;
		h.app.refreshFloor = refreshFloor;
		expect((await h.session.host.view({ ...VIEW_INPUT, path })).isErr()).toBe(true);
	}
	expect(h.intents).toEqual([
		{ _tag: 'Design', path: VIEW_INPUT.path, load: 'Route' },
		{ _tag: 'Design', path: VIEW_INPUT.path, load: 'Fresh' },
		{ _tag: 'Reload' },
		{ _tag: 'Design', path: explicit, load: 'Fresh' }
	]);
	await h.session.close();
});

test('a view whose text scroll meets a replaced document still opens', async function () {
	const evaluated: string[] = [];
	async function evaluate(_document: unknown, op: string) {
		evaluated.push(op);
		return op === 'scrollToText'
			? Result.err(driverFailure(new Error('Inspected target navigated or closed')))
			: Result.ok(false);
	}
	const h = sessionFixture({
		commands: { perform: unexpected },
		page: {
			async navigate() {
				return Result.ok({ movement: 'moved' as const, document: h.readTarget().document });
			},
			// SAFETY: A view evaluates only the text scroll and the password probe, answered here.
			evaluate: evaluate as PageController['evaluate']
		}
	});
	expect(await h.session.host.view({ ...VIEW_INPUT, scrollTo: { _tag: 'Text', text: 'Total' } })).toMatchObject({
		value: { _tag: 'Opened', signIn: false }
	});
	expect(evaluated).toEqual(['scrollToText', 'passwordVisible']);
	await h.session.close();
});

test('host visit, reload and view of a Page session wait for the app to attach', async function () {
	const h = viewFixture('Page');
	h.app.sourceRevision = 1;
	h.app.refreshFloor = 1;
	const calls = [
		h.session.host.visit({ _tag: 'Explicit', url: VIEW_SPEC.address }),
		h.session.host.reload(),
		h.session.host.view(VIEW_INPUT)
	];
	await new Promise(setImmediate);
	expect(h.intents).toHaveLength(0);
	const disconnect = h.connectPeer(1);
	await Promise.all(calls);
	expect(h.intents.map((intent) => intent._tag)).toEqual(expect.arrayContaining(['Reload', 'Visit']));
	expect(h.intents).toHaveLength(3);
	disconnect();
	await h.session.close();
});

test('a retarget that no page attaches to reports that the app did not answer', async function () {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const h = viewFixture('Page', async function retarget(_url, _publicUrl, awaitTarget) {
		const target = { ...VIEW_SPEC, epoch: 2 };
		const awaited = await awaitTarget(target);
		return awaited.isErr() ? Result.err(awaited.error) : Result.ok({ previous: VIEW_SPEC, target });
	});
	const disconnect = h.connectPeer(1);
	const settled = vi.fn();
	void h.session.host.retarget(VIEW_SPEC.address, { _tag: 'None' }).then(settled);
	await vi.advanceTimersByTimeAsync(20_000);
	expect(settled.mock.calls[0]?.[0]).toMatchObject({
		error: { _tag: 'Refused', message: 'The app did not answer.' }
	});
	disconnect();
	await h.session.close();
});

test('a Page view wait fails as a hidden page after 5 s, or 60 s when patient', async function () {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const h = viewFixture('Page');
	const brief = vi.fn();
	const patient = vi.fn();
	void h.session.host.visit({ _tag: 'Explicit', url: VIEW_SPEC.address }).then(brief);
	void h.session.host.view({ ...VIEW_INPUT, patient: true }).then(patient);
	await vi.advanceTimersByTimeAsync(4_999);
	expect(brief).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(brief.mock.calls[0]?.[0]).toMatchObject({ error: { _tag: 'PageHidden' } });
	await vi.advanceTimersByTimeAsync(54_999);
	expect(patient).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(patient.mock.calls[0]?.[0]).toMatchObject({ error: { _tag: 'PageHidden' } });
	expect(h.intents).toHaveLength(0);
	await h.session.close();
});

test('a Page view wait ends as a hidden page when the app is switched, and on close', async function () {
	const h = viewFixture('Page');
	const switched = h.session.host.view({ ...VIEW_INPUT, patient: true });
	await new Promise(setImmediate);
	h.app.epoch = 2;
	const closed = h.session.host.view({ ...VIEW_INPUT, patient: true });
	expect(await switched).toMatchObject({ error: { _tag: 'PageHidden' } });
	const closing = h.session.close();
	expect((await closed).isErr()).toBe(true);
	expect((await closing).isOk()).toBe(true);
	expect(h.intents).toHaveLength(0);
});

test('completion snapshots page data without cloning the exact installed remote-drive witness', async function () {
	const publish = vi.fn(async function publish() {
		return Result.ok({ output: 'Published', url: 'https://example.test/', screenshotBytes: new Uint8Array([1]) });
	});
	const { session, connectPeer, readTarget } = sessionFixture({
		policy: {
			view: { _tag: 'Page', forms: 'Direct' },
			completion: {
				...completionFor({ _tag: 'None' }, publish),
				async prepareEvidence() {
					return Result.ok({ tokenId: 'fixture', payload: {} });
				}
			}
		},
		commands: 'Real',
		page: {
			async capture(request) {
				const { document, publication, bytes } = observed(readTarget());
				return Result.ok(
					capturedImage(document, bytes, request._tag === 'Final' ? { _tag: 'Evidence' } : publication)
				);
			}
		}
	});
	const disconnect = connectPeer(0);
	const turn = { session: 'agent', order: 1 };
	expect((await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).isOk()).toBe(true);
	expect(readTarget().document.grant._tag).toBe('Remote');
	const done = await session.dispatch(
		'complete',
		{ status: 'success', summary: 'Finished.' },
		{ sessionId: turn.session }
	);
	expect(done.unwrap().output).toBe('Published');
	expect(publish).toHaveBeenCalledOnce();
	disconnect();
	expect((await session.close()).isOk()).toBe(true);
});

const MANUAL_MODE_MATRIX = [
	[{ _tag: 'Shared', maxSteps: 320 }, 'Headed'],
	[{ _tag: 'Shared', maxSteps: 320 }, 'Headless'],
	[{ _tag: 'Scoped', maxSteps: 320 }, 'Headed'],
	[{ _tag: 'Scoped', maxSteps: 320 }, 'Headless']
] as const;

function manualModeFixture(
	accounting: (typeof MANUAL_MODE_MATRIX)[number][0],
	initialDisplay: (typeof MANUAL_MODE_MATRIX)[number][1],
	page: Partial<PageController> = {}
) {
	const replacements = vi.fn();
	const fixture = sessionFixture({
		initialDisplay,
		page,
		policy: { accounting },
		replacement(install, bind) {
			return {
				_tag: 'Available',
				replacer: {
					replaceChild() {
						replacements();
						const child = replacements.mock.calls.length + 1;
						install(targetAt(child));
						bind(liveBinding(child));
						return { settled: Promise.resolve(Result.ok()), retire: unexpected };
					}
				}
			};
		},
		commands: {
			async perform() {
				return Result.ok(observed(fixture.readTarget()));
			}
		}
	});
	function select(mode: 'headed' | 'headless', sessionId: string | undefined) {
		return fixture.session.dispatch(
			BROWSER_TOOL_IDS.act,
			{ steps: [{ action: 'session_mode', mode }] },
			sessionId === undefined ? {} : { sessionId }
		);
	}
	return { ...fixture, replacements, select };
}

test('only the activated caller can return from manual mode and see the signed-in page', async function () {
	for (const [accounting, initialDisplay] of MANUAL_MODE_MATRIX) {
		for (const prompt of ['Open', 'None'] as const) {
			const dismissals = vi.fn();
			const { session, open, replacements, select } = manualModeFixture(accounting, initialDisplay);
			(
				await session.host.drive({
					_tag: 'Activate',
					turn: { session: 's1', order: 1 },
					attribution: accounting._tag === 'Shared' ? { _tag: 'Shared' } : { _tag: 'Session', id: 's1' }
				})
			).unwrap();
			for (const sessionId of ['s2', undefined]) {
				const response = await session.dispatch(
					BROWSER_TOOL_IDS.read,
					{ mode: 'observe' },
					sessionId === undefined ? {} : { sessionId }
				);
				expect(response.isOk() && 'screenshot' in response.value).toBe(false);
			}
			(await select('headed', 's1')).unwrap();
			const before = replacements.mock.calls.length;
			if (prompt === 'Open') {
				open(1, async function dismiss(decision) {
					dismissals(decision);
					return Result.ok({ _tag: 'Consumed' });
				});
			}
			for (const sessionId of ['s2', undefined]) {
				const response = await select('headless', sessionId);
				expect(response.isOk() && 'screenshot' in response.value).toBe(false);
			}
			expect(replacements).toHaveBeenCalledTimes(before);
			expect(dismissals).not.toHaveBeenCalled();
			expect((await select('headless', 's1')).unwrap()).toMatchObject({ screenshot: expect.any(String) });
			expect(replacements).toHaveBeenCalledTimes(before + 1);
			expect(dismissals).toHaveBeenCalledTimes(prompt === 'Open' ? 1 : 0);
			(await session.close()).unwrap();
		}
	}
});

test('manual sign-in blocks host navigation until authorized return', async function () {
	for (const [accounting, initialDisplay] of MANUAL_MODE_MATRIX) {
		const submit = vi.fn();
		const { session, readTarget, select } = manualModeFixture(accounting, initialDisplay, {
			navigate(_intent, gate, metadata) {
				const target = readTarget();
				return gate.runUnit({
					...metadata,
					...NON_INPUT,
					target,
					async submit() {
						submit();
						return Result.ok({ movement: 'none' as const, document: target.document });
					}
				});
			}
		});
		(await select('headed', 's1')).unwrap();
		const visit = { _tag: 'Explicit', url: 'https://example.test/' } as const;
		expect((await session.host.visit(visit)).isErr()).toBe(true);
		expect(submit).not.toHaveBeenCalled();
		(await select('headless', 's1')).unwrap();
		expect((await session.host.visit(visit)).isOk()).toBe(true);
		expect(submit).toHaveBeenCalledOnce();
		(await session.close()).unwrap();
	}
});

test('shutdown joins completion preparation without retiring a browser lease', async function () {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const preparing = Promise.withResolvers<AbortSignal>();
	const prepared = Promise.withResolvers<void>();
	const retire = vi.fn();
	const { session, readTarget } = sessionFixture({
		commands: 'Real',
		policy: {
			completion: {
				...completionFor({ _tag: 'None' }, unexpected),
				settlement: { operationMs: 15_000, retirementMs: 10_000 },
				async prepareEvidence(_input, signal) {
					preparing.resolve(signal);
					await prepared.promise;
					return Result.ok({ tokenId: 'fixture', payload: {} });
				}
			}
		},
		page: {
			async capture() {
				return Result.ok(capturedImage(readTarget().document));
			},
			async retireLease() {
				retire();
				return Result.ok();
			}
		}
	});
	const dispatched = session.dispatch('complete', { status: 'success', summary: 'Done.' });
	const signal = await preparing.promise;
	const closed = vi.fn();
	const closing = session.close().then(closed);
	await vi.advanceTimersByTimeAsync(5_000);
	expect(signal.aborted).toBe(true);
	expect(retire).not.toHaveBeenCalled();
	expect(closed).not.toHaveBeenCalled();
	prepared.resolve();
	expect((await dispatched).isErr()).toBe(true);
	await closing;
	expect(closed).toHaveBeenCalledExactlyOnceWith(Result.ok());
});

test('evidence deadlines count successors serially and independent slots in parallel', async function () {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const privacy = createPrivacyVault();
	const journal = createJournalPublisher({ accountingMode: 'Shared', privacy, onJournal: { _tag: 'None' } });
	const first = Promise.withResolvers<Result<void, RefusedError>>();
	const second = Promise.withResolvers<Result<void, RefusedError>>();
	const successor = Promise.withResolvers<Result<void, RefusedError>>();
	const started: number[] = [];
	const tracker = createEvidenceIoTracker({
		settlement: { operationMs: 100, retirementMs: 20 },
		journal,
		projector: createFixtureProjector(privacy),
		evidenceIo: {
			_tag: 'Tracked',
			saveObservation(slot, bytes) {
				started.push(slot);
				if (slot === 0) {
					return bytes[0] === 1 ? first.promise : successor.promise;
				}
				return slot === 1 ? second.promise : Promise.resolve(Result.ok());
			},
			clearEvidence: unexpected
		}
	});
	tracker.enqueueObservation(new Uint8Array([1]));
	await vi.advanceTimersByTimeAsync(20);
	for (let index = 2; index <= 4; index++) {
		tracker.enqueueObservation(new Uint8Array([index]));
	}
	await vi.advanceTimersByTimeAsync(80);
	expect(started).toEqual([0, 1, 2]);
	expect(tracker.remainingBoundMs()).toBe(140);
	first.resolve(Result.ok());
	await vi.advanceTimersByTimeAsync(0);
	expect(started).toEqual([0, 1, 2, 0]);
	expect(tracker.remainingBoundMs()).toBe(120);
	await vi.advanceTimersByTimeAsync(20);
	expect(tracker.remainingBoundMs()).toBe(100);
	second.resolve(Result.ok());
	successor.resolve(Result.ok());
	(await tracker.settleAll()).unwrap();
	expect(tracker.remainingBoundMs()).toBe(0);
});

test('a release that lands before a prompt is delivered answers with the ended reply', async function () {
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const { session, open, readTarget } = sessionFixture({
		commands: 'Real',
		policy: { allowance: { steps: new Set(['ActClick']), reads: new Set(['ReadObserve']), bridge: new Set() } },
		page: {
			async capture() {
				const { publication } = observed(readTarget());
				return Result.ok(capturedImage(readTarget().document, new Uint8Array([1]), publication));
			},
			async downloads() {
				return Result.ok({ items: [], total: 0 });
			},
			async submitMutation(target, _request, gate, unit) {
				// SAFETY: A click reply carries no value.
				return (await gate.runUnit<void>({
					...NON_INPUT,
					...unit,
					target,
					async submit() {
						entered.resolve();
						await finish.promise;
						return Result.ok();
					}
				})) as Result<never, DriverError>;
			}
		}
	});
	const turn = { session: 'turn', order: 1 };
	(await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
	const clicking = session.dispatch(
		BROWSER_TOOL_IDS.act,
		{ steps: [{ action: 'click', x: 1, y: 1 }], screenshot: 'none' },
		{ sessionId: turn.session }
	);
	await entered.promise;
	const releasing = session.host.drive({ _tag: 'Release', turn });
	open(1, async () => Result.ok({ _tag: 'Consumed' }));
	await new Promise<void>((resolve) => setImmediate(resolve));
	finish.resolve();
	expect((await clicking).unwrap()).toEqual({ _tag: 'Done', output: STALE_MESSAGE });
	expect((await releasing).isOk()).toBe(true);
	expect((await session.close()).isOk()).toBe(true);
});

test('a takeover between a worker exit and its delivery answers that the step already ran', async function () {
	let written = 0;
	let taking: Promise<Result<void, BrowserError>> | undefined;
	const { session, authority, readTarget } = sessionFixture({
		commands: 'Real',
		policy: {
			askUser: 'Enabled',
			allowance: { steps: new Set(['ActFill']), reads: new Set(['ReadObserve']), bridge: new Set() }
		},
		page: {
			async capture() {
				const { publication } = observed(readTarget());
				return Result.ok(capturedImage(readTarget().document, new Uint8Array([1]), publication));
			},
			async downloads() {
				return Result.ok({ items: [], total: 0 });
			},
			async prepareForm(target) {
				return Result.ok({
					_tag: 'Atomic',
					write: () => ({
						...NON_INPUT,
						target,
						async submit() {
							written++;
							return Result.ok();
						}
					}),
					dispose: async () => Result.ok()
				});
			},
			submitForm(write, gate, unit) {
				return gate.runUnit({ ...write, ...unit });
			}
		}
	});
	const turn = { session: 'turn', order: 1 };
	(await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
	// EDGE_CASE: The work goes idle at worker exit; one microtask later the job awaits its delivery.
	const unsubscribe = authority.cell.subscribe(function takeAtExit(state) {
		if (written === 1 && state.work._tag === 'Idle' && taking === undefined) {
			queueMicrotask(() => {
				taking = session.host.take('person wants control', state.owner.claim);
			});
		}
	});
	const reply = await session.dispatch(
		BROWSER_TOOL_IDS.act,
		{ steps: [{ action: 'fill', fields: [{ x: 1, y: 2, text: 'a' }], submit: true }], screenshot: 'none' },
		{ sessionId: turn.session }
	);
	unsubscribe();
	expect((await taking)?.isOk()).toBe(true);
	expect(reply.unwrap()).toEqual({ _tag: 'Done', output: INTERRUPTED_WRITE_OUTPUT });
	expect(written).toBe(1);
	expect((await session.close()).isOk()).toBe(true);
});

test('a cancelled call whose worker still succeeds after a takeover answers with the takeover reply', async function () {
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const { session, readTarget } = sessionFixture({
		commands: {
			async perform({ kind }) {
				if (kind === 'InitialObserve') {
					return Result.ok(observed(readTarget()));
				}
				entered.resolve();
				await finish.promise;
				return Result.ok({ _tag: 'Reply', reply: { output: 'ran', factInserts: [] } });
			}
		},
		policy: { askUser: 'Enabled' }
	});
	const turn = { session: 'turn', order: 1 };
	(await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
	const caller = new AbortController();
	const clicking = session.dispatch(
		BROWSER_TOOL_IDS.act,
		{ steps: [{ action: 'click', x: 1, y: 1 }] },
		{ sessionId: turn.session, signal: caller.signal }
	);
	await entered.promise;
	caller.abort('Caller stopped waiting.');
	await new Promise<void>((resolve) => setImmediate(resolve));
	const taking = session.host.take('person wants control', session.host.current().owner.claim);
	await new Promise<void>((resolve) => setImmediate(resolve));
	finish.resolve();
	expect((await clicking).unwrap()).toEqual({ _tag: 'Done', output: USER_CONTROLLING_OUTPUT });
	expect((await taking).isOk()).toBe(true);
	expect((await session.close()).isOk()).toBe(true);
});

test.each(['Committed', 'Refused'] as const)(
	'a takeover during a committing completion leaves it its own %s outcome',
	async function (publishing) {
		const entered = Promise.withResolvers<void>();
		const host = Promise.withResolvers<Result<PublishedEvidenceReply, RefusedError>>();
		const { session, readTarget } = sessionFixture({
			policy: {
				completion: completionFor({ _tag: 'None' }, function publish() {
					entered.resolve();
					return host.promise;
				})
			},
			commands: {
				async perform({ command, job }) {
					return command._tag !== 'Complete'
						? Result.ok(observed(readTarget()))
						: Result.ok({
								_tag: 'Prepared',
								product: {
									productId: 1,
									document: readTarget().document,
									counters: job.counters().unwrap(),
									identity: job.commitIdentity().unwrap(),
									token: { tokenId: 'fixture', payload: {} }
								}
							});
				}
			}
		});
		const turn = { session: 'turn', order: 1 };
		(await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
		const completing = session.dispatch(
			'complete',
			{ status: 'success', summary: 'Done.' },
			{ sessionId: turn.session }
		);
		await entered.promise;
		const taking = session.host.take('person takes over', session.host.current().owner.claim);
		await new Promise<void>((resolve) => setImmediate(resolve));
		host.resolve(
			publishing === 'Committed'
				? Result.ok({
						output: 'published',
						url: 'https://example.test/',
						screenshotBytes: new Uint8Array([1])
					})
				: Result.err(refusedError('Host refused.'))
		);

		const completed = await completing;
		expect(completed.isOk() ? completed.value : commandCause(completed.error)).toMatchObject(
			publishing === 'Committed' ? { output: 'published' } : { message: 'Host refused.' }
		);
		expect((await taking).isOk()).toBe(true);
		expect((await session.close()).isOk()).toBe(true);
	}
);

test('the return to headless answers with what the relaunched browser shows', async function () {
	const { session, readTarget } = sessionFixture({
		initialDisplay: 'Headed',
		commands: 'Real',
		page: {
			async capture(request) {
				expect.assert(request._tag === 'Observe');
				return Result.ok(
					capturedImage(readTarget().document, new Uint8Array([1]), {
						_tag: 'Outward',
						propose(mode) {
							return mode._tag === request.delivery._tag
								? { _tag: 'Accepted', next: initialObservationHistory(), projection: { _tag: 'None' } }
								: { _tag: 'Superseded' };
						}
					})
				);
			}
		},
		replacement(install, bind) {
			return {
				_tag: 'Available',
				replacer: {
					replaceChild() {
						install(targetAt(2));
						bind(liveBinding(2));
						return { settled: Promise.resolve(Result.ok()), retire: unexpected };
					}
				}
			};
		}
	});
	function select(mode: 'headed' | 'headless') {
		return session.dispatch(BROWSER_TOOL_IDS.act, { steps: [{ action: 'session_mode', mode }] });
	}
	(await select('headed')).unwrap();
	const returned = (await select('headless')).unwrap();
	expect(returned.output).toMatch(/^Browser returned to headless mode\.\nCurrent browser screenshot\./);
	expect(returned).toMatchObject({ screenshot: expect.any(String) });
	(await session.close()).unwrap();
});

test('observe answers a failed page slot with its own reason', async function () {
	const { session, close } = await pageViewSession(
		unexpected,
		{ view: { _tag: 'Standalone' } },
		function subscribeSelection(listener) {
			listener({ _tag: 'Unavailable', error: refusedError('The browser tab was closed.') });
			return function unsubscribe() {};
		}
	);
	const observed = await session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' });
	expect(observed.isErr() ? observed.error.message : observed.value.output).toBe('The browser tab was closed.');
	(await close()).unwrap();
});

test('an activated turn keeps driving across the relaunch back to headless', async function () {
	for (const [accounting, initialDisplay] of MANUAL_MODE_MATRIX) {
		const { session, select } = manualModeFixture(accounting, initialDisplay);
		const turn = { session: 's1', order: 1 };
		(
			await session.host.drive({
				_tag: 'Activate',
				turn,
				attribution: accounting._tag === 'Shared' ? { _tag: 'Shared' } : { _tag: 'Session', id: 's1' }
			})
		).unwrap();
		if (initialDisplay === 'Headless') {
			(await select('headed', 's1')).unwrap();
		}
		(await select('headless', 's1')).unwrap();
		const read = await session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' }, { sessionId: 's1' });
		expect(read.unwrap()).toMatchObject({ screenshot: expect.any(String) });
		expect(session.host.current().owner).toMatchObject({ _tag: 'Driving', turn });
		expect(await session.host.fenceIdle(turn, 0)).toMatchObject({ value: { _tag: 'Released' } });
		(await session.close()).unwrap();
	}
});

test('a turn released during manual sign-in stays released after the return', async function () {
	for (const release of ['fence', 'drive'] as const) {
		const { session, select } = manualModeFixture({ _tag: 'Shared', maxSteps: 320 }, 'Headless');
		const turn = { session: 's1', order: 1 };
		(await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
		(await select('headed', 's1')).unwrap();
		const released =
			release === 'fence'
				? await session.host.fenceIdle(turn, 0)
				: await session.host.drive({ _tag: 'Release', turn });
		expect(released).toMatchObject({ value: { _tag: 'Released' } });
		expect(session.host.current().owner).toEqual({ _tag: 'Manual', claim: expect.any(Number) });
		(await select('headless', 's1')).unwrap();
		expect(session.host.current().owner._tag).toBe('Person');
		const read = await session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' }, { sessionId: 's1' });
		expect(read.unwrap()).toEqual({ _tag: 'Done', output: STALE_MESSAGE });
		(await session.close()).unwrap();
	}
});

test('a disabled ask passes the same admission as every tool without queueing', async function () {
	const reading = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const { session, readTarget } = sessionFixture({
		initialDisplay: 'Headed',
		policy: { askUser: 'Disabled' },
		commands: {
			async perform({ kind }) {
				if (kind === 'Observe') {
					reading.resolve();
					await finish.promise;
				}
				return Result.ok(observed(readTarget()));
			}
		}
	});
	const turn = { session: 's1', order: 1 };
	(await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
	function ask(sessionId: string) {
		return session.dispatch(BROWSER_TOOL_IDS.askUser, { reason: 'Sign in' }, { sessionId });
	}
	const read = session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' }, { sessionId: 's1' });
	await reading.promise;
	expect((await ask('s1')).unwrap()).toEqual({ _tag: 'Done', output: AUTONOMOUS_ASK_OUTPUT });
	expect((await ask('s2')).unwrap()).toEqual({ _tag: 'Done', output: STALE_MESSAGE });
	finish.resolve();
	(await read).unwrap();
	(
		await session.dispatch(
			BROWSER_TOOL_IDS.act,
			{ steps: [{ action: 'session_mode', mode: 'headed' }] },
			{ sessionId: 's1' }
		)
	).unwrap();
	expect(await ask('s1')).toMatchObject({ error: { _tag: 'Refused', message: MANUAL_MODE_MESSAGE } });
	(await session.close()).unwrap();
});

test('an activation that a newer one displaces answers that its turn ended', async function () {
	const entered = Promise.withResolvers<void>();
	let captures = 0;
	const { session, readTarget } = sessionFixture({
		commands: 'Real',
		page: {
			async capture(_request, cancel) {
				if (++captures === 1) {
					entered.resolve();
					const signal = cancel._tag === 'Signal' ? cancel.signal : unexpected();
					await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
					return Result.err(abortedError('Read', String(signal.reason)));
				}
				const { document, publication } = observed(readTarget());
				return Result.ok(capturedImage(document, new Uint8Array([1]), publication));
			},
			async downloads() {
				return Result.ok({ items: [], total: 0 });
			}
		}
	});
	function activate(order: number) {
		return session.host.drive({
			_tag: 'Activate',
			turn: { session: 'turn', order },
			attribution: { _tag: 'Shared' }
		});
	}
	const displaced = activate(1);
	await entered.promise;
	const next = activate(2);

	expect(await displaced).toMatchObject({ value: { _tag: 'TurnEnded', output: STALE_MESSAGE } });
	expect((await next).unwrap()._tag).toBe('Activated');
	(await session.close()).unwrap();
});

test.each(['chooser', 'drop'] as const)(
	'a failed viewer upload through the %s leaves no staged file',
	async function (through) {
		await mkdir(join(process.cwd(), 'tmp'), { recursive: true });
		const working = await mkdtemp(join(process.cwd(), 'tmp', 'viewer-upload-'));
		vi.stubEnv('TMPDIR', working);
		onTestFinished(async function restore() {
			vi.unstubAllEnvs();
			await rm(working, { recursive: true, force: true });
		});
		const source = join(working, 'manifest.csv');
		await writeFile(source, 'field,value\n');
		async function stagedCopies(): Promise<number> {
			const entries = await readdir(working, { recursive: true });
			return entries.reduce((total, entry) => total + (basename(entry) === 'manifest.csv' ? 1 : 0), -1);
		}
		const duringWrite: number[] = [];
		const view = await pageViewSession(
			async function prepare<R extends PhysicalRequest>(
				target: WriteTarget
			): Promise<Result<PreparedWrite<PhysicalReply<R>>, DriverError>> {
				return Result.ok({
					...NON_INPUT,
					target,
					async submit() {
						duringWrite.push(await stagedCopies());
						return Result.err(uncertain(refusedError('The drop failed.')));
					}
				});
			},
			{ uploads: { _tag: 'Roots', roots: [working], staging: { _tag: 'Private' } } }
		);
		const owner = view.session.host.current().owner.claim;
		const generation = documentGeneration(view);
		const uploaded =
			through === 'chooser'
				? await view.session.host.chooseFiles(generation, owner, 999, [source])
				: await view.session.host.applyViewerFiles(generation, owner, { _tag: 'Paste' }, [source]);

		expect(uploaded.isErr()).toBe(true);
		expect(duringWrite).toEqual(through === 'drop' ? [1] : []);
		expect(await stagedCopies()).toBe(0);
		expect((await view.close()).isOk()).toBe(true);
	}
);

test('a write that throws keeps the thrown value as its cause', async function () {
	const { gate, spec } = fixture();
	const thrown = new Error('Fixture write failure.');
	const result = await gate.runUnit({
		...spec,
		async submit(): Promise<never> {
			throw thrown;
		}
	});
	expect.assert(result.isErr() && result.error._tag === 'HostDefect');
	expect(result.error.cause).toBe(thrown);
});

// EDGE_CASE: Microtask offsets sweep the competing movement from ahead of the call's decision to behind its own movement.
const RACE_OFFSETS = Array.from({ length: 24 }, (_, offset) => offset);

async function ticks(count: number) {
	for (let tick = 0; tick < count; tick++) {
		await Promise.resolve();
	}
}

test('a mode switch racing a takeover answers as held or switches, never as an ended turn', async function () {
	const outputs = new Set<string>();
	for (const offset of RACE_OFFSETS) {
		const { session, select } = manualModeFixture({ _tag: 'Shared', maxSteps: 320 }, 'Headless');
		(
			await session.host.drive({
				_tag: 'Activate',
				turn: { session: 's1', order: 1 },
				attribution: { _tag: 'Shared' }
			})
		).unwrap();
		const claim = session.host.current().owner.claim;
		const switching = select('headed', 's1');
		await ticks(offset);
		const taking = session.host.take('person takes over', claim);
		const { output } = (await switching).unwrap();
		expect((await taking).isOk()).toBe(output === USER_CONTROLLING_OUTPUT);
		expect(session.host.current().owner._tag).toBe(output === USER_CONTROLLING_OUTPUT ? 'Held' : 'Manual');
		outputs.add(output);
		(await session.close()).unwrap();
	}
	expect(outputs.size).toBe(2);
});

function watchMovesAfterRelease({ cell }: ReturnType<typeof createSessionAuthorityOwner>) {
	let moved = false;
	cell.subscribe(function watch({ owner, lastTurn }) {
		moved ||= owner._tag === 'Moving' && lastTurn._tag === 'Released';
	});
	return () => moved;
}

test('a mode switch or transfer behind a release never moves for the released turn', async function () {
	const release = { _tag: 'Release', turn: { session: 's1', order: 1 } } as const;
	const switched = new Set<boolean>();
	const transferred = new Set<boolean>();
	for (const offset of RACE_OFFSETS) {
		const mode = manualModeFixture({ _tag: 'Shared', maxSteps: 320 }, 'Headless');
		const switchedAfterRelease = watchMovesAfterRelease(mode.authority);
		const switching = mode.select('headed', 's1');
		await ticks(offset);
		const releasing = mode.session.host.drive(release);
		const { output } = (await switching).unwrap();
		(await releasing).unwrap();
		expect(switchedAfterRelease()).toBe(false);
		switched.add(output !== STALE_MESSAGE);
		(await mode.session.close()).unwrap();

		const scoped = manualModeFixture({ _tag: 'Scoped', maxSteps: 320 }, 'Headless');
		const observe = (sessionId: string) =>
			scoped.session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' }, { sessionId });
		const transferredAfterRelease = watchMovesAfterRelease(scoped.authority);
		(await observe('s1')).unwrap();
		const transferring = observe('s2');
		await ticks(offset);
		const releasingScoped = scoped.session.host.drive(release);
		const moved = (await transferring).unwrap().output !== STALE_MESSAGE;
		(await releasingScoped).unwrap();
		expect(transferredAfterRelease()).toBe(false);
		if (!moved) {
			expect(scoped.authority.cell.get().ledger).toMatchObject({ _tag: 'Selected', key: 's1' });
			(
				await scoped.session.host.drive({
					_tag: 'Activate',
					turn: { session: 's1', order: 2 },
					attribution: { _tag: 'Session', id: 's1' }
				})
			).unwrap();
		}
		transferred.add(moved);
		(await scoped.session.close()).unwrap();
	}
	expect(switched.size).toBe(2);
	expect(transferred.size).toBe(2);
});

test('a mode switch racing a page prompt refuses and leaves the prompt open', async function () {
	for (const driver of ['Person', 'Driving'] as const) {
		const openedFirst = new Set<boolean>();
		for (const offset of RACE_OFFSETS) {
			const { session, authority, open, select } = manualModeFixture(
				{ _tag: 'Shared', maxSteps: 320 },
				'Headless'
			);
			if (driver === 'Driving') {
				(
					await session.host.drive({
						_tag: 'Activate',
						turn: { session: 's1', order: 1 },
						attribution: { _tag: 'Shared' }
					})
				).unwrap();
			}
			const dismissed = vi.fn();
			const switching = select('headed', 's1');
			await ticks(offset);
			const beforeMove = authority.cell.get().owner._tag === driver;
			open(1, async function dismiss() {
				dismissed();
				return Result.ok({ _tag: 'Consumed' });
			});
			const result = await switching;
			if (beforeMove) {
				expect(result).toMatchObject({ error: { message: PENDING_PROMPT_MESSAGE } });
				expect(dismissed).not.toHaveBeenCalled();
			}
			openedFirst.add(beforeMove);
			(await session.close()).unwrap();
		}
		expect(openedFirst.size).toBe(2);
	}
});

test('a worker error with gate and delivery cleanup failures reports each of them once', async function () {
	function failing(step: string) {
		return new CleanupFailedError({
			message: step,
			failures: [{ step, kind: 'Error', error: stoppedError(step) }]
		});
	}
	const { session, readTarget } = sessionFixture({
		commands: {
			async perform({ job }) {
				job.deliveryStack.defer('release delivery', () => Result.err(failing('release delivery')));
				const ran = await job.writeGate.runUnit({
					_tag: 'Input',
					...unit(readTarget(), 'click'),
					cleanup: { _tag: 'Required', release: () => Result.err(failing('release gate')) },
					async submit() {
						return Result.err(uncertain(abortedError('Write', 'Click failed.')));
					}
				});
				return ran.map(() => reply('Applied.'));
			}
		}
	});
	const result = await session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' });
	if (result.isOk()) {
		return unexpected();
	}
	expect(result.error).toMatchObject({
		_tag: 'CommandFailed',
		cause: { _tag: 'Aborted' },
		progress: { currentUnit: { _tag: 'SubmittedUncertain', op: 'click' } }
	});
	const attached = extractCleanupFailure(result.error);
	expect(attached._tag === 'Failed' && attached.error.failures.map((failure) => failure.step).sort()).toEqual([
		'release delivery',
		'release gate'
	]);
	const closed = await session.close();
	expect(closed.isErr() && closed.error.failures.map((failure) => failure.step).sort()).toEqual([
		'release delivery',
		'release gate'
	]);
});
