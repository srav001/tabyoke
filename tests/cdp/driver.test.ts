import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { Result } from 'better-result';
import { beforeAll, describe, expect, onTestFinished, test, vi } from 'vite-plus/test';

import type { CdpAcquisitionOptions, CdpConnection, CdpSendOptions } from '../../src/cdp/connection.ts';
import { createDirectCdpDriver } from '../../src/cdp/driver.ts';
import { documentReads } from '../../src/cdp/reads.ts';
import { createTabState } from '../../src/cdp/tab-state.ts';
import type { FrameRoute } from '../../src/cdp/tab.ts';
import type { RawCastFrame } from '../../src/core/cast.ts';
import { computeBrowserTeardownBoundMs, createCleanupStack, defaultProcessKillOps } from '../../src/core/cleanup.ts';
import { validateConnectionConfig } from '../../src/core/config.ts';
import type { ViewPolicy } from '../../src/core/config.ts';
import { NAVIGATION_RESPONSE_TIMEOUT_MS } from '../../src/core/constants.ts';
import { NONE } from '../../src/core/driver-support.ts';
import type {
	BrowserDriver,
	DocumentLease,
	DriverDiagnostic,
	DriverSelection,
	WriteGate,
	WriteTarget
} from '../../src/core/driver.ts';
import { refusedError } from '../../src/core/errors.ts';
import { isString } from '../../src/core/guards.ts';
import { acquireBrowserSession, MOCK_KEYCHAIN_ARGS } from '../../src/core/launcher.ts';
import type { DirectCdpDriverOptions } from '../../src/core/launcher.ts';
import { createJournalPublisher, createPrivacyVault } from '../../src/core/privacy.ts';
import type { JournalEvent } from '../../src/core/privacy.ts';
import { asSignal } from '../../src/core/signal.ts';
import { createSession } from '../../src/session.ts';
import { HEADLESS_SHELL, launchTestBrowser } from '../fixtures/browser.ts';
import type { TestBrowser } from '../fixtures/browser.ts';
import { driverOptions, openDriver, pageTargets, preparedTab, sessionAt, targets } from '../fixtures/cdp-driver.ts';
import { fixtureDocument, fixturePolicy, unexpected } from '../fixtures/core.ts';

const PAGE = `<!doctype html><title>Fixture</title>
<style>body{margin:0;height:3000px}#red{position:absolute;top:0;left:0;width:200px;height:100px;background:red}
#blue{position:absolute;top:1500px;left:0;width:200px;height:100px;background:blue}</style>
<div id="red"></div><div id="blue"></div>
<main style="padding-top:200px"><h1>Local fixture</h1><button>Launch</button><input type="password" value="x"></main>`;

const FRAMES = `<!doctype html><title>Frames</title><main style="padding-top:200px"><h1>Parent</h1></main>
<iframe src="/child?a"></iframe><iframe src="/child?b"></iframe><iframe src="/child?c"></iframe>`;

const PENDING = "<script>fetch('/hanging')</script>";

const lateAnswer = Promise.withResolvers<void>();
let slowReloads = 0;

const BLANK_LINK =
	'<style>body{margin:0}a{display:block;width:200px;height:60px}</style><a href="about:blank">Blank</a>';

function routes(...[request, response]: Parameters<RequestListener>) {
	const path = request.url ?? '/';
	if (path === '/slow') {
		setTimeout(() => response.end('slow'), 300);
		return;
	}
	if (path.startsWith('/missing')) {
		response.writeHead(404).end('no');
		return;
	}
	if (path === '/hanging') {
		return;
	}
	if (path === '/slow-reload') {
		setTimeout(() => response.end('<title>Slow</title>'), slowReloads++ === 0 ? 0 : 20_000);
		return;
	}
	if (path === '/late') {
		setTimeout(() => {
			response.end('<title>Late</title>');
			lateAnswer.resolve();
		}, 20_000);
		return;
	}
	response.writeHead(200, { 'Content-Type': 'text/html' });
	const host = request.headers.host ?? '';
	const other = host.replace('127.0.0.1', 'localhost');
	if (path === '/oopif') {
		response.end(`<title>Outer</title><main>Outer</main><iframe src="http://${other}/child?remote"></iframe>`);
	} else if (path === '/pending-frames') {
		response.end(`${PENDING}<iframe src="/pending?a"></iframe><iframe src="/pending?b"></iframe>`);
	} else if (path === '/pending-oopif') {
		response.end(`<iframe src="http://${other}/pending?remote"></iframe>`);
	} else if (path.startsWith('/pending')) {
		response.end(PENDING);
	} else if (path === '/blank-link') {
		response.end(BLANK_LINK);
	} else if (path.startsWith('/child')) {
		response.end(`<button>Inside ${path.slice(7)}</button>`);
	} else {
		response.end(path === '/frames' ? FRAMES : PAGE);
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

function options(launched: TestBrowser, extra: Partial<DirectCdpDriverOptions> = {}) {
	return driverOptions(launched, origin + '/', extra);
}

async function open(extra: Partial<DirectCdpDriverOptions> = {}, launched?: TestBrowser) {
	const chromium = launched ?? (await browser());
	return { chromium, ...(await openDriver(options(chromium, extra))) };
}

function selected(selection: DriverSelection) {
	return selection._tag === 'Selected' ? selection : unexpected();
}

async function acquire(selection: DriverSelection): Promise<DocumentLease> {
	return (await selected(selection).acquire(new AbortController().signal)).unwrap();
}

async function tabsOf(driver: BrowserDriver) {
	const feature = driver.tabs._tag === 'Available' ? driver.tabs.operations : unexpected();
	return (await feature.list(NONE)).unwrap();
}

const READ = { _tag: 'Read', cancel: NONE } as const;

async function crash(chromium: TestBrowser, url: string) {
	const { route } = await sessionAt(chromium, url);
	void chromium.connection.send({
		route,
		method: 'Page.crash',
		params: {},
		cancel: NONE
	});
}

function jpegSize(bytes: Uint8Array) {
	const buffer = Buffer.from(bytes);
	for (let at = 2; at < buffer.length; at += 2 + buffer.readUInt16BE(at + 2)) {
		const marker = buffer.readUInt8(at + 1);
		if (marker >= 0xc0 && marker <= 0xc3) {
			return { width: buffer.readUInt16BE(at + 7), height: buffer.readUInt16BE(at + 5) };
		}
	}
	return unexpected();
}

async function browserProcesses() {
	const { stdout } = await promisify(execFile)('ps', ['-ax', '-o', 'pid=,ppid=,pgid=,command=']);
	const rows = stdout.split('\n').flatMap((line) => {
		const [pid, ppid, pgid, ...command] = line.trim().split(/\s+/);
		return command.join(' ').includes('chrome-headless-shell')
			? [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid) }]
			: [];
	});
	const leaders = new Set<number>();
	for (const { ppid, pgid } of rows) {
		if (ppid === process.pid) {
			leaders.add(pgid);
		}
	}
	return rows.filter(({ pgid }) => leaders.has(pgid));
}

function isAlive(pid: number) {
	return Result.try(() => process.kill(pid, 0)).isOk();
}

describe('direct CDP driver reads', () => {
	test('acquires one page at the restored address and answers every read page function', async () => {
		const { driver, selection, chromium } = await open();
		expect(await pageTargets(chromium)).toHaveLength(1);
		const lease = await acquire(selection());
		const document = lease.driver;
		expect(document.publication()).toMatchObject({ url: origin + '/', viewport: { width: 800, height: 600 } });

		const digest = (await document.evaluate('pageDigest', [], READ)).unwrap();
		expect(digest.title).toBe('Fixture');
		const found = (
			await document.evaluate('findRef', [{ name: { _tag: 'Text', text: 'Launch' } }, 1], READ)
		).unwrap();
		const ref = found._tag === 'Found' ? found.ref : unexpected();
		const resolved = (await document.evaluate('resolveRef', [{ ref, epoch: 1 }, 'Strict'], READ)).unwrap();
		expect(resolved).toMatchObject({ role: 'button', tag: 'button' });
		const region = (await document.evaluate('readRegion', [{ scope: 'main' }], READ)).unwrap();
		expect(region.text).toContain('Local fixture');
		const search = (await document.evaluate('findInPage', [{ query: 'fixture', scroll: false }], READ)).unwrap();
		expect(search.count).toBe(1);
		expect((await document.evaluate('passwordVisible', [], READ)).unwrap()).toBe(true);
		expect((await document.evaluate('viteProblem', [], READ)).unwrap()).toBe('');
		expect((await document.evaluate('staleRoutes', [], READ)).isOk()).toBe(true);

		const refused = await document.evaluate('scrollToText', ['Launch'], READ);
		expect(refused.isErr() && refused.error._tag).toBe('Refused');
		const target: WriteTarget = {
			activeId: lease.id,
			lease,
			document: fixtureDocument(selected(selection()).generation, { grant: lease.grant })
		};
		let units = 0;
		const gate: WriteGate = {
			signal: new AbortController().signal,
			async runUnit(spec) {
				units++;
				const reply = await spec.submit({
					id: 1,
					target: spec.target,
					deadline: performance.now() + 2000,
					signal: new AbortController().signal,
					confirmProgress: () => {}
				});
				return reply.mapError((failure) => failure.cause);
			},
			progress: () => unexpected(),
			completeStep() {}
		};
		const scrolled = await document.evaluate('scrollToText', ['Launch'], {
			_tag: 'Write',
			gate,
			unit: { stepIndex: 0, op: 'scrollToText', units: { _tag: 'Single' }, deadlineMs: 2000 },
			target
		});
		expect(scrolled.unwrap()).toBe(true);
		expect(units).toBe(1);

		expect((await document.readSiteState(NONE)).unwrap().origin).toEqual({ _tag: 'Origin', url: origin });
		expect((await document.hoverIcon({ x: 0.5, y: 0.5 }, NONE)).isOk()).toBe(true);
		expect(
			await driver
				.close()
				.then((r) => (r.isErr() ? r.error.failures.map((f) => `${f.step}: ${f.error.message}`) : []))
		).toEqual([]);
		await vi.waitFor(async () => expect(await pageTargets(chromium)).toHaveLength(0));
		expect((await document.evaluate('viteProblem', [], READ)).isErr()).toBe(true);
		expect(chromium.connection.inFlightCount()).toBe(0);
	});

	test('reads cookies and local storage of the current site only', async () => {
		const { selection, chromium } = await open();
		const page = await sessionAt(chromium, origin + '/');
		await page.run("localStorage.setItem('k', 'v'); document.cookie = 'mine=1'");
		await chromium.call('Storage.setCookies', {
			cookies: [{ name: 'other', value: '2', url: 'https://example.com/' }]
		});
		const state = (await (await acquire(selection())).driver.readSiteState(NONE)).unwrap();
		expect(state.localStorage).toEqual([['k', 'v']]);
		expect(state.cookies.map(({ name, sameSite }) => [name, sameSite])).toEqual([['mine', 'Lax']]);
	});

	test('captures viewport and document-clipped JPEG images', async () => {
		const { selection, chromium } = await open();
		const document = (await acquire(selection())).driver;
		const full = (await document.image({ _tag: 'None' }, NONE)).unwrap();
		expect(Array.from(full.subarray(0, 3))).toEqual([0xff, 0xd8, 0xff]);
		expect(jpegSize(full)).toEqual({ width: 800, height: 600 });
		const clip = { _tag: 'Clip', rect: { x: 0, y: 0, width: 100, height: 50 } } as const;
		const top = (await document.image(clip, NONE)).unwrap();
		expect(jpegSize(top)).toEqual({ width: 100, height: 50 });
		const page = await sessionAt(chromium, origin + '/');
		await page.run('scrollTo(0, 1500)');
		const scrolled = (await document.image(clip, NONE)).unwrap();
		expect(Buffer.from(scrolled).equals(Buffer.from(top))).toBe(false);
		console.log(`jpeg bytes: viewport ${full.length}, clip ${top.length} -> ${scrolled.length} after scroll`);
	});

	test('captures accessibility of the main document and three child frames under one deadline', async () => {
		const { selection } = await open({ initialAddress: { _tag: 'Restore', url: origin + '/frames' } });
		const document = (await acquire(selection())).driver;
		const ax = document.accessibility._tag === 'Available' ? document.accessibility.operations : unexpected();
		const children = ['a', 'b', 'c'].map((name) => `${origin}/child?${name}`);
		await vi.waitFor(() => expect(document.activityNow().count).toBe(0));
		const started = performance.now();
		const main = (await ax.capture({ _tag: 'Main' }, NONE)).unwrap();
		const child = (await ax.capture({ _tag: 'Child', urls: children }, NONE)).unwrap();
		const elapsed = performance.now() - started;
		function names(result: typeof main) {
			return result._tag === 'Captured' ? result.items.map((item) => item.name) : unexpected();
		}
		expect(names(main)).toContain('Parent');
		expect(names(child)).toEqual(expect.arrayContaining(['Inside a', 'Inside b', 'Inside c']));
		expect(child._tag === 'Captured' && child.truncated).toBe(false);
		expect(elapsed).toBeLessThan(1800);
		console.log(`accessibility: ${names(child).length} child items in ${elapsed.toFixed(0)} ms (both captures)`);
	});

	function quietReads(
		quietRealm: Parameters<typeof documentReads>[0]['quietRealm'],
		port: Partial<Parameters<typeof documentReads>[0]> = {}
	) {
		const scope = createCleanupStack({ _tag: 'StderrOnly' });
		const tabState = createTabState({
			viewport: { width: 800, height: 600 },
			sourceRevision: () => 0,
			nextGeneration: () => fixtureDocument(1).generation,
			commit: () => {},
			send: async () => Result.ok({})
		});
		const { members } = documentReads(
			{
				tab: tabState.members,
				instrumentation: Result.ok(),
				releaseStep: 'test',
				stopNavigation: async () => Result.ok(),
				evaluate: async () => Result.ok(null),
				quietRealm,
				frameTree: async () => Result.err(unexpected()),
				axTree: async () => Result.ok([]),
				cookies: async () => Result.ok([]),
				hover: async () => Result.ok('default'),
				concealment: { _tag: 'Unsupported' },
				capture: async () => Result.ok(new Uint8Array()),
				...port
			},
			scope,
			{
				operations: { steps: new Set(), reads: new Set(), bridge: new Set() },
				permissionWrites: 'Owned',
				storageWrites: 'Owned',
				uploadTransport: { _tag: 'LocalPath' }
			},
			{ current: () => Result.ok(), retire: async () => Result.ok() }
		);
		return { members, scope };
	}
	test('captures after a short wait while the page holds the overlay Conceal, and not once cancelled', async () => {
		const events: string[] = [];
		const held = new Promise<never>(() => {});
		const reveal = () => {
			events.push('Reveal');
		};
		const { members, scope } = quietReads(async () => unexpected(), {
			concealment: { _tag: 'Available', operations: { conceal: () => ({ painted: held, reveal }) } },
			capture: async () => {
				events.push('capture');
				return Result.ok(new Uint8Array([1]));
			}
		});
		const started = performance.now();
		expect((await members.image({ _tag: 'None' }, NONE)).unwrap()).toEqual(new Uint8Array([1]));
		const waited = performance.now() - started;
		expect(events).toEqual(['capture', 'Reveal']);
		expect(waited).toBeGreaterThanOrEqual(140);
		expect(waited).toBeLessThan(600);
		events.length = 0;
		const stop = new AbortController();
		const pending = members.image({ _tag: 'None' }, asSignal(stop.signal));
		stop.abort('stopped');
		expect((await pending).isErr()).toBe(true);
		await vi.waitFor(() => expect(events).toEqual(['Reveal']));
		await scope.close();
		console.log(`held Conceal: captured after ${waited.toFixed(0)} ms; a cancelled capture took no shot`);
	});

	const quietWait = {
		_tag: 'Wait',
		after: { _tag: 'Immediate' },
		earliest: 0,
		ms: 100,
		limit: 3000,
		token: 1
	} as const;

	test('stops a quiet wait whose lease is disposed while its realm is still resolving', async () => {
		const realm = Promise.withResolvers<void>();
		let evaluated = 0;
		const { members, scope } = quietReads(async () => {
			await realm.promise;
			return Result.ok({
				async evaluate() {
					evaluated++;
					return Result.ok(1);
				},
				current: () => true
			});
		});
		const quiet = members.startQuiet({ _tag: 'ProbeRevision' }, NONE);
		await scope.close();
		realm.resolve();
		const result = await quiet.result;
		expect(result.isErr() ? result.error._tag : 'Ok').toBe('PageChanged');
		expect(evaluated).toBe(0);
		console.log('quiet wait, lease disposed while resolving: PageChanged, 0 quiet evaluations');
	});

	test('cancels a quiet wait in the page only while it has no answer', async () => {
		for (const answer of [Result.ok(7), Result.err(refusedError('The quiet wait failed.'))]) {
			const sent: string[] = [];
			const { members, scope } = quietReads(async () =>
				Result.ok({
					async evaluate(source: string) {
						sent.push(source);
						return sent.length === 1 ? answer : Result.ok(0);
					},
					current: () => true
				})
			);
			const quiet = members.startQuiet(quietWait, NONE);
			expect((await quiet.result).isOk()).toBe(answer.isOk());
			const cancel = quiet.cancelWait._tag === 'Supported' ? quiet.cancelWait : unexpected();
			expect((await cancel.send(1)).isOk()).toBe(true);
			expect(sent).toHaveLength(answer.isOk() ? 1 : 2);
			await scope.close();
		}
		console.log('quiet wait: answered sends 0 cancel evaluations, a failed answer still sends 1');
	});

	test('runs the quiet wait and cancels it in the page', async () => {
		const { selection } = await open();
		const lease = await acquire(selection());
		const probe = lease.driver.startQuiet({ _tag: 'ProbeRevision' }, NONE);
		const revision = (await probe.result).unwrap();
		expect(probe.token).toBe(-1);
		expect(revision._tag).toBe('Quiet');
		const wait = { _tag: 'Wait', after: { _tag: 'Immediate' }, earliest: 0 } as const;
		const quiet = lease.driver.startQuiet({ ...wait, ms: 100, limit: 3000, token: 1 }, NONE);
		const started = performance.now();
		expect((await quiet.result).isOk()).toBe(true);
		const quietMs = performance.now() - started;
		const long = lease.driver.startQuiet({ ...wait, ms: 10_000, limit: 20_000, token: 2 }, NONE);
		const cancelledAt = performance.now();
		const cancel = long.cancelWait._tag === 'Supported' ? long.cancelWait : unexpected();
		expect((await cancel.send(2)).isOk()).toBe(true);
		await long.physicallySettled;
		const cancelMs = performance.now() - cancelledAt;
		expect(cancelMs).toBeLessThan(1000);
		const aborted = lease.driver.startQuiet(
			{ ...wait, ms: 100, limit: 500, token: 3 },
			asSignal(AbortSignal.abort())
		);
		expect((await aborted.result).isErr()).toBe(true);
		console.log(
			`quiet: 100 ms window settled in ${quietMs.toFixed(0)} ms, 10 s wait cancelled in ${cancelMs.toFixed(0)} ms`
		);
	});

	test('publishes addresses, activity, diagnostics and a new generation per document', async () => {
		const { driver, selection, seen, chromium } = await open();
		const diagnostics: DriverDiagnostic[] = [];
		driver.subscribeDiagnostics((event) => diagnostics.push(event));
		const first = selected(selection());
		const lease = await acquire(first);
		const urls: string[] = [];
		const counts: number[] = [];
		lease.driver.subscribePublication(({ url }) => urls.push(url));
		lease.driver.subscribeActivity(({ count }) => counts.push(count));
		const page = await sessionAt(chromium, origin + '/');
		await page.run("location.hash = 'here'");
		await vi.waitFor(() => expect(lease.driver.publication().url).toBe(origin + '/#here'));
		await page.run(
			"fetch('/slow'); fetch('/missing?token=1'); console.error('broke'); setTimeout(() => { throw new Error('thrown') })"
		);
		await vi.waitFor(() => expect(counts).toContain(1));
		await vi.waitFor(() => expect(lease.driver.activityNow().count).toBe(0), { timeout: 3000 });
		await vi.waitFor(() => expect(diagnostics.length).toBeGreaterThanOrEqual(3));
		expect(diagnostics.map(({ entry }) => entry.type ?? entry.message)).toEqual(
			expect.arrayContaining(['http_error', 'broke', 'thrown'])
		);
		expect(diagnostics.find(({ entry }) => entry.type === 'http_error')?.entry.url).toBe(origin + '/missing');
		expect(seen).toHaveLength(1);

		await page.call('Page.navigate', { url: origin + '/frames' });
		await vi.waitFor(() => expect(selected(selection()).generation).not.toBe(first.generation));
		const next = selected(selection());
		expect(driver.bindingAuthority.status(first.grant)).toBe('Replaced');
		expect(driver.bindingAuthority.status(next.grant)).toBe('Active');
		expect((await lease.driver.evaluate('viteProblem', [], READ)).isErr()).toBe(true);
		const after = await acquire(next);
		expect(after.driver.publication().url).toBe(origin + '/frames');
		expect((await after.driver.evaluate('pageDigest', [], READ)).unwrap().title).toBe('Frames');
		console.log(
			`feeds: ${urls.length} publications, peak inflight ${Math.max(...counts)}, ${diagnostics.length} diagnostics`
		);
	});

	test('reports the requests a replaced document leaves unfinished, which Chromium never ends', async () => {
		const { chromium, driver } = await open();
		const diagnostics: DriverDiagnostic[] = [];
		driver.subscribeDiagnostics((event) => diagnostics.push(event));
		const page = await sessionAt(chromium, origin + '/');
		await page.run('void fetch("/slow")');
		await page.call('Page.navigate', { url: origin + '/next' });
		await vi.waitFor(() => expect(diagnostics).toHaveLength(1));
		expect(diagnostics[0]?.entry).toEqual({
			type: 'request_failed',
			url: origin + '/slow',
			method: 'GET',
			error: 'net::ERR_ABORTED'
		});
		console.log('diagnostics: 1 abandoned fetch reported once, 0 reports for the 2 navigations');
	});

	test('keeps inflight accounting and reads correct across a cross-origin frame', async () => {
		const { selection, chromium } = await open({ initialAddress: { _tag: 'Restore', url: origin + '/oopif' } });
		const lease = await acquire(selection());
		await vi.waitFor(() => expect(lease.driver.activityNow().count).toBe(0), { timeout: 3000 });
		const before = lease.driver.publication().framePublication;
		const page = await sessionAt(chromium, origin + '/oopif');
		const remote = origin.replace('127.0.0.1', 'localhost');
		await page.run(
			`new Promise((done) => { const f = document.querySelector('iframe'); f.onload = () => done(); f.src = '${remote}/child?again'; })`
		);
		await vi.waitFor(() => expect(lease.driver.publication().framePublication).toBeGreaterThan(before));
		await vi.waitFor(() => expect(lease.driver.activityNow().count).toBe(0), { timeout: 3000 });
		expect((await lease.driver.evaluate('pageDigest', [], READ)).unwrap().title).toBe('Outer');
		console.log(`oopif: framePublication ${before} -> ${lease.driver.publication().framePublication}, inflight 0`);
	});

	test('routes a cross-origin frame to its own session and realm for the other direct CDP modules', async () => {
		const { tab, stack } = await preparedTab(await browser());
		const attached: FrameRoute[] = [];
		const children: string[] = [];
		tab.subscribeRoutes((route) => attached.push(route));
		tab.events.subscribe(({ method, params }) => {
			if (method === 'Page.frameAttached' && isString(params.frameId)) {
				children.push(params.frameId);
			}
		});
		(await tab.call(tab.route, 'Page.navigate', { url: origin + '/oopif' })).unwrap();
		await vi.waitFor(() => expect(attached).toHaveLength(2));
		const frame = children[0] ?? unexpected();
		await vi.waitFor(async () => {
			const world = (await tab.world(frame, NONE)).unwrap();
			expect(world.route).not.toEqual(tab.route);
			const read = await tab.evaluate(world, 'location.hostname + " " + document.body.innerText');
			expect(read.unwrap()).toBe('localhost Inside remote');
		});
		let detached = false;
		void attached[1]!.detached.then(() => {
			detached = true;
		});
		expect((await stack.close()).isOk()).toBe(true);
		await vi.waitFor(() => expect(detached).toBe(true));
		expect((await tab.world(frame, NONE)).isErr()).toBe(true);
		console.log(`hooks: ${attached.length} routes (main + 1 cross-origin frame)`);
	});

	test('casts acked JPEG frames through the selected document', async () => {
		const { selection, chromium } = await open();
		const lease = await acquire(selection());
		const page = await sessionAt(chromium, origin + '/');
		await page.run(
			"(function draw(n) { document.querySelector('h1').textContent = n; requestAnimationFrame(() => draw(n + 1)) })(0)"
		);
		const feature =
			lease.driver.screencast._tag === 'Available' ? lease.driver.screencast.operations : unexpected();
		const frames: RawCastFrame[] = [];
		const attempt = (
			await feature.startCast({
				attemptId: 1,
				source: {
					_tag: 'Selected',
					generation: selected(selection()).generation,
					profile: { _tag: 'Capped', width: 800, height: 600 },
					key: 'source'
				},
				pacing: 'Streamed',
				callbacks: { onFrame: (_id, frame) => frames.push(frame) },
				signal: new AbortController().signal
			})
		).unwrap();
		await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(5), { timeout: 5000 });
		expect((await attempt.stop()).isOk()).toBe(true);
		const published = frames.length;
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(frames.length).toBe(published);
		expect(frames[0]?.bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
		console.log(`cast: ${published} frames, 0 after stop`);
	});
});

describe('cdp-target-popup-and-recovery-matrix', () => {
	test.each([
		['person', 'App', 1, 'opener'],
		['person', 'Web', 2, 'popup'],
		['agent', 'App', 2, 'opener']
	] as const)('%s steering on a streamed %s view', async (actor, site, pages, holder) => {
		const view: ViewPolicy = { _tag: 'Streamed', site };
		const { driver, selection, chromium } = await open({ view, steering: () => actor });
		const opener = selected(selection());
		const page = await sessionAt(chromium, origin + '/');
		await page.run("window.open('/child?popup'); 1");
		await vi.waitFor(async () => expect(await pageTargets(chromium)).toHaveLength(pages));
		await vi.waitFor(async () => expect(await tabsOf(driver)).toHaveLength(pages));
		await vi.waitFor(async () => {
			const chosen = (await tabsOf(driver)).find((tab) => tab.selected) ?? unexpected();
			expect(chosen.url).toBe(holder === 'popup' ? origin + '/child' : origin + '/');
		});
		expect(selected(selection()) === opener).toBe(holder === 'opener');
	});

	test('adopts a popup opened while its opener is still being prepared', async () => {
		const chromium = await browser();
		let snapshots = 0;
		const connection: CdpConnection = {
			...chromium.connection,
			async send(command) {
				if (command.method === 'Page.getFrameTree' && ++snapshots === 1) {
					const expression = `window.open('${origin}/child?popup'); 1`;
					await chromium.call('Runtime.evaluate', { expression, userGesture: true }, command.route);
					await vi.waitFor(async () => expect(await pageTargets(chromium)).toHaveLength(2));
				}
				return chromium.connection.send(command);
			}
		};
		const { driver, selection } = await open({ connection }, chromium);
		await vi.waitFor(async () => expect(await tabsOf(driver)).toHaveLength(2));
		const opener = (await pageTargets(chromium)).find(({ url }) => url === origin + '/') ?? unexpected();
		await chromium.call('Target.closeTarget', { targetId: opener.targetId });
		await vi.waitFor(async () => expect((await tabsOf(driver)).map((tab) => tab.url)).toEqual([origin + '/child']));
		const popup = await acquire(selection());
		const region = (await popup.driver.evaluate('readRegion', [{ scope: 'page' }], READ)).unwrap();
		expect(region.text).toContain('Inside popup');
		console.log('popup of a preparing opener (direct): 2 tabs listed, popup read after its opener closed');
	});

	test('reads the popup document, hands back to its opener, and closes with its last tab', async () => {
		const { driver, selection, chromium, seen } = await open({
			view: { _tag: 'Streamed', site: 'Web' },
			steering: () => 'person'
		});
		const page = await sessionAt(chromium, origin + '/');
		await page.run("window.open('/child?popup'); 1");
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		const popup = await acquire(selection());
		expect(popup.driver.publication().url).toBe(origin + '/child?popup');
		const region = (await popup.driver.evaluate('readRegion', [{ scope: 'page' }], READ)).unwrap();
		expect(region.text).toContain('Inside popup');
		const popupTarget = (await pageTargets(chromium)).find(({ url }) => url.endsWith('?popup')) ?? unexpected();
		await chromium.call('Target.closeTarget', { targetId: popupTarget.targetId });
		await vi.waitFor(() => expect(selected(selection()).grant).toMatchObject({ contextId: page.targetId }));
		await chromium.call('Target.closeTarget', { targetId: page.targetId });
		await vi.waitFor(() => expect(selection()._tag).toBe('Closed'));
		expect(
			await driver
				.close()
				.then((r) => (r.isErr() ? r.error.failures.map((f) => `${f.step}: ${f.error.message}`) : []))
		).toEqual([]);
	});

	test('recovers a crashed selected page once, then fails on a second crash within the cooldown', async () => {
		const proposed: string[] = [];
		const { driver, selection, chromium, seen } = await open({
			recoveryUrl: {
				_tag: 'Host',
				resolveRecoveryUrl: async (url) => {
					proposed.push(url);
					return Result.ok(url + '?recovered');
				}
			}
		});
		const first = selected(selection());
		const started = performance.now();
		await crash(chromium, origin + '/');
		await vi.waitFor(() => expect(seen).toHaveLength(3), { timeout: 10_000 });
		const recoveredMs = performance.now() - started;
		expect(seen.map(({ _tag }) => _tag)).toEqual(['Selected', 'Recovering', 'Selected']);
		expect(seen[1]).toMatchObject({
			error: {
				_tag: 'PageCrashed',
				message:
					'The page crashed and was reloaded at /?recovered, so its state may differ. Observe it and repeat the step.'
			}
		});
		expect(proposed).toEqual([origin + '/']);
		expect(await pageTargets(chromium)).toHaveLength(1);
		const recovered = await acquire(selection());
		expect(recovered.driver.publication().url).toBe(origin + '/?recovered');
		expect(driver.bindingAuthority.status(first.grant)).toBe('Replaced');

		await crash(chromium, origin + '/?recovered');
		await vi.waitFor(() => expect(selection()._tag).toBe('Failed'), { timeout: 10_000 });
		const failed = selection();
		expect(failed._tag === 'Failed' && failed.error).toMatchObject({
			_tag: 'PageCrashed',
			message: 'Chrome crashed twice within a minute on /; it most likely ran out of memory.'
		});
		await vi.waitFor(async () => expect(await pageTargets(chromium)).toHaveLength(0));
		console.log(`recovery: adopted in ${recoveredMs.toFixed(0)} ms; second crash -> Failed, 0 targets`);
	});

	test.each([
		['Web', 'Served'],
		['App', 'Elsewhere']
	] as const)(
		'adopts the replacement tab of a crashed page in the %s site whose app is %s once the reference harness would',
		async (site, served) => {
			const server = createServer(routes);
			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
			const address = server.address();
			const port = address === null || isString(address) ? unexpected() : address.port;
			const app = `http://127.0.0.1:${port}/`;
			onTestFinished(() => {
				server.closeAllConnections();
				server.close();
			});
			const chromium = await browser();
			const upstream = served === 'Served' ? new URL(app).origin : 'http://127.0.0.1:1';
			const spec = { app: 1, epoch: 1, address: upstream + '/', upstream, publicOrigin: upstream };
			const events: JournalEvent[] = [];
			const privacy = createPrivacyVault();
			const { selection, seen } = await openDriver(
				driverOptions(chromium, app, {
					view: { _tag: 'Streamed', site },
					appTarget: {
						current: () => ({
							_tag: 'AppTarget',
							target: { _tag: 'Stable', spec },
							sourceRevision: 0,
							refreshFloor: 0
						}),
						subscribe: () => () => {},
						retarget: unexpected,
						publicUrl: (url) => url,
						publicText: (text) => text
					},
					journal: createJournalPublisher({
						accountingMode: 'Shared',
						privacy,
						onJournal: { _tag: 'Callback', fn: (event) => events.push(event) }
					})
				})
			);
			server.closeAllConnections();
			server.close();
			const started = performance.now();
			await crash(chromium, app);
			if (served === 'Served') {
				setTimeout(() => server.listen(port, '127.0.0.1'), 2_500);
			}
			await vi.waitFor(() => expect(seen.map(({ _tag }) => _tag)).toContain('Recovering'), { timeout: 15_000 });
			await vi.waitFor(() => expect(selection()._tag).toBe('Selected'), { timeout: 15_000 });
			const ms = performance.now() - started;
			const expected = served === 'Served' ? app : 'chrome-error://chromewebdata/';
			const url = await vi.waitFor(async () => {
				const lease = await acquire(selection());
				expect(lease.driver.publication().url).toBe(expected);
				return lease.driver.publication().url;
			});
			if (served === 'Served') {
				expect(ms).toBeGreaterThan(2_500);
			} else {
				expect(ms).toBeLessThan(2_000);
			}
			await vi.waitFor(() =>
				expect(events.filter(({ type }) => type.startsWith('page_'))).toMatchObject([
					{ type: 'page_crashed', details: { url: app } },
					...(served === 'Served' ? [] : [{ type: 'page_recovery_navigation_failed' }])
				])
			);
			console.log(`crash with the app ${served} in ${site}: adopted ${url} after ${ms.toFixed(0)} ms`);
		},
		20_000
	);

	test('journals a crashed page whose recovery address the host cannot give', async () => {
		const events: JournalEvent[] = [];
		const privacy = createPrivacyVault();
		const { selection, chromium } = await open({
			recoveryUrl: { _tag: 'Host', resolveRecoveryUrl: async () => Result.err(refusedError('No recovery.')) },
			journal: createJournalPublisher({
				accountingMode: 'Shared',
				privacy,
				onJournal: { _tag: 'Callback', fn: (event) => events.push(event) }
			})
		});
		await crash(chromium, origin + '/');
		await vi.waitFor(() => expect(selection()._tag).toBe('Failed'), { timeout: 10_000 });
		await vi.waitFor(() =>
			expect(events.filter(({ type }) => type.startsWith('page_'))).toMatchObject([
				{ type: 'page_recovery_failed', details: { error: 'No recovery.' } }
			])
		);
	});

	test('stops the load of a recovered tab whose site never answers', async () => {
		let down = false;
		let dropped = false;
		const server = createServer((_request, response) => {
			if (down) {
				response.on('close', () => (dropped = true));
			} else {
				response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Up</title>');
			}
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		onTestFinished(() => {
			server.closeAllConnections();
			server.close();
		});
		const address = server.address();
		const app = `http://127.0.0.1:${address === null || isString(address) ? unexpected() : address.port}/`;
		const chromium = await browser();
		await openDriver(driverOptions(chromium, app));
		const real = globalThis.setTimeout;
		function shortened(handler: () => void, delay = 0) {
			return real(handler, delay === NAVIGATION_RESPONSE_TIMEOUT_MS ? 500 : delay);
		}
		// SAFETY: The real timer, with only the delay changed.
		const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(shortened as typeof setTimeout);
		onTestFinished(() => spy.mockRestore());
		down = true;
		await crash(chromium, app);
		await vi.waitFor(() => expect(dropped).toBe(true), { timeout: 5_000 });
	}, 15_000);

	test('replaces the tab only once the new app answers, then clears the old origin', async () => {
		const { driver, selection, chromium } = await open();
		const replacement =
			driver.tabReplacement._tag === 'Available' ? driver.tabReplacement.operations : unexpected();
		const old = await sessionAt(chromium, origin + '/');
		await old.value("localStorage.setItem('kept', '1'); document.cookie = 'session=1; max-age=600'; 1");
		const signal = new AbortController().signal;
		const before = selected(selection());

		async function switched(address: string, previous: string) {
			await (await replacement.replaceTab(address, signal)).unwrap().commit(previous);
		}

		const refused = await replacement.replaceTab(origin + '/missing', signal);
		expect(refused.isErr() && refused.error.message).toBe('The app did not answer.');
		expect(selected(selection()).generation).toBe(before.generation);
		await vi.waitFor(async () => expect(await pageTargets(chromium)).toHaveLength(1));
		expect(await old.value("localStorage.getItem('kept')")).toBe('1');

		const other = origin.replace('127.0.0.1', 'localhost');
		const switching = (await replacement.replaceTab(other + '/', signal)).unwrap();
		expect(await pageTargets(chromium)).toHaveLength(2);
		expect(await old.value("localStorage.getItem('kept')")).toBe('1');
		await switching.commit(origin);
		expect(selected(selection()).generation).not.toBe(before.generation);
		await vi.waitFor(async () =>
			expect((await pageTargets(chromium)).map(({ url }) => url)).toEqual([other + '/'])
		);
		const { cookies } = await chromium.call('Storage.getCookies');
		expect(cookies).toEqual([]);
		await switched(origin + '/', other);
		const back = await sessionAt(chromium, origin + '/');
		expect(await back.value("localStorage.getItem('kept')")).toBeNull();
		await vi.waitFor(async () =>
			expect((await pageTargets(chromium)).map(({ url }) => url)).toEqual([origin + '/'])
		);
		console.log('replaceTab: a 404 reply kept the old tab; new tab cleared the old origin storage and cookies');
	});

	test('gives the old tab back on restore, and keeps the new one when the old tab is gone', async () => {
		const { driver, selection, chromium } = await open();
		const replacement =
			driver.tabReplacement._tag === 'Available' ? driver.tabReplacement.operations : unexpected();
		const old = await sessionAt(chromium, origin + '/');
		await old.value("localStorage.setItem('kept', '1'); 1");
		const signal = new AbortController().signal;
		const before = selected(selection());
		const other = origin.replace('127.0.0.1', 'localhost') + '/';
		async function urls() {
			return (await pageTargets(chromium)).map(({ url }) => url);
		}

		await (await replacement.replaceTab(other, signal)).unwrap().restore();
		expect(selected(selection()).generation).toBe(before.generation);
		await vi.waitFor(async () => expect(await urls()).toEqual([origin + '/']));
		expect(await tabsOf(driver)).toMatchObject([{ url: origin + '/', selected: true }]);
		expect(await old.value("localStorage.getItem('kept')")).toBe('1');

		const replaced = (await replacement.replaceTab(other, signal)).unwrap();
		await chromium.call('Target.closeTarget', { targetId: old.targetId });
		await vi.waitFor(async () => expect(await urls()).toEqual([other]));
		await replaced.restore();
		expect(await urls()).toEqual([other]);
		expect(await tabsOf(driver)).toMatchObject([{ url: other, selected: true }]);
		console.log('restore: old tab back with 1 target; with the old tab closed, the new one stayed as the only tab');
	});

	test('cancelling setup through the cleanup stack leaves no target behind', async () => {
		const chromium = await browser();
		const cleanupStack = createCleanupStack({ _tag: 'StderrOnly' });
		const listening = new Set<() => void>();
		function counted(unsubscribe: () => void) {
			listening.add(unsubscribe);
			return () => {
				listening.delete(unsubscribe);
				unsubscribe();
			};
		}
		const connection: CdpConnection = {
			...chromium.connection,
			subscribeEvents: (listener) => counted(chromium.connection.subscribeEvents(listener)),
			subscribeClose: (listener) => counted(chromium.connection.subscribeClose(listener)),
			subscribeSessionEnd: (sessionId, listener) =>
				counted(chromium.connection.subscribeSessionEnd(sessionId, listener))
		};
		const creating = createDirectCdpDriver(options(chromium, { connection, cleanupStack }));
		expect((await cleanupStack.close()).isOk()).toBe(true);
		expect((await creating).isErr()).toBe(true);
		await vi.waitFor(async () => expect(await pageTargets(chromium)).toHaveLength(0));
		expect(chromium.connection.inFlightCount()).toBe(0);
		expect(listening.size).toBe(0);
	});
});

describe('direct CDP driver teardown and navigation', () => {
	test('leaves a restored page load that outlives its limit running, so it still arrives', async () => {
		const chromium = await browser();
		let commits = 0;
		chromium.connection.subscribeEvents(({ method, params }) => {
			if (method === 'Page.frameNavigated' && JSON.stringify(params).includes('/late')) {
				commits++;
			}
		});
		const started = performance.now();
		await open({ initialAddress: { _tag: 'Restore', url: origin + '/late' } }, chromium);
		const failedMs = performance.now() - started;
		await lateAnswer.promise;
		await sleep(1_000);
		console.log(`restore gave up after ${failedMs.toFixed(0)} ms; commits after the 20,000 ms answer: ${commits}`);
		expect(commits).toBe(1);
	}, 40_000);

	test('closes while a dialog is open and file choosers are intercepted', async () => {
		const { driver, selection, chromium } = await open();
		const lease = await acquire(selection());
		const choosers = lease.driver.choosers._tag === 'Available' ? lease.driver.choosers.operations : unexpected();
		(await choosers.intercept('On')).unwrap();
		const asked = Promise.withResolvers<void>();
		onTestFinished(lease.driver.subscribePrompts(() => asked.resolve()));
		const page = await sessionAt(chromium, origin + '/');
		await page.run("setTimeout(() => alert('blocking'))");
		await asked.promise;
		const started = performance.now();
		const closed = await driver.close();
		const ms = performance.now() - started;
		expect(
			closed.isErr() ? closed.error.failures.map(({ step, error }) => `${step}: ${error.message}`) : []
		).toEqual([]);
		expect(ms).toBeLessThan(100);
		console.log(`dialog + interception: closed in ${ms.toFixed(0)} ms, 0 failures`);
	});

	test.each(['closed', 'crashed', 'killed'] as const)(
		'closes at once after an intercepting tab is %s',
		async (loss) => {
			const { driver, selection, seen, chromium } = await open();
			const lease = await acquire(selection());
			const choosers =
				lease.driver.choosers._tag === 'Available' ? lease.driver.choosers.operations : unexpected();
			(await choosers.intercept('On')).unwrap();
			const page = await sessionAt(chromium, origin + '/');
			const started = performance.now();
			if (loss === 'closed') {
				await chromium.call('Target.closeTarget', { targetId: page.targetId });
			} else if (loss === 'crashed') {
				await crash(chromium, origin + '/');
				await vi.waitFor(() => expect(seen).toHaveLength(3), { timeout: 5000 });
			} else {
				process.kill(chromium.pid ?? unexpected(), 'SIGKILL');
			}
			const closed = await driver.close();
			const ms = performance.now() - started;
			expect(
				closed.isErr() ? closed.error.failures.map(({ step, error }) => `${step}: ${error.message}`) : []
			).toEqual([]);
			expect(ms).toBeLessThan(1000);
			console.log(`intercepting tab ${loss}: closed in ${ms.toFixed(0)} ms, 0 failures`);
		}
	);

	test.each([false, true])(
		'closes at once when the selected tab crashes while it is retiring (file chooser intercepted: %s)',
		async (intercepted) => {
			const { driver, selection, seen, chromium } = await open();
			const lease = await acquire(selection());
			if (intercepted) {
				const choosers =
					lease.driver.choosers._tag === 'Available' ? lease.driver.choosers.operations : unexpected();
				(await choosers.intercept('On')).unwrap();
			}
			const asked = Promise.withResolvers<void>();
			onTestFinished(lease.driver.subscribePrompts(() => asked.resolve()));
			const page = await sessionAt(chromium, origin + '/');
			await page.run("setTimeout(() => alert('blocking'))");
			await asked.promise;
			await crash(chromium, origin + '/');
			// EDGE_CASE: An open dialog holds the renderer, so its crash is reported only once it's dismissed.
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(seen).toHaveLength(1);
			const started = performance.now();
			const closed = await driver.close();
			const ms = performance.now() - started;
			expect(
				closed.isErr() ? closed.error.failures.map(({ step, error }) => `${step}: ${error.message}`) : []
			).toEqual([]);
			expect(ms).toBeLessThan(500);
			console.log(`crash while retiring (chooser ${intercepted}): closed in ${ms.toFixed(0)} ms, 0 failures`);
		}
	);

	test('aborts a hover read on a wedged renderer and retires the tab', async () => {
		const { selection, chromium } = await open();
		const lease = await acquire(selection());
		const page = await sessionAt(chromium, origin + '/');
		void page.run('setTimeout(() => { const end = Date.now() + 6000; while (Date.now() < end) {} }, 10)');
		await new Promise((resolve) => setTimeout(resolve, 80));
		const abort = new AbortController();
		const started = performance.now();
		const hover = lease.driver.hoverIcon({ x: 0.5, y: 0.5 }, asSignal(abort.signal));
		setTimeout(() => abort.abort('cancel hover'), 50);
		const result = await hover;
		const ms = performance.now() - started;
		expect(result.isErr() ? result.error._tag : 'Ok').toBe('Aborted');
		expect(ms).toBeGreaterThanOrEqual(3950);
		expect(ms).toBeLessThan(4500);
		expect(selection()._tag).toBe('Closed');
		console.log(`hover on a wedged renderer: Aborted after ${ms.toFixed(0)} ms`);
	}, 15_000);

	test('ends a tab list cancelled while a popup is still being prepared', async () => {
		const chromium = await browser();
		const held = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		let trees = 0;
		const connection: CdpConnection = {
			...chromium.connection,
			async send(command: CdpSendOptions) {
				if (command.method === 'Page.getFrameTree' && ++trees === 2) {
					reached.resolve();
					await held.promise;
				}
				return chromium.connection.send(command);
			}
		};
		const errors = vi.spyOn(console, 'error');
		onTestFinished(() => errors.mockRestore());
		const { driver } = await open({ connection }, chromium);
		onTestFinished(() => held.resolve());
		const page = await sessionAt(chromium, origin + '/');
		await page.run("window.open('/child'); 1");
		await reached.promise;
		const abort = new AbortController();
		const tabs = driver.tabs._tag === 'Available' ? driver.tabs.operations : unexpected();
		const started = performance.now();
		const listing = tabs.list(asSignal(abort.signal));
		abort.abort('caller cancelled the list');
		const listed = await listing;
		const ms = performance.now() - started;
		expect(listed.isErr() && listed.error._tag).toBe('Aborted');
		expect(ms).toBeLessThan(500);
		expect(errors).not.toHaveBeenCalled();
		console.log(`tab list: cancelled in ${ms.toFixed(0)} ms, 0 stderr lines`);
	});

	test('waits for the new document to have a context before a quiet wait', async () => {
		const session = (
			await createSession({
				source: {
					_tag: 'Connection',
					config: {
						_tag: 'Launch',
						executablePath: HEADLESS_SHELL,
						args: ['--user-data-dir={profileDir}'],
						initialDisplay: 'Headless',
						headless: { flag: '--headless', args: [] },
						profile: { _tag: 'Temporary' },
						startupTimeoutMs: 15_000,
						viewport: { width: 800, height: 600 }
					},
					cursorPacing: 'None'
				},
				view: { _tag: 'Standalone' }
			})
		).unwrap();
		onTestFinished(async () => {
			await session.close('Test ended.');
		});
		const settles: { ms: number; blocker: string }[] = [];
		session.subscribeJournal(({ type, details }) => {
			if (type === 'settle') {
				settles.push({
					ms: Math.round(Number(details.ms)),
					blocker: isString(details.blocker) ? details.blocker : ''
				});
			}
		});
		const turn = { order: 1, session: 'quiet' };
		(await session.host.visit({ _tag: 'Explicit', url: origin + '/blank-link' })).unwrap();
		(await session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
		const clicks: { ms: number; blocker: string }[] = [];
		for (let i = 0; i < 5; i++) {
			await session.act({ steps: [{ action: 'navigate', url: origin + '/blank-link' }] }, { sessionId: 'quiet' });
			settles.length = 0;
			await session.act({ steps: [{ action: 'click', x: 30, y: 20 }] }, { sessionId: 'quiet' });
			clicks.push(...settles);
		}
		expect(clicks).toHaveLength(5);
		expect(clicks.filter(({ ms, blocker }) => ms >= 1000 || blocker === 'DOM')).toEqual([]);
		const settle: string[] = [];
		for (const { ms, blocker } of clicks) {
			settle.push(`${ms}ms/${blocker}`);
		}
		console.log(`blank commits: settle ${settle.join(' ')}`);
	}, 60_000);

	test('drops the frames and requests a replaced or removed document leaves behind', async () => {
		const { tab, diagnostics } = await preparedTab(await browser());
		async function goto(path: string) {
			(await tab.call(tab.route, 'Page.navigate', { url: origin + path })).unwrap();
		}
		let fetches = 0;
		tab.events.subscribe(({ method, params }) => {
			if (method === 'Network.requestWillBeSent' && JSON.stringify(params.request).includes('/hanging')) {
				fetches++;
			}
		});
		function settled(frames: number, count: number, sent: number) {
			return vi.waitFor(() => {
				expect(tab.frameIds()).toHaveLength(frames);
				expect([tab.activity.get().count, fetches]).toEqual([count, sent]);
			});
		}
		function failed() {
			return diagnostics.reduce((count, { entry }) => count + (entry.type === 'request_failed' ? 1 : 0), 0);
		}

		await goto('/pending-frames');
		await settled(3, 3, 3);
		const provisional: number[] = [];
		onTestFinished(
			tab.activity.subscribe(({ count, navigation }) => {
				if (navigation === 'Provisional') {
					provisional.push(count);
				}
			})
		);
		await goto('/next');
		await settled(1, 0, 3);
		expect([failed(), provisional]).toEqual([3, [3, 4]]);

		await goto('/pending-oopif');
		await settled(2, 1, 4);
		await goto('/next');
		await settled(1, 0, 4);
		expect(failed()).toBe(4);

		// EDGE_CASE: A frame returning to the page's process detaches its remote session with requests unfinished.
		await goto('/pending-oopif');
		await settled(2, 1, 5);
		const world = (await tab.world(tab.mainFrame, NONE)).unwrap();
		await tab.evaluate(world, "document.querySelector('iframe').src = '/child?home'");
		await settled(2, 0, 5);
		const child = tab.frameIds()[1] ?? unexpected();
		await vi.waitFor(async () => {
			const inner = (await tab.world(child, NONE)).unwrap();
			expect(inner.route).toEqual(tab.route);
			expect((await tab.evaluate(inner, 'document.body.innerText')).unwrap()).toBe('Inside home');
		});
		expect(failed()).toBe(5);
		console.log(`replaced documents: 1 frame left, ${failed()} abandoned fetches reported, no early drop`);
	});

	test('gives up on an accessibility capture at its deadline and keeps the document', async () => {
		const chromium = await browser();
		const connection: CdpConnection = {
			...chromium.connection,
			send: (command: CdpSendOptions) =>
				chromium.connection.send(
					command.method === 'Accessibility.getFullAXTree'
						? {
								...command,
								method: 'Runtime.evaluate',
								params: { expression: 'new Promise(() => {})', awaitPromise: true }
							}
						: command
				)
		};
		const { selection, seen } = await open({ connection }, chromium);
		const lease = await acquire(selection());
		const feature =
			lease.driver.accessibility._tag === 'Available' ? lease.driver.accessibility.operations : unexpected();
		const started = performance.now();
		const captured = (await feature.capture({ _tag: 'Main' }, NONE)).unwrap();
		const ms = performance.now() - started;
		expect(captured._tag).toBe('Unavailable');
		await new Promise((resolve) => setTimeout(resolve, 2500));
		expect(seen).toHaveLength(1);
		expect((await lease.driver.evaluate('viteProblem', [], READ)).isOk()).toBe(true);
		console.log(`accessibility deadline: unavailable after ${ms.toFixed(0)} ms, document kept`);
	}, 15_000);

	test('close aborts a crash recovery that is waiting on the host', async () => {
		const asked = Promise.withResolvers<AbortSignal>();
		const { driver, chromium } = await open({
			recoveryUrl: {
				_tag: 'Host',
				resolveRecoveryUrl: (url, signal) => {
					asked.resolve(signal);
					return new Promise((resolve) => {
						const timer = setTimeout(() => resolve(Result.ok(url)), 4000);
						onTestFinished(() => clearTimeout(timer));
					});
				}
			}
		});
		await crash(chromium, origin + '/');
		const signal = await asked.promise;
		const started = performance.now();
		const closed = await driver.close();
		const ms = performance.now() - started;
		expect(closed.isOk()).toBe(true);
		expect(signal.aborted).toBe(true);
		expect(ms).toBeLessThan(100);
		console.log(`close during recovery: ${ms.toFixed(0)} ms, host callback aborted`);
	});

	test('reports the acquisitions it could not confirm on a browser that stopped responding', async () => {
		const chromium = await browser();
		const stopped = Promise.withResolvers<void>();
		const connection: CdpConnection = {
			...chromium.connection,
			sendAcquisition(command: CdpAcquisitionOptions) {
				process.kill(chromium.pid ?? unexpected(), 'SIGSTOP');
				stopped.resolve();
				return chromium.connection.sendAcquisition(command);
			}
		};
		const cleanupStack = createCleanupStack({ _tag: 'StderrOnly' });
		const creating = createDirectCdpDriver(options(chromium, { connection, cleanupStack }));
		await stopped.promise;
		const started = performance.now();
		const closed = await cleanupStack.close();
		const ms = performance.now() - started;
		const steps = closed.isErr() ? closed.error.failures.map(({ step }) => step) : [];
		expect(steps).toEqual(['close direct CDP driver', 'CDP Target.createTarget cleanup']);
		expect((await creating).isErr()).toBe(true);
		expect(ms).toBeLessThan(computeBrowserTeardownBoundMs());
		console.log(`stopped browser: close ${ms.toFixed(0)} ms, failures [${steps.join(', ')}]`);
	}, 20_000);

	test('leaves no session on a tab that existed before it, and closes a crashed tab once', async () => {
		const chromium = await browser();
		const { targetId: foreign } = await chromium.call('Target.createTarget', { url: 'about:blank' });
		const closes: string[] = [];
		const connection: CdpConnection = {
			...chromium.connection,
			send(command: CdpSendOptions) {
				if (command.method === 'Target.closeTarget' && isString(command.params.targetId)) {
					closes.push(command.params.targetId);
				}
				return chromium.connection.send(command);
			}
		};
		const { seen } = await open({ connection }, chromium);
		await vi.waitFor(async () => {
			const found = (await targets(chromium)).find(({ targetId }) => targetId === foreign);
			expect(found?.attached).toBe(false);
		});
		await crash(chromium, origin + '/');
		await vi.waitFor(() => expect(seen).toHaveLength(3), { timeout: 10_000 });
		expect(closes).toHaveLength(1);
		console.log(`pre-existing tab: 0 sessions left; crashed tab: ${closes.length} close command`);
	});
});

async function launch() {
	const privacy = createPrivacyVault();
	const acquired = (
		await acquireBrowserSession({
			connection: validateConnectionConfig({
				_tag: 'Launch',
				executablePath: HEADLESS_SHELL,
				args: ['--user-data-dir={profileDir}', '--no-first-run', ...MOCK_KEYCHAIN_ARGS]
			}).unwrap(),
			signal: new AbortController().signal,
			policy: fixturePolicy(),
			privacy,
			journal: createJournalPublisher({ accountingMode: 'Shared', privacy, onJournal: { _tag: 'None' } }),
			appTarget: {
				current: () => ({ _tag: 'StaticWeb' }),
				publicUrl: (url) => url,
				publicText: (text) => text,
				subscribe: () => () => {},
				retarget: unexpected
			},
			sourceRevision: () => 0,
			steering: () => 'agent',
			cursorPacing: 'None',
			killOps: defaultProcessKillOps(),
			createDriver: createDirectCdpDriver
		})
	).unwrap();
	return acquired;
}

describe('direct CDP driver under the launcher', () => {
	test('keeps the session through a mode switch to a page slower than the startup limit', async () => {
		const data = await mkdtemp(join(tmpdir(), 'bw-switch-'));
		vi.stubEnv('XDG_DATA_HOME', data);
		onTestFinished(async () => {
			vi.unstubAllEnvs();
			await rm(data, { recursive: true, force: true });
		});
		const session = (
			await createSession({
				source: {
					_tag: 'Connection',
					config: validateConnectionConfig({
						_tag: 'Launch',
						executablePath: HEADLESS_SHELL,
						args: ['--user-data-dir={profileDir}', ...MOCK_KEYCHAIN_ARGS],
						profile: { _tag: 'Persistent', name: 'switch' }
					}).unwrap(),
					cursorPacing: 'None'
				},
				view: { _tag: 'Standalone' }
			})
		).unwrap();
		onTestFinished(async () => {
			await session.close('Test ended.');
		});
		const terminated: string[] = [];
		session.onTerminated((reason) => terminated.push(reason));
		const journal: string[] = [];
		session.subscribeJournal(({ type }) => journal.push(type));
		(await session.host.visit({ _tag: 'Explicit', url: origin + '/slow-reload' })).unwrap();
		const started = performance.now();
		const switched = await session.act(
			{ steps: [{ action: 'session_mode', mode: 'headed' }] },
			{ sessionId: 'switch' }
		);
		console.log(
			`mode switch: ${(performance.now() - started).toFixed(0)} ms, ${switched.isOk() ? 'Ok' : switched.error.message}, terminated ${JSON.stringify(terminated)}`
		);
		expect(switched.isOk()).toBe(true);
		expect(terminated).toEqual([]);
		expect(journal).toContain('page_restore_navigation_failed');
		expect(session.host.current().display).toBe('Headed');

		await expect
			.poll(
				async () => {
					const step = { action: 'session_mode', mode: 'headless' } as const;
					await session.act({ steps: [step] }, { sessionId: 'switch' });
					return session.host.current().display;
				},
				{ timeout: 40_000, interval: 500 }
			)
			.toBe('Headless');
		console.log(`switched back ${(performance.now() - started).toFixed(0)} ms after the first switch`);
		expect(terminated).toEqual([]);
	}, 90_000);

	test('launches, serves the selected document and closes the browser', async () => {
		const acquired = await launch();
		const bound = acquired.binding.current();
		const driver = bound._tag === 'Live' ? bound.driver : unexpected();
		const selections: DriverSelection[] = [];
		driver.subscribeSelection((selection) => selections.push(selection));
		const lease = await acquire(selections.at(-1) ?? unexpected());
		expect((await lease.driver.evaluate('viteProblem', [], READ)).isOk()).toBe(true);
		const started = performance.now();
		const closed = await acquired.close();
		expect(closed.isErr() ? closed.error.failures.map((failure) => failure.error.message) : []).toEqual([]);
		console.log(`launcher: close ${(performance.now() - started).toFixed(0)} ms, no cleanup failures`);
	});

	test('closes and kills a browser that stopped responding inside the teardown bound', async () => {
		const [before, acquired] = [await browserProcesses(), await launch()];
		const bound = acquired.binding.current();
		const driver = bound._tag === 'Live' ? bound.driver : unexpected();
		const selections: DriverSelection[] = [];
		driver.subscribeSelection((selection) => selections.push(selection));
		const lease = await acquire(selections.at(-1) ?? unexpected());
		const choosers = lease.driver.choosers._tag === 'Available' ? lease.driver.choosers.operations : unexpected();
		(await choosers.intercept('On')).unwrap();
		const spawned = (await browserProcesses()).filter(({ pid }) => !before.some((known) => known.pid === pid));
		const root = spawned.find(({ pid, pgid }) => pid === pgid) ?? unexpected();
		process.kill(-root.pgid, 'SIGSTOP');
		onTestFinished(() => {
			for (const { pid } of spawned) {
				if (isAlive(pid)) {
					process.kill(pid, 'SIGKILL');
				}
			}
		});
		const started = performance.now();
		const closed = await acquired.close();
		const ms = performance.now() - started;
		expect(closed.isErr()).toBe(true);
		expect(ms).toBeLessThan(computeBrowserTeardownBoundMs());
		const survivors = spawned.filter(({ pid, pgid }) => pgid === root.pgid && isAlive(pid));
		expect(survivors).toEqual([]);
		console.log(`launcher: stopped browser closed in ${ms.toFixed(0)} ms, ${survivors.length} survivors`);
	}, 20_000);
});

describe('cdp-attached-mode-ownership-and-isolation', () => {
	test('touches only the targets it created and their popups', async () => {
		const chromium = await browser();
		const { targetId: foreign } = await chromium.call('Target.createTarget', { url: origin + '/child?theirs' });
		const { driver, selection } = await open(
			{ mode: { _tag: 'Attached', endpointLocal: 'Loopback', viewport: { width: 640, height: 480 } } },
			chromium
		);
		expect(driver.capabilities).toMatchObject({
			permissionWrites: 'Denied',
			storageWrites: 'Denied',
			uploadTransport: { _tag: 'DataTransfer' }
		});
		expect(driver.capabilities.operations.steps.has('ActClipboardAccess')).toBe(false);
		expect(driver.capabilities.operations.bridge.has('downloads')).toBe(false);
		expect((await acquire(selection())).driver.publication().viewport).toEqual({ width: 640, height: 480 });

		const theirs = await sessionAt(chromium, origin + '/child?theirs');
		await theirs.run("window.open('/child?foreign-popup'); 1");
		const ours = await sessionAt(chromium, origin + '/');
		await ours.run("window.open('/child?our-popup'); 1");
		await vi.waitFor(async () => expect(await tabsOf(driver)).toHaveLength(2));
		expect((await tabsOf(driver)).map((tab) => tab.url)).toEqual([origin + '/', origin + '/child']);
		expect((await theirs.run('window.innerWidth')).result).not.toEqual({ value: 640 });
		expect(await pageTargets(chromium)).toHaveLength(4);

		expect(
			await driver
				.close()
				.then((r) => (r.isErr() ? r.error.failures.map((f) => `${f.step}: ${f.error.message}`) : []))
		).toEqual([]);
		await vi.waitFor(async () => expect(await pageTargets(chromium)).toHaveLength(2));
		const left = await pageTargets(chromium);
		expect(left.map(({ url }) => url).sort()).toEqual([origin + '/child?foreign-popup', origin + '/child?theirs']);
		expect(left.some(({ targetId }) => targetId === foreign)).toBe(true);
		expect((await theirs.run('1 + 1')).result).toMatchObject({ value: 2 });
		console.log(`attached: 4 pages while open, ${left.length} foreign pages left, 0 owned after close`);
	});
});

test('a pending navigation is stopped once, however many ask', async () => {
	const send = vi.fn(async () => Result.ok({}));
	const tabState = createTabState({
		viewport: { width: 800, height: 600 },
		sourceRevision: () => 0,
		nextGeneration: () => fixtureDocument(1).generation,
		commit: () => {},
		send
	});
	(await tabState.members.stopNavigation()).unwrap();
	const frame = { _tag: 'Present', value: '' } as const;
	tabState.requested({ requestId: '1', loaderId: 'l', url: 'about:blank', method: 'GET', frame, type: 'Document' });
	await Promise.all([tabState.members.stopNavigation(), tabState.members.stopNavigation()]);
	expect(send.mock.calls).toEqual([['Page.stopLoading', {}]]);
});

test('a failed stop is sent again on the next ask for the same navigation', async () => {
	const send = vi.fn(async () => Result.err(refusedError('Target closed.')));
	const tabState = createTabState({
		viewport: { width: 800, height: 600 },
		sourceRevision: () => 0,
		nextGeneration: () => fixtureDocument(1).generation,
		commit: () => {},
		send
	});
	const frame = { _tag: 'Present', value: '' } as const;
	tabState.requested({ requestId: '1', loaderId: 'l', url: 'about:blank', method: 'GET', frame, type: 'Document' });
	expect((await tabState.members.stopNavigation()).isErr()).toBe(true);
	expect((await tabState.members.stopNavigation()).isErr()).toBe(true);
	expect(send.mock.calls).toEqual([
		['Page.stopLoading', {}],
		['Page.stopLoading', {}]
	]);
});
