import type {
	AxFallback,
	ExtractedText,
	FindInPageResult,
	FindRefResult,
	OutlineEntry,
	PageFacts,
	ReadRegionResult,
	RefCandidate,
	NameQuery,
	RefQuery,
	RefResolveMode,
	ResolveRefResult,
	RevealRefResult,
	ScrollTargetResult
} from './browser-wire.ts';

type CursorMotion = Record<'from' | 'to', { x: number; y: number }> & {
	click: 'Click' | 'Move';
	markup: string;
};

export const cursorMarkup =
	'<style>' +
	':host{--agent-glow:#1667d9}@media (prefers-color-scheme: dark){:host{--agent-glow:#6ea8ff}}' +
	`.cursor{position:fixed;left:0;top:0;width:16px;height:16px;transform-origin:0 0;filter:drop-shadow(0 0 2px var(--agent-glow)) drop-shadow(0 0 8px var(--agent-glow))}` +
	'.cursor svg{display:block;width:100%;height:100%;overflow:visible;transform-origin:0 0;animation:wiggle 2s ease-in-out infinite alternate}' +
	'.cursor.moving svg{animation-play-state:paused}' +
	'@keyframes wiggle{from{rotate:-8deg}to{rotate:8deg}}' +
	'.ring{position:absolute;left:0;top:0;width:24px;height:24px;border:2px solid var(--agent-glow);border-radius:999px;translate:-50% -50%;opacity:0}' +
	'@media (prefers-reduced-motion: reduce){.cursor svg{animation:none}}' +
	`</style><div class="cursor"><div class="ring"></div><svg viewBox="0 0 14 14"><path d="M0 0 14 4.5 7.3 7.8 5 13.4z" fill="#fff" stroke="#fff" stroke-width="2.5" stroke-linejoin="round"/><path d="M0 0 14 4.5 7.3 7.8 5 13.4z" fill="#000" stroke="#000" stroke-width="1" stroke-linejoin="round"/></svg></div>`;
export function makeBrowserDom() {
	const visibility = { visibilityProperty: true, opacityProperty: true } as const;
	const contentVisibility = {
		visibilityProperty: true,
		opacityProperty: true,
		contentVisibilityAuto: true
	} as const;
	const skipTags: readonly string[] = ['script', 'style', 'noscript', 'template'];
	const findSkipTags: readonly string[] = ['script', 'style', 'noscript', 'template', 'textarea', 'option'];
	const replacedTags =
		' img input textarea select iframe video audio hr br svg object embed progress meter canvas script style noscript template slot ';
	const blockTags =
		' address article aside blockquote br dd details dialog div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr iframe li main nav ol p pre section summary table tbody tfoot thead tr ul ';
	const inlineTags =
		' a abbr b bdi bdo cite code data del dfn em font i ins kbd label mark q s samp small span strong sub sup time u var wbr ';
	const ranges = new WeakMap<Document, Range>();
	type DomCandidate = Node | EventTarget | null | undefined;
	function isElement(node: DomCandidate): node is Element {
		return node !== null && node !== undefined && 'nodeType' in node && node.nodeType === 1;
	}
	function isHtmlElement(node: DomCandidate): node is HTMLElement {
		return isElement(node) && node.namespaceURI === 'http://www.w3.org/1999/xhtml';
	}
	function isText(node: DomCandidate): node is Text {
		return node !== null && node !== undefined && 'nodeType' in node && node.nodeType === 3;
	}
	function isDocument(node: DomCandidate): node is Document {
		return node !== null && node !== undefined && 'nodeType' in node && node.nodeType === 9;
	}
	function isShadowRoot(node: DomCandidate): node is ShadowRoot {
		return node !== null && node !== undefined && 'nodeType' in node && node.nodeType === 11 && 'host' in node;
	}
	function isInput(node: DomCandidate): node is HTMLInputElement {
		return isHtmlElement(node) && node.localName === 'input';
	}
	function isTextarea(node: DomCandidate): node is HTMLTextAreaElement {
		return isHtmlElement(node) && node.localName === 'textarea';
	}
	function isSelect(node: DomCandidate): node is HTMLSelectElement {
		return isHtmlElement(node) && node.localName === 'select';
	}
	function isButton(node: DomCandidate): node is HTMLButtonElement {
		return isHtmlElement(node) && node.localName === 'button';
	}
	function isAnchor(node: DomCandidate): node is HTMLAnchorElement {
		return isHtmlElement(node) && node.localName === 'a';
	}
	function isImage(node: DomCandidate): node is HTMLImageElement {
		return isHtmlElement(node) && node.localName === 'img';
	}
	function isSvg(node: DomCandidate): node is SVGElement {
		return isElement(node) && node.namespaceURI === 'http://www.w3.org/2000/svg';
	}
	function isIframe(node: DomCandidate): node is HTMLIFrameElement {
		return isHtmlElement(node) && node.localName === 'iframe';
	}
	function isLabel(node: DomCandidate): node is HTMLLabelElement {
		return isHtmlElement(node) && node.localName === 'label';
	}
	function isForm(node: DomCandidate): node is HTMLFormElement {
		return isHtmlElement(node) && node.localName === 'form';
	}
	function isSlot(node: DomCandidate): node is HTMLSlotElement {
		return isHtmlElement(node) && node.localName === 'slot';
	}
	function styleOf(el: Element, pseudo?: string): CSSStyleDeclaration {
		return el.ownerDocument.defaultView?.getComputedStyle(el, pseudo) ?? getComputedStyle(el, pseudo);
	}
	function rangeFor(doc: Document): Range {
		let range = ranges.get(doc);
		if (!range) {
			range = doc.createRange();
			ranges.set(doc, range);
		}
		return range;
	}
	function enclosingFrame(doc: Document): Element | null {
		if (doc === document) return null;
		try {
			const frame = doc.defaultView?.frameElement ?? null;
			if (!isElement(frame)) return null;
			if (isIframe(frame) && frame.contentDocument !== doc) return null;
			return frame;
		} catch {
			return null;
		}
	}
	function frameDocument(el: Element): Document | null {
		if (!isIframe(el)) return null;
		try {
			return el.contentDocument;
		} catch {
			return null;
		}
	}
	function frameBody(el: Element): Element | null {
		return frameDocument(el)?.body ?? null;
	}
	function inTopTree(el: Element): boolean {
		let cur: Element | null = el;
		for (let depth = 0; cur && depth <= 16; depth++) {
			if (!cur.isConnected) return false;
			const doc = cur.ownerDocument;
			if (doc === document) return true;
			cur = enclosingFrame(doc);
		}
		return false;
	}
	function isRendered(el: Element): boolean {
		for (let cur: Element | null = el, depth = 0; cur && depth < 32; cur = composedParent(cur), depth++) {
			if (cur.checkVisibility(visibility)) return true;
			const style = styleOf(cur);
			if (style.display !== 'contents' || style.visibility === 'hidden' || cur.hasAttribute('hidden'))
				return false;
		}
		return false;
	}
	function frameTransform(frame: Element) {
		const fr = frame.getBoundingClientRect();
		const style = styleOf(frame);
		const pl = Number.parseFloat(style.paddingLeft) || 0;
		const pt = Number.parseFloat(style.paddingTop) || 0;
		const pr = Number.parseFloat(style.paddingRight) || 0;
		const pb = Number.parseFloat(style.paddingBottom) || 0;
		const ow = isHtmlElement(frame) ? frame.offsetWidth : 0;
		const oh = isHtmlElement(frame) ? frame.offsetHeight : 0;
		const sx = ow ? fr.width / ow : 1;
		const sy = oh ? fr.height / oh : 1;
		const cLeft = fr.left + (frame.clientLeft + pl) * sx;
		const cTop = fr.top + (frame.clientTop + pt) * sy;
		const contentW = Math.max(0, frame.clientWidth - pl - pr);
		const contentH = Math.max(0, frame.clientHeight - pt - pb);
		return {
			fr,
			pl,
			pt,
			sx,
			sy,
			cLeft,
			cTop,
			cRight: cLeft + contentW * sx,
			cBottom: cTop + contentH * sy,
			contentW,
			contentH
		};
	}
	type RectBox = {
		readonly left: number;
		readonly top: number;
		readonly right: number;
		readonly bottom: number;
		readonly width: number;
		readonly height: number;
	};
	function toTopRect(el: Element, rawRect: DOMRect, mode: 'Clip' | 'Raw' = 'Clip'): RectBox | null {
		let left = rawRect.left;
		let top = rawRect.top;
		let right = rawRect.right;
		let bottom = rawRect.bottom;
		let cur: Element | null = el;
		for (let depth = 0; cur && depth <= 16; depth++) {
			if (!cur.isConnected) return null;
			const doc = cur.ownerDocument;
			if (doc === document) {
				if (mode === 'Clip') {
					left = Math.max(0, left);
					top = Math.max(0, top);
					right = Math.min(innerWidth, right);
					bottom = Math.min(innerHeight, bottom);
					if (right <= left || bottom <= top) return null;
				}
				return { left, top, right, bottom, width: right - left, height: bottom - top };
			}
			const frame = enclosingFrame(doc);
			if (!frame || !frame.checkVisibility(visibility)) return null;
			const { sx, sy, cLeft, cTop, cRight, cBottom, contentW, contentH } = frameTransform(frame);
			if (contentW <= 0 || contentH <= 0 || sx <= 0 || sy <= 0) return null;
			left = cLeft + left * sx;
			right = cLeft + right * sx;
			top = cTop + top * sy;
			bottom = cTop + bottom * sy;
			if (mode === 'Clip') {
				left = Math.max(left, cLeft);
				top = Math.max(top, cTop);
				right = Math.min(right, cRight);
				bottom = Math.min(bottom, cBottom);
				if (right <= left || bottom <= top) return null;
			}
			cur = frame;
		}
		return null;
	}
	function isVisibleInTop(el: Element): boolean {
		return (
			inTopTree(el) && el.checkVisibility(visibility) && toTopRect(el, el.getBoundingClientRect(), 'Raw') !== null
		);
	}
	type AxisClip = 'Open' | 'Clip' | 'Scroll';
	type ClipSpan = { start: number; end: number; mode: 'Contain' | 'Intersect' };
	type ClipState =
		| { readonly _tag: 'Blocked' }
		| { readonly _tag: 'Open' }
		| {
				readonly _tag: 'Box';
				readonly x: AxisClip;
				readonly y: AxisClip;
				readonly left: number;
				readonly top: number;
				readonly right: number;
				readonly bottom: number;
		  };
	function overflowBounds(el: Element, style: CSSStyleDeclaration, axis: 'X' | 'Y', start: number, end: number) {
		// EDGE_CASE: Metrics round one by one under CSS zoom, so edges come from computed styles; metrics only reveal gutters and foreign collapsed borders.
		const x = axis === 'X';
		const html = isHtmlElement(el);
		const display = style.display;
		if (html && /table-(row|header|footer|column)/.test(display)) return [start, end] as const;
		const client = x ? el.clientWidth : el.clientHeight;
		const lead = x ? el.clientLeft : el.clientTop;
		const offset = html ? (x ? el.offsetWidth : el.offsetHeight) : 0;
		const zoom = el.currentCSSZoom;
		const untransformed = Math.round((end - start) / zoom) === offset;
		// EDGE_CASE: A mirrored box, as in a reversed chat list, paints its leading edge last.
		// PERF: Equal edges read the same mirrored, so only unequal ones walk the ancestors.
		function inset(leading: number, trailing: number, scale: number) {
			const swapped = leading !== trailing && isMirrored(el, axis);
			return [
				start + (swapped ? trailing : leading) * scale,
				end - (swapped ? leading : trailing) * scale
			] as const;
		}
		function metricBounds() {
			const scale = untransformed ? zoom : (end - start) / (offset || 1);
			return inset(lead, offset - client - lead, scale);
		}
		const collapsed = html && style.borderCollapse === 'collapse';
		if (collapsed && (display === 'table' || display === 'inline-table')) return metricBounds();
		const collapsedCell = collapsed && display === 'table-cell';
		const borderScale = collapsedCell ? 0.5 : 1;
		const px = Number.parseFloat;
		let before = px(x ? style.borderLeftWidth : style.borderTopWidth) * borderScale;
		let after = px(x ? style.borderRightWidth : style.borderBottomWidth) * borderScale;
		let size = px(x ? style.width : style.height);
		const contentBox = style.boxSizing !== 'border-box';
		if (contentBox)
			size +=
				before +
				after +
				px(x ? style.paddingLeft : style.paddingTop) +
				px(x ? style.paddingRight : style.paddingBottom);
		const layout = html ? offset : client + Math.round(before + after);
		const gap = contentBox ? layout - size : size - before - after - client;
		const scroll = x ? style.overflowY : style.overflowX;
		const gutters =
			scroll === 'auto' || scroll === 'scroll' || (scroll === 'hidden' && style.scrollbarGutter !== 'auto');
		let gutter = 0;
		if (html && gutters && gap > 0.75) {
			// EDGE_CASE: Bars snap to device pixels and only styled ones scale with zoom. A collapsed cell takes no other size for a bar: it may be a neighbour's border.
			const ratio = zoom * (el.ownerDocument.defaultView ?? window).devicePixelRatio;
			const leading = lead > Math.round(before);
			const sides = leading && style.scrollbarGutter.includes('both-edges') ? 2 : 1;
			const bar =
				style.scrollbarWidth === 'auto' && style.scrollbarColor === 'auto'
					? px(styleOf(el, '::-webkit-scrollbar')[x ? 'width' : 'height'])
					: 0;
			const device = bar > 0 ? bar * ratio : (style.scrollbarWidth === 'thin' ? 11 : 15) * devicePixelRatio;
			const expected = (Math.floor(Math.fround(device)) * sides) / ratio;
			gutter = Math.abs(expected - gap) < 0.6 ? expected : collapsedCell ? 0 : Math.round(gap * ratio) / ratio;
			const leadGutter = leading ? gutter / sides : 0;
			before += leadGutter;
			after += gutter - leadGutter;
			if (contentBox) size += gutter;
		}
		if (collapsedCell) {
			// EDGE_CASE: A collapsed cell has half of its own borders unless a neighbour's or a hidden one won.
			const sizeOk =
				contentBox && untransformed ? Math.abs(end - start - size * zoom) < 0.1 : Math.abs(gap - gutter) <= 0.6;
			if (Math.round(Math.fround(before)) !== lead || !sizeOk) return metricBounds();
		}
		return inset(before, after, (end - start) / (size || layout || 1));
	}
	function isMirrored(el: Element, axis: 'X' | 'Y') {
		let mirrored = false;
		for (let cur: Element | null = el; cur && cur.ownerDocument === el.ownerDocument; cur = composedParent(cur)) {
			const { transform, scale, rotate } = styleOf(cur);
			const matrix = new DOMMatrix(transform);
			const [scaleX, scaleY = scaleX] = scale.split(' ');
			if ((axis === 'X' ? matrix.a : matrix.d) < -1e-6) mirrored = !mirrored;
			if (Number(axis === 'X' ? scaleX : scaleY) < 0) mirrored = !mirrored;
			if (rotate === '180deg') mirrored = !mirrored;
		}
		return mirrored;
	}
	function axisClip(overflow: string): AxisClip {
		return overflow === 'visible' ? 'Open' : overflow === 'hidden' || overflow === 'clip' ? 'Clip' : 'Scroll';
	}
	function clipOf(el: Element, cache?: Map<Element, ClipState>): ClipState {
		const known = cache?.get(el);
		if (known) return known;
		const style = styleOf(el);
		let state: ClipState;
		if (style.clipPath !== 'none' || style.clip !== 'auto') state = { _tag: 'Blocked' };
		else if (
			el === el.ownerDocument.documentElement ||
			style.display === 'contents' ||
			(style.overflowX === 'visible' && style.overflowY === 'visible')
		)
			state = { _tag: 'Open' };
		else {
			const box = el.getBoundingClientRect();
			const x = axisClip(style.overflowX);
			const y = axisClip(style.overflowY);
			// EDGE_CASE: Unlike the reference harness, clip edges follow CSS zoom and transforms; unclipped axes are never compared.
			const [left, right] = x !== 'Open' ? overflowBounds(el, style, 'X', box.left, box.right) : [box.left, box.right];
			const [top, bottom] = y !== 'Open' ? overflowBounds(el, style, 'Y', box.top, box.bottom) : [box.top, box.bottom];
			state = { _tag: 'Box', x, y, left, top, right, bottom };
		}
		cache?.set(el, state);
		return state;
	}
	function isClippedVisible(
		el: Element,
		rawRect: DOMRect,
		mode: 'Contain' | 'Intersect',
		cache?: Map<Element, ClipState>,
		bounds: 'Viewport' | 'Dom' = 'Viewport'
	): boolean {
		if (rawRect.width <= 0 || rawRect.height <= 0) return false;
		const xs: ClipSpan = { start: rawRect.left, end: rawRect.right, mode };
		const ys: ClipSpan = { start: rawRect.top, end: rawRect.bottom, mode };
		function clipAxis(span: ClipSpan, clip: AxisClip, start: number, end: number) {
			// EDGE_CASE: Computed CSS sizes and transformed DOMRects can round a shared layout edge differently.
			const precision = 1 / 1024;
			if (clip === 'Open') return true;
			// EDGE_CASE: Dom bounds ignore scroll position: a scrolling axis can bring its content anywhere into its box.
			if (clip === 'Scroll' && bounds === 'Dom') {
				span.start = start;
				span.end = end;
				span.mode = 'Intersect';
			} else if (span.mode === 'Contain') return span.start >= start - precision && span.end <= end + precision;
			else {
				span.start = Math.max(span.start, start);
				span.end = Math.min(span.end, end);
			}
			return span.end > span.start;
		}
		function clipBox(left: number, top: number, right: number, bottom: number, x: AxisClip, y: AxisClip) {
			return clipAxis(xs, x, left, right) && clipAxis(ys, y, top, bottom);
		}
		let cur: Element | null = el;
		let depth = 0;
		while (cur) {
			if (++depth > 48 || !cur.isConnected) return false;
			const doc = cur.ownerDocument;
			for (let node: Element | null = cur; node && node.ownerDocument === doc; node = composedParent(node)) {
				if (++depth > 64) return false;
				const state = clipOf(node, cache);
				if (state._tag === 'Blocked') return false;
				if (state._tag === 'Box' && !clipBox(state.left, state.top, state.right, state.bottom, state.x, state.y))
					return false;
			}
			if (doc === document) break;
			const frame = enclosingFrame(doc);
			if (!frame || !frame.checkVisibility(visibility)) return false;
			const { sx, sy, cLeft, cTop, cRight, cBottom, contentW, contentH } = frameTransform(frame);
			if (contentW <= 0 || contentH <= 0 || sx <= 0 || sy <= 0) return false;
			xs.start = cLeft + xs.start * sx;
			xs.end = cLeft + xs.end * sx;
			ys.start = cTop + ys.start * sy;
			ys.end = cTop + ys.end * sy;
			if (!clipBox(cLeft, cTop, cRight, cBottom, 'Scroll', 'Scroll')) return false;
			cur = frame;
		}
		return clipBox(0, 0, innerWidth, innerHeight, 'Scroll', 'Scroll');
	}
	function toTopPoint(el: Element, localX: number, localY: number) {
		let x = localX;
		let y = localY;
		let cur: Element | null = el;
		for (let depth = 0; cur && depth <= 16; depth++) {
			if (!cur.isConnected) return null;
			const doc = cur.ownerDocument;
			if (doc === document) return x >= 0 && y >= 0 && x < innerWidth && y < innerHeight ? { x, y } : null;
			const frame = enclosingFrame(doc);
			if (!frame || !frame.checkVisibility(visibility)) return null;
			const { sx, sy, cLeft, cTop, cRight, cBottom } = frameTransform(frame);
			x = cLeft + x * sx;
			y = cTop + y * sy;
			if (x < cLeft || y < cTop || x >= cRight || y >= cBottom) return null;
			cur = frame;
		}
		return null;
	}
	function fromTopPoint(el: Element, topX: number, topY: number) {
		if (el.ownerDocument === document) return { x: topX, y: topY };
		const frames: Element[] = [];
		let cur: Element | null = el;
		for (let depth = 0; cur && cur.ownerDocument !== document && depth < 16; depth++) {
			const frame = enclosingFrame(cur.ownerDocument);
			if (!frame) break;
			frames.push(frame);
			cur = frame;
		}
		let x = topX;
		let y = topY;
		for (let i = frames.length - 1; i >= 0; i--) {
			const frame = frames[i];
			if (!frame) continue;
			const { fr, pl, pt, sx, sy } = frameTransform(frame);
			if (sx <= 0 || sy <= 0) break;
			x = (x - fr.left) / sx - frame.clientLeft - pl;
			y = (y - fr.top) / sy - frame.clientTop - pt;
		}
		return { x, y };
	}
	function piercePoint(x: number, y: number) {
		let lx = x;
		let ly = y;
		let el = document.elementFromPoint(lx, ly);
		for (let depth = 0; el && depth < 16; depth++) {
			if (el.shadowRoot) {
				let inner = el.shadowRoot.elementFromPoint(lx, ly);
				if (inner === el) {
					// EDGE_CASE: Hitting a bare slotted Text node makes shadowRoot.elementFromPoint return the host while elementsFromPoint exposes the shadow element directly under it.
					const first = el.shadowRoot.elementsFromPoint(lx, ly)[0];
					if (first && first !== el && el.shadowRoot.contains(first)) inner = first;
				}
				if (!inner || inner === el) break;
				el = inner;
				continue;
			}
			const doc = frameDocument(el);
			if (!doc) break;
			const { fr, pl, pt, sx, sy, contentW, contentH } = frameTransform(el);
			if (sx <= 0 || sy <= 0) break;
			const localX = (lx - fr.left) / sx - el.clientLeft - pl;
			const localY = (ly - fr.top) / sy - el.clientTop - pt;
			if (localX < 0 || localY < 0 || localX >= contentW || localY >= contentH) break;
			const inner = doc.elementFromPoint(localX, localY);
			if (!inner) break;
			lx = localX;
			ly = localY;
			el = inner;
		}
		return { element: el, localX: lx, localY: ly };
	}
	function deepActiveElement(): Element | null {
		let active: Element | null = document.activeElement;
		for (let depth = 0; active && depth < 16; depth++) {
			if (active.shadowRoot?.activeElement) {
				active = active.shadowRoot.activeElement;
				continue;
			}
			const doc = frameDocument(active);
			if (doc?.activeElement) {
				active = doc.activeElement;
				continue;
			}
			break;
		}
		return active;
	}
	function composedParent(el: Element): Element | null {
		if (el.assignedSlot) return el.assignedSlot;
		if (el.parentElement) return el.parentElement;
		const parent = el.parentNode;
		if (isShadowRoot(parent)) return parent.host;
		if (isDocument(parent)) return enclosingFrame(parent);
		return null;
	}
	function composedContains(ancestor: Node, node: Node | null): boolean {
		if (!node) return false;
		if (ancestor === node) return true;
		if (ancestor.ownerDocument === node.ownerDocument && ancestor.contains(node)) return true;
		let cur: Node | null = node;
		for (let depth = 0; cur && depth < 128; depth++) {
			if (cur === ancestor) return true;
			if ((isElement(cur) || isText(cur)) && cur.assignedSlot) {
				cur = cur.assignedSlot;
				continue;
			}
			if (cur.parentNode) {
				cur = cur.parentNode;
				continue;
			}
			if (isShadowRoot(cur)) {
				cur = cur.host;
				continue;
			}
			if (isDocument(cur)) {
				cur = enclosingFrame(cur);
				continue;
			}
			return false;
		}
		return false;
	}
	function composedClosest(el: Element, selector: string): Element | null {
		for (let cur: Element | null = el, depth = 0; cur && depth < 128; cur = composedParent(cur), depth++)
			if (cur.matches(selector)) return cur;
		return null;
	}
	function hasComposedAncestor(el: Element, selector: string): boolean {
		return composedClosest(el, selector) !== null;
	}
	function getByIdInRoot(node: Node, id: string): Element | null {
		if (!id) return null;
		const root = node.getRootNode();
		if (isShadowRoot(root) || isDocument(root)) return root.getElementById(id);
		return node.ownerDocument?.getElementById(id) ?? null;
	}
	type WalkAction = 'Continue' | 'Skip' | 'Stop';
	type WalkOptions = {
		readonly iframes?: boolean;
		readonly elementsOnly?: boolean;
		readonly nodeBudget?: number;
		readonly countText?: boolean;
		enter(node: Node, depth: number): WalkAction;
		leave?(node: Element): void;
	};
	function walkComposed(roots: readonly Node[], options: WalkOptions) {
		const { iframes = false, elementsOnly = false, nodeBudget = 12_000, countText = false, enter, leave } = options;
		type Frame =
			| { readonly _tag: 'Enter'; readonly node: Node; readonly depth: number }
			| { readonly _tag: 'Leave'; readonly node: Element };
		const stack: Frame[] = [];
		for (let i = roots.length - 1; i >= 0; i--) {
			const root = roots[i];
			if (root) stack.push({ _tag: 'Enter', node: root, depth: 0 });
		}
		function pushChildren(parent: ParentNode, childDepth: number) {
			if (elementsOnly) {
				const children = parent.children;
				for (let i = children.length - 1; i >= 0; i--) {
					const child = children[i];
					if (child) stack.push({ _tag: 'Enter', node: child, depth: childDepth });
				}
			} else {
				for (let child = parent.lastChild; child; child = child.previousSibling)
					stack.push({ _tag: 'Enter', node: child, depth: childDepth });
			}
		}
		let visited = 0;
		let truncated = false;
		while (stack.length > 0) {
			const frame = stack.pop();
			if (!frame) break;
			if (frame._tag === 'Leave') {
				leave?.(frame.node);
				continue;
			}
			const { node, depth } = frame;
			const counts = countText ? isElement(node) || isText(node) : isElement(node);
			if (counts && visited >= nodeBudget) {
				truncated = true;
				break;
			}
			if (counts) visited++;
			const action = enter(node, depth);
			if (action === 'Stop') break;
			if (action === 'Skip' || !isElement(node)) continue;
			if (leave) stack.push({ _tag: 'Leave', node });
			if (node.shadowRoot) {
				if (depth >= 8) truncated = true;
				else pushChildren(node.shadowRoot, depth + 1);
				continue;
			}
			if (isSlot(node)) {
				const assigned = elementsOnly ? node.assignedElements() : node.assignedNodes();
				if (assigned.length > 0) {
					for (let i = assigned.length - 1; i >= 0; i--) {
						const child = assigned[i];
						if (child) stack.push({ _tag: 'Enter', node: child, depth });
					}
					continue;
				}
			}
			pushChildren(node, depth);
			if (iframes) {
				const body = frameBody(node);
				if (body) {
					if (depth >= 8) truncated = true;
					else stack.push({ _tag: 'Enter', node: body, depth: depth + 1 });
				}
			}
		}
		return { visited, truncated };
	}
	function walkTrees(roots: readonly Element[], nodeBudget = 12_000, status?: { truncated: boolean }): Element[] {
		const seen = new Set<Element>();
		const nodes: Element[] = [];
		const result = walkComposed(roots, {
			iframes: true,
			elementsOnly: true,
			nodeBudget,
			enter(node) {
				if (!isElement(node) || seen.has(node) || node.hasAttribute('data-tabyoke-agent')) return 'Skip';
				seen.add(node);
				nodes.push(node);
				return 'Continue';
			}
		});
		if (status && result.truncated) status.truncated = true;
		return nodes;
	}
	function findDialog(root: Element, status?: { truncated: boolean }, mode: 'Clip' | 'Raw' = 'Clip') {
		let modal: Element | null = null;
		let fallback: Element | null = null;
		const active = deepActiveElement();
		for (const candidate of walkTrees([root], 12_000, status)) {
			if (candidate.matches('dialog[open], [aria-modal="true"]')) {
				if (!candidate.checkVisibility(visibility)) continue;
				if (toTopRect(candidate, candidate.getBoundingClientRect(), mode) === null) continue;
				if (!modal || candidate.matches(':modal') || !modal.matches(':modal')) modal = candidate;
				if (candidate.matches(':modal') && composedContains(candidate, active)) break;
			} else if (!modal && candidate.matches('[role="dialog"], [role="alertdialog"]')) {
				if (!candidate.checkVisibility(visibility)) continue;
				if (toTopRect(candidate, candidate.getBoundingClientRect(), mode) !== null) fallback = candidate;
			}
		}
		return { modal, fallback };
	}
	function scrollableAncestor(element: Element | null, deltaX: number, deltaY: number): Element {
		for (let cur = element; cur; cur = composedParent(cur)) {
			if (cur === cur.ownerDocument.scrollingElement) {
				if (
					(deltaY !== 0 && cur.scrollHeight > cur.clientHeight) ||
					(deltaX !== 0 && cur.scrollWidth > cur.clientWidth)
				)
					return cur;
				continue;
			}
			const { overflowX, overflowY } = styleOf(cur);
			if (
				(deltaY !== 0 && cur.scrollHeight > cur.clientHeight && /auto|scroll|overlay/.test(overflowY)) ||
				(deltaX !== 0 && cur.scrollWidth > cur.clientWidth && /auto|scroll|overlay/.test(overflowX))
			)
				return cur;
		}
		return (
			element?.ownerDocument.scrollingElement ??
			element?.ownerDocument.documentElement ??
			document.scrollingElement ??
			document.documentElement
		);
	}
	function targetAt(x: number, y: number, use: 'Form' | 'File'): Element | null {
		const node = piercePoint(x, y).element;
		if (use === 'File') return isInput(node) && node.type === 'file' ? node : null;
		if (!node) return null;
		const field = composedClosest(node, 'input,textarea,select,[contenteditable]');
		if (field) return field;
		const label = composedClosest(node, 'label');
		return isLabel(label) ? label.control : null;
	}
	function formPosition(element: Element) {
		if (!isVisibleInTop(element)) return { _tag: 'Gone' as const };
		const raw = element.getBoundingClientRect();
		const box = toTopRect(element, raw) ?? toTopRect(element, raw, 'Raw');
		if (!box) return { _tag: 'Gone' as const };
		return {
			_tag: isSelect(element) ? ('Select' as const) : ('Text' as const),
			x: box.left + box.width / 2,
			y: box.top + box.height / 2
		};
	}
	return {
		visibility,
		contentVisibility,
		skipTags,
		findSkipTags,
		replacedTags,
		blockTags,
		inlineTags,
		isElement,
		isHtmlElement,
		isText,
		isShadowRoot,
		isInput,
		isTextarea,
		isSelect,
		isButton,
		isAnchor,
		isImage,
		isSvg,
		isIframe,
		isLabel,
		isForm,
		isSlot,
		styleOf,
		rangeFor,
		enclosingFrame,
		frameDocument,
		inTopTree,
		isRendered,
		isVisibleInTop,
		toTopRect,
		clipOf,
		isClippedVisible,
		toTopPoint,
		fromTopPoint,
		piercePoint,
		deepActiveElement,
		composedParent,
		composedContains,
		composedClosest,
		hasComposedAncestor,
		getByIdInRoot,
		walkComposed,
		walkTrees,
		findDialog,
		scrollableAncestor,
		targetAt,
		formPosition
	};
}
export type BrowserDom = ReturnType<typeof makeBrowserDom>;

function installBrowserDom(create: typeof makeBrowserDom) {
	const key = Symbol.for('tabyoke.dom-walk');
	if (!Object.getOwnPropertyDescriptor(window, key)) Object.defineProperty(window, key, { value: create() });
}
export const browserDomInstall = '(' + installBrowserDom.toString() + ')(' + makeBrowserDom.toString() + ');';

export const pageFunctions = {
	domQuiet: function (ms: number, after: number | false = false, limit = 0, earliest = 0, token?: number) {
		const dom: BrowserDom = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk'))?.value;
		const key = Symbol.for('tabyoke.dom-activity');
		type Activity = {
			revision: number;
			at: number;
			waits: Map<number, (value: false) => void>;
			scan(roots?: readonly Element[], bump?: 'Bump' | 'Silent', mode?: 'Roots' | 'Hydrate'): boolean;
		};
		const installed: Activity | undefined = Object.getOwnPropertyDescriptor(window, key)?.value;
		let state: Activity;
		if (installed) state = installed;
		else {
			const styled = new WeakMap<Element, number>();
			const observed = new WeakSet<Node>();
			const observeOptions = {
				subtree: true,
				childList: true,
				attributes: true,
				attributeOldValue: true,
				characterData: true
			};
			function affectsPage(
				{ type, target, attributeName, oldValue, addedNodes, removedNodes }: MutationRecord,
				now: number
			) {
				if (dom.isElement(target) && dom.hasComposedAncestor(target, '[data-tabyoke-agent]')) return false;
				if (type === 'attributes') {
					if (!dom.isElement(target) || attributeName === null) return false;
					if (oldValue === target.getAttribute(attributeName)) return false;
					if (attributeName === 'style' || attributeName === 'class') {
						const last = styled.get(target);
						styled.set(target, now);
						if (last !== undefined && now - last < 200) return false;
					}
					return true;
				}
				if (type !== 'childList') return true;
				for (const node of addedNodes)
					if (!dom.isElement(node) || !node.matches('[data-tabyoke-agent]')) return true;
				for (const node of removedNodes)
					if (!dom.isElement(node) || !node.matches('[data-tabyoke-agent]')) return true;
				return false;
			}
			const observer = new MutationObserver((records) => {
				const now = performance.now();
				let changed = false;
				let added: Element[] | undefined;
				for (const record of records) {
					if (record.type === 'childList') {
						for (const node of record.addedNodes)
							if (dom.isElement(node) && !node.hasAttribute('data-tabyoke-agent')) (added ??= []).push(node);
					}
					if (affectsPage(record, now)) changed = true;
				}
				if (changed) {
					state.revision++;
					state.at = now;
				}
				if (added) scan(added, 'Bump');
			});
			function observeRoot(root: Node, bump: 'Bump' | 'Silent') {
				if (observed.has(root)) return;
				observed.add(root);
				if (bump === 'Bump') {
					state.revision++;
					state.at = performance.now();
				}
				try {
					observer.observe(root, observeOptions);
				} catch {}
			}
			function scan(
				roots?: readonly Element[],
				bump: 'Bump' | 'Silent' = 'Bump',
				mode: 'Roots' | 'Hydrate' = 'Roots'
			) {
				const start = roots ?? (document.documentElement ? [document.documentElement] : []);
				let loading = false;
				for (const el of dom.walkTrees(start)) {
					if (el.shadowRoot) observeRoot(el.shadowRoot, bump);
					if (dom.isIframe(el)) {
						if (!observed.has(el)) {
							observed.add(el);
							el.addEventListener('load', () => {
								state.revision++;
								state.at = performance.now();
								scan([el], 'Bump');
							});
						}
						const frameDoc = dom.frameDocument(el);
						if (frameDoc) observeRoot(frameDoc, bump);
					}
					if (
						mode === 'Hydrate' &&
						!loading &&
						el.getAttribute('data-slot') === 'hydrate-loader' &&
						dom.isVisibleInTop(el)
					)
						loading = true;
				}
				return loading;
			}
			state = { revision: 0, at: performance.now(), waits: new Map(), scan };
			Object.defineProperty(window, key, { value: state });
			observeRoot(document, 'Silent');
			if (document.documentElement) scan(undefined, 'Silent');
		}
		if (ms === 0 && token !== undefined) {
			state.waits.get(token)?.(false);
			return state.revision;
		}
		if (ms === 0) {
			if (installed && document.documentElement) state.scan(undefined, 'Bump');
			return state.revision;
		}
		const started = performance.now();
		const notBefore = started + earliest;
		function quiet(untilReady: number) {
			if (untilReady > 0) return false;
			const loading = document.documentElement ? state.scan(undefined, 'Bump', 'Hydrate') : false;
			if (loading || (after !== false && state.revision <= after)) return false;
			if (Math.max(notBefore, state.at + ms) - performance.now() > 0) return false;
			return state.revision;
		}
		// PERF: A zero or negative deadline answers synchronously, without arming a timer.
		if (limit <= 0) return quiet(Math.max(notBefore, state.at + ms) - started);
		const deadline = started + limit;
		return new Promise<number | false>((resolve) => {
			let timer: ReturnType<typeof setTimeout>;
			if (token !== undefined) state.waits.set(token, finish);
			function poll() {
				const now = performance.now();
				const untilReady = Math.max(notBefore, state.at + ms) - now;
				const revision = quiet(untilReady);
				const remaining = deadline - now;
				if (revision !== false || remaining <= 0) return finish(revision);
				const nextWait = Math.max(notBefore, state.at + ms) - performance.now();
				timer = setTimeout(poll, Math.ceil(Math.min(remaining, nextWait > 0 ? nextWait : 25)));
			}
			function finish(result: number | false) {
				clearTimeout(timer);
				if (token !== undefined) state.waits.delete(token);
				resolve(result);
			}
			poll();
		});
	},
	routeTo: async function (path: string) {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const watch = new MutationObserver(() => resolve(true));
		const timer = setTimeout(resolve, 2000, false);
		try {
			watch.observe(document, { subtree: true, childList: true });
			history.pushState(null, '', path);
			dispatchEvent(new PopStateEvent('popstate', { state: null }));
			return await promise;
		} finally {
			clearTimeout(timer);
			watch.disconnect();
		}
	},
	pageDigest: function (
		edge?: 'top' | 'bottom',
		policy?: { _tag: 'Sample'; epoch: number; sample: number; acceptedSample: number },
		includeText?: boolean
	) {
		const dom: BrowserDom = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk'))?.value;
		const rootScroller = document.scrollingElement ?? document.documentElement;
		const body = document.body ?? document.documentElement;
		let area = rootScroller;
		let size = 0;
		const scrollContainers: { readonly node: HTMLElement; readonly order: number }[] = [];
		const needsArea = area.scrollHeight <= area.clientHeight;
		function bounded(text: string) {
			return text.length <= 8192 ? text : '[omitted]';
		}
		function cleanLabel(text: string, max = 80) {
			const compact = text.replace(/\s+/g, ' ').trim();
			return compact.length > max ? compact.slice(0, max - 1).toWellFormed() + '…' : compact;
		}
		function visible(element: Element) {
			return (
				!dom.hasComposedAncestor(element, '[data-tabyoke-agent]') &&
				element.checkVisibility(dom.contentVisibility) &&
				dom.toTopRect(element, element.getBoundingClientRect()) !== null
			);
		}
		type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
		function isField(element: Element): element is Field {
			return dom.isInput(element) || dom.isSelect(element) || dom.isTextarea(element);
		}
		const excluded = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
		function staticText(element: Element) {
			if (dom.hasComposedAncestor(element, excluded)) return '';
			let value = '';
			dom.walkComposed([element], {
				enter(node) {
					if (dom.isText(node)) {
						value += node.data;
						return 'Continue';
					}
					return dom.isElement(node) && !node.matches(excluded) ? 'Continue' : 'Skip';
				}
			});
			return value.trim() ? value : '';
		}
		function ariaName(element: Element) {
			const ids = element.getAttribute('aria-labelledby');
			let referenced = '';
			if (ids)
				for (const id of ids.trim().split(/\s+/)) {
					const target = dom.getByIdInRoot(element, id);
					const text = target && staticText(target);
					if (text) referenced += (referenced ? ' ' : '') + text;
				}
			const aria = element.getAttribute('aria-label');
			return referenced || (aria?.trim() ? aria : '');
		}
		function label(element: Element, caption?: string) {
			const aria = ariaName(element);
			if (aria) return aria;
			if (isField(element) || dom.isButton(element)) {
				const owner = element.labels?.[0];
				const named = owner && staticText(owner);
				if (named) return named;
				if ((dom.isInput(element) || dom.isTextarea(element)) && element.placeholder.trim())
					return element.placeholder;
				return (dom.isButton(element) && (caption ?? staticText(element))) || element.name || element.localName;
			}
			return (caption ?? staticText(element)) || element.localName;
		}
		// EDGE_CASE: checkValidity and reportValidity would dispatch invalid events.
		function validation(field: Field, state: ValidityState | undefined) {
			if (field.getAttribute('aria-invalid') === 'true') return 'marked invalid';
			if (!state || state.valid || state.valueMissing) return '';
			if (state.typeMismatch) return 'wrong format';
			if (state.patternMismatch) return 'does not match required pattern';
			if (state.rangeUnderflow || state.rangeOverflow) return 'out of range';
			return 'invalid value';
		}
		function firstHeading(container: Element) {
			for (const el of dom.walkTrees([container], 200)) {
				if (el === container) continue;
				const t = el.localName;
				if (t === 'h1' || t === 'h2' || t === 'h3' || el.getAttribute('role') === 'heading') return el;
			}
			return null;
		}
		function isOpaqueElement(element: Element) {
			const tag = element.localName;
			if (tag === 'canvas') {
				if (!element.checkVisibility(dom.visibility)) return false;
				const raw = element.getBoundingClientRect();
				return raw.width >= 16 && raw.height >= 16 && dom.toTopRect(element, raw) !== null;
			}
			if (
				element.shadowRoot ||
				element.childNodes.length > 0 ||
				!dom.isHtmlElement(element) ||
				dom.replacedTags.includes(' ' + tag + ' ') ||
				!element.checkVisibility(dom.visibility)
			)
				return false;
			const raw = element.getBoundingClientRect();
			if (raw.width < 16 || raw.height < 16 || dom.toTopRect(element, raw) === null) return false;
			if (tag.includes('-')) return true;
			const style = dom.styleOf(element);
			const padY = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
			const minH = Number.parseFloat(style.minHeight) || 0;
			const contentH = element.clientHeight - padY;
			if (contentH < 16 || contentH <= minH) return false;
			if (style.aspectRatio !== 'auto') return false;
			if (element.computedStyleMap?.().get('height')?.toString() !== 'auto') return false;
			if (
				dom.styleOf(element, '::before').content !== 'none' ||
				dom.styleOf(element, '::after').content !== 'none'
			)
				return false;
			const parent = element.parentElement;
			if (!parent) return true;
			const parentStyle = dom.styleOf(parent);
			if (parentStyle.display.includes('grid')) return false;
			if (parentStyle.display.includes('flex')) {
				if (parentStyle.flexDirection.startsWith('column')) return style.flexGrow === '0';
				return (
					style.alignSelf !== 'stretch' &&
					(style.alignSelf !== 'auto' || parentStyle.alignItems !== 'stretch')
				);
			}
			return true;
		}
		function hasDirectVisibleText(element: Element) {
			if (dom.skipTags.includes(element.localName)) return false;
			let hasText = false;
			for (let child = element.firstChild; child; child = child.nextSibling) {
				if (dom.isText(child) && child.data.trim()) {
					hasText = true;
					break;
				}
			}
			if (!hasText && element.shadowRoot) {
				for (let child = element.shadowRoot.firstChild; child; child = child.nextSibling) {
					if (dom.isText(child) && child.data.trim()) {
						hasText = true;
						break;
					}
				}
			}
			return (
				hasText &&
				element.checkVisibility(dom.visibility) &&
				dom.toTopRect(element, element.getBoundingClientRect(), 'Raw') !== null
			);
		}
		function outlineKind(element: Element): OutlineEntry['kind'] | undefined {
			const tag = element.localName;
			if (tag === 'h1' || tag === 'h2' || tag === 'h3') return tag;
			if ((tag === 'dialog' && element.hasAttribute('open')) || element.getAttribute('aria-modal') === 'true')
				return 'dialog';
			const role = element.getAttribute('role');
			if (role === 'tablist') return 'tablist';
			if (tag === 'nav' || role === 'navigation') return 'nav';
			if (tag === 'main' || role === 'main') return 'main';
			if (tag === 'aside') return 'aside';
			return undefined;
		}
		function regionLabel(element: Element, fallback: string, withHeading: boolean) {
			const named = ariaName(element);
			const heading = !named && withHeading ? firstHeading(element) : null;
			return cleanLabel(named || (heading ? staticText(heading) : '') || fallback);
		}
		const headings: string[] = [];
		const outlineSeen = new Set<Element>();
		const outlineRaw: {
			readonly order: number;
			readonly kind: OutlineEntry['kind'];
			readonly label: string;
			readonly top: number;
		}[] = [];
		let hasVisibleText = false;
		let hasMainOpaque = false;
		const childAxUrls: string[] = [];
		function considerScroller(element: Element, order: number, collectContainers: boolean) {
			if (!dom.isHtmlElement(element) || element.childElementCount === 0) return;
			const height = element.clientHeight;
			const scrollHeight = element.scrollHeight;
			if (height <= 0 || (!needsArea && height < 40) || scrollHeight <= height) return;
			const overflow = dom.styleOf(element).overflowY;
			if (overflow !== 'auto' && overflow !== 'scroll') return;
			if (needsArea) {
				const box = element.clientWidth * height;
				if (box > size) {
					area = element;
					size = box;
				}
			}
			if (collectContainers && height >= 40 && scrollHeight > height + 80 && scrollContainers.length < 16)
				scrollContainers.push({ node: element, order });
		}
		function considerHeading(element: Element) {
			const tag = element.localName;
			if (
				headings.length >= 5 ||
				(tag !== 'h1' && tag !== 'h2') ||
				!dom.isHtmlElement(element) ||
				!element.checkVisibility(dom.visibility) ||
				dom.toTopRect(element, element.getBoundingClientRect()) === null
			)
				return;
			const text = element.innerText.trim();
			if (text) headings.push(bounded(text));
		}
		if (edge) {
			if (needsArea && body) for (const element of dom.walkTrees([body])) considerScroller(element, 0, false);
			area.scrollTo({ top: edge === 'top' ? 0 : area.scrollHeight, behavior: 'instant' });
		}
		if (body) {
			let order = 0;
			for (const element of dom.walkTrees([body])) {
				const idx = order++;
				if (!hasVisibleText && hasDirectVisibleText(element)) hasVisibleText = true;
				if (!hasMainOpaque) {
					if (element.ownerDocument === document) {
						if (isOpaqueElement(element)) hasMainOpaque = true;
					} else if (childAxUrls.length < 4) {
						const frameUrl = element.ownerDocument.URL.slice(0, 2048).toWellFormed();
						if (!childAxUrls.includes(frameUrl) && isOpaqueElement(element)) childAxUrls.push(frameUrl);
					}
				}
				if (!edge) considerScroller(element, idx, true);
				considerHeading(element);
				if (edge) {
					if (hasVisibleText && hasMainOpaque && headings.length === 5) break;
					continue;
				}
				if (outlineRaw.length < 16) {
					const kind = outlineKind(element);
					if (kind && element.checkVisibility(dom.visibility)) {
						const raw = element.getBoundingClientRect();
						if (raw.width > 0 || raw.height > 0) {
							const topRect = dom.toTopRect(element, raw, 'Raw');
							if (topRect) {
								const text =
									kind === 'h1' || kind === 'h2' || kind === 'h3'
										? cleanLabel(
												dom.isHtmlElement(element)
													? element.innerText
													: (element.textContent ?? '')
											)
										: regionLabel(element, kind, kind === 'dialog');
								if (text) {
									outlineSeen.add(element);
									outlineRaw.push({ order: idx, kind, label: text, top: topRect.top });
								}
							}
						}
					}
				}
			}
		}
		function snapshotOutline(): readonly OutlineEntry[] {
			const docHeight = Math.max(1, area.scrollHeight);
			const areaRect = area === rootScroller ? null : dom.toTopRect(area, area.getBoundingClientRect(), 'Raw');
			function pctOf(topCoord: number) {
				const top = topCoord + area.scrollTop - (areaRect ? areaRect.top : 0);
				return Math.max(0, Math.min(100, Math.round((Math.max(0, top) / docHeight) * 100)));
			}
			const entries: OutlineEntry[] = [];
			let rawIndex = 0;
			let scrollBudget = 16 - outlineRaw.length;
			for (const { node: container, order } of scrollContainers) {
				if (scrollBudget <= 0) break;
				if (container === rootScroller || outlineSeen.has(container)) continue;
				if (!container.checkVisibility(dom.visibility)) continue;
				const raw = container.getBoundingClientRect();
				if (raw.width <= 0 || raw.height <= 0) continue;
				const topRect = dom.toTopRect(container, raw, 'Raw');
				if (!topRect) continue;
				outlineSeen.add(container);
				for (; rawIndex < outlineRaw.length; rawIndex++) {
					const item = outlineRaw[rawIndex];
					if (!item || item.order >= order) break;
					entries.push({ kind: item.kind, label: item.label, pct: pctOf(item.top) });
				}
				entries.push({
					kind: 'scroll',
					label: regionLabel(container, 'scrollable region', true),
					pct: pctOf(topRect.top)
				});
				scrollBudget--;
			}
			for (; rawIndex < outlineRaw.length; rawIndex++) {
				const item = outlineRaw[rawIndex];
				if (item) entries.push({ kind: item.kind, label: item.label, pct: pctOf(item.top) });
			}
			return entries;
		}
		function snapshotFacts() {
			const facts: { -readonly [K in keyof PageFacts]: PageFacts[K] } = {};
			const active = dom.deepActiveElement();
			const foundDialog = body ? dom.findDialog(body) : { modal: null, fallback: null };
			const modal = foundDialog.modal ?? undefined;
			const dialog = foundDialog.modal ?? foundDialog.fallback ?? undefined;
			if (dialog) {
				const name = ariaName(dialog);
				const heading = name ? null : firstHeading(dialog);
				facts.dialog = bounded(name || (heading && staticText(heading)) || 'unnamed');
			}
			const scope = dialog ?? body;
			const busy = '[aria-busy="true"]';
			const loader = busy + ', [data-slot="hydrate-loader"], [role="progressbar"]:not([aria-valuenow])';
			type Form = { invalid: boolean; missing: Field[]; selects: HTMLSelectElement[]; submit?: string };
			const forms = new Map<Element, Form>();
			function owner(element: Element) {
				return (
					(isField(element) || dom.isButton(element) ? element.form : dom.composedClosest(element, 'form')) ??
					(modal && dom.composedContains(modal, element) ? modal : undefined)
				);
			}
			function form(key: Element) {
				let group = forms.get(key);
				if (!group) forms.set(key, (group = { invalid: false, missing: [], selects: [] }));
				return group;
			}
			const invalid: NonNullable<PageFacts['invalid']>[number][] = [];
			if (scope) {
				for (const element of dom.walkTrees([scope])) {
					if (!facts.loading && element.matches(loader) && visible(element)) facts.loading = true;
					if (
						(dom.isButton(element) ||
							(dom.isInput(element) && element.type === 'submit') ||
							element.getAttribute('role') === 'button') &&
						dom.hasComposedAncestor(element, ':disabled,[aria-disabled="true"]')
					) {
						const key = owner(element);
						if (key && !forms.get(key)?.submit && visible(element)) {
							const input = dom.isInput(element);
							const button = dom.isButton(element);
							const caption = input ? element.value : staticText(element);
							const name = input
								? caption.trim()
									? caption
									: 'Submit'
								: caption || label(element, caption);
							const nativeSubmit = (input || (button && element.type === 'submit')) && element.form;
							if (
								nativeSubmit ||
								(!(button && key !== modal) &&
									/\b(submit|save|create|confirm|continue|launch)\b/i.test(name))
							)
								form(key).submit = name;
						}
					}
					if (!isField(element)) continue;
					const key = owner(element);
					const state = element.willValidate ? element.validity : undefined;
					const missing = state?.valueMissing;
					const reason = validation(element, state);
					const select = dom.isSelect(element);
					if (!reason && (!key || (!missing && (!select || forms.get(key)?.selects.length === 6)))) continue;
					if (!visible(element)) continue;
					const group = key ? form(key) : undefined;
					if (group && missing && group.missing.length < 5) group.missing.push(element);
					if (reason) {
						if (group) group.invalid = true;
						if (invalid.length < 4) invalid.push({ label: bounded(label(element)), reason });
					}
					if (group && select && group.selects.length < 6) group.selects.push(element);
				}
			}
			if (invalid.length) facts.invalid = invalid;
			const activeForm = active ? owner(active) : undefined;
			const required: string[] = [];
			const selects: NonNullable<PageFacts['selects']>[number][] = [];
			function addSelect(field: HTMLSelectElement) {
				const options: string[] = [];
				const selected = field.selectedOptions;
				for (const option of field.options)
					if (!option.selected && options.push(bounded(option.label)) === 9) break;
				const more = field.options.length - options.length - selected.length;
				selects.push({
					label: bounded(label(field)),
					selected: bounded(selected[0]?.label ?? ''),
					options,
					more
				});
			}
			if (
				dom.isHtmlElement(active) &&
				(!dialog || dom.composedContains(dialog, active)) &&
				(isField(active) || active.matches('button, [role="button"]') || active.isContentEditable) &&
				visible(active)
			) {
				let state: NonNullable<PageFacts['focus']>['state'] = '';
				if (dom.isInput(active) && active.type === 'password') state = ' [masked]';
				else if (dom.isInput(active) && /^(checkbox|radio)$/.test(active.type))
					state = active.checked ? ' (checked)' : ' (unchecked)';
				else if (isField(active) && active.validity.valueMissing) state = ' (empty)';
				facts.focus = { tag: bounded(active.localName), label: bounded(label(active)), state };
				if (dom.isSelect(active)) addSelect(active);
			}
			for (const [key, group] of forms) {
				if (group.submit && !facts.submit) {
					const reason = key.matches(busy)
						? 'form busy'
						: group.missing.length
							? 'required fields are empty'
							: group.invalid
								? 'form has invalid fields'
								: 'reason not shown';
					facts.submit = { name: bounded(group.submit), reason };
				}
				if (group.submit || group.invalid || key === activeForm)
					for (const field of group.missing) {
						if (required.length === 5) break;
						required.push(bounded(label(field)));
					}
				if (group.selects.length <= 5)
					for (const field of group.selects) {
						if (selects.length === 5) break;
						if (field !== active) addSelect(field);
					}
			}
			if (required.length) facts.required = required;
			if (selects.length) facts.selects = selects;
			return { facts: Object.keys(facts).length ? facts : undefined, modal };
		}
		const outline = edge ? undefined : snapshotOutline();
		const factsResult = edge ? undefined : snapshotFacts();
		const facts = factsResult?.facts;
		const engine: ReturnType<typeof makeBrowserRefs> | undefined =
			policy?._tag === 'Sample'
				? Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.refs'))?.get?.()
				: undefined;
		const domActivity: { revision?: number } | undefined = Object.getOwnPropertyDescriptor(
			window,
			Symbol.for('tabyoke.dom-activity')
		)?.value;
		const refElements = includeText && !edge && engine && policy ? new Map<Element, string>() : undefined;
		const refs =
			engine && policy
				? engine.snapshot(policy.epoch, policy.sample, policy.acceptedSample, refElements)
				: undefined;
		let extracted: ReturnType<typeof extractDomText> | undefined;
		if (includeText && !edge) {
			const extract: typeof extractDomText | undefined = Object.getOwnPropertyDescriptor(
				window,
				Symbol.for('tabyoke.extract-text')
			)?.value;
			const textRoot = factsResult?.modal ?? body;
			if (extract && textRoot) extracted = extract(textRoot, { maxChars: 1500, viewportOnly: true, refElements });
		}
		const text: ExtractedText | undefined = extracted?.segments
			? extracted.segments.length > 0
				? {
						_tag: 'Segmented',
						segments: extracted.segments,
						...(extracted.truncated ? { truncated: true as const } : undefined)
					}
				: undefined
			: extracted?.text
				? {
						_tag: 'Plain',
						value: extracted.text,
						...(extracted.truncated ? { truncated: true as const } : undefined)
					}
				: undefined;
		const nonHtml = !/^(text\/html|application\/xhtml\+xml)$/i.test(document.contentType);
		const emptyDom = !hasVisibleText && headings.length === 0 && !outline?.length && !refs?.length;
		const axFallback: AxFallback =
			nonHtml || emptyDom || hasMainOpaque
				? { _tag: 'Main' }
				: childAxUrls.length > 0
					? { _tag: 'Child', urls: childAxUrls }
					: { _tag: 'Skip' };
		return {
			title: bounded(document.title),
			axFallback,
			top: Math.round(area.scrollTop),
			left: Math.round(area.scrollLeft || rootScroller.scrollLeft),
			height: area.scrollHeight,
			view: area.clientHeight,
			domRevision: domActivity?.revision ?? 0,
			headings,
			...(outline?.length ? { outline } : undefined),
			...(facts ? { facts } : undefined),
			...(refs ? { refs } : undefined),
			...(text ? { text } : undefined)
		};
	},
	staleRoutes: async function () {
		const browser: Window & { __reactRouterManifest?: { version?: string } } = window;
		const shown = browser.__reactRouterManifest?.version;
		if (shown === undefined) return false;
		const signal = AbortSignal.timeout(2000);
		const response = await fetch('/@id/__x00__virtual:react-router/browser-manifest', { signal });
		return (/'version':'([^']+)'/.exec(await response.text())?.[1] ?? shown) !== shown;
	},
	viteProblem: function () {
		return document.querySelector('vite-error-overlay')?.shadowRoot?.querySelector('.message')?.textContent ?? '';
	},
	findInPage: function ({
		query,
		scroll,
		measure = true
	}: {
		query: string;
		scroll: boolean;
		measure?: boolean;
	}): FindInPageResult {
		const dom: BrowserDom = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk'))?.value;
		const wanted = query.trim().toLowerCase();
		if (!wanted || wanted.length > 200 || !document.body) return { count: 0, matches: [], scrolled: false };
		const body = document.body;
		const scroller = document.scrollingElement ?? document.documentElement;
		const opacityOnly = { opacityProperty: true };
		function blockOf(element: Element) {
			const docBody = element.ownerDocument.body;
			for (let cur: Element | null = element; cur && cur !== docBody; cur = dom.composedParent(cur)) {
				if (cur.ownerDocument !== element.ownerDocument) break;
				if (!dom.inlineTags.includes(' ' + cur.localName + ' ')) return cur;
			}
			return docBody ?? element;
		}
		// EDGE_CASE: Unlike the reference harness, the host clips the snippet after it redacts, so no part of a secret is cut off and shown.
		function around(text: string, at: number) {
			const from = Math.max(0, at - 32768);
			return { text: text.slice(from, at + 32768), at: at - from };
		}
		type RunPart = { readonly node: Text; readonly start: number; readonly length: number; readonly glued: boolean };
		// EDGE_CASE: Unlike the reference harness, a match may cross inline tags that split a word, as in Check<strong>out</strong>.
		function occurrences(run: readonly RunPart[], runText: string) {
			const found: { start: number; end: number; text: string; at: number }[] = [];
			const lower = runText.toLowerCase();
			for (let at = lower.indexOf(wanted); at !== -1; at = lower.indexOf(wanted, at + wanted.length))
				found.push({ start: at, end: at + wanted.length, text: runText, at });
			const gaps: number[] = [];
			let joined = '';
			let copied = 0;
			for (const part of run) {
				if (!part.glued) continue;
				gaps.push(part.start - 1);
				joined += runText.slice(copied, part.start - 1);
				copied = part.start;
			}
			if (gaps.length === 0) return found;
			joined += runText.slice(copied);
			let passed = 0;
			function inRun(index: number) {
				while (passed < gaps.length && gaps[passed]! <= index + passed) passed++;
				return index + passed;
			}
			const tight = joined.toLowerCase();
			for (let at = tight.indexOf(wanted); at !== -1; at = tight.indexOf(wanted, at + wanted.length)) {
				const start = inRun(at);
				const end = inRun(at + wanted.length - 1) + 1;
				if (end - start > wanted.length) found.push({ start, end, text: joined, at });
			}
			return found.sort((a, b) => a.start - b.start);
		}
		function rawOffsets(raw: string, normStart: number, normEnd: number) {
			let i = 0;
			let limit = raw.length;
			while (i < limit && /\s/.test(raw.charAt(i))) i++;
			while (limit > i && /\s/.test(raw.charAt(limit - 1))) limit--;
			const first = i;
			let norm = 0;
			let start = -1;
			let end = limit;
			while (i < limit) {
				if (norm === normStart) start = i;
				if (/\s/.test(raw.charAt(i))) {
					while (i < limit && /\s/.test(raw.charAt(i))) i++;
				} else i++;
				norm++;
				if (norm === normEnd) {
					end = i;
					break;
				}
			}
			if (start === -1) start = first;
			if (end < start) end = limit;
			return { start, end };
		}
		function matchGeometry(block: Element, run: readonly RunPart[], found: number, matchLen: number) {
			const matchEnd = found + matchLen;
			let startPart = run[0];
			let endPart = run.at(-1);
			for (const part of run) {
				if (part.start <= found && found < part.start + part.length) startPart = part;
				else if (part.start > found && (!startPart || found >= startPart.start + startPart.length))
					startPart = part;
				if (part.start < matchEnd) endPart = part;
			}
			const targetNode = startPart?.node;
			const targetEl =
				targetNode?.parentElement ??
				(targetNode && dom.isShadowRoot(targetNode.parentNode) ? targetNode.parentNode.host : block);
			let raw: DOMRect;
			if (startPart && targetNode) {
				const range = dom.rangeFor(targetEl.ownerDocument);
				const sameRoot = endPart && endPart.node.getRootNode() === targetNode.getRootNode();
				const normStart = Math.max(0, found - startPart.start);
				const startOff = rawOffsets(
					targetNode.data,
					normStart,
					Math.min(startPart.length, matchEnd - startPart.start)
				);
				if (sameRoot && endPart && endPart !== startPart) {
					const endOff = rawOffsets(
						endPart.node.data,
						0,
						Math.min(endPart.length, Math.max(1, matchEnd - endPart.start))
					);
					range.setStart(targetNode, startOff.start);
					range.setEnd(endPart.node, endOff.end);
				} else {
					range.setStart(targetNode, startOff.start);
					range.setEnd(targetNode, startOff.end);
				}
				raw = range.getBoundingClientRect();
				if (raw.width <= 0 && raw.height <= 0) raw = targetEl.getBoundingClientRect();
			} else raw = targetEl.getBoundingClientRect();
			const clipped = dom.toTopRect(targetEl, raw);
			const clipEl = targetNode?.assignedSlot ?? targetEl;
			if (clipped && dom.isClippedVisible(clipEl, raw, 'Intersect'))
				return { targetEl, rect: clipped, visible: true };
			return { targetEl, rect: dom.toTopRect(targetEl, raw, 'Raw') ?? raw, visible: false };
		}
		function walkRuns(onRun: (block: Element, run: readonly RunPart[], runText: string) => boolean) {
			const visibleCache = new WeakMap<Element, boolean>();
			function elementVisible(element: Element) {
				const cached = visibleCache.get(element);
				if (cached !== undefined) return cached;
				const shown = dom.isRendered(element);
				visibleCache.set(element, shown);
				return shown;
			}
			let currentBlock: Element | undefined;
			let run: RunPart[] = [];
			let runText = '';
			let touching = false;
			let stopped = false;
			function flushRun() {
				if (!currentBlock || !runText) return false;
				const stop = onRun(currentBlock, run, runText);
				currentBlock = undefined;
				run = [];
				runText = '';
				if (stop) stopped = true;
				return stop;
			}
			const walkResult = dom.walkComposed([body], {
				iframes: true,
				enter(node) {
					if (stopped) return 'Stop';
					if (dom.isText(node)) {
						const chunk = node.data.replace(/\s+/g, ' ').trim();
						if (!chunk) {
							if (node.data) touching = false;
							return 'Continue';
						}
						const parent =
							node.parentElement ?? (dom.isShadowRoot(node.parentNode) ? node.parentNode.host : null);
						if (!parent || !elementVisible(parent)) return 'Continue';
						const block = blockOf(parent);
						if (block !== currentBlock) {
							if (flushRun()) return 'Stop';
							currentBlock = block;
						}
						const glued = runText !== '' && touching && !/^\s/.test(node.data);
						if (runText) runText += ' ';
						run.push({ node, start: runText.length, length: chunk.length, glued });
						runText += chunk;
						touching = !/\s$/.test(node.data);
						return 'Continue';
					}
					if (!dom.isElement(node)) return 'Skip';
					if (dom.findSkipTags.includes(node.localName) || node.hasAttribute('data-tabyoke-agent')) return 'Skip';
					// PERF: Rejecting display:none and opacity:0 subtrees avoids visiting hidden descendants while preserving visibility:visible children inside visibility:hidden parents.
					// EDGE_CASE: display:contents elements (including <slot>) report false for checkVisibility even when their children are visible.
					if (!node.checkVisibility(opacityOnly) && dom.styleOf(node).display !== 'contents') return 'Skip';
					if (dom.isIframe(node) && flushRun()) return 'Stop';
					if (node.localName === 'br') touching = false;
					return 'Continue';
				},
				leave(node) {
					if (!stopped && dom.isIframe(node)) flushRun();
				}
			});
			if (!stopped) flushRun();
			return walkResult.truncated;
		}
		function findScrollTarget() {
			let firstMatchEl: Element | undefined;
			let firstOffscreenEl: Element | undefined;
			const truncated = walkRuns((block, run, runText) => {
				for (const { start, end } of occurrences(run, runText)) {
					const { targetEl, visible } = matchGeometry(block, run, start, end - start);
					if (!firstMatchEl) firstMatchEl = targetEl;
					if (!visible) {
						firstOffscreenEl = targetEl;
						return true;
					}
				}
				return false;
			});
			return { target: firstOffscreenEl ?? firstMatchEl, truncated };
		}
		function collectMatches() {
			const docHeight = Math.max(1, scroller.scrollHeight);
			const scrollTop = scroller.scrollTop;
			const matches: FindInPageResult['matches'][number][] = [];
			let count = 0;
			const truncated = walkRuns((block, run, runText) => {
				for (const { start, end, text, at } of occurrences(run, runText)) {
					count++;
					if (matches.length >= 8) continue;
					const { rect, visible } = matchGeometry(block, run, start, end - start);
					const pct = Math.max(
						0,
						Math.min(100, Math.round((Math.max(0, rect.top + scrollTop) / docHeight) * 100))
					);
					if (visible) {
						const x = Math.round((rect.left + rect.right) / 2);
						const y = Math.round((rect.top + rect.bottom) / 2);
						matches.push({ ...around(text, at), pct, visible, x, y });
					} else matches.push({ ...around(text, at), pct, visible });
				}
				return false;
			});
			return { count, matches, truncated };
		}
		if (!scroll) {
			const found = collectMatches();
			return {
				count: found.count,
				matches: found.matches,
				scrolled: false,
				...(found.truncated ? { truncated: true as const } : undefined)
			};
		}
		const { target, truncated } = findScrollTarget();
		if (!target)
			return {
				count: 0,
				matches: [],
				scrolled: false,
				...(truncated ? { truncated: true as const } : undefined)
			};
		target.scrollIntoView({ behavior: 'instant', block: 'center' });
		for (
			let frame = dom.enclosingFrame(target.ownerDocument);
			frame;
			frame = dom.enclosingFrame(frame.ownerDocument)
		)
			frame.scrollIntoView({ behavior: 'instant', block: 'center' });
		if (!measure)
			return { count: 0, matches: [], scrolled: true, ...(truncated ? { truncated: true as const } : undefined) };
		const after = collectMatches();
		return {
			count: after.count,
			matches: after.matches,
			scrolled: true,
			...(after.truncated ? { truncated: true as const } : undefined)
		};
	},
	scrollToText: function (text: string) {
		const find: typeof pageFunctions.findInPage | undefined = Object.getOwnPropertyDescriptor(
			window,
			Symbol.for('tabyoke.find-in-page')
		)?.value;
		return find?.({ query: text, scroll: true, measure: false }).scrolled ?? false;
	},
	readRegion: function ({
		scope,
		ref
	}: {
		scope: 'main' | 'dialog' | 'page';
		ref?: { ref: string; epoch: number };
	}): ReadRegionResult {
		const dom: BrowserDom = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk'))?.value;
		function isVisible(element: Element) {
			return !dom.hasComposedAncestor(element, '[data-tabyoke-agent]') && dom.isVisibleInTop(element);
		}
		const pageRoot = document.body ?? document.documentElement;
		let root: Element | null = null;
		const scan = { truncated: false };
		if (ref) {
			const engine: ReturnType<typeof makeBrowserRefs> | undefined = Object.getOwnPropertyDescriptor(
				window,
				Symbol.for('tabyoke.refs')
			)?.get?.();
			root = engine?.elementOf(ref) ?? null;
			if (!root || !isVisible(root)) return { text: '', truncated: false, found: false };
		} else if (scope === 'dialog') {
			if (pageRoot) {
				const { modal, fallback } = dom.findDialog(pageRoot, scan, 'Raw');
				root = modal ?? fallback;
			}
			if (!root) return { text: '', truncated: scan.truncated, found: false };
		} else if (scope === 'main') {
			if (pageRoot) {
				for (const candidate of dom.walkTrees([pageRoot])) {
					if (candidate.matches('main, [role="main"]') && isVisible(candidate)) {
						root = candidate;
						break;
					}
				}
			}
			root ??= pageRoot;
		} else root = pageRoot;
		if (!root || dom.hasComposedAncestor(root, '[data-tabyoke-agent]'))
			return { text: '', truncated: false, found: false };
		const extract: typeof extractDomText | undefined = Object.getOwnPropertyDescriptor(
			window,
			Symbol.for('tabyoke.extract-text')
		)?.value;
		if (!extract) return { text: '', truncated: false, found: false };
		const { text, truncated } = extract(root, { maxChars: 6144, viewportOnly: false });
		return { text, truncated: truncated || scan.truncated, found: true };
	},
	passwordVisible: function () {
		const dom: BrowserDom = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk'))?.value;
		const body = document.body ?? document.documentElement;
		if (!body) return false;
		for (const element of dom.walkTrees([body]))
			if (dom.isInput(element) && element.type === 'password' && dom.isVisibleInTop(element)) return true;
		return false;
	},
	resolveRef: function (target: { ref: string; epoch: number }, mode: RefResolveMode): ResolveRefResult {
		const engine: ReturnType<typeof makeBrowserRefs> | undefined = Object.getOwnPropertyDescriptor(
			window,
			Symbol.for('tabyoke.refs')
		)?.get?.();
		if (!engine) return { _tag: 'BlockedBeforeInput', reason: 'StaleOrChanged' };
		return engine.check(target, mode === 'AllowDirectRebind' ? { allowRebind: true } : undefined);
	},
	findRef: function (query: RefQuery, epoch: number): FindRefResult {
		const engine: ReturnType<typeof makeBrowserRefs> | undefined = Object.getOwnPropertyDescriptor(
			window,
			Symbol.for('tabyoke.refs')
		)?.get?.();
		if (!engine) return { _tag: 'NotFound' };
		return engine.find(query, epoch);
	},
	revealRef: function (target: { ref: string; epoch: number }): RevealRefResult {
		const engine: ReturnType<typeof makeBrowserRefs> | undefined = Object.getOwnPropertyDescriptor(
			window,
			Symbol.for('tabyoke.refs')
		)?.get?.();
		return engine ? engine.reveal(target) : { _tag: 'InPlace' };
	},
	scrollTarget: function (
		target: { ref: string; epoch: number },
		deltaX: number,
		deltaY: number,
		mode?: RefResolveMode
	): ScrollTargetResult {
		const dom: BrowserDom = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk'))?.value;
		const engine: ReturnType<typeof makeBrowserRefs> | undefined = Object.getOwnPropertyDescriptor(
			window,
			Symbol.for('tabyoke.refs')
		)?.get?.();
		if (!engine) return { _tag: 'Unavailable' };
		let element = engine.elementOf(target);
		if (!element && mode === 'AllowDirectRebind') {
			const rebound = engine.check(target, { allowRebind: true });
			if (rebound._tag === 'Resolved') element = rebound.element;
		}
		if (!element || dom.hasComposedAncestor(element, '[data-tabyoke-agent]') || !dom.isVisibleInTop(element))
			return { _tag: 'Unavailable' };
		dom.scrollableAncestor(element, deltaX, deltaY).scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
		return { _tag: 'Scrolled' };
	},
	agentPointer: function ({ from, to, click, markup }: CursorMotion) {
		let host = document.querySelector<HTMLElement>('tabyoke-agent[data-tabyoke-agent]');
		if (!host) {
			host = document.createElement('tabyoke-agent');
			host.setAttribute('data-tabyoke-agent', '');
			host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none';
			host.attachShadow({ mode: 'open' }).innerHTML = markup;
			(document.body ?? document.documentElement).append(host);
		}
		host.style.display = 'block';
		const cursor = host.shadowRoot?.querySelector<HTMLElement>('.cursor');
		if (!cursor) return 0;
		const glyph = click === 'Click' ? cursor.querySelector('svg') : null;
		const ring = click === 'Click' ? cursor.querySelector('.ring') : null;
		const dx = to.x - from.x;
		const dy = to.y - from.y;
		for (const glide of cursor.getAnimations()) glide.cancel();
		cursor.style.translate = to.x + 'px ' + to.y + 'px';
		const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
		const length = reduced ? 0 : Math.hypot(dx, dy);
		function finish() {
			cursor?.classList.remove('moving');
			const easing = 'ease-in-out';
			glyph?.animate({ scale: [1, 0.8, 1] }, { duration: reduced ? 0 : 220, easing });
			ring?.animate({ opacity: [0.6, 0], scale: [0.3, 1.6] }, { duration: reduced ? 0 : 420, easing });
		}
		if (length) {
			const duration = Math.min(1000, Math.max(300, 150 + 120 * Math.log2(length / 24 + 1)));
			const bend = Math.min(0.12, 60 / length) * (dx > 0 ? -1 : 1);
			const frames = Array.from({ length: 25 }, (_, i) => {
				const t = i / 24;
				const eased = t ** 3 * (10 - 15 * t + 6 * t * t);
				const curve = 2 * (1 - eased) * eased * bend;
				return { translate: `${from.x + dx * eased - dy * curve}px ${from.y + dy * eased + dx * curve}px` };
			});
			cursor.classList.add('moving');
			const animation = cursor.animate(frames, { duration, easing: 'linear' });
			animation.onfinish = finish;
			return duration;
		}
		finish();
		return 0;
	}
};

export function changesDocument(op: keyof typeof pageFunctions, args: readonly unknown[]) {
	if (op === 'pageDigest') return args[0] === 'top' || args[0] === 'bottom';
	if (op === 'findInPage') {
		const first = args[0];
		return (typeof first === 'object' && first !== null && !Array.isArray(first)) && 'scroll' in first && first.scroll === true;
	}
	return op === 'routeTo' || op === 'scrollToText' || op === 'scrollTarget' || op === 'revealRef';
}

export function extractDomText(
	root: Element,
	options: {
		readonly maxChars: number;
		readonly viewportOnly: boolean;
		readonly refElements?: ReadonlyMap<Element, string>;
	}
) {
	const dom: BrowserDom = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk'))?.value;
	const { maxChars, viewportOnly, refElements } = options;
	const clipCache = viewportOnly ? new Map<Element, ReturnType<BrowserDom['clipOf']>>() : undefined;
	type TextSep = 'None' | 'Space' | 'Pipe' | 'Break';
	type TextSegment = { readonly sep: TextSep; readonly text: string; readonly ref?: string; readonly raw?: string };
	const segments: TextSegment[] | undefined = refElements ? [] : undefined;
	const activeRefStack: (string | undefined)[] = [];
	let activeRef: string | undefined;
	let out = '';
	let nonRefChars = 0;
	let sep: TextSep = 'None';
	let budgetFull = false;
	let rawTruncated = false;
	function hasOutput() {
		return segments ? segments.length > 0 : out.length > 0;
	}
	function emit(chunk: string, refOverride?: string, raw?: string) {
		if (!chunk) return;
		const currentSep = sep;
		sep = 'None';
		if (segments) {
			if (segments.length >= 250) {
				budgetFull = true;
				return;
			}
			const ref = refOverride ?? activeRef;
			if (ref !== undefined) {
				const text = chunk.length > 1600 ? chunk.slice(0, 1600).toWellFormed() : chunk;
				segments.push({
					sep: segments.length === 0 ? 'None' : currentSep,
					text,
					ref,
					...(raw !== undefined ? { raw } : undefined)
				});
				return;
			}
		}
		const glue =
			nonRefChars === 0
				? ''
				: currentSep === 'Break'
					? '\n'
					: currentSep === 'Pipe'
						? ' | '
						: currentSep === 'Space'
							? ' '
							: '';
		let emitted = chunk;
		if (nonRefChars + glue.length + chunk.length > maxChars) {
			budgetFull = true;
			const remaining = maxChars - nonRefChars;
			if (remaining <= glue.length) return;
			emitted = chunk.slice(0, remaining - glue.length).toWellFormed();
		}
		nonRefChars += glue.length + emitted.length;
		if (segments)
			segments.push({
				sep: segments.length === 0 ? 'None' : currentSep,
				text: emitted,
				...(raw !== undefined ? { raw } : undefined)
			});
		else out += glue + emitted;
	}
	function visibleLeaf(el: Element) {
		return !viewportOnly || dom.isClippedVisible(el, el.getBoundingClientRect(), 'Intersect', clipCache);
	}
	function emitToken(text: string, refOverride?: string, raw?: string) {
		emit(text, refOverride, raw);
		sep = 'Space';
	}
	const walkResult = dom.walkComposed([root], {
		iframes: true,
		enter(node) {
			if (budgetFull) return 'Stop';
			if (dom.isText(node)) {
				const sourceText = node.data;
				if (!sourceText.trim()) return 'Continue';
				let rawText = sourceText;
				let clippedRaw: string | undefined;
				let clippedLong = false;
				if (viewportOnly) {
					const parent =
						node.assignedSlot ??
						node.parentElement ??
						(dom.isShadowRoot(node.parentNode) ? node.parentNode.host : null);
					if (!parent) return 'Continue';
					const range = dom.rangeFor(parent.ownerDocument);
					range.selectNodeContents(node);
					const rect = range.getBoundingClientRect();
					if (!dom.isClippedVisible(parent, rect, 'Intersect', clipCache)) return 'Continue';
					if (!dom.isClippedVisible(parent, rect, 'Contain', clipCache)) {
						const len = sourceText.length;
						let lo = 1;
						let hi = len;
						while (lo < hi) {
							const mid = (lo + hi) >>> 1;
							range.setStart(node, 0);
							range.setEnd(node, mid);
							if (dom.isClippedVisible(parent, range.getBoundingClientRect(), 'Intersect', clipCache))
								hi = mid;
							else lo = mid + 1;
						}
						const visStart = lo - 1;
						lo = visStart;
						hi = len - 1;
						while (lo < hi) {
							const mid = (lo + hi + 1) >>> 1;
							range.setStart(node, mid);
							range.setEnd(node, len);
							if (dom.isClippedVisible(parent, range.getBoundingClientRect(), 'Intersect', clipCache))
								lo = mid;
							else hi = mid - 1;
						}
						const visEnd = lo + 1;
						if (visStart > 0 || visEnd < len) {
							rawText = sourceText.slice(visStart, visEnd).toWellFormed();
							clippedLong = len > 1600;
							if (segments) {
								const pad = Math.floor(Math.max(0, 1600 - (visEnd - visStart)) / 2);
								const start = len > 1600 ? Math.max(0, Math.min(len - 1600, visStart - pad)) : 0;
								clippedRaw = sourceText.slice(start, start + 1600).toWellFormed();
							}
						}
					}
				}
				const clean = rawText.replace(/\s+/g, ' ').trim();
				if (!clean) return 'Continue';
				if (clippedLong) rawTruncated = true;
				emitToken(clean, undefined, clippedRaw);
				return budgetFull ? 'Stop' : 'Continue';
			}
			if (!dom.isElement(node)) return 'Skip';
			const tag = node.localName;
			if (dom.skipTags.includes(tag) || node.hasAttribute('data-tabyoke-agent') || !dom.isRendered(node))
				return 'Skip';
			if (tag === 'canvas') {
				if (!visibleLeaf(node)) return 'Skip';
				const ids = node.getAttribute('aria-labelledby');
				let name = '';
				if (ids)
					for (const id of ids.trim().split(/\s+/, 16)) {
						const target = dom.getByIdInRoot(node, id);
						const text = target?.textContent?.replace(/\s+/g, ' ').trim();
						if (text) name += (name ? ' ' : '') + text;
					}
				name ||= node.getAttribute('aria-label')?.replace(/\s+/g, ' ').trim() ?? '';
				if (name) emitToken('[' + name + ']');
				return 'Skip';
			}
			if (dom.isInput(node)) {
				if (node.type === 'hidden' || !visibleLeaf(node)) return 'Skip';
				if (node.type === 'password') emitToken('[masked]');
				else if (node.type === 'checkbox' || node.type === 'radio')
					emitToken(node.checked ? '[checked]' : '[unchecked]');
				else {
					const val = node.value.replace(/\s+/g, ' ').trim();
					if (val) {
						const buttonRef =
							node.type === 'button' || node.type === 'submit' || node.type === 'reset'
								? refElements?.get(node)
								: undefined;
						emitToken('[' + val + ']', buttonRef);
					}
				}
				return 'Skip';
			}
			if (dom.isTextarea(node)) {
				if (!visibleLeaf(node)) return 'Skip';
				const val = node.value.replace(/\s+/g, ' ').trim();
				if (val) emitToken('[' + val + ']');
				return 'Skip';
			}
			if (dom.isSelect(node)) {
				if (!visibleLeaf(node)) return 'Skip';
				let selected = '';
				for (const option of node.selectedOptions) {
					const label = option.label.replace(/\s+/g, ' ').trim();
					if (label) selected += (selected ? ', ' : '') + label;
				}
				if (selected) emitToken('[' + selected + ']');
				return 'Skip';
			}
			if (dom.blockTags.includes(' ' + tag + ' ') && hasOutput()) sep = 'Break';
			if ((tag === 'td' || tag === 'th') && hasOutput() && sep !== 'Break') sep = 'Pipe';
			if (refElements) {
				const ownRef = !(dom.isHtmlElement(node) && node.isContentEditable) ? refElements.get(node) : undefined;
				activeRefStack.push(activeRef);
				if (ownRef !== undefined) activeRef = ownRef;
			}
			return 'Continue';
		},
		leave(node) {
			if (refElements) activeRef = activeRefStack.pop();
			if (dom.blockTags.includes(' ' + node.localName + ' ') && hasOutput()) sep = 'Break';
		}
	});
	const truncated = budgetFull || rawTruncated || walkResult.truncated;
	return segments ? { text: '', truncated, segments } : { text: out.trim(), truncated };
}

export function findFormOption(options: HTMLOptionsCollection, value: string) {
	const wanted = value.trim().toLowerCase();
	let partial: HTMLOptionElement | undefined;
	for (const option of options) {
		const label = option.label.trim().toLowerCase();
		if (option.value === value || label === wanted) return option;
		if (!partial && wanted && label.includes(wanted)) partial = option;
	}
	return partial;
}

type RowBoundEntry = {
	readonly _tag: 'RowBound';
	readonly node: WeakRef<Element>;
	readonly unit: WeakRef<Element>;
	readonly identity: string;
	readonly role: string;
	readonly name: string;
};
type DirectEntry = {
	readonly _tag: 'Direct';
	node: WeakRef<Element>;
	readonly role: string;
	readonly name: string;
	readonly identity: string;
	readonly rowState: 'None' | 'Identified';
	readonly rebind: 'Unique' | 'Never';
};
type RefEntry = RowBoundEntry | DirectEntry;
type ElementIdRecord = {
	readonly ref: string;
	readonly tier: 'RowBound' | 'Direct';
	readonly identity: string;
};
type StagedElementId = { readonly node: Element; readonly record: ElementIdRecord };
type Registry =
	| { readonly _tag: 'Empty'; readonly epoch: number }
	| {
			readonly _tag: 'Snapshot';
			readonly epoch: number;
			readonly url: string;
			readonly entries: Map<string, RefEntry>;
			readonly elementIds: WeakMap<Element, ElementIdRecord>;
			nextId: number;
	  };

export function refLabels(rawName: string, rawRow: string) {
	const name = rawName.replace(/\s+/g, ' ').trim();
	const row = rawRow.replaceAll('\u001f', ' ').replace(/\s+/g, ' ').trim();
	if (!name || name.length > 160 || !row) return;
	const index = name.indexOf(row);
	const included =
		index >= 0 &&
		!/[\p{L}\p{N}_-]/u.test(name.charAt(index - 1)) &&
		!/[\p{L}\p{N}_-]/u.test(name.charAt(index + row.length));
	return { name, row: included ? '' : row.slice(0, (row.codePointAt(63) ?? 0) > 0xffff ? 63 : 64) };
}

export function makeBrowserRefs(labels: typeof refLabels) {
	const dom: BrowserDom = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk'))?.value;
	const buttons = 'button,[role="button"]';
	const links = 'a[href],[role="link"]';
	const rowActionSelector = buttons + ',' + links;
	const actionSelector =
		'button,a[href],summary,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="option"]';
	const controlSelector =
		'input:not([type="hidden"]),textarea,select,[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="slider"],[contenteditable="true"],[contenteditable=""]';
	const selector = actionSelector + ',' + controlSelector;
	const decorative = '[aria-hidden="true"]';
	const fields = 'input,select,textarea';
	const labelSkipped = fields + ',' + decorative;
	const ownsSelector = selector + ',[tabindex]:not([tabindex="-1"])';
	const excluded =
		selector +
		',label,nav,[role="navigation"],[role="menu"],[role="menubar"],[role="tablist"],thead,[data-tabyoke-agent]';
	const portalSelector = '[role="listbox"],[role="menu"],[role="dialog"],[data-scope]';
	const landmarkSelector =
		'dialog,[aria-modal="true"],[role="dialog"],form,fieldset,nav,main,aside,header,footer,section,article,[role="navigation"],[role="main"],[role="region"],[role="complementary"],[role="tablist"],tr,li';
	const sectionSelector =
		'form,fieldset,section,article,dialog,[role="region"],[role="group"],[role="dialog"],[role="tabpanel"]';
	const interactiveRoles =
		' button link menuitem tab option checkbox radio switch combobox slider textbox searchbox spinbutton listbox ';
	const clickRoles = ' button link menuitem tab ';
	const inputRoles = {
		checkbox: 'checkbox',
		radio: 'radio',
		range: 'slider',
		number: 'spinbutton',
		search: 'searchbox',
		file: 'file',
		button: 'button',
		submit: 'button',
		reset: 'button',
		image: 'button'
	} as const;
	function isInputRole(type: string): type is keyof typeof inputRoles {
		return Object.hasOwn(inputRoles, type);
	}
	const attributes = ['id', 'role', 'aria-label', 'aria-labelledby', 'aria-hidden', 'title'];
	const stale = { _tag: 'BlockedBeforeInput', reason: 'StaleOrChanged' } as const;
	const duplicate = { _tag: 'Duplicate' } as const;
	type SeenRefs = { readonly _tag: 'None' } | { readonly _tag: 'Seen'; readonly elements: WeakSet<Element> };
	type PendingRefs =
		| { readonly _tag: 'None' }
		| { readonly _tag: 'Pending'; readonly sample: number; readonly elements: WeakSet<Element> };
	type RefState = { registry: Registry; accepted: SeenRefs; pending: PendingRefs };
	type RefEvent =
		| { readonly _tag: 'Retire' }
		| { readonly _tag: 'BeginSnapshot'; readonly epoch: number; readonly acceptedSample: number }
		| {
				readonly _tag: 'CommitSnapshot';
				readonly cleared: Registry;
				readonly epoch: number;
				readonly sample: number;
				readonly url: string;
				readonly entries: Map<string, RefEntry>;
				readonly elementIds: WeakMap<Element, ElementIdRecord>;
				readonly staged: readonly StagedElementId[];
				readonly nextId: number;
				readonly elements: WeakSet<Element>;
		  }
		| {
				readonly _tag: 'AddFound';
				readonly epoch: number;
				readonly url: string;
				readonly ref: string;
				readonly staged: readonly StagedElementId[];
				readonly nextId: number;
				readonly entry: RefEntry;
		  }
		| {
				readonly _tag: 'Rebind';
				readonly entry: DirectEntry;
				readonly element: Element;
				readonly record: ElementIdRecord;
		  };
	const none = { _tag: 'None' } as const;
	const state: RefState = { registry: { _tag: 'Empty', epoch: 0 }, accepted: none, pending: none };

	function transition(event: RefEvent) {
		switch (event._tag) {
			case 'Retire':
				state.accepted = none;
				state.pending = none;
				state.registry = { _tag: 'Empty', epoch: state.registry.epoch };
				return true;
			case 'BeginSnapshot':
				if (state.pending._tag === 'Pending' && state.pending.sample === event.acceptedSample) {
					state.accepted = { _tag: 'Seen', elements: state.pending.elements };
					state.pending = none;
				}
				state.registry = { _tag: 'Empty', epoch: event.epoch };
				return true;
			case 'CommitSnapshot':
				if (state.registry !== event.cleared) return false;
				for (const { node, record } of event.staged) event.elementIds.set(node, record);
				state.registry = {
					_tag: 'Snapshot',
					epoch: event.epoch,
					url: event.url,
					entries: event.entries,
					elementIds: event.elementIds,
					nextId: event.nextId
				};
				state.pending = { _tag: 'Pending', sample: event.sample, elements: event.elements };
				return true;
			case 'AddFound': {
				const registry =
					state.registry._tag === 'Snapshot' &&
					state.registry.url === event.url &&
					state.registry.epoch === event.epoch
						? state.registry
						: {
								_tag: 'Snapshot' as const,
								epoch: event.epoch,
								url: event.url,
								entries: new Map<string, RefEntry>(),
								elementIds: new WeakMap<Element, ElementIdRecord>(),
								nextId: 0
							};
				registry.entries.set(event.ref, event.entry);
				for (const { node, record } of event.staged) registry.elementIds.set(node, record);
				registry.nextId = event.nextId;
				state.registry = registry;
				return true;
			}
			case 'Rebind':
				event.entry.node = new WeakRef(event.element);
				if (state.registry._tag === 'Snapshot') state.registry.elementIds.set(event.element, event.record);
				return true;
		}
	}
	function bindingIdentity(
		tier: 'RowBound' | 'Direct',
		role: string,
		name: string,
		rowIdentity: string,
		directIdentity: string
	) {
		return (tier === 'RowBound' ? rowIdentity : directIdentity) + '\u0000' + role + '\u0000' + name;
	}
	function allocateRef(
		node: Element,
		tier: 'RowBound' | 'Direct',
		identity: string,
		existingIds: WeakMap<Element, ElementIdRecord> | undefined,
		staged: StagedElementId[],
		counter: { nextId: number },
		epoch: number
	): string | undefined {
		const existing = existingIds?.get(node);
		if (existing && existing.tier === tier && existing.identity === identity) return existing.ref;
		if (counter.nextId >= 9999) return undefined;
		const ref = 'r' + epoch + 'e' + ++counter.nextId;
		staged.push({ node, record: { ref, tier, identity } });
		return ref;
	}
	function retire() {
		transition({ _tag: 'Retire' });
	}
	type ClipState = ReturnType<BrowserDom['clipOf']>;
	function visibleText(
		node: Text | HTMLImageElement,
		cache?: Map<Element, ClipState>,
		mode: 'Viewport' | 'Dom' = 'Viewport'
	) {
		const parent = dom.isText(node)
			? (node.parentElement ?? (dom.isShadowRoot(node.parentNode) ? node.parentNode.host : null))
			: node;
		if (!parent || !dom.inTopTree(parent) || !dom.isRendered(parent)) return false;
		const range = dom.rangeFor(parent.ownerDocument);
		range.selectNode(node);
		const raw = range.getBoundingClientRect();
		if (raw.width <= 0 || raw.height <= 0) return false;
		const clipStart = (dom.isText(node) ? node.assignedSlot : null) ?? parent;
		return dom.isClippedVisible(clipStart, raw, 'Contain', cache, mode);
	}
	function roleOf(element: Element) {
		const explicit = element.getAttribute('role')?.trim().toLowerCase();
		if (explicit && interactiveRoles.includes(' ' + explicit + ' ')) return explicit;
		const tag = element.localName;
		if (tag === 'button' || tag === 'summary') return 'button';
		if (tag === 'a') return 'link';
		if (tag === 'textarea') return 'textbox';
		if (tag === 'select')
			return dom.isSelect(element) && (element.multiple || element.size > 1) ? 'listbox' : 'combobox';
		if (dom.isInput(element)) return isInputRole(element.type) ? inputRoles[element.type] : 'textbox';
		if (dom.isHtmlElement(element) && element.isContentEditable) return 'textbox';
		return explicit || tag;
	}
	function actionPath(action: Element) {
		const path = [action];
		const doc = action.ownerDocument;
		const docBody = doc.body;
		const isControl = action.matches(controlSelector);
		for (
			let parent = dom.composedParent(action);
			parent && parent.ownerDocument === doc;
			parent = dom.composedParent(parent)
		) {
			if (path.length > 24 || (parent.matches(excluded) && !(isControl && parent.localName === 'label'))) return;
			path.push(parent);
			if (parent === docBody) return path;
		}
		return undefined;
	}
	function labelVisibleText(
		label: Element,
		cache?: Map<Element, ClipState>,
		mode: 'Viewport' | 'Dom' = 'Viewport',
		nodeVisible = true
	) {
		if (dom.isTextarea(label) || (dom.isHtmlElement(label) && label.isContentEditable)) return '';
		const unrenderedDom = mode === 'Dom' && !nodeVisible;
		const single = !label.shadowRoot ? label.firstChild : null;
		if (dom.isText(single) && single === label.lastChild)
			return (unrenderedDom ? !label.hasAttribute('hidden') : visibleText(single, cache, mode))
				? label.ariaLabel || single.data
				: '';
		let out = '';
		const result = dom.walkComposed([label], {
			nodeBudget: 64,
			countText: true,
			enter(node) {
				if (dom.isText(node)) {
					if (node.data.trim() && (unrenderedDom || visibleText(node, cache, mode))) out += node.data;
					return 'Continue';
				}
				if (!dom.isElement(node)) return 'Skip';
				if (
					node !== label &&
					(node.matches(decorative) ||
						node.matches(fields) ||
						(unrenderedDom ? !dom.isSlot(node) && node.hasAttribute('hidden') : !dom.isRendered(node)))
				)
					return 'Skip';
				return 'Continue';
			}
		});
		return result.truncated ? '' : out;
	}
	function* associatedLabels(node: Element, ids: string | null, aria: string | null) {
		if (ids) for (const id of ids.trim().split(/\s+/, 129)) yield dom.getByIdInRoot(node, id);
		else if (!aria && (dom.isButton(node) || dom.isInput(node) || dom.isSelect(node) || dom.isTextarea(node)))
			if (node.labels) yield* node.labels;
	}
	function controlName(node: Element, cache?: Map<Element, ClipState>, mode: 'Viewport' | 'Dom' = 'Viewport') {
		if (dom.hasComposedAncestor(node, decorative)) return '';
		const ids = node.getAttribute('aria-labelledby');
		const aria = node.ariaLabel;
		if ((ids?.length ?? 0) > 8192 || (aria?.length ?? 0) > 8192) return '';
		const nodeVisible = mode === 'Viewport' || node.checkVisibility(dom.visibility);
		const unrenderedDom = mode === 'Dom' && !nodeVisible;
		let name = '';
		let count = 0;
		for (const label of associatedLabels(node, ids, aria)) {
			if (++count > 128) return '';
			if (!label || label === node || dom.hasComposedAncestor(label, decorative)) continue;
			const text = labelVisibleText(label, cache, mode, nodeVisible);
			if (text) name += (name ? ' ' : '') + text;
			if (name.length > 8192) return '';
		}
		name ||= aria ?? '';
		if (!name) {
			if (dom.isInput(node)) {
				if (node.type === 'submit' || node.type === 'button' || node.type === 'reset')
					name = node.value || (node.type === 'submit' ? 'Submit' : node.type === 'reset' ? 'Reset' : '');
				else if (node.type === 'image') name = node.alt;
				else name = node.placeholder || node.getAttribute('title') || node.name || '';
			} else if (dom.isTextarea(node)) name = node.placeholder || node.getAttribute('title') || node.name || '';
			else if (dom.isSelect(node)) name = node.getAttribute('title') || node.name || '';
			else if (dom.isHtmlElement(node) && node.isContentEditable)
				name = node.getAttribute('data-placeholder') || node.getAttribute('title') || '';
			else {
				let text = '';
				let exceeded = false;
				const result = dom.walkComposed([node], {
					nodeBudget: Math.max(0, 128 - count),
					countText: true,
					enter(cur) {
						if (dom.isText(cur)) {
							if (text.length + cur.data.length > 8192) {
								exceeded = true;
								return 'Stop';
							}
							if (!cur.data.trim() || unrenderedDom || visibleText(cur, cache, mode)) text += cur.data;
							return 'Continue';
						}
						if (!dom.isElement(cur)) return 'Skip';
						if (
							cur !== node &&
							(cur.matches(decorative) ||
								(unrenderedDom ? !dom.isSlot(cur) && cur.hasAttribute('hidden') : !dom.isRendered(cur)))
						)
							return 'Skip';
						if (dom.isImage(cur)) {
							if (text.length + cur.alt.length > 8192) {
								exceeded = true;
								return 'Stop';
							}
							if (!cur.alt.trim() || unrenderedDom || visibleText(cur, cache, mode)) text += cur.alt;
							return 'Skip';
						}
						return 'Continue';
					}
				});
				if (exceeded || result.truncated) return '';
				name = (text.trim() ? text : node.getAttribute('title')) || '';
			}
		}
		return name.replace(/\s+/g, ' ').trim().slice(0, 160).toWellFormed();
	}
	function iconClue(node: Element) {
		const direct = node.getAttribute('data-icon');
		if (direct) return cleanIcon(direct);
		for (const el of dom.walkTrees([node], 64)) {
			if (el === node) continue;
			const dataIcon = el.getAttribute('data-icon') || el.getAttribute('data-lucide');
			if (dataIcon) return cleanIcon(dataIcon);
			if (dom.isSvg(el)) {
				const aria = el.getAttribute('aria-label') || el.querySelector('title')?.textContent;
				if (aria) return cleanIcon(aria);
				const cls = el.getAttribute('class') ?? '';
				const match = /\b(?:lucide|icon|fa|bi|mdi)-([a-z0-9-]+)\b/i.exec(cls);
				if (match?.[1]) return cleanIcon(match[1]);
			} else if (dom.isImage(el) && el.src) {
				const src = el.src;
				for (let end = src.length; end > 0;) {
					let sep = end - 1;
					while (sep >= 0 && src[sep] !== '/' && src[sep] !== '?' && src[sep] !== '#') sep--;
					const part = src.slice(sep + 1, end);
					const dot = part.lastIndexOf('.');
					if (dot > 0 && /^(?:svg|png|webp|jpg)$/i.test(part.slice(dot + 1)))
						return cleanIcon(part.slice(0, dot));
					end = sep;
				}
			} else if (
				dom.isHtmlElement(el) &&
				/\bmaterial-(?:symbols|icons)/.test(el.className) &&
				el.textContent?.trim()
			)
				return cleanIcon(el.textContent);
		}
		return '';
	}
	function cleanIcon(raw: string) {
		const clue = raw
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 40);
		return clue ? 'icon:' + clue : '';
	}
	function contextHint(node: Element) {
		let fallbackLandmark = '';
		let fallbackIframe = '';
		for (
			let cur = dom.composedParent(node), depth = 0;
			cur && cur !== document.body && depth < 16;
			cur = dom.composedParent(cur), depth++
		) {
			if (dom.isIframe(cur)) {
				const frameLabel = cur.getAttribute('aria-label')?.trim() || cur.getAttribute('title')?.trim() || '';
				if (frameLabel && !fallbackIframe) fallbackIframe = frameLabel;
			}
			if (cur.matches(landmarkSelector)) {
				const aria = cur.getAttribute('aria-label')?.trim();
				if (aria) return formatContext(aria);
				const labelled = cur.getAttribute('aria-labelledby');
				if (labelled) {
					let text = '';
					for (const id of labelled.trim().split(/\s+/, 4)) {
						const ref = dom.getByIdInRoot(cur, id);
						if (ref?.textContent) text += (text ? ' ' : '') + ref.textContent;
					}
					if (text.trim()) return formatContext(text);
				}
				const heading = cur.querySelector(
					':scope > legend, :scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > header h1, :scope > header h2, :scope > header h3, :scope > [role="heading"]'
				);
				if (heading && !dom.composedContains(heading, node) && heading.textContent?.trim())
					return formatContext(heading.textContent);
				if (!fallbackLandmark) {
					const tag = cur.localName;
					if (tag === 'nav' || tag === 'header' || tag === 'footer' || tag === 'aside' || tag === 'main')
						fallbackLandmark = tag;
					else if (
						tag === 'dialog' ||
						cur.getAttribute('aria-modal') === 'true' ||
						cur.getAttribute('role') === 'dialog'
					)
						fallbackLandmark = 'dialog';
				}
			}
			for (
				let prev = cur.previousElementSibling, steps = 0;
				prev && steps < 3;
				prev = prev.previousElementSibling, steps++
			) {
				if (prev.matches('h1,h2,h3,h4,h5,h6,[role="heading"]') && prev.textContent?.trim())
					return formatContext(prev.textContent);
			}
		}
		const fallback = fallbackLandmark === 'dialog' ? fallbackLandmark : fallbackIframe || fallbackLandmark;
		return fallback ? formatContext(fallback) : '';
	}
	function formatContext(raw: string) {
		const clean = raw.replace(/\s+/g, ' ').trim().slice(0, 48).toWellFormed();
		return clean ? 'in:' + JSON.stringify(clean) : '';
	}
	function sectionHeading(section: Element, node: Element) {
		for (const candidate of section.querySelectorAll('legend,h1,h2,h3,h4,h5,h6,[role="heading"]')) {
			if (dom.composedContains(candidate, node)) continue;
			if (dom.composedClosest(candidate, sectionSelector) !== section) continue;
			const text = candidate.textContent?.replace(/\s+/g, ' ').trim();
			if (text) return text.slice(0, 80).toWellFormed();
		}
		return '';
	}
	type SemanticRowIdentity =
		| { readonly _tag: 'None' }
		| { readonly _tag: 'Identified'; readonly identity: string }
		| { readonly _tag: 'Unverifiable' };
	function semanticRowIdentity(node: Element): SemanticRowIdentity {
		const row = dom.composedClosest(node, 'tr,[role="row"],li,[role="listitem"]');
		if (!row || row === node || dom.hasComposedAncestor(row, 'thead,nav,[role="navigation"]'))
			return { _tag: 'None' };
		const evidence = recordEvidence(row);
		return evidence._tag === 'Identified'
			? { _tag: 'Identified', identity: evidence.identity }
			: { _tag: 'Unverifiable' };
	}
	function scopeChain(node: Element) {
		const scopes: string[] = [];
		let namedScope = false;
		let cur: Element | null = node;
		for (let depth = 0; cur && depth < 16; depth++) {
			const root: Node = cur.getRootNode();
			if (dom.isShadowRoot(root)) {
				const host: Element = root.host;
				const hId = host.id;
				const hName = host.getAttribute('name') ?? '';
				const hTestId = host.getAttribute('data-testid') ?? '';
				const hAria = host.getAttribute('aria-label')?.trim() ?? '';
				if (hId || hName || hTestId || hAria) namedScope = true;
				scopes.push(JSON.stringify(['shadow', host.localName, hId, hName, hTestId, hAria]));
				cur = host;
				continue;
			}
			const frame = dom.enclosingFrame(cur.ownerDocument);
			if (!frame) break;
			const fId = frame.id;
			const fName = frame.getAttribute('name') ?? '';
			const fTitle = frame.getAttribute('title')?.trim() ?? '';
			const fAria = frame.getAttribute('aria-label')?.trim() ?? '';
			const fSrc = frame.getAttribute('src') ?? '';
			if (fId || fName || fTitle || fAria || fSrc) namedScope = true;
			scopes.push(JSON.stringify(['iframe', fId, fName, fTitle, fAria, fSrc]));
			cur = frame;
		}
		return { scopes, namedScope };
	}
	function controlIdentity(node: Element, role: string, name: string) {
		const type = dom.isInput(node) ? node.type : '';
		const id = node.id;
		const attrName = node.getAttribute('name') ?? '';
		const testId = node.getAttribute('data-testid') ?? '';
		const test = node.getAttribute('data-test') ?? '';
		const cy = node.getAttribute('data-cy') ?? '';
		const labelledBy = node.getAttribute('aria-labelledby')?.trim().replace(/\s+/g, ' ') ?? '';
		const placeholder = dom.isInput(node) || dom.isTextarea(node) ? node.placeholder : '';
		const labelInfo: string[] = [];
		if ((dom.isButton(node) || dom.isInput(node) || dom.isSelect(node) || dom.isTextarea(node)) && node.labels) {
			for (const lbl of node.labels) {
				const lId = lbl.id;
				const lFor = lbl.getAttribute('for') ?? '';
				if (lId || lFor) labelInfo.push(lId + '\u0000' + lFor);
			}
		}
		const sections: string[] = [];
		let namedSection = false;
		for (
			let cur = dom.composedParent(node), depth = 0;
			cur && cur !== document.body && depth < 16;
			cur = dom.composedParent(cur), depth++
		) {
			if (!cur.matches(sectionSelector)) continue;
			const sId = cur.id;
			const sAria = cur.getAttribute('aria-label')?.replace(/\s+/g, ' ').trim().slice(0, 80).toWellFormed() ?? '';
			const sLabelled = cur.getAttribute('aria-labelledby')?.trim().replace(/\s+/g, ' ') ?? '';
			const sHeading = sectionHeading(cur, node);
			if (sId || sAria || sLabelled || sHeading) namedSection = true;
			sections.push(JSON.stringify([cur.localName, sId, sAria, sLabelled, sHeading]));
		}
		const { scopes, namedScope } = scopeChain(node);
		const hint = contextHint(node);
		const rowId = semanticRowIdentity(node);
		const rowIdentity = rowId._tag === 'Identified' ? rowId.identity : '';
		const distinguished = Boolean(
			id ||
			attrName ||
			testId ||
			test ||
			cy ||
			labelledBy ||
			labelInfo.length ||
			namedSection ||
			namedScope ||
			hint ||
			rowIdentity
		);
		const key = JSON.stringify([
			node.localName,
			type,
			role,
			name,
			id,
			attrName,
			testId,
			test,
			cy,
			labelledBy,
			placeholder,
			labelInfo,
			sections,
			scopes,
			hint,
			rowIdentity
		]);
		return { key, distinguished, rowState: rowId._tag };
	}
	type RecordEvidence =
		| {
				readonly _tag: 'Identified';
				readonly identity: string;
				readonly segments: { block: Element; source: Text | HTMLImageElement; text: string }[];
		  }
		| { readonly _tag: 'Unverifiable' };
	function recordEvidence(
		unit: Element,
		scope: 'Identity' | 'Labels' | 'AllText' = 'Identity',
		cache?: Map<Element, ClipState>,
		mode: 'Viewport' | 'Dom' = 'Viewport'
	): RecordEvidence {
		let identity = '';
		let failed = false;
		const segments: { block: Element; source: Text | HTMLImageElement; text: string }[] = [];
		const skipped = scope === 'Labels' ? buttons + ',' + labelSkipped : labelSkipped;
		const blockStack: (Element | undefined)[] = [scope === 'Identity' ? undefined : unit];
		function append(source: Text | HTMLImageElement, block: Element, text: string) {
			if (text && visibleText(source, cache, mode)) segments.push({ block, source, text });
		}
		function put(text: string, value?: string) {
			if (identity.length + text.length + (value?.length ?? 0) > 8192) return false;
			identity += text.length + ':' + text;
			if (value !== undefined) identity += value.length + ':' + value;
			return identity.length <= 8192;
		}
		function fail(): 'Stop' {
			failed = true;
			return 'Stop';
		}
		const result = dom.walkComposed([unit], {
			nodeBudget: 128,
			countText: true,
			enter(node) {
				let block = blockStack[blockStack.length - 1];
				if (dom.isText(node)) {
					if (!put('#', node.data)) return fail();
					if (block) append(node, block, node.data);
					return 'Continue';
				}
				if (!dom.isElement(node)) return 'Skip';
				if (node.attributes.length > 64 || (dom.isInput(node) && node.type === 'hidden')) return fail();
				identity += '(';
				if (!put(node.localName)) return fail();
				for (const { name, value } of node.attributes)
					if ((name.startsWith('data-') || attributes.includes(name)) && !put(name, value)) return fail();
				const href = node.getAttribute('href');
				if (href !== null && (!put('href', href) || !put(URL.parse(href, node.baseURI)?.href ?? '')))
					return fail();
				if (dom.isImage(node) && (!put('src', node.src) || !put('alt', node.alt))) return fail();
				if (block && node.matches(skipped)) block = undefined;
				if (block) {
					const display = dom.styleOf(node).display;
					if (display !== 'contents' && !display.startsWith('inline')) block = node;
					if (dom.isImage(node)) append(node, block, node.alt);
				}
				if (dom.isTextarea(node) || (dom.isHtmlElement(node) && node.isContentEditable)) {
					identity += '[]';
					return 'Skip';
				}
				identity += '[';
				blockStack.push(block);
				return 'Continue';
			},
			leave() {
				blockStack.pop();
				identity += ']';
			}
		});
		if (failed || result.truncated || identity.length > 8192) return { _tag: 'Unverifiable' };
		return { _tag: 'Identified', identity, segments };
	}
	function point(element: Element) {
		if (!element.checkVisibility(dom.visibility)) return undefined;
		const rect = dom.toTopRect(element, element.getBoundingClientRect());
		return rect ? { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 } : undefined;
	}
	function reachable(element: Element, cache?: Map<Element, ClipState>) {
		return (
			dom.isVisibleInTop(element) &&
			dom.isClippedVisible(element, element.getBoundingClientRect(), 'Intersect', cache, 'Dom')
		);
	}
	function owns(control: Element, target: Element) {
		for (let cur: Element | null = target; cur; cur = dom.composedParent(cur)) {
			if (cur === control) return true;
			if (cur.matches(ownsSelector)) return false;
		}
		return false;
	}
	function hit(element: Element, at: { x: number; y: number }) {
		const { element: target } = dom.piercePoint(at.x, at.y);
		return target !== null && owns(element, target);
	}
	function disabled(element: Element) {
		return dom.hasComposedAncestor(element, ':disabled,[inert],[aria-disabled="true"]');
	}
	function isFloatingPortal(element: Element, modal: Element) {
		if (element.matches(':popover-open')) return true;
		for (let cur: Element | null = element; cur && cur !== document.body; cur = dom.composedParent(cur)) {
			if (dom.composedContains(cur, modal)) return false;
			const pos = dom.styleOf(cur).position;
			if (pos === 'fixed' || pos === 'absolute') return true;
		}
		return false;
	}
	function activeRoots(status?: { truncated: boolean }): Element[] {
		const body = document.body ?? document.documentElement;
		if (!body) return [];
		const { modal } = dom.findDialog(body, status);
		if (!modal) return [body];
		const roots: Element[] = [modal];
		for (const candidate of dom.walkTrees([body], 12_000, status)) {
			if (!candidate.matches(portalSelector) || dom.composedContains(candidate, modal)) continue;
			let covered = false;
			for (const root of roots) {
				if (dom.composedContains(root, candidate)) {
					covered = true;
					break;
				}
			}
			if (covered || !point(candidate) || !isFloatingPortal(candidate, modal)) continue;
			roots.push(candidate);
		}
		return roots;
	}
	function* scopedControls(roots: readonly Element[], status?: { truncated: boolean }) {
		for (const node of dom.walkTrees(roots, 12_000, status)) if (node.matches(selector)) yield node;
	}
	const pointerContainers =
		'html,body,main,nav,ul,ol,table,thead,tbody,tfoot,dialog,[role="dialog"],[role="alertdialog"],[role="menu"],[role="menubar"],[role="listbox"],[role="tablist"],[role="main"],[role="navigation"],[role="list"],[role="table"],[role="grid"],[role="treegrid"],[role="rowgroup"],[role="tree"]';
	const controlOrLabel = selector + ',label';
	function pointerRoots(nodes: readonly Element[]) {
		const holdsControl = new Set<Element>();
		const holdsDialog = new Set<Element>();
		function mark(held: Set<Element>, node: Element) {
			for (let up = dom.composedParent(node); up && !held.has(up); up = dom.composedParent(up)) held.add(up);
		}
		// PERF: One pass marks every element that holds a control or a dialog, instead of a subtree query per element.
		for (const node of nodes) {
			if (node.matches(controlOrLabel)) mark(holdsControl, node);
			else if (node.matches('dialog,[role="dialog"],[role="alertdialog"]')) mark(holdsDialog, node);
		}
		const pointer = (node: Element) => dom.styleOf(node).cursor === 'pointer';
		return (node: Element) => {
			if (holdsControl.has(node) || holdsDialog.has(node) || !pointer(node)) return false;
			const parent = dom.composedParent(node);
			if (parent && pointer(parent)) {
				if (!holdsControl.has(parent) || parent.matches(pointerContainers)) return false;
				const grandparent = dom.composedParent(parent);
				// EDGE_CASE: A clickable row that holds its own controls is clicked through its direct parts that hold none.
				if (grandparent && pointer(grandparent)) return false;
			}
			return (
				!node.matches(pointerContainers) &&
				node.checkVisibility(dom.visibility) &&
				!dom.hasComposedAncestor(node, controlOrLabel)
			);
		};
	}
	type RefLookup = { readonly ref: string; readonly epoch: number };
	function makeRowEntry(
		node: Element,
		role: string,
		name: string,
		row: { readonly unit: Element; readonly identity: string }
	): RowBoundEntry {
		return {
			_tag: 'RowBound',
			node: new WeakRef(node),
			unit: new WeakRef(row.unit),
			identity: row.identity,
			role,
			name
		};
	}
	function lookupEntry(target: RefLookup) {
		const { registry } = state;
		if (registry._tag !== 'Snapshot' || registry.url !== location.href || registry.epoch !== target.epoch) return;
		return registry.entries.get(target.ref);
	}
	function resolvedResult(entry: RefEntry, element: Element, at: { x: number; y: number }) {
		const result = {
			_tag: 'Resolved' as const,
			tier: entry._tag,
			x: at.x,
			y: at.y,
			role: entry.role,
			tag: element.localName
		};
		Object.defineProperty(result, 'element', { value: element });
		// SAFETY: Object.defineProperty attaches element non-enumerably so CDP returnByValue omits DOM nodes while in-page callers read result.element.
		return result as typeof result & { readonly element: Element };
	}
	function matchesDirect(
		entry: DirectEntry,
		element: Element,
		clipCache: Map<Element, ClipState>,
		mode: 'Viewport' | 'Dom'
	) {
		if (roleOf(element) !== entry.role) return false;
		const name = controlName(element, clipCache, mode);
		if (name !== entry.name) return false;
		const current = controlIdentity(element, entry.role, name);
		return (
			current.rowState !== 'Unverifiable' && current.rowState === entry.rowState && current.key === entry.identity
		);
	}
	function rebindEntry(ref: string, entry: RefEntry | undefined) {
		if (!entry || entry._tag !== 'Direct' || entry.rebind !== 'Unique') return stale;
		const clipCache = new Map<Element, ClipState>();
		const scan = { truncated: false };
		let matched: Element | undefined;
		for (const node of scopedControls(activeRoots(scan), scan)) {
			if (dom.hasComposedAncestor(node, '[data-tabyoke-agent],[aria-hidden="true"]')) continue;
			if (!matchesDirect(entry, node, clipCache, 'Dom')) continue;
			if (matched) return stale;
			matched = node;
		}
		if (scan.truncated || !matched) return stale;
		if (disabled(matched)) return { _tag: 'BlockedBeforeInput', reason: 'Disabled' } as const;
		const at = point(matched);
		if (!at || !hit(matched, at)) return { _tag: 'BlockedBeforeInput', reason: 'Obscured' } as const;
		if (controlName(matched, clipCache) !== entry.name) return stale;
		transition({
			_tag: 'Rebind',
			entry,
			element: matched,
			record: {
				ref,
				tier: 'Direct',
				identity: bindingIdentity('Direct', entry.role, entry.name, '', entry.identity)
			}
		});
		return resolvedResult(entry, matched, at);
	}
	function validConnected(entry: RefEntry, element: Element, mode: 'Viewport' | 'Dom') {
		if (entry._tag === 'RowBound') {
			const unit = entry.unit.deref();
			if (!unit || !dom.inTopTree(unit) || !dom.composedContains(unit, element)) return false;
			const evidence = recordEvidence(unit);
			return evidence._tag === 'Identified' && evidence.identity === entry.identity;
		}
		return matchesDirect(entry, element, new Map<Element, ClipState>(), mode);
	}
	function check(target: RefLookup, options?: { allowRebind?: boolean }) {
		const entry = lookupEntry(target);
		if (!entry) return stale;
		const element = entry.node.deref();
		if (!element || !dom.inTopTree(element)) return options?.allowRebind ? rebindEntry(target.ref, entry) : stale;
		if (disabled(element)) return { _tag: 'BlockedBeforeInput', reason: 'Disabled' } as const;
		const at = point(element);
		if (!at || !hit(element, at)) return { _tag: 'BlockedBeforeInput', reason: 'Obscured' } as const;
		if (!validConnected(entry, element, 'Viewport')) return stale;
		return resolvedResult(entry, element, at);
	}
	function elementOf(target: RefLookup) {
		const entry = lookupEntry(target);
		if (!entry) return undefined;
		const element = entry.node.deref();
		if (!element || !dom.inTopTree(element)) return undefined;
		if (!validConnected(entry, element, 'Dom')) return undefined;
		return element;
	}
	function reveal(target: RefLookup): RevealRefResult {
		const state = check(target);
		if (state._tag !== 'BlockedBeforeInput' || state.reason === 'Disabled') return { _tag: 'InPlace' };
		const element = elementOf(target);
		if (!element || !reachable(element)) return { _tag: 'InPlace' };
		element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
		return { _tag: 'Revealed' };
	}
	type Twin = { node: Element; role: string; name: string; rowPath?: Element[]; depth: number };
	function updateTwinDepth<T extends Twin>(item: T, lastByKey: Map<string, T>) {
		const path = actionPath(item.node);
		if (!path) return;
		item.rowPath = path;
		const key = item.role + '\u0000' + item.name.toLowerCase().replace(/\p{Decimal_Number}+/gu, '#');
		const previous = lastByKey.get(key);
		if (previous?.rowPath) {
			let a = path.length - 1;
			let b = previous.rowPath.length - 1;
			while (a >= 0 && b >= 0 && path[a] === previous.rowPath[b]) {
				a--;
				b--;
			}
			item.depth = a;
			previous.depth = Math.min(previous.depth, b);
		}
		lastByKey.set(key, item);
	}
	function rowTextOf(
		segments: readonly { readonly block: Element; readonly source: Node; readonly text: string }[],
		owner: Element,
		separator: string
	) {
		let row = '';
		let lastBlock: Element | undefined;
		for (const { block, source, text } of segments) {
			if (dom.composedContains(owner, source)) continue;
			if (lastBlock && lastBlock !== block) row += separator;
			row += text;
			lastBlock = block;
		}
		return row;
	}
	function snapshot(
		epoch: number,
		sample: number,
		acceptedSample: number,
		refElements?: Map<Element, string>
	): readonly RefCandidate[] {
		if (epoch < state.registry.epoch || (epoch === state.registry.epoch && state.registry._tag !== 'Snapshot'))
			return [];
		const url = location.href;
		const prior =
			state.registry._tag === 'Snapshot' && state.registry.epoch === epoch && state.registry.url === url
				? state.registry
				: undefined;
		transition({ _tag: 'BeginSnapshot', epoch, acceptedSample });
		const cleared = state.registry;
		if (url.length > 2048) return [];
		const body = document.body ?? document.documentElement;
		if (!body) return [];
		const clipCache = new Map<Element, ClipState>();
		type Collected = {
			node: Element;
			role: string;
			name: string;
			sig: string;
			identity: string;
			rowState: SemanticRowIdentity['_tag'];
			distinguished: boolean;
			twin: Twin;
			isControl: boolean;
			rowKey?: string;
			rowUnit?: { unit: Element; identity: string };
		};
		const collected: Collected[] = [];
		const domNameCounts = new Map<string, number>();
		const domIdentityCounts = new Map<string, number>();
		const visibleNameCounts = new Map<string, number>();
		const lastByKey = new Map<string, Twin>();
		const scan = { truncated: false };
		for (const node of scopedControls(activeRoots(scan), scan)) {
			if (dom.hasComposedAncestor(node, '[data-tabyoke-agent],[aria-hidden="true"]')) continue;
			const role = roleOf(node);
			const domName = controlName(node, clipCache, 'Dom');
			const domSig = role + '\u0000' + domName.toLowerCase();
			domNameCounts.set(domSig, (domNameCounts.get(domSig) ?? 0) + 1);
			const domId = controlIdentity(node, role, domName);
			domIdentityCounts.set(domId.key, (domIdentityCounts.get(domId.key) ?? 0) + 1);
			const isControl = node.matches(controlSelector);
			const explicitRole = node.getAttribute('role');
			const eligibleRowAction =
				node.matches(rowActionSelector) &&
				!(
					explicitRole !== null &&
					((explicitRole !== 'button' && explicitRole !== 'link') || node.matches(fields))
				);
			const twin: Twin = { node, role, name: domName, depth: Infinity };
			if ((isControl || eligibleRowAction) && domName) updateTwinDepth(twin, lastByKey);
			if (collected.length >= 400) continue;
			const at = point(node);
			if (!at || disabled(node) || !hit(node, at)) continue;
			const name = controlName(node, clipCache);
			const sig = role + '\u0000' + name.toLowerCase();
			visibleNameCounts.set(sig, (visibleNameCounts.get(sig) ?? 0) + 1);
			const id = name === domName ? domId : controlIdentity(node, role, name);
			const item: Collected = {
				node,
				role,
				name,
				sig,
				identity: id.key,
				rowState: id.rowState,
				distinguished: id.distinguished,
				twin,
				isControl
			};
			collected.push(item);
		}
		type RowMatch = {
			readonly _tag: 'Unique';
			readonly unit: Element;
			readonly identity: string;
			readonly row: string;
		};
		const records = new Map<Element, RecordEvidence>();
		const rowKeys = new Map<string, RowMatch | typeof duplicate>();
		for (const item of collected) {
			const { rowPath, depth } = item.twin;
			const unit = rowPath?.[depth];
			if (!unit || depth === 0 || depth > 12) continue;
			if (!records.has(unit)) records.set(unit, recordEvidence(unit, 'Labels', clipCache));
			const record = records.get(unit);
			if (!record || record._tag === 'Unverifiable') continue;
			const { segments, identity } = record;
			if (item.isControl) item.rowUnit = { unit, identity };
			const row = rowTextOf(segments, item.node, '\u001f');
			const display = labels(item.name, row);
			if (!display) continue;
			const key = JSON.stringify(display);
			item.rowKey = key;
			rowKeys.set(key, rowKeys.has(key) ? duplicate : { _tag: 'Unique', unit, identity, row });
		}
		const entries = new Map<string, RefEntry>();
		const elementIds = prior ? prior.elementIds : new WeakMap<Element, ElementIdRecord>();
		const staged: StagedElementId[] = [];
		const counter = { nextId: prior ? prior.nextId : 0 };
		const lines: RefCandidate[] = [];
		const nextElements = new WeakSet<Element>();
		for (const item of collected) {
			if (lines.length === 80) break;
			const twinUnit =
				item.twin.depth > 0 && item.twin.depth <= 12 ? item.twin.rowPath?.[item.twin.depth] : undefined;
			if (twinUnit && records.get(twinUnit)?._tag === 'Unverifiable') continue;
			const status = item.rowKey ? rowKeys.get(item.rowKey) : undefined;
			if (!item.isControl && item.rowKey && status?._tag === 'Duplicate') continue;
			let entry: RefEntry;
			let rowLabel = '';
			let hint = '';
			if (status?._tag === 'Unique') {
				entry = makeRowEntry(item.node, item.role, item.name, status);
				rowLabel = status.row;
			} else {
				if (item.rowUnit) {
					entry = makeRowEntry(item.node, item.role, item.name, item.rowUnit);
				} else {
					if (item.rowState === 'Unverifiable') continue;
					const uniqueIdentity = item.name !== '' && (domIdentityCounts.get(item.identity) ?? 0) === 1;
					const uniqueDomName = item.name !== '' && (domNameCounts.get(item.sig) ?? 0) === 1;
					const canRebind = !scan.truncated && uniqueIdentity && (item.distinguished || uniqueDomName);
					entry = {
						_tag: 'Direct',
						node: new WeakRef(item.node),
						role: item.role,
						name: item.name,
						identity: item.identity,
						rowState: item.rowState,
						rebind: canRebind ? 'Unique' : 'Never'
					};
				}
				const visibleUnique = item.name !== '' && (visibleNameCounts.get(item.sig) ?? 0) === 1;
				hint = visibleUnique
					? ''
					: item.name === ''
						? iconClue(item.node) || contextHint(item.node)
						: contextHint(item.node) || iconClue(item.node);
			}
			const idKey = bindingIdentity(
				entry._tag,
				item.role,
				item.name,
				entry._tag === 'RowBound' ? entry.identity : '',
				item.identity
			);
			const ref = allocateRef(item.node, entry._tag, idKey, prior?.elementIds, staged, counter, epoch);
			if (ref === undefined) continue;
			const isNew = state.accepted._tag === 'Seen' && !state.accepted.elements.has(item.node);
			nextElements.add(item.node);
			entries.set(ref, entry);
			lines.push({
				ref,
				tier: status?._tag === 'Unique' ? 'RowBound' : 'Direct',
				role: item.role,
				name: item.name,
				row: rowLabel,
				...(hint ? { hint } : undefined),
				isNew
			});
			refElements?.set(item.node, ref);
		}
		if (
			!transition({
				_tag: 'CommitSnapshot',
				cleared,
				epoch,
				sample,
				url,
				entries,
				elementIds,
				staged,
				nextId: counter.nextId,
				elements: nextElements
			})
		) {
			refElements?.clear();
			return [];
		}
		return lines;
	}
	function nameMatcher(query: NameQuery): (name: string) => boolean {
		if (query._tag === 'Pattern') {
			const pattern = new RegExp(query.source, query.flags);
			// EDGE_CASE: g and y flags make test() start at the lastIndex an earlier name left.
			return (name) => {
				pattern.lastIndex = 0;
				return pattern.test(name);
			};
		}
		const text = query.text.replace(/\s+/g, ' ').trim().toLowerCase();
		return (name) => name.toLowerCase() === text;
	}
	function find(query: RefQuery, epoch: number): FindRefResult {
		const url = location.href;
		if (
			url.length > 2048 ||
			epoch < state.registry.epoch ||
			(epoch === state.registry.epoch && state.registry._tag !== 'Snapshot')
		)
			return { _tag: 'NotFound' };
		const wantedRole = query.role?.trim().toLowerCase() ?? '';
		const named = nameMatcher(query.name);
		const wantedRow = query.row?.replace(/\s+/g, ' ').trim().toLowerCase() ?? '';
		const clipCache = new Map<Element, ClipState>();
		const matched: Twin[] = [];
		const scan = { truncated: false };
		const nodes = dom.walkTrees(activeRoots(scan), 12_000, scan);
		if (scan.truncated) return { _tag: 'IncompleteScan' };
		function collect(pick: (node: Element) => boolean, onlyRole: string) {
			const lastByKey = new Map<string, Twin>();
			for (const node of nodes) {
				if (!pick(node) || dom.hasComposedAncestor(node, '[data-tabyoke-agent],[aria-hidden="true"]')) continue;
				const role = roleOf(node);
				if (onlyRole && role !== onlyRole) continue;
				const name = controlName(node, clipCache, 'Dom');
				if (!named(name)) continue;
				const item: Twin = { node, role, name, depth: Infinity };
				updateTwinDepth(item, lastByKey);
				matched.push(item);
			}
		}
		collect((node) => node.matches(selector), wantedRole);
		// EDGE_CASE: Plain-element menus click where their pointer cursor starts, even beside hidden copies such as a mobile menu.
		if (
			matched.every((item) => !item.node.checkVisibility(dom.visibility)) &&
			(!wantedRole || clickRoles.includes(' ' + wantedRole + ' '))
		)
			collect(pointerRoots(nodes), '');
		if (matched.length === 0) return { _tag: 'NotFound' };
		const records = new Map<Element, RecordEvidence>();
		function matchRow(item: Twin) {
			const twin = item.depth > 0 && item.depth <= 12 ? item.rowPath?.[item.depth] : undefined;
			const rawSemantic = dom.composedClosest(item.node, 'tr,li,article,[role="row"],[role="listitem"]');
			const semantic =
				rawSemantic && rawSemantic !== item.node && rawSemantic.ownerDocument === item.node.ownerDocument
					? rawSemantic
					: undefined;
			const candidates: Element[] = [];
			if (semantic && (!twin || dom.composedContains(twin, semantic))) {
				candidates.push(semantic);
				if (twin && twin !== semantic) candidates.push(twin);
			} else if (twin) {
				candidates.push(twin);
				if (semantic) candidates.push(semantic);
			} else {
				const doc = item.node.ownerDocument;
				const docBody = doc.body;
				let cur = dom.composedParent(item.node);
				for (
					let d = 0;
					cur && cur !== docBody && cur.ownerDocument === doc && d < 6;
					cur = dom.composedParent(cur), d++
				) {
					if (cur.matches(excluded) || cur.matches('main,section,form,table,ul,ol,dialog')) break;
					candidates.push(cur);
				}
			}
			for (const unit of candidates) {
				const row = matchUnit(unit, item.node);
				if (row) return row;
			}
			const unit = shared(item);
			if (!unit || !dom.isAnchor(item.node)) return undefined;
			const name = item.name.toLowerCase();
			const group = matched.filter(
				(other) =>
					other.role === item.role && other.name.toLowerCase() === name && dom.composedContains(unit, other.node)
			);
			if (redundantText(group) !== item) return undefined;
			for (const member of group) {
				const row = matchUnit(unit, member.node);
				if (row) return row;
			}
			return undefined;
		}
		function matchUnit(unit: Element, owner: Element) {
			const record = records.get(unit) ?? recordEvidence(unit, 'AllText', clipCache, 'Dom');
			records.set(unit, record);
			return record._tag === 'Identified' &&
				rowTextOf(record.segments, owner, ' ').replace(/\s+/g, ' ').trim().toLowerCase().includes(wantedRow)
				? { unit, identity: record.identity }
				: undefined;
		}
		const shared = (item: Twin) => (item.depth >= 0 && item.depth < 12 ? item.rowPath?.[item.depth + 1] : undefined);
		// EDGE_CASE: Image links beside the one text link to the same place, in one small card, are redundant ways in (WCAG H2).
		function redundantText(items: readonly Twin[]) {
			const [first, second] = items;
			const unit = first && shared(first);
			if (!first || !second || !unit || !dom.isAnchor(first.node)) return undefined;
			const { href } = first.node;
			const name = first.name.toLowerCase();
			let text: Twin | undefined;
			for (const item of items) {
				if (
					shared(item) !== unit ||
					item.role !== first.role ||
					item.name.toLowerCase() !== name ||
					!dom.isAnchor(item.node) ||
					item.node.href !== href
				)
					return undefined;
				const evidence = recordEvidence(item.node, 'AllText', clipCache, 'Dom');
				if (
					evidence._tag === 'Identified' &&
					evidence.segments.some((segment) => dom.isText(segment.source) && segment.text.trim() !== '')
				) {
					if (text) return undefined;
					text = item;
				} else if (item.node.querySelector('img') === null) return undefined;
			}
			return text && recordEvidence(unit)._tag === 'Identified' ? text : undefined;
		}
		type FoundMatch = {
			readonly item: Twin;
			readonly visibleName: string;
			readonly row?: { readonly unit: Element; readonly identity: string };
		};
		type FindAccumulator =
			| { readonly _tag: 'Empty' }
			| { readonly _tag: 'Blocked'; readonly reason: 'Disabled' | 'Obscured' }
			| { readonly _tag: 'OnScreen' | 'Reachable'; readonly matches: [FoundMatch, ...FoundMatch[]] };
		function tally(tag: 'OnScreen' | 'Reachable', match: FoundMatch): FindAccumulator {
			if (acc._tag !== tag) return { _tag: tag, matches: [match] };
			acc.matches.push(match);
			return acc;
		}
		let acc: FindAccumulator = { _tag: 'Empty' };
		for (const item of matched) {
			const row = wantedRow ? matchRow(item) : undefined;
			if (wantedRow && !row) continue;
			if (disabled(item.node)) {
				if (acc._tag === 'Empty' || acc._tag === 'Blocked') acc = { _tag: 'Blocked', reason: 'Disabled' };
				continue;
			}
			const at = point(item.node);
			if (at && hit(item.node, at)) {
				const visibleName = controlName(item.node, clipCache);
				if (named(visibleName)) {
					acc = tally('OnScreen', { item, visibleName, row });
					continue;
				}
			}
			if (acc._tag === 'OnScreen') continue;
			if (reachable(item.node, clipCache)) acc = tally('Reachable', { item, visibleName: item.name, row });
			else if (acc._tag === 'Empty') acc = { _tag: 'Blocked', reason: 'Obscured' };
		}
		if (acc._tag === 'Empty') return { _tag: 'NotFound' };
		if (acc._tag === 'Blocked') return { _tag: 'BlockedBeforeInput', reason: acc.reason };
		const text = acc.matches.length > 1 ? redundantText(acc.matches.map((match) => match.item)) : undefined;
		const chosen = acc.matches.length === 1 ? acc.matches[0] : text && acc.matches.find((match) => match.item === text);
		if (!chosen) return { _tag: 'Ambiguous', count: acc.matches.length };
		const activeRegistry =
			state.registry._tag === 'Snapshot' && state.registry.url === url && state.registry.epoch === epoch
				? state.registry
				: undefined;
		const tier: 'RowBound' | 'Direct' = chosen.row ? 'RowBound' : 'Direct';
		const id = controlIdentity(chosen.item.node, chosen.item.role, chosen.visibleName);
		const twinUnit =
			chosen.item.depth > 0 && chosen.item.depth <= 12 ? chosen.item.rowPath?.[chosen.item.depth] : undefined;
		if (twinUnit && recordEvidence(twinUnit)._tag === 'Unverifiable') return { _tag: 'NotFound' };
		if (id.rowState === 'Unverifiable') return { _tag: 'NotFound' };
		const idKey = bindingIdentity(tier, chosen.item.role, chosen.visibleName, chosen.row?.identity ?? '', id.key);
		const staged: StagedElementId[] = [];
		const counter = { nextId: activeRegistry?.nextId ?? 0 };
		const ref = allocateRef(chosen.item.node, tier, idKey, activeRegistry?.elementIds, staged, counter, epoch);
		if (ref === undefined) return { _tag: 'NotFound' };
		transition({
			_tag: 'AddFound',
			epoch,
			url,
			ref,
			staged,
			nextId: counter.nextId,
			entry: chosen.row
				? makeRowEntry(chosen.item.node, chosen.item.role, chosen.visibleName, chosen.row)
				: {
						_tag: 'Direct',
						node: new WeakRef(chosen.item.node),
						role: chosen.item.role,
						name: chosen.visibleName,
						identity: id.key,
						rowState: id.rowState,
						rebind: 'Never'
					}
		});
		return { _tag: 'Found', ref, tier };
	}
	return { check, elementOf, reveal, snapshot, find, retire, owns, hit };
}

function installBrowserRefs(create: typeof makeBrowserRefs, labels: typeof refLabels) {
	const key = Symbol.for('tabyoke.refs');
	if (Object.getOwnPropertyDescriptor(window, key)) return;
	type Engine = ReturnType<typeof makeBrowserRefs>;
	let state: { _tag: 'Idle' } | { _tag: 'Ready'; engine: Engine } = { _tag: 'Idle' };
	Object.defineProperty(window, key, {
		get() {
			if (state._tag === 'Idle') {
				const engine = create(labels);
				state = { _tag: 'Ready', engine };
				addEventListener('pagehide', () => engine.retire());
			}
			return state.engine;
		}
	});
}

export const browserRefsInstall =
	'(' + installBrowserRefs.toString() + ')(' + makeBrowserRefs.toString() + ',' + refLabels.toString() + ');';

export const browserInitBootstrap =
	browserDomInstall +
	`if(!Object.getOwnPropertyDescriptor(window,Symbol.for('tabyoke.extract-text')))Object.defineProperty(window,Symbol.for('tabyoke.extract-text'),{value:${extractDomText.toString()}});` +
	browserRefsInstall;

export type PageFunctions = typeof pageFunctions;
export type PageFunctionId = keyof PageFunctions;
export type PageFunctionResult<K extends PageFunctionId> = Awaited<ReturnType<PageFunctions[K]>>;
