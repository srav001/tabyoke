import type { Result } from 'better-result';
import { describe, expect, test } from 'vite-plus/test';

import {
	decodeAttachedTarget,
	decodeConsoleCall,
	decodeContextCreated,
	decodeDialogOpening,
	decodeDownloadProgress,
	decodeEvaluation,
	decodeExceptionThrown,
	decodeFileChooser,
	decodeFrameNavigated,
	decodeFrameTree,
	decodeHistory,
	decodeNavigate,
	decodeReply,
	decodeRequest,
	decodeResponse,
	decodeScreencastFrame
} from '../../src/cdp/protocol.ts';
import type { RefusedError } from '../../src/core/errors.ts';
import type { JsonRecord, JsonValue } from '../../src/core/format.ts';

const FRAME = { id: 'F', loaderId: 'L', url: 'https://example.com/' };
const TARGET = { targetId: 'T', type: 'page' };

const MALFORMED: readonly [
	thing: string,
	decode: (payload: JsonRecord) => Result<object, RefusedError>,
	JsonRecord[]
][] = [
	['script result', decodeEvaluation, [{}, { result: 'value' }, { result: null }]],
	[
		'script exception',
		decodeEvaluation,
		[
			{ result: {}, exceptionDetails: 'thrown' },
			{ result: {}, exceptionDetails: {} }
		]
	],
	['frame tree', decodeFrameTree, [{}, { frameTree: [] }, { frameTree: { frame: FRAME, childFrames: {} } }]],
	['frame', decodeFrameNavigated, [{}, { frame: 'F' }, { frame: { id: 'F' } }, { frame: { ...FRAME, url: 7 } }]],
	[
		'request',
		decodeRequest,
		[{}, { requestId: 'R', loaderId: 'L' }, { requestId: 'R', loaderId: 'L', request: { url: 'u' } }]
	],
	[
		'attached target',
		decodeAttachedTarget,
		[
			{ sessionId: 'S', targetInfo: TARGET },
			{ sessionId: 'S', targetInfo: TARGET, waitingForDebugger: 'no' }
		]
	],
	['navigation', decodeNavigate, [{}, { frameId: 1 }, { loaderId: 'L' }]],
	['file chooser', decodeFileChooser, [{}, { mode: 'selectFolder' }, { mode: 1 }]],
	[
		'screencast frame',
		decodeScreencastFrame,
		[
			{},
			{ data: 'AAAA', sessionId: 1 },
			{ data: 1, sessionId: 1, metadata: {} },
			{ data: 'AAAA', sessionId: '1', metadata: {} }
		]
	],
	[
		'history',
		decodeHistory,
		[
			{ entries: [] },
			{ currentIndex: 0, entries: {} },
			{ currentIndex: 3, entries: [{ id: 0, url: 'a' }] },
			{ currentIndex: '0', entries: [{ id: 0, url: 'a' }] }
		]
	],
	[
		'dialog',
		decodeDialogOpening,
		[{}, { type: 'alert' }, { type: 'dialog', message: 'm' }, { type: 'confirm', message: 3 }]
	],
	['console call', decodeConsoleCall, [{}, { type: 1 }, { type: 'error', args: 'x' }]],
	['script exception', decodeExceptionThrown, [{}, { exceptionDetails: 'x' }, { exceptionDetails: { text: 1 } }]],
	[
		'download progress',
		decodeDownloadProgress,
		[{}, { guid: 'g', state: 'paused' }, { guid: 1, state: 'completed' }]
	],
	[
		'response',
		decodeResponse,
		[
			{},
			{ requestId: 'R', type: 'Document', response: 'x' },
			{
				requestId: 'R',
				type: 'Document',
				response: { url: 'u', status: '200', statusText: '', mimeType: 'text/html' }
			}
		]
	],
	['execution context', decodeContextCreated, [{}, { context: 'x' }, { context: { id: '1', uniqueId: 'u' } }]]
];

function refusal(decoded: Result<object, RefusedError>) {
	return decoded.isOk() ? 'decoded' : `${decoded.error._tag}: ${decoded.error.message}`;
}

describe('protocol decoders', () => {
	test.each(MALFORMED)('refuses a malformed %s without throwing', (thing, decode, payloads) => {
		const refused = `Refused: Chromium sent an invalid ${thing}.`;
		expect(payloads.map((payload) => refusal(decode(payload)))).toEqual(payloads.map(() => refused));
	});

	test('refuses a reply that is not an object', () => {
		const replies: (JsonValue | undefined)[] = [undefined, null, 1, 'ok', []];
		expect(replies.map((reply) => refusal(decodeReply(reply)))).toEqual(
			replies.map(() => 'Refused: Chromium sent an invalid reply.')
		);
		expect(decodeReply({}).unwrap()).toEqual({});
	});

	test('names every outcome of a navigation and of an evaluation', () => {
		const navigations: JsonRecord[] = [
			{ frameId: 'F', loaderId: 'L', isDownload: true },
			{ frameId: 'F', loaderId: 'L', errorText: 'net::ERR_ABORTED' },
			{ frameId: 'F', errorText: 'net::ERR_ABORTED' },
			{ frameId: 'F', loaderId: 'L', errorText: '' },
			{ frameId: 'F' }
		];
		expect(navigations.map((reply) => decodeNavigate(reply).unwrap())).toEqual([
			{ _tag: 'Download' },
			{ _tag: 'Failed', message: 'net::ERR_ABORTED', dispatched: 'Yes' },
			{ _tag: 'Failed', message: 'net::ERR_ABORTED', dispatched: 'No' },
			{ _tag: 'Started', frameId: 'F', loader: { _tag: 'NewDocument', id: 'L' } },
			{ _tag: 'Started', frameId: 'F', loader: { _tag: 'SameDocument' } }
		]);
		const evaluations: JsonRecord[] = [
			{ result: { type: 'undefined' } },
			{ result: { type: 'object', objectId: 'O' } },
			{ result: {}, exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: no' } } },
			{ result: {}, exceptionDetails: { text: 'Uncaught' } }
		];
		expect(evaluations.map((reply) => decodeEvaluation(reply).unwrap())).toEqual([
			{ _tag: 'Returned', value: null, objectId: { _tag: 'Absent' } },
			{ _tag: 'Returned', value: null, objectId: { _tag: 'Present', value: 'O' } },
			{ _tag: 'Threw', text: 'Uncaught', description: { _tag: 'Present', value: 'Error: no' } },
			{ _tag: 'Threw', text: 'Uncaught', description: { _tag: 'Absent' } }
		]);
	});

	test('joins a frame address with its fragment through the whole tree', () => {
		const child = { frame: { ...FRAME, id: 'C', urlFragment: '#part' } };
		const tree = decodeFrameTree({ frameTree: { frame: FRAME, childFrames: [child] } }).unwrap();
		expect(tree).toEqual({
			...FRAME,
			childFrames: [{ ...FRAME, id: 'C', url: FRAME.url + '#part', childFrames: [] }]
		});
	});

	test('reads each file chooser mode, with a backend node only when Chromium names one', () => {
		expect([
			decodeFileChooser({ mode: 'selectSingle', backendNodeId: 3 }).unwrap(),
			decodeFileChooser({ mode: 'selectMultiple' }).unwrap()
		]).toEqual([
			{ backend: { _tag: 'Node', backendNodeId: 3 }, multiplicity: 'Single' },
			{ backend: { _tag: 'Missing' }, multiplicity: 'Multiple' }
		]);
	});

	test('converts a screencast timestamp to milliseconds, or to -Infinity when absent', () => {
		expect([
			decodeScreencastFrame({ data: 'AAAA', sessionId: 2, metadata: { timestamp: 1.5 } }).unwrap(),
			decodeScreencastFrame({ data: 'AAAA', sessionId: 2, metadata: {} }).unwrap()
		]).toEqual([
			{ data: 'AAAA', sessionId: 2, timeMs: 1500 },
			{ data: 'AAAA', sessionId: 2, timeMs: -Infinity }
		]);
	});

	test('names the current history entry with its neighbours, and none past either end', () => {
		const entries = [
			{ id: 0, url: 'a' },
			{ id: 1, url: 'b' },
			{ id: 2, url: 'c' }
		];
		expect([
			decodeHistory({ currentIndex: 1, entries }).unwrap(),
			decodeHistory({ currentIndex: 0, entries }).unwrap()
		]).toEqual([
			{
				current: { id: 1, url: 'b' },
				back: { _tag: 'Present', value: { id: 0, url: 'a' } },
				forward: { _tag: 'Present', value: { id: 2, url: 'c' } }
			},
			{
				current: { id: 0, url: 'a' },
				back: { _tag: 'Absent' },
				forward: { _tag: 'Present', value: { id: 1, url: 'b' } }
			}
		]);
	});

	test('reads a dialog kind, message and default prompt, and marks a dialog with no frame unpaired', () => {
		expect([
			decodeDialogOpening({ type: 'prompt', message: 'Name?', defaultPrompt: 'Ada', frameId: 'F' }).unwrap(),
			decodeDialogOpening({ type: 'beforeunload', message: '' }).unwrap()
		]).toEqual([
			{ kind: 'prompt', message: 'Name?', defaultValue: 'Ada', wire: { _tag: 'Correlated', frame: 'F' } },
			{ kind: 'beforeunload', message: '', defaultValue: '', wire: { _tag: 'Unpaired' } }
		]);
	});

	test('ignores console calls other than errors, and joins the arguments of an error', () => {
		expect([
			decodeConsoleCall({ type: 'log', args: [{ value: 'x' }] }).unwrap(),
			decodeConsoleCall({ type: 'error', args: [{ value: 'boom' }, { description: 'Error: x' }] }).unwrap()
		]).toEqual([{ _tag: 'Ignored' }, { _tag: 'Error', message: 'boom Error: x' }]);
	});

	test('reports a thrown error by its message without the stack', () => {
		expect([
			decodeExceptionThrown({
				exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: nope\n    at f' } }
			}).unwrap(),
			decodeExceptionThrown({ exceptionDetails: { text: 'Uncaught' } }).unwrap()
		]).toEqual([{ message: 'nope' }, { message: 'Uncaught' }]);
	});

	test('reads the state of each download progress event', () => {
		expect([
			decodeDownloadProgress({ guid: 'g', state: 'inProgress' }).unwrap(),
			decodeDownloadProgress({ guid: 'g', state: 'canceled' }).unwrap()
		]).toEqual([
			{ guid: 'g', state: 'inProgress' },
			{ guid: 'g', state: 'canceled' }
		]);
	});

	test('reads the status, type and mime type of a response', () => {
		const response = { url: 'https://e/', status: 200, statusText: 'OK', mimeType: 'text/html' };
		expect(decodeResponse({ requestId: 'R', type: 'Document', response }).unwrap()).toEqual({
			requestId: 'R',
			type: 'Document',
			url: 'https://e/',
			status: 200,
			statusText: 'OK',
			mimeType: 'text/html'
		});
	});

	test('marks an execution context as the default frame only when Chromium names it', () => {
		expect([
			decodeContextCreated({
				context: { id: 3, uniqueId: 'u', auxData: { isDefault: true, frameId: 'F' } }
			}).unwrap(),
			decodeContextCreated({ context: { id: 4, uniqueId: 'v' } }).unwrap()
		]).toEqual([
			{ id: 3, uniqueId: 'u', defaultFrame: { _tag: 'Present', value: 'F' } },
			{ id: 4, uniqueId: 'v', defaultFrame: { _tag: 'Absent' } }
		]);
	});
});
