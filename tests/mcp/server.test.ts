import { readFile } from 'node:fs/promises';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate as nextImmediate } from 'node:timers/promises';

import { Result } from 'better-result';
import { expect, test, vi } from 'vite-plus/test';

import { REF_MESSAGES } from '../../src/core/commands.ts';
import type { CallOptions } from '../../src/core/config.ts';
import { PKG_NAME } from '../../src/core/constants.ts';
import type { SessionReply } from '../../src/core/control.ts';
import {
	CleanupFailedError,
	commandFailed,
	ConfigError,
	LaunchFailedError,
	NONE_CLEANUP,
	refusedError,
	stoppedError
} from '../../src/core/errors.ts';
import type { BrowserError, CallError } from '../../src/core/errors.ts';
import type { JsonRecord } from '../../src/core/format.ts';
import { isString } from '../../src/core/guards.ts';
import { hostRuntimeCheck } from '../../src/core/script-runner.ts';
import { resolveSessionPlan } from '../../src/core/session-plan.ts';
import { formatMcpToolError, formatMcpToolReply, mcpTools } from '../../src/core/tool-reply.ts';
import { MCP_INIT_INSTRUCTIONS } from '../../src/core/tool-schema.ts';
import type { ToolPlan } from '../../src/core/tool-schema.ts';
import {
	createMcpProtocol,
	createNdjsonLineReader,
	LATEST_PROTOCOL_VERSION,
	MCP_DELIVERY_DEADLINE_MS,
	negotiateProtocolVersion
} from '../../src/mcp/protocol.ts';
import type { ProtocolHandlers, RequestDispatchOutcome, RequestRecord } from '../../src/mcp/protocol.ts';
import { createMcpServer } from '../../src/mcp/server.ts';
import type { McpSession } from '../../src/mcp/server.ts';

type OpenResult = Result<McpSession, BrowserError>;
type CloseResult = Result<void, CleanupFailedError>;

interface Frame {
	readonly id?: number | null;
	readonly method?: string;
	readonly result?: {
		readonly content?: readonly { readonly type: string; readonly text: string }[];
		readonly isError?: boolean;
		readonly tools?: readonly {
			readonly name: string;
			readonly description: string;
			readonly inputSchema?: object;
		}[];
		readonly instructions?: string;
		readonly protocolVersion?: string;
	};
	readonly error?: { readonly code: number };
}

const attach = { _tag: 'Attach', endpoint: 'ws://127.0.0.1:1', endpointPolicy: { _tag: 'LoopbackOnly' } } as const;
const source = { _tag: 'Connection', config: attach } as const;
const plan = (await resolveSessionPlan({ source })).unwrap();
const narrowPlan = (await resolveSessionPlan({ source, scripting: 'Withheld' })).unwrap();
const CLEAN: CloseResult = Result.ok();
const CLEANUP_ERROR = new CleanupFailedError({
	message: 'Browser cleanup failed.',
	failures: [
		{ step: 'close browser', kind: 'Error', error: refusedError('The browser did not exit.') },
		{ step: 'remove profile lock', kind: 'Error', error: refusedError('EBUSY') }
	]
});
const UNCLEAN: CloseResult = Result.err(CLEANUP_ERROR);
const CLEANUP_STEPS = 'close browser: The browser did not exit.; remove profile lock: EBUSY';

async function ticks(): Promise<void> {
	for (let i = 0; i < 5; i++) {
		await nextImmediate();
	}
}

function pipes() {
	const stdin = new PassThrough();
	const frames: Frame[] = [];
	const held: (() => void)[] = [];
	let writes = 0;
	let mode: 'Flowing' | 'Blocked' = 'Flowing';
	const stdout = new Writable({
		write(chunk, _encoding, callback) {
			writes++;
			for (const line of String(chunk).split('\n')) {
				if (line !== '') {
					frames.push(JSON.parse(line));
				}
			}
			if (mode === 'Blocked') {
				held.push(callback);
			} else {
				callback();
			}
		}
	});
	function raw(line: string): void {
		stdin.write(line + '\n');
	}
	function send(method: string, id?: number, params?: JsonRecord): void {
		raw(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
	}
	return {
		stdin,
		stdout,
		frames,
		raw,
		send,
		writes: () => writes,
		of(id: number): Frame[] {
			return frames.filter((frame) => frame.id === id);
		},
		async reply(id: number): Promise<Frame> {
			await vi.waitFor(() => expect(frames.some((frame) => frame.id === id)).toBe(true));
			return frames.find((frame) => frame.id === id)!;
		},
		block(): void {
			mode = 'Blocked';
		},
		unblock(): void {
			mode = 'Flowing';
			for (const callback of held.splice(0)) {
				callback();
			}
		},
		async handshake(): Promise<void> {
			send('initialize', 0, { protocolVersion: '2025-06-18' });
			await vi.waitFor(() => expect(frames.length).toBeGreaterThan(0));
			send('notifications/initialized');
		}
	};
}

function protocol(overrides: Partial<ProtocolHandlers> = {}) {
	const io = pipes();
	const calls: RequestRecord[] = [];
	const cancels: RequestRecord[] = [];
	const onEof = vi.fn();
	const transport = createMcpProtocol(io.stdin, io.stdout, {
		serverInfo: { name: 'test', version: '1' },
		onInitialize: async () => ({ instructions: 'go' }),
		onToolsList: async () => mcpTools(plan),
		async onToolsCall(record) {
			calls.push(record);
			return { _tag: 'Result', value: { content: [] } };
		},
		async onCancelRequest(record) {
			cancels.push(record);
			record.transition({ _tag: 'Cancel' });
			return record.done;
		},
		onEof,
		...overrides
	});
	transport.start();
	return { ...io, transport, calls, cancels, onEof };
}

function fakeSession(sessionPlan: ToolPlan = plan) {
	let phase: 'Active' | 'Lost' = 'Active';
	const listeners = new Set<(reason: string) => void>();
	const teardown = Promise.withResolvers<CloseResult>();
	const aborts: string[] = [];
	const dispatched: PromiseWithResolvers<Result<SessionReply, CallError>>[] = [];
	const closes: string[] = [];
	const session: McpSession = {
		plan: sessionPlan,
		dispatch<Raw>(_tool: string, _input: Raw, options?: CallOptions) {
			const reply = Promise.withResolvers<Result<SessionReply, CallError>>();
			dispatched.push(reply);
			options?.signal?.addEventListener('abort', () => {
				aborts.push(String(options.signal?.reason));
				reply.resolve(Result.err(refusedError('cancelled')));
			});
			return reply.promise;
		},
		ownership() {
			return phase === 'Lost'
				? Result.err(stoppedError('Browser gone.'))
				: Result.ok({ _tag: 'HostDriver', kind: 'fake' });
		},
		onTerminated(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		close(reason = 'Session closed.') {
			closes.push(reason);
			return teardown.promise;
		}
	};
	return {
		session,
		dispatched,
		aborts,
		closes,
		teardown,
		listeners,
		done(index = 0, output = 'ok'): void {
			dispatched[index]!.resolve(Result.ok({ _tag: 'Done', output }));
		},
		lose(): void {
			phase = 'Lost';
			for (const listener of listeners) {
				listener('Browser gone.');
			}
		},
		markLost(): void {
			phase = 'Lost';
		}
	};
}

async function server(preflight: () => Promise<ToolPlan> = async () => plan) {
	const io = pipes();
	const stderr: string[] = [];
	const opens: { signal: AbortSignal; result: PromiseWithResolvers<OpenResult> }[] = [];
	const loadPreflight = vi.fn(preflight);
	const mcp = createMcpServer({
		version: '1.2.3',
		stdin: io.stdin,
		stdout: io.stdout,
		stderr: new Writable({
			write(chunk, _encoding, callback) {
				stderr.push(String(chunk));
				callback();
			}
		}),
		loadPreflight,
		openSession(signal) {
			const result = Promise.withResolvers<OpenResult>();
			opens.push({ signal, result });
			return result.promise;
		}
	});
	const closed = mcp.start();
	await io.handshake();
	return {
		...io,
		mcp,
		closed,
		opens,
		stderr,
		loadPreflight,
		call(id: number, name = 'browser_read'): void {
			io.send('tools/call', id, { name, arguments: { mode: 'observe' } });
		},
		cancel(id: number): void {
			io.send('notifications/cancelled', undefined, { requestId: id });
		},
		opened(index: number, fake: ReturnType<typeof fakeSession>): void {
			opens[index]!.result.resolve(Result.ok(fake.session));
		}
	};
}

async function readyServer(browser = fakeSession()) {
	const s = await server();
	s.call(1);
	await ticks();
	s.opened(0, browser);
	await ticks();
	return { s, browser };
}

function textOf(frame: Frame): string {
	return frame.result!.content![0]!.text;
}

test('mcp-delivery: 257 responses behind a blocked callback each get exactly one frame', async () => {
	const io = protocol();
	await io.handshake();
	io.block();
	for (let id = 1; id <= 257; id++) {
		io.send('ping', id);
	}
	await ticks();
	expect(io.frames.length).toBe(2);
	expect(io.transport.activeRequestCount()).toBe(256);
	expect(io.stdin.isPaused()).toBe(true);
	io.unblock();
	await io.reply(257);
	await ticks();
	const ids = io.frames.map((frame) => frame.id);
	expect(ids.length).toBe(258);
	expect(new Set(ids).size).toBe(258);
	expect(io.transport.activeRequestCount()).toBe(0);
	expect(io.stdin.isPaused()).toBe(false);
});

test('mcp-delivery: a failed writer is one typed failure and one EOF for every queued response', async () => {
	const io = protocol();
	await io.handshake();
	io.block();
	for (let id = 1; id <= 20; id++) {
		io.send('ping', id);
	}
	await ticks();
	io.stdout.destroy(new Error('EPIPE'));
	await ticks();
	const flushed = await io.transport.flushAndClose();
	expect(flushed.isErr() && flushed.error._tag).toBe('ProtocolWriteError');
	expect(io.onEof).toHaveBeenCalledTimes(1);
	expect(io.transport.activeRequestCount()).toBe(0);
});

test('mcp-delivery: an outstanding callback holds the flush and a stall fails it at the deadline', async () => {
	const io = protocol();
	await io.handshake();
	io.block();
	io.send('ping', 1);
	await ticks();
	const started = performance.now();
	let state = 'pending';
	const flushed = io.transport.flushAndClose().then((result) => {
		state = result.isErr() ? result.error.message : 'ok';
		return result;
	});
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(state).toBe('pending');
	expect((await flushed).isErr()).toBe(true);
	expect(performance.now() - started).toBeGreaterThanOrEqual(MCP_DELIVERY_DEADLINE_MS - 5);
	expect(state).toContain('did not drain');
});

test('mcp-delivery: flush succeeds once the callback fires and writes no frame of its own', async () => {
	const io = protocol();
	await io.handshake();
	io.block();
	io.send('ping', 1);
	await ticks();
	const flushed = io.transport.flushAndClose();
	await ticks();
	io.unblock();
	expect((await flushed).isOk()).toBe(true);
	expect((await io.transport.flushAndClose()).isOk()).toBe(true);
	expect(io.writes()).toBe(2);
});

test('mcp-delivery: a burst then EOF answers every line, and an answered id is free again', async () => {
	const activeAtEnd: number[] = [];
	const io = protocol({
		onEof() {
			activeAtEnd.push(io.transport.activeRequestCount());
			void io.transport.flushAndClose();
		}
	});
	let batch = '';
	for (let id = 1; id <= 261; id++) {
		batch += JSON.stringify({ jsonrpc: '2.0', id: id === 261 ? 1 : id, method: 'ping' }) + '\n';
	}
	io.stdin.end(batch);
	await vi.waitFor(() => expect(activeAtEnd.length).toBe(1));
	await ticks();
	expect(activeAtEnd[0]).toBeLessThanOrEqual(256);
	expect(io.frames.length).toBe(261);
	expect(io.of(1).map((frame) => frame.result)).toEqual([{}, {}]);
	expect(io.transport.activeRequestCount()).toBe(0);
});

test('mcp-delivery: the reader stays paused after a stop inside onLine', async () => {
	const stdin = new PassThrough();
	let handled = 0;
	const reader = createNdjsonLineReader(
		stdin,
		() => {
			handled++;
			reader.stop();
		},
		() => {},
		() => {},
		() => true
	);
	reader.start();
	stdin.write('{}\n{}\n');
	await ticks();
	expect(handled).toBe(1);
	expect(stdin.isPaused()).toBe(true);
});

test('mcp-delivery: an oversized response is one -32603 frame for its id', async () => {
	const io = protocol({
		onToolsCall: async () => ({
			_tag: 'Result',
			value: { content: [{ type: 'text', text: 'x'.repeat(16 * 1024 * 1024) }] }
		})
	});
	await io.handshake();
	io.send('tools/call', 1, { name: 'browser_read' });
	expect((await io.reply(1)).error!.code).toBe(-32603);
	await ticks();
	expect(io.of(1).length).toBe(1);
	expect(io.transport.activeRequestCount()).toBe(0);
});

test('mcp-handshake: envelope errors, notifications, pending initialize and duplicate ids', async () => {
	const initialized = Promise.withResolvers<{ instructions: string }>();
	const io = protocol({ onInitialize: () => initialized.promise });
	io.raw('{not json');
	io.raw('[1]');
	io.raw('{"jsonrpc":"1.0","id":7,"method":"ping"}');
	io.raw('{"jsonrpc":"2.0","id":null,"method":"ping"}');
	io.send('notifications/unknown');
	io.send('notifications/cancelled', undefined, { requestId: 999 });
	await ticks();
	expect(io.frames.map((frame) => [frame.id, frame.error!.code])).toEqual([
		[null, -32700],
		[null, -32600],
		[7, -32600],
		[null, -32600]
	]);
	io.frames.length = 0;
	io.send('tools/list', 1);
	io.send('initialize', 2, { protocolVersion: '1999-01-01' });
	io.send('initialize', 2, {});
	io.send('notifications/cancelled', undefined, { requestId: 2 });
	io.send('tools/list', 3);
	io.send('tools/call', 4, { name: 'browser_read' });
	await ticks();
	expect(io.frames.map((frame) => [frame.id, frame.error!.code])).toEqual([
		[1, -32002],
		[2, -32600],
		[3, -32002],
		[4, -32002]
	]);
	expect(io.cancels.length).toBe(0);
	initialized.resolve({ instructions: 'go' });
	await vi.waitFor(() => expect(io.of(2).length).toBe(2));
	expect(io.of(2)[1]!.result!.protocolVersion).toBe(LATEST_PROTOCOL_VERSION);
	io.send('tools/list', 5);
	expect((await io.reply(5)).error!.code).toBe(-32002);
	io.send('notifications/initialized');
	io.send('tools/list', 6);
	expect((await io.reply(6)).result!.tools!.length).toBe(3);
	io.send('nope', 8);
	io.send('tools/call', 9, { name: 3 });
	io.send('tools/call', 10, { name: 'browser_read', arguments: [] });
	io.send('initialize', 11, {});
	expect((await io.reply(8)).error!.code).toBe(-32601);
	expect((await io.reply(9)).error!.code).toBe(-32602);
	expect((await io.reply(10)).error!.code).toBe(-32602);
	expect((await io.reply(11)).error!.code).toBe(-32600);
	expect(io.calls.length).toBe(0);
});

test('mcp-handshake: ping and cancellation run while a command is blocked, duplicates keep the owner', async () => {
	const command = Promise.withResolvers<RequestDispatchOutcome>();
	const calls: RequestRecord[] = [];
	const io = protocol({
		onToolsCall(record) {
			calls.push(record);
			return command.promise;
		}
	});
	await io.handshake();
	io.send('tools/call', 1, { name: 'browser_read' });
	io.send('tools/call', 1, { name: 'browser_read' });
	io.send('ping', 2);
	expect((await io.reply(2)).result).toEqual({});
	expect((await io.reply(1)).error!.code).toBe(-32600);
	expect(calls.length).toBe(1);
	io.send('notifications/cancelled', undefined, { requestId: 1 });
	io.send('notifications/cancelled', undefined, { requestId: 1 });
	await ticks();
	expect(io.cancels).toEqual(calls);
	expect(calls[0]!.phase._tag).toBe('Cancelling');
	command.resolve({ _tag: 'Result', value: { content: [] } });
	await ticks();
	expect(io.of(1).length).toBe(1);
	expect(calls[0]!.phase._tag).toBe('Settled');
	io.send('notifications/cancelled', undefined, { requestId: 1 });
	await ticks();
	expect(io.cancels.length).toBe(1);
	expect(io.transport.activeRequestCount()).toBe(0);
});

test('mcp-handshake: a throwing handler answers -32603 and initialize can be retried', async () => {
	let attempts = 0;
	const io = protocol({
		async onInitialize() {
			attempts++;
			if (attempts === 1) {
				throw new Error('transient');
			}
			return { instructions: 'ok' };
		},
		onToolsList: () => {
			throw new Error('boom');
		},
		onToolsCall: async () => Promise.reject(new Error('boom'))
	});
	io.send('initialize', 1);
	expect((await io.reply(1)).error!.code).toBe(-32603);
	io.send('initialize', 2);
	expect((await io.reply(2)).result!.instructions).toBe('ok');
	io.send('notifications/initialized');
	io.send('tools/list', 3);
	io.send('tools/call', 4, { name: 'browser_read' });
	expect((await io.reply(3)).error!.code).toBe(-32603);
	expect((await io.reply(4)).error!.code).toBe(-32603);
});

test('mcp-script-guide: browser_script carries the browser API; other tools and withheld plans do not', async () => {
	const s = await server();
	await s.reply(0);
	s.send('tools/list', 1);
	const tools = (await s.reply(1)).result!.tools!;
	const script = tools.find((tool) => tool.name === 'browser_script')!;
	expect(script.description.startsWith('Default for flows across screens')).toBe(true);
	for (const api of ['browser.observe', 'browser.click', 'browser.fill', 'browser.navigate']) {
		expect(script.description).toContain(api);
	}
	for (const tool of tools) {
		if (tool.name !== 'browser_script') {
			expect(tool.description).not.toContain('browser.');
		}
	}
	const withheld = await server(async () => narrowPlan);
	await withheld.reply(0);
	withheld.send('tools/list', 1);
	const narrow = (await withheld.reply(1)).result!.tools!;
	expect(narrow.map((tool) => tool.name)).toEqual(['browser_act', 'browser_read']);
	for (const tool of narrow) {
		expect(tool.description).not.toContain('browser.');
	}
});

test('mcp-handshake: versions, the line cap and stdin end', async () => {
	for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
		expect(negotiateProtocolVersion(version)).toBe(version);
	}
	expect(negotiateProtocolVersion(undefined)).toBe(LATEST_PROTOCOL_VERSION);
	const io = protocol();
	io.send('ping', 1, { padding: 'a'.repeat(2 * 1024 * 1024 - 100) });
	await io.reply(1);
	io.raw('a'.repeat(2 * 1024 * 1024 + 1));
	io.stdin.emit('error', new Error('ECONNRESET'));
	await ticks();
	expect(io.onEof).toHaveBeenCalledTimes(1);
	const ended = protocol();
	ended.stdin.end();
	await ticks();
	expect(ended.onEof).toHaveBeenCalledTimes(1);
});

test('mcp-handshake: every advertised tool has inputSchema and no internal parameters key', async () => {
	const s = await server();
	const init = await s.reply(0);
	expect(init.result!.instructions).toBe(MCP_INIT_INSTRUCTIONS);
	s.send('tools/list', 1);
	const tools = (await s.reply(1)).result!.tools!;
	expect(tools.map((tool) => tool.name)).toEqual(['browser_act', 'browser_read', 'browser_script']);
	for (const tool of tools) {
		expect(Object.keys(tool).sort()).toEqual(['description', 'inputSchema', 'name']);
	}
	expect(s.opens.length).toBe(0);
	s.call(2, 'browser_nope');
	expect((await s.reply(2)).error!.code).toBe(-32601);
	expect(s.opens.length).toBe(0);
});

test('mcp-retirement: two waiters share one acquisition and each dispatches once', async () => {
	const s = await server();
	s.call(1);
	s.call(2);
	await ticks();
	expect(s.opens.length).toBe(1);
	expect(s.loadPreflight).toHaveBeenCalledTimes(1);
	const browser = fakeSession();
	s.opened(0, browser);
	await ticks();
	expect(browser.dispatched.length).toBe(2);
	browser.done(1, 'second');
	browser.done(0, 'first');
	expect(textOf(await s.reply(1))).toBe('first');
	expect(textOf(await s.reply(2))).toBe('second');
	s.call(3);
	await ticks();
	expect(s.opens.length).toBe(1);
	expect(browser.dispatched.length).toBe(3);
	s.cancel(3);
	await ticks();
	expect(browser.aborts).toEqual(['Cancelled by the client.']);
});

test('mcp-retirement: cancel with a survivor keeps the shared acquisition', async () => {
	const s = await server();
	s.call(1);
	s.call(2);
	await ticks();
	s.cancel(1);
	await ticks();
	expect(s.mcp.state()._tag).toBe('Opening');
	expect(s.opens[0]!.signal.aborted).toBe(false);
	const browser = fakeSession();
	s.opened(0, browser);
	await ticks();
	expect(browser.dispatched.length).toBe(1);
	browser.done();
	await s.reply(2);
	expect(s.of(1).length).toBe(0);
});

test('mcp-retirement: the last cancel disposes a late browser once, joined by shutdown', async () => {
	const s = await server();
	s.call(1);
	await ticks();
	s.cancel(1);
	await ticks();
	expect(s.mcp.state()._tag).toBe('CancellingAcquisition');
	expect(s.opens[0]!.signal.aborted).toBe(true);
	const browser = fakeSession();
	const first = s.mcp.shutdown('SIGTERM');
	const second = s.mcp.shutdown('SIGINT');
	expect(second).toBe(first);
	expect(s.closed).toBe(first);
	let settled = 'pending';
	void first.then(() => (settled = 'done'));
	s.opened(0, browser);
	await ticks();
	expect(browser.closes.length).toBe(1);
	expect(browser.dispatched.length).toBe(0);
	expect(settled).toBe('pending');
	browser.teardown.resolve(CLEAN);
	expect((await first).isOk()).toBe(true);
	expect(browser.closes.length).toBe(1);
	expect(s.of(1).length).toBe(0);
	expect(s.mcp.state()._tag).toBe('Closed');
});

test('mcp-retirement: a fresh waiter opens once after the cancelled acquisition is torn down', async () => {
	const s = await server();
	s.call(1);
	await ticks();
	s.cancel(1);
	await ticks();
	s.call(2);
	s.call(3);
	await ticks();
	s.cancel(3);
	const old = fakeSession();
	s.opened(0, old);
	await ticks();
	expect(s.opens.length).toBe(1);
	old.teardown.resolve(CLEAN);
	await ticks();
	expect(s.opens.length).toBe(2);
	const next = fakeSession();
	s.opened(1, next);
	await ticks();
	next.done(0, 'fresh');
	expect(textOf(await s.reply(2))).toBe('fresh');
	expect(next.dispatched.length).toBe(1);
	expect(old.dispatched.length).toBe(0);
	expect(s.of(1).length + s.of(3).length).toBe(0);
});

test('mcp-retirement: every terminal path leaves no request in flight', async () => {
	const s = await server();
	s.call(1, 'browser_script');
	s.call(2);
	s.call(3);
	await ticks();
	const browser = fakeSession(narrowPlan);
	const subscribe = browser.session.onTerminated;
	browser.session.onTerminated = (listener) => {
		s.cancel(2);
		return subscribe(listener);
	};
	s.opened(0, browser);
	await ticks();
	expect(browser.dispatched.length).toBe(1);
	browser.done();
	expect((await s.reply(1)).error!.code).toBe(-32601);
	await s.reply(3);
	expect(s.of(2).length).toBe(0);
	browser.session.dispatch = () => Promise.reject(new Error('boom'));
	s.call(4);
	expect((await s.reply(4)).error!.code).toBe(-32603);
	const state = s.mcp.state();
	expect(state._tag === 'Ready' && [...state.inFlight.keys()]).toEqual([]);
});

test('mcp-retirement: loss between acquisition and dispatch is Stopped with 0 sends', async () => {
	const lost = fakeSession();
	lost.markLost();
	const { s, browser } = await readyServer(lost);
	const reply = await s.reply(1);
	expect(reply.result!.isError).toBe(true);
	expect(textOf(reply)).toContain('ended before this call started');
	expect(browser.dispatched.length).toBe(0);
	expect(browser.closes.length).toBe(1);
});

test('mcp-retirement: admitted loss keeps progress, fresh demand reopens once after safe teardown', async () => {
	const { s, browser: old } = await readyServer();
	old.lose();
	expect(s.mcp.state()._tag).toBe('RetiringLostSession');
	expect(old.listeners.size).toBe(0);
	old.dispatched[0]!.resolve(
		Result.err(
			commandFailed(
				stoppedError('Browser gone.'),
				{
					completedSteps: 2,
					currentUnit: {
						_tag: 'SubmittedUncertain',
						stepIndex: 2,
						op: 'click',
						units: { _tag: 'Single' }
					}
				},
				NONE_CLEANUP
			)
		)
	);
	expect(textOf(await s.reply(1))).toBe(`Browser gone.\nCompleted steps: 2.\n${REF_MESSAGES.OutcomeUnknown}`);
	s.call(2);
	s.call(3);
	await ticks();
	expect(s.opens.length).toBe(1);
	old.teardown.resolve(CLEAN);
	await ticks();
	expect(s.opens.length).toBe(2);
	const next = fakeSession();
	s.opened(1, next);
	await ticks();
	expect(next.dispatched.length).toBe(2);
	expect(old.dispatched.length).toBe(1);
	expect(old.closes.length).toBe(1);
});

test('mcp-retirement: a loss seen at dispatch time retires before any new send', async () => {
	const { s, browser: old } = await readyServer();
	old.done();
	await s.reply(1);
	old.markLost();
	s.call(2);
	await ticks();
	expect(old.dispatched.length).toBe(1);
	expect(s.mcp.state()._tag).toBe('RetiringLostSession');
	old.teardown.resolve(CLEAN);
	await ticks();
	expect(s.opens.length).toBe(2);
});

test('mcp-retirement: an unsafe teardown opens no replacement and reaches shutdown and stderr', async () => {
	const { s, browser: old } = await readyServer();
	old.done();
	await s.reply(1);
	old.lose();
	s.call(2);
	await ticks();
	old.teardown.resolve(UNCLEAN);
	expect(textOf(await s.reply(2))).toContain('Browser cleanup failed.');
	s.call(3);
	expect(textOf(await s.reply(3))).toContain('Browser cleanup failed.');
	const retiring = s.mcp.state();
	expect(retiring._tag === 'RetiringLostSession' && retiring.nextWaiters.size).toBe(0);
	expect(s.opens.length).toBe(1);
	const result = await s.mcp.shutdown('SIGTERM');
	expect(result.isErr()).toBe(true);
	expect(old.closes.length).toBe(1);
	expect(s.stderr.join('')).toContain(`${PKG_NAME}: Browser cleanup failed. ${CLEANUP_STEPS}`);
});

test('mcp-retirement: config error stays Cold, a repaired plan sends 1 list_changed with 0 list launches', async () => {
	let next = narrowPlan;
	const s = await server(async () => next);
	s.send('tools/list', 1);
	expect((await s.reply(1)).result!.tools!.map((tool) => tool.name)).toEqual(['browser_act', 'browser_read']);
	s.call(2);
	await ticks();
	s.opens[0]!.result.resolve(Result.err(new ConfigError({ message: 'Invalid config JSON.', hint: 'Fix it.' })));
	const broken = await s.reply(2);
	expect(broken.result!.isError).toBe(true);
	expect(textOf(broken)).toBe('Invalid config JSON.\nHint: Fix it.');
	expect(s.mcp.state()._tag).toBe('Cold');
	function changes(): number {
		return s.frames.reduce(
			(total, frame) => total + (frame.method === 'notifications/tools/list_changed' ? 1 : 0),
			0
		);
	}
	expect(changes()).toBe(0);
	next = plan;
	s.call(3, 'browser_script');
	await ticks();
	expect(changes()).toBe(1);
	expect(s.opens.length).toBe(2);
	const browser = fakeSession();
	s.opened(1, browser);
	await ticks();
	browser.done();
	await s.reply(3);
	expect(changes()).toBe(1);
	s.send('tools/list', 4);
	expect((await s.reply(4)).result!.tools!.length).toBe(3);
});

test('mcp-lazy: a cold tools/list opens no session and starts no runtime process', async () => {
	const s = await server(async () => (await resolveSessionPlan({ source })).unwrap());
	s.send('tools/list', 1);
	expect((await s.reply(1)).result!.tools!.map((tool) => tool.name)).toContain('browser_script');
	expect(s.opens.length).toBe(0);
	expect(hostRuntimeCheck.current()).toEqual({ _tag: 'Unverified' });
});

test('mcp-lazy: the server statically reaches neither the engine nor a subprocess or socket module', async () => {
	const root = new URL('../../src/', import.meta.url);
	const engine =
		/^(cdp|sdk|generated|playwright|effect)\/|^core\/(cleanup|control|commands|launcher|page|script-runner|session-machine)\.ts$/;
	const reached = new Set<string>(['mcp/server.ts']);
	const forbidden: string[] = [];
	for (const file of reached) {
		const source = await readFile(new URL(file, root), 'utf8');
		for (const [, typeOnly, specifier] of source.matchAll(
			/^(?:import|export)\s+(type\s)?(?:[^'";]*?\sfrom\s+)?'([^']+)'/gm
		)) {
			if (typeOnly !== undefined) {
				continue;
			}
			if (specifier!.startsWith('.')) {
				const module = new URL(specifier!, new URL(file, root)).href.slice(root.href.length);
				reached.add(module);
				if (engine.test(module)) {
					forbidden.push(`${file} -> ${module}`);
				}
			} else if (/^node:(child_process|net|tls|crypto)$/.test(specifier!)) {
				forbidden.push(`${file} -> ${specifier}`);
			}
		}
	}
	expect(reached).toContain('core/session-plan.ts');
	expect(forbidden).toEqual([]);
});

test('mcp-lazy: a session plan that differs from the listed one sends 1 list_changed', async () => {
	const s = await server();
	s.send('tools/list', 1);
	expect((await s.reply(1)).result!.tools!.map((tool) => tool.name)).toContain('browser_script');
	s.call(2);
	await ticks();
	const browser = fakeSession(narrowPlan);
	s.opened(0, browser);
	await ticks();
	browser.done();
	await s.reply(2);
	expect(s.frames.filter((frame) => frame.method === 'notifications/tools/list_changed')).toHaveLength(1);
	s.send('tools/list', 3);
	expect((await s.reply(3)).result!.tools!.map((tool) => tool.name)).toEqual(['browser_act', 'browser_read']);
});

test('mcp-retirement: list and call share one refresh and a stale one commits nothing', async () => {
	const refreshes: PromiseWithResolvers<ToolPlan>[] = [];
	const s = await server(() => {
		const refresh = Promise.withResolvers<ToolPlan>();
		refreshes.push(refresh);
		return refresh.promise;
	});
	s.send('tools/list', 1);
	s.call(2);
	await ticks();
	expect(refreshes.length).toBe(1);
	const stopping = s.mcp.shutdown('SIGINT');
	refreshes[0]!.resolve(plan);
	expect((await stopping).isOk()).toBe(true);
	expect(s.opens.length).toBe(0);
	expect(textOf(await s.reply(2))).toContain('shutting down');
	expect((await s.reply(1)).result!.tools).toEqual([]);
	expect(s.frames.some((frame) => isString(frame.method))).toBe(false);
});

test('mcp-retirement: blocked stdout and EOF before readiness leak no dispatch and close once', async () => {
	const s = await server();
	s.call(1);
	await ticks();
	s.block();
	s.send('ping', 9);
	await ticks();
	const browser = fakeSession();
	const closing = s.closed;
	s.stdin.end();
	await ticks();
	expect(s.mcp.state()._tag).toBe('Closing');
	expect(s.mcp.shutdown('SIGTERM')).toBe(closing);
	s.opened(0, browser);
	browser.teardown.resolve(CLEAN);
	const result = await closing;
	expect(result.isErr() && result.error.failures.map((failure) => failure.step)).toEqual(['Flush MCP output']);
	expect(browser.dispatched.length).toBe(0);
	expect(browser.closes.length).toBe(1);
});

test('mcp-retirement: EOF while Ready closes the session once and answers the running call', async () => {
	const { s, browser } = await readyServer();
	s.stdin.end();
	await ticks();
	expect(browser.closes.length).toBe(1);
	browser.dispatched[0]!.resolve(Result.err(stoppedError('The MCP client disconnected.')));
	browser.teardown.resolve(CLEAN);
	expect((await s.closed).isOk()).toBe(true);
	expect(textOf(await s.reply(1))).toBe('The MCP client disconnected.');
});

test('mcp output mapping: prompt, refs, image, hints, cleanup steps and the config file', () => {
	expect(formatMcpToolReply({ _tag: 'Prompt', output: 'dialog' })).toEqual({
		content: [{ type: 'text', text: 'dialog' }]
	});
	expect(formatMcpToolReply({ _tag: 'Done', output: 'a', refs: 'b', screenshot: 'AAAA' })).toEqual({
		content: [
			{ type: 'text', text: 'a' },
			{ type: 'text', text: 'b' },
			{ type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }
		]
	});
	expect(
		formatMcpToolReply({ _tag: 'Done', output: 'a', url: 'https://x.test/orders', refs: 'b', screenshot: 'AAAA' })
			.content[0]
	).toEqual({ type: 'text', text: 'a\nURL: https://x.test/orders' });
	expect(formatMcpToolReply({ _tag: 'Prompt', output: 'dialog', url: 'https://x.test/' }).content).toEqual([
		{ type: 'text', text: 'dialog\nURL: https://x.test/' }
	]);
	const launch = formatMcpToolError(
		new LaunchFailedError({
			message: 'Chromium did not start.',
			executablePath: '/x',
			args: [],
			failure: { _tag: 'Exited', code: 3 },
			stderrTail: 'bad flag',
			hint: 'Check the template.',
			cleanup: NONE_CLEANUP
		})
	);
	expect(launch.isError).toBe(true);
	expect(launch.content[0]).toEqual({
		type: 'text',
		text: 'Chromium did not start.\nFailure: {"_tag":"Exited","code":3}\nBrowser stderr: bad flag\nHint: Check the template.'
	});
	const idle = { completedSteps: 0, currentUnit: { _tag: 'Idle' } } as const;
	function expectText(error: BrowserError, text: string): void {
		expect(formatMcpToolError(error).content).toEqual([{ type: 'text', text }]);
	}
	const batchLines = '[0] wait: Browser-use action completed.\n[1] click: Browser-use action completed.';
	const submitted = {
		completedSteps: 2,
		partialOutput: batchLines,
		currentUnit: { _tag: 'SubmittedUncertain', stepIndex: 2, op: 'click', units: { _tag: 'Single' } }
	} as const;
	expectText(commandFailed(stoppedError('Browser gone.'), idle), 'Browser gone.');
	expectText(
		commandFailed(stoppedError('Browser gone.'), submitted),
		`Browser gone.\n${batchLines}\nCompleted steps: 2.\n${REF_MESSAGES.OutcomeUnknown}`
	);
	expectText(CLEANUP_ERROR, `Browser cleanup failed.\n${CLEANUP_STEPS}`);
	expectText(commandFailed(CLEANUP_ERROR, idle, NONE_CLEANUP), `Browser cleanup failed.\n${CLEANUP_STEPS}`);
	expectText(
		commandFailed(stoppedError('Gone.'), idle, { _tag: 'Failed', error: CLEANUP_ERROR }),
		`Gone.\nBrowser cleanup failed. ${CLEANUP_STEPS}`
	);
	const path = '/home/u/config.json';
	expectText(
		new ConfigError({ path, message: 'Invalid config JSON.', hint: 'Fix it.' }),
		`Invalid config JSON.\nConfig file: ${path}\nHint: Fix it.`
	);
	expectText(
		new ConfigError({ path, message: `Cannot read ${path}.`, hint: 'Fix it.' }),
		`Cannot read ${path}.\nHint: Fix it.`
	);
});
