import { createHash } from 'node:crypto';

import { Result } from 'better-result';
import { expect, test } from 'vite-plus/test';

import {
	cleanupOf,
	commandFailed,
	emptyCommandProgress,
	PageCrashedError,
	refusedError
} from '../../src/core/errors.ts';
import { evaluateGate, maxSteps, gatePlan, viewport } from './gate.ts';
import { assertOutcomes, manifest, phasePlan } from './manifest.ts';
import { assertFullTrace, assertPushStateParity } from './oracle.ts';
import { referencePushstate } from './reference-pushstate.ts';
import { actionSteps, captureResult, createRegistry } from './registry.ts';
import { APP_ORIGIN } from './scenarios.ts';

const registry = createRegistry(manifest);
const actionDone = 'Browser-use action completed.';
const svg = 'shadow-ax/page/svg';
const origin = APP_ORIGIN;

function received(result) {
	return { observed: captureResult(result) };
}

function done(output, refs, url) {
	return received(Result.ok({ _tag: 'Done', output, refs, url }));
}

function act(text = '', refs, url) {
	return done(text ? actionDone + '\n' + text : actionDone, refs, url);
}

function refs(...lines) {
	const refLines = [];
	for (const [i, line] of lines.entries()) {
		refLines.push(`r1e${i + 1} ${line}`);
	}
	return 'Refs:\n' + refLines.join('\n');
}

function failure(error) {
	return received(Result.err(error));
}

function refusal(message, progress = emptyCommandProgress(), cleanup) {
	return failure(commandFailed(refusedError(message), progress, cleanup));
}

function observing(receipt, patch) {
	return { ...receipt, observed: { ...receipt.observed, ...patch } };
}

const readEvents = {
	text: 'text_read',
	diagnostics: 'diagnostics_read',
	tabs: 'tabs_read',
	downloads: 'downloads_read'
};

async function replay(id, receipts) {
	let index = 0;
	return registry.get(id).run({
		async dispatch(tool, input) {
			return {
				journal: tool === 'read' ? [{ type: readEvents[input.mode] ?? input.mode, details: {} }] : [],
				browserMs: 0,
				settle: [],
				fixtureEvents: [],
				resolverCalls: [],
				...receipts[index++]
			};
		},
		async resetFixture() {},
		async recoverPageViewer() {}
	});
}

async function passes(id, receipts) {
	expect((await replay(id, receipts)).outcome.pass).toBe(true);
}

async function rejects(id, receipts, reason) {
	const { outcome } = await replay(id, receipts);
	expect(outcome.pass).toBe(false);
	expect(outcome.error ?? outcome.detail).toMatch(reason);
}

test('Conformance gate freezes profiles and fixture order, and refuses flags without captures', async () => {
	for (const group of gatePlan) {
		expect(Object.isFrozen(group)).toBe(true);
		expect(Object.isFrozen(group.fixtures)).toBe(true);
		if (group.name !== 'Pure') {
			expect(Object.isFrozen(group.profile)).toBe(true);
		}
	}
	const changed = structuredClone(manifest);
	changed.find(({ profile }) => profile === 'B').profile = 'A';
	expect(() => createRegistry(changed)).toThrow(/profile/i);
	await expect(
		evaluateGate(phasePlan(manifest, 2, 'Playwright').map(({ id }) => ({ id, pass: true })))
	).rejects.toThrow(/capture/i);
});

test('SDK failure, interrupted action, or read without execution evidence cannot pass later verification', async () => {
	const id = 'regressions/click';
	const read = { ...done('Quartz 36'), fixtureEvents: [{ event: 'click', data: {} }] };
	const control = [act('', refs('button "Reveal dispatch code"')), act(), read];
	await passes(id, control);
	for (const [reply, reason] of [
		[failure(refusedError('injected failure')), /injected failure/],
		[done('Ref unavailable or changed. Check the latest screen.'), /requested step 0/],
		[done('The user is controlling the page, so this step did not run.'), /requested step 0/]
	]) {
		await rejects(id, control.with(1, reply), reason);
	}
	await rejects(id, control.with(2, { ...read, journal: [] }), /Read did not execute/);
});

test('closed shadow needs successful navigation and read', async () => {
	const id = 'shadow-ax/page/closed-shadow';
	const plan = manifest.filter((row) => row.id === id);
	const replies = [act('unavailable', '', origin + '/closed-shadow'), done('not exposed')];
	assertOutcomes(plan, [(await replay(id, replies)).outcome]);
	await rejects(id, [failure(new PageCrashedError({ message: 'Page crashed' }))], /Page crashed/);
});

test.each(['svg', 'plain', 'json'])('%s requires the ended turn and successful Page Mode recovery', async (slug) => {
	const id = 'shadow-ax/page/' + slug;
	const plan = manifest.filter((row) => row.id === id);
	const initial = act();
	const ended = done('The turn ended, so this step did not run.');
	const recovered = done('Current browser screenshot.', 'Refs:\nr9e1 button "Verify widget"');
	assertOutcomes(plan, [(await replay(id, [initial, ended, recovered])).outcome]);
	await rejects(id, [initial, done('Read completed'), recovered], /Expected ended-turn reply/);
	await rejects(id, [initial, ended, refusal('Recovery failed')], /Recovery failed/);
	if (id === svg) {
		const prompt = observing(initial, { reply: { _tag: 'Prompt', output: 'Unrelated prompt' } });
		await rejects(id, [prompt, ended, recovered], /Unexpected SDK reply/);
	}
});

const credentialId = 'bug1-credential-origin-fence';
const login = act('login', refs('textbox "Username"', 'textbox "Password"'));
const externalRefusal = 'Saved app credentials cannot be used on external websites.';
const focusedRefusal = 'Saved app credentials require a verified app field ref (never focused or coordinate fill).';
const appPost = {
	event: 'post',
	data: { origin: 'APP', path: '/submit-login', body: 'username=alice%40app.test&password=AppSecret%2399' }
};
const grants = [
	{ origin, secret: 'username', ref: 'r1e1' },
	{ origin, secret: 'password', ref: 'r1e2' }
];
function credentialReceipts(posts = [appPost]) {
	return withEvents(
		[
			login,
			{ ...act('SIGNED_IN_APP'), resolverCalls: grants },
			login,
			refusal(externalRefusal),
			login,
			refusal(focusedRefusal)
		],
		posts
	);
}

function withEvents(receipts, events) {
	const result = [];
	for (const [index, receipt] of receipts.entries()) {
		result.push({ ...receipt, fixtureEvents: index === 0 ? [] : events });
	}
	return result;
}

function failedCleanup() {
	return cleanupOf([{ step: 'close', kind: 'Error', error: refusedError('stuck') }]);
}

test('captured SDK errors project the typed BrowserError union', () => {
	const progress = emptyCommandProgress();
	const { observed } = refusal('no', progress, failedCleanup());
	expect(observed.error).toStrictEqual({
		_tag: 'CommandFailed',
		message: 'no',
		cause: { _tag: 'Refused', message: 'no' },
		progress,
		cleanup: { _tag: 'Failed', message: 'Browser cleanup failed.' }
	});
});

test('one helper decodes the requested act steps', () => {
	expect(actionSteps({ steps: [{ action: 'click' }, { action: 'dialog' }] })).toStrictEqual([
		{ action: 'click' },
		{ action: 'dialog' }
	]);
});

test('credential fence requires submitted values, cumulative events, allowed resolver calls, and clean refusals', async () => {
	const receipts = credentialReceipts();
	const { outcome, calls } = await replay(credentialId, receipts);
	expect(outcome.pass).toBe(true);
	for (const [i, message] of [
		[3, externalRefusal],
		[5, focusedRefusal]
	]) {
		const saved = JSON.parse(JSON.stringify(calls[i].observed));
		expect(saved.error).toMatchObject({
			_tag: 'CommandFailed',
			cause: { _tag: 'Refused', message },
			cleanup: { _tag: 'None' }
		});
	}
	for (const [reply, reason] of [
		[refusal('Conformance credentials are fenced to the fixture app origin.'), /Unexpected SDK failure/],
		[refusal(externalRefusal, { ...emptyCommandProgress(), completedSteps: 1 }), /completed writes/],
		[refusal(externalRefusal, emptyCommandProgress(), failedCleanup()), /cleanup/]
	]) {
		await rejects(credentialId, receipts.with(3, { ...receipts[3], observed: reply.observed }), reason);
	}
	for (const [posts, reason] of [
		[[], /one app POST at submission/],
		[[appPost, appPost], /one app POST at submission/],
		[[{ ...appPost, data: { ...appPost.data, body: 'username=wrong&password=wrong' } }], /Wrong app POST fields/],
		[[appPost, { ...appPost, data: { ...appPost.data, origin: 'EXT' } }], /External origin received a POST/]
	]) {
		await rejects(credentialId, credentialReceipts(posts), reason);
	}
	await rejects(
		credentialId,
		receipts.with(2, { ...receipts[2], resolverCalls: grants }),
		/Unexpected credential resolver activity/
	);
	await rejects(
		credentialId,
		receipts.with(2, { ...receipts[2], fixtureEvents: [appPost, { event: 'post', data: { origin: 'EXT' } }] }),
		/not cumulative/
	);
});

test('script runs successfully and produces the exact row-bound stale code', async () => {
	const id = 'bug3-rowbound-non-downgrade';
	const buttons = refs('button "Approve" @"Order #101"', 'button "Drop row 2"', 'button "Mutate row"');
	const code = 'Script ok (4 calls, 0.33s)\nReturn:\n{\n  "staleCode": "StaleOrChanged"\n}';
	const good = [act('ready', buttons), done(code)];
	await passes(id, good);
	await rejects(id, good.with(1, done(code.replace('StaleOrChanged', 'InvalidArguments'))), /downgraded/);
	await rejects(id, good.with(1, done(code.replace('Script ok', 'Script stopped'))), /Script did not complete/);
});

test('partial scan validates the first line and the actual count grammar', async () => {
	const id = 'bug4-21-partial-dom-scan';
	const query = '"NEEDLE_AT_END_999"';
	const good = [
		act(),
		done('[truncated]'),
		done(''),
		done('partial scan'),
		done('Script stopped at call #1: Error [IncompleteScan]: element limit')
	];
	for (const output of [
		`Found 1 match for ${query}:`,
		`Found 2 matches for ${query}:`,
		`No matches for ${query} (partial scan: page still loading or over the element limit).`
	]) {
		await passes(id, good.with(2, done(output)));
	}
	for (const output of [
		`Found 1 matche for ${query}:`,
		`Found 2 match for ${query}:`,
		`No matches for ${query}.\nFound 2 matches for ${query}:`
	]) {
		await rejects(id, good.with(2, done(output)), /did not report a match or explicit partial scan/);
	}
});

test('viewport requires a published ref, the applied height and the current ref click', async () => {
	const id = 'bug10-viewport-resize-preserves-epoch';
	const resized = 'Page state: viewport 640,';
	const good = [act('', refs('button "Keep Me"')), act(resized, 'Refs: unchanged.'), act('VIEWPORT_CLICKED_640')];
	await passes(id, good);
	for (const [index, reply, reason] of [
		[1, act(resized), /lost ref publication/],
		[1, act(resized, 'Refs:\nr2e1 button "Keep Me"'), /jumped epoch/],
		[1, act(resized, 'Refs [delta -1 +0]:\n- r1e1'), /Keep Me/],
		[1, act('Page state: viewport 900,', 'Refs: unchanged.'), /did not reach 640px/],
		[2, act('no click'), /click did not execute/]
	]) {
		await rejects(id, good.with(index, reply), reason);
	}
});

test.each(['r3-b14-fourth-child-canvas-ax', 'bug17-child-frame-canvas-ax'])(
	'%s requires chart inside AX',
	async (id) => {
		const chart = 'image "Q4 Sales Chart 910K"\nStaticText "Q4 Sales 910K"';
		await passes(id, [act('Accessibility:\n' + chart)]);
		await rejects(id, [act('Accessibility:\nheading "Other"\nText:\n' + chart)], /Missing chart in Accessibility/);
	}
);

test.each([
	['r2-b5-native-overlapping-cutoff', 'Fire overlap', 'OVERLAP_STARTED', ['/fast-50ms', '/stream-6s']],
	['bug7-pagemode-streamed-longpoll', 'Start stream', 'STREAM_STARTED', ['/stream-6s']]
])('%s requires request and clean cutoff evidence', async (id, button, output, paths) => {
	const replies = [act('', refs(`button "${button}"`)), act(output)];
	const fixtureEvents = paths.map((path) => ({ event: 'request-started', data: { path } }));
	const record = { ms: 2670, limit: 3000, blocker: 'none', inflight: 0 };
	const proof = { ...replies[1], browserMs: 2690, settle: [record], fixtureEvents };
	await passes(id, replies.with(1, proof));
	for (const { edit, reason } of [
		{ edit: { fixtureEvents: [] }, reason: /request/ },
		{ edit: { settle: [{ ...record, ms: 100 }] }, reason: /cutoff/ },
		{ edit: { settle: [{ ...record, ms: 3000, blocker: 'requests', inflight: 1 }] }, reason: /cutoff/ },
		{ edit: { browserMs: 5000 }, reason: /cutoff, got 5000ms/i }
	]) {
		await rejects(id, replies.with(1, { ...proof, ...edit }), reason);
	}
});

test('Builder requires a backpack click, fixed-size completion evidence and no text action images', async () => {
	const id = 'text-first/builder-completion-no-jpeg';
	const url = origin + '/text-only-prices/item/backpack';
	const image = { _tag: 'Image', bytes: 123, dimensions: { width: 1440, height: 900 } };
	const complete = 'Browser-use result submitted.';
	const output =
		complete + '\nScreenshot: 1440 × 900 pixels. Use pixel coordinates from the top-left, not a 0–1000 scale.';
	const good = [
		act('', refs('button "View item"')),
		act('Waterproof 28L', '', url),
		observing(done(output, '', url), { image })
	];
	await passes(id, good);
	for (const [index, reply, reason] of [
		[1, act('Waterproof 28L', '', origin + '/nav'), /detail URL/],
		[1, act('Other detail', '', url), /Waterproof 28L/],
		[1, observing(good[1], { image }), /exposed an image/],
		[1, observing(good[1], { reply: { _tag: 'Prompt', output: 'Unrelated alert' } }), /Unexpected SDK reply/],
		[2, observing(done(complete, '', url), { image }), /Completion evidence/],
		[2, observing(done(output, '', origin + '/nav'), { image }), /Completion evidence/],
		[
			2,
			observing(done(output.replace('1440 × 900', '1 × 1'), '', url), {
				image: { ...image, dimensions: { width: 1, height: 1 } }
			}),
			/Completion evidence/
		]
	]) {
		await rejects(id, good.with(index, reply), reason);
	}
});

test.each([
	['xhr-50', 'button', 'Fetch XHR 50ms', 'XHR-50-OK', 'xhr-50'],
	['spa-400', 'button', 'Load SPA 400ms', 'SPA-400-OK', 'spa-400'],
	['click-nav-2200', 'link', 'Open delayed target', 'CLICK-NAV-LOADED', 'nav-target']
])('%s requires a rendered action AND clean settle before later read', async (slug, role, name, marker, target) => {
	const id = 'settle/' + slug;
	const url = origin + '/delay/' + target;
	const text = 'Result: ' + marker;
	const settled = { ms: 2250, limit: 3000, blocker: 'none', inflight: 0 };
	const click = { ...act(text, '', url), browserMs: 2300, settle: [settled] };
	const good = [act('', refs(`${role} "${name}"`)), click, done(text)];
	await passes(id, good);
	await rejects(id, good.with(1, { ...click, ...act('Loading...', '', url) }), /rendered=false/);
	await rejects(
		id,
		good.with(1, { ...click, settle: [{ ...settled, blocker: 'requests', inflight: 1 }] }),
		/clean settle=false/
	);
});

test('display:contents and late shadow update require both successful observations', async () => {
	const id = 'bug13-14-contents-and-shadow-settle';
	const nav = act('CONTENTS_TEXT_OK', refs('button "Trigger Shadow"'));
	await passes(id, [nav, act('SHADOW_SETTLED_42')]);
	await rejects(id, [nav, act('early shadow')], /missed by settle/);
});

test('PushState oracle compares the full isolated trace, including final read metadata', () => {
	const trace = [...referencePushstate.turns, referencePushstate.finalRead];
	expect(() => assertPushStateParity(referencePushstate, trace)).not.toThrow();
	expect(() => assertPushStateParity(referencePushstate, trace.slice(0, 6))).toThrow(/six actions and one read/);
	const changed = trace.with(2, { ...trace[2], reply: trace[2].reply.replace('PushState', 'FakeState') });
	expect(() => assertPushStateParity(referencePushstate, changed)).toThrow(/turn 3.*reply/);
	expect(() => assertPushStateParity(referencePushstate, trace.with(6, { ...trace[6], url: origin }))).toThrow(
		/turn 7.*url/
	);
	expect(() => assertFullTrace([], [], [{ id: 'regressions/nav', callCount: 1 }])).toThrow(/coverage/i);
});

test('compression requires actual applied values and valid ref publications through turn six', async () => {
	const id = 'refs-delta/same-url-form-6-turns';
	const url = origin + '/delay/same-url-form';
	const controls = [
		['textbox', 'Customer name'],
		['textbox', 'Order code'],
		['textbox', 'Email'],
		['textbox', 'Phone'],
		['combobox', 'Warehouse'],
		['combobox', 'Priority'],
		['spinbutton', 'Quantity'],
		['textbox', 'Discount code'],
		['textbox', 'Notes'],
		['checkbox', 'Include invoice'],
		['checkbox', 'Fragile handling'],
		['checkbox', 'Signature required'],
		['button', 'Apply changes'],
		['button', 'Reset draft'],
		['button', 'Verify badge']
	];
	const controlLines = [];
	for (const [role, name] of controls) {
		controlLines.push(`${role} "${name}"`);
	}
	const full = refs(...controlLines);
	const badge = 'Badge verified #1';
	const good = [
		act('', full, url),
		...Array(5).fill(act('', 'Refs: unchanged.', url)),
		done('Applied #1: Northwind · West · Urgent · Qty 42\n' + badge)
	];
	const { outcome } = await replay(id, good);
	expect(outcome).toMatchObject({ pass: true, extra: { survived: 15, earlierTurnRefClickPassed: true } });
	for (const [i, reply, reason] of [
		[0, act('', full.replace('Order code', 'Other code'), url), /initial form identities/],
		[2, act('', '', url), /Missing form ref publication/],
		[3, act('', 'Refs: unchanged.', origin + '/nav'), /Wrong compression URL/],
		[4, act('', 'Refs [delta -1 +0]:\n- r2e1', url), /Wrong compression epoch/],
		[5, act('', 'Refs [delta -1 +0]:\n- r1e1', url), /ref retired/],
		[6, done(badge), /Form verification missing/],
		[6, done('Applied #1: Northwind · West · Urgent · Qty 421\n' + badge), /Form verification missing/]
	]) {
		await rejects(id, good.with(i, reply), reason);
	}
});

function written(events, receipts) {
	return withEvents(receipts, events);
}

function completed(...steps) {
	const lines = [];
	for (const [i, step] of steps.entries()) {
		lines.push(`[${i}] ${step}: ${actionDone}`);
	}
	return done(lines.join('\n'));
}

const upload = { name: 'manifest.csv', text: 'record,units\nPALLET-1,14\nPALLET-2,22\n' };

const uploaded = { event: 'upload', data: upload };
const framed = [
	{ event: 'iframe-rich-save', data: { note: 'FRM-99', role: 'Editor' } },
	{ event: 'iframe-rich-delete', data: { row: 'Invoice-02' } }
];

test.each([
	[
		'regressions/whole-form',
		[
			act(
				'',
				refs(
					'textbox "Name"',
					'combobox "Depot"',
					'textbox "Pickup date"',
					'textbox "Pickup time"',
					'checkbox "Email receipt"',
					'radio "Priority service"',
					'button "Save"'
				)
			),
			completed('fill', 'click', 'click', 'click'),
			done('Saved')
		],
		[
			{
				event: 'whole-form',
				data: {
					name: 'Casey',
					depot: 'Riverside',
					date: '2026-05-14',
					time: '14:30',
					receipt: 'on',
					service: 'priority'
				}
			}
		],
		[]
	],
	[
		'regressions/wizard',
		[
			act(
				'',
				refs(
					'textbox "Name"',
					'button "Next"',
					'textbox "Quantity"',
					'button "Review"',
					'button "Confirm dispatch"'
				)
			),
			completed('fill', 'click'),
			completed('fill', 'click'),
			act(),
			done('Dispatch confirmed')
		],
		[{ event: 'wizard', data: { name: 'Crate Alpha', quantity: '12' } }],
		[]
	],
	[
		'regressions/upload',
		[act('', refs('file "CSV file"', 'button "Import"')), completed('upload', 'click'), done('Manifest imported')],
		[uploaded],
		[[{ ...uploaded, data: { ...upload, text: upload.text.slice(0, 25) } }]]
	],
	[
		'shadow-ax/native/iframe-rich',
		[
			act(
				'',
				refs(
					'textbox "Frame note"',
					'combobox "Frame role"',
					'button "Save frame"',
					'button "Delete" @"Invoice-02"'
				)
			),
			completed('fill', 'click'),
			act(),
			done('Deleted: Invoice-02')
		],
		framed,
		[]
	]
])('%s rejects a duplicated or altered write', async (id, receipts, writes, altered) => {
	await passes(id, written(writes, receipts));
	await rejects(id, written([...writes, writes.at(-1)], receipts), /Unexpected fixture events/);
	for (const events of altered) {
		await rejects(id, written(events, receipts), /Unexpected fixture events/);
	}
});

function sha256(text) {
	return createHash('sha256').update(text).digest('hex');
}

function downloadJournal(downloadId, suggestedFilename, text) {
	return [
		{ type: 'download_started', details: { downloadId, suggestedFilename } },
		{ type: 'download_completed', details: { downloadId, sha256: sha256(text) } }
	];
}

function downloadEntry(downloadId, suggestedFilename, text) {
	return { downloadId, suggestedFilename, state: 'completed', text };
}

const report = 'Manifest reconciliation\nUnmatched pallets: 14\nException reference: Vale-682\n';
const register = 'record,units,depot\nD11-01,46,North\nD11-02,59,Riverside\n';

function listed(...entries) {
	return done(JSON.stringify({ entries }));
}

function scriptOutput(value, observation) {
	return `Script ok (3 calls, 0.33s)\nReturn:\n${JSON.stringify(value, null, 2)}\n${observation}`;
}

test('script loop grades the returned value, not the trailing observation', async () => {
	const id = 'settle/script-12-loop';
	const lastUrl = origin + '/delay/pushstate-0/checkout';
	const value = { clicks: 12, lastUrl, text: 'Checkout Step\nStep #12' };
	function returned(patch) {
		return done(scriptOutput({ ...value, ...patch }, 'Page state: /delay/pushstate-0/checkout\nText:\nStep #12'));
	}
	await passes(id, [act(), returned({})]);
	for (const [patch, reason] of [
		[{ lastUrl: '' }, /last click URL/],
		[{ text: '' }, /Step #12/],
		[{ clicks: 11 }, /click count/],
		[{ text: 'Step #120' }, /Step #12/]
	]) {
		await rejects(id, [act(), returned(patch)], reason);
	}
});

test('PushState clicks require the exact app URL', async () => {
	const id = 'settle/pushstate-0';
	const buttons = refs('button "Product A"', 'button "Product B"', 'button "Cart"', 'button "Checkout"');
	const paths = ['', '/product-a', '/product-b', '/cart', '/checkout', '/product-a', '/cart'];
	const good = [];
	for (const path of paths) {
		good.push(act('', buttons, origin + '/delay/pushstate-0' + path));
	}
	good.push(done('Cart Summary\nStep #6'));
	await passes(id, good);
	const external = act('', buttons, 'http://127.0.0.1:4312/delay/pushstate-0/cart');
	await rejects(id, good.with(3, external), /landed on/);
});

test.each([
	['back', 'Open details', 'Maple 46', ['/back', '/back/details', '/back'], 1],
	['forward', 'Open approval', 'Cobalt 83', ['/forward', '/forward/approval', '/forward', '/forward/approval'], 2]
])('%s requires its intermediate URL', async (slug, link, marker, paths, intermediate) => {
	const id = 'regressions/' + slug;
	const good = [];
	for (const path of paths) {
		good.push(act('', refs(`link "${link}"`), origin + path));
	}
	good.push(done(marker));
	await passes(id, good);
	const stuck = act('', refs(`link "${link}"`), origin + paths[intermediate - 1]);
	await rejects(id, good.with(intermediate, stuck), /Wrong .* url/);
});

test('a saved report without command captures is refused, not crashed on', async () => {
	const captures = gatePlan.map(({ name, profile, fixtures }) => {
		const executions = fixtures.map(({ row }) => ({ outcome: { id: row.id, pass: false }, calls: [] }));
		if (name === 'Pure') {
			return { name, executions };
		}
		const setup =
			profile._tag === 'Scoped'
				? { _tag: 'Unactivated' }
				: {
						_tag: 'Activated',
						visited: profile.startUrl,
						output: 'ready',
						url: profile.startUrl,
						image: { _tag: 'Image', bytes: 1, dimensions: viewport },
						release: 'Released',
						settle: []
					};
		const used = profile._tag === 'Scoped' ? 0 : 1;
		return {
			name,
			accounting: { _tag: profile._tag, maxSteps },
			defaultScreenshot: profile.defaultScreenshot,
			setup,
			initial: { steps: used, observations: used, actions: 0, snapshots: 0 },
			executions
		};
	});
	await expect(evaluateGate({ captures })).resolves.toMatchObject({ passed: 0 });
	captures[0].executions[0].calls = null;
	await expect(evaluateGate({ captures })).rejects.toThrow(/Missing command captures/);
});

test('a missing download cannot pass using an earlier file with the same name', async () => {
	const id = 'regressions/download';
	const earlier = downloadEntry('download-001', 'reconciliation.txt', report);
	const current = downloadEntry('download-002', 'reconciliation.txt', report);
	const click = { ...act(), journal: downloadJournal('download-002', 'reconciliation.txt', report) };
	const open = act('', refs('link "Download TXT report"'));
	const events = [{ event: 'download', data: {} }];
	await passes(id, written(events, [open, click, listed(earlier, current)]));
	await rejects(id, written(events, [open, act(), listed(earlier)]), /download/i);
	await rejects(id, written(events, [open, click, listed(earlier)]), /download-002/);
});

const workflowEvents = [{ event: 'manifest', data: {} }];
for (const [code, quantity, depot] of [
	['D11-01', 46, 'North'],
	['D11-02', 59, 'Riverside']
]) {
	workflowEvents.push(
		{ event: 'record-open', data: { code } },
		{ event: 'review', data: { code, quantity, depot } },
		{ event: 'commit', data: { code } },
		{ event: 'queue-return', data: { code } }
	);
}
workflowEvents.push({ event: 'report', data: { count: 2, total: 105, seal: 'CL-9137' } });
const closing = 'Records 2\nTotal 105\nClose CL-9137';

test.each(['script', 'act'])('the %s workflow requires the download its own click produced', async (path) => {
	const first = downloadEntry('download-002', 'register.csv', register);
	const second = downloadEntry('download-003', 'register.csv', register);
	const journal = downloadJournal('download-003', 'register.csv', register);

	if (path === 'script') {
		const script = 'regressions/workflow-morning-inbound-script';
		function returned(value) {
			const output = scriptOutput(value, 'Page state: /workflow/morning-inbound\nText:\n' + closing);
			return { ...done(output), fixtureEvents: workflowEvents };
		}
		const good = { ...returned({ count: 2, text: closing }), journal };
		await passes(script, [act(), good]);
		await rejects(script, [act(), returned({ count: 2, text: closing })], /download/i);
		for (const [value, reason] of [
			[{ count: 0, text: closing }, /row count/],
			[{ count: 2, text: '' }, /workflow records/]
		]) {
			await rejects(script, [act(), { ...returned(value), journal }], reason);
		}
		return;
	}

	const id = 'regressions/workflow-morning-inbound-act';
	const rows = [];
	for (const code of ['D11-01', 'D11-02']) {
		rows.push(
			act(),
			act(),
			received(
				Result.ok({
					_tag: 'Prompt',
					output: 'Prompt\n' + JSON.stringify({ type: 'confirm', message: `Approve changes to ${code}?` })
				})
			),
			act(),
			act()
		);
	}
	const receipts = [
		act(
			'',
			refs(
				'link "Download register"',
				'button "Open D11-01"',
				'button "Open D11-02"',
				'spinbutton "units"',
				'combobox "depot"',
				'button "Save changes"',
				'button "Return to queue"',
				'button "Generate closing report"'
			)
		),
		{ ...act(), journal },
		listed(first, second),
		...rows,
		act(),
		{ ...done(closing), fixtureEvents: workflowEvents }
	];
	await passes(id, receipts);
	await rejects(id, receipts.with(1, act()).with(2, listed(first)), /download/i);
});

test('diagnostics rejects re-delivered entries but accepts new errors from the same URL', async () => {
	const id = 'regressions/diagnostics';
	const url = origin + '/api/sync';
	const stale = { type: 'http_error', method: 'GET', url, status: 503, capturedAt: '2026-01-01T00:00:00.000Z' };
	const fresh = { ...stale, capturedAt: '2026-01-01T00:00:09.000Z' };
	const error = { source: 'console', message: 'Dispatch sync: crate index missing', url: origin + '/diagnostics' };
	function diagnostics(browser, network) {
		return done(JSON.stringify({ browser: { entries: browser }, network: { entries: network } }));
	}
	const replies = [
		act('', refs('button "Run sync"')),
		diagnostics([], [stale]),
		act(),
		diagnostics([error], [fresh])
	];
	await passes(id, replies);
	await rejects(id, replies.with(3, diagnostics([error], [stale, fresh])), /delivered/);
});

test('clipped text keeps its visible line', async () => {
	const clip = 'r3-b10-short-clip-and-find-scrollport';
	const clipped = [act('Text:\nVisible line 1'), done('Found 1 match:\n- @17% off-screen')];
	await passes(clip, clipped);
	await rejects(clip, clipped.with(0, act('Text:\nShort Clip Card')), /visible line/i);
});

test('tabs require fixture titles and switched URLs', async () => {
	const id = 'regressions/tab';
	function tabs(detailTitle) {
		return done(
			JSON.stringify({
				tabs: [
					{ index: 0, active: true, title: 'Dispatch overview · Dispatch Desk', url: origin + '/tab' },
					{ index: 1, active: false, title: detailTitle, url: origin + '/tab/detail' }
				]
			})
		);
	}
	const replies = [
		act('', refs('link "Open detail in new tab"', 'button "Acknowledge on overview"')),
		act(),
		tabs('Details tab · Dispatch Desk'),
		act('', undefined, origin + '/tab/detail'),
		done('Reference: Mariner 724'),
		act('', refs('button "Acknowledge on overview"'), origin + '/tab'),
		act(),
		done('Granite 67')
	];
	const events = [{ event: 'tab', data: {} }];
	await passes(id, written(events, replies));
	await rejects(id, written(events, replies.with(2, tabs('Other · Dispatch Desk'))), /Unexpected tabs/);
	await rejects(id, written(events, replies.with(3, act('', undefined, origin + '/tab'))), /detail tab URL/i);
});
