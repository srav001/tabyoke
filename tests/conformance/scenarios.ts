import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import type { DoneReply, PromptReply } from '../../src/core/control.ts';
import { coordinatesFor } from '../../src/core/format.ts';
import type { JsonRecord, JsonValue } from '../../src/core/format.ts';
import { requireCutoff } from './cutoff.ts';
import type { FixtureEvent } from './fixture-lifetime.ts';
import type { Outcome } from './manifest.ts';
import referenceNonHtml from './reference-non-html.json' with { type: 'json' };
import type { CommandOptions, ReplyExpectation, ScenarioReply, ScenarioTools, Tool } from './registry.ts';
import { expectedEvents, workflowById } from './suite-25/workflows.ts';

export const APP_ORIGIN = 'http://127.0.0.1:4311';

type Reply = Omit<DoneReply, 'screenshot'> | PromptReply;
type Entry = { readonly ref: string; readonly role: string; readonly name: string; readonly row: string };
type Query = { readonly name?: string; readonly nameIncludes?: string; readonly role?: string; readonly row?: string };
type Publication = { readonly entries: readonly Entry[]; readonly removed: readonly string[] } & (
	| { readonly _tag: 'Absent' }
	| { readonly _tag: 'Unchanged' }
	| { readonly _tag: 'Full'; readonly epoch: number }
	| { readonly _tag: 'Delta'; readonly epoch: number }
);
type Location = { readonly _tag: 'Unreported' } | { readonly _tag: 'Url'; readonly url: string };
type RefState = { readonly location: Location; readonly active: ReadonlyMap<string, Entry> };
type Published = { readonly location: Location; readonly publication: Publication };
type Lookup = { readonly _tag: 'Found'; readonly entry: Entry } | { readonly _tag: 'Missing' };

export function extractRefsBlock(reply: Reply): string {
	return reply._tag === 'Done' ? (reply.refs ?? '') : '';
}

function extractTextChars(tool: Tool, input: JsonRecord, output: string) {
	if (tool === 'read' && input.mode === 'text') {
		return output.length;
	}
	const match =
		/^Text:(?:[ \t]*\n| )([\s\S]*?)(?=\n(?:Refs[^\n]*:|Facts:|Outline:|Page state:|Screenshot:|Clipped screenshot:)|$)/m.exec(
			output
		);
	return match ? match[0].length : 0;
}

const noRefs: Publication = Object.freeze({ _tag: 'Absent', entries: [], removed: [] });
const refLine = /^\*?(r(\d+)e\d+)\s+(\S+)\s+("(?:[^"\\]|\\.)*")(?:\s+@("(?:[^"\\]|\\.)*"))?(?:\s+.*)?$/;
const deltaHeader = /^Refs \[delta -(\d+) \+(\d+)\]:$/;

export function parseRefsBlock(block: string): Publication {
	if (block === '') {
		return noRefs;
	}
	if (block === 'Refs: unchanged.') {
		return { _tag: 'Unchanged', entries: [], removed: [] };
	}
	const [header = '', ...lines] = block.split('\n');
	const delta = deltaHeader.exec(header);
	assert(header === 'Refs:' || delta, 'Invalid ref publication header: ' + header);
	const entries: Entry[] = [];
	let removed: string[] = [];
	const ids = new Set<string>();
	const epochs = new Set<number>();
	function publish(ref: string, epoch: string) {
		assert(!ids.has(ref), 'Duplicate ref publication ID: ' + ref);
		ids.add(ref);
		epochs.add(Number(epoch));
	}
	for (const line of lines) {
		if (delta && removed.length === 0 && /^- r\d+e\d+(?: r\d+e\d+)*$/.test(line)) {
			removed = line.slice(2).split(' ');
			for (const ref of removed) {
				publish(ref, ref.slice(1, ref.indexOf('e')));
			}
			continue;
		}
		const match = refLine.exec(delta ? (line.startsWith('+ ') ? line.slice(2) : '') : line);
		assert(match, 'Invalid ref publication line: ' + line);
		const [, ref = '', epoch = '', role = '', name = '', row = '""'] = match;
		publish(ref, epoch);
		entries.push({ ref, role, name: JSON.parse(name), row: JSON.parse(row) });
	}
	const [epoch] = epochs;
	assert(epoch !== undefined && epochs.size === 1, 'Invalid ref publication epoch');
	if (delta) {
		assert(removed.length === Number(delta[1]) && entries.length === Number(delta[2]), 'Invalid ref delta counts');
	}
	return { _tag: delta ? 'Delta' : 'Full', entries, removed, epoch };
}

export function publishedEpoch(publication: Publication): number {
	assert(publication._tag === 'Full' || publication._tag === 'Delta', 'Missing ref epoch: ' + publication._tag);
	return publication.epoch;
}

function transition(state: RefState, { location, publication }: Published): RefState {
	const moved = location._tag === 'Url' && !(state.location._tag === 'Url' && state.location.url === location.url);
	const active = new Map<string, Entry>(moved || publication._tag === 'Full' ? [] : state.active);
	for (const ref of publication.removed) {
		active.delete(ref);
	}
	for (const entry of publication.entries) {
		active.set(entry.ref, entry);
	}
	return { location: location._tag === 'Url' ? location : state.location, active };
}

export class RefTracker {
	#state: RefState = { location: { _tag: 'Unreported' }, active: new Map() };

	update(reply: Reply): Publication {
		const publication = parseRefsBlock(extractRefsBlock(reply));
		const location: Location = reply.url ? { _tag: 'Url', url: reply.url } : { _tag: 'Unreported' };
		this.#state = transition(this.#state, { location, publication });
		return publication;
	}

	list(): Entry[] {
		return [...this.#state.active.values()];
	}

	find({ name, role, row = '', nameIncludes = '' }: Query): Lookup {
		function normalized(value: string) {
			return value.trim().toLowerCase();
		}
		const entry = this.list().find(
			(entry) =>
				(role === undefined || entry.role.toLowerCase() === normalized(role)) &&
				(name === undefined || normalized(entry.name) === normalized(name)) &&
				normalized(entry.name).includes(normalized(nameIncludes)) &&
				entry.row.toLowerCase().includes(normalized(row))
		);
		return entry ? { _tag: 'Found', entry } : { _tag: 'Missing' };
	}

	require(query: Query): string {
		const found = this.find(query);
		if (found._tag === 'Missing') {
			const described: string[] = [];
			for (const e of this.list()) {
				described.push(
					`${e.ref} ${e.role} ${JSON.stringify(e.name)}${e.row ? ' @' + JSON.stringify(e.row) : ''}`
				);
			}
			const available = described.join('; ');
			throw new Error(
				`Ref not found for ${JSON.stringify(query)}. Available (${this.#state.active.size}): ${available || '(none)'}`
			);
		}
		return found.entry.ref;
	}
}

function settleSummary(settles: ScenarioReply['settle']) {
	let settleMs = 0;
	const blockers: ScenarioReply['settle'][number]['blocker'][] = [];
	for (const { ms, blocker } of settles) {
		settleMs += ms;
		if (blocker !== 'none') {
			blockers.push(blocker);
		}
	}
	return { settleMs, blockers };
}

function measureCall(tool: Tool, input: JsonRecord, reply: ScenarioReply) {
	const { browserMs: ms, settle: settles, image } = reply;
	const jpegBytes = image._tag === 'Image' ? image.bytes : 0;
	const refsBlock = extractRefsBlock(reply);
	return {
		tool,
		ms,
		outputChars: reply.output.length + (refsBlock ? 1 + refsBlock.length : 0),
		refsChars: refsBlock.length,
		refsBytes: Buffer.byteLength(refsBlock, 'utf8'),
		textChars: extractTextChars(tool, input, reply.output),
		screenshotCount: jpegBytes > 0 ? 1 : 0,
		jpegBytes,
		settleCount: settles.length,
		...settleSummary(settles)
	};
}

type Measured = ReturnType<typeof measureCall>;
type Summed = Exclude<keyof Measured, 'tool' | 'blockers'>;
export type Viewer = { readonly _tag: 'Native' } | { readonly _tag: 'Page'; readonly recover: () => Promise<void> };

function round(ms: number) {
	return Math.round(ms * 100) / 100;
}

function makeHarness(ctx: ScenarioTools, viewer: Viewer, calls: Measured[]) {
	const refs = new RefTracker();
	async function runCmd(tool: Tool, input: JsonRecord, options: CommandOptions = {}) {
		const reply = await ctx.command(tool, input, options);
		const publication =
			tool === 'act' || tool === 'script' || input.mode === 'observe' || input.mode === 'find'
				? refs.update(reply)
				: noRefs;
		if (options.measured !== false) {
			calls.push(measureCall(tool, input, reply));
		}
		return { reply, ms: reply.browserMs, settles: reply.settle, publication };
	}
	function act(steps: readonly JsonRecord[], expectation?: ReplyExpectation) {
		return runCmd('act', { steps, screenshot: 'none' }, { expectation });
	}
	return {
		refs,
		setupNavigate(path: string) {
			const step = { action: 'navigate', url: APP_ORIGIN + path };
			return runCmd('act', { steps: [step], screenshot: 'none' }, { measured: false });
		},
		act,
		open(path: string) {
			return act([{ action: 'navigate', url: APP_ORIGIN + path }]);
		},
		click(query: Query, step: JsonRecord = {}, expectation?: ReplyExpectation) {
			return act([{ action: 'click', ref: refs.require(query), ...step }], expectation);
		},
		read(input: JsonRecord, expectation?: ReplyExpectation) {
			return runCmd('read', input, { expectation });
		},
		script(code: string) {
			return runCmd('script', { code, screenshot: 'none' });
		},
		complete(input: JsonRecord) {
			return runCmd('complete', input);
		},
		async verifyText() {
			const { reply } = await runCmd('read', { mode: 'text', scope: 'main' }, { measured: false });
			return reply.output;
		},
		async recoverViewer() {
			assert(viewer._tag === 'Page', 'Only Page Mode recovers its viewer');
			await viewer.recover();
			const { reply } = await runCmd('read', { mode: 'observe', screenshot: 'none' }, { measured: false });
			const recovered = new RefTracker();
			recovered.update(reply);
			recovered.require({ name: 'Verify widget', role: 'button' });
		},
		events: ctx.getEvents
	};
}

type Harness = ReturnType<typeof makeHarness>;
type Verify = (
	harness: Harness,
	calls: readonly Measured[]
) => Promise<{ readonly pass: boolean; readonly detail: string; readonly extra?: JsonRecord }>;
type Define = (id: string, verify: Verify) => void;

export async function executeScenario(
	ctx: ScenarioTools,
	id: string,
	viewer: Viewer,
	verify: Verify
): Promise<Outcome> {
	const calls: Measured[] = [];
	const { pass, detail, extra = {} } = await verify(makeHarness(ctx, viewer, calls), calls);
	function total(key: Summed) {
		return calls.reduce((sum, call) => sum + call[key], 0);
	}
	const [suite] = id.split('/', 1);
	const turnCount = calls.length;
	const browserMs = total('ms');
	const outputChars = total('outputChars');
	const outcome = {
		suite,
		id,
		mode: viewer._tag === 'Page' ? 'page' : 'native',
		pass,
		detail,
		turnCount,
		browserMs: round(browserMs),
		settleMs: round(total('settleMs')),
		settleCount: total('settleCount'),
		outputChars,
		refsChars: total('refsChars'),
		textChars: total('textChars'),
		screenshotCount: total('screenshotCount'),
		jpegBytes: total('jpegBytes'),
		e2eMs0: round(browserMs),
		e2eMs800: round(browserMs + turnCount * 800),
		e2eMs2000: round(browserMs + turnCount * 2000),
		estimatedTokens: Math.ceil(outputChars / 4),
		settleBlockers: calls.flatMap(({ blockers }) => blockers),
		calls,
		extra
	};
	return outcome;
}

function assertIncludes(haystack: string, needle: string, label: string) {
	assert(haystack.includes(needle), `${label} missing ${JSON.stringify(needle)}; got: ${haystack.slice(0, 260)}`);
}

function assertLines(text: string, lines: readonly string[], label: string) {
	const present = new Set(text.split('\n'));
	for (const line of lines) {
		assert(present.has(line), `${label} missing ${JSON.stringify(line)}; got: ${text.slice(0, 600)}`);
	}
}

type ScriptReturn = { readonly text: string; readonly [key: string]: JsonValue };

function scriptReturn(output: string): ScriptReturn {
	const block = /^[^\n]*\nReturn:\n([\s\S]*?)(?=\nPage state:|$)/.exec(output)?.[1];
	assert(block, 'Script returned no value: ' + output);
	return JSON.parse(block);
}

type Write = readonly [event: string, data: JsonRecord];

function assertEvents(events: readonly FixtureEvent[], expected: readonly Write[]) {
	const writes: unknown[] = [];
	for (const { event, data } of events) {
		if (event !== 'visit') {
			writes.push([event, data]);
		}
	}
	assert.deepStrictEqual(writes, expected, 'Unexpected fixture events: ' + JSON.stringify(events));
}

async function assertPage(h: Harness, label: string, marker: string, writes: readonly Write[] = []) {
	const { reply } = await h.read({ mode: 'text', scope: 'main' });
	assertIncludes(reply.output, marker, label + ' text');
	assertEvents(h.events(), writes);
}

export function runTextFirstMain(define: Define): void {
	define('text-first/prices-flow', async (h) => {
		let totalCheckpoints = 0;
		const missing: string[] = [];
		function check(step: string, { reply }: { reply: ScenarioReply }, ...needles: string[]) {
			totalCheckpoints += 1;
			if (!needles.every((needle) => reply.output.includes(needle))) {
				missing.push(step);
			}
		}
		function button(name: string) {
			return { action: 'click', ref: h.refs.require({ name, role: 'button' }) };
		}
		check('catalog-$29.99', await h.open('/text-only-prices'), '$29.99');
		check('detail-$29.99', await h.act([button('View item')]), '$29.99', 'Waterproof 28L');
		check('cart-$66.93', await h.act([button('Add to cart'), button('Open cart')]), '$66.93');
		check('summary-$66.93', await h.act([button('Proceed to checkout')]), '$66.93');
		check('complete-thanks', await h.act([button('Place order')]), 'Thank you for your order!');

		const surfacedCount = totalCheckpoints - missing.length;
		const pass = missing.length === 0;
		return {
			pass,
			detail: pass
				? `All ${totalCheckpoints}/${totalCheckpoints} price/confirmation checkpoints surfaced directly in browser_act(none)`
				: `Only ${surfacedCount}/${totalCheckpoints} surfaced directly in browser_act(none); missing: ${missing.join(', ')}`,
			extra: { surfacedCount, totalCheckpoints, missing }
		};
	});

	define('text-first/same-url-form-none', async (h, calls) => {
		await h.open('/delay/same-url-form');
		const custRef = h.refs.require({ name: 'Customer name' });
		const whRef = h.refs.require({ name: 'Warehouse' });
		await h.act([
			{
				action: 'fill',
				fields: [
					{ ref: custRef, text: 'Acme Corp' },
					{ ref: whRef, text: 'West' }
				]
			}
		]);
		const applied = await h.click({ name: 'Apply changes', role: 'button' });

		const status = 'Applied #1: Acme Corp · West · Standard · Qty 1';
		const surfacedLiveStatus = applied.reply.output.split('\n').includes(status);
		const zeroScreenshots = calls.every((c) => c.screenshotCount === 0);
		assertLines(await h.verifyText(), [status], 'DOM verification');

		const pass = surfacedLiveStatus && zeroScreenshots;
		return {
			pass,
			detail: pass
				? 'Live status surfaced directly in browser_act(none) with 0 screenshots'
				: `zeroScreenshots=${zeroScreenshots}, surfacedLiveStatus=${surfacedLiveStatus} (no Text: block in act output)`,
			extra: { surfacedLiveStatus, zeroScreenshots }
		};
	});
}

export function runTextFirstBuilderCompletion(define: Define): void {
	define('text-first/builder-completion-no-jpeg', async (h) => {
		const nav = await h.open('/text-only-prices');
		const clk = await h.click({ name: 'View item', role: 'button' });
		const detailUrl = APP_ORIGIN + '/text-only-prices/item/backpack';
		assert.equal(clk.reply.url, detailUrl, 'Builder did not open the backpack detail URL');
		assertIncludes(clk.reply.output, 'Waterproof 28L', 'Builder backpack observation');

		const preCompleteJpegs = Number(nav.reply.image._tag === 'Image') + Number(clk.reply.image._tag === 'Image');
		const { reply } = await h.complete({
			status: 'passed',
			summary: 'Verified storefront item flow with text-only observations and zero initial JPEG.'
		});
		const accepted =
			reply.url === detailUrl &&
			reply.image._tag === 'Image' &&
			reply.image.bytes > 0 &&
			isDeepStrictEqual(reply.image.dimensions, { width: 1440, height: 900 }) &&
			reply.output === 'Browser-use result submitted.\n' + coordinatesFor(reply.image.dimensions);
		const pass = accepted && preCompleteJpegs === 0;
		return {
			pass,
			detail: pass
				? 'Completion accepted on TextObservation alone (pre-complete JPEGs=0)'
				: `Completion evidence did not match the reference harness (pre-complete JPEGs=${preCompleteJpegs}): ${reply.output}`,
			extra: { accepted, preCompleteJpegs }
		};
	});
}

export function runSettleSuite(define: Define): void {
	define('settle/pushstate-0', async (h) => {
		await h.setupNavigate('/delay/pushstate-0');
		const steps = [
			['Product A', '/delay/pushstate-0/product-a'],
			['Product B', '/delay/pushstate-0/product-b'],
			['Cart', '/delay/pushstate-0/cart'],
			['Checkout', '/delay/pushstate-0/checkout'],
			['Product A', '/delay/pushstate-0/product-a'],
			['Cart', '/delay/pushstate-0/cart']
		] as const;
		const perClickMs: number[] = [];
		for (const [label, expectedPath] of steps) {
			const { reply, ms } = await h.click({ name: label, role: 'button' });
			perClickMs.push(Math.round(ms));
			assert.equal(reply.url, APP_ORIGIN + expectedPath, `Click "${label}" landed on ${reply.url}`);
		}
		const text = await h.verifyText();
		assertIncludes(text, 'Cart Summary', 'pushstate final view');
		assertLines(text, ['Step #6'], 'pushstate step count');
		return {
			pass: true,
			detail: `6/6 pushState clicks rendered (per-click ms: ${perClickMs.join(', ')})`,
			extra: { perClickMs }
		};
	});

	for (const [slug, name, role, marker, minMs, target] of [
		['xhr-50', 'Fetch XHR 50ms', 'button', 'XHR-50-OK', 50, 'xhr-50'],
		['spa-400', 'Load SPA 400ms', 'button', 'SPA-400-OK', 400, 'spa-400'],
		['click-nav-2200', 'Open delayed target', 'link', 'CLICK-NAV-LOADED', 2200, 'nav-target']
	] as const) {
		define('settle/' + slug, async (h) => {
			await h.setupNavigate('/delay/' + slug);
			const { reply, ms, settles } = await h.click({ name, role });
			const text = await h.verifyText();
			const result = 'Result: ' + marker;
			const rendered = reply.output.includes(result) && text.includes(result);
			const onTarget = reply.url === APP_ORIGIN + '/delay/' + target;
			const { settleMs, blockers } = settleSummary(settles);
			const settledCleanly =
				settles.length > 0 &&
				settleMs >= minMs &&
				settleMs <= ms &&
				settles.every(
					({ ms, limit, blocker, inflight }) => ms > 0 && ms < limit && blocker === 'none' && inflight === 0
				);
			return {
				pass: rendered && onTarget && settledCleanly,
				detail: `${marker}: action and read rendered=${rendered}; target=${onTarget}; clean settle=${settledCleanly} (${round(settleMs)}ms)`,
				extra: { clickMs: Math.round(ms), settleMs, onTarget, rendered, settledCleanly, blockers }
			};
		});
	}

	define('settle/longpoll', async (h) => {
		await h.setupNavigate('/delay/longpoll');
		const { reply, ms, settles } = await h.click({ name: 'Run instant with background poll', role: 'button' });
		requireCutoff(reply, 'Result: INSTANT-OK', ['/api/delay', '/api/slow-body'], 2920);
		const text = await h.verifyText();
		const rendered = text.includes('Result: INSTANT-OK');
		const { settleMs, blockers } = settleSummary(settles);
		return {
			pass: rendered,
			detail: `INSTANT-OK rendered=${rendered} after cutoff (call=${Math.round(ms)}ms, settle=${settleMs}ms)`,
			extra: { clickMs: Math.round(ms), settleMs, rendered, blockers, cutOffCleanly: true }
		};
	});

	define('settle/script-12-loop', async (h) => {
		await h.setupNavigate('/delay/pushstate-0');
		const code = `
const seq = ['Product A', 'Product B', 'Cart', 'Checkout'];
const urls = [];
for (let round = 0; round < 3; round++) {
  for (const name of seq) {
    const res = await browser.click({ name, role: 'button' });
    urls.push(res.url);
  }
}
const finalRead = await browser.read({ scope: 'main' });
return { clicks: urls.length, lastUrl: urls[urls.length - 1], text: finalRead.text };
`;
		const { reply, ms, settles } = await h.script(code);
		const returned = scriptReturn(reply.output);
		assert.equal(returned.clicks, 12, 'Wrong script click count');
		assert.equal(returned.lastUrl, APP_ORIGIN + '/delay/pushstate-0/checkout', 'Wrong script last click URL');
		assertLines(returned.text, ['Step #12'], 'script read');
		const { settleMs } = settleSummary(settles);
		return {
			pass: true,
			detail: `12-click script completed cleanly (total=${Math.round(ms)}ms, settle=${settleMs}ms, avg=${Math.round(ms / 12)}ms/click)`,
			extra: { totalMs: Math.round(ms), settleMs, avgMsPerClick: Math.round((ms / 12) * 10) / 10 }
		};
	});
}

const formControls = new Set([
	'textbox|Customer name|',
	'textbox|Order code|',
	'textbox|Email|',
	'textbox|Phone|',
	'combobox|Warehouse|',
	'combobox|Priority|',
	'spinbutton|Quantity|',
	'textbox|Discount code|',
	'textbox|Notes|',
	'checkbox|Include invoice|',
	'checkbox|Fragile handling|',
	'checkbox|Signature required|',
	'button|Apply changes|',
	'button|Reset draft|',
	'button|Verify badge|'
]);

function identities(entries: readonly Entry[]) {
	const map = new Map<string, string>();
	for (const { ref, role, name, row } of entries) {
		map.set(ref, [role, name, row].join('|'));
	}
	return map;
}

export function runRefsDeltaSuite(define: Define): void {
	define('refs-delta/same-url-form-6-turns', async (h, calls) => {
		const url = APP_ORIGIN + '/delay/same-url-form';
		const initial = await h.act([{ action: 'navigate', url }]);
		const first = initial.publication;
		assert(first._tag === 'Full', 'Expected initial full ref publication');
		assert.equal(initial.reply.url, url, 'Wrong compression URL');
		const original = identities(first.entries);
		assert.deepEqual(new Set(original.values()), formControls, 'Wrong initial form identities');
		assert.equal(original.size, formControls.size, 'Duplicate initial form identities');
		const verifyRef = h.refs.require({ name: 'Verify badge' });
		function field(name: string, text: string) {
			return { ref: h.refs.require({ name }), text };
		}
		const steps: readonly JsonRecord[] = [
			{ action: 'fill', fields: [field('Customer name', 'Northwind')] },
			{ action: 'fill', fields: [field('Warehouse', 'West')] },
			{ action: 'fill', fields: [field('Quantity', '42'), field('Priority', 'Urgent')] },
			{ action: 'click', ref: h.refs.require({ name: 'Apply changes' }) },
			{ action: 'click', ref: verifyRef }
		];
		for (const step of steps) {
			const { reply, publication } = await h.act([step]);
			assert.equal(reply.url, url, 'Wrong compression URL');
			assert(publication._tag !== 'Absent', 'Missing form ref publication');
			if (publication._tag !== 'Unchanged') {
				assert.equal(publication.epoch, first.epoch, 'Wrong compression epoch');
				assert.equal(publication.removed.length, 0, 'Form ref identities changed: ref retired');
			}
			assert.deepEqual(identities(h.refs.list()), original, 'Form ref identities changed');
		}
		assertLines(
			await h.verifyText(),
			['Applied #1: Northwind · West · Urgent · Qty 42', 'Badge verified #1'],
			'Form verification'
		);
		const [base, ...followups] = calls;
		assert(base, 'Missing initial measurement');
		const turns2to6Chars = followups.reduce((sum, call) => sum + call.refsChars, 0);
		const followupBytes = followups.reduce((sum, call) => sum + call.refsBytes, 0);
		const compression = 1 - followupBytes / (5 * base.refsBytes);
		return {
			pass: base.refsBytes > 0 && compression >= 0.95,
			detail: `UTF-8 compression ${(compression * 100).toFixed(2)}%; 15/15 stable refs; earlier-ref click verified`,
			extra: {
				turn1Chars: base.refsChars,
				turns2to6Chars,
				deltaCompressionRatio: Math.round((1 - turns2to6Chars / (5 * base.refsChars)) * 1000) / 1000,
				stableIdSurvivalRate: 1,
				survived: 15,
				totalTurn1Refs: 15,
				earlierTurnRefClickPassed: true,
				compression,
				turn1Bytes: base.refsBytes,
				followupBytes
			}
		};
	});

	define('refs-delta/pushstate-6-turns', async (h, calls) => {
		const t1 = await h.open('/delay/pushstate-0');
		const turn1Chars = extractRefsBlock(t1.reply).length;
		const navNames = ['Product A', 'Product B', 'Cart', 'Checkout'];
		const turn1NavRefs = navNames.map((name) => [name, h.refs.require({ name, role: 'button' })] as const);

		assert.equal(t1.reply.url, APP_ORIGIN + '/delay/pushstate-0', 'Missing initial PushState URL');
		let epoch = publishedEpoch(t1.publication);
		for (const [name, slug] of [
			['Product A', 'product-a'],
			['Product B', 'product-b'],
			['Cart', 'cart'],
			['Checkout', 'checkout'],
			['Product A', 'product-a']
		] as const) {
			const { reply, publication } = await h.click({ name, role: 'button' });
			assert.equal(reply.url, APP_ORIGIN + '/delay/pushstate-0/' + slug, 'Wrong PushState URL');
			assert.equal(publishedEpoch(publication), ++epoch, 'Wrong PushState epoch');
		}

		let survived = 0;
		for (const [name, ref] of turn1NavRefs) {
			const current = h.refs.find({ name, role: 'button' });
			if (current._tag === 'Found' && current.entry.ref === ref) {
				survived++;
			}
		}
		const stableIdSurvivalRate = survived / navNames.length;
		let turns2to6Chars = 0;
		for (const [index, call] of calls.entries()) {
			if (index > 0) {
				turns2to6Chars += call.refsChars;
			}
		}
		const avgFollowupChars = turns2to6Chars / 5;
		const deltaCompressionRatio = turn1Chars > 0 ? Math.max(0, 1 - avgFollowupChars / turn1Chars) : 0;
		assertLines(await h.verifyText(), ['Step #5'], 'pushstate refs-delta verification');

		return {
			pass: true,
			detail: `turn1Refs=${turn1Chars}c, turns2-6=${turns2to6Chars}c (compression=${(deltaCompressionRatio * 100).toFixed(1)}%), navStableID=${survived}/${navNames.length}`,
			extra: {
				turn1Chars,
				turns2to6Chars,
				deltaCompressionRatio: Math.round(deltaCompressionRatio * 1000) / 1000,
				stableIdSurvivalRate: Math.round(stableIdSurvivalRate * 1000) / 1000
			}
		};
	});
}

export function runShadowAxSuite(define: Define, mode: 'native' | 'page'): void {
	const prefix = `shadow-ax/${mode}`;

	for (const [slug, name, marker, target] of [
		['shadow', 'Verify widget', 'Topaz 57', 'open shadow'],
		['iframe', 'Reveal embedded code', 'Saffron 84', 'same-origin iframe']
	] as const) {
		define(`${prefix}/${slug}`, async (h) => {
			await h.open('/' + slug);
			await h.click({ name, role: 'button' });
			assertIncludes(await h.verifyText(), marker, `/${slug} text`);
			assertEvents(h.events(), [[slug, {}]]);
			return { pass: true, detail: `Clicked ${target} button by ref (${marker})` };
		});
	}

	define(`${prefix}/shadow-rich`, async (h) => {
		await h.open('/shadow-rich');
		await h.act([
			{
				action: 'fill',
				fields: [
					{ ref: h.refs.require({ name: 'Access code' }), text: 'SHD-42' },
					{ ref: h.refs.require({ name: 'Service tier' }), text: 'Pro' }
				]
			},
			{ action: 'click', ref: h.refs.require({ name: 'Save shadow', role: 'button' }) }
		]);
		await h.click({ name: 'Approve', role: 'button', row: 'Beta-202' });
		assertLines(await h.verifyText(), ['Shadow saved: SHD-42 / Pro', 'Approved: Beta-202'], '/shadow-rich');
		assertEvents(h.events(), [
			['shadow-rich-save', { code: 'SHD-42', tier: 'Pro' }],
			['shadow-rich-approve', { row: 'Beta-202' }]
		]);
		return { pass: true, detail: '2-level nested shadow fill+select+click + RowBound Approve(Beta-202) passed' };
	});

	define(`${prefix}/iframe-rich`, async (h) => {
		await h.open('/iframe-rich');
		await h.act([
			{
				action: 'fill',
				fields: [
					{ ref: h.refs.require({ name: 'Frame note' }), text: 'FRM-99' },
					{ ref: h.refs.require({ name: 'Frame role' }), text: 'Editor' }
				]
			},
			{ action: 'click', ref: h.refs.require({ name: 'Save frame', role: 'button' }) }
		]);
		await h.click({ name: 'Delete', role: 'button', row: 'Invoice-02' });
		assertIncludes(await h.verifyText(), 'Deleted: Invoice-02', '/iframe-rich text');
		assertEvents(h.events(), [
			['iframe-rich-save', { note: 'FRM-99', role: 'Editor' }],
			['iframe-rich-delete', { row: 'Invoice-02' }]
		]);
		return {
			pass: true,
			detail: 'Scaled/bordered iframe fill+select+click + RowBound Delete(Invoice-02) + cross-origin safe'
		};
	});

	define(`${prefix}/closed-shadow`, async (h) => {
		const nav = await h.open('/closed-shadow');
		const readRes = await h.read({ mode: 'text', scope: 'page' });
		assert.equal(nav.reply.url, APP_ORIGIN + '/closed-shadow', 'Closed shadow requires completed navigation');
		const hasText = (nav.reply.output + '\n' + readRes.reply.output).includes('OBSIDIAN-77');
		const button = h.refs.find({ name: 'Unlock closed', role: 'button' });
		let clicked = false;
		if (button._tag === 'Found') {
			await h.act([{ action: 'click', ref: button.entry.ref }]);
			clicked = (await h.verifyText()).includes('CLOSED-CLICKED-77');
			assertEvents(h.events(), [['closed-shadow', {}]]);
		}
		const found = button._tag === 'Found';
		return {
			pass: hasText,
			detail: hasText
				? `Closed shadow text surfaced (OBSIDIAN-77); button ref=${found ? button.entry.ref + ' clicked=' + clicked : 'not-in-refs'}`
				: `Closed shadow text NOT surfaced (no crash; button ref=${found ? button.entry.ref : 'none'})`,
			extra: { hasText, buttonRefFound: found, clicked, noCrash: true }
		};
	});

	define(`${prefix}/canvas-ax`, async (h) => {
		const nav = await h.open('/canvas-ax');
		const readRes = await h.read({ mode: 'text', scope: 'page' });
		const combined = nav.reply.output + '\n' + readRes.reply.output + '\n' + extractRefsBlock(nav.reply);
		const ok = combined.includes('Q4 Chart: $4.2M');
		return {
			pass: ok,
			detail: ok
				? 'Canvas aria-label surfaced (Q4 Chart: $4.2M)'
				: 'Canvas aria-label "Q4 Chart: $4.2M" NOT surfaced'
		};
	});

	for (const [slug, expected] of [
		['svg', 'SVG Revenue $4200'],
		['plain', 'Plain status: GREEN-99'],
		['json', 'JSON-88']
	] as const) {
		define(`${prefix}/${slug}`, async (h) => {
			const nav = await h.open('/' + slug);
			const readRes = await h.read(
				{ mode: 'text', scope: 'page' },
				mode === 'page' ? { _tag: 'TurnEnded' } : undefined
			);
			if (mode === 'native') {
				const expectedCalls = referenceNonHtml[`shadow-ax/native/${slug}`];
				for (const [i, { reply }] of [nav, readRes].entries()) {
					const reference = expectedCalls[i];
					assert(reference, 'Missing reference harness call');
					assert.equal(reply.output, reference.reply, `Reference ${slug} ${reference.tool} output differs`);
					assert.equal(reply.url, reference.url, `Reference ${slug} ${reference.tool} URL differs`);
					assert.equal(
						extractRefsBlock(reply),
						reference.refs,
						`Reference ${slug} ${reference.tool} refs differ`
					);
				}
			}

			const ok = (nav.reply.output + '\n' + readRes.reply.output).includes(expected);
			const recovery = !ok && mode === 'page' ? await h.recoverViewer().then(() => 'Verified') : 'NotRequired';
			return {
				pass: ok,
				extra: { hasText: ok, readOutput: readRes.reply.output, recovery },
				detail: ok
					? `/${slug} text surfaced (${expected})`
					: `/${slug} missing ${JSON.stringify(expected)}; got: ${readRes.reply.output.slice(0, 140)}`
			};
		});
	}
}

const uploadText = readFileSync(new URL('./fixtures/manifest.csv', import.meta.url), 'utf8');
const reconciliation = 'Manifest reconciliation\nUnmatched pallets: 14\nException reference: Vale-682\n';

type Downloads = {
	readonly entries: readonly {
		readonly downloadId: string;
		readonly suggestedFilename: string;
		readonly state: string;
		readonly text?: string;
	}[];
};
type Diagnostics = Readonly<Record<'browser' | 'network', { readonly entries: readonly JsonRecord[] }>>;

function assertClickDownload(replies: readonly ScenarioReply[], filename: string, contents: string) {
	const journal = replies.flatMap((reply) => reply.journal);
	const starts = [];
	for (const entry of journal) {
		if (entry.type === 'download_started') {
			starts.push(entry);
		}
	}
	const [started, ...extra] = starts;
	assert(
		started && extra.length === 0 && started.details.suggestedFilename === filename,
		`Click did not start exactly one ${filename} download`
	);
	const { downloadId } = started.details;
	assert(typeof downloadId === 'string', `The ${filename} download has no ID`);
	const sha256 = createHash('sha256').update(contents).digest('hex');
	assert(
		journal.some(
			({ type, details }) =>
				type === 'download_completed' && details.downloadId === downloadId && details.sha256 === sha256
		),
		`Download ${downloadId} did not complete with the expected ${filename} contents`
	);
	return downloadId;
}

function assertDownloadedEntry(click: ScenarioReply, read: ScenarioReply, filename: string, contents: string) {
	const downloadId = assertClickDownload([click, read], filename, contents);
	const { entries }: Downloads = JSON.parse(read.output);
	const entry = entries.find((entry) => entry.downloadId === downloadId);
	assert(
		entry && entry.state === 'completed' && entry.suggestedFilename === filename && entry.text === contents,
		`downloads_read did not return ${filename} as ${downloadId}: ${read.output}`
	);
}

export function runRegressionsSuite(define: Define): void {
	define('regressions/nav', async (h) => {
		await h.open('/nav');
		await h.click({ name: 'Depot list' });
		await h.click({ name: 'North depot' });
		await assertPage(h, '/nav', 'Juniper 62');
		return { pass: true, detail: 'Navigated /nav -> /nav/depot -> /nav/north (Juniper 62)' };
	});

	define('regressions/back', async (h) => {
		await h.open('/back');
		const details = await h.click({ name: 'Open details' });
		assert.equal(details.reply.url, APP_ORIGIN + '/back/details', 'Wrong /back/details url');
		const back = await h.act([{ action: 'back' }]);
		await assertPage(h, '/back', 'Maple 46');
		assert.equal(back.reply.url, APP_ORIGIN + '/back', 'Wrong /back url');
		return { pass: true, detail: 'Returned to /back (Maple 46)' };
	});

	define('regressions/forward', async (h) => {
		await h.open('/forward');
		await h.click({ name: 'Open approval' });
		const back = await h.act([{ action: 'back' }]);
		assert.equal(back.reply.url, APP_ORIGIN + '/forward', 'Wrong /forward back url');
		const fwd = await h.act([{ action: 'forward' }]);
		await assertPage(h, '/forward', 'Cobalt 83');
		assert.equal(fwd.reply.url, APP_ORIGIN + '/forward/approval', 'Wrong /forward url');
		return { pass: true, detail: 'Moved forward to /forward/approval (Cobalt 83)' };
	});

	define('regressions/reload', async (h) => {
		await h.open('/reload');
		await h.act([{ action: 'reload' }]);
		await assertPage(h, '/reload', 'Delta 39');
		return { pass: true, detail: 'Reloaded /reload (Delta 39)' };
	});

	define('regressions/spa', async (h) => {
		await h.open('/spa');
		const res = await h.click({ name: 'Open dispatch queue' });
		assert.equal(res.reply.url, APP_ORIGIN + '/spa/queue', 'Wrong /spa url');
		await assertPage(h, '/spa', 'Silver 26', [['spa', {}]]);
		return { pass: true, detail: 'SPA route /spa/queue (Silver 26)' };
	});

	define('regressions/slow', async (h) => {
		await h.open('/slow');
		await h.click({ name: 'Start report' });
		await h.act([{ action: 'wait', milliseconds: 3500 }]);
		await assertPage(h, '/slow', 'Orchid 74', [['report-started', {}]]);
		return { pass: true, detail: 'Waited for delayed report (Orchid 74)' };
	});

	define('regressions/lazy', async (h) => {
		await h.open('/lazy');
		await h.act([{ action: 'scroll', edge: 'bottom' }]);
		await h.act([{ action: 'wait', milliseconds: 1500 }]);
		await assertPage(h, '/lazy', 'Willow 91', [['lazy', {}]]);
		return { pass: true, detail: 'Scrolled and loaded lazy manifest (Willow 91)' };
	});

	define('regressions/scroll', async (h) => {
		await h.open('/scroll');
		const scrolled = await h.act([{ action: 'scroll', edge: 'bottom' }]);
		assertIncludes(scrolled.reply.output, 'atBottom true', '/scroll atBottom');
		await assertPage(h, '/scroll', 'Cedar 58');
		return { pass: true, detail: 'Scrolled to footer seal (Cedar 58)' };
	});

	for (const { slug, name, marker, options } of [
		{ slug: 'click', name: 'Reveal dispatch code', marker: 'Quartz 36', options: {} },
		{ slug: 'double', name: 'Double-click to open', marker: 'Copper 84', options: { count: 2 } },
		{ slug: 'right', name: 'Right-click this card', marker: 'Linden 73', options: { button: 'right' } },
		{ slug: 'hover', name: 'Generate receipt', marker: 'Opal 38', options: {} }
	]) {
		define('regressions/' + slug, async (h) => {
			await h.open('/' + slug);
			if (slug === 'hover') {
				await h.act([{ action: 'hover', ref: h.refs.require({ name: 'Hover for More' }) }]);
			}
			await h.click({ name }, options);
			await assertPage(h, '/' + slug, marker, [[slug, {}]]);
			return { pass: true, detail: slug + ' produced ' + marker };
		});
	}

	define('regressions/drag', async (h) => {
		await h.open('/drag');
		const fromFind = await h.read({ mode: 'find', query: 'Sample parcel', scroll: false });
		const toFind = await h.read({ mode: 'find', query: 'Sent lane', scroll: false });
		const from = /visible \((\d+),(\d+)\)/.exec(fromFind.reply.output);
		const to = /visible \((\d+),(\d+)\)/.exec(toFind.reply.output);
		assert(from && to, `Could not locate drag boxes: ${fromFind.reply.output} | ${toFind.reply.output}`);
		await h.act([
			{
				action: 'drag',
				fromX: Number(from[1]),
				fromY: Number(from[2]),
				toX: Number(to[1]),
				toY: Number(to[2])
			}
		]);
		await assertPage(h, '/drag', 'Harbour 95', [['drag', {}]]);
		return { pass: true, detail: 'Drag and drop (Harbour 95)' };
	});

	define('regressions/shortcut', async (h) => {
		await h.open('/shortcut');
		await h.act([{ action: 'keypress', key: 'Control+Shift+Y' }]);
		await assertPage(h, '/shortcut', 'Birch 23', [['shortcut', {}]]);
		return { pass: true, detail: 'Keyboard shortcut Ctrl+Shift+Y (Birch 23)' };
	});

	define('regressions/whole-form', async (h) => {
		await h.open('/whole-form');
		await h.act([
			{
				action: 'fill',
				fields: [
					{ ref: h.refs.require({ name: 'Name' }), text: 'Casey' },
					{ ref: h.refs.require({ name: 'Depot' }), text: 'Riverside' },
					{ ref: h.refs.require({ name: 'Pickup date' }), text: '2026-05-14' },
					{ ref: h.refs.require({ name: 'Pickup time' }), text: '14:30' }
				]
			},
			{ action: 'click', ref: h.refs.require({ name: 'Email receipt' }) },
			{ action: 'click', ref: h.refs.require({ name: 'Priority service' }) },
			{ action: 'click', ref: h.refs.require({ name: 'Save', role: 'button' }) }
		]);
		await assertPage(h, '/whole-form', 'Saved', [
			[
				'whole-form',
				{
					name: 'Casey',
					depot: 'Riverside',
					date: '2026-05-14',
					time: '14:30',
					receipt: 'on',
					service: 'priority'
				}
			]
		]);
		return { pass: true, detail: 'All 7 form controls + Save matched exact event payload' };
	});

	define('regressions/validation', async (h) => {
		await h.open('/validation');
		function submit(text: string) {
			return h.act([
				{ action: 'fill', fields: [{ ref: h.refs.require({ name: 'Route code' }), text }] },
				{ action: 'click', ref: h.refs.require({ name: 'Validate and save' }) }
			]);
		}
		await submit('BAD');
		const badRead = await h.read({ mode: 'text', scope: 'main' });
		assertIncludes(badRead.reply.output, 'Use R- plus three digits', '/validation error');
		await submit('R-405');
		await assertPage(h, '/validation', 'Route saved', [
			['validation-error', {}],
			['validation', { code: 'R-405' }]
		]);
		return { pass: true, detail: 'Rejected invalid code then saved R-405' };
	});

	define('regressions/wizard', async (h) => {
		await h.open('/wizard');
		await h.act([
			{ action: 'fill', fields: [{ ref: h.refs.require({ name: 'Name' }), text: 'Crate Alpha' }] },
			{ action: 'click', ref: h.refs.require({ name: 'Next', role: 'button' }) }
		]);
		await h.act([
			{ action: 'fill', fields: [{ ref: h.refs.require({ name: 'Quantity' }), text: '12' }] },
			{ action: 'click', ref: h.refs.require({ name: 'Review', role: 'button' }) }
		]);
		await h.click({ name: 'Confirm dispatch', role: 'button' });
		await assertPage(h, '/wizard', 'Dispatch confirmed', [['wizard', { name: 'Crate Alpha', quantity: '12' }]]);
		return { pass: true, detail: '3-step wizard confirmed (Crate Alpha · 12)' };
	});

	for (const { type, name, message, result, input, payload } of [
		{
			type: 'alert',
			name: 'Open maintenance notice',
			message: 'Maintenance window: 22:17 UTC',
			result: 'Notice acknowledged',
			input: {},
			payload: {}
		},
		{
			type: 'confirm',
			name: 'Archive draft',
			message: 'Archive this draft?',
			result: 'Archived',
			input: {},
			payload: { archived: true }
		},
		{
			type: 'prompt',
			name: 'Rename loading bay',
			message: 'New loading bay name',
			result: 'Saved: Bay North 7',
			input: { promptText: 'Bay North 7' },
			payload: { name: 'Bay North 7' }
		}
	] as const) {
		define('regressions/' + type, async (h) => {
			await h.open('/' + type);
			await h.click({ name }, {}, { _tag: 'Prompt', type, message });
			await h.act([{ action: 'dialog', decision: 'accept', ...input }]);
			await assertPage(h, '/' + type, result, [[type, payload]]);
			return { pass: true, detail: 'Accepted ' + type + ': ' + result };
		});
	}

	define('regressions/tab', async (h) => {
		await h.open('/tab');
		await h.click({ name: 'Open detail in new tab' });
		const tabsRead = await h.read({ mode: 'tabs' });
		const overviewUrl = APP_ORIGIN + '/tab';
		const detailUrl = APP_ORIGIN + '/tab/detail';
		assert.deepEqual(
			JSON.parse(tabsRead.reply.output).tabs,
			[
				{ index: 0, active: true, title: 'Dispatch overview · Dispatch Desk', url: overviewUrl },
				{ index: 1, active: false, title: 'Details tab · Dispatch Desk', url: detailUrl }
			],
			'Unexpected tabs'
		);
		const detail = await h.act([{ action: 'tab_switch', index: 1 }]);
		assert.equal(detail.reply.url, detailUrl, 'Wrong detail tab URL');
		const detailText = await h.read({ mode: 'text', scope: 'main' });
		assertIncludes(detailText.reply.output, 'Mariner 724', '/tab/detail text');
		const overview = await h.act([{ action: 'tab_switch', index: 0 }]);
		assert.equal(overview.reply.url, overviewUrl, 'Wrong overview tab URL');
		await h.click({ name: 'Acknowledge on overview' });
		await assertPage(h, '/tab', 'Granite 67', [['tab', {}]]);
		return { pass: true, detail: 'Switched to detail tab (Mariner 724) and back (Granite 67)' };
	});

	define('regressions/download', async (h) => {
		await h.open('/download');
		const click = await h.click({ name: 'Download TXT report' });
		const read = await h.read({ mode: 'downloads' });
		assertDownloadedEntry(click.reply, read.reply, 'reconciliation.txt', reconciliation);
		assertEvents(h.events(), [['download', {}]]);
		return { pass: true, detail: 'Captured reconciliation.txt (Vale-682)' };
	});

	define('regressions/upload', async (h) => {
		await h.open('/upload');
		await h.act([
			{
				action: 'upload',
				ref: h.refs.require({ name: 'CSV file', role: 'file' }),
				sourcePaths: ['fixtures/manifest.csv']
			},
			{ action: 'click', ref: h.refs.require({ name: 'Import', role: 'button' }) }
		]);
		await assertPage(h, '/upload', 'Manifest imported', [['upload', { name: 'manifest.csv', text: uploadText }]]);
		return { pass: true, detail: 'Uploaded fixtures/manifest.csv and imported' };
	});

	define('regressions/diagnostics', async (h) => {
		await h.open('/diagnostics');
		async function readDiagnostics(): Promise<Diagnostics> {
			const { reply } = await h.read({ mode: 'diagnostics', source: 'all' });
			return JSON.parse(reply.output);
		}

		const before = await readDiagnostics();
		await h.click({ name: 'Run sync' });
		const after = await readDiagnostics();
		for (const source of ['browser', 'network'] as const) {
			assert(
				!after[source].entries.some((entry) =>
					before[source].entries.some((delivered) => isDeepStrictEqual(delivered, entry))
				),
				`Diagnostics re-delivered a ${source} entry`
			);
		}
		assert(
			after.browser.entries.some(
				({ source, message, url }) =>
					source === 'console' &&
					message === 'Dispatch sync: crate index missing' &&
					url === APP_ORIGIN + '/diagnostics'
			),
			'Missing /diagnostics browser error'
		);
		assert(
			after.network.entries.some(
				({ type, method, url, status }) =>
					type === 'http_error' && method === 'GET' && url === APP_ORIGIN + '/api/sync' && status === 503
			),
			'Missing network http_error for GET /api/sync status 503'
		);
		return { pass: true, detail: 'Captured console error and HTTP 503 network diagnostic' };
	});

	const morning = workflowById.get('morning-inbound') ?? assert.fail('Missing workflow morning-inbound');
	const expectedMorning = expectedEvents(morning);
	let register = ['record', morning.words.subject, morning.words.assignment].join(',') + '\n';
	for (const { code, expected, depot } of morning.rows) {
		register += [code, expected, depot].join(',') + '\n';
	}

	function assertWorkflow(h: Harness, output: string, label: string) {
		assertIncludes(output, `Records ${morning.rows.length}`, label + ' records');
		assertIncludes(output, `Total ${morning.total}`, label + ' total');
		assertIncludes(output, `Close ${morning.seal}`, label + ' seal');
		assertEvents(
			h.events().filter(({ event }, i, all) => event !== 'manifest' || all[i - 1]?.event !== 'manifest'),
			expectedMorning
		);
	}

	define('regressions/workflow-morning-inbound-script', async (h) => {
		await h.open('/workflow/morning-inbound');
		const code = `
await browser.click({ name: 'Download register', role: 'link' });
const dl = await browser.downloads();
const csvEntry = dl.entries.filter((e) => e.suggestedFilename === 'register.csv').at(-1);
if (!csvEntry || !csvEntry.text) throw new Error('Missing register.csv download');
const rows = csvEntry.text.trim().split('\\n').slice(1).map((line) => {
  const [code, expected, depot] = line.split(',');
  return { code, expected, depot };
});
for (const row of rows) {
  const obs = await browser.observe();
  const rowBtn = obs.refs.find((r) => r.role === 'button' && r.name.includes(row.code));
  if (!rowBtn) throw new Error('Missing queue button for ' + row.code);
  await browser.click(rowBtn.ref);
  const detail = await browser.observe();
  const qtyRef = detail.refs.find((r) => r.name.toLowerCase() === 'units')?.ref;
  const depotRef = detail.refs.find((r) => r.name.toLowerCase() === 'depot')?.ref;
  await browser.fill([
    { target: qtyRef, text: row.expected },
    { target: depotRef, text: row.depot }
  ]);
  const saveRes = await browser.click({ name: 'Save changes', role: 'button' });
  if (saveRes.dialog) await browser.dialog('accept');
  await browser.click({ name: 'Return to queue', role: 'button' });
}
await browser.click({ name: 'Generate closing report', role: 'button' });
const finalText = await browser.read({ scope: 'main' });
return { count: rows.length, text: finalText.text };
`;
		const { reply } = await h.script(code);
		assertClickDownload([reply], 'register.csv', register);
		const returned = scriptReturn(reply.output);
		assert.equal(returned.count, morning.rows.length, 'Wrong script row count');
		assertWorkflow(h, returned.text, 'workflow');
		return {
			pass: true,
			detail: `morning-inbound via browser_script passed (Records ${morning.rows.length}, Total ${morning.total}, ${morning.seal})`
		};
	});

	define('regressions/workflow-morning-inbound-act', async (h) => {
		await h.open('/workflow/morning-inbound');
		const click = await h.click({ name: 'Download register', role: 'link' });
		const read = await h.read({ mode: 'downloads' });
		assertDownloadedEntry(click.reply, read.reply, 'register.csv', register);

		for (const { code, expected, depot } of morning.rows) {
			await h.click({ nameIncludes: code, role: 'button' });
			await h.act([
				{
					action: 'fill',
					fields: [
						{ ref: h.refs.require({ name: 'units' }), text: String(expected) },
						{ ref: h.refs.require({ name: 'depot' }), text: depot }
					]
				}
			]);
			await h.click(
				{ name: 'Save changes', role: 'button' },
				{},
				{
					_tag: 'Prompt',
					type: 'confirm',
					message: `Approve changes to ${code}?`
				}
			);
			await h.act([{ action: 'dialog', decision: 'accept' }]);
			await h.click({ name: 'Return to queue', role: 'button' });
		}
		await h.click({ name: 'Generate closing report', role: 'button' });
		const finalRead = await h.read({ mode: 'text', scope: 'main' });
		assertWorkflow(h, finalRead.reply.output, 'act workflow');
		return {
			pass: true,
			detail: `morning-inbound via browser_act passed (Records ${morning.rows.length}, Total ${morning.total}, ${morning.seal})`
		};
	});
}
