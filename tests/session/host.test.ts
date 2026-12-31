import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { Result } from 'better-result';
import { chromium } from 'playwright-core';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import type { AppTargetHost, AppTargetSpec, AppTargetState } from '../../src/core/control.ts';
import type { BrowserSession } from '../../src/core/control.ts';
import { refusedError } from '../../src/core/errors.ts';
import type { MoveError } from '../../src/core/errors.ts';
import { isString } from '../../src/core/guards.ts';
import type { ChooserView } from '../../src/core/page.ts';
import type { DocumentIdentity } from '../../src/core/session-machine.ts';
import type { SessionOptions } from '../../src/core/session-plan.ts';
import { createStateCell } from '../../src/core/signal.ts';
import { playwrightDriverSource } from '../../src/playwright/index.ts';
import { createSession } from '../../src/session.ts';
import { HEADLESS_SHELL } from '../fixtures/browser.ts';

const launch = {
	_tag: 'Connection',
	config: {
		_tag: 'Launch',
		executablePath: HEADLESS_SHELL,
		args: ['--user-data-dir={profileDir}'],
		initialDisplay: 'Headless',
		headless: { flag: '--headless', args: [] },
		profile: { _tag: 'Temporary' },
		startupTimeoutMs: 20_000,
		viewport: { width: 800, height: 600 }
	}
} as const;
const turn = { session: 'agent', order: 1 };
const shared = { _tag: 'Shared' } as const;

async function serve(pageFor: (url: string) => string | Promise<string>) {
	const requests: string[] = [];
	const server = createServer((request, response) => {
		const url = request.url ?? '';
		requests.push(url);
		response.setHeader('content-type', 'text/html');
		response.setHeader('cache-control', 'no-store');
		void Promise.resolve(pageFor(url)).then((page) => response.end(page));
	}).listen(0, '127.0.0.1');
	await once(server, 'listening');
	onTestFinished(() => void server.close());
	const address = server.address();
	expect.assert(address !== null && !isString(address));
	function count(path: string): number {
		return requests.reduce((total, url) => total + (url === path ? 1 : 0), 0);
	}
	return { origin: `http://127.0.0.1:${address.port}`, count };
}

async function eventually(assertion: () => void): Promise<void> {
	await vi.waitFor(assertion, { timeout: 15_000 });
}

async function open(options: SessionOptions) {
	const session = (await createSession({ source: launch, scripting: 'Withheld', ...options })).unwrap();
	onTestFinished(() => session.close().then(() => {}));
	return session;
}

function selected(session: BrowserSession) {
	let latest: DocumentIdentity | undefined;
	session.subscribeSlot(function record(slot) {
		if (slot._tag === 'Ready') {
			latest = slot.document;
		}
	});
	return function current(): DocumentIdentity {
		expect.assert(latest);
		return latest;
	};
}

test('a person navigates, goes back, goes forward, reloads and answers a file chooser through the host', async function () {
	const server = await serve((url) =>
		url === '/two'
			? '<title>Two</title><h1>Second page</h1>'
			: `<title>One</title><input type=file accept=".txt" style="position:fixed;left:0;top:0;width:300px;height:100px"
				onchange="fetch('/chosen?name=' + this.files[0].name)">
				<script>onload = () => requestAnimationFrame(() => requestAnimationFrame(() => fetch('/loaded')))</script>`
	);
	await mkdir('tmp', { recursive: true });
	const dir = await mkdtemp(join(await realpath('tmp'), 'host-'));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'chosen.txt');
	await writeFile(file, 'chosen');
	const session = await open({
		view: { _tag: 'Streamed', site: 'Web' },
		uploads: { _tag: 'Roots', roots: [dir] }
	});
	const views: ChooserView[] = [];
	session.host.subscribeChooser((view) => views.push(view));
	const current = selected(session);
	function path(): string {
		return current().url;
	}
	(await session.act({ steps: [{ action: 'navigate', url: `${server.origin}/` }] }, { sessionId: 'agent' })).unwrap();
	(await session.host.drive({ _tag: 'Activate', turn, attribution: shared })).unwrap();
	(await session.act({ steps: [{ action: 'navigate', url: `${server.origin}/` }] }, { sessionId: 'agent' })).unwrap();
	const agentOwner = session.host.current().owner.claim;
	const refusedForAgent = await session.host.personNavigate(current().generation, agentOwner, { _tag: 'Reload' });
	(await session.host.drive({ _tag: 'Release', turn })).unwrap();
	const owner = session.host.current().owner.claim;
	const paths: string[] = [];
	async function go(intent: Parameters<BrowserSession['host']['personNavigate']>[2], expected: string) {
		(await session.host.personNavigate(current().generation, owner, intent)).unwrap();
		await eventually(() => expect(path()).toBe(expected));
		paths.push(`${intent._tag}:${path()}`);
	}
	const before = current().generation;
	await go({ _tag: 'Address', url: `${server.origin}/two` }, '/two');
	await go({ _tag: 'History', direction: 'back' }, '/');
	await go({ _tag: 'History', direction: 'forward' }, '/two');
	const served = server.count('/two');
	await go({ _tag: 'Reload' }, '/two');
	await eventually(() => expect(server.count('/two')).toBe(served + 1));
	const staleGeneration = await session.host.personNavigate(before, owner, { _tag: 'History', direction: 'back' });
	const staleOwner = await session.host.personNavigate(current().generation, agentOwner, {
		_tag: 'History',
		direction: 'back'
	});
	expect([refusedForAgent.isErr(), staleGeneration.isErr(), staleOwner.isErr()]).toEqual([true, true, true]);
	expect(path()).toBe('/two');
	expect(server.count('/two')).toBe(served + 1);

	const loads = server.count('/loaded');
	await go({ _tag: 'Address', url: `${server.origin}/` }, '/');
	// EDGE_CASE: The click has a target only once the page is painted.
	await eventually(() => expect(server.count('/loaded')).toBe(loads + 1));
	async function click(): Promise<void> {
		for (const kind of ['down', 'up'] as const) {
			(
				await session.host.personInput(current().generation, owner, {
					_tag: 'Pointer',
					kind,
					x: 50 / 800,
					y: 50 / 600,
					button: 'left',
					buttons: kind === 'down' ? 1 : 0,
					modifiers: 0,
					clickCount: 1
				})
			).unwrap();
		}
	}
	await click();
	await eventually(() => expect(views.at(-1)?._tag).toBe('Open'));
	const opened = views.at(-1);
	expect.assert(opened?._tag === 'Open');
	expect(opened).toMatchObject({ generation: current().generation, multiplicity: 'Single', accept: '.txt' });
	const late: ChooserView[] = [];
	const stop = session.host.subscribeChooser((view) => late.push(view));
	expect(late).toEqual([opened]);
	stop();
	(await session.host.chooseFiles(opened.generation, owner, opened.id, [file])).unwrap();
	await eventually(() => expect(server.count('/chosen?name=chosen.txt')).toBe(1));
	expect(views.at(-1)?._tag).toBe('None');

	await click();
	await eventually(() => expect(views.at(-1)?._tag).toBe('Open'));
	(await session.host.drive({ _tag: 'Activate', turn: { ...turn, order: 2 }, attribution: shared })).unwrap();
	expect(views.at(-1)?._tag).toBe('None');
	expect(late).toEqual([opened]);
	const seen = views.map((view) => view._tag);
	expect(seen).toEqual(['None', 'Open', 'None', 'Open', 'None']);
	console.info('person host control', { paths, chooserViews: seen });
}, 60_000);

type Verify = (
	awaitTarget: (spec: AppTargetSpec) => Promise<Result<void, MoveError>>,
	target: AppTargetSpec
) => Promise<Result<void, MoveError>>;

function awaitOnce(...[awaitTarget, target]: Parameters<Verify>) {
	return awaitTarget(target);
}

function appHost(origin: string, verify: Verify = awaitOnce): AppTargetHost {
	function spec(address: string, epoch: number): AppTargetSpec {
		return { epoch, app: epoch, address, upstream: new URL(address).origin, publicOrigin: 'https://app.example' };
	}
	function stable(target: AppTargetSpec): AppTargetState {
		return { _tag: 'AppTarget', target: { _tag: 'Stable', spec: target }, sourceRevision: 0, refreshFloor: 0 };
	}
	const state = createStateCell(stable(spec(`${origin}/`, 0)));
	return {
		current: state.get.bind(state),
		subscribe: state.subscribe.bind(state),
		async retarget(url, _publicUrl, awaitTarget) {
			const current = state.get();
			if (current._tag !== 'AppTarget' || current.target._tag !== 'Stable') {
				return Result.err(refusedError('The app is already switching.'));
			}
			const previous = current.target.spec;
			const target = spec(url, 1);
			const awaited = await verify(awaitTarget, target);
			if (awaited.isErr()) {
				return Result.err(awaited.error);
			}
			state.set(stable(target));
			return Result.ok({ previous, target });
		},
		publicUrl: (url) => url,
		publicText: (text) => text
	};
}

const manifest = '/@id/__x00__virtual:react-router/browser-manifest';

const WATCHED = { _tag: 'Streamed', site: 'App' } as const;

test.each([
	['Design', WATCHED, 1],
	['Review', WATCHED, 1],
	['None', WATCHED, 0],
	['Design', { _tag: 'Standalone' }, 0]
] as const)(
	'dev %s in view %o checks for stale routes %i time(s) and retarget loads the new address',
	async function (dev, view, reads) {
		const server = await serve((url) =>
			url === manifest
				? "{'version':'2'}"
				: "<title>App</title><script>window.__reactRouterManifest = { version: '1' }</script><p>App page</p>"
		);
		const session = await open({ dev, view, appTarget: appHost(server.origin) });
		const call = { sessionId: 'agent' };
		const turn = { session: call.sessionId, order: 1 };
		(await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
		(await session.act({ steps: [{ action: 'navigate', url: '/' }] }, call)).unwrap();
		expect(server.count(manifest)).toBe(0);
		(await session.act({ steps: [{ action: 'navigate', url: '/orders' }] }, call)).unwrap();
		expect(server.count(manifest)).toBe(reads);
		expect(server.count('/orders')).toBe(1);
		const switched = (await session.host.retarget(`${server.origin}/billing?tab=2`, { _tag: 'None' })).unwrap();
		expect(switched).toMatchObject({ _tag: 'Switched', attachment: { _tag: 'Attached' } });
		expect(server.count('/billing?tab=2')).toBe(1);
		console.info('dev routes', {
			dev,
			view: view._tag,
			manifestReads: server.count(manifest),
			retargetLoads: server.count('/billing?tab=2')
		});
	},
	60_000
);

test('a retarget to an app that does not answer keeps the previous page', async function () {
	const server = await serve(() => '<title>App</title><p>App page</p>');
	const session = await open({ view: { _tag: 'Standalone' }, appTarget: appHost(server.origin) });
	const current = selected(session);
	const call = { sessionId: 'agent' };
	(await session.host.drive({ _tag: 'Activate', turn, attribution: shared })).unwrap();
	(await session.act({ steps: [{ action: 'navigate', url: '/' }] }, call)).unwrap();
	const before = current();
	const refused = await session.host.retarget('http://127.0.0.1:9/', { _tag: 'None' });
	expect(refused.isErr() && refused.error.message).toContain('net::ERR_');
	(await session.act({ steps: [{ action: 'wait', milliseconds: 10 }] }, call)).unwrap();
	expect(current().generation).toBe(before.generation);
}, 60_000);

const refusal = 'Host refused commit.';
async function refuse(...[awaitTarget, target]: Parameters<Verify>) {
	return (await awaitTarget(target)).andThen(() => Result.err(refusedError(refusal)));
}
async function crash(...[awaitTarget, target]: Parameters<Verify>): ReturnType<Verify> {
	(await awaitTarget(target)).unwrap();
	throw new Error(refusal);
}
async function refuseTheSecond(...[awaitTarget, target]: Parameters<Verify>) {
	(await awaitTarget(target)).unwrap();
	return refuse(awaitTarget, target);
}
let unawaited: Promise<unknown> = Promise.resolve();
async function giveUpEarly(...[awaitTarget, target]: Parameters<Verify>) {
	unawaited = awaitTarget(target);
	await setTimeout(100);
	return Result.err(refusedError(refusal));
}

async function switching(driver: 'cdp' | 'playwright', verify: () => Verify) {
	const server = await serve(async (url) => {
		// EDGE_CASE: The new app answers slowly enough for a host to give up while the switch is under way.
		if (url === '/next') {
			await setTimeout(400);
		}
		return `<title>${url}</title><p>App page</p>`;
	});
	let source: SessionOptions['source'] = launch;
	if (driver === 'playwright') {
		const browser = await chromium.launch({ executablePath: HEADLESS_SHELL });
		onTestFinished(() => browser.close());
		source = playwrightDriverSource({ target: { _tag: 'Browser', browser } });
	}
	const session = await open({
		source,
		view: { _tag: 'Standalone' },
		appTarget: appHost(server.origin, (awaitTarget, target) => verify()(awaitTarget, target))
	});
	const current = selected(session);
	const call = { sessionId: 'agent' };
	(await session.host.drive({ _tag: 'Activate', turn, attribution: shared })).unwrap();
	(await session.act({ steps: [{ action: 'navigate', url: '/' }] }, call)).unwrap();
	async function tabs() {
		const listed = (await session.read({ mode: 'tabs' }, call)).unwrap();
		expect.assert(isString(listed.output));
		const parsed: { tabs: { active: boolean; url: string }[] } = JSON.parse(listed.output);
		return parsed.tabs.map(({ active, url }) => [url, active]);
	}
	const other = server.origin.replace('127.0.0.1', 'localhost');
	return { session, current, tabs, origin: server.origin, other };
}

const drivers = ['cdp', 'playwright'] as const;

const failingHosts: readonly (readonly [string, Verify])[] = [
	['refuses', refuse],
	['throws', crash],
	['awaits twice and refuses', refuseTheSecond],
	['gives up mid-load and refuses', giveUpEarly]
];

test.each(drivers.flatMap((driver) => failingHosts.map(([outcome, host]) => [driver, outcome, host] as const)))(
	'%s: a host that %s keeps the previous tab alone',
	async function (driver, outcome, failing) {
		let verify: Verify = failing;
		const { session, current, tabs, origin, other } = await switching(driver, () => verify);
		const before = current().generation;
		const refused = await session.host.retarget(`${other}/next`, { _tag: 'None' });
		await unawaited;
		expect(refused.isErr() && refused.error.message).toContain(
			outcome === 'throws' ? 'The browser runtime failed.' : refusal
		);
		expect(current()).toMatchObject({ generation: before, url: '/' });
		const kept = await tabs();
		expect(kept).toEqual([[`${origin}/`, true]]);
		verify = awaitOnce;
		(await session.host.retarget(`${other}/next`, { _tag: 'None' })).unwrap();
		const committed = await tabs();
		expect(committed).toEqual([[`${other}/next`, true]]);
		console.info('refused retarget', { driver, outcome, kept: kept.length, committed: committed.length });
	},
	60_000
);

test.each(drivers)(
	'%s: a retarget cancelled once the new tab is selected keeps the previous tab alone',
	async function (driver) {
		const { session, current, tabs, origin, other } = await switching(driver, () => awaitOnce);
		const cancel = new AbortController();
		session.subscribeSlot((slot) => {
			if (slot._tag === 'Ready' && slot.document.url === '/next') {
				cancel.abort('The caller stopped.');
			}
		});
		const cancelled = await session.host.retarget(`${other}/next`, { _tag: 'None' }, cancel.signal);
		expect([cancel.signal.aborted, cancelled.isErr()]).toEqual([true, true]);
		await eventually(() => expect(current().url).toBe('/'));
		await vi.waitFor(async () => expect(await tabs()).toEqual([[`${origin}/`, true]]));
		console.info('cancelled retarget', { driver, tabs: (await tabs()).length });
	},
	60_000
);

test('an agent reply and a host visit keep the query and fragment of the page', async function () {
	const server = await serve(() => '<title>Orders</title><p>Orders page</p>');
	const session = await open({ view: { _tag: 'Standalone' } });
	const address = `${server.origin}/orders?status=open#/detail`;
	const call = { sessionId: 'agent' };
	(await session.host.drive({ _tag: 'Activate', turn, attribution: shared })).unwrap();
	const reply = (await session.act({ steps: [{ action: 'navigate', url: address }] }, call)).unwrap();
	const visited = (await session.host.visit({ _tag: 'Explicit', url: address })).unwrap();
	expect(JSON.stringify(reply)).toContain(address);
	expect(JSON.stringify(visited)).toContain(address);
}, 60_000);

test.each([
	[{ _tag: 'Standalone' }, true],
	[{ _tag: 'Streamed', site: 'Web' }, false]
] as const)(
	'view %o opens a data address: %s',
	async function (view, opens) {
		const session = await open({ view });
		const call = { sessionId: 'agent' };
		(await session.host.drive({ _tag: 'Activate', turn, attribution: shared })).unwrap();
		const current = selected(session);
		const reply = await session.act(
			{ steps: [{ action: 'navigate', url: 'data:text/html,<title>Data</title>' }] },
			call
		);
		expect(JSON.stringify(reply.isOk() ? reply.value : reply.error.message)).toContain(
			opens ? 'data:text/html' : 'This browser opens only http and https addresses.'
		);
		expect(current().url.startsWith('data:')).toBe(opens);
	},
	60_000
);
