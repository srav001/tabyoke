#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import type { Readable, Writable } from 'node:stream';
import { parseArgs } from 'node:util';

import { Result } from 'better-result';

import { PKG_NAME } from '../core/constants.ts';
import type { BrowserSession } from '../core/control.ts';
import {
	attachmentOf,
	cleanupOf,
	extractCleanupFailure,
	hostDefect,
	mergeCleanupErrors,
	NONE_CLEANUP,
	refusedError,
	stoppedError
} from '../core/errors.ts';
import type { BrowserError, CleanupFailedError } from '../core/errors.ts';
import type { JsonRecord } from '../core/format.ts';
import { resolveSessionPlan } from '../core/session-plan.ts';
import type { SessionSource } from '../core/session-plan.ts';
import { createSubscriptionOwner } from '../core/signal.ts';
import { formatCleanupFailures, formatMcpToolError, formatMcpToolReply, mcpTools } from '../core/tool-reply.ts';
import type { McpToolDefinition } from '../core/tool-reply.ts';
import { MCP_INIT_INSTRUCTIONS } from '../core/tool-schema.ts';
import type { ToolPlan } from '../core/tool-schema.ts';
import { createMcpProtocol, JSON_RPC_ERRORS } from './protocol.ts';
import type { JsonRpcId, RequestDispatchOutcome, RequestRecord } from './protocol.ts';

export type McpSession = Pick<BrowserSession, 'plan' | 'dispatch' | 'ownership' | 'onTerminated' | 'close'>;
type CloseResult = Result<void, CleanupFailedError>;
type OpenResult = Result<McpSession, BrowserError>;
type Waiters = Map<JsonRpcId, RequestRecord>;

type Advertised = { readonly _tag: 'Unlisted' } | { readonly _tag: 'Listed'; readonly plan: ToolPlan };
type Refresh = { readonly _tag: 'Idle' } | { readonly _tag: 'Running'; readonly task: Promise<ToolPlan> };

export type ServerState =
	| { readonly _tag: 'Cold'; readonly gen: number; readonly advertised: Advertised; readonly refresh: Refresh }
	| {
			readonly _tag: 'Opening';
			readonly gen: number;
			readonly advertisedPlan: ToolPlan;
			readonly waiters: Waiters;
			readonly task: Promise<OpenResult>;
			readonly cancel: AbortController;
	  }
	| {
			readonly _tag: 'CancellingAcquisition';
			readonly gen: number;
			readonly advertisedPlan: ToolPlan;
			readonly task: Promise<OpenResult>;
			readonly done: Promise<CloseResult>;
			readonly nextWaiters: Waiters;
	  }
	| { readonly _tag: 'Ready'; readonly gen: number; readonly session: McpSession; readonly inFlight: Waiters }
	| {
			readonly _tag: 'RetiringLostSession';
			readonly gen: number;
			readonly advertisedPlan: ToolPlan;
			readonly reason: string;
			readonly closeDone: Promise<CloseResult>;
			readonly nextWaiters: Waiters;
	  }
	| { readonly _tag: 'Closing'; readonly done: Promise<CloseResult> }
	| { readonly _tag: 'Closed'; readonly result: CloseResult };

type StateOf<Tag extends ServerState['_tag']> = Extract<ServerState, { readonly _tag: Tag }>;
type LiveState = Exclude<ServerState, { readonly _tag: 'Closing' | 'Closed' }>;

type ServerEvent =
	| { readonly _tag: 'Refresh'; readonly task: Promise<ToolPlan> }
	| { readonly _tag: 'Refreshed'; readonly plan: ToolPlan }
	| { readonly _tag: 'Open'; readonly opening: StateOf<'Opening'> }
	| { readonly _tag: 'Join'; readonly record: RequestRecord }
	| { readonly _tag: 'Leave'; readonly id: JsonRpcId }
	| { readonly _tag: 'Acquired'; readonly result: OpenResult }
	| { readonly _tag: 'CancelAcquisition'; readonly done: Promise<CloseResult> }
	| { readonly _tag: 'Retire'; readonly reason: string; readonly closeDone: Promise<CloseResult> }
	| { readonly _tag: 'TornDown' }
	| { readonly _tag: 'Shutdown'; readonly done: Promise<CloseResult> }
	| { readonly _tag: 'Closed'; readonly result: CloseResult };

export interface McpServerDeps {
	readonly version: string;
	readonly stdin: Readable;
	readonly stdout: Writable;
	readonly stderr: Writable;
	readonly loadPreflight: () => Promise<ToolPlan>;
	readonly openSession: (signal: AbortSignal) => Promise<OpenResult>;
}

const IDLE: Refresh = Object.freeze({ _tag: 'Idle' });
const SUPPRESSED: RequestDispatchOutcome = Object.freeze({ _tag: 'SuppressedCancelled' });
const SHUTTING_DOWN = 'The browser server is shutting down.';
const LOST = 'The browser session ended before this call started.';
// EDGE_CASE: A missing or invalid config still advertises the standalone tools; this connection is never opened.
const FALLBACK_SOURCE: SessionSource = {
	_tag: 'Connection',
	config: { _tag: 'Attach', endpoint: 'ws://127.0.0.1:1', endpointPolicy: { _tag: 'LoopbackOnly' } }
};

function coldState(gen: number, plan: ToolPlan): ServerState {
	return { _tag: 'Cold', gen, advertised: { _tag: 'Listed', plan }, refresh: IDLE };
}

function updateMembers(members: Waiters, event: Extract<ServerEvent, { readonly _tag: 'Join' | 'Leave' }>): void {
	if (event._tag === 'Join') {
		members.set(event.record.id, event.record);
	} else {
		members.delete(event.id);
	}
}

function failed(error: BrowserError): RequestDispatchOutcome {
	return { _tag: 'Result', value: formatMcpToolError(error) };
}

function stopped(reason: string): RequestDispatchOutcome {
	return failed(stoppedError(reason));
}

function unknownTool(name: string): RequestDispatchOutcome {
	return { _tag: 'RpcError', error: { code: JSON_RPC_ERRORS.METHOD_NOT_FOUND, message: `Unknown tool: ${name}` } };
}

function offers(plan: ToolPlan, name: string): boolean {
	return plan.tools.some((tool) => tool.name === name);
}

async function untilAborted<A>(work: Promise<A>, signal: AbortSignal) {
	type Raced = { readonly _tag: 'Settled'; readonly value: A } | { readonly _tag: 'Aborted' };
	const aborted = Promise.withResolvers<Raced>();
	function onAbort(): void {
		aborted.resolve({ _tag: 'Aborted' });
	}
	signal.addEventListener('abort', onAbort, { once: true });
	try {
		return await Promise.race([work.then((value): Raced => ({ _tag: 'Settled', value })), aborted.promise]);
	} finally {
		signal.removeEventListener('abort', onAbort);
	}
}

export function createMcpServer(deps: McpServerDeps) {
	let state: ServerState = { _tag: 'Cold', gen: 0, advertised: { _tag: 'Unlisted' }, refresh: IDLE };
	const closed = Promise.withResolvers<CloseResult>();
	const protocol = createMcpProtocol(deps.stdin, deps.stdout, {
		serverInfo: { name: PKG_NAME, version: deps.version },
		async onInitialize() {
			return { instructions: MCP_INIT_INSTRUCTIONS };
		},
		onToolsList: list,
		async onToolsCall(record, name, args) {
			try {
				return await call(record, name, args);
			} finally {
				transition({ _tag: 'Leave', id: record.id });
			}
		},
		onCancelRequest: cancelRequest,
		onEof() {
			void shutdown('The MCP client disconnected.');
		}
	});

	function current(): ServerState {
		return state;
	}

	function transition(event: ServerEvent): void {
		switch (event._tag) {
			case 'Refresh':
				if (state._tag === 'Cold') {
					state = { ...state, refresh: { _tag: 'Running', task: event.task } };
				}
				break;
			case 'Refreshed':
				if (state._tag === 'Cold') {
					state = coldState(state.gen, event.plan);
				}
				break;
			case 'Open':
				if (
					state._tag === 'Cold' ||
					state._tag === 'CancellingAcquisition' ||
					state._tag === 'RetiringLostSession'
				) {
					state = event.opening;
				}
				break;
			case 'Join':
			case 'Leave':
				switch (state._tag) {
					case 'Opening':
						updateMembers(state.waiters, event);
						break;
					case 'Ready':
						updateMembers(state.inFlight, event);
						break;
					case 'CancellingAcquisition':
					case 'RetiringLostSession':
						updateMembers(state.nextWaiters, event);
				}
				break;
			case 'Acquired':
				if (state._tag === 'Opening') {
					const { gen, advertisedPlan, waiters } = state;
					state = event.result.isOk()
						? { _tag: 'Ready', gen, session: event.result.value, inFlight: waiters }
						: coldState(gen, advertisedPlan);
				}
				break;
			case 'CancelAcquisition':
				if (state._tag === 'Opening') {
					const { gen, advertisedPlan, task } = state;
					state = {
						_tag: 'CancellingAcquisition',
						gen,
						advertisedPlan,
						task,
						done: event.done,
						nextWaiters: new Map()
					};
				}
				break;
			case 'Retire':
				if (state._tag === 'Ready') {
					const { gen, session } = state;
					const { reason, closeDone } = event;
					state = {
						_tag: 'RetiringLostSession',
						gen,
						advertisedPlan: session.plan,
						reason,
						closeDone,
						nextWaiters: new Map()
					};
				}
				break;
			case 'TornDown':
				if (state._tag === 'CancellingAcquisition' || state._tag === 'RetiringLostSession') {
					state = coldState(state.gen, state.advertisedPlan);
				}
				break;
			case 'Shutdown':
				if (state._tag !== 'Closed') {
					state = { _tag: 'Closing', done: event.done };
				}
				break;
			case 'Closed':
				if (state._tag === 'Closing') {
					state = { _tag: 'Closed', result: event.result };
				}
		}
	}

	function refresh(cold: StateOf<'Cold'>): Promise<ToolPlan> {
		if (cold.refresh._tag === 'Running') {
			return cold.refresh.task;
		}
		const task = deps.loadPreflight();
		transition({ _tag: 'Refresh', task });
		void task.then((plan) => {
			const now = current();
			if (now._tag !== 'Cold' || now.refresh._tag !== 'Running' || now.refresh.task !== task) {
				return;
			}
			if (now.advertised._tag === 'Listed' && now.advertised.plan.signature !== plan.signature) {
				protocol.notifyToolsListChanged();
			}
			transition({ _tag: 'Refreshed', plan });
		});
		return task;
	}

	async function list(): Promise<readonly McpToolDefinition[]> {
		const before = current();
		if (before._tag === 'Cold') {
			await refresh(before);
		}
		const now = current();
		switch (now._tag) {
			case 'Cold':
				return now.advertised._tag === 'Listed' ? mcpTools(now.advertised.plan) : [];
			case 'Ready':
				return mcpTools(now.session.plan);
			case 'Closing':
			case 'Closed':
				return [];
			default:
				return mcpTools(now.advertisedPlan);
		}
	}

	async function call(record: RequestRecord, name: string, args: JsonRecord): Promise<RequestDispatchOutcome> {
		const found = current();
		switch (found._tag) {
			case 'Cold': {
				const plan = await refresh(found);
				if (record.cancel.signal.aborted) {
					return SUPPRESSED;
				}
				const now = current();
				if (now._tag !== 'Cold' || now.gen !== found.gen) {
					return call(record, name, args);
				}
				return offers(plan, name)
					? join(open(found.gen + 1, plan, new Map([[record.id, record]])), record, name, args)
					: unknownTool(name);
			}
			case 'Opening':
				if (!offers(found.advertisedPlan, name)) {
					return unknownTool(name);
				}
				transition({ _tag: 'Join', record });
				return join(found, record, name, args);
			case 'CancellingAcquisition':
			case 'RetiringLostSession':
				return offers(found.advertisedPlan, name) ? queue(found, record, name, args) : unknownTool(name);
			case 'Ready':
				retireIfLost(found);
				return current() === found ? run(found, record, name, args) : call(record, name, args);
			case 'Closing':
			case 'Closed':
				return stopped(SHUTTING_DOWN);
		}
	}

	async function queue(
		retiring: StateOf<'CancellingAcquisition' | 'RetiringLostSession'>,
		record: RequestRecord,
		name: string,
		args: JsonRecord
	): Promise<RequestDispatchOutcome> {
		transition({ _tag: 'Join', record });
		record.transition({ _tag: 'Wait', generation: retiring.gen + 1 });
		const done = retiring._tag === 'CancellingAcquisition' ? retiring.done : retiring.closeDone;
		// EDGE_CASE: Read the owner in the job that follows the teardown, before the next opening can settle.
		const torn = await untilAborted(
			done.then((result) => ({ result, next: current() })),
			record.cancel.signal
		);
		if (torn._tag === 'Aborted' || record.cancel.signal.aborted) {
			return SUPPRESSED;
		}
		const { result, next } = torn.value;
		if (result.isErr()) {
			return failed(result.error);
		}
		return next._tag === 'Opening' ? join(next, record, name, args) : stopped(SHUTTING_DOWN);
	}

	async function join(
		opening: StateOf<'Opening'>,
		record: RequestRecord,
		name: string,
		args: JsonRecord
	): Promise<RequestDispatchOutcome> {
		record.transition({ _tag: 'Wait', generation: opening.gen });
		const opened = await untilAborted(opening.task, record.cancel.signal);
		const now = current();
		if (opened._tag === 'Aborted' || record.cancel.signal.aborted) {
			if (now._tag === 'CancellingAcquisition' && now.gen === opening.gen) {
				await now.done;
			}
			return SUPPRESSED;
		}
		if (now._tag === 'Closing' || now._tag === 'Closed') {
			return stopped(SHUTTING_DOWN);
		}
		if (opened.value.isErr()) {
			return failed(opened.value.error);
		}
		if (now._tag !== 'Ready' || now.gen !== opening.gen) {
			return stopped(LOST);
		}
		retireIfLost(now);
		return current() === now ? run(now, record, name, args) : stopped(LOST);
	}

	async function run(
		ready: StateOf<'Ready'>,
		record: RequestRecord,
		name: string,
		args: JsonRecord
	): Promise<RequestDispatchOutcome> {
		if (!offers(ready.session.plan, name)) {
			return unknownTool(name);
		}
		transition({ _tag: 'Join', record });
		record.transition({ _tag: 'Run', generation: ready.gen });
		const result = await ready.session.dispatch(name, args, { signal: record.cancel.signal });
		retireIfLost(ready);
		if (record.cancel.signal.aborted) {
			return SUPPRESSED;
		}
		return result.isOk() ? { _tag: 'Result', value: formatMcpToolReply(result.value) } : failed(result.error);
	}

	function open(gen: number, advertisedPlan: ToolPlan, waiters: Waiters): StateOf<'Opening'> {
		const cancel = new AbortController();
		const task = Promise.withResolvers<OpenResult>();
		const opening = { _tag: 'Opening', gen, advertisedPlan, waiters, task: task.promise, cancel } as const;
		transition({ _tag: 'Open', opening });
		void task.promise.then((result) => acquired(gen, result));
		task.resolve(deps.openSession(cancel.signal));
		return opening;
	}

	function acquired(gen: number, result: OpenResult): void {
		const now = current();
		if (now._tag !== 'Opening' || now.gen !== gen) {
			return;
		}
		if (result.isOk() && result.value.plan.signature !== now.advertisedPlan.signature) {
			protocol.notifyToolsListChanged();
		}
		transition({ _tag: 'Acquired', result });
		if (result.isOk()) {
			const session = result.value;
			createSubscriptionOwner((dispose) =>
				session.onTerminated((reason) => {
					retire(gen, reason);
					dispose();
				})
			);
		}
	}

	async function abandon(opening: StateOf<'Opening'>): Promise<CloseResult> {
		opening.cancel.abort('Browser acquisition cancelled.');
		const result = await opening.task;
		if (result.isOk()) {
			return result.value.close('Browser acquisition cancelled.');
		}
		const cleanup = extractCleanupFailure(result.error);
		return cleanup._tag === 'Failed' ? Result.err(cleanup.error) : Result.ok();
	}

	function retireIfLost(ready: StateOf<'Ready'>): void {
		const owned = ready.session.ownership();
		if (owned.isErr() && owned.error._tag === 'Stopped') {
			retire(ready.gen, owned.error.reason);
		}
	}

	function retire(gen: number, reason: string): void {
		const now = current();
		if (now._tag !== 'Ready' || now.gen !== gen) {
			return;
		}
		const teardown = beginTeardown(gen);
		transition({ _tag: 'Retire', reason, closeDone: teardown.promise });
		teardown.resolve(now.session.close(reason));
	}

	function beginTeardown(gen: number): PromiseWithResolvers<CloseResult> {
		const teardown = Promise.withResolvers<CloseResult>();
		void teardown.promise.then((result) => finishTeardown(gen, result));
		return teardown;
	}

	function finishTeardown(gen: number, result: CloseResult): void {
		const now = current();
		// EDGE_CASE: A failed teardown may leave the browser on its profile, so no replacement is ever opened over it.
		if (
			(now._tag !== 'CancellingAcquisition' && now._tag !== 'RetiringLostSession') ||
			now.gen !== gen ||
			result.isErr()
		) {
			return;
		}
		if (now.nextWaiters.size === 0) {
			transition({ _tag: 'TornDown' });
		} else {
			open(gen + 1, now.advertisedPlan, now.nextWaiters);
		}
	}

	function cancelRequest(record: RequestRecord, reason: string): Promise<void> {
		record.transition({ _tag: 'Cancel' });
		const now = current();
		// EDGE_CASE: A dispatched request stays in flight until its dispatch settles.
		if (now._tag !== 'Ready') {
			transition({ _tag: 'Leave', id: record.id });
		}
		if (now._tag === 'Opening' && now.waiters.size === 0) {
			const teardown = beginTeardown(now.gen);
			transition({ _tag: 'CancelAcquisition', done: teardown.promise });
			teardown.resolve(abandon(now));
		}
		record.cancel.abort(reason);
		return record.done;
	}

	function releaseResources(from: LiveState, reason: string): Promise<CloseResult> {
		switch (from._tag) {
			case 'Opening':
				return abandon(from);
			case 'CancellingAcquisition':
				return from.done;
			case 'RetiringLostSession':
				return from.closeDone;
			case 'Ready':
				return from.session.close(reason);
			case 'Cold':
				return Promise.resolve(Result.ok());
		}
	}

	async function finishClose(from: LiveState, reason: string): Promise<CloseResult> {
		const released = releaseResources(from, reason);
		const flushed = await protocol.flushAndClose();
		const cleanup = mergeCleanupErrors(
			attachmentOf(await released),
			flushed.isErr()
				? cleanupOf([{ step: 'Flush MCP output', kind: 'Error', error: refusedError(flushed.error.message) }])
				: NONE_CLEANUP
		);
		const result: CloseResult = cleanup._tag === 'Failed' ? Result.err(cleanup.error) : Result.ok();
		if (result.isErr()) {
			deps.stderr.write(`${PKG_NAME}: ${result.error.message} ${formatCleanupFailures(result.error)}\n`);
		}
		transition({ _tag: 'Closed', result });
		return result;
	}

	function shutdown(reason: string): Promise<CloseResult> {
		const from = current();
		if (from._tag !== 'Closing' && from._tag !== 'Closed') {
			transition({ _tag: 'Shutdown', done: closed.promise });
			closed.resolve(finishClose(from, reason));
		}
		return closed.promise;
	}

	return {
		start(): Promise<CloseResult> {
			protocol.start();
			return closed.promise;
		},
		state: current,
		shutdown
	};
}

async function loadPreflight(source: SessionSource): Promise<ToolPlan> {
	const planned = await resolveSessionPlan({ source });
	return planned.isOk() ? planned.value : (await resolveSessionPlan({ source: FALLBACK_SOURCE })).unwrap();
}

// PERF: The engine loads on the first tool call; an idle server keeps only the protocol, schemas and config.
async function openSession(source: SessionSource, signal: AbortSignal): Promise<OpenResult> {
	const engine = await Result.tryPromise({
		try: () => import('../session.ts'),
		catch: hostDefect
	});
	return engine.isErr() ? engine : engine.value.createSession({ source, signal });
}

async function main(): Promise<number> {
	const parsed = Result.try(() => parseArgs({ options: { config: { type: 'string' } } }).values);
	if (parsed.isErr()) {
		process.stderr.write(`Usage: ${PKG_NAME} [--config <path>]\n`);
		return 2;
	}
	const { config } = parsed.value;
	const source: SessionSource = config === undefined ? { _tag: 'ConfigFile' } : { _tag: 'ConfigFile', path: config };
	const manifest: { readonly version: string } = JSON.parse(
		await readFile(new URL('../../package.json', import.meta.url), 'utf8')
	);
	const server = createMcpServer({
		version: manifest.version,
		stdin: process.stdin,
		stdout: process.stdout,
		stderr: process.stderr,
		loadPreflight: () => loadPreflight(source),
		openSession: (signal) => openSession(source, signal)
	});
	for (const name of ['SIGINT', 'SIGTERM'] as const) {
		process.on(name, () => void server.shutdown(`Received ${name}.`));
	}
	return (await server.start()).isOk() ? 0 : 1;
}

if (import.meta.main) {
	process.exit(await main());
}
