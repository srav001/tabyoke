import { Result } from 'better-result';

import type { SiteCookie } from '../core/control.ts';
import type { DriverPrompt, Point } from '../core/driver.ts';
import { refusedError } from '../core/errors.ts';
import type { RefusedError } from '../core/errors.ts';
import type { JsonRecord, JsonValue } from '../core/format.ts';
import { isBoolean, isFiniteNumber, isJsonArray, isRecord, isString } from '../core/guards.ts';
import type { Presence } from '../core/guards.ts';
import { reportPrivateOperationFailure } from '../core/privacy.ts';
import type { ViewportSize } from '../core/session-machine.ts';
import type { NormalizedAxNode, OpenerRef } from '../shared/browser-semantics.ts';

type Decoded<A> = Result<A, RefusedError>;

const ABSENT = { _tag: 'Absent' } as const;

function invalid(thing: string): Decoded<never> {
	return Result.err(refusedError(`Chromium sent an invalid ${thing}.`));
}

export function consumeEvent<A>(method: string, applied: Decoded<A>): void {
	if (applied.isErr()) {
		reportPrivateOperationFailure('decode ' + method);
	}
}

function optionalString(raw: JsonValue | undefined): Presence<string> {
	return isString(raw) ? { _tag: 'Present', value: raw } : ABSENT;
}

function decodeList<A>(
	raw: JsonValue | undefined,
	thing: string,
	decode: (item: JsonValue) => Decoded<A>
): Decoded<A[]> {
	return isJsonArray(raw) ? Result.all(raw.map(decode)) : invalid(thing);
}

export function decodeReply(result: JsonValue | undefined): Decoded<JsonRecord> {
	return isRecord(result) ? Result.ok(result) : invalid('reply');
}

export function decodeTargetId({ targetId }: JsonRecord): Decoded<{ readonly targetId: string }> {
	return isString(targetId) ? Result.ok({ targetId }) : invalid('target id');
}

export function decodeSession({ sessionId }: JsonRecord): Decoded<{ readonly sessionId: string }> {
	return isString(sessionId) ? Result.ok({ sessionId }) : invalid('session id');
}

export interface TargetInfo {
	readonly targetId: string;
	readonly type: string;
	readonly opener: OpenerRef;
	readonly browserContextId: Presence<string>;
}

export function decodeTarget({ targetInfo }: JsonRecord): Decoded<TargetInfo> {
	if (!isRecord(targetInfo)) {
		return invalid('target');
	}
	const { targetId, type, openerId, browserContextId } = targetInfo;
	return isString(targetId) && isString(type)
		? Result.ok({
				targetId,
				type,
				opener: isString(openerId) ? { _tag: 'Opener', tabId: openerId } : { _tag: 'None' },
				browserContextId: optionalString(browserContextId)
			})
		: invalid('target');
}

export interface AttachedTarget {
	readonly sessionId: string;
	readonly start: 'Paused' | 'Running';
	readonly target: TargetInfo;
}

export function decodeAttachedTarget(params: JsonRecord): Decoded<AttachedTarget> {
	const paused = params.waitingForDebugger;
	return Result.gen(function* () {
		const { sessionId } = yield* decodeSession(params);
		const target = yield* decodeTarget(params);
		if (!isBoolean(paused)) {
			return invalid('attached target');
		}
		const start: 'Paused' | 'Running' = paused ? 'Paused' : 'Running';
		return Result.ok({ sessionId, start, target });
	});
}

export interface Frame {
	readonly id: string;
	readonly loaderId: string;
	// EDGE_CASE: Carries the fragment, which the protocol reports apart from the address.
	readonly url: string;
}

export interface FrameTree extends Frame {
	readonly childFrames: readonly FrameTree[];
}

function decodeFrame(raw: JsonValue | undefined): Decoded<Frame> {
	if (!isRecord(raw)) {
		return invalid('frame');
	}
	const { id, loaderId, url, urlFragment } = raw;
	return isString(id) && isString(loaderId) && isString(url)
		? Result.ok({ id, loaderId, url: isString(urlFragment) ? url + urlFragment : url })
		: invalid('frame');
}

function decodeSubtree(raw: JsonValue | undefined): Decoded<FrameTree> {
	if (!isRecord(raw)) {
		return invalid('frame tree');
	}
	const { frame, childFrames = [] } = raw;
	return Result.gen(function* () {
		const own = yield* decodeFrame(frame);
		const children = yield* decodeList(childFrames, 'frame tree', decodeSubtree);
		return Result.ok({ ...own, childFrames: children });
	});
}

export function decodeFrameTree({ frameTree }: JsonRecord): Decoded<FrameTree> {
	return decodeSubtree(frameTree);
}

type Thrown = { readonly text: string; readonly thrown: Presence<JsonRecord> };

function decodeException(raw: JsonValue | undefined): Decoded<Thrown> {
	if (!isRecord(raw) || !isString(raw.text)) {
		return invalid('script exception');
	}
	const { text, exception } = raw;
	return Result.ok({ text, thrown: isRecord(exception) ? { _tag: 'Present', value: exception } : ABSENT });
}

export type Evaluation =
	| { readonly _tag: 'Returned'; readonly value: JsonValue; readonly objectId: Presence<string> }
	| { readonly _tag: 'Threw'; readonly text: string; readonly description: Presence<string> };

export function decodeEvaluation({ result, exceptionDetails }: JsonRecord): Decoded<Evaluation> {
	if (exceptionDetails !== undefined) {
		return decodeException(exceptionDetails).map(({ text, thrown }): Evaluation => ({
			_tag: 'Threw',
			text,
			description: thrown._tag === 'Present' ? optionalString(thrown.value.description) : thrown
		}));
	}
	return isRecord(result)
		? Result.ok({ _tag: 'Returned', value: result.value ?? null, objectId: optionalString(result.objectId) })
		: invalid('script result');
}

export function decodeValue(reply: JsonRecord): Decoded<JsonValue> {
	return decodeEvaluation(reply).andThen((evaluation): Decoded<JsonValue> => {
		if (evaluation._tag === 'Returned') {
			return Result.ok(evaluation.value);
		}
		const { description, text } = evaluation;
		return Result.err(refusedError(description._tag === 'Present' ? description.value : text));
	});
}

export type Navigation =
	| { readonly _tag: 'Download' }
	| { readonly _tag: 'Failed'; readonly message: string; readonly dispatched: 'Yes' | 'No' }
	| {
			readonly _tag: 'Started';
			readonly frameId: string;
			readonly loader: { readonly _tag: 'NewDocument'; readonly id: string } | { readonly _tag: 'SameDocument' };
	  };

export function decodeNavigate({ frameId, loaderId, errorText, isDownload }: JsonRecord): Decoded<Navigation> {
	if (isDownload === true) {
		return Result.ok({ _tag: 'Download' });
	}
	if (isString(errorText) && errorText !== '') {
		// EDGE_CASE: Chromium names no loader when it sent nothing, as for a dismissed beforeunload.
		return Result.ok({ _tag: 'Failed', message: errorText, dispatched: isString(loaderId) ? 'Yes' : 'No' });
	}
	return isString(frameId)
		? Result.ok({
				_tag: 'Started',
				frameId,
				loader: isString(loaderId) ? { _tag: 'NewDocument', id: loaderId } : { _tag: 'SameDocument' }
			})
		: invalid('navigation');
}

export interface HistoryEntry {
	readonly id: number;
	readonly url: string;
}

function decodeHistoryEntry(raw: JsonValue): Decoded<HistoryEntry> {
	return isRecord(raw) && isFiniteNumber(raw.id) && isString(raw.url)
		? Result.ok({ id: raw.id, url: raw.url })
		: invalid('history entry');
}

export interface History {
	readonly current: HistoryEntry;
	readonly back: Presence<HistoryEntry>;
	readonly forward: Presence<HistoryEntry>;
}

export function decodeHistory({ currentIndex, entries }: JsonRecord): Decoded<History> {
	if (!isFiniteNumber(currentIndex)) {
		return invalid('history');
	}
	return decodeList(entries, 'history', decodeHistoryEntry).andThen((list) => {
		function at(index: number): Presence<HistoryEntry> {
			const entry = list[index];
			return entry === undefined ? ABSENT : { _tag: 'Present', value: entry };
		}
		const current = at(currentIndex);
		return current._tag === 'Present'
			? Result.ok({ current: current.value, back: at(currentIndex - 1), forward: at(currentIndex + 1) })
			: invalid('history');
	});
}

function axText(field: JsonValue | undefined) {
	const value = isRecord(field) ? field.value : '';
	return isString(value) ? value : isFiniteNumber(value) ? String(value) : '';
}

function decodeAxNode(raw: JsonValue): Decoded<NormalizedAxNode> {
	if (!isRecord(raw)) {
		return invalid('accessibility node');
	}
	const { nodeId, parentId, ignored, role, name, value } = raw;
	return isString(nodeId) && isBoolean(ignored)
		? Result.ok({
				nodeId,
				parentId: isString(parentId) ? { _tag: 'Parent', id: parentId } : { _tag: 'None' },
				ignored,
				role: axText(role),
				name: axText(name),
				value: axText(value)
			})
		: invalid('accessibility node');
}

export function decodeAxTree({ nodes }: JsonRecord): Decoded<readonly NormalizedAxNode[]> {
	return decodeList(nodes, 'accessibility tree', decodeAxNode);
}

export function decodeScreenshot({ data }: JsonRecord): Decoded<Uint8Array> {
	return isString(data) ? Result.ok(Buffer.from(data, 'base64')) : invalid('screenshot');
}

function decodeCookie(raw: JsonValue): Decoded<SiteCookie> {
	if (!isRecord(raw)) {
		return invalid('cookie');
	}
	const { name, value, domain, path, expires, httpOnly, secure, sameSite } = raw;
	return isString(name) &&
		isString(value) &&
		isString(domain) &&
		isString(path) &&
		isFiniteNumber(expires) &&
		isBoolean(httpOnly) &&
		isBoolean(secure)
		? Result.ok({
				name,
				value,
				domain,
				path,
				expires,
				httpOnly,
				secure,
				sameSite: sameSite === 'Strict' || sameSite === 'None' ? sameSite : 'Lax'
			})
		: invalid('cookie');
}

export function decodeCookies({ cookies }: JsonRecord): Decoded<readonly SiteCookie[]> {
	return decodeList(cookies, 'cookie list', decodeCookie);
}

export function decodeLayoutMetrics({
	cssVisualViewport,
	cssLayoutViewport
}: JsonRecord): Decoded<{ scroll: Point; viewport: ViewportSize }> {
	if (!isRecord(cssVisualViewport) || !isRecord(cssLayoutViewport)) {
		return invalid('layout');
	}
	const { pageX, pageY } = cssVisualViewport;
	const { clientWidth: width, clientHeight: height } = cssLayoutViewport;
	if (!isFiniteNumber(pageX) || !isFiniteNumber(pageY) || !isFiniteNumber(width) || !isFiniteNumber(height)) {
		return invalid('layout');
	}
	const viewport: ViewportSize = { width, height };
	return Result.ok({ scroll: { x: pageX, y: pageY }, viewport });
}

export function decodeScriptRegistration({ identifier }: JsonRecord): Decoded<{ readonly identifier: string }> {
	return isString(identifier) ? Result.ok({ identifier }) : invalid('script registration');
}

export function decodeResolvedNode({ object }: JsonRecord): Decoded<{ readonly objectId: string }> {
	return isRecord(object) && isString(object.objectId)
		? Result.ok({ objectId: object.objectId })
		: invalid('resolved node');
}

export function decodeDescribedNode({ node }: JsonRecord): Decoded<{ readonly accept: string }> {
	if (!isRecord(node)) {
		return invalid('described node');
	}
	const attributes = isJsonArray(node.attributes) ? node.attributes : [];
	for (let index = 0; index < attributes.length; index += 2) {
		const value = attributes[index + 1];
		if (attributes[index] === 'accept' && isString(value)) {
			return Result.ok({ accept: value });
		}
	}
	return Result.ok({ accept: '' });
}

export function decodeFrameId({ frameId }: JsonRecord): Decoded<{ readonly frameId: string }> {
	return isString(frameId) ? Result.ok({ frameId }) : invalid('frame id');
}

export function decodeFrameNavigated({
	frame,
	type
}: JsonRecord): Decoded<{ frame: Frame; type: 'Navigation' | 'BackForwardCacheRestore' }> {
	return decodeFrame(frame).map((navigated) => ({
		frame: navigated,
		type: type === 'BackForwardCacheRestore' ? 'BackForwardCacheRestore' : 'Navigation'
	}));
}

export function decodeFrameDetached({
	frameId,
	reason
}: JsonRecord): Decoded<{ frameId: string; fate: 'Swapped' | 'Removed' }> {
	// EDGE_CASE: A swapped frame lives on in the other process.
	return isString(frameId)
		? Result.ok({ frameId, fate: reason === 'swap' ? 'Swapped' : 'Removed' })
		: invalid('detached frame');
}

export function decodeWithinDocument({ frameId, url }: JsonRecord): Decoded<{ frameId: string; url: string }> {
	return isString(frameId) && isString(url) ? Result.ok({ frameId, url }) : invalid('same-document navigation');
}

export function decodeLifecycle({
	frameId,
	loaderId,
	name
}: JsonRecord): Decoded<{ frameId: string; loaderId: string; name: string }> {
	return isString(frameId) && isString(loaderId) && isString(name)
		? Result.ok({ frameId, loaderId, name })
		: invalid('lifecycle event');
}

export function decodeStartedNavigating({
	frameId,
	loaderId,
	navigationType,
	url
}: JsonRecord): Decoded<Record<'frameId' | 'loaderId' | 'navigationType' | 'url', string>> {
	return isString(frameId) && isString(loaderId) && isString(navigationType) && isString(url)
		? Result.ok({ frameId, loaderId, navigationType, url })
		: invalid('navigation start');
}

export interface SentRequest {
	readonly requestId: string;
	readonly loaderId: string;
	readonly frame: Presence<string>;
	// EDGE_CASE: Empty when Chromium names no resource type.
	readonly type: string;
	readonly url: string;
	readonly method: string;
}

export function decodeRequest({ requestId, loaderId, frameId, type, request }: JsonRecord): Decoded<SentRequest> {
	if (!isRecord(request)) {
		return invalid('request');
	}
	const { url, method } = request;
	return isString(requestId) && isString(loaderId) && isString(url) && isString(method)
		? Result.ok({
				requestId,
				loaderId,
				frame: optionalString(frameId),
				type: isString(type) ? type : '',
				url,
				method
			})
		: invalid('request');
}

export interface ReceivedResponse {
	readonly requestId: string;
	readonly type: string;
	readonly url: string;
	readonly status: number;
	readonly statusText: string;
	readonly mimeType: string;
}

export function decodeResponse({ requestId, type, response }: JsonRecord): Decoded<ReceivedResponse> {
	if (!isRecord(response)) {
		return invalid('response');
	}
	const { url, status, statusText, mimeType } = response;
	return isString(requestId) &&
		isString(type) &&
		isString(url) &&
		isFiniteNumber(status) &&
		isString(statusText) &&
		isString(mimeType)
		? Result.ok({ requestId, type, url, status, statusText, mimeType })
		: invalid('response');
}

export function decodeRequestId({ requestId }: JsonRecord): Decoded<{ readonly requestId: string }> {
	return isString(requestId) ? Result.ok({ requestId }) : invalid('request id');
}

export function decodeLoadingFailed({
	requestId,
	errorText
}: JsonRecord): Decoded<{ requestId: string; errorText: string }> {
	return isString(requestId) && isString(errorText) ? Result.ok({ requestId, errorText }) : invalid('failed request');
}

export function decodeContextCreated({
	context
}: JsonRecord): Decoded<{ id: number; uniqueId: string; defaultFrame: Presence<string> }> {
	if (!isRecord(context)) {
		return invalid('execution context');
	}
	const { id, uniqueId, auxData } = context;
	const defaultFrame = isRecord(auxData) && auxData.isDefault === true ? optionalString(auxData.frameId) : ABSENT;
	return isFiniteNumber(id) && isString(uniqueId)
		? Result.ok({ id, uniqueId, defaultFrame })
		: invalid('execution context');
}

export function decodeContextDestroyed({ executionContextUniqueId }: JsonRecord): Decoded<{ uniqueId: string }> {
	return isString(executionContextUniqueId)
		? Result.ok({ uniqueId: executionContextUniqueId })
		: invalid('destroyed execution context');
}

function shown({ value, description }: JsonRecord) {
	if (isString(value)) {
		return value;
	}
	return isString(description) ? description : value === undefined ? 'undefined' : JSON.stringify(value);
}

function decodeArgument(raw: JsonValue): Decoded<string> {
	return isRecord(raw) ? Result.ok(shown(raw)) : invalid('console argument');
}

export function decodeConsoleCall({
	type,
	args
}: JsonRecord): Decoded<{ _tag: 'Error'; message: string } | { _tag: 'Ignored' }> {
	if (!isString(type)) {
		return invalid('console call');
	}
	return type === 'error'
		? decodeList(args, 'console call', decodeArgument).map((parts) => ({
				_tag: 'Error',
				message: parts.join(' ')
			}))
		: Result.ok({ _tag: 'Ignored' });
}

export function decodeLogEntry({ entry }: JsonRecord): Decoded<{ level: string; source: string; text: string }> {
	if (!isRecord(entry)) {
		return invalid('log entry');
	}
	const { level, source, text } = entry;
	return isString(level) && isString(source) && isString(text)
		? Result.ok({ level, source, text })
		: invalid('log entry');
}

function errorText(description: string) {
	const [message = ''] = description.split('\n    at ');
	const colon = message.indexOf(': ');
	return colon === -1 ? message : message.slice(colon + 2);
}

export function decodeExceptionThrown({ exceptionDetails }: JsonRecord): Decoded<{ message: string }> {
	return decodeException(exceptionDetails).map(({ text, thrown }) => ({
		message: thrown._tag === 'Present' ? errorText(shown(thrown.value)) : text
	}));
}

// EDGE_CASE: Older Chromium names no frame for a dialog.
export type DialogFrame = { readonly _tag: 'Unpaired' } | { readonly _tag: 'Correlated'; readonly frame: string };

function dialogFrame(frameId: JsonValue | undefined): DialogFrame {
	return isString(frameId) ? { _tag: 'Correlated', frame: frameId } : { _tag: 'Unpaired' };
}

export function decodeDialogOpening({
	type,
	message,
	defaultPrompt,
	frameId
}: JsonRecord): Decoded<Omit<DriverPrompt['prompt'], 'address'> & { wire: DialogFrame }> {
	if (
		(type !== 'alert' && type !== 'confirm' && type !== 'prompt' && type !== 'beforeunload') ||
		!isString(message)
	) {
		return invalid('dialog');
	}
	const defaultValue = isString(defaultPrompt) ? defaultPrompt : '';
	return Result.ok({ kind: type, message, defaultValue, wire: dialogFrame(frameId) });
}

export function decodeDialogClosed({ frameId }: JsonRecord): Decoded<{ readonly wire: DialogFrame }> {
	return Result.ok({ wire: dialogFrame(frameId) });
}

export function decodeDownloadStart({
	guid,
	suggestedFilename
}: JsonRecord): Decoded<{ guid: string; suggestedFilename: string }> {
	return isString(guid) && isString(suggestedFilename) ? Result.ok({ guid, suggestedFilename }) : invalid('download');
}

export function decodeDownloadProgress({
	guid,
	state
}: JsonRecord): Decoded<{ guid: string; state: 'inProgress' | 'completed' | 'canceled' }> {
	return isString(guid) && (state === 'inProgress' || state === 'completed' || state === 'canceled')
		? Result.ok({ guid, state })
		: invalid('download progress');
}

export interface OpenedChooser {
	readonly backend: { readonly _tag: 'Missing' } | { readonly _tag: 'Node'; readonly backendNodeId: number };
	readonly multiplicity: 'Single' | 'Multiple';
}

export function decodeFileChooser({ backendNodeId, mode }: JsonRecord): Decoded<OpenedChooser> {
	return mode === 'selectSingle' || mode === 'selectMultiple'
		? Result.ok({
				backend: isFiniteNumber(backendNodeId) ? { _tag: 'Node', backendNodeId } : { _tag: 'Missing' },
				multiplicity: mode === 'selectSingle' ? 'Single' : 'Multiple'
			})
		: invalid('file chooser');
}

export interface ScreencastFrameEvent {
	readonly data: string;
	readonly sessionId: number;
	readonly timeMs: number;
}

export function decodeScreencastFrame({ data, sessionId, metadata }: JsonRecord): Decoded<ScreencastFrameEvent> {
	if (!isString(data) || !isFiniteNumber(sessionId) || !isRecord(metadata)) {
		return invalid('screencast frame');
	}
	const { timestamp } = metadata;
	return Result.ok({ data, sessionId, timeMs: isFiniteNumber(timestamp) ? timestamp * 1_000 : -Infinity });
}
