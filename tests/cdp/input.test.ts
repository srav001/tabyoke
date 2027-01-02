import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { Result } from 'better-result';
import { afterAll, assert, beforeAll, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';

import type { CdpConnection, TargetRoute } from '../../src/cdp/connection.ts';
import {
	assignFiles,
	bootstrapSource,
	checkedClickRef,
	chooserOwner,
	formOwner,
	inputOwner,
	prepareKeys,
	protocolRealm,
	retainSelector
} from '../../src/cdp/input.ts';
import type {
	ChooserHost,
	ChooserRoute,
	CursorStep,
	DocumentPort,
	FrameRealm,
	InputPage,
	Send
} from '../../src/cdp/input.ts';
import { writeUnitMetadata } from '../../src/core/commands.ts';
import type { AgentOverlayPolicy, CursorPacing, ViewPolicy } from '../../src/core/config.ts';
import type {
	AuthorizedUploadFiles,
	DispatchPermit,
	PhysicalWriteFailure,
	PreparedWrite,
	WriteGate,
	WriteTarget
} from '../../src/core/driver.ts';
import { driverFailure, refusedError } from '../../src/core/errors.ts';
import type { DriverError } from '../../src/core/errors.ts';
import type { JsonRecord, JsonValue } from '../../src/core/format.ts';
import { isFiniteNumber, isRecord, isString } from '../../src/core/guards.ts';
import type { DirectPointerAction } from '../../src/core/page.ts';
import type { DriverPublication } from '../../src/core/session-machine.ts';
import { pageCall } from '../../src/generated/injected-sources.ts';
import { BROWSER_ROUTE, launchTestBrowser } from '../fixtures/browser.ts';
import type { TestBrowser } from '../fixtures/browser.ts';
import { fixtureDocument, targetAt, unexpected } from '../fixtures/core.ts';

const NONE = { _tag: 'None' } as const;
const SIGNAL = new AbortController().signal;
const VIEWPORT = { width: 800, height: 600 };

let chromium: TestBrowser;
let connection: CdpConnection;

beforeAll(async () => {
	chromium = await launchTestBrowser();
	connection = chromium.connection;
});

afterAll(() => chromium.close());

const NO_OVERLAY: AgentOverlayPolicy = { pointer: 'Off', edge: 'Off' };
function documentId(value: number) {
	return fixtureDocument(value).generation;
}

function sendOn(route: TargetRoute): Send {
	return async (method, params) =>
		(await connection.send({ route, method, params, cancel: NONE })).mapError((error) =>
			error._tag === 'CdpProtocolError' ? driverFailure(error) : error
		);
}

function unwrapped(send: Send) {
	return async (method: string, params: JsonRecord) => (await send(method, params)).unwrap();
}

function text(value: JsonValue | undefined): string {
	return isString(value) ? value : unexpected();
}

function record(value: JsonValue | undefined): JsonRecord {
	return isRecord(value) ? value : unexpected();
}

async function openPage(body: string) {
	const browser = unwrapped(sendOn(BROWSER_ROUTE));
	const { targetId } = record(await browser('Target.createTarget', { url: 'about:blank' }));
	const { sessionId } = record(await browser('Target.attachToTarget', { targetId: text(targetId), flatten: true }));
	const route: TargetRoute = { _tag: 'Target', sessionId: text(sessionId) };
	const calls: { method: string; params: JsonRecord }[] = [];
	const direct = sendOn(route);
	const raw = unwrapped(direct);
	function send(method: string, params: JsonRecord) {
		calls.push({ method, params });
		return direct(method, params);
	}
	const contexts = new Map<string, number>();
	connection.subscribeTargetEvents(text(sessionId), (method, params) => {
		if (method === 'Runtime.executionContextCreated') {
			const context = record(params['context']);
			const aux = record(context['auxData']);
			if (aux['isDefault'] === true && isFiniteNumber(context['id'])) {
				contexts.set(text(aux['frameId']), context['id']);
			}
		}
	});
	await raw('Page.enable', {});
	await raw('Page.addScriptToEvaluateOnNewDocument', { source: bootstrapSource({ _tag: 'Standalone' }) });
	await raw('Emulation.setDeviceMetricsOverride', { ...VIEWPORT, deviceScaleFactor: 1, mobile: false });
	await raw('Page.navigate', { url: 'data:text/html,<body></body>' });
	await raw('Runtime.enable', {});
	const tree = record(record(await raw('Page.getFrameTree', {}))['frameTree']);
	const mainId = text(record(tree['frame'])['id']);
	async function evaluate(expression: string): Promise<JsonValue> {
		const reply = record(await raw('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }));
		return record(reply['result'])['value'] ?? null;
	}
	await evaluate(`new Promise((done) => {
		document.body.innerHTML = ${JSON.stringify(body)};
		const frames = [...document.querySelectorAll('iframe')];
		let waiting = frames.length + 1;
		const next = () => --waiting || done(true);
		for (const frame of frames) frame.addEventListener('load', next, { once: true });
		next();
	})`);
	// EDGE_CASE: Contexts of srcdoc frames are announced after their load event.
	await expect.poll(() => contexts.size).toBeGreaterThan(body.includes('<iframe') ? 1 : 0);
	let generation = 1;
	const page: InputPage = {
		send,
		platform: process.platform,
		generation: () => documentId(generation),
		viewport: () => VIEWPORT,
		drag: { _tag: 'Protocol' }
	};
	function frames(): [FrameRealm, ...FrameRealm[]] {
		const main = contexts.get(mainId) ?? unexpected();
		const realms: [FrameRealm, ...FrameRealm[]] = [protocolRealm(send, main, () => false)];
		for (const [id, contextId] of contexts) {
			if (id !== mainId) {
				realms.push(protocolRealm(send, contextId, () => false));
			}
		}
		return realms;
	}
	let token = 0;
	const port: DocumentPort = {
		read: (cancel, work) => work(cancel),
		frames,
		select: (query) => retainSelector(frames()[0], query),
		admit: () => Result.ok(),
		ready: () => Result.ok(),
		witness: () => () => 'Current',
		activationToken: () => ++token,
		async register(source, resources) {
			const added = await send('Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true });
			return added.map((reply) => {
				const identifier = text(record(reply)['identifier']);
				resources.defer('remove activation registration', async () =>
					(await send('Page.removeScriptToEvaluateOnNewDocument', { identifier })).map(() => undefined)
				);
			});
		}
	};
	const owner = inputOwner(page, 'None', NO_OVERLAY, () => {});
	return {
		route,
		send,
		calls,
		owner,
		port,
		evaluate,
		navigateAway: () => generation++,
		close: () => browser('Target.closeTarget', { targetId: text(targetId) })
	};
}

type TestPage = Awaited<ReturnType<typeof openPage>>;

async function withPage(body: string, work: (page: TestPage) => Promise<void>) {
	const page = await openPage(body);
	try {
		await work(page);
	} finally {
		await page.close();
	}
}

function permit(target: WriteTarget = targetAt(1), signal = SIGNAL): DispatchPermit {
	return { id: 1, target, deadline: Infinity, signal, confirmProgress() {} };
}

async function perform<A>(write: PreparedWrite<A>): Promise<Result<A, PhysicalWriteFailure>> {
	const result = await write.submit(permit(write.target));
	if (write.cleanup._tag === 'Required') {
		(await write.cleanup.release()).unwrap();
	}
	return result;
}

const GATE: WriteGate = {
	signal: SIGNAL,
	runUnit: async (spec) => (await perform(spec)).mapError((failure) => failure.cause),
	progress: () => unexpected(),
	completeStep() {}
};

function trace(types: readonly string[]) {
	return `window.log = []; for (const type of ${JSON.stringify(types)}) document.addEventListener(type, (e) => log.push(
		e instanceof KeyboardEvent ? [e.type, e.key, e.code, e.keyCode, e.location, e.repeat, e.shiftKey, e.ctrlKey, e.metaKey].join(':')
		: [e.type, e.clientX, e.clientY, e.button, e.detail].join(':')), true)`;
}

function keyboard(page: TestPage, action: 'Press' | 'Type', value: string) {
	const operation = page.owner.operation(1);
	const plan = prepareKeys(action, value, process.platform).unwrap();
	return operation.keyboard(plan, permit()).then(async (result) => {
		(await operation.release()).unwrap();
		return result;
	});
}

describe('owner state (no browser)', () => {
	function fakeOwner(
		send: Send,
		pacing: CursorPacing = 'None',
		cursor: (step: CursorStep) => void = () => {},
		overlay: AgentOverlayPolicy = NO_OVERLAY
	) {
		return inputOwner(
			{
				send,
				platform: 'linux',
				generation: () => documentId(1),
				viewport: () => VIEWPORT,
				drag: { _tag: 'Protocol' }
			},
			pacing,
			overlay,
			cursor
		);
	}

	async function pointerSteps(pacing: CursorPacing, actions: readonly DirectPointerAction[]) {
		const steps: CursorStep[] = [];
		const owner = fakeOwner(
			async () => Result.ok({}),
			pacing,
			(step) => steps.push(step)
		);
		for (const action of actions) {
			const operation = owner.operation(1);
			(await operation.pointer(action, permit())).unwrap();
			(await operation.release()).unwrap();
		}
		return steps;
	}

	it('publishes the click ring and the Demo glide for moves and clicks', async () => {
		const steps = await pointerSteps('Demo', [
			{ _tag: 'Move', x: 35, y: 20, modifiers: 0 },
			{ _tag: 'Click', target: { x: 120, y: 90 }, button: 'left', count: 1, modifiers: 0 },
			{ _tag: 'Click', target: { x: 120, y: 90 }, button: 'left', count: 1, modifiers: 0 }
		]);
		expect(steps.map(({ point, click }) => [point.x, point.y, click])).toEqual([
			[35, 20, 'Move'],
			[120, 90, 'Click'],
			[120, 90, 'Click']
		]);
		const glides = steps.map(({ glideMs }) => glideMs);
		expect(glides.map((ms) => (ms >= 120 && ms <= 220 ? 'glide' : ms))).toEqual(['glide', 'glide', 0]);
		console.log(`cursor steps (Demo): glideMs ${glides.join(', ')}`);
	});

	function recording(
		pacing: CursorPacing,
		overlay: AgentOverlayPolicy,
		arrive: () => Promise<void> = async () => {},
		sending: (params: JsonRecord) => void = () => {}
	) {
		const sent: string[] = [];
		const shown: JsonRecord[] = [];
		const owner = fakeOwner(
			async (method, params) => {
				if (method !== 'Runtime.evaluate') {
					sent.push(text(params['type']));
					sending(params);
					return Result.ok({});
				}
				const expression = text(params['expression']);
				const request = record(JSON.parse(expression.slice(expression.lastIndexOf(')({') + 2, -1)));
				sent.push(text(request['_tag']));
				shown.push(request);
				await arrive();
				return Result.ok({ result: { type: 'boolean', value: true } });
			},
			pacing,
			() => {},
			overlay
		);
		return { owner, sent, shown };
	}

	async function clickAt(owner: ReturnType<typeof fakeOwner>, x: number, y: number) {
		const operation = owner.operation(1);
		const action: DirectPointerAction = {
			_tag: 'Click',
			target: { x, y },
			button: 'left',
			count: 1,
			modifiers: 0
		};
		(await operation.pointer(action, permit())).unwrap();
		(await operation.release()).unwrap();
	}

	function boxAt(x: number, y: number) {
		const call = vi.fn(async () => Result.ok<JsonValue>({ x, y }));
		return { call, setFiles: async () => Result.ok(), release: async () => Result.ok() };
	}

	it.each(['None', 'Demo'] as const)(
		'sends nothing for the overlay with pointer and edge Off under %s pacing',
		async (pacing) => {
			const { owner, sent } = recording(pacing, NO_OVERLAY);
			await clickAt(owner, 120, 90);
			const target = boxAt(1, 1);
			expect((await owner.reachElement(target, SIGNAL)).isOk()).toBe(true);
			expect(target.call).not.toHaveBeenCalled();
			expect([owner.agentOverlay._tag, owner.concealment._tag]).toEqual(['Unsupported', 'Unsupported']);
			expect(sent).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
		}
	);

	it('waits for the drawn pointer to arrive before it acts, and adds no other pause', async () => {
		const arrival = Promise.withResolvers<void>();
		const { owner, sent, shown } = recording('Demo', { pointer: 'Animated', edge: 'Off' }, () => arrival.promise);
		const clicked = clickAt(owner, 120, 90);
		await sleep(30);
		expect(sent).toEqual(['Show']);
		const released = performance.now();
		arrival.resolve();
		await clicked;
		const afterArrival = performance.now() - released;
		expect(sent).toEqual(['Show', 'mouseMoved', 'mousePressed', 'mouseReleased']);
		expect(afterArrival).toBeLessThan(100);
		expect(shown[0]).toMatchObject({ from: { x: 400, y: 300 }, to: { x: 120, y: 90 }, click: 'Click' });
		expect(Number(shown[0]?.['glideMs'])).toBeGreaterThanOrEqual(120);
		console.log(`animated click: one evaluate, dispatched ${afterArrival.toFixed(1)} ms after the arrival`);
	});

	it('bounds the wait for a pointer that never arrives', async () => {
		const { owner, sent } = recording('None', { pointer: 'Animated', edge: 'Off' }, () => new Promise(() => {}));
		const started = performance.now();
		await clickAt(owner, 120, 90);
		const waited = performance.now() - started;
		expect(sent).toEqual(['Show', 'mouseMoved', 'mousePressed', 'mouseReleased']);
		expect(waited).toBeGreaterThanOrEqual(200);
		expect(waited).toBeLessThan(600);
	});

	it.each([
		['Demo', 110, Infinity],
		['None', 0, 150]
	] as const)('waits out only the %s pacing when the page cannot draw the pointer', async (pacing, least, most) => {
		const failing = fakeOwner(
			async (method) =>
				method === 'Runtime.evaluate' ? Result.err(refusedError('The page is gone.')) : Result.ok({}),
			pacing,
			() => {},
			{ pointer: 'Animated', edge: 'Off' }
		);
		const started = performance.now();
		await clickAt(failing, 120, 90);
		const waited = performance.now() - started;
		expect(waited).toBeGreaterThanOrEqual(least);
		expect(waited).toBeLessThan(most);
	});

	it('sends the page nothing of a wider policy but the two overlay settings', async () => {
		const policy = { pointer: 'Animated', edge: 'Thin', uploadRoots: ['/private/uploads'] } as const;
		const { owner, shown } = recording('None', policy);
		await clickAt(owner, 120, 90);
		expect(shown.map((request) => Object.keys(request).sort())).toEqual([
			['_tag', 'click', 'cover', 'edge', 'from', 'glideMs', 'pointer', 'to']
		]);
	});

	it('draws nothing for a drag move that lands after the write is stopped', async () => {
		const stop = new AbortController();
		const { owner, shown } = recording('None', { pointer: 'Animated', edge: 'Off' }, undefined, (params) => {
			if (params['x'] === 2) {
				stop.abort();
			}
		});
		const moves = [{ x: 2, y: 2 }];
		await owner.operation(1).drag({ x: 1, y: 1 }, moves, permit(targetAt(1), stop.signal));
		expect(shown.map((request) => request['to'])).toEqual([{ x: 1, y: 1 }]);
	});

	it('draws a write target once, from where the pointer was last drawn, and nothing once stopped', async () => {
		const { owner, shown } = recording('None', { pointer: 'Animated', edge: 'Off' });
		expect((await owner.reachElement(boxAt(700, 40), SIGNAL)).isOk()).toBe(true);
		await clickAt(owner, 120, 90);
		expect(shown.map(({ from, to, click }) => [from, to, click])).toEqual([
			[{ x: 400, y: 300 }, { x: 700, y: 40 }, 'Move'],
			[{ x: 700, y: 40 }, { x: 120, y: 90 }, 'Click']
		]);
		const stopped = boxAt(1, 1);
		expect((await owner.reachElement(stopped, AbortSignal.abort())).isErr()).toBe(true);
		await owner.present({ x: 5, y: 5 }, 'Click', AbortSignal.abort());
		expect(stopped.call).not.toHaveBeenCalled();
		expect(shown).toHaveLength(2);
	});

	it('draws the edge without a pointer only for the controller', async () => {
		const { owner, sent } = recording('Demo', { pointer: 'Off', edge: 'Bold' });
		await clickAt(owner, 120, 90);
		expect(sent).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
		sent.length = 0;
		expect.assert(owner.agentOverlay._tag === 'Available');
		(await owner.agentOverlay.operations.show('Shown')).unwrap();
		(await owner.agentOverlay.operations.show('Hidden')).unwrap();
		expect(sent).toEqual(['Show', 'Remove']);
	});

	it('sends one Conceal for overlapping captures and draws hidden until the last one ends', async () => {
		const { owner, sent, shown } = recording('None', { pointer: 'Off', edge: 'Thin' });
		expect.assert(owner.concealment._tag === 'Available' && owner.agentOverlay._tag === 'Available');
		const first = owner.concealment.operations.conceal();
		const second = owner.concealment.operations.conceal();
		(await owner.agentOverlay.operations.show('Shown')).unwrap();
		first.reveal();
		expect(sent).toEqual(['Conceal', 'Show']);
		second.reveal();
		(await owner.agentOverlay.operations.show('Shown')).unwrap();
		expect(sent).toEqual(['Conceal', 'Show', 'Reveal', 'Show']);
		expect(shown.map((request) => request['cover'])).toEqual([undefined, 'Concealed', undefined, 'Visible']);
	});

	it('publishes no glide under None pacing', async () => {
		const steps = await pointerSteps('None', [
			{ _tag: 'Move', x: 35, y: 20, modifiers: 0 },
			{ _tag: 'Click', target: { x: 120, y: 90 }, button: 'left', count: 1, modifiers: 0 }
		]);
		expect(steps.map(({ click, glideMs }) => [click, glideMs])).toEqual([
			['Move', 0],
			['Click', 0]
		]);
	});

	it('keeps one obligation until the up is acknowledged, and attempts every up when one fails', async () => {
		const ack = Promise.withResolvers<void>();
		const ups: string[] = [];
		const owner = fakeOwner(async (_method, params) => {
			if (params['type'] === 'keyUp') {
				ups.push(text(params['key']));
				if (params['key'] === 'Shift') {
					await ack.promise;
					return Result.err(refusedError('up lost'));
				}
			}
			return Result.ok({});
		});
		const operation = owner.operation(1);
		(await operation.keyboard(prepareKeys('Press', 'Control+Shift', 'linux').unwrap(), permit())).unwrap();
		const releasing = operation.release();
		await expect.poll(() => ups).toEqual(['Shift']);
		const blocked = await owner.operation(1).keyboard(prepareKeys('Press', 'Shift', 'linux').unwrap(), permit());
		expect(blocked.isErr() && blocked.error.disposition._tag).toBe('NotApplied');
		ack.resolve();
		const released = await releasing;
		expect(released.isErr() && released.error.failures.length).toBe(1);
		expect(ups).toEqual(['Shift', 'Control']);
	});

	it('sends nothing once the document changed or the signal aborted', async () => {
		let sends = 0;
		let generation = 1;
		const owner = inputOwner(
			{
				send: async () => {
					sends++;
					return Result.ok({});
				},
				platform: 'linux',
				generation: () => documentId(generation),
				viewport: () => VIEWPORT,
				drag: { _tag: 'Protocol' }
			},
			'None',
			NO_OVERLAY,
			() => {}
		);
		const operations = [owner.operation(1), owner.operation(1), owner.operation(1)] as const;
		generation = 2;
		const click = { _tag: 'Click', target: { x: 1, y: 1 }, button: 'left', count: 1, modifiers: 0 } as const;
		const results = [
			await operations[0].pointer(click, permit()),
			await operations[1].keyboard(prepareKeys('Press', 'a', 'linux').unwrap(), permit()),
			await operations[2].drag({ x: 1, y: 1 }, [{ x: 2, y: 2 }], permit())
		];
		expect(results.map((result) => result.isErr() && result.error.disposition._tag)).toEqual([
			'NotApplied',
			'NotApplied',
			'NotApplied'
		]);
		expect(sends).toBe(0);
	});
});

describe('chord splitting', () => {
	it('maps ControlOrMeta to the platform the page reports, not the host platform', () => {
		function names(platform: NodeJS.Platform) {
			return prepareKeys('Press', 'ControlOrMeta+a', platform)
				.unwrap()
				.actions.map((action) => (action._tag === 'Key' ? action.plain.key : action._tag));
		}
		expect(names('linux')).toEqual(['Control', 'a']);
		expect(names('darwin')).toEqual(['Meta', 'a']);
	});
});

describe('keyboard on real Chromium', () => {
	it('dispatches exact keys, codes, locations, repeats and masks, and reconstructs Unicode', () =>
		withPage('<textarea id=a></textarea>', async (page) => {
			await page.evaluate(`document.querySelector('#a').focus(); ${trace(['keydown', 'keyup'])}`);
			(await keyboard(page, 'Press', 'Control+Shift+Numpad1')).unwrap();
			(await keyboard(page, 'Press', 'Shift+Shift')).unwrap();
			expect(await page.evaluate('log.splice(0)')).toEqual([
				'keydown:Control:ControlLeft:17:1:false:false:true:false',
				'keydown:Shift:ShiftLeft:16:1:false:true:true:false',
				'keydown:1:Numpad1:97:3:false:true:true:false',
				'keyup:1:Numpad1:97:3:false:true:true:false',
				'keyup:Shift:ShiftLeft:16:1:false:false:true:false',
				'keyup:Control:ControlLeft:17:1:false:false:false:false',
				'keydown:Shift:ShiftLeft:16:1:false:true:false:false',
				'keydown:Shift:ShiftLeft:16:1:true:true:false:false',
				'keyup:Shift:ShiftLeft:16:1:false:false:false:false'
			]);
			(await keyboard(page, 'Type', 'aZ!\n😀é+b')).unwrap();
			expect(await page.evaluate("document.querySelector('#a').value")).toBe('aZ!\n😀é+b');
			expect(await page.evaluate('log.filter((entry) => entry.startsWith("keydown")).length')).toBe(6);
		}));

	it('applies a held Shift to the next key of the same chord', () =>
		withPage('<input id=a>', async (page) => {
			await page.evaluate("document.querySelector('#a').focus()");
			(await keyboard(page, 'Press', 'Shift+a')).unwrap();
			expect(await page.evaluate("document.querySelector('#a').value")).toBe('A');
		}));
});

describe('pointer on real Chromium', () => {
	const BOXES = `<div id=s draggable=true style="position:fixed;left:0;top:0;width:50px;height:50px">s</div>
		<div id=d style="position:fixed;left:200px;top:0;width:100px;height:100px">d</div>`;

	it('clicks, double clicks and wheels with exact events and positions', () =>
		withPage(BOXES, async (page) => {
			await page.evaluate(trace(['mousedown', 'mouseup', 'dblclick', 'wheel', 'contextmenu']));
			const operation = page.owner.operation(1);
			(
				await operation.pointer(
					{ _tag: 'Click', target: { x: 250, y: 50 }, button: 'left', count: 2, modifiers: 0 },
					permit()
				)
			).unwrap();
			(await operation.release()).unwrap();
			const right = page.owner.operation(1);
			(
				await right.pointer(
					{ _tag: 'Click', target: { x: 250, y: 60 }, button: 'right', count: 1, modifiers: 0 },
					permit()
				)
			).unwrap();
			(await right.release()).unwrap();
			const wheel = page.owner.operation(1);
			(await wheel.pointer({ _tag: 'Wheel', dx: 0, dy: 8, modifiers: 0 }, permit())).unwrap();
			await expect.poll(() => page.evaluate('log.length')).toBe(9);
			expect(await page.evaluate('log')).toEqual([
				'mousedown:250:50:0:1',
				'mouseup:250:50:0:1',
				'mousedown:250:50:0:2',
				'mouseup:250:50:0:2',
				'dblclick:250:50:0:2',
				'mousedown:250:60:2:1',
				'contextmenu:250:60:2:0',
				'mouseup:250:60:2:1',
				'wheel:250:60:0:0'
			]);
		}));

	it('completes a native HTML5 drag and drop and confirms every move', () =>
		withPage(BOXES, async (page) => {
			await page.evaluate(`window.log = [];
				document.querySelector('#s').addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'x'));
				for (const type of ['dragover', 'drop']) document.querySelector('#d').addEventListener(type, (e) => {
					e.preventDefault();
					if (type === 'drop') log.push(e.dataTransfer.getData('text/plain'));
				});`);
			const applied: number[] = [];
			const operation = page.owner.operation(1);
			const moves = [80, 150, 220, 250].map((x) => ({ x, y: 25 }));
			(
				await operation.drag({ x: 25, y: 25 }, moves, {
					...permit(),
					confirmProgress: (count) => applied.push(count)
				})
			).unwrap();
			(await operation.release()).unwrap();
			expect(applied).toEqual([1, 2, 3, 4]);
			await expect.poll(() => page.evaluate('log')).toEqual(['x']);
		}));
});

async function click(page: TestPage, query: { name: string; row?: string }) {
	const found = record(
		await page.evaluate(pageCall('findRef', [{ ...query, name: { _tag: 'Text', text: query.name } }, 2]))
	);
	const publication: DriverPublication = { url: 'data:,', viewport: VIEWPORT, framePublication: 1 };
	const reply = await checkedClickRef(
		page.port,
		page.owner,
		1,
		targetAt(1),
		{
			unit: writeUnitMetadata('click'),
			ref: text(found['ref']),
			epoch: 2,
			resolve: 'Strict',
			expectedPublication: publication
		},
		GATE
	);
	return { tier: found['tier'], reply };
}

function finishes(page: TestPage, kind: 'Release' | 'Block') {
	return page.calls.reduce(
		(count, call) =>
			count +
			(call.method === 'Runtime.evaluate' && JSON.stringify(call.params['expression']).includes(`\\"${kind}\\")`)
				? 1
				: 0),
		0
	);
}

function downs(page: TestPage) {
	return page.calls.reduce((count, call) => count + (call.params['type'] === 'mousePressed' ? 1 : 0), 0);
}

function card(name: string) {
	return `<div><a href="#" role="button" aria-label="View details for ${name}"><span>${name}</span></a><div><button>Add</button></div></div>`;
}

const ROWS = '<ul><li>A <button>Delete</button></li><li>B <button>Delete</button></li></ul>';
const COUNT =
	"window.clicks = []; document.addEventListener('click', (e) => clicks.push(e.target.parentElement.textContent))";

describe('checked ref activation', () => {
	it('activates a direct ref without the row protocol', () =>
		withPage('<button>Press</button>', async (page) => {
			await page.evaluate(COUNT);
			const { tier, reply } = await click(page, { name: 'Press' });
			expect([tier, reply.unwrap(), downs(page)]).toEqual(['Direct', { _tag: 'Activated' }, 1]);
			expect(finishes(page, 'Release')).toBe(0);
			expect(await page.evaluate('clicks.length')).toBe(1);
		}));

	it.each([
		['single frame', ROWS, 1],
		['multi frame', ROWS + '<iframe srcdoc="child"></iframe>', 2]
	])('activates one row on a %s page with one release per frame', (_name, body, frames) =>
		withPage(body, async (page) => {
			await page.evaluate(COUNT);
			const { tier, reply } = await click(page, { name: 'Delete', row: 'B' });
			expect([tier, reply.unwrap(), downs(page)]).toEqual(['RowBound', { _tag: 'Activated' }, 1]);
			expect(finishes(page, 'Release')).toBe(frames);
			const registrations: (string | undefined)[] = [];
			for (const call of page.calls) {
				if (call.method.endsWith('ScriptToEvaluateOnNewDocument')) {
					registrations.push(call.method.split('.')[1]);
				}
			}
			expect(registrations).toEqual(
				frames > 1 ? ['addScriptToEvaluateOnNewDocument', 'removeScriptToEvaluateOnNewDocument'] : []
			);
			expect(await page.evaluate('clicks')).toEqual(['B Delete']);
		})
	);

	it('confirms a row click inside a child frame whose initial window was reused, and traps a changed row', () =>
		withPage(`<iframe srcdoc="${ROWS}" width=400></iframe>`, async (page) => {
			const child = page.port.frames()[1]!;
			(
				await child.evaluate(
					"window.clicks = 0; document.querySelectorAll('button')[1].addEventListener('click', () => clicks++)"
				)
			).unwrap();
			const { reply } = await click(page, { name: 'Delete', row: 'B' });
			expect([reply.unwrap(), (await child.evaluate('clicks')).unwrap()]).toEqual([{ _tag: 'Activated' }, 1]);
			(
				await child.evaluate(`document.querySelectorAll('button')[1].addEventListener('pointerdown', (event) => {
				event.target.previousSibling.textContent = 'C ';
			})`)
			).unwrap();
			const changed = await click(page, { name: 'Delete', row: 'B' });
			expect([changed.reply.unwrap(), (await child.evaluate('clicks')).unwrap()]).toEqual([
				{ _tag: 'OutcomeUnknown' },
				1
			]);
		}));

	it('matches a row by text inside another control of the card, as a role=button name link', () =>
		withPage(card('A') + card('B'), async (page) => {
			await page.evaluate(
				"window.clicks = []; document.addEventListener('click', (e) => clicks.push(e.target.closest('div').parentElement.textContent))"
			);
			const digest = record(
				await page.evaluate(
					pageCall('pageDigest', [null, { _tag: 'Sample', epoch: 1, sample: 1, acceptedSample: 0 }, true])
				)
			);
			expect(digest['refs']).toContainEqual(expect.objectContaining({ name: 'Add', row: '' }));
			expect(digest['refs']).not.toContainEqual(expect.objectContaining({ name: 'Add', row: 'B' }));
			const { tier, reply } = await click(page, { name: 'Add', row: 'B' });
			expect([tier, reply.unwrap()]).toEqual(['RowBound', { _tag: 'Activated' }]);
			expect(await page.evaluate('clicks')).toEqual(['BAdd']);
		}));

	it('sends no down when the hovered row redraws, and releases once', () =>
		withPage(ROWS, async (page) => {
			await page.evaluate(`const button = document.querySelectorAll('button')[1];
				button.addEventListener('pointerenter', () => button.replaceWith(button.cloneNode(true)), { once: true })`);
			const { reply } = await click(page, { name: 'Delete', row: 'B' });
			expect(reply.unwrap()).toEqual({ _tag: 'BlockedBeforeInput', reason: 'StaleOrChanged' });
			expect([downs(page), finishes(page, 'Release')]).toEqual([0, 1]);
		}));
});

const FORM = `<input id=t><input id=c><input id=d type=date><select id=s><option>One</option><option>Two</option></select>`;
const lease = { leaseId: 1, contextId: 'main' };

function selector(id: string, value: string) {
	return { target: { _tag: 'Selector', selector: id } as const, value };
}

async function prepareForm(page: TestPage, fields: Parameters<ReturnType<typeof formOwner>['prepareForm']>[1]) {
	const forms = formOwner(page.port, lease);
	const form = (await forms.prepareForm('Strict', fields, SIGNAL)).map(function filled(prepared) {
		assert(prepared._tag === 'Fields');
		return prepared;
	});
	return { forms, form };
}

const DETACHED_UPLOAD = `<button style="position:fixed;left:0;top:0;width:200px;height:40px" onclick="const input = document.createElement('input'); input.type = 'file'; input.onchange = () => { document.body.dataset.uploaded = [...input.files].map((f) => f.name + ':' + f.size).join(); }; input.click()">Upload</button>`;

describe('forms and files', () => {
	it('fills controlled text, clears with Delete, sets a date and selects an option with their events', () =>
		withPage(FORM, async (page) => {
			await page.evaluate(`window.log = []; document.querySelector('#c').value = 'old';
				for (const type of ['input', 'change']) document.addEventListener(type, (e) =>
					log.push([type, e.target.id, e.inputType ?? ''].join(':')), true)`);
			const { forms, form } = await prepareForm(page, [
				selector('#t', 'héllo'),
				selector('#c', ''),
				selector('#d', '2026-10-17'),
				selector('#s', 'tw')
			]);
			const prepared = form.unwrap();
			for (const field of prepared.fields) {
				(await forms.fill(field, SIGNAL)).unwrap();
			}
			expect(await page.evaluate("['#t','#c','#d','#s'].map((id) => document.querySelector(id).value)")).toEqual([
				'héllo',
				'',
				'2026-10-17',
				'Two'
			]);
			const log = await page.evaluate('log');
			expect(log).toContain('input:t:insertText');
			expect(log).toContain('input:c:deleteContentBackward');
			expect(log).toContain('change:d:');
			expect(log).toContain('change:s:');
			(await prepared.dispose()).unwrap();
			const stale = await forms.fill(prepared.fields[0]!, SIGNAL);
			expect(stale.isErr() && stale.error.disposition._tag).toBe('NotApplied');
		}));

	it('writes nothing when a box is missing, and never into a replacement of a redrawn box', () =>
		withPage(FORM, async (page) => {
			const missing = await prepareForm(page, [selector('#t', 'x'), selector('#nope', 'y')]);
			expect(missing.form.isErr()).toBe(true);
			expect(await page.evaluate("document.querySelector('#t').value")).toBe('');
			const { forms, form } = await prepareForm(page, [selector('#t', 'a'), selector('#c', 'secret')]);
			const fields = form.unwrap().fields;
			(await forms.fill(fields[0]!, SIGNAL)).unwrap();
			await page.evaluate("const c = document.querySelector('#c'); c.replaceWith(c.cloneNode(true))");
			const gone = await forms.fill(fields[1]!, SIGNAL);
			expect(gone.isErr() && [gone.error.disposition._tag, gone.error.cause.message]).toEqual([
				'NotApplied',
				'Box 2 of 2 is gone because the page redrew it; the 1 before it is filled. Observe again.'
			]);
			expect(await page.evaluate("document.querySelector('#c').value")).toBe('');
		}));

	it('names the redrawn box and how many boxes before it are filled', () =>
		withPage('<input id=a><input id=b><input id=c>', async (page) => {
			const { forms, form } = await prepareForm(page, [
				selector('#a', '1'),
				selector('#b', '2'),
				selector('#c', '3')
			]);
			const fields = form.unwrap().fields;
			await page.evaluate("document.querySelector('#c').remove()");
			(await forms.fill(fields[0]!, SIGNAL)).unwrap();
			(await forms.fill(fields[1]!, SIGNAL)).unwrap();
			const gone = await forms.fill(fields[2]!, SIGNAL);
			expect(gone.isErr() && gone.error.cause.message).toBe(
				'Box 3 of 3 is gone because the page redrew it; the 2 before it are filled. Observe again.'
			);
		}));

	it.each([
		['a disabled option', '<select id=s><option>One</option><option disabled>Two</option></select>', 'options[1]'],
		[
			'a disabled option group',
			'<select id=s><option>One</option><optgroup disabled label=g><option>Two</option></optgroup></select>',
			'querySelector("optgroup")'
		],
		[
			'an aria-disabled option',
			'<select id=s><option>One</option><option aria-disabled=true>Two</option></select>',
			'options[1]'
		],
		['a disabled list', '<select id=s disabled><option>One</option><option>Two</option></select>', '']
	])('waits for %s to enable, then selects it once', (_name, markup, node) =>
		withPage(markup, async (page) => {
			const target = "document.querySelector('#s')" + (node === '' ? '' : '.' + node);
			await page.evaluate(`window.events = [];
				for (const type of ['input', 'change']) document.addEventListener(type, () => events.push(type));
				setTimeout(() => {
					const node = ${target};
					node.removeAttribute('disabled');
					node.removeAttribute('aria-disabled');
				}, 400)`);
			const { forms, form } = await prepareForm(page, [selector('#s', 'Two')]);
			const started = performance.now();
			(await forms.fill(form.unwrap().fields[0]!, SIGNAL)).unwrap();
			const waited = performance.now() - started;
			console.log(`option wait (${_name}): ${Math.round(waited)} ms`);
			expect(waited).toBeGreaterThan(250);
			expect(await page.evaluate("[document.querySelector('#s').value, events]")).toEqual([
				'Two',
				['input', 'change']
			]);
		})
	);

	it('stops waiting for a disabled option when the write is stopped, and selects nothing later', () =>
		withPage('<select id=s><option>One</option><option disabled>Two</option></select>', async (page) => {
			const { forms, form } = await prepareForm(page, [selector('#s', 'Two')]);
			const stop = new AbortController();
			const filling = forms.fill(form.unwrap().fields[0]!, stop.signal);
			await sleep(250);
			stop.abort();
			const filled = await filling;
			expect(filled.isErr() && [filled.error.disposition._tag, filled.error.cause.message]).toEqual([
				'NotApplied',
				'The physical input was stopped.'
			]);
			await page.evaluate("document.querySelector('#s').options[1].disabled = false");
			await sleep(250);
			expect(await page.evaluate("document.querySelector('#s').value")).toBe('One');
		}));

	it('gives up on a disabled option at the Playwright deadline', () =>
		withPage('<select id=s><option>One</option><option disabled>Two</option></select>', async (page) => {
			const { forms, form } = await prepareForm(page, [selector('#s', 'Two')]);
			const real = performance.now.bind(performance);
			let skew = 0;
			const clock = vi.spyOn(performance, 'now').mockImplementation(() => real() + skew);
			onTestFinished(() => clock.mockRestore());
			const sends = page.calls.length;
			const filling = forms.fill(form.unwrap().fields[0]!, SIGNAL);
			await sleep(250);
			skew = 30_000;
			const filled = await filling;
			expect(filled.isErr() && [filled.error.disposition._tag, filled.error.cause.message]).toEqual([
				'NotApplied',
				'elementHandle.selectOption: Timeout 30000ms exceeded.'
			]);
			expect(page.calls.length - sends).toBeGreaterThan(1);
		}));

	it('presses the keys before an unknown one, names it and releases them', () =>
		withPage('<input autofocus>', async (page) => {
			await page.evaluate(`window.log = [];
				for (const type of ['keydown', 'keyup']) addEventListener(type, (e) => log.push(type + ':' + e.key), true)`);
			const operation = page.owner.operation(1);
			const pressed = await operation.keyboard(prepareKeys('Press', 'Control+Bogus', 'linux').unwrap(), permit());
			expect(pressed.isErr() && pressed.error.cause.message).toBe('Unknown key: "Bogus"');
			(await operation.release()).unwrap();
			expect(await page.evaluate('log')).toEqual(['keydown:Control', 'keyup:Control']);
			const alone = prepareKeys('Press', 'Bogus', 'linux');
			expect(alone.isErr() && alone.error.message).toBe('Unknown key: "Bogus"');
		}));

	it('inserts nothing into a successor that steals focus', () =>
		withPage(FORM, async (page) => {
			await page.evaluate(
				"document.querySelector('#t').addEventListener('focus', () => document.querySelector('#c').focus())"
			);
			const { forms, form } = await prepareForm(page, [selector('#t', 'secret')]);
			const filled = await forms.fill(form.unwrap().fields[0]!, SIGNAL);
			expect(filled.isErr() && filled.error.disposition._tag).toBe('NotApplied');
			expect(await page.evaluate("[...document.querySelectorAll('input')].map((i) => i.value)")).toEqual([
				'',
				'',
				''
			]);
		}));

	it.each([
		['a controlled input that puts its value back', '<input id=t value=old oninput="this.value = \'old\'">', 'new'],
		['a controlled input that refuses a clear', '<input id=t value=old oninput="this.value = \'old\'">', ''],
		[
			'an editor holding only a fixed block',
			'<div id=t contenteditable><div contenteditable=false>old</div></div>',
			'new'
		]
	])('refuses a fill that %s rejects', (_name, markup, value) =>
		withPage(markup, async (page) => {
			const { forms, form } = await prepareForm(page, [selector('#t', value)]);
			const filled = await forms.fill(form.unwrap().fields[0]!, SIGNAL);
			expect(filled.isErr() && [filled.error.disposition._tag, filled.error.cause.message]).toEqual([
				'NotApplied',
				'The text box did not take the text and holds what it held before. Observe again.'
			]);
			expect(
				await page.evaluate("document.querySelector('#t').value ?? document.querySelector('#t').textContent")
			).toBe('old');
		})
	);

	it.each([
		['the same text again', '<input id=t value=hello>', 'hello', 'hello'],
		['an empty box cleared', '<input id=t>', '', ''],
		['a padded address again', '<input id=t type=email value=a@b.co>', ' a@b.co ', 'a@b.co'],
		['Windows line ends again', '<textarea id=t>a\nb</textarea>', 'a\r\nb', 'a\nb'],
		['a box that changes the case', '<input id=t oninput="this.value = this.value.toUpperCase()">', 'ab', 'AB']
	])('fills %s', (_name, markup, value, held) =>
		withPage(markup, async (page) => {
			const { forms, form } = await prepareForm(page, [selector('#t', value)]);
			(await forms.fill(form.unwrap().fields[0]!, SIGNAL)).unwrap();
			expect(await page.evaluate("document.querySelector('#t').value")).toBe(held);
		})
	);

	it('writes nothing into a date box that redraws itself on focus', () =>
		withPage('<input id=t type=date onfocus="this.replaceWith(this.cloneNode())">', async (page) => {
			const { forms, form } = await prepareForm(page, [selector('#t', '2026-10-17')]);
			const filled = await forms.fill(form.unwrap().fields[0]!, SIGNAL);
			expect(filled.isErr() && [filled.error.disposition._tag, filled.error.cause.message]).toEqual([
				'NotApplied',
				'Box 1 of 1 is gone because the page redrew it; no box is filled. Observe again.'
			]);
			expect(await page.evaluate("document.querySelector('#t').value")).toBe('');
		}));

	it.each(['LocalPaths', 'TransferredBytes'] as const)(
		'sets a file box from %s with the original name',
		async (transport) => {
			const directory = await mkdtemp(join(tmpdir(), 'input-upload-'));
			const stagedPath = join(directory, 'manifest.csv');
			await writeFile(stagedPath, 'a,b');
			const file = { name: 'manifest.csv', mimeType: 'text/csv', byteCount: 3 };
			try {
				await withPage('<input type=file style="position:fixed;left:0;top:0">', async (page) => {
					const forms = formOwner(page.port, lease);
					const upload = (
						await forms.prepareUploadTarget({ x: 20, y: 10 }, NONE, () => unexpected())
					).unwrap();
					if (upload._tag !== 'Direct') {
						unexpected();
					}
					expect(upload.multiplicity).toBe('Single');
					const bound = forms.bound(upload.element).unwrap();
					(
						await assignFiles(
							bound,
							transport === 'LocalPaths'
								? { _tag: 'LocalPaths', files: [{ ...file, stagedPath }] }
								: { _tag: 'TransferredBytes', files: [{ ...file, bytes: Buffer.from('a,b') }] },
							'refused',
							'Connected'
						)
					).unwrap();
					expect(
						await page.evaluate(
							"Promise.all([...document.querySelector('input').files].map(async (f) => [f.name, await f.text()]))"
						)
					).toEqual([['manifest.csv', 'a,b']]);
					(await upload.element.release()).unwrap();
				});
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	function armedChooser(page: TestPage, uploadTransport: ChooserHost['uploadTransport']) {
		const sessionId = page.route._tag === 'Target' ? page.route.sessionId : unexpected();
		let opened = 0;
		const listeners: ((params: JsonRecord) => void)[] = [];
		connection.subscribeTargetEvents(sessionId, (method, params) => {
			if (method === 'Page.fileChooserOpened') {
				opened++;
				emit(params);
			}
		});
		function emit(params: JsonRecord) {
			for (const listener of listeners) {
				listener(params);
			}
		}
		const route: ChooserRoute = {
			send: page.send,
			isOpen: () => true,
			detached: new Promise(() => {}),
			onFileChooser: (listener) => {
				listeners.push(listener);
			}
		};
		const finalizers: Parameters<ChooserHost['defer']>[1][] = [];
		const chooser = chooserOwner(
			{
				subscribeRoutes(listener) {
					listener(route);
					return () => {};
				},
				visitRoutes: (visit) => visit(route),
				generation: () => documentId(1),
				uploadTransport,
				defer: (_step, finalizer) => finalizers.push(finalizer)
			},
			{ _tag: 'Standalone' }
		);
		const { operations } = chooser.feature(1, fixtureDocument().generation, () => Result.ok());
		const offers: Parameters<Parameters<typeof operations.subscribe>[0]>[0][] = [];
		operations.subscribe((value) => offers.push(value));
		function click() {
			return page.owner
				.operation(1)
				.pointer({ _tag: 'Click', target: { x: 20, y: 10 }, button: 'left', count: 1, modifiers: 0 }, permit());
		}
		return { operations, offers, finalizers, click, emit, opened: () => opened };
	}

	it('offers an armed chooser once, applies to it, and offers nothing once disarmed', () =>
		withPage('<input type=file accept=".csv" style="position:fixed;left:0;top:0;width:200px">', async (page) => {
			const chooser = armedChooser(page, { _tag: 'LocalPath' });
			(await chooser.operations.intercept('On')).unwrap();
			(await chooser.click()).unwrap();
			await expect.poll(() => chooser.offers.length).toBe(1);
			const offer = chooser.offers[0]!;
			expect([offer.accept, offer.multiplicity]).toEqual(['.csv', 'Single']);
			const file = { name: 'manifest.csv', mimeType: 'text/csv', byteCount: 3, bytes: Buffer.from('a,b') };
			const tooMany = await offer.apply({ _tag: 'TransferredBytes', files: [file, file] }, permit());
			expect(tooMany.isErr() && tooMany.error.disposition._tag).toBe('NotApplied');
			(await offer.apply({ _tag: 'TransferredBytes', files: [file] }, permit())).unwrap();
			expect(await page.evaluate("[...document.querySelector('input').files].map((f) => f.name)")).toEqual([
				'manifest.csv'
			]);
			(await chooser.operations.intercept('Off')).unwrap();
			const stale = await offer.apply({ _tag: 'TransferredBytes', files: [file] }, permit());
			expect(stale.isErr() && stale.error.disposition._tag).toBe('NotApplied');
			expect([chooser.opened(), chooser.offers.length]).toEqual([1, 1]);
			await Promise.all(chooser.finalizers.map((finalizer) => finalizer()));
		}));

	it('refuses local paths on a host that transfers only bytes, with no send to the page', () =>
		withPage('<input type=file style="position:fixed;left:0;top:0;width:200px">', async (page) => {
			const chooser = armedChooser(page, { _tag: 'DataTransfer' });
			(await chooser.operations.intercept('On')).unwrap();
			(await chooser.click()).unwrap();
			await expect.poll(() => chooser.offers.length).toBe(1);
			const sends = page.calls.length;
			const local = await chooser.offers[0]!.apply(
				{
					_tag: 'LocalPaths',
					files: [{ name: 'manifest.csv', mimeType: 'text/csv', byteCount: 3, stagedPath: '/never/sent.csv' }]
				},
				permit()
			);
			expect(local.isErr() && [local.error.disposition._tag, local.error.cause._tag]).toEqual([
				'NotApplied',
				'UnsupportedCapability'
			]);
			expect(page.calls.length).toBe(sends);
			expect(await page.evaluate("document.querySelector('input').files.length")).toBe(0);
			await Promise.all(chooser.finalizers.map((finalizer) => finalizer()));
		}));

	it('applies nothing to a chooser that reports no backend node', () =>
		withPage('', async (page) => {
			const chooser = armedChooser(page, { _tag: 'LocalPath' });
			(await chooser.operations.intercept('On')).unwrap();
			chooser.emit({ mode: 'selectMultiple' });
			await expect.poll(() => chooser.offers.length).toBe(1);
			const sends = page.calls.length;
			const result = await chooser.offers[0]!.apply({ _tag: 'LocalPaths', files: [] }, permit());
			expect(result.isErr() && result.error.disposition._tag).toBe('NotApplied');
			expect(page.calls.length).toBe(sends);
		}));

	it.each(['LocalPaths', 'TransferredBytes'] as const)(
		'applies a %s chooser opened by a file input that is detached when it opens',
		async (transport) => {
			const directory = await mkdtemp(join(tmpdir(), 'input-detached-'));
			const stagedPath = join(directory, 'manifest.csv');
			await writeFile(stagedPath, 'a,b');
			const file = { name: 'manifest.csv', mimeType: 'text/csv', byteCount: 3 };
			try {
				await withPage(DETACHED_UPLOAD, async (page) => {
					const chooser = armedChooser(page, { _tag: 'LocalPath' });
					(await chooser.operations.intercept('On')).unwrap();
					(await chooser.click()).unwrap();
					await expect.poll(() => chooser.offers.length).toBe(1);
					const files: AuthorizedUploadFiles =
						transport === 'LocalPaths'
							? { _tag: 'LocalPaths', files: [{ ...file, stagedPath }] }
							: { _tag: 'TransferredBytes', files: [{ ...file, bytes: Buffer.from('a,b') }] };
					(await chooser.offers[0]!.apply(files, permit())).unwrap();
					expect(await page.evaluate('document.body.dataset.uploaded')).toBe('manifest.csv:3');
					(await chooser.operations.intercept('Off')).unwrap();
					await Promise.all(chooser.finalizers.map((finalizer) => finalizer()));
				});
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	);
});

describe('redrawn boxes and refused local paths', () => {
	it('refuses a text box whose iframe was removed after preparation, with the redraw message', () =>
		withPage('<iframe srcdoc="<input id=t>" width=300 height=100></iframe>', async (page) => {
			const { forms, form } = await prepareForm(page, [
				{ target: { _tag: 'Point', x: 30, y: 25 }, value: 'secret' }
			]);
			const [field] = form.unwrap().fields;
			await page.evaluate("document.querySelector('iframe').remove()");
			const sends = page.calls.length;
			const filled = await forms.fill(field!, SIGNAL);
			expect(filled.isErr() && [filled.error.disposition._tag, filled.error.cause.message]).toEqual([
				'NotApplied',
				'Box 1 of 1 is gone because the page redrew it; no box is filled. Observe again.'
			]);
			expect(page.calls.length - sends).toBe(1);
		}));

	it('refuses an upload box whose iframe was removed after preparation, with no file write', () =>
		withPage('<iframe srcdoc="<input type=file>" width=300 height=100></iframe>', async (page) => {
			const forms = formOwner(page.port, lease);
			const upload = (await forms.prepareUploadTarget({ x: 30, y: 25 }, NONE, () => unexpected())).unwrap();
			if (upload._tag !== 'Direct') {
				unexpected();
			}
			await page.evaluate("document.querySelector('iframe').remove()");
			const refused = await assignFiles(
				forms.bound(upload.element).unwrap(),
				{
					_tag: 'TransferredBytes',
					files: [{ name: 'a.csv', mimeType: 'text/csv', byteCount: 3, bytes: Buffer.from('a,b') }]
				},
				'The file box is closed.',
				'Connected'
			);
			expect(refused.isErr() && refused.error.disposition._tag).toBe('NotApplied');
		}));

	it.each([
		['disabled', "document.querySelector('input').disabled = true", 1],
		['detached', "document.querySelector('input').remove()", 1],
		['single-select', '', 2]
	])('refuses local paths to a %s file box before any file write', (_name, mutation, count) =>
		withPage('<input type=file>', async (page) => {
			const directory = await mkdtemp(join(tmpdir(), 'input-local-'));
			try {
				const files = await Promise.all(
					Array.from({ length: count }, async (_, index) => {
						const name = index === 0 ? 'one.csv' : 'two.csv';
						const stagedPath = join(directory, name);
						await writeFile(stagedPath, 'a,b');
						return { name, mimeType: 'text/csv', byteCount: 3, stagedPath };
					})
				);
				const forms = formOwner(page.port, lease);
				const upload = (await forms.prepareUploadTarget({ x: 10, y: 10 }, NONE, () => unexpected())).unwrap();
				if (upload._tag !== 'Direct') {
					unexpected();
				}
				if (mutation !== '') {
					await page.evaluate(mutation);
				}
				const refused = await assignFiles(
					forms.bound(upload.element).unwrap(),
					{ _tag: 'LocalPaths', files },
					'The file box is closed.',
					'Connected'
				);
				expect(refused.isErr() && refused.error.disposition._tag).toBe('NotApplied');
				expect(page.calls.filter((call) => call.method === 'DOM.setFileInputFiles')).toEqual([]);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		})
	);
});

describe('navigating writes on real Chromium', () => {
	let next = '';
	beforeAll(async () => {
		const server = createServer((_request, response) => {
			setTimeout(() => response.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>next</p>'), 300);
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const address = server.address();
		if (address === null || isString(address)) {
			unexpected();
		}
		next = `http://127.0.0.1:${address.port}/next`;
		return () => {
			server.closeAllConnections();
			server.close();
		};
	});

	it('completes a Direct click that navigates, with no cleanup failure', () =>
		withPage(`<button onclick="location.assign('${next}')">Go</button>`, async (page) => {
			const { tier, reply } = await click(page, { name: 'Go' });
			expect([tier, reply.unwrap()]).toEqual(['Direct', { _tag: 'Activated' }]);
		}));

	it('completes a RowBound click that navigates, with no cleanup failure', () =>
		withPage(ROWS.replaceAll('<button>', `<button onclick="location.assign('${next}')">`), async (page) => {
			const { tier, reply } = await click(page, { name: 'Delete', row: 'B' });
			expect([tier, reply.unwrap()]).toEqual(['RowBound', { _tag: 'OutcomeUnknown' }]);
		}));

	it('completes a form submit that navigates, then disposes its retained field without cleanup failure', () =>
		withPage(`<form action="${next}"><input id=t></form>`, async (page) => {
			const { forms, form } = await prepareForm(page, [selector('#t', 'x')]);
			const prepared = form.unwrap();
			(await forms.fill(prepared.fields[0]!, SIGNAL)).unwrap();
			const navigating = Promise.withResolvers<void>();
			const sessionId = page.route._tag === 'Target' ? page.route.sessionId : unexpected();
			const unsubscribe = connection.subscribeTargetEvents(sessionId, (method) => {
				if (method === 'Page.frameStartedNavigating') {
					navigating.resolve();
				}
			});
			try {
				await page.evaluate("document.querySelector('form').submit()");
				await navigating.promise;
				(await prepared.dispose()).unwrap();
			} finally {
				unsubscribe();
			}
		}));
});

describe('file chooser interception commands', () => {
	function recordedChooser(view: ViewPolicy, replies: Result<unknown, DriverError>[] = []) {
		const sent: JsonRecord[] = [];
		const route: ChooserRoute = {
			send: async (_method, params) => {
				sent.push(params);
				return (replies.shift() ?? Result.ok({})).map(() => ({}));
			},
			isOpen: () => true,
			detached: new Promise(() => {}),
			onFileChooser: () => {}
		};
		const chooser = chooserOwner(
			{
				subscribeRoutes(listener) {
					listener(route);
					return () => {};
				},
				visitRoutes: (visit) => visit(route),
				generation: () => documentId(1),
				uploadTransport: { _tag: 'LocalPath' },
				defer: () => {}
			},
			view
		);
		return { sent, operations: chooser.feature(1, fixtureDocument().generation, () => Result.ok()).operations };
	}

	it('asks again after an enable that failed', async () => {
		const { sent, operations } = recordedChooser({ _tag: 'Standalone' }, [Result.err(refusedError('held'))]);
		expect((await operations.intercept('On')).isErr()).toBe(true);
		expect((await operations.intercept('On')).isOk()).toBe(true);
		expect(sent).toEqual([{ enabled: true }, { enabled: true }]);
	});

	it('sets a watched view once per route, whoever steers', async () => {
		const { sent, operations } = recordedChooser({ _tag: 'Streamed', site: 'Web' });
		for (const request of ['On', 'Off', 'On', 'Off'] as const) {
			(await operations.intercept(request)).unwrap();
		}
		expect(sent).toEqual([{ enabled: true }]);
	});
});
