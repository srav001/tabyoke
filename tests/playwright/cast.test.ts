import type { ServerResponse } from 'node:http';

import type { Browser, CDPSession, Page } from 'playwright-core';
import { beforeAll, expect, it, onTestFinished, vi } from 'vite-plus/test';

import type { RawCastFrame } from '../../src/core/cast.ts';
import type { AcquiredBrowser, WriteTarget } from '../../src/core/driver.ts';
import { awaitBounded } from '../../src/core/signal.ts';
import { playwrightDriverSource } from '../../src/playwright/index.ts';
import type { PlaywrightTarget } from '../../src/playwright/index.ts';
import { createSession } from '../../src/session.ts';
import { HEADLESS_SHELL } from '../fixtures/browser.ts';
import { unexpected } from '../fixtures/core.ts';
import {
	acquire,
	inspectSessions,
	launchFixtureChromium,
	startFixtureServer,
	writeTarget
} from '../fixtures/playwright.ts';

const ANIMATED = `<!doctype html><h1>0</h1><script>let n = 0;
(function draw() { document.querySelector('h1').textContent = ++n; requestAnimationFrame(draw) })()</script>`;

let browser: Browser;
let url = '';
// EDGE_CASE: A command the renderer holds never settles here.
const HELD_BOUND_MS = 1_000;
const held: ServerResponse[] = [];
const ALERT = `<!doctype html><script>setTimeout(() => alert('held'), 100)</script>`;

beforeAll(async () => {
	const server = await startFixtureServer((request, response) => {
		response.setHeader('Content-Type', 'text/html');
		if (request.url === '/slow') {
			held.push(response);
			return;
		}
		response.end(request.url === '/alert' ? ALERT : ANIMATED);
	});
	url = server.url;
	browser = await launchFixtureChromium();
	return async () => {
		await browser.close();
		for (const response of held) {
			response.end();
		}
		await server.close();
	};
});

async function castTarget(kind: Exclude<PlaywrightTarget['_tag'], 'Browser'>) {
	const context = await browser.newContext();
	onTestFinished(() => context.close());
	const caller = kind === 'Page' ? await context.newPage() : undefined;
	const calls: string[] = [];
	const refused = new Set<string>();
	let sessions = 0;
	function record(session: CDPSession) {
		sessions += 1;
		const send = session.send.bind(session);
		session.send = (method, params) => {
			calls.push(method);
			return refused.has(method) ? Promise.reject(new Error(`${method} refused`)) : send(method, params);
		};
		const detach = session.detach.bind(session);
		session.detach = () => {
			calls.push('detach');
			return detach();
		};
	}
	inspectSessions(context, record);
	const acquired: AcquiredBrowser = await acquire(
		caller === undefined ? { _tag: 'Context', context } : { _tag: 'Page', page: caller }
	);
	onTestFinished(async () => {
		await acquired.close();
	});
	const page = caller ?? context.pages()[0]!;
	await page.goto(url);
	const target = await writeTarget(acquired);
	return { acquired, page, target, calls, refused, sessions: () => sessions };
}

async function startCast(target: WriteTarget, pacing: 'Streamed' | 'RecorderOnly') {
	const feature = target.lease.driver.screencast;
	if (feature._tag !== 'Available') {
		return unexpected();
	}
	const frames: RawCastFrame[] = [];
	const attempt = (
		await feature.operations.startCast({
			attemptId: 1,
			source: {
				_tag: 'Selected',
				generation: target.document.generation,
				profile: { _tag: 'Capped', width: 640, height: 400 },
				key: 'cast'
			},
			pacing,
			callbacks: { onFrame: (_id, frame) => frames.push(frame) },
			signal: new AbortController().signal
		})
	).unwrap();
	return { attempt, frames };
}

function count(calls: readonly string[], method: string) {
	return calls.reduce((total, call) => total + (call === method ? 1 : 0), 0);
}

async function crash(page: Page) {
	const session = await page.context().newCDPSession(page);
	const crashed = new Promise((resolve) => page.once('crash', resolve));
	void session.send('Page.crash').catch(() => {});
	await crashed;
}

it.each(['Streamed', 'RecorderOnly'] as const)(
	'casts a real page with %s pacing, acks every frame and joins one stop',
	async (pacing) => {
		const { target, calls, sessions } = await castTarget('Context');
		const opened = sessions();
		const { attempt, frames } = await startCast(target, pacing);
		await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(5), { timeout: 5_000 });
		expect((await attempt.requestFlush()).isOk()).toBe(true);
		const [first, second] = await Promise.all([attempt.stop(), attempt.stop()]);
		expect([first.isOk(), second === first, (await attempt.done) === first]).toEqual([true, true, true]);
		const published = frames.length;
		const acks = count(calls, 'Page.screencastFrameAck');
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(frames.length).toBe(published);
		expect(acks).toBeGreaterThanOrEqual(published);
		expect(count(calls, 'Page.screencastFrameAck')).toBe(acks);
		expect([count(calls, 'Page.stopScreencast'), count(calls, 'detach'), sessions() - opened]).toEqual([1, 0, 0]);
		expect(frames[0]?.bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
	}
);

it('stops a cast whose page closed with success', async () => {
	const { page, target } = await castTarget('Context');
	const { attempt, frames } = await startCast(target, 'Streamed');
	await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
	await page.close();
	const stopped = await attempt.stop();
	expect(stopped.isErr() ? stopped.error.message : 'Ok').toBe('Ok');
});

it('leaves a caller-owned page open and usable after its cast', async () => {
	const { acquired, page, target } = await castTarget('Page');
	const { attempt, frames } = await startCast(target, 'Streamed');
	await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(3), { timeout: 5_000 });
	expect((await attempt.stop()).isOk()).toBe(true);
	expect((await acquired.close()).isOk()).toBe(true);
	expect(page.isClosed()).toBe(false);
	expect(await page.locator('h1').count()).toBe(1);
});

it('reports a stop refused by a live page', async () => {
	const { target, refused } = await castTarget('Context');
	const { attempt, frames } = await startCast(target, 'Streamed');
	await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
	refused.add('Page.stopScreencast');
	const stopped = await attempt.stop();
	expect(stopped.isErr() ? stopped.error._tag : 'Ok').toBe('CleanupFailed');
});

it('stops a cast on a crashed caller-owned page', async () => {
	const { page, target } = await castTarget('Page');
	const { attempt, frames } = await startCast(target, 'Streamed');
	await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
	await crash(page);
	const outcome = await awaitBounded(attempt.stop(), 2_000);
	expect(outcome._tag === 'Settled' && outcome.value.isOk()).toBe(true);
	expect(page.isClosed()).toBe(false);
});

it('publishes frames to the session recorder and viewer and closes with them live', async () => {
	const session = (
		await createSession({
			source: playwrightDriverSource({ target: { _tag: 'Browser', browser } }),
			defaultScreenshot: 'None'
		})
	).unwrap();
	onTestFinished(async () => {
		await session.close();
	});
	(await session.host.visit({ _tag: 'Explicit', url })).unwrap();
	const contexts = browser.contexts().length;
	const recorder = session.host.acquireRecordingCast();
	let recorded = 0;
	recorder.subscribeFrames((selection) => {
		recorded += selection._tag === 'Live' ? 1 : 0;
	});
	expect((await recorder.ready()).unwrap()).toBe('Live');
	await vi.waitFor(() => expect(recorded).toBeGreaterThanOrEqual(3), { timeout: 5_000 });
	expect((await recorder.flush()).unwrap()._tag).toBe('Live');
	const viewer = session.host.acquireViewerCast({ _tag: 'Capped', width: 640, height: 400 });
	let viewed = 0;
	viewer.subscribeFrames((selection) => {
		viewed += selection._tag === 'Live' ? 1 : 0;
	});
	await vi.waitFor(() => expect(viewed).toBeGreaterThanOrEqual(3), { timeout: 5_000 });
	(await viewer.release()).unwrap();
	(await session.close()).unwrap();
	expect(browser.contexts().length).toBe(contexts - 1);
});

function directSource() {
	return {
		_tag: 'Connection',
		config: {
			_tag: 'Launch',
			executablePath: HEADLESS_SHELL,
			args: ['--user-data-dir={profileDir}', '--use-mock-keychain', '--password-store=basic'],
			initialDisplay: 'Headless',
			headless: { flag: '--headless', args: [] },
			profile: { _tag: 'Temporary' },
			startupTimeoutMs: 15_000,
			viewport: { width: 1280, height: 800 }
		}
	} as const;
}

async function blockedSession(driver: 'Playwright' | 'DirectCDP') {
	const context = await browser.newContext();
	onTestFinished(() => context.close());
	const session = (
		await createSession({
			source:
				driver === 'Playwright'
					? playwrightDriverSource({ target: { _tag: 'Context', context } })
					: directSource(),
			view: { _tag: 'Streamed', site: 'Web' },
			defaultScreenshot: 'None'
		})
	).unwrap();
	onTestFinished(async () => {
		await session.close();
	});
	(await session.host.visit({ _tag: 'Explicit', url })).unwrap();
	async function block(blocker: 'navigation' | 'dialog') {
		if (blocker === 'dialog') {
			void session.host.visit({ _tag: 'Explicit', url: `${url}/alert` });
			await vi.waitFor(() => expect(session.host.current().prompt._tag).toBe('Open'), { timeout: 5_000 });
			return;
		}
		const requests = held.length;
		const slow = `${url}/slow`;
		void (
			driver === 'Playwright'
				? context.pages()[0]!.goto(slow)
				: session.host.visit({ _tag: 'Explicit', url: slow })
		).catch(() => {});
		await vi.waitFor(() => expect(held.length).toBeGreaterThan(requests), { timeout: 5_000 });
	}
	return { session, block };
}

it.each([
	['Playwright', 'navigation'],
	['Playwright', 'dialog'],
	['DirectCDP', 'navigation'],
	['DirectCDP', 'dialog']
] as const)('%s resizes, releases and closes a live cast during a pending %s', async (driver, blocker) => {
	const { session, block } = await blockedSession(driver);
	const viewer = session.host.acquireViewerCast({ _tag: 'Capped', width: 640, height: 400 });
	let viewed = 0;
	viewer.subscribeFrames((selection) => {
		viewed += selection._tag === 'Live' ? 1 : 0;
	});
	await vi.waitFor(() => expect(viewed).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
	await block(blocker);
	viewer.setSize({ _tag: 'Capped', width: 800, height: 500 });
	const resized = await awaitBounded(viewer.ready(), HELD_BOUND_MS);
	expect(resized._tag === 'Settled' && resized.value.isOk() && resized.value.value).toBe('Live');
	const released = await awaitBounded(viewer.release(), HELD_BOUND_MS);
	expect(released._tag === 'Settled' && released.value.isOk()).toBe(true);
	const recorder = session.host.acquireRecordingCast();
	expect((await recorder.ready()).unwrap()).toBe('Live');
	const closed = await awaitBounded(session.close(), 3_000);
	expect(closed._tag === 'Settled' && closed.value.isOk()).toBe(true);
});
