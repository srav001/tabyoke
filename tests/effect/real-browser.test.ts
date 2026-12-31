import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { Effect, Exit, Fiber, Option, Stream } from 'effect';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { createDirectCdpDriver } from '../../src/cdp/driver.ts';
import { defaultProcessKillOps } from '../../src/core/cleanup.ts';
import { validateConnectionConfig } from '../../src/core/config.ts';
import type { AcquiredBrowser } from '../../src/core/driver.ts';
import { isString } from '../../src/core/guards.ts';
import { acquireBrowserSession } from '../../src/core/launcher.ts';
import { createSessionScoped } from '../../src/effect/index.ts';
import type { EffectSessionOptions } from '../../src/effect/index.ts';
import { HEADLESS_SHELL } from '../fixtures/browser.ts';
import { documentDriver } from '../fixtures/core.ts';

const config = validateConnectionConfig({
	_tag: 'Launch',
	executablePath: HEADLESS_SHELL,
	args: ['--user-data-dir={profileDir}', '--no-first-run']
}).unwrap();

function options(
	source: EffectSessionOptions['source'],
	cleanup: string[],
	overrides: Partial<EffectSessionOptions> = {}
): EffectSessionOptions {
	return {
		source,
		scripting: 'Withheld',
		appTarget: { _tag: 'StaticWeb' },
		completion: { _tag: 'Disabled' },
		credentials: { _tag: 'Disabled' },
		sourceConstants: { _tag: 'Disabled' },
		uploads: { _tag: 'Denied' },
		recoveryUrl: { _tag: 'CurrentUrl' },
		hooks: { onCleanupError: (error) => cleanup.push(error.message) },
		...overrides
	};
}

interface Row {
	readonly pid: number;
	readonly ppid: number;
	readonly command: string;
}

function processes(): Row[] {
	return execFileSync('ps', ['-ax', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 1 << 24 })
		.split('\n')
		.flatMap((line) => {
			const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
			return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: String(match[3]) }] : [];
		});
}

function launchedRoot(): { readonly _tag: 'None' } | { readonly _tag: 'Root'; readonly path: string } {
	for (const row of processes()) {
		const match = row.ppid === process.pid ? /--user-data-dir=(\S+)/.exec(row.command) : null;
		if (match) {
			return { _tag: 'Root', path: dirname(String(match[1])) };
		}
	}
	return { _tag: 'None' };
}

async function waitForLaunch(): Promise<string> {
	for (;;) {
		const found = launchedRoot();
		if (found._tag === 'Root') {
			return found.path;
		}
		await sleep(2);
	}
}

function using(root: string): number {
	return processes().reduce((total, row) => total + (row.command.includes(root) ? 1 : 0), 0);
}

test('a scoped session drives the headless shell and leaves no process or profile', async function () {
	const server = createServer((_request, response) => {
		response.setHeader('content-type', 'text/html');
		response.end('<title>Effect fixture</title><h1>Effect scoped session</h1>');
	}).listen(0, '127.0.0.1');
	await once(server, 'listening');
	onTestFinished(() => void server.close());
	const address = server.address();
	expect.assert(address !== null && !isString(address));
	const url = `http://127.0.0.1:${address.port}/`;
	const cleanup: string[] = [];
	const run = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const session = yield* createSessionScoped(options({ _tag: 'Connection', config }, cleanup));
				const root = yield* Effect.promise(waitForLaunch);
				const running = using(root);
				const visited = yield* session.dispatch('browser_act', { steps: [{ action: 'navigate', url }] });
				const read = yield* session.dispatch('browser_read', { mode: 'observe' });
				return { root, running, visited, read, ownership: yield* session.ownership };
			})
		)
	);
	const after = { processes: using(run.root), rootExists: existsSync(run.root) };
	expect(run.ownership).toMatchObject({ _tag: 'Launched', profile: 'Temporary' });
	expect(run.visited).toMatchObject({ _tag: 'Done', output: expect.stringContaining('Effect scoped session') });
	expect(run.read).toMatchObject({ _tag: 'Done', output: expect.stringContaining('Effect scoped session') });
	expect(run.running).toBeGreaterThan(0);
	expect(after).toEqual({ processes: 0, rootExists: false });
	expect(cleanup).toEqual([]);
	console.info('scoped session processes', { running: run.running, ...after });
}, 60_000);

test('interrupting a launch in progress returns after the browser and its profile are gone', async function () {
	const cleanup: string[] = [];
	let delivered = 0;
	const fiber = Effect.runFork(
		Effect.scoped(
			createSessionScoped(options({ _tag: 'Connection', config }, cleanup)).pipe(
				Effect.tap(() => Effect.sync(() => delivered++)),
				Effect.andThen(Effect.never)
			)
		)
	);
	const root = await waitForLaunch();
	const running = using(root);
	const startedAt = performance.now();
	await Effect.runPromise(Fiber.interrupt(fiber));
	const joinMs = Math.round(performance.now() - startedAt);
	const after = { processes: using(root), rootExists: existsSync(root) };
	expect(running).toBeGreaterThan(0);
	expect(delivered).toBe(0);
	expect(after).toEqual({ processes: 0, rootExists: false });
	expect(cleanup).toEqual([]);
	console.info('interrupted launch', { running, delivered, joinMs, ...after });
}, 60_000);

test('a browser acquired after the interrupt is closed exactly once', async function () {
	const cleanup: string[] = [];
	let closes = 0;
	let root = '';
	const fiber: Fiber.Fiber<unknown, unknown> = Effect.runFork(
		Effect.scoped(
			createSessionScoped(
				options(
					{
						_tag: 'EffectDriver',
						declared: documentDriver.capabilities,
						acquire: (ctx) =>
							Effect.acquireRelease(
								Effect.promise(async () => {
									const browser = (
										await acquireBrowserSession({
											...ctx,
											connection: config,
											cursorPacing: 'None',
											killOps: defaultProcessKillOps(),
											createDriver: createDirectCdpDriver
										})
									).unwrap();
									root = await waitForLaunch();
									return browser;
								}),
								(browser) => Effect.promise(() => browser.close())
							).pipe(
								Effect.map((browser): AcquiredBrowser => ({
									...browser,
									close: () => {
										closes++;
										return browser.close();
									}
								})),
								Effect.tap(() =>
									Effect.sync(() => {
										// EDGE_CASE: Runs after the acquisition succeeded and before its delivery.
										queueMicrotask(() => fiber.interruptUnsafe());
									})
								)
							)
					},
					cleanup
				)
			).pipe(Effect.andThen(Effect.never))
		)
	);
	const exit = await Effect.runPromise(Fiber.await(fiber));
	const after = { closes, processes: using(root), rootExists: existsSync(root) };
	expect(Exit.isFailure(exit)).toBe(true);
	expect(root).not.toBe('');
	expect(after).toEqual({ closes: 1, processes: 0, rootExists: false });
	expect(cleanup).toEqual([]);
	console.info('late browser', after);
}, 60_000);

test('the scoped session mirrors act, read, script, person navigation and file choosers', async function () {
	const server = createServer((request, response) => {
		response.setHeader('content-type', 'text/html');
		response.end(
			request.url === '/two'
				? '<title>Two</title><h1>Second page</h1>'
				: '<title>One</title><input type=file style="position:fixed;left:0;top:0;width:300px;height:100px">'
		);
	}).listen(0, '127.0.0.1');
	await once(server, 'listening');
	onTestFinished(() => void server.close());
	const address = server.address();
	expect.assert(address !== null && !isString(address));
	const origin = `http://127.0.0.1:${address.port}`;
	const cleanup: string[] = [];
	const call = { sessionId: 'agent' };
	const turn = { session: 'agent', order: 1 };
	const run = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const session = yield* createSessionScoped(
					options({ _tag: 'Connection', config }, cleanup, {
						scripting: 'Enabled',
						view: { _tag: 'Streamed', site: 'Web' }
					})
				);
				const slot = Stream.filter(session.slots, (view) => view._tag === 'Ready').pipe(
					Stream.runHead,
					Effect.map(Option.getOrThrow)
				);
				const chooser = Stream.filter(session.host.choosers, (view) => view._tag === 'Open').pipe(
					Stream.runHead,
					Effect.map(Option.getOrThrow)
				);
				yield* session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } });
				const acted = yield* session.act({ steps: [{ action: 'navigate', url: `${origin}/` }] }, call);
				const read = yield* session.read({ mode: 'observe' }, call);
				const scripted = yield* session.script({ code: 'return (await browser.observe()).title' }, call);
				yield* session.host.drive({ _tag: 'Release', turn });
				const { claim } = (yield* session.host.current).owner;
				const { document } = yield* slot;
				for (const kind of ['down', 'up'] as const) {
					yield* session.host.personInput(document.generation, claim, {
						_tag: 'Pointer',
						kind,
						x: 0.05,
						y: 0.05,
						button: 'left',
						buttons: kind === 'down' ? 1 : 0,
						modifiers: 0,
						clickCount: 1
					});
				}
				const offered = yield* chooser;
				yield* session.host.personNavigate(document.generation, claim, {
					_tag: 'Address',
					url: `${origin}/two`
				});
				const arrived = yield* Stream.filter(
					session.slots,
					(view) => view._tag === 'Ready' && view.document.url === '/two'
				).pipe(Stream.runHead);
				const stale = yield* Effect.flip(
					session.host.personNavigate(document.generation, claim, { _tag: 'Reload' })
				);
				return { acted, read, scripted, offered, arrived: Option.isSome(arrived), stale };
			})
		)
	);
	expect(run.acted).toMatchObject({ _tag: 'Done', output: expect.stringContaining('One') });
	expect(run.read).toMatchObject({ _tag: 'Done', output: expect.stringContaining('One') });
	expect(run.scripted).toMatchObject({ _tag: 'Done', output: expect.stringContaining('One') });
	expect(run.offered).toMatchObject({ _tag: 'Open', multiplicity: 'Single' });
	expect(run.arrived).toBe(true);
	expect(run.stale._tag).toBe('PageChanged');
	expect(cleanup).toEqual([]);
}, 60_000);
