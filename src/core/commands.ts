import { createHash } from 'node:crypto';

import { Result } from 'better-result';

import type {
	DownloadEntry,
	DownloadLookupMode,
	DownloadView,
	DownloadViewState,
	PointerOutcome
} from '../shared/browser-semantics.ts';
import { formatDownloadsReply } from '../shared/browser-semantics.ts';
import type { PrepareEvidenceInput, ResolvedSessionPolicy } from './config.ts';
import {
	BROWSER_MAX_CONTENT_OUTPUT_BYTES,
	BROWSER_MAX_VIEWPORT_PIXELS,
	DIAGNOSTIC_BUDGET_BYTES,
	DRAG_STEPS,
	PILOT_UNOPENED_ITEM_MAX,
	SETTLE_ACTION_BUDGET_MS,
	SNAPSHOT_LIMIT,
	WRITE_LONG_DEADLINE_MS,
	WRITE_ORDINARY_DEADLINE_MS
} from './constants.ts';
import type {
	AppTargetHost,
	CommandExecutor,
	CommandReply,
	ExecutionKind,
	CommandJobRuntime,
	JobRuntime,
	ObservedReply,
	StepCompletion
} from './control.ts';
import type {
	DiagnosticSource,
	DriverDiagnostic,
	DriverFieldIdentity,
	EvaluatorArgs,
	EvaluatorOp,
	FindInPageResult,
	PhysicalReply,
	Point,
	PreparedForm,
	WriteTarget,
	WriteUnitMetadata
} from './driver.ts';
import type {
	BrowserError,
	CleanupAttachment,
	CleanupFailedError,
	CleanupStepFailure,
	CommandCause,
	CommandProgress,
	RefusedError,
	UnitProgress
} from './errors.ts';
import {
	attachmentOf,
	callHost,
	cleanupFailures,
	cleanupOf,
	commandCause,
	extractCleanupFailure,
	finishFailure,
	finishOperation,
	refusedError,
	STOPPED_LOAD_NOTICE
} from './errors.ts';
import type { BrowserText, JsonRecord, TextProjector } from './format.ts';
import { coordinatesFor, joinBrowserText, projectBrowserText, redactBoundedText, toBase64 } from './format.ts';
import type { PageFunctionResult } from './page-functions.ts';
import type {
	AdaptiveObservation,
	DeliveryMode,
	DirectPointerAction,
	NavigationIntent,
	PageController
} from './page.ts';
import { approvedAppOrigin } from './page.ts';
import type { JournalPublisher, PrivacyVault } from './privacy.ts';
import type { DocumentIdentity, PromptDecision, PromptMode } from './session-machine.ts';
import { STALE_MESSAGE } from './session-machine.ts';
import type { SettlePolicy, StepSettle } from './settle.ts';
import { NAVIGATION_SETTLE_POLICY, settleBudgetForStep } from './settle.ts';
import type { WaitCancel } from './signal.ts';
import { asSignal, checkCancel, signalOf } from './signal.ts';
import type {
	ActStep,
	ActCommand,
	ClipChoice,
	CompleteCommand,
	Command,
	FillField,
	FillTarget,
	PointTarget,
	ReadCommand,
	Resolution,
	RegionTarget,
	ScreenshotMode,
	ScriptCommand,
	SelectorTarget,
	SpatialTarget
} from './tool-schema.ts';
import {
	decodeResolvedText,
	NO_MORE_STEPS,
	SECRET_ERROR,
	SESSION_MODE_SOLO_ERROR,
	SNAPSHOT_ERROR,
	summaryError,
	UNOPENED_ERROR
} from './tool-schema.ts';

export type PresentedCommandReply = Exclude<CommandReply, { readonly _tag: 'Prepared' | 'Ask' }>;

type FinalFallback =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Fallback'; readonly value: Extract<CommandReply, { readonly _tag: 'Reply' | 'Report' }> };

export interface StepContext {
	readonly stepIndex: number;
	readonly resolve: 'Strict' | 'AllowDirectRebind';
	readonly nonFinal: 'Yes' | 'No';
	readonly policy: SettlePolicy;
	readonly nextPrompt: PromptMode;
}

type StepReport = { readonly _tag: 'Report'; readonly reply: BrowserText };

export type ResolvedPoint = { readonly _tag: 'Resolved'; readonly point: Point } | StepReport;

type FormTarget = PointTarget | SelectorTarget;
type VerifiedTarget = {
	readonly document: DocumentIdentity;
	readonly origin: string;
	readonly ref: string;
	readonly epoch: number;
};
type VerifiedRef = VerifiedTarget & { readonly _tag: 'VerifiedRef' };

export type PreparedFormTarget =
	| FormTarget
	| (VerifiedTarget & { readonly _tag: 'VerifiedField'; readonly field: DriverFieldIdentity });

export type FormPreparationTarget = FormTarget | VerifiedRef;

export interface PreparedFormField {
	readonly target: FormPreparationTarget;
	readonly value: string;
}

type PreparedFillField = { readonly target: FillField['target'] | VerifiedRef; readonly value: string };

export type SourceLiteralResult = { readonly _tag: 'NotFound' } | { readonly _tag: 'Found'; readonly value: string };

interface DiagnosticPage {
	readonly entries: readonly DriverDiagnostic['entry'][];
	readonly omittedCount: number;
}

export interface DiagnosticsReadBundle {
	readonly data: DiagnosticPage | { readonly browser: DiagnosticPage; readonly network: DiagnosticPage };
	readonly reply: Extract<CommandReply, { readonly _tag: 'Diagnostics' }>;
}

export interface DownloadsReadBundle {
	readonly entries: readonly DownloadEntry[];
	readonly output: string;
}

export interface ClipboardReadBundle {
	readonly data: {
		readonly text: string;
		readonly characterCount: number;
		readonly byteCount: number;
		readonly sha256: string;
		readonly contentTruncated: boolean;
	};
	readonly reply: Extract<CommandReply, { readonly _tag: 'Reply' }>;
}

type ActionOutcome =
	| { readonly _tag: 'Completed'; readonly reply: BrowserText; readonly settle: 'Done' | 'Owed' }
	| StepReport
	| { readonly _tag: 'Terminal'; readonly error: CommandCause };

export type StepOutcome = ActionOutcome | { readonly _tag: 'NextPrompt' };
type ActionStep = Exclude<ActStep, { readonly _tag: 'ActDialog' }>;
type CommandWriteRequest = Parameters<PageController['submitMutation']>[1];

type PublicTab = { readonly index: number; readonly active: boolean; readonly title: string; readonly url: string };

export interface CommandScriptSharedOps {
	prepareStep(command: ActStep, job: JobRuntime, cancel: WaitCancel): Promise<Result<SettlePolicy, BrowserError>>;
	runStep(
		command: ActionStep,
		context: StepContext,
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<ActionOutcome, BrowserError>>;
	observe(job: JobRuntime, cancel: WaitCancel): Promise<Result<AdaptiveObservation, BrowserError>>;
	runFind(
		query: string,
		scroll: 'Scroll' | 'NoScroll',
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<FindInPageResult, BrowserError>>;
	runReadText(
		doc: DocumentIdentity,
		target: RegionTarget,
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<
		Result<
			{ readonly found: 'Yes' | 'No'; readonly truncated: 'Yes' | 'No'; readonly redacted: string },
			BrowserError
		>
	>;
	readDiagnostics(
		source: 'all' | 'browser' | 'network',
		job: JobRuntime
	): Promise<Result<DiagnosticsReadBundle, BrowserError>>;
	readDownloads(
		mode: DownloadLookupMode,
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<DownloadsReadBundle, BrowserError>>;
	readTabs(
		requireNonEmpty: 'Yes' | 'No',
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<readonly PublicTab[], BrowserError>>;
	readClipboard(job: JobRuntime, cancel: WaitCancel): Promise<Result<ClipboardReadBundle, BrowserError>>;
	captureFinal(
		job: JobRuntime,
		screenshotMode: ScreenshotMode,
		text: BrowserText,
		fallback: FinalFallback
	): Promise<Result<PresentedCommandReply, BrowserError>>;
}

export interface ScriptCommandRunner {
	runScript(params: {
		readonly command: ScriptCommand;
		readonly job: JobRuntime;
		readonly shared: CommandScriptSharedOps;
	}): Promise<Result<PresentedCommandReply, BrowserError>>;
}

export const REF_MESSAGES = Object.freeze({
	StaleOrChanged: 'Ref unavailable or changed. Check the latest screen.',
	Disabled: 'Control disabled. Check what must happen first.',
	Obscured: 'Target covered or off-screen. Wait or scroll, then check again.',
	OutcomeUnknown: 'Click outcome unknown. Verify the result before any retry.'
} as const);

const ESCAPE_NAMES = 'bfnrtv0';
const ESCAPE_VALUES = '\b\f\n\r\t\v\0';
const ESCAPES = /\\(?:x([\da-fA-F]{2})|u(?:\{([\da-fA-F]{1,6})\}|([\da-fA-F]{4}))|(0(?!\d)|[^\dxu]))|\\/g;
const SOURCE_TOKEN =
	/((?:\s+|^#![^\r\n\u2028\u2029]*|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/)*)("(?:\\(?:\r\n|[\s\S])|[^"\\\r\n])*"|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n])*'|[$_\p{ID_Start}][$\p{ID_Continue}\u200c\u200d]*|\S|$)/uy;
const TEMPLATE_TOKEN = /\\[\s\S]|\$\{|[`$]|[^`\\$]+/y;
const REGEX_TOKEN =
	/\/(?:\\[^\r\n\u2028\u2029]|\[(?:\\[^\r\n\u2028\u2029]|[^\r\n\u2028\u2029\\\]])*\]|[^/\\[\r\n\u2028\u2029])+\/[a-z]*/iy;
const VALUE_TAIL = /\s*(?:process\.env\.[A-Za-z0-9_]+\s*\?\?\s*)?(["'])((?:\\[^\r\n]|(?!\1)[^\\\r\n])*)\1/y;
const DECLARATIONS = new Set(['const', 'let', 'var']);
const REGEX_AFTER = new Set(['=', '(', '[', '{', ':', ',', ';', 'return']);
const LINE_BREAK = /[\r\n\u2028\u2029]/;
const CONTINUATION = /^(?:[-.([+*/%<>=&|^?:,`]|in\b|instanceof\b)/;
const NOT_FOUND = { _tag: 'NotFound' } as const;

function decodeLiteral(source: string, at: number): SourceLiteralResult {
	VALUE_TAIL.lastIndex = at;
	const raw = VALUE_TAIL.exec(source)?.[2];
	if (raw === undefined) {
		return NOT_FOUND;
	}
	SOURCE_TOKEN.lastIndex = VALUE_TAIL.lastIndex;
	const [, trivia = '', next = ''] = SOURCE_TOKEN.exec(source) ?? [];
	if (next !== '' && next !== ';' && (!LINE_BREAK.test(trivia) || CONTINUATION.test(next))) {
		return NOT_FOUND;
	}
	const decoded = Result.try(() =>
		raw.replace(
			ESCAPES,
			function substituteEscape(_match, byte?: string, point?: string, unit?: string, char?: string) {
				return char === undefined
					? String.fromCodePoint(Number.parseInt(byte ?? point ?? unit ?? '', 16))
					: ESCAPE_VALUES.charAt(ESCAPE_NAMES.indexOf(char)) || char;
			}
		)
	);
	return decoded.isOk() ? { _tag: 'Found', value: decoded.value } : NOT_FOUND;
}

export function extractSourceConstantLiteral(source: string, name: string): SourceLiteralResult {
	if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) {
		return NOT_FOUND;
	}
	const assignment = new RegExp('\\s+' + name + '\\s*=', 'y');
	const stack: string[] = [];
	let at = 0;
	let prior = ';';
	while (at < source.length) {
		const top = stack[stack.length - 1];
		const lexer = top === '`' ? TEMPLATE_TOKEN : SOURCE_TOKEN;
		lexer.lastIndex = at;
		const match = lexer.exec(source);
		if (!match) {
			return NOT_FOUND;
		}
		at = lexer.lastIndex;
		if (top === '`') {
			if (match[0] === '`') {
				stack.pop();
			} else if (match[0] === '${') {
				stack.push('}');
			}
			continue;
		}
		const [, trivia, token] = match;
		if (trivia === undefined || !token) {
			return NOT_FOUND;
		}
		if (
			stack.length === 0 &&
			DECLARATIONS.has(token) &&
			prior !== '.' &&
			(prior === ';' || prior === '}' || prior === 'export' || LINE_BREAK.test(trivia))
		) {
			assignment.lastIndex = at;
			if (assignment.test(source)) {
				return decodeLiteral(source, assignment.lastIndex);
			}
		}
		switch (token) {
			case '/':
				REGEX_TOKEN.lastIndex = at - 1;
				if (source[at] === '*' || !REGEX_AFTER.has(prior) || !REGEX_TOKEN.test(source)) {
					return NOT_FOUND;
				}
				at = REGEX_TOKEN.lastIndex;
				break;
			case '(':
			case '[':
			case '{':
			case '`':
				stack.push(token === '(' ? ')' : token === '[' ? ']' : token === '{' ? '}' : token);
				break;
			case ')':
			case ']':
			case '}':
				if (stack.pop() !== token) {
					return NOT_FOUND;
				}
				break;
			case '"':
			case "'":
			case '<':
				return NOT_FOUND;
		}
		prior = token;
	}
	return NOT_FOUND;
}

function diagnosticSuffix<A extends DriverDiagnostic['entry']>(entries: readonly A[]) {
	let start = entries.length;
	let bytes = 0;

	function expand(budget: number): void {
		while (start > 0) {
			const entryBytes = Buffer.byteLength(JSON.stringify(entries[start - 1])) + Number(start < entries.length);
			if (bytes + entryBytes > budget) {
				break;
			}
			bytes += entryBytes;
			start--;
		}
	}

	return {
		expand,
		slice() {
			return { entries: entries.slice(start), omittedCount: start, bytes };
		}
	};
}

export function sliceDiagnostics<A extends DriverDiagnostic['entry']>(entries: readonly A[], budget: number) {
	const suffix = diagnosticSuffix(entries);
	suffix.expand(budget);
	return suffix.slice();
}

export function observationText(sample: AdaptiveObservation, mode: 'Heading' | 'Content'): BrowserText {
	const { screenshot, document } = sample;
	let prefix = '';
	if (screenshot._tag === 'Omitted') {
		if (screenshot.reason === 'Unchanged') {
			prefix = 'Screenshot unchanged; prior image is current.\n';
		}
	} else if (screenshot.clip !== undefined) {
		const { x, y, width, height } = screenshot.clip;
		const { width: vw, height: vh } = document.viewport;
		prefix = `Clipped screenshot: ${width} × ${height} at (${x}, ${y}) of ${vw} × ${vh} viewport. Use full-viewport pixel coordinates from the top-left.\n`;
	} else {
		prefix = coordinatesFor(screenshot.imageSize) + '\n';
	}
	const header = prefix + sample.state;
	return {
		output: header + (mode === 'Content' ? (sample.text ?? '') : ''),
		factInserts: sample.facts._tag === 'Sample' ? [{ at: header.length, sample: sample.facts.value }] : []
	};
}

export function presentAdaptive(text: BrowserText, sample: AdaptiveObservation): ObservedReply {
	const { screenshot, document, publication } = sample;
	const reply = joinBrowserText([text, observationText(sample, 'Content')], '\n');
	const base = { document, publication, reply, url: document.url };
	return screenshot._tag === 'Omitted'
		? { _tag: 'TextObserved', ...base }
		: { _tag: 'Observed', ...base, bytes: screenshot.bytes, screenshotBase64: toBase64(screenshot.bytes) };
}

const NAVIGATION_POLICY_STEPS = new Set<ActStep['_tag']>([
	'ActNavigate',
	'ActBack',
	'ActForward',
	'ActReload',
	'ActViewport',
	'ActMedia',
	'ActClipboardAccess',
	'ActTabSwitch'
]);
const DIAGNOSTIC_EMPTY = {
	all: 'No browser or network errors were captured since the previous read.',
	browser: 'No browser console or uncaught page errors were captured since the previous read.',
	network: 'No failed requests or HTTP error responses were captured since the previous read.'
};
const CURRENT_SCREEN = { output: 'Current browser screenshot.', factInserts: [] };
const COMPLETED = completedWith('Browser-use action completed.');
const UNSETTLED = completedWith('Browser-use action completed.', 'Owed');

function completedWith(output: string, settle: 'Done' | 'Owed' = 'Done') {
	return { _tag: 'Completed', reply: browserText(output), settle } as const;
}
const NEXT_PROMPT = 'Another user prompt opened.';
const NONE = { _tag: 'None' } as const;
const SINGLE = { _tag: 'Single' } as const;
const VIEW_ONLY = { _tag: 'ViewOnly' } as const;
const SCROLL_EDGE_BUDGET_MS = 5_000;
const SCROLL_EDGE_MAX_ROUNDS = 10;
const SCROLL_EXPIRED_MESSAGE = 'The scroll time limit elapsed.';
const FILL_RESOLVE_CONCURRENCY = 4;

function browserText(output: string): BrowserText {
	return { output, factInserts: [] };
}

function plainReply(reply: BrowserText): Extract<CommandReply, { readonly _tag: 'Reply' }> {
	return { _tag: 'Reply', reply };
}

function reportReply(reply: BrowserText): Extract<CommandReply, { readonly _tag: 'Report' }> {
	return { _tag: 'Report', reply, observation: { _tag: 'None' } };
}

function clipSnippet(text: string, index: number, length: number) {
	const max = 140;
	if (text.length <= max) {
		return text;
	}
	const pad = Math.max(0, Math.floor((max - length - 2) / 2));
	let start = Math.max(0, index - pad);
	const end = Math.min(text.length, start + max - 2);
	if (end === text.length) {
		start = Math.max(0, end - (max - 2));
	}
	const prefix = start > 0 ? '…' : '';
	const suffix = end < text.length ? '…' : '';
	const budget = max - prefix.length - suffix.length;
	return (
		prefix +
		text
			.slice(start, start + budget)
			.trim()
			.toWellFormed() +
		suffix
	);
}

function batchLine(index: number, label: string, body: BrowserText): BrowserText {
	return joinBrowserText([browserText('[' + index + '] ' + label + ': '), body], '');
}

export function isSettledBeforeUnload(
	error: BrowserError,
	unit: CommandProgress['currentUnit'],
	cleanup: CleanupAttachment
): boolean {
	const cause = commandCause(error);
	return (
		(unit._tag === 'Applied' || unit._tag === 'Prepared') &&
		cleanup._tag === 'None' &&
		extractCleanupFailure(error)._tag === 'None' &&
		cause._tag === 'Refused' &&
		/ERR_ABORTED|cancelled/i.test(cause.message)
	);
}

export function hasNoPhysicalEffects(unit: CommandProgress['currentUnit']): boolean {
	return (
		unit._tag === 'Idle' ||
		(unit._tag === 'Applied' && unit.units._tag === 'ViewOnly') ||
		(unit._tag === 'Prepared' && (unit.units._tag !== 'Multi' || unit.units.applied === 0))
	);
}

function batchRole(command: ActStep | Extract<Command, { _tag: 'InvalidArguments' }>): 'Dialog' | 'Invalid' | 'Action' {
	return command._tag === 'ActDialog' ? 'Dialog' : command._tag === 'InvalidArguments' ? 'Invalid' : 'Action';
}

function stepFailure(error: CommandCause, job: JobRuntime): ActionOutcome {
	if (
		job.progress() !== 'ended' &&
		job.writeGate.cleanupAttachment()._tag === 'None' &&
		(error._tag === 'PageChanged' ||
			(hasNoPhysicalEffects(job.writeGate.progress().currentUnit) &&
				(error._tag === 'Refused' ||
					error._tag === 'InvalidArguments' ||
					error._tag === 'UnsupportedCapability')))
	) {
		return { _tag: 'Report', reply: browserText(error.message) };
	}
	return { _tag: 'Terminal', error };
}

export function writeUnitMetadata(
	op: string,
	stepIndex = 0,
	deadlineMs = WRITE_ORDINARY_DEADLINE_MS,
	units: UnitProgress = SINGLE
): WriteUnitMetadata {
	return { stepIndex, op, units, deadlineMs };
}

function actionSettle(context: StepContext): StepSettle {
	return { _tag: context.nonFinal === 'Yes' ? 'Micro' : 'Action', policy: context.policy };
}

function operationSignal(job: JobRuntime, cancel: WaitCancel): AbortSignal {
	return signalOf(cancel, job.writeGate.signal);
}

function scopeOperation(job: JobRuntime, request: WaitCancel) {
	const gate = job.writeGate.withCancel(request);
	return { job, gate, cancel: asSignal(gate.signal) };
}
type Operation = ReturnType<typeof scopeOperation>;

async function withPreparation<A>(
	operation: AbortSignal,
	work: (signal: AbortSignal) => Promise<Result<A, BrowserError>>
): Promise<Result<A, BrowserError>> {
	const owner = new AbortController();
	const signal = AbortSignal.any([operation, owner.signal]);
	try {
		const active = checkCancel(asSignal(signal), 'Write');
		return active.isErr() ? active : await work(signal);
	} finally {
		owner.abort();
	}
}

function maskDownloadState(projector: TextProjector, state: DownloadViewState): DownloadViewState {
	switch (state._tag) {
		case 'Failed':
			return { ...state, error: projector.projectError(state.error) };
		case 'Cancelled':
			return { ...state, reason: projector.redact(state.reason) };
		case 'Completed': {
			const { content } = state;
			return content._tag === 'Binary'
				? state
				: {
						...state,
						content: {
							...content,
							text: projector.redact(content.text, Infinity, content.truncated ? 'Prefix' : 'Exact')
						}
					};
		}
		case 'Capturing':
			return state;
	}
}

// EDGE_CASE: A secret can be registered after the rows were read, so they are masked again here.
export function serializeDownloads(
	projector: TextProjector,
	mode: DownloadLookupMode,
	items: readonly DownloadView[]
): Result<DownloadsReadBundle, RefusedError> {
	return formatDownloadsReply({
		mode,
		items: items.map((item) => ({
			...item,
			suggestedFilename: projector.redact(item.suggestedFilename),
			state: maskDownloadState(projector, item.state)
		}))
	}).mapError((error) => refusedError(projector.project(error.message), error));
}

export function canCapture(job: JobRuntime): boolean {
	return job.progress() === 'continue' && job.prompted() === 'Unprompted' && job.openPrompt()._tag === 'None';
}

export function createCommandExecutor(deps: {
	readonly policy: ResolvedSessionPolicy;
	readonly page: PageController;
	readonly privacy: PrivacyVault;
	readonly textProjector: TextProjector;
	readonly journal: JournalPublisher;
	readonly appTarget: Pick<AppTargetHost, 'current'>;
	readonly scriptRunner:
		| { readonly _tag: 'Disabled' }
		| { readonly _tag: 'Enabled'; readonly runner: ScriptCommandRunner };
}): CommandExecutor {
	const { page, privacy, journal, textProjector, policy } = deps;
	let productSeq = 0;

	async function prepareStep(
		command: ActStep,
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<SettlePolicy, BrowserError>> {
		const current = job.checkCurrent();
		if (current.isErr()) {
			return current;
		}
		const active = checkCancel(asSignal(operationSignal(job, cancel)), 'Read');
		if (active.isErr()) {
			return active;
		}
		return NAVIGATION_POLICY_STEPS.has(command._tag) ||
			(command._tag === 'ActWait' && command.until._tag === 'Time')
			? Result.ok(NAVIGATION_SETTLE_POLICY)
			: await page.actionPolicy(cancel);
	}

	function settleStep(mode: StepSettle, job: JobRuntime, cancel: WaitCancel): Promise<Result<void, BrowserError>> {
		const budget = settleBudgetForStep(mode);
		return budget._tag === 'Skip'
			? Promise.resolve(Result.ok())
			: page.settle(budget.limitMs, budget.policy, budget.profile, cancel, job.job.attribution);
	}

	function blockRef(details: JsonRecord, reason: keyof typeof REF_MESSAGES, job: JobRuntime): StepReport {
		journal.append('ref_refused', { ...details, reason }, job.job.attribution);
		return { _tag: 'Report', reply: browserText(REF_MESSAGES[reason]) };
	}

	async function resolvePoint(
		document: DocumentIdentity,
		target: SpatialTarget,
		mode: StepContext['resolve'],
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<ResolvedPoint, BrowserError>> {
		if (target._tag === 'Point') {
			return Result.ok({ _tag: 'Resolved', point: { x: target.x, y: target.y } });
		}
		return (await page.resolveRef(document.generation, target.ref, mode, cancel)).map(function resolved(found) {
			return found._tag === 'Unavailable'
				? blockRef({ ref: target.ref }, found.reason, job)
				: { _tag: 'Resolved', point: { x: found.x, y: found.y } };
		});
	}

	async function act(
		event: string,
		details: JsonRecord,
		settle: StepSettle,
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<Extract<ActionOutcome, { readonly _tag: 'Completed' }>, BrowserError>> {
		const charged = job.chargeAction();
		if (charged.isErr()) {
			return charged;
		}
		journal.append(event, { actionCount: charged.value, ...details }, job.job.attribution);
		return (await settleStep(settle, job, cancel)).map(() => (settle._tag === 'None' ? UNSETTLED : COMPLETED));
	}

	function writeDispatch({ job, cancel }: Operation, event: 'Write' | 'Filling' = 'Write') {
		return checkCancel(cancel, 'Write').andThen(() => job.dispatch({ _tag: event }));
	}

	function submitWrite<R extends CommandWriteRequest>(
		request: R,
		unit: WriteUnitMetadata,
		operation: Operation
	): Promise<Result<PhysicalReply<R>, BrowserError>> {
		return Result.gen(async function* () {
			const document = yield* Result.await(page.document(operation.cancel));
			const target = yield* page.resolveWriteTarget(document);
			yield* writeDispatch(operation);
			return await page.submitMutation(target, request, operation.gate, unit);
		});
	}

	function captureObserve(
		job: JobRuntime,
		screenshotMode: ScreenshotMode,
		clip: ClipChoice,
		delivery: DeliveryMode,
		cancel: WaitCancel
	): Promise<Result<AdaptiveObservation, BrowserError>> {
		return page.capture(
			{
				_tag: 'Observe',
				screenshotMode,
				clip,
				delivery,
				deliveryStack: job.deliveryStack,
				outline: delivery._tag === 'ItemsOnly' ? 'Omit' : 'Auto',
				refs: delivery._tag === 'ItemsOnly' ? 'ItemsOnly' : 'Auto'
			},
			cancel
		);
	}

	function observe(job: JobRuntime, cancel: WaitCancel): Promise<Result<AdaptiveObservation, BrowserError>> {
		return captureObserve(job, 'None', NONE, { _tag: 'ItemsOnly', job: job.job }, cancel);
	}

	async function captureFinal(
		job: JobRuntime,
		screenshotMode: ScreenshotMode,
		text: BrowserText,
		fallback: FinalFallback,
		cancel: WaitCancel = NONE
	): Promise<Result<PresentedCommandReply, BrowserError>> {
		const started = page.witness();
		const owner = new AbortController();
		const external = operationSignal(job, cancel);
		const displaced = job.awaitDisplacement(asSignal(owner.signal)).then(function onDisplaced(result) {
			return result.andThen(() => Result.err(refusedError(STALE_MESSAGE)));
		});
		const capture = captureObserve(
			job,
			screenshotMode,
			NONE,
			{ _tag: 'Command', recipient: job.job },
			asSignal(AbortSignal.any([external, owner.signal]))
		);
		const captured = await Promise.race([capture, displaced]).finally(() => owner.abort());
		const physical = await capture;
		await displaced;
		if (physical.isErr() && extractCleanupFailure(physical.error)._tag === 'Failed') {
			return physical;
		}
		const active = checkCancel(asSignal(external), 'Read');
		if (active.isErr()) {
			return active;
		}
		if (captured.isErr()) {
			if (fallback._tag === 'None' || captured.error._tag === 'Stopped') {
				return captured;
			}
			const current = page.witness();
			const replaced =
				started._tag === 'Ready' &&
				!(current._tag === 'Ready' && current.document.generation === started.document.generation);
			if (captured.error._tag !== 'PageChanged' || fallback.value._tag === 'Report' || !replaced) {
				return Result.ok(fallback.value);
			}
			const reply = joinBrowserText([fallback.value.reply, browserText('Page state unavailable.')], '\n');
			return Result.ok({ ...fallback.value, reply });
		}
		const value = presentAdaptive(text, captured.value);
		return Result.ok(
			fallback._tag === 'Fallback' && fallback.value._tag === 'Report'
				? { ...fallback.value, observation: { _tag: 'Observed', value } }
				: value
		);
	}

	function evaluateWrite<K extends EvaluatorOp>(
		document: DocumentIdentity,
		op: K,
		args: EvaluatorArgs<K>,
		unit: WriteUnitMetadata,
		operation: Operation
	): Promise<Result<PageFunctionResult<K>, BrowserError>> {
		const marked = writeDispatch(operation);
		return marked.isErr()
			? Promise.resolve(marked)
			: page.evaluate(document, op, args, { _tag: 'Write', gate: operation.gate, unit });
	}

	async function revealFirst(
		document: DocumentIdentity,
		target: FillTarget,
		context: StepContext,
		operation: Operation
	): Promise<Result<void, BrowserError>> {
		if (target._tag !== 'Ref') {
			return Result.ok();
		}
		const published = page.publishedRefEpoch(document, target.ref);
		if (published._tag === 'Missing') {
			return Result.ok();
		}
		const revealed = await evaluateWrite(
			document,
			'revealRef',
			[{ ref: target.ref, epoch: published.epoch }],
			writeUnitMetadata('reveal', context.stepIndex, WRITE_ORDINARY_DEADLINE_MS, VIEW_ONLY),
			operation
		);
		return revealed.isOk() && revealed.value._tag === 'Revealed'
			? await settleStep({ _tag: 'Micro', policy: context.policy }, operation.job, operation.cancel)
			: revealed.map(() => undefined);
	}

	function runNavigate(
		intent: NavigationIntent,
		context: StepContext,
		operation: Operation
	): Promise<Result<ActionOutcome, BrowserError>> {
		const { job, cancel } = operation;
		return Result.gen(async function* () {
			const event =
				intent._tag === 'History' ? intent.direction : intent._tag === 'Reload' ? 'reload' : 'navigate';
			yield* writeDispatch(operation);
			const moved = yield* Result.await(
				page.navigate(
					intent,
					operation.gate,
					writeUnitMetadata(event, context.stepIndex, WRITE_LONG_DEADLINE_MS),
					job.job.attribution
				)
			);
			return await act(event, { url: moved.document.url }, { _tag: 'Navigation' }, job, cancel);
		});
	}

	async function runScrollEdge(
		edge: 'top' | 'bottom',
		context: StepContext,
		operation: Operation
	): Promise<Result<ActionOutcome, BrowserError>> {
		const deadline = Date.now() + SCROLL_EDGE_BUDGET_MS;
		function remaining(): number {
			return Math.max(0, deadline - Date.now());
		}
		const clock = new AbortController();
		const timer = setTimeout(function expire() {
			clock.abort(SCROLL_EXPIRED_MESSAGE);
		}, remaining());
		const {
			job,
			cancel,
			gate: { signal: external }
		} = operation;
		const bound = asSignal(AbortSignal.any([external, clock.signal]));
		function expired(error: BrowserError): boolean {
			return (
				error._tag === 'Aborted' && error.cleanup._tag === 'None' && clock.signal.aborted && !external.aborted
			);
		}
		let state: { readonly _tag: 'Pending' } | { readonly _tag: 'Dispatched'; readonly height: number } = {
			_tag: 'Pending'
		};
		try {
			const document = await page.document(bound);
			if (document.isErr()) {
				return expired(document.error) ? Result.err(refusedError(SCROLL_EXPIRED_MESSAGE)) : document;
			}
			for (
				let round = 0;
				round < SCROLL_EDGE_MAX_ROUNDS && remaining() > 0 && job.progress() === 'continue';
				round++
			) {
				const selected = round === 0 ? Result.ok(context.policy) : await page.actionPolicy(bound);
				if (selected.isErr()) {
					if (expired(selected.error)) {
						break;
					}
					return selected;
				}
				const left = remaining();
				if (left === 0) {
					break;
				}
				const previous: number = state._tag === 'Dispatched' ? state.height : 0;
				const unit = writeUnitMetadata('scroll_to_' + edge, context.stepIndex, left, {
					_tag: 'Multi',
					applied: round,
					total: SCROLL_EDGE_MAX_ROUNDS
				});
				const scrolled = await evaluateWrite(document.value, 'pageDigest', [edge], unit, operation);
				if (scrolled.isErr()) {
					return scrolled;
				}
				state = { _tag: 'Dispatched', height: Math.max(scrolled.value.height, previous) };
				const settleLeft = remaining();
				if (
					scrolled.value.height <= previous ||
					round + 1 === SCROLL_EDGE_MAX_ROUNDS ||
					job.progress() !== 'continue' ||
					settleLeft === 0
				) {
					break;
				}
				const settled = await page.settle(
					Math.min(SETTLE_ACTION_BUDGET_MS, settleLeft),
					selected.value,
					'Action',
					bound,
					job.job.attribution
				);
				if (settled.isErr()) {
					if (expired(settled.error)) {
						break;
					}
					return settled;
				}
			}
			const active = checkCancel(asSignal(external), 'Write');
			if (active.isErr()) {
				return active;
			}
			return state._tag === 'Pending'
				? Result.err(refusedError(SCROLL_EXPIRED_MESSAGE))
				: await act('scroll_to_' + edge, { height: state.height }, NONE, job, cancel);
		} finally {
			clearTimeout(timer);
		}
	}

	function runDialog(
		decision: PromptDecision,
		context: StepContext,
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<StepOutcome, BrowserError>> {
		return Result.gen(async function* () {
			yield* checkCancel(cancel, 'Write');
			const resolved = yield* Result.await(job.answer(decision, context.nextPrompt));
			if (resolved._tag === 'Opened') {
				return Result.ok<StepOutcome>(
					context.nextPrompt === 'ExpectDialog' ? COMPLETED : { _tag: 'NextPrompt' }
				);
			}
			if (job.progress() === 'continue') {
				yield* Result.await(settleStep(actionSettle(context), job, cancel));
			}
			return Result.ok<StepOutcome>(
				resolved._tag === 'Report' ? { _tag: 'Report', reply: resolved.reply } : COMPLETED
			);
		});
	}

	function runUpload(
		command: Extract<ActStep, { readonly _tag: 'ActUpload' }>,
		context: StepContext,
		operation: Operation
	): Promise<Result<ActionOutcome, BrowserError>> {
		const { job, gate, cancel } = operation;
		return Result.gen(async function* () {
			const document = yield* Result.await(page.document(cancel));
			const target = yield* page.resolveWriteTarget(document);
			const files = yield* Result.await(
				withPreparation(gate.signal, function stage(signal) {
					return page.stageUploads(command.sourcePaths.items, signal);
				})
			);
			const applied = await Result.gen(async function* () {
				if (command.sourcePaths.end._tag === 'Rejected') {
					return Result.err(refusedError(command.sourcePaths.end.message));
				}
				yield* Result.await(revealFirst(document, command.target, context, operation));
				const point = yield* Result.await(resolvePoint(document, command.target, context.resolve, job, cancel));
				if (point._tag === 'Report') {
					return Result.ok(point);
				}
				yield* writeDispatch(operation);
				yield* Result.await(
					page.applyUpload(
						target,
						point.point,
						files,
						gate,
						writeUnitMetadata('upload_file', context.stepIndex, WRITE_LONG_DEADLINE_MS)
					)
				);
				return Result.ok(point);
			});
			if (applied.isErr()) {
				return await page.discardUploads(files, Result.err<ActionOutcome, BrowserError>(applied.error));
			}
			const point = applied.value;
			if (point._tag === 'Report') {
				return await page.discardUploads(files, Result.ok<ActionOutcome, BrowserError>(point));
			}
			let totalBytes = 0;
			for (const file of files.files) {
				totalBytes += file.byteCount;
			}
			return await act(
				'upload_file',
				{ ...point.point, fileCount: files.files.length, totalBytes },
				actionSettle(context),
				job,
				cancel
			);
		});
	}

	async function resolveSingleFieldValue(
		field: FillField,
		document: DocumentIdentity,
		signal: AbortSignal
	): Promise<Result<PreparedFillField, BrowserError>> {
		const { target, value } = field;
		if (value._tag === 'Plain') {
			return Result.ok({ target, value: value.text });
		}
		let preparedTarget: PreparedFillField['target'] = target;
		let resolved: Result<string, RefusedError>;
		if (value._tag === 'SourceConstant') {
			const constants = policy.sourceConstants;
			if (constants._tag === 'Disabled') {
				return Result.err(refusedError('Source constants are not enabled for this session.'));
			}
			resolved = await callHost(function resolveConstant() {
				return constants.resolveSourceConstant(value.sourcePath, value.name, signal);
			});
		} else {
			if (target._tag !== 'Ref') {
				return Result.err(
					refusedError(
						'Saved app credentials require a verified app field ref (never focused or coordinate fill).'
					)
				);
			}
			const actual = approvedAppOrigin(deps.appTarget.current(), document.url);
			if (actual._tag !== 'HttpOrigin') {
				return Result.err(refusedError('Saved app credentials cannot be used on external websites.'));
			}
			const { origin } = actual;
			const epoch = page.publishedRefEpoch(document, target.ref);
			if (epoch._tag === 'Missing') {
				return Result.err(refusedError(REF_MESSAGES.StaleOrChanged));
			}
			const { secret } = value;
			const credentials = policy.credentials;
			if (secret === 'Invalid') {
				return Result.err(refusedError(SECRET_ERROR));
			}
			if (credentials._tag === 'Disabled') {
				return Result.err(
					refusedError(
						secret === 'new_password'
							? 'This session cannot create an account.'
							: 'No saved sign-in is available.'
					)
				);
			}
			preparedTarget = { _tag: 'VerifiedRef', document, origin, ref: target.ref, epoch: epoch.epoch };
			resolved = await callHost(function resolveCredential() {
				return credentials.resolveSecret({ secret, origin, ref: target.ref }, signal);
			});
		}
		if (resolved.isOk()) {
			privacy.registerPrivate(resolved.value);
		}
		const active = checkCancel(asSignal(signal), 'Write');
		if (active.isErr()) {
			return active;
		}
		if (resolved.isErr()) {
			return resolved;
		}
		return decodeResolvedText(resolved.value)
			.mapError(refusedError)
			.map(function validated(text) {
				return { target: preparedTarget, value: text };
			});
	}

	async function prepareFillValues(
		fields: Resolution<FillField>,
		document: DocumentIdentity,
		signal: AbortSignal
	): Promise<Result<readonly PreparedFillField[], BrowserError>> {
		const values: PreparedFillField[] = [];
		for (let start = 0; start < fields.items.length; start += FILL_RESOLVE_CONCURRENCY) {
			const batch = [];
			for (const field of fields.items.slice(start, start + FILL_RESOLVE_CONCURRENCY)) {
				batch.push(resolveSingleFieldValue(field, document, signal));
			}
			for (const ready of await Promise.all(batch)) {
				if (ready.isErr()) {
					return ready;
				}
				values.push(ready.value);
			}
		}
		return fields.end._tag === 'Rejected' ? Result.err(refusedError(fields.end.message)) : Result.ok(values);
	}

	function submitForm(
		form: PreparedForm,
		target: WriteTarget,
		command: Extract<ActStep, { readonly _tag: 'ActFill' }>,
		context: StepContext,
		operation: Operation
	): Promise<Result<void, BrowserError>> {
		function stoppedFilling(error: BrowserError): BrowserError {
			return error._tag === 'Refused' && error.message === STALE_MESSAGE && operation.job.progress() === 'ended'
				? refusedError('The turn ended, so the rest of the form was not filled.', error)
				: error;
		}
		return Result.gen(async function* () {
			yield* writeDispatch(operation, 'Filling').mapError(stoppedFilling);
			const filled =
				form._tag === 'Atomic'
					? await page.submitForm(
							form.write(command.submit === 'Submit'),
							operation.gate,
							writeUnitMetadata('fill', context.stepIndex, WRITE_LONG_DEADLINE_MS)
						)
					: await submitUnits(
							target,
							form.fields.map((field) => ({ _tag: 'Field', field }) as const),
							command,
							context,
							operation
						);
			yield* filled.mapError(stoppedFilling);
			return writeDispatch(operation);
		});
	}

	function submitUnits(
		target: WriteTarget,
		requests: readonly CommandWriteRequest[],
		command: Extract<ActStep, { readonly _tag: 'ActFill' }>,
		context: StepContext,
		operation: Operation
	): Promise<Result<void, BrowserError>> {
		return Result.gen(async function* () {
			const total = requests.length;
			for (const [applied, request] of requests.entries()) {
				yield* Result.await(
					page.submitMutation(
						target,
						request,
						operation.gate,
						writeUnitMetadata('fill', context.stepIndex, WRITE_LONG_DEADLINE_MS, {
							_tag: 'Multi',
							applied,
							total
						})
					)
				);
			}
			if (command.submit === 'Submit') {
				yield* Result.await(
					page.submitMutation(
						target,
						{ _tag: 'Keyboard', action: 'Press', text: 'Enter' },
						operation.gate,
						writeUnitMetadata('fill_submit', context.stepIndex, WRITE_LONG_DEADLINE_MS, {
							_tag: 'Multi',
							applied: total,
							total
						})
					)
				);
			}
			return Result.ok();
		});
	}

	function runFill(
		command: Extract<ActStep, { readonly _tag: 'ActFill' }>,
		context: StepContext,
		operation: Operation
	): Promise<Result<ActionOutcome, BrowserError>> {
		const { job, gate, cancel } = operation;
		const settle: StepSettle = { _tag: command.submit === 'Submit' ? 'Action' : 'Micro', policy: context.policy };
		return Result.gen(async function* () {
			const document = yield* Result.await(page.document(cancel));
			const pinned = yield* page.resolveWriteTarget(document);
			const values = yield* Result.await(
				withPreparation(gate.signal, function prepare(signal) {
					return prepareFillValues(command.fields, document, signal);
				})
			);
			for (const { target } of command.fields.items.slice(0, 1)) {
				yield* Result.await(revealFirst(document, target, context, operation));
			}
			const fields: PreparedFormField[] = [];
			for (const field of values) {
				const { target } = field;
				if (target._tag === 'Focused') {
					yield* writeDispatch(operation);
					const typed = { _tag: 'Keyboard', action: 'Type', text: field.value } as const;
					yield* Result.await(submitUnits(pinned, [typed], command, context, operation));
					return await act(
						'fill',
						{ fieldCount: 1, focused: true, submitted: command.submit === 'Submit' },
						settle,
						job,
						cancel
					);
				}
				if (target._tag !== 'Ref') {
					fields.push({ ...field, target });
					continue;
				}
				const resolved = yield* Result.await(resolvePoint(document, target, context.resolve, job, cancel));
				if (resolved._tag === 'Report') {
					return Result.ok(resolved);
				}
				fields.push({ ...field, target: { _tag: 'Point', ...resolved.point } });
			}
			const form = yield* Result.await(
				withPreparation(gate.signal, function prepare(signal) {
					return page.prepareForm(
						pinned,
						command.forms === 'Planning' ? 'Strict' : 'Fallback',
						fields,
						signal
					);
				})
			);
			let result: Result<void, BrowserError>;
			let cleanup: Result<void, CleanupFailedError>;
			try {
				result = await submitForm(form, pinned, command, context, operation);
			} finally {
				cleanup = await form.dispose();
			}
			if (cleanup.isErr()) {
				return finishOperation(
					result.map(() => COMPLETED),
					job.writeGate.progress(),
					attachmentOf(cleanup)
				);
			}
			yield* result;
			return await act(
				'fill',
				{ fieldCount: fields.length, submitted: command.submit === 'Submit' },
				settle,
				job,
				cancel
			);
		});
	}

	function runStep(
		command: ActStep,
		context: StepContext,
		job: JobRuntime,
		request: WaitCancel
	): Promise<Result<StepOutcome, BrowserError>> {
		return command._tag === 'ActDialog'
			? runDialog(command.decision, context, job, asSignal(operationSignal(job, request)))
			: runActionStep(command, context, job, request);
	}

	function runActionStep(
		command: ActionStep,
		context: StepContext,
		job: JobRuntime,
		request: WaitCancel
	): Promise<Result<ActionOutcome, BrowserError>> {
		const operation = scopeOperation(job, request);
		const { gate, cancel } = operation;
		const local = actionSettle(context);
		const micro = { _tag: 'Micro', policy: context.policy } as const;
		function record(event: string, details: JsonRecord, settle: StepSettle = local) {
			return act(event, details, settle, job, cancel);
		}
		function resolve(document: DocumentIdentity, target: SpatialTarget) {
			return resolvePoint(document, target, context.resolve, job, cancel);
		}
		async function pointer(
			outcome: Result<PointerOutcome, BrowserError>,
			event: string,
			details: JsonRecord,
			settle: StepSettle = local
		): Promise<Result<ActionOutcome, BrowserError>> {
			if (outcome.isErr()) {
				return outcome;
			}
			switch (outcome.value._tag) {
				case 'BlockedBeforeInput':
					return Result.ok(blockRef(details, outcome.value.reason, job));
				case 'OutcomeUnknown':
					return Result.ok(blockRef(details, outcome.value._tag, job));
				case 'Activated':
					return record(event, details, settle);
			}
		}
		// EDGE_CASE: An input can start a navigation, which holds the renderer's reply until answered or stopped.
		function write(request: CommandWriteRequest, event: string, details: JsonRecord, settle: StepSettle = NONE) {
			return Result.gen(async function* () {
				const unit = writeUnitMetadata(event, context.stepIndex, WRITE_LONG_DEADLINE_MS);
				yield* Result.await(submitWrite(request, unit, operation));
				return await record(event, details, settle);
			});
		}
		return Result.gen(async function* () {
			switch (command._tag) {
				case 'ActNavigate':
					return await runNavigate({ _tag: 'Address', url: command.url }, context, operation);
				case 'ActReload':
					return await runNavigate({ _tag: 'Reload' }, context, operation);
				case 'ActBack':
				case 'ActForward':
					return await runNavigate(
						{ _tag: 'History', direction: command._tag === 'ActBack' ? 'back' : 'forward' },
						context,
						operation
					);
				case 'ActWait': {
					const { until } = command;
					yield* writeDispatch(operation);
					if (until._tag === 'Time') {
						const { milliseconds } = until;
						const started = performance.now();
						yield* Result.await(page.waitForChange(milliseconds, cancel, job.job.attribution));
						const elapsed = Math.round(performance.now() - started);
						return (await record('wait', { until: until._tag, milliseconds }, NONE)).map(({ settle }) =>
							completedWith(
								`Waited ${elapsed} ms. Actions auto-settle; timed waits only pace polling. If still loading, use "gone" or "text".`,
								settle
							)
						);
					}
					const waited = yield* Result.await(page.waitForText(until, cancel));
					if (waited._tag === 'Dialog') {
						return (await record('wait', { until: until._tag }, NONE)).map(({ settle }) =>
							completedWith('A dialog opened; stopped waiting.', settle)
						);
					}
					const { waitedMs } = waited;
					// PERF: A condition that already held changed nothing since the previous step settled.
					return (
						await record('wait', { until: until._tag, waitedMs }, waited._tag === 'Already' ? NONE : local)
					).map(({ settle }) =>
						completedWith(
							`Text ${until._tag === 'Shown' ? 'showed' : 'was gone'} after ${(waitedMs / 1_000).toFixed(1)} s.`,
							settle
						)
					);
				}
				case 'ActScrollEdge':
					return await runScrollEdge(command.edge, context, operation);
				case 'ActClick':
				case 'ActHover': {
					const document = yield* Result.await(page.document(cancel));
					const pinned = yield* page.resolveWriteTarget(document);
					const target = command.target;
					yield* Result.await(revealFirst(document, target, context, operation));
					if (
						command._tag === 'ActClick' &&
						target._tag === 'Ref' &&
						command.button === 'left' &&
						command.count === 1
					) {
						const epoch = page.publishedRefEpoch(document, target.ref);
						if (epoch._tag === 'Missing') {
							return Result.ok(blockRef({ ref: target.ref }, 'StaleOrChanged', job));
						}
						const expectedPublication = yield* page.currentDriverPublication();
						yield* writeDispatch(operation);
						const outcome = await page.checkedClickRef(
							pinned,
							{
								unit: writeUnitMetadata('click', context.stepIndex, WRITE_LONG_DEADLINE_MS),
								ref: target.ref,
								epoch: epoch.epoch,
								resolve: context.resolve,
								expectedPublication
							},
							gate
						);
						return await pointer(outcome, 'click', { ref: target.ref });
					}
					const resolved = yield* Result.await(resolve(document, target));
					if (resolved._tag === 'Report') {
						return Result.ok(resolved);
					}
					const { point } = resolved;
					const details: JsonRecord = target._tag === 'Ref' ? { ref: target.ref } : { ...point };
					const [event, action, extra, settle]: [string, DirectPointerAction, JsonRecord, StepSettle] =
						command._tag === 'ActClick'
							? [
									'click',
									{
										_tag: 'Click',
										target: point,
										button: command.button,
										count: command.count,
										modifiers: 0
									},
									{ button: command.button, count: command.count },
									local
								]
							: ['hover', { _tag: 'Move', ...point, modifiers: 0 }, {}, micro];
					yield* writeDispatch(operation);
					const outcome = await page.submitMutation(
						pinned,
						{ _tag: 'Pointer', action },
						gate,
						writeUnitMetadata(event, context.stepIndex, WRITE_LONG_DEADLINE_MS)
					);
					return await pointer(outcome, event, { ...details, ...extra }, settle);
				}
				case 'ActDrag': {
					const document = yield* Result.await(page.document(cancel));
					const target = yield* page.resolveWriteTarget(document);
					yield* Result.await(revealFirst(document, command.from, context, operation));
					const start = yield* Result.await(resolve(document, command.from));
					if (start._tag === 'Report') {
						return Result.ok(start);
					}
					const end = yield* Result.await(resolve(document, command.to));
					if (end._tag === 'Report') {
						return Result.ok(end);
					}
					const from = start.point;
					const to = end.point;
					const moves = Array.from({ length: DRAG_STEPS }, function move(_, index) {
						return {
							x: from.x + ((to.x - from.x) * (index + 1)) / DRAG_STEPS,
							y: from.y + ((to.y - from.y) * (index + 1)) / DRAG_STEPS
						};
					});
					yield* writeDispatch(operation);
					yield* Result.await(
						page.submitMutation(
							target,
							{ _tag: 'Drag', start: from, moves },
							gate,
							writeUnitMetadata('drag', context.stepIndex, WRITE_LONG_DEADLINE_MS, {
								_tag: 'Multi',
								applied: 0,
								total: DRAG_STEPS
							})
						)
					);
					return await record('drag', { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y }, micro);
				}
				case 'ActScroll': {
					const { deltaX, deltaY, target } = command;
					const document = yield* Result.await(page.document(cancel));
					const unit = writeUnitMetadata('scroll', context.stepIndex);
					const details = { deltaX, deltaY };
					if (target._tag === 'Ref') {
						const ref = target.ref;
						const epoch = page.publishedRefEpoch(document, ref);
						if (epoch._tag === 'Missing') {
							return Result.ok(blockRef({ ref, ...details }, 'StaleOrChanged', job));
						}
						const scrolled = yield* Result.await(
							evaluateWrite(
								document,
								'scrollTarget',
								[{ ref, epoch: epoch.epoch }, deltaX, deltaY, context.resolve],
								unit,
								operation
							)
						);
						return scrolled._tag === 'Scrolled'
							? await record('scroll', { ref, ...details })
							: Result.ok(blockRef({ ref, ...details }, 'StaleOrChanged', job));
					}
					const pinned = yield* page.resolveWriteTarget(document);
					yield* writeDispatch(operation);
					const outcome = await page.submitMutation(
						pinned,
						{ _tag: 'Pointer', action: { _tag: 'Wheel', dx: deltaX, dy: deltaY, modifiers: 0 } },
						gate,
						unit
					);
					return await pointer(outcome, 'scroll', details);
				}
				case 'ActFill':
					return await runFill(command, context, operation);
				case 'ActKeypress':
					return await write({ _tag: 'Keyboard', action: 'Press', text: command.key }, 'keypress', {}, local);
				case 'ActUpload':
					return await runUpload(command, context, operation);
				case 'ActTabSwitch': {
					const { index } = command;
					const url = yield* Result.await(
						submitWrite(
							{ _tag: 'Tab', index },
							writeUnitMetadata('switch_tab', context.stepIndex),
							operation
						)
					);
					return await record('switch_tab', { index, url }, NONE);
				}
				case 'ActViewport': {
					const { width, height } = command;
					if (width * height > BROWSER_MAX_VIEWPORT_PIXELS) {
						return Result.err(
							refusedError('Viewport pixel area must not exceed ' + BROWSER_MAX_VIEWPORT_PIXELS + '.')
						);
					}
					const viewport = { width, height };
					return await write({ _tag: 'Resize', viewport }, 'set_viewport', viewport);
				}
				case 'ActMedia': {
					const { colorScheme, reducedMotion } = command;
					const options = { colorScheme, reducedMotion };
					return await write({ _tag: 'Media', options }, 'set_media', options);
				}
				case 'ActClipboardAccess':
					return await write({ _tag: 'ClipboardAccess', state: command.state }, 'set_clipboard_access', {
						state: command.state
					});
				case 'ActSessionMode':
					return Result.err(refusedError(SESSION_MODE_SOLO_ERROR));
			}
		});
	}

	function readClipboard(job: JobRuntime, cancel: WaitCancel): Promise<Result<ClipboardReadBundle, BrowserError>> {
		return Result.gen(async function* () {
			const doc = yield* Result.await(page.document(cancel));
			const raw = yield* Result.await(page.readClipboard(doc.generation, cancel));
			const shown = Buffer.from(privacy.redact(raw));
			const fields = {
				characterCount: raw.length,
				byteCount: Buffer.byteLength(raw),
				sha256: createHash('sha256').update(raw).digest('hex'),
				contentTruncated: shown.length > BROWSER_MAX_CONTENT_OUTPUT_BYTES
			};
			journal.append('clipboard_read', fields, job.job.attribution);
			const text = new TextDecoder().decode(shown.subarray(0, BROWSER_MAX_CONTENT_OUTPUT_BYTES), {
				stream: fields.contentTruncated
			});
			const data = { text, ...fields };
			return Result.ok({ data, reply: plainReply(browserText(JSON.stringify(data))) });
		});
	}

	async function readDiagnostics(
		source: 'all' | DiagnosticSource,
		job: JobRuntime
	): Promise<Result<DiagnosticsReadBundle, BrowserError>> {
		function pack({ entries, omittedCount }: ReturnType<typeof sliceDiagnostics>): DiagnosticPage {
			return { entries, omittedCount };
		}
		if (source !== 'all') {
			const sample = page.sampleDiagnostics(source);
			journal.append(source + '_errors_read', { errorCount: sample.entries.length }, job.job.attribution);
			const data = pack(sliceDiagnostics(sample.entries, DIAGNOSTIC_BUDGET_BYTES));
			const reply = browserText(sample.entries.length === 0 ? DIAGNOSTIC_EMPTY[source] : JSON.stringify(data));
			return Result.ok({ data, reply: { _tag: 'Diagnostics', reply, prefix: sample.prefix } });
		}

		const browser = page.sampleDiagnostics('browser');
		const network = page.sampleDiagnostics('network');
		journal.append(
			'diagnostics_read',
			{ browserCount: browser.entries.length, networkCount: network.entries.length },
			job.job.attribution
		);
		const half = Math.floor(DIAGNOSTIC_BUDGET_BYTES / 2);
		const b = diagnosticSuffix(browser.entries);
		const n = diagnosticSuffix(network.entries);
		b.expand(half);
		n.expand(half);
		const browserHalf = b.slice();
		const networkHalf = n.slice();
		if (browserHalf.omittedCount > 0 && networkHalf.omittedCount === 0) {
			b.expand(DIAGNOSTIC_BUDGET_BYTES - networkHalf.bytes);
		} else if (networkHalf.omittedCount > 0 && browserHalf.omittedCount === 0) {
			n.expand(DIAGNOSTIC_BUDGET_BYTES - browserHalf.bytes);
		}
		const data = { browser: pack(b.slice()), network: pack(n.slice()) };
		const reply = browserText(
			browser.entries.length + network.entries.length === 0 ? DIAGNOSTIC_EMPTY.all : JSON.stringify(data)
		);
		return Result.ok({
			data,
			reply: { _tag: 'Diagnostics', reply, prefix: [...browser.prefix, ...network.prefix] }
		});
	}

	async function loadDownloads(
		mode: DownloadLookupMode,
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<readonly DownloadView[], BrowserError>> {
		return (await page.downloads(mode, cancel)).map(function record({ items, total }) {
			if (mode._tag === 'ListAll' || items.length > 0) {
				journal.append(
					'downloads_read',
					{ downloadCount: total, downloadId: mode._tag === 'Single' ? mode.downloadId : null },
					job.job.attribution
				);
			}
			return items;
		});
	}

	async function readDownloads(
		mode: DownloadLookupMode,
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<DownloadsReadBundle, BrowserError>> {
		return (await loadDownloads(mode, job, cancel)).andThen((items) =>
			serializeDownloads(textProjector, mode, items)
		);
	}

	function runFind(
		query: string,
		scroll: 'Scroll' | 'NoScroll',
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<FindInPageResult, BrowserError>> {
		return Result.gen(async function* () {
			const document = yield* Result.await(page.document(cancel));
			function read() {
				return page.evaluate(document, 'findInPage', [{ query, scroll: false }], { _tag: 'Read', cancel });
			}
			let found: PageFunctionResult<'findInPage'>;
			if (scroll === 'Scroll') {
				const selected = yield* Result.await(page.actionPolicy(cancel));
				const lookup = job.execution();
				const index = lookup._tag === 'Present' && lookup.value._tag === 'Script' ? lookup.value.calls - 1 : 0;
				found = yield* Result.await(
					evaluateWrite(
						document,
						'findInPage',
						[{ query, scroll: true, measure: false }],
						writeUnitMetadata('find', index),
						scopeOperation(job, cancel)
					)
				);
				if (found.scrolled) {
					yield* Result.await(settleStep({ _tag: 'Action', policy: selected }, job, cancel));
					found = {
						...(yield* Result.await(read())),
						scrolled: true
					};
				}
			} else {
				found = yield* Result.await(read());
			}
			journal.append('find', { matchCount: found.count, scrolled: found.scrolled }, job.job.attribution);
			const { length } = query.trim().toLowerCase();
			const matches = found.matches.map(function normalize({
				x,
				y,
				text,
				at,
				pct,
				visible
			}): FindInPageResult['matches'][number] {
				const shown = textProjector.project(text);
				return {
					text: clipSnippet(
						shown,
						Math.min(shown.length, textProjector.project(text.slice(0, at)).length),
						length
					),
					pct,
					visible,
					point: x === undefined || y === undefined ? { _tag: 'None' } : { _tag: 'Point', value: { x, y } }
				};
			});
			return Result.ok({ ...found, matches });
		});
	}

	async function runReadText(
		doc: DocumentIdentity,
		target: RegionTarget,
		job: JobRuntime,
		cancel: WaitCancel
	): ReturnType<CommandScriptSharedOps['runReadText']> {
		const region = await page.readRegion(doc, target, cancel);
		if (region.isErr()) {
			return region;
		}
		const { found, truncated, text } = region.value;
		journal.append(
			'text_read',
			{
				scope: target._tag === 'Scope' ? target.scope : 'page',
				hasRef: target._tag === 'Ref',
				found: found === 'Yes',
				length: text.length,
				truncated: truncated === 'Yes'
			},
			job.job.attribution
		);
		return Result.ok({ found, truncated, redacted: redactBoundedText(textProjector, text, truncated) });
	}

	async function readTabs(
		requireNonEmpty: 'Yes' | 'No',
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<readonly PublicTab[], BrowserError>> {
		const tabs = await page.tabs(cancel);
		if (tabs.isErr()) {
			return tabs;
		}
		if (requireNonEmpty === 'Yes' && tabs.value.length === 0) {
			return Result.err(refusedError('No browser tabs are open.'));
		}
		journal.append('tabs_read', { tabCount: tabs.value.length }, job.job.attribution);
		return tabs.map((rows) =>
			rows.map(({ index, selected, title, url }) => ({ index, active: selected, title, url }))
		);
	}

	function runRead(
		command: ReadCommand,
		kind: ExecutionKind,
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<PresentedCommandReply, BrowserError>> {
		const delivery: DeliveryMode = { _tag: kind === 'InitialObserve' ? 'Initial' : 'Command', recipient: job.job };
		return Result.gen(async function* () {
			switch (command._tag) {
				case 'ReadObserve': {
					const sample = yield* Result.await(captureObserve(job, 'Always', command.clip, delivery, cancel));
					return Result.ok(presentAdaptive(CURRENT_SCREEN, sample));
				}
				case 'ReadFind': {
					const found = yield* Result.await(runFind(command.query, command.scroll, job, cancel));
					const sample = yield* Result.await(captureObserve(job, 'None', NONE, delivery, cancel));
					const query = JSON.stringify(textProjector.project(command.query));
					const suffix = found.truncated
						? ' (partial scan: page still loading or over the element limit)'
						: '';
					let output =
						found.count === 0
							? 'No matches for ' + query + suffix + '.'
							: 'Found ' +
								found.count +
								' match' +
								(found.count === 1 ? '' : 'es') +
								' for ' +
								query +
								(found.scrolled ? ' (scrolled to match)' : '') +
								suffix +
								':';
					for (const match of found.matches) {
						const where =
							match.point._tag === 'Point'
								? 'visible (' + match.point.value.x + ',' + match.point.value.y + ')'
								: 'off-screen';
						output += '\n- @' + match.pct + '% ' + where + ': ' + JSON.stringify(match.text);
					}
					return Result.ok(presentAdaptive(browserText(output), sample));
				}
				case 'ReadText': {
					const document = yield* Result.await(page.document(cancel));
					const { found, truncated, redacted } = yield* Result.await(
						runReadText(document, command.target, job, cancel)
					);
					const output =
						found === 'Yes'
							? (redacted || '(empty)') + (truncated === 'Yes' ? '\n[truncated]' : '')
							: command.target._tag === 'Ref'
								? 'Ref unavailable or not visible.'
								: truncated === 'Yes'
									? 'No open dialog found within the scanned elements (partial scan: page exceeded element limit).'
									: 'No open dialog found.';
					return Result.ok({ ...plainReply(browserText(output)), url: document.url });
				}
				case 'ReadDiagnostics': {
					const bundle = yield* Result.await(readDiagnostics(command.source, job));
					return Result.ok(bundle.reply);
				}
				case 'ReadDownloads': {
					const items = yield* Result.await(loadDownloads(command.mode, job, cancel));
					return Result.ok({ _tag: 'Downloads' as const, mode: command.mode, items });
				}
				case 'ReadTabs': {
					const tabs = yield* Result.await(readTabs('Yes', job, cancel));
					return Result.ok(plainReply(browserText(JSON.stringify({ tabs }, null, 2))));
				}
				case 'ReadClipboard': {
					const clipboard = yield* Result.await(readClipboard(job, cancel));
					return Result.ok(clipboard.reply);
				}
			}
		});
	}

	function prepareComplete(
		input: CompleteCommand,
		job: CommandJobRuntime,
		cancel: WaitCancel
	): Promise<Result<Extract<CommandReply, { readonly _tag: 'Prepared' }>, BrowserError>> {
		const completion = policy.completion;
		if (completion._tag !== 'Enabled') {
			return Promise.resolve(Result.err(refusedError('Completion is not enabled for this browser-use session.')));
		}
		const { descriptor } = completion;
		return Result.gen(async function* () {
			const counters = yield* job.counters();
			if (descriptor.observationRequiredStatuses.includes(input.status) && counters.observations < 1) {
				return Result.err(refusedError('Observe the application before submitting.'));
			}
			if (
				(counters.observations < 2 || counters.actions < 1) &&
				descriptor.passingEvidenceStatuses.includes(input.status)
			) {
				return Result.err(
					refusedError('This result requires at least two observations and one browser action.')
				);
			}
			const summary = textProjector.project(input.summary).trim();
			if (summary.length === 0 || summary.length > descriptor.summaryMaxLength) {
				return Result.err(refusedError(summaryError(descriptor.summaryMaxLength)));
			}
			const { unopened } = input;
			const areas: string[] = [];
			if (unopened._tag === 'Supplied') {
				for (const entry of unopened.entries) {
					const area = textProjector.project(entry).trim();
					if (area.length === 0 || area.length > PILOT_UNOPENED_ITEM_MAX) {
						return Result.err(refusedError(UNOPENED_ERROR));
					}
					areas.push(area);
				}
			}

			const shot = yield* Result.await(page.capture({ _tag: 'Final' }, cancel));
			if (shot.screenshot._tag !== 'Image') {
				return Result.err(refusedError('Final evidence screenshot unavailable.'));
			}
			const identity = yield* job.commitIdentity();
			const { viewport, grant } = shot.document;
			const document = Object.freeze({
				...shot.document,
				viewport: Object.freeze({ ...viewport }),
				grant: Object.freeze({ ...grant })
			});
			const counterSnapshot = Object.freeze({ ...counters });
			const { bytes, imageSize } = shot.screenshot;
			const payload: PrepareEvidenceInput = {
				callId: identity.callId,
				turn: identity.turn,
				status: identity.status,
				summary,
				screenshotBytes: new Uint8Array(bytes),
				imageSize: { ...imageSize },
				url: document.url,
				counters: { ...counterSnapshot },
				...(input.account !== undefined && { account: { ...input.account } }),
				...(unopened._tag === 'Supplied' && { unopened: areas })
			};
			const token = yield* Result.await(job.prepareEvidence(payload, cancel));
			return Result.ok({
				_tag: 'Prepared' as const,
				product: Object.freeze({
					productId: ++productSeq,
					document,
					identity,
					counters: counterSnapshot,
					token: Object.freeze({ ...token })
				})
			});
		});
	}

	function batchHistory(job: JobRuntime): Result<readonly BrowserText[], RefusedError> {
		const lookup = job.execution();
		return lookup._tag === 'Present' && lookup.value._tag === 'Batch'
			? Result.ok(lookup.value.lines)
			: Result.err(refusedError(STALE_MESSAGE));
	}

	function recordBatchStep(
		partial: string,
		index: number,
		label: string,
		reply: BrowserText,
		job: JobRuntime,
		completion: StepCompletion
	): Result<string, BrowserError> {
		return Result.gen(function* () {
			const line = batchLine(index, label, reply);
			yield* job.dispatch({ _tag: 'StepBatch', line });
			const lines = yield* batchHistory(job);
			if (lines[lines.length - 1] !== line) {
				return Result.err(refusedError(STALE_MESSAGE));
			}
			job.writeGate.completeStep(completion);
			// PERF: Only the new line is projected; a label starts each line, so no match spans two.
			const shown = projectBrowserText(textProjector, line);
			const output = lines.length === 1 ? shown : partial + '\n' + shown;
			job.writeGate.setPartialOutput(output);
			return Result.ok(output);
		});
	}

	type ActReply = Extract<CommandReply, { readonly _tag: 'Reply' | 'Report' }>;

	async function runAct(
		{ steps, screenshot }: ActCommand,
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<PresentedCommandReply, BrowserError>> {
		const loadsBefore = page.stoppedLoads();
		const done = await (steps.length === 1 ? runSolo(steps[0], job, cancel) : runBatch(steps, job, cancel));
		if (done.isErr()) {
			return done;
		}
		const shown =
			page.stoppedLoads() === loadsBefore
				? done.value
				: { ...done.value, reply: joinBrowserText([done.value.reply], '\n', STOPPED_LOAD_NOTICE) };
		return canCapture(job)
			? captureFinal(
					job,
					screenshot,
					shown.reply,
					shown._tag === 'Report' ? { _tag: 'Fallback', value: shown } : NONE,
					cancel
				)
			: Result.ok(shown);
	}

	function runSolo(
		step: ActCommand['steps'][0],
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<ActReply, BrowserError>> {
		return Result.gen(async function* () {
			const { command } = step;
			if (command._tag === 'InvalidArguments') {
				return Result.err(refusedError(command.message));
			}
			if (batchRole(command) === 'Action') {
				yield* job.reserve('steps');
			}
			const context: StepContext = {
				stepIndex: 0,
				resolve: 'Strict',
				nonFinal: 'No',
				policy: yield* Result.await(prepareStep(command, job, cancel)),
				nextPrompt: 'StopOnPrompt'
			};
			const outcome = yield* Result.await(runStep(command, context, job, cancel));
			switch (outcome._tag) {
				case 'Terminal':
					return Result.err(outcome.error);
				case 'NextPrompt':
					return Result.ok(plainReply(browserText(NEXT_PROMPT)));
				case 'Report':
					return Result.ok(reportReply(outcome.reply));
				case 'Completed':
					job.writeGate.completeStep();
					return Result.ok(plainReply(outcome.reply));
			}
		});
	}

	function runBatch(
		steps: ActCommand['steps'],
		job: JobRuntime,
		cancel: WaitCancel
	): Promise<Result<ActReply, BrowserError>> {
		return Result.gen(async function* () {
			yield* job.dispatch({ _tag: 'BeginBatch', total: steps.length });
			let partial = '';
			for (;;) {
				const lines = yield* batchHistory(job);
				const index = lines.length;
				function finish(tail = '', output = lines) {
					return Result.ok(reportReply(joinBrowserText(output, '\n', tail)));
				}

				const progress = job.progress();
				if (progress === 'ended') {
					return Result.err(refusedError(STALE_MESSAGE));
				}
				if (progress === 'held' || job.prompted() === 'Prompted' || index === steps.length) {
					return finish();
				}
				// SAFETY: One line per completed step, and the loop stops at steps.length.
				const { command, label, raw } = steps[index] as ActCommand['steps'][number];
				const role = batchRole(command);
				if (role !== 'Dialog' && policy.accounting._tag === 'Scoped') {
					const counters = yield* job.counters();
					if (counters.steps >= policy.accounting.maxSteps) {
						return finish(
							'Not executed at index ' + index + ': ' + JSON.stringify(raw) + '. ' + NO_MORE_STEPS
						);
					}
				}

				const decisions: PromptDecision[] = [];
				let nextPrompt: PromptMode = 'StopOnPrompt';
				for (const next of steps.slice(index + 1)) {
					if (next.command._tag !== 'ActDialog') {
						break;
					}
					if (role !== 'Action') {
						if (command._tag === 'ActDialog') {
							nextPrompt = 'ExpectDialog';
						}
						break;
					}
					decisions.push(next.command.decision);
				}

				if (role === 'Action') {
					yield* job.reserve('steps');
				}
				const context: StepContext = {
					policy:
						command._tag === 'InvalidArguments'
							? NAVIGATION_SETTLE_POLICY
							: yield* Result.await(prepareStep(command, job, cancel)),
					stepIndex: index,
					nonFinal: index + 1 < steps.length ? 'Yes' : 'No',
					resolve: index === 0 ? 'Strict' : 'AllowDirectRebind',
					nextPrompt
				};
				const { action, watcher } = await job.withInlineDialogs(decisions, async function step() {
					return command._tag === 'InvalidArguments'
						? Result.err(command)
						: await runStep(command, context, job, cancel);
				});

				const { answered, dismissedBeforeUnload } = watcher;
				const settledAction =
					action.isErr() &&
					dismissedBeforeUnload === 'Yes' &&
					job.progress() !== 'ended' &&
					isSettledBeforeUnload(
						action.error,
						job.writeGate.progress().currentUnit,
						job.writeGate.cleanupAttachment()
					)
						? Result.ok(COMPLETED)
						: action;

				const step =
					settledAction.isOk() || watcher._tag === 'Failed' || settledAction.error._tag === 'CommandFailed'
						? settledAction
						: Result.ok(stepFailure(settledAction.error, job));
				const actionResult = step.andThen((value) =>
					value._tag === 'Terminal' ? Result.err(value.error) : Result.ok(value)
				);
				const recorded = Result.gen(function* () {
					if (actionResult.isOk() && actionResult.value._tag === 'Completed') {
						partial = yield* recordBatchStep(
							partial,
							index,
							label,
							actionResult.value.reply,
							job,
							'Action'
						);
					}
					for (const [offset, dialog] of steps.slice(index + 1, index + 1 + answered).entries()) {
						partial = yield* recordBatchStep(
							partial,
							index + 1 + offset,
							dialog.label,
							COMPLETED.reply,
							job,
							'InlineDialog'
						);
					}
					if (
						watcher._tag === 'Clean' &&
						step.isOk() &&
						(step.value._tag === 'Terminal' || step.value._tag === 'Report')
					) {
						if (answered < decisions.length) {
							job.escalatePrompt(answered === 0 ? 'Initial' : 'Successor', { _tag: 'AnyOpen' });
						} else if (command._tag === 'ActDialog' && job.progress() === 'continue') {
							return job.dispatch({ _tag: 'BatchPromptMode', mode: 'StopOnPrompt' });
						}
					}
					return Result.ok();
				});

				const resolved = actionResult.andThen((value) =>
					watcher._tag === 'Failed' ? Result.err(watcher.error) : Result.ok(value)
				);
				if (resolved.isErr()) {
					const failures: CleanupStepFailure[] = [];
					if (actionResult.isErr() && watcher._tag === 'Failed') {
						const { error } = watcher;
						failures.push({
							step: 'answer inline dialog',
							kind: 'Error',
							error: commandCause(error)
						});
						failures.push(...cleanupFailures(extractCleanupFailure(error)));
					}
					if (recorded.isErr()) {
						failures.push({ step: 'record batch progress', kind: 'Error', error: recorded.error });
					}
					const { error } = resolved;
					return Result.err(
						error._tag === 'CommandFailed' || failures.length > 0
							? finishFailure(
									error,
									job.writeGate.progress(),
									cleanupOf(failures),
									command._tag === 'ActDialog' ? 'Preserve' : 'Refresh'
								)
							: error
					);
				}
				yield* recorded;
				const outcome = resolved.value;
				if (outcome._tag === 'Report') {
					const status = job.progress();
					if (status === 'ended') {
						return Result.err(refusedError(STALE_MESSAGE));
					}
					if (status === 'held') {
						return finish('', yield* batchHistory(job));
					}
					const report = joinBrowserText(
						[
							...lines,
							batchLine(index, label, joinBrowserText([browserText('FAILED '), outcome.reply], '')),
							...(yield* batchHistory(job)).slice(index)
						],
						'\n',
						'Stopped at index ' + index + '; the later actions did not run.'
					);
					return Result.ok(reportReply(report));
				}
				if (outcome._tag === 'NextPrompt') {
					return finish(NEXT_PROMPT);
				}
				if (answered > 0 && canCapture(job)) {
					yield* Result.await(
						settleStep(
							{
								_tag: index + answered + 1 < steps.length ? 'Micro' : 'Action',
								policy: context.policy
							},
							job,
							cancel
						)
					);
				}
			}
		});
	}

	const shared: CommandScriptSharedOps = {
		prepareStep,
		runStep: runActionStep,
		observe,
		runFind,
		runReadText,
		readDiagnostics,
		readDownloads,
		readTabs,
		readClipboard,
		captureFinal
	};

	function execute(
		{ command, kind, job }: Parameters<CommandExecutor['perform']>[0],
		cancel: WaitCancel
	): Promise<Result<CommandReply, BrowserError>> {
		return Result.gen(async function* () {
			switch (command._tag) {
				case 'Complete':
					return await prepareComplete(command, job, cancel);
				case 'AskUser':
					return Result.ok<CommandReply>({ _tag: 'Ask', reason: command.reason });
				case 'InvalidArguments': {
					if (command.of === 'CaptureSnapshot') {
						const counters = yield* job.counters();
						return Result.err(
							refusedError(counters.snapshots >= SNAPSHOT_LIMIT ? SNAPSHOT_ERROR : command.message)
						);
					}
					return Result.err(refusedError(command.message));
				}
				case 'CaptureSnapshot': {
					yield* job.reserve('steps');
					yield* job.reserve('snapshots');
					const shot = yield* Result.await(page.capture({ _tag: 'IntermediateObserve' }, cancel));
					return Result.ok(presentAdaptive(browserText(command.summary), shot));
				}
				case 'Script': {
					const script = deps.scriptRunner;
					return script._tag === 'Disabled'
						? Result.err(refusedError('Browser scripting is not enabled for this session.'))
						: await script.runner.runScript({ command, job, shared });
				}
				case 'Act':
					return await runAct(command, job, cancel);
				default:
					yield* job.reserve('steps');
					return await runRead(command, kind, job, cancel);
			}
		});
	}

	async function perform(
		params: Parameters<CommandExecutor['perform']>[0]
	): Promise<Result<CommandReply, BrowserError>> {
		const { kind, job, call } = params;
		const result = await execute(params, asSignal(signalOf(call.cancel, job.writeGate.signal)));
		return kind !== 'Commit' &&
			kind !== 'InitialObserve' &&
			result.isErr() &&
			result.error._tag === 'PageChanged' &&
			job.prompted() === 'Unprompted' &&
			job.writeGate.cleanupAttachment()._tag === 'None'
			? Result.ok(plainReply(browserText(result.error.message)))
			: result;
	}

	return { perform };
}
