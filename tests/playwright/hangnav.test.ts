import type { IncomingMessage, ServerResponse } from 'node:http';

import { Result } from 'better-result';
import type { Browser } from 'playwright-core';
import { beforeAll, describe, expect, onTestFinished, test, vi } from 'vite-plus/test';

import {
	NAVIGATION_RESPONSE_TIMEOUT_MS,
	WRITE_LONG_DEADLINE_MS,
	WRITE_ORDINARY_DEADLINE_MS
} from '../../src/core/constants.ts';
import type { AppTargetHost, AppTargetSpec, AppTargetState } from '../../src/core/control.ts';
import { refusedError } from '../../src/core/errors.ts';
import { MOCK_KEYCHAIN_ARGS } from '../../src/core/launcher.ts';
import type { DocumentId } from '../../src/core/session-machine.ts';
import type { SessionOptions } from '../../src/core/session-plan.ts';
import { createStateCell } from '../../src/core/signal.ts';
import { playwrightDriverSource } from '../../src/playwright/index.ts';
import { createSession } from '../../src/session.ts';
import { HEADLESS_SHELL } from '../fixtures/browser.ts';
import { unexpected } from '../fixtures/core.ts';
import { inspectSessions, launchFixtureChromium, startFixtureServer } from '../fixtures/playwright.ts';

const DEADLINE_MS = 1_500;
const PAGES = new Map([
	[
		'/guard',
		`<button onclick="this.textContent='Armed'">Arm</button>` +
			`<button onclick="document.querySelector('pre').textContent='clicked-after'">After</button><pre>init</pre>` +
			`<script>addEventListener('beforeunload', (event) => event.preventDefault())</script>`
	],
	[
		'/stored',
		`<pre></pre><script>document.querySelector('pre').textContent = 'stored ' + (localStorage.getItem('seen') ?? 'fresh');` +
			`localStorage.setItem('seen', 'kept')</script>`
	],
	['/js-redir', `<script>location.replace('/landed')</script>`],
	['/meta-redir', `<meta http-equiv="refresh" content="0;url=/landed">`],
	['/hop-download', `<h1>marker /hop-download end</h1><script>location.replace('/download')</script>`]
]);
const hung = new Set<string>();
const reached = new Map<string, () => void>();
const dropped = new Map<string, number>();
const delayed = new Map<string, number>([
	['/slow15', 15_000],
	['/slow4', 4_000],
	['/slow2', 2_000],
	['/late', 4_000]
]);

function routes(request: IncomingMessage, response: ServerResponse) {
	const address = new URL(request.url ?? '/', 'http://fixture');
	const path = address.pathname;
	function answer() {
		const to = address.searchParams.get('to') ?? '/none';
		const later = address.searchParams.get('later');
		// EDGE_CASE: Another host name is another site, so site isolation puts the frame in another process.
		const child = address.searchParams.get('framed');
		const framed =
			child === null
				? ''
				: `<iframe src="${origin.replace('127.0.0.1', 'localhost')}/inner${child === '' ? '' : `?later=${child}`}"></iframe>`;
		response
			.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
			.end(
				`<!doctype html><title>${path}</title>` +
					`<a href="${to}" style="position:fixed;left:0;top:0;width:200px;height:100px">link</a>` +
					`<form method="post" action="${to}"><button style="position:fixed;left:0;top:200px;width:200px;height:100px">send</button></form>` +
					`<h1 style="margin-top:320px">marker ${path} end</h1>` +
					framed +
					(later === null ? '' : `<script>setTimeout(() => { location.href = '${later}' }, 800)</script>`)
			);
	}
	reached.get(path)?.();
	const page = PAGES.get(path);
	if (page !== undefined) {
		response.writeHead(200, { 'Content-Type': 'text/html' }).end(page);
	} else if (path === '/rows') {
		const to = address.searchParams.get('to') ?? '/none';
		response
			.writeHead(200, { 'Content-Type': 'text/html' })
			.end(
				`<table><tr><td>Alpha order</td><td><a href="${to}">open</a></td></tr><tr><td>Beta order</td><td><a href="#none">open</a></td></tr></table>` +
					`<form method="post" action="${to}"><select aria-label="pick" onchange="this.form.submit()"><option>one</option><option>two</option></select></form>` +
					`<input aria-label="query"><h1>marker /rows end</h1><iframe srcdoc="child"></iframe>`
			);
	} else if (path === '/empty') {
		response.writeHead(204).end();
	} else if (path === '/download') {
		response
			.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment' })
			.end('file');
	} else if (path === '/spin') {
		response
			.writeHead(200, { 'Content-Type': 'text/html' })
			.end(
				'<button style="position:fixed;left:0;top:0;width:200px;height:100px" onmousedown="const end = Date.now() + 3000; while (Date.now() < end) {}">spin</button><h1 style="margin-top:320px">marker /spin end</h1>'
			);
	} else if (hung.has(path)) {
		response.on('close', () => dropped.set(path, performance.now()));
	} else if (delayed.has(path)) {
		setTimeout(answer, delayed.get(path));
	} else {
		answer();
	}
}

let origin = '';
let browser: Browser;
beforeAll(async () => {
	const server = await startFixtureServer(routes);
	origin = server.url;
	browser = await launchFixtureChromium();
	return async () => {
		await browser.close();
		void server.close();
	};
});

function shortenTimers(matches: (ms: number) => boolean, ms: number) {
	const real = globalThis.setTimeout;
	function shortened(handler: () => void, delay = 0) {
		return real(handler, matches(delay) ? ms : delay);
	}
	// SAFETY: The real timer, with only the delay changed.
	const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(shortened as typeof setTimeout);
	onTestFinished(() => spy.mockRestore());
}

type Driver = 'cdp' | 'playwright';
type Step =
	| { readonly action: 'navigate'; readonly url: string }
	| { readonly action: 'reload' | 'back' | 'forward' }
	| { readonly action: 'click'; readonly x: number; readonly y: number }
	| { readonly action: 'click'; readonly ref: string }
	| {
			readonly action: 'fill';
			readonly fields: readonly { readonly ref: string; readonly text: string }[];
	  };

async function open(
	driver: Driver,
	options: Pick<SessionOptions, 'appTarget' | 'scripting' | 'view'> = {},
	target: Browser = browser
) {
	const session = (
		await createSession({
			source:
				driver === 'cdp'
					? {
							_tag: 'Connection',
							config: {
								_tag: 'Launch',
								executablePath: HEADLESS_SHELL,
								args: ['--user-data-dir={profileDir}', ...MOCK_KEYCHAIN_ARGS],
								initialDisplay: 'Headless',
								headless: { flag: '--headless', args: [] },
								profile: { _tag: 'Temporary' },
								startupTimeoutMs: 15_000,
								viewport: { width: 800, height: 600 }
							},
							cursorPacing: 'None'
						}
					: playwrightDriverSource({ target: { _tag: 'Browser', browser: target } }),
			view: { _tag: 'Streamed', site: 'Web' },
			askUser: 'Enabled',
			...options
		})
	).unwrap();
	onTestFinished(async () => {
		await session.close();
	});
	const turn = { session: 'agent', order: 1 };
	async function activate(order: number) {
		return session.host.drive({ _tag: 'Activate', turn: { ...turn, order }, attribution: { _tag: 'Shared' } });
	}
	(await activate(turn.order)).unwrap();
	async function act(step: Step, signal?: AbortSignal) {
		return session.dispatch(
			'browser_act',
			{ steps: [step] },
			signal === undefined ? { sessionId: turn.session } : { sessionId: turn.session, signal }
		);
	}
	async function visit(path: string) {
		return (await act({ action: 'navigate', url: origin + path })).unwrap();
	}
	async function refsAt(path: string) {
		const reply = await visit(path);
		const listed = reply._tag === 'Done' ? (reply.refs ?? '') : '';
		return (line: RegExp) => listed.match(new RegExp(`(r\\d+e\\d+) ${line.source}`))?.[1] ?? unexpected();
	}
	async function read() {
		const reply = await session.dispatch('browser_read', { mode: 'text' }, { sessionId: turn.session });
		return reply.isOk() ? JSON.stringify(reply.value.output) : `${reply.error._tag}: ${reply.error.message}`;
	}
	async function handBack() {
		const held = (await session.host.watch(turn, 0, 0)).unwrap();
		const input = held._tag === 'held' ? held.input : unexpected();
		return session.host.closeHold(input.id, { _tag: 'Answer', text: 'back' });
	}
	async function take() {
		(await session.host.take('the user takes over', session.host.current().owner.claim)).unwrap();
	}
	return { session, turn, activate, act, visit, refsAt, read, take, handBack };
}

type Opened = Awaited<ReturnType<typeof open>>;
type Operation = 'navigate' | 'reload' | 'back' | 'forward' | 'link' | 'ref' | 'rowRef' | 'submit';
type Interrupt = 'cancel' | 'takeover' | 'close' | 'deadline';

let cases = 0;

type Prepared = { readonly stays: string; readonly there: string; readonly step: Step };

async function prepare({ act, visit, refsAt }: Opened, operation: Operation): Promise<Prepared> {
	const id = ++cases;
	const here = `/here${id}`;
	const there = `/there${id}`;
	const page = `${here}?to=${there}`;
	const target = origin + there;
	switch (operation) {
		case 'navigate':
			await visit(page);
			hung.add(there);
			return { stays: here, there, step: { action: 'navigate', url: target } };
		case 'reload':
			await visit(there);
			hung.add(there);
			return { stays: there, there, step: { action: 'reload' } };
		case 'back':
			await visit(there);
			await visit(page);
			hung.add(there);
			return { stays: here, there, step: { action: 'back' } };
		case 'forward':
			await visit(page);
			await visit(there);
			(await act({ action: 'back' })).unwrap();
			hung.add(there);
			return { stays: here, there, step: { action: 'forward' } };
		case 'link':
			await visit(page);
			hung.add(there);
			return { stays: here, there, step: { action: 'click', x: 50, y: 50 } };
		case 'ref': {
			const link = (await refsAt(page))(/link "link"/);
			hung.add(there);
			return { stays: here, there, step: { action: 'click', ref: link } };
		}
		case 'rowRef': {
			const link = (await refsAt(`/rows?to=${there}`))(/link "open" @"Alpha order"/);
			hung.add(there);
			return { stays: '/rows', there, step: { action: 'click', ref: link } };
		}
		case 'submit':
			await visit(page);
			hung.add(there);
			return { stays: here, there, step: { action: 'click', x: 50, y: 250 } };
	}
}

async function interrupted(opened: Opened, operation: Operation, interrupt: Interrupt) {
	const { session, act, visit, read, take, handBack } = opened;
	const { stays, there, step } = await prepare(opened, operation);
	const requested = new Promise<void>((resolve) => reached.set(there, resolve));
	const cancel = new AbortController();
	if (interrupt === 'deadline') {
		shortenTimers((ms) => ms === NAVIGATION_RESPONSE_TIMEOUT_MS, DEADLINE_MS);
	}
	const call = act(step, cancel.signal).then((result) => ({ result, at: performance.now() }));
	await requested;
	if (interrupt !== 'deadline') {
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	let from = performance.now();
	let closeMs = 0;
	if (interrupt === 'cancel') {
		cancel.abort('cancelled by the test');
	} else if (interrupt === 'takeover') {
		await take();
	} else if (interrupt === 'close') {
		(await session.close()).unwrap();
		closeMs = performance.now() - from;
	} else {
		from += DEADLINE_MS;
	}
	const ended = await call;
	await expect.poll(() => dropped.has(there), { timeout: 3_000 }).toBe(true);
	const callMs = Math.max(0, ended.at - from);
	const stopMs = Math.max(0, (dropped.get(there) ?? unexpected()) - from);
	expect(callMs).toBeLessThan(1_000);
	expect(stopMs).toBeLessThan(1_000);
	if (interrupt === 'cancel') {
		const { result } = ended;
		expect(result.isErr() && result.error._tag === 'CommandFailed' && result.error.cause._tag).toBe('Aborted');
	}
	if (interrupt === 'close') {
		const { result } = ended;
		expect(result.isErr() && result.error).toMatchObject({ _tag: 'Stopped', reason: 'Session closed.' });
	}
	const numbers = `call ${callMs.toFixed(0)} ms, stop ${stopMs.toFixed(0)} ms`;
	if (interrupt === 'close') {
		expect(closeMs).toBeLessThan(2_000);
		return `${numbers}, close ${closeMs.toFixed(0)} ms`;
	}
	if (interrupt === 'takeover') {
		(await handBack()).unwrap();
	}
	const readFrom = performance.now();
	expect(await read()).toContain(`marker ${stays} end`);
	const readMs = performance.now() - readFrom;
	const nextFrom = performance.now();
	await visit('/next');
	expect(await read()).toContain('marker /next end');
	return `${numbers}, read ${readMs.toFixed(0)} ms, navigate ${(performance.now() - nextFrom).toFixed(0)} ms`;
}

const TRAVELS = ['navigate', 'reload', 'back', 'forward'] as const;
const INPUTS = ['link', 'ref', 'rowRef', 'submit'] as const;
const INTERRUPTS = ['cancel', 'takeover', 'close', 'deadline'] as const;
const PLAYWRIGHT_API = { navigate: 'goto', reload: 'reload', back: 'goBack', forward: 'goForward' } as const;

function timedOut(operation: (typeof TRAVELS)[number], url: string) {
	const log = operation === 'navigate' ? `navigating to "${url}", waiting` : 'waiting for navigation';
	return `page.${PLAYWRIGHT_API[operation]}: Timeout 30000ms exceeded.\nCall log:\n  - ${log} until "domcontentloaded"\n`;
}

function causeOf(result: Awaited<ReturnType<Opened['act']>>) {
	return result.isErr() && result.error._tag === 'CommandFailed' ? result.error.cause.message : '';
}

function appHost(address: string, decide: () => 'Commit' | 'Refuse' = () => 'Commit'): AppTargetHost {
	function spec(url: string, epoch: number): AppTargetSpec {
		return { epoch, app: epoch, address: url, upstream: new URL(url).origin, publicOrigin: 'https://app.example' };
	}
	function stable(target: AppTargetSpec): AppTargetState {
		return { _tag: 'AppTarget', target: { _tag: 'Stable', spec: target }, sourceRevision: 0, refreshFloor: 0 };
	}
	let committed = spec(address, 0);
	const state = createStateCell(stable(committed));
	return {
		current: state.get.bind(state),
		subscribe: state.subscribe.bind(state),
		async retarget(url, _publicUrl, awaitTarget) {
			const target = spec(url, 1);
			const awaited = await awaitTarget(target);
			if (awaited.isErr()) {
				return Result.err(awaited.error);
			}
			if (decide() === 'Refuse') {
				return Result.err(refusedError('The host keeps the old app.'));
			}
			const previous = committed;
			committed = target;
			state.set(stable(target));
			return Result.ok({ previous, target });
		},
		publicUrl: (url) => url,
		publicText: (text) => text
	};
}

type HostWrite = 'visit' | 'retarget' | 'personNavigate';

async function hostWrite(opened: Opened, write: HostWrite, url: string, signal: AbortSignal) {
	const { session, turn } = opened;
	let generation: DocumentId | undefined;
	switch (write) {
		case 'visit':
			return session.host.visit({ _tag: 'Explicit', url }, signal);
		case 'retarget':
			return session.host.retarget(url, { _tag: 'None' }, signal);
		case 'personNavigate':
			(await session.host.drive({ _tag: 'Release', turn })).unwrap();
			session.subscribeSlot((slot) => {
				if (slot._tag === 'Ready') {
					generation = slot.document.generation;
				}
			})();
			return session.host.personNavigate(
				generation ?? unexpected(),
				session.host.current().owner.claim,
				{ _tag: 'Address', url },
				signal
			);
	}
}

const stopCases: (readonly [(typeof TRAVELS)[number] | (typeof INPUTS)[number], (typeof INTERRUPTS)[number]])[] = [];
for (const operation of TRAVELS) {
	for (const interrupt of INTERRUPTS) {
		if (interrupt !== 'deadline') {
			stopCases.push([operation, interrupt] as const);
		}
	}
}
for (const operation of INPUTS) {
	for (const interrupt of INTERRUPTS) {
		stopCases.push([operation, interrupt] as const);
	}
}

describe.each(['cdp', 'playwright'] as const)('a navigation with no response on %s', (driver) => {
	test.each(stopCases)(
		'%s is stopped on %s',
		async (operation, interrupt) => {
			const opened = await open(driver);
			console.log(`${driver} ${operation} ${interrupt}: ${await interrupted(opened, operation, interrupt)}`);
		},
		15_000
	);

	test('says in an act and a script reply that a load with no response was stopped', async () => {
		const opened = await open(driver, { scripting: 'Enabled' });
		const notice = 'A page load got no response in 30 s and was stopped.';
		shortenTimers((ms) => ms === NAVIGATION_RESPONSE_TIMEOUT_MS, DEADLINE_MS);
		for (const way of ['act', 'script'] as const) {
			const { step } = await prepare(opened, 'link');
			const reply =
				way === 'act'
					? await opened.act(step)
					: await opened.session.script(
							{ code: `await browser.click({ role: 'link', name: 'link' });` },
							{ sessionId: opened.turn.session, callId: 'stalled' }
						);
			const { output } = reply.unwrap();
			expect(output.split(notice)).toHaveLength(2);
			if (way === 'act') {
				expect(output).toContain(`\n${notice}\nPage state:`);
			} else {
				expect(output).toContain(`\nNote: ${notice}`);
			}
		}
		const answered = await opened.act({ action: 'click', x: 700, y: 500 });
		expect(answered.unwrap().output).not.toContain(notice);
	}, 15_000);

	test.each(TRAVELS)(
		'%s with no response fails as in the reference harness at the response limit; only a later call stops the load',
		async (operation) => {
			const opened = await open(driver);
			const { stays, there, step } = await prepare(opened, operation);
			shortenTimers((ms) => ms === NAVIGATION_RESPONSE_TIMEOUT_MS, DEADLINE_MS);
			const from = performance.now();
			const ended = await opened.act(step);
			const ms = performance.now() - from;
			expect(causeOf(ended)).toBe(timedOut(operation, origin + there));
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(dropped.has(there)).toBe(false);
			const read = await opened.read();
			expect(read).toContain(`marker ${stays} end`);
			expect(read).not.toContain('got no response');
			await expect.poll(() => dropped.has(there)).toBe(true);
			console.log(
				`${driver} ${operation}: reference harness timeout after ${ms.toFixed(0)} ms, load kept until the next read`
			);
		},
		15_000
	);

	test.each(['batch', 'script', 'caught script', 'caught script that navigates again'] as const)(
		'a page slower than the response limit answers a %s as the reference harness does and still arrives',
		async (way) => {
			const opened = await open(driver, { scripting: 'Enabled' });
			await opened.visit('/host');
			const url = `${origin}/late`;
			const failed = `page.goto: Timeout 30000ms exceeded.`;
			const call = { sessionId: opened.turn.session, callId: 'slow' };
			shortenTimers((ms) => ms === NAVIGATION_RESPONSE_TIMEOUT_MS, DEADLINE_MS);
			const from = performance.now();
			if (way === 'batch') {
				expect(causeOf(await opened.act({ action: 'navigate', url }))).toBe(timedOut('navigate', url));
			} else {
				const again =
					way === 'caught script that navigates again' ? `await browser.navigate('${origin}/next'); ` : '';
				const code =
					way === 'script'
						? `await browser.navigate('${url}'); return 'finished';`
						: `try { await browser.navigate('${url}'); } catch (e) { ${again}return 'caught: ' + e.message.split('\\n')[0]; } return 'finished';`;
				const done = (await opened.session.script({ code }, call)).unwrap();
				expect(JSON.stringify(done)).toContain(
					way === 'script' ? `Script stopped at call #1: Error [Refused]: ${failed}` : `caught: ${failed}`
				);
			}
			console.log(`${driver} ${way}: answered after ${(performance.now() - from).toFixed(0)} ms`);
			vi.restoreAllMocks();
			const arrives = way === 'caught script that navigates again' ? '/next' : '/late';
			await expect.poll(opened.read, { timeout: 8_000, interval: 250 }).toContain(`marker ${arrives} end`);
			expect(dropped.has('/late')).toBe(false);
		},
		20_000
	);

	test.each(['script', 'caught script that navigates to another silent server'] as const)(
		'a %s with no response answers with the previous page once the load has had twice the response limit',
		async (way) => {
			const opened = await open(driver, { scripting: 'Enabled' });
			await opened.visit('/host');
			const loads = way === 'script' ? 1 : 2;
			const silent = Array.from({ length: loads }, () => `/silent${++cases}`);
			for (const path of silent) {
				hung.add(path);
			}
			const [firstPath, ...againPaths] = silent;
			const first = `await browser.navigate('${origin}${firstPath}');`;
			const navigations: string[] = [];
			for (const path of againPaths) {
				navigations.push(`await browser.navigate('${origin}${path}');`);
			}
			const code =
				way === 'script'
					? `${first} return 'finished';`
					: `try { ${first} } catch { ${navigations.join(' ')} } return 'finished';`;
			shortenTimers(
				(ms) => ms >= NAVIGATION_RESPONSE_TIMEOUT_MS && ms < 2 * NAVIGATION_RESPONSE_TIMEOUT_MS,
				DEADLINE_MS
			);
			const from = performance.now();
			const done = await opened.session.script({ code }, { sessionId: opened.turn.session, callId: 'silent' });
			const ms = performance.now() - from;
			expect(JSON.stringify(done.unwrap())).toContain('page.goto: Timeout 30000ms exceeded.');
			expect(ms).toBeGreaterThanOrEqual((loads + 1) * DEADLINE_MS - 50);
			expect(ms).toBeLessThan((loads + 1) * DEADLINE_MS + 2_000);
			await expect.poll(() => silent.every((path) => dropped.has(path))).toBe(true);
			expect(await opened.read()).toContain('marker /host end');
			console.log(`${driver} ${way}: answered after ${ms.toFixed(0)} ms`);
		},
		20_000
	);

	test.each(
		(['visit', 'retarget', 'personNavigate'] as const).flatMap((write) =>
			(['cancel', 'deadline'] as const).map((interrupt) => [write, interrupt] as const)
		)
	)(
		"the host's %s is stopped on %s",
		async (write, interrupt) => {
			const opened = await open(driver, write === 'retarget' ? { appTarget: appHost(`${origin}/app`) } : {});
			await opened.visit('/host');
			const there = `/host${++cases}`;
			hung.add(there);
			const requested = new Promise<void>((resolve) => reached.set(there, resolve));
			const cancel = new AbortController();
			if (interrupt === 'deadline') {
				shortenTimers((ms) => ms === NAVIGATION_RESPONSE_TIMEOUT_MS, DEADLINE_MS);
			}
			const call = hostWrite(opened, write, origin + there, cancel.signal);
			await requested;
			if (interrupt === 'cancel') {
				await new Promise((resolve) => setTimeout(resolve, 500));
				cancel.abort('cancelled by the test');
			}
			await call;
			if (interrupt === 'deadline' && write !== 'retarget') {
				expect(dropped.has(there)).toBe(false);
				if (write === 'personNavigate') {
					(await opened.activate(2)).unwrap();
				}
				expect(await opened.read()).toContain('marker /host end');
			}
			await expect.poll(() => dropped.has(there), { timeout: 3_000 }).toBe(true);
			expect(await opened.read()).not.toContain('timed out');
		},
		15_000
	);

	test.each(['batch', 'script'] as const)(
		'a dismissed before-unload leaves the rest of a %s free to click, as in the reference harness',
		async (way) => {
			const opened = await open(driver, { scripting: 'Enabled' });
			const call = { sessionId: opened.turn.session, callId: `guard-${way}` };
			const ref = await opened.refsAt('/guard');
			(await opened.act({ action: 'click', ref: ref(/button "Arm"/) })).unwrap();
			const after = ref(/button "After"/);
			const url = `${origin}/left`;
			const done =
				way === 'batch'
					? await opened.session.act(
							{
								steps: [
									{ action: 'navigate', url },
									{ action: 'dialog', decision: 'dismiss' },
									{ action: 'click', ref: after }
								]
							},
							call
						)
					: await opened.session.script(
							{
								code: `await browser.navigate('${url}'); await browser.dialog('dismiss'); await browser.click('${after}');`
							},
							call
						);
			done.unwrap();
			expect(await opened.read()).toContain('clicked-after');
		},
		15_000
	);

	test.each(['cancel', 'takeover'] as const)(
		'a watched load of an app that is down ends at once on %s',
		async (interrupt) => {
			const gone = await startFixtureServer(routes);
			await gone.close();
			const opened = await open(driver, {
				appTarget: appHost(`${gone.url}/`),
				view: { _tag: 'Streamed', site: 'App' }
			});
			const cancel = new AbortController();
			const from = performance.now();
			const call = opened.act({ action: 'navigate', url: `${gone.url}/down` }, cancel.signal);
			await new Promise((resolve) => setTimeout(resolve, 1_200));
			if (interrupt === 'cancel') {
				cancel.abort('cancelled by the test');
			} else {
				await opened.take();
			}
			const ended = await call;
			expect(ended.isErr() ? ended.error.message : JSON.stringify(ended.value)).toContain(
				interrupt === 'cancel' ? 'cancelled by the test' : 'The user took control of the page'
			);
			const ms = performance.now() - from;
			expect(ms).toBeLessThan(3_000);
			console.log(`${driver} watched load ${interrupt} at 1200 ms: ended after ${ms.toFixed(0)} ms`);
		},
		15_000
	);

	test.each(['js-redir', 'meta-redir'])(
		'a retarget to a page that moves on by %s reaches the page it moves to',
		async (path) => {
			const opened = await open(driver, { appTarget: appHost(`${origin}/app`) });
			await opened.visit('/host');
			const from = performance.now();
			(await opened.session.host.retarget(`${origin}/${path}`, { _tag: 'None' })).unwrap();
			const ms = performance.now() - from;
			expect(ms).toBeLessThan(2_000);
			await expect.poll(opened.read).toContain('marker /landed end');
			console.log(`${driver} retarget through ${path}: ${ms.toFixed(0)} ms`);
		},
		15_000
	);

	test('a retarget clears the old site only once the host has committed the new app', async () => {
		let decision: 'Commit' | 'Refuse' = 'Refuse';
		const opened = await open(driver, { appTarget: appHost(`${origin}/app`, () => decision) });
		const elsewhere = `${origin.replace('127.0.0.1', 'localhost')}/elsewhere`;
		await opened.visit('/stored');
		expect((await opened.session.host.retarget(elsewhere, { _tag: 'None' })).isErr()).toBe(true);
		await opened.visit('/stored');
		expect(await opened.read()).toContain('stored kept');
		decision = 'Commit';
		(await opened.session.host.retarget(elsewhere, { _tag: 'None' })).unwrap();
		await opened.visit('/stored');
		expect(await opened.read()).toContain('stored fresh');
	}, 15_000);

	test.each(['closeHold', 'activate'] as const)(
		"keeps a person's slow load when the tab goes back to the agent by %s",
		async (way) => {
			const opened = await open(driver);
			const requested = new Promise<void>((resolve) => reached.set('/slow4', resolve));
			await opened.visit('/theirs?later=/slow4');
			if (way === 'closeHold') {
				await opened.take();
			} else {
				(await opened.session.host.drive({ _tag: 'Release', turn: opened.turn })).unwrap();
			}
			await requested;
			if (way === 'closeHold') {
				(await opened.handBack()).unwrap();
			}
			let order = 1;
			async function reread() {
				if (way === 'activate') {
					const activated = await opened.activate(++order);
					if (activated.isErr()) {
						return activated.error.message;
					}
				}
				return opened.read();
			}
			await expect.poll(reread, { timeout: 8_000, interval: 250 }).toContain('marker /slow4 end');
		},
		20_000
	);

	test('hands the tab back within the response limit when the person leaves a load with no response', async () => {
		const opened = await open(driver);
		const there = `/theirs${++cases}`;
		hung.add(there);
		const requested = new Promise<void>((resolve) => reached.set(there, resolve));
		await opened.visit(`/held?later=${there}`);
		await opened.take();
		await requested;
		shortenTimers((ms) => ms === NAVIGATION_RESPONSE_TIMEOUT_MS, DEADLINE_MS);
		const from = performance.now();
		(await opened.handBack()).unwrap();
		expect(performance.now() - from).toBeLessThan(DEADLINE_MS + 1_000);
		expect(dropped.has(there)).toBe(true);
	}, 15_000);

	test.each(['row ref click', 'fill of a list that submits'] as const)(
		'waits past the ordinary write limit for the page that a %s opens',
		async (write) => {
			const opened = await open(driver);
			const ref = await opened.refsAt('/rows?to=/slow2');
			const step: Step =
				write === 'row ref click'
					? { action: 'click', ref: ref(/link "open" @"Alpha order"/) }
					: {
							action: 'fill',
							fields: [
								{ ref: ref(/combobox/), text: 'two' },
								{ ref: ref(/textbox/), text: 'x' }
							]
						};
			shortenTimers((ms) => ms > WRITE_ORDINARY_DEADLINE_MS - 100 && ms <= WRITE_ORDINARY_DEADLINE_MS, 500);
			const result = await opened.act(step);
			vi.restoreAllMocks();
			expect(result.isErr() ? result.error.message : JSON.stringify(result.value.output)).not.toContain(
				'timed out'
			);
			await expect.poll(() => opened.read(), { timeout: 5_000, interval: 250 }).toContain('marker /slow2 end');
		},
		15_000
	);

	test.each([1, 2, 3, 4, 5, 6, 7, 8])(
		'closes while a page-initiated load has no response and no job runs (%i)',
		async () => {
			const opened = await open(driver);
			expect(
				(
					await opened.session.host.acquireViewerCast({ _tag: 'Capped', width: 640, height: 400 }).ready()
				).isOk()
			).toBe(true);
			const there = `/theirs${++cases}`;
			hung.add(there);
			const requested = new Promise<void>((resolve) => reached.set(there, resolve));
			await opened.visit(`/auto?later=${there}`);
			(await opened.session.host.drive({ _tag: 'Release', turn: opened.turn })).unwrap();
			await requested;
			const from = performance.now();
			(await opened.session.close()).unwrap();
			const ms = performance.now() - from;
			expect(ms).toBeLessThan(1_000);
			console.log(`${driver} close with a person's pending load: ${ms.toFixed(0)} ms`);
		},
		15_000
	);

	test("never stops a person's own slow load while no job runs", async () => {
		const opened = await open(driver);
		shortenTimers((ms) => ms === NAVIGATION_RESPONSE_TIMEOUT_MS, 200);
		await opened.visit('/person?later=/slow2');
		(await opened.session.host.drive({ _tag: 'Release', turn: opened.turn })).unwrap();
		await new Promise((resolve) => setTimeout(resolve, 3_500));
		(await opened.activate(2)).unwrap();
		expect(await opened.read()).toContain('marker /slow2 end');
	}, 30_000);

	test('waits for a page that answers after 15 s', async () => {
		const opened = await open(driver);
		const from = performance.now();
		await opened.visit('/slow15');
		const ms = performance.now() - from;
		expect(ms).toBeGreaterThanOrEqual(15_000);
		expect(await opened.read()).toContain('marker /slow15 end');
		console.log(`${driver} 15 s page: loaded after ${ms.toFixed(0)} ms`);
	}, 40_000);

	test('keeps the page after a 204 and a download', async () => {
		const opened = await open(driver);
		await opened.visit('/kept?to=/empty');
		(await opened.act({ action: 'click', x: 50, y: 50 })).unwrap();
		expect(await opened.read()).toContain('marker /kept end');
		await opened.act({ action: 'navigate', url: origin + '/download' });
		expect(await opened.read()).toContain('marker /kept end');
		await opened.act({ action: 'navigate', url: origin + '/empty' });
		expect(await opened.read()).toContain('marker /kept end');
		await opened.visit('/after');
		expect(await opened.read()).toContain('marker /after end');
	}, 40_000);

	test('stays at once on a page whose own redirect becomes a download', async () => {
		const opened = await open(driver);
		const from = performance.now();
		(await opened.act({ action: 'navigate', url: origin + '/hop-download' })).unwrap();
		expect(performance.now() - from).toBeLessThan(5_000);
		expect(await opened.read()).toContain('marker /hop-download end');
	}, 40_000);

	test('replaces the lease of a write that timed out, so the next call works', async () => {
		const opened = await open(driver);
		await opened.visit('/spin');
		shortenTimers((ms) => ms > WRITE_LONG_DEADLINE_MS - 100 && ms <= WRITE_LONG_DEADLINE_MS, 500);
		const spun = await opened.act({ action: 'click', x: 50, y: 50 });
		vi.restoreAllMocks();
		expect(spun.isErr() ? spun.error.message : JSON.stringify(spun.value.output)).toContain('timed out');
		expect(await opened.read()).toContain('marker /spin end');
		await opened.visit('/after');
		expect(await opened.read()).toContain('marker /after end');
	}, 40_000);
});

test('closes while an out-of-process frame holds a load with no response', async () => {
	const isolated = await launchFixtureChromium(['--site-per-process']);
	onTestFinished(() => isolated.close());
	const opened = await open('playwright', {}, isolated);
	const there = `/theirs${++cases}`;
	hung.add(there);
	const requested = new Promise<void>((resolve) => reached.set(there, resolve));
	await opened.visit(`/isolated?framed=${there}`);
	(await opened.session.host.drive({ _tag: 'Release', turn: opened.turn })).unwrap();
	await requested;
	const from = performance.now();
	(await opened.session.close()).unwrap();
	const ms = performance.now() - from;
	expect(ms).toBeLessThan(1_000);
	console.log(`out-of-process frame close: ${ms.toFixed(0)} ms`);
}, 15_000);

test("closing a borrowed page's session neither stops nor waits for the caller's pending navigation", async () => {
	const context = await browser.newContext();
	onTestFinished(() => context.close());
	const page = await context.newPage();
	const there = `/theirs${++cases}`;
	hung.add(there);
	const requested = new Promise<void>((resolve) => reached.set(there, resolve));
	const session = (
		await createSession({ source: playwrightDriverSource({ target: { _tag: 'Page', page } }) })
	).unwrap();
	await page.goto(`${origin}/borrowed?framed&later=${there}`);
	await requested;
	expect(page.frames().length).toBe(2);
	const from = performance.now();
	(await session.close()).unwrap();
	const ms = performance.now() - from;
	expect(ms).toBeLessThan(2_000);
	expect(dropped.has(there)).toBe(false);
	expect(page.isClosed()).toBe(false);
	console.log(`borrowed page close with the caller's pending load: ${ms.toFixed(0)} ms`);
}, 15_000);

test("cancelling a tab list leaves a borrowed page's pending navigation and its session alone", async () => {
	const context = await browser.newContext();
	onTestFinished(() => context.close());
	let stops = 0;
	inspectSessions(context, (cdp) => {
		const send = cdp.send.bind(cdp);
		cdp.send = async (method, params) => {
			stops += method === 'Page.stopLoading' ? 1 : 0;
			return send(method, params);
		};
	});
	const page = await context.newPage();
	await page.goto(`${origin}/borrowed`);
	const there = `/theirs${++cases}`;
	delayed.set(there, 6_000);
	const session = (
		await createSession({ source: playwrightDriverSource({ target: { _tag: 'Page', page } }) })
	).unwrap();
	onTestFinished(async () => {
		await session.close();
	});
	function listTabs(signal?: AbortSignal) {
		return session.dispatch(
			'browser_read',
			{ mode: 'tabs' },
			signal === undefined ? { sessionId: 'agent' } : { sessionId: 'agent', signal }
		);
	}
	const requested = new Promise<void>((resolve) => reached.set(there, resolve));
	const navigating = page.goto(origin + there).then(
		() => 'committed',
		(error: Error) => error.message
	);
	await requested;
	const title = page.title.bind(page);
	const held = Promise.withResolvers<string>();
	const reading = Promise.withResolvers<void>();
	page.title = () => {
		reading.resolve();
		return held.promise;
	};
	const cancel = new AbortController();
	const call = listTabs(cancel.signal);
	await reading.promise;
	const from = performance.now();
	cancel.abort('cancelled by the test');
	const result = await call;
	const ms = performance.now() - from;
	const landed = await navigating;
	page.title = title;
	held.resolve('late');
	const again = await listTabs();
	console.log(
		`borrowed cancelled tab list: ${ms.toFixed(0)} ms, ${stops} stops, navigation ${landed}, next read ${again.isOk() ? 'ok' : again.error.message}`
	);
	expect(stops).toBe(0);
	expect(landed).toBe('committed');
	expect(result.isErr() && result.error._tag === 'CommandFailed' && result.error.cause._tag).toBe('Aborted');
	expect(ms).toBeLessThan(1_000);
	expect(again.isOk()).toBe(true);
	expect(page.isClosed()).toBe(false);
}, 20_000);

test("neither stops nor reports a borrowed page's load that is past the response limit", async () => {
	const context = await browser.newContext();
	onTestFinished(() => context.close());
	let stops = 0;
	inspectSessions(context, (cdp) => {
		const send = cdp.send.bind(cdp);
		cdp.send = async (method, params) => {
			stops += method === 'Page.stopLoading' ? 1 : 0;
			return send(method, params);
		};
	});
	const page = await context.newPage();
	await page.goto(`${origin}/borrowed`);
	const there = `/theirs${++cases}`;
	delayed.set(there, 2 * DEADLINE_MS);
	const session = (
		await createSession({ source: playwrightDriverSource({ target: { _tag: 'Page', page } }) })
	).unwrap();
	onTestFinished(async () => {
		await session.close();
	});
	const requested = new Promise<void>((resolve) => reached.set(there, resolve));
	const navigating = page.goto(origin + there).then(
		() => 'committed',
		(error: Error) => error.message
	);
	await requested;
	shortenTimers((ms) => ms === NAVIGATION_RESPONSE_TIMEOUT_MS, DEADLINE_MS);
	const from = performance.now();
	const listed = await session.dispatch('browser_read', { mode: 'tabs' }, { sessionId: 'agent' });
	expect(await navigating).toBe('committed');
	expect(listed.unwrap().output).not.toContain('got no response');
	expect(stops).toBe(0);
	console.log(`borrowed load past the response limit: tabs after ${(performance.now() - from).toFixed(0)} ms`);
}, 15_000);

test('a retarget never trades a borrowed page for a tab of its own', async () => {
	const context = await browser.newContext();
	onTestFinished(() => context.close());
	const page = await context.newPage();
	await page.goto(`${origin}/app`);
	const session = (
		await createSession({
			source: playwrightDriverSource({ target: { _tag: 'Page', page } }),
			appTarget: appHost(`${origin}/app`)
		})
	).unwrap();
	onTestFinished(async () => {
		await session.close();
	});
	const refused = await session.host.retarget(`${origin}/other`, { _tag: 'None' });
	expect(refused.isErr() && refused.error.message).toBe('This page cannot switch to another app.');
	expect(context.pages()).toEqual([page]);
	expect(page.url()).toBe(`${origin}/app`);
}, 15_000);
