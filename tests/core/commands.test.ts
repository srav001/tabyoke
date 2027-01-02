import { setImmediate } from 'node:timers/promises';

import { Result } from 'better-result';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import { createCleanupStack } from '../../src/core/cleanup.ts';
import type { PreparedFormField, ScriptCommandRunner } from '../../src/core/commands.ts';
import {
	createCommandExecutor,
	extractSourceConstantLiteral,
	hasNoPhysicalEffects,
	presentAdaptive,
	REF_MESSAGES,
	sliceDiagnostics,
	writeUnitMetadata
} from '../../src/core/commands.ts';
import type { PrepareEvidenceInput, ResolvedSessionPolicy } from '../../src/core/config.ts';
import { BROWSER_TOOL_IDS, WRITE_LONG_DEADLINE_MS } from '../../src/core/constants.ts';
import type { AppTargetState, CommandJobRuntime, JobRuntime, PromptLookup } from '../../src/core/control.ts';
import { createWriteGate } from '../../src/core/control.ts';
import type {
	DispatchPermit,
	DocumentDriver,
	PhysicalReply,
	PhysicalRequest,
	PhysicalSubmission,
	PhysicalWriteFailure,
	PreparedField,
	PreparedForm,
	PreparedWrite,
	WriteTarget,
	WriteGate,
	WriteUnitMetadata,
	EvaluatorArgs,
	EvaluatorOp
} from '../../src/core/driver.ts';
import type { DriverError } from '../../src/core/errors.ts';
import {
	abortedError,
	attachAcquisitionCleanup,
	CleanupFailedError,
	CdpProtocolError,
	InvalidArgumentsError,
	NONE_CLEANUP,
	PageChangedError,
	PAGE_CHANGED_MESSAGE,
	PageCrashedError,
	RefusedError,
	stoppedError,
	pageChangedError,
	refusedError,
	WAIT_TIMEOUT_MESSAGES
} from '../../src/core/errors.ts';
import type { BrowserText } from '../../src/core/format.ts';
import type { PageFunctionResult } from '../../src/core/page-functions.ts';
import type { AdaptiveObservation, FactsSample, PageController } from '../../src/core/page.ts';
import { createPageDiagnostics } from '../../src/core/page.ts';
import { createJournalPublisher, createPrivacyVault } from '../../src/core/privacy.ts';
import { SCRIPT_OPS } from '../../src/core/script-runner.ts';
import type { DocumentIdentity, JobClaim, JobExecution, PromptId } from '../../src/core/session-machine.ts';
import {
	initialSession,
	INTERRUPTED_FORM_OUTPUT,
	INTERRUPTED_WRITE_OUTPUT,
	progressExecution,
	sessionConfigFromPolicy,
	STALE_MESSAGE
} from '../../src/core/session-machine.ts';
import { EMPTY_ACTIVITY, NAVIGATION_SETTLE_POLICY } from '../../src/core/settle.ts';
import type { WaitCancel } from '../../src/core/signal.ts';
import { createStateCell } from '../../src/core/signal.ts';
import type { ActCommand, ActStep, Command, FillField, RawActInput } from '../../src/core/tool-schema.ts';
import {
	admissionOf,
	deriveOperationAllowance,
	NO_MORE_STEPS,
	resolveToolPlan,
	SNAPSHOT_ERROR
} from '../../src/core/tool-schema.ts';
import type { PointerOutcome } from '../../src/shared/browser-semantics.ts';
import { resolveCheckedClickOutcome } from '../../src/shared/browser-semantics.ts';
import {
	NON_INPUT,
	capturedImage,
	createFixtureProjector,
	documentDriver as defaultDriver,
	fixtureDocument,
	fixturePage,
	fixturePolicy,
	fixtureSource,
	observed,
	readySlot,
	sessionFixture,
	targetAt,
	unexpected
} from '../fixtures/core.ts';

const document = fixtureDocument(1, { sourceRevision: 1, viewport: { width: 1440, height: 900 } });

const facts: FactsSample = { fields: { _tag: 'None' }, pending: 0, errors: { _tag: 'None' } };

const sample: AdaptiveObservation = {
	document,
	publication: { _tag: 'Evidence' },
	screenshot: { _tag: 'Omitted', reason: 'Unchanged' },
	state: 'Ready.',
	title: '',
	problem: '',
	scroll: { top: 0, height: 900, view: 900, pct: 0 },
	facts: { _tag: 'Sample', value: facts },
	text: '\nText: Hello.'
};

test('extract-source-constant-decodes-escaped-environment-fallback', () => {
	expect(
		extractSourceConstantLiteral('export const ADMIN_PASS = process.env.PASS ?? "s\\x21ecret";', 'ADMIN_PASS')
	).toEqual({ _tag: 'Found', value: 's!ecret' });
	expect(extractSourceConstantLiteral('let LABEL = "\\u{1f600}\\u0021\\n"', 'LABEL')).toEqual({
		_tag: 'Found',
		value: '😀!\n'
	});
	expect(extractSourceConstantLiteral('const EMPTY = "";', 'EMPTY')).toEqual({ _tag: 'Found', value: '' });
});

test('extract-source-constant-ignores-non-declarations-and-rejects-nonliteral-expressions', () => {
	for (const source of [
		'// const KEY = "comment";',
		'const holder = "const KEY = \'string\';";',
		'const holder = `\n const KEY = "template";\n`;',
		'const holder = /const KEY = "regex";/;',
		'const holder = <div>const KEY = "jsx";</div>;',
		'function f() { const KEY = "local"; }',
		'const KEY = "first" + "second";',
		'const KEY = "first"\n["length"];',
		'const KEY = "\\u{110000}";'
	]) {
		expect(extractSourceConstantLiteral(source, 'KEY')).toEqual({ _tag: 'NotFound' });
	}
	expect(extractSourceConstantLiteral('const FIELD = "value";', 'F.*')).toEqual({ _tag: 'NotFound' });
	expect(extractSourceConstantLiteral('const text = /const KEY = "ignored";/;\nconst KEY = "real";', 'KEY')).toEqual({
		_tag: 'Found',
		value: 'real'
	});
});

test('diagnostic-slice-counts-comma-and-utf8-bytes-with-newest-priority', () => {
	const entries = [{ text: 'old' }, { text: 'é' }, { text: '✓' }];
	const budget = Buffer.byteLength(JSON.stringify(entries.slice(1))) - 2;
	expect(sliceDiagnostics(entries, budget)).toEqual({ entries: entries.slice(1), omittedCount: 1, bytes: budget });
	expect(sliceDiagnostics(entries, budget - 1)).toEqual({
		entries: entries.slice(2),
		omittedCount: 2,
		bytes: 14
	});
	expect(sliceDiagnostics(entries, 0)).toEqual({ entries: [], omittedCount: 3, bytes: 0 });
});

test('adaptive-observation-preserves-incoming-and-captured-fact-offsets', () => {
	const observed = presentAdaptive({ output: 'Action.', factInserts: [{ at: 7, sample: facts }] }, sample);
	expect(observed._tag).toBe('TextObserved');
	expect(observed.document).toBe(document);
	expect(observed.publication).toBe(sample.publication);
	const header = 'Action.\nScreenshot unchanged; prior image is current.\nReady.';
	expect(observed.reply).toEqual({
		output: header + '\nText: Hello.',
		factInserts: [
			{ at: 7, sample: facts },
			{ at: header.length, sample: facts }
		]
	});
});

test('adaptive-clipped-observation-keeps-full-viewport-coordinates-and-bytes', () => {
	const bytes = Uint8Array.of(255, 216, 255, 217);
	const observed = presentAdaptive(
		{ output: 'Current browser screenshot.', factInserts: [] },
		{
			...sample,
			screenshot: {
				_tag: 'Image',
				bytes,
				imageSize: { width: 60, height: 40 },
				clip: { x: 5, y: 9, width: 60, height: 40 }
			}
		}
	);
	expect(observed).toMatchObject({ _tag: 'Observed', bytes, screenshotBase64: '/9j/2Q==' });
	expect(observed.reply.output).toContain(
		'Clipped screenshot: 60 × 40 at (5, 9) of 1440 × 900 viewport. Use full-viewport pixel coordinates from the top-left.'
	);
});

const IMAGE = { _tag: 'Image', bytes: Buffer.from([255, 216, 255, 217]), imageSize: document.viewport } as const;
const NONE = { _tag: 'None' } as const;
const READY = { _tag: 'Ready' } as const;
const APPROVED_APP: AppTargetState = {
	_tag: 'AppTarget',
	sourceRevision: 1,
	refreshFloor: 0,
	target: {
		_tag: 'Stable',
		spec: { epoch: 1, app: 1, address: document.url, upstream: document.url, publicOrigin: 'https://example.test' }
	}
};
const source = fixtureSource(document.viewport);
const uploads = { _tag: 'Roots', roots: ['/fixtures'], staging: { _tag: 'Private' } } as const;
const policy = fixturePolicy({
	source,
	uploads,
	allowance: deriveOperationAllowance(source, 'ChromeDirect', 'Disabled', 'Offered', 'Enabled'),
	defaultScreenshot: 'None',
	scripting: 'Enabled',
	modeSwitch: 'Disabled',
	scriptRuntime: { _tag: 'NodeRestricted', execPath: process.execPath }
});

function ok() {
	return Result.ok();
}

function failure(message: string) {
	return Result.err(new RefusedError({ message }));
}

const documentDriver: DocumentDriver = {
	...defaultDriver,
	sourceRevision: 1,
	capabilities: {
		operations: policy.allowance,
		permissionWrites: 'Owned',
		storageWrites: 'Owned',
		uploadTransport: { _tag: 'DataTransfer' }
	},
	publication() {
		return document;
	},
	activityNow() {
		return EMPTY_ACTIVITY;
	}
};

const target: WriteTarget = {
	activeId: 1,
	document,
	lease: {
		id: 1,
		grant: document.grant,
		driver: documentDriver,
		async dispose() {
			return ok();
		}
	}
};

const gesture = { _tag: 'Activated' } as const;

function preparedFormField({ target: next, value }: PreparedFormField, index: number): PreparedField {
	const identity = { leaseId: target.lease.id, contextId: 'test', elementId: String(index + 1) };
	return {
		element: {
			identity,
			async release() {
				return ok();
			}
		},
		value,
		target: next._tag === 'VerifiedRef' ? { ...next, _tag: 'VerifiedField', field: identity } : next,
		check:
			next._tag === 'VerifiedRef'
				? {
						_tag: 'CredentialField',
						expectedOrigin: next.origin,
						expectedRef: next.ref,
						expectedEpoch: next.epoch,
						field: identity
					}
				: { _tag: 'Standard' }
	};
}

function preparedForm(
	fields: readonly PreparedFormField[],
	dispose: PreparedForm['dispose'] = async () => ok()
): Result<PreparedForm, never> {
	return Result.ok({ _tag: 'Fields', fields: fields.map(preparedFormField), dispose });
}

type WriteHook = (
	request: PhysicalRequest,
	permit: DispatchPermit
) => Result<PhysicalReply<PhysicalRequest>, PhysicalWriteFailure>;

function preparing(
	write: WriteHook,
	release: () => Promise<Result<void, DriverError>> = async function releaseInput() {
		return ok();
	}
): PageController['prepareMutation'] {
	return async function prepare<R extends PhysicalRequest>(
		pinned: WriteTarget,
		request: R
	): Promise<Result<PreparedWrite<PhysicalReply<R>>, DriverError>> {
		const base = {
			target: pinned,
			check: request._tag === 'Field' ? request.field.check : ({ _tag: 'Standard' } as const),
			async submit(permit: DispatchPermit) {
				const result = write(request, permit);
				// SAFETY: Each write hook returns the reply for the request tag it handles.
				return result as Result<PhysicalReply<R>, PhysicalWriteFailure>;
			}
		};
		return Result.ok(
			request._tag === 'Pointer' ||
				request._tag === 'Keyboard' ||
				request._tag === 'Drag' ||
				request._tag === 'Field'
				? { ...base, _tag: 'Input', cleanup: { _tag: 'Required', release } }
				: { ...base, _tag: 'NonInput', cleanup: { _tag: 'NotRequired' } }
		);
	};
}

function waitForAbort(cancel: WaitCancel, fn: () => void): Promise<Result<never, ReturnType<typeof abortedError>>> {
	if (cancel._tag !== 'Signal') {
		return unexpected();
	}
	const signal = cancel.signal;
	return new Promise(function wait(resolve) {
		function onAbort() {
			fn();
			resolve(Result.err(abortedError('Read', 'cancelled')));
		}
		if (signal.aborted) {
			onAbort();
		} else {
			signal.addEventListener('abort', onAbort, { once: true });
		}
	});
}

function fixture(
	config: {
		readonly policy?: Partial<ResolvedSessionPolicy>;
		readonly page?: Partial<PageController>;
		readonly job?: Partial<JobRuntime>;
		readonly script?: ScriptCommandRunner;
	} = {}
) {
	const options = { ...policy, ...config.policy };
	const initial = initialSession(sessionConfigFromPolicy(options));
	const claim: JobClaim = {
		access: 'Write',
		jobId: 1,
		epoch: initial.owner.claim,
		attribution: { _tag: 'Shared' },
		by: 'agent'
	};
	const state = { ...initial, work: { _tag: 'Running', job: claim } as const };
	const privacy = createPrivacyVault();
	const textProjector = createFixtureProjector(privacy);
	const journal = createJournalPublisher({ privacy, accountingMode: 'Shared', onJournal: NONE });
	const diagnostics = createPageDiagnostics(textProjector, journal);
	const abort = new AbortController();
	const displacement = createStateCell<'Present' | 'Displaced'>('Present');
	const captures: Parameters<PageController['capture']>[0][] = [];
	const writes: PhysicalRequest[] = [];
	const waits: number[] = [];
	const settles: number[] = [];
	const counters = { steps: 0, actions: 0, snapshots: 0, observations: 0 };
	let execution: JobExecution = { _tag: 'Undispatched' };
	let unitCount = 0;

	const page = fixturePage({
		witness() {
			return readySlot(document);
		},
		async document() {
			return Result.ok(document);
		},
		currentDriverPublication() {
			return Result.ok(document);
		},
		resolveWriteTarget() {
			return Result.ok(target);
		},
		verifyWriteTarget: ok,
		async retireLease() {
			return ok();
		},
		async settle(limitMs) {
			settles.push(limitMs);
			return ok();
		},
		async waitForChange(limitMs) {
			waits.push(limitMs);
			return ok();
		},
		async actionPolicy() {
			return Result.ok(NAVIGATION_SETTLE_POLICY);
		},
		async capture(request) {
			captures.push(request);
			return Result.ok({ ...sample, screenshot: request._tag === 'Observe' ? sample.screenshot : IMAGE });
		},
		async downloads() {
			return Result.ok({ items: [], total: 0 });
		},
		sampleDiagnostics: diagnostics.sampleDiagnostics,
		stageDiagnostics: diagnostics.stageDiagnostics,
		async readRegion() {
			return Result.ok({ found: 'Yes', truncated: 'No', text: 'hi' });
		},
		async resolveRef() {
			return Result.ok({ _tag: 'Resolved', x: 20, y: 30 });
		},
		publishedRefEpoch() {
			return { _tag: 'Found', epoch: 1 };
		},
		prepareMutation: preparing(function submit(request) {
			writes.push(request);
			return Result.ok(request._tag === 'Pointer' ? gesture : undefined);
		}),
		async prepareForm(_pinned, _mode, fields) {
			return preparedForm(fields);
		},
		submitForm(write, gate, unit) {
			return gate.runUnit({ ...write, ...unit });
		},
		async tabs() {
			return Result.ok([{ index: 0, title: 'Test', url: document.url, selected: true }]);
		},
		async readClipboard() {
			return Result.ok('');
		},
		...config.page
	});
	const gate = createWriteGate({
		job: claim,
		signal: abort.signal,
		getState() {
			return state;
		},
		page,
		onLateCleanup: unexpected
	});
	const job: CommandJobRuntime = {
		prepareEvidence(input, cancel) {
			const { completion } = options;
			if (completion._tag === 'Enabled' && cancel._tag === 'Signal') {
				return completion.prepareEvidence.call(completion.receiver, input, cancel.signal);
			}
			return unexpected();
		},
		job: claim,
		deliveryStack: createCleanupStack({ _tag: 'StderrOnly' }),
		writeGate: {
			...gate,
			withCancel(cancel) {
				const scope = gate.withCancel(cancel);
				return {
					...scope,
					runUnit(spec) {
						unitCount++;
						return scope.runUnit(spec);
					}
				};
			}
		},
		async awaitDisplacement(cancel) {
			return (await displacement.waitUntil((value) => value === 'Displaced', cancel)).map(function done() {});
		},
		commitIdentity() {
			return Result.ok(
				Object.freeze({
					jobId: 1,
					epoch: claim.epoch,
					callId: 'c1',
					turn: 7,
					status: 'pass',
					attribution: Object.freeze(claim.attribution)
				})
			);
		},
		checkCurrent: ok,
		progress() {
			return 'continue';
		},
		counters() {
			return Result.ok({ ...counters });
		},
		prompted() {
			return 'Unprompted';
		},
		openPrompt() {
			return NONE;
		},
		execution() {
			return { _tag: 'Present', value: execution };
		},
		reserve(key) {
			return Result.ok(++counters[key]);
		},
		chargeAction() {
			return Result.ok(++counters.actions);
		},
		dispatch(event) {
			execution = progressExecution(execution, event);
			return ok();
		},
		finishScript: unexpected,
		escalatePrompt() {},
		awaitPrompt: unexpected,
		async answer() {
			return Result.ok({ _tag: 'Idle' });
		},
		answerInline: unexpected,
		async withInlineDialogs(_decisions, work) {
			return { action: await work(), watcher: { _tag: 'Clean', answered: 0, dismissedBeforeUnload: 'No' } };
		},
		redeemDiagnostics: unexpected,
		acceptItemsOnly: unexpected,
		...config.job
	};
	const executor = createCommandExecutor({
		page,
		policy: options,
		privacy,
		journal,
		textProjector,
		appTarget: {
			current() {
				return APPROVED_APP;
			}
		},
		scriptRunner: config.script === undefined ? { _tag: 'Disabled' } : { _tag: 'Enabled', runner: config.script }
	});
	function run(command: Command, cancel: WaitCancel = NONE) {
		return executor.perform({
			command,
			kind: admissionOf(command),
			job,
			call: {
				caller: { _tag: 'Anonymous', callId: 'c1' },
				attribution: claim.attribution,
				cancel,
				turn: { _tag: 'Activated', order: 7 }
			}
		});
	}
	return {
		run,
		page,
		options,
		privacy,
		diagnostics,
		job,
		abort,
		displacement,
		captures,
		journal,
		settles,
		waits,
		writes,
		counters,
		unitCount: () => unitCount
	};
}

function step<T extends ActStep>(command: T, label = 'step') {
	return { command, label, raw: { action: label } };
}

function act(first: ActCommand['steps'][0], ...rest: ActCommand['steps'][number][]): ActCommand {
	return { _tag: 'Act', steps: [first, ...rest], screenshot: 'None' };
}

function fillStep(items: readonly FillField[], submit: 'Fill' | 'Submit' = 'Fill', label = 'step') {
	return step({ _tag: 'ActFill', forms: 'Direct', submit, fields: { end: READY, items } }, label);
}

function click(ref: string) {
	return step({ _tag: 'ActClick', target: { _tag: 'Ref', ref }, button: 'left', count: 1 }, 'click');
}

const acceptedDialog = step({ _tag: 'ActDialog', decision: { _tag: 'Accept', input: { _tag: 'Default' } } }, 'dialog');
const wait = step({ _tag: 'ActWait', until: { _tag: 'Time', milliseconds: 50 } }, 'wait');

test('the real ledger counts semantic actions and caps snapshots at 29', async function () {
	const captures = vi.fn(async function capture(request: Parameters<PageController['capture']>[0]) {
		return Result.ok({
			...sample,
			document: fixtureDocument(),
			screenshot: request._tag === 'IntermediateObserve' ? IMAGE : sample.screenshot
		});
	});
	const waits = vi.fn(async () => Result.ok());
	const completion = {
		_tag: 'Enabled',
		descriptor: {
			toolId: 'complete',
			statuses: ['pass'],
			observationRequiredStatuses: [],
			passingEvidenceStatuses: [],
			recordingSkippedStatuses: [],
			recordingMode: 'TextOnly',
			snapshots: 'Enabled',
			account: 'Disabled',
			unopened: 'Disabled',
			summaryMaxLength: 30
		},
		evidenceIo: NONE,
		settlement: { operationMs: 100, retirementMs: 100 },
		prepareEvidence: unexpected,
		publishEvidence: unexpected
	} as const;
	const { session, authority, open } = sessionFixture({
		commands: 'Real',
		policy: { completion },
		page: { waitForChange: waits, capture: captures }
	});
	function act(steps: readonly RawActInput[]) {
		return session.dispatch(BROWSER_TOOL_IDS.act, { steps, screenshot: 'none' });
	}
	function counters() {
		const ledger = authority.cell.get().ledger;
		return ledger._tag === 'Unselected' ? unexpected() : ledger.entry.counters;
	}
	const wait = { action: 'wait', milliseconds: 50 } as const;
	(await act([wait])).unwrap();
	expect(waits).toHaveBeenCalledExactlyOnceWith(50, expect.anything(), { _tag: 'Shared' });
	expect(counters()).toMatchObject({ steps: 1, actions: 1 });
	open(1, async () => Result.ok({ _tag: 'Consumed' }));
	expect((await act([{ action: 'dialog', decision: 'accept' }])).isOk()).toBe(true);
	expect(counters()).toMatchObject({ steps: 1, actions: 2 });
	for (let index = 0; index < 29; index++) {
		(await session.dispatch(BROWSER_TOOL_IDS.snapshot, { summary: 'evidence' })).unwrap();
	}
	expect(counters().snapshots).toBe(29);
	expect(captures.mock.calls.filter(([request]) => request._tag === 'IntermediateObserve')).toHaveLength(29);
	for (const summary of ['too many', '']) {
		expect(await session.dispatch(BROWSER_TOOL_IDS.snapshot, { summary })).toMatchObject({
			error: { message: SNAPSHOT_ERROR }
		});
	}
	expect((await session.close()).isOk()).toBe(true);

	const scopedWait = vi.fn(async () => Result.ok());
	const scoped = sessionFixture({
		commands: 'Real',
		policy: { accounting: { _tag: 'Scoped', maxSteps: 2 } },
		page: { waitForChange: scopedWait, capture: captures }
	});
	const result = await scoped.session.dispatch(
		BROWSER_TOOL_IDS.act,
		{
			steps: [wait, wait, wait, wait],
			screenshot: 'none'
		},
		{ sessionId: 'scoped' }
	);
	expect(result.unwrap().output).toContain('Not executed at index 2:');
	expect(result.unwrap().output).toContain(NO_MORE_STEPS);
	expect(scopedWait).toHaveBeenCalledTimes(2);
	expect(scoped.authority.cell.get().ledger).toMatchObject({ entry: { counters: { steps: 2, actions: 2 } } });
	expect((await scoped.session.close()).isOk()).toBe(true);
});

test('completion-thresholds-redaction-and-final-jpeg', async () => {
	const observed: PrepareEvidenceInput[] = [];
	const token = { tokenId: 't1', payload: { id: 'evidence' } };
	const f = fixture({
		policy: {
			completion: {
				_tag: 'Enabled',
				descriptor: {
					toolId: 'complete',
					statuses: ['pass', 'other'],
					observationRequiredStatuses: ['pass'],
					passingEvidenceStatuses: ['pass'],
					recordingSkippedStatuses: [],
					recordingMode: 'TextOnly',
					snapshots: 'Enabled',
					account: 'Enabled',
					unopened: 'Enabled',
					summaryMaxLength: 30
				},
				evidenceIo: NONE,
				settlement: { operationMs: 100, retirementMs: 100 },
				async prepareEvidence(input) {
					observed.push({
						...input,
						counters: { ...input.counters },
						screenshotBytes: input.screenshotBytes.slice()
					});
					input.screenshotBytes[0] = 0;
					Object.assign(input.counters, { observations: 999 });
					return Result.ok(token);
				},
				publishEvidence: unexpected
			}
		}
	});
	f.privacy.registerPrivate('private-rm-777');
	const command = {
		_tag: 'Complete',
		status: 'pass',
		summary: '  Passed private-rm-777 ',
		unopened: { _tag: 'Supplied', entries: [' private-rm-777 '] },
		account: { username: 'tester' }
	} as const;
	expect(await f.run(command)).toMatchObject({ error: { message: 'Observe the application before submitting.' } });
	f.counters.observations++;
	f.counters.actions++;
	expect(await f.run(command)).toMatchObject({
		error: { message: 'This result requires at least two observations and one browser action.' }
	});
	f.counters.observations++;
	expect(await f.run({ ...command, summary: ' '.repeat(80) })).toMatchObject({
		error: { message: 'summary must contain 1 to 30 characters.' }
	});
	expect(await f.run({ ...command, unopened: { _tag: 'Supplied', entries: [' '] } })).toMatchObject({
		error: { message: expect.stringContaining('unopened must list') }
	});
	expect(f.captures).toHaveLength(0);

	const reply = (await f.run(command)).unwrap();
	if (reply._tag !== 'Prepared') {
		return unexpected();
	}
	expect(f.captures).toEqual([{ _tag: 'Final' }]);
	expect(observed).toEqual([
		{
			callId: 'c1',
			turn: 7,
			status: 'pass',
			summary: 'Passed [private]',
			unopened: ['[private]'],
			account: { username: 'tester' },
			screenshotBytes: new Uint8Array(IMAGE.bytes),
			imageSize: document.viewport,
			url: document.url,
			counters: { steps: 0, observations: 2, actions: 1, snapshots: 0 }
		}
	]);
	expect(IMAGE.bytes[0]).toBe(255);
	expect(reply.product).toMatchObject({
		document,
		identity: { callId: 'c1', turn: 7, status: 'pass' },
		token,
		counters: f.counters
	});
	for (const part of [
		reply.product,
		reply.product.document,
		reply.product.document.viewport,
		reply.product.document.grant,
		reply.product.identity,
		reply.product.identity.attribution,
		reply.product.counters,
		reply.product.token
	]) {
		expect(Object.isFrozen(part)).toBe(true);
	}
});

const credentialRef = { _tag: 'Ref', ref: 'r1e2' } as const;
const credentials: ResolvedSessionPolicy['credentials'] = {
	_tag: 'Host',
	async resolveSecret() {
		return Result.ok('credential-value');
	}
};
const fillProtected = fillStep(
	[
		{ target: { _tag: 'Ref', ref: 'r1e1' }, value: { _tag: 'Plain', text: 'ordinary' } },
		{ target: credentialRef, value: { _tag: 'SignIn', secret: 'password' } }
	],
	'Fill',
	'fill'
);

test('fill-credential-fence-rechecked-per-field-at-submit', async () => {
	for (const change of ['Origin', 'Epoch', 'Identity', 'Uncertain'] as const) {
		let origin = new URL(document.url).origin;
		let epoch = 1;
		let elementId = '2';
		let plain = 0;
		let password = 0;
		let disposed = 0;
		let retired = 0;
		const f = fixture({
			policy: { credentials },
			page: {
				async prepareForm(_target, mode, fields) {
					expect(mode).toBe('Fallback');
					expect(fields[1]).toEqual({
						target: { _tag: 'VerifiedRef', origin, ref: 'r1e2', epoch: 1, document },
						value: 'credential-value'
					});
					return preparedForm(fields, async function dispose() {
						disposed++;
						return ok();
					});
				},
				verifyWriteTarget(_target, check) {
					if (check._tag === 'CredentialField') {
						expect(check).toMatchObject({
							expectedOrigin: 'https://example.test',
							expectedRef: 'r1e2',
							expectedEpoch: 1,
							field: { elementId: '2', contextId: 'test', leaseId: 1 }
						});
						if (
							origin !== check.expectedOrigin ||
							epoch !== check.expectedEpoch ||
							elementId !== check.field.elementId
						) {
							return Result.err(new PageChangedError({ message: 'credential fence rejected' }));
						}
					}
					return ok();
				},
				prepareMutation: preparing(function submit(request) {
					if (request._tag !== 'Field') {
						return unexpected();
					}
					if (request.field.check._tag === 'CredentialField') {
						expect(change).toBe('Uncertain');
						password++;
						return Result.err({
							cause: abortedError('Write', 'field was interrupted'),
							disposition: { _tag: 'Uncertain', units: { _tag: 'Multi', applied: 1, total: 2 } },
							cleanup: NONE_CLEANUP
						});
					}
					plain++;
					if (change === 'Origin') {
						origin = 'https://evil.example';
					}
					if (change === 'Epoch') {
						epoch++;
					}
					if (change === 'Identity') {
						elementId = 'replacement';
					}
					return ok();
				}),
				async retireLease() {
					retired++;
					return ok();
				}
			}
		});
		const reply = await f.run(act(fillProtected));
		expect(reply).toMatchObject(
			change === 'Uncertain'
				? { error: { _tag: 'Aborted' } }
				: { value: { _tag: 'Reply', reply: { output: 'credential fence rejected' } } }
		);
		expect(f.job.writeGate.progress()).toMatchObject({
			completedSteps: 0,
			currentUnit: {
				_tag: change === 'Uncertain' ? 'SubmittedUncertain' : 'Prepared',
				units: { _tag: 'Multi', applied: 1, total: 2 }
			}
		});
		expect([plain, password, disposed, retired]).toEqual([1, change === 'Uncertain' ? 1 : 0, 1, 0]);
		expect(f.captures).toHaveLength(0);
	}

	const f = fixture({
		policy: {
			sourceConstants: {
				_tag: 'Host',
				async resolveSourceConstant() {
					return Result.ok('ab12');
				}
			}
		}
	});
	expect(
		(
			await f.run(
				act(
					fillStep([
						{
							target: { _tag: 'Point', x: 1, y: 2 },
							value: { _tag: 'SourceConstant', sourcePath: 'fixture.ts', name: 'PIN' }
						}
					])
				)
			)
		).isOk()
	).toBe(true);
	expect(f.privacy.redact('ab12')).toBe('[private]');
});

test('real inline beforeunload dismissal cannot conceal an uncertain write', async function () {
	for (const disposition of ['Applied', 'Uncertain'] as const) {
		for (const tail of ['WithoutNextAction', 'WithNextAction'] as const) {
			const selected: string[] = [];
			let captures = 0;
			const dismissed = Promise.withResolvers<void>();
			const { session, open, authority } = sessionFixture({
				commands: 'Real',
				page: {
					...checkedClickPage(
						() => document,
						(run, request) =>
							run(async function submit() {
								selected.push(request.ref);
								if (request.ref === 'r1e2') {
									return Result.ok(gesture);
								}
								open(
									1,
									async function dismiss(decision) {
										if (decision._tag !== 'Dismiss') {
											return Result.err(new RefusedError({ message: 'Expected dismissal.' }));
										}
										dismissed.resolve();
										return Result.ok({ _tag: 'Consumed' });
									},
									'beforeunload'
								);
								await dismissed.promise;
								return Result.err({
									cause: new RefusedError({ message: 'ERR_ABORTED' }),
									disposition: { _tag: disposition, units: { _tag: 'Single' } },
									cleanup: NONE_CLEANUP
								});
							})
					),
					async capture() {
						captures++;
						return Result.err(new PageChangedError({ message: 'The final observation changed.' }));
					}
				}
			});
			const result = await session.dispatch(BROWSER_TOOL_IDS.act, {
				steps: [
					{ action: 'click', ref: 'r1e1' },
					{ action: 'dialog', decision: 'dismiss' },
					...(tail === 'WithNextAction' ? [{ action: 'click', ref: 'r1e2' }] : [])
				]
			});
			if (disposition === 'Applied') {
				const { output } = result.unwrap();
				expect(output).toContain('[0] click: Browser-use action completed.');
				expect(output).toContain('[1] dialog: Browser-use action completed.');
				expect(selected).toEqual(tail === 'WithNextAction' ? ['r1e1', 'r1e2'] : ['r1e1']);
			} else {
				expect(result).toMatchObject({
					error: {
						_tag: 'CommandFailed',
						cause: { _tag: 'Refused', message: 'ERR_ABORTED' },
						progress: {
							completedSteps: 1,
							partialOutput: '[1] dialog: Browser-use action completed.',
							currentUnit: { _tag: 'SubmittedUncertain', stepIndex: 0 }
						}
					}
				});
				expect(selected).toEqual(['r1e1']);
			}
			expect(captures).toBe(disposition === 'Applied' ? 1 : 0);
			expect((await session.close()).isOk()).toBe(true);
			expect(authority.cell.listenerCount()).toBe(0);
		}
	}
});

test('external prompt resolution forwards the completed wait and uncertain checked click', async function () {
	const dismissed = Promise.withResolvers<void>();
	const { session, open } = sessionFixture({
		commands: 'Real',
		page: {
			async waitForChange() {
				return Result.ok();
			},
			...checkedClickPage(
				() => document,
				(run) =>
					run(async function submit() {
						open(
							1,
							async function dismiss() {
								dismissed.resolve();
								return Result.ok({ _tag: 'Consumed' });
							},
							'beforeunload'
						);
						await dismissed.promise;
						return Result.err({
							cause: new RefusedError({ message: 'ERR_ABORTED' }),
							disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
							cleanup: NONE_CLEANUP
						});
					})
			)
		}
	});
	const started = await session.dispatch(BROWSER_TOOL_IDS.act, {
		steps: [
			{ action: 'wait', milliseconds: 50 },
			{ action: 'click', ref: 'r1e1' }
		]
	});
	expect(started.unwrap()._tag).toBe('Prompt');
	const resolved = await session.dispatch(BROWSER_TOOL_IDS.act, {
		steps: [{ action: 'dialog', decision: 'dismiss' }]
	});
	expect(resolved).toMatchObject({
		error: {
			_tag: 'CommandFailed',
			cause: { message: 'ERR_ABORTED' },
			progress: {
				completedSteps: 1,
				partialOutput: expect.stringContaining('[0] wait:'),
				currentUnit: { _tag: 'SubmittedUncertain', stepIndex: 1 }
			}
		}
	});
	expect((await session.close()).isOk()).toBe(true);
});

test('a navigation that meets the final capture after a successful click is the plain page-changed reply', async () => {
	const f = fixture({
		page: {
			async checkedClickRef() {
				return Result.ok(gesture);
			},
			async capture() {
				return Result.err(new PageChangedError({ message: PAGE_CHANGED_MESSAGE }));
			}
		}
	});
	const reply = (await f.run(act(click('r1e1')))).unwrap();
	expect(reply).toEqual({ _tag: 'Reply', reply: { output: PAGE_CHANGED_MESSAGE, factInserts: [] } });
	expect(f.job.writeGate.progress().completedSteps).toBe(1);
	expect(f.counters.actions).toBe(1);
});

test('a session delivers a page change after an applied click as a successful page-changed reply', async () => {
	const capture = vi.fn(async () => Result.err(new PageChangedError({ message: PAGE_CHANGED_MESSAGE })));
	const { session } = sessionFixture({
		commands: 'Real',
		page: {
			capture,
			...checkedClickPage(
				() => document,
				async function click(run) {
					return (await run(async () => Result.ok(gesture))).map(() => gesture);
				}
			)
		}
	});
	const result = await session.dispatch(BROWSER_TOOL_IDS.act, { steps: [{ action: 'click', ref: 'r1e1' }] });
	expect(result.unwrap()).toEqual({ _tag: 'Done', output: PAGE_CHANGED_MESSAGE });
	expect(capture).toHaveBeenCalledOnce();
	expect((await session.close()).isOk()).toBe(true);
});

test('a page change inside a batch step is a FAILED line that keeps the confirmed steps', async () => {
	const f = fixture({
		page: {
			async checkedClickRef(_target, request) {
				return request.ref === 'r1e1'
					? Result.ok(gesture)
					: Result.err(new PageChangedError({ message: PAGE_CHANGED_MESSAGE }));
			}
		}
	});
	const reply = await f.run(act(click('r1e1'), click('r1e2'), click('r1e3')));
	expect(resultText(reply).output).toContain(
		'[0] click: Browser-use action completed.\n[1] click: FAILED ' +
			PAGE_CHANGED_MESSAGE +
			'\nStopped at index 1; the later actions did not run.'
	);
	expect(f.captures).toHaveLength(1);
});

test('an unknown click outcome is a report with a final observation', async () => {
	const f = fixture({
		page: {
			async checkedClickRef() {
				return Result.ok({ _tag: 'OutcomeUnknown' });
			}
		}
	});
	const reply = (await f.run(act(click('r1e1')))).unwrap();
	expect(reply).toMatchObject({
		_tag: 'Report',
		reply: { output: REF_MESSAGES.OutcomeUnknown },
		observation: { _tag: 'Observed' }
	});
	expect(f.captures).toHaveLength(1);
	expect(f.counters.actions).toBe(0);

	const batch = await f.run(act(click('r1e1'), wait));
	expect(resultText(batch).output).toContain(
		'[0] click: FAILED ' + REF_MESSAGES.OutcomeUnknown + '\nStopped at index 0; the later actions did not run.'
	);
	expect(f.captures).toHaveLength(2);
	expect(f.waits).toHaveLength(0);
});

test('an invalid batch step at the step limit says to stop calling the tools', async () => {
	const waits = vi.fn(async () => Result.ok());
	const f = fixture({
		policy: { accounting: { _tag: 'Scoped', maxSteps: 1 } },
		page: { waitForChange: waits }
	});
	const invalid = {
		command: new InvalidArgumentsError({ of: 'Act', message: 'Unknown action.' }),
		label: 'invalid',
		raw: { action: 'invalid' }
	};
	const reply = await f.run(act(wait, invalid));
	expect(resultText(reply).output).toContain(
		'Not executed at index 1: ' + JSON.stringify(invalid.raw) + '. ' + NO_MORE_STEPS
	);
	expect(resultText(reply).output).not.toContain('Unknown action.');
	expect(waits).toHaveBeenCalledOnce();
	expect(f.counters.steps).toBe(1);
});

test('batch-report-fallback-keeps-confirmed-actions-and-skips-later-steps', async function () {
	const stale = fixture({
		page: {
			async checkedClickRef(_target, request) {
				expect(request.ref).not.toBe('r1e3');
				return Result.ok(
					request.ref === 'r1e2' ? { _tag: 'BlockedBeforeInput', reason: 'StaleOrChanged' } : gesture
				);
			},
			async capture() {
				return Result.err(new PageChangedError({ message: 'capture changed' }));
			}
		}
	});
	const report = (await stale.run(act(click('r1e1'), click('r1e2'), click('r1e3')))).unwrap();
	expect(report).toMatchObject({ _tag: 'Report', observation: NONE });
	expect(resultText(Result.ok(report)).output).toBe(
		'[0] click: Browser-use action completed.\n[1] click: FAILED ' +
			REF_MESSAGES.StaleOrChanged +
			'\nStopped at index 1; the later actions did not run.'
	);
	expect(stale.job.writeGate.progress().completedSteps).toBe(1);

	const crash = fixture({
		page: {
			async checkedClickRef(_target, request) {
				if (request.ref !== 'r1e1') {
					return Result.err(new PageCrashedError({ message: 'tab crashed' }));
				}
				return Result.ok(gesture);
			}
		}
	});
	expect(await crash.run(act(click('r1e1'), click('r1e2')))).toMatchObject({ error: { _tag: 'PageCrashed' } });
	expect(crash.job.writeGate.progress()).toMatchObject({
		completedSteps: 1,
		partialOutput: '[0] click: Browser-use action completed.'
	});
	expect(crash.captures).toHaveLength(0);
});

function timedReply(elapsed: number): string {
	return `Waited ${elapsed} ms. Actions auto-settle; timed waits only pace polling. If still loading, use "gone" or "text".`;
}

function freezeClock(): void {
	const now = vi.spyOn(performance, 'now').mockReturnValue(0);
	onTestFinished(() => now.mockRestore());
}

function resultText(value: Awaited<ReturnType<ReturnType<typeof fixture>['run']>>): BrowserText {
	const reply = value.unwrap();
	switch (reply._tag) {
		case 'Prepared':
		case 'Ask':
		case 'Downloads':
			return unexpected();
		default:
			return reply.reply;
	}
}

test('wait steps reply with what they waited for, and settle only after a condition that had to be waited for', async () => {
	let clock = 0;
	const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
	onTestFinished(() => now.mockRestore());
	// EDGE_CASE: A timed wait returns on the first page change, before the requested time.
	const waitForChange = vi.fn(async () => {
		clock += 37;
		return Result.ok();
	});
	const results = {
		met: { _tag: 'Met', waitedMs: 1_240 },
		already: { _tag: 'Already', waitedMs: 0 },
		dialog: { _tag: 'Dialog' }
	} as const;
	const cases = [
		{
			until: { _tag: 'Time', milliseconds: 50 },
			output: timedReply(37),
			settles: [],
			details: { until: 'Time', milliseconds: 50 }
		},
		{
			until: { _tag: 'Shown', text: 'Hidden needle' },
			result: results.met,
			output: 'Text showed after 1.2 s.',
			settles: [3000],
			details: { until: 'Shown', waitedMs: 1_240 }
		},
		{
			until: { _tag: 'Gone', text: 'Hidden needle' },
			result: results.already,
			output: 'Text was gone after 0.0 s.',
			settles: [],
			details: { until: 'Gone', waitedMs: 0 }
		},
		{
			until: { _tag: 'Shown', text: 'Hidden needle' },
			result: results.dialog,
			output: 'A dialog opened; stopped waiting.',
			settles: [],
			details: { until: 'Shown' }
		}
	] as const;
	for (const row of cases) {
		const actionPolicy = vi.fn(async () => Result.ok(NAVIGATION_SETTLE_POLICY));
		const waitForText = vi.fn(async () => Result.ok('result' in row ? row.result : results.already));
		const f = fixture({ page: { waitForChange, waitForText, actionPolicy } });
		const reply = await f.run(act(step({ _tag: 'ActWait', until: row.until }, 'wait')));
		expect(resultText(reply).output.split('\n')[0]).toBe(row.output);
		expect(f.settles).toEqual(row.settles);
		const recorded = f.journal.recent().flatMap((event) => (event.type === 'wait' ? [event.details] : []));
		expect(recorded).toEqual([{ actionCount: 1, ...row.details }]);
		expect(JSON.stringify(f.journal.recent())).not.toContain('needle');
		expect(actionPolicy).toHaveBeenCalledTimes(row.until._tag === 'Time' ? 0 : 1);
		expect(waitForText).toHaveBeenCalledTimes(row.until._tag === 'Time' ? 0 : 1);
	}
	expect(waitForChange).toHaveBeenCalledOnce();
});

test.each(['inline, answered during the wait', 'inline, answered after the wait', 'by a later call'] as const)(
	'a wait that a dialog ended settles once, after the answer: %s',
	async (answer) => {
		const settle = vi.fn(async () => Result.ok());
		const answered = vi.fn();
		const { session, open, authority } = sessionFixture({
			commands: 'Real',
			page: {
				settle,
				async capture() {
					return Result.ok({ ...sample, document: fixtureDocument() });
				},
				async waitForText() {
					open(1, async () => {
						answered();
						return Result.ok({ _tag: 'Consumed' });
					});
					if (answer === 'inline, answered during the wait') {
						await authority.cell.waitUntil(
							(s) => s.pendingDispatches.size === 0 && s.work._tag !== 'Prompted'
						);
					}
					return Result.ok({ _tag: 'Dialog' });
				}
			}
		});
		const waiting = { action: 'wait', text: 'Saved' } as const;
		const accept = { action: 'dialog', decision: 'accept' } as const;
		const act = (steps: readonly RawActInput[]) =>
			session.dispatch(BROWSER_TOOL_IDS.act, { steps, screenshot: 'none' });
		if (answer === 'by a later call') {
			expect((await act([waiting])).unwrap()).toMatchObject({ _tag: 'Prompt' });
			expect(settle).not.toHaveBeenCalled();
			expect((await act([accept])).isOk()).toBe(true);
		} else {
			const reply = (await act([waiting, accept])).unwrap();
			expect(JSON.stringify(reply)).toContain('[0] wait: A dialog opened; stopped waiting.');
		}
		expect(answered).toHaveBeenCalledOnce();
		expect(settle).toHaveBeenCalledOnce();
		await session.close();
	}
);

test('a condition wait that times out halts the batch, and alone is a refusal', async () => {
	const clicked = vi.fn();
	const page = {
		async waitForText() {
			return Result.err(refusedError(WAIT_TIMEOUT_MESSAGES.Shown));
		},
		async checkedClickRef() {
			clicked();
			return Result.ok(gesture);
		}
	};
	const shown = step({ _tag: 'ActWait', until: { _tag: 'Shown', text: 'never' } }, 'wait');
	const batch = await fixture({ page }).run(act(shown, click('r1e1')));
	expect(resultText(batch).output).toBe(
		'[0] wait: FAILED Waited 10 s: the text did not show.\nStopped at index 0; the later actions did not run.'
	);
	expect(clicked).not.toHaveBeenCalled();
	const solo = await fixture({ page }).run(act(shown));
	expect(solo).toMatchObject({ error: { _tag: 'Refused', message: 'Waited 10 s: the text did not show.' } });
});

test('an act reply says once that a load with no response was stopped', async () => {
	const notice = 'A page load got no response in 30 s and was stopped.';
	let loads = 0;
	let stops = 1;
	const page = {
		stoppedLoads: () => loads,
		async waitForChange() {
			loads += stops;
			return ok();
		}
	};
	const f = fixture({ page });
	const solo = resultText(await f.run(act(wait))).output;
	const batch = resultText(await f.run(act(wait, wait))).output;
	for (const output of [solo, batch]) {
		expect(output.split(notice)).toHaveLength(2);
	}
	expect(batch).toContain('[1] wait: ');
	expect(batch.indexOf(notice)).toBeGreaterThan(batch.indexOf('[1] wait: '));
	stops = 0;
	expect(resultText(await f.run(act(wait))).output).not.toContain(notice);
});

test('a dialog answer that opens another prompt replies without a capture, with the notice of a stopped load', async () => {
	let loads = 0;
	let open: PromptLookup = { _tag: 'None' };
	const f = fixture({
		page: { stoppedLoads: () => loads },
		job: {
			openPrompt: () => open,
			async answer() {
				loads += 1;
				const prompt = {
					// SAFETY: Synthetic prompt identity.
					id: 1 as PromptId,
					generation: document.generation,
					kind: 'alert' as const,
					message: 'Again',
					defaultValue: '',
					address: document.url
				};
				open = { _tag: 'Open', openingId: 2, prompt };
				return Result.ok({ _tag: 'Opened', prompt });
			}
		}
	});
	expect(resultText(await f.run(act(acceptedDialog))).output).toBe(
		'Another user prompt opened.\nA page load got no response in 30 s and was stopped.'
	);
	expect(f.captures).toEqual([]);
});

type EvalResult = PageFunctionResult<'findInPage' | 'pageDigest' | 'scrollTarget'>;

function evaluator(
	work: (
		op: EvaluatorOp,
		args: EvaluatorArgs<EvaluatorOp>,
		context: 'Read' | 'Write'
	) => Result<EvalResult, DriverError>
): PageController['evaluate'] {
	return async function evaluate<K extends EvaluatorOp>(
		pinned: DocumentIdentity,
		op: K,
		args: EvaluatorArgs<K>,
		ctx: Parameters<PageController['evaluate']>[3]
	): Promise<Result<PageFunctionResult<K>, DriverError>> {
		expect(pinned).toBe(document);
		const reply = work(op, args, ctx._tag);
		if (reply.isErr() || ctx._tag === 'Read') {
			// SAFETY: The fixture maps each op to its renderer reply.
			return reply as Result<PageFunctionResult<K>, DriverError>;
		}
		return ctx.gate.runUnit({
			...ctx.unit,
			...NON_INPUT,
			target,
			async submit() {
				// SAFETY: The fixture maps each op to its renderer reply.
				return Result.ok(reply.value as PageFunctionResult<K>);
			}
		});
	};
}

function digest(height: number): PageFunctionResult<'pageDigest'> {
	return {
		height,
		title: '',
		axFallback: { _tag: 'Skip' },
		top: 0,
		left: 0,
		view: 900,
		domRevision: 1,
		headings: []
	};
}

test('drag-interpolation-scroll-edge-find-and-diagnostics-budget', async () => {
	const moves = Array.from({ length: 10 }, (_, i) => ({ x: 20 + i * 10, y: 40 + i * 20 }));
	const drag = step(
		{ _tag: 'ActDrag', from: { _tag: 'Point', x: 10, y: 20 }, to: { _tag: 'Point', x: 110, y: 220 } },
		'drag'
	);
	const normal = fixture();
	expect((await normal.run(act(drag))).isOk()).toBe(true);
	expect(normal.writes).toEqual([{ _tag: 'Drag', start: { x: 10, y: 20 }, moves }]);
	let released = 0;
	const aborted = fixture({
		page: {
			prepareMutation: preparing(
				function submit(request, permit) {
					if (request._tag !== 'Drag') {
						return unexpected();
					}
					expect(request.moves).toEqual(moves);
					for (let i = 1; i <= 4; i++) {
						permit.confirmProgress(i);
					}
					return Result.err({
						cause: abortedError('Write', 'drag move #4'),
						disposition: { _tag: 'Uncertain', units: { _tag: 'Multi', applied: 0, total: 10 } },
						cleanup: NONE_CLEANUP
					});
				},
				async function release() {
					released++;
					return ok();
				}
			)
		}
	});
	expect(await aborted.run(act(drag))).toMatchObject({ error: { _tag: 'Aborted' } });
	expect(released).toBe(1);
	expect(aborted.job.writeGate.progress().currentUnit).toMatchObject({
		_tag: 'SubmittedUncertain',
		units: { _tag: 'Multi', applied: 4, total: 10 }
	});

	const scroll = step({ _tag: 'ActScrollEdge', edge: 'bottom' }, 'scroll');
	for (const cap of [2, 10]) {
		let rounds = 0;
		const f = fixture({
			page: {
				evaluate: evaluator(function scrollEdge(op, args, context) {
					expect([op, args, context]).toEqual(['pageDigest', ['bottom'], 'Write']);
					rounds++;
					return Result.ok(digest(cap === 2 ? 1200 : rounds * 1200));
				})
			}
		});
		expect((await f.run(act(scroll))).isOk()).toBe(true);
		expect(rounds).toBe(cap);
		expect(f.unitCount()).toBe(cap);
		expect(f.settles).toHaveLength(cap - 1);
		expect(f.settles.every((ms) => ms <= 3000)).toBe(true);
	}

	vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
	try {
		const f = fixture({
			page: {
				document(cancel) {
					return waitForAbort(cancel, function cancelled() {});
				}
			}
		});
		const pending = f.run(act(scroll));
		await vi.advanceTimersByTimeAsync(5000);
		expect(await pending).toMatchObject({ error: { message: 'The scroll time limit elapsed.' } });
		expect(f.unitCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}

	const findCalls: EvaluatorArgs<'findInPage'>[] = [];
	const find = fixture({
		page: {
			evaluate: evaluator(function findInPage(op, args, context) {
				expect(op).toBe('findInPage');
				// SAFETY: The op assertion above fixes the argument tuple.
				findCalls.push(args as EvaluatorArgs<'findInPage'>);
				return context === 'Write'
					? Result.ok({ count: 0, matches: [], scrolled: true })
					: Result.ok({
							count: 1,
							matches: [{ text: 'needle', at: 0, pct: 5, visible: true, x: 10, y: 12 }],
							scrolled: false
						});
			})
		}
	});
	const found = await find.run({ _tag: 'ReadFind', query: 'needle', scroll: 'Scroll' });
	expect(resultText(found).output).toContain(
		'Found 1 match for "needle" (scrolled to match):\n- @5% visible (10,12): "needle"'
	);
	expect(findCalls).toEqual([
		[{ query: 'needle', scroll: true, measure: false }],
		[{ query: 'needle', scroll: false }]
	]);
	expect(find.settles).toEqual([3000]);
	expect(find.unitCount()).toBe(1);

	const f = fixture();
	const diagnostics = f.diagnostics;
	for (let seq = 1; seq <= 14; seq++) {
		diagnostics.append({ source: 'browser', entry: { seq, message: 'b'.repeat(1000) } });
	}
	diagnostics.append({ source: 'network', entry: { seq: 1, message: 'n'.repeat(1000) } });
	const browser = diagnostics.sampleDiagnostics('browser').entries;
	const network = diagnostics.sampleDiagnostics('network').entries;
	const watermark = { browser: 0, network: 0 };
	const before = diagnostics.snapshot(watermark);
	const diagInputs = { _tag: 'ReadDiagnostics', source: 'all' } as const;
	const reply = (await f.run(diagInputs)).unwrap();
	if (reply._tag !== 'Diagnostics') {
		return unexpected();
	}
	expect(reply).toMatchObject({
		_tag: 'Diagnostics',
		prefix: [
			{ source: 'browser', through: 14 },
			{ source: 'network', through: 1 }
		]
	});
	const body = resultText(Result.ok(reply)).output;
	expect(JSON.parse(body)).toEqual({
		browser: { entries: browser, omittedCount: 0 },
		network: { entries: network, omittedCount: 0 }
	});
	expect(Buffer.byteLength(body)).toBeLessThanOrEqual(16_128);
	const rejected = sessionFixture({
		commands: {
			async perform() {
				void rejected.session.close('Reject diagnostics delivery.');
				return Result.ok(reply);
			}
		},
		page: { stageDiagnostics: diagnostics.stageDiagnostics }
	});
	expect((await rejected.session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'diagnostics' })).isErr()).toBe(true);
	expect(diagnostics.sampleDiagnostics('browser').entries).toHaveLength(14);
	expect(diagnostics.sampleDiagnostics('network').entries).toHaveLength(1);
	expect(diagnostics.snapshot(watermark)).toEqual(before);
	await rejected.session.close();
	diagnostics.append({ source: 'browser', entry: { seq: 15, message: 'newer' } });
	const accepted = sessionFixture({
		commands: {
			async perform() {
				return Result.ok(reply);
			}
		},
		page: { stageDiagnostics: diagnostics.stageDiagnostics }
	});
	expect((await accepted.session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'diagnostics' })).isOk()).toBe(true);
	await accepted.session.close();
	expect(diagnostics.sampleDiagnostics('browser')).toMatchObject({
		entries: [{ seq: 15, message: 'newer' }],
		prefix: [{ source: 'browser', through: 15 }]
	});
	expect(diagnostics.sampleDiagnostics('network').entries).toHaveLength(0);
	expect(diagnostics.snapshot(watermark).counts).toEqual({ browser: 15, network: 1 });
	expect(await normal.run(act(step({ _tag: 'ActViewport', width: 4000, height: 3000 })))).toMatchObject({
		error: { message: 'Viewport pixel area must not exceed 8294400.' }
	});
	expect(normal.unitCount()).toBe(1);
});

test('field-identity-and-single-history', async () => {
	let physical = 0;
	const rejected = fixture({
		page: {
			async checkedClickRef() {
				physical++;
				return Result.ok(gesture);
			}
		},
		job: {
			dispatch(event) {
				return event._tag === 'StepBatch' ? failure('history rejected') : ok();
			},
			execution() {
				return {
					_tag: 'Present',
					value: { _tag: 'Batch', total: 2, lines: [], promptHandling: 'StopOnPrompt' }
				};
			}
		}
	});
	expect(await rejected.run(act(click('r1e1'), click('r1e2')))).toMatchObject({
		error: { message: 'history rejected' }
	});
	expect(physical).toBe(1);
	expect(rejected.job.writeGate.progress().completedSteps).toBe(0);

	const factText = { output: 'Earlier facts.', factInserts: [{ at: 7, sample: facts }] };
	const report = fixture({
		job: {
			async answer() {
				return Result.ok({ _tag: 'Report', reply: factText });
			}
		}
	});
	const result = (await report.run(act(wait, acceptedDialog, click('r1e2')))).unwrap();
	if (result._tag !== 'Report') {
		return unexpected();
	}
	expect(result.reply.factInserts).toEqual([{ at: result.reply.output.indexOf(factText.output) + 7, sample: facts }]);
	expect(report.job.writeGate.progress().completedSteps).toBe(1);
});

test('a step that ran without settling reports that its settle is owed', async () => {
	const reported: string[] = [];
	const f = fixture({
		page: {
			async waitForChange() {
				return Result.ok();
			},
			async waitForText(until) {
				return Result.ok(
					until.text === 'dialog'
						? { _tag: 'Dialog' }
						: { _tag: until.text === 'here' ? 'Already' : 'Met', waitedMs: 0 }
				);
			}
		},
		script: {
			async runScript({ shared, job }) {
				const cancel = { _tag: 'Signal', signal: job.writeGate.signal } as const;
				for (const command of [
					{ _tag: 'ActWait', until: { _tag: 'Time', milliseconds: 1 } },
					{ _tag: 'ActWait', until: { _tag: 'Shown', text: 'dialog' } },
					{ _tag: 'ActWait', until: { _tag: 'Shown', text: 'here' } },
					{ _tag: 'ActTabSwitch', index: 0 },
					{ _tag: 'ActWait', until: { _tag: 'Shown', text: 'late' } }
				] as const) {
					const policy = (await shared.prepareStep(command, job, cancel)).unwrap();
					const context = {
						stepIndex: 0,
						resolve: 'Strict',
						nonFinal: 'No',
						policy,
						nextPrompt: 'StopOnPrompt'
					} as const;
					const outcome = (await shared.runStep(command, context, job, cancel)).unwrap();
					reported.push(outcome._tag === 'Completed' ? outcome.settle : outcome._tag);
				}
				return Result.ok({ _tag: 'Reply', reply: { output: 'Script ok', factInserts: [] } });
			}
		}
	});
	expect(resultText(await f.run({ _tag: 'Script', code: 'return 1', screenshot: 'None' })).output).toBe('Script ok');
	expect(reported).toEqual(['Owed', 'Owed', 'Owed', 'Owed', 'Done']);
});

test('canonical-script-shared-operations', async () => {
	const requested: (EvaluationContextName | 'Done')[] = [];
	type EvaluationContextName = 'Read' | 'Write';
	const action = fillStep(
		[{ target: { _tag: 'Focused' }, value: { _tag: 'Plain', text: 'content' } }],
		'Submit'
	).command;
	const f = fixture({
		page: {
			evaluate: evaluator(function find(_op, _args, context) {
				requested.push(context);
				return Result.ok({ count: 1, matches: [], scrolled: context === 'Write' });
			})
		},
		script: {
			async runScript({ shared, job }) {
				const cancel = { _tag: 'Signal', signal: job.writeGate.signal } as const;
				const found = (await shared.runFind('needle', 'NoScroll', job, cancel)).unwrap();
				expect(found.scrolled).toBe(false);
				expect((await shared.runFind('needle', 'Scroll', job, cancel)).unwrap().scrolled).toBe(true);
				const region = (
					await shared.runReadText(document, { _tag: 'Scope', scope: 'main' }, job, cancel)
				).unwrap();
				expect({ found: region.found === 'Yes', truncated: region.truncated === 'Yes' }).toEqual({
					found: true,
					truncated: false
				});
				const policy = (await shared.prepareStep(action, job, cancel)).unwrap();
				const context = {
					stepIndex: 0,
					resolve: 'Strict',
					nonFinal: 'No',
					policy,
					nextPrompt: 'StopOnPrompt'
				} as const;
				expect((await shared.runStep(action, context, job, cancel)).unwrap()._tag).toBe('Completed');
				expect((await shared.observe(job, cancel)).isOk()).toBe(true);
				requested.push('Done');
				return Result.ok({ _tag: 'Reply', reply: { output: 'Script ok', factInserts: [] } });
			}
		}
	});
	expect([...f.options.allowance.bridge].sort()).toEqual([...SCRIPT_OPS].sort());
	expect(f.options.allowance.bridge.size).toBe(21);
	expect(resultText(await f.run({ _tag: 'Script', code: 'return 1', screenshot: 'None' })).output).toBe('Script ok');
	expect(requested).toEqual(['Read', 'Write', 'Read', 'Done']);
	expect(f.unitCount()).toBe(3);
	expect(f.writes).toMatchObject([
		{ _tag: 'Keyboard', action: 'Type', text: 'content' },
		{ _tag: 'Keyboard', action: 'Press', text: 'Enter' }
	]);
	expect(f.captures).toMatchObject([
		{ _tag: 'Observe', refs: 'ItemsOnly', outline: 'Omit', delivery: { _tag: 'ItemsOnly' } }
	]);
	expect(f.counters.steps).toBe(0);

	const paths: string[][] = [];
	const upload = fixture({
		page: {
			async stageUploads(pathsToStage) {
				paths.push([...pathsToStage]);
				return Result.ok({ _tag: 'TransferredBytes', files: [] });
			}
		}
	});
	const decoded = resolveToolPlan(upload.options)
		.decode('browser_act', { steps: [{ action: 'upload', x: 1, y: 2, sourcePaths: ['fixture.csv', 4] }] })
		.unwrap();
	expect(await upload.run(decoded)).toMatchObject({ error: { _tag: 'Refused' } });
	expect(paths).toEqual([['fixture.csv']]);
	expect(upload.unitCount()).toBe(0);
	expect(upload.captures).toHaveLength(0);
});

test('capture-final-cancels-and-joins-either-losing-side-without-swallowing-abort', async () => {
	const complete = fixture();
	expect((await complete.run(act(wait))).isOk()).toBe(true);
	expect(complete.displacement.listenerCount()).toBe(0);

	for (const interrupted of ['Displaced', 'Cancelled'] as const) {
		const start = Promise.withResolvers<void>();
		let joined = 0;
		const f = fixture({
			page: {
				async checkedClickRef() {
					return Result.ok({ _tag: 'BlockedBeforeInput', reason: 'Disabled' });
				},
				async capture(_request, cancel) {
					start.resolve();
					const result = await waitForAbort(cancel, function cancelled() {});
					await Promise.resolve();
					joined++;
					return result;
				}
			}
		});
		const result = f.run(act(click('r1e1')));
		await start.promise;
		expect(f.displacement.listenerCount()).toBe(1);
		if (interrupted === 'Displaced') {
			f.displacement.set('Displaced');
			expect(await result).toMatchObject({
				value: { _tag: 'Report', observation: NONE, reply: { output: REF_MESSAGES.Disabled } }
			});
		} else {
			f.abort.abort('cancelled');
			expect(await result).toMatchObject({ error: { _tag: 'Aborted' } });
		}
		expect(joined).toBe(1);
		expect(f.displacement.listenerCount()).toBe(0);
	}
});

test.each([
	['a crashed tab', new PageCrashedError({ message: 'tab crashed during capture' })],
	['a refused screenshot', new RefusedError({ message: 'Screenshot failed.' })]
])('a final capture that fails with %s keeps the refusal report', async (_name, error) => {
	const capture = vi.fn(async () => Result.err(error));
	const f = fixture({
		page: {
			async checkedClickRef() {
				return Result.ok({ _tag: 'BlockedBeforeInput', reason: 'Disabled' });
			},
			capture
		}
	});
	expect(await f.run(act(click('r1e1')))).toMatchObject({
		value: { _tag: 'Report', observation: NONE, reply: { output: REF_MESSAGES.Disabled } }
	});
	expect(capture).toHaveBeenCalledOnce();
	expect(f.displacement.listenerCount()).toBe(0);
});

test('a final capture that fails as Stopped, or with no report to fall back to, is the error', async () => {
	const stopped = fixture({
		page: {
			async checkedClickRef() {
				return Result.ok({ _tag: 'BlockedBeforeInput', reason: 'Disabled' });
			},
			async capture() {
				return Result.err(stoppedError('Browser gone.'));
			}
		}
	});
	expect(await stopped.run(act(click('r1e1')))).toMatchObject({ error: { _tag: 'Stopped' } });
	const completed = fixture({
		page: {
			async checkedClickRef() {
				return Result.ok(gesture);
			},
			async capture() {
				return Result.err(new PageCrashedError({ message: 'tab crashed during capture' }));
			}
		}
	});
	expect(await completed.run(act(click('r1e1')))).toMatchObject({ error: { _tag: 'PageCrashed' } });
});

test('a final capture displaced with no report to fall back to is the stale refusal', async () => {
	const start = Promise.withResolvers<void>();
	const f = fixture({
		page: {
			async checkedClickRef() {
				return Result.ok(gesture);
			},
			async capture(_request, cancel) {
				start.resolve();
				return waitForAbort(cancel, function cancelled() {});
			}
		}
	});
	const result = f.run(act(click('r1e1')));
	await start.promise;
	f.displacement.set('Displaced');
	expect(await result).toMatchObject({ error: { _tag: 'Refused', message: STALE_MESSAGE } });
});

test.each(['Released', 'ReleaseFails'] as const)(
	'a solo write that meets a page change is the plain reply only with clean input: %s',
	async function (release) {
		const f = fixture({
			page: {
				prepareMutation: preparing(
					function submit() {
						return Result.err({
							cause: new PageChangedError({ message: PAGE_CHANGED_MESSAGE }),
							disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
							cleanup: NONE_CLEANUP
						});
					},
					async function releaseInput() {
						return release === 'Released' ? ok() : failure('release failed');
					}
				)
			}
		});
		const result = await f.run(act(step({ _tag: 'ActKeypress', key: 'Enter' })));
		expect(result).toMatchObject(
			release === 'Released'
				? { value: { _tag: 'Reply', reply: { output: PAGE_CHANGED_MESSAGE } } }
				: { error: { _tag: 'PageChanged' } }
		);
	}
);

test('a script whose final capture fails keeps the script summary', async () => {
	const summary = { _tag: 'Reply' as const, reply: { output: 'script summary', factInserts: [] } };
	const capture = vi.fn(async () => Result.err(new PageCrashedError({ message: 'tab crashed during capture' })));
	const f = fixture({
		page: { capture },
		script: {
			runScript({ job, command, shared }) {
				return shared.captureFinal(job, command.screenshot, summary.reply, {
					_tag: 'Fallback',
					value: summary
				});
			}
		}
	});
	expect((await f.run({ _tag: 'Script', code: '', screenshot: 'None' })).unwrap()).toEqual(summary);
	expect(capture).toHaveBeenCalledOnce();
});

test('operation-abort-between-preparation-and-gate-prevents-input', async () => {
	const cancel = new AbortController();
	let submits = 0;
	let prepared = 0;
	const make = preparing(function submit() {
		submits++;
		return ok();
	});
	const f = fixture({
		page: {
			async prepareMutation(pinned, request, signal) {
				expect(signal.aborted).toBe(false);
				prepared++;
				const result = await make(pinned, request, signal);
				cancel.abort('request cancelled');
				expect(signal.aborted).toBe(true);
				return result;
			}
		}
	});
	expect(
		await f.run(act(step({ _tag: 'ActKeypress', key: 'Enter' })), { _tag: 'Signal', signal: cancel.signal })
	).toMatchObject({
		error: { _tag: 'Aborted', message: 'request cancelled' }
	});
	expect([prepared, submits, f.unitCount(), f.counters.actions]).toEqual([1, 0, 0, 0]);
	expect(f.captures).toHaveLength(0);
});

test('fill-preflight-refusal-or-abort-releases-once-and-sends-no-input', async () => {
	const denied = fixture({
		policy: { credentials },
		page: {
			async prepareForm() {
				return failure('field missing');
			}
		}
	});
	expect(await denied.run(act(fillProtected))).toMatchObject({ error: { _tag: 'Refused' } });
	expect(denied.unitCount()).toBe(0);

	const cancel = new AbortController();
	let disposed = 0;
	const f = fixture({
		policy: { credentials },
		page: {
			async prepareForm(_target, _mode, fields, signal) {
				cancel.abort('form cancelled');
				expect(signal.aborted).toBe(true);
				return preparedForm(fields, async function dispose() {
					disposed++;
					return ok();
				});
			}
		}
	});
	expect(await f.run(act(fillProtected), { _tag: 'Signal', signal: cancel.signal })).toMatchObject({
		error: { _tag: 'Aborted' }
	});
	expect([f.unitCount(), disposed]).toEqual([0, 1]);
});

test('form-cleanup-preserves-primary-failure-and-current-unit', async () => {
	const primary = new PageCrashedError({ message: 'page crashed while filling' });
	const cleanup = new CleanupFailedError({
		message: 'form disposal failed',
		failures: [
			{ step: 'dispose form', kind: 'Error', error: new RefusedError({ message: 'handle release failed' }) }
		]
	});
	const releaseFailure = new RefusedError({ message: 'input release failed' });
	let released = 0;
	let disposed = 0;
	const f = fixture({
		policy: { credentials },
		page: {
			async prepareForm(_target, _mode, fields) {
				return preparedForm(fields, async function dispose() {
					disposed++;
					return Result.err(cleanup);
				});
			},
			prepareMutation: preparing(
				function submit(request) {
					if (request._tag !== 'Field') {
						return unexpected();
					}
					return request.field.check._tag === 'CredentialField'
						? Result.err({
								cause: primary,
								disposition: { _tag: 'Uncertain', units: { _tag: 'Multi', applied: 1, total: 2 } },
								cleanup: NONE_CLEANUP
							})
						: ok();
				},
				async function release() {
					released++;
					return released === 2 ? Result.err(releaseFailure) : ok();
				}
			)
		}
	});
	const failed = await f.run(act(fillProtected));
	expect(failed).toMatchObject({
		error: {
			_tag: 'CommandFailed',
			cause: { _tag: 'PageCrashed', message: primary.message },
			cleanup: {
				_tag: 'Failed',
				error: {
					_tag: 'CleanupFailed',
					message: cleanup.message,
					failures: [{ step: 'dispose form', kind: 'Error' }]
				}
			},
			progress: {
				completedSteps: 0,
				currentUnit: { _tag: 'SubmittedUncertain', units: { _tag: 'Multi', applied: 1, total: 2 } }
			}
		}
	});
	expect(f.job.writeGate.cleanupAttachment()).toMatchObject({
		_tag: 'Failed',
		error: { failures: [{ step: 'release input', error: { _tag: 'Refused', message: releaseFailure.message } }] }
	});
	expect([released, disposed, f.unitCount()]).toEqual([2, 1, 2]);
});

function atomicForm(
	apply: (submit: boolean, permit: DispatchPermit) => Promise<Result<void, PhysicalWriteFailure>>,
	disposed: () => void,
	modes: ('Strict' | 'Fallback')[] = []
): PageController['prepareForm'] {
	return async function prepareForm(pinned, mode) {
		modes.push(mode);
		return Result.ok({
			_tag: 'Atomic',
			write: (submit) => ({
				_tag: 'NonInput',
				target: pinned,
				check: { _tag: 'Standard' },
				cleanup: { _tag: 'NotRequired' },
				submit: (permit) => apply(submit, permit)
			}),
			async dispose() {
				disposed();
				return ok();
			}
		});
	};
}

const twoBoxes: readonly FillField[] = [
	{ target: { _tag: 'Point', x: 1, y: 2 }, value: { _tag: 'Plain', text: 'a' } },
	{ target: { _tag: 'Point', x: 3, y: 4 }, value: { _tag: 'Plain', text: 'b' } }
];

test('atomic-form-is-one-write-unit-with-the-submit-choice', async () => {
	for (const [submit, forms] of [
		['Fill', 'Direct'],
		['Submit', 'Direct'],
		['Submit', 'Planning']
	] as const) {
		const choices: boolean[] = [];
		const modes: ('Strict' | 'Fallback')[] = [];
		let disposed = 0;
		const f = fixture({
			page: {
				prepareForm: atomicForm(
					async (choice) => {
						choices.push(choice);
						return ok();
					},
					() => disposed++,
					modes
				)
			}
		});
		const filled = fillStep(twoBoxes, submit);
		expect((await f.run(act({ ...filled, command: { ...filled.command, forms } }))).isOk()).toBe(true);
		expect(modes).toEqual([forms === 'Planning' ? 'Strict' : 'Fallback']);
		expect(choices).toEqual([submit === 'Submit']);
		expect([f.unitCount(), f.writes.length, disposed, f.displacement.listenerCount()]).toEqual([1, 0, 1, 0]);
	}
});

test('atomic-form-disposes-on-a-failed-or-cancelled-write', async () => {
	for (const ending of ['Failed', 'CancelledBeforeWrite', 'CancelledDuringWrite'] as const) {
		const cancel = new AbortController();
		let disposed = 0;
		let applies = 0;
		let stopped = false;
		const prepare = atomicForm(
			async (_submit, permit) => {
				applies++;
				if (ending === 'CancelledDuringWrite') {
					cancel.abort('cancelled');
					stopped = permit.signal.aborted;
					return ok();
				}
				return Result.err({
					cause: new PageCrashedError({ message: 'page crashed while filling' }),
					disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
					cleanup: NONE_CLEANUP
				});
			},
			() => disposed++
		);
		const f = fixture({
			page: {
				prepareForm(pinned, mode, fields, signal) {
					if (ending === 'CancelledBeforeWrite') {
						cancel.abort('cancelled');
					}
					return prepare(pinned, mode, fields, signal);
				}
			}
		});
		const result = await f.run(act(fillStep(twoBoxes, 'Submit')), { _tag: 'Signal', signal: cancel.signal });
		expect(result).toMatchObject({ error: { _tag: ending === 'Failed' ? 'PageCrashed' : 'Aborted' } });
		expect([applies, stopped, disposed]).toEqual([ending === 'CancelledBeforeWrite' ? 0 : 1, false, 1]);
		expect(f.displacement.listenerCount()).toBe(0);
	}
});

test('checked-click-and-upload-delegate-one-gated-submission-each', async () => {
	const commands: string[] = [];
	const f = fixture({
		page: {
			async checkedClickRef(pinned, request, gate) {
				expect(request).toEqual({
					unit: { stepIndex: 0, op: 'click', units: { _tag: 'Single' }, deadlineMs: WRITE_LONG_DEADLINE_MS },
					ref: 'r1e1',
					epoch: 1,
					resolve: 'Strict',
					expectedPublication: document
				});
				return gate.runUnit({
					_tag: 'Input',
					cleanup: { _tag: 'Required', release: ok },
					target: pinned,
					check: { _tag: 'CheckedPublication', expected: request.expectedPublication },
					...request.unit,
					async submit() {
						commands.push('click');
						return Result.ok(gesture);
					}
				});
			},
			async stageUploads(paths) {
				expect(paths).toEqual(['fixture.csv']);
				return Result.ok({
					_tag: 'TransferredBytes',
					files: [{ name: 'fixture.csv', mimeType: 'text/csv', byteCount: 2, bytes: Uint8Array.of(65, 10) }]
				});
			},
			async applyUpload(pinned, point, files, gate, unit) {
				expect(pinned).toBe(target);
				expect(point).toEqual({ x: 2, y: 3 });
				expect(files.files).toHaveLength(1);
				return gate.runUnit({
					...unit,
					...NON_INPUT,
					target: pinned,
					async submit() {
						commands.push('upload');
						return ok();
					}
				});
			}
		}
	});
	const plan = resolveToolPlan(f.options);
	const steps: readonly RawActInput[] = [
		{ action: 'click', ref: 'r1e1' },
		{ action: 'upload', x: 2, y: 3, sourcePaths: ['fixture.csv'] }
	];
	for (const raw of steps) {
		const input = plan.decode('browser_act', { steps: [raw] }).unwrap();
		expect((await f.run(input)).isOk()).toBe(true);
	}
	expect(commands).toEqual(['click', 'upload']);
	expect(f.unitCount()).toBe(2);
	expect(f.counters.actions).toBe(2);
});

test('an applied chooser click is retained after every second-unit failure', async function () {
	for (const outcome of ['NotApplied', 'Authorization', 'Uncertain'] as const) {
		const assignment = vi.fn(async (): Promise<Result<void, PhysicalWriteFailure>> =>
			Result.err({
				disposition:
					outcome === 'Uncertain' ? { _tag: 'Uncertain', units: { _tag: 'Single' } } : { _tag: 'NotApplied' },
				cause: new RefusedError({ message: 'The chooser changed.' }),
				cleanup: NONE_CLEANUP
			} as const)
		);
		const click = vi.fn(async () => Result.ok());
		const { session } = sessionFixture({
			commands: 'Real',
			policy: { allowance: { ...policy.allowance, steps: new Set(['ActUpload']) }, uploads: policy.uploads },
			page: {
				async stageUploads() {
					return Result.ok({ _tag: 'TransferredBytes', files: [] });
				},
				verifyWriteTarget(_target, check) {
					return check._tag === 'CheckedPublication' && outcome === 'Authorization'
						? Result.err(new RefusedError({ message: 'The chooser changed.' }))
						: Result.ok();
				},
				async applyUpload(target, _point, _files, gate, unit) {
					const spec = { ...unit, ...NON_INPUT, target };
					const applied = await gate.runUnit({ ...spec, submit: click });
					return applied.isErr()
						? applied
						: gate.runUnit({
								...spec,
								check: { _tag: 'CheckedPublication', expected: target.document },
								submit: assignment
							});
				}
			}
		});
		const result = await session.dispatch(BROWSER_TOOL_IDS.act, {
			steps: [{ action: 'upload', x: 2, y: 3, sourcePaths: ['fixture.csv'] }],
			screenshot: 'none'
		});
		expect(result).toMatchObject({
			error: {
				_tag: 'CommandFailed',
				cause: { message: 'The chooser changed.' },
				progress: {
					currentUnit: {
						_tag: outcome === 'Uncertain' ? 'SubmittedUncertain' : 'Prepared',
						units: { _tag: 'Multi', applied: 1, total: 2 }
					}
				}
			}
		});
		expect(click).toHaveBeenCalledOnce();
		expect(assignment).toHaveBeenCalledTimes(outcome === 'Authorization' ? 0 : 1);
		expect((await session.close()).isOk()).toBe(true);
	}
});

test('clipboard-tabs-downloads-and-forced-observe-use-the-canonical-read-replies', async () => {
	const f = fixture({
		page: {
			async readClipboard() {
				return Result.ok('secret-clipboard' + '😀'.repeat(20_000));
			}
		}
	});
	f.privacy.registerPrivate('secret-clipboard');
	const clipboard = resultText(await f.run({ _tag: 'ReadClipboard' })).output;
	expect(clipboard).not.toContain('secret-clipboard');
	expect(JSON.parse(clipboard)).toMatchObject({
		text: expect.stringMatching(/^\[private\]😀+$/u),
		characterCount: 40_016,
		byteCount: 80_016,
		contentTruncated: true,
		sha256: expect.stringMatching(/^[a-f0-9]{64}$/)
	});
	expect(resultText(await f.run({ _tag: 'ReadTabs' })).output).toContain('"active": true');
	for (const mode of [{ _tag: 'ListAll' }, { _tag: 'Single', downloadId: 'missing' }] as const) {
		expect((await f.run({ _tag: 'ReadDownloads', mode })).unwrap()).toEqual({ _tag: 'Downloads', mode, items: [] });
	}
	const clip = { _tag: 'Clip', rect: { x: 0, y: 0, width: 25, height: 25 } } as const;
	expect((await f.run({ _tag: 'ReadObserve', clip })).isOk()).toBe(true);
	expect(f.captures).toMatchObject([
		{ _tag: 'Observe', screenshotMode: 'Always', delivery: { _tag: 'Command' }, clip }
	]);
	expect(f.counters.steps).toBe(5);
	expect(f.unitCount()).toBe(0);
});

test('aborted-host-resolver-does-not-become-a-stopped-action-report', async () => {
	const cancel = new AbortController();
	const f = fixture({
		policy: {
			credentials: {
				_tag: 'Host',
				async resolveSecret(_context, signal) {
					cancel.abort('host resolution cancelled');
					expect(signal.aborted).toBe(true);
					throw new Error('host side rejection');
				}
			}
		}
	});
	expect(await f.run(act(fillProtected, wait), { _tag: 'Signal', signal: cancel.signal })).toMatchObject({
		error: { _tag: 'Aborted', message: 'host resolution cancelled' }
	});
	expect(f.unitCount()).toBe(0);
	expect(f.waits).toHaveLength(0);
});

test('script navigation, checked clicks, uploads and evaluated writes fence operation cancellation', async function () {
	for (const mode of ['Navigate', 'Click', 'Upload', 'Evaluate'] as const) {
		const operation = new AbortController();
		let submissions = 0;
		const reason = 'operation cancelled in preparation';
		async function settle<A>(gate: WriteGate, unit: WriteUnitMetadata, value: A) {
			await Promise.resolve();
			operation.abort(reason);
			expect(gate.signal.aborted).toBe(true);
			return gate.runUnit({
				...unit,
				target,
				...NON_INPUT,
				async submit() {
					submissions++;
					return Result.ok(value);
				}
			});
		}
		const f = fixture({
			page: {
				navigate(_intent, gate, unit) {
					return settle(gate, unit, { movement: 'moved', document });
				},
				checkedClickRef(_target, request, gate) {
					return settle(gate, writeUnitMetadata('click', request.unit.stepIndex, 1000), gesture);
				},
				async stageUploads() {
					return Result.ok({ _tag: 'TransferredBytes', files: [] });
				},
				applyUpload(_target, _point, _files, gate, unit) {
					return settle(gate, unit, undefined);
				},
				async evaluate<K extends EvaluatorOp>(
					_document: DocumentIdentity,
					op: K,
					_args: EvaluatorArgs<K>,
					ctx: Parameters<PageController['evaluate']>[3]
				) {
					if (op === 'revealRef') {
						// SAFETY: InPlace is one of revealRef's results.
						return Result.ok({ _tag: 'InPlace' } as PageFunctionResult<K>);
					}
					if (op !== 'findInPage' || ctx._tag !== 'Write') {
						return unexpected();
					}
					// SAFETY: The only other evaluation is findInPage.
					const response = { count: 0, matches: [], scrolled: false } as PageFunctionResult<K>;
					return settle(ctx.gate, ctx.unit, response);
				}
			},
			script: {
				async runScript({ shared, job }) {
					const cancel = { _tag: 'Signal', signal: operation.signal } as const;
					const done = { _tag: 'Reply', reply: { output: 'done', factInserts: [] } } as const;
					if (mode === 'Evaluate') {
						return (await shared.runFind('needle', 'Scroll', job, cancel)).map(() => done);
					}
					const command: ActStep =
						mode === 'Navigate'
							? { _tag: 'ActReload' }
							: mode === 'Click'
								? click('r1e1').command
								: {
										_tag: 'ActUpload',
										target: { _tag: 'Point', x: 1, y: 2 },
										sourcePaths: { items: ['/fixtures/upload.txt'], end: { _tag: 'Ready' } }
									};
					const policy = (await shared.prepareStep(command, job, cancel)).unwrap();
					const result = await shared.runStep(
						command,
						{
							stepIndex: 0,
							resolve: 'Strict',
							nonFinal: 'No',
							policy,
							nextPrompt: 'StopOnPrompt'
						},
						job,
						cancel
					);
					return result.map(() => done);
				}
			}
		});
		const result = await f.run({ _tag: 'Script', code: 'return 1', screenshot: 'None' });
		expect(submissions).toBe(0);
		expect(result).toMatchObject({ error: { _tag: 'Aborted', phase: 'Write', reason } });
	}
});

type RunCheckedClick = (
	submit: PhysicalSubmission<PointerOutcome>['submit']
) => Promise<Result<PointerOutcome, DriverError>>;

function checkedClickPage(
	currentDocument: () => DocumentIdentity,
	perform: (
		run: RunCheckedClick,
		request: Parameters<PageController['checkedClickRef']>[1]
	) => ReturnType<PageController['checkedClickRef']>
): Pick<PageController, 'publishedRefEpoch' | 'currentDriverPublication' | 'checkedClickRef'> {
	return {
		publishedRefEpoch() {
			return { _tag: 'Found', epoch: 1 };
		},
		currentDriverPublication() {
			return Result.ok(currentDocument());
		},
		checkedClickRef(target, request, gate) {
			return perform(
				(submit) =>
					gate.runUnit({
						target,
						...NON_INPUT,
						...writeUnitMetadata('click', request.unit.stepIndex, 1000),
						submit
					}),
				request
			);
		}
	};
}

test('form disposal keeps the cleanup the preparation already attached', async function () {
	const primary = new RefusedError({ message: 'Field preparation failed.' });
	const old = { step: 'prior cleanup', kind: 'Error', error: primary } as const;
	const disposal = { step: 'form disposal', kind: 'Error', error: primary } as const;
	const f = fixture({
		page: {
			async prepareMutation() {
				return Result.err(
					attachAcquisitionCleanup(
						primary,
						Result.err(new CleanupFailedError({ message: 'Prior cleanup failed.', failures: [old] }))
					)
				);
			},
			async prepareForm(_target, _mode, fields) {
				return preparedForm(fields, async function dispose() {
					return Result.err(
						new CleanupFailedError({ message: 'Form disposal failed.', failures: [disposal] })
					);
				});
			}
		}
	});
	const failed = await f.run(
		act(fillStep([{ target: { _tag: 'Point', x: 1, y: 2 }, value: { _tag: 'Plain', text: 'test' } }]))
	);
	expect(failed).toMatchObject({
		error: {
			_tag: 'CommandFailed',
			cause: {
				_tag: 'AcquisitionFailed',
				cause: { _tag: 'Refused', message: 'Field preparation failed.' },
				cleanup: { error: { failures: [{ step: 'prior cleanup' }] } }
			},
			cleanup: { _tag: 'Failed', error: { failures: [{ step: 'form disposal' }] } }
		}
	});
});

test('cancelled clicks dismiss late confirmations without accepting them', async function () {
	for (const inline of ['WithDecision', 'WithoutDecision', 'DuringNotification'] as const) {
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const decisions: string[] = [];
		const abort = new AbortController();
		const { session, open, readTarget } = sessionFixture({
			commands: 'Real',
			page: checkedClickPage(
				() => readTarget().document,
				function click(run) {
					return run(async function submit() {
						entered.resolve();
						await finish.promise;
						return Result.ok(gesture);
					});
				}
			)
		});
		const steps: RawActInput[] = [
			{ action: 'click', ref: 'r1e1' },
			...(inline !== 'WithoutDecision' ? [{ action: 'dialog', decision: 'accept' } satisfies RawActInput] : [])
		];
		const call = session.dispatch(BROWSER_TOOL_IDS.act, { steps }, { signal: abort.signal });
		await entered.promise;
		const unsubscribe = session.host.subscribe(function notify(snapshot) {
			if (inline === 'DuringNotification' && snapshot.prompt._tag === 'Answering') {
				abort.abort('cancel at prompt dispatch');
			}
		});
		if (inline !== 'DuringNotification') {
			abort.abort('cancel click');
			await setImmediate();
		}
		open(
			1,
			async function dispatch(decision) {
				decisions.push(decision._tag);
				return Result.ok({ _tag: 'Consumed' });
			},
			'confirm'
		);
		await setImmediate();
		unsubscribe();
		finish.resolve();
		expect((await call).isErr()).toBe(true);
		expect(decisions).toEqual(['Dismiss']);
		(await session.close()).unwrap();
	}
});

const DIALOG_PROTOCOL_ERROR = new CdpProtocolError({
	method: 'Page.handleJavaScriptDialog',
	message: 'dispatch failed',
	code: -32000,
	route: 'Target'
});
const CLICK_PROTOCOL_ERROR = new CdpProtocolError({
	method: 'Input.dispatchMouseEvent',
	message: 'click failed',
	code: -32000,
	route: 'Target'
});

test.each([
	[1, 'Activated'],
	[2, 'Activated'],
	[3, 'Activated'],
	[2, 'Unknown'],
	[2, 'Err'],
	[3, 'BeforeUnload']
] as const)(
	'inline dialog failure records the confirmed prefix (%i decisions, %s click)',
	async function (count, action) {
		freezeClock();
		const dispatched = vi.fn();
		const waits = vi.fn(async function wait() {
			return Result.ok();
		});

		const release = {
			step: 'release input',
			kind: 'Error',
			error: new RefusedError({ message: 'release failed' })
		} as const;

		const clickCleanup = {
			step: 'release mouse',
			kind: 'Error',
			error: new RefusedError({ message: 'mouse release failed' })
		} as const;
		const { session, open, readTarget, authority, journal } = sessionFixture({
			commands: 'Real',
			page: {
				async retireLease() {
					return Result.err(new CleanupFailedError({ message: 'release failed', failures: [release] }));
				},
				waitForChange: waits,
				...checkedClickPage(
					() => readTarget().document,
					async function click(run) {
						const written = await run(async function submit() {
							for (let i = 0; i < count; i++) {
								const last = i + 1 === count;
								const kind = action === 'BeforeUnload' && i === 0 ? 'beforeunload' : 'confirm';
								const submitted = Promise.withResolvers<void>();
								open(
									i + 1,
									async function dispatch(decision) {
										dispatched(decision._tag);
										submitted.resolve();
										if (!last) {
											return Result.ok({ _tag: 'Consumed' });
										}
										return Result.ok({
											_tag: 'FailedAfterDispatch',
											error: DIALOG_PROTOCOL_ERROR
										});
									},
									kind
								);
								await submitted.promise;
								if (!last) {
									await authority.cell.waitUntil((state) => state.pendingDispatches.size === 0);
								}
							}
							return action === 'Unknown'
								? Result.err({
										cause: CLICK_PROTOCOL_ERROR,
										disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
										cleanup: NONE_CLEANUP
									})
								: Result.ok(gesture);
						});
						if (action === 'Unknown') {
							return Result.ok(
								resolveCheckedClickOutcome({
									dispatch: written.isOk() ? 'Dispatched' : 'Failed',
									selection: 'Replaced',
									verdict: { _tag: 'NotActivated' }
								})
							);
						}
						return written.andThen(function settle(outcome) {
							if (action === 'Err') {
								return Result.err(
									attachAcquisitionCleanup(
										CLICK_PROTOCOL_ERROR,
										Result.err(
											new CleanupFailedError({
												message: 'mouse release failed',
												failures: [clickCleanup]
											})
										)
									)
								);
							}
							return action === 'BeforeUnload'
								? Result.err(new RefusedError({ message: 'ERR_ABORTED' }))
								: Result.ok(outcome);
						});
					}
				)
			}
		});
		const steps: RawActInput[] = [
			{ action: 'wait', milliseconds: 10 },
			{ action: 'click', ref: 'r1e1' }
		];
		for (let i = 0; i < count; i += 1) {
			steps.push({ action: 'dialog', decision: action === 'BeforeUnload' && i === 0 ? 'dismiss' : 'accept' });
		}
		steps.push({ action: 'wait', milliseconds: 50 });
		const result = await session.dispatch(BROWSER_TOOL_IDS.act, { steps });
		const closed = await session.close();
		const clickCompleted = action === 'Activated' || action === 'BeforeUnload';
		const secondary = {
			step: 'answer inline dialog',
			error: { _tag: 'CdpProtocolError', message: 'dispatch failed' }
		};
		const failures = [...(action === 'Err' ? [secondary] : []), { step: 'release input' }];
		const completedSuffix = ' Browser-use action completed.';
		const labels = ['[0] wait: ' + timedReply(0), ...(clickCompleted ? ['[1] click:' + completedSuffix] : [])];
		for (let i = 0; i < count - 1; i += 1) {
			labels.push('[' + (i + 2) + '] dialog:' + completedSuffix);
		}
		expect(result).toMatchObject({
			error: {
				_tag: 'CommandFailed',
				cause:
					action === 'Err'
						? {
								_tag: 'AcquisitionFailed',
								message: 'click failed',
								cleanup: { error: { failures: [{ step: 'release mouse' }] } }
							}
						: { _tag: 'CdpProtocolError', message: 'dispatch failed' },
				progress: {
					completedSteps: labels.length,
					partialOutput: labels.join('\n'),
					currentUnit: clickCompleted
						? { _tag: 'Idle' }
						: { _tag: action === 'Unknown' ? 'SubmittedUncertain' : 'Applied', stepIndex: 1 }
				},
				cleanup: { _tag: 'Failed', error: { failures } }
			}
		});
		expect(dispatched).toHaveBeenCalledTimes(count);
		expect(journal.recent().filter((event) => event.type === 'user_prompt_accept')).toHaveLength(
			count - (action === 'BeforeUnload' ? 2 : 1)
		);
		expect(waits).toHaveBeenCalledOnce();
		expect(closed).toMatchObject({
			error: {
				failures:
					action === 'Err' ? [{ step: 'release input' }, { step: 'release mouse' }, secondary] : failures
			}
		});
	}
);

test.each([
	['Protocol', 'CdpProtocolError', 'SubmittedUncertain'],
	['Cancelled', 'Aborted', 'Applied'],
	['Closing', 'Stopped', 'Applied']
] as const)(
	'confirmed dialogs survive a %s click failure after a successful watcher',
	async function (kind, causeTag, unitTag) {
		freezeClock();
		const waits = vi.fn(async () => Result.ok());
		const cancel = new AbortController();
		const { session, open, readTarget, authority } = sessionFixture({
			commands: 'Real',
			page: {
				waitForChange: waits,
				...checkedClickPage(
					() => readTarget().document,
					async function click(run) {
						const written = await run(async function submit() {
							for (const id of [1, 2]) {
								open(id, async () => Result.ok({ _tag: 'Consumed' }), 'confirm');
								await authority.cell.waitUntil(
									(s) => s.pendingDispatches.size === 0 && s.work._tag !== 'Prompted'
								);
							}
							if (kind === 'Closing') {
								void session.close('close confirmed click');
							}
							if (kind === 'Cancelled') {
								cancel.abort('cancel confirmed click');
							}
							return kind === 'Protocol'
								? Result.err({
										cause: CLICK_PROTOCOL_ERROR,
										disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
										cleanup: NONE_CLEANUP
									})
								: Result.ok(gesture);
						});
						return written;
					}
				)
			}
		});
		const result = await session.dispatch(
			BROWSER_TOOL_IDS.act,
			{
				steps: [
					{ action: 'wait', milliseconds: 10 },
					{ action: 'click', ref: 'r1e1' },
					{ action: 'dialog', decision: 'accept' },
					{ action: 'dialog', decision: 'accept' },
					{ action: 'wait', milliseconds: 50 }
				]
			},
			{ signal: cancel.signal }
		);
		await session.close();
		expect(result).toMatchObject(
			kind === 'Closing'
				? { error: { _tag: causeTag, reason: 'close confirmed click' } }
				: {
						error: {
							_tag: 'CommandFailed',
							cause: { _tag: causeTag },
							progress: {
								completedSteps: 3,
								partialOutput:
									'[0] wait: ' +
									timedReply(0) +
									'\n[2] dialog: Browser-use action completed.\n[3] dialog: Browser-use action completed.',
								currentUnit: {
									_tag: unitTag,
									stepIndex: 1
								}
							}
						}
					}
		);
		expect(waits).toHaveBeenCalledOnce();
	}
);

test.each(['Dispatch', 'Retirement'] as const)(
	'a failed second prompt keeps the first confirmed dialog (%s)',
	async function (kind) {
		const retireLease = vi.fn(async function retire() {
			return kind === 'Retirement'
				? Result.err(
						new CleanupFailedError({
							message: 'retirement failed',
							failures: [
								{ step: 'lease', kind: 'Error', error: new RefusedError({ message: 'release failed' }) }
							]
						})
					)
				: Result.ok();
		});
		const { session, open, readTarget } = sessionFixture({
			commands: 'Real',
			page: {
				retireLease,
				...checkedClickPage(
					() => readTarget().document,
					async function click(run) {
						return run(async function submit() {
							const done = Promise.withResolvers<void>();
							open(
								1,
								async function first() {
									open(
										2,
										async function second() {
											done.resolve();
											return Result.ok({
												_tag: 'FailedAfterDispatch',
												error: DIALOG_PROTOCOL_ERROR
											});
										},
										'confirm'
									);
									return Result.ok({ _tag: 'Consumed' });
								},
								'confirm'
							);
							await done.promise;
							return Result.ok(gesture);
						});
					}
				)
			}
		});
		expect(
			(await session.dispatch(BROWSER_TOOL_IDS.act, { steps: [{ action: 'click', ref: 'r1e1' }] })).unwrap()._tag
		).toBe('Prompt');
		const result = await session.dispatch(BROWSER_TOOL_IDS.act, {
			steps: [
				{ action: 'dialog', decision: 'accept' },
				{ action: 'dialog', decision: 'accept' }
			]
		});
		await session.close();
		expect(result).toMatchObject({
			error: {
				cause: { message: 'dispatch failed' },
				progress: { completedSteps: 1, partialOutput: '[0] dialog: Browser-use action completed.' }
			}
		});
		if (kind === 'Retirement') {
			expect(result).toMatchObject({
				error: {
					cleanup: {
						_tag: 'Failed',
						error: { failures: [{ step: 'lease' }] }
					}
				}
			});
		}
		expect(retireLease).toHaveBeenCalledOnce();
	}
);

test.each(['ReadOnly', 'Scroll'] as const)(
	'a %s find returns its matches when the document changes before the capture',
	async function (mode) {
		const next = targetAt(2);
		const events: string[] = [];
		let scrollTop = 0;
		const { session, install, readTarget } = sessionFixture({
			commands: 'Real',
			policy: { allowance: { steps: new Set(), reads: new Set(['ReadFind']), bridge: new Set() } },
			page: {
				async evaluate<K extends EvaluatorOp>(
					pinned: DocumentIdentity,
					op: K,
					args: EvaluatorArgs<K>,
					context: Parameters<PageController['evaluate']>[3]
				): Promise<Result<PageFunctionResult<K>, DriverError>> {
					expect(op).toBe('findInPage');
					const target = readTarget();
					expect(pinned).toBe(target.document);
					if (context._tag === 'Read') {
						expect(args).toEqual([{ query: 'Old', scroll: false }]);
						events.push('measure');
						expect(scrollTop).toBe(mode === 'Scroll' ? 100 : 0);
						// SAFETY: The fixture only evaluates findInPage.
						return Result.ok({
							count: 1,
							matches: [
								{ text: 'Old document', at: 0, pct: 5, visible: true, x: 10, y: 112 - scrollTop }
							],
							scrolled: false
						} as PageFunctionResult<K>);
					}
					expect(args).toEqual([{ query: 'Old', scroll: true, measure: false }]);
					return context.gate.runUnit({
						...context.unit,
						...NON_INPUT,
						target,
						async submit() {
							events.push('scroll');
							scrollTop += 100;
							// SAFETY: The fixture only evaluates findInPage.
							return Result.ok({ count: 1, matches: [], scrolled: true } as PageFunctionResult<K>);
						}
					});
				},
				async settle() {
					expect(scrollTop).toBe(100);
					events.push('settle');
					return Result.ok();
				},
				async capture() {
					events.push('replace');
					install(next);
					return Result.ok({ ...sample, document: next.document, text: 'New document' });
				}
			}
		});
		const result = await session.dispatch(BROWSER_TOOL_IDS.read, {
			mode: 'find',
			query: 'Old',
			scroll: mode === 'Scroll'
		});
		expect(result.unwrap().output).toContain('Found 1 match for "Old"');
		expect(events).toEqual(mode === 'Scroll' ? ['scroll', 'settle', 'measure', 'replace'] : ['measure', 'replace']);
		(await session.close()).unwrap();
	}
);

test.each([
	['Refused', 'Solo', 0],
	['Refused', 'Batch', 0],
	['Refused', 'Successor', 1],
	['PageChanged', 'Solo', 0],
	['PageChanged', 'Batch', 0],
	['PageChanged', 'Successor', 1]
] as const)(
	'a submitted %s dialog failure terminates %s without observing',
	async function (tag, layout, completedSteps) {
		const waits = vi.fn(async () => Result.ok());
		const capture = vi.fn(async () => Result.err(new PageChangedError({ message: 'Final observation failed.' })));
		const { session, open } = sessionFixture({ commands: 'Real', page: { waitForChange: waits, capture } });
		const error =
			tag === 'Refused'
				? new RefusedError({ message: 'Accept failed.' })
				: new PageChangedError({ message: PAGE_CHANGED_MESSAGE });
		const fail = vi.fn(async function fail() {
			return Result.ok({ _tag: 'FailedAfterDispatch', error } as const);
		});
		if (layout === 'Successor') {
			open(1, async function accept() {
				open(2, fail);
				return Result.ok({ _tag: 'Consumed' });
			});
		} else {
			open(1, fail);
		}
		const dialog = { action: 'dialog', decision: 'accept' };
		const wait = { action: 'wait', milliseconds: 5 };
		const result = await session.dispatch(BROWSER_TOOL_IDS.act, {
			steps: layout === 'Solo' ? [dialog] : layout === 'Batch' ? [dialog, wait] : [dialog, dialog, wait]
		});
		await session.close();
		expect(fail).toHaveBeenCalledOnce();
		expect(waits).not.toHaveBeenCalled();
		expect(capture).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			error: { _tag: 'CommandFailed', cause: { _tag: tag, message: error.message }, progress: { completedSteps } }
		});
	}
);

test('a takeover during a fill says the rest was not filled, one after it says the step was interrupted', async function () {
	const fields = [
		{ x: 1, y: 2, text: 'a' },
		{ x: 3, y: 4, text: 'b' }
	];
	for (const [form, takenAt, output] of [
		['Atomic', 'write', INTERRUPTED_FORM_OUTPUT],
		['Atomic', 'dispose', INTERRUPTED_WRITE_OUTPUT],
		['Atomic', 'settle', INTERRUPTED_WRITE_OUTPUT],
		['Fields', 'write', INTERRUPTED_FORM_OUTPUT],
		['Fields', 'dispose', INTERRUPTED_WRITE_OUTPUT],
		['Fields', 'settle', INTERRUPTED_WRITE_OUTPUT]
	] as const) {
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let writes = 0;
		async function hold(point: typeof takenAt): Promise<void> {
			if (point === takenAt) {
				entered.resolve();
				await resume.promise;
			}
		}
		async function submit() {
			writes++;
			await hold('write');
			return ok();
		}
		const { session, readTarget } = sessionFixture({
			commands: 'Real',
			policy: { allowance: { steps: new Set(['ActFill']), reads: new Set(['ReadObserve']), bridge: new Set() } },
			page: {
				async capture() {
					const { publication } = observed(readTarget());
					return Result.ok(capturedImage(readTarget().document, new Uint8Array([1]), publication));
				},
				async downloads() {
					return Result.ok({ items: [], total: 0 });
				},
				async prepareForm(pinned, _mode, prepared) {
					async function dispose() {
						await hold('dispose');
						return ok();
					}
					return form === 'Atomic'
						? Result.ok({
								_tag: 'Atomic',
								write: () => ({ ...NON_INPUT, target: pinned, submit }),
								dispose
							})
						: preparedForm(prepared, dispose);
				},
				submitForm(write, gate, unit) {
					return gate.runUnit({ ...write, ...unit });
				},
				async submitMutation(pinned, _request, gate, unit) {
					// SAFETY: A field or key write reply carries no value.
					return (await gate.runUnit({ ...NON_INPUT, ...unit, target: pinned, submit })) as Result<
						never,
						DriverError
					>;
				},
				async settle() {
					await hold('settle');
					return Result.ok();
				}
			}
		});
		const turn = { session: 'turn', order: 1 };
		(await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
		const dispatch = session.dispatch(
			BROWSER_TOOL_IDS.act,
			{ steps: [{ action: 'fill', fields, submit: true }], screenshot: 'none' },
			{ sessionId: turn.session }
		);
		await entered.promise;
		const sent = writes;
		const taking = session.host.take('person wants control', session.host.current().owner.claim);
		await setImmediate();
		resume.resolve();
		expect((await taking).isOk()).toBe(true);
		const complete = form === 'Atomic' ? 1 : fields.length + 1;
		expect([form, takenAt, (await dispatch).unwrap(), sent, writes]).toEqual([
			form,
			takenAt,
			{ _tag: 'Done', output },
			takenAt === 'write' ? 1 : complete,
			takenAt === 'write' ? 1 : complete
		]);
		expect((await session.close()).isOk()).toBe(true);
	}
});

test('a view-only reveal has no physical effect unless its outcome is uncertain', function () {
	const reveal = { stepIndex: 0, op: 'reveal', deadlineMs: 1, units: { _tag: 'ViewOnly' } } as const;
	expect(hasNoPhysicalEffects({ _tag: 'Applied', ...reveal })).toBe(true);
	expect(hasNoPhysicalEffects({ _tag: 'Prepared', ...reveal })).toBe(true);
	expect(hasNoPhysicalEffects({ _tag: 'SubmittedUncertain', ...reveal })).toBe(false);
});

test('projects each batch line once into the partial output, joined as before', async function () {
	freezeClock();
	const f = fixture();
	const projected = vi.spyOn(f.privacy, 'projectTextSafe');
	const waits = [wait];
	for (let index = 1; index < 15; index += 1) {
		waits.push(wait);
	}
	const reply = await f.run(act(wait, ...waits));
	const lines = Array.from({ length: 16 }, (_, index) => `[${index}] wait: ${timedReply(0)}`);
	expect(resultText(reply).output).toContain(lines.join('\n'));
	expect(f.job.writeGate.progress().partialOutput).toBe(lines.join('\n'));
	const seen = projected.mock.calls.flatMap(([, text]) => (text.startsWith('[0] wait:') ? [text] : []));
	expect(seen).toEqual([lines[0]]);
});

test('redacts the whole find context before it clips the snippet, so no part of a secret shows', async function () {
	const secret = 'SamplePrivateValue';
	const text = `${'x'.repeat(60)} needle ${'y'.repeat(55)}${secret}${' tail'.repeat(30)}`;
	const f = fixture({
		page: {
			evaluate: evaluator(function findInPage() {
				return Result.ok({
					count: 1,
					matches: [{ text, at: 61, pct: 5, visible: true, x: 10, y: 12 }],
					scrolled: false
				});
			})
		}
	});
	f.privacy.registerPrivate(secret);
	const { output } = resultText(await f.run({ _tag: 'ReadFind', query: 'needle', scroll: 'NoScroll' }));
	const shown = `${'x'.repeat(60)} needle ${'y'.repeat(55)}[private] tail t…`;
	expect(shown).toHaveLength(140);
	expect(output).toContain(`- @5% visible (10,12): ${JSON.stringify(shown)}`);
	expect(output).not.toContain('Sample');
});

test.each(['a rejected path', 'a stale ref', 'a failed assignment', 'an applied upload'] as const)(
	'discards the staged files exactly when the upload is not applied: %s',
	async function (outcome) {
		const discarded = vi.fn();
		const f = fixture({
			page: {
				async stageUploads() {
					return Result.ok({
						_tag: 'LocalPaths',
						files: [{ name: 'a.csv', mimeType: 'text/csv', byteCount: 1, stagedPath: '/staged/0/a.csv' }]
					});
				},
				async discardUploads(files, failed) {
					discarded(files._tag);
					return failed;
				},
				async resolveRef() {
					return Result.ok({ _tag: 'Unavailable', reason: 'StaleOrChanged' });
				},
				async applyUpload() {
					return outcome === 'a failed assignment'
						? Result.err(new RefusedError({ message: 'The chooser changed.' }))
						: Result.ok();
				}
			}
		});
		const sourcePaths = outcome === 'a rejected path' ? ['a.csv', 4] : ['a.csv'];
		const upload: RawActInput =
			outcome === 'a stale ref'
				? { action: 'upload', ref: 'r1e1', sourcePaths }
				: { action: 'upload', x: 1, y: 2, sourcePaths };
		const command = resolveToolPlan(f.options)
			.decode('browser_act', { steps: [upload] })
			.unwrap();
		await f.run(command);
		expect(discarded.mock.calls).toEqual(outcome === 'an applied upload' ? [] : [['LocalPaths']]);
	}
);

test.each([
	['replaced', 'Script stopped at call #1\nPage state unavailable.'],
	['kept', 'Script stopped at call #1']
])(
	'a script reply says the page state is unavailable only when its final capture loses a %s document',
	async function (fate, output) {
		const reply = { output: 'Script stopped at call #1', factInserts: [] };
		let current = document;
		const f = fixture({
			page: {
				witness: () => readySlot(current),
				async capture() {
					current = fate === 'replaced' ? fixtureDocument(2) : current;
					return Result.err(pageChangedError());
				}
			},
			script: {
				async runScript({ shared, job }) {
					return shared.captureFinal(job, 'None', reply, {
						_tag: 'Fallback',
						value: { _tag: 'Reply', reply }
					});
				}
			}
		});
		const result = await f.run({ _tag: 'Script', code: '', screenshot: 'None' });
		expect(resultText(result).output).toBe(output);
	}
);
