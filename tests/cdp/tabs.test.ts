import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

import { Result } from 'better-result';
import { beforeAll, describe, expect, onTestFinished, test, vi } from 'vite-plus/test';

import type { CdpConnection } from '../../src/cdp/connection.ts';
import { NONE } from '../../src/core/driver-support.ts';
import type { DriverPrompt } from '../../src/core/driver.ts';
import { isString } from '../../src/core/guards.ts';
import { MOCK_KEYCHAIN_ARGS } from '../../src/core/launcher.ts';
import type { SessionOptions } from '../../src/core/session-plan.ts';
import { createSession } from '../../src/session.ts';
import { HEADLESS_SHELL, launchTestBrowser } from '../fixtures/browser.ts';
import type { TestBrowser } from '../fixtures/browser.ts';
import { driverOptions, openDriver, pageTargets, sessionAt } from '../fixtures/cdp-driver.ts';
import { unexpected } from '../fixtures/core.ts';

const LINKS = `<!doctype html><title>Links</title>
<style>body{margin:0}a,button{display:block;width:200px;height:60px;margin:0}</style>
<a href="/slow" target="_blank">Blank</a><button onclick="window.open('/slow')">Open</button>`;

let stalled = () => {};

function routes(...[request, response]: Parameters<RequestListener>) {
	const path = request.url ?? '/';
	response.writeHead(200, { 'Content-Type': 'text/html' });
	// EDGE_CASE: Never finished, so the renderer takes a crash while the load is still waited for.
	if (path === '/stalled') {
		response.write('<title>Stalled</title>');
		stalled();
		return;
	}
	if (path === '/alert') {
		response.end("<title>Alert</title><script>alert('from the new page')</script><h1>After the alert</h1>");
	} else if (path === '/slow') {
		setTimeout(() => response.end('<title>Slow popup</title><h1>Popup</h1>'), 300);
	} else {
		response.end(path === '/links' ? LINKS : '<title>Start</title><h1>Start</h1>');
	}
}

let origin = '';

beforeAll(async () => {
	const server = createServer(routes);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (address === null || isString(address)) {
		return unexpected();
	}
	origin = `http://127.0.0.1:${address.port}`;
	return () => {
		server.closeAllConnections();
		server.close();
	};
});

async function browser(args: readonly string[] = []) {
	const launched = await launchTestBrowser(args);
	onTestFinished(() => launched.close());
	return launched;
}

async function sessionOf(options: SessionOptions) {
	const session = (await createSession({ view: { _tag: 'Standalone' }, ...options })).unwrap();
	onTestFinished(async () => {
		await session.close('Test ended.');
	});
	return session;
}

function launchedSession() {
	return sessionOf({
		source: {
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
	});
}

function crash(chromium: TestBrowser, route: Awaited<ReturnType<typeof sessionAt>>['route']) {
	void chromium.connection.send({ route, method: 'Page.crash', params: {}, cancel: NONE });
}

describe('dialogs of a new document', () => {
	test('keeps a dialog opened before its subscriber attaches and delivers it once', async () => {
		const chromium = await browser();
		const { selection, seen } = await openDriver(driverOptions(chromium, origin + '/'));
		const page = await sessionAt(chromium, origin + '/');
		await page.run(`location.href = '${origin}/alert'`);
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		await sleep(300);
		const current = selection();
		const selected = current._tag === 'Selected' ? current : unexpected();
		const lease = (await selected.acquire(new AbortController().signal)).unwrap();
		const prompts: DriverPrompt[] = [];
		onTestFinished(lease.driver.subscribePrompts((prompt) => prompts.push(prompt)));
		onTestFinished(lease.driver.subscribePrompts((prompt) => prompts.push(prompt)));
		await sleep(200);
		console.log(`dialog before attach: ${prompts.length} delivery`);
		expect(prompts.map(({ prompt }) => prompt.message)).toEqual(['from the new page']);
		const [prompt = unexpected()] = prompts;
		const answered = await prompt.dispatch({ _tag: 'Accept', input: { _tag: 'Default' } });
		expect(answered.unwrap()).toEqual({ _tag: 'Consumed' });
		await vi.waitFor(async () =>
			expect(await page.value('document.querySelector("h1")?.textContent')).toBe('After the alert')
		);
	}, 20_000);

	test('a navigation to a page that alerts reaches the agent, which accepts it and reads the page', async () => {
		const session = await launchedSession();
		const started = performance.now();
		const navigated = await session.act({ steps: [{ action: 'navigate', url: origin + '/alert' }] });
		const navigateMs = performance.now() - started;
		expect(JSON.stringify(navigated)).toContain('from the new page');
		expect(navigateMs).toBeLessThan(5_000);
		const accepted = await session.act({ steps: [{ action: 'dialog', decision: 'accept' }] });
		expect(accepted.isOk()).toBe(true);
		const read = await session.read({ mode: 'observe' });
		expect(JSON.stringify(read)).toContain('After the alert');
		console.log(`navigate to an alerting page: dialog reported after ${navigateMs.toFixed(0)} ms, accepted, read`);
	}, 90_000);
});

describe('a crash recovery that loses its replacement tab', () => {
	test.each(['crashed', 'closed'] as const)(
		'ends the browser at once when the replacement is %s before adoption',
		async (loss) => {
			const chromium = await browser();
			let lostAt = 0;
			let first = '';
			const connection: CdpConnection = {
				...chromium.connection,
				send(command) {
					const sent = chromium.connection.send(command);
					const { route, method, params } = command;
					if (method === 'Page.navigate' && params.url === origin + '/stalled' && route._tag === 'Target') {
						setTimeout(() => {
							lostAt = performance.now();
							if (loss === 'crashed') {
								crash(chromium, route);
								return;
							}
							void pageTargets(chromium).then(async (pages) => {
								for (const { targetId } of pages) {
									if (targetId !== first && targetId !== kept) {
										await chromium.call('Target.closeTarget', { targetId });
									}
								}
							});
						}, 200);
					}
					return sent;
				}
			};
			const { selection } = await openDriver(
				driverOptions(chromium, origin + '/', {
					connection,
					recoveryUrl: { _tag: 'Host', resolveRecoveryUrl: async () => Result.ok(origin + '/stalled') }
				})
			);
			const page = await sessionAt(chromium, origin + '/');
			first = page.targetId;
			const { targetId: kept } = await chromium.call('Target.createTarget', { url: 'about:blank' });
			crash(chromium, page.route);
			await vi.waitFor(() => expect(lostAt).toBeGreaterThan(0), { timeout: 10_000 });
			await vi.waitFor(() => expect(selection()._tag).not.toBe('Recovering'), { timeout: 5_000 });
			const ms = performance.now() - lostAt;
			const ended = selection();
			expect(ended._tag === 'Failed' && ended.error.message).toBe('The browser tab was closed.');
			await vi.waitFor(async () => expect(await pageTargets(chromium)).toHaveLength(1));
			console.log(`replacement ${loss} during recovery: Failed after ${ms.toFixed(0)} ms, 0 driver targets`);
		},
		20_000
	);

	test('answers the next call with the reference harness text', async () => {
		const probe = createServer();
		await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
		const address = probe.address();
		const port = address === null || isString(address) ? unexpected() : address.port;
		await new Promise((resolve) => probe.close(resolve));
		const chromium = await browser([`--remote-debugging-port=${port}`]);
		await pageTargets(chromium);
		const session = await sessionOf({
			source: {
				_tag: 'Connection',
				config: {
					_tag: 'Attach',
					endpoint: `http://127.0.0.1:${port}`,
					endpointPolicy: { _tag: 'LoopbackOnly' }
				},
				cursorPacing: 'None'
			},
			recoveryUrl: { _tag: 'Host', resolveRecoveryUrl: async () => Result.ok(origin + '/stalled') }
		});
		(await session.act({ steps: [{ action: 'navigate', url: origin + '/' }] })).unwrap();
		const before = new Set<string>();
		for (const { targetId } of await pageTargets(chromium)) {
			before.add(targetId);
		}
		const requested = Promise.withResolvers<void>();
		stalled = requested.resolve;
		crash(chromium, (await sessionAt(chromium, origin + '/')).route);
		await requested.promise;
		for (const { targetId } of await pageTargets(chromium)) {
			if (!before.has(targetId)) {
				await chromium.call('Target.closeTarget', { targetId });
			}
		}
		await sleep(500);
		const next = await session.act({ steps: [{ action: 'navigate', url: origin + '/' }] });
		expect(next.isErr() && next.error.message).toBe('The browser tab was closed.');
		const seen = await session.dispatch('browser_read', { mode: 'observe' });
		expect(seen.isErr() ? seen.error.message : seen.value.output).toBe('The browser tab was closed.');
	}, 30_000);
});

describe('a tab switch right after a popup opens', () => {
	test.each([
		['target=_blank link', 30],
		['window.open button', 90]
	] as const)(
		'waits for the popup of a %s',
		async (_opener, y) => {
			const session = await launchedSession();
			(await session.act({ steps: [{ action: 'navigate', url: origin + '/links' }] })).unwrap();
			(await session.act({ steps: [{ action: 'click', x: 30, y }] })).unwrap();
			const started = performance.now();
			const switched = await session.act({ steps: [{ action: 'tab_switch', index: 1 }] });
			const ms = performance.now() - started;
			expect(switched.isErr() ? switched.error.message : JSON.stringify(switched.value)).toContain(
				origin + '/slow'
			);
			console.log(`tab_switch right after a popup click: ok in ${ms.toFixed(0)} ms`);
		},
		30_000
	);

	test('lists the popup right after the click', async () => {
		const session = await launchedSession();
		(await session.act({ steps: [{ action: 'navigate', url: origin + '/links' }] })).unwrap();
		(await session.act({ steps: [{ action: 'click', x: 30, y: 30 }] })).unwrap();
		const listed = (await session.read({ mode: 'tabs' })).unwrap();
		expect(JSON.stringify(listed)).toContain('Slow popup');
	}, 30_000);

	test('refuses an index that no tab has at once when nothing is opening', async () => {
		const session = await launchedSession();
		(await session.act({ steps: [{ action: 'navigate', url: origin + '/' }] })).unwrap();
		const started = performance.now();
		const switched = await session.act({ steps: [{ action: 'tab_switch', index: 1 }] });
		const ms = performance.now() - started;
		expect(switched.isErr() && switched.error.message).toBe('No browser tab exists at that index.');
		expect(ms).toBeLessThan(1_000);
		console.log(`tab_switch to a missing index: refused in ${ms.toFixed(0)} ms`);
	}, 30_000);
});
