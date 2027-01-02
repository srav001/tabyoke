const http = require('node:http');
const { setTimeout: sleep } = require('node:timers/promises');

const events = [];
function html(title, body, script = '') {
	return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px system-ui;margin:20px}button,input,select{font:16px system-ui;padding:6px 10px;margin:4px}</style>
</head><body><h1>${title}</h1>${body}<div id="out"></div><script>${script}</script></body></html>`;
}

const pages = {
	'/wait-appear': html(
		'Wait Report',
		'',
		"setTimeout(() => { document.getElementById('out').textContent = 'RECORDS_READY_15'; }, 1500);"
	),
	'/wait-loading': html(
		'Wait Report',
		'<p id="busy">Loading…</p>',
		"setTimeout(() => { document.getElementById('busy').remove(); }, 1500);"
	),
	'/wait-dialog': html(
		'Wait Report',
		'',
		"setTimeout(() => { alert('WAIT_INTERRUPT_9'); document.getElementById('out').textContent = 'AFTER_DIALOG_9'; }, 2000);"
	),
	'/wait-present': html('Wait Report', '<p>ROWS_PRESENT_7</p>'),
	'/wait-hidden': html('Wait Report', '<p>VISIBLE_ROWS</p><p style="display:none">SPINNER_HIDDEN</p>'),
	'/wait-redirect': html('Wait Report', '', "setTimeout(() => { location.href = '/wait-redirect-dest'; }, 1000);"),
	'/virtual-table': html(
		'Virtual Table',
		`
        <button id="scroll-win" type="button">Scroll virtual window</button>
        <table><tbody id="tb">
          <tr id="row0"><td id="cell0">Order #101</td><td><button id="approve0" type="button">Approve</button></td></tr>
          <tr id="row1"><td id="cell1">Order #102</td><td><button id="approve1" type="button">Approve</button></td></tr>
        </tbody></table>`,
		`
        let currentOrder = 'Order #101';
        document.getElementById('scroll-win').onclick = () => {
          currentOrder = 'Order #202';
          document.getElementById('cell0').textContent = currentOrder;
        };
        document.getElementById('approve0').onclick = () => {
          document.getElementById('out').textContent = 'APPROVED:' + currentOrder;
        };`
	),
	'/row-bound-single': html(
		'Row Bound Single',
		`
        <button id="drop2" type="button">Drop row 2</button>
        <button id="mutate" type="button">Mutate row</button>
        <table><tbody>
          <tr id="tr1"><td id="rcell">Order #101</td><td><button id="rbtn" type="button">Approve</button></td></tr>
          <tr id="tr2"><td id="rcell2">Order #102</td><td><button id="rbtn2" type="button">Approve</button></td></tr>
        </tbody></table>`,
		`
        document.getElementById('drop2').onclick = () => { document.getElementById('tr2')?.remove(); };
        document.getElementById('mutate').onclick = () => {
          document.getElementById('rcell').textContent = 'Order #999';
        };
        document.getElementById('rbtn').onclick = () => {
          document.getElementById('out').textContent = 'CLICKED:' + document.getElementById('rcell').textContent;
        };`
	),
	'/oversized-dom': html(
		'Oversized DOM',
		`
        <button id="b1" type="button">Save</button>
        ${'<div class="pad"></div>'.repeat(12600)}
        <p id="tail-text">NEEDLE_AT_END_999</p>
        <button id="b2" type="button">Save</button>`
	),
	'/virtual-table-hidden': html(
		'Virtual Hidden Input',
		`
        <button id="scroll-h" type="button">Next window</button>
        <table><tbody>
          <tr><td><input type="hidden" name="rec" value="101">Customer A</td><td><button id="edit0" type="button">Edit</button></td></tr>
          <tr><td><input type="hidden" name="rec" value="102">Customer B</td><td><button id="edit1" type="button">Edit</button></td></tr>
        </tbody></table>`,
		`
        document.getElementById('scroll-h').onclick = () => {
          const td = document.querySelector('tbody tr td');
          td.innerHTML = '<input type="hidden" name="rec" value="202">Customer Z';
        };`
	),
	'/zero-iframe': html(
		'Zero Area Iframe',
		`
        <iframe src="/hidden-form-child" style="width:0;height:0;border:0"></iframe>
        <form onsubmit="event.preventDefault(); document.getElementById('out').textContent='ZERO_OK:' + this.email.value">
          <label>Email <input name="email" type="text"></label>
          <button type="submit">Submit</button>
        </form>`
	),
	'/contents-find': html('Contents Find', '<div style="display:contents">DIRECT_CONTENTS_NEEDLE</div>'),
	'/overlap-longpoll': html(
		'Overlap Longpoll',
		'<button id="go-ov" type="button">Fire overlap</button>',
		`
        document.getElementById('go-ov').onclick = () => {
          document.getElementById('out').textContent = 'OVERLAP_STARTED';
          fetch('/fast-50ms');
          fetch('/stream-6s').then(async (r) => {
            const reader = r.body.getReader();
            while (!(await reader.read()).done) {}
          });
        };`
	),
	'/late-shadow-wait': html(
		'Late Shadow Wait',
		'<button id="attach-late" type="button">Attach late shadow</button><div id="late-host"></div>',
		`
        document.getElementById('attach-late').onclick = () => {
          setTimeout(() => {
            const sr = document.getElementById('late-host').attachShadow({ mode: 'open' });
            sr.innerHTML = '<p id="ls">LATE_SHADOW_1</p>';
            setTimeout(() => { sr.getElementById('ls').textContent = 'LATE_SHADOW_DONE_99'; }, 40);
          }, 30);
        };`
	),
	'/four-iframes-canvas': html(
		'Four Iframes',
		`
        <iframe src="/filler-frame?n=1" style="width:120px;height:60px"></iframe>
        <iframe src="/filler-frame?n=2" style="width:120px;height:60px"></iframe>
        <iframe src="/filler-frame?n=3" style="width:120px;height:60px"></iframe>
        <iframe src="/canvas-child" style="width:360px;height:240px;border:1px solid #333"></iframe>`
	),
	'/short-clip-card': html(
		'Short Clip Card',
		`
        <div style="height:24px;line-height:24px;overflow:hidden;width:160px;border:1px solid #333">Visible line 1<br>HiddenTail99</div>`
	),
	'/slow-nav-start': html('Slow Nav Start', '<a id="go-slow" href="/slow-nav-dest">Go slow destination</a>'),
	'/filter-empty': html(
		'Filter Empty',
		`
        <div id="host"><button id="clear-btn" type="button">Clear all</button><button id="extra-btn" type="button">Item A</button></div>
        <p id="status">Active</p>`,
		`
        document.getElementById('clear-btn').onclick = () => {
          document.getElementById('host').innerHTML = '';
          document.getElementById('status').textContent = 'Empty list';
        };
        window.addEventListener('keydown', (e) => {
          if (e.key === 'r') {
            document.getElementById('host').innerHTML = '<button id="restored" type="button">Restored</button>';
            document.getElementById('status').textContent = 'Restored';
          }
        });`
	),
	'/viewport-stable': html(
		'Viewport Stable',
		'<button id="stay" type="button">Keep Me</button>',
		"document.getElementById('stay').onclick = () => document.getElementById('out').textContent = 'VIEWPORT_CLICKED_' + innerHeight;"
	),
	'/overflow-clip': html(
		'Overflow Clip',
		`
        <div style="height:120px;width:400px;overflow:auto;border:1px solid #333">
          <p>VISIBLE_TOP_ROW</p>
          <div style="height:500px"></div>
          <p>CLIPPED_HIDDEN_ROW</p>
        </div>`
	),
	'/contents-and-shadow': html(
		'Contents And Shadow',
		`
        <div style="display:contents">
          <p>CONTENTS_TEXT_OK</p>
          <button id="go-shadow" type="button">Trigger Shadow</button>
        </div>
        <div id="shost"></div>`,
		`
        const host = document.getElementById('shost');
        const sr = host.attachShadow({ mode: 'open' });
        sr.innerHTML = '<p id="st">SHADOW_INITIAL</p>';
        document.getElementById('go-shadow').onclick = () => {
          setTimeout(() => { sr.getElementById('st').textContent = 'SHADOW_STEP_1'; }, 40);
          setTimeout(() => { sr.getElementById('st').textContent = 'SHADOW_STEP_2'; }, 80);
          setTimeout(() => { sr.getElementById('st').textContent = 'SHADOW_STEP_3'; }, 120);
          setTimeout(() => { sr.getElementById('st').textContent = 'SHADOW_STEP_4'; }, 160);
          setTimeout(() => { sr.getElementById('st').textContent = 'SHADOW_SETTLED_42'; }, 200);
        };`
	),
	'/iframe-canvas': html(
		'Dashboard',
		'<p>Overview</p><iframe src="/canvas-child" style="width:360px;height:240px;border:1px solid #333"></iframe>'
	),
	'/canvas-child': html(
		'Chart Frame',
		'<canvas width="300" height="200" role="img" aria-label="Q4 Sales Chart 910K">Q4 Sales 910K</canvas>',
		`
        const c = document.querySelector('canvas');
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#285576';
        ctx.fillRect(10, 10, 200, 120);`
	),
	'/page-stream': html(
		'Stream Test',
		'<button id="start-stream" type="button">Start stream</button><p id="sstate">Idle</p>',
		`
        document.getElementById('start-stream').onclick = () => {
          document.getElementById('sstate').textContent = 'STREAM_STARTED';
          fetch('/stream-6s').then(async (r) => {
            const reader = r.body.getReader();
            while (!(await reader.read()).done) {}
            document.getElementById('sstate').textContent = 'Finished';
          });
        };`
	),
	'/page-iframe-dialog': html(
		'Iframe Dialog Host',
		'<iframe src="/iframe-dialog-child" style="width:420px;height:180px;border:1px solid #333"></iframe>'
	),
	'/iframe-dialog-child': html(
		'Child Dialog',
		'<button id="ask" type="button">Delete Inside Frame</button>',
		`
        document.getElementById('ask').onclick = () => {
          const ok = confirm('Confirm iframe delete?');
          document.getElementById('out').textContent = ok ? 'IFRAME_CONFIRMED' : 'IFRAME_DISMISSED';
        };`
	),
	'/page-hidden-iframe': html(
		'Hidden Iframe Form',
		`
        <iframe src="/hidden-form-child" style="display:none"></iframe>
        <form onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'VISIBLE:' + this.email.value">
          <label>Email <input name="email" type="text"></label>
          <button type="submit">Save Visible</button>
        </form>`
	),
	'/hidden-form-child': html('Hidden Child', '<label>Email <input name="email" type="text"></label>'),
	'/page-iframe-dep': html(
		'Dependent Iframe Host',
		'<iframe src="/iframe-dep-child" style="width:520px;height:260px;border:1px solid #333"></iframe>'
	),
	'/iframe-dep-child': html(
		'Dependent Form',
		`
        <form onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'DEP:' + this.country.value + '/' + this.state.value">
          <label>Country <select id="country" name="country"><option value="">Choose</option><option value="AU">Australia</option></select></label>
          <label>State <select id="state" name="state"><option value="">Wait</option></select></label>
          <button type="submit">Apply</button>
        </form>`,
		`
        document.getElementById('country').onchange = async (e) => {
          const sel = document.getElementById('state');
          sel.innerHTML = '<option value="">Loading</option>';
          const list = await (await fetch('/states?country=' + encodeURIComponent(e.target.value))).json();
          sel.innerHTML = list.map((x) => '<option value="' + x + '">' + x + '</option>').join('');
        };`
	)
};

function sendHtml(res, page) {
	res.setHeader('content-type', 'text/html');
	res.end(page);
}

function readBody(req) {
	return new Promise((res) => {
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => res(Buffer.concat(chunks).toString('utf8')));
	});
}

function makeHandler(originLabel) {
	return async (req, res) => {
		const url = new URL(req.url, 'http://127.0.0.1');
		const p = url.pathname;
		if (p === '/health') {
			res.end('ok');
			return;
		}
		if (p === '/__events') {
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify(events));
			return;
		}
		if (p === '/__reset' && req.method === 'POST') {
			events.length = 0;
			res.end('ok');
			return;
		}
		if (req.method === 'POST') {
			const body = await readBody(req);
			events.push({ event: 'post', data: { origin: originLabel, path: p, body } });
		}
		if (p === '/submit-login' && req.method === 'POST') {
			sendHtml(res, html('Signed In', '<p id="login-ok">SIGNED_IN_' + originLabel + '</p>'));
			return;
		}
		if (p === '/login' || p === '/phish-login') {
			sendHtml(
				res,
				html(
					'Login ' + originLabel,
					`
        <form method="POST" action="/submit-login">
          <label>Username <input name="username" type="text"></label>
          <label>Password <input name="password" type="password"></label>
          <button type="submit">Sign in</button>
        </form>`
				)
			);
			return;
		}
		if (p === '/fast-50ms') {
			events.push({ event: 'request-started', data: { path: p } });
			await sleep(50);
			res.end('fast-ok');
			return;
		}
		if (p === '/filler-frame') {
			const n = url.searchParams.get('n');
			let lines = '';
			for (let i = 0; i < 30; i++) {
				lines += '<p>Filler widget item ' + n + '-' + i + '</p>';
			}
			sendHtml(res, html('Filler ' + n, lines));
			return;
		}
		if (p === '/slow-nav-dest') {
			await sleep(7000);
			sendHtml(
				res,
				html(
					'Slow Destination Arrived',
					'',
					'fetch("/slow-nav-data").then((r) => r.text()).then((t) => { document.getElementById("out").textContent = t; });'
				)
			);
			return;
		}
		if (p === '/wait-redirect-dest') {
			await sleep(500);
			sendHtml(res, html('Wait Arrived', '<p>REDIRECT_ARRIVED_31</p>'));
			return;
		}
		if (p === '/slow-nav-data') {
			await sleep(800);
			res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
			res.end('SLOW_NAV_OK_7000');
			return;
		}
		if (p === '/stream-6s') {
			events.push({ event: 'request-started', data: { path: p } });
			res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' });
			res.write('chunk-0\n');
			for (let i = 1; i <= 12; i++) {
				await sleep(500);
				if (res.writableEnded || res.destroyed) {
					return;
				}
				res.write('chunk-' + i + '\n');
			}
			res.end();
			return;
		}
		if (p === '/states') {
			await sleep(350);
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify(['Victoria', 'NSW']));
			return;
		}
		if (Object.hasOwn(pages, p)) {
			sendHtml(res, pages[p]);
			return;
		}
		res.statusCode = 404;
		res.end('not found');
	};
}

http.createServer(makeHandler('APP')).listen(4311, '127.0.0.1', () => console.log('4311 ready'));
http.createServer(makeHandler('EXT')).listen(4312, '127.0.0.1', () => console.log('4312 ready'));
