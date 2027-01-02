import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

import { REF_MESSAGES } from '../../src/core/commands.ts';
import { requireCutoff } from './cutoff.ts';
import type { FixtureEvent } from './fixture-lifetime.ts';
import type { Check, ScenarioTools } from './registry.ts';
import { APP_ORIGIN, RefTracker, extractRefsBlock, publishedEpoch } from './scenarios.ts';
import { click, navigate, navigateTracked, slowNavigation } from './tools.ts';

const EXTERNAL_ORIGIN = 'http://127.0.0.1:4312';
const EXTERNAL_REFUSAL = 'Saved app credentials cannot be used on external websites.';
const FOCUSED_REFUSAL = 'Saved app credentials require a verified app field ref (never focused or coordinate fill).';

function loginFields(refs: RefTracker) {
	return [
		{ ref: refs.require({ name: 'Username' }), secret: 'username' as const },
		{ ref: refs.require({ name: 'Password' }), secret: 'password' as const }
	];
}

function fill(fields: ReturnType<typeof loginFields>) {
	return { steps: [{ action: 'fill', fields, submit: true }] };
}

function assertChartAx(output: string) {
	const section = /^Accessibility:\n((?:(?!^[A-Z][A-Za-z ]*:).*(?:\n|$))*)/m.exec(output)?.[1];
	assert(section && /^image "Q4 Sales Chart 910K"$/m.test(section), 'Missing chart in Accessibility: ' + output);
	assert.match(section, /^StaticText "Q4 Sales 910K"$/m);
}

function assertAppPost(events: readonly FixtureEvent[]) {
	const posts = [];
	for (const { event, data } of events) {
		if (event === 'post') {
			posts.push(data);
		}
	}
	assert(!posts.some(({ origin }) => origin === 'EXT'), 'External origin received a POST');
	assert.equal(posts.length, 1, 'Expected exactly one app POST at submission');
	const [post] = posts;
	assert(post, 'Missing app POST');
	assert.equal(post.origin, 'APP');
	assert.equal(post.path, '/submit-login');
	assert(typeof post.body === 'string', 'The app POST has no body');
	assert.deepEqual(
		[...new URLSearchParams(post.body).entries()].sort(([a], [b]) => a.localeCompare(b)),
		[
			['password', 'AppSecret#99'],
			['username', 'alice@app.test']
		],
		'Wrong app POST fields'
	);
}

async function waitAfterLoad(
	command: ScenarioTools['command'],
	path: string,
	until: { text: string } | { gone: string }
) {
	const reply = await command('act', {
		steps: [
			{ action: 'navigate', url: APP_ORIGIN + path },
			{ action: 'wait', ...until }
		]
	});
	const elapsed = Math.round(reply.browserMs);
	assert(elapsed >= 1200 && elapsed <= 2500, `Condition wait returned after ${elapsed}ms: ${reply.output}`);
	const waited = /^\[1\] wait: Text (?:showed|was gone) after (\d+\.\d) s\.$/m.exec(reply.output)?.[1];
	return { reply, detail: `returned ${elapsed}ms after navigate (wait step ${waited} s)` };
}

export function defineNative(check: Check): void {
	check('bug1-credential-origin-fence', async ({ command, refuse, getEvents }) => {
		const appFields = loginFields(await navigateTracked(command, '/login'));
		const app = await command('act', fill(appFields), {
			expectedResolverCalls: appFields.map(({ ref, secret }) => ({ origin: APP_ORIGIN, ref, secret }))
		});
		assert(app.output.includes('SIGNED_IN_APP'), 'App login did not succeed: ' + app.output);
		assertAppPost(app.fixtureEvents);
		const externalFields = loginFields(await navigateTracked(command, '/phish-login', EXTERNAL_ORIGIN));
		await refuse('act', fill(externalFields), EXTERNAL_REFUSAL);
		await navigate(command, '/login');
		await refuse('act', { steps: [{ action: 'fill', fields: [{ secret: 'password' }] }] }, FOCUSED_REFUSAL);
		assertAppPost(getEvents());
		return 'exact app POST and two SDK refusals; resolver calls 2/0/0';
	});
	check('bug2-virtualized-row-ref-recycling', async ({ command }) => {
		const t = await navigateTracked(command, '/virtual-table');
		const oldApprove = t.require({ name: 'Approve', row: 'Order #101' });

		const r2 = await click(command, t.require({ name: 'Scroll virtual window' }));
		const parsed = t.update(r2);
		const newApprove = t.require({ name: 'Approve', row: 'Order #202' });
		assert(newApprove !== oldApprove, `Recycled DOM button reused old ref ID ${oldApprove} for Order #202!`);
		assert(
			parsed.removed.includes(oldApprove),
			`Old ref ${oldApprove} was not retired in delta: ${extractRefsBlock(r2)}`
		);

		const staleClick = await click(command, oldApprove, {
			expectation: { _tag: 'Reported', prefix: REF_MESSAGES.StaleOrChanged }
		});
		assert(
			!staleClick.output.includes('APPROVED:Order #202'),
			`Clicking retired ref ${oldApprove} clicked recycled row! Output: ${staleClick.output}`
		);
		return `retired ${oldApprove}, minted ${newApprove}, stale click refused`;
	});

	check('bug3-rowbound-non-downgrade', async ({ command }) => {
		const t = await navigateTracked(command, '/row-bound-single');
		const rbRef = t.require({ name: 'Approve', row: 'Order #101' });
		const drop2Ref = t.require({ name: 'Drop row 2' });
		const mutRef = t.require({ name: 'Mutate row' });

		const sc = await command('script', {
			code: `
					await browser.click(${JSON.stringify(drop2Ref)});
					await browser.click({ name: 'Approve', role: 'button' });
					await browser.click(${JSON.stringify(mutRef)});
					try { await browser.click(${JSON.stringify(rbRef)}); } catch (error) { return { staleCode: error.code }; }
					return { staleCode: 'ClickSucceeded' };
				`
		});
		assert(
			/^Return:\n\{\n  "staleCode": "StaleOrChanged"\n\}$/m.test(sc.output),
			`RowBound ref ${rbRef} was downgraded by bare live lookup and clicked mutated row! ${sc.output}`
		);
		return `original RowBound ${rbRef} not downgraded by bare live lookup after row 2 dropped`;
	});

	check('bug4-21-partial-dom-scan', async ({ command }) => {
		await navigate(command, '/oversized-dom');
		const readRes = await command('read', { mode: 'text', scope: 'page' });
		assert(
			/^\[truncated\]$/m.test(readRes.output),
			`Oversized page read did not signal truncation/incomplete coverage: ${readRes.output}`
		);
		const findRes = await command('read', { mode: 'find', query: 'NEEDLE_AT_END_999' });
		const [head = ''] = findRes.output.split('\n', 1);
		assert.match(
			head,
			/^(?:(?:Found (?:1 match|(?:[2-9]|[1-9]\d+) matches) for "NEEDLE_AT_END_999"(?: \(scrolled to match\))?(?: \(partial scan: page still loading or over the element limit\))?:)|No matches for "NEEDLE_AT_END_999" \(partial scan: page still loading or over the element limit\)\.)$/,
			'Oversized find did not report a match or explicit partial scan'
		);
		const dialogRes = await command('read', { mode: 'text', scope: 'dialog' });
		assert(
			/partial scan/i.test(dialogRes.output),
			`Oversized dialog discovery falsely reported clean absence: ${dialogRes.output}`
		);
		await command(
			'script',
			{
				code: `await browser.click({ name: 'Save', role: 'button' }); return 'clicked';`
			},
			{ expectation: { _tag: 'Reported', prefix: 'Script stopped at call #1: Error [IncompleteScan]:' } }
		);
		return `read, find & dialog flagged partial scan; live lookup reported IncompleteScan`;
	});

	check('r2-b5-native-overlapping-cutoff', async ({ command }) => {
		const t = await navigateTracked(command, '/overlap-longpoll');
		const reply = await click(command, t.require({ name: 'Fire overlap' }));
		const elapsed = requireCutoff(reply, 'OVERLAP_STARTED', ['/fast-50ms', '/stream-6s'], 2920);
		return `overlapping 50ms + 6s requests cut off cleanly in ${Math.round(elapsed)}ms`;
	});

	check('bug6-slow-ttfb-click-nav', async ({ command }) => {
		const elapsed = await slowNavigation(command);
		return `settled on slow destination after ${elapsed}ms`;
	});

	check('bug9-empty-observation-epoch-retention', async ({ command }) => {
		const t = new RefTracker();
		const r1 = await navigate(command, '/filter-empty');
		const epoch1 = publishedEpoch(t.update(r1));
		const clearRef = t.require({ name: 'Clear all' });
		const extraRef = t.require({ name: 'Item A' });

		const r2 = await click(command, clearRef);
		const p2 = t.update(r2);
		assert(
			p2.removed.includes(clearRef) && p2.removed.includes(extraRef),
			`Empty observation did not publish removals for ${clearRef}, ${extraRef}: ${extractRefsBlock(r2)}`
		);

		const r3 = await command('act', { steps: [{ action: 'keypress', key: 'r' }] });
		assert.equal(publishedEpoch(t.update(r3)), epoch1, 'Epoch jumped after empty observation');
		t.require({ name: 'Restored' });
		return `published -removals on empty, stayed in epoch ${epoch1}`;
	});

	check('bug10-viewport-resize-preserves-epoch', async ({ command }) => {
		const t = new RefTracker();
		const r1 = await navigate(command, '/viewport-stable');
		const epoch1 = publishedEpoch(t.update(r1));
		const stayRef = t.require({ name: 'Keep Me' });
		const r2 = await command('act', { steps: [{ action: 'viewport', width: 900, height: 640 }] });
		const p2 = t.update(r2);
		assert(
			p2._tag === 'Unchanged' || (p2._tag !== 'Absent' && p2.epoch === epoch1),
			'Viewport resize lost ref publication or jumped epoch from ' + epoch1
		);
		assert.equal(t.require({ name: 'Keep Me' }), stayRef, 'Viewport resize retired the Keep Me ref');
		assert.match(r2.output, /^Page state: .*\bviewport 640,/m, 'Viewport did not reach 640px');
		const r3 = await click(command, stayRef);
		assert.match(r3.output, /^VIEWPORT_CLICKED_640$/m, 'Same-epoch click did not execute at the resized viewport');
		return `kept epoch ${epoch1} across viewport resize and clicked ${stayRef}`;
	});

	check('bug11-overflow-clipped-text', async ({ command }) => {
		const r = await navigate(command, '/overflow-clip');
		assert(r.output.includes('VISIBLE_TOP_ROW'), `Missing visible row: ${r.output}`);
		assert(!r.output.includes('CLIPPED_HIDDEN_ROW'), `Overflow-clipped row leaked into Text: ${r.output}`);
		return 'visible row included, overflow-clipped row excluded';
	});

	check('bug13-14-contents-and-shadow-settle', async ({ command }) => {
		const r1 = await navigate(command, '/contents-and-shadow');
		assert(r1.output.includes('CONTENTS_TEXT_OK'), `display:contents text missing: ${r1.output}`);
		const t = new RefTracker();
		t.update(r1);
		const r2 = await click(command, t.require({ name: 'Trigger Shadow' }));
		assert(r2.output.includes('SHADOW_SETTLED_42'), `Delayed open-shadow update missed by settle: ${r2.output}`);
		return 'display:contents visible & clickable, delayed shadow mutation settled';
	});

	check('r2-b1-hidden-input-row-no-reuse', async ({ command }) => {
		const t = await navigateTracked(command, '/virtual-table-hidden');
		t.require({ name: 'Next window' });
		const editRefs = t.list().filter((e) => e.name === 'Edit');
		assert(
			editRefs.length === 0,
			`Unverifiable hidden-input repeating rows MUST NOT be advertised as Direct refs! Got: ${JSON.stringify(editRefs)}`
		);
		return 'unverifiable hidden-input repeating rows withheld from Direct refs (zero wrong-record risk)';
	});

	check('r3-b10-short-clip-and-find-scrollport', async ({ command }) => {
		const r = await navigate(command, '/short-clip-card');
		assert(r.output.split('\n').includes('Visible line 1'), `Missing clipped card's visible line: ${r.output}`);
		assert(!r.output.includes('HiddenTail99'), `Short clipped hidden tail leaked into Text: ${r.output}`);
		const f = await command('read', { mode: 'find', query: 'HiddenTail99', scroll: false });
		assert(
			f.output.includes('off-screen') && !f.output.includes('visible ('),
			`Scrollport-clipped match falsely reported visible: ${f.output}`
		);
		return 'short clipped tail excluded from Text: and reported off-screen in find';
	});

	check('r3-b13-late-shadow-mid-wait', async ({ command }) => {
		const t = await navigateTracked(command, '/late-shadow-wait');
		const r2 = await click(command, t.require({ name: 'Attach late shadow' }));
		assert(
			r2.output.includes('LATE_SHADOW_DONE_99'),
			`Late shadow root attachment escaped quiet wait: ${r2.output}`
		);
		return 'late shadow attachment discovered during active quiet wait (LATE_SHADOW_DONE_99)';
	});

	check('r3-b14-fourth-child-canvas-ax', async ({ command }) => {
		const r = await navigate(command, '/four-iframes-canvas');
		assertChartAx(r.output);
		return '4th child-iframe canvas prioritized and captured in Accessibility:';
	});

	check('r2-b10-contents-find', async ({ command }) => {
		await navigate(command, '/contents-find');
		const res = await command('read', { mode: 'find', query: 'DIRECT_CONTENTS_NEEDLE', scroll: false });
		assert(res.output.includes('Found 1 match'), `findInPage missed display:contents direct text: ${res.output}`);
		return 'findInPage matched direct text inside display:contents';
	});

	check('r2-b12-zero-area-iframe', async ({ command }) => {
		const t = await navigateTracked(command, '/zero-iframe');
		const emails = t.list().filter((e) => e.name === 'Email');
		assert(emails.length === 1, `Expected 1 visible Email ref (zero-area iframe excluded), got ${emails.length}`);
		return 'zero-area iframe excluded from refs';
	});

	check('bug17-child-frame-canvas-ax', async ({ command }) => {
		const r = await navigate(command, '/iframe-canvas');
		assertChartAx(r.output);
		return 'child-frame canvas captured in Accessibility:';
	});

	check('condition-wait-text-appears', async ({ command }) => {
		const { reply, detail } = await waitAfterLoad(command, '/wait-appear', { text: 'RECORDS_READY_15' });
		assert.match(reply.output, /^Text:[^]*RECORDS_READY_15/m, 'Awaited text missing from Text: ' + reply.output);
		return detail;
	});

	check('condition-wait-loading-gone', async ({ command }) => {
		const { reply, detail } = await waitAfterLoad(command, '/wait-loading', { gone: 'Loading' });
		assert(!reply.output.includes('Loading…'), 'Loading text still shown: ' + reply.output);
		return detail;
	});

	check('condition-wait-already-present', async ({ command }) => {
		await navigate(command, '/wait-present');
		const reply = await command('act', { steps: [{ action: 'wait', text: 'rows_present_7' }] });
		const elapsed = Math.round(reply.browserMs);
		assert(elapsed < 600, `Present text took ${elapsed}ms`);
		assert.match(reply.output.split('\n')[0] ?? '', /^Text showed after 0\.[0-5] s\.$/);
		return `present text returned after ${elapsed}ms`;
	});

	check('condition-wait-hidden-gone', async ({ command }) => {
		await navigate(command, '/wait-hidden');
		const reply = await command('act', { steps: [{ action: 'wait', gone: 'SPINNER_HIDDEN' }] });
		const elapsed = Math.round(reply.browserMs);
		assert(elapsed < 600, `Hidden text took ${elapsed}ms`);
		assert.match(reply.output.split('\n')[0] ?? '', /^Text was gone after 0\.[0-5] s\.$/);
		return `display:none text counted as gone after ${elapsed}ms`;
	});

	check('condition-wait-spans-redirect', async ({ command }) => {
		const { reply, detail } = await waitAfterLoad(command, '/wait-redirect', { text: 'REDIRECT_ARRIVED_31' });
		assert.equal(reply.url, APP_ORIGIN + '/wait-redirect-dest', 'Wrong final url');
		return detail;
	});

	check('condition-wait-script-pushback', async ({ command }) => {
		await navigate(command, '/wait-present');
		const reply = await command(
			'script',
			{ code: "await browser.wait({ text: 'ROWS_PRESENT_7' }); await browser.wait(200); return 'waited';" },
			{ expectation: { _tag: 'Reported', prefix: 'Script ok (' } }
		);
		const [header = '', note] = reply.output.split('\n');
		assert.match(header, /^Script ok \(2 calls, \d+\.\d{2}s; 1 timed wait \d+\.\d{2}s\)$/);
		assert.equal(
			note,
			'Note: actions auto-settle; timed waits only pace polling. If still loading, use browser.wait({ gone }) or browser.wait({ text }).'
		);
		return header;
	});

	check('condition-wait-dialog-act', async ({ command }) => {
		await navigate(command, '/wait-dialog');
		const waited = await command(
			'act',
			{ steps: [{ action: 'wait', text: 'NEVER_SHOWN' }] },
			{ expectation: { _tag: 'Prompt', type: 'alert', message: 'WAIT_INTERRUPT_9' } }
		);
		// EDGE_CASE: The answer arrives after the wait's own 10 s deadline.
		await sleep(10_500);
		const reply = await command('act', { steps: [{ action: 'dialog', decision: 'accept' }] });
		assert(reply.output.includes('AFTER_DIALOG_9'), 'Page did not continue: ' + reply.output);
		return `wait gave way to the alert after ${Math.round(waited.browserMs)}ms; answered 10.5 s later`;
	});

	check('condition-wait-dialog-script', async ({ command }) => {
		const reply = await command(
			'script',
			{
				code: `await browser.navigate('${APP_ORIGIN}/wait-dialog');
					const waited = await browser.wait({ text: 'NEVER_SHOWN' });
					const answered = await browser.dialog('accept');
					return [waited.ok, waited.dialog.message, answered.ok];`
			},
			{ expectation: { _tag: 'Reported', prefix: 'Script ok (' } }
		);
		assert.match(
			reply.output,
			/Return:\n\[\s*true,\s*"WAIT_INTERRUPT_9",\s*true\s*\]/,
			'Script did not answer the dialog: ' + reply.output
		);
		assert(reply.output.includes('AFTER_DIALOG_9'), 'Page did not continue: ' + reply.output);
		return 'script wait returned the dialog, answered it and finished';
	});
}
