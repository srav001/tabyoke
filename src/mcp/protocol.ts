import type { Readable, Writable } from 'node:stream';

import { Result, TaggedError } from 'better-result';

import { formatUnknownError } from '../core/errors.ts';
import type { JsonRecord, JsonValue } from '../core/format.ts';
import { createByteFrameDecoder } from '../core/frames.ts';
import { isFiniteNumber, isRecord, isString, presence } from '../core/guards.ts';
import { awaitBounded } from '../core/signal.ts';
import type { McpToolDefinition, McpToolResult } from '../core/tool-reply.ts';

export type JsonRpcId = string | number;

export type HandshakeState =
	| { readonly _tag: 'Uninitialized' }
	| { readonly _tag: 'Initializing'; readonly id: JsonRpcId }
	| { readonly _tag: 'AwaitingInitialized' | 'Ready'; readonly version: string }
	| { readonly _tag: 'Closing' };

type HandshakeEvent =
	| { readonly _tag: 'BeginInit'; readonly id: JsonRpcId }
	| { readonly _tag: 'InitializedReply'; readonly version: string }
	| { readonly _tag: 'InitFailed' | 'ClientReady' | 'Close' };

export type RequestPhase =
	| { readonly _tag: 'Waiting' | 'Running'; readonly generation: number }
	| { readonly _tag: 'Cancelling'; readonly done: Promise<void> }
	| { readonly _tag: 'Settled' };

export type RequestEvent =
	| { readonly _tag: 'Wait' | 'Run'; readonly generation: number }
	| { readonly _tag: 'Cancel' | 'Settle' };

export interface RequestRecord {
	readonly id: JsonRpcId;
	readonly cancel: AbortController;
	readonly done: Promise<void>;
	readonly phase: RequestPhase;
	transition(event: RequestEvent): void;
}

function createRequestRecord(id: JsonRpcId): RequestRecord {
	const done = Promise.withResolvers<void>();
	let phase: RequestPhase = { _tag: 'Waiting', generation: 0 };
	return {
		id,
		cancel: new AbortController(),
		done: done.promise,
		get phase() {
			return phase;
		},
		transition(event) {
			if (phase._tag === 'Settled') {
				return;
			}
			switch (event._tag) {
				case 'Settle':
					phase = { _tag: 'Settled' };
					done.resolve();
					return;
				case 'Cancel':
					phase = { _tag: 'Cancelling', done: done.promise };
					return;
				default:
					if (phase._tag !== 'Cancelling') {
						phase = { _tag: event._tag === 'Wait' ? 'Waiting' : 'Running', generation: event.generation };
					}
			}
		}
	};
}

export type ParsedIncoming =
	| { readonly _tag: 'ParseError' }
	| {
			readonly _tag: 'InvalidRequest';
			readonly id: { readonly _tag: 'None' } | { readonly _tag: 'Id'; readonly value: JsonRpcId };
	  }
	| { readonly _tag: 'Request'; readonly id: JsonRpcId; readonly method: string; readonly params: JsonRecord }
	| { readonly _tag: 'Notification'; readonly method: string; readonly params: JsonRecord };

export interface JsonRpcErrorObject {
	readonly code: number;
	readonly message: string;
}

export type McpResult =
	| {
			readonly protocolVersion: string;
			readonly capabilities: { readonly tools: { readonly listChanged: true } };
			readonly serverInfo: ProtocolHandlers['serverInfo'];
			readonly instructions: string;
	  }
	| McpToolResult
	| { readonly tools: readonly McpToolDefinition[] }
	| { readonly [key: string]: never };

export type RequestDispatchOutcome =
	| { readonly _tag: 'Result'; readonly value: McpResult }
	| { readonly _tag: 'RpcError'; readonly error: JsonRpcErrorObject }
	| { readonly _tag: 'SuppressedCancelled' };

type JsonRpcMessage =
	| { readonly jsonrpc: '2.0'; readonly id: JsonRpcId; readonly result: McpResult }
	| { readonly jsonrpc: '2.0'; readonly id: JsonRpcId | null; readonly error: JsonRpcErrorObject }
	| { readonly jsonrpc: '2.0'; readonly method: 'notifications/tools/list_changed' };

export interface ProtocolHandlers {
	readonly serverInfo: { readonly name: string; readonly version: string };
	readonly onInitialize: (protocolVersion: string) => Promise<{ readonly instructions: string }>;
	readonly onToolsList: () => Promise<readonly McpToolDefinition[]>;
	readonly onToolsCall: (request: RequestRecord, name: string, args: JsonRecord) => Promise<RequestDispatchOutcome>;
	readonly onCancelRequest: (request: RequestRecord, reason: string) => Promise<void>;
	readonly onEof: () => void;
}

export interface McpProtocolTransport {
	start(): void;
	notifyToolsListChanged(): void;
	flushAndClose(): Promise<Result<void, ProtocolWriteError>>;
	activeRequestCount(): number;
}

export class ProtocolWriteError extends TaggedError('ProtocolWriteError')<{ readonly message: string }> {}

type WriteResult = Result<void, ProtocolWriteError>;

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const MAX_STDIN_LINE_BYTES = 2 * 1024 * 1024;
const MAX_STDOUT_QUEUE_FRAMES = 256;
const MAX_STDOUT_QUEUE_BYTES = 16 * 1024 * 1024;
export const MCP_DELIVERY_DEADLINE_MS = 2_000;

export const JSON_RPC_ERRORS = Object.freeze({
	PARSE_ERROR: -32700,
	INVALID_REQUEST: -32600,
	METHOD_NOT_FOUND: -32601,
	INVALID_PARAMS: -32602,
	INTERNAL_ERROR: -32603,
	SERVER_NOT_INITIALIZED: -32002
} as const);

const NO_ID = Object.freeze({ _tag: 'None' } as const);
const INTERNAL_FAILURE: RequestDispatchOutcome = Object.freeze({
	_tag: 'RpcError',
	error: { code: JSON_RPC_ERRORS.INTERNAL_ERROR, message: 'Internal error.' }
});

export function negotiateProtocolVersion(requested: JsonValue | undefined): string {
	return SUPPORTED_PROTOCOL_VERSIONS.find((version) => version === requested) ?? LATEST_PROTOCOL_VERSION;
}

export function createStdoutWriter(stdout: Writable, onFailure: () => void) {
	interface Frame {
		readonly line: string;
		readonly bytes: number;
		readonly written: PromiseWithResolvers<WriteResult>;
	}
	let state: { readonly _tag: 'Open' } | { readonly _tag: 'Failed'; readonly error: ProtocolWriteError } = {
		_tag: 'Open'
	};
	const queue: Frame[] = [];
	let queued = 0;

	function fail(message: string): void {
		if (state._tag === 'Failed') {
			return;
		}
		const error = new ProtocolWriteError({ message });
		state = { _tag: 'Failed', error };
		queued = 0;
		for (const frame of queue.splice(0)) {
			frame.written.resolve(Result.err(error));
		}
		onFailure();
	}

	function writeHead(): void {
		const head = queue[0]!;
		try {
			stdout.write(head.line, (error) => {
				if (error) {
					fail(error.message);
				} else if (queue[0] === head) {
					queue.shift();
					queued -= head.bytes;
					head.written.resolve(Result.ok());
					if (queue.length > 0) {
						writeHead();
					}
				}
			});
		} catch (cause) {
			fail(formatUnknownError(cause));
		}
	}

	function enqueue(message: JsonRpcMessage): Promise<WriteResult> {
		if (state._tag === 'Failed') {
			return Promise.resolve(Result.err(state.error));
		}
		let line = JSON.stringify(message) + '\n';
		let bytes = Buffer.byteLength(line);
		if (bytes > MAX_STDOUT_QUEUE_BYTES && 'id' in message) {
			const error = {
				code: JSON_RPC_ERRORS.INTERNAL_ERROR,
				message: `The ${bytes} byte response exceeds the output limit.`
			};
			line = JSON.stringify({ jsonrpc: '2.0', id: message.id, error }) + '\n';
			bytes = Buffer.byteLength(line);
		}
		const written = Promise.withResolvers<WriteResult>();
		queued += bytes;
		if (queue.push({ line, bytes, written }) === 1) {
			writeHead();
		}
		return written.promise;
	}

	stdout.on('error', (error) => fail(error.message));

	return {
		enqueue,
		flush(): Promise<WriteResult> {
			if (state._tag === 'Failed') {
				return Promise.resolve(Result.err(state.error));
			}
			return queue.length === 0 ? Promise.resolve(Result.ok()) : queue[queue.length - 1]!.written.promise;
		},
		queuedBytes: () => queued,
		fail
	};
}

export function createNdjsonLineReader(
	stdin: Readable,
	onLine: (line: string) => void,
	onOverflow: () => void,
	onEnd: () => void,
	hasCapacity: () => boolean
) {
	const decoder = createByteFrameDecoder(10, MAX_STDIN_LINE_BYTES, true);
	const lines: string[] = [];
	let state: 'Idle' | 'Reading' | 'Draining' | 'Stopped' = 'Idle';

	function transitionReader(event: 'Start' | 'DrainEnd' | 'Stop'): void {
		switch (event) {
			case 'Start':
				if (state === 'Idle') {
					state = 'Reading';
					stdin.on('data', onData);
					stdin.on('end', onStreamEnd);
					stdin.on('error', onStreamEnd);
				}
				return;
			case 'DrainEnd':
				if (state === 'Reading') {
					state = 'Draining';
				}
				return;
			case 'Stop':
				if (state === 'Reading' || state === 'Draining') {
					state = 'Stopped';
					lines.length = 0;
					stdin.off('data', onData);
					stdin.off('end', onStreamEnd);
					stdin.pause();
				}
		}
	}

	function pump(): void {
		while ((state === 'Reading' || state === 'Draining') && lines.length > 0 && hasCapacity()) {
			onLine(lines.shift()!);
		}
		if (state === 'Reading') {
			if (lines.length > 0) {
				stdin.pause();
			} else {
				stdin.resume();
			}
		} else if (state === 'Draining' && lines.length === 0) {
			transitionReader('Stop');
			onEnd();
		}
	}

	function onStreamEnd(): void {
		transitionReader('DrainEnd');
		pump();
	}

	function onData(chunk: Buffer): void {
		const decoded = decoder.push(chunk);
		if (decoded.isErr()) {
			transitionReader('Stop');
			onOverflow();
			return;
		}
		for (const line of decoded.value) {
			lines.push(line);
		}
		pump();
	}

	return { start: () => transitionReader('Start'), stop: () => transitionReader('Stop'), pump };
}

export function parseIncomingLine(line: string): ParsedIncoming {
	const parsed = Result.try({ try: (): JsonValue => JSON.parse(line), catch: () => 'ParseError' as const });
	if (parsed.isErr()) {
		return { _tag: 'ParseError' };
	}
	const message = parsed.value;
	if (!isRecord(message)) {
		return { _tag: 'InvalidRequest', id: NO_ID };
	}
	const { id: rawId, jsonrpc, method, params = {} } = message;
	const id = isString(rawId) || isFiniteNumber(rawId) ? ({ _tag: 'Id', value: rawId } as const) : NO_ID;
	const request = Object.hasOwn(message, 'id');
	if (jsonrpc !== '2.0' || !isString(method) || !isRecord(params) || (request && id._tag === 'None')) {
		return { _tag: 'InvalidRequest', id };
	}
	return id._tag === 'Id'
		? { _tag: 'Request', id: id.value, method, params }
		: { _tag: 'Notification', method, params };
}

export function createMcpProtocol(stdin: Readable, stdout: Writable, handlers: ProtocolHandlers): McpProtocolTransport {
	let handshake: HandshakeState = { _tag: 'Uninitialized' };
	let listChanged: 'Idle' | 'Queued' = 'Idle';
	let reserved = 0;
	const active = new Map<JsonRpcId, RequestRecord>();
	const writer = createStdoutWriter(stdout, handlers.onEof);
	const reader = createNdjsonLineReader(
		stdin,
		receive,
		handlers.onEof,
		handlers.onEof,
		() => reserved < MAX_STDOUT_QUEUE_FRAMES && writer.queuedBytes() < MAX_STDOUT_QUEUE_BYTES
	);

	function transitionHandshake(event: HandshakeEvent): void {
		switch (event._tag) {
			case 'BeginInit':
				if (handshake._tag === 'Uninitialized') {
					handshake = { _tag: 'Initializing', id: event.id };
				}
				return;
			case 'InitializedReply':
				if (handshake._tag === 'Initializing') {
					handshake = { _tag: 'AwaitingInitialized', version: event.version };
				}
				return;
			case 'InitFailed':
				if (handshake._tag === 'Initializing') {
					handshake = { _tag: 'Uninitialized' };
				}
				return;
			case 'ClientReady':
				if (handshake._tag === 'AwaitingInitialized') {
					handshake = { _tag: 'Ready', version: handshake.version };
				}
				return;
			case 'Close':
				handshake = { _tag: 'Closing' };
		}
	}

	function transitionListChanged(event: 'Queue' | 'Sent'): void {
		listChanged = event === 'Queue' ? 'Queued' : 'Idle';
	}

	function release(): void {
		reserved--;
		reader.pump();
	}

	function reject(id: JsonRpcId | null, code: number, message: string): void {
		reserved++;
		void writer.enqueue({ jsonrpc: '2.0', id, error: { code, message } }).then(release);
	}

	function admit(id: JsonRpcId, run: (record: RequestRecord) => Promise<RequestDispatchOutcome>): void {
		const record = createRequestRecord(id);
		active.set(id, record);
		reserved++;
		// EDGE_CASE: The id is freed before the release pumps the next line, which may reuse it.
		function finish(): void {
			active.delete(id);
			release();
		}
		void Result.tryPromise(() => run(record)).then((ran) => {
			const outcome = ran.unwrapOr(INTERNAL_FAILURE);
			const suppressed = record.phase._tag === 'Cancelling' || outcome._tag === 'SuppressedCancelled';
			record.transition({ _tag: 'Settle' });
			if (suppressed) {
				finish();
				return;
			}
			void writer
				.enqueue(
					outcome._tag === 'Result'
						? { jsonrpc: '2.0', id, result: outcome.value }
						: { jsonrpc: '2.0', id, error: outcome.error }
				)
				.then(finish);
		});
	}

	function initialize(id: JsonRpcId, params: JsonRecord): void {
		if (handshake._tag !== 'Uninitialized') {
			reject(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'The server is already initialized.');
			return;
		}
		const protocolVersion = negotiateProtocolVersion(params.protocolVersion);
		transitionHandshake({ _tag: 'BeginInit', id });
		admit(id, async () => {
			const initialized = await Result.tryPromise(() => handlers.onInitialize(protocolVersion));
			if (initialized.isErr()) {
				transitionHandshake({ _tag: 'InitFailed' });
				return INTERNAL_FAILURE;
			}
			transitionHandshake({ _tag: 'InitializedReply', version: protocolVersion });
			return {
				_tag: 'Result',
				value: {
					protocolVersion,
					capabilities: { tools: { listChanged: true } },
					serverInfo: handlers.serverInfo,
					instructions: initialized.value.instructions
				}
			};
		});
	}

	function request(id: JsonRpcId, method: string, params: JsonRecord): void {
		if (presence(active, id)._tag === 'Present') {
			reject(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'A request with this id is already in progress.');
			return;
		}
		switch (method) {
			case 'initialize':
				initialize(id, params);
				return;
			case 'ping':
				admit(id, async () => ({ _tag: 'Result', value: {} }));
				return;
			case 'tools/list':
			case 'tools/call': {
				if (handshake._tag !== 'Ready') {
					reject(id, JSON_RPC_ERRORS.SERVER_NOT_INITIALIZED, 'The server is not initialized.');
					return;
				}
				if (method === 'tools/list') {
					admit(id, async () => ({ _tag: 'Result', value: { tools: await handlers.onToolsList() } }));
					return;
				}
				const { name, arguments: args = {} } = params;
				if (!isString(name) || !isRecord(args)) {
					reject(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'tools/call needs a tool name and an arguments object.');
					return;
				}
				admit(id, (record) => handlers.onToolsCall(record, name, args));
				return;
			}
			default:
				reject(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
		}
	}

	function notification(method: string, params: JsonRecord): void {
		if (method === 'notifications/initialized') {
			transitionHandshake({ _tag: 'ClientReady' });
			return;
		}
		if (method !== 'notifications/cancelled') {
			return;
		}
		const { requestId, reason } = params;
		if (!isString(requestId) && !isFiniteNumber(requestId)) {
			return;
		}
		const found = presence(active, requestId);
		const initializing = handshake._tag === 'Initializing' && handshake.id === requestId;
		if (
			found._tag === 'Present' &&
			(found.value.phase._tag === 'Waiting' || found.value.phase._tag === 'Running') &&
			!initializing
		) {
			void handlers.onCancelRequest(found.value, isString(reason) ? reason : 'Cancelled by the client.');
		}
	}

	function receive(line: string): void {
		const parsed = parseIncomingLine(line);
		switch (parsed._tag) {
			case 'ParseError':
				reject(null, JSON_RPC_ERRORS.PARSE_ERROR, 'Parse error.');
				return;
			case 'InvalidRequest':
				reject(
					parsed.id._tag === 'Id' ? parsed.id.value : null,
					JSON_RPC_ERRORS.INVALID_REQUEST,
					'Invalid request.'
				);
				return;
			case 'Request':
				request(parsed.id, parsed.method, parsed.params);
				return;
			case 'Notification':
				notification(parsed.method, parsed.params);
		}
	}

	return {
		start: reader.start,
		notifyToolsListChanged() {
			if (handshake._tag === 'Ready' && listChanged === 'Idle') {
				transitionListChanged('Queue');
				void writer
					.enqueue({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
					.then(() => transitionListChanged('Sent'));
			}
		},
		async flushAndClose() {
			transitionHandshake({ _tag: 'Close' });
			reader.stop();
			await Promise.all(Array.from(active.values(), (record) => record.done));
			const flushed = writer.flush();
			if ((await awaitBounded(flushed, MCP_DELIVERY_DEADLINE_MS))._tag === 'TimedOut') {
				writer.fail(`stdout did not drain within ${MCP_DELIVERY_DEADLINE_MS} ms.`);
			}
			return flushed;
		},
		activeRequestCount: () => active.size
	};
}
