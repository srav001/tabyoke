import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

import { workflowById } from './suite-25/workflows.ts';

const PORT_MAIN = Number(process.env.BH_SIM_PORT ?? 4311);
const PORT_XORIGIN = Number(process.env.BH_SIM_XORIGIN_PORT ?? 4312);
const seen = new Map();
const events = [];

function record(event, data = {}) {
	events.push({ at: new Date().toISOString(), event, data });
}

function esc(s) {
	return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

function btn(label, js, attrs = '') {
	return `<button ${attrs} onclick="${esc(js)}">${label}</button>`;
}

function link(label, href, extra = '') {
	return `<a class="btn" href="${href}" ${extra}>${label}</a>`;
}

function field(label, name, type = 'text', attrs = '') {
	return `<label>${label} <input name="${name}" type="${type}" ${attrs}></label>`;
}

function form(event, fields, label = 'Save', handler = `send('${event}', values(this)); show('Saved');`) {
	return `<form onsubmit="${esc('event.preventDefault(); ' + handler)}">${fields.join('')}<button>${label}</button></form>`;
}

const facts = {
	nav: 'Juniper 62',
	back: 'Maple 46',
	forward: 'Cobalt 83',
	reload: 'Delta 39',
	spa: 'Silver 26',
	slow: 'Orchid 74',
	lazy: 'Willow 91',
	scroll: 'Cedar 58',
	click: 'Quartz 36',
	double: 'Copper 84',
	right: 'Linden 73',
	hover: 'Opal 38',
	drag: 'Harbour 95',
	shortcut: 'Birch 23',
	tab: 'Granite 67',
	iframe: 'Saffron 84',
	shadow: 'Topaz 57'
};

function page(title, body, script = '', extraStyle = '') {
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Dispatch Desk</title>
<style>
*{box-sizing:border-box}body{margin:0;font:18px system-ui,sans-serif;color:#142436;background:#e8eff5}
header{height:66px;padding:18px 24px;background:#142436;color:white;font-size:24px;font-weight:700}
main{padding:0 24px 45px}h1{height:40px;margin:16px 0 14px;font-size:28px}h2{font-size:22px}
button,input,select,.btn{font:inherit;height:42px;border-radius:6px;border:1px solid #48627a;padding:8px 12px}
button,.btn{color:#fff;background:#285576;cursor:pointer;text-decoration:none;display:inline-block}
input:not([type=checkbox]):not([type=radio]),select{width:188px;background:white;color:#142436}
label{display:flex;align-items:center;justify-content:space-between;width:325px;max-width:100%;height:52px}
label input[type=checkbox],label input[type=radio]{width:29px;height:29px}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}form button{margin-top:8px}
p{max-width:680px}#result{min-height:25px}#menu{display:none;margin-top:8px}#hover:hover #menu,#hover:focus-within #menu{display:block}
#hover{width:207px}.box{display:flex;align-items:center;justify-content:center;width:154px;height:75px;border:2px dashed #285576;border-radius:10px}
#frame{border:0;width:365px;height:200px} .mobile{display:none}
@media(max-width:500px){.desktop{display:none}.mobile{display:block}}
@media(prefers-color-scheme:dark){body{background:#151d26;color:#e9f1f8}.light{display:none}}
@media(prefers-color-scheme:light){.dark{display:none}}
${extraStyle}
</style><header>Dispatch Desk / test workspace</header><main><h1>${title}</h1>${body}<h2 id="result"></h2></main>
<script>
const send=(event,data={})=>fetch('/event',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({event,data}),keepalive:true});
const values=f=>Object.fromEntries(new FormData(f)); const show=text=>document.querySelector('#result').textContent=text;
function reveal(event,text){send(event);show(text)}
${script}
</script></html>`;
}

function fact(key, label = 'Reference') {
	return `<h2>${label}: ${facts[key]}</h2>`;
}

function action(label, key) {
	return btn(label, `reveal('${key}','${facts[key]}')`);
}

function renderWork(w) {
	const source = w.tab
		? link('Open source tab', '/workflow-source/' + w.id, 'target="_blank"')
		: link('Download register', '/workflow-manifest/' + w.id, 'download');
	const queue = `<section id="queue" style="position:relative;min-height:350px">
    <div style="position:absolute;left:0;top:0">${source}</div>
    ${w.upload ? `<form style="position:absolute;left:225px;top:0;display:flex;gap:8px;align-items:center" onsubmit="event.preventDefault(); attach(this)"><input type="file" name="file" aria-label="Vendor note"><button style="margin:0">Attach note</button></form>` : ''}
    ${w.sort ? `<div style="position:absolute;left:560px;top:0">${btn('Sort ID ↑', 'sortQueue()')}</div>` : ''}
    <div style="position:absolute;left:710px;top:0">${btn('Generate closing report', 'report()')}</div>
    <p id="position" style="position:absolute;left:0;top:47px;margin:0"></p>
    <div id="row-list" style="position:absolute;left:0;top:90px;display:grid;gap:14px"></div>
    <div style="position:absolute;left:470px;top:162px">${btn('Next page', 'nextPage()')}</div>
  </section>`;
	let options = '';
	for (const x of w.words.choices) {
		options += '<option>' + x + '</option>';
	}
	const inputs = [
		field(w.words.subject, 'quantity', 'number', 'required min="1"'),
		`<label>${w.words.assignment}<select name="depot">${options}</select></label>`,
		...(w.note ? [field('Review note', 'note', 'text', w.audit ? '' : 'required')] : [])
	];
	const detail = `<section id="detail" hidden>${form('review', inputs, 'Save changes', 'review(this)')}<h2 id="record"></h2></section>`;
	const done = `<section id="done" hidden>${btn('Return to queue', 'backToQueue()')}<h2 id="stored"></h2></section>`;
	const program = `
    const rowData=${JSON.stringify(w.rows.map(({ code, recorded }, i) => ({ code, recorded, depot: w.words.choices[(i + 1) % w.words.choices.length] })))};
    const saved=new Map(); let pageIndex=0, active, receipt=false;
    const status=message=>document.querySelector('#position').textContent=message;
    const view=id=>['queue','detail','done'].forEach(x=>document.querySelector('#'+x).hidden=x!==id);
    function queueRows() {
      status('Queue page '+(pageIndex+1)+' of '+Math.ceil(rowData.length/2));
      const list=document.querySelector('#row-list');list.replaceChildren();
      rowData.slice(pageIndex*2,pageIndex*2+2).forEach(row=>{
        const b=document.createElement('button');b.style.width='365px';b.style.textAlign='left';
        b.textContent=(saved.has(row.code)?'Approved · ':'Open · ')+row.code+' · current '+row.recorded;
        b.onclick=()=>openRecord(row);list.append(b);
      });
    }
    async function sortQueue(){rowData.sort((a,b)=>a.code.localeCompare(b.code));await send('sort');queueRows();}
    async function nextPage(){
      if((pageIndex+1)*2>=rowData.length)return;
      await send('page',{page:pageIndex+2});pageIndex++;queueRows();
    }
    async function openRecord(row){
      await send('record-open',{code:row.code});active=row;receipt=false;
      const form=document.querySelector('#detail form');form.elements.quantity.value=row.recorded;
      form.elements.depot.value=row.depot;if(form.elements.note)form.elements.note.value='';
      document.querySelector('#record').textContent='Editing '+row.code;view('detail');
    }
    async function review(form){
      const valuesEntered=values(form);
      const row=active;
      if(${w.audit}&&!valuesEntered.note?.trim()){
        await send('validation-error',{code:row.code,field:'note'});show('Review note is required');return;
      }
      show('');
      await send('review',{code:row.code,...valuesEntered,quantity:Number(valuesEntered.quantity)});
      if(!confirm('Approve changes to '+row.code+'?')){await send('review-cancel',{code:row.code});return;}
      await send('commit',{code:row.code});
      row.recorded=Number(valuesEntered.quantity);row.depot=valuesEntered.depot;
      saved.set(row.code,row.recorded);receipt=true;
      document.querySelector('#stored').textContent='Approved '+row.code;view('done');
    }
    async function backToQueue(){
      if(!receipt)return;
      await send('queue-return',{code:active.code});view('queue');queueRows();
    }
    async function attach(form){
      const file=form.elements.file.files[0];
      if(!file)return;
      await send('attachment',{name:file.name,text:await file.text()});status('Vendor note attached.');
    }
    async function report(){
      if(saved.size!==rowData.length){status('Approve every record before closing.');return;}
      const info={count:saved.size,total:[...saved.values()].reduce((s,n)=>s+n,0),seal:${JSON.stringify(w.seal)}};
      await send('report',info);
      document.querySelector('#work').replaceChildren(...['Records '+info.count,'Total '+info.total,'Close '+info.seal].map(text=>{
        const h=document.createElement('h2');h.textContent=text;return h;
      }));
    }
    if(${w.sort})rowData.reverse();
    queueRows();
  `;
	return page(w.title, '<div id="work">' + queue + detail + done + '</div>', program);
}

function renderPushstate0() {
	const body = `
<div class="row" id="spa-nav">
  <button type="button" id="btn-a">Product A</button>
  <button type="button" id="btn-b">Product B</button>
  <button type="button" id="btn-cart">Cart</button>
  <button type="button" id="btn-checkout">Checkout</button>
</div>
<div id="spa-view" style="margin-top:16px;padding:14px;background:#fff;border:1px solid #cbd5e1;border-radius:8px;max-width:680px">
  <div id="spa-title">Catalog Home</div>
  <div id="spa-detail">Select a section to navigate with zero network calls.</div>
  <div id="spa-step">Step #0</div>
</div>`;
	const script = `
let stepCount = 0;
const views = {
  'product-a': ['Product A Details', 'Price: $19.99 · SKU-A1 · In stock'],
  'product-b': ['Product B Details', 'Price: $39.99 · SKU-B2 · In stock'],
  'cart': ['Cart Summary', '2 items · Subtotal $59.98'],
  'checkout': ['Checkout Step', 'Order Total $64.78 · Ready to place']
};
function go(slug) {
  stepCount++;
  history.pushState({ slug, stepCount }, '', '/delay/pushstate-0/' + slug);
  const [title, detail] = views[slug];
  const container = document.getElementById('spa-view');
  container.replaceChildren();
  const d1 = document.createElement('div'); d1.id = 'spa-title'; d1.textContent = title;
  const d2 = document.createElement('div'); d2.id = 'spa-detail'; d2.textContent = detail;
  const d3 = document.createElement('div'); d3.id = 'spa-step'; d3.textContent = 'Step #' + stepCount;
  container.append(d1, d2, d3);
}
document.getElementById('btn-a').onclick = () => go('product-a');
document.getElementById('btn-b').onclick = () => go('product-b');
document.getElementById('btn-cart').onclick = () => go('cart');
document.getElementById('btn-checkout').onclick = () => go('checkout');
`;
	return page('PushState Zero-Network SPA', body, script);
}

function renderXhr50() {
	const body = `
<div class="row"><button type="button" id="btn-xhr50">Fetch XHR 50ms</button></div>
<div id="xhr-out" style="margin-top:16px">Idle</div>`;
	const script = `
document.getElementById('btn-xhr50').onclick = async () => {
  document.getElementById('xhr-out').textContent = 'Fetching...';
  const res = await fetch('/api/delay?ms=50');
  await res.json();
  document.getElementById('xhr-out').textContent = 'Result: XHR-50-OK';
};`;
	return page('Delayed XHR 50ms', body, script);
}

function renderSpa400() {
	const body = `
<div class="row"><button type="button" id="btn-spa400">Load SPA 400ms</button></div>
<div id="spa-loader" aria-busy="true" hidden style="margin-top:12px;padding:8px;background:#fef3c7;border:1px solid #d97706;border-radius:6px">Loading data...</div>
<div id="spa-out" style="margin-top:16px">Idle</div>`;
	const script = `
document.getElementById('btn-spa400').onclick = async () => {
  const loader = document.getElementById('spa-loader');
  const out = document.getElementById('spa-out');
  loader.hidden = false;
  loader.setAttribute('aria-busy', 'true');
  out.textContent = '';
  const res = await fetch('/api/delay?ms=400');
  await res.json();
  loader.setAttribute('aria-busy', 'false');
  loader.hidden = true;
  out.textContent = 'Result: SPA-400-OK';
};`;
	return page('Delayed SPA 400ms', body, script);
}

function renderClickNav2200() {
	return page(
		'Delayed Full-Page Navigation',
		`<p>Click to perform a real navigation with 1600ms server TTFB + 1200ms client XHR.</p>${link('Open delayed target', '/delay/nav-target')}`
	);
}

function renderNavTarget() {
	const body = `
<div id="nav-loader" aria-busy="true" style="padding:8px;background:#fef3c7;border:1px solid #d97706;border-radius:6px">Loading target data...</div>
<div id="nav-out" style="margin-top:16px">Pending client fetch</div>`;
	const script = `
fetch('/api/delay?ms=1200').then(r => r.json()).then(() => {
  const loader = document.getElementById('nav-loader');
  loader.setAttribute('aria-busy', 'false');
  loader.hidden = true;
  document.getElementById('nav-out').textContent = 'Result: CLICK-NAV-LOADED';
});`;
	return page('Delayed Navigation Target', body, script);
}

function renderLongpoll() {
	const body = `
<div class="row"><button type="button" id="btn-longpoll">Run instant with background poll</button></div>
<div id="longpoll-out" style="margin-top:16px">Idle</div>`;
	const script = `
document.getElementById('btn-longpoll').onclick = () => {
  document.getElementById('longpoll-out').textContent = 'Result: INSTANT-OK';
  fetch('/api/delay?ms=5000').catch(() => {});
  fetch('/api/slow-body?ms=3000').then(r => r.text()).catch(() => {});
};`;
	return page('Long-Poll and Slow-Body Background Traffic', body, script);
}

function renderSameUrlForm() {
	const style = `
.grid15{display:grid;grid-template-columns:repeat(3,minmax(260px,1fr));gap:8px 18px;max-width:1180px}
.grid15 label{width:auto;height:40px;font-size:15px}
.grid15 input:not([type=checkbox]),.grid15 select{height:34px;width:160px;font-size:15px;padding:4px 8px}
.grid15 input[type=checkbox]{width:22px;height:22px}
.actions15{display:flex;gap:10px;margin-top:12px}
.actions15 button{height:38px;font-size:15px;padding:6px 14px}
#live-panel{margin-top:14px;padding:12px;background:#fff;border:1px solid #cbd5e1;border-radius:8px;max-width:1180px;font-size:15px}
#live-table{width:100%;border-collapse:collapse;margin-top:8px}
#live-table th,#live-table td{border:1px solid #cbd5e1;padding:5px 8px;text-align:left}
`;
	const body = `
<form id="same-url-form" onsubmit="event.preventDefault(); applyForm();">
  <div class="grid15">
    <label>Customer name <input name="customer" type="text" value="Default Co"></label>
    <label>Order code <input name="orderCode" type="text" value="ORD-100"></label>
    <label>Email <input name="email" type="email" value="ops@example.com"></label>
    <label>Phone <input name="phone" type="text" value="555-0100"></label>
    <label>Warehouse <select name="warehouse"><option>North</option><option>South</option><option>West</option></select></label>
    <label>Priority <select name="priority"><option>Standard</option><option>Express</option><option>Urgent</option></select></label>
    <label>Quantity <input name="quantity" type="number" value="1"></label>
    <label>Discount code <input name="discount" type="text" value=""></label>
    <label>Notes <input name="notes" type="text" value=""></label>
    <label>Include invoice <input name="invoice" type="checkbox"></label>
    <label>Fragile handling <input name="fragile" type="checkbox"></label>
    <label>Signature required <input name="signature" type="checkbox"></label>
  </div>
  <div class="actions15">
    <button type="button" id="apply-btn" onclick="applyForm()">Apply changes</button>
    <button type="button" id="reset-btn" onclick="resetForm()">Reset draft</button>
    <button type="button" id="verify-btn" onclick="verifyBadge()">Verify badge</button>
  </div>
</form>
<div id="live-panel">
  <div id="live-status">Draft ready: Default Co · North · Standard · Qty 1</div>
  <div id="badge-status">Badge idle</div>
  <table id="live-table">
    <thead><tr><th>Customer</th><th>Warehouse</th><th>Priority</th><th>Qty</th><th>Status</th></tr></thead>
    <tbody>
      <tr id="live-row"><td>Default Co</td><td>North</td><td>Standard</td><td>1</td><td>Draft</td></tr>
      <tr><td>Baseline Archive</td><td>South</td><td>Express</td><td>10</td><td>Shipped</td></tr>
    </tbody>
  </table>
</div>`;
	const script = `
let applyCount = 0;
let badgeCount = 0;
function applyForm() {
  applyCount++;
  const f = document.getElementById('same-url-form');
  const customer = f.elements.customer.value || 'Unnamed';
  const warehouse = f.elements.warehouse.value;
  const priority = f.elements.priority.value;
  const qty = f.elements.quantity.value || '0';
  document.getElementById('live-status').textContent =
    'Applied #' + applyCount + ': ' + customer + ' · ' + warehouse + ' · ' + priority + ' · Qty ' + qty;
  const cells = document.querySelectorAll('#live-row td');
  cells[0].textContent = customer;
  cells[1].textContent = warehouse;
  cells[2].textContent = priority;
  cells[3].textContent = qty;
  cells[4].textContent = 'Applied #' + applyCount;
}
function resetForm() {
  document.getElementById('same-url-form').reset();
  document.getElementById('live-status').textContent = 'Draft reset';
}
function verifyBadge() {
  badgeCount++;
  document.getElementById('badge-status').textContent = 'Badge verified #' + badgeCount;
}
`;
	return page('Same-URL 15-Control Form', body, script, style);
}

function renderShadowRich() {
	const body = `
<outer-panel id="outer"></outer-panel>
<div id="shadow-summary" style="margin-top:16px">
  <div id="shadow-result">Shadow idle</div>
  <div id="shadow-row-result">Row idle</div>
</div>`;
	const script = `
class InnerEditor extends HTMLElement {
  connectedCallback() {
    if (this.shadowRoot) return;
    const sr = this.attachShadow({ mode: 'open' });
    sr.innerHTML = \`
      <style>
        .ed{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:12px;background:#fff;border:1px solid #94a3b8;border-radius:8px}
        label{display:flex;align-items:center;gap:8px;font:16px system-ui,sans-serif}
        input,select,button{font:16px system-ui,sans-serif;height:38px;padding:6px 10px;border-radius:6px;border:1px solid #48627a}
        button{background:#285576;color:#fff;cursor:pointer}
      </style>
      <div class="ed">
        <label>Access code <input name="code" type="text"></label>
        <label>Service tier <select name="tier"><option>Basic</option><option>Pro</option></select></label>
        <button type="button" id="save-shadow">Save shadow</button>
      </div>\`;
    sr.getElementById('save-shadow').onclick = () => {
      const code = sr.querySelector('input[name="code"]').value;
      const tier = sr.querySelector('select[name="tier"]').value;
      send('shadow-rich-save', { code, tier });
      document.getElementById('shadow-result').textContent = 'Shadow saved: ' + code + ' / ' + tier;
    };
  }
}
class ApprovalRow extends HTMLElement {
  connectedCallback() {
    if (this.shadowRoot) return;
    const id = this.dataset.id;
    const amount = this.dataset.amount;
    const sr = this.attachShadow({ mode: 'open' });
    sr.innerHTML = \`
      <style>
        .row-item{display:flex;gap:16px;align-items:center;padding:8px 12px;background:#fff;border:1px solid #cbd5e1;border-radius:6px;margin-top:8px;max-width:460px;font:16px system-ui,sans-serif}
        .id{font-weight:600;width:110px}.amt{width:80px}
        button{font:16px system-ui,sans-serif;height:36px;padding:4px 12px;border-radius:6px;border:1px solid #48627a;background:#285576;color:#fff;cursor:pointer;margin-left:auto}
      </style>
      <div class="row-item"><span class="id">\${id}</span><span class="amt">\${amount}</span><button type="button">Approve</button></div>\`;
    sr.querySelector('button').onclick = () => {
      send('shadow-rich-approve', { row: id });
      document.getElementById('shadow-row-result').textContent = 'Approved: ' + id;
    };
  }
}
class OuterPanel extends HTMLElement {
  connectedCallback() {
    if (this.shadowRoot) return;
    const sr = this.attachShadow({ mode: 'open' });
    sr.innerHTML = \`
      <style>.outer{padding:14px;background:#dbeafe;border:1px solid #60a5fa;border-radius:10px;max-width:760px}</style>
      <div class="outer">
        <inner-editor></inner-editor>
        <div class="rows">
          <approval-row data-id="Alpha-101" data-amount="$150"></approval-row>
          <approval-row data-id="Beta-202" data-amount="$250"></approval-row>
          <approval-row data-id="Gamma-303" data-amount="$350"></approval-row>
        </div>
      </div>\`;
  }
}
customElements.define('inner-editor', InnerEditor);
customElements.define('approval-row', ApprovalRow);
customElements.define('outer-panel', OuterPanel);
`;
	return page('Rich Nested Shadow DOM', body, script);
}

function renderIframeRich() {
	const body = `
<div style="min-height:380px">
  <iframe id="rich-frame" title="Rich embedded panel" src="/iframe-rich-inner"
    style="border:10px solid #000;padding:6px;width:520px;height:290px;transform:scale(1.2);transform-origin:0 0;display:block;background:#fff"></iframe>
</div>
<div id="parent-frame-status" style="margin-top:12px">Parent idle</div>
<iframe id="xorigin-frame" title="Cross-origin panel" src="http://127.0.0.1:${PORT_XORIGIN}/cross-origin"
  style="margin-top:12px;width:360px;height:70px;border:1px solid #64748b;display:block"></iframe>`;
	const script = `
addEventListener('message', e => {
  if (e.origin === location.origin && e.source === document.getElementById('rich-frame').contentWindow) {
    document.getElementById('parent-frame-status').textContent = String(e.data);
  }
});`;
	return page('Rich Scaled Iframe + Cross-Origin Iframe', body, script);
}

function renderIframeRichInner() {
	return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Rich Inner Frame</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:10px;font:14px system-ui,sans-serif;color:#142436;background:#f8fafc}
.frow{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px}
label{display:inline-flex;align-items:center;gap:6px}
input,select,button{font:14px system-ui,sans-serif;height:32px;padding:4px 8px;border-radius:5px;border:1px solid #48627a}
button{background:#285576;color:#fff;cursor:pointer}
table{width:100%;border-collapse:collapse;margin-top:6px;background:#fff}
td,th{border:1px solid #cbd5e1;padding:5px 8px;text-align:left}
#frame-status{margin-top:8px;font-weight:600}
</style>
<body>
  <div class="frow">
    <label>Frame note <input name="note" type="text" style="width:120px"></label>
    <label>Frame role <select name="role"><option>Viewer</option><option>Editor</option></select></label>
    <button type="button" id="frame-save">Save frame</button>
  </div>
  <table>
    <thead><tr><th>Invoice</th><th>Amount</th><th>Action</th></tr></thead>
    <tbody>
      <tr><td>Invoice-01</td><td>$400</td><td><button type="button" data-row="Invoice-01">Delete</button></td></tr>
      <tr><td>Invoice-02</td><td>$900</td><td><button type="button" data-row="Invoice-02">Delete</button></td></tr>
    </tbody>
  </table>
  <div id="frame-status">Frame idle</div>
  <script>
    const send=(event,data={})=>fetch('/event',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({event,data}),keepalive:true});
    document.getElementById('frame-save').onclick = () => {
      const note = document.querySelector('input[name="note"]').value;
      const role = document.querySelector('select[name="role"]').value;
      const msg = 'Frame saved: ' + note + ' / ' + role;
      document.getElementById('frame-status').textContent = msg;
      send('iframe-rich-save', { note, role });
      parent.postMessage(msg, location.origin);
    };
    for (const b of document.querySelectorAll('tbody button')) {
      b.onclick = () => {
        const row = b.dataset.row;
        const msg = 'Deleted: ' + row;
        document.getElementById('frame-status').textContent = msg;
        send('iframe-rich-delete', { row });
        parent.postMessage(msg, location.origin);
      };
    }
  </script>
</body></html>`;
}

function renderClosedShadow() {
	const body = `<div id="closed-host"></div><div id="closed-out" style="margin-top:14px">Closed idle</div>`;
	const script = `
const host = document.getElementById('closed-host');
const sr = host.attachShadow({ mode: 'closed' });
sr.innerHTML = '<div style="padding:12px;background:#fff;border:1px solid #94a3b8;border-radius:8px;max-width:420px"><p style="margin:0 0 10px">Closed secret: OBSIDIAN-77</p><button type="button" style="font:18px system-ui,sans-serif;height:42px;padding:8px 14px;border-radius:6px;border:1px solid #48627a;background:#285576;color:#fff;cursor:pointer">Unlock closed</button></div>';
sr.querySelector('button').onclick = () => {
  send('closed-shadow');
  document.getElementById('closed-out').textContent = 'CLOSED-CLICKED-77';
};`;
	return page('Closed Shadow DOM', body, script);
}

function renderCanvasAx() {
	const body = `<canvas id="q4-chart" width="420" height="160" role="img" aria-label="Q4 Chart: $4.2M" style="border:1px solid #64748b;background:#fff;display:block"></canvas>`;
	const script = `
const c = document.getElementById('q4-chart').getContext('2d');
c.fillStyle = '#285576';
c.fillRect(30, 90, 50, 50);
c.fillRect(110, 60, 50, 80);
c.fillRect(190, 40, 50, 100);
c.fillRect(270, 20, 50, 120);
c.fillStyle = '#142436';
c.font = '16px system-ui, sans-serif';
c.fillText('Q4 Revenue Bars', 30, 155);`;
	return page('Accessible Canvas Chart', body, script);
}

function renderTextOnlyPrices() {
	const style = `
.card-grid{display:flex;gap:16px;flex-wrap:wrap}
.card{background:#fff;border:1px solid #cbd5e1;border-radius:8px;padding:14px;width:280px}
.title{font-weight:700;font-size:18px;margin-bottom:6px}
.price{font-size:17px;color:#0f5132;margin-bottom:10px}
.panel{background:#fff;border:1px solid #cbd5e1;border-radius:8px;padding:16px;max-width:560px}
.line{margin:8px 0}
`;

	const body = `<div id="store-root"></div>`;
	const script = `
const root = document.getElementById('store-root');
let cart = [];
function renderCatalog() {
  root.innerHTML = \`
    <div class="card-grid">
      <div class="card">
        <div class="title">Trail Backpack</div>
        <div class="price">$29.99</div>
        <button type="button" id="open-backpack">View item</button>
      </div>
      <div class="card">
        <div class="title">Field Jacket</div>
        <div class="price">$36.94</div>
        <button type="button" id="open-jacket">View jacket</button>
      </div>
    </div>\`;
  root.querySelector('#open-backpack').onclick = () => {
    history.pushState({}, '', '/text-only-prices/item/backpack');
    renderDetail();
  };
  root.querySelector('#open-jacket').onclick = () => {
    history.pushState({}, '', '/text-only-prices/item/jacket');
    renderDetail();
  };
}
function renderDetail() {
  root.innerHTML = \`
    <div class="panel">
      <div class="title">Trail Backpack</div>
      <div class="line">Waterproof 28L dispatch pack.</div>
      <div class="price">$29.99</div>
      <div class="row">
        <button type="button" id="add-to-cart">Add to cart</button>
        <button type="button" id="open-cart">Open cart</button>
      </div>
      <div class="line" id="cart-note"></div>
    </div>\`;
  root.querySelector('#add-to-cart').onclick = () => {
    cart = [{ name: 'Trail Backpack', price: 29.99 }, { name: 'Field Jacket', price: 36.94 }];
    root.querySelector('#cart-note').textContent = 'Added 2 items to basket.';
  };
  root.querySelector('#open-cart').onclick = () => {
    if (!cart.length) cart = [{ name: 'Trail Backpack', price: 29.99 }, { name: 'Field Jacket', price: 36.94 }];
    history.pushState({}, '', '/text-only-prices/cart');
    renderCart();
  };
}
function renderCart() {
  root.innerHTML = \`
    <div class="panel">
      <div class="title">Your Cart</div>
      <div class="line">Trail Backpack — $29.99</div>
      <div class="line">Field Jacket — $36.94</div>
      <div class="price">Subtotal: $66.93</div>
      <button type="button" id="go-summary">Proceed to checkout</button>
    </div>\`;
  root.querySelector('#go-summary').onclick = () => {
    history.pushState({}, '', '/text-only-prices/summary');
    renderSummary();
  };
}
function renderSummary() {
  root.innerHTML = \`
    <div class="panel">
      <div class="title">Checkout Summary</div>
      <div class="line">Shipping: Standard Dispatch (Free)</div>
      <div class="price">Order Total: $66.93</div>
      <button type="button" id="place-order">Place order</button>
    </div>\`;
  root.querySelector('#place-order').onclick = () => {
    history.pushState({}, '', '/text-only-prices/complete');
    renderComplete();
  };
}
function renderComplete() {
  root.innerHTML = \`
    <div class="panel">
      <div class="title">Order Complete</div>
      <div class="line">Thank you for your order!</div>
      <div class="line">Total charged: $66.93 · Reference ORD-6693</div>
    </div>\`;
}
renderCatalog();
`;
	return page('Storefront Catalog', body, script, style);
}

const routes = {
	'/nav': () => page('Dispatch home', link('Depot list', '/nav/depot')),
	'/nav/depot': () => page('Depot list', link('North depot', '/nav/north')),
	'/nav/north': () => page('North depot', fact('nav')),
	'/back': () => page('Shipment card', link('Open details', '/back/details') + fact('back', 'Card reference')),
	'/back/details': () => page('Shipment details', '<p>Return to the shipment card for its reference.</p>'),
	'/forward': () => page('History start', link('Open approval', '/forward/approval')),
	'/forward/approval': () => page('Approval', fact('forward')),
	'/reload': (count) =>
		page(
			'Dispatch refresh',
			count > 1 ? fact('reload') : '<p>Refresh this page to fetch the assigned reference.</p>'
		),
	'/spa': () =>
		page(
			'In-app route',
			btn('Open dispatch queue', `history.pushState({}, '', '/spa/queue'); reveal('spa','${facts.spa}')`)
		),
	'/slow': () =>
		page(
			'Delayed report',
			btn(
				'Start report',
				`send('report-started');show('Fetching report…');setTimeout(()=>show('${facts.slow}'),2400)`
			)
		),
	'/lazy': () =>
		page(
			'Lazy manifest',
			'<div style="height:2450px">Scroll to the end to load the manifest.</div><div id="lazy">Loading zone</div>',
			`new IntersectionObserver(([x],o)=>{if(x.isIntersecting){o.disconnect();setTimeout(()=>reveal('lazy','${facts.lazy}'),450)}}).observe(document.querySelector('#lazy'))`
		),
	'/scroll': () =>
		page(
			'Long manifest',
			'<div style="height:2400px">Scroll down to find the footer seal.</div>' + fact('scroll', 'Footer seal')
		),
	'/click': () => page('Dispatch reference', action('Reveal dispatch code', 'click')),
	'/double': () =>
		page('Pending case', `<button ondblclick="reveal('double','${facts.double}')">Double-click to open</button>`),
	'/right': () =>
		page(
			'Dispatch card',
			`<button oncontextmenu="event.preventDefault(); reveal('right','${facts.right}')">Right-click this card</button>`
		),
	'/hover': () =>
		page(
			'Dispatch tools',
			`<div id="hover"><button>Hover for More</button><div id="menu">${action('Generate receipt', 'hover')}</div></div>`
		),
	'/drag': () =>
		page(
			'Dispatch board',
			'<div class="row"><div class="box" draggable="true" id="parcel">Sample parcel</div><div class="box" id="sent">Sent lane</div></div>',
			`sent.ondragover=e=>e.preventDefault();sent.ondrop=e=>{e.preventDefault();reveal('drag','${facts.drag}');sent.textContent='Parcel accepted'}`
		),
	'/shortcut': () =>
		page(
			'Shortcut console',
			'<p>Press Ctrl+Shift+Y to open the quick report.</p>',
			`addEventListener('keydown',e=>{if(e.ctrlKey&&e.shiftKey&&e.key.toLowerCase()==='y'){e.preventDefault();reveal('shortcut','${facts.shortcut}')}})`
		),
	'/whole-form': () =>
		page(
			'Pickup booking',
			form('whole-form', [
				field('Name', 'name'),
				'<label>Depot <select name="depot"><option>Central</option><option>Riverside</option></select></label>',
				field('Pickup date', 'date', 'date'),
				field('Pickup time', 'time', 'time'),
				field('Email receipt', 'receipt', 'checkbox'),
				field('Standard service', 'service', 'radio', 'value="standard" checked'),
				field('Priority service', 'service', 'radio', 'value="priority"')
			])
		),
	'/validation': () =>
		page(
			'Route editor',
			form(
				'validation',
				[field('Route code', 'code')],
				'Validate and save',
				"const {code}=values(this); if(!/^R-\\d{3}$/.test(code)){reveal('validation-error','Use R- plus three digits');}else{send('validation',{code});show('Route saved')}"
			)
		),
	'/wizard': () =>
		page(
			'Create dispatch',
			form(
				'wizard',
				[field('Name', 'name')],
				'Next',
				"window.dispatchDraft=values(this); this.hidden=true; document.querySelector('#step2').hidden=false"
			) +
				`<section id="step2" hidden>${form('wizard', [field('Quantity', 'quantity', 'number')], 'Review', "Object.assign(window.dispatchDraft,values(this)); this.parentNode.hidden=true; document.querySelector('#step3').hidden=false; show(window.dispatchDraft.name+' · '+window.dispatchDraft.quantity)")}</section>
    <section id="step3" hidden>${btn('Confirm dispatch', "send('wizard',window.dispatchDraft);show('Dispatch confirmed')")}</section>`
		),
	'/upload': () =>
		page(
			'Import dispatch manifest',
			form(
				'upload',
				[field('CSV file', 'manifest', 'file', 'accept=".csv"')],
				'Import',
				"const file=this.elements.manifest.files[0]; if(file)file.text().then(text=>{send('upload',{name:file.name,text});show('Manifest imported')})"
			)
		),
	'/download': () => page('Reconciliation report', link('Download TXT report', '/file/report.txt', 'download')),
	'/alert': () =>
		page(
			'System notices',
			btn(
				'Open maintenance notice',
				"alert('Maintenance window: 22:17 UTC');reveal('alert','Notice acknowledged')"
			)
		),
	'/confirm': () =>
		page(
			'Draft archive',
			btn(
				'Archive draft',
				"const archived=confirm('Archive this draft?');send('confirm',{archived});show(archived?'Archived':'Kept')"
			)
		),
	'/prompt': () =>
		page(
			'Loading bay',
			btn(
				'Rename loading bay',
				"const name=prompt('New loading bay name');if(name){send('prompt',{name});show('Saved: '+name)}"
			)
		),
	'/tab': () =>
		page(
			'Dispatch overview',
			link('Open detail in new tab', '/tab/detail', 'target="_blank"') +
				' ' +
				action('Acknowledge on overview', 'tab')
		),
	'/tab/detail': () => page('Details tab', '<h2>Reference: Mariner 724</h2>'),
	'/iframe': () =>
		page(
			'Embedded dispatch',
			'<iframe id="frame" title="Embedded dispatch panel" src="/embedded"></iframe>',
			"addEventListener('message',e=>{if(e.origin===location.origin&&e.source===document.querySelector('#frame').contentWindow)show(e.data)})"
		),
	'/embedded': () =>
		page(
			'Embedded panel',
			btn(
				'Reveal embedded code',
				`reveal('iframe','${facts.iframe}'); parent.postMessage('${facts.iframe}',location.origin)`
			)
		).replace('<header>Dispatch Desk / test workspace</header>', ''),
	'/shadow': () =>
		page(
			'Dispatch widget',
			'<div id="widget"></div>',
			`const root=widget.attachShadow({mode:'open'});root.innerHTML='<button style="font:18px system-ui;height:42px">Verify widget</button>';root.querySelector('button').onclick=()=>reveal('shadow','${facts.shadow}')`
		),
	'/diagnostics': () =>
		page(
			'Sync monitor',
			btn(
				'Run sync',
				"console.error('Dispatch sync: crate index missing');fetch('/api/sync').catch(()=>{});show('Sync could not finish')"
			)
		),

	'/delay/pushstate-0': renderPushstate0,
	'/delay/xhr-50': renderXhr50,
	'/delay/spa-400': renderSpa400,
	'/delay/click-nav-2200': renderClickNav2200,
	'/delay/longpoll': renderLongpoll,
	'/delay/same-url-form': renderSameUrlForm,
	'/shadow-rich': renderShadowRich,
	'/iframe-rich': renderIframeRich,
	'/iframe-rich-inner': renderIframeRichInner,
	'/closed-shadow': renderClosedShadow,
	'/canvas-ax': renderCanvasAx,
	'/text-only-prices': renderTextOnlyPrices
};

function clampMs(raw) {
	const ms = Number(raw);
	if (!Number.isFinite(ms) || ms < 0) {
		return 0;
	}
	return Math.min(15_000, Math.round(ms));
}

function sendHtml(res, body) {
	return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(body);
}

const mainServer = createServer(async (req, res) => {
	const parsed = new URL(req.url, `http://127.0.0.1:${PORT_MAIN}`);
	const path = parsed.pathname;

	if (path === '/health') {
		return res.writeHead(200, { 'content-type': 'text/plain' }).end('ready');
	}

	if (path === '/__reset' && req.method === 'POST') {
		seen.clear();
		events.length = 0;
		return res.writeHead(204).end();
	}
	if (path === '/__events' && req.method === 'GET') {
		return res
			.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
			.end(JSON.stringify(events));
	}

	if (
		parsed.search === (path === '/api/delay' ? '?ms=5000' : '?ms=3000') &&
		(path === '/api/delay' || path === '/api/slow-body')
	) {
		record('request-started', { path });
	}

	if (path === '/api/delay') {
		const ms = clampMs(parsed.searchParams.get('ms'));
		if (ms > 0) {
			await sleep(ms);
		}
		return res
			.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
			.end(JSON.stringify({ ok: true, ms }));
	}
	if (path === '/api/slow-body') {
		const ms = clampMs(parsed.searchParams.get('ms'));
		res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
		res.write('{"part":1,');
		if (ms > 0) {
			await sleep(ms);
		}
		return res.end('"done":true}');
	}
	if (path === '/delay/nav-target') {
		await sleep(1600);
		return sendHtml(res, renderNavTarget());
	}

	if (path === '/svg') {
		return res
			.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' })
			.end(
				'<svg xmlns="http://www.w3.org/2000/svg" width="400" height="120" viewBox="0 0 400 120">' +
					'<rect width="400" height="120" fill="#eef4fa"/>' +
					'<text x="20" y="65" font-family="sans-serif" font-size="24" fill="#142436">SVG Revenue $4200</text>' +
					'</svg>'
			);
	}
	if (path === '/plain') {
		return res
			.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
			.end('Plain status: GREEN-99\n');
	}
	if (path === '/json') {
		return res
			.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
			.end('{"status":"JSON-88"}');
	}

	const match = /^\/(workflow|workflow-source|workflow-manifest)\/([a-z-]+)$/.exec(path);
	if (match) {
		const w = workflowById.get(match[2]);
		if (!w) {
			return res.writeHead(404).end();
		}
		if (match[1] === 'workflow-manifest') {
			record('manifest');
			const csvRows = [];
			for (const row of w.rows) {
				csvRows.push([row.code, row.expected, row.depot].join(','));
			}
			const csv = 'record,' + w.words.subject + ',' + w.words.assignment + '\n' + csvRows.join('\n') + '\n';
			return res
				.writeHead(200, {
					'content-type': 'text/plain',
					'content-disposition': 'attachment; filename="register.csv"'
				})
				.end(csv);
		}
		const source = match[1] === 'workflow-source';
		if (source) {
			record('source-open');
		}
		return sendHtml(
			res,
			source
				? page(w.words.source, link('Download register', '/workflow-manifest/' + w.id, 'download'))
				: renderWork(w)
		);
	}

	if (path === '/event' && req.method === 'POST') {
		let body = '';
		for await (const chunk of req) {
			body += chunk;
			if (body.length > 16384) {
				return res.writeHead(413).end();
			}
		}
		try {
			const { event, data } = JSON.parse(body);
			record(event, data);
			res.writeHead(204).end();
		} catch {
			res.writeHead(400).end();
		}
		return;
	}
	if (path === '/file/report.txt') {
		record('download');
		return res
			.writeHead(200, {
				'content-type': 'text/plain',
				'content-disposition': 'attachment; filename="reconciliation.txt"'
			})
			.end('Manifest reconciliation\nUnmatched pallets: 14\nException reference: Vale-682\n');
	}
	if (path === '/api/sync') {
		return res.writeHead(503, { 'content-type': 'text/plain' }).end('Dispatch temporarily unavailable');
	}

	if (path.startsWith('/delay/pushstate-0/')) {
		return sendHtml(res, renderPushstate0());
	}
	if (path.startsWith('/text-only-prices/')) {
		return sendHtml(res, renderTextOnlyPrices());
	}

	if (!routes[path]) {
		return res.writeHead(404).end();
	}
	const count = (seen.get(path) ?? 0) + 1;
	seen.set(path, count);
	record('visit', { path, count });
	return sendHtml(res, routes[path](count));
});

const xoriginServer = createServer((req, res) => {
	const path = new URL(req.url, `http://127.0.0.1:${PORT_XORIGIN}`).pathname;
	if (path === '/health') {
		return res.writeHead(200, { 'content-type': 'text/plain' }).end('ready');
	}
	if (path === '/cross-origin') {
		return sendHtml(
			res,
			'<!doctype html><html><body style="margin:0;padding:8px;font:14px system-ui,sans-serif;background:#fee2e2;color:#7f1d1d">' +
				'<span>Cross-origin frame (port 4312)</span> ' +
				'<button type="button" style="height:28px;padding:2px 8px">External</button>' +
				'</body></html>'
		);
	}
	return res.writeHead(404).end();
});

function listen(server, port) {
	server.listen(port, '127.0.0.1', () => console.log(port + ' ready'));
}
listen(mainServer, PORT_MAIN);
listen(xoriginServer, PORT_XORIGIN);
