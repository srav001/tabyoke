import { createServer } from 'node:http';

import { Result } from 'better-result';
import { beforeAll, expect, onTestFinished, test, vi } from 'vite-plus/test';

import type { CdpConnection } from '../../src/cdp/connection.ts';
import { AX_TIMEOUT_MS, SCREENSHOT_TIMEOUT_MS } from '../../src/core/constants.ts';
import { NONE } from '../../src/core/driver-support.ts';
import { isString } from '../../src/core/guards.ts';
import { asSignal } from '../../src/core/signal.ts';
import type { WaitCancel } from '../../src/core/signal.ts';
import { launchTestBrowser } from '../fixtures/browser.ts';
import type { TestBrowser } from '../fixtures/browser.ts';
import { driverOptions, openDriver, sessionAt } from '../fixtures/cdp-driver.ts';
import { unexpected } from '../fixtures/core.ts';

let origin = '';
beforeAll(async () => {
	const server = createServer((_request, response) => response.end('<h1>page</h1>'));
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

test.each(['Full', 'Clip'] as const)('a %s screenshot that never answers fails at the deadline', async (kind) => {
	const chromium = await launchTestBrowser();
	onTestFinished(() => chromium.close());
	const { selection } = await openDriver(driverOptions(chromium, origin + '/'));
	const current = selection();
	if (current._tag !== 'Selected') {
		return unexpected();
	}
	const { driver } = (await current.acquire(new AbortController().signal)).unwrap();
	const real = AbortSignal.timeout.bind(AbortSignal);
	const spy = vi
		.spyOn(AbortSignal, 'timeout')
		.mockImplementation((ms) => real(ms === SCREENSHOT_TIMEOUT_MS ? 500 : ms));
	onTestFinished(() => spy.mockRestore());
	const session = await sessionAt(chromium, origin + '/');
	// EDGE_CASE: A renderer whose main thread is busy answers no screenshot until it is free.
	await session.value('setTimeout(() => { const end = Date.now() + 4000; while (Date.now() < end) {} })');
	const started = performance.now();
	const shot = await driver.image(
		kind === 'Full' ? NONE : { _tag: 'Clip', rect: { x: 0, y: 0, width: 100, height: 100 } },
		NONE
	);
	const waited = Math.round(performance.now() - started);
	console.log(`screenshot ${kind}: ${shot.isErr() ? shot.error.message : 'returned an image'} after ${waited} ms`);
	expect(shot.isErr() && shot.error.message).toBe('page.screenshot: Timeout 60000ms exceeded.');
	expect(waited).toBeLessThan(2500);
});

function lateConnection({ connection }: TestBrowser) {
	const held = new Map<string, number>();
	const sent: string[] = [];
	const late: CdpConnection = {
		...connection,
		async send(opts) {
			sent.push(opts.method);
			const ms = held.get(opts.method);
			if (ms === undefined) {
				return connection.send(opts);
			}
			const expression = `new Promise((done) => setTimeout(done, ${ms}))`;
			const params = { expression, awaitPromise: true };
			const reply = await connection.send({ ...opts, method: 'Runtime.evaluate', params });
			const real =
				opts.method === 'Accessibility.getFullAXTree' ? Result.ok({ nodes: [] }) : await connection.send(opts);
			return reply.andThen(() => real);
		}
	};
	return { late, held, sent };
}

async function lateAccessibility() {
	const chromium = await launchTestBrowser();
	onTestFinished(() => chromium.close());
	const connection = lateConnection(chromium);
	const { selection } = await openDriver(driverOptions(chromium, origin + '/', { connection: connection.late }));
	const current = selection();
	if (current._tag !== 'Selected') {
		return unexpected();
	}
	const { driver } = (await current.acquire(new AbortController().signal)).unwrap();
	const { accessibility } = driver;
	if (accessibility._tag !== 'Available') {
		return unexpected();
	}
	const session = await sessionAt(chromium, origin + '/');
	await vi.waitFor(() => expect(chromium.connection.inFlightCount()).toBe(0), { timeout: 5000, interval: 10 });
	return {
		...connection,
		driver,
		session,
		selection,
		capture: (cancel: WaitCancel) => accessibility.operations.capture({ _tag: 'Main' }, cancel),
		tracked: () => chromium.connection.inFlightCount()
	};
}

function pause(ms: number) {
	return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

test.each([
	['the capture deadline', 3000, 'Unavailable'],
	['a caller cancel at the deadline, as the page controller sends', 7000, 'Aborted']
] as const)(
	'an accessibility tree that outlives %s stays tracked until Chromium answers',
	async (kind, ms, answer) => {
		const page = await lateAccessibility();
		page.held.set('Accessibility.getFullAXTree', ms);
		const caller = new AbortController();
		const timer =
			answer === 'Aborted' ? setTimeout(() => caller.abort('Capture deadline.'), AX_TIMEOUT_MS) : undefined;
		onTestFinished(() => clearTimeout(timer));
		const started = performance.now();
		const result = await page.capture(asSignal(caller.signal));
		const waited = Math.round(performance.now() - started);
		const atAnswer = page.tracked();
		await pause(ms - 300 - waited);
		const beforeReply = page.tracked();
		await vi.waitFor(() => expect(page.tracked()).toBe(0), { timeout: 3000, interval: 10 });
		const drained = Math.round(performance.now() - started);
		console.log(`${kind}: answered at ${waited} ms, tracked ${atAnswer} then ${beforeReply}, 0 at ${drained} ms`);
		expect(result.isOk() ? result.value._tag : result.error._tag).toBe(answer);
		expect(waited).toBeGreaterThanOrEqual(AX_TIMEOUT_MS - 20);
		expect(waited).toBeLessThan(ms - 300);
		expect([atAnswer, beforeReply]).toEqual([1, 1]);
		expect(drained).toBeGreaterThanOrEqual(ms - 20);
		expect(page.sent).not.toContain('Page.stopLoading');
		expect(page.selection()._tag).toBe('Selected');
		expect(await page.session.value('1')).toBe(1);
	},
	20_000
);

test('a capture that ran out of time or was cancelled asks for no accessibility trees', async () => {
	const page = await lateAccessibility();
	page.held.set('Page.getFrameTree', 2500);
	const result = await page.capture(NONE);
	const trackedAtAnswer = page.tracked();
	await vi.waitFor(() => expect(page.tracked()).toBe(0), { timeout: 3000, interval: 10 });
	const trees = () =>
		page.sent.reduce((count, method) => count + (method === 'Accessibility.getFullAXTree' ? 1 : 0), 0);
	const before = page.sent.length;
	const cancelled = await page.capture(asSignal(AbortSignal.abort('Stop.')));
	console.log(`late frame tree: tracked ${trackedAtAnswer}, ${trees()} AX requests`);
	expect(result.isOk() && result.value._tag).toBe('Unavailable');
	expect(trackedAtAnswer).toBe(1);
	expect(trees()).toBe(0);
	expect(cancelled.isErr() && cancelled.error._tag).toBe('Aborted');
	expect(page.sent.length).toBe(before);
});

test('the accessibility fallback of a heavy page returns its items', async () => {
	const chromium = await launchTestBrowser();
	onTestFinished(() => chromium.close());
	const { selection } = await openDriver(driverOptions(chromium, origin + '/'));
	const current = selection();
	if (current._tag !== 'Selected') {
		return unexpected();
	}
	const { driver } = (await current.acquire(new AbortController().signal)).unwrap();
	if (driver.accessibility._tag !== 'Available') {
		return unexpected();
	}
	const session = await sessionAt(chromium, origin + '/');
	await session.value(`document.body.innerHTML = '<button>Buy</button>'.repeat(600)`);
	const started = performance.now();
	const result = (await driver.accessibility.operations.capture({ _tag: 'Main' }, NONE)).unwrap();
	console.log(`600 buttons: ${result._tag} after ${Math.round(performance.now() - started)} ms`);
	expect(result._tag === 'Captured' && [result.items.length, result.truncated]).toEqual([240, true]);
});

test.each([
	['Page.captureScreenshot', 'Full', 1],
	['Page.getLayoutMetrics', 'Clip', 0]
] as const)(
	'a screenshot held in %s past its deadline stays tracked until Chromium answers',
	async (method, kind, shots) => {
		const page = await lateAccessibility();
		page.held.set(method, 3000);
		const real = AbortSignal.timeout.bind(AbortSignal);
		const spy = vi
			.spyOn(AbortSignal, 'timeout')
			.mockImplementation((ms) => real(ms === SCREENSHOT_TIMEOUT_MS ? 500 : ms));
		onTestFinished(() => spy.mockRestore());
		const started = performance.now();
		const result = await page.driver.image(
			kind === 'Full' ? NONE : { _tag: 'Clip', rect: { x: 0, y: 0, width: 100, height: 100 } },
			NONE
		);
		const waited = Math.round(performance.now() - started);
		const atAnswer = page.tracked();
		await vi.waitFor(() => expect(page.tracked()).toBe(0), { timeout: 4000, interval: 10 });
		const drained = Math.round(performance.now() - started);
		console.log(`${method}: answered at ${waited} ms, tracked ${atAnswer}, 0 at ${drained} ms`);
		expect(result.isErr() && result.error.message).toBe('page.screenshot: Timeout 60000ms exceeded.');
		expect(waited).toBeLessThan(2500);
		expect(atAnswer).toBe(1);
		expect(drained).toBeGreaterThanOrEqual(2900);
		expect(page.sent.filter((sent) => sent === 'Page.captureScreenshot')).toHaveLength(shots);
		expect(page.selection()._tag).toBe('Selected');
	}
);
