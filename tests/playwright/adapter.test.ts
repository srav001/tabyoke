import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { PassThrough } from 'node:stream';

import { Result } from 'better-result';
import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';
import { assert, beforeAll, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';

import { cutoffTimer } from '../../src/cdp/tab-state.ts';
import { NAVIGATION_RESPONSE_TIMEOUT_MS } from '../../src/core/constants.ts';
import { NONE, io } from '../../src/core/driver-support.ts';
import type {
	CursorEvent,
	DriverAcquireContext,
	DriverChooser,
	DriverDownload,
	DriverPrompt,
	DriverSelection,
	WriteTarget
} from '../../src/core/driver.ts';
import { extractCleanupFailure, refusedError } from '../../src/core/errors.ts';
import { isObject, isString } from '../../src/core/guards.ts';
import { awaitBounded } from '../../src/core/signal.ts';
import { canonicalOperationVocabulary } from '../../src/core/tool-schema.ts';
import { createPlaywrightDownloadAdapter } from '../../src/playwright/events.ts';
import type { PlaywrightDriverOptions, PlaywrightTarget } from '../../src/playwright/index.ts';
import { playwrightDriverSource } from '../../src/playwright/index.ts';
import { executionRealm } from '../../src/playwright/tab.ts';
import { fixturePolicy, unexpected } from '../fixtures/core.ts';
import {
	FIXTURE_SIGNAL,
	acquire,
	acquireContext,
	captureSelector,
	checkedClick,
	driverOf,
	fixtureGate,
	launchFixtureChromium,
	mutation,
	perform,
	permitFor,
	selectedOf,
	selectionOf,
	startFixtureServer,
	inspectSessions,
	writeTarget
} from '../fixtures/playwright.ts';

let browser: Browser;
let url = '';
const POPUPS = new Map([
	[
		'/popup-drops-frame',
		'<iframe></iframe><script>const frame = document.querySelector("iframe");' +
			'frame.src = location.origin.replace("127.0.0.1", "localhost") + "/busy-frame";' +
			'setTimeout(() => frame.remove(), 800)</script>'
	],
	[
		'/popup-busy-frame',
		'<iframe></iframe><script>document.querySelector("iframe").src = ' +
			'location.origin.replace("127.0.0.1", "localhost") + "/busy-frame"</script>'
	],
	[
		'/busy-frame',
		'<script>setTimeout(() => { const end = Date.now() + 6000; while (Date.now() < end) {} }, 100)</script>'
	],
	['/popup-redirects', '<script>setTimeout(() => location.replace("/landed"), 100)</script>'],
	['/popup-alerts', '<script>setTimeout(() => alert("held"), 100)</script>'],
	['/popup-unanswered', '<script>setTimeout(() => (location.href = "/never"), 100)</script>']
]);
function fixtureRoutes(...[request, response]: Parameters<RequestListener>) {
	if (request.url === '/never') {
		return;
	}
	if (request.url === '/landed') {
		setTimeout(() => response.writeHead(200, { 'Content-Type': 'text/html' }).end('landed'), 500);
		return;
	}
	const popup = POPUPS.get(request.url ?? '');
	if (popup !== undefined) {
		response.writeHead(200, { 'Content-Type': 'text/html' }).end(popup);
		return;
	}
	if (request.url === '/missing') {
		response.writeHead(404).end('no');
		return;
	}
	if (request.url === '/slow-frame') {
		setTimeout(() => response.end('ready'), 450);
		return;
	}
	if (request.url === '/download') {
		response.writeHead(200, {
			'Content-Disposition': 'attachment; filename=manifest.csv',
			'Content-Type': 'text/csv'
		});
		response.end('id,name\n1,alpha\n');
		return;
	}
	response.writeHead(200, { 'Content-Type': 'text/html' });
	response.end(
		'<title>Fixture</title><a href="/download">Download</a><button>Launch</button><input name="target" value="old"><input name="second"><input name="date" type="date"><select name="option"><option>A</option><option>B</option></select><input name="file" type="file" accept="text/csv"><main>Local fixture</main>' +
			(request.url?.startsWith('/reload-startup')
				? '<script>history.replaceState({}, "", "/reload-startup?normalized")</script>'
				: '') +
			(request.url === '/early-frame'
				? "<script>window.earlyFetch = fetch('/slow-frame').then(reply => reply.text())</script>"
				: '')
	);
}

beforeAll(async () => {
	const server = await startFixtureServer(fixtureRoutes);
	url = server.url;
	browser = await launchFixtureChromium(['--site-per-process']);
	return async () => {
		await browser.close();
		void server.close();
	};
});

async function callerContext() {
	const context = await browser.newContext();
	onTestFinished(() => context.close());
	return context;
}

async function callerPage(path = '') {
	const context = await callerContext();
	const page = await context.newPage();
	await page.goto(url + path);
	return { context, page };
}

async function attached(target: PlaywrightTarget, options = acquireContext()) {
	const adapter = await acquire(target, options);
	onTestFinished(async () => {
		await adapter.close();
	});
	return adapter;
}

async function crashPage(context: BrowserContext, page: Page) {
	const crasher = await context.newCDPSession(page);
	const crashed = page.waitForEvent('crash');
	void crasher.send('Page.crash').catch(() => {});
	await crashed;
}

async function timed<A>(label: string, work: Promise<A>, since = { at: performance.now() }) {
	const outcome = await awaitBounded(work, 2500);
	const ms = performance.now() - since.at;
	console.log(`${label}: ${outcome._tag} after ${ms.toFixed(0)} ms`);
	expect(outcome._tag).toBe('Settled');
	expect(ms).toBeLessThan(100);
	return outcome._tag === 'Settled' ? outcome.value : unexpected();
}

function chooserOf(target: WriteTarget) {
	const feature = target.lease.driver.choosers;
	return feature._tag === 'Available' ? feature.operations : unexpected();
}

async function armChooser(target: WriteTarget) {
	const operations = chooserOf(target);
	const opened = Promise.withResolvers<DriverChooser>();
	onTestFinished(operations.subscribe(opened.resolve));
	(await operations.intercept('On')).unwrap();
	return { operations, opened: opened.promise };
}

function oneFile(name: string) {
	return {
		_tag: 'TransferredBytes',
		files: [{ name, mimeType: 'text/csv', byteCount: 1, bytes: Uint8Array.of(65) }]
	} as const;
}

function firstFileName(field: Locator) {
	return field.evaluate((element) => (element instanceof HTMLInputElement ? element.files?.item(0)?.name : ''));
}

async function ownedPage(
	options = acquireContext(),
	cursorPacing: NonNullable<PlaywrightDriverOptions['cursorPacing']> = 'None'
) {
	const adapter = (
		await playwrightDriverSource({ target: { _tag: 'Browser', browser }, cursorPacing }).acquire(options)
	).unwrap();
	onTestFinished(async () => {
		await adapter.close();
	});
	const page = browser.contexts().at(-1)!.pages()[0]!;
	await page.goto(url);
	return { adapter, page };
}

describe('Playwright adapter', () => {
	function keep<T>(values: Iterable<T>, predicate: (value: T) => boolean): Set<T> {
		const kept = new Set<T>();
		for (const value of values) {
			if (predicate(value)) {
				kept.add(value);
			}
		}
		return kept;
	}

	it('declares every canonical operation except each target’s explicit exclusions', async () => {
		const context = await callerContext();
		const page = await context.newPage();
		const { steps, reads, bridge } = canonicalOperationVocabulary;
		expect(playwrightDriverSource({ target: { _tag: 'Browser', browser } }).declared.operations).toEqual({
			steps: keep(steps, (step) => step !== 'ActSessionMode'),
			reads,
			bridge
		});
		expect(playwrightDriverSource({ target: { _tag: 'Context', context } }).declared.operations).toEqual({
			steps: keep(steps, (step) => step !== 'ActSessionMode' && step !== 'ActClipboardAccess'),
			reads,
			bridge
		});
		expect(playwrightDriverSource({ target: { _tag: 'Page', page } }).declared.operations).toEqual({
			steps: new Set(),
			reads: keep(reads, (read) => read === 'ReadDiagnostics' || read === 'ReadTabs'),
			bridge: new Set()
		});
	});

	it('playwright-capability-matrix isolates Browser and Context ownership', async () => {
		const { context: caller, page: unrelated } = await callerPage();
		const browserOwned = await acquire({ _tag: 'Browser', browser });
		expect(browser.contexts()).toHaveLength(2);
		expect((await browserOwned.close()).isOk()).toBe(true);
		expect(browser.contexts()).toEqual([caller]);
		const contextOwned = await acquire({ _tag: 'Context', context: caller });
		expect(caller.pages()).toHaveLength(2);
		const created = caller.pages().find((page) => page !== unrelated)!;
		await created.goto(url);
		expect(
			await created.evaluate(
				() => Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.installed'))?.value
			)
		).toBe('Ready');
		expect(await unrelated.evaluate(() => Reflect.has(window, Symbol.for('tabyoke.installed')))).toBe(false);
		expect((await contextOwned.close()).isOk()).toBe(true);
		expect(caller.pages()).toEqual([unrelated]);
	});

	it('playwright-capability-matrix refuses unverified contexts and joins a late probe', async () => {
		const context = await callerContext();
		context.browser = () => null;
		let probes = 0;
		let detaches = 0;
		const opened = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const connect = context.newCDPSession.bind(context);
		context.newCDPSession = async (target) => {
			probes++;
			const session = await connect(target);
			const detach = session.detach.bind(session);
			session.detach = () => {
				detaches++;
				return detach();
			};
			opened.resolve();
			await release.promise;
			return session;
		};
		const unsupported = await playwrightDriverSource({ target: { _tag: 'Context', context } }).acquire(
			acquireContext()
		);
		expect(unsupported.isErr() && unsupported.error._tag).toBe('UnsupportedCapability');
		expect(probes).toBe(0);
		expect(context.pages()).toHaveLength(0);
		const page = await context.newPage();
		const abort = new AbortController();
		const target = { _tag: 'Page' as const, page };
		const pending = playwrightDriverSource({ target }).acquire(acquireContext({ signal: abort.signal }));
		await opened.promise;
		abort.abort('cancel during Chromium probe');
		release.resolve();
		const aborted = await pending;
		expect(aborted.isErr() && aborted.error._tag).toBe('Aborted');
		expect(detaches).toBe(1);
		expect(page.isClosed()).toBe(false);
		const adapter = await acquire(target);
		expect(probes).toBe(2);
		expect((await adapter.close()).isOk()).toBe(true);
		expect(detaches).toBe(2);
		expect(page.isClosed()).toBe(false);
	});

	it('playwright-supplied-page-refuses-before-mutation', async () => {
		const { page } = await callerPage();
		const before = await page.evaluate(() => ({
			history: history.length,
			symbols: Object.getOwnPropertySymbols(window).map(String)
		}));
		const callerOwned = await acquire({ _tag: 'Page', page });
		const selected = selectedOf(callerOwned);
		const lease = (await selected.acquire(new AbortController().signal)).unwrap();
		expect(lease.driver.capabilities.operations.steps.size).toBe(0);
		expect(lease.driver.navigationStop).toEqual({ _tag: 'Unsupported' });
		const refused = await lease.driver.evaluate('findRef', [{ name: { _tag: 'Text', text: 'Launch' } }, 1], {
			_tag: 'Read',
			cancel: NONE
		});
		expect(refused.isErr() && refused.error._tag).toBe('UnsupportedCapability');
		const image = (await lease.driver.image(NONE, NONE)).unwrap();
		expect(Array.from(image.slice(0, 2))).toEqual([255, 216]);
		const ax = lease.driver.accessibility;
		expect(ax._tag).toBe('Available');
		if (ax._tag === 'Available') {
			const result = (await ax.operations.capture({ _tag: 'Main' }, NONE)).unwrap();
			expect(result).toMatchObject({
				_tag: 'Captured',
				items: expect.arrayContaining([expect.objectContaining({ name: 'Launch' })])
			});
		}
		expect((await callerOwned.close()).isOk()).toBe(true);
		expect(
			await page.evaluate(() => ({
				history: history.length,
				symbols: Object.getOwnPropertySymbols(window).map(String)
			}))
		).toEqual(before);
		expect(page.isClosed()).toBe(false);
	});

	it('evaluates generated references and cancels a quiet token on its originating page', async () => {
		const { adapter } = await ownedPage();
		const { lease } = await writeTarget(adapter);
		const result = (
			await lease.driver.evaluate('findRef', [{ name: { _tag: 'Text', text: 'Launch' } }, 1], {
				_tag: 'Read',
				cancel: NONE
			})
		).unwrap();
		expect(result).toMatchObject({ _tag: 'Found', tier: 'Direct' });
		const quiet = lease.driver.startQuiet(
			{ _tag: 'Wait', token: 14, ms: 5000, after: { _tag: 'Immediate' }, limit: 5000, earliest: 0 },
			NONE
		);
		expect(quiet.cancelWait._tag).toBe('Supported');
		if (quiet.cancelWait._tag === 'Supported') {
			expect((await quiet.cancelWait.send(14)).isOk()).toBe(true);
		}
		await quiet.physicallySettled;
		expect(quiet.token).toBe(14);
	});

	it.each(['Browser', 'Context'] as const)(
		'closes a %s target while a dialog is open and file choosers are intercepted',
		async (kind) => {
			const context = kind === 'Context' ? await callerContext() : undefined;
			const adapter = await attached(context ? { _tag: 'Context', context } : { _tag: 'Browser', browser });
			const page = (context ?? browser.contexts().at(-1)!).pages()[0]!;
			const target = await writeTarget(adapter);
			await armChooser(target);
			const asked = Promise.withResolvers<DriverPrompt>();
			onTestFinished(target.lease.driver.subscribePrompts(asked.resolve));
			await page.evaluate(() => {
				setTimeout(() => alert('blocking'));
			});
			await asked.promise;
			const started = performance.now();
			expect((await adapter.close()).isOk()).toBe(true);
			const ms = performance.now() - started;
			expect(ms).toBeLessThan(1000);
			console.log(`${kind}: dialog + interception closed in ${ms.toFixed(0)} ms`);
		}
	);

	it('ends a quiet wait that is waiting for a context when the adapter closes', async () => {
		const { adapter, page } = await ownedPage();
		const before = selectedOf(adapter).generation;
		const quiet = Promise.withResolvers<ReturnType<WriteTarget['lease']['driver']['startQuiet']>>();
		onTestFinished(
			driverOf(adapter).subscribeSelection(async (selection) => {
				if (selection._tag === 'Selected' && selection.generation !== before) {
					const lease = (await selection.acquire(FIXTURE_SIGNAL)).unwrap();
					quiet.resolve(lease.driver.startQuiet({ _tag: 'ProbeRevision' }, NONE));
					await adapter.close();
				}
			})
		);
		void page.goto(url + '/next').catch(() => {});
		const result = await (await quiet.promise).result;
		expect(result.isErr() && result.error._tag).toBe('PageChanged');
	});

	it('dispatches each Playwright dialog opening exactly once', async () => {
		const { adapter, page } = await ownedPage();
		const { lease } = await writeTarget(adapter);
		const opened = Promise.withResolvers<DriverPrompt>();
		const unsubscribe = lease.driver.subscribePrompts(opened.resolve);
		const physical = page.evaluate(() => prompt('Fixture question', 'default'));
		const offer = await opened.promise;
		expect(offer.prompt).toMatchObject({ kind: 'prompt', message: 'Fixture question' });
		expect((await offer.dispatch({ _tag: 'Accept', input: { _tag: 'Text', text: 'answer' } })).unwrap()).toEqual({
			_tag: 'Consumed'
		});
		expect((await offer.dispatch({ _tag: 'Dismiss' })).unwrap()._tag).toBe('NotDispatched');
		expect(await physical).toBe('answer');
		unsubscribe();
	});

	it('leaves the stream of an abandoned download open to its release, which closes it once', async () => {
		const opened = Promise.withResolvers<PassThrough>();
		const stream = new PassThrough();
		const destroy = vi.spyOn(stream, 'destroy');
		const { page } = await callerPage();
		const event = page.waitForEvent('download');
		await page.getByText('Download').click();
		const late = await event;
		late.createReadStream = () => opened.promise;
		const download = createPlaywrightDownloadAdapter(late, 'late');
		const source = download.source._tag === 'Stream' ? download.source : unexpected();
		const abandoned = new AbortController();
		const opening = source.open({ _tag: 'Signal', signal: abandoned.signal });
		abandoned.abort('the capture ended');
		opened.resolve(stream);
		expect((await opening).isErr()).toBe(true);
		expect(destroy).toHaveBeenCalledTimes(0);
		expect((await download.releaseSource()).isOk()).toBe(true);
		expect(stream.closed).toBe(true);
		expect(destroy).toHaveBeenCalledTimes(1);
	});

	it('offers downloads before stream open and captures logical filename without a local path', async () => {
		const { adapter, page } = await ownedPage();
		const feature = driverOf(adapter).downloads;
		if (feature._tag !== 'Available') {
			return unexpected();
		}
		const offered = Promise.withResolvers<DriverDownload>();
		const unsubscribe = feature.operations.subscribe(offered.resolve);
		await page.getByText('Download').click();
		const download = await offered.promise;
		expect(download.suggestedFilename).toBe('manifest.csv');
		expect(download.source._tag).toBe('Stream');
		if (download.source._tag === 'Stream') {
			const data = [];
			for await (const chunk of (await download.source.open(NONE)).unwrap()) {
				data.push(chunk);
			}
			expect(Buffer.concat(data).toString()).toBe('id,name\n1,alpha\n');
		}
		expect((await download.releaseSource()).isOk()).toBe(true);
		unsubscribe();
	});

	it('publishes same-document URL and fences a new document', async () => {
		const { page } = await callerPage();
		const callerOwned = await attached({ _tag: 'Page', page });
		const selected = selectedOf(callerOwned);
		const driver = driverOf(callerOwned);
		const lease = (await selected.acquire(new AbortController().signal)).unwrap();
		await page.goto(url + '/#hash');
		await expect.poll(() => lease.driver.publication().url).toBe(url + '/#hash');
		expect(selectedOf(callerOwned).generation).toBe(selected.generation);
		await page.reload();
		await expect.poll(() => selectedOf(callerOwned).generation).not.toBe(selected.generation);
		expect(driver.bindingAuthority.status(selected.grant)).toBe('Replaced');
	});

	it('playwright-document-physical-parity fences revoked prepared writes and preserves travel arrivals', async () => {
		const { adapter, page } = await ownedPage();
		const original = await writeTarget(adapter);
		const hash = await mutation(original, {
			_tag: 'Travel',
			intent: { _tag: 'Address', url: url + '/#one', document: 'MayReuse' }
		});
		expect(hash).toEqual({
			movement: 'moved',
			arrival: { _tag: 'Native', selectionId: selectedOf(adapter).selectionId }
		});
		expect(selectedOf(adapter).generation).toBe(original.document.generation);
		const oldResize = (
			await original.lease.driver.prepareMutation(
				original,
				{ _tag: 'Resize', viewport: { width: 600, height: 400 } },
				FIXTURE_SIGNAL
			)
		).unwrap();
		const reload = await mutation(original, { _tag: 'Travel', intent: { _tag: 'Reload' } });
		expect(reload.arrival).toEqual({ _tag: 'Native', selectionId: selectedOf(adapter).selectionId });
		expect(selectedOf(adapter).generation).not.toBe(original.document.generation);
		const revoked = await perform(oldResize);
		expect(revoked.isErr() && revoked.error.disposition._tag).toBe('NotApplied');
		expect(page.viewportSize()).toEqual({ width: 1440, height: 900 });
		const afterReload = await writeTarget(adapter);
		const back = await mutation(afterReload, {
			_tag: 'Travel',
			intent: { _tag: 'History', direction: 'back' }
		});
		expect(back.movement).toBe('moved');
		expect(page.url()).toBe(url + '/');
		const beforeDownload = await writeTarget(adapter);
		const download = await perform(
			(
				await beforeDownload.lease.driver.prepareMutation(
					beforeDownload,
					{ _tag: 'Travel', intent: { _tag: 'Address', url: url + '/download', document: 'MayReuse' } },
					FIXTURE_SIGNAL
				)
			).unwrap()
		);
		expect(download.isErr() && download.error).toMatchObject({
			cause: {
				_tag: 'Refused',
				message: `page.goto: Download is starting\nCall log:\n  - navigating to "${url}/download", waiting until "domcontentloaded"\n`
			},
			disposition: { _tag: 'Applied' }
		});
		expect(selectedOf(adapter).generation).toBe(beforeDownload.document.generation);
	});

	it('input-playwright-fill-controlled-empty-date-select-and-redraw', async () => {
		const { adapter, page } = await ownedPage();
		const target = await writeTarget(adapter);
		const driver = target.lease.driver;
		const events = await page.evaluateHandle(() => {
			const trace: string[] = [];
			document.addEventListener('input', (event) => {
				const element = event.target;
				if (element instanceof HTMLInputElement || element instanceof HTMLSelectElement) {
					trace.push(element.name + ':' + element.value);
				}
			});
			return trace;
		});
		function prepare(entries: readonly (readonly [string, string])[]) {
			return driver.prepareForm(
				target,
				'Strict',
				entries.map(([name, value]) => ({
					target: { _tag: 'Selector', selector: `[name="${name}"]` },
					value
				})),
				FIXTURE_SIGNAL
			);
		}
		const missing = await prepare([
			['target', 'refused'],
			['absent', 'never']
		]);
		expect(missing.isErr()).toBe(true);
		expect(await page.locator('[name=target]').inputValue()).toBe('old');
		const form = (
			await prepare([
				['target', ''],
				['second', 'private'],
				['date', '2026-12-29'],
				['option', 'B']
			])
		).unwrap();
		assert(form._tag === 'Fields');
		try {
			const { id, grant } = target.lease;
			if (grant._tag !== 'Native') {
				return unexpected();
			}
			for (const field of form.fields) {
				expect(field.element.identity).toMatchObject({ leaseId: id, contextId: grant.contextId });
			}
			await mutation(target, { _tag: 'Field', field: form.fields[0]! });
			await page.locator('[name=second]').evaluate((el) => el.replaceWith(el.cloneNode()));
			const stale = (
				await driver.prepareMutation(target, { _tag: 'Field', field: form.fields[1]! }, FIXTURE_SIGNAL)
			).unwrap();
			const rejected = await perform(stale);
			expect(rejected.isErr() && rejected.error.disposition._tag).toBe('NotApplied');
			expect(await page.locator('[name=second]').inputValue()).toBe('');
			await mutation(target, { _tag: 'Field', field: form.fields[2]! });
			await mutation(target, { _tag: 'Field', field: form.fields[3]! });
		} finally {
			await form.dispose();
		}
		expect(await events.jsonValue()).toEqual(['target:', 'date:2026-12-29', 'option:B']);
	});

	it('input-checked-activation and drag send trusted pointer and keyboard events', async () => {
		const { adapter, page } = await ownedPage();
		const target = await writeTarget(adapter);
		const clicked = await page.evaluateHandle(() => {
			const trace: string[] = [];
			document.addEventListener('click', (event) => trace.push(event.isTrusted ? 'trusted-click' : 'click'));
			document.addEventListener('pointermove', (event) => {
				if (event.buttons === 1) {
					trace.push('drag');
				}
			});
			return trace;
		});
		const click = await checkedClick(target, { name: 'Launch' });
		expect([click.tier, click.reply.unwrap()]).toEqual(['Direct', { _tag: 'Activated' }]);
		await mutation(target, {
			_tag: 'Drag',
			start: { x: 400, y: 100 },
			moves: [
				{ x: 420, y: 100 },
				{ x: 440, y: 100 }
			]
		});
		await page.locator('[name=second]').focus();
		await mutation(target, { _tag: 'Keyboard', action: 'Type', text: 'A🚀' });
		expect(await page.locator('[name=second]').inputValue()).toBe('A🚀');
		expect(await clicked.jsonValue()).toEqual(['trusted-click', 'drag', 'drag', 'trusted-click']);
	});

	it('input-armed-chooser and retained file input preserve logical name and MIME', async () => {
		const { adapter, page } = await ownedPage();
		const target = await writeTarget(adapter);
		const input = page.locator('[name=file]');
		const box = (await input.boundingBox())!;
		const direct = (
			await target.lease.driver.prepareUploadTarget(target, { x: box.x + 4, y: box.y + 4 }, NONE)
		).unwrap();
		expect(direct._tag).toBe('Direct');
		if (direct._tag !== 'Direct') {
			return unexpected();
		}
		const files = oneFile('manifest.csv');
		expect(direct.multiplicity).toBe('Single');
		await mutation(target, { _tag: 'Files', target: direct.element, files });
		await direct.element.release();
		const chooser = await armChooser(target);
		await input.click();
		const offer = await chooser.opened;
		expect(offer.accept).toBe('text/csv');
		(await offer.apply(files, permitFor(target))).unwrap();
		(await chooser.operations.intercept('Off')).unwrap();
		expect(
			await input.evaluate((el) =>
				Array.from(el instanceof HTMLInputElement ? (el.files ?? []) : [], (f) => [f.name, f.type, f.size])
			)
		).toEqual([['manifest.csv', 'text/csv', 1]]);
	});

	it.each(['App', 'Web'] as const)(
		'classifies %s popups using live steering and hands back to the opener',
		async (site) => {
			let steering: ReturnType<DriverAcquireContext['steering']> = 'agent';
			let reads = 0;
			const { adapter, page } = await ownedPage(
				acquireContext({
					policy: fixturePolicy({ view: { _tag: 'Streamed', site } }),
					steering() {
						reads++;
						return steering;
					}
				})
			);
			const opener = selectedOf(adapter);
			expect(reads).toBe(0);
			steering = 'person';
			const event = page.waitForEvent('popup');
			await page.evaluate(() => {
				window.open('/?popup');
			});
			const popup = await event;
			if (site === 'App') {
				await expect.poll(() => popup.isClosed()).toBe(true);
				expect(selectedOf(adapter).selectionId).toBe(opener.selectionId);
			} else {
				await expect.poll(() => selectedOf(adapter).selectionId).not.toBe(opener.selectionId);
				const closed = popup.close();
				await closed;
				await expect
					.poll(() => selectedOf(adapter).grant._tag === 'Native' && selectedOf(adapter).generation)
					.toBe(opener.generation);
			}
			expect(reads).toBe(1);
			steering = 'agent';
			const agentEvent = page.waitForEvent('popup');
			const before = selectedOf(adapter);
			await page.evaluate(() => {
				window.open('/?agent');
			});
			const agent = await agentEvent;
			await expect.poll(() => reads).toBe(2);
			expect(agent.isClosed()).toBe(false);
			expect(selectedOf(adapter).selectionId).toBe(before.selectionId);
		}
	);

	async function openPopup(
		path: string,
		target: 'Browser' | 'Context',
		setup: (context: BrowserContext) => void = () => {}
	) {
		const owned = target === 'Context' ? await callerContext() : undefined;
		const adapter = await attached(
			owned === undefined ? { _tag: 'Browser', browser } : { _tag: 'Context', context: owned },
			acquireContext({ steering: () => 'agent' })
		);
		const context = owned ?? browser.contexts().at(-1)!;
		let installs = 0;
		inspectSessions(context, (cdp) => {
			const send = cdp.send.bind(cdp);
			cdp.send = async (method, params) => {
				const reply = await send(method, params);
				if (method === 'Runtime.enable' && ++installs === 1) {
					await new Promise((resolve) => setTimeout(resolve, 300));
				}
				return reply;
			};
		});
		setup(context);
		const tabs = driverOf(adapter).tabs;
		const operations = tabs._tag === 'Available' ? tabs.operations : unexpected();
		const opener = context.pages()[0]!;
		await opener.goto(url);
		const opened = opener.waitForEvent('popup');
		await opener.evaluate((href) => {
			window.open(href);
		}, url + path);
		const popup = await opened;
		async function listed() {
			const bounded = await awaitBounded(operations.list(NONE), 2_000);
			return bounded._tag === 'Settled' ? bounded.value.unwrap().map((tab) => tab.url) : bounded._tag;
		}
		return { context, adapter, popup, listed };
	}

	it.each([
		['whose child frame is removed during its setup', '/popup-drops-frame', '/popup-drops-frame'],
		['that redirects during its setup', '/popup-redirects', '/landed']
	])('adopts a popup %s', { timeout: 15_000 }, async (_, path, landed) => {
		const { popup, listed } = await openPopup(path, 'Browser');
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		expect(popup.isClosed()).toBe(false);
		expect(await listed()).toEqual([url + '/', url + landed]);
		console.log(`popup ${path}: adopted, 2 tabs listed`);
	});

	it('closes a popup whose main document refuses its setup', async () => {
		const { popup } = await openPopup('/popup', 'Context', (context) => {
			context.on('page', (page) => {
				page.mainFrame().evaluate = () => Promise.reject(new Error('refused setup'));
			});
		});
		await expect.poll(() => popup.isClosed()).toBe(true);
	});

	it.each([
		['held by a dialog the caller listens for', '/popup-alerts'],
		['waiting for a navigation with no response', '/popup-unanswered'],
		['waiting for a busy frame of another site', '/popup-busy-frame']
	])(
		'closes while a popup is %s during its setup',
		async (_, path) => {
			// EDGE_CASE: A caller's own dialog listener stops Playwright dismissing the popup's dialog.
			const { context, adapter } = await openPopup(path, 'Context', (owned) => owned.on('dialog', () => {}));
			await new Promise((resolve) => setTimeout(resolve, 500));
			const started = performance.now();
			const closed = await awaitBounded(adapter.close(), 2_000);
			const ms = performance.now() - started;
			console.log(
				`close with a popup ${path}: ${closed._tag} after ${ms.toFixed(0)} ms, ${context.pages().length} pages`
			);
			expect(closed._tag === 'Settled' && closed.value.isOk()).toBe(true);
			expect(context.pages()).toEqual([]);
		},
		15_000
	);

	it('adopts a popup opened while its opener is still being prepared', async () => {
		const context = await callerContext();
		let snapshots = 0;
		inspectSessions(context, (cdp) => {
			const send = cdp.send.bind(cdp);
			cdp.send = async (method, params) => {
				if (method === 'Page.getFrameTree' && ++snapshots === 1) {
					const opener = context.pages()[0]!;
					const popup = opener.waitForEvent('popup');
					await opener.evaluate((href) => {
						window.open(href);
					}, url + '/popup');
					await popup;
				}
				return send(method, params);
			};
		});
		const adapter = await attached({ _tag: 'Context', context }, acquireContext({ steering: () => 'agent' }));
		const tabs = driverOf(adapter).tabs;
		if (tabs._tag !== 'Available') {
			return unexpected();
		}
		async function listed() {
			return tabs._tag === 'Available' ? (await tabs.operations.list(NONE)).unwrap().map((tab) => tab.url) : [];
		}
		await expect.poll(listed).toHaveLength(2);
		const [opener, popup] = context.pages();
		expect(popup!.isClosed()).toBe(false);
		await opener!.close();
		await expect.poll(listed).toEqual([url + '/popup']);
		const { lease } = await writeTarget(adapter);
		const region = await lease.driver.evaluate('readRegion', [{ scope: 'page' }], { _tag: 'Read', cancel: NONE });
		expect(region.unwrap().text).toContain('Local fixture');
		console.log('popup of a preparing opener (Playwright): 2 tabs listed, popup read after its opener closed');
	});

	it('replaces the tab only once the new app answers, then clears the old origin', async () => {
		const { adapter, page } = await ownedPage();
		const context = page.context();
		const feature = driverOf(adapter).tabReplacement;
		const replacement = feature._tag === 'Available' ? feature.operations : unexpected();
		await page.evaluate(() => {
			localStorage.setItem('kept', '1');
			document.cookie = 'session=1; max-age=600';
		});
		const signal = new AbortController().signal;
		async function switched(address: string, previous: string) {
			await (await replacement.replaceTab(address, signal)).unwrap().commit(previous);
		}

		const refused = await replacement.replaceTab(url + '/missing', signal);
		expect(refused.isErr() && refused.error.message).toBe('The app did not answer.');
		expect(context.pages()).toEqual([page]);
		expect(await page.evaluate(() => localStorage.getItem('kept'))).toBe('1');

		const other = url.replace('127.0.0.1', 'localhost');
		await switched(other + '/', url);
		expect(context.pages().map((next) => next.url())).toEqual([other + '/']);
		expect(await context.cookies()).toEqual([]);
		await switched(url + '/', other);
		const back = context.pages()[0]!;
		expect(await back.evaluate(() => localStorage.getItem('kept'))).toBeNull();
		console.log(
			'replaceTab (Playwright): a 404 reply kept the old tab; new tab cleared the old storage and cookies'
		);
	});

	it('gives the old tab back on restore, and keeps the new one when the old tab is gone', async () => {
		const { adapter, page } = await ownedPage();
		const context = page.context();
		const feature = driverOf(adapter).tabReplacement;
		const replacement = feature._tag === 'Available' ? feature.operations : unexpected();
		await page.evaluate(() => localStorage.setItem('kept', '1'));
		const signal = new AbortController().signal;
		const other = url.replace('127.0.0.1', 'localhost') + '/';
		function urls() {
			return context.pages().map((next) => next.url());
		}

		await (await replacement.replaceTab(other, signal)).unwrap().restore();
		expect(context.pages()).toEqual([page]);
		expect(await page.evaluate(() => localStorage.getItem('kept'))).toBe('1');

		const replaced = (await replacement.replaceTab(other, signal)).unwrap();
		await page.close();
		await replaced.restore();
		expect(urls()).toEqual([other]);
		console.log('restore (Playwright): old tab back alone; with it closed, the new tab stayed as the only tab');
	});

	it('stops the load of a recovered tab whose site never answers', async () => {
		let down = false;
		let dropped = false;
		const server = createServer((request, response) => {
			if (down) {
				response.on('close', () => (dropped = true));
			} else {
				fixtureRoutes(request, response);
			}
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		onTestFinished(() => {
			server.closeAllConnections();
			server.close();
		});
		const address = server.address();
		const app = `http://127.0.0.1:${address === null || isString(address) ? unexpected() : address.port}/`;
		const { page } = await ownedPage();
		await page.goto(app);
		const session = await page.context().newCDPSession(page);
		const real = globalThis.setTimeout;
		function shortened(handler: () => void, delay = 0) {
			return real(handler, delay === NAVIGATION_RESPONSE_TIMEOUT_MS ? 500 : delay);
		}
		// SAFETY: The real timer, with only the delay changed.
		const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(shortened as typeof setTimeout);
		onTestFinished(() => spy.mockRestore());
		down = true;
		void session.send('Page.crash').catch(() => {});
		await expect.poll(() => dropped, { timeout: 5_000 }).toBe(true);
	}, 15_000);

	it('adopts the replacement tab of a crashed app page once the app answers again', async () => {
		const server = createServer(fixtureRoutes);
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const address = server.address();
		const port = address === null || isString(address) ? unexpected() : address.port;
		const app = `http://127.0.0.1:${port}/`;
		onTestFinished(() => {
			server.closeAllConnections();
			server.close();
		});
		const upstream = new URL(app).origin;
		const spec = { app: 1, epoch: 1, address: app, upstream, publicOrigin: upstream };
		const { adapter, page } = await ownedPage(
			acquireContext({
				policy: fixturePolicy({ view: { _tag: 'Streamed', site: 'App' } }),
				appTarget: {
					current: () => ({
						_tag: 'AppTarget',
						target: { _tag: 'Stable', spec },
						sourceRevision: 0,
						refreshFloor: 0
					}),
					subscribe: () => () => {},
					retarget: unexpected,
					publicText: String,
					publicUrl: String
				}
			})
		);
		await page.goto(app);
		const context = page.context();
		server.closeAllConnections();
		server.close();
		const started = performance.now();
		const failure = await context.newCDPSession(page);
		void failure.send('Page.crash').catch(() => {});
		await expect.poll(() => selectionOf(adapter)._tag).toBe('Recovering');
		setTimeout(() => server.listen(port, '127.0.0.1'), 2_500);
		await expect.poll(() => selectionOf(adapter)._tag, { timeout: 15_000 }).toBe('Selected');
		const ms = performance.now() - started;
		expect(ms).toBeGreaterThan(2_500);
		expect(context.pages().map((next) => next.url())).toEqual([app]);
		console.log(`crash with the app down (Playwright): adopted after ${ms.toFixed(0)} ms`);
	}, 20_000);

	it('restores an owned document after an actual Chromium crash and refuses a rapid second recovery', async () => {
		const { adapter, page } = await ownedPage();
		const context = page.context();
		const initial = selectedOf(adapter);
		const failure = await context.newCDPSession(page);
		void failure.send('Page.crash').catch(() => {});
		await expect
			.poll(() => context.pages().reduce((others, candidate) => others + (candidate !== page ? 1 : 0), 0))
			.toBe(1);
		const candidate = context.pages().find((next) => next !== page)!;
		await expect.poll(() => selectionOf(adapter)._tag).toBe('Selected');
		const selected = selectedOf(adapter);
		expect(selected.generation).not.toBe(initial.generation);
		expect(candidate.url()).toBe(url + '/');
		const crashed = await context.newCDPSession(candidate);
		const terminal = Promise.withResolvers<DriverSelection>();
		const bindings: string[] = [];
		const stopBinding = adapter.binding.subscribe((state) => {
			if (state._tag === 'Terminated') {
				bindings.push(state.reason);
			}
		});
		const stop = driverOf(adapter).subscribeSelection((next) => {
			if (next._tag === 'Failed') {
				terminal.resolve(next);
			}
		});
		void crashed.send('Page.crash').catch(() => {});
		expect(await terminal.promise).toMatchObject({ _tag: 'Failed', error: { _tag: 'PageCrashed' } });
		stop();
		expect((await adapter.close()).isOk()).toBe(true);
		expect(bindings).toEqual(['Chrome crashed twice within a minute on /; it most likely ran out of memory.']);
		stopBinding();
	});

	it('close aborts a crash recovery that is waiting on the host', async () => {
		const context = await callerContext();
		const asked = Promise.withResolvers<AbortSignal>();
		const adapter = await attached(
			{ _tag: 'Context', context },
			acquireContext({
				policy: fixturePolicy({
					recoveryUrl: {
						_tag: 'Host',
						resolveRecoveryUrl: (current, signal) => {
							asked.resolve(signal);
							return new Promise((resolve) => {
								const timer = setTimeout(() => resolve(Result.ok(current)), 4000);
								onTestFinished(() => clearTimeout(timer));
							});
						}
					}
				})
			})
		);
		const page = context.pages()[0]!;
		await page.goto(url);
		const failure = await context.newCDPSession(page);
		void failure.send('Page.crash').catch(() => {});
		const signal = await asked.promise;
		const started = performance.now();
		const closed = await adapter.close();
		const ms = performance.now() - started;
		expect(closed.isOk()).toBe(true);
		expect(signal.aborted).toBe(true);
		expect(ms).toBeLessThan(1000);
	}, 15_000);

	it('lists the tabs only after a popup that is slow to prepare is ready', async () => {
		const context = await callerContext();
		let armed = false;
		const reached = Promise.withResolvers<void>();
		inspectSessions(context, (cdp) => {
			const send = cdp.send.bind(cdp);
			cdp.send = async (method, params) => {
				if (armed && method === 'Page.getFrameTree') {
					armed = false;
					reached.resolve();
					await new Promise((resolve) => setTimeout(resolve, 2_500));
				}
				return send(method, params);
			};
		});
		const adapter = await attached({ _tag: 'Context', context }, acquireContext({ steering: () => 'agent' }));
		const tabs = driverOf(adapter).tabs;
		const operations = tabs._tag === 'Available' ? tabs.operations : unexpected();
		const opener = context.pages()[0]!;
		await opener.goto(url);
		armed = true;
		await opener.evaluate((href) => {
			window.open(href);
		}, url + '/popup');
		await reached.promise;
		const started = performance.now();
		const listed = (await operations.list(NONE)).unwrap();
		const ms = performance.now() - started;
		expect(listed.map((tab) => tab.url)).toEqual([url + '/', url + '/popup']);
		expect(ms).toBeGreaterThan(2_000);
		console.log(`tab list during a slow popup: ${listed.length} tabs after ${ms.toFixed(0)} ms`);
	}, 15_000);

	it('closes a popup whose renderer crashes while it is still preparing', async () => {
		const context = await callerContext();
		let armed = false;
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		inspectSessions(context, (cdp) => {
			const send = cdp.send.bind(cdp);
			cdp.send = async (method, params) => {
				if (armed && method === 'Page.getFrameTree') {
					armed = false;
					reached.resolve();
					await release.promise;
				}
				return send(method, params);
			};
		});
		const adapter = await attached({ _tag: 'Context', context }, acquireContext({ steering: () => 'agent' }));
		const opener = context.pages()[0]!;
		await opener.goto(url);
		armed = true;
		const popup = context.waitForEvent('page');
		await opener.evaluate((href) => {
			window.open(href);
		}, url + '/popup');
		const popupPage = await popup;
		await reached.promise;
		const crashed = popupPage.waitForEvent('crash');
		const failure = await context.newCDPSession(popupPage);
		void failure.send('Page.crash').catch(() => {});
		await crashed;
		const started = performance.now();
		const closing = adapter.close();
		release.resolve();
		const closed = await awaitBounded(closing, 1000);
		const ms = performance.now() - started;
		expect(closed._tag).toBe('Settled');
		expect(closed._tag === 'Settled' && closed.value.isOk()).toBe(true);
		expect(ms).toBeLessThan(1000);
		console.log(`popup crashed while preparing: adapter closed in ${ms.toFixed(0)} ms, 0 failures`);
	});

	it.each([false, true])(
		'closes a tab whose renderer crashes while it is retiring (file chooser intercepted: %s)',
		async (intercepted) => {
			const { adapter, page } = await ownedPage();
			const target = await writeTarget(adapter);
			if (intercepted) {
				await armChooser(target);
			}
			const asked = Promise.withResolvers<DriverPrompt>();
			onTestFinished(target.lease.driver.subscribePrompts(asked.resolve));
			await page.evaluate(() => {
				setTimeout(() => alert('blocking'));
			});
			await asked.promise;
			const failure = await page.context().newCDPSession(page);
			const started = performance.now();
			const closing = adapter.close();
			void failure.send('Page.crash').catch(() => {});
			const closed = await awaitBounded(closing, 1000);
			const ms = performance.now() - started;
			expect(closed._tag).toBe('Settled');
			expect(closed._tag === 'Settled' && closed.value.isOk()).toBe(true);
			expect(ms).toBeLessThan(1000);
			console.log(`tab crashed while retiring (intercepted ${intercepted}): closed in ${ms.toFixed(0)} ms`);
		}
	);

	it('playwright-150-safe-readgate retires a stalled borrowed read without closing the caller page', async () => {
		const { page } = await callerPage();
		const adapter = await attached({ _tag: 'Page', page });
		const target = await writeTarget(adapter);
		const driver = driverOf(adapter);
		const screenshot = Promise.withResolvers<Buffer>();
		page.screenshot = () => screenshot.promise;
		const abort = new AbortController();
		const pending = target.lease.driver.image(NONE, { _tag: 'Signal', signal: abort.signal });
		const started = performance.now();
		abort.abort('cancel borrowed screenshot');
		const result = await pending;
		expect(result.isErr() && result.error._tag).toBe('Aborted');
		expect(performance.now() - started).toBeGreaterThanOrEqual(1990);
		expect(driver.bindingAuthority.status(target.lease.grant)).toBe('Revoked');
		expect(adapter.binding.current()._tag).toBe('Terminated');
		expect(page.isClosed()).toBe(false);
		screenshot.resolve(Buffer.alloc(0));
	});

	it.each(['its browser', 'a page probe'] as const)(
		'closes after a live borrowed page crashes, leaving the page open (Chromium checked through %s)',
		async (check) => {
			const { context, page } = await callerPage();
			if (check === 'a page probe') {
				context.browser = () => null;
			}
			const adapter = await acquire({ _tag: 'Page', page });
			await crashPage(context, page);
			const closed = await timed(`borrowed live crash, checked through ${check}`, adapter.close());
			expect(closed.isOk()).toBe(true);
			expect(adapter.binding.current()).toEqual({
				_tag: 'Terminated',
				reason: 'The caller-owned Playwright page crashed.'
			});
			expect(page.isClosed()).toBe(false);
		}
	);

	it('ends an acquisition whose borrowed page crashes while it is preparing, leaving the page open', async () => {
		const { context, page } = await callerPage();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		inspectSessions(context, (cdp) => {
			const send = cdp.send.bind(cdp);
			cdp.send = async (method, params) => {
				if (method === 'Page.getFrameTree') {
					reached.resolve();
					await release.promise;
				}
				return send(method, params);
			};
		});
		const acquiring = playwrightDriverSource({ target: { _tag: 'Page', page } }).acquire(acquireContext());
		await reached.promise;
		await crashPage(context, page);
		release.resolve();
		const acquired = await timed('borrowed preparing crash, acquire', acquiring);
		assert(acquired.isErr());
		expect(acquired.error._tag).toBe('Aborted');
		expect(extractCleanupFailure(acquired.error)).toEqual({ _tag: 'None' });
		expect(page.isClosed()).toBe(false);
	});

	it('closes an adapter whose borrowed page crashes while it is retiring, leaving the page open', async () => {
		const { context, page } = await callerPage();
		let armed = false;
		const crashed = Promise.withResolvers<void>();
		inspectSessions(context, (cdp) => {
			const detach = cdp.detach.bind(cdp);
			cdp.detach = async () => {
				if (armed) {
					armed = false;
					await crashPage(context, page);
					crashed.resolve();
				}
				return detach();
			};
		});
		const adapter = await acquire({ _tag: 'Page', page });
		armed = true;
		const closed = await timed('borrowed retiring crash, close', adapter.close());
		expect(closed.isOk()).toBe(true);
		await crashed.promise;
		expect(page.isClosed()).toBe(false);
	});

	it('lists a newly opened tab once its owned preparation is ready', async () => {
		const { adapter, page } = await ownedPage(acquireContext({ steering: () => 'agent' }));
		const context = page.context();
		const connect = context.newCDPSession.bind(context);
		const connecting = Promise.withResolvers<void>();
		const ready = Promise.withResolvers<void>();
		context.newCDPSession = async (target) => {
			connecting.resolve();
			await ready.promise;
			return connect(target);
		};
		try {
			const tabs = driverOf(adapter).tabs;
			if (tabs._tag !== 'Available') {
				return unexpected();
			}
			await page.evaluate(() => {
				window.open('/detail');
			});
			await connecting.promise;
			const listed = tabs.operations.list(NONE);
			await Promise.race([listed, new Promise<void>((resolve) => setTimeout(resolve, 40))]);
			ready.resolve();
			expect((await listed).unwrap().map((tab) => tab.url)).toEqual([url + '/', url + '/detail']);
		} finally {
			ready.resolve();
		}
	});

	it('retiring a stalled old tab title leaves the successor generation and caller tab alive', async () => {
		const { adapter, page } = await ownedPage();
		const driver = driverOf(adapter);
		const tabs = driver.tabs;
		if (tabs._tag !== 'Available') {
			return unexpected();
		}
		const initial = selectedOf(adapter);
		const title = Promise.withResolvers<string>();
		const requested = Promise.withResolvers<void>();
		page.title = () => {
			requested.resolve();
			return title.promise;
		};
		const abort = new AbortController();
		const list = tabs.operations.list({ _tag: 'Signal', signal: abort.signal });
		try {
			await requested.promise;
			abort.abort('cancel old tab listing');
			await page.goto(url + '/successor');
			expect((await list).isErr()).toBe(true);
			expect(page.isClosed()).toBe(false);
			expect(selectedOf(adapter).generation).not.toBe(initial.generation);
		} finally {
			title.resolve('Old title');
		}
	});

	it('keeps PageChanged primary when disposing an exact superseded read fails', async () => {
		const { adapter, page } = await ownedPage();
		const target = await writeTarget(adapter);
		const handle = await captureSelector(page, '[name=target]');
		const locator = page.locator('[name=target]');
		let releases = 0;
		handle.dispose = async () => {
			releases++;
			throw new Error('fixture disposal failure');
		};
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		locator.elementHandle = async () => {
			entered.resolve();
			await release.promise;
			return handle;
		};
		const result = target.lease.driver.prepareForm(
			target,
			'Strict',
			[{ target: { _tag: 'Selector', selector: '[name=target]' }, value: 'never inserted' }],
			FIXTURE_SIGNAL
		);
		await entered.promise;
		try {
			await page.goto(url + '/superseded-read');
		} finally {
			release.resolve();
		}
		expect(await result).toMatchObject({
			error: {
				_tag: 'AcquisitionFailed',
				cause: { _tag: 'PageChanged' },
				cleanup: {
					_tag: 'Failed',
					error: { failures: [expect.objectContaining({ step: 'release superseded Playwright read' })] }
				}
			}
		});
		expect(releases).toBe(1);
	});

	it('uses one bootstrap snapshot without overwriting a later borrowed-page commit', async () => {
		const { context, page } = await callerPage('/before');
		let snapshots = 0;
		let childSessions = 0;
		inspectSessions(context, (cdp, target) => {
			if (target !== page) {
				childSessions++;
			}
			const send = cdp.send.bind(cdp);
			cdp.send = async (method, params) => {
				const reply = await send(method, params);
				if (method === 'Page.getFrameTree' && target === page && ++snapshots === 1) {
					await page.goto(url + '/after');
					const remote = url.replace('127.0.0.1', 'localhost');
					await page.evaluate((href) => {
						const frame = document.createElement('iframe');
						frame.src = href;
						document.body.append(frame);
					}, remote);
					await page.frameLocator('iframe').locator('main').waitFor();
				}
				return reply;
			};
		});
		const adapter = await attached({ _tag: 'Page', page });
		const { lease } = await writeTarget(adapter);
		expect(lease.driver.publication().url).toBe(url + '/after');
		expect(snapshots).toBe(1);
		expect(childSessions).toBe(0);
		expect(lease.driver.choosers._tag).toBe('Unsupported');
	});

	it('keeps the tab when an accessibility capture runs past its deadline', async () => {
		const context = await callerContext();
		inspectSessions(context, (cdp) => {
			const send = cdp.send.bind(cdp);
			cdp.send = async (method, params) => {
				if (method === 'Accessibility.getFullAXTree') {
					await send('Runtime.evaluate', { expression: 'new Promise(() => {})', awaitPromise: true });
				}
				return send(method, params);
			};
		});
		const adapter = await attached({ _tag: 'Context', context });
		await context.pages()[0]!.goto(url);
		const selections: DriverSelection[] = [];
		onTestFinished(driverOf(adapter).subscribeSelection((selection) => selections.push(selection)));
		const { lease } = await writeTarget(adapter);
		const feature =
			lease.driver.accessibility._tag === 'Available' ? lease.driver.accessibility.operations : unexpected();
		expect((await feature.capture({ _tag: 'Main' }, NONE)).unwrap()._tag).toBe('Unavailable');
		await new Promise((resolve) => setTimeout(resolve, 2500));
		expect(selections).toHaveLength(1);
		expect((await lease.driver.evaluate('viteProblem', [], { _tag: 'Read', cancel: NONE })).isOk()).toBe(true);
	}, 15_000);

	it('reports an invalid chooser reply as uncertain after assigning the file once', async () => {
		const context = await callerContext();
		let assignments = 0;
		inspectSessions(context, (cdp) => {
			const send = cdp.send.bind(cdp);
			cdp.send = async (method, params) => {
				const reply = await send(method, params);
				if (
					method === 'Runtime.callFunctionOn' &&
					'result' in reply &&
					isObject(reply.result) &&
					'value' in reply.result &&
					reply.result.value === true
				) {
					assignments++;
					reply.result.value = 'invalid';
				}
				return reply;
			};
		});
		const adapter = await attached({ _tag: 'Context', context });
		const page = context.pages()[0]!;
		await page.goto(url);
		const target = await writeTarget(adapter);
		const chooser = await armChooser(target);
		const field = page.locator('[name=file]');
		await field.click();
		const offer = await chooser.opened;
		const applied = await offer.apply(oneFile('once.csv'), permitFor(target));
		expect(applied).toMatchObject({ error: { disposition: { _tag: 'Uncertain' } } });
		expect(assignments).toBe(1);
		expect(await firstFileName(field)).toBe('once.csv');
	});

	it('rejects malformed local storage at the site-state renderer boundary', async () => {
		const { adapter, page } = await ownedPage();
		const { lease } = await writeTarget(adapter);
		const evaluate = page.evaluate.bind(page);
		page.evaluate = <R>() => evaluate<R>("({ origin: location.origin, localStorage: [['invalid', 2]] })");
		expect((await lease.driver.readSiteState(NONE)).isErr()).toBe(true);
	});

	it.each(['about:blank', '/reload-startup'])('confirms a committed reload of %s', async (address) => {
		const { adapter, page } = await ownedPage();
		await page.goto(address === 'about:blank' ? address : url + address);
		const target = await writeTarget(adapter);
		const loaded = await mutation(target, { _tag: 'Travel', intent: { _tag: 'Reload' } });
		const selected = selectedOf(adapter);
		expect(loaded.arrival).toEqual({ _tag: 'Native', selectionId: selected.selectionId });
		expect(selected.generation).not.toBe(target.document.generation);
		expect(page.url()).toBe(address === 'about:blank' ? address : url + address + '?normalized');
	});

	it('saves all applicable cookie paths including parent host-only cookies', async () => {
		const { adapter, page } = await ownedPage();
		const site = 'http://child.fixture.test/app/item';
		await page.route('http://child.fixture.test/**', (route) =>
			route.fulfill({ body: '<title>Cookie fixture</title>' })
		);
		await page.goto(site);
		await page.context().addCookies([
			{ name: 'parent', value: '1', url: 'http://fixture.test/' },
			{ name: 'domain', value: '2', domain: '.fixture.test', path: '/' },
			{ name: 'child', value: '3', url: site },
			{ name: 'other-path', value: '4', domain: 'child.fixture.test', path: '/other', httpOnly: true }
		]);
		const { lease } = await writeTarget(adapter);
		const saved = (await lease.driver.readSiteState(NONE)).unwrap().cookies;
		expect(saved.map(({ name }) => name).sort()).toEqual(['child', 'domain', 'other-path', 'parent']);
		expect(saved).toContainEqual(expect.objectContaining({ name: 'other-path', path: '/other', httpOnly: true }));
	});

	it.each(['127.0.0.1', 'localhost'])('publishes child topology once on %s', async (host) => {
		const { adapter, page } = await ownedPage();
		const { lease } = await writeTarget(adapter);
		function version() {
			return lease.driver.publication().framePublication;
		}
		const before = version();
		await page.evaluate(
			(href) => {
				const frame = document.createElement('iframe');
				frame.src = href;
				document.body.append(frame);
			},
			url.replace('127.0.0.1', host)
		);
		const child = page.frameLocator('iframe').locator('main');
		await child.waitFor();
		await expect.poll(version).toBe(before + 2);
		await child.evaluate(() => {
			location.hash = 'hash';
		});
		await expect.poll(version).toBe(before + 3);
		await child.evaluate(() => history.pushState({}, '', '/new'));
		await expect.poll(version).toBe(before + 4);
		await page.locator('iframe').evaluate((frame) => frame.remove());
		await expect.poll(version).toBe(before + 5);
	});

	it('publishes one cursor observation for one physical movement', async () => {
		const { adapter } = await ownedPage(acquireContext(), 'Audit');
		const cursors: string[] = [];
		const off = driverOf(adapter).subscribeCursor(({ icon }) => cursors.push(icon));
		const target = await writeTarget(adapter);
		await mutation(target, { _tag: 'Pointer', action: { _tag: 'Move', x: 35, y: 20, modifiers: 0 } });
		await expect.poll(() => cursors.length).toBe(1);
		await adapter.close();
		off();
		expect(cursors).toHaveLength(1);
	});

	it('publishes the click ring and the Demo glide on the cursor feed', async () => {
		const { adapter } = await ownedPage(acquireContext(), 'Demo');
		const cursor: CursorEvent[] = [];
		const off = driverOf(adapter).subscribeCursor((event) => cursor.push(event));
		const target = await writeTarget(adapter);
		const press = {
			_tag: 'Pointer',
			action: { _tag: 'Click', target: { x: 120, y: 90 }, button: 'left', count: 1, modifiers: 0 }
		} as const;
		await mutation(target, { _tag: 'Pointer', action: { _tag: 'Move', x: 35, y: 20, modifiers: 0 } });
		await mutation(target, press);
		await mutation(target, press);
		await expect.poll(() => cursor.length).toBe(3);
		await adapter.close();
		off();
		expect(cursor.map(({ point, click }) => [point.x, point.y, click])).toEqual([
			[35, 20, 'Move'],
			[120, 90, 'Click'],
			[120, 90, 'Click']
		]);
		const glides = cursor.map(({ glideMs }) => glideMs);
		expect(glides.map((ms) => (ms >= 120 && ms <= 220 ? 'glide' : ms))).toEqual(['glide', 'glide', 0]);
		console.log(`playwright cursor feed (Demo): glideMs ${glides.join(', ')}`);
	});

	it('publishes one unglided cursor event under None pacing', async () => {
		const { adapter } = await ownedPage(acquireContext(), 'None');
		const cursor: CursorEvent[] = [];
		const off = driverOf(adapter).subscribeCursor((event) => cursor.push(event));
		const target = await writeTarget(adapter);
		await mutation(target, { _tag: 'Pointer', action: { _tag: 'Move', x: 35, y: 20, modifiers: 0 } });
		await expect.poll(() => cursor.length).toBe(1);
		await adapter.close();
		off();
		expect(cursor.map(({ point, click, glideMs }) => [point.x, point.y, click, glideMs])).toEqual([
			[35, 20, 'Move', 0]
		]);
	});

	it('reads the cursor under the pointer only while someone hears it', async () => {
		const context = await callerContext();
		const adapter = await attached({ _tag: 'Context', context });
		const page = context.pages()[0]!;
		await page.goto(url);
		let hovers = 0;
		const evaluate = page.evaluate.bind(page);
		// SAFETY: The driver evaluates only source text here.
		page.evaluate = (async (source: string) => {
			if (source.includes('function hover(')) {
				hovers++;
			}
			return evaluate(source);
		}) as Page['evaluate'];
		const target = await writeTarget(adapter);
		const press = {
			_tag: 'Pointer',
			action: { _tag: 'Click', target: { x: 120, y: 90 }, button: 'left', count: 1, modifiers: 0 }
		} as const;
		for (let click = 0; click < 5; click++) {
			await mutation(target, press);
		}
		const unheard = hovers;
		const cursor: CursorEvent[] = [];
		const off = driverOf(adapter).subscribeCursor((event) => cursor.push(event));
		await mutation(target, press);
		await expect.poll(() => cursor.length).toBe(1);
		off();
		expect([unheard, hovers]).toEqual([0, 1]);
		console.log(`cursor reads: ${unheard} for 5 unheard clicks, ${hovers - unheard} for 1 heard click`);
	});

	it('publishes one confirmed media change without resizing', async () => {
		const { adapter, page } = await ownedPage();
		await page.addStyleTag({ content: '@media (prefers-color-scheme: dark) { button { margin-left: 50px } }' });
		const target = await writeTarget(adapter);
		const before = target.lease.driver.publication();
		function x() {
			return page.getByRole('button', { name: 'Launch' }).evaluate((button) => button.getBoundingClientRect().x);
		}
		const oldX = await x();
		await mutation(target, { _tag: 'Media', options: { colorScheme: 'dark', reducedMotion: 'reduce' } });
		expect(await x()).toBe(oldX + 50);
		expect(target.lease.driver.publication()).toEqual({ ...before, framePublication: before.framePublication + 1 });
	});

	it('does not accept unrelated navigation as a held reload arrival', async () => {
		const { adapter, page } = await ownedPage();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			const target = await writeTarget(adapter);
			const reload = (
				await target.lease.driver.prepareMutation(
					target,
					{ _tag: 'Travel', intent: { _tag: 'Reload' } },
					FIXTURE_SIGNAL
				)
			).unwrap();
			let requests = 0;
			await page.route(
				url + '/',
				async (route) => {
					requests++;
					started.resolve();
					await release.promise;
					await route.abort().catch(() => {});
				},
				{ times: 1 }
			);
			const pending = perform(reload);
			await started.promise;
			await page.goto(url + '/instead');
			release.resolve();
			expect((await pending).isErr()).toBe(true);
			expect(requests).toBe(1);
			expect(page.url()).toBe(url + '/instead');
		} finally {
			release.resolve();
		}
	});

	it('retires exceptional and cancelled Context acquisition without touching caller pages', async () => {
		const context = await callerContext();
		const caller = await context.newPage();
		const source = playwrightDriverSource({ target: { _tag: 'Context', context } });
		const failed = await source.acquire(acquireContext({ sourceRevision: unexpected }));
		expect(failed.isErr()).toBe(true);
		expect(context.pages()).toEqual([caller]);
		const made = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const newPage = context.newPage.bind(context);
		context.newPage = async () => {
			const page = await newPage();
			made.resolve();
			await release.promise;
			return page;
		};
		let attachments = 0;
		inspectSessions(context, () => {
			attachments++;
		});
		const abort = new AbortController();
		const pending = source.acquire(acquireContext({ signal: abort.signal }));
		await made.promise;
		abort.abort('cancel while opening page');
		release.resolve();
		expect(await pending).toMatchObject({ error: { _tag: 'Aborted' } });
		expect(attachments).toBe(0);
		expect(context.pages()).toEqual([caller]);
	});

	it('does not install context-wide renderer code on a cancelled late Browser page', async () => {
		const previous = browser.contexts();
		const open = browser.newContext.bind(browser);
		const created = Promise.withResolvers<void>();
		const admitted = Promise.withResolvers<void>();
		let scripts = 0;
		browser.newContext = async (options) => {
			const context = await open(options);
			const addInit = context.addInitScript.bind(context);
			const openPage = context.newPage.bind(context);
			context.addInitScript = (...args) => {
				scripts++;
				return addInit(...args);
			};
			context.newPage = async () => {
				const page = await openPage();
				created.resolve();
				await admitted.promise;
				return page;
			};
			return context;
		};
		try {
			const abort = new AbortController();
			const pending = playwrightDriverSource({ target: { _tag: 'Browser', browser } }).acquire(
				acquireContext({ signal: abort.signal })
			);
			await created.promise;
			abort.abort('cancel before a late owned Browser page is admitted');
			admitted.resolve();
			expect(await pending).toMatchObject({ error: { _tag: 'Aborted' } });
			expect(scripts).toBe(0);
			expect(browser.contexts()).toEqual(previous);
		} finally {
			admitted.resolve();
			browser.newContext = open;
		}
	});

	it('retains path-scoped cookies, projects long diagnostics, and publishes native size plus resize', async () => {
		const adapter = await attached({ _tag: 'Browser', browser, contextOptions: { viewport: null } });
		const context = browser.contexts().at(-1)!;
		const page = context.pages()[0]!;
		await page.goto(url + '/app/item');
		await context.addCookies([
			{ domain: '127.0.0.1', path: '/app', name: 'inner', value: 'a', httpOnly: true },
			{ url, name: 'outer', value: 'b' },
			{ domain: 'example.test', path: '/', name: 'foreign', value: 'c' }
		]);
		const driver = (await writeTarget(adapter)).lease.driver;
		expect((await driver.readSiteState(NONE)).unwrap().cookies).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: 'inner', path: '/app', httpOnly: true }),
				expect.objectContaining({ name: 'outer', path: '/' })
			])
		);
		expect((await driver.readSiteState(NONE)).unwrap().cookies).toHaveLength(2);
		expect(driver.publication().viewport).toEqual(
			await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
		);
		const dimensions = { width: 670, height: 500 };
		await page.setViewportSize(dimensions);
		await expect.poll(() => driver.publication().viewport).toEqual(dimensions);
		const result = Promise.withResolvers<string>();
		onTestFinished(
			driverOf(adapter).subscribeDiagnostics((event) => {
				const message = event.entry.message;
				if (isString(message) && message.startsWith('xxxxx')) {
					result.resolve(message);
				}
			})
		);
		await page.evaluate(() => console.error('x'.repeat(1296) + 'TAIL'));
		expect(await result.promise).toBe('x'.repeat(1296) + 'TAIL');
	});

	it('tracks cross-process fetches and applies a chooser to its originating frame after a swap', async () => {
		const { adapter, page } = await ownedPage();
		const disabling = Promise.withResolvers<void>();
		const disable = Promise.withResolvers<void>();
		// EDGE_CASE: Chromium isolates localhost from 127.0.0.1 as separate sites.
		const peer = url.replace('127.0.0.1', 'localhost');
		inspectSessions(page.context(), (session, target) => {
			if (target !== page) {
				const send = session.send.bind(session);
				session.send = async (method, params) => {
					if (
						method === 'Page.setInterceptFileChooserDialog' &&
						params &&
						'enabled' in params &&
						params.enabled === false
					) {
						disabling.resolve();
						await disable.promise;
					}
					return send(method, params);
				};
			}
		});
		try {
			const target = await writeTarget(adapter);
			const driver = target.lease.driver;
			const chooser = chooserOf(target);
			(await chooser.intercept('On')).unwrap();
			const selected = Promise.withResolvers<DriverChooser>();
			const replacement = Promise.withResolvers<DriverChooser>();
			let offerCount = 0;
			onTestFinished(
				chooser.subscribe((offer) => {
					(offerCount++ === 0 ? selected : replacement).resolve(offer);
				})
			);
			const started = page.waitForRequest((request) => request.url() === peer + '/slow-frame');
			await page.evaluate((address) => {
				const frame = document.createElement('iframe');
				frame.src = address;
				document.body.append(frame);
			}, peer + '/early-frame');
			await started;
			await expect.poll(() => driver.activityNow().count).toBeGreaterThan(0);
			const field = page.frameLocator('iframe').locator('[name=file]');
			await field.waitFor();
			const frame = page.frames().find((candidate) => candidate.url() === peer + '/early-frame');
			if (frame === undefined) {
				return unexpected();
			}
			await frame.waitForFunction(() =>
				performance.getEntriesByType('resource').some((entry) => entry.name.endsWith('/slow-frame'))
			);
			await expect.poll(() => driver.activityNow().count).toBe(0);
			await field.click();
			const offer = await selected.promise;
			(await offer.apply(oneFile('child.csv'), permitFor(target))).unwrap();
			expect(await firstFileName(field)).toBe('child.csv');
			await swap(url + '/restored-to-main-process');
			const child = await swap(peer + '/replacement');
			const replacing = child.evaluate(() => fetch('/slow-frame').then((reply) => reply.text()));
			await expect.poll(() => driver.activityNow().count).toBeGreaterThan(0);
			expect(await replacing).toBe('ready');
			await expect.poll(() => driver.activityNow().count).toBe(0);
			expect((await offer.apply({ _tag: 'TransferredBytes', files: [] }, permitFor(target))).isErr()).toBe(true);
			await child.locator('[name=file]').click();
			expect((await replacement.promise).id).not.toBe(offer.id);
			const stopped = chooser.intercept('Off');
			await disabling.promise;
			const detached = page.waitForEvent('framedetached', (candidate) => candidate === child);
			await page.locator('iframe').evaluate((element) => element.remove());
			await detached;
			disable.resolve();
			(await stopped).unwrap();
			async function swap(address: string) {
				const arrived = page.waitForEvent('framenavigated', (candidate) => candidate.url() === address);
				await page.locator('iframe').evaluate((element, next) => {
					if (element instanceof HTMLIFrameElement) {
						element.src = next;
					}
				}, address);
				return arrived;
			}
		} finally {
			disable.resolve();
		}
	});

	it('publishes terminal binding once on last owned tab loss and leaves unrelated pages open', async () => {
		const caller = await (await callerContext()).newPage();
		const { adapter, page } = await ownedPage();
		const owned = page.context();
		const reasons: string[] = [];
		onTestFinished(
			adapter.binding.subscribe((state) => {
				if (state._tag === 'Terminated') {
					reasons.push(state.reason);
				}
			})
		);
		await page.close();
		expect((await adapter.close()).isOk()).toBe(true);
		expect(reasons).toEqual(['No browser tabs are open.']);
		expect(browser.contexts()).not.toContain(owned);
		expect(caller.isClosed()).toBe(false);
	});

	it('passes original findRef verdicts and refuses broken renderer transport', async () => {
		const { adapter, page } = await ownedPage();
		const driver = (await writeTarget(adapter)).lease.driver;
		function find(name: string) {
			return driver.evaluate('findRef', [{ name: { _tag: 'Text', text: name } }, 12], {
				_tag: 'Read',
				cancel: NONE
			});
		}
		await page.evaluate(() => {
			const fixture = document.createElement('div');
			fixture.innerHTML =
				'<button disabled>Deny</button><button>Twin</button><button>Twin</button><button>Twin</button>';
			document.body.prepend(fixture);
		});
		expect((await find('None')).unwrap()).toEqual({ _tag: 'NotFound' });
		expect((await find('Deny')).unwrap()).toEqual({ _tag: 'BlockedBeforeInput', reason: 'Disabled' });
		expect((await find('Twin')).unwrap()).toEqual({ _tag: 'Ambiguous', count: 3 });
		expect((await find('Launch')).unwrap()).toMatchObject({ _tag: 'Found', tier: 'Direct' });
		await page.evaluate(() => {
			const many = document.createElement('section');
			many.innerHTML = '<span></span>'.repeat(12600);
			document.body.prepend(many);
		});
		expect((await find('Beyond budget')).unwrap()).toEqual({ _tag: 'IncompleteScan' });
		const original = page.evaluate.bind(page);
		page.evaluate = <R>() =>
			original<R>("({ _tag: 'Resolved', tier: 'Direct', x: 'invalid', y: 1, role: 'button', tag: 'button' })");
		expect(
			(
				await driver.evaluate('resolveRef', [{ ref: 'r12e1', epoch: 12 }, 'Strict'], {
					_tag: 'Read',
					cancel: NONE
				})
			).isErr()
		).toBe(true);
		page.evaluate = () => Promise.reject(new Error('simulated renderer rejection'));
		try {
			expect((await find('Launch')).isErr()).toBe(true);
		} finally {
			page.evaluate = original;
		}
	});

	it('dispatches a renderer scroll only through a single write unit for the resolved target', async () => {
		const { adapter, page } = await ownedPage();
		const target = await writeTarget(adapter);
		await page.evaluate(() => {
			document.body.style.minHeight = '3000px';
		});
		function scroll() {
			return page.evaluate(() => window.scrollY);
		}
		const driver = target.lease.driver;
		const read = await driver.evaluate('pageDigest', ['bottom'], { _tag: 'Read', cancel: NONE });
		expect(read.isErr() && read.error._tag).toBe('Refused');
		expect(await scroll()).toBe(0);

		let calls = 0;
		const blocked = refusedError('Denied by the write gate');
		const ctx = {
			_tag: 'Write',
			target,
			unit: { stepIndex: 2, op: 'scroll', units: { _tag: 'Single' }, deadlineMs: 2000 },
			gate: fixtureGate
		} as const;
		const refused = await driver.evaluate('pageDigest', ['bottom'], {
			...ctx,
			gate: {
				...fixtureGate,
				async runUnit() {
					calls++;
					return Result.err(blocked);
				}
			}
		});
		expect(refused.isErr() && refused.error).toBe(blocked);
		expect(calls).toBe(1);
		expect(await scroll()).toBe(0);

		const result = await driver.evaluate('pageDigest', ['bottom'], {
			...ctx,
			gate: {
				...fixtureGate,
				runUnit(spec) {
					calls++;
					expect(spec).toMatchObject(ctx.unit);
					expect(spec.target).toBe(target);
					return fixtureGate.runUnit(spec);
				}
			}
		});
		expect(result.isOk()).toBe(true);
		expect(calls).toBe(2);
		expect(await scroll()).toBeGreaterThan(1000);
	});

	it('ViewerInput keeps pointer down/up, modifier masks and repeated key location as separate events', async () => {
		const { adapter, page } = await ownedPage();
		const target = await writeTarget(adapter);
		const trace = await page.evaluateHandle(() => {
			const records: (string | number | boolean)[][] = [];
			for (const kind of ['mousedown', 'mouseup']) {
				document.addEventListener(kind, (event) => {
					if (event instanceof MouseEvent) {
						records.push([event.type, event.clientX, event.clientY, event.buttons, event.altKey]);
					}
				});
			}
			document.addEventListener('keydown', (event) =>
				records.push([event.type, event.code, event.location, event.repeat])
			);
			return records;
		});
		await mutation(target, {
			_tag: 'ViewerInput',
			input: {
				_tag: 'Pointer',
				kind: 'down',
				x: 0.5,
				y: 0.5,
				button: 'left',
				buttons: 1,
				modifiers: 1,
				clickCount: 1
			}
		});
		expect(await trace.jsonValue()).toEqual([['mousedown', 720, 450, 1, true]]);
		await mutation(target, {
			_tag: 'ViewerInput',
			input: {
				_tag: 'Pointer',
				kind: 'up',
				x: 0.5,
				y: 0.5,
				button: 'left',
				buttons: 0,
				modifiers: 1,
				clickCount: 1
			}
		});
		await mutation(target, {
			_tag: 'ViewerInput',
			input: {
				_tag: 'Key',
				kind: 'down',
				code: 'Numpad1',
				key: '1',
				keyCode: 97,
				location: 3,
				repeat: true,
				modifiers: 0,
				text: '1'
			}
		});
		expect(await trace.jsonValue()).toEqual([
			['mousedown', 720, 450, 1, true],
			['mouseup', 720, 450, 0, true],
			['keydown', 'Numpad1', 3, true]
		]);
	});

	it('input-checked-activation-single-and-multi-frame activates the exact row inside a frame', async () => {
		const { adapter, page } = await ownedPage();
		await page.evaluate(() => {
			const frame = document.createElement('iframe');
			frame.srcdoc =
				'<ul><li>Invoice A <button>Delete</button></li><li>Invoice B <button>Delete</button></li></ul>';
			frame.style.width = '400px';
			document.body.append(frame);
		});
		const buttons = page.frameLocator('iframe').getByRole('button', { name: 'Delete' });
		await expect.poll(() => buttons.count()).toBe(2);
		await buttons.nth(1).evaluate((el) => {
			el.addEventListener('click', () => {
				el.textContent = 'Clicked B';
			});
		});
		const target = await writeTarget(adapter);
		const click = await checkedClick(target, { name: 'Delete', row: 'Invoice B' });
		expect([click.tier, click.reply.unwrap()]).toEqual(['RowBound', { _tag: 'Activated' }]);
		expect(await page.frameLocator('iframe').getByRole('button').allTextContents()).toEqual([
			'Delete',
			'Clicked B'
		]);
		for (const frame of page.frames()) {
			expect(await frame.evaluate(() => Reflect.has(window, Symbol.for('tabyoke.ref-pending')))).toBe(false);
		}
	});

	it('disposes the original retained handle once when it arrives after owned-page retirement', async () => {
		const { adapter, page } = await ownedPage();
		const target = await writeTarget(adapter);
		const captured = await captureSelector(page, '[name=target]');
		const locator = page.locator('[name=target]');
		const pending = Promise.withResolvers<typeof captured>();
		const entered = Promise.withResolvers<void>();
		locator.elementHandle = () => {
			entered.resolve();
			return pending.promise;
		};
		let released = 0;
		const dispose = captured.dispose.bind(captured);
		captured.dispose = () => {
			released++;
			return dispose();
		};
		const abort = new AbortController();
		const read = target.lease.driver.prepareForm(
			target,
			'Strict',
			[{ target: { _tag: 'Selector', selector: '[name=target]' }, value: 'never inserted' }],
			abort.signal
		);
		await entered.promise;
		abort.abort('cancel retained handle');
		const result = await read;
		expect(result.isErr() && result.error._tag).toBe('Aborted');
		expect(page.isClosed()).toBe(true);
		expect(released).toBe(0);
		pending.resolve(captured);
		await expect.poll(() => released).toBe(1);
	});

	it('owned clipboard permission mutations do not touch the caller context', async () => {
		const { page: unrelated } = await callerPage();
		const { adapter, page } = await ownedPage();
		const permission = "navigator.permissions.query({ name: 'clipboard-read' }).then((value) => value.state)";
		const target = await writeTarget(adapter);
		const before = await unrelated.evaluate(permission);
		await mutation(target, { _tag: 'ClipboardAccess', state: 'granted' });
		expect(await page.evaluate(permission)).toBe('granted');
		expect(await unrelated.evaluate(permission)).toBe(before);
		await mutation(target, { _tag: 'ClipboardAccess', state: 'denied' });
		expect(await page.evaluate(permission)).toBe('denied');
		await mutation(target, { _tag: 'ClipboardAccess', state: 'reset' });
		expect(await page.evaluate(permission)).toBe('prompt');
	});

	it('keeps a chooser offer applicable when its lease repeats the same interception demand', async () => {
		const { adapter, page } = await ownedPage();
		const target = await writeTarget(adapter);
		const chooser = await armChooser(target);
		await page.locator('[name=file]').click();
		const offer = await chooser.opened;
		(await chooser.operations.intercept('On')).unwrap();
		const applied = await offer.apply(oneFile('kept.csv'), permitFor(target));
		expect(applied.isErr() ? applied.error : 'Applied').toBe('Applied');
	});

	it('ignores a stale realm destroy and clears the realm on navigation', () => {
		const realm = executionRealm();
		realm.transition({ _tag: 'Created', id: 'before' });
		realm.transition({ _tag: 'Created', id: 'after' });
		const live = realm.current();
		realm.transition({ _tag: 'Destroyed', id: 'before' });
		expect(realm.current()).toBe(live);
		realm.transition({ _tag: 'Destroyed', id: 'after' });
		const destroyed = realm.current();
		expect(destroyed).toEqual({ _tag: 'Missing' });
		realm.transition({ _tag: 'Cleared' });
		expect(realm.current()).toEqual({ _tag: 'Missing' });
		expect(realm.current()).not.toBe(destroyed);
	});

	it('expires a synced network cutoff once and disarms it exactly once on shutdown', () => {
		vi.useFakeTimers();
		onTestFinished(() => {
			vi.restoreAllMocks();
			vi.useRealTimers();
		});
		let expiries = 0;
		const timer = cutoffTimer(() => expiries++);
		function sync(at: number) {
			timer.transition({ _tag: 'Sync', cutoff: { _tag: 'Armed', at }, now: 0 });
		}
		const cleared = vi.spyOn(globalThis, 'clearTimeout');
		sync(100);
		sync(100);
		expect([vi.getTimerCount(), cleared.mock.calls.length]).toEqual([1, 0]);
		sync(50);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(100);
		expect([vi.getTimerCount(), expiries]).toEqual([0, 1]);
		sync(100);
		cleared.mockClear();
		timer.transition({ _tag: 'Shutdown' });
		timer.transition({ _tag: 'Shutdown' });
		expect(cleared).toHaveBeenCalledTimes(1);
		sync(100);
		vi.advanceTimersByTime(500);
		expect([vi.getTimerCount(), expiries]).toEqual([0, 1]);
	});

	it('reads every evaluation a replaced document or detached frame ends as a DocumentReplaced refusal', async () => {
		const { context, page } = await callerPage();
		const cdp = await context.newCDPSession(page);
		const contexts: string[] = [];
		cdp.on('Runtime.executionContextCreated', ({ context: created }) => contexts.push(created.uniqueId));
		await cdp.send('Runtime.enable');
		const evaluate = { expression: 'new Promise(() => {})', awaitPromise: true };
		const pending = [
			io(() => page.evaluate(evaluate.expression)),
			io(() => cdp.send('Runtime.evaluate', evaluate))
		];
		const handle = await page.evaluateHandle('document.body');
		const [replaced = unexpected()] = contexts;
		await page.goto(url + '/next');
		const stale = [
			io(() => cdp.send('Runtime.evaluate', { ...evaluate, uniqueContextId: replaced })),
			io(() => handle.evaluate((body) => body))
		];
		await page.evaluate("document.body.append(document.createElement('iframe'))");
		const child = page.frames()[1] ?? unexpected();
		const framed = io(() => child.evaluate(evaluate.expression));
		await page.evaluate("document.querySelector('iframe').remove()");
		for (const reply of await Promise.all([...pending, ...stale, framed])) {
			expect(reply).toMatchObject({ error: { _tag: 'Refused', reason: 'DocumentReplaced' } });
		}
	});
});
