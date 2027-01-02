import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { chromium } from 'playwright-core';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from 'vite-plus/test';

import { MOCK_KEYCHAIN_ARGS } from '../../src/core/launcher.ts';
import type { AgentOverlayRequest } from '../../src/core/renderer-input.ts';
import type { SessionOptions } from '../../src/core/session-plan.ts';
import { RENDERER_HELPERS_SOURCE } from '../../src/generated/injected-sources.ts';
import { createSession } from '../../src/index.ts';
import { playwrightDriverSource } from '../../src/playwright/index.ts';
import { HEADLESS_SHELL } from '../fixtures/browser.ts';
import { unexpected } from '../fixtures/core.ts';

const VIEWPORT = { width: 800, height: 600 };
const DRIVERS = ['cdp', 'playwright'] as const;

const STILL = `<!doctype html><title>Still</title><body style="background:#fff"><h1>Order</h1><button>Send</button>`;

const FORM = `<!doctype html><title>Form</title><input id="name" aria-label="Name"><input id="file" type="file" aria-label="File" style="margin-left:300px">
<output id="out" style="display:block"></output><div style="height:3000px"></div>
<script>
const field = document.getElementById('name');
const drawn = () => document.querySelector('tabyoke-agent').shadowRoot.querySelector('.cursor');
const say = (line) => { document.getElementById('out').textContent += '{' + line + '}'; };
const arrived = (type, target) => {
	const [x, y] = drawn().style.translate.split(' ').map(parseFloat);
	const box = target.getBoundingClientRect();
	const on = x >= box.left - 1 && x <= box.right + 1 && y >= box.top - 1 && y <= box.bottom + 1;
	say(type + ' ' + (on ? 'on' : 'off') + ' target, ' + drawn().getAnimations().length + ' running, at ' + drawn().style.translate);
};
field.addEventListener('input', () => arrived('input', field));
document.getElementById('file').addEventListener('change', (e) => arrived('change', e.target));
addEventListener('keydown', () => say('keydown at ' + drawn().style.translate));
addEventListener('scroll', () => say('scroll at ' + drawn().style.translate), { once: true });
</script>`;

let browser: Browser;
let origin: string;
let directory: string;
const DIALOG = `<!doctype html><title>Dialog</title><style>tabyoke-agent{display:none!important;position:static!important}</style>
<dialog style="width:100%;height:100%;max-width:none;max-height:none;margin:0;border:0;background:#fff">Terms</dialog>`;

const VECTOR = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="50" height="50"/></svg>';

let finishStream = () => {};

const server = createServer((request, response) => {
	if (request.url === '/stream') {
		response.writeHead(200, { 'content-type': 'text/html' });
		response.write('<!doctype html><title>Stream</title><body><main>first</main>');
		finishStream = () => response.end('<footer>last</footer>');
		return;
	}
	if (request.url === '/vector') {
		response.setHeader('content-type', 'image/svg+xml');
		response.end(VECTOR);
		return;
	}
	response.setHeader('content-type', 'text/html');
	response.end(request.url === '/form' ? FORM : request.url === '/dialog' ? DIALOG : STILL);
});

beforeAll(async () => {
	browser = await chromium.launch({ executablePath: HEADLESS_SHELL, args: [...MOCK_KEYCHAIN_ARGS] });
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	origin = address !== null && typeof address === 'object' ? `http://127.0.0.1:${address.port}` : unexpected();
	directory = await mkdtemp(join(tmpdir(), 'overlay-'));
	await writeFile(join(directory, 'note.txt'), 'note');
});

afterAll(async () => {
	await browser.close();
	server.close();
	await rm(directory, { recursive: true, force: true });
});

async function open(driver: (typeof DRIVERS)[number], options: Partial<SessionOptions>) {
	const context = await browser.newContext({ viewport: VIEWPORT });
	onTestFinished(() => context.close());
	const source: SessionOptions['source'] =
		driver === 'playwright'
			? playwrightDriverSource({ target: { _tag: 'Context', context } })
			: {
					_tag: 'Connection',
					config: {
						_tag: 'Launch',
						executablePath: HEADLESS_SHELL,
						args: ['--user-data-dir={profileDir}', ...MOCK_KEYCHAIN_ARGS],
						initialDisplay: 'Headless',
						headless: { flag: '--headless', args: [] },
						profile: { _tag: 'Temporary' },
						startupTimeoutMs: 15_000,
						viewport: VIEWPORT
					},
					cursorPacing: 'None'
				};
	const session = (await createSession({ view: { _tag: 'Standalone' }, source, ...options })).unwrap();
	onTestFinished(async () => {
		await session.close('Test ended.');
	});
	async function visit(path: string) {
		const reply = (await session.act({ steps: [{ action: 'navigate', url: origin + path }] })).unwrap();
		return reply._tag === 'Done' ? reply : unexpected();
	}
	async function observe() {
		const reply = (await session.read({ mode: 'observe' })).unwrap();
		return reply._tag === 'Done' ? reply : unexpected();
	}
	return { session, context, visit, observe };
}

describe.each(DRIVERS)('agent overlay on the %s driver', (driver) => {
	test('draws the pointer on a field before a fill or upload writes it; keys and page scrolls leave it', async () => {
		const page = await open(driver, { pointer: 'Animated', uploads: { _tag: 'Roots', roots: [directory] } });
		const { refs = '' } = await page.visit('/form');
		const [name = unexpected(), file = unexpected()] = refs.match(/r\d+e\d+/g) ?? unexpected();
		const reply = await page.session.act({
			steps: [
				{ action: 'fill', fields: [{ ref: name, text: 'Holly' }] },
				{ action: 'upload', ref: file, sourcePaths: [join(directory, 'note.txt')] },
				{ action: 'keypress', key: 'Shift' },
				{ action: 'scroll', deltaY: 400 }
			]
		});
		expect(reply.isOk()).toBe(true);
		const text = (await page.session.read({ mode: 'text' })).unwrap();
		const lines = (text._tag === 'Done' ? text.output : unexpected()).match(/\{[^}]*\}/g) ?? unexpected();
		console.log(driver, lines.join(' '));
		const uploaded = lines[1]?.split(', at ')[1];
		expect(lines).toEqual([
			expect.stringMatching(/^\{input on target, 0 running, at /),
			`{change on target, 0 running, at ${uploaded}`,
			`{keydown at ${uploaded}`,
			`{scroll at ${uploaded}`
		]);
	}, 60_000);

	test("keeps the overlay out of the model's screenshot and out of page reads", async () => {
		const plain = await open(driver, {});
		const drawn = await open(driver, { pointer: 'Animated', edge: 'Bold' });
		const [without, withOverlay] = [await plain.visit('/'), await drawn.visit('/')];
		expect(withOverlay.refs).toBe(without.refs);
		const [clean, concealed] = [await plain.observe(), await drawn.observe()];
		expect(concealed.output).toBe(clean.output);
		expect(concealed.screenshot?.length).toBeGreaterThan(1000);
		expect(concealed.screenshot).toBe(clean.screenshot);
	}, 60_000);
});

describe('what the page shows', () => {
	test('creates no host while both options are off', async () => {
		const page = await open('playwright', {});
		const { refs = '' } = await page.visit('/');
		const [send] = refs.match(/r\d+e\d+/g) ?? unexpected();
		expect((await page.session.act({ steps: [{ action: 'click', ref: send }] })).isOk()).toBe(true);
		await page.observe();
		expect(await page.context.pages()[0]?.locator('tabyoke-agent').count()).toBe(0);
	}, 30_000);

	test('paints the overlay in the page a person or screencast sees', async () => {
		const plain = await open('playwright', {});
		const drawn = await open('playwright', { edge: 'Bold' });
		await plain.visit('/');
		await drawn.visit('/');
		const [off = unexpected(), on = unexpected()] = [plain.context.pages()[0], drawn.context.pages()[0]];
		await expect.poll(() => on.locator('tabyoke-agent').count()).toBe(1);
		expect(await on.screenshot()).not.toEqual(await off.screenshot());
	}, 30_000);

	test.each([
		['Off', 'Animated', null, 1],
		['Thin', 'Off', '0px 0px 9px 2px inset', 0],
		['Bold', 'Off', '0px 0px 18px 4px inset', 0],
		['Bold', 'Animated', '0px 0px 18px 4px inset', 1]
	] as const)('draws edge %s with pointer %s', async (edge, pointer, shadow, arrows) => {
		const { page, paint } = await plainPage('/');
		const at = { x: 40, y: 50 };
		const show = {
			_tag: 'Show',
			cover: 'Visible',
			pointer,
			edge,
			from: at,
			to: at,
			click: 'Move',
			glideMs: 0
		} as const;
		expect([await paint(show), await paint(show)]).toEqual([true, true]);
		function state() {
			return page.evaluate(() => {
				const hosts = document.querySelectorAll<HTMLElement>('tabyoke-agent[data-tabyoke-agent]');
				const root = hosts[0]?.shadowRoot;
				const glow = root?.querySelector('.edge');
				return {
					hosts: hosts.length,
					shadow: glow ? getComputedStyle(glow).boxShadow : null,
					arrows: root?.querySelectorAll('.cursor').length,
					running: root?.getAnimations().length,
					visibility: hosts[0] ? getComputedStyle(hosts[0]).visibility : null,
					topLayer: hosts[0]?.matches(':popover-open'),
					parent: hosts[0]?.parentElement?.localName,
					underCorner: document.elementFromPoint(1, 1)?.tagName
				};
			});
		}
		const painted = await state();
		expect(painted).toMatchObject({
			hosts: 1,
			arrows,
			running: 0,
			visibility: 'visible',
			topLayer: true,
			parent: 'body',
			underCorner: 'HTML'
		});
		if (shadow === null) {
			expect(painted.shadow).toBeNull();
		} else {
			expect(painted.shadow).toContain(shadow);
		}
		await paint({ _tag: 'Conceal' });
		expect(await state()).toMatchObject({ visibility: 'hidden' });
		await paint({ ...show, cover: 'Concealed' });
		expect(await state()).toMatchObject({ visibility: 'hidden' });
		await paint({ _tag: 'Reveal' });
		expect(await state()).toMatchObject({ visibility: 'visible' });
		await paint({ _tag: 'Conceal' });
		await paint(show);
		expect(await state()).toMatchObject({ visibility: 'visible' });
		await paint({ _tag: 'Remove' });
		expect(await state()).toMatchObject({ hosts: 0 });
	});

	async function plainPage(path: string) {
		const context = await browser.newContext({ viewport: VIEWPORT });
		onTestFinished(() => context.close());
		const page = await context.newPage();
		await page.goto(origin + path);
		function paint(request: AgentOverlayRequest) {
			return page.evaluate(`(${RENDERER_HELPERS_SOURCE.agentOverlay})(${JSON.stringify(request)})`);
		}
		const at = { x: 400, y: 300 };
		const show: AgentOverlayRequest = {
			_tag: 'Show',
			cover: 'Visible',
			pointer: 'Animated',
			edge: 'Off',
			from: at,
			to: at,
			click: 'Move',
			glideMs: 0
		};
		return { page, paint, show, shot: () => page.screenshot({ clip: { ...at, width: 24, height: 24 } }) };
	}

	test("draws over an open dialog and over a page's own important styles", async () => {
		const { page, paint, show, shot } = await plainPage('/dialog');
		const open = () => page.evaluate(() => document.querySelector('dialog')?.showModal());
		await open();
		const covered = await shot();
		await page.evaluate(() => document.querySelector('dialog')?.close());
		await paint(show);
		await open();
		expect(await shot()).toEqual(covered);
		await paint(show);
		expect(await shot()).not.toEqual(covered);
	}, 30_000);

	test('paints nothing on an SVG document and answers', async () => {
		const { page, paint, show } = await plainPage('/vector');
		expect(await paint(show)).toBe(true);
		expect(await page.evaluate(() => document.getElementsByTagName('tabyoke-agent').length)).toBe(0);
	}, 30_000);

	test('creates no host on a page the caller lent to the driver', async () => {
		const { page } = await plainPage('/');
		const session = (
			await createSession({
				view: { _tag: 'Standalone' },
				source: playwrightDriverSource({ target: { _tag: 'Page', page } }),
				pointer: 'Animated',
				edge: 'Bold'
			})
		).unwrap();
		onTestFinished(async () => {
			await session.close('Test ended.');
		});
		const reply = (await session.read({ mode: 'tabs' })).unwrap();
		expect(reply._tag).toBe('Done');
		await sleep(300);
		expect(await page.locator('tabyoke-agent').count()).toBe(0);
	}, 30_000);

	// EDGE_CASE: React 18 rebuilds a hydrated page over a host that a still-parsing body leaves mid-way.
	test('waits for a streaming body, goes in last under the latest cover and replays no glide', async () => {
		const context = await browser.newContext({ viewport: VIEWPORT });
		onTestFinished(() => context.close());
		const page = await context.newPage();
		await page.goto(origin + '/stream', { waitUntil: 'commit' });
		await page.locator('main').waitFor();
		function paint(request: AgentOverlayRequest) {
			return page.evaluate(`(${RENDERER_HELPERS_SOURCE.agentOverlay})(${JSON.stringify(request)})`);
		}
		const drawn = paint({
			_tag: 'Show',
			cover: 'Visible',
			pointer: 'Animated',
			edge: 'Thin',
			from: { x: 0, y: 0 },
			to: { x: 400, y: 300 },
			click: 'Click',
			glideMs: 200
		});
		await sleep(200);
		expect(await page.locator('tabyoke-agent').count()).toBe(0);
		expect(await paint({ _tag: 'Conceal' })).toBe(true);
		finishStream();
		expect(await drawn).toBe(true);
		expect(await page.evaluate(() => Array.from(document.body.children, (child) => child.localName))).toEqual([
			'main',
			'footer',
			'tabyoke-agent'
		]);
		const state = () =>
			page.evaluate(() => {
				const host = document.querySelector('tabyoke-agent')!;
				return [
					getComputedStyle(host).visibility,
					host.shadowRoot?.querySelector<HTMLElement>('.cursor')?.style.translate,
					host.shadowRoot?.getAnimations().length
				];
			});
		expect(await state()).toEqual(['hidden', '400px 300px', 0]);
		await paint({ _tag: 'Reveal' });
		expect(await state()).toEqual(['visible', '400px 300px', 0]);
	});

	async function keptPage() {
		const { page, paint, show } = await plainPage('/');
		const drawn: AgentOverlayRequest = { ...show, edge: 'Thin' };
		await paint(drawn);
		function hosts() {
			return page.evaluate(() =>
				Array.from(document.querySelectorAll<HTMLElement>('tabyoke-agent'), (host) => ({
					last: document.body.lastElementChild === host,
					topLayer: host.matches(':popover-open'),
					parts: Array.from(host.shadowRoot?.children ?? [], (part) => part.getAttribute('class')),
					at: host.shadowRoot?.querySelector<HTMLElement>('.cursor')?.style.translate
				}))
			);
		}
		const kept = { last: true, topLayer: true, parts: ['edge Thin', 'cursor'], at: '400px 300px' };
		return { page, paint, drawn, hosts, kept };
	}

	// EDGE_CASE: Turbo replaces <body> and htmx removes its children, both without a new document.
	test.each([
		['body.replaceWith', 'document.body.replaceWith(document.createElement("body"))'],
		['replaceChild', 'document.documentElement.replaceChild(document.createElement("body"), document.body)'],
		["the body's children being swapped", 'document.body.replaceChildren(document.createElement("main"))']
	])('puts the host back after %s, until removed', async (_, swap) => {
		const { page, paint, hosts, kept } = await keptPage();
		for (let time = 0; time < 2; time++) {
			await page.evaluate(swap);
			expect(await hosts()).toEqual([kept]);
		}
		await paint({ _tag: 'Remove' });
		await page.evaluate(swap);
		expect(await hosts()).toEqual([]);
	});

	test('draws over the empty copy that a restored <body> holds', async () => {
		const { page, paint, drawn, hosts, kept } = await keptPage();
		await page.evaluate(() => document.body.replaceWith(document.body.cloneNode(true)));
		await paint(drawn);
		expect(await hosts()).toEqual([kept]);
	});

	test('leaves a page that strips the host to win, without looping', async () => {
		const { page, hosts } = await keptPage();
		await page.evaluate(() => {
			const strip = () => document.querySelector('tabyoke-agent')?.remove();
			new MutationObserver(strip).observe(document.body, { childList: true });
			strip();
		});
		expect(await hosts()).toEqual([]);
	});

	test.each(['html{zoom:1.25}', 'body{zoom:1.5}', 'body{zoom:.8}'])(
		'keeps the pointer on its point under %s',
		async (style) => {
			const { page, paint, show } = await plainPage('/');
			await page.addStyleTag({ content: style });
			await paint(show);
			const box = await page.evaluate(() => {
				const cursor = document.querySelector('tabyoke-agent')?.shadowRoot?.querySelector('.cursor');
				const { x, y, width } = cursor!.getBoundingClientRect();
				return [x, y, width].map(Math.round);
			});
			expect(box).toEqual([400, 300, 16]);
		}
	);
});

test('in an attached browser the overlay follows the tab and a close leaves none behind', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'overlay-attach-'));
	const attached = await chromium.launchPersistentContext(profile, {
		executablePath: HEADLESS_SHELL,
		args: [...MOCK_KEYCHAIN_ARGS, '--remote-debugging-port=0']
	});
	onTestFinished(async () => {
		await attached.close();
		await rm(profile, { recursive: true, force: true });
	});
	const [port = unexpected()] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
	const mine = await attached.newPage();
	await mine.goto(origin + '/mine');
	const session = (
		await createSession({
			view: { _tag: 'Standalone' },
			source: {
				_tag: 'Connection',
				config: {
					_tag: 'Attach',
					endpoint: `http://127.0.0.1:${port}`,
					endpointPolicy: { _tag: 'LoopbackOnly' }
				},
				cursorPacing: 'None'
			},
			pointer: 'Animated',
			edge: 'Thin'
		})
	).unwrap();
	async function hosts() {
		const counts: string[] = [];
		for (const page of attached.pages()) {
			if (page.url().startsWith(origin)) {
				counts.push(`${new URL(page.url()).pathname} ${await page.locator('tabyoke-agent').count()}`);
			}
		}
		return counts.sort();
	}
	const act = async (action: { readonly action: string; readonly [key: string]: string | number }) => {
		const reply = (await session.act({ steps: [action] })).unwrap();
		expect(reply._tag).toBe('Done');
	};
	await act({ action: 'navigate', url: origin + '/' });
	await expect.poll(hosts).toEqual(['/ 1', '/mine 0']);
	const opener = attached.pages().find((page) => page.url() === origin + '/') ?? unexpected();
	await opener.evaluate((url) => void window.open(url), origin + '/second');
	await expect
		.poll(async () => {
			const listed = (await session.read({ mode: 'tabs' })).unwrap();
			return listed._tag === 'Done' ? listed.output : unexpected();
		})
		.toContain('/second');
	await act({ action: 'tab_switch', index: 1 });
	await expect.poll(hosts).toEqual(['/ 0', '/mine 0', '/second 1']);
	await session.close('Test ended.');
	// EDGE_CASE: An attached session closes the tabs it opened, so only the person's own tab remains.
	await expect.poll(hosts).toEqual(['/mine 0']);
}, 60_000);
