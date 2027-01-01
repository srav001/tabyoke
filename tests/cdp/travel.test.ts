import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Result } from 'better-result';
import { beforeAll, describe, expect, onTestFinished, test, vi } from 'vite-plus/test';

import { decodeSession, decodeTargetId } from '../../src/cdp/protocol.ts';
import { prepareTab } from '../../src/cdp/tab.ts';
import type { Tab } from '../../src/cdp/tab.ts';
import { prepareTravel, travel, travelTab, watchedLoad } from '../../src/cdp/travel.ts';
import type { TravelTab } from '../../src/cdp/travel.ts';
import { createCleanupStack } from '../../src/core/cleanup.ts';
import { NAVIGATION_RESPONSE_TIMEOUT_MS } from '../../src/core/constants.ts';
import { NONE } from '../../src/core/driver-support.ts';
import type { DispatchPermit, TravelResult } from '../../src/core/driver.ts';
import type { DriverError } from '../../src/core/errors.ts';
import { pageChangedError } from '../../src/core/errors.ts';
import { isString } from '../../src/core/guards.ts';
import type { PhysicalTravelIntent } from '../../src/core/page.ts';
import { asSignal } from '../../src/core/signal.ts';
import type { WaitCancel } from '../../src/core/signal.ts';
import { nativeInitScript } from '../../src/generated/injected-sources.ts';
import { launchTestBrowser } from '../fixtures/browser.ts';
import { fixtureDocument, unexpected } from '../fixtures/core.ts';

const PAGE = '<!doctype html><title>Page</title><a id="hash" href="#part">part</a><p id="part">Part</p>';

const held = new Set<() => void>();
const requested: string[] = [];
const holding = new Set<string>();
let flakyServed = false;
function routes(request: IncomingMessage, response: ServerResponse) {
	const path = request.url ?? '/';
	requested.push(path);
	function html(body: string) {
		response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end(body);
	}
	if (path === '/download') {
		response
			.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment' })
			.end('file');
	} else if (path === '/empty') {
		response.writeHead(204).end();
	} else if (path === '/flaky') {
		// EDGE_CASE: Chromium reports a 204 navigation as ERR_ABORTED.
		if (flakyServed) {
			response.writeHead(204).end();
		} else {
			flakyServed = true;
			html(PAGE);
		}
	} else if (path === '/stall') {
		// EDGE_CASE: A parser-blocking script that never answers commits the document without DOMContentLoaded.
		html('<!doctype html><title>Stall</title><script src="/never"></script>');
	} else if (path === '/never') {
		held.add(() => response.end());
	} else if (path.startsWith('/framed?')) {
		html(
			`<!doctype html><title>Framed</title><iframe src="${new URL(path, origin).searchParams.get('child')}"></iframe>`
		);
	} else if (path === '/hop') {
		html('<!doctype html><title>Hop</title><script>location.replace("/a")</script>');
	} else if (path === '/hop-twice') {
		html('<!doctype html><title>Hop</title><script>location.replace("/hop")</script>');
	} else if (path === '/hop-renamed') {
		html('<!doctype html><script>location.replace("/a"); history.replaceState(null, "", "/renamed")</script>');
	} else if (path === '/hop-held') {
		html('<!doctype html><title>Hop</title><script>location.replace("/held")</script>');
	} else if (path.startsWith('/hop-dead?')) {
		const port = new URL(path, origin).searchParams.get('port');
		html(`<!doctype html><title>Hop</title><script>location.replace("http://127.0.0.1:${port}/sso")</script>`);
	} else if (path === '/hop-download') {
		html('<!doctype html><title>Get</title><script>location.replace("/download")</script><p>Starting</p>');
	} else if (path === '/hop-on-return') {
		html(
			'<!doctype html><script>if (sessionStorage.seen) location.replace("/a"); sessionStorage.seen = 1</script>'
		);
	} else if (path === '/missing') {
		// EDGE_CASE: A static host's 404 page sends the path to the app root, which writes it back (spa-github-pages).
		response
			.writeHead(404, { 'Content-Type': 'text/html' })
			.end('<!doctype html><script>location.replace("/?/a")</script>');
	} else if (path === '/?/a') {
		html(PAGE + '<script>history.replaceState(null, "", "/a")</script>');
	} else if (path === '/held' || holding.has(path)) {
		held.add(() => html(PAGE));
	} else {
		html(PAGE);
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
		held.clear();
		holding.clear();
		server.closeAllConnections();
		server.close();
	};
});

function release() {
	for (const answer of held) {
		answer();
	}
	held.clear();
}

async function freePort() {
	const probe = createServer();
	await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
	const address = probe.address();
	await new Promise((resolve) => probe.close(resolve));
	return address === null || isString(address) ? unexpected() : address.port;
}

async function open(args: readonly string[] = []) {
	const chromium = await launchTestBrowser(args);
	onTestFinished(() => chromium.close());
	const { targetId } = decodeTargetId(await chromium.call('Target.createTarget', { url: 'about:blank' })).unwrap();
	const attached = await chromium.call('Target.attachToTarget', { targetId, flatten: true });
	const { sessionId } = decodeSession(attached).unwrap();
	const stack = createCleanupStack({ _tag: 'StderrOnly' });
	onTestFinished(async () => {
		await stack.close();
	});
	let generations = 0;
	const tab: Tab = (
		await prepareTab({
			connection: chromium.connection,
			targetId,
			sessionId,
			viewport: { width: 800, height: 600 },
			initSource: nativeInitScript,
			sourceRevision: () => 0,
			hooks: {
				nextGeneration: () => fixtureDocument(++generations).generation,
				commit: () => {},
				crashed: () => {},
				diagnostic: () => {},
				dialog: () => {}
			},
			stack,
			cancel: NONE
		})
	).unwrap();
	const sent: string[] = [];
	const inner = travelTab(tab, (method, params) => tab.call(tab.route, method, params));
	const page: TravelTab = {
		...inner,
		send(method, params) {
			sent.push(method);
			return inner.send(method, params);
		}
	};
	let arrivals = 0;
	function read<A>(cancel: WaitCancel, work: (cancel: WaitCancel) => Promise<Result<A, DriverError>>) {
		return work(cancel);
	}

	async function run(
		intent: PhysicalTravelIntent,
		{ changed = false, signal = new AbortController().signal }: { changed?: boolean; signal?: AbortSignal } = {}
	) {
		const destination = (await prepareTravel(page, intent, read, signal)).unwrap();
		// SAFETY: Travel reads only the signal.
		const permit = { signal } as DispatchPermit;
		return travel(page, destination, permit, () => {
			if (changed) {
				return Result.err(pageChangedError());
			}
			arrivals += 1;
			return Result.ok({ _tag: 'Native', selectionId: arrivals } satisfies TravelResult['arrival']);
		});
	}
	function go(path: string, options?: Parameters<typeof run>[1]) {
		return run({ _tag: 'Address', url: origin + path, document: 'MayReuse' }, options);
	}
	async function evaluate(expression: string) {
		const world = (await tab.world(tab.mainFrame, asSignal(AbortSignal.timeout(5000)))).unwrap();
		return (await tab.evaluate(world, expression)).unwrap();
	}
	function navigations() {
		return sent.filter((method) => method !== 'Page.getNavigationHistory');
	}
	return { tab, run, go, evaluate, sent, navigations, arrivals: () => arrivals, generations: () => generations };
}

function failure(api: string, detail: string, log = 'waiting for navigation') {
	return `page.${api}: ${detail}\nCall log:\n  - ${log} until "domcontentloaded"\n`;
}
function gotoFailure(url: string, detail: string) {
	return failure(
		'goto',
		detail.startsWith('net::') ? `${detail} at ${url}` : detail,
		`navigating to "${url}", waiting`
	);
}

function shortenResponseLimit(ms: number) {
	const real = globalThis.setTimeout;
	function shortened(handler: () => void, delay = 0) {
		return real(handler, delay === NAVIGATION_RESPONSE_TIMEOUT_MS ? ms : delay);
	}
	// SAFETY: The real timer, with only the delay changed.
	const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(shortened as typeof setTimeout);
	onTestFinished(() => spy.mockRestore());
}

function moved(selectionId: number) {
	return { movement: 'moved', arrival: { _tag: 'Native', selectionId } };
}

const BACK = { _tag: 'History', direction: 'back' } as const;
const FORWARD = { _tag: 'History', direction: 'forward' } as const;
const RELOAD = { _tag: 'Reload' } as const;

describe('cdp-navigation-arrival-matrix', () => {
	test('loader, hash, same-URL reload and history each arrive once with one send', async () => {
		const browser = await open();
		const first = browser.generations();

		expect((await browser.go('/a')).unwrap()).toEqual(moved(1));
		expect(browser.tab.publication.get().url).toBe(origin + '/a');
		expect(await browser.evaluate('document.readyState')).not.toBe('loading');
		expect(browser.generations()).toBe(first + 1);

		expect((await browser.go('/a#part')).unwrap()).toEqual(moved(2));
		expect(browser.tab.publication.get().url).toBe(origin + '/a#part');
		expect(browser.generations()).toBe(first + 1);

		expect((await browser.run(BACK)).unwrap()).toEqual(moved(3));
		expect(browser.tab.publication.get().url).toBe(origin + '/a');
		expect((await browser.run(FORWARD)).unwrap()).toEqual(moved(4));
		expect(browser.generations()).toBe(first + 1);

		const loader = browser.tab.loader();
		expect((await browser.run(RELOAD)).unwrap()).toEqual(moved(5));
		expect(browser.tab.loader()).not.toBe(loader);
		expect(browser.generations()).toBe(first + 2);

		await browser.evaluate("history.pushState(null, '', location.href)");
		expect((await browser.run(BACK)).unwrap()).toEqual(moved(6));
		expect(browser.generations()).toBe(first + 2);

		expect((await browser.go('/b')).unwrap()).toEqual(moved(7));
		expect((await browser.run(BACK)).unwrap()).toEqual(moved(8));
		expect(browser.tab.publication.get().url).toBe(origin + '/a#part');

		expect(browser.navigations()).toEqual([
			'Page.navigate',
			'Page.navigate',
			'Page.navigateToHistoryEntry',
			'Page.navigateToHistoryEntry',
			'Page.reload',
			'Page.navigateToHistoryEntry',
			'Page.navigate',
			'Page.navigateToHistoryEntry'
		]);
	});

	test('a document that replaces itself while loading arrives at the page it sends to', async () => {
		const browser = await open();
		const paths = ['/hop', '/hop-twice', '/missing', '/hop-renamed'];
		for (const [index, path] of paths.entries()) {
			expect((await browser.go(path)).unwrap()).toEqual(moved(index + 1));
			expect(browser.tab.publication.get().url).toBe(origin + '/a');
		}
		expect(browser.navigations()).toEqual(paths.map(() => 'Page.navigate'));
	});

	test('a document whose own redirect fails, as into a download, arrives where it is', async () => {
		const browser = await open();
		expect((await browser.go('/hop-download')).unwrap()).toEqual(moved(1));
		expect(browser.tab.publication.get().url).toBe(origin + '/hop-download');
	});

	test('a document whose own redirect cannot connect rejects with the net error', async () => {
		const path = `/hop-dead?port=${await freePort()}`;
		const browser = await open();
		const failed = await browser.go(path);
		expect(Result.isError(failed) && failed.error.cause.message).toBe(
			gotoFailure(origin + path, 'net::ERR_CONNECTION_REFUSED')
		);
	});

	test('a document whose own redirect is stopped arrives where it is, without waiting out the limit', async () => {
		const browser = await open();
		const stop = new AbortController();
		const later = setTimeout(() => stop.abort('stopped'), 500);
		onTestFinished(() => {
			clearTimeout(later);
			release();
		});
		const from = performance.now();
		expect((await browser.go('/hop-held', { signal: stop.signal })).unwrap()).toEqual(moved(1));
		const ms = performance.now() - from;
		expect(ms).toBeGreaterThanOrEqual(490);
		expect(ms).toBeLessThan(5_000);
		expect(browser.tab.publication.get().url).toBe(origin + '/hop-held');
	});

	test('back to a document that redirects on return arrives at the page it sends to', async () => {
		const browser = await open();
		(await browser.go('/hop-on-return')).unwrap();
		(await browser.go('/b')).unwrap();
		expect((await browser.run(BACK)).unwrap()).toEqual(moved(3));
		expect(browser.tab.publication.get().url).toBe(origin + '/a');
	});

	test('back to a document whose request fails rejects at once with the net error', async () => {
		flakyServed = false;
		const browser = await open();
		(await browser.go('/flaky')).unwrap();
		(await browser.go('/b')).unwrap();

		const started = performance.now();
		const failed = await browser.run(BACK);
		const elapsed = performance.now() - started;
		expect(Result.isError(failed) && failed.error).toMatchObject({
			cause: { message: failure('goBack', 'net::ERR_ABORTED; maybe frame was detached?') },
			disposition: { _tag: 'Applied' }
		});
		expect(elapsed).toBeLessThan(100);
		expect(browser.tab.publication.get().url).toBe(origin + '/b');
		expect(browser.navigations()).toEqual(['Page.navigate', 'Page.navigate', 'Page.navigateToHistoryEntry']);
	});

	test('a download fails as goto does in the reference harness and a missing history entry is refused without a navigation', async () => {
		const browser = await open();
		(await browser.go('/a')).unwrap();
		const generation = browser.generations();

		const download = await browser.go('/download');
		expect(Result.isError(download) && download.error).toMatchObject({
			cause: { _tag: 'Refused', message: gotoFailure(origin + '/download', 'Download is starting') },
			disposition: { _tag: 'Applied' }
		});
		expect(browser.generations()).toBe(generation);
		expect(browser.tab.publication.get().url).toBe(origin + '/a');

		await expect(browser.run(FORWARD)).rejects.toThrow('The browser has no observable forward history entry.');
		expect(browser.navigations()).toEqual(['Page.navigate', 'Page.navigate']);
	});

	test('ERR_ABORTED without proof and a changed visit produce 0 arrivals', async () => {
		const browser = await open();
		(await browser.go('/a')).unwrap();

		const aborted = await browser.go('/empty');
		expect(Result.isError(aborted) && aborted.error.cause.message).toBe(
			gotoFailure(origin + '/empty', 'net::ERR_ABORTED')
		);
		const changed = await browser.go('/b', { changed: true });
		expect(Result.isError(changed) && changed.error.cause._tag).toBe('PageChanged');
		expect(browser.arrivals()).toBe(1);
		expect(browser.navigations()).toEqual(['Page.navigate', 'Page.navigate', 'Page.navigate']);
	});

	test('an unrelated frame loader and download do not count as the arrival', async () => {
		const browser = await open();
		(await browser.go('/a')).unwrap();
		// EDGE_CASE: Chromium queues evaluations while a navigation is pending.
		await browser.evaluate(`
			setTimeout(() => {
				const frame = document.body.appendChild(document.createElement('iframe'));
				frame.addEventListener('load', () => fetch('/loaded'));
				frame.src = '/b';
				document.body.appendChild(document.createElement('iframe')).src = '/download';
			}, 200);
		`);
		requested.length = 0;
		let settled = false;
		const pending = browser.go('/held').then((result) => {
			settled = true;
			return result;
		});
		await expect.poll(() => requested).toEqual(expect.arrayContaining(['/download', '/loaded']));
		expect(settled).toBe(false);
		expect(browser.arrivals()).toBe(1);
		release();
		expect((await pending).unwrap()).toEqual(moved(2));
		expect(browser.tab.publication.get().url).toBe(origin + '/held');
	});

	test.each([
		[
			'a new document in it',
			[],
			'127.0.0.1',
			"frame.contentWindow.location.assign('/two')",
			"frame.contentWindow.location.pathname === '/one'"
		],
		[
			'a pushState in it',
			[],
			'127.0.0.1',
			"frame.contentWindow.history.pushState(null, '', '/two')",
			"frame.contentWindow.location.pathname === '/one'"
		],
		[
			'a new document in a cross-site one',
			['--site-per-process'],
			'localhost',
			"window.loads = 0; frame.onload = () => loads++; frame.src = frame.src + '?two'",
			'loads === 2'
		]
	] as const)(
		'back and forward over an iframe entry (%s) move at once and keep the main document',
		async (_, args, host, move, wentBack) => {
			const browser = await open(args);
			const child = origin.replace('127.0.0.1', host) + '/one';
			const url = `${origin}/framed?child=${encodeURIComponent(child)}`;
			(await browser.run({ _tag: 'Address', url, document: 'MayReuse' })).unwrap();
			await expect.poll(() => browser.evaluate('document.readyState')).toBe('complete');
			async function index() {
				const history = await browser.tab.call(browser.tab.route, 'Page.getNavigationHistory', {});
				return Number(history.unwrap().currentIndex);
			}
			const before = await index();
			await browser.evaluate(`const frame = document.querySelector('iframe'); ${move}`);
			await expect.poll(index).toBe(before + 1);
			const loader = browser.tab.loader();
			const generation = browser.generations();

			const backFrom = performance.now();
			expect((await browser.run(BACK)).unwrap()).toEqual(moved(2));
			const back = performance.now() - backFrom;
			expect(await index()).toBe(before);
			// EDGE_CASE: Chromium drops a forward sent while the frame is still going back.
			await expect.poll(() => browser.evaluate(wentBack)).toBe(true);
			const forwardFrom = performance.now();
			expect((await browser.run(FORWARD)).unwrap()).toEqual(moved(3));
			const forward = performance.now() - forwardFrom;
			expect(await index()).toBe(before + 1);

			expect(back).toBeLessThan(1_000);
			expect(forward).toBeLessThan(1_000);
			expect(browser.tab.loader()).toBe(loader);
			expect(browser.generations()).toBe(generation);
			expect(browser.tab.publication.get().url).toBe(url);
			expect(browser.navigations()).toEqual([
				'Page.navigate',
				'Page.navigateToHistoryEntry',
				'Page.navigateToHistoryEntry'
			]);
			console.log(`cdp iframe entry, ${_}: back ${back.toFixed(0)} ms, forward ${forward.toFixed(0)} ms`);
		},
		40_000
	);

	test.each(['/stall', '/held'])(
		'a %s that has not arrived in 30 s fails as goto does in the reference harness and keeps loading',
		async (path) => {
			const browser = await open();
			(await browser.go('/a')).unwrap();
			shortenResponseLimit(500);

			const started = performance.now();
			const late = await browser.go(path);
			const elapsed = performance.now() - started;
			expect(Result.isError(late) && late.error).toMatchObject({
				cause: { _tag: 'Refused', message: gotoFailure(origin + path, 'Timeout 30000ms exceeded.') },
				disposition: { _tag: 'Applied' }
			});
			expect(elapsed).toBeGreaterThanOrEqual(490);
			expect(elapsed).toBeLessThan(1_500);
			expect(browser.arrivals()).toBe(1);
			expect(browser.navigations()).toEqual(['Page.navigate', 'Page.navigate']);
			release();
			await expect.poll(() => browser.tab.publication.get().url).toBe(origin + path);
			console.log(`cdp goto ${path}: failed after ${elapsed.toFixed(0)} ms, then arrived`);
		}
	);

	test.each([
		['reload', RELOAD, 'reload', '/b'],
		['back', BACK, 'goBack', '/a'],
		['forward', FORWARD, 'goForward', '/b']
	] as const)(
		'a %s that has no response in 30 s fails as the reference harness does and keeps loading',
		async (_, intent, api, path) => {
			const browser = await open();
			(await browser.go('/a')).unwrap();
			(await browser.go('/b')).unwrap();
			if (api === 'goForward') {
				(await browser.run(BACK)).unwrap();
			}
			const { length } = browser.sent;
			holding.add(path);
			onTestFinished(() => holding.clear());
			requested.length = 0;
			shortenResponseLimit(500);

			const late = await browser.run(intent);
			expect(Result.isError(late) && late.error).toMatchObject({
				cause: { _tag: 'Refused', message: failure(api, 'Timeout 30000ms exceeded.') },
				disposition: { _tag: 'Applied' }
			});
			expect(browser.sent.slice(length)).not.toContain('Page.stopLoading');
			await expect.poll(() => requested).toEqual([path]);
			const loader = browser.tab.loader();
			release();
			await expect.poll(() => browser.tab.loader()).not.toBe(loader);
			await expect.poll(() => browser.tab.publication.get().url).toBe(origin + path);
		}
	);

	function watched(url: string): PhysicalTravelIntent {
		return { _tag: 'Watched', load: { _tag: 'Address', url, document: 'MayReuse' }, url };
	}

	test('a watched load tries the address again every second until the app answers', async () => {
		const port = await freePort();
		const browser = await open();
		const server = createServer(routes);
		onTestFinished(() => {
			server.closeAllConnections();
			server.close();
		});
		const later = setTimeout(() => server.listen(port, '127.0.0.1'), 1_500);
		onTestFinished(() => clearTimeout(later));

		const started = performance.now();
		const moved = await browser.run(watched(`http://127.0.0.1:${port}/a`));
		const elapsed = performance.now() - started;
		expect(moved.unwrap().movement).toBe('moved');
		expect(browser.tab.publication.get().url).toBe(`http://127.0.0.1:${port}/a`);
		expect(browser.navigations()).toEqual(['Page.navigate', 'Page.navigate', 'Page.navigate']);
		expect(elapsed).toBeGreaterThanOrEqual(2_000);
		expect(elapsed).toBeLessThan(4_000);
	});

	test('a watched load that its caller leaves answers with the load error', async () => {
		const port = await freePort();
		const browser = await open();
		const leave = new AbortController();
		const later = setTimeout(() => leave.abort('taken over'), 1_500);
		onTestFinished(() => clearTimeout(later));

		const failed = await browser.run(watched(`http://127.0.0.1:${port}/a`), { signal: leave.signal });
		expect(Result.isError(failed) && failed.error.cause.message).toBe(
			gotoFailure(`http://127.0.0.1:${port}/a`, 'net::ERR_CONNECTION_REFUSED')
		);
		expect(browser.navigations()).toEqual(['Page.navigate', 'Page.navigate']);
	});

	test('a watched load does not retry an aborted navigation', async () => {
		const browser = await open();
		(await browser.go('/a')).unwrap();
		const aborted = await browser.run(watched(origin + '/empty'));
		expect(Result.isError(aborted) && aborted.error.cause.message).toBe(
			gotoFailure(origin + '/empty', 'net::ERR_ABORTED')
		);
		expect(browser.navigations()).toEqual(['Page.navigate', 'Page.navigate']);
	});
});

test('a watched load gives up 190 s after it started, however long one attempt takes', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const stops: AbortSignal[] = [];
	const settled = vi.fn();
	function load(stop: AbortSignal) {
		stops.push(stop);
		return new Promise<never>(() => {});
	}
	const errors = { cause: (error: DriverError) => error, refused: (error: DriverError) => error };
	void watchedLoad(load, load, new AbortController().signal, errors).then(settled);
	await vi.advanceTimersByTimeAsync(189_999);
	expect(settled).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(settled.mock.calls[0]?.[0]).toMatchObject({ error: { message: 'The app did not answer.' } });
	expect(stops.map((stop) => stop.aborted)).toEqual([true]);
});
