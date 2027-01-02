import type { Browser, Page } from 'playwright-core';
import { beforeAll, describe, expect, onTestFinished, test } from 'vite-plus/test';

import type { FindInPageResult, FindRefResult, RefCandidate, ResolveRefResult } from '../../src/core/browser-wire.ts';
import { nativeInitScript, pageCall } from '../../src/generated/injected-sources.ts';
import { launchFixtureChromium } from '../fixtures/playwright.ts';

const buttons = `<!doctype html>
<style>
button { position: absolute; padding: 0; border: 0; font: 12px monospace; white-space: nowrap }
</style>
<button style="left: 360px; top: 140px">Save</button>
<button style="left: 380px; top: 20px">Past edge</button>`;

function frame(html: string, scale: number, width: number, height: number, extraStyle = '') {
	const srcdoc = html.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
	return `<iframe style="display: block; width: ${width}px; height: ${height}px; padding: 12px; border: 8px solid;
		overflow: clip; transform: scale(${scale}); transform-origin: top left; ${extraStyle}" srcdoc="${srcdoc}"></iframe>`;
}

const scaled = frame(buttons, 1.2, 400, 160);

function responsive(scale: number) {
	return `<div style="width: 1000px">
		<div style="position: relative; width: calc(100% / 3); height: 80px; overflow: hidden; border-inline: 4px solid;
			transform: scale(${scale}); transform-origin: top left">
			<button style="position: absolute; left: 0; top: 0; padding: 0; border: 0">Save</button>
		</div>
	</div>`;
}

function svgClip(width: number, scale: number) {
	return `<svg width="${width}" height="320" style="display: block; overflow: hidden;
		transform: scale(${scale}); transform-origin: top left">
		<foreignObject width="600" height="320" style="overflow: visible">${scaled}</foreignObject>
	</svg>`;
}

function zoomed(zoom: number) {
	return `<div style="width: 1000px; zoom: ${zoom}">
		<div style="width: calc(100% / 3); height: 40px; overflow: hidden; border: 1px solid; text-align: right">
			<button style="border: 0; padding: 0">Save</button>
		</div>
	</div>`;
}

function rtlScroller(scrollbarStyle: string) {
	return `<style>${scrollbarStyle}</style>
<div id="scroller" style="position: relative; width: 300px; height: 80px; box-sizing: border-box; overflow: scroll;
	direction: rtl; border: 1px solid; padding: 4px">
	<button style="position: absolute; top: 5px; left: 0; border: 0; padding: 0">Save</button>
</div>`;
}

const styledScroller = rtlScroller('#scroller::-webkit-scrollbar { width: 11px; height: 11px }');

function zoom11(html: string) {
	return `<div style="zoom: 1.1">${html}</div>`;
}

// EDGE_CASE: The span ends 1/64 to 1/32 CSS px before its text does, so Chromium paints an ellipsis.
function truncated(scale: number) {
	return `<button style="border: 0; padding: 0; transform-origin: top left">
		<span style="display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis">Save</span>
	</button>
	<script>
		const span = document.querySelector('span');
		const range = document.createRange();
		range.selectNodeContents(span);
		span.style.width = (Math.ceil(range.getBoundingClientRect().width * 64) - 2) / 64 + 'px';
		span.parentElement.style.transform = 'scale(${scale})';
	</script>`;
}

const save = '<button style="border: 0; padding: 0; font: 12px monospace">Save</button>';

function table(style: string, body: string) {
	return `<table style="${style}">${body}</table>`;
}

const collapsed = 'border-collapse: collapse; width: 120px; table-layout: fixed';

function zoomedCell(zoom: number, border: number, align: 'left' | 'right', width: string) {
	const style = `border-collapse: collapse; width: ${width}; table-layout: fixed`;
	const cell = `border: ${border}px solid; padding: 0; overflow: hidden; text-align: ${align}`;
	return `<div style="zoom: ${zoom}">${table(style, `<tr><td style="${cell}">${save}</td><td style="border: ${border}px solid">B</td></tr>`)}</div>`;
}

function mirrored(mirror: string, offset: number) {
	return `<div style="width: 200px; height: 60px; overflow: hidden; border: 0 solid; border-bottom-width: 20px;
		${mirror}"><button style="display: block; height: 20px; border: 0; padding: 0; margin-top: ${offset}px;
		${mirror}">Save</button></div>`;
}

const mirroredTwice = `<div style="transform: scaleY(-1)">${mirrored('transform: scaleY(-1)', 40).replaceAll(
	'border-bottom-width',
	'border-top-width'
)}</div>`;

// EDGE_CASE: Headless hides scrollbars by default; only scrollbar cases show them, as they reflow iframes.
const showScrollbars = '--blink-settings=hideScrollbars=false';
const launches = {
	plain: [],
	styledScrollbars: [showScrollbars],
	// EDGE_CASE: macOS overlays its native scrollbars, which would leave no gutter.
	nativeScrollbars: [showScrollbars, '--disable-features=OverlayScrollbar,OverlayScrollbars'],
	doubleDensity: ['--force-device-scale-factor=2']
} satisfies Record<string, string[]>;

const cases: { name: string; html: string; visible: boolean; launch?: keyof typeof launches }[] = [
	{ name: 'scaled iframe', html: scaled, visible: true },
	{ name: 'unscaled iframe', html: frame(buttons, 1, 400, 160), visible: true },
	{
		name: 'nested scaled iframes',
		html: frame(`<!doctype html><body style="margin: 0">${scaled}`, 1.2, 560, 240),
		visible: true
	},
	{
		name: 'ancestor overflow clip',
		html: `<div style="width: 440px; overflow: clip">${scaled}</div>`,
		visible: false
	},
	{
		name: 'scaled-down ancestor clips Save',
		html: `<div style="width: 480px; height: 320px; overflow: clip; transform: scale(0.95); transform-origin: top left">${scaled}</div>`,
		visible: false
	},
	{
		name: 'scaled-up ancestor leaves Save visible',
		html: `<div style="width: 500px; height: 320px; overflow: clip; transform: scale(1.2); transform-origin: top left">${scaled}</div>`,
		visible: true
	},
	{ name: 'unscaled responsive ancestor leaves Save visible', html: responsive(1), visible: true },
	{ name: 'scaled responsive ancestor leaves Save visible', html: responsive(1.2), visible: true },
	{ name: 'scaled-down SVG ancestor clips Save', html: svgClip(480, 0.95), visible: false },
	{ name: 'scaled-up SVG ancestor leaves Save visible', html: svgClip(500, 1.2), visible: true },
	{ name: 'iframe clip-path', html: frame(buttons, 1.2, 400, 160, 'clip-path: inset(0 4px 0 0)'), visible: false },
	{ name: 'zoomed fractional ancestor leaves Save visible', html: zoomed(0.9), visible: true },
	{
		name: 'zoomed RTL styled scrollbar leaves Save visible',
		html: zoom11(styledScroller),
		launch: 'styledScrollbars',
		visible: true
	},
	{
		name: 'zoomed RTL native scrollbar leaves Save visible',
		html: zoom11(rtlScroller('')),
		launch: 'nativeScrollbars',
		visible: true
	},
	{
		name: 'RTL styled scrollbar inside a zoomed iframe leaves Save visible',
		html: zoom11(frame(styledScroller, 1, 400, 160)),
		launch: 'styledScrollbars',
		visible: true
	}
];
for (const mirror of ['transform: scaleY(-1)', 'scale: 1 -1', 'rotate: 180deg', 'transform: rotate(180deg)']) {
	cases.push(
		{ name: `${mirror} keeps a flush-bottom Save visible`, html: mirrored(mirror, 0), visible: true },
		{ name: `${mirror} hides Save behind its painted top border`, html: mirrored(mirror, 50), visible: false }
	);
}
cases.push(
	{ name: 'mirrored row in a mirrored list keeps its own clip edges', html: mirroredTwice, visible: true },
	{
		name: 'horizontally mirrored box keeps a flush Save visible',
		html: `<div style="width: 80px; height: 40px; overflow: hidden; border: 0 solid; border-right-width: 30px;
			transform: scaleX(-1)"><button style="border: 0; padding: 0; transform: scaleX(-1)">Save</button></div>`,
		visible: true
	},
	{ name: 'half-scale ellipsis hides the full label', html: truncated(0.5), visible: false },
	{ name: 'quarter-scale ellipsis hides the full label', html: truncated(0.25), visible: false },
	{
		name: 'collapsed cell borders leave Save visible',
		html: table(
			collapsed,
			`<tr><td style="border: 4px solid; padding: 0; overflow: hidden">${save}</td><td style="border: 4px solid">B</td></tr>`
		),
		visible: true
	},
	{
		name: 'table row border leaves Save visible',
		html: table(
			'border-collapse: separate; width: 120px; table-layout: fixed',
			`<tr style="border: 4px solid; overflow: hidden"><td style="padding: 0">${save}</td></tr>`
		),
		visible: true
	},
	{
		name: 'collapsed table leaves Save in its caption visible',
		html: table(
			'border-collapse: collapse; border: 6px solid; overflow: hidden; width: 160px',
			`<caption style="padding: 0">${save}</caption><tr><td>X</td></tr>`
		),
		visible: true
	},
	{
		name: 'fractional collapsed cell leaves flush Save visible',
		html: table(
			'border-collapse: collapse; table-layout: fixed; width: 160.4px',
			`<tr><td style="border: 2px solid; padding: 0; overflow: hidden">${save}</td><td style="border: 2px solid">B</td></tr>`
		),
		visible: true
	},
	{
		name: 'zoomed collapsed cell leaves flush-right Save visible',
		html: zoomedCell(0.75, 1, 'right', '160.4px'),
		visible: true
	},
	{
		name: 'zoomed collapsed cell on a 2x screen leaves flush-left Save visible',
		html: zoomedCell(1.1, 2, 'left', '120px'),
		launch: 'doubleDensity',
		visible: true
	},
	{
		name: 'wider collapsed neighbour border clips Save',
		html: table(
			collapsed,
			`<tr><td style="border-right: 10px solid; padding: 0">A</td><td style="padding: 0; overflow: hidden">
				<div style="margin-left: -3px">${save}</div></td></tr>`
		),
		visible: false
	},
	{
		name: 'wider collapsed neighbour border of a scrolling cell leaves flush-right Save visible',
		html: table(
			collapsed,
			`<tr><td style="box-sizing: border-box; border: 1px solid; padding: 0; overflow: auto; text-align: right">${save}</td>
				<td style="border: 4px solid">B</td></tr>`
		),
		visible: true
	},
	{
		name: 'reserved gutter of hidden overflow clips Save',
		html: `<div style="width: 36px; overflow: hidden; scrollbar-gutter: stable">${save}</div>`,
		launch: 'nativeScrollbars',
		visible: false
	}
);

// EDGE_CASE: A live target also finds a clipped control, which stays refused until something scrolls it into view.
async function actionable(page: Page, name: string, epoch: number) {
	const found = await page.evaluate<FindRefResult>(
		pageCall('findRef', [{ name: { _tag: 'Text', text: name }, role: 'button' }, epoch])
	);
	if (found._tag !== 'Found') {
		return false;
	}
	const target = { ref: found.ref, epoch };
	return (await page.evaluate<ResolveRefResult>(pageCall('resolveRef', [target, 'Strict'])))._tag === 'Resolved';
}

const words = `<button>Check<strong>out</strong></button>
<p><span>Price</span> <span>$5</span></p>
<p>Line<br>break</p>
<div>call(<em>a</em><em>,</em> b)</div>
<p>${'long '.repeat(100)}needle ${'tail '.repeat(100)}</p>`;

// PERF: A browser per case spends seconds launching and closing under load, outside what the test budget covers.
describe.each(Object.entries(launches))('%s', (launch, args) => {
	let browser: Browser;
	beforeAll(async () => {
		browser = await launchFixtureChromium(args);
		return () => browser.close();
	});

	async function openPage(html: string) {
		const page = await browser.newPage();
		onTestFinished(() => page.close());
		await page.addInitScript(nativeInitScript());
		await page.goto('about:blank');
		await page.setContent(html);
		return page;
	}

	test.each(cases.filter((item) => (item.launch ?? 'plain') === launch))(
		'uses the frame aperture without losing other clipping: $name',
		async ({ html, visible }) => {
			const page = await openPage(`<!doctype html><body style="margin: 0">${html}`);

			const digest = await page.evaluate<{ refs: readonly RefCandidate[] }>(
				pageCall('pageDigest', [null, { _tag: 'Sample', epoch: 1, sample: 1, acceptedSample: 0 }, true])
			);
			const names = digest.refs.map((ref) => ref.name);
			expect.soft(names.includes('Save')).toBe(visible);
			expect.soft(await actionable(page, 'Save', 2)).toBe(visible);
			expect.soft(names).not.toContain('Past edge');
			expect(await actionable(page, 'Past edge', 3)).toBe(false);
		}
	);

	if (launch === 'plain') {
		test('finds words that inline tags split, keeps real spaces, and returns the context around a match', async () => {
			const page = await openPage(`<!doctype html><body>${words}`);
			function find(query: string) {
				return page.evaluate<FindInPageResult>(pageCall('findInPage', [{ query, scroll: false }]));
			}
			const counts: Record<string, number> = {};
			for (const query of ['Checkout', 'Check out', 'out', 'Price $5', 'Price$5', 'Linebreak', 'call(a, b)']) {
				counts[query] = (await find(query)).count;
			}
			expect(counts).toEqual({
				Checkout: 1,
				'Check out': 1,
				out: 1,
				'Price $5': 1,
				Price$5: 0,
				Linebreak: 0,
				'call(a, b)': 1
			});
			const [checkout] = (await find('Checkout')).matches;
			const box = await page.locator('button').boundingBox();
			expect([checkout?.text, checkout?.at, checkout?.visible]).toEqual(['Checkout', 0, true]);
			expect(Math.abs(checkout!.x! - (box!.x + box!.width / 2))).toBeLessThanOrEqual(2);
			const [needle] = (await find('needle')).matches;
			expect([needle?.text.length, needle?.at]).toEqual([1006, 500]);
		});
	}
});
