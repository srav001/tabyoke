import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

import type { Result } from 'better-result';

import type { SecretContext } from '../../src/core/config.ts';
import type { DoneReply, PromptReply, SessionReply } from '../../src/core/control.ts';
import type { BrowserError, CommandCause, CommandProgress } from '../../src/core/errors.ts';
import { jpegDimensions } from '../../src/core/format.ts';
import type { JsonRecord } from '../../src/core/format.ts';
import type { JournalEvent } from '../../src/core/privacy.ts';
import { STALE_MESSAGE } from '../../src/core/session-machine.ts';
import type { SessionCounters } from '../../src/core/session-machine.ts';
import type { SettleJournalRecord } from '../../src/core/settle.ts';
import type { FixtureEvent } from './fixture-lifetime.ts';
import { assertExactIds } from './manifest.ts';
import type { ManifestRow, Outcome } from './manifest.ts';
import { defineNative } from './native.ts';
import { definePage } from './page.ts';
import { definePure } from './pure.ts';
import {
	executeScenario,
	runRefsDeltaSuite,
	runRegressionsSuite,
	runSettleSuite,
	runShadowAxSuite,
	runTextFirstBuilderCompletion,
	runTextFirstMain
} from './scenarios.ts';

type NativeLifetime = 'Main' | 'Builder' | 'AppNative';
export type Tool = 'act' | 'read' | 'script' | 'complete';

export type Image =
	| { readonly _tag: 'NotExposed' }
	| {
			readonly _tag: 'Image';
			readonly bytes: number;
			readonly dimensions: { readonly width: number; readonly height: number };
	  };

interface CommandMetadata {
	readonly counters: SessionCounters;
	readonly browserMs: number;
	readonly journal: readonly Pick<JournalEvent, 'type' | 'details'>[];
	readonly settle: readonly SettleJournalRecord[];
	readonly fixtureEvents: readonly FixtureEvent[];
	readonly resolverCalls: readonly SecretContext[];
}

type SpecialExpectation =
	| { readonly _tag: 'Prompt'; readonly type: 'alert' | 'confirm' | 'prompt'; readonly message: string }
	| { readonly _tag: 'TurnEnded' }
	| { readonly _tag: 'Reported'; readonly prefix: string }
	| { readonly _tag: 'Refused'; readonly message: string };
export type ReplyExpectation = Exclude<SpecialExpectation, { readonly _tag: 'Refused' }>;
type CommandExpectation =
	| SpecialExpectation
	| { readonly _tag: 'Actions' | 'Script' | 'Complete' }
	| { readonly _tag: 'Read'; readonly event: string };

export type CommandOptions = {
	readonly measured?: boolean;
	readonly expectation?: ReplyExpectation | undefined;
	readonly expectedResolverCalls?: readonly SecretContext[];
};
type InvokeOptions = Omit<CommandOptions, 'expectation'> & { readonly expectation?: CommandExpectation | undefined };

export type ScenarioReply = (Omit<DoneReply, 'screenshot'> | PromptReply) & CommandMetadata & { readonly image: Image };

export type ScenarioTools = {
	readonly command: (tool: Tool, input: JsonRecord, options?: CommandOptions) => Promise<ScenarioReply>;
	readonly refuse: (tool: Tool, input: JsonRecord, message: string) => Promise<CommandReceipt>;
	readonly getEvents: () => readonly FixtureEvent[];
};
export type Check = (id: string, verify: (tools: ScenarioTools) => Promise<string>) => void;

type CapturedCause = { readonly _tag: CommandCause['_tag']; readonly message: string };
type CapturedCleanup = { readonly _tag: 'None' } | { readonly _tag: 'Failed'; readonly message: string };
type CapturedError =
	| CapturedCause
	| {
			readonly _tag: 'CommandFailed';
			readonly message: string;
			readonly cause: CapturedCause;
			readonly progress: CommandProgress;
			readonly cleanup: CapturedCleanup;
	  };

export type Observation =
	| { readonly _tag: 'Failure'; readonly error: CapturedError }
	| { readonly _tag: 'Success'; readonly reply: Omit<DoneReply, 'screenshot'> | PromptReply; readonly image: Image };

interface CommandReceipt extends CommandMetadata {
	readonly observed: Observation;
}

export interface CallCapture extends CommandReceipt {
	readonly callIndex: number;
	readonly tool: Tool;
	readonly rawInput: JsonRecord;
	readonly measured: boolean;
	readonly expectation: CommandExpectation;
}

export interface ScenarioContext {
	resetFixture(): Promise<void>;
	dispatch(tool: Tool, input: JsonRecord): Promise<CommandReceipt>;
}

interface PageContext extends ScenarioContext {
	recoverPageViewer(): Promise<void>;
}

export interface Execution {
	readonly outcome: Outcome;
	readonly calls: readonly CallCapture[];
}

export interface PureExecution {
	readonly outcome: Outcome;
}

type NativeDefinition = {
	readonly id: string;
	readonly lifetime: NativeLifetime;
	run(ctx: ScenarioContext): Promise<Execution>;
};
type PageDefinition = {
	readonly id: string;
	readonly lifetime: 'Page' | 'AppPage';
	run(ctx: PageContext): Promise<Execution>;
};
type PureDefinition = { readonly id: string; readonly lifetime: 'Pure'; run(): Promise<PureExecution> };
type Definition = NativeDefinition | PageDefinition | PureDefinition;

type Planned = { readonly row: ManifestRow };
export type NativeFixture = NativeDefinition & Planned;
export type PureFixture = PureDefinition & Planned;
export type Fixture = NativeFixture | (PageDefinition & Planned) | PureFixture;

const profiles = { Main: 'A', Builder: 'B', AppNative: 'A', Page: 'C', AppPage: 'C', Pure: 'Pure' };
const readEvents = {
	text: 'text_read',
	observe: 'observe',
	find: 'find',
	tabs: 'tabs_read',
	downloads: 'downloads_read',
	clipboard: 'clipboard_read'
} as const;
type ReadInput =
	| { readonly mode: keyof typeof readEvents }
	| { readonly mode: 'diagnostics'; readonly source: 'all' | 'browser' | 'network' };
const noResolvers = Object.freeze([]);
const actionDone = 'Browser-use action completed.';
const waitDone =
	/^(Waited \d+ ms\. Actions auto-settle; timed waits only pace polling\. If still loading, use "gone" or "text"\.|Text (showed|was gone) after \d+\.\d s\.|A dialog opened; stopped waiting\.)$/;

const completions = Object.freeze({
	act: Object.freeze({ _tag: 'Actions' }),
	script: Object.freeze({ _tag: 'Script' }),
	complete: Object.freeze({ _tag: 'Complete' })
});

function completion(tool: Tool, input: JsonRecord): CommandExpectation {
	if (tool !== 'read') {
		return completions[tool];
	}
	// SAFETY: A registered read input names its mode or source.
	const read = input as ReadInput;
	const event =
		read.mode !== 'diagnostics'
			? readEvents[read.mode]
			: read.source === 'all'
				? 'diagnostics_read'
				: (`${read.source}_errors_read` as const);
	return { _tag: 'Read', event };
}

export function captureImage(screenshot: string | undefined): Image {
	if (typeof screenshot !== 'string') {
		return { _tag: 'NotExposed' };
	}
	const bytes = Buffer.from(screenshot, 'base64');
	return { _tag: 'Image', dimensions: jpegDimensions(bytes).unwrap(), bytes: bytes.length };
}

export function actionSteps(rawInput: JsonRecord) {
	// SAFETY: Only registered `act` input reaches here.
	return rawInput.steps as readonly { readonly action: string }[];
}

function checkCommand({ expectation, observed, rawInput, journal }: CallCapture) {
	if (observed._tag === 'Failure') {
		const { error } = observed;
		const cause = error._tag === 'CommandFailed' ? error.cause : error;
		assert(
			expectation._tag === 'Refused' &&
				error._tag === 'CommandFailed' &&
				cause._tag === 'Refused' &&
				cause.message === expectation.message,
			`Unexpected SDK failure: ${error._tag}/${cause._tag}: ${cause.message}`
		);
		assert.equal(error.progress.completedSteps, 0, 'Refusal completed writes');
		assert.equal(error.progress.currentUnit._tag, 'Idle', 'Refusal did not leave idle progress');
		assert.equal(error.cleanup._tag, 'None', 'Refusal cleanup did not succeed');
		return;
	}
	const { reply, image } = observed;
	assert.equal(typeof reply.output, 'string', 'Invalid SDK reply');
	if (rawInput.screenshot === 'none') {
		assert.equal(image._tag, 'NotExposed', 'Text-only operation exposed an image');
	}
	const lines = reply.output.split('\n');
	const [head = '', ...body] = lines;
	if (expectation._tag === 'Prompt') {
		assert.equal(reply._tag, 'Prompt', 'Expected a browser prompt');
		const dialog = JSON.parse(body.join('\n'));
		assert.equal(dialog.type, expectation.type, 'Wrong browser prompt type');
		assert.equal(dialog.message, expectation.message, 'Wrong browser prompt message');
		return;
	}
	assert.equal(reply._tag, 'Done', 'Unexpected SDK reply: ' + head);
	switch (expectation._tag) {
		case 'Actions': {
			const steps = actionSteps(rawInput);
			for (const [i, { action }] of steps.entries()) {
				const prefix = steps.length === 1 ? '' : `[${i}] ${action}: `;
				const line = lines[i] ?? '';
				const ok =
					action === 'wait'
						? line.startsWith(prefix) && waitDone.test(line.slice(prefix.length))
						: line === prefix + actionDone;
				assert(ok, `Action did not complete requested step ${i}: ${line}`);
			}
			return;
		}
		case 'Read':
			assert(
				journal.some(({ type }) => type === expectation.event),
				'Read did not execute: ' + expectation.event
			);
			return;
		case 'Script':
			assert.match(head, /^Script ok \(\d+ calls?, \d+\.\d{2}s\)$/, 'Script did not complete');
			return;
		case 'Complete':
			assert.equal(head, 'Browser-use result submitted.', 'Completion did not submit');
			return;
		case 'TurnEnded':
			assert.equal(reply.output, STALE_MESSAGE, 'Expected ended-turn reply');
			return;
		case 'Reported':
			assert(head.startsWith(expectation.prefix), 'Wrong failure report: ' + head);
			return;
		case 'Refused':
			assert.fail('Expected an SDK refusal; received: ' + head);
	}
}

async function runBrowser(
	id: string,
	ctx: ScenarioContext,
	verify: (tools: ScenarioTools) => Promise<Outcome>
): Promise<Execution> {
	const calls: CallCapture[] = [];
	let fixtureEvents: readonly FixtureEvent[] = [];

	async function invoke(
		tool: Tool,
		rawInput: JsonRecord,
		{
			measured = true,
			expectation = completion(tool, rawInput),
			expectedResolverCalls = noResolvers
		}: InvokeOptions
	) {
		try {
			const receipt = await ctx.dispatch(tool, rawInput);
			const call = { ...receipt, callIndex: calls.length, tool, rawInput, measured, expectation };
			calls.push(call);
			checkCommand(call);
			assert.deepEqual(receipt.resolverCalls, expectedResolverCalls, 'Unexpected credential resolver activity');
			assert(
				isDeepStrictEqual(receipt.fixtureEvents.slice(0, fixtureEvents.length), fixtureEvents),
				'Fixture events are not cumulative'
			);
			fixtureEvents = receipt.fixtureEvents;
			return receipt;
		} catch (error) {
			throw new Error(`${tool} call #${calls.length}: ${String(error)}`, { cause: error });
		}
	}

	try {
		await ctx.resetFixture();
		const outcome = await verify({
			async command(tool, input, options = {}) {
				const { observed, ...metadata } = await invoke(tool, input, options);
				assert(observed._tag === 'Success', 'A refused command has no reply');
				return { ...observed.reply, image: observed.image, ...metadata };
			},
			refuse(tool, input, message) {
				return invoke(tool, input, { expectation: { _tag: 'Refused', message } });
			},
			getEvents: () => fixtureEvents
		});
		return { outcome, calls };
	} catch (error) {
		return { outcome: { id, pass: false, error: String(error) }, calls };
	}
}

function captureError(error: BrowserError): CapturedError {
	if (error._tag !== 'CommandFailed') {
		return { _tag: error._tag, message: error.message };
	}
	const { _tag, message, cause, progress, cleanup } = error;
	return {
		_tag,
		message,
		cause: { _tag: cause._tag, message: cause.message },
		progress,
		cleanup: cleanup._tag === 'None' ? cleanup : { _tag: 'Failed', message: cleanup.error.message }
	};
}

export function captureResult(result: Result<SessionReply, BrowserError>): Observation {
	if (result.isErr()) {
		return { _tag: 'Failure', error: captureError(result.error) };
	}
	const { screenshot, ...reply }: SessionReply & { readonly screenshot?: string } = result.value;
	return { _tag: 'Success', reply, image: captureImage(screenshot) };
}

export function createRegistry(manifest: readonly ManifestRow[]): ReadonlyMap<string, Fixture> {
	const definitions = new Map<string, Definition>();

	function register(definition: Definition) {
		assert(!definitions.has(definition.id), 'Duplicate fixture: ' + definition.id);
		definitions.set(definition.id, definition);
	}

	function bindSuite(lifetime: NativeLifetime) {
		return function define(id: string, verify: Parameters<typeof executeScenario>[3]) {
			register({
				id,
				lifetime,
				run: (ctx) => runBrowser(id, ctx, (tools) => executeScenario(tools, id, { _tag: 'Native' }, verify))
			});
		};
	}

	function bindApp(lifetime: 'AppNative' | 'AppPage', define: (check: Check) => void) {
		define((id, verify) => {
			register({
				id,
				lifetime,
				run: (ctx: ScenarioContext) =>
					runBrowser(id, ctx, async (tools) => ({ id, pass: true, detail: await verify(tools) }))
			});
		});
	}

	const main = bindSuite('Main');
	runTextFirstMain(main);
	runSettleSuite(main);
	runRefsDeltaSuite(main);
	runShadowAxSuite(main, 'native');
	runRegressionsSuite(main);
	runTextFirstBuilderCompletion(bindSuite('Builder'));
	runShadowAxSuite((id, verify) => {
		register({
			id,
			lifetime: 'Page',
			run: (ctx) =>
				runBrowser(id, ctx, (tools) =>
					executeScenario(tools, id, { _tag: 'Page', recover: () => ctx.recoverPageViewer() }, verify)
				)
		});
	}, 'page');
	bindApp('AppNative', defineNative);
	bindApp('AppPage', definePage);
	definePure((id, verify) => {
		register({
			id,
			lifetime: 'Pure',
			async run() {
				try {
					verify();
					return { outcome: { id, pass: true, detail: 'Core assertions completed' } };
				} catch (error) {
					return { outcome: { id, pass: false, error: String(error) } };
				}
			}
		});
	});

	assertExactIds(
		manifest.map(({ fixture }) => fixture),
		[...definitions.keys()]
	);
	const fixtures = new Map<string, Fixture>();
	for (const row of manifest) {
		const definition = definitions.get(row.fixture);
		assert(
			definition && row.profile === profiles[definition.lifetime],
			'Wrong manifest profile for fixture: ' + row.fixture
		);
		fixtures.set(row.fixture, Object.freeze({ ...definition, row }));
	}
	return fixtures;
}
