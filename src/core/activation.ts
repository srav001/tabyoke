import type { BrowserDom, findFormOption, makeBrowserRefs } from './page-functions.ts';
import type { RefResolveMode } from './browser-wire.ts';

function installActivation() {
	type Engine = ReturnType<typeof makeBrowserRefs>;
	type ArmResult =
		| { _tag: 'Resolved'; tier: 'RowBound' | 'Direct'; x: number; y: number }
		| { _tag: 'BlockedBeforeInput'; reason: 'StaleOrChanged' | 'Disabled' | 'Obscured' };
	type FinishVerdict = { _tag: 'Activated' | 'OutcomeUnknown' } | undefined;
	type ActivationApi = {
		arm(token: number, target: Target): ArmResult;
		armCheck(token: number, check: (event: MouseEvent) => boolean): boolean;
		finish(token: number, kind: 'Block' | 'Release'): FinishVerdict;
		register(token: number): void;
	};
	type State =
		| { _tag: 'Idle'; through: number }
		| { _tag: 'Armed'; token: number; check(event: MouseEvent): boolean }
		| { _tag: 'Delegated'; token: number; target: ActivationApi }
		| { _tag: 'Pending' | 'Activated' | 'Blocked'; token: number };
	type Target = { ref: string; epoch: number; resolve?: RefResolveMode };
	type Event =
		| { _tag: 'Register' | 'Block' | 'Release'; token: number }
		| { _tag: 'Arm'; token: number; target: Target }
		| { _tag: 'ArmCheck'; token: number; check(event: MouseEvent): boolean }
		| { _tag: 'Input'; event: MouseEvent }
		| { _tag: 'Hide' };
	let state: State = { _tag: 'Idle', through: 0 };
	function canArm(token: number) {
		return (state._tag === 'Pending' && token === state.token) || (state._tag === 'Idle' && token > state.through);
	}
	function finishChild(target: ActivationApi, token: number, kind: 'Block' | 'Release'): FinishVerdict {
		try {
			return target.finish(token, kind);
		} catch {
			return undefined;
		}
	}
	function transition(event: Event): ArmResult | FinishVerdict | boolean | void {
		switch (event._tag) {
			case 'Register':
				if (state._tag === 'Idle' && event.token > state.through)
					state = { _tag: 'Pending', token: event.token };
				return;
			case 'ArmCheck': {
				if (!canArm(event.token)) return false;
				listen();
				state = { _tag: 'Armed', token: event.token, check: event.check };
				return true;
			}
			case 'Arm': {
				const { token, target } = event;
				if (!canArm(token)) return { _tag: 'BlockedBeforeInput', reason: 'StaleOrChanged' };
				const dom: BrowserDom = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk'))?.value;
				const engine: Engine = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.refs'))?.get?.();
				const resolved = engine.check(
					target,
					target.resolve === 'AllowDirectRebind' ? { allowRebind: true } : undefined
				);
				if (resolved._tag !== 'Resolved') return resolved;
				if (resolved.tier === 'Direct') {
					if (state._tag === 'Pending') state = { _tag: 'Idle', through: token };
					return { _tag: 'Resolved', tier: 'Direct', x: resolved.x, y: resolved.y };
				}
				listen();
				function verify(input: MouseEvent) {
					const current = engine.check(target);
					if (current._tag !== 'Resolved') return false;
					const pathTarget = input.composedPath()[0] ?? input.target;
					const hitTarget = dom.isElement(pathTarget) ? pathTarget : null;
					if (!hitTarget || !engine.owns(current.element, hitTarget)) return false;
					const topPoint = dom.toTopPoint(current.element, input.clientX, input.clientY);
					return topPoint !== null && engine.hit(current.element, topPoint);
				}
				const targetWin = resolved.element.ownerDocument.defaultView;
				if (targetWin && targetWin !== window) {
					const childApi: ActivationApi | undefined = Object.getOwnPropertyDescriptor(
						targetWin,
						Symbol.for('tabyoke.ref-activation')
					)?.value;
					if (!childApi?.armCheck(token, verify))
						return { _tag: 'BlockedBeforeInput', reason: 'StaleOrChanged' };
					state = { _tag: 'Delegated', token, target: childApi };
					return { _tag: 'Resolved', tier: 'RowBound', x: resolved.x, y: resolved.y };
				}
				state = { _tag: 'Armed', token, check: verify };
				return { _tag: 'Resolved', tier: 'RowBound', x: resolved.x, y: resolved.y };
			}
			case 'Input': {
				const input = event.event;
				if (state._tag === 'Idle' || !input.isTrusted) return;
				const { token } = state;
				try {
					if (state._tag === 'Armed' && state.check(input)) {
						if (input.type === 'click') state = { _tag: 'Activated', token };
						return;
					}
				} catch {
					// EDGE_CASE: verification can throw while the page is changing.
				}
				if (state._tag === 'Delegated') finishChild(state.target, token, 'Block');
				state = { _tag: 'Blocked', token };
				input.preventDefault();
				input.stopImmediatePropagation();
				return;
			}
			case 'Hide':
				if (state._tag === 'Armed') state = { _tag: 'Blocked', token: state.token };
				else if (state._tag === 'Delegated') {
					finishChild(state.target, state.token, 'Block');
					state = { _tag: 'Blocked', token: state.token };
				}
				return;
			case 'Block':
			case 'Release': {
				const { token } = event;
				if (state._tag === 'Idle') {
					if (event._tag === 'Release' && token > state.through) state = { _tag: 'Idle', through: token };
					return;
				}
				if (token !== state.token) return;
				let outcome: 'Activated' | 'OutcomeUnknown' =
					state._tag === 'Activated' ? 'Activated' : 'OutcomeUnknown';
				if (state._tag === 'Delegated') {
					const delegated = finishChild(state.target, token, event._tag);
					if (delegated?._tag === 'Activated') outcome = 'Activated';
				}
				state = event._tag === 'Block' ? { _tag: 'Blocked', token } : { _tag: 'Idle', through: token };
				return { _tag: outcome };
			}
		}
	}
	const pending: unknown = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.ref-pending'))?.value;
	if (Number.isSafeInteger(pending)) transition({ _tag: 'Register', token: Number(pending) });
	const api: ActivationApi = {
		arm(token, target) {
			// SAFETY: Arm event always returns ArmResult.
			return transition({ _tag: 'Arm', token, target }) as ArmResult;
		},
		armCheck(token, check) {
			return transition({ _tag: 'ArmCheck', token, check }) === true;
		},
		finish(token, kind) {
			// SAFETY: Block and Release events always return FinishVerdict.
			return transition({ _tag: kind, token }) as FinishVerdict;
		},
		register(token) {
			transition({ _tag: 'Register', token });
		}
	};
	Object.defineProperty(window, Symbol.for('tabyoke.ref-activation'), { value: api });
	function activate(event: MouseEvent) {
		transition({ _tag: 'Input', event });
	}
	function hide() {
		transition({ _tag: 'Hide' });
	}
	// EDGE_CASE: `document.open` drops every listener, and a frame whose initial about:blank was replaced keeps them but
	// Blink no longer dispatches to them. `window` and this API survive both, so arming adds the listeners again (an
	// identical one is added only once) and adds a new capture one, which restarts dispatch without changing their order.
	function listen() {
		for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'] as const)
			addEventListener(type, activate, { capture: true });
		addEventListener('pagehide', hide);
		function wake() {}
		addEventListener('click', wake, true);
		removeEventListener('click', wake, true);
	}
	listen();
}

function localSite() {
	try {
		return { origin: location.origin, localStorage: Object.entries(localStorage) };
	} catch (error) {
		if (error instanceof DOMException && error.name === 'SecurityError') return null;
		throw error;
	}
}
function restoreLocalStorage(entries: readonly (readonly [string, string])[]) {
	for (const [key, value] of entries) localStorage.setItem(key, value);
}

function hideViteOverlay() {
	addEventListener('DOMContentLoaded', () => {
		const style = document.createElement('style');
		style.textContent = 'vite-error-overlay { display: none !important; }';
		document.head?.append(style);
	});
}

function targetAt(target: { x: number; y: number; use: 'Form' | 'File' }) {
	const dom: BrowserDom = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk'))?.value;
	return dom.targetAt(target.x, target.y, target.use);
}
function formPosition(element: Element) {
	const dom: BrowserDom = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk'))?.value;
	return dom.formPosition(element);
}
function optionAt(element: HTMLSelectElement, value: string) {
	const choose: typeof findFormOption = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.form-option'))?.value;
	const option = choose(element.options, value);
	if (option) return { selected: { index: option.index, value: option.value, label: option.label }, labels: '' };
	let labels = '';
	for (const option of element.options) labels += (option.index ? ', ' : '') + option.label.trim();
	return { selected: undefined, labels };
}
function hover({ x, y }: { x: number; y: number }) {
	const dom: BrowserDom = Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk'))?.value;
	const element = dom.piercePoint(x, y).element;
	if (!element) return 'default';
	const cursor = dom.styleOf(element).cursor;
	const comma = cursor.lastIndexOf(',');
	const icon = (comma >= 0 ? cursor.slice(comma + 1) : cursor).trim() || 'default';
	if (icon !== 'auto') return /^[a-z-]+$/.test(icon) ? icon : 'default';
	const fields =
		'textarea, input:not([type=button], [type=submit], [type=reset], [type=checkbox], [type=radio], [type=range], [type=color], [type=file], [type=image])';
	return element.matches(fields) || (dom.isHtmlElement(element) && element.isContentEditable) ? 'text' : 'default';
}
function focusedInput() {
	let at = document.activeElement;
	while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
	if (!document.hasFocus() || at instanceof HTMLIFrameElement) return null;
	const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true });
	Object.defineProperty(input, Symbol.for('tabyoke.paste-target'), { value: at ?? document.body });
	return input;
}
function pasteFiles(el: HTMLInputElement, types: string[]) {
	let target = document.activeElement ?? document.body;
	while (target.shadowRoot?.activeElement) target = target.shadowRoot.activeElement;
	if (!document.hasFocus() || target !== Object.getOwnPropertyDescriptor(el, Symbol.for('tabyoke.paste-target'))?.value)
		return false;
	const clipboardData = new DataTransfer();
	let i = 0;
	for (const f of el.files ?? []) clipboardData.items.add(new File([f], f.name, { type: types[i++] }));
	target.dispatchEvent(
		new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true, composed: true })
	);
	return true;
}
export { installActivation, localSite, restoreLocalStorage, hideViteOverlay, targetAt, formPosition, optionAt, hover, focusedInput, pasteFiles };
