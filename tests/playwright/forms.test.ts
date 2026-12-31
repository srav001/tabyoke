import { setTimeout as delay } from 'node:timers/promises';

import type { Browser, ElementHandle, Page } from 'playwright-core';
import { assert, beforeAll, expect, it } from 'vite-plus/test';

import type { PreparedFormField } from '../../src/core/commands.ts';
import type { BrowserSession } from '../../src/core/control.ts';
import type { WriteTarget } from '../../src/core/driver.ts';
import { extractCleanupFailure } from '../../src/core/errors.ts';
import { playwrightDriverSource } from '../../src/playwright/index.ts';
import { createSession } from '../../src/session.ts';
import { unexpected } from '../fixtures/core.ts';
import {
	acquire,
	captureSelector,
	FIXTURE_SIGNAL,
	perform,
	startFixtureServer,
	launchFixtureChromium,
	writeTarget
} from '../fixtures/playwright.ts';

let browser: Browser;
let fixture: Awaited<ReturnType<typeof startFixtureServer>>;

beforeAll(async () => {
	fixture = await startFixtureServer((_request, response) => {
		response.setHeader('Content-Type', 'text/html');
		response.end(`<!doctype html>
			<input id="number" type="number" value="25" style="position:absolute;top:0;left:0">
			<input id="next" value="unfilled" style="position:absolute;top:0;left:200px">
			<input id="checkbox" type="checkbox">
			<input id="file" type="file">
			<input id="locked" value="locked" readonly>
			<input id="range" type="range" min="10" max="1000" step="2" value="10">
			<input id="date" type="date" min="2026-01-01" max="2026-12-31" value="2026-01-01">
			<input id="color" type="color" value="#000000">
			<input id="datetime" type="datetime-local">
			<select id="frozen" readonly><option>A</option><option>B</option></select>
			<select id="option"><option>A</option><option disabled>B</option>
				<optgroup disabled label="Disabled"><option>C</option><option value="duplicate">D</option></optgroup>
				<optgroup label="Enabled"><option value="duplicate">Eligible</option></optgroup>
			</select>`);
	});
	try {
		browser = await launchFixtureChromium();
	} catch (error) {
		await fixture.close();
		throw error;
	}
	return async function closeFixture() {
		try {
			await browser.close();
		} finally {
			await fixture.close();
		}
	};
});

async function withDocument(run: (page: Page, target: WriteTarget) => Promise<void>) {
	const adapter = await acquire({ _tag: 'Browser', browser });
	try {
		const page = browser.contexts().at(-1)!.pages()[0]!;
		await page.goto(fixture.url);
		await run(page, await writeTarget(adapter));
	} finally {
		(await adapter.close()).unwrap();
	}
}

async function fill(target: WriteTarget, selector: string, value: string) {
	const { driver } = target.lease;
	const prepared = (await driver.prepareForm(target, 'Strict', [field(selector, value)], FIXTURE_SIGNAL)).unwrap();
	assert(prepared._tag === 'Fields');
	try {
		return await perform(
			(
				await driver.prepareMutation(target, { _tag: 'Field', field: prepared.fields[0]! }, FIXTURE_SIGNAL)
			).unwrap()
		);
	} finally {
		(await prepared.dispose()).unwrap();
	}
}

async function withSession(run: (page: Page, session: BrowserSession) => Promise<void>) {
	const session = (
		await createSession({
			source: playwrightDriverSource({ target: { _tag: 'Browser', browser } }),
			defaultScreenshot: 'None'
		})
	).unwrap();
	try {
		(await session.host.visit({ _tag: 'Explicit', url: fixture.url })).unwrap();
		(
			await session.host.drive({
				_tag: 'Activate',
				turn: { session: 'form', order: 1 },
				attribution: { _tag: 'Shared' }
			})
		).unwrap();
		await run(browser.contexts().at(-1)!.pages()[0]!, session);
	} finally {
		await session.close();
	}
}

function field(selector: string, value: string): PreparedFormField {
	return { target: { _tag: 'Selector', selector }, value };
}

async function formTrace(page: Page) {
	return page.evaluateHandle(() => {
		const events: string[] = [];
		for (const type of ['focusin', 'input', 'change']) {
			document.addEventListener(type, () => events.push(type));
		}
		return events;
	});
}

const NUMBER_REFUSAL = 'Cannot type text into input[type=number]';
const ISO_REFUSAL = 'A date or time box takes its ISO value, such as 2026-10-17, 14:30 or 2026-10-17T14:30.';
const TYPE_REFUSAL = 'Input of type "checkbox" cannot be filled';
const FILE_REFUSAL = 'Input of type "file" cannot be filled';
const GONE_REFUSAL = 'The text box is gone because the page redrew it. Observe again.';

it.each([
	['#number', 'abc', '25', NUMBER_REFUSAL],
	['#checkbox', 'abc', 'on', TYPE_REFUSAL],
	['#file', 'abc', '', FILE_REFUSAL],
	['#locked', 'abc', 'locked', GONE_REFUSAL],
	['#date', 'tomorrow', '2026-01-01', ISO_REFUSAL],
	['#option', 'Z', 'A', 'The list has no option "Z". Its options: A, B, C, D, Eligible.']
])('refuses %s = %s without changing the field or dispatching events', async (selector, value, original, message) => {
	await withDocument(async (page, target) => {
		const trace = await formTrace(page);
		try {
			const reply = await fill(target, selector, value);
			expect(reply.isErr() && reply.error.disposition._tag).toBe('NotApplied');
			expect(reply.isErr() && reply.error.cause.message).toBe(message);
			expect(await page.locator(selector).inputValue()).toBe(original);
			expect(await trace.jsonValue()).toEqual([]);
		} finally {
			await trace.dispose();
		}
	});
});

it.each([
	['B', 'option:nth-child(2)'],
	['C', 'optgroup[label=Disabled]'],
	['duplicate', 'optgroup[label=Disabled]']
])('waits for the disabled option %s to enable, then selects it', async (value, disabled) => {
	await withDocument(async (page, target) => {
		const trace = await formTrace(page);
		try {
			await page.evaluate((selector) => {
				setTimeout(() => document.querySelector(`#option ${selector}`)!.removeAttribute('disabled'), 300);
			}, disabled);
			const started = performance.now();
			(await fill(target, '#option', value)).unwrap();
			expect(performance.now() - started).toBeGreaterThan(200);
			expect(await page.locator('#option').inputValue()).toBe(value);
			expect(await trace.jsonValue()).toEqual(['input', 'change']);
		} finally {
			await trace.dispose();
		}
	});
});

it.each([
	['#range', '300', '300'],
	['#range', '301', '302'],
	['#range', '5', '10'],
	['#color', '#FF00AA', '#ff00aa'],
	['#datetime', '2026-10-17T14:30:00', '2026-10-17T14:30'],
	['#frozen', 'B', 'B'],
	['#option', 'Eligible', 'duplicate'],
	['#number', '-3.25', '-3.25'],
	['#number', '', ''],
	['#date', '2026-03-04', '2026-03-04'],
	['#date', '2027-01-01', '2027-01-01']
])('fills %s with %s using the retained element', async (selector, value, expected) => {
	await withDocument(async (page, target) => {
		(await fill(target, selector, value)).unwrap();
		expect(await page.locator(selector).inputValue()).toBe(expected);
		if (selector === '#option') {
			expect(await page.locator('#option option:checked').textContent()).toBe('Eligible');
		}
	});
});

it.each([
	['InitiallyNumeric', 'Refused', []],
	['ChangedOnFocus', 'Refused', ['focusin']],
	['ChangedOnSelect', 'Refused', ['focusin']],
	['UnchangedOnFocus', 'Filled', ['focusin', 'input', 'change', 'focusin', 'input']]
] as const)('public multi-field fill: %s', async (scenario, expected, events) => {
	await withSession(async (page, session) => {
		await page.locator('#number').evaluate((field, scenario) => {
			if (!(field instanceof HTMLInputElement) || scenario === 'InitiallyNumeric') {
				return;
			}
			field.type = 'text';
			if (scenario === 'ChangedOnSelect') {
				const select = field.select.bind(field);
				field.select = function selectThenChangeType() {
					select();
					field.type = 'number';
				};
			} else {
				field.addEventListener('focus', () => {
					if (scenario === 'ChangedOnFocus') {
						field.type = 'number';
					}
				});
			}
		}, scenario);
		const trace = await formTrace(page);
		const result = await session.act(
			{
				steps: [
					{
						action: 'fill',
						fields: [
							{ x: 35, y: 10, text: 'abc' },
							{ x: 225, y: 10, text: 'never' }
						]
					}
				]
			},
			{ sessionId: 'form', callId: 'invalid-fill' }
		);
		expect(result.isOk() ? 'Filled' : 'Refused').toBe(expected);
		expect(await page.locator('#number').inputValue()).toBe(expected === 'Filled' ? 'abc' : '25');
		expect(await page.locator('#next').inputValue()).toBe(expected === 'Filled' ? 'never' : 'unfilled');
		expect(await trace.jsonValue()).toEqual(events);
		await trace.dispose();
	});
});

it('cannot confirm a fill with a malformed renderer reply', async () => {
	await withDocument(async (page, target) => {
		await page.locator('#next').evaluate(() => {
			const key = Object.getOwnPropertySymbols(window).find((key) => Symbol.keyFor(key)?.endsWith('.forms'))!;
			const get = Object.getOwnPropertyDescriptor.bind(Object);
			Object.getOwnPropertyDescriptor = (object, name) =>
				name !== key
					? get(object, name)
					: {
							value(element: HTMLInputElement, command: { value: string }) {
								element.value = command.value;
								return null;
							}
						};
		});
		const reply = await fill(target, '#next', 'new');
		expect(reply.isErr() && reply.error.disposition._tag).toBe('Uncertain');
		expect(await page.locator('#next').inputValue()).toBe('new');
	});
});

it.each([
	['a masked phone field', '<input id="first">', '5551234567', '(555) 123-4567'],
	['a field shorter than the value', '<input id="first" maxlength="3">', 'abcdef', 'abc'],
	['a lone date field', '<input id="first" type="date">', '2026-01-12', '2026-01-12']
])('fills and submits %s', async (_name, control, value, submitted) => {
	await withSession(async (page, session) => {
		await page.setContent(`<form>${control}<button>Save</button></form>
			<style>#first { position: absolute; top: 0; left: 0; width: 180px; height: 30px }
			button { position: absolute; top: 100px }</style>`);
		const events = await page.locator('form').evaluateHandle((form) => {
			const first = form.querySelector<HTMLInputElement>('#first')!;
			const events: string[] = [];
			first.addEventListener('input', () => {
				const digits = /^(\d{3})(\d{3})(\d{4})$/.exec(first.value);
				if (digits) {
					first.value = `(${digits[1]}) ${digits[2]}-${digits[3]}`;
				}
			});
			form.addEventListener('submit', (event) => {
				event.preventDefault();
				events.push(first.value);
			});
			return events;
		});
		const result = await session.act(
			{ steps: [{ action: 'fill', fields: [{ x: 20, y: 15, text: value }], submit: true }] },
			{ sessionId: 'form', callId: 'parity' }
		);
		expect(result.isErr() ? result.error.message : 'Ok').toBe('Ok');
		await expect.poll(() => events.jsonValue()).toEqual([submitted]);
		await events.dispose();
	});
});

it.each(['', 'a  b', 'one\n'])('fills an editor with %j', async (value) => {
	await withDocument(async (page, target) => {
		await page.setContent('<div id="edit" contenteditable>old</div>');
		(await fill(target, '#edit', value)).unwrap();
		expect(await page.locator('#edit').innerHTML()).toBe(
			{ '': '<br>', 'a  b': 'a  b', 'one\n': 'one<div><br></div>' }[value]
		);
	});
});

it('retains the site-state write failure and the private-page close failure', () =>
	withDocument(async (page, target) => {
		const context = page.context();
		const open = context.newPage.bind(context);
		context.newPage = async function openFailingSitePage() {
			const privatePage = await open();
			privatePage.evaluate = async () => {
				throw new Error('site state write failed');
			};
			const close = privatePage.close.bind(privatePage);
			privatePage.close = async () => {
				await close();
				throw new Error('site state close failed');
			};
			return privatePage;
		};
		const { driver } = target.lease;
		const request = {
			_tag: 'RestoreSite',
			state: { origin: { _tag: 'Origin', url: fixture.url }, cookies: [], localStorage: [['key', 'value']] }
		} as const;
		const reply = await perform((await driver.prepareMutation(target, request, FIXTURE_SIGNAL)).unwrap());
		expect(reply.isErr() && reply.error.cause.message).toContain('site state write failed');
		const cleanup = reply.isErr() && reply.error.cleanup;
		expect(cleanup && cleanup._tag === 'Failed' && cleanup.error.failures[0]?.error.message).toContain(
			'site state close failed'
		);
		expect(context.pages()).toEqual([page]);
	}));

function trackDispose(handle: ElementHandle, after = () => {}) {
	const dispose = handle.dispose.bind(handle);
	let count = 0;
	handle.dispose = async () => {
		count++;
		await dispose();
		after();
	};
	return () => count;
}

it.each(['current', 'superseded'] as const)(
	'bounds a stalled field retention on a %s generation and releases the late element once',
	async (generation) => {
		await withDocument(async (page, target) => {
			const original = await captureSelector(page, '#number');
			const released = trackDispose(original);
			const entered = Promise.withResolvers<void>();
			const unblock = Promise.withResolvers<typeof original>();
			page.locator('#number').elementHandle = () => {
				entered.resolve();
				return unblock.promise;
			};
			const abort = new AbortController();
			const prepare = target.lease.driver.prepareForm(target, 'Strict', [field('#number', '5')], abort.signal);
			try {
				await entered.promise;
				abort.abort('cancel retained form');
				if (generation === 'superseded') {
					await page.goto(fixture.url + '/replacement');
				}
				const outcome = await Promise.race([prepare, delay(4_300, 'pending' as const)]);
				expect(outcome).not.toBe('pending');
				if (outcome !== 'pending') {
					expect(outcome.isErr() && outcome.error._tag).toBe('Aborted');
					expect(page.isClosed()).toBe(generation === 'current');
					expect(released()).toBe(0);
				}
			} finally {
				unblock.resolve(original);
				await prepare;
			}
			await expect.poll(released).toBe(1);
		});
	},
	10_000
);

it.each(['failed', 'succeeded'] as const)('preserves every disposal failure if the preparation %s', async (outcome) => {
	await withDocument(async (page, target) => {
		const releases: (() => number)[] = [];
		for (const selector of ['#number', '#next']) {
			const handle = await captureSelector(page, selector);
			releases.push(
				trackDispose(handle, () => {
					throw new Error(`${selector} disposal failed`);
				})
			);
		}
		const fields = [field('#number', '5'), field('#next', '6')];
		if (outcome === 'failed') {
			fields.push(field('#absent', '7'));
		}
		const result = await target.lease.driver.prepareForm(target, 'Strict', fields, FIXTURE_SIGNAL);
		expect(result.isErr()).toBe(outcome === 'failed');
		const failure = result.isErr() ? result : await result.value.dispose();
		const cleanup = failure.isErr() ? extractCleanupFailure(failure.error) : unexpected();
		expect(cleanup._tag === 'Failed' && cleanup.error.failures.map(({ error }) => error.message).sort()).toEqual(
			['#next', '#number'].map((selector) => expect.stringContaining(`${selector} disposal failed`))
		);
		expect(releases.map((count) => count())).toEqual([1, 1]);
	});
});

it('fills the exact shadow field and refuses if focusing it redirects focus', async () => {
	await withDocument(async (page, target) => {
		await page.evaluate(() => {
			const host = document.body.appendChild(document.createElement('div'));
			const root = host.attachShadow({ mode: 'open' });
			const input = root.appendChild(document.createElement('input'));
			input.value = 'initial';
			input.focus();
		});
		const { driver } = target.lease;
		const form = (
			await driver.prepareForm(target, 'Strict', [field('div input', 'changed')], FIXTURE_SIGNAL)
		).unwrap();
		assert(form._tag === 'Fields');
		try {
			const request = { _tag: 'Field', field: form.fields[0]! } as const;
			expect(
				(await perform((await driver.prepareMutation(target, request, FIXTURE_SIGNAL)).unwrap())).isOk()
			).toBe(true);
			const input = page.locator('div input');
			expect(await input.inputValue()).toBe('changed');
			await page.locator('#next').focus();
			await input.evaluate((element) => {
				element.addEventListener('focus', () =>
					element.ownerDocument.querySelector<HTMLInputElement>('#next')!.focus()
				);
			});
			const refused = await perform((await driver.prepareMutation(target, request, FIXTURE_SIGNAL)).unwrap());
			expect(refused.isErr() && refused.error.disposition._tag).toBe('NotApplied');
			expect(await input.inputValue()).toBe('changed');
			expect(await page.locator('#next').inputValue()).toBe('unfilled');
		} finally {
			(await form.dispose()).unwrap();
		}
	});
});
