import { platform } from 'node:os';

import { Result } from 'better-result';
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core';
import { assert, beforeAll, expect, it, onTestFinished } from 'vite-plus/test';

import { NONE } from '../../src/core/driver-support.ts';
import type {
	AcquiredBrowser,
	AuthorizedUploadFiles,
	DriverChooser,
	PhysicalRequest,
	PreparedWrite,
	WriteTarget
} from '../../src/core/driver.ts';
import { refusedError } from '../../src/core/errors.ts';
import { MOCK_KEYCHAIN_ARGS } from '../../src/core/launcher.ts';
import type { RawActInput } from '../../src/core/tool-schema.ts';
import { playwrightDriverSource } from '../../src/playwright/index.ts';
import { createSession } from '../../src/session.ts';
import { HEADLESS_SHELL } from '../fixtures/browser.ts';
import { unexpected } from '../fixtures/core.ts';
import {
	FIXTURE_SIGNAL,
	fixtureGate as GATE,
	acquireContext,
	launchFixtureChromium,
	mutation,
	perform,
	permitFor,
	startFixtureServer,
	inspectSessions,
	driverOf,
	writeTarget,
	checkedClick
} from '../fixtures/playwright.ts';

const PAGE = '<input id="a"><input id="b"><button id="press">Press</button>';
const ROWS = '<ul><li>Invoice A <button>Delete</button></li><li>Invoice B <button>Delete</button></li></ul>';
const PASTE = {
	_tag: 'ViewerFiles',
	destination: { _tag: 'Paste' },
	files: {
		_tag: 'TransferredBytes',
		files: [{ name: 'example.txt', mimeType: 'text/plain', bytes: Uint8Array.of(65), byteCount: 1 }]
	}
} as const;
let browser: Browser;
let server: Awaited<ReturnType<typeof startFixtureServer>>;

beforeAll(async () => {
	browser = await launchFixtureChromium();
	try {
		server = await startFixtureServer((request, response) => {
			response.setHeader('content-type', 'text/html');
			response.end(request.url === '/rows' ? ROWS : PAGE);
		});
	} catch (error) {
		await browser.close();
		throw error;
	}
	return async function closeFixture() {
		try {
			await browser.close();
		} finally {
			await server.close();
		}
	};
});

async function withPage(
	work: (page: Page, target: WriteTarget, adapter: AcquiredBrowser) => Promise<void>,
	configure: (context: BrowserContext) => void = () => {},
	pacing: 'Demo' | 'Audit' | 'None' = 'None'
) {
	const context = await browser.newContext();
	try {
		configure(context);
		const adapter = (
			await playwrightDriverSource({ target: { _tag: 'Context', context }, cursorPacing: pacing }).acquire(
				acquireContext()
			)
		).unwrap();
		try {
			const page = context.pages()[0] ?? unexpected();
			await page.goto(server.url);
			await work(page, await writeTarget(adapter), adapter);
		} finally {
			(await adapter.close()).unwrap();
		}
	} finally {
		await context.close();
	}
}

async function withOwnedPage(
	work: (page: Page, target: WriteTarget) => Promise<void>,
	configure: (context: BrowserContext) => void = () => {},
	after: (page: Page, adapter: AcquiredBrowser) => Promise<void> = async () => {}
) {
	const open = browser.newContext.bind(browser);
	browser.newContext = async (options) => {
		browser.newContext = open;
		const context = await open(options);
		configure(context);
		return context;
	};
	const source = playwrightDriverSource({ target: { _tag: 'Browser', browser }, cursorPacing: 'None' });
	const adapter = (await source.acquire(acquireContext())).unwrap();
	try {
		const page = browser.contexts().at(-1)?.pages()[0] ?? unexpected();
		await page.goto(server.url);
		await work(page, await writeTarget(adapter));
		await after(page, adapter);
	} finally {
		(await adapter.close()).unwrap();
	}
}

function prepare(target: WriteTarget, request: PhysicalRequest) {
	return target.lease.driver.prepareMutation(target, request, FIXTURE_SIGNAL).then((result) => result.unwrap());
}

function key(kind: 'down' | 'up', name = 'Control', keyCode = 17, modifiers = 2): PhysicalRequest {
	return {
		_tag: 'ViewerInput',
		input: {
			_tag: 'Key',
			kind,
			code: name + 'Left',
			location: 1,
			key: name,
			keyCode,
			repeat: false,
			modifiers: kind === 'down' ? modifiers : 0,
			text: ''
		}
	};
}

function viewerPointer(kind: 'down' | 'up' | 'move', x: number, y: number, button: 'none' | 'left'): PhysicalRequest {
	return {
		_tag: 'ViewerInput',
		input: {
			_tag: 'Pointer',
			kind,
			x,
			y,
			button,
			buttons: kind === 'down' ? 1 : 0,
			modifiers: 0,
			clickCount: button === 'none' ? 0 : 1
		}
	};
}

function click(x: number, y: number): PhysicalRequest {
	return { _tag: 'Pointer', action: { _tag: 'Click', target: { x, y }, button: 'left', count: 1, modifiers: 0 } };
}

function inputTrace(page: Page, mouse: readonly string[] = ['mousedown', 'click']) {
	return page.evaluateHandle((mouse) => {
		const events: string[] = [];
		document.addEventListener('paste', (event) => {
			const files = event.clipboardData?.files;
			for (const file of Array.from(files ?? [])) {
				const target = event.target;
				if (target instanceof HTMLElement) {
					events.push(['paste', target.id, file.name, file.type, file.size].join(':'));
				}
			}
		});
		for (const type of ['keydown', 'keyup']) {
			document.addEventListener(type, (event) => {
				if (event instanceof KeyboardEvent) {
					events.push([event.type, event.key, event.repeat].join(':'));
				}
			});
		}
		for (const type of mouse) {
			document.addEventListener(type, () => events.push(type));
		}
		return events;
	}, mouse);
}

type SessionCall = (
	method: string,
	params: Parameters<CDPSession['send']>[1],
	session: CDPSession
) => void | Promise<void>;

function ignoreCall() {}

function interceptSend(
	context: BrowserContext,
	{ before = ignoreCall, after = ignoreCall }: { before?: SessionCall; after?: SessionCall }
) {
	inspectSessions(context, (session) => {
		const send = session.send.bind(session);
		session.send = async (method, params) => {
			await before(method, params, session);
			const reply = await send(method, params);
			await after(method, params, session);
			return reply;
		};
	});
}

function interceptEvaluate(page: Page, marker: string, intercept: () => string | void | Promise<void>) {
	const frame = page.mainFrame();
	const evaluate = frame.evaluate.bind(frame);
	frame.evaluate = async function intercepted<R>(program: string | (() => R | Promise<R>)) {
		const replaced = String(program).includes(marker) ? await intercept() : undefined;
		return evaluate<R>(replaced ?? program);
	};
}

function installRows(page: Page) {
	return page.evaluate(() => {
		document.body.innerHTML = '<ul><li>A <button>Delete</button></li><li>B <button>Delete</button></li></ul>';
	});
}

it('refuses file paste if focus leaves the exact prepared element', () =>
	withPage(async (page, target) => {
		await page.locator('#a').focus();
		const trace = await inputTrace(page);
		const paste = await prepare(target, PASTE);
		await page.locator('#b').focus();
		const result = await perform(paste);
		expect(result.isErr() && result.error.disposition._tag).toBe('NotApplied');
		expect(await trace.jsonValue()).toEqual([]);
		await mutation(target, PASTE);
		expect(await trace.jsonValue()).toEqual(['paste:b:example.txt:text/plain:1']);
	}));

it('does not release a viewer hold during paste or cleanup of an unsubmitted move', () =>
	withPage(async (page, target) => {
		await page.locator('#a').focus();
		const trace = await inputTrace(page);
		await mutation(target, key('down'));
		const move = await prepare(target, viewerPointer('move', 0.2, 0.2, 'none'));
		if (move.cleanup._tag === 'Required') {
			(await move.cleanup.release()).unwrap();
		}
		await mutation(target, PASTE);
		expect(await trace.jsonValue()).toEqual(['keydown:Control:false', 'paste:a:example.txt:text/plain:1']);
		await mutation(target, key('up'));
		expect(await trace.jsonValue()).toHaveLength(3);
	}));

it('has one release obligation for repeated downs in a chord', () =>
	withPage(async (page, target) => {
		const trace = await inputTrace(page);
		await mutation(target, { _tag: 'Keyboard', action: 'Press', text: 'Shift+Shift' });
		expect(await trace.jsonValue()).toEqual(['keydown:Shift:false', 'keydown:Shift:true', 'keyup:Shift:false']);
	}));

it('types exact Unicode text between physical layout keys', () =>
	withPage(async (page, target) => {
		const field = page.locator('#a');
		await field.focus();
		await mutation(target, { _tag: 'Keyboard', action: 'Type', text: 'a😀é+😀b' });
		expect(await field.inputValue()).toBe('a😀é+😀b');
	}));

it.each(['ref', 'descendant'] as const)('sends no down/up when physical move redraws the checked %s', (redraw) =>
	withPage(async (page, target) => {
		const trace = await inputTrace(page);
		await page.locator('#press').evaluate((button, redraw) => {
			const text = document.createElement('span');
			text.textContent = button.textContent;
			button.replaceChildren(text);
			button.addEventListener(
				'pointerenter',
				() => {
					const replaced = redraw === 'ref' ? button : text;
					replaced.replaceWith(replaced.cloneNode(true));
				},
				{ once: true }
			);
		}, redraw);
		const click = (await checkedClick(target, { name: 'Press' })).reply.unwrap();
		expect(click).toEqual({ _tag: 'BlockedBeforeInput', reason: redraw === 'ref' ? 'StaleOrChanged' : 'Obscured' });
		expect(await trace.jsonValue()).toEqual([]);
	})
);

it('sends no down/up after a checked row target redraws on hover', async () => {
	const events: string[] = [];
	await withPage(
		async (page, target) => {
			await installRows(page);
			await page.evaluate(() => {
				const button = document.querySelectorAll('button')[1];
				button?.addEventListener('pointerenter', () => button.replaceWith(button.cloneNode(true)), {
					once: true
				});
			});
			const reply = (await checkedClick(target, { name: 'Delete', row: 'B' })).reply.unwrap();
			expect(events).toEqual(['mouseMoved']);
			expect(reply).toEqual({ _tag: 'BlockedBeforeInput', reason: 'StaleOrChanged' });
		},
		(context) =>
			interceptSend(context, {
				before(method, params) {
					if (method === 'Input.dispatchMouseEvent' && params && 'type' in params) {
						events.push(String(params.type));
					}
				}
			})
	);
});

it('detects a smart modifier conflict before sending any chord key', () =>
	withPage(async (page, target) => {
		const mac = platform() === 'darwin';
		const name = mac ? 'Meta' : 'Control';
		const trace = await inputTrace(page);
		function viewer(kind: 'down' | 'up') {
			return key(kind, name, mac ? 91 : 17, mac ? 4 : 2);
		}
		await mutation(target, viewer('down'));
		const conflict = await perform(
			await prepare(target, { _tag: 'Keyboard', action: 'Press', text: 'Shift+ControlOrMeta+a' })
		);
		expect(conflict.isErr() && conflict.error.disposition._tag).toBe('NotApplied');
		await mutation(target, viewer('up'));
		expect(await trace.jsonValue()).toEqual([`keydown:${name}:false`, `keyup:${name}:false`]);
		await mutation(target, { _tag: 'Keyboard', action: 'Press', text: 'ControlOrMeta+' + name });
		expect(await trace.jsonValue()).toEqual([
			`keydown:${name}:false`,
			`keyup:${name}:false`,
			`keydown:${name}:false`,
			`keydown:${name}:true`,
			`keyup:${name}:false`
		]);
	}));

it('rechecks a Demo click after presentation and sends no input for a replaced ref', () =>
	withPage(
		async (page, target) => {
			const trace = await inputTrace(page);
			const { reply: result } = await checkedClick(
				target,
				{ name: 'Press' },
				{
					...GATE,
					async runUnit(spec) {
						await page.locator('#press').evaluate((button) => {
							const other = document.createElement('button');
							other.textContent = 'Other';
							button.replaceWith(other);
						});
						return GATE.runUnit(spec);
					}
				}
			);
			expect(result.unwrap()).toEqual({ _tag: 'BlockedBeforeInput', reason: 'StaleOrChanged' });
			expect(await trace.jsonValue()).toEqual([]);
		},
		undefined,
		'Demo'
	));

// EDGE_CASE: `document.open` drops a window's listeners while its activation API survives.
async function installChildRows(page: Page, kind: 'http' | 'srcdoc' | 'written') {
	await page.evaluate(
		([kind, rows]) => {
			const frame = document.createElement('iframe');
			frame.width = '400';
			if (kind === 'http') {
				frame.src = '/rows';
			} else if (kind === 'srcdoc') {
				frame.srcdoc = rows;
			}
			document.body.append(frame);
			if (kind === 'written') {
				frame.contentDocument!.open();
				frame.contentDocument!.write(rows);
				frame.contentDocument!.close();
			}
		},
		[kind, ROWS] as const
	);
	await page.frameLocator('iframe').getByRole('button').nth(1).waitFor();
	const child = page.frames()[1]!;
	await child.evaluate(
		"window.clicks = 0; document.querySelectorAll('button')[1].addEventListener('click', () => clicks++)"
	);
	return child;
}

it.each(['http', 'srcdoc', 'written'] as const)('confirms a row click inside a %s child frame', (kind) =>
	withPage(async (page, target) => {
		const child = await installChildRows(page, kind);
		const { tier, reply } = await checkedClick(target, { name: 'Delete', row: 'Invoice B' });
		expect([tier, reply.unwrap(), await child.evaluate('clicks')]).toEqual(['RowBound', { _tag: 'Activated' }, 1]);
	})
);

it.each(['http', 'srcdoc', 'written'] as const)(
	'traps a row click inside a %s child frame whose row changes under the press',
	(kind) =>
		withPage(async (page, target) => {
			const child = await installChildRows(page, kind);
			await child.evaluate(`document.querySelectorAll('button')[1].addEventListener('pointerdown', (event) => {
				event.target.previousSibling.textContent = 'Invoice C ';
			})`);
			const { reply } = await checkedClick(target, { name: 'Delete', row: 'Invoice B' });
			expect([reply.unwrap(), await child.evaluate('clicks')]).toEqual([{ _tag: 'OutcomeUnknown' }, 0]);
		})
);

it('detaches only the scoped registration on a navigating row click', async () => {
	const calls: string[] = [];
	await withPage(
		async (page, target) => {
			await page.evaluate(() => {
				document.body.innerHTML =
					'<ul><li>Invoice A <button>Delete</button></li><li>Invoice B <button>Delete</button></li></ul><iframe srcdoc="fixture"></iframe>';
				document.querySelectorAll('button')[1]?.addEventListener('click', () => location.assign('/next'));
			});
			await page.waitForLoadState();
			(await checkedClick(target, { name: 'Delete', row: 'Invoice B' })).reply.unwrap();
			expect(calls).toEqual(['register', 'detach']);
			await page.waitForURL('**/next');
			expect(await page.evaluate(() => Reflect.has(window, Symbol.for('tabyoke.ref-pending')))).toBe(false);
			const trace = await inputTrace(page);
			await page.locator('#press').click();
			expect(await trace.jsonValue()).toEqual(['mousedown', 'click']);
		},
		(context) =>
			interceptSend(context, {
				before(method, params, session) {
					if (method === 'Page.addScriptToEvaluateOnNewDocument' && params && 'runImmediately' in params) {
						calls.push('register');
						const detach = session.detach.bind(session);
						session.detach = async () => {
							await detach();
							calls.push('detach');
						};
					}
					if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
						calls.push('remove');
					}
				}
			})
	);
});

it('does not arm or dispatch when the gate refuses a checked click', () =>
	withPage(async (page, target) => {
		await installRows(page);
		const trace = await inputTrace(page);
		const frame = page.mainFrame();
		const evaluate = frame.evaluateHandle.bind(frame);
		let armCalls = 0;
		frame.evaluateHandle = function evaluateWithTrace<R>(program: string | (() => R | Promise<R>)) {
			if (String(program).includes('.arm(')) {
				armCalls++;
			}
			return evaluate(program);
		};
		const { reply: result } = await checkedClick(
			target,
			{ name: 'Delete', row: 'B' },
			{
				...GATE,
				async runUnit() {
					return Result.err(refusedError('Denied'));
				}
			}
		);
		expect(result.isErr()).toBe(true);
		expect(armCalls).toBe(0);
		expect(await trace.jsonValue()).toEqual([]);
	}));

it('rejects a malformed renderer arm reply before physical input', () =>
	withPage(async (page, target) => {
		await installRows(page);
		const trace = await inputTrace(page);
		const frame = page.mainFrame();
		const evaluate = frame.evaluateHandle.bind(frame);
		frame.evaluateHandle = function evaluateMalformed<R>(program: string | (() => R | Promise<R>)) {
			return evaluate<R>(
				String(program).includes('.arm(')
					? '({ position: { _tag: "Resolved", tier: "Invalid", x: 16, y: 16 } })'
					: program
			);
		};
		const { reply: result } = await checkedClick(target, { name: 'Delete', row: 'B' });
		expect(result.isErr() && result.error.message).toContain('Invalid checked click position');
		expect(await trace.jsonValue()).toEqual([]);
	}));

it('transforms viewer drop, pointer and wheel using the viewport at dispatch', () =>
	withPage(async (page, target) => {
		const positions = await page.evaluateHandle(() => {
			const events: (string | number)[][] = [];
			for (const type of ['drop', 'mousemove', 'wheel']) {
				document.addEventListener(type, (event) => {
					if (event instanceof MouseEvent) {
						events.push([event.type, event.clientX, event.clientY]);
					}
				});
			}
			return events;
		});
		const drop = await prepare(target, { ...PASTE, destination: { _tag: 'Drop', x: 0.5, y: 0.5, modifiers: 0 } });
		await mutation(target, { _tag: 'Resize', viewport: { width: 400, height: 300 } });
		(await perform(drop)).unwrap();
		await mutation(target, viewerPointer('move', 0.25, 0.25, 'none'));
		await mutation(target, {
			_tag: 'ViewerInput',
			input: { _tag: 'Wheel', x: 0.5, y: 0.5, deltaX: 0, deltaY: 8, modifiers: 0 }
		});
		await expect
			.poll(() => positions.jsonValue())
			.toEqual([
				['drop', 200, 150],
				['mousemove', 100, 75],
				['wheel', 200, 150]
			]);
	}));

it('settles only the unacknowledged viewer down and drains the prior hold on retirement', async () => {
	const submitted = Promise.withResolvers<void>();
	const acknowledge = Promise.withResolvers<void>();
	await withPage(
		async (page, target) => {
			const trace = await inputTrace(page);
			await mutation(target, key('down'));
			const controller = new AbortController();
			const pending = await prepare(target, key('down', 'Shift', 16, 10));
			const writing = pending.submit({ ...permitFor(target), signal: controller.signal });
			try {
				await submitted.promise;
				controller.abort();
				if (pending.cleanup._tag === 'Required') {
					(await pending.cleanup.release()).unwrap();
				}
				expect(await trace.jsonValue()).toEqual([
					'keydown:Control:false',
					'keydown:Shift:false',
					'keyup:Shift:false'
				]);
			} finally {
				acknowledge.resolve();
				await writing;
			}
			(await target.lease.dispose()).unwrap();
			(await target.lease.dispose()).unwrap();
			expect(await trace.jsonValue()).toEqual([
				'keydown:Control:false',
				'keydown:Shift:false',
				'keyup:Shift:false',
				'keyup:Control:false'
			]);
		},
		(context) =>
			interceptSend(context, {
				async after(method, params) {
					if (
						method === 'Input.dispatchKeyEvent' &&
						params &&
						'type' in params &&
						params.type === 'rawKeyDown' &&
						'key' in params &&
						params.key === 'Shift'
					) {
						submitted.resolve();
						await acknowledge.promise;
					}
				}
			})
	);
});

it('refuses clipboard permission writes on a caller context before any of them is sent', () => {
	const sent: string[] = [];
	return withPage(
		async (_page, target) => {
			for (const request of [
				{ _tag: 'TemporaryClipboard' },
				{ _tag: 'ClipboardAccess', state: 'granted' }
			] as const) {
				const reply = await target.lease.driver.prepareMutation(target, request, FIXTURE_SIGNAL);
				expect(reply.isErr() && reply.error._tag).toBe('UnsupportedCapability');
			}
			const permission = sent.filter((method) => /^Browser\.(set|reset)Permissions?$/.test(method));
			console.log(`caller context: ${permission.length} permission sends in ${sent.length} observed sends`);
			expect(sent.length).toBeGreaterThan(0);
			expect(permission).toEqual([]);
		},
		(context) =>
			interceptSend(context, {
				before(method) {
					sent.push(method);
				}
			})
	);
});

it('clears every origin before a clipboard grant and on reset, as the reference harness does', () =>
	withOwnedPage(
		async () => {},
		undefined,
		async (page, adapter) => {
			const state = () =>
				page.evaluate<string>(
					"navigator.permissions.query({ name: 'clipboard-read' }).then((status) => status.state)"
				);
			const other = server.url.replace('127.0.0.1', 'localhost');
			async function change(url: string, access: 'granted' | 'reset') {
				await page.goto(url);
				await mutation(await writeTarget(adapter), { _tag: 'ClipboardAccess', state: access });
			}
			const left: string[] = [];
			for (const access of ['granted', 'reset'] as const) {
				await change(server.url, 'granted');
				expect(await state()).toBe('granted');
				await change(other, access);
				await page.goto(server.url);
				left.push(await state());
			}
			expect(left).toEqual(['prompt', 'prompt']);
			await change('about:blank', 'reset');
		}
	));

it('keeps the clipboard read and permission restoration failures together', () =>
	withOwnedPage(
		async (page, target) => {
			interceptEvaluate(page, 'navigator.clipboard.readText', () => {
				throw new Error('clipboard read failed');
			});
			const reply = await perform(await prepare(target, { _tag: 'TemporaryClipboard' }));
			expect(reply.isErr() && reply.error.cause.message).toContain('clipboard read failed');
			const cleanup = reply.isErr() && reply.error.cleanup;
			expect(cleanup && cleanup._tag === 'Failed' && cleanup.error.failures[0]?.error.message).toContain(
				'clipboard restore failed'
			);
		},
		(context) =>
			interceptSend(context, {
				after(method, params) {
					if (
						method === 'Browser.setPermission' &&
						params &&
						'setting' in params &&
						params.setting !== 'granted'
					) {
						throw new Error('clipboard restore failed');
					}
				}
			})
	));

it('evaluates the cursor once for a single physical move', () =>
	withPage(
		async (page, target, adapter) => {
			driverOf(adapter).subscribeCursor(() => {});
			let cursors = 0;
			interceptEvaluate(page, 'function hover(', () => {
				cursors++;
			});
			await mutation(target, { _tag: 'Pointer', action: { _tag: 'Move', x: 40, y: 50, modifiers: 0 } });
			expect(cursors).toBe(1);
		},
		undefined,
		'Audit'
	));

it('joins a stalled renderer release inside the checked write instead of after it', async () => {
	const releasing = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	await withPage(async (page, target) => {
		await installRows(page);
		interceptEvaluate(page, ', "Release")', async () => {
			releasing.resolve();
			await resume.promise;
		});
		let settled = 0;
		const writing = checkedClick(
			target,
			{ name: 'Delete', row: 'B' },
			{
				...GATE,
				async runUnit(spec) {
					const result = await GATE.runUnit(spec);
					settled++;
					return result;
				}
			}
		);
		try {
			await releasing.promise;
			expect(settled).toBe(0);
		} finally {
			resume.resolve();
			expect((await writing).reply.unwrap()).toEqual({ _tag: 'Activated' });
		}
		expect(settled).toBe(1);
	});
});

it('refuses every agent pointer action while the viewer holds the left button, sending nothing', () =>
	withPage(async (page, target) => {
		await page.evaluate(() => {
			document.body.innerHTML =
				'<button style="position:fixed;left:0;top:0;width:200px;height:100px">Approve</button>';
		});
		const { width, height } = page.viewportSize() ?? unexpected();
		const mouse = ['mousemove', 'mousedown', 'mouseup', 'click', 'auxclick', 'contextmenu', 'wheel'];
		const trace = await inputTrace(page, mouse);
		const releases = await page.evaluateHandle(() => {
			const at: number[][] = [];
			document.addEventListener('mouseup', (event) => at.push([event.clientX, event.clientY]));
			return at;
		});
		await mutation(target, viewerPointer('down', 24 / width, 20 / height, 'left'));
		const held = await trace.jsonValue();
		const outcomes: string[] = [];
		async function attempt<A>(write: PreparedWrite<A>) {
			const result = await perform(write);
			outcomes.push(result.isErr() ? result.error.disposition._tag : 'Ok');
			return result.mapError((failure) => failure.cause);
		}
		const elsewhere = { x: 300, y: 200 };
		const actions = [
			{ _tag: 'Move', ...elsewhere, modifiers: 0 },
			{ _tag: 'Wheel', dx: 0, dy: 8, modifiers: 0 },
			{ _tag: 'Click', target: elsewhere, button: 'right', count: 1, modifiers: 0 }
		] as const;
		for (const action of actions) {
			await attempt(await prepare(target, { _tag: 'Pointer', action }));
		}
		await attempt(await prepare(target, click(40, 30)));
		await checkedClick(target, { name: 'Approve' }, { ...GATE, runUnit: attempt });
		await attempt(await prepare(target, { _tag: 'Drag', start: { x: 50, y: 22 }, moves: [{ x: 125, y: 26 }] }));
		const upload = (await target.lease.driver.prepareUploadTarget(target, { x: 60, y: 40 }, NONE)).unwrap();
		await attempt(upload._tag === 'Indirect' ? upload.click : unexpected());
		expect(outcomes).toEqual(Array.from({ length: 7 }, () => 'NotApplied'));
		expect(await trace.jsonValue()).toEqual(held);
		await mutation(target, { _tag: 'Keyboard', action: 'Press', text: 'Escape' });
		await mutation(target, viewerPointer('up', 24 / width, 20 / height, 'left'));
		expect((await trace.jsonValue()).slice(held.length)).toEqual([
			'keydown:Escape:false',
			'keyup:Escape:false',
			'mouseup',
			'click'
		]);
		expect(await releases.jsonValue()).toEqual([[24, 20]]);
	}));

it('reports a click stopped during its cursor glide as not applied', () =>
	withPage(
		async (page, target) => {
			const trace = await inputTrace(page, ['mousemove', 'mousedown']);
			const pending = await prepare(target, click(400, 300));
			const controller = new AbortController();
			const writing = pending.submit({ ...permitFor(target), signal: controller.signal });
			controller.abort();
			const result = await writing;
			expect(result.isErr() && [result.error.cause._tag, result.error.disposition._tag]).toEqual([
				'Aborted',
				'NotApplied'
			]);
			expect(await trace.jsonValue()).toEqual([]);
		},
		undefined,
		'Demo'
	));

it.each(['Aborted', 'PageChanged'] as const)('keeps the %s cause of a drag stopped between two moves', (stop) =>
	withPage(async (page, target) => {
		const controller = new AbortController();
		const move = page.mouse.move.bind(page.mouse);
		let moves = 0;
		page.mouse.move = async (x, y) => {
			await move(x, y);
			if (++moves !== 3) {
				return;
			}
			if (stop === 'Aborted') {
				controller.abort();
			} else {
				await page.goto(server.url + '/next');
			}
		};
		const pending = await prepare(target, {
			_tag: 'Drag',
			start: { x: 10, y: 100 },
			moves: [
				{ x: 20, y: 100 },
				{ x: 30, y: 100 },
				{ x: 40, y: 100 }
			]
		});
		const result = await pending.submit({ ...permitFor(target), signal: controller.signal });
		expect(result.isErr() && [result.error.cause._tag, result.error.disposition]).toEqual([
			stop,
			{ _tag: 'Uncertain', units: { _tag: 'Multi', applied: 2, total: 3 } }
		]);
		if (pending.cleanup._tag === 'Required') {
			(await pending.cleanup.release()).unwrap();
		}
	})
);

it.each(
	(['preview', 'arm', 'position', 'verify'] as const).flatMap((stage) => [
		[stage, { name: 'Press' }] as const,
		[stage, { name: 'Delete', row: 'B' }] as const
	])
)('blocks a checked click as stale when a navigation ends its %s evaluation (%o)', async (stage, query) => {
	const events: string[] = [];
	// EDGE_CASE: A program that leaves its document makes Playwright itself reject the evaluation.
	const leave = "(location.assign('/next'), new Promise(() => {}))";
	await withPage(
		async (page, target) => {
			if (query.name === 'Delete') {
				await installRows(page);
				await page.evaluate(() => document.body.append(document.createElement('iframe')));
			}
			if (stage === 'preview') {
				interceptEvaluate(page, '"Strict"])', () => leave);
			}
			const frame = page.mainFrame();
			const evaluate = frame.evaluateHandle.bind(frame);
			frame.evaluateHandle = async function leaving<R>(program: string | (() => R | Promise<R>)) {
				const arming = String(program).includes('const engine = ');
				const handle = await evaluate<R>(arming && stage === 'arm' ? leave : program);
				if (arming && stage === 'position') {
					await page.goto(server.url + '/next');
				}
				return handle;
			};
			const { reply } = await checkedClick(target, query);
			expect(reply.isOk() ? reply.value : reply.error).toEqual({
				_tag: 'BlockedBeforeInput',
				reason: 'StaleOrChanged'
			});
			expect(events).toEqual(stage === 'verify' ? ['mouseMoved'] : []);
		},
		(context) =>
			interceptSend(context, {
				async after(method, params) {
					if (method === 'Input.dispatchMouseEvent' && params && 'type' in params) {
						events.push(String(params.type));
						if (stage === 'verify') {
							await context.pages()[0]?.goto(server.url + '/next');
						}
					}
				}
			})
	);
});

it('blocks a row click as stale when the page navigates while it is arming, sending no input', async () => {
	const events: string[] = [];
	await withPage(
		async (page, target) => {
			await installRows(page);
			await page.evaluate(() => document.body.append(document.createElement('iframe')));
			const { reply: result } = await checkedClick(target, { name: 'Delete', row: 'B' });
			expect(result.isOk() ? result.value : result.error).toEqual({
				_tag: 'BlockedBeforeInput',
				reason: 'StaleOrChanged'
			});
			expect(events).toEqual([]);
		},
		(context) =>
			interceptSend(context, {
				before(method) {
					if (method === 'Input.dispatchMouseEvent') {
						events.push(method);
					}
				},
				async after(method) {
					if (method === 'Page.addScriptToEvaluateOnNewDocument') {
						await context.pages()[0]!.goto(server.url + '/next');
					}
				}
			})
	);
});

it('keeps the last acknowledged pointer position when a move is not delivered', async () => {
	let delivery: 'Delivered' | 'Lost' = 'Delivered';
	await withPage(
		async (page, target) => {
			const wheels = await page.evaluateHandle(() => {
				const events: number[][] = [];
				document.addEventListener('wheel', (event) => events.push([event.clientX, event.clientY]));
				return events;
			});
			await mutation(target, { _tag: 'Pointer', action: { _tag: 'Move', x: 40, y: 50, modifiers: 0 } });
			delivery = 'Lost';
			const lost = await perform(
				await prepare(target, { _tag: 'Pointer', action: { _tag: 'Move', x: 300, y: 200, modifiers: 0 } })
			);
			expect(lost.isErr()).toBe(true);
			delivery = 'Delivered';
			await mutation(target, { _tag: 'Pointer', action: { _tag: 'Wheel', dx: 0, dy: 8, modifiers: 0 } });
			await expect.poll(() => wheels.jsonValue()).toEqual([[40, 50]]);
		},
		(context) =>
			interceptSend(context, {
				before(method) {
					if (method === 'Input.dispatchMouseEvent' && delivery === 'Lost') {
						throw new Error('move lost');
					}
				}
			})
	);
});

it('dispatches a media key chord completely, with every down released', () =>
	withPage(async (page, target) => {
		const trace = await inputTrace(page);
		await mutation(target, { _tag: 'Keyboard', action: 'Press', text: 'Shift+MediaPlayPause' });
		expect(await trace.jsonValue()).toEqual([
			'keydown:Shift:false',
			'keydown:MediaPlayPause:false',
			'keyup:MediaPlayPause:false',
			'keyup:Shift:false'
		]);
	}));

it('refuses a malformed clipboard reply from either read', () =>
	withOwnedPage(async (page, target) => {
		interceptEvaluate(page, 'navigator.clipboard.readText', () => 'null');
		const ordinary = await target.lease.driver.readClipboard(NONE);
		expect(ordinary.isOk() ? ordinary.value : ordinary.error.message).toBe('Invalid clipboard text.');
		const temporary = await perform(await prepare(target, { _tag: 'TemporaryClipboard' }));
		expect(temporary.isErr() && temporary.error.cause.message).toContain('Invalid clipboard text');
	}));

it('completes a Direct click that navigates, with no cleanup failure', () =>
	withPage(async (page, target) => {
		await page.evaluate(() => {
			document.body.innerHTML = '<button onclick="location.reload()">Go</button>';
		});
		await page.waitForLoadState();
		const { tier, reply } = await checkedClick(target, { name: 'Go' });
		expect([tier, reply.unwrap()]).toEqual(['Direct', { _tag: 'Activated' }]);
	}));

it('completes a RowBound click that navigates, with no cleanup failure', () =>
	withPage(async (page, target) => {
		await page.evaluate((rows) => {
			document.body.innerHTML = rows.replaceAll('<button>', '<button onclick="location.reload()">');
		}, ROWS);
		await page.waitForLoadState();
		const { tier, reply } = await checkedClick(target, { name: 'Delete', row: 'Invoice B' });
		expect([tier, reply.unwrap()]).toEqual(['RowBound', { _tag: 'OutcomeUnknown' }]);
	}));

it('completes a form submit that navigates, then disposes its retained field without cleanup failure', () =>
	withPage(async (page, target) => {
		await page.evaluate(() => {
			document.body.innerHTML = '<form action="/next"><input id="t"></form>';
		});
		const { driver } = target.lease;
		const prepared = (
			await driver.prepareForm(
				target,
				'Strict',
				[{ target: { _tag: 'Selector', selector: '#t' }, value: 'x' }],
				FIXTURE_SIGNAL
			)
		).unwrap();
		assert(prepared._tag === 'Fields');
		(
			await perform(
				(
					await driver.prepareMutation(target, { _tag: 'Field', field: prepared.fields[0]! }, FIXTURE_SIGNAL)
				).unwrap()
			)
		).unwrap();
		const committed = page.waitForURL('**/next?', { waitUntil: 'commit' });
		await page.evaluate(() => {
			setTimeout(() => document.querySelector('form')!.submit());
		});
		await committed;
		(await prepared.dispose()).unwrap();
	}));

it('refuses local paths on the Playwright chooser with no send to the page', async () => {
	const sent: string[] = [];
	await withPage(
		async (page, target) => {
			await page.evaluate(() => {
				document.body.innerHTML = '<input type=file id=f>';
			});
			const feature = target.lease.driver.choosers;
			if (feature._tag !== 'Available') {
				unexpected();
			}
			const offers: DriverChooser[] = [];
			feature.operations.subscribe((offer) => offers.push(offer));
			(await feature.operations.intercept('On')).unwrap();
			await page.locator('#f').click();
			await expect.poll(() => offers.length).toBe(1);
			const before = sent.length;
			const local = await offers[0]!.apply(
				{
					_tag: 'LocalPaths',
					files: [{ name: 'x.csv', mimeType: 'text/csv', byteCount: 1, stagedPath: '/never/sent.csv' }]
				},
				permitFor(target)
			);
			expect(local.isErr() && [local.error.disposition._tag, local.error.cause._tag]).toEqual([
				'NotApplied',
				'UnsupportedCapability'
			]);
			expect(sent.length).toBe(before);
			(await feature.operations.intercept('Off')).unwrap();
		},
		(context) =>
			interceptSend(context, {
				before(method) {
					sent.push(method);
				}
			})
	);
});

it('applies transferred bytes to a Playwright chooser opened by a file input detached when it opens', () =>
	withPage(async (page, target) => {
		await page.evaluate(() => {
			document.body.innerHTML = '<button id=up>Upload</button>';
			document.querySelector('#up')!.addEventListener('click', () => {
				const input = document.createElement('input');
				input.type = 'file';
				input.addEventListener('change', () => {
					const names: string[] = [];
					for (const f of input.files!) {
						names.push(f.name + ':' + f.size);
					}
					document.body.dataset.uploaded = names.join();
				});
				input.click();
			});
		});
		const feature = target.lease.driver.choosers;
		if (feature._tag !== 'Available') {
			unexpected();
		}
		const offers: DriverChooser[] = [];
		feature.operations.subscribe((offer) => offers.push(offer));
		(await feature.operations.intercept('On')).unwrap();
		await page.locator('#up').click();
		await expect.poll(() => offers.length).toBe(1);
		const files: AuthorizedUploadFiles = {
			_tag: 'TransferredBytes',
			files: [{ name: 'sent.txt', mimeType: 'text/plain', byteCount: 4, bytes: Buffer.from('sent') }]
		};
		(await offers[0]!.apply(files, permitFor(target))).unwrap();
		expect(await page.evaluate(() => document.body.dataset.uploaded)).toBe('sent.txt:4');
		(await feature.operations.intercept('Off')).unwrap();
	}));

const CARET = `<input id="box" value="hello"><canvas id="keys" tabindex="0" width="50" height="50"
style="position:fixed;left:0;top:100px"></canvas><pre id="out"></pre>
<script>const keys = [];
function show() { out.textContent = 'box=' + box.value + ' canvas=' + keys.join(','); }
document.getElementById('keys').addEventListener('keydown', (e) => { keys.push(e.key); show(); });
box.addEventListener('input', show);
box.focus(); box.setSelectionRange(5, 5);</script>`;

const DRIVERS = ['playwright', 'cdp'] as const;

async function openSession(driver: (typeof DRIVERS)[number], html: string) {
	const site = await startFixtureServer((_request, response) => {
		response.setHeader('content-type', 'text/html');
		response.end(html);
	});
	onTestFinished(async () => {
		await site.close();
	});
	const session = (
		await createSession({
			source:
				driver === 'playwright'
					? playwrightDriverSource({ target: { _tag: 'Browser', browser } })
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
								viewport: { width: 800, height: 600 }
							},
							cursorPacing: 'None'
						},
			defaultScreenshot: 'None',
			scripting: 'Enabled'
		})
	).unwrap();
	onTestFinished(async () => {
		await session.close();
	});
	(
		await session.host.drive({
			_tag: 'Activate',
			turn: { session: 'input', order: 1 },
			attribution: { _tag: 'Shared' }
		})
	).unwrap();
	let call = 0;
	const context = () => ({ sessionId: 'input', callId: String(++call) });
	async function act(step: RawActInput) {
		return (await session.act({ steps: [step] }, context())).unwrap();
	}
	async function script(code: string) {
		return JSON.stringify((await session.script({ code }, context())).unwrap());
	}
	async function read() {
		const reply = (await session.read({ mode: 'text' }, context())).unwrap();
		return reply._tag === 'Done' ? reply.output : JSON.stringify(reply);
	}
	await act({ action: 'navigate', url: site.url });
	return { act, script, read };
}

it.each(DRIVERS)('types a fill with no target at the caret (%s)', async (driver) => {
	const { act, read } = await openSession(driver, CARET);
	await act({ action: 'fill', fields: [{ text: '!' }] });
	await act({ action: 'click', x: 20, y: 120 });
	await act({ action: 'fill', fields: [{ text: 'hi' }], submit: true });
	expect(await read()).toContain('box=hello! canvas=h,i,Enter');
});

function recording(body: string) {
	return `<output id=out style="position:fixed;right:0;top:0;pointer-events:none"></output>${body}
<script>const log = [];
function show() { out.textContent = 'log=' + log.join() + ' y=' + Math.round(scrollY) + ';'; }
function record(event) { if (event.target.id) { log.push(event.type + ':' + event.target.id + (event.target.value ? '=' + event.target.value : '')); show(); } }
for (const type of ['click', 'input', 'mouseover', 'mouseup']) addEventListener(type, record);
addEventListener('scroll', show); show();</script>`;
}

const SCREENS = '<div style="height:1800px"></div>';
const CHECKOUT = recording(SCREENS + '<button id=checkout>Checkout</button>');

it.each(DRIVERS)('scrolls a live target below the fold into view and clicks it (%s)', async (driver) => {
	const { script, read } = await openSession(driver, CHECKOUT);
	await script("await browser.click({ role: 'button', name: 'Checkout' })");
	expect(await read()).toMatch(/click:checkout y=[1-9]/);
});

it.each(DRIVERS)('clicks a ref that has been scrolled out of view (%s)', async (driver) => {
	const { script, read } = await openSession(driver, CHECKOUT);
	await script(`await browser.scroll({ edge: 'bottom' });
		const { refs } = await browser.observe();
		await browser.scroll({ edge: 'top' });
		await browser.click(refs.find((entry) => entry.name === 'Checkout').ref);`);
	expect(await read()).toMatch(/click:checkout y=[1-9]/);
});

it.each(DRIVERS)('prefers the on-screen match over one below the fold, without scrolling (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording('<button id=near>Save</button>' + SCREENS + '<button id=far>Save</button>')
	);
	await script("await browser.click({ name: 'Save' })");
	expect(await read()).toContain('click:near y=0;');
});

it.each(DRIVERS)('refuses two off-screen matches as ambiguous, without scrolling (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(SCREENS + '<button id=a>Delete</button> <button id=b>Delete</button>')
	);
	expect(await script("await browser.click({ name: 'Delete' })")).toContain('Target matched 2 controls');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('still refuses a control under a permanent overlay (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording('<button id=buy>Buy</button><div style="position:fixed;inset:0"></div>' + SCREENS)
	);
	expect(await script("await browser.click({ name: 'Buy' })")).toContain('Target covered or off-screen.');
	expect(await read()).toContain('log= y=');
});

it.each(DRIVERS)('fills a field below the fold by live target and by ref (%s)', async (driver) => {
	const page = recording(SCREENS + '<input id=email aria-label="Email">' + SCREENS);
	const live = await openSession(driver, page);
	await live.script("await browser.fill([{ target: { name: 'Email' }, text: 'live' }])");
	expect(await live.read()).toMatch(/log=input:email=live y=[1-9]/);
	const ref = await openSession(driver, page);
	await ref.script(`await browser.scroll({ deltaY: 1600 });
		const { refs } = await browser.observe();
		await browser.scroll({ edge: 'top' });
		await browser.fill([{ target: refs.find((entry) => entry.name === 'Email').ref, text: 'ref' }]);`);
	expect(await ref.read()).toMatch(/log=input:email=ref y=[1-9]/);
});

it.each(DRIVERS)('does not scroll to click a target that is already reachable (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording('<div style="height:450px"></div><button id=low>Low</button>' + SCREENS)
	);
	await script(`await browser.click({ name: 'Low' });
		const { refs } = await browser.observe();
		await browser.click(refs.find((entry) => entry.name === 'Low').ref);`);
	expect(await read()).toMatch(/click:low,.*click:low y=0;/);
});

it.each(DRIVERS)('scrolls a nested scroll container to its target (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			'<div style="height:100px;overflow:auto"><div style="height:600px"></div><button id=inner>Inner</button></div>'
		)
	);
	await script("await browser.click({ role: 'button', name: 'Inner' })");
	expect(await read()).toContain('click:inner y=0;');
});

function productCard(title: string) {
	return `<div style="height:220px"><h2>${title}</h2><button id=${title.toLowerCase()}>Add to cart</button></div>`;
}

const PRODUCTS = recording(
	productCard('Apple') +
		productCard('Banana') +
		productCard('Cherry') +
		productCard('Date') +
		productCard('Elder') +
		productCard('Fig')
);

it.each(DRIVERS)('clicks the named row of an off-screen product card (%s)', async (driver) => {
	const { script, read } = await openSession(driver, PRODUCTS);
	const reply = await script("await browser.click({ role: 'button', name: 'Add to cart', row: 'Fig' })");
	expect(await read(), reply).toMatch(/click:fig y=[1-9]/);
});

it.each(DRIVERS)('drags from and hovers a control below the fold (%s)', async (driver) => {
	const page = recording(SCREENS + '<button id=handle>Handle</button>' + SCREENS);
	const dragged = await openSession(driver, page);
	await dragged.script("await browser.drag({ name: 'Handle' }, { x: 400, y: 20 })");
	expect(await dragged.read()).toMatch(/log=.*mouseover:handle.* y=[1-9]/);
	const hovered = await openSession(driver, page);
	await hovered.script("await browser.hover({ name: 'Handle' })");
	expect(await hovered.read()).toMatch(/log=mouseover:handle y=[1-9]/);
});

it.each(DRIVERS)('keeps a refusal after a reveal catchable (%s)', async (driver) => {
	const { script } = await openSession(driver, CHECKOUT);
	const reply = await script(`try { await browser.fill([{ target: { name: 'Checkout' }, text: 'x' }]); }
		catch (error) { return 'caught: ' + error.message; }`);
	expect(reply).toContain('caught: No text box is at the position');
});

it.each(DRIVERS)('matches a live target name by RegExp, whatever its flags (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			'<button id=draft>Save draft</button> <button id=save>Save</button>' +
				SCREENS +
				'<button id=checkout>Checkout</button>'
		)
	);
	expect(await script('await browser.click({ name: /^save/gi })')).toContain('Target matched 2 controls');
	await script("await browser.click({ role: 'button', name: /check ?out/i })");
	expect(await read()).toMatch(/click:checkout y=[1-9]/);
});

const SR_ONLY =
	"<span style='position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap'>Remove </span>";

it.each(DRIVERS)('names screen-reader-only text the same on and off screen (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(`<button id=near>${SR_ONLY}Item</button>` + SCREENS + `<button id=far>${SR_ONLY}Other</button>`)
	);
	await script(`await browser.click({ name: 'Item' });
		await browser.click({ name: 'Other' });
		await browser.scroll({ edge: 'bottom' });
		const { refs } = await browser.observe();
		await browser.scroll({ edge: 'top' });
		await browser.click(refs.find((entry) => entry.name === 'Other').ref);`);
	expect(await read()).toMatch(/click:near,.*click:far,.*click:far y=[1-9]/);
});

it.each(DRIVERS)('scrolls a control cut by the fold into view (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			"<button id=cut style='position:absolute;top:calc(100vh - 30px);height:80px'>Continue</button>" + SCREENS
		)
	);
	await script("await browser.click({ name: 'Continue' })");
	expect(await read()).toMatch(/click:cut y=[1-9]/);
});

it.each(DRIVERS)('keeps a refused fill catchable after scrolling its field into view (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(SCREENS + '<select id=country aria-label="Country"><option>Norway</option></select>')
	);
	const reply = await script(`try { await browser.fill([{ target: { name: 'Country' }, text: 'Mars' }]); }
		catch (error) { return 'caught: ' + error.message; }`);
	expect(reply).toContain('caught: ');
	expect(await read()).toMatch(/y=[1-9]/);
});

it.each(DRIVERS)('ignores a copy hidden in a collapsed drawer (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			'<div style="max-height:0;overflow:hidden"><button id=drawer>Checkout</button></div>' +
				SCREENS +
				'<button id=checkout>Checkout</button>'
		)
	);
	await script("await browser.click({ name: 'Checkout' })");
	expect(await read()).toMatch(/click:checkout y=[1-9]/);
});

it.each(DRIVERS)(
	'ignores copies in a collapsed scroll panel and in a collapsed drawer around a scroller (%s)',
	async (driver) => {
		const { script, read } = await openSession(
			driver,
			recording(
				'<div style="max-height:0;overflow-y:auto"><button id=panel>Checkout</button></div>' +
					'<div style="max-height:0;overflow:hidden"><div style="height:200px;overflow-y:auto"><button id=list>Checkout</button></div></div>' +
					'<div style="max-height:0;overflow-x:hidden"><button id=row>Checkout</button></div>' +
					SCREENS +
					'<button id=checkout>Checkout</button>'
			)
		);
		await script("await browser.click({ name: 'Checkout' })");
		expect(await read()).toMatch(/click:checkout y=[1-9]/);
	}
);

it.each(DRIVERS)('names a label cut by overflow-x the same on and off screen (%s)', async (driver) => {
	const { script } = await openSession(
		driver,
		recording(
			'<button style="width:60px;overflow-x:hidden;white-space:nowrap;text-overflow:ellipsis">Save changes and continue</button>'
		)
	);
	const reply = await script(`try { await browser.click({ name: 'Save changes and continue' }); return 'clicked'; }
		catch (error) { return 'caught: ' + error.message; }`);
	expect(reply).toContain('caught: No matching control');
});

it.each(DRIVERS)('matches a row whose title is cut by the top edge (%s)', async (driver) => {
	const card = (title: string) =>
		`<div><h2 style="margin:0;height:40px">${title}</h2><button id=${title.toLowerCase()}>Add to cart</button></div>`;
	const { script, read } = await openSession(
		driver,
		recording(
			'<div style="height:1000px"></div>' +
				card('Fig') +
				card('Kiwi') +
				SCREENS +
				'<script>scrollTo(0, 1030)</script>'
		)
	);
	await script("await browser.click({ role: 'button', name: 'Add to cart', row: 'Fig' })");
	expect(await read()).toMatch(/click:fig y=1030;/);
});

function refusal(target: string) {
	return `try { await browser.click(${target}); return 'clicked'; }
		catch (error) { return 'caught: ' + error.message; }`;
}

const POINTER_JOB =
	'<style>.c::before{content:"\\25BE"}</style>' +
	'<nav aria-label="Topbar"><ul><li><span id=job style="cursor:pointer">Job <i class=c></i></span></li></ul></nav>';

it.each(DRIVERS)('clicks pointer-cursor text when no control has the name (%s)', async (driver) => {
	const { script, read } = await openSession(driver, recording(POINTER_JOB));
	const reply = await script(`await browser.click({ name: 'Job' });
		await browser.click({ role: 'link', name: 'Job' });
		await browser.click({ role: 'button', name: 'Job' });`);
	expect(await read(), reply).toMatch(/(click:job.*){3}y=0;/);
});

it.each(DRIVERS)('hovers pointer-cursor text when no control has the name (%s)', async (driver) => {
	const { script, read } = await openSession(driver, recording(POINTER_JOB));
	const reply = await script("await browser.hover({ name: 'Job' })");
	expect(await read(), reply).toContain('log=mouseover:job y=0;');
});

it.each(DRIVERS)('prefers a control over pointer-cursor text of the same name (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording('<span id=span style="cursor:pointer">Job</span><button id=btn>Job</button>')
	);
	const reply = await script("await browser.click({ name: 'Job' })");
	expect(await read(), reply).toContain('click:btn y=0;');
});

it.each(DRIVERS)('refuses text without a pointer cursor (%s)', async (driver) => {
	const { script, read } = await openSession(driver, recording('<span id=plain>Job</span>'));
	expect(await script(refusal("{ name: 'Job' }"))).toContain('caught: No matching control');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('does not fall back to pointer-cursor text for a non-action role (%s)', async (driver) => {
	const { script, read } = await openSession(driver, recording(POINTER_JOB));
	expect(await script(refusal("{ role: 'textbox', name: 'Job' }"))).toContain('caught: No matching control');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('scrolls pointer-cursor text below the fold into view and clicks it (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(SCREENS + '<span id=far style="cursor:pointer">Far away</span>')
	);
	const reply = await script("await browser.click({ name: 'Far away' })");
	expect(await read(), reply).toMatch(/click:far y=[1-9]/);
});

it.each(DRIVERS)('does not match a control by the pointer-cursor text inside it (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording('<button id=b aria-label="Open jobs"><span style="cursor:pointer">Job</span></button>')
	);
	expect(await script(refusal("{ name: 'Job' }"))).toContain('caught: No matching control');
	expect(await read()).toContain('log= y=0;');
});

const IMAGE = `<img width=40 height=40 src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'/%3E"`;

// EDGE_CASE: A click lands on the link's child, which has no id for `recording` to log.
const LOG_LINK = 'onclick="event.preventDefault(); record({ type: event.type, target: this })"';
const LOGGED_LINK = `href="#" role="button" ${LOG_LINK}`;

function linkedCard(title: string, description: string, alt = title) {
	const id = title.toLowerCase();
	const link = `${LOGGED_LINK} aria-label="View details for ${title}"`;
	return `<div class=card>
		<div><a ${link} id=${id}-img>${IMAGE} alt="${alt}"></a></div>
		<div><a ${link} id=${id}-title><div>${title}</div></a><div>${description}</div><button id=${id}-add>Add to cart</button></div>
	</div>`;
}

const LINKED_CARDS = recording(linkedCard('Fig', 'Sweet fruit') + linkedCard('Kiwi', 'Green fruit'));

it.each(DRIVERS)('picks the text link over a redundant image link (%s)', async (driver) => {
	const { script, read } = await openSession(driver, LINKED_CARDS);
	const reply = await script("await browser.click({ name: 'View details for Fig' })");
	expect(await read(), reply).toContain('click:fig-title y=0;');
});

it.each(DRIVERS)('matches a row named by the text inside a redundant link (%s)', async (driver) => {
	const { script, read } = await openSession(driver, LINKED_CARDS);
	const reply = await script("await browser.click({ role: 'button', name: 'View details for Fig', row: 'Fig' })");
	expect(await read(), reply).toContain('click:fig-title y=0;');
});

it.each(DRIVERS)('picks the text link in the card a row names (%s)', async (driver) => {
	const { script, read } = await openSession(driver, LINKED_CARDS);
	const reply = await script(
		"await browser.click({ role: 'button', name: 'View details for Kiwi', row: 'Green fruit' })"
	);
	expect(await read(), reply).toContain('click:kiwi-title y=0;');
});

it.each(DRIVERS)('keeps two text buttons of one name ambiguous (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			'<section><h2>Photo</h2><button id=photo>Delete</button></section>' +
				'<section><h2>Account</h2><button id=account>Delete</button></section>'
		)
	);
	expect(await script(refusal("{ name: 'Delete' }"))).toContain('caught: Target matched 2 controls');
	expect(await read()).toContain('log= y=0;');
	const reply = await script("await browser.click({ name: 'Delete', row: 'Account' })");
	expect(await read(), reply).toContain('click:account y=0;');
});

it.each(DRIVERS)('refuses a row that names only the whole list (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			'<div><h2>Recommended</h2><div><p>Fig</p><button id=fig>Add to cart</button></div>' +
				'<div><p>Kiwi</p><button id=kiwi>Add to cart</button></div></div>'
		)
	);
	expect(await script(refusal("{ name: 'Add to cart', row: 'Recommended' }"))).toContain(
		'caught: No matching control'
	);
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('keeps two image-only links of one name ambiguous (%s)', async (driver) => {
	const card = (id: string) =>
		`<div class=card><a ${LOGGED_LINK} aria-label="Open" id=${id}>${IMAGE} alt=""></a></div>`;
	const { script, read } = await openSession(driver, recording(card('first') + card('second')));
	expect(await script(refusal("{ name: 'Open' }"))).toContain('caught: Target matched 2 controls');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)(
	'keeps a toolbar icon and a text button of one name in other regions ambiguous (%s)',
	async (driver) => {
		const { script, read } = await openSession(
			driver,
			recording(
				`<header><div><button id=bulk aria-label="Delete">${IMAGE} alt=""></button></div></header>` +
					'<div><article><h2>Note</h2><p>Body</p><button id=one>Delete</button></article></div>'
			)
		);
		expect(await script(refusal("{ name: 'Delete' }"))).toContain('caught: Target matched 2 controls');
		expect(await read()).toContain('log= y=0;');
	}
);

it.each(DRIVERS)('refuses a row named only by text outside every card (%s)', async (driver) => {
	const card = (name: string) => `<div><p>${name}</p><button id=${name.toLowerCase()}>Add to cart</button></div>`;
	const { script, read } = await openSession(
		driver,
		recording(
			'<p>Banana is sold out</p>' +
				`<section>${card('Fig')}</section><section>${card('Kiwi')}${card('Date')}</section>`
		)
	);
	expect(await script(refusal("{ name: 'Add to cart', row: 'Banana' }"))).toContain('caught: No matching control');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)(
	'refuses a row naming a card without that button, whatever is off screen or disabled (%s)',
	async (driver) => {
		const { script, read } = await openSession(
			driver,
			recording(
				'<div><div><p>Fig</p><button id=fig>Add to cart</button></div>' +
					'<div><p>Kiwi</p><button id=kiwi disabled>Add to cart</button></div>' +
					`<div>${SCREENS}<p>Date</p><button id=date>Add to cart</button></div>` +
					'<div><p>Banana</p><button id=banana-remove>Remove</button></div></div>'
			)
		);
		expect(await script(refusal("{ name: 'Add to cart', row: 'Banana' }"))).toContain(
			'caught: No matching control'
		);
		expect(await read()).toContain('log= y=0;');
	}
);

const MENU = recording(
	'<div id=menu style="cursor:pointer;display:inline-block;padding:0" onclick="record({ type: event.type, target: this })" onmouseover="record({ type: event.type, target: this })">Settings<i style="display:inline-block;width:200px;height:16px"></i></div>'
);

it.each(DRIVERS)('clicks clickable text when its midpoint lands on a child (%s)', async (driver) => {
	const { script, read } = await openSession(driver, MENU);
	const reply = await script("await browser.click({ name: 'Settings' })");
	expect(await read(), reply).toMatch(/click:menu y=0;/);
});

it.each(DRIVERS)('hovers clickable text when its midpoint lands on a child (%s)', async (driver) => {
	const { script, read } = await openSession(driver, MENU);
	const reply = await script("await browser.hover({ name: 'Settings' })");
	expect(await read(), reply).toMatch(/log=mouseover:menu y=0;/);
});

it.each(DRIVERS)('matches nested clickable text once (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			// EDGE_CASE: A click on the span's own text is already logged by `recording`.
			'<span id=job style="cursor:pointer" onclick="if (event.target !== this) record({ type: event.type, target: this })">Job Titles and pay grades <b>Titles</b></span>'
		)
	);
	const reply = await script('await browser.click({ name: /Titles/ })');
	expect((await read()).match(/click:job/g), reply).toHaveLength(1);
});

it.each(DRIVERS)('keeps an icon button and a text button of one name in plain divs ambiguous (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			`<div><button id=icon aria-label="Delete">${IMAGE} alt=""></button></div>` +
				'<div><p>Note</p><button id=text>Delete</button></div>'
		)
	);
	expect(await script(refusal("{ name: 'Delete' }"))).toContain('caught: Target matched 2 controls');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('keeps image and text links to different places in one card ambiguous (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			`<div class=card><a href="#gallery" ${LOG_LINK} aria-label="Fig" id=fig-img>${IMAGE} alt=""></a>` +
				`<a href="#fig" ${LOG_LINK} id=fig-link>Fig</a></div>`
		)
	);
	expect(await script(refusal("{ name: 'Fig' }"))).toContain('caught: Target matched 2 controls');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('picks the text link when the redundant image has empty alt (%s)', async (driver) => {
	const page = recording(linkedCard('Fig', 'Sweet fruit', '') + linkedCard('Kiwi', 'Green fruit', ''));
	for (const target of [
		"{ name: 'View details for Fig' }",
		"{ role: 'button', name: 'View details for Fig', row: 'Fig' }"
	]) {
		const { script, read } = await openSession(driver, page);
		const reply = await script(`await browser.click(${target})`);
		expect(await read(), reply).toContain('click:fig-title y=0;');
	}
});

it.each(DRIVERS)('finds the card a row names with a RegExp name (%s)', async (driver) => {
	const { script, read } = await openSession(driver, LINKED_CARDS);
	const reply = await script("await browser.click({ role: 'button', name: /View details/, row: 'Kiwi' })");
	expect(await read(), reply).toContain('click:kiwi-title y=0;');
});

it.each(DRIVERS)('refuses a control label with the wrong role (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording('<label for=r style="cursor:pointer">Remember me</label><input id=r type=checkbox>')
	);
	expect(await script(refusal("{ role: 'button', name: 'Remember me' }"))).toContain('caught: No matching control');
	// EDGE_CASE: A toggled checkbox would log its click and input.
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('refuses static text inside a clickable backdrop (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			'<div id=backdrop style="position:fixed;inset:0;cursor:pointer" onclick="record({ type: event.type, target: this })">' +
				'<div role=dialog aria-modal=true style="background:white;margin:40px;padding:20px">' +
				'<h2>Delete file?</h2><p>Confirm</p><button id=cancel>Cancel</button></div></div>'
		)
	);
	expect(await script(refusal("{ name: 'Confirm' }"))).toContain('caught: No matching control');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('refuses static text in a plain modal on a clickable backdrop (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			'<div id=backdrop style="position:fixed;inset:0;cursor:pointer" onclick="record({ type: event.type, target: this })">' +
				'<div style="background:white;margin:40px;padding:20px"><h2>Delete file?</h2><p>Confirm</p><button>Cancel</button></div></div>'
		)
	);
	expect(await script(refusal("{ name: 'Confirm' }"))).toContain('caught: No matching control');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('refuses a clickable backdrop around a dialog without aria-modal (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			'<div id=backdrop style="position:fixed;inset:0;cursor:pointer" onclick="record({ type: event.type, target: this })">' +
				'<div role=dialog style="background:white;margin:40px;padding:20px">' +
				'<h2>Delete file?</h2><p>Confirm</p><button id=cancel>Cancel</button></div></div>'
		)
	);
	expect(await script(refusal('{ name: /Confirm/ }'))).toContain('caught: No matching control');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)(
	'refuses a clickable wrapper around a checkbox and its label with the wrong role (%s)',
	async (driver) => {
		const { script, read } = await openSession(
			driver,
			recording(
				'<div style="cursor:pointer;padding:4px"><input id=r type=checkbox><label for=r>Remember me</label></div>'
			)
		);
		expect(await script(refusal("{ role: 'button', name: 'Remember me' }"))).toContain(
			'caught: No matching control'
		);
		expect(await read()).toContain('log= y=0;');
	}
);

it.each(DRIVERS)('refuses a clickable list for one item of it (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			'<ul style="cursor:pointer" onclick="record({ type: event.type, target: event.target })">' +
				'<li id=titles>Job Titles</li><li id=grades>Pay Grades</li><li id=status>Employment Status <button>Edit</button></li></ul>' +
				'<div role=list style="cursor:pointer" onclick="record({ type: event.type, target: event.target })">' +
				'<div role=listitem id=places>Locations</div><div role=listitem id=units>Structure <button>Edit</button></div></div>'
		)
	);
	expect(await script(refusal('{ name: /Job Titles/ }'))).toContain('caught: No matching control');
	expect(await script(refusal('{ name: /Locations/ }'))).toContain('caught: No matching control');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('refuses clickable text in a closed menu (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording('<ul style="display:none"><li><span id=hidden style="cursor:pointer">Job Titles</span></li></ul>')
	);
	expect(await script(refusal("{ name: 'Job Titles' }"))).toContain('caught: No matching control');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('refuses a clickable table header for one column (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			'<table><thead style="cursor:pointer">' +
				'<tr><th id=name>Name</th><th id=price>Price</th></tr></thead><tbody><tr><td>Fig</td><td>3</td></tr></tbody></table>'
		)
	);
	expect(await script(refusal('{ name: /Name/ }'))).toContain('caught: No matching control');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('refuses a clickable backdrop around an alert dialog (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			'<div id=backdrop style="position:fixed;inset:0;cursor:pointer" onclick="record({ type: event.type, target: this })">' +
				'<div role=alertdialog style="background:white;margin:40px;padding:20px">' +
				'<h2>Session expired</h2><p>Sign in again</p></div></div>'
		)
	);
	expect(await script(refusal('{ name: /Sign in again/ }'))).toContain('caught: No matching control');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)('clicks the part of a clickable row that holds no controls (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(
			'<div role=row id=person style="cursor:pointer;display:flex;gap:20px" onclick="record({ type: \'open\', target: this })">' +
				'<div role=cell><label><input type=checkbox></label></div><div role=cell><span>Peter Anderson</span></div>' +
				'<div role=cell><button>Edit</button></div></div>' +
				'<table><tr id=line style="cursor:pointer" onclick="record({ type: \'open\', target: this })">' +
				'<td><input type=checkbox></td><td>Linda Jane</td><td><button>Delete</button></td></tr></table>'
		)
	);
	const reply = await script(
		"await browser.click({ name: /Peter Anderson/ }); await browser.click({ name: 'Linda Jane' })"
	);
	expect(await read(), reply).toContain('log=open:person,open:line y=0;');
});

it.each(DRIVERS)('reports boxless clickable text as not found (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording('<span id=contents style="display:contents;cursor:pointer">Reports</span>')
	);
	expect(await script(refusal("{ name: 'Reports' }"))).toContain('caught: No matching control');
	expect(await read()).toContain('log= y=0;');
});

it.each(DRIVERS)(
	'clicks visible clickable link text beside a hidden link copy in the same header (%s)',
	async (driver) => {
		const { script, read } = await openSession(
			driver,
			recording(
				'<header><div style="display:none"><a id=mobile href="#job">Job</a></div>' +
					'<div><input type=hidden name=csrf value=1><a id=job style="cursor:pointer">Job</a></div></header>'
			)
		);
		const reply = await script("await browser.click({ name: 'Job' })");
		const page = await read();
		expect(page, reply).toContain('click:job y=0;');
		expect(page).not.toContain('mobile');
	}
);

it.each(DRIVERS)('clicks visible clickable text beside a hidden control copy (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording('<div style="display:none"><a id=mobile href="#job">Job</a></div>' + POINTER_JOB)
	);
	const reply = await script("await browser.click({ name: 'Job' })");
	const page = await read();
	expect(page, reply).toContain('click:job y=0;');
	expect(page).not.toContain('mobile');
});

it.each(DRIVERS)('keeps two cards a row names ambiguous when one names it only in its title (%s)', async (driver) => {
	const { script, read } = await openSession(
		driver,
		recording(linkedCard('Fig', 'Pairs well with kiwi') + linkedCard('Kiwi', 'Green fruit'))
	);
	expect(await script(refusal("{ role: 'button', name: /View details/, row: 'Kiwi' }"))).toContain(
		'caught: Target matched 2 controls'
	);
	expect(await read()).toContain('log= y=0;');
});
