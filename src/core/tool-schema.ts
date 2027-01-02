import { Result } from 'better-result';

import type { DownloadLookupMode } from '../shared/browser-semantics.ts';
import type {
	CompletionDescriptor,
	ConnectionConfig,
	DefaultScreenshot,
	OperationAllowance,
	PlanPolicy,
	ScreenshotPolicy,
	ToolProfile
} from './config.ts';
import {
	BROWSER_MAX_BATCH_STEPS,
	BROWSER_MAX_SCRIPT_CALLS,
	BROWSER_MAX_SCRIPT_CODE_CHARS,
	BROWSER_PAGE_WITHHELD_ACT,
	BROWSER_PAGE_WITHHELD_READ,
	BROWSER_TOOL_IDS,
	MAX_ASK_REASON_CHARS,
	MAX_FIND_QUERY_CHARS,
	MAX_FORM_TEXT_CHARS,
	MAX_KEY_CHARS,
	MAX_PROMPT_TEXT_CHARS,
	MAX_SNAPSHOT_SUMMARY_CHARS,
	MAX_UPLOAD_FILES,
	MAX_URL_CHARS,
	MAX_WAIT_MS,
	MODEL_IMAGE_MAX_DIMENSION,
	PILOT_ACCOUNT_USERNAME_MAX,
	MAX_FILL_FIELDS,
	PILOT_UNOPENED_ITEM_MAX,
	PILOT_UNOPENED_MAX,
	SCRIPT_WALL_MS,
	SNAPSHOT_LIMIT
} from './constants.ts';
import type { DriverCapabilities } from './driver.ts';
import type { RefusedError } from './errors.ts';
import { InvalidArgumentsError, refusedError } from './errors.ts';
import type { JsonRecord, JsonValue } from './format.ts';
import { isBoolean, isFiniteNumber, isJsonArray, isNonEmpty, isObject, isString } from './guards.ts';
import {
	buildBrowserInstructions,
	buildMcpInitInstructions,
	buildScriptNote,
	scriptActs,
	scriptingAdvertised
} from './instructions.ts';
import type { ScriptOp } from './script-runner.ts';
import type { PromptDecision } from './session-machine.ts';

export type Forms = 'Planning' | 'Direct';

export type ScreenshotMode = 'Always' | 'Auto' | 'None';

export type AdmissionKind = 'Observe' | 'Write' | 'ResolvePrompt' | 'Ask' | 'Commit' | 'SwitchMode' | 'Invalid';

export type JsonSchemaObject = JsonRecord;

export interface JsonSchemaTool {
	readonly name: string;
	readonly description: string;
	readonly parameters: {
		readonly type: 'object';
		readonly properties: Readonly<Record<string, JsonSchemaObject>>;
		readonly required: readonly string[];
	};
}

export type PointTarget = { readonly _tag: 'Point'; readonly x: number; readonly y: number };

export type RefTarget = { readonly _tag: 'Ref'; readonly ref: string };

export type SpatialTarget = PointTarget | RefTarget;

export type SelectorTarget = { readonly _tag: 'Selector'; readonly selector: string };

export type FocusedTarget = { readonly _tag: 'Focused' };

export type FillTarget = PointTarget | RefTarget | SelectorTarget | FocusedTarget;

export type FillValue =
	| { readonly _tag: 'Plain'; readonly text: string }
	| { readonly _tag: 'SourceConstant'; readonly sourcePath: string; readonly name: string }
	| { readonly _tag: 'SignIn'; readonly secret: 'username' | 'password' | 'new_password' | 'Invalid' };

export interface FillField {
	readonly target: FillTarget;
	readonly value: FillValue;
}

export type ResolutionEnd = { readonly _tag: 'Ready' } | { readonly _tag: 'Rejected'; readonly message: string };

export interface Resolution<A> {
	readonly items: readonly A[];
	readonly end: ResolutionEnd;
}

export interface ScreenshotClip {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export type ScrollTarget = { readonly _tag: 'Viewport' } | RefTarget;

export type ClipChoice = { readonly _tag: 'None' } | { readonly _tag: 'Clip'; readonly rect: ScreenshotClip };

export type RegionTarget = { readonly _tag: 'Scope'; readonly scope: 'main' | 'dialog' | 'page' } | RefTarget;

export type WaitUntil =
	| { readonly _tag: 'Time'; readonly milliseconds: number }
	| { readonly _tag: 'Shown'; readonly text: string }
	| { readonly _tag: 'Gone'; readonly text: string };

export type ActStep =
	| { readonly _tag: 'ActNavigate'; readonly url: string }
	| { readonly _tag: 'ActReload' }
	| { readonly _tag: 'ActBack' }
	| { readonly _tag: 'ActForward' }
	| { readonly _tag: 'ActWait'; readonly until: WaitUntil }
	| {
			readonly _tag: 'ActClick';
			readonly target: SpatialTarget;
			readonly button: 'left' | 'right';
			readonly count: 1 | 2;
	  }
	| { readonly _tag: 'ActHover'; readonly target: SpatialTarget }
	| { readonly _tag: 'ActDrag'; readonly from: SpatialTarget; readonly to: SpatialTarget }
	| { readonly _tag: 'ActScrollEdge'; readonly edge: 'top' | 'bottom' }
	| { readonly _tag: 'ActScroll'; readonly deltaX: number; readonly deltaY: number; readonly target: ScrollTarget }
	| {
			readonly _tag: 'ActFill';
			readonly forms: Forms;
			readonly submit: 'Submit' | 'Fill';
			readonly fields: Resolution<FillField>;
	  }
	| { readonly _tag: 'ActKeypress'; readonly key: string }
	| { readonly _tag: 'ActUpload'; readonly target: SpatialTarget; readonly sourcePaths: Resolution<string> }
	| { readonly _tag: 'ActDialog'; readonly decision: PromptDecision }
	| { readonly _tag: 'ActTabSwitch'; readonly index: number }
	| { readonly _tag: 'ActViewport'; readonly width: number; readonly height: number }
	| {
			readonly _tag: 'ActMedia';
			readonly colorScheme: 'light' | 'dark' | 'no-preference';
			readonly reducedMotion: 'reduce' | 'no-preference';
	  }
	| { readonly _tag: 'ActClipboardAccess'; readonly state: 'granted' | 'denied' | 'reset' }
	| { readonly _tag: 'ActSessionMode'; readonly targetMode: 'Headed' | 'Headless' };

export type ReadCommand =
	| { readonly _tag: 'ReadObserve'; readonly clip: ClipChoice }
	| { readonly _tag: 'ReadFind'; readonly query: string; readonly scroll: 'Scroll' | 'NoScroll' }
	| { readonly _tag: 'ReadText'; readonly target: RegionTarget }
	| { readonly _tag: 'ReadDiagnostics'; readonly source: 'all' | 'browser' | 'network' }
	| { readonly _tag: 'ReadDownloads'; readonly mode: DownloadLookupMode }
	| { readonly _tag: 'ReadTabs' }
	| { readonly _tag: 'ReadClipboard' };

export type CompleteCommand = {
	readonly _tag: 'Complete';
	readonly status: string;
	readonly summary: string;
	readonly unopened:
		| { readonly _tag: 'Omitted' }
		| { readonly _tag: 'Supplied'; readonly entries: readonly string[] };
	readonly account?: { readonly username: string };
};

export type DecodedStep = {
	readonly raw: JsonValue;
	readonly label: string;
	readonly command: ActStep | InvalidArgumentsError;
};

export type ActCommand = {
	readonly _tag: 'Act';
	readonly screenshot: ScreenshotMode;
	readonly steps: readonly [DecodedStep, ...DecodedStep[]];
};

export type ScriptCommand = {
	readonly _tag: 'Script';
	readonly code: string;
	readonly screenshot: ScreenshotMode;
};

export type BrowserActInput = {
	readonly steps: readonly [RawActInput, ...RawActInput[]];
	readonly screenshot?: ScreenshotPolicy;
};

export type RawToolInput = JsonValue | undefined;
export type RawActInput = JsonRecord & { readonly action: string };

export type BrowserReadInput = JsonRecord & { readonly mode: string };

export type BrowserScriptInput = { readonly code: string; readonly screenshot?: ScreenshotPolicy };

export type Command =
	| ReadCommand
	| { readonly _tag: 'CaptureSnapshot'; readonly summary: string }
	| CompleteCommand
	| { readonly _tag: 'AskUser'; readonly reason: string }
	| ActCommand
	| ScriptCommand
	| InvalidArgumentsError;

export interface ToolPlan {
	readonly tools: readonly JsonSchemaTool[];
	readonly instructions: string;
	readonly scriptGuide: string;
	readonly signature: string;
	decode(tool: string, rawInput: RawToolInput): Result<Command, RefusedError>;
}

export const REF_PATTERN = /^r[1-9][0-9]{0,14}e[1-9][0-9]{0,3}(?![\s\S])/;

export const SECRET_ERROR = 'secret must be username, password or new_password.';

export const TEXT_ERROR = 'text must be a string no longer than 4000 characters.';

export const UNOPENED_ERROR = `unopened must list at most ${PILOT_UNOPENED_MAX} areas of 1 to ${PILOT_UNOPENED_ITEM_MAX} characters.`;

export const NO_MORE_STEPS =
	'Stop calling browser tools and return to the orchestrator with completed work, evidence, current page and the exact next unfinished action.';

export const SNAPSHOT_ERROR = `Each request can capture at most ${SNAPSHOT_LIMIT} screenshots besides the final screen.`;

export const REF_ERROR = 'ref must be a valid ID from the latest Refs block.';

export const TARGET_CONFLICT_ERROR = 'Provide either ref or x and y, not both.';

export const DRAG_TARGET_ERROR = 'Provide either fromRef or fromX and fromY, and either toRef or toX and toY.';

export const CLICK_ERROR = 'click requires a left or right button and a count of 1 or 2.';

export const SCROLL_ERROR = 'scroll requires edge (top or bottom) or a finite deltaY/deltaX, not both.';

export const FIELD_TARGET_CONFLICT_ERROR = 'Provide only one target per field: ref, x and y, or selector.';

export const FIELD_TARGET_MISSING_ERROR = 'Each field requires a target when filling multiple controls.';

export const DIALOG_PROMPT_TEXT_ERROR = 'promptText is allowed only when decision is accept.';

export const SOURCE_CONSTANT_ERROR = 'sourcePath and name are required.';

export const INPUT_ERROR = 'Invalid browser-use input.';

export const STEPS_ERROR = `steps must list 1 to ${BROWSER_MAX_BATCH_STEPS} actions.`;

export const FIELDS_ERROR = `fields must list 1 to ${MAX_FILL_FIELDS} controls.`;

export const CLIP_ERROR = 'clip requires finite x >= 0, y >= 0, width > 0, and height > 0.';

export const SESSION_MODE_CHOICE_ERROR = 'mode must be headed or headless.';

export const SESSION_MODE_SOLO_ERROR = 'session_mode must be the only step in browser_act.';

export const SESSION_MODE_UNAVAILABLE_ERROR =
	'session_mode requires a standalone launched browser with a persistent profile.';

export const SCREENSHOT_PARAMS: Readonly<Record<DefaultScreenshot, JsonSchemaObject>> = {
	Auto: {
		type: 'string',
		enum: ['auto', 'none', 'always'],
		description:
			'auto (default: skips unchanged JPEG), none (Page state, Outline, Facts, Refs, and visible Text without JPEG), or always (force JPEG)'
	},
	None: {
		type: 'string',
		enum: ['none', 'always'],
		description: 'Omit on routine calls (defaults to none); pass always only when visual inspection is required.'
	}
};

type Body = Readonly<Record<string, JsonValue | undefined>>;
type AdmissionDenied = { readonly _tag: 'AdmissionDenied'; readonly message: string };
type Field<A> = {
	readonly schema: JsonSchemaObject;
	decode(raw: RawToolInput): Result<A, string>;
};

const EMPTY: Body = {};
const READY: ResolutionEnd = { _tag: 'Ready' };

function rejected(message: string): ResolutionEnd {
	return { _tag: 'Rejected', message };
}

function denied(message: string): AdmissionDenied {
	return { _tag: 'AdmissionDenied', message };
}

function invalidArgs(of: string, message: string): InvalidArgumentsError {
	return new InvalidArgumentsError({ of, message });
}

function isBody(raw: RawToolInput): raw is JsonRecord {
	return isObject(raw);
}

export function summaryError(max: number): string {
	return 'summary must contain 1 to ' + max + ' characters.';
}

export function disjunction(values: readonly string[]): string {
	const [first = '', ...rest] = values;
	let out = first;
	for (const [index, value] of rest.entries()) {
		out += (index < rest.length - 1 ? ', ' : index === 0 ? ' or ' : ', or ') + value;
	}
	return out;
}

function describe(schema: JsonSchemaObject, description: string): JsonSchemaObject {
	return description.length > 0 ? { ...schema, description } : schema;
}

function stringField(schema: JsonSchemaObject, message: string, min: number, max: number, trim = false): Field<string> {
	return {
		schema,
		decode(raw) {
			return isString(raw) && raw.length >= min && raw.length <= max && (!trim || raw.trim().length > 0)
				? Result.ok(raw)
				: Result.err(message);
		}
	};
}

function textField(max: number, message: string, description = '', min = 0, trim = false): Field<string> {
	const schema: JsonSchemaObject =
		min > 0 ? { type: 'string', minLength: min, maxLength: max } : { type: 'string', maxLength: max };
	return stringField(describe(schema, description), message, min, max, trim);
}

function basicText(message: string, description: string, min = 0, max = Infinity): Field<string> {
	return stringField(describe({ type: 'string' }, description), message, min, max);
}

function numberField(key: string, description = ''): Field<number> {
	return {
		schema: describe({ type: 'number' }, description),
		decode(raw) {
			return isFiniteNumber(raw) ? Result.ok(raw) : Result.err(`${key} must be a finite number.`);
		}
	};
}

function integerField(key: string, description: string, message: string, min: number, max = Infinity): Field<number> {
	const field = numberField(key, description);
	return {
		schema: field.schema,
		decode(raw) {
			return field
				.decode(raw)
				.andThen((value) =>
					Number.isInteger(value) && value >= min && value <= max ? Result.ok(value) : Result.err(message)
				);
		}
	};
}

function enumField<const A extends readonly string[]>(
	key: string,
	values: A,
	description = '',
	message = `${key} must be ${disjunction(values)}.`
): Field<A[number]> {
	return {
		schema: describe({ type: 'string', enum: values }, description),
		decode(raw) {
			const value = values.find((value) => value === raw);
			return value === undefined ? Result.err(message) : Result.ok(value);
		}
	};
}

function booleanField(defaultValue: boolean, message: string, description: string): Field<boolean> {
	return {
		schema: { type: 'boolean', description },
		decode(raw) {
			return raw === undefined ? Result.ok(defaultValue) : isBoolean(raw) ? Result.ok(raw) : Result.err(message);
		}
	};
}

function refField(description: string): Field<string> {
	return {
		schema: { type: 'string', description },
		decode(raw) {
			return isString(raw) && REF_PATTERN.test(raw) ? Result.ok(raw) : Result.err(REF_ERROR);
		}
	};
}

function objectListSchema(items: JsonSchemaObject, max: number, description: string): JsonSchemaObject {
	return { type: 'array', minItems: 1, maxItems: max, items, description };
}

const formText = textField(MAX_FORM_TEXT_CHARS, TEXT_ERROR);
const selectorSchema = {
	type: 'string',
	description: 'CSS selector matching one visible control instead of ref or x,y'
};
const secret = enumField(
	'secret',
	['username', 'password', 'new_password'],
	'saved app sign-in via ref only (username, password, new_password); for literal credentials shown on screen or given in the request, use text',
	SECRET_ERROR
);
const ref = refField('click/hover/upload: latest Refs ID instead of x,y; scroll: ref inside the target container');
const readRef = refField('text: read specific Refs element');
const x = numberField('x', 'click/hover/upload: x px');
const y = numberField('y', 'click/hover/upload: y px');
const clickButton = enumField('button', ['left', 'right'], 'click: default left', CLICK_ERROR);
const clickCount: Field<1 | 2> = {
	schema: { type: 'number', enum: [1, 2], description: 'click: default 1' },
	decode(raw) {
		return raw === 1 || raw === 2 ? Result.ok(raw) : Result.err(CLICK_ERROR);
	}
};
const submit = booleanField(false, 'submit must be a boolean.', 'fill: press Enter after last field');
const url = basicText('url is required.', 'navigate: URL or path', 1, MAX_URL_CHARS);
const waitNumber = numberField('milliseconds', `wait: 0–${MAX_WAIT_MS} ms; only to pace polling`);
const milliseconds: Field<number> = {
	schema: waitNumber.schema,
	decode(raw) {
		return waitNumber
			.decode(raw)
			.andThen((value) =>
				value >= 0 && value <= MAX_WAIT_MS
					? Result.ok(value)
					: Result.err(`milliseconds must be between 0 and ${MAX_WAIT_MS}.`)
			);
	}
};
const edge = enumField('edge', ['top', 'bottom'], 'scroll: whole page to top or bottom');
const deltaX = numberField('deltaX', 'scroll: horizontal px');
const deltaY = numberField('deltaY', 'scroll: vertical px');
const key = basicText('key is required.', 'keypress: PascalCase key/shortcut, e.g. Enter, Control+A', 1, MAX_KEY_CHARS);
const index = integerField('index', 'tab_switch: 0-based tab index', 'index must be a non-negative integer.', 0);
function viewportAxis(axis: 'width' | 'height'): Field<number> {
	return integerField(
		axis,
		`viewport: ${axis} px`,
		`${axis} must be a positive integer no greater than ${MODEL_IMAGE_MAX_DIMENSION}.`,
		1,
		MODEL_IMAGE_MAX_DIMENSION
	);
}
const width = viewportAxis('width');
const height = viewportAxis('height');
const decision = enumField('decision', ['accept', 'dismiss'], 'dialog');
const promptText = basicText(
	'promptText must be a string no longer than 4000 characters.',
	'dialog accept: text for prompt()',
	0,
	MAX_PROMPT_TEXT_CHARS
);
const colorScheme = enumField('colorScheme', ['light', 'dark', 'no-preference'], 'media');
const reducedMotion = enumField('reducedMotion', ['reduce', 'no-preference'], 'media');
const state = enumField('state', ['granted', 'denied', 'reset'], 'clipboard_access');
const mode = enumField(
	'mode',
	['headed', 'headless'],
	'session_mode: headed (manual sign-in) or headless',
	SESSION_MODE_CHOICE_ERROR
);
const screenshot = enumField('screenshot', ['auto', 'none', 'always'], '', 'screenshot must be auto, none, or always.');
const screenshotModes = { auto: 'Auto', none: 'None', always: 'Always' } as const;
const sourcePaths = {
	type: 'array',
	items: { type: 'string' },
	minItems: 1,
	maxItems: MAX_UPLOAD_FILES,
	description: 'upload: fixture paths'
};
const pathListError = `sourcePaths must contain 1 to ${MAX_UPLOAD_FILES} approved files.`;
const scriptCode = textField(
	BROWSER_MAX_SCRIPT_CODE_CHARS,
	`code must contain 1 to ${BROWSER_MAX_SCRIPT_CODE_CHARS} non-whitespace characters.`,
	'Plain JS async body receiving `browser`; return a short JSON summary.',
	1,
	true
);
const snapshotSummary = textField(
	MAX_SNAPSHOT_SUMMARY_CHARS,
	'Name what this screenshot shows in 1 to 300 characters.',
	'',
	1
);
const askReason = textField(
	MAX_ASK_REASON_CHARS,
	'reason must contain 1 to 300 characters.',
	'What the user should do on the page, for example: Sign in, then tell me when you are done.',
	1
);
function searchTextField(key: string, description: string): Field<string> {
	const message = `${key} must contain 1 to ${MAX_FIND_QUERY_CHARS} non-whitespace characters.`;
	return textField(MAX_FIND_QUERY_CHARS, message, description, 1, true);
}
const query = searchTextField('query', 'find: text to search');
const shownText = searchTextField('text', `wait (if loading): rendered text shows (≤${MAX_WAIT_MS / 1_000} s)`);
const goneText = searchTextField('gone', `wait (if loading): rendered text gone (≤${MAX_WAIT_MS / 1_000} s)`);
export const WAIT_FORM_ERROR = 'wait takes exactly one of text, gone or milliseconds.';
const WAIT_FORMS = [
	['text', (raw: Body[string]) => shownText.decode(raw).map((text): WaitUntil => ({ _tag: 'Shown', text }))],
	['gone', (raw: Body[string]) => goneText.decode(raw).map((text): WaitUntil => ({ _tag: 'Gone', text }))],
	[
		'milliseconds',
		(raw: Body[string]) => milliseconds.decode(raw).map((ms): WaitUntil => ({ _tag: 'Time', milliseconds: ms }))
	]
] as const;
const scroll = booleanField(true, 'scroll must be a boolean.', 'find: scroll a match into view (default true)');
const scope = enumField(
	'scope',
	['main', 'dialog', 'page'],
	'text: region to read (default main)',
	'scope must be main, dialog, or page.'
);
const source = enumField(
	'source',
	['all', 'browser', 'network'],
	'diagnostics: default all',
	'source must be all, browser, or network.'
);
const downloadId = basicText('downloadId must be a string when provided.', 'downloads: ID; omit to list');
const clip: Field<ScreenshotClip> = {
	schema: {
		type: 'object',
		properties: {
			x: { type: 'number', minimum: 0 },
			y: { type: 'number', minimum: 0 },
			width: { type: 'number', exclusiveMinimum: 0 },
			height: { type: 'number', exclusiveMinimum: 0 }
		},
		required: ['x', 'y', 'width', 'height'],
		additionalProperties: true,
		description: 'observe: crop region in viewport pixels'
	},
	decode(raw) {
		if (!isBody(raw)) {
			return Result.err(CLIP_ERROR);
		}
		const { x, y, width, height } = raw;
		return isFiniteNumber(x) &&
			x >= 0 &&
			isFiniteNumber(y) &&
			y >= 0 &&
			isFiniteNumber(width) &&
			width > 0 &&
			isFiniteNumber(height) &&
			height > 0
			? Result.ok({ x, y, width, height })
			: Result.err(CLIP_ERROR);
	}
};

export function decodeScreenshot(
	value: RawToolInput,
	defaultScreenshot: DefaultScreenshot
): Result<ScreenshotMode, string> {
	return value === undefined
		? Result.ok(defaultScreenshot)
		: screenshot.decode(value).map((choice) => screenshotModes[choice]);
}

export function decodeClickOptions(
	input: Body
): Result<{ readonly button: 'left' | 'right'; readonly count: 1 | 2 }, string> {
	return Result.gen(function* () {
		const button = yield* clickButton.decode(input.button ?? 'left');
		const count = yield* clickCount.decode(input.count ?? 1);
		return Result.ok({ button, count });
	});
}

export function decodeFillSubmit(input: Body): Result<'Submit' | 'Fill', string> {
	return submit.decode(input.submit).map((value) => (value ? 'Submit' : 'Fill'));
}

export function decodeResolvedText(raw: RawToolInput): Result<string, string> {
	return formText.decode(raw);
}

export function decodeUploadPaths(rawPaths: RawToolInput): Result<Resolution<string>, string> {
	if (!isJsonArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > MAX_UPLOAD_FILES) {
		return Result.err(pathListError);
	}
	const items: string[] = [];
	for (const path of rawPaths) {
		if (!isString(path) || path.length === 0) {
			const message = 'sourcePath is required.';
			return items.length > 0 ? Result.ok({ items, end: rejected(message) }) : Result.err(message);
		}
		items.push(path);
	}
	return Result.ok({ items, end: READY });
}

export function projectFillPolicy(policy: PlanPolicy): FillProfile {
	return {
		forms: policy.profile === 'PagePlanning' ? 'Planning' : 'Direct',
		credentials: policy.credentials._tag,
		sourceConstants: policy.sourceConstants._tag
	};
}

export function decodeAdmittedFillValue(
	field: Body,
	{ forms, credentials, sourceConstants }: FillProfile
): Result<FillValue, AdmissionDenied | { readonly _tag: 'Invalid'; readonly message: string }> {
	const { secret: suppliedSecret, sourcePath, name, text } = field;
	if (forms === 'Planning') {
		if (!isString(text) || suppliedSecret !== undefined || sourcePath !== undefined || name !== undefined) {
			return Result.err(denied('Planning forms take plain text values.'));
		}
	} else if (suppliedSecret !== undefined) {
		return credentials === 'Host'
			? Result.ok({ _tag: 'SignIn', secret: secret.decode(suppliedSecret).unwrapOr('Invalid') })
			: Result.err(denied('Saved app sign-in is not enabled for this session.'));
	} else if (sourcePath !== undefined || name !== undefined) {
		return isString(sourcePath) && isString(name)
			? sourceConstants === 'Host'
				? Result.ok({ _tag: 'SourceConstant', sourcePath, name })
				: Result.err(denied('Source constants are not enabled for this session.'))
			: Result.err({ _tag: 'Invalid', message: SOURCE_CONSTANT_ERROR });
	}
	return formText
		.decode(text)
		.map((value) => ({ _tag: 'Plain', text: value }) as const)
		.mapError((message) => ({ _tag: 'Invalid', message }));
}

function decodeSpatial(
	refVal: RawToolInput,
	xVal: RawToolInput,
	yVal: RawToolInput,
	conflict: string
): Result<SpatialTarget, string> {
	if (refVal !== undefined) {
		return xVal !== undefined || yVal !== undefined
			? Result.err(conflict)
			: ref.decode(refVal).map((value) => ({ _tag: 'Ref', ref: value }));
	}
	return Result.gen(function* () {
		const px = yield* x.decode(xVal);
		const py = yield* y.decode(yVal);
		return Result.ok({ _tag: 'Point', x: px, y: py } as const);
	});
}

type Cardinality = 'Single' | 'Multiple' | 'Invalid';

function cardinality(length: number, max: number): Cardinality {
	return length === 1 ? 'Single' : length > 1 && length <= max ? 'Multiple' : 'Invalid';
}

function decodeFieldTarget(field: Body, forms: Forms, count: Cardinality): Result<FillTarget, string> {
	if (forms === 'Planning' && field.selector !== undefined) {
		return field.ref !== undefined || field.x !== undefined || field.y !== undefined
			? Result.err(FIELD_TARGET_CONFLICT_ERROR)
			: decodeResolvedText(field.selector).map((selector) => ({ _tag: 'Selector', selector }));
	}
	if (field.ref === undefined && field.x === undefined && field.y === undefined) {
		return count === 'Single' ? Result.ok({ _tag: 'Focused' }) : Result.err(FIELD_TARGET_MISSING_ERROR);
	}
	return decodeSpatial(field.ref, field.x, field.y, FIELD_TARGET_CONFLICT_ERROR);
}

type FillProfile = {
	readonly forms: Forms;
	readonly credentials: PlanPolicy['credentials']['_tag'];
	readonly sourceConstants: PlanPolicy['sourceConstants']['_tag'];
};

function decodeFill(input: Body, profile: FillProfile): Result<ActStep, string | AdmissionDenied> {
	const list = isJsonArray(input.fields) ? input.fields : [];
	const count = cardinality(list.length, MAX_FILL_FIELDS);
	let end = count === 'Invalid' ? rejected(FIELDS_ERROR) : READY;
	const items: FillField[] = [];
	let prefix: 'Plain' | 'Protected' = 'Plain';
	for (const raw of list) {
		if (raw === null) {
			return Result.err(denied(TEXT_ERROR));
		}
		const field = isBody(raw) ? raw : EMPTY;
		if (profile.forms === 'Direct' && field.selector !== undefined) {
			return Result.err(denied('Form selectors are only available in planning page mode.'));
		}
		const value = decodeAdmittedFillValue(field, profile);
		if (value.isErr() && value.error._tag === 'AdmissionDenied') {
			return Result.err(value.error);
		}
		if (end._tag === 'Rejected') {
			continue;
		}
		const target = decodeFieldTarget(field, profile.forms, count);
		if (target.isErr()) {
			end = rejected(target.error);
		} else if (value.isErr()) {
			end = rejected(value.error.message);
		} else {
			if (value.value._tag !== 'Plain') {
				prefix = 'Protected';
			}
			items.push({ target: target.value, value: value.value });
		}
	}
	if (end._tag === 'Rejected' && prefix === 'Plain') {
		return Result.err(end.message);
	}
	return decodeFillSubmit(input).map((submit) => ({
		_tag: 'ActFill',
		forms: profile.forms,
		submit,
		fields: { items, end }
	}));
}

const FILL_TARGET_FIELDS = {
	ref: { type: 'string', description: 'latest Refs ID' },
	x: { type: 'number', description: 'x px' },
	y: { type: 'number', description: 'y px' },
	text: { type: 'string', description: 'value to enter (ISO for date/time; option label for select)' }
} satisfies Schemas;

const FILL_SOURCE_FIELDS = {
	sourcePath: { type: 'string', description: 'approved source constant file (pair with name)' },
	name: { type: 'string', description: 'UPPER_SNAKE constant name (pair with sourcePath)' }
} satisfies Schemas;
const FILL_LIST_HINT = `fill: 1 to ${MAX_FILL_FIELDS} controls to fill (omit target on 1 field to type into focus)`;
const { ref: fillRef, ...fillPoint } = FILL_TARGET_FIELDS;
const PLANNING_FILL_SCHEMA = objectListSchema(
	{
		type: 'object',
		properties: { ref: fillRef, selector: selectorSchema, ...fillPoint },
		required: ['text']
	},
	MAX_FILL_FIELDS,
	FILL_LIST_HINT
);

function addFields(target: Record<string, JsonSchemaObject>, fields: Schemas): void {
	for (const [key, schema] of Object.entries(fields)) {
		if (!Object.hasOwn(target, key)) {
			target[key] = schema;
		}
	}
}

function fillSchema(profile: FillProfile): JsonSchemaObject {
	if (profile.forms === 'Planning') {
		return PLANNING_FILL_SCHEMA;
	}
	const properties: Record<string, JsonSchemaObject> = {};
	addFields(properties, FILL_TARGET_FIELDS);
	if (profile.credentials === 'Host') {
		properties.secret = secret.schema;
	}
	if (profile.sourceConstants === 'Host') {
		addFields(properties, FILL_SOURCE_FIELDS);
	}
	return objectListSchema({ type: 'object', properties }, MAX_FILL_FIELDS, FILL_LIST_HINT);
}
type Schemas = Readonly<Record<string, JsonSchemaObject>>;
type ActTag = ActStep['_tag'];
type ReadTag = ReadCommand['_tag'];
type ActBranch = {
	readonly tag: ActTag;
	readonly fields: Schemas;
	decode(input: Body, profile: FillProfile): Result<ActStep, string | AdmissionDenied>;
};
type ActRow = {
	readonly name: string;
	readonly branches: readonly ActBranch[];
	readonly bridge: readonly ScriptOp[];
	select(input: Body): ActBranch;
};
type ReadRow = {
	readonly name: string;
	readonly tag: ReadTag;
	readonly fields: Schemas;
	readonly bridge: ScriptOp;
	decode(input: Body): Result<ReadCommand, string>;
};

function act(
	name: string,
	tag: ActTag,
	fields: Schemas,
	bridge: readonly ScriptOp[],
	decode: ActBranch['decode']
): ActRow {
	const branch: ActBranch = { tag, fields, decode };
	return {
		name,
		branches: [branch],
		bridge,
		select() {
			return branch;
		}
	};
}

const pointFields = { ref: ref.schema, x: x.schema, y: y.schema };
const scrollDeltaBranch = {
	tag: 'ActScroll',
	fields: { deltaY: deltaY.schema, deltaX: deltaX.schema, ref: ref.schema },
	decode(input) {
		return Result.gen(function* () {
			const { deltaX: rawX, deltaY: rawY } = input;
			const dx = rawX == null ? 0 : yield* deltaX.decode(rawX);
			const dy = rawY == null ? 0 : yield* deltaY.decode(rawY);
			const target: ScrollTarget =
				input.ref === undefined ? { _tag: 'Viewport' } : { _tag: 'Ref', ref: yield* ref.decode(input.ref) };
			return rawX == null && rawY == null
				? Result.err(SCROLL_ERROR)
				: Result.ok({ _tag: 'ActScroll', deltaX: dx, deltaY: dy, target } as const);
		});
	}
} satisfies ActBranch;
const scrollEdgeBranch = {
	tag: 'ActScrollEdge',
	fields: { edge: edge.schema },
	decode(input) {
		return input.deltaX !== undefined || input.deltaY !== undefined || input.ref !== undefined
			? Result.err(SCROLL_ERROR)
			: edge.decode(input.edge).map((edge) => ({ _tag: 'ActScrollEdge', edge }) as const);
	}
} satisfies ActBranch;

function selectScroll(input: Body) {
	return input.edge === undefined ? scrollDeltaBranch : scrollEdgeBranch;
}

export type ScriptActionByOp = {
	navigate: Extract<ActStep, { _tag: 'ActNavigate' }>;
	wait: Extract<ActStep, { _tag: 'ActWait' }>;
	keypress: Extract<ActStep, { _tag: 'ActKeypress' }>;
	scroll: Extract<ActStep, { _tag: 'ActScroll' | 'ActScrollEdge' }>;
	tabSwitch: Extract<ActStep, { _tag: 'ActTabSwitch' }>;
	dialog: Extract<ActStep, { _tag: 'ActDialog' }>;
};

export type ScriptReadByOp = {
	find: Extract<ReadCommand, { _tag: 'ReadFind' }>;
	read: Extract<ReadCommand, { _tag: 'ReadText' }>;
	downloads: Extract<ReadCommand, { _tag: 'ReadDownloads' }>;
	diagnostics: Extract<ReadCommand, { _tag: 'ReadDiagnostics' }>;
};

type RowDecoders<ByOp> = { readonly [K in keyof ByOp]: (input: Body) => Result<ByOp[K], string> };

export const scriptActions: RowDecoders<ScriptActionByOp> = {
	navigate(input) {
		return url.decode(input.url).map((url) => ({ _tag: 'ActNavigate', url }));
	},
	wait(input) {
		const given = WAIT_FORMS.filter(([key]) => input[key] !== undefined);
		const [form] = given;
		return given.length === 1 && form
			? form[1](input[form[0]]).map((until) => ({ _tag: 'ActWait', until }) as const)
			: Result.err(WAIT_FORM_ERROR);
	},
	keypress(input) {
		return key.decode(input.key).map((key) => ({ _tag: 'ActKeypress', key }));
	},
	tabSwitch(input) {
		return index.decode(input.index).map((index) => ({ _tag: 'ActTabSwitch', index }));
	},
	dialog(input) {
		return Result.gen(function* () {
			const choice = yield* decision.decode(input.decision);
			const prompt =
				input.promptText === undefined
					? ({ _tag: 'Default' } as const)
					: ({ _tag: 'Text', text: yield* promptText.decode(input.promptText) } as const);
			if (choice === 'dismiss' && prompt._tag === 'Text') {
				return Result.err(DIALOG_PROMPT_TEXT_ERROR);
			}
			const reply: PromptDecision =
				choice === 'dismiss' ? { _tag: 'Dismiss' } : { _tag: 'Accept', input: prompt };
			return Result.ok({ _tag: 'ActDialog', decision: reply } as const);
		});
	},
	scroll(input) {
		return selectScroll(input).decode(input);
	}
};

export const scriptReads: RowDecoders<ScriptReadByOp> = {
	find(input) {
		return Result.gen(function* () {
			const phrase = yield* query.decode(input.query);
			const move = yield* scroll.decode(input.scroll);
			return Result.ok({ _tag: 'ReadFind', query: phrase, scroll: move ? 'Scroll' : 'NoScroll' } as const);
		});
	},
	read(input) {
		return Result.gen(function* () {
			const region = yield* scope.decode(input.scope === undefined ? 'main' : input.scope);
			const target: RegionTarget =
				input.ref === undefined
					? { _tag: 'Scope', scope: region }
					: { _tag: 'Ref', ref: yield* readRef.decode(input.ref) };
			return Result.ok({ _tag: 'ReadText', target } as const);
		});
	},
	diagnostics(input) {
		return source
			.decode(input.source === undefined ? 'all' : input.source)
			.map((source) => ({ _tag: 'ReadDiagnostics', source }));
	},
	downloads(input) {
		return input.downloadId === undefined || input.downloadId === ''
			? Result.ok({ _tag: 'ReadDownloads', mode: { _tag: 'ListAll' } })
			: downloadId
					.decode(input.downloadId)
					.map((downloadId) => ({ _tag: 'ReadDownloads', mode: { _tag: 'Single', downloadId } }));
	}
};

const ACT_ROWS: readonly ActRow[] = [
	act('navigate', 'ActNavigate', { url: url.schema }, ['navigate'], scriptActions.navigate),
	act('reload', 'ActReload', {}, ['reload'], () => Result.ok({ _tag: 'ActReload' })),
	act('back', 'ActBack', {}, ['back'], () => Result.ok({ _tag: 'ActBack' })),
	act('forward', 'ActForward', {}, ['forward'], () => Result.ok({ _tag: 'ActForward' })),
	act(
		'wait',
		'ActWait',
		{ gone: goneText.schema, text: shownText.schema, milliseconds: milliseconds.schema },
		['wait'],
		scriptActions.wait
	),
	act(
		'click',
		'ActClick',
		{ ...pointFields, button: clickButton.schema, count: clickCount.schema },
		['click'],
		(input) =>
			Result.gen(function* () {
				const target = yield* decodeSpatial(input.ref, input.x, input.y, TARGET_CONFLICT_ERROR);
				const options = yield* decodeClickOptions(input);
				return Result.ok({ _tag: 'ActClick', target, ...options } as const);
			})
	),
	act('hover', 'ActHover', pointFields, ['hover'], (input) =>
		decodeSpatial(input.ref, input.x, input.y, TARGET_CONFLICT_ERROR).map((target) => ({
			_tag: 'ActHover',
			target
		}))
	),
	act(
		'drag',
		'ActDrag',
		{
			fromRef: { type: 'string', description: 'drag: start Refs ID' },
			fromX: { type: 'number', description: 'drag: start x px' },
			fromY: { type: 'number', description: 'drag: start y px' },
			toRef: { type: 'string', description: 'drag: end Refs ID' },
			toX: { type: 'number', description: 'drag: end x px' },
			toY: { type: 'number', description: 'drag: end y px' }
		},
		['drag'],
		(input) =>
			Result.gen(function* () {
				const from = yield* decodeSpatial(input.fromRef, input.fromX, input.fromY, DRAG_TARGET_ERROR);
				const to = yield* decodeSpatial(input.toRef, input.toX, input.toY, DRAG_TARGET_ERROR);
				return Result.ok({ _tag: 'ActDrag', from, to } as const);
			})
	),
	{
		name: 'scroll',
		branches: [scrollDeltaBranch, scrollEdgeBranch],
		bridge: ['scroll'],
		select: selectScroll
	},
	act('fill', 'ActFill', { submit: submit.schema }, ['fill'], decodeFill),
	act('keypress', 'ActKeypress', { key: key.schema }, ['keypress'], scriptActions.keypress),
	act('upload', 'ActUpload', { ...pointFields, sourcePaths }, ['upload'], (input) =>
		Result.gen(function* () {
			const target = yield* decodeSpatial(input.ref, input.x, input.y, TARGET_CONFLICT_ERROR);
			const sourcePaths = yield* decodeUploadPaths(input.sourcePaths);
			return Result.ok({ _tag: 'ActUpload', target, sourcePaths } as const);
		})
	),
	act(
		'dialog',
		'ActDialog',
		{ decision: decision.schema, promptText: promptText.schema },
		['dialog'],
		scriptActions.dialog
	),
	act('tab_switch', 'ActTabSwitch', { index: index.schema }, ['tabSwitch'], scriptActions.tabSwitch),
	act('viewport', 'ActViewport', { width: width.schema, height: height.schema }, [], (input) =>
		Result.gen(function* () {
			const w = yield* width.decode(input.width);
			const h = yield* height.decode(input.height);
			return Result.ok({ _tag: 'ActViewport', width: w, height: h } as const);
		})
	),
	act('media', 'ActMedia', { colorScheme: colorScheme.schema, reducedMotion: reducedMotion.schema }, [], (input) =>
		Result.gen(function* () {
			const color = yield* colorScheme.decode(input.colorScheme);
			const motion = yield* reducedMotion.decode(input.reducedMotion);
			return Result.ok({ _tag: 'ActMedia', colorScheme: color, reducedMotion: motion } as const);
		})
	),
	act('clipboard_access', 'ActClipboardAccess', { state: state.schema }, [], (input) =>
		state.decode(input.state).map((state) => ({ _tag: 'ActClipboardAccess', state }))
	),
	act('session_mode', 'ActSessionMode', { mode: mode.schema }, [], (input) =>
		mode
			.decode(input.mode)
			.map((mode) => ({ _tag: 'ActSessionMode', targetMode: mode === 'headed' ? 'Headed' : 'Headless' }))
	)
];

const READ_ROWS: readonly ReadRow[] = [
	{
		name: 'observe',
		tag: 'ReadObserve',
		fields: { clip: clip.schema },
		bridge: 'observe',
		decode(input) {
			return input.clip === undefined
				? Result.ok({ _tag: 'ReadObserve', clip: { _tag: 'None' } })
				: clip.decode(input.clip).map((rect) => ({ _tag: 'ReadObserve', clip: { _tag: 'Clip', rect } }));
		}
	},
	{
		name: 'find',
		tag: 'ReadFind',
		fields: { query: query.schema, scroll: scroll.schema },
		bridge: 'find',
		decode: scriptReads.find
	},
	{
		name: 'text',
		tag: 'ReadText',
		fields: { scope: scope.schema, ref: readRef.schema },
		bridge: 'read',
		decode: scriptReads.read
	},
	{
		name: 'diagnostics',
		tag: 'ReadDiagnostics',
		fields: { source: source.schema },
		bridge: 'diagnostics',
		decode: scriptReads.diagnostics
	},
	{
		name: 'downloads',
		tag: 'ReadDownloads',
		fields: { downloadId: downloadId.schema },
		bridge: 'downloads',
		decode: scriptReads.downloads
	},
	{ name: 'tabs', tag: 'ReadTabs', fields: {}, bridge: 'tabs', decode: () => Result.ok({ _tag: 'ReadTabs' }) },
	{
		name: 'clipboard',
		tag: 'ReadClipboard',
		fields: {},
		bridge: 'clipboard',
		decode: () => Result.ok({ _tag: 'ReadClipboard' })
	}
];

const ACT_BY_NAME = new Map<string, ActRow>();
const READ_BY_NAME = new Map<string, ReadRow>();
const CANONICAL_STEPS = new Set<ActTag>();
const CANONICAL_READS = new Set<ReadTag>();
const CANONICAL_BRIDGE = new Set<ScriptOp>();
for (const row of ACT_ROWS) {
	ACT_BY_NAME.set(row.name, row);
	for (const { tag } of row.branches) {
		CANONICAL_STEPS.add(tag);
	}
	for (const op of row.bridge) {
		CANONICAL_BRIDGE.add(op);
	}
}
for (const row of READ_ROWS) {
	READ_BY_NAME.set(row.name, row);
	CANONICAL_READS.add(row.tag);
	CANONICAL_BRIDGE.add(row.bridge);
}

export const canonicalOperationVocabulary: OperationAllowance = {
	steps: CANONICAL_STEPS,
	reads: CANONICAL_READS,
	bridge: CANONICAL_BRIDGE
};

export const MCP_INIT_INSTRUCTIONS = buildMcpInitInstructions({
	scripting: 'Enabled',
	allowance: canonicalOperationVocabulary,
	profile: 'ChromeDirect',
	credentials: { _tag: 'Disabled' }
});

const PAGE_ACT = new Set<string>(BROWSER_PAGE_WITHHELD_ACT);
const PAGE_READ = new Set<string>(BROWSER_PAGE_WITHHELD_READ);

export function permitsScriptOperation(
	op: ScriptOp,
	configured: OperationAllowance,
	live: OperationAllowance
): boolean {
	return (
		configured.bridge.has(op) &&
		live.bridge.has(op) &&
		(ACT_ROWS.some(
			(row) =>
				row.bridge.includes(op) &&
				row.branches.some(({ tag }) => configured.steps.has(tag) && live.steps.has(tag))
		) ||
			READ_ROWS.some(({ bridge, tag }) => bridge === op && configured.reads.has(tag) && live.reads.has(tag)))
	);
}

export type AllowanceSource =
	| { readonly _tag: 'Driver'; readonly declared: DriverCapabilities }
	| { readonly _tag: 'Connection'; readonly config: ConnectionConfig };

export function deriveOperationAllowance(
	source: AllowanceSource,
	profile: ToolProfile,
	modeSwitch: PlanPolicy['modeSwitch'],
	uploads: 'Offered' | 'Denied',
	scripting: PlanPolicy['scripting']
): OperationAllowance {
	const capability =
		source._tag === 'Driver'
			? ({ _tag: 'Declared', value: source.declared } as const)
			: source.config._tag === 'Launch'
				? ({ _tag: 'Owned' } as const)
				: ({ _tag: 'Borrowed' } as const);
	const steps = new Set<ActTag>();
	const reads = new Set<ReadTag>();
	const bridge = new Set<ScriptOp>();
	function permitBridge(op: ScriptOp): void {
		if (scripting === 'Enabled' && (capability._tag !== 'Declared' || capability.value.operations.bridge.has(op))) {
			bridge.add(op);
		}
	}
	for (const row of ACT_ROWS) {
		if (profile !== 'ChromeDirect' && PAGE_ACT.has(row.name)) {
			continue;
		}
		for (const { tag } of row.branches) {
			if (
				(tag === 'ActSessionMode' && modeSwitch === 'Disabled') ||
				(tag === 'ActUpload' &&
					(uploads === 'Denied' ||
						(capability._tag === 'Declared' && capability.value.uploadTransport._tag === 'Unsupported'))) ||
				(tag === 'ActClipboardAccess' &&
					(capability._tag === 'Borrowed' ||
						(capability._tag === 'Declared' && capability.value.permissionWrites !== 'Owned'))) ||
				(capability._tag === 'Declared' && !capability.value.operations.steps.has(tag))
			) {
				continue;
			}
			steps.add(tag);
			for (const op of row.bridge) {
				permitBridge(op);
			}
		}
	}
	for (const row of READ_ROWS) {
		if (
			!(capability._tag === 'Borrowed' && row.tag === 'ReadDownloads') &&
			(profile === 'ChromeDirect' || !PAGE_READ.has(row.name)) &&
			(capability._tag !== 'Declared' || capability.value.operations.reads.has(row.tag))
		) {
			reads.add(row.tag);
			permitBridge(row.bridge);
		}
	}
	return { steps, reads, bridge };
}

function decodeAct(raw: Body, profile: FillProfile, policy: PlanPolicy): Result<Command, RefusedError> {
	const ss = decodeScreenshot(raw.screenshot, policy.defaultScreenshot);
	if (ss.isErr()) {
		return Result.ok(invalidArgs('Act', ss.error));
	}
	const list = isJsonArray(raw.steps) ? raw.steps : [];
	const count = cardinality(list.length, BROWSER_MAX_BATCH_STEPS);
	const steps: DecodedStep[] = [];
	for (const item of list) {
		if (item === null) {
			return Result.err(refusedError(INPUT_ERROR));
		}
		const input = isBody(item) ? item : EMPTY;
		const name = isString(input.action) ? input.action : 'unknown';
		if (policy.profile !== 'ChromeDirect' && PAGE_ACT.has(name)) {
			return Result.err(refusedError(`This browser is the person's own page, so ${name} is not available.`));
		}
		if (name === 'session_mode') {
			if (policy.modeSwitch !== 'Enabled') {
				return Result.err(refusedError(SESSION_MODE_UNAVAILABLE_ERROR));
			}
			if (list.length > 1) {
				return Result.err(refusedError(SESSION_MODE_SOLO_ERROR));
			}
		}
		const row = ACT_BY_NAME.get(name);
		let command: DecodedStep['command'];
		if (row === undefined) {
			command = invalidArgs('UnknownAction', 'Unknown browser_act action.');
		} else {
			const branch = row.select(input);
			if (!policy.allowance.steps.has(branch.tag)) {
				return Result.err(refusedError(`Browser action ${name} is not available for this session.`));
			}
			if (count === 'Invalid' && name !== 'fill') {
				continue;
			}
			const decoded = branch.decode(input, profile);
			const outcome = decoded.isOk() ? decoded.value : decoded.error;
			if (!isString(outcome) && outcome._tag === 'AdmissionDenied') {
				return Result.err(refusedError(outcome.message));
			}
			command = isString(outcome) ? invalidArgs(branch.tag, outcome) : outcome;
		}
		if (count !== 'Invalid') {
			steps.push({ raw: item, label: name, command });
		}
	}
	if (!isNonEmpty(steps)) {
		return Result.ok(invalidArgs('Act', STEPS_ERROR));
	}
	return Result.ok({ _tag: 'Act', screenshot: ss.value, steps });
}

function decodeRead(raw: Body, policy: PlanPolicy): Result<Command, RefusedError> {
	const name = isString(raw.mode) ? raw.mode : '';
	if (policy.profile !== 'ChromeDirect' && PAGE_READ.has(name)) {
		return Result.err(refusedError(`This browser is the person's own page, so ${name} is not available.`));
	}
	const row = READ_BY_NAME.get(name);
	if (row === undefined) {
		return Result.ok(invalidArgs('UnknownAction', 'Unknown browser_read mode.'));
	}
	if (!policy.allowance.reads.has(row.tag)) {
		return Result.err(refusedError(`Browser read mode ${name} is not available for this session.`));
	}
	return Result.ok(decodedCommand(row.tag, row.decode(raw)));
}

const unopenedItem = textField(PILOT_UNOPENED_ITEM_MAX, UNOPENED_ERROR, '', 1, true);
const unopenedSchema = {
	type: 'array',
	items: unopenedItem.schema,
	maxItems: PILOT_UNOPENED_MAX,
	description: 'areas within the request you could still open read-only'
};
const accountName = basicText('Invalid account username.', '', 1, PILOT_ACCOUNT_USERNAME_MAX);
const accountSchema = {
	type: 'object',
	properties: { username: accountName.schema },
	required: ['username'],
	description: 'only after creating your own account: the username it signs in with'
};

const OBSERVATIONS = new Set<string>(CANONICAL_READS).add('CaptureSnapshot');

export function admissionOf(command: Command): AdmissionKind {
	if (command._tag === 'Act') {
		const first = command.steps[0].command;
		switch (first._tag === 'InvalidArguments' ? first.of : first._tag) {
			case 'ActDialog':
				return 'ResolvePrompt';
			case 'ActSessionMode':
				return first._tag === 'InvalidArguments' ? 'Invalid' : 'SwitchMode';
			default:
				return 'Write';
		}
	}
	const tag = command._tag === 'InvalidArguments' ? command.of : command._tag;
	if (OBSERVATIONS.has(tag)) {
		return 'Observe';
	}
	switch (tag) {
		case 'AskUser':
			return 'Ask';
		case 'Complete':
			return 'Commit';
		default:
			return 'Write';
	}
}

function define(name: string, description: string, properties: Schemas, ...required: string[]): JsonSchemaTool {
	return { name, description, parameters: { type: 'object', properties, required } };
}

function deepFreeze<A>(value: A): A {
	if (isObject(value)) {
		for (const child of Object.values(value)) {
			deepFreeze(child);
		}
		Object.freeze(value);
	}
	return value;
}

const SNAPSHOT_TOOL = define(
	BROWSER_TOOL_IDS.snapshot,
	`Save this fully loaded screen as evidence without ending the request or browser session. At most ${SNAPSHOT_LIMIT} per request; the final screen is always kept besides them.`,
	{ summary: snapshotSummary.schema },
	'summary'
);
const ASK_TOOL = define(
	BROWSER_TOOL_IDS.askUser,
	'Hand the page to the user for something only they can do, such as signing in. Returns immediately while the user has control; wait for the next message with the updated page when they hand control back.',
	{ reason: askReason.schema },
	'reason'
);
const ACT_END = { None: 'visible Text.', Auto: 'one final screenshot (defaults to screenshot: "auto").' } as const;
const SCRIPT_END = { None: 'text observation.', Auto: 'observation (defaults to screenshot: "auto").' } as const;
function actDescription(policy: PlanPolicy): string {
	const { steps } = policy.allowance;
	const fill = steps.has('ActFill') && steps.has('ActClick') ? ' (e.g. fill + click submit)' : '';
	const route = scriptActs(policy)
		? ` For multi-screen flows, checklists, or loops, use \`${BROWSER_TOOL_IDS.script}\`.`
		: '';
	return `Run 1–${BROWSER_MAX_BATCH_STEPS} actions on the current screen in one turn${fill}.${route} Stops on first failure or unhandled dialog; returns Page state, Outline, Facts, Refs, and ${ACT_END[policy.defaultScreenshot]}`;
}
function scriptDescription(policy: PlanPolicy): string {
	const scope = scriptActs(policy)
		? 'flows across screens, item loops, checklists, pagination, and audits'
		: 'several reads and checks';
	return `Default for ${scope} in one turn: async JS with real \`browser.*\` calls (max ${BROWSER_MAX_SCRIPT_CALLS} calls, ${SCRIPT_WALL_MS / 1_000}s); returns JSON + one final ${SCRIPT_END[policy.defaultScreenshot]}`;
}
function readDescription(reads: OperationAllowance['reads']): string {
	const hints: string[] = [];
	if (reads.has('ReadObserve')) {
		hints.push('only observe returns a JPEG');
	}
	if (reads.has('ReadFind')) {
		hints.push('find scrolls unless scroll: false');
	}
	return hints.length === 0 ? 'Inspect page state.' : `Inspect page state (${hints.join('; ')}).`;
}

const planCache = new Map<string, ToolPlan>();

function sorted(values: ReadonlySet<string>): string[] {
	return [...values].sort();
}

export function resolveToolPlan(policy: PlanPolicy): ToolPlan {
	const { steps, reads, bridge } = policy.allowance;
	const key = JSON.stringify({ ...policy, allowance: [sorted(steps), sorted(reads), sorted(bridge)] });
	const cached = planCache.get(key);
	if (cached !== undefined) {
		return cached;
	}
	const plan = buildToolPlan(policy);
	planCache.set(key, plan);
	return plan;
}

function buildToolPlan(input: PlanPolicy): ToolPlan {
	const policy: PlanPolicy = scriptingAdvertised(input) ? input : { ...input, scripting: 'Withheld' };
	const profile = projectFillPolicy(policy);
	const actions: string[] = [];
	const actionFields: Record<string, JsonSchemaObject> = {};
	actionFields.action = { type: 'string', enum: actions };
	for (const row of ACT_ROWS) {
		for (const branch of row.branches) {
			if (!policy.allowance.steps.has(branch.tag)) {
				continue;
			}
			if (actions.at(-1) !== row.name) {
				actions.push(row.name);
			}
			if (branch.tag === 'ActFill') {
				actionFields.fields = fillSchema(profile);
			}
			addFields(actionFields, branch.fields);
		}
	}
	const modes: string[] = [];
	const readFields: Record<string, JsonSchemaObject> = {};
	readFields.mode = { type: 'string', enum: modes };
	for (const row of READ_ROWS) {
		if (policy.allowance.reads.has(row.tag)) {
			modes.push(row.name);
			addFields(readFields, row.fields);
		}
	}
	const tools: JsonSchemaTool[] = [];
	const completion =
		policy.completion._tag === 'Enabled'
			? compileCompletion(policy.completion.descriptor)
			: ({ _tag: 'Disabled', snapshots: 'Disabled' } as const);
	const { snapshots } = completion;
	const scriptGuide = buildScriptNote(policy);
	if (snapshots === 'Enabled') {
		tools.push(SNAPSHOT_TOOL);
	}
	if (actions.length > 0) {
		const steps = objectListSchema(
			{
				type: 'object',
				properties: actionFields,
				required: ['action']
			},
			BROWSER_MAX_BATCH_STEPS,
			`1 to ${BROWSER_MAX_BATCH_STEPS} actions in order`
		);
		tools.push(
			define(
				BROWSER_TOOL_IDS.act,
				actDescription(policy),
				{ steps, screenshot: SCREENSHOT_PARAMS[policy.defaultScreenshot] },
				'steps'
			)
		);
	}
	if (modes.length > 0) {
		tools.push(define(BROWSER_TOOL_IDS.read, readDescription(policy.allowance.reads), readFields, 'mode'));
	}
	if (policy.scripting === 'Enabled') {
		tools.push(
			define(
				BROWSER_TOOL_IDS.script,
				scriptDescription(policy),
				{ code: scriptCode.schema, screenshot: SCREENSHOT_PARAMS[policy.defaultScreenshot] },
				'code'
			)
		);
	}
	if (completion._tag === 'Enabled') {
		tools.push(completion.tool);
	}
	if (policy.askUser === 'Enabled') {
		tools.push(ASK_TOOL);
	}
	return Object.freeze({
		tools: deepFreeze(tools),
		instructions: buildBrowserInstructions(policy),
		scriptGuide,
		signature: JSON.stringify(tools),
		decode
	});

	function decode(tool: string, raw: RawToolInput): Result<Command, RefusedError> {
		switch (tool) {
			case BROWSER_TOOL_IDS.act:
				return isBody(raw) ? decodeAct(raw, profile, policy) : Result.ok(invalidArgs('Act', INPUT_ERROR));
			case BROWSER_TOOL_IDS.read:
				return isBody(raw) ? decodeRead(raw, policy) : Result.ok(invalidArgs('UnknownAction', INPUT_ERROR));
			case BROWSER_TOOL_IDS.script:
				if (policy.scripting === 'Withheld') {
					return Result.err(refusedError('Browser scripting is not enabled for this session.'));
				}
				return fromBody('Script', raw, (body) =>
					Result.gen(function* () {
						const screenshot = yield* decodeScreenshot(body.screenshot, policy.defaultScreenshot);
						const code = yield* scriptCode.decode(body.code);
						return Result.ok({ _tag: 'Script', code, screenshot } as const);
					})
				);
			case BROWSER_TOOL_IDS.snapshot:
				return snapshots === 'Enabled'
					? fromBody('CaptureSnapshot', raw, (body) =>
							snapshotSummary
								.decode(body.summary)
								.map((summary) => ({ _tag: 'CaptureSnapshot', summary }))
						)
					: Result.err(refusedError('This session cannot collect screenshots.'));
			case BROWSER_TOOL_IDS.askUser:
				return fromBody('AskUser', raw, (body) =>
					askReason.decode(body.reason).map((reason) => ({ _tag: 'AskUser', reason }))
				);
			default:
				return completion._tag === 'Enabled' && tool === completion.tool.name
					? fromBody('Complete', raw, completion.decode)
					: Result.err(refusedError('Unknown browser-use tool: ' + tool));
		}
	}
}

function decodedCommand(of: string, decoded: Result<Command, string>): Command {
	return decoded.isOk() ? decoded.value : invalidArgs(of, decoded.error);
}

function fromBody(
	of: string,
	raw: RawToolInput,
	decode: (body: Body) => Result<Command, string>
): Result<Command, never> {
	return Result.ok(isBody(raw) ? decodedCommand(of, decode(raw)) : invalidArgs(of, INPUT_ERROR));
}

function decodeUnopened(input: RawToolInput, policy: CompletionDescriptor['unopened']): Result<string[], string> {
	if (policy === 'Disabled' || !isJsonArray(input) || input.length > PILOT_UNOPENED_MAX) {
		return Result.err(UNOPENED_ERROR);
	}
	return Result.gen(function* () {
		const entries: string[] = [];
		for (const value of input) {
			entries.push(yield* unopenedItem.decode(value));
		}
		return Result.ok(entries);
	});
}

function compileCompletion(descriptor: CompletionDescriptor) {
	const status = enumField('status', descriptor.statuses, '', 'status is not allowed by this browser-use session.');
	const summary = textField(descriptor.summaryMaxLength, summaryError(descriptor.summaryMaxLength), '', 1, true);
	const properties: Record<string, JsonSchemaObject> = {};
	properties.status = status.schema;
	properties.summary = summary.schema;
	if (descriptor.account === 'Enabled') {
		properties.account = accountSchema;
	}
	if (descriptor.unopened === 'Enabled') {
		properties.unopened = unopenedSchema;
	}
	return {
		_tag: 'Enabled' as const,
		snapshots: descriptor.snapshots,
		tool: define(
			descriptor.toolId,
			'Complete this browser-use session exactly once with the agent-specific status and summary.',
			properties,
			'status',
			'summary'
		),
		decode(this: void, raw: Body): Result<CompleteCommand, string> {
			return Result.gen(function* () {
				const statusValue = yield* status.decode(raw.status);
				const summaryValue = yield* summary.decode(raw.summary);
				const unopened: CompleteCommand['unopened'] =
					raw.unopened === undefined
						? { _tag: 'Omitted' }
						: { _tag: 'Supplied', entries: yield* decodeUnopened(raw.unopened, descriptor.unopened) };
				const username =
					descriptor.account === 'Enabled' && isBody(raw.account)
						? accountName.decode(raw.account.username)
						: undefined;
				return Result.ok<CompleteCommand>({
					_tag: 'Complete',
					status: statusValue,
					summary: summaryValue,
					unopened,
					...(username?.isOk() && { account: { username: username.value } })
				});
			});
		}
	};
}
