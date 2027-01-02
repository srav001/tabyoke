import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assert, beforeAll, describe, expect, onTestFinished, test, vi } from 'vite-plus/test';

import { writeUnitMetadata } from '../../src/core/commands.ts';
import type {
	AuthorizedUploadFiles,
	CursorEvent,
	PhysicalRequest,
	PreparedWrite,
	WriteGate,
	WriteTarget
} from '../../src/core/driver.ts';
import { isRecord, isString } from '../../src/core/guards.ts';
import type { DirectCdpDriverOptions } from '../../src/core/launcher.ts';
import { launchTestBrowser } from '../fixtures/browser.ts';
import type { TestBrowser } from '../fixtures/browser.ts';
import { driverOptions, openDriver, sessionAt } from '../fixtures/cdp-driver.ts';
import { fixtureDocument, unexpected } from '../fixtures/core.ts';

const BOXES = `<style>body{margin:0}#t{position:absolute;left:0;top:0;width:200px}#s{position:absolute;left:0;top:60px}
#d{position:absolute;left:0;top:100px}#clock{position:absolute;left:0;top:140px}#b{position:absolute;left:0;top:200px;width:100px;height:40px}
#src{position:absolute;left:0;top:260px;width:40px;height:40px;background:red}
#dst{position:absolute;left:200px;top:260px;width:80px;height:40px;background:blue}
#file{position:absolute;left:0;top:320px}#pick{position:absolute;left:0;top:360px;width:100px;height:30px}
#drop{position:absolute;left:0;top:400px;width:200px;height:60px;background:#ccc}</style>
<input id="t"><select id="s"><option>Red</option><option>Green</option></select><input id="d" type="date">
<input id="clock" type="time"><button id="b">Press</button><div id="src" draggable="true"></div><div id="dst"></div>
<input id="file" type="file"><button id="pick">Pick</button><input id="hidden" type="file" hidden multiple>
<div id="drop"></div>
<script>window.log = [];
const note = (entry) => log.push(entry);
for (const type of ['keydown','keyup','click','dblclick','mousedown','mouseup','wheel'])
	addEventListener(type, (e) => note(type + ':' + (e.key ?? e.button)), true);
src.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'payload'));
for (const el of [dst, drop]) for (const type of ['dragover','drop']) el.addEventListener(type, (e) => {
	e.preventDefault();
	if (type === 'drop') note('drop:' + (e.dataTransfer.files[0]?.name ?? e.dataTransfer.getData('text/plain')));
});
pick.addEventListener('click', () => hidden.click());
addEventListener('paste', (e) => note('paste:' + e.clipboardData.files[0]?.name));</script>`;

const ROWS = '<ul><li>A <button>Delete</button></li><li>B <button>Delete</button></li></ul>';
const DETACHED_UPLOAD =
	"<button style=\"position:fixed;left:0;top:0;width:200px;height:40px\" onclick=\"const input = document.createElement('input'); input.type = 'file'; input.onchange = () => { document.body.dataset.uploaded = [...input.files].map((f) => f.name + ':' + f.size).join(); }; input.click()\">Upload</button>";
const WATCH =
	"<script>window.clicks=[];addEventListener('click',(e)=>clicks.push(e.target.parentElement.textContent))</script>";

let origin = '';
beforeAll(async () => {
	const server = createServer((request, response) => {
		const path = request.url ?? '/';
		response.writeHead(200, { 'Content-Type': 'text/html' });
		if (path === '/delayed-link') {
			response.end('<a href="/delayed">Go</a>');
		} else if (path === '/delayed') {
			setTimeout(() => response.end('<title>Delayed</title>'), 1_000);
		} else if (path === '/rows') {
			response.end(ROWS + WATCH);
		} else if (path === '/framed') {
			const other = (request.headers.host ?? '').replace('127.0.0.1', 'localhost');
			const loaded = 'onload="this.dataset.loaded = 1"';
			response.end(
				`<iframe ${loaded} style="width:400px;height:200px" src="/rows"></iframe>` +
					`<iframe ${loaded} src="http://${other}/rows"></iframe>`
			);
		} else if (path === '/detached') {
			response.end(DETACHED_UPLOAD);
		} else if (path === '/inframe') {
			response.end('<iframe id="f" srcdoc="<input id=inner>"></iframe>');
		} else if (path === '/next') {
			response.end('<title>Next</title>next');
		} else {
			response.end(BOXES);
		}
	});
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

const WRITES =
	/^(Input\.|Emulation\.setEmulatedMedia|Emulation\.setDeviceMetricsOverride|Browser\.(set|reset)Permissions?|Storage\.setCookies|DOM\.setFileInputFiles|Runtime\.callFunctionOn|Target\.(activateTarget|createTarget)|Page\.(navigate|reload|bringToFront))/;

async function open(path = '/', extra: Partial<DirectCdpDriverOptions> = {}) {
	const chromium = await launchTestBrowser(['--site-per-process']);
	onTestFinished(() => chromium.close());
	const sent: { readonly method: string; readonly params: unknown }[] = [];
	const send = chromium.connection.send.bind(chromium.connection);
	vi.spyOn(chromium.connection, 'send').mockImplementation((command) => {
		sent.push({ method: command.method, params: command.params });
		return send(command);
	});
	const files = await mkdtemp(join(tmpdir(), 'bw-mutations-'));
	onTestFinished(() => rm(files, { recursive: true, force: true }));
	const mode = { _tag: 'Launched', downloadsDir: files, viewport: { width: 800, height: 600 } } as const;
	const { driver, selection } = await openDriver(driverOptions(chromium, origin + path, { mode, ...extra }));
	onTestFinished(async () => {
		expect((await driver.close()).isOk()).toBe(true);
	});
	const cursor: CursorEvent[] = [];
	driver.subscribeCursor((event) => cursor.push(event));

	async function lease() {
		const current = selection();
		if (current._tag !== 'Selected') {
			return unexpected();
		}
		const acquired = (await current.acquire(new AbortController().signal)).unwrap();
		const target: WriteTarget = {
			activeId: acquired.id,
			lease: acquired,
			document: fixtureDocument(current.generation, { grant: acquired.grant })
		};
		return { lease: acquired, driver: acquired.driver, target };
	}

	const document = await lease();
	return {
		chromium,
		files,
		cursor,
		acquire: lease,
		...document,
		sent,
		count: (pattern: RegExp) => sent.reduce((total, { method }) => total + (pattern.test(method) ? 1 : 0), 0),
		evaluate: (expression: string) => evaluateAt(chromium, origin + path, expression)
	};
}

const sessions = new WeakMap<TestBrowser, Map<string, ReturnType<typeof sessionAt>>>();

async function evaluateAt(chromium: TestBrowser, url: string, expression: string) {
	const known = sessions.get(chromium) ?? new Map<string, ReturnType<typeof sessionAt>>();
	sessions.set(chromium, known);
	let session = known.get(url);
	if (session === undefined) {
		session = sessionAt(chromium, url);
		known.set(url, session);
	}
	return (await session).value(expression);
}

async function submit<A>(write: PreparedWrite<A>, progress: number[] = []) {
	const result = await write.submit({
		id: 1,
		target: write.target,
		deadline: performance.now() + 5000,
		signal: new AbortController().signal,
		confirmProgress: (applied) => progress.push(applied)
	});
	const released = write.cleanup._tag === 'Required' ? await write.cleanup.release() : undefined;
	expect(released === undefined || released.isOk()).toBe(true);
	return result;
}

type Page = Awaited<ReturnType<typeof open>>;

async function run<R extends PhysicalRequest>(page: Page, request: R) {
	const write = (await page.driver.prepareMutation(page.target, request, new AbortController().signal)).unwrap();
	return (await submit(write)).unwrap();
}

function click(x: number, y: number, count: 1 | 2 = 1) {
	return {
		_tag: 'Pointer',
		action: { _tag: 'Click', target: { x, y }, button: 'left', count, modifiers: 0 }
	} as const;
}

function gate(): WriteGate {
	return {
		signal: new AbortController().signal,
		runUnit: async (spec) => (await submit(spec)).mapError((failure) => failure.cause),
		progress: unexpected,
		completeStep: () => {}
	};
}

describe('physical-write-matrix', () => {
	test('writes nothing for any request kind revoked between prepare and submit', async () => {
		const page = await open();
		const signal = new AbortController().signal;
		const path = join(page.files, 'a.txt');
		await writeFile(path, 'a');
		const local: AuthorizedUploadFiles = {
			_tag: 'LocalPaths',
			files: [{ name: 'a.txt', mimeType: 'text/plain', byteCount: 1, stagedPath: path }]
		};
		const upload = (
			await page.driver.prepareUploadTarget(page.target, { x: 20, y: 330 }, { _tag: 'None' })
		).unwrap();
		const element = upload._tag === 'Direct' ? upload.element : unexpected();
		const form = (
			await page.driver.prepareForm(
				page.target,
				'Strict',
				[{ target: { _tag: 'Selector', selector: '#t' }, value: 'no' }],
				signal
			)
		).unwrap();
		assert(form._tag === 'Fields');
		const requests: PhysicalRequest[] = [
			{ _tag: 'Travel', intent: { _tag: 'Address', url: origin + '/next', document: 'New' } },
			click(20, 220),
			{ _tag: 'Drag', start: { x: 20, y: 280 }, moves: [{ x: 230, y: 280 }] },
			{ _tag: 'Keyboard', action: 'Type', text: 'no' },
			{ _tag: 'Field', field: form.fields[0]! },
			{ _tag: 'Files', target: element, files: local },
			{ _tag: 'Tab', index: 0 },
			{ _tag: 'Resize', viewport: { width: 500, height: 400 } },
			{ _tag: 'Media', options: { colorScheme: 'dark', reducedMotion: 'reduce' } },
			{ _tag: 'ClipboardAccess', state: 'granted' },
			{ _tag: 'TemporaryClipboard' },
			{
				_tag: 'RestoreSite',
				state: { origin: { _tag: 'Origin', url: origin }, cookies: [], localStorage: [['k', 'v']] }
			},
			{ _tag: 'ViewerInput', input: { _tag: 'InsertText', text: 'no' } },
			{ _tag: 'ViewerFiles', destination: { _tag: 'Drop', x: 0.1, y: 0.7, modifiers: 0 }, files: local }
		];
		const writes = [];
		for (const request of requests) {
			writes.push((await page.driver.prepareMutation(page.target, request, signal)).unwrap());
		}
		function snapshot() {
			return page.evaluate(
				'JSON.stringify([log, t.value, file.files.length, innerWidth, localStorage.length, location.href])'
			);
		}
		const before = await snapshot();
		const sentBefore = page.count(WRITES);
		await page.lease.dispose();
		for (const write of writes) {
			const result = await submit(write);
			expect(result.isErr() && result.error.disposition._tag).toBe('NotApplied');
		}
		expect(page.count(WRITES) - sentBefore).toBe(0);
		expect(await snapshot()).toBe(before);
		expect((await page.driver.prepareMutation(page.target, click(20, 220), signal)).isErr()).toBe(true);
		console.log(`matrix: ${writes.length}/${requests.length} revoked writes NotApplied, 0 write commands`);
	});
});

describe('direct CDP physical input', () => {
	test('types, presses chords, clicks, double clicks, wheels and drags with real events', async () => {
		const page = await open();
		await run(page, click(20, 10));
		await run(page, { _tag: 'Keyboard', action: 'Type', text: 'Hi é' });
		await run(page, { _tag: 'Keyboard', action: 'Press', text: 'Shift+A' });
		expect(await page.evaluate('t.value')).toBe('Hi éA');
		await page.evaluate('log.length = 0');
		expect(await run(page, click(20, 220, 2))).toEqual({ _tag: 'Activated' });
		await run(page, { _tag: 'Pointer', action: { _tag: 'Wheel', dx: 0, dy: 40, modifiers: 0 } });
		await vi.waitFor(async () =>
			expect(await page.evaluate('log.join()')).toBe(
				'mousedown:0,mouseup:0,click:0,mousedown:0,mouseup:0,click:0,dblclick:0,wheel:0'
			)
		);

		await page.evaluate('log.length = 0');
		const progress: number[] = [];
		const moves = [60, 150, 220, 240].map((x) => ({ x, y: 280 }));
		const drag = (
			await page.driver.prepareMutation(
				page.target,
				{ _tag: 'Drag', start: { x: 20, y: 280 }, moves },
				new AbortController().signal
			)
		).unwrap();
		(await submit(drag, progress)).unwrap();
		expect(progress).toEqual([1, 2, 3, 4]);
		await vi.waitFor(async () => expect(await page.evaluate('log.join()')).toContain('drop:payload'));
		console.log(`input: value typed, 2 clicks + dblclick + wheel, drag ${progress.length}/4 moves, 1 drop`);
	});

	test('fills text, select, date and time through retained fields and releases every handle', async () => {
		const page = await open();
		const form = (
			await page.driver.prepareForm(
				page.target,
				'Strict',
				[
					{ target: { _tag: 'Selector', selector: '#t' }, value: 'filled' },
					{ target: { _tag: 'Selector', selector: '#s' }, value: 'Green' },
					{ target: { _tag: 'Selector', selector: '#d' }, value: '2026-12-30' },
					{ target: { _tag: 'Point', x: 20, y: 145 }, value: '14:30' }
				],
				new AbortController().signal
			)
		).unwrap();
		assert(form._tag === 'Fields');
		for (const field of form.fields) {
			await run(page, { _tag: 'Field', field });
		}
		expect(await page.evaluate('[t.value, s.value, d.value, clock.value].join()')).toBe(
			'filled,Green,2026-12-30,14:30'
		);
		(await form.dispose()).unwrap();
		expect(page.count(/^Runtime\.releaseObject$/)).toBe(4);
		console.log('fill: 4/4 fields, 4 retained handles released');
	});

	test('uploads local paths to a file box and through an intercepted chooser', async () => {
		const page = await open();
		const path = join(page.files, 'manifest.csv');
		await writeFile(path, 'a,b');
		const files: AuthorizedUploadFiles = {
			_tag: 'LocalPaths',
			files: [{ name: 'manifest.csv', mimeType: 'text/csv', byteCount: 3, stagedPath: path }]
		};
		const direct = (
			await page.driver.prepareUploadTarget(page.target, { x: 20, y: 330 }, { _tag: 'None' })
		).unwrap();
		const box = direct._tag === 'Direct' ? direct : unexpected();
		await run(page, { _tag: 'Files', target: box.element, files });
		expect(await page.evaluate('file.files[0].name + ":" + file.files[0].size')).toBe('manifest.csv:3');
		(await box.element.release()).unwrap();

		const choosers = page.driver.choosers._tag === 'Available' ? page.driver.choosers.operations : unexpected();
		const offered = Promise.withResolvers<Parameters<Parameters<typeof choosers.subscribe>[0]>[0]>();
		onTestFinished(choosers.subscribe(offered.resolve));
		(await choosers.intercept('On')).unwrap();
		const indirect = (
			await page.driver.prepareUploadTarget(page.target, { x: 20, y: 375 }, { _tag: 'None' })
		).unwrap();
		(await submit(indirect._tag === 'Indirect' ? indirect.click : unexpected())).unwrap();
		const chooser = await offered.promise;
		expect(chooser.multiplicity).toBe('Multiple');
		const applied = await chooser.apply(files, {
			id: 2,
			target: page.target,
			deadline: performance.now() + 5000,
			signal: new AbortController().signal,
			confirmProgress: () => {}
		});
		applied.unwrap();
		expect(await page.evaluate('hidden.files[0].name')).toBe('manifest.csv');
		(await choosers.intercept('Off')).unwrap();
		const revoked = await chooser.apply(files, {
			id: 3,
			target: page.target,
			deadline: performance.now() + 5000,
			signal: new AbortController().signal,
			confirmProgress: () => {}
		});
		expect(revoked.isErr() && revoked.error.disposition._tag).toBe('NotApplied');
		expect(page.count(/^DOM\.setFileInputFiles$/)).toBe(2);
		expect(page.count(/^Page\.setInterceptFileChooserDialog$/)).toBe(2);
		console.log('upload: 1 direct + 1 chooser, 2 setFileInputFiles, revoked chooser NotApplied');
	});

	test('applies a chooser opened by a file input detached when it opens, by local path and by transferred bytes', async () => {
		const page = await open('/detached');
		const path = join(page.files, 'manifest.csv');
		await writeFile(path, 'a,b');
		const local: AuthorizedUploadFiles = {
			_tag: 'LocalPaths',
			files: [{ name: 'manifest.csv', mimeType: 'text/csv', byteCount: 3, stagedPath: path }]
		};
		const bytes: AuthorizedUploadFiles = {
			_tag: 'TransferredBytes',
			files: [{ name: 'sent.txt', mimeType: 'text/plain', byteCount: 4, bytes: Buffer.from('sent') }]
		};
		const choosers = page.driver.choosers._tag === 'Available' ? page.driver.choosers.operations : unexpected();
		const offers: Parameters<Parameters<typeof choosers.subscribe>[0]>[0][] = [];
		onTestFinished(choosers.subscribe((offer) => offers.push(offer)));
		(await choosers.intercept('On')).unwrap();
		const uploaded = ['manifest.csv:3', 'sent.txt:4'];
		for (const [index, files] of [local, bytes].entries()) {
			await run(page, click(20, 20));
			await vi.waitFor(() => expect(offers.length).toBe(index + 1));
			(
				await offers[index]!.apply(files, {
					id: index + 2,
					target: page.target,
					deadline: performance.now() + 5000,
					signal: new AbortController().signal,
					confirmProgress: () => {}
				})
			).unwrap();
			expect(await page.evaluate('document.body.dataset.uploaded')).toBe(uploaded[index]);
		}
		(await choosers.intercept('Off')).unwrap();
		expect(page.count(/^DOM\.setFileInputFiles$/)).toBe(1);
		console.log(
			'detached chooser: 2/2 applied (LocalPaths via DOM.setFileInputFiles, TransferredBytes via page script)'
		);
	});

	test('delivers viewer input and viewer files by drop and paste, local and transferred', async () => {
		const page = await open();
		const path = join(page.files, 'local.txt');
		await writeFile(path, 'local');
		const local: AuthorizedUploadFiles = {
			_tag: 'LocalPaths',
			files: [{ name: 'local.txt', mimeType: 'text/plain', byteCount: 5, stagedPath: path }]
		};
		const bytes: AuthorizedUploadFiles = {
			_tag: 'TransferredBytes',
			files: [{ name: 'sent.txt', mimeType: 'text/plain', byteCount: 4, bytes: Buffer.from('sent') }]
		};
		const at = { button: 'left', clickCount: 1, modifiers: 0 } as const;
		const t = { _tag: 'Pointer', ...at, x: 20 / 800, y: 10 / 600 } as const;
		await run(page, { _tag: 'ViewerInput', input: { ...t, kind: 'down', buttons: 1 } });
		await run(page, { _tag: 'ViewerInput', input: { ...t, kind: 'up', buttons: 0 } });
		await run(page, { _tag: 'ViewerInput', input: { _tag: 'InsertText', text: 'viewer' } });
		expect(await page.evaluate('t.value')).toBe('viewer');

		const destination = { _tag: 'Drop', x: 50 / 800, y: 420 / 600, modifiers: 0 } as const;
		await run(page, { _tag: 'ViewerFiles', destination, files: local });
		await run(page, { _tag: 'ViewerFiles', destination, files: bytes });
		await vi.waitFor(async () =>
			expect(await page.evaluate("log.filter((e) => e.startsWith('drop')).join()")).toBe(
				'drop:local.txt,drop:sent.txt'
			)
		);
		for (const [files, name] of [
			[local, 'local.txt'],
			[bytes, 'sent.txt']
		] as const) {
			await page.evaluate('t.focus()');
			await run(page, { _tag: 'ViewerFiles', destination: { _tag: 'Paste' }, files });
			expect(await page.evaluate("log.filter((e) => e.startsWith('paste')).at(-1)")).toBe('paste:' + name);
		}
		expect(page.count(/^Runtime\.releaseObject$/)).toBe(2);
		console.log('viewer: typed, 2 drops, 2 pastes, 2 retained inputs released');
	});

	test('a local-path paste whose prepared box lost focus is not applied and fires no page event', async () => {
		const page = await open();
		const path = join(page.files, 'note.txt');
		await writeFile(path, 'x');
		const files: AuthorizedUploadFiles = {
			_tag: 'LocalPaths',
			files: [{ name: 'note.txt', mimeType: 'text/plain', byteCount: 1, stagedPath: path }]
		};
		await page.evaluate('t.focus()');
		const paste = (
			await page.driver.prepareMutation(
				page.target,
				{ _tag: 'ViewerFiles', destination: { _tag: 'Paste' }, files },
				new AbortController().signal
			)
		).unwrap();
		await page.evaluate('s.focus()');
		await page.evaluate('window.mark = log.length');
		const result = await submit(paste);
		expect(result.isErr() && result.error.disposition._tag).toBe('NotApplied');
		expect(await page.evaluate('log.slice(window.mark)')).toEqual([]);
		console.log('paste: focus moved before submit -> NotApplied, 0 page events');
	});

	test('a local-path paste whose focused iframe was removed is not applied and sends no file to the page', async () => {
		const page = await open('/inframe');
		const path = join(page.files, 'note.txt');
		await writeFile(path, 'x');
		const files: AuthorizedUploadFiles = {
			_tag: 'LocalPaths',
			files: [{ name: 'note.txt', mimeType: 'text/plain', byteCount: 1, stagedPath: path }]
		};
		await page.evaluate("document.querySelector('#f').contentDocument.querySelector('#inner').focus()");
		const paste = (
			await page.driver.prepareMutation(
				page.target,
				{ _tag: 'ViewerFiles', destination: { _tag: 'Paste' }, files },
				new AbortController().signal
			)
		).unwrap();
		await page.evaluate("document.querySelector('#f').remove()");
		const before = page.count(/^DOM\.setFileInputFiles$/);
		const result = await submit(paste);
		expect(result.isErr() && result.error.disposition._tag).toBe('NotApplied');
		expect(page.count(/^DOM\.setFileInputFiles$/) - before).toBe(0);
		console.log('paste: iframe removed before submit -> NotApplied, 0 DOM.setFileInputFiles');
	});
});

describe('direct CDP checked click', () => {
	async function refOf(page: Page, query: { name: string; row?: string }) {
		const found = (
			await page.driver.evaluate('findRef', [{ ...query, name: { _tag: 'Text', text: query.name } }, 2], {
				_tag: 'Read',
				cancel: { _tag: 'None' }
			})
		).unwrap();
		return found._tag === 'Found' ? found : unexpected();
	}

	async function press(page: Page, query: { name: string; row?: string }) {
		const found = await refOf(page, query);
		const reply = await page.driver.checkedClickRef(
			page.target,
			{
				unit: writeUnitMetadata('click'),
				ref: found.ref,
				epoch: 2,
				resolve: 'Strict',
				expectedPublication: page.driver.publication()
			},
			gate()
		);
		return [found.ref, reply.unwrap()._tag] as const;
	}

	test('activates a direct ref', async () => {
		const page = await open();
		await page.evaluate('log.length = 0');
		expect((await press(page, { name: 'Press' }))[1]).toBe('Activated');
		expect(await page.evaluate('log.join()')).toBe('mousedown:0,mouseup:0,click:0');
		expect(page.count(/^Input\.dispatchMouseEvent$/)).toBe(3);
		console.log('checked click: direct ref, 3 mouse sends, 1 click');
	});

	test('returns from a click that starts a slow navigation before the navigation commits', async () => {
		const page = await open('/delayed-link');
		const found = await refOf(page, { name: 'Go' });
		const started = performance.now();
		const reply = await page.driver.checkedClickRef(
			page.target,
			{
				unit: writeUnitMetadata('click'),
				ref: found.ref,
				epoch: 2,
				resolve: 'Strict',
				expectedPublication: page.driver.publication()
			},
			gate()
		);
		const ms = performance.now() - started;
		expect(reply.unwrap()._tag).toBe('Activated');
		expect(ms).toBeLessThan(900);
		expect(page.count(/^Runtime\.releaseObject$/)).toBe(1);
		console.log(`checked click: returned in ${ms.toFixed(0)} ms of a 1000 ms navigation, 1 handle released`);
	});

	test('activates a row ref with 0 scripts left behind', async () => {
		const page = await open('/rows');
		function scripts() {
			return page.count(/ScriptToEvaluateOnNewDocument$/);
		}
		const before = scripts();
		expect((await press(page, { name: 'Delete', row: 'B' }))[1]).toBe('Activated');
		expect(await page.evaluate('clicks.join()')).toBe('B Delete');
		expect(scripts()).toBe(before);
		expect(page.count(/^Runtime\.releaseObject$/)).toBe(1);
		console.log('checked click: row ref, 1 click, 0 registrations, 1 handle released');
	});

	test('releases every frame of a multi-frame page and removes its registration', async () => {
		const page = await open('/framed');
		await vi.waitFor(async () => expect(page.count(/^Page\.addScriptToEvaluateOnNewDocument$/)).toBe(2));
		const added = page.count(/^Page\.addScriptToEvaluateOnNewDocument$/);
		const clicked = "document.querySelector('iframe').contentWindow.clicks.join()";
		expect((await press(page, { name: 'Delete', row: 'B' }))[1]).toBe('Activated');
		expect(await page.evaluate(clicked)).toBe('B Delete');
		expect(page.count(/^Page\.addScriptToEvaluateOnNewDocument$/) - added).toBe(1);
		expect(page.count(/^Page\.removeScriptToEvaluateOnNewDocument$/)).toBe(1);
		const released = page.sent.reduce(
			(count, { method, params }) =>
				count + (method === 'Runtime.evaluate' && JSON.stringify(params).includes('\\"Release\\")') ? 1 : 0),
			0
		);
		expect(released).toBe(3);
		console.log('checked click: 3 frames, 3 releases, 1 script added and removed');
	});
});

describe('direct CDP browser writes', () => {
	test.each(['Field', 'Files'] as const)(
		'reports a %s write NotApplied when the page navigates while the pointer reaches it',
		async (kind) => {
			const page = await open('/', { overlay: { pointer: 'Animated', edge: 'Off' } });
			const signal = new AbortController().signal;
			let request: PhysicalRequest;
			if (kind === 'Field') {
				const fields = [{ target: { _tag: 'Selector', selector: '#t' }, value: 'no' } as const];
				const form = (await page.driver.prepareForm(page.target, 'Strict', fields, signal)).unwrap();
				assert(form._tag === 'Fields');
				request = { _tag: 'Field', field: form.fields[0]! };
			} else {
				const point = { x: 20, y: 330 };
				const box = (await page.driver.prepareUploadTarget(page.target, point, { _tag: 'None' })).unwrap();
				const file = {
					name: 'a.txt',
					mimeType: 'text/plain',
					byteCount: 1,
					stagedPath: join(page.files, 'a.txt')
				};
				const files: AuthorizedUploadFiles = { _tag: 'LocalPaths', files: [file] };
				request = { _tag: 'Files', target: box._tag === 'Direct' ? box.element : unexpected(), files };
			}
			const write = (await page.driver.prepareMutation(page.target, request, signal)).unwrap();
			const send = vi.spyOn(page.chromium.connection, 'send');
			const forward = send.getMockImplementation() ?? unexpected();
			let moved = false;
			send.mockImplementation(async (command) => {
				const reply = await forward(command);
				// EDGE_CASE: The first call on the box reads where to draw the pointer.
				if (command.method === 'Runtime.callFunctionOn' && !moved) {
					moved = true;
					await page.evaluate("location.assign('/next')");
					await vi.waitFor(() => expect(page.driver.publication().url).toBe(origin + '/next'));
				}
				return reply;
			});
			const result = await submit(write);
			expect(result.isErr() && result.error.disposition._tag).toBe('NotApplied');
			expect(page.count(/^DOM\.setFileInputFiles$/)).toBe(0);
		}
	);

	test('switches tabs, resizes, emulates media in every frame, and reports the address after travel', async () => {
		const page = await open('/framed');
		await run(page, { _tag: 'Resize', viewport: { width: 500, height: 400 } });
		expect(await page.evaluate('[innerWidth, innerHeight].join()')).toBe('500,400');
		expect(page.driver.publication().viewport).toEqual({ width: 500, height: 400 });
		// EDGE_CASE: A child frame that finishes loading publishes a frame change of its own.
		await vi.waitFor(async () =>
			expect(await page.evaluate("document.querySelectorAll('iframe[data-loaded]').length")).toBe(2)
		);
		const framed = page.driver.publication().framePublication;
		await run(page, { _tag: 'Media', options: { colorScheme: 'dark', reducedMotion: 'reduce' } });
		expect(page.driver.publication().framePublication).toBe(framed + 1);
		const dark = "matchMedia('(prefers-color-scheme: dark)').matches";
		expect(await page.evaluate(dark)).toBe(true);
		await vi.waitFor(() => expect(page.count(/^Emulation\.setEmulatedMedia$/)).toBe(2));
		await page.evaluate(`new Promise((done) => {
			const frame = document.createElement('iframe');
			frame.onload = () => done(true);
			frame.src = location.href.replace('127.0.0.1', 'localhost').replace('/framed', '/next');
			document.body.append(frame);
		})`);
		await vi.waitFor(() => expect(page.count(/^Emulation\.setEmulatedMedia$/)).toBe(3));

		await run(page, { _tag: 'Tab', index: 0 }).then((url) => expect(url).toBe(origin + '/framed'));
		const none = await page.driver.prepareMutation(
			page.target,
			{ _tag: 'Tab', index: 4 },
			new AbortController().signal
		);
		expect(none.isErr() && none.error._tag).toBe('Refused');

		const travelled = await run(page, {
			_tag: 'Travel',
			intent: { _tag: 'Address', url: origin + '/next', document: 'New' }
		});
		expect(travelled).toMatchObject({ movement: 'moved', arrival: { _tag: 'Native' } });
		const next = await page.acquire();
		const back = (
			await next.driver.prepareMutation(
				next.target,
				{ _tag: 'Travel', intent: { _tag: 'History', direction: 'back' } },
				new AbortController().signal
			)
		).unwrap();
		expect((await submit(back)).unwrap().movement).toBe('moved');
		expect((await page.acquire()).driver.publication().url).toBe(origin + '/framed');
		console.log('browser: resize, media in 3 frame sessions, tab switch, address + back travel');
	});

	test('grants, reads and restores the clipboard permission', async () => {
		const page = await open();
		const state = "navigator.permissions.query({ name: 'clipboard-read' }).then((s) => s.state)";
		await run(page, { _tag: 'ClipboardAccess', state: 'granted' });
		expect(await page.evaluate(state)).toBe('granted');
		await page.evaluate("navigator.clipboard.writeText('copied')");
		await run(page, { _tag: 'ClipboardAccess', state: 'denied' });
		expect(await page.evaluate(state)).toBe('denied');
		expect(await run(page, { _tag: 'TemporaryClipboard' })).toBe('copied');
		expect(await page.evaluate(state)).toBe('denied');
		await run(page, { _tag: 'ClipboardAccess', state: 'reset' });
		expect(await page.evaluate(state)).toBe('prompt');
		console.log('clipboard: granted/denied/reset observed, temporary read restored to denied');
	});

	test('clears every origin before a clipboard grant and on reset, as the reference harness does', async () => {
		const page = await open();
		const state = "navigator.permissions.query({ name: 'clipboard-read' }).then((s) => s.state)";
		const other = origin.replace('127.0.0.1', 'localhost') + '/';
		async function visit(url: string) {
			await run(page, { _tag: 'Travel', intent: { _tag: 'Address', url, document: 'New' } });
			return page.acquire();
		}
		async function grantOnFirstThen(access: 'granted' | 'reset') {
			Object.assign(page, await visit(origin + '/'));
			await run(page, { _tag: 'ClipboardAccess', state: 'granted' });
			expect(await page.evaluate(state)).toBe('granted');
			Object.assign(page, await visit(other));
			await run(page, { _tag: 'ClipboardAccess', state: access });
			Object.assign(page, await visit(origin + '/'));
			return page.evaluate(state);
		}
		expect(await grantOnFirstThen('granted')).toBe('prompt');
		expect(await grantOnFirstThen('reset')).toBe('prompt');
		Object.assign(page, await visit('about:blank'));
		await run(page, { _tag: 'ClipboardAccess', state: 'reset' });
		const write = (
			await page.driver.prepareMutation(
				page.target,
				{ _tag: 'ClipboardAccess', state: 'granted' },
				new AbortController().signal
			)
		).unwrap();
		const refused = await submit(write);
		expect(refused.isErr() && refused.error.cause.message).toBe(
			'Clipboard permissions require a page with an HTTP or HTTPS origin.'
		);
		console.log('clipboard: grant elsewhere and reset both left the first origin at "prompt"');
	});

	test('restores cookies and local storage through a private page that it closes', async () => {
		const page = await open();
		await run(page, {
			_tag: 'RestoreSite',
			state: {
				origin: { _tag: 'Origin', url: origin },
				cookies: [
					{
						name: 'sid',
						value: '1',
						domain: '127.0.0.1',
						path: '/',
						expires: -1,
						httpOnly: false,
						secure: false,
						sameSite: 'Lax'
					}
				],
				localStorage: [['k', 'v']]
			}
		});
		expect(await page.evaluate('document.cookie + "|" + localStorage.getItem("k")')).toBe('sid=1|v');
		await vi.waitFor(async () => {
			const reply = await page.chromium.call('Target.getTargets');
			const targets = isRecord(reply) && Array.isArray(reply.targetInfos) ? reply.targetInfos : unexpected();
			expect(targets.filter((target) => isRecord(target) && target.type === 'page')).toHaveLength(1);
		});
		expect(page.count(/^Target\.closeTarget$/)).toBe(1);
		console.log('restore: 1 cookie, 1 storage entry, 1 private page opened and closed');
	});
});

describe('direct CDP attached browser', () => {
	test('refuses local paths, permission writes and site restore before sending anything', async () => {
		const page = await open('/', {
			mode: { _tag: 'Attached', endpointLocal: 'Loopback', viewport: { width: 800, height: 600 } }
		});
		const files: AuthorizedUploadFiles = {
			_tag: 'LocalPaths',
			files: [{ name: 'a.txt', mimeType: 'text/plain', byteCount: 1, stagedPath: join(page.files, 'a.txt') }]
		};
		const requests: readonly PhysicalRequest[] = [
			{ _tag: 'ViewerFiles', destination: { _tag: 'Paste' }, files },
			{ _tag: 'ClipboardAccess', state: 'granted' },
			{ _tag: 'TemporaryClipboard' },
			{ _tag: 'RestoreSite', state: { origin: { _tag: 'None' }, cookies: [], localStorage: [] } }
		];
		const before = page.sent.length;
		const refused: string[] = [];
		for (const request of requests) {
			const reply = await page.driver.prepareMutation(page.target, request, new AbortController().signal);
			refused.push(reply.isErr() ? reply.error._tag : 'Prepared');
		}
		expect(refused).toEqual(requests.map(() => 'UnsupportedCapability'));
		expect(page.sent.length - before).toBe(0);
		console.log(`attached: ${refused.length} of ${requests.length} writes refused with 0 commands`);
	});
});

describe('direct CDP cursor feed', () => {
	test.each(['Demo', 'None'] as const)('publishes one %s pacing pointer move', async (cursorPacing) => {
		const page = await open('/', { cursorPacing });
		await run(page, { _tag: 'Pointer', action: { _tag: 'Move', x: 20, y: 220, modifiers: 0 } });
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(page.cursor.map(({ point, click }) => [point, click])).toEqual([[{ x: 20, y: 220 }, 'Move']]);
		if (cursorPacing === 'None') {
			expect(page.cursor.map(({ glideMs }) => glideMs)).toEqual([0]);
		} else {
			expect(page.cursor.map(({ glideMs }) => glideMs >= 120 && glideMs <= 220)).toEqual([true]);
		}
		console.log(`cursor: ${cursorPacing} pacing published ${page.cursor.length} of 1 moves`);
	});

	test('publishes the click ring and the Demo glide on the cursor feed', async () => {
		const page = await open('/', { cursorPacing: 'Demo' });
		await run(page, { _tag: 'Pointer', action: { _tag: 'Move', x: 35, y: 20, modifiers: 0 } });
		await run(page, click(120, 90));
		await run(page, click(120, 90));
		await expect.poll(() => page.cursor.length).toBe(3);
		expect(page.cursor.map(({ point, click }) => [point.x, point.y, click])).toEqual([
			[35, 20, 'Move'],
			[120, 90, 'Click'],
			[120, 90, 'Click']
		]);
		const glides = page.cursor.map(({ glideMs }) => glideMs);
		expect(glides.map((ms) => (ms >= 120 && ms <= 220 ? 'glide' : ms))).toEqual(['glide', 'glide', 0]);
		console.log(`cdp cursor feed (Demo): glideMs ${glides.join(', ')}`);
	});
});
