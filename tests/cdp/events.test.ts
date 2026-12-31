import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { Result } from 'better-result';
import { beforeAll, describe, expect, onTestFinished, test, vi } from 'vite-plus/test';

import { chooserHost, readCursorIcon } from '../../src/cdp/events.ts';
import { chooserOwner } from '../../src/cdp/input.ts';
import { decodeHistory } from '../../src/cdp/protocol.ts';
import { NONE } from '../../src/core/driver-support.ts';
import type { DocumentLease, DriverDownload, DriverPrompt, DriverSelection } from '../../src/core/driver.ts';
import { isString } from '../../src/core/guards.ts';
import type { DirectCdpDriverOptions } from '../../src/core/launcher.ts';
import type { PromptDecision } from '../../src/core/session-machine.ts';
import { launchTestBrowser } from '../fixtures/browser.ts';
import type { TestBrowser } from '../fixtures/browser.ts';
import { driverOptions, openDriver, pageTargets, preparedTab, sessionAt } from '../fixtures/cdp-driver.ts';
import { unexpected } from '../fixtures/core.ts';

function routes(...[request, response]: Parameters<RequestListener>) {
	const path = request.url ?? '/';
	if (path === '/fast' || path === '/slow') {
		response.writeHead(200, {
			'Content-Disposition': 'attachment; filename="manifest.csv"',
			'Content-Length': path === '/fast' ? '7' : '1000000'
		});
		if (path === '/fast') {
			response.end('a,b\n1,2');
		} else {
			response.write(Buffer.alloc(1000));
		}
		return;
	}
	response.writeHead(200, { 'Content-Type': 'text/html' });
	const host = request.headers.host ?? '';
	if (path === '/alerting') {
		response.end(`<title>Alerting</title><script>alert('popup load')</script><p>after</p>`);
	} else if (path === '/files') {
		const other = host.replace('127.0.0.1', 'localhost');
		response.end(
			`<style>input,iframe{position:absolute;left:0;border:0;width:300px}input{top:0}iframe{top:100px}</style>` +
				`<input type="file" accept="text/csv"><iframe src="http://${other}/child"></iframe>`
		);
	} else if (path === '/child') {
		response.end('<style>input{position:absolute;top:0;left:0}</style><input type="file" multiple>');
	} else {
		response.end('<title>Fixture</title><a href="/">link</a><p style="cursor:pointer">point</p>');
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

async function browser() {
	const launched = await launchTestBrowser(['--site-per-process']);
	onTestFinished(() => launched.close());
	return launched;
}

function record(chromium: TestBrowser) {
	const send = chromium.connection.send.bind(chromium.connection);
	const sent: { readonly method: string; readonly params: unknown }[] = [];
	const spy = vi.spyOn(chromium.connection, 'send');
	spy.mockImplementation((opts) => {
		sent.push({ method: opts.method, params: opts.params });
		return send(opts);
	});
	return {
		spy,
		send,
		of: (method: string) => {
			const params: unknown[] = [];
			for (const command of sent) {
				if (command.method === method) {
					params.push(command.params);
				}
			}
			return params;
		}
	};
}

async function open(extra: Partial<DirectCdpDriverOptions> = {}, chromium?: TestBrowser) {
	const launched = chromium ?? (await browser());
	const downloadsDir = await mkdtemp(join(tmpdir(), 'bw-events-'));
	onTestFinished(() => rm(downloadsDir, { recursive: true, force: true }));
	const commands = record(launched);
	const mode = { _tag: 'Launched', downloadsDir, viewport: { width: 800, height: 600 } } as const;
	const opened = await openDriver(driverOptions(launched, origin + '/', { mode, ...extra }));
	return { chromium: launched, commands, downloadsDir, ...opened };
}

async function lease(selection: DriverSelection): Promise<DocumentLease> {
	return selection._tag === 'Selected'
		? (await selection.acquire(new AbortController().signal)).unwrap()
		: unexpected();
}

function offers(document: DocumentLease) {
	const received: DriverPrompt[] = [];
	const arrived: ((prompt: DriverPrompt) => void)[] = [];
	onTestFinished(
		document.driver.subscribePrompts((prompt) => {
			received.push(prompt);
			arrived.shift()?.(prompt);
		})
	);
	return {
		received,
		next: () => new Promise<DriverPrompt>((resolve) => arrived.push(resolve))
	};
}

async function dispatch(prompt: DriverPrompt, decision: PromptDecision) {
	return (await prompt.dispatch(decision)).unwrap();
}

const DISMISS = { _tag: 'Dismiss' } as const;
const ACCEPT = { _tag: 'Accept', input: { _tag: 'Default' } } as const;

describe('direct CDP dialogs', () => {
	test('answers alert, confirm and prompt, accepted and dismissed, with one command each', async () => {
		const { chromium, selection, commands } = await open();
		const document = await lease(selection());
		const dialogs = offers(document);
		const page = await sessionAt(chromium, origin + '/');
		const cases = [
			{ expression: "String(alert('a'))", kind: 'alert', decision: ACCEPT, result: 'undefined' },
			{ expression: "String(alert('a'))", kind: 'alert', decision: DISMISS, result: 'undefined' },
			{ expression: "confirm('c')", kind: 'confirm', decision: ACCEPT, result: true },
			{ expression: "confirm('c')", kind: 'confirm', decision: DISMISS, result: false },
			{
				expression: "prompt('p','def')",
				kind: 'prompt',
				decision: { _tag: 'Accept', input: { _tag: 'Text', text: 'typed' } },
				result: 'typed'
			},
			{ expression: "prompt('p','def')", kind: 'prompt', decision: DISMISS, result: null }
		] as const;
		for (const { expression, kind, decision, result } of cases) {
			const offered = dialogs.next();
			const answer = page.value(expression);
			const prompt = await offered;
			expect(prompt.prompt).toMatchObject({
				kind,
				address: origin + '/',
				defaultValue: kind === 'prompt' ? 'def' : ''
			});
			expect(await dispatch(prompt, decision)).toEqual({ _tag: 'Consumed' });
			expect((await dispatch(prompt, DISMISS))._tag).toBe('NotDispatched');
			expect(await answer).toBe(result);
			if (prompt.retirement._tag === 'Watch') {
				await prompt.retirement.done;
			}
		}
		expect(dialogs.received).toHaveLength(6);
		expect(commands.of('Page.handleJavaScriptDialog')).toHaveLength(6);
		console.log('dialogs: 6 openings, 6 offers, 6 commands, 6 repeat dispatches refused');
	});

	test('cdp-dialog-opening-identity: a late reply settles only its own opening', async () => {
		const { chromium, selection, commands } = await open();
		const document = await lease(selection());
		const dialogs = offers(document);
		const release = Promise.withResolvers<void>();
		let held = 0;
		commands.spy.mockImplementation(async (opts) => {
			const reply = await commands.send(opts);
			if (opts.method === 'Page.handleJavaScriptDialog' && held++ === 0) {
				await release.promise;
			}
			return reply;
		});
		const page = await sessionAt(chromium, origin + '/');
		const first = dialogs.next();
		const second = first.then(() => dialogs.next());
		const answer = page.value("alert('one'); confirm('two')");
		const one = await first;
		const answered = dispatch(one, ACCEPT);
		const two = await second;
		expect(await answered).toEqual({ _tag: 'Consumed' });
		expect((await dispatch(one, DISMISS))._tag).toBe('NotDispatched');
		let twoRetired = false;
		if (two.retirement._tag === 'Watch') {
			void two.retirement.done.then(() => {
				twoRetired = true;
			});
		}
		release.resolve();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(twoRetired).toBe(false);
		expect(two.prompt.message).toBe('two');
		expect(await dispatch(two, ACCEPT)).toEqual({ _tag: 'Consumed' });
		expect(await answer).toBe(true);
		expect(held).toBe(2);
		console.log('identity: 2 openings, 2 commands, late reply of 1 left 2 open');
	});

	test('dismisses a popup dialog that opens during preparation and on a tab that is not selected', async () => {
		const { chromium, driver, selection, commands } = await open();
		const document = await lease(selection());
		const dialogs = offers(document);
		const page = await sessionAt(chromium, origin + '/');
		const tabs = driver.tabs._tag === 'Available' ? driver.tabs.operations : unexpected();
		await page.value("window.open('/alerting'); 1");
		await vi.waitFor(async () => {
			expect((await tabs.list(NONE)).unwrap()).toHaveLength(2);
		});
		expect(commands.of('Page.handleJavaScriptDialog')).toEqual([{ accept: false }]);
		const popup = await sessionAt(chromium, origin + '/alerting');
		expect(await popup.value('document.querySelector("p").textContent')).toBe('after');
		expect(await popup.value("confirm('background')")).toBe(false);
		expect(commands.of('Page.handleJavaScriptDialog')).toHaveLength(2);
		expect(dialogs.received).toHaveLength(0);
		expect((await driver.close()).isOk()).toBe(true);
		console.log('unselected: 1 dialog during preparation + 1 after, 2 dismissals, 0 offers');
	});

	test('reports one failure when the dismissal of an unselected dialog fails', async () => {
		const { chromium, driver, commands } = await open();
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		onTestFinished(() => errors.mockRestore());
		// EDGE_CASE: Without its parameters Chromium refuses the command and the dialog stays open.
		commands.spy.mockImplementation((opts) =>
			commands.send(opts.method === 'Page.handleJavaScriptDialog' ? { ...opts, params: {} } : opts)
		);
		const page = await sessionAt(chromium, origin + '/');
		await page.value("window.open('/alerting'); 1");
		await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1));
		expect(errors.mock.calls[0]?.[0]).toContain('dismiss unselected dialog');
		expect((await driver.close()).isOk()).toBe(true);
		expect(errors.mock.calls.filter(([message]) => String(message).includes('dialog'))).toHaveLength(1);
		// EDGE_CASE: Chromium answers closeTarget before the target list drops the page.
		await vi.waitFor(async () => expect(await pageTargets(chromium)).toEqual([]));
	});

	test('retires an open dialog when the driver closes', async () => {
		const { chromium, driver, selection, commands } = await open();
		const dialogs = offers(await lease(selection()));
		const page = await sessionAt(chromium, origin + '/');
		const offered = dialogs.next();
		void page.value("alert('left open')").catch(() => {});
		const prompt = await offered;
		const started = performance.now();
		expect((await driver.close()).isOk()).toBe(true);
		if (prompt.retirement._tag === 'Watch') {
			await prompt.retirement.done;
		}
		expect((await dispatch(prompt, ACCEPT))._tag).toBe('NotDispatched');
		expect(commands.of('Page.handleJavaScriptDialog')).toEqual([{ accept: false }]);
		expect(chromium.connection.inFlightCount()).toBe(0);
		console.log(`close with open dialog: 1 dismissal, ${Math.round(performance.now() - started)} ms`);
	});
});

async function downloadOf(options: Awaited<ReturnType<typeof open>>, path: string) {
	const feature = options.driver.downloads;
	if (feature._tag !== 'Available') {
		return unexpected();
	}
	const offered: DriverDownload[] = [];
	const first = Promise.withResolvers<DriverDownload>();
	onTestFinished(
		feature.operations.subscribe((download) => {
			offered.push(download);
			first.resolve(download);
		})
	);
	const page = await sessionAt(options.chromium, origin + '/');
	await page.value(`location.assign('${path}'); 1`);
	const download = await first.promise;
	const source = download.source._tag === 'LocalFile' ? download.source : unexpected();
	return { download, offered, path: source.path };
}

describe('direct CDP downloads', () => {
	test('completes into the spool and releaseSource leaves no file', async () => {
		const opened = await open();
		const { download, offered, path } = await downloadOf(opened, '/fast');
		expect(download.suggestedFilename).toBe('manifest.csv');
		const file = (await path(NONE)).unwrap();
		expect(await readFile(file, 'utf8')).toBe('a,b\n1,2');
		expect(await readdir(opened.downloadsDir)).toEqual([download.guid]);
		expect((await download.cancel()).isOk()).toBe(true);
		expect((await download.releaseSource()).isOk()).toBe(true);
		expect(await readdir(opened.downloadsDir)).toEqual([]);
		expect(offered).toHaveLength(1);
		expect(opened.commands.of('Browser.cancelDownload')).toHaveLength(0);
		console.log('completed: 1 offer, 7 bytes, 0 files after release, 0 cancels');
	});

	test('cancels a pending download and leaves no file', async () => {
		const opened = await open();
		const { download, path } = await downloadOf(opened, '/slow');
		const waiting = path(NONE);
		await vi.waitFor(async () => expect(await readdir(opened.downloadsDir)).toHaveLength(1));
		const started = performance.now();
		const answers = await Promise.all([download.cancel(), download.cancel()]);
		expect(answers.map((answer) => answer.isOk())).toEqual([true, true]);
		const elapsed = Math.round(performance.now() - started);
		const failed = await waiting;
		expect(failed.isErr() && failed.error.message).toContain('cancelled');
		expect((await download.releaseSource()).isOk()).toBe(true);
		expect(await readdir(opened.downloadsDir)).toEqual([]);
		expect(opened.commands.of('Browser.cancelDownload')).toHaveLength(1);
		console.log(`cancelled: confirmed in ${elapsed} ms, 1 cancel command, 0 files`);
	});

	test('reports an unconfirmed cancel after 1,500 ms and a lost download when the browser goes', async () => {
		const opened = await open();
		const { download, path } = await downloadOf(opened, '/slow');
		await vi.waitFor(async () => expect(await readdir(opened.downloadsDir)).toHaveLength(1));
		opened.commands.spy.mockImplementation((opts) =>
			opts.method === 'Browser.cancelDownload' ? new Promise(() => {}) : opened.commands.send(opts)
		);
		const started = performance.now();
		const cancelled = await download.cancel();
		const elapsed = Math.round(performance.now() - started);
		expect(cancelled.isErr() && cancelled.error.message).toContain('not confirmed');
		expect(elapsed).toBeGreaterThanOrEqual(1400);
		const waiting = path(NONE);
		await opened.chromium.connection.close('Browser went away.');
		const lost = await waiting;
		expect(lost.isErr() && lost.error.message).toContain('lost');
		expect((await download.cancel()).isOk()).toBe(true);
		expect((await download.releaseSource()).isOk()).toBe(true);
		expect(await readdir(opened.downloadsDir)).toEqual([]);
		console.log(`lost: unconfirmed cancel after ${elapsed} ms, then lost, 0 files`);
	});

	test('leaves an attached browser’s download behaviour alone', async () => {
		const { driver, commands } = await open({
			mode: { _tag: 'Attached', endpointLocal: 'Loopback', viewport: { width: 800, height: 600 } }
		});
		expect(driver.downloads._tag).toBe('Unsupported');
		expect(driver.capabilities.operations.reads.has('ReadDownloads')).toBe(false);
		expect(commands.of('Browser.setDownloadBehavior')).toHaveLength(0);
	});
});

describe('direct CDP chooser routes and cursor icon', () => {
	test('offers choosers of the main frame and a cross-origin frame only while demanded', async () => {
		const { tab, stack } = await preparedTab(await browser());
		const attached: string[] = [];
		tab.subscribeRoutes((route) => {
			attached.push(route.route._tag);
		});
		const owner = chooserOwner(chooserHost(tab, { _tag: 'LocalPath' }, NONE), { _tag: 'Standalone' });
		const loaded = vi.waitFor(() => expect(attached).toHaveLength(2));
		(await tab.call(tab.route, 'Page.navigate', { url: origin + '/files' })).unwrap();
		await loaded;
		const feature = owner.feature(1, tab.generation(), () => Result.ok());
		const offered: { multiplicity: string; accept: string }[] = [];
		feature.operations.subscribe(({ multiplicity, accept }) => offered.push({ multiplicity, accept }));
		(await feature.operations.intercept('On')).unwrap();

		async function click(y: number) {
			for (const type of ['mousePressed', 'mouseReleased']) {
				(
					await tab.call(tab.route, 'Input.dispatchMouseEvent', {
						type,
						x: 20,
						y,
						button: 'left',
						clickCount: 1
					})
				).unwrap();
			}
		}
		await vi.waitFor(async () => {
			await click(10);
			expect(offered.length).toBeGreaterThan(0);
		});
		expect(offered[0]).toEqual({ multiplicity: 'Single', accept: 'text/csv' });
		await vi.waitFor(async () => {
			await click(110);
			expect(offered.some(({ multiplicity }) => multiplicity === 'Multiple')).toBe(true);
		});
		(await feature.operations.intercept('Off')).unwrap();
		expect((await readCursorIcon(tab, { x: 20, y: 10 })).unwrap()).toBeTypeOf('string');
		expect((await stack.close()).isOk()).toBe(true);
		console.log(`choosers: main (Single, text/csv) + cross-origin frame (Multiple) offered`);
	});
});

// EDGE_CASE: The headless shell never keeps a back/forward cache; Chrome for Testing does.
const FULL_CHROMIUM = join(
	homedir(),
	'Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
);

describe('direct CDP navigation events', () => {
	test.skipIf(!existsSync(FULL_CHROMIUM))('a back/forward cache restore reports the document ready', async () => {
		const chromium = await launchTestBrowser([], FULL_CHROMIUM);
		onTestFinished(() => chromium.close());
		const { tab } = await preparedTab(chromium);
		const events: { readonly _tag: string; readonly loader?: string }[] = [];
		tab.navigation.subscribe((event) => events.push(event));
		function ready() {
			return events.reduce((count, { _tag }) => count + (_tag === 'Ready' ? 1 : 0), 0);
		}

		for (const [count, path] of ['/', '/files'].entries()) {
			(await tab.call(tab.route, 'Page.navigate', { url: origin + path })).unwrap();
			await vi.waitFor(() => expect(ready()).toBe(count + 1));
		}
		const history = (await tab.call(tab.route, 'Page.getNavigationHistory')).unwrap();
		const { back } = decodeHistory(history).unwrap();
		const started = performance.now();
		const entryId = back._tag === 'Present' ? back.value.id : unexpected();
		(await tab.call(tab.route, 'Page.navigateToHistoryEntry', { entryId })).unwrap();
		await vi.waitFor(() => expect(ready()).toBe(3));
		let committed: (typeof events)[number] | undefined;
		for (const event of events) {
			if (event._tag === 'Commit') {
				committed = event;
			}
		}
		expect(events.at(-1)).toEqual({ _tag: 'Ready', loader: committed?.loader });
		console.log(`bfcache: Ready for the restored document in ${Math.round(performance.now() - started)} ms`);
	});
});
