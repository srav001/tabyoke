import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';

import { Result } from 'better-result';
import { expect, test, vi } from 'vite-plus/test';

import { createCdpConnection } from '../../src/cdp/connection.ts';
import type { AcquisitionCleanup, CdpConnection, TargetRoute } from '../../src/cdp/connection.ts';
import { decodeSession, decodeTargetId, decodeValue } from '../../src/cdp/protocol.ts';
import { createPipeTransport } from '../../src/cdp/transport.ts';
import type { CdpTransport, TransportEvent } from '../../src/cdp/transport.ts';
import { LEASE_RETIRE_TIMEOUT_MS } from '../../src/core/constants.ts';
import type { CleanupFailedError } from '../../src/core/errors.ts';
import { refusedError, stoppedError } from '../../src/core/errors.ts';
import type { JsonRecord, JsonValue } from '../../src/core/format.ts';
import { isJsonArray, isRecord } from '../../src/core/guards.ts';
import { MOCK_KEYCHAIN_ARGS } from '../../src/core/launcher.ts';
import { asSignal } from '../../src/core/signal.ts';
import type { WaitCancel } from '../../src/core/signal.ts';
import { HEADLESS_SHELL } from '../fixtures/browser.ts';

const BROWSER: TargetRoute = { _tag: 'Browser' };
const NONE: WaitCancel = { _tag: 'None' };

type Sent = { readonly id: number; readonly method: string; readonly sessionId?: string };

function setup() {
	const sent: Sent[] = [];
	const listeners = new Set<(event: TransportEvent) => void>();
	const reports: CleanupFailedError[] = [];
	const writes = { fail: false };
	let open = true;
	function emit(event: TransportEvent): void {
		for (const listener of Array.from(listeners)) {
			listener(event);
		}
	}
	function drop(kind: 'Expected' | 'Unexpected', reason: string): void {
		if (open) {
			open = false;
			emit({ _tag: 'Closed', kind, reason });
		}
	}
	const transport: CdpTransport = {
		state: () => (open ? { _tag: 'Open' } : { _tag: 'Connecting' }),
		send(payload) {
			if (!open || writes.fail) {
				return Result.err(stoppedError('write failed'));
			}
			// SAFETY: The connection under test writes this shape.
			sent.push(JSON.parse(payload) as Sent);
			return Result.ok(undefined);
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		async close(reason) {
			drop('Expected', reason);
			return Result.ok();
		}
	};
	const connection = createCdpConnection({
		transport,
		cleanupReporter: { _tag: 'Callback', fn: (error) => reports.push(error) }
	});
	function message(value: JsonValue): void {
		emit({ _tag: 'Message', payload: JSON.stringify(value) });
	}
	function reply(method: string, result: JsonRecord = {}): void {
		const call = sent.find((entry) => entry.method === method);
		assert.ok(call, `${method} was not sent`);
		message({ id: call.id, result });
	}
	function count(method: string): number {
		return sent.reduce((total, entry) => total + (entry.method === method ? 1 : 0), 0);
	}
	function stall(): void {
		open = false;
	}
	return { connection, sent, reports, writes, listeners, drop, stall, message, reply, count };
}

function cleanupWith(release: () => Promise<Result<void, ReturnType<typeof refusedError>>>) {
	const released = vi.fn<(value: JsonRecord) => void>();
	const cleanup: AcquisitionCleanup = {
		_tag: 'Cleanup',
		release(value) {
			released(value);
			return release();
		}
	};
	return { cleanup, released };
}

function acquire(
	connection: CdpConnection,
	method: string,
	cleanup: AcquisitionCleanup,
	cancel: WaitCancel = NONE,
	route: TargetRoute = BROWSER
) {
	return connection.sendAcquisition({ route, method, params: {}, cancel, cleanup });
}

function call(connection: CdpConnection, method: string, route: TargetRoute = BROWSER, cancel: WaitCancel = NONE) {
	return connection.send({ route, method, params: {}, cancel });
}

test('aborted create, attach and script keep correlation until their single disposer settles', async () => {
	const { connection, reports, reply, count } = setup();
	const gate = Promise.withResolvers<Result<void, never>>();
	const methods = ['Target.createTarget', 'Target.attachToTarget', 'Page.addScriptToEvaluateOnNewDocument'];
	for (const method of methods) {
		const controller = new AbortController();
		const { cleanup, released } = cleanupWith(() => gate.promise);
		const pending = acquire(connection, method, cleanup, asSignal(controller.signal));
		controller.abort('stop');
		const result = await pending;
		assert.ok(result.isErr());
		expect(result.error._tag).toBe('Aborted');
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
		reply(method, { targetId: 'late' });
		reply(method, { targetId: 'late' });
		expect(released).toHaveBeenCalledTimes(1);
		expect(released).toHaveBeenCalledWith({ targetId: 'late' });
		expect(count(method)).toBe(1);
	}
	expect(connection.inFlightCount()).toBe(3);
	gate.resolve(Result.ok());
	await vi.waitFor(() => expect(connection.inFlightCount()).toBe(0));
	expect(reports).toHaveLength(0);
	expect((await connection.close('done')).isOk()).toBe(true);
});

test.each([
	['resolved Err', () => Promise.resolve(Result.err(refusedError('no')))],
	[
		'sync throw',
		(): Promise<Result<void, never>> => {
			throw new Error('no');
		}
	],
	['rejection', () => Promise.reject(new Error('no'))]
] as const)('late cleanup %s reports one obligation and disposes once', async (_name, release) => {
	const { connection, reports, reply } = setup();
	const controller = new AbortController();
	const { cleanup, released } = cleanupWith(release);
	const pending = acquire(connection, 'Target.createTarget', cleanup, asSignal(controller.signal));
	controller.abort('stop');
	await pending;
	reply('Target.createTarget', { targetId: 't' });
	await vi.waitFor(() => expect(connection.inFlightCount()).toBe(0));
	expect(released).toHaveBeenCalledTimes(1);
	expect(reports).toHaveLength(1);
	expect(reports[0]?.failures).toHaveLength(1);
	const closed = await connection.close('done');
	assert.ok(closed.isErr());
	expect(closed.error.failures).toHaveLength(1);
	expect(reports).toHaveLength(1);
});

test('disconnect before caller abort reports one unconfirmed obligation and no disposal', async () => {
	const { connection, reports, drop } = setup();
	const controller = new AbortController();
	const { cleanup, released } = cleanupWith(async () => Result.ok());
	const pending = acquire(connection, 'Target.createTarget', cleanup, asSignal(controller.signal));
	const ordinary = call(connection, 'Browser.getVersion');
	const closes: string[] = [];
	connection.subscribeClose((event) => closes.push(event.kind));
	drop('Unexpected', 'pipe gone');
	controller.abort('late');
	const [first, second] = await Promise.all([pending, ordinary]);
	assert.ok(first.isErr() && second.isErr());
	expect([first.error._tag, second.error._tag]).toEqual(['Stopped', 'Stopped']);
	const closed = await connection.close('after');
	assert.ok(closed.isErr());
	expect(closed.error.failures).toHaveLength(1);
	expect(reports).toHaveLength(1);
	expect(released).toHaveBeenCalledTimes(0);
	expect(closes).toEqual(['Unexpected']);
	expect(connection.inFlightCount()).toBe(0);
});

test('late error reply settles an abandoned acquisition without cleanup', async () => {
	const { connection, reports, message, sent } = setup();
	const controller = new AbortController();
	const { cleanup, released } = cleanupWith(async () => Result.ok());
	const pending = acquire(connection, 'Target.createTarget', cleanup, asSignal(controller.signal));
	controller.abort('stop');
	await pending;
	message({ id: sent[0]!.id, error: { code: -32000, message: 'nope' } });
	expect(connection.inFlightCount()).toBe(0);
	expect(released).toHaveBeenCalledTimes(0);
	expect(reports).toHaveLength(0);
});

test('ordinary abort and pre-abort retire without leaving calls or listeners', async () => {
	const { connection, message, sent } = setup();
	const controller = new AbortController();
	const pending = call(connection, 'Runtime.enable', BROWSER, asSignal(controller.signal));
	expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
	controller.abort('stop');
	const result = await pending;
	assert.ok(result.isErr());
	expect(result.error._tag).toBe('Aborted');
	expect(connection.inFlightCount()).toBe(0);
	expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
	const late = await call(connection, 'Runtime.enable', BROWSER, asSignal(controller.signal));
	assert.ok(late.isErr());
	expect(late.error._tag).toBe('Aborted');
	expect(sent).toHaveLength(1);
	message({ id: sent[0]!.id, result: {} });
});

test('replies map to typed results and invalid messages are ignored', async () => {
	const { connection, message, sent } = setup();
	const failing = call(connection, 'Page.navigate', { _tag: 'Target', sessionId: 's' });
	const passing = connection.send({
		route: BROWSER,
		method: 'Browser.getVersion',
		params: {},
		cancel: NONE
	});
	expect(sent.map((entry) => entry.sessionId)).toEqual(['s', undefined]);
	const ignored: readonly JsonValue[] = [null, 7, 'x', [], {}, { id: 'x' }, { id: 999, result: {} }];
	for (const invalid of ignored) {
		message(invalid);
	}
	message({ id: sent[0]!.id, error: { code: -32601, message: 'missing' } });
	message({ id: sent[1]!.id, result: { product: 'Chrome' } });
	const [first, second] = await Promise.all([failing, passing]);
	assert.ok(first.isErr() && first.error._tag === 'CdpProtocolError');
	expect([first.error.method, first.error.code, first.error.message, first.error.route]).toEqual([
		'Page.navigate',
		-32601,
		'missing',
		'Target'
	]);
	expect(second.unwrap().product).toBe('Chrome');
});

test('route detach retires exactly that route before subscribers see the event', async () => {
	const { connection, message, reply, reports } = setup();
	const session: TargetRoute = { _tag: 'Target', sessionId: 'child' };
	const main: TargetRoute = { _tag: 'Target', sessionId: 'main' };
	const lost = call(connection, 'Runtime.evaluate', session);
	const script = acquire(
		connection,
		'Page.addScriptToEvaluateOnNewDocument',
		cleanupWith(async () => Result.ok()).cleanup,
		NONE,
		session
	);
	const kept = call(connection, 'Page.enable', main);
	const seen: string[] = [];
	const child: string[] = [];
	connection.subscribeEvents((event) => seen.push(`${event.method}:${connection.inFlightCount()}`));
	const unsubscribe = connection.subscribeTargetEvents('child', (method) => child.push(method));
	message({ method: 'Page.loadEventFired', sessionId: 'child', params: {} });
	message({ method: 'Page.loadEventFired', sessionId: 'main' });
	message({ method: 'Target.detachedFromTarget', params: { sessionId: 'child' } });
	unsubscribe();
	message({ method: 'Page.loadEventFired', sessionId: 'child', params: {} });
	expect(seen[2]).toBe('Target.detachedFromTarget:1');
	expect(child).toEqual(['Page.loadEventFired']);
	const results = await Promise.all([lost, script]);
	expect(results.map((result) => result.isErr() && result.error._tag)).toEqual(['Stopped', 'Stopped']);
	expect(reports).toHaveLength(1);
	reply('Page.enable');
	expect((await kept).isOk()).toBe(true);
});

test('a session end is told once per listener, on any detach route or connection loss, and to a late listener', () => {
	const { connection, message, drop } = setup();
	const ended: string[] = [];
	function watch(sessionId: string, label = sessionId) {
		return connection.subscribeSessionEnd(sessionId, () => ended.push(label));
	}
	watch('page');
	watch('frame');
	watch('open');
	watch('dropped')();
	message({ method: 'Target.detachedFromTarget', params: { sessionId: 'page' } });
	message({ method: 'Target.detachedFromTarget', sessionId: 'page', params: { sessionId: 'frame' } });
	message({ method: 'Target.detachedFromTarget', params: { sessionId: 'page' } });
	message({ method: 'Target.detachedFromTarget', params: { sessionId: 'dropped' } });
	expect(ended).toEqual(['page', 'frame']);
	watch('page', 'late');
	drop('Unexpected', 'gone');
	watch('unseen', 'after close');
	expect(ended).toEqual(['page', 'frame', 'late', 'open', 'after close']);
});

test('an expected close tells every session-end listener once, and a late listener at once', async () => {
	const { connection } = setup();
	const ended: string[] = [];
	connection.subscribeSessionEnd('page', () => ended.push('page'));
	connection.subscribeSessionEnd('page', () => ended.push('page again'));
	connection.subscribeSessionEnd('frame', () => ended.push('frame'));
	expect(ended).toEqual([]);
	expect((await connection.close('bye')).isOk()).toBe(true);
	expect(ended).toEqual(['page', 'page again', 'frame']);
	connection.subscribeSessionEnd('page', () => ended.push('late'));
	expect(ended).toEqual(['page', 'page again', 'frame', 'late']);
});

test('an observer that closes the connection during an unexpected drop still reports the drop as Unexpected', async () => {
	const { connection, drop } = setup();
	const closes: string[] = [];
	const ended: string[] = [];
	connection.subscribeClose(({ kind, reason }) => closes.push(`${kind}:${reason}`));
	connection.subscribeSessionEnd('page', () => {
		ended.push('page');
		void connection.close('observer cleanup');
	});
	drop('Unexpected', 'gone');
	await vi.waitFor(() => expect(closes).toEqual(['Unexpected:gone']));
	expect(ended).toEqual(['page']);
});

test('close joins late cleanup, admits only cleanup verbs and settles once', async () => {
	const { connection, reply, count, listeners, reports } = setup();
	const cleanup: AcquisitionCleanup = {
		_tag: 'Cleanup',
		async release() {
			return (await call(connection, 'Target.closeTarget')).map(() => undefined);
		}
	};
	const pending = acquire(connection, 'Target.createTarget', cleanup);
	const done = connection.close('shutdown');
	expect(connection.close('again')).toBe(done);
	const result = await pending;
	assert.ok(result.isErr());
	expect(result.error._tag).toBe('Stopped');
	const refused = await call(connection, 'Page.navigate');
	expect(refused.isErr()).toBe(true);
	expect(count('Page.navigate')).toBe(0);
	reply('Target.createTarget', { targetId: 't' });
	expect(count('Target.closeTarget')).toBe(1);
	reply('Target.closeTarget', { success: true });
	expect((await done).isOk()).toBe(true);
	expect(connection.inFlightCount()).toBe(0);
	expect(listeners.size).toBe(0);
	expect(reports).toHaveLength(0);
	expect((await call(connection, 'Target.closeTarget')).isErr()).toBe(true);
});

test('close does not wait for an object release nobody awaits', async () => {
	const { connection, count, listeners } = setup();
	const released = call(connection, 'Runtime.releaseObject');
	const started = performance.now();
	expect((await connection.close('shutdown')).isOk()).toBe(true);
	expect(performance.now() - started).toBeLessThan(100);
	expect((await released).isErr()).toBe(true);
	expect(count('Runtime.releaseObject')).toBe(1);
	expect(connection.inFlightCount()).toBe(0);
	expect(listeners.size).toBe(0);
});

test('close keeps a cleanup verb that is already in flight until its reply', async () => {
	const { connection, reply, count, reports } = setup();
	const cleanup: AcquisitionCleanup = {
		_tag: 'Cleanup',
		async release() {
			return (await call(connection, 'Target.closeTarget')).map(() => undefined);
		}
	};
	const controller = new AbortController();
	const pending = acquire(connection, 'Target.createTarget', cleanup, asSignal(controller.signal));
	controller.abort('stop');
	await pending;
	reply('Target.createTarget', { targetId: 't' });
	const done = connection.close('shutdown');
	expect(connection.inFlightCount()).toBe(2);
	reply('Target.closeTarget', { success: true });
	expect((await done).isOk()).toBe(true);
	expect(count('Target.closeTarget')).toBe(1);
	expect(reports).toHaveLength(0);
});

test.each([
	['no late reply', false],
	['stuck cleanup', true]
] as const)('close deadline with %s reports the obligation exactly once', async (_name, late) => {
	vi.useFakeTimers();
	try {
		const { connection, reply, reports } = setup();
		const gate = Promise.withResolvers<Result<void, ReturnType<typeof refusedError>>>();
		const { cleanup, released } = cleanupWith(() => gate.promise);
		const controller = new AbortController();
		const pending = acquire(connection, 'Target.createTarget', cleanup, asSignal(controller.signal));
		controller.abort('stop');
		await pending;
		if (late) {
			reply('Target.createTarget', { targetId: 't' });
		}
		const done = connection.close('shutdown');
		await vi.advanceTimersByTimeAsync(LEASE_RETIRE_TIMEOUT_MS - 1);
		expect(reports).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		const closed = await done;
		assert.ok(closed.isErr());
		expect(closed.error.failures).toHaveLength(1);
		gate.resolve(Result.err(refusedError('much later')));
		await vi.advanceTimersByTimeAsync(0);
		expect(reports).toHaveLength(1);
		expect(released).toHaveBeenCalledTimes(late ? 1 : 0);
		expect(connection.inFlightCount()).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

test('a failed write is an obligation only when the transport was open', async () => {
	const uncertain = setup();
	uncertain.writes.fail = true;
	const { cleanup } = cleanupWith(async () => Result.ok());
	expect((await acquire(uncertain.connection, 'Target.createTarget', cleanup)).isErr()).toBe(true);
	expect(uncertain.reports).toHaveLength(1);
	const unsent = setup();
	unsent.stall();
	expect((await acquire(unsent.connection, 'Target.createTarget', cleanup)).isErr()).toBe(true);
	expect(unsent.reports).toHaveLength(0);
	expect(uncertain.connection.inFlightCount() + unsent.connection.inFlightCount()).toBe(0);
});

test('real Chromium over the pipe: flat sessions, late-reply cleanup and clean close', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'bw-connection-'));
	const child = spawn(
		HEADLESS_SHELL,
		[
			'--remote-debugging-pipe',
			'--no-first-run',
			`--user-data-dir=${profile}`,
			...MOCK_KEYCHAIN_ARGS,
			'about:blank'
		],
		{ stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] }
	);
	const exited = new Promise<void>((settle) => child.once('close', () => settle()));
	try {
		const [, , , writePipe, readPipe] = child.stdio;
		assert.ok(writePipe instanceof Writable && readPipe instanceof Readable);
		const pipe = createPipeTransport({ writePipe, readPipe });
		let subscriptions = 0;
		const reports: CleanupFailedError[] = [];
		const connection = createCdpConnection({
			transport: {
				...pipe,
				subscribe(listener) {
					subscriptions++;
					const unsubscribe = pipe.subscribe(listener);
					return () => {
						subscriptions--;
						unsubscribe();
					};
				}
			},
			cleanupReporter: { _tag: 'Callback', fn: (error) => reports.push(error) }
		});
		async function send(method: string, params: JsonRecord = {}, route: TargetRoute = BROWSER) {
			return (await connection.send({ route, method, params, cancel: NONE })).unwrap();
		}
		const closes: string[] = [];
		const closeTarget: AcquisitionCleanup = {
			_tag: 'Cleanup',
			async release(late) {
				const { targetId } = decodeTargetId(late).unwrap();
				closes.push(targetId);
				await send('Target.closeTarget', { targetId });
				return Result.ok();
			}
		};
		function createTarget(cancel: WaitCancel) {
			return connection.sendAcquisition({
				route: BROWSER,
				method: 'Target.createTarget',
				params: { url: 'about:blank' },
				cancel,
				cleanup: closeTarget
			});
		}
		async function pageCount(): Promise<number> {
			const { targetInfos } = await send('Target.getTargets');
			assert.ok(isJsonArray(targetInfos));
			return targetInfos.reduce<number>(
				(pages, target) => pages + (isRecord(target) && target.type === 'page' ? 1 : 0),
				0
			);
		}

		expect((await send('Browser.getVersion')).protocolVersion).toBe('1.3');
		const before = await pageCount();
		const { targetId } = (await createTarget(NONE)).andThen(decodeTargetId).unwrap();
		const detach: AcquisitionCleanup = {
			_tag: 'Cleanup',
			async release(late) {
				await send('Target.detachFromTarget', { ...decodeSession(late).unwrap() });
				return Result.ok();
			}
		};
		const { sessionId } = (
			await connection.sendAcquisition({
				route: BROWSER,
				method: 'Target.attachToTarget',
				params: { targetId, flatten: true },
				cancel: NONE,
				cleanup: detach
			})
		)
			.andThen(decodeSession)
			.unwrap();
		const session: TargetRoute = { _tag: 'Target', sessionId };
		const contexts: string[] = [];
		const unsubscribe = connection.subscribeTargetEvents(sessionId, (method) => contexts.push(method));
		await send('Runtime.enable', {}, session);
		expect(contexts.filter((method) => method === 'Runtime.executionContextCreated')).toHaveLength(1);
		const echo = await send('Runtime.evaluate', { expression: "'日本語🚀'", returnByValue: true }, session);
		expect(decodeValue(echo).unwrap()).toBe('日本語🚀');

		const controller = new AbortController();
		const abandoned = createTarget(asSignal(controller.signal));
		controller.abort('caller gone');
		const result = await abandoned;
		assert.ok(result.isErr());
		expect(result.error._tag).toBe('Aborted');
		expect(connection.inFlightCount()).toBe(1);
		await vi.waitFor(() => expect(connection.inFlightCount()).toBe(0));
		expect(closes).toHaveLength(1);
		await vi.waitFor(async () => expect(await pageCount()).toBe(before + 1));

		const read = connection.send({
			route: session,
			method: 'Runtime.evaluate',
			params: { expression: 'new Promise(() => {})', awaitPromise: true },
			cancel: NONE
		});
		await send('Target.closeTarget', { targetId });
		const lost = await read;
		expect(lost.isErr()).toBe(true);
		unsubscribe();

		expect((await connection.close('smoke done')).isOk()).toBe(true);
		await exited;
		expect(connection.inFlightCount()).toBe(0);
		expect(subscriptions).toBe(0);
		expect(reports).toHaveLength(0);
		expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
	} finally {
		child.kill('SIGKILL');
		await exited;
		await rm(profile, { recursive: true, force: true, maxRetries: 5 });
	}
}, 30_000);
