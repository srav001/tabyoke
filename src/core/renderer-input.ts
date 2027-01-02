import type { AgentOverlayPolicy } from './browser-wire.ts';

export function fillEditable(element: HTMLElement, value: string) {
	const doc = element.ownerDocument;
	const isInput = element instanceof HTMLInputElement;
	const input = isInput ? { _tag: 'Input' as const, element, type: element.type } : { _tag: 'Other' as const };
	const control = isInput || element instanceof HTMLTextAreaElement;
	function canEdit() {
		return (
			(input._tag === 'Other' || input.element.type === input.type) &&
			element.isConnected &&
			element.checkVisibility({ visibilityProperty: true }) &&
			!element.closest('[inert], [aria-disabled="true"], [aria-readonly="true"]') &&
			(control ? !element.matches(':disabled, [readonly]') : element.isContentEditable)
		);
	}
	function stillTargeted() {
		let root: Document | ShadowRoot = doc;
		while (root.activeElement?.shadowRoot?.activeElement) {
			root = root.activeElement.shadowRoot;
		}
		return root.activeElement === element && canEdit();
	}
	if (!canEdit()) {
		return 'Gone';
	}
	element.focus();
	if (!stillTargeted()) {
		return 'Gone';
	}
	if (control) {
		element.select();
	} else {
		const range = doc.createRange();
		range.selectNodeContents(element);
		doc.getSelection()?.removeAllRanges();
		doc.getSelection()?.addRange(range);
	}
	if (!stillTargeted()) {
		return 'Gone';
	}
	const before = control ? element.value : '';
	if (!doc.execCommand(value === '' ? 'delete' : 'insertText', false, value)) {
		return 'Unchanged';
	}
	// EDGE_CASE: A controlled input can put the old value back while the edit runs.
	if (control && element.value === before) {
		// SAFETY: A shallow clone is the same kind of control, so it cleans the value the same way.
		const probe = element.cloneNode() as typeof element;
		probe.value = value;
		return probe.value === before ? 'Filled' : 'Unchanged';
	}
	return 'Filled';
}

export function assignTransferredFiles(input: HTMLInputElement, files: readonly File[]) {
	const transfer = new DataTransfer();
	for (const file of files) {
		transfer.items.add(file);
	}
	input.files = transfer.files;
	input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
	input.dispatchEvent(new Event('change', { bubbles: true }));
	return true;
}

type PagePoint = { readonly x: number; readonly y: number };

export type AgentOverlayRequest =
	| { readonly _tag: 'Remove' | 'Conceal' | 'Reveal' }
	| (AgentOverlayPolicy & {
			readonly _tag: 'Show';
			readonly cover: 'Visible' | 'Concealed';
			readonly from: PagePoint;
			readonly to: PagePoint;
			readonly click: 'Click' | 'Move';
			readonly glideMs: number;
	  });

export function agentOverlay(request: AgentOverlayRequest): Promise<boolean> | boolean {
	const key = Symbol.for('tabyoke.agent-overlay');
	// EDGE_CASE: Each call is a separate evaluation, so the keeper and a waiting Show stay on the document.
	type Kept = { keeper: MutationObserver; cover: 'Visible' | 'Concealed'; cancel(): void };
	const kept: Kept = Object.getOwnPropertyDescriptor(document, key)?.value ?? {
		keeper: new MutationObserver(() => {}),
		cover: 'Visible',
		cancel() {}
	};
	Object.defineProperty(document, key, { value: kept, configurable: true });
	let found: HTMLElement | undefined;
	for (const element of document.querySelectorAll<HTMLElement>('tabyoke-agent[data-tabyoke-agent]')) {
		// EDGE_CASE: Turbo and htmx restore history from a copy of <body>, which holds a host with no shadow root.
		if (element.shadowRoot) {
			found = element;
		} else {
			element.remove();
		}
	}
	if (request._tag !== 'Show') {
		if (request._tag === 'Remove') {
			kept.cancel();
			kept.keeper.disconnect();
			found?.remove();
		} else {
			kept.cover = request._tag === 'Conceal' ? 'Concealed' : 'Visible';
			found?.toggleAttribute('data-concealed', request._tag === 'Conceal');
		}
		return true;
	}
	kept.cancel();
	kept.cover = request.cover;
	// EDGE_CASE: React 18 rebuilds a hydrated page over an extra node in <html> or before the end of a streaming <body>.
	if (!placeable()) {
		// EDGE_CASE: The action this Show was for is over, so its glide and pulse are not replayed.
		const late = { ...request, from: request.to, click: 'Move' as const, glideMs: 0 };
		return new Promise((resolve) => {
			const observer = new MutationObserver(retry);
			const timer = setTimeout(cancel, 2000);
			function retry() {
				if (document.documentElement) {
					observer.observe(document.documentElement, { childList: true });
				}
				if (placeable()) {
					stop();
					resolve(agentOverlay({ ...late, cover: kept.cover }));
				}
			}
			function stop() {
				clearTimeout(timer);
				observer.disconnect();
				document.removeEventListener('readystatechange', retry);
				kept.cancel = () => {};
			}
			function cancel() {
				stop();
				resolve(false);
			}
			kept.cancel = cancel;
			document.addEventListener('readystatechange', retry);
			observer.observe(document, { childList: true });
			retry();
		});
	}
	// EDGE_CASE: An SVG or XML document cannot hold the host.
	if (!(document.documentElement instanceof HTMLElement)) {
		return true;
	}
	const { pointer, edge, cover, from, to, click, glideMs } = request;
	const host = found ?? createHost();
	host.toggleAttribute('data-concealed', cover === 'Concealed');
	raise(host);
	if (pointer !== 'Animated') {
		return true;
	}
	const cursor = host.shadowRoot?.querySelector<HTMLElement>('.cursor');
	if (!cursor) {
		return true;
	}
	const dx = to.x - from.x;
	const dy = to.y - from.y;
	for (const glide of cursor.getAnimations()) {
		glide.cancel();
	}
	cursor.style.translate = to.x + 'px ' + to.y + 'px';
	const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
	const pulse = () => {
		if (click === 'Click' && !reduced) {
			const easing = 'ease-in-out';
			cursor.querySelector('svg')?.animate({ scale: [1, 0.8, 1] }, { duration: 220, easing });
			cursor.querySelector('.ring')?.animate({ opacity: [0.6, 0], scale: [0.3, 1.6] }, { duration: 420, easing });
		}
		return true;
	};
	const length = Math.hypot(dx, dy);
	if (reduced || !length || !glideMs) {
		return pulse();
	}
	const bend = Math.min(0.12, 60 / length) * (dx > 0 ? -1 : 1);
	const frames = Array.from({ length: 25 }, (_, i) => {
		const t = i / 24;
		const eased = t ** 3 * (10 - 15 * t + 6 * t * t);
		const curve = 2 * (1 - eased) * eased * bend;
		return { translate: `${from.x + dx * eased - dy * curve}px ${from.y + dy * eased + dx * curve}px` };
	});
	return cursor.animate(frames, { duration: glideMs, easing: 'linear' }).finished.then(pulse, () => true);

	function placeable() {
		const root = document.documentElement;
		return !!root && (!(root instanceof HTMLElement) || (document.readyState !== 'loading' && !!document.body));
	}
	function raise(host: HTMLElement) {
		// EDGE_CASE: A page's CSS zoom reaches the top layer and would move the pointer off its point.
		host.style.setProperty('--agent-unzoom', String(1 / document.body.currentCSSZoom));
		// EDGE_CASE: An open dialog or popover covers every z-index, so the host goes back to the top of the top layer.
		if (host.matches(':popover-open')) {
			host.hidePopover();
		}
		host.showPopover();
	}
	// EDGE_CASE: Turbo replaces <body> and htmx empties it within one document, which drops the host.
	function keep(host: HTMLElement) {
		kept.keeper.disconnect();
		let restored = false;
		const keeper = new MutationObserver(() => {
			const body = document.body;
			if (!body) {
				return;
			}
			keeper.observe(body, { childList: true });
			// EDGE_CASE: Once per task, or a page that strips unknown nodes would trade removals with this forever.
			if (!host.isConnected && !restored) {
				restored = true;
				setTimeout(() => {
					restored = false;
				});
				body.append(host);
				raise(host);
			}
		});
		keeper.observe(document.documentElement, { childList: true });
		keeper.observe(document.body, { childList: true });
		kept.keeper = keeper;
	}
	function createHost() {
		const host = document.createElement('tabyoke-agent');
		host.setAttribute('data-tabyoke-agent', '');
		host.setAttribute('popover', 'manual');
		const shadow = host.attachShadow({ mode: 'open' });
		// EDGE_CASE: A page's CSP or Trusted Types rules block style elements and innerHTML, not these.
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(
			// EDGE_CASE: Only important :host rules beat a page's own important rules for this element.
			':host{all:initial!important;display:block!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;zoom:var(--agent-unzoom)!important;--agent-glow:#1667d9}' +
				'@media (prefers-color-scheme:dark){:host{--agent-glow:#6ea8ff}}' +
				':host([data-concealed]){visibility:hidden!important}' +
				'.edge{position:fixed;inset:0}' +
				'.Bold{box-shadow:inset 0 0 18px 4px color-mix(in srgb,var(--agent-glow) 50%,transparent)}' +
				'.Thin{box-shadow:inset 0 0 9px 2px color-mix(in srgb,var(--agent-glow) 50%,transparent)}' +
				'.cursor{position:fixed;left:0;top:0;width:16px;height:16px;filter:drop-shadow(0 0 2px var(--agent-glow)) drop-shadow(0 0 8px var(--agent-glow))}' +
				'.cursor svg{display:block;width:100%;height:100%;overflow:visible;transform-origin:0 0}' +
				'.ring{position:absolute;left:0;top:0;width:24px;height:24px;border:2px solid var(--agent-glow);border-radius:999px;translate:-50% -50%;opacity:0}'
		);
		shadow.adoptedStyleSheets = [sheet];
		if (edge !== 'Off') {
			shadow.append(div('edge ' + edge));
		}
		if (pointer === 'Animated') {
			const arrow = div('cursor');
			const svg = vector('svg', { viewBox: '0 0 14 14' });
			for (const [color, width] of [
				['#fff', '2.5'],
				['#000', '1']
			] as const) {
				const attributes = { fill: color, stroke: color, 'stroke-width': width, 'stroke-linejoin': 'round' };
				svg.append(vector('path', { d: 'M0 0 14 4.5 7.3 7.8 5 13.4z', ...attributes }));
			}
			arrow.append(div('ring'), svg);
			shadow.append(arrow);
		}
		document.body.append(host);
		keep(host);
		return host;
	}
	function div(className: string) {
		return Object.assign(document.createElement('div'), { className });
	}
	function vector(name: string, attributes: Record<string, string>) {
		const element = document.createElementNS('http://www.w3.org/2000/svg', name);
		for (const [key, value] of Object.entries(attributes)) {
			element.setAttribute(key, value);
		}
		return element;
	}
}
