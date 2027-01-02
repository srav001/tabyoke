import { Result } from 'better-result';
import { afterEach, expect, test, vi } from 'vite-plus/test';

import type { CdpConnection } from '../../src/cdp/connection.ts';
import type { ScreencastFrameEvent } from '../../src/cdp/protocol.ts';
import { connectionCastSession, createCastBridge } from '../../src/cdp/screencast.ts';
import type { CastPage, CastPublication, CastSession } from '../../src/cdp/screencast.ts';
import { createCastController } from '../../src/core/cast.ts';
import type { CastAttempt, CastSourceSelected, RawCastFrame } from '../../src/core/cast.ts';
import { createCleanupStack } from '../../src/core/cleanup.ts';
import type { DriverBindingState } from '../../src/core/driver.ts';
import { CdpProtocolError, stoppedError } from '../../src/core/errors.ts';
import type { DriverError } from '../../src/core/errors.ts';
import { isString } from '../../src/core/guards.ts';
import { createJournalPublisher, createPrivacyVault } from '../../src/core/privacy.ts';
import type { PageSlotView } from '../../src/core/session-machine.ts';
import { createStateCell } from '../../src/core/signal.ts';
import { launchTestBrowser } from '../fixtures/browser.ts';
import { browserDriver, createFixtureProjector, fixtureDocument, readySlot, unexpected } from '../fixtures/core.ts';

type Sent = Result<void, DriverError>;
type Reply = () => Promise<Sent>;

const PUBLISHED_AT = 5_000;
function ok(): Promise<Sent> {
	return Promise.resolve(Result.ok());
}

function fakeSession(replies: { start?: Reply; stop?: Reply; ack?: Reply; detach?: Reply } = {}) {
	const listeners = new Set<(frame: ScreencastFrameEvent) => void>();
	const calls: string[] = [];
	const session: CastSession = {
		send(method) {
			calls.push(method);
			switch (method) {
				case 'Page.startScreencast':
					return (replies.start ?? ok)();
				case 'Page.stopScreencast':
					return (replies.stop ?? ok)();
				default:
					return (replies.ack ?? ok)();
			}
		},
		subscribeFrames(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		detach() {
			calls.push('detach');
			return (replies.detach ?? ok)();
		}
	};
	return {
		session,
		calls,
		listeners,
		count(method: string) {
			return calls.reduce((total, call) => total + (call === method ? 1 : 0), 0);
		},
		emit(timeMs = PUBLISHED_AT + 1) {
			for (const listener of listeners) {
				listener({ data: 'AAAA', sessionId: 1, timeMs });
			}
		}
	};
}

function fakePage(sessions: ReturnType<typeof fakeSession>[], paint: CastPage['paint'] = ok) {
	let publication: CastPublication = {
		generation: fixtureDocument(1).generation,
		url: 'https://example.test/',
		framePublication: 3,
		framePublishedAt: PUBLISHED_AT + 0.4
	};
	let opened = 0;
	const page: CastPage = {
		openSession() {
			const next = sessions[opened++];
			return Promise.resolve(
				next === undefined ? Result.err(stoppedError('No session.')) : Result.ok(next.session)
			);
		},
		publication: () => publication,
		paint
	};
	return {
		page,
		opened: () => opened,
		publish: (next: Partial<CastPublication>) => {
			publication = { ...publication, ...next };
		}
	};
}

const SOURCE: CastSourceSelected = {
	_tag: 'Selected',
	generation: fixtureDocument(1).generation,
	profile: { _tag: 'Capped', width: 1280, height: 800 },
	key: 'source'
};

async function start(
	page: CastPage,
	pacing: 'Streamed' | 'RecorderOnly',
	frames: RawCastFrame[] = [],
	signal = new AbortController().signal,
	source = SOURCE
): Promise<Result<CastAttempt, DriverError>> {
	return createCastBridge(page).startCast({
		attemptId: 7,
		source,
		pacing,
		callbacks: { onFrame: (_id, frame) => frames.push(frame) },
		signal
	});
}

function controller(page: CastPage) {
	const slot = createStateCell<PageSlotView>(readySlot(fixtureDocument(1), 1));
	const binding = createStateCell<DriverBindingState>({
		_tag: 'Live',
		childId: 1,
		driver: browserDriver,
		ownership: { _tag: 'HostDriver', kind: 'fixture' }
	});
	const cleanupStack = createCleanupStack({ _tag: 'Callback', fn: vi.fn() });
	const bridge = createCastBridge(page);
	const attempts: CastAttempt[] = [];
	const cast = createCastController({
		binding: { current: () => binding.get(), subscribe: (listener) => binding.subscribe(listener) },
		getSlot: () => slot.get(),
		subscribeSlot: (listener) => slot.subscribe(listener),
		castFor: () => ({
			_tag: 'Available',
			operations: {
				async startCast(params) {
					const started = await bridge.startCast(params);
					if (started.isOk()) {
						attempts.push(started.value);
					}
					return started;
				}
			}
		}),
		journal: createJournalPublisher({
			accountingMode: 'Shared',
			privacy: createPrivacyVault(),
			onJournal: { _tag: 'None' }
		}),
		cleanupStack,
		textProjector: createFixtureProjector(createPrivacyVault())
	});
	return {
		cast,
		attempts,
		successor: () => slot.set(readySlot(fixtureDocument(2), 2)),
		close: () => cleanupStack.close()
	};
}

afterEach(function resetClock() {
	vi.useRealTimers();
});

test('cdp-cast-download-lifetime: 3 credits with a stale and an error-page frame get 3 acks and 1 publication', async function () {
	const fake = fakeSession();
	const { page, publish } = fakePage([fake]);
	const frames: RawCastFrame[] = [];
	const attempt = (await start(page, 'Streamed', frames)).unwrap();
	fake.emit();
	fake.emit(PUBLISHED_AT);
	publish({ url: 'chrome-error://chromewebdata/' });
	fake.emit();
	await vi.waitFor(() => expect(fake.count('Page.screencastFrameAck')).toBe(3));
	expect(frames).toEqual([
		{ generation: SOURCE.generation, framePublication: 3, bytes: Buffer.from('AAAA', 'base64'), timeMs: 5_001 }
	]);
	expect((await attempt.stop()).isOk()).toBe(true);
	expect(fake.listeners.size).toBe(0);
});

test('cdp-cast-download-lifetime: a flush wakes the recorder credit and ends at paint+15 ms with no next frame', async function () {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	const fake = fakeSession();
	const attempt = (await start(fakePage([fake]).page, 'RecorderOnly')).unwrap();
	fake.emit();
	await vi.advanceTimersByTimeAsync(60);
	expect(fake.count('Page.screencastFrameAck')).toBe(0);
	await vi.advanceTimersByTimeAsync(7);
	expect(fake.count('Page.screencastFrameAck')).toBe(1);

	fake.emit();
	await vi.advanceTimersByTimeAsync(0);
	let settled = 0;
	void attempt.requestFlush().then(() => settled++);
	await vi.advanceTimersByTimeAsync(0);
	expect(fake.count('Page.screencastFrameAck')).toBe(2);
	await vi.advanceTimersByTimeAsync(14);
	expect(settled).toBe(0);
	await vi.advanceTimersByTimeAsync(1);
	expect(settled).toBe(1);
	expect(vi.getTimerCount()).toBe(0);
	await attempt.stop();
});

test('cdp-cast-download-lifetime: failed, aborted and retried starts stop once each and keep old frames away', async function () {
	const startReply = Promise.withResolvers<Sent>();
	const failed = fakeSession({ start: () => Promise.resolve(Result.err(stoppedError('Start failed.'))) });
	const aborted = fakeSession({ start: () => startReply.promise });
	const retried = fakeSession();
	const { page, opened } = fakePage([failed, aborted, retried]);
	const frames: RawCastFrame[] = [];

	const first = await start(page, 'Streamed', frames);
	expect(first.isErr() && first.error._tag).toBe('Stopped');

	const cancel = new AbortController();
	const second = start(page, 'Streamed', frames, cancel.signal);
	await vi.waitFor(() => expect(aborted.count('Page.startScreencast')).toBe(1));
	cancel.abort('Source changed.');
	expect(aborted.count('Page.stopScreencast')).toBe(1);
	startReply.resolve(Result.ok());
	const secondResult = await second;
	expect(secondResult.isErr() && secondResult.error._tag).toBe('Aborted');

	const third = (await start(page, 'Streamed', frames)).unwrap();
	for (const old of [failed, aborted]) {
		old.emit();
		expect(old.count('Page.stopScreencast')).toBe(1);
		expect(old.count('detach')).toBe(1);
		expect(old.listeners.size).toBe(0);
	}
	expect(frames).toEqual([]);
	expect(opened()).toBe(3);
	await third.stop();
	await third.stop();
	expect(retried.count('Page.stopScreencast')).toBe(1);
	expect(retried.count('detach')).toBe(1);
});

test('a slow paint stays the only one while frames keep answering flushes', async function () {
	let paints = 0;
	const fake = fakeSession();
	const { page } = fakePage([fake, fakeSession()], () => {
		paints++;
		return new Promise(() => {});
	});
	const { cast, attempts, close } = controller(page);
	const lease = cast.acquireRecorder();
	await lease.ready();
	fake.emit();
	const attempt = attempts[0];
	if (attempt === undefined) {
		throw new Error('Expected the first attempt.');
	}
	for (let flush = 0; flush < 10; flush++) {
		const flushed = attempt.requestFlush();
		await new Promise(setImmediate);
		fake.emit();
		await flushed;
	}
	expect(paints).toBe(1);
	await lease.release();
	expect((await close()).isOk()).toBe(true);
});

test('cdp-cast-download-lifetime: a stalled stop blocks the successor until credit, flusher and detach join', async function () {
	const stop = Promise.withResolvers<Sent>();
	const ack = Promise.withResolvers<Sent>();
	const detach = Promise.withResolvers<Sent>();
	const painted = Promise.withResolvers<Sent>();
	const fake = fakeSession({ stop: () => stop.promise, ack: () => ack.promise, detach: () => detach.promise });
	const { page, opened } = fakePage([fake, fakeSession()], () => painted.promise);
	const { cast, attempts, successor, close } = controller(page);
	const lease = cast.acquireRecorder();
	await lease.ready();
	fake.emit();
	const attempt = attempts[0];
	if (attempt === undefined) {
		throw new Error('Expected the first attempt.');
	}
	await new Promise(setImmediate);
	let flushed = 0;
	void attempt.requestFlush().then(() => flushed++);
	let done = 0;
	void attempt.done.then(() => done++);
	successor();
	await vi.waitFor(() => expect(fake.count('Page.screencastFrameAck')).toBe(1));
	expect(fake.count('Page.stopScreencast')).toBe(1);
	stop.resolve(Result.ok());
	await new Promise((resolve) => setTimeout(resolve, 30));
	expect([opened(), flushed, done, fake.count('detach')]).toEqual([1, 0, 0, 0]);
	ack.resolve(Result.ok());
	await vi.waitFor(() => expect(fake.count('detach')).toBe(1));
	expect([opened(), flushed, done]).toEqual([1, 1, 0]);
	detach.resolve(Result.ok());
	await vi.waitFor(() => expect(cast.status()._tag).toBe('Live'));
	expect([opened(), done]).toEqual([2, 1]);
	await lease.release();
	expect((await close()).isOk()).toBe(true);
});

test('cdp-cast-download-lifetime: a typed stop error fails the captured stop and done with no successor', async function () {
	const error = new CdpProtocolError({
		method: 'Page.stopScreencast',
		code: -32000,
		message: 'Injected.',
		route: 'Target'
	});
	const fake = fakeSession({ stop: () => Promise.resolve(Result.err(error)) });
	const { page, opened } = fakePage([fake, fakeSession()]);
	const { cast, attempts, successor } = controller(page);
	const lease = cast.acquireRecorder();
	await lease.ready();
	successor();
	const attempt = attempts[0];
	if (attempt === undefined) {
		throw new Error('Expected the first attempt.');
	}
	const stopped = await attempt.stop();
	expect(await attempt.done).toBe(stopped);
	expect(stopped.isErr() && stopped.error._tag === 'CleanupFailed' && stopped.error.failures[0]?.error).toBe(error);
	expect((await lease.ready()).isErr()).toBe(true);
	expect([opened(), fake.count('Page.stopScreencast'), fake.count('detach')]).toEqual([1, 1, 1]);
});

test('a failed ack ends the attempt through one verified stop', async function () {
	const fake = fakeSession({ ack: () => Promise.resolve(Result.err(stoppedError('Ack failed.'))) });
	const attempt = (await start(fakePage([fake]).page, 'Streamed')).unwrap();
	fake.emit();
	expect((await attempt.done).isOk()).toBe(true);
	expect([fake.count('Page.stopScreencast'), fake.count('detach')]).toEqual([1, 1]);
});

test('a frame that arrives with the start reply is published once when the cast goes Live', async function () {
	const fake = fakeSession({
		start() {
			fake.emit();
			return ok();
		}
	});
	const { page, publish } = fakePage([fake]);
	publish({ framePublication: fixtureDocument(1).framePublication });
	const { cast, close } = controller(page);
	const lease = cast.acquireRecorder();
	let published = 0;
	lease.subscribeFrames((selection) => {
		published += selection._tag === 'Live' ? 1 : 0;
	});
	await lease.ready();
	await vi.waitFor(() => expect(fake.count('Page.screencastFrameAck')).toBe(1));
	expect([published, lease.latest()._tag]).toEqual([1, 'Live']);
	await lease.release();
	expect((await close()).isOk()).toBe(true);
});

test('a failed start publishes none of the frames received while it was pending', async function () {
	const reply = Promise.withResolvers<Sent>();
	const fake = fakeSession({ start: () => reply.promise });
	const frames: RawCastFrame[] = [];
	const started = start(fakePage([fake]).page, 'Streamed', frames);
	await vi.waitFor(() => expect(fake.count('Page.startScreencast')).toBe(1));
	fake.emit();
	await new Promise(setImmediate);
	reply.resolve(Result.err(stoppedError('Start failed.')));
	expect((await started).isErr()).toBe(true);
	expect([frames.length, fake.count('Page.screencastFrameAck')]).toEqual([0, 1]);
	expect([fake.count('Page.stopScreencast'), fake.count('detach')]).toEqual([1, 1]);
});

test('a flush that outlives stop asks for no paint', async function () {
	const fake = fakeSession();
	let paints = 0;
	const { page } = fakePage([fake], () => {
		paints++;
		return ok();
	});
	const frames: RawCastFrame[] = [];
	const attempt = (await start(page, 'RecorderOnly', frames)).unwrap();
	fake.emit();
	await vi.waitFor(() => expect(frames.length).toBe(1));
	const flushing = attempt.requestFlush();
	const [, stopped] = await Promise.all([flushing, attempt.stop()]);
	expect(stopped.isOk()).toBe(true);
	expect([frames.length, paints, fake.count('Page.screencastFrameAck')]).toEqual([1, 0, 1]);
});

test.each([
	['Target', -32001, true],
	['Target', -32602, false],
	['Browser', -32602, true],
	['Browser', -32001, false]
] as const)('a %s route answering %d means the session is gone: %s', async function (route, code, gone) {
	const session = connectionCastSession(
		{
			send: async ({ method }) => Result.err(new CdpProtocolError({ method, code, message: 'Injected.', route })),
			subscribeTargetEvents: () => () => {}
		},
		's'
	);
	const released = route === 'Target' ? await session.send('Page.stopScreencast', {}) : await session.detach();
	expect(released.isOk()).toBe(gone);
});

async function launch() {
	const browser = await launchTestBrowser();
	const listeners = new Set<symbol>();
	const connection: Pick<CdpConnection, 'send' | 'subscribeTargetEvents'> = {
		send: (options) => browser.connection.send(options),
		subscribeTargetEvents(sessionId, listener) {
			const id = Symbol();
			listeners.add(id);
			const unsubscribe = browser.connection.subscribeTargetEvents(sessionId, listener);
			return () => {
				listeners.delete(id);
				unsubscribe();
			};
		}
	};
	return { ...browser, connection, listeners };
}

async function createCastTarget(browser: Awaited<ReturnType<typeof launch>>, url: string) {
	const { targetId = null } = await browser.call('Target.createTarget', { url });
	async function attach(): Promise<string> {
		const { sessionId } = await browser.call('Target.attachToTarget', { targetId, flatten: true });
		return isString(sessionId) ? sessionId : unexpected();
	}
	const main = await attach();
	const { framePublication } = fixtureDocument(1);
	let received = 0;
	let acks = 0;
	const page: CastPage = {
		async openSession() {
			const session = connectionCastSession(browser.connection, await attach());
			return Result.ok({
				...session,
				async send(method, params) {
					const sent = await session.send(method, params);
					acks += method === 'Page.screencastFrameAck' && sent.isOk() ? 1 : 0;
					return sent;
				},
				subscribeFrames(listener) {
					return session.subscribeFrames((frame) => {
						received++;
						listener(frame);
					});
				}
			});
		},
		publication: () => ({ generation: SOURCE.generation, url, framePublication, framePublishedAt: 0 }),
		async paint() {
			await browser.call(
				'Runtime.evaluate',
				{ expression: 'new Promise((done) => requestAnimationFrame(() => done(0)))', awaitPromise: true },
				{ _tag: 'Target', sessionId: main }
			);
			return Result.ok();
		}
	};
	return {
		targetId,
		main,
		page,
		received: () => received,
		acks: () => acks,
		reset: () => {
			[received, acks] = [0, 0];
		}
	};
}

const ANIMATED_PAGE = `data:text/html,<body><h1>0</h1><script>let n=0;(function draw(){document.querySelector('h1').textContent=++n;requestAnimationFrame(draw)})()</script>`;

test('real Chromium delivers acked frames over the pipe and stops with no listeners left', async function () {
	const browser = await launch();
	try {
		const { targetId, page, received, acks, reset } = await createCastTarget(browser, ANIMATED_PAGE);

		for (const pacing of ['Streamed', 'RecorderOnly'] as const) {
			reset();
			const frames: RawCastFrame[] = [];
			const attempt = (await start(page, pacing, frames)).unwrap();
			await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(5), { timeout: 5_000 });
			expect((await attempt.requestFlush()).isOk()).toBe(true);
			expect((await attempt.stop()).isOk()).toBe(true);
			const published = frames.length;
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(frames.length).toBe(published);
			expect(acks()).toBe(received());
			expect(browser.listeners.size).toBe(0);
			expect(frames[0]?.bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
		}

		const orphan = (await start(page, 'Streamed')).unwrap();
		await browser.call('Target.closeTarget', { targetId });
		const gone = await orphan.stop();
		expect(gone.isOk()).toBe(true);
		expect(browser.listeners.size).toBe(0);
	} finally {
		await browser.close();
	}
}, 30_000);

const STATIC_PAGE = 'data:text/html,<body style="background:%23eee"><h1>Static</h1>';

test('real Chromium publishes each frame of a static page once, repeats included', async function () {
	const browser = await launch();
	try {
		const { main, page, received, acks, reset } = await createCastTarget(browser, STATIC_PAGE);
		for (const demand of ['recorder', 'viewer'] as const) {
			const { cast, close } = controller(page);
			reset();
			const lease =
				demand === 'recorder'
					? cast.acquireRecorder()
					: cast.acquireViewer({ _tag: 'Capped', width: 800, height: 600 });
			let published = 0;
			lease.subscribeFrames((selection) => {
				published += selection._tag === 'Live' ? 1 : 0;
			});
			await lease.ready();
			await vi.waitFor(() => expect(acks()).toBeGreaterThan(0), { timeout: 5_000 });
			// EDGE_CASE: Chromium can send an unchanged page again: rarely after its first paint, and for a screenshot.
			await browser.call('Page.captureScreenshot', {}, { _tag: 'Target', sessionId: main });
			await vi.waitFor(
				() => {
					expect(acks()).toBeGreaterThanOrEqual(2);
					expect(acks()).toBe(received());
				},
				{ timeout: 5_000 }
			);
			expect([published, lease.latest()._tag]).toEqual([received(), 'Live']);
			await lease.release();
			expect((await close()).isOk()).toBe(true);
		}
		expect(browser.listeners.size).toBe(0);
	} finally {
		await browser.close();
	}
}, 30_000);
