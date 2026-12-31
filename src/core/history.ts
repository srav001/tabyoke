import { Result } from 'better-result';

import { BROWSER_TOOL_IDS, HISTORY_KEEP_SHOTS, HISTORY_RESET_EVERY } from './constants.ts';
import type { JsonValue } from './format.ts';
import { isJsonArray, isRecord, isString, presence } from './guards.ts';

export type HistoryEndpoint = '/responses' | '/chat/completions';

export type HistoryCompactionResult =
	| { readonly _tag: 'Unchanged' }
	| { readonly _tag: 'Trimmed'; readonly body: string }
	| { readonly _tag: 'Reset'; readonly body: string; readonly side: string }
	| { readonly _tag: 'Invalid'; readonly message: string };

const WARM_MAX_TOKENS = 16;
const PLACEHOLDER_TEXT = 'Screenshot omitted: superseded by a newer screen.';
const RESPONSES_PLACEHOLDER = { type: 'input_text', text: PLACEHOLDER_TEXT };
const TEXT_PLACEHOLDER = { type: 'text', text: PLACEHOLDER_TEXT };
const BROWSER_IMAGE_NAME = 'browser.jpg';
const DIRECT_ROLES: readonly string[] = ['user', 'developer', 'system'];
const CHAT_SCREENSHOT_MARKER = /(?:^|\n)(?:Clipped s|S)creenshot: /;
const FULL_REFS = 'Refs:\n';
const REFS_PREFIXES = [FULL_REFS, 'Refs [delta', 'Refs: unchanged.'];
const INLINE_REFS_PREFIXES = REFS_PREFIXES.map((prefix) => '\n' + prefix);
const REF_EPOCH_RE = /\br([1-9][0-9]{0,14})e[1-9][0-9]{0,3}\b/;
const DEFAULT_TOOL_NAMES: readonly string[] = [
	BROWSER_TOOL_IDS.act,
	BROWSER_TOOL_IDS.read,
	BROWSER_TOOL_IDS.script,
	BROWSER_TOOL_IDS.snapshot
];

type HistoryObject = Record<string, JsonValue>;
type TextType = 'input_text' | 'text';
type ImageType = 'input_image' | 'image_url';
type ParsedEpoch = { readonly _tag: 'None' } | { readonly _tag: 'Epoch'; readonly value: number };
type RefBlock =
	| { readonly _tag: 'None' }
	| {
			readonly _tag: 'Full' | 'Delta';
			readonly epoch: ParsedEpoch;
			readonly placement: 'Inline' | 'Separated';
			strip(): void;
	  };

interface Shot {
	readonly turnStart: number;
	omit(): void;
}

interface PendingTool {
	readonly index: number;
	readonly start: number;
	readonly refs: RefBlock;
}

type PendingTools = { scan: 'AllImages' | 'LabeledOnly'; readonly tools: PendingTool[] };

type ImageParts = { readonly content: JsonValue[]; readonly images: readonly number[] };
type Inspection = { readonly refs: RefBlock } & (
	| ({ readonly _tag: 'Inline' } & ImageParts)
	| { readonly _tag: 'PendingScreenshot' | 'NoScreenshot' }
);
type ImageOwner =
	| { readonly _tag: 'Single'; readonly tool: PendingTool }
	| { readonly _tag: 'Paired'; readonly tools: readonly PendingTool[] };

const NONE = { _tag: 'None' } as const;
const NO_CALL = { _tag: 'Absent' } as const;
const UNCHANGED = { _tag: 'Unchanged' } as const;
const EMPTY_INSPECTION: Inspection = { _tag: 'NoScreenshot', refs: NONE };

function isTextPart(value: JsonValue | undefined, type: TextType): value is { text: string } {
	return isRecord(value) && value.type === type && isString(value.text);
}

function trimCount(count: number): number {
	return Math.max(0, Math.floor((count - HISTORY_KEEP_SHOTS) / HISTORY_RESET_EVERY) * HISTORY_RESET_EVERY);
}

function steppedTrim(
	raw: string,
	body: HistoryObject,
	shots: readonly Shot[],
	warm: (turnStart: number) => string
): HistoryCompactionResult {
	const first = trimCount(shots.length);
	const next = trimCount(shots.length + 1);
	if (next === 0) {
		return UNCHANGED;
	}
	let main = raw;
	for (const [index, shot] of shots.entries()) {
		if (first > 0 && index === first) {
			main = JSON.stringify(body);
		}
		if (index === next) {
			if (first === next || shot.turnStart === 0) {
				return first > 0 ? { _tag: 'Trimmed', body: main } : UNCHANGED;
			}
			return { _tag: 'Reset', body: main, side: warm(shot.turnStart) };
		}
		shot.omit();
	}
	return UNCHANGED;
}

function refBlock(text: string, start: number, placement: 'Inline' | 'Separated', strip: () => void): RefBlock {
	const match = REF_EPOCH_RE.exec(text.slice(start));
	return {
		_tag: text.startsWith(FULL_REFS, start) ? 'Full' : 'Delta',
		epoch: match === null ? NONE : { _tag: 'Epoch', value: Number(match[1]) },
		placement,
		strip
	};
}

function inlineRefs(text: string, stripAt: (at: number) => void): RefBlock {
	let at = -1;
	for (const prefix of INLINE_REFS_PREFIXES) {
		at = Math.max(at, text.lastIndexOf(prefix));
	}
	return at < 0 ? NONE : refBlock(text, at + 1, 'Inline', () => stripAt(at));
}

function createEpochTracker() {
	let activeEpoch: ParsedEpoch = NONE;
	let lastFullIndex = -1;
	function transition(index: number, refs: RefBlock): void {
		if (refs._tag === 'None') {
			return;
		}
		if (refs._tag === 'Full') {
			lastFullIndex = index;
		}
		if (refs._tag === 'Full' || refs.epoch._tag === 'Epoch') {
			activeEpoch = refs.epoch;
		}
	}
	function shouldStrip(index: number, block: Exclude<RefBlock, { _tag: 'None' }>): boolean {
		return (
			index < lastFullIndex ||
			(block.epoch._tag === 'Epoch' && activeEpoch._tag === 'Epoch' && block.epoch.value !== activeEpoch.value)
		);
	}
	return { transition, shouldStrip };
}

function screenshotOf(text: string): 'PendingScreenshot' | 'NoScreenshot' {
	return CHAT_SCREENSHOT_MARKER.test(text) ? 'PendingScreenshot' : 'NoScreenshot';
}

function inspectField(
	container: HistoryObject,
	field: 'output' | 'content',
	textType: TextType,
	imageType: ImageType
): Inspection {
	const raw = container[field];
	if (isString(raw)) {
		return {
			_tag: screenshotOf(raw),
			refs: inlineRefs(raw, (at) => {
				container[field] = raw.slice(0, at);
			})
		};
	}
	if (!isJsonArray(raw)) {
		return EMPTY_INSPECTION;
	}
	// SAFETY: The compactor owns this freshly parsed tree; the guard only narrows to readonly.
	const content = raw as JsonValue[];
	const images: number[] = [];
	let screenshot: 'PendingScreenshot' | 'NoScreenshot' = 'NoScreenshot';
	const second = content.length === 2 || content.length === 3 ? content[1] : undefined;
	let refs: RefBlock = NONE;
	if (isTextPart(second, textType) && REFS_PREFIXES.some((prefix) => second.text.startsWith(prefix))) {
		refs = refBlock(second.text, 0, 'Separated', () => {
			if (content[1] === second) {
				content.splice(1, 1);
			}
		});
	}
	for (const [index, value] of content.entries()) {
		if (isRecord(value) && value.type === imageType) {
			images.push(index);
			continue;
		}
		if (!isTextPart(value, textType)) {
			continue;
		}
		if (screenshot === 'NoScreenshot') {
			screenshot = screenshotOf(value.text);
		}
		if (refs._tag === 'None') {
			refs = inlineRefs(value.text, (at) => {
				value.text = value.text.slice(0, at);
			});
		}
	}
	return images.length > 0 ? { _tag: 'Inline', content, images, refs } : { _tag: screenshot, refs };
}

function addShots(
	shots: Shot[],
	{ content, images }: ImageParts,
	placeholder: JsonValue,
	epochs: ReturnType<typeof createEpochTracker>,
	owner: ImageOwner
) {
	const count = owner._tag === 'Paired' ? Math.min(images.length, owner.tools.length) : images.length;
	for (let i = 0; i < count; i++) {
		const imageIndex = images[i]!;
		const image = content[imageIndex]!;
		const { start, index, refs } = owner._tag === 'Single' ? owner.tool : owner.tools[i]!;
		shots.push({
			turnStart: start,
			omit() {
				const at =
					owner._tag === 'Single' && refs._tag !== 'None' && refs.placement === 'Separated'
						? content.indexOf(image)
						: imageIndex;
				content[at] = placeholder;
				if (refs._tag !== 'None' && epochs.shouldStrip(index, refs)) {
					refs.strip();
				}
			}
		});
	}
}

function pairedImages(content: readonly JsonValue[], scan: PendingTools['scan']): number[] {
	const indices: number[] = [];
	for (const [index, part] of content.entries()) {
		if (isRecord(part) && part.type === 'image_url') {
			const previous = content[index - 1];
			if (scan === 'AllImages' || (isTextPart(previous, 'text') && previous.text === BROWSER_IMAGE_NAME)) {
				indices.push(index);
			}
		} else if (scan === 'AllImages') {
			scan = 'LabeledOnly';
			indices.length = 0;
		}
	}
	return indices;
}

export function compactBrowserHistory(
	endpoint: HistoryEndpoint,
	rawBody: string,
	toolNames: readonly string[] = DEFAULT_TOOL_NAMES
): HistoryCompactionResult {
	const parsed = Result.try((): JsonValue => JSON.parse(rawBody));
	if (parsed.isErr() || !isRecord(parsed.value)) {
		return { _tag: 'Invalid', message: 'Invalid JSON request body.' };
	}
	const body = parsed.value;
	const responses = endpoint === '/responses';
	const messages = responses ? body.input : body.messages;
	if (!isJsonArray(messages)) {
		return UNCHANGED;
	}
	const calls = new Map<string, number>();
	const shots: Shot[] = [];
	const epochs = createEpochTracker();
	const pending: PendingTools = { scan: 'AllImages', tools: [] };
	let turnStart = 0;

	function record(item: HistoryObject, index: number, callId: JsonValue | undefined) {
		const call = isString(callId) ? presence(calls, callId) : NO_CALL;
		if (call._tag === 'Absent') {
			pending.scan = 'LabeledOnly';
			return;
		}
		const inspection = responses
			? inspectField(item, 'output', 'input_text', 'input_image')
			: inspectField(item, 'content', 'text', 'image_url');
		const { refs } = inspection;
		const tool = { index, start: call.value, refs };
		epochs.transition(index, refs);
		if (inspection._tag === 'Inline') {
			addShots(shots, inspection, responses ? RESPONSES_PLACEHOLDER : TEXT_PLACEHOLDER, epochs, {
				_tag: 'Single',
				tool
			});
		} else if (!responses && inspection._tag === 'PendingScreenshot') {
			pending.tools.push(tool);
		}
	}

	function resetPending() {
		pending.scan = 'AllImages';
		pending.tools.length = 0;
	}

	for (const [index, item] of messages.entries()) {
		if (!isRecord(item)) {
			continue;
		}
		if (responses && isString(item.call_id)) {
			if (item.type === 'function_call' && isString(item.name) && toolNames.includes(item.name)) {
				calls.set(item.call_id, turnStart);
			} else if (item.type === 'function_call_output') {
				record(item, index, item.call_id);
				turnStart = index + 1;
			}
			continue;
		}
		const { role } = item;
		if (!isString(role)) {
			continue;
		}
		if (!responses) {
			if (role === 'tool') {
				record(item, index, item.tool_call_id);
				turnStart = index + 1;
				continue;
			}
			if (role === 'assistant' && isJsonArray(item.tool_calls)) {
				for (const call of item.tool_calls) {
					if (
						isRecord(call) &&
						isString(call.id) &&
						isRecord(call.function) &&
						isString(call.function.name)
					) {
						if (toolNames.includes(call.function.name)) {
							calls.set(call.id, turnStart);
						} else {
							calls.delete(call.id);
						}
					}
				}
			} else if (role === 'user' && pending.tools.length > 0 && isJsonArray(item.content)) {
				// SAFETY: These parts belong to the compactor's freshly parsed tree.
				const content = item.content as JsonValue[];
				const images = pairedImages(content, pending.scan);
				addShots(shots, { content, images }, TEXT_PLACEHOLDER, epochs, {
					_tag: 'Paired',
					tools: pending.tools
				});
			}
			resetPending();
		}
		if (DIRECT_ROLES.includes(role)) {
			turnStart = index + 1;
		}
	}
	return steppedTrim(rawBody, body, shots, (start) => {
		const prefix = messages.slice(0, start);
		if (responses) {
			return JSON.stringify({ ...body, input: prefix, max_output_tokens: WARM_MAX_TOKENS, stream: false });
		}
		// EDGE_CASE: Non-streaming warmups cannot include stream_options or max_completion_tokens.
		return JSON.stringify({
			...body,
			messages: prefix,
			max_tokens: WARM_MAX_TOKENS,
			max_completion_tokens: undefined,
			stream_options: undefined,
			stream: false
		});
	});
}
