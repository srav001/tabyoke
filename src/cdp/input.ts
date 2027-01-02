import { setTimeout as sleep } from 'node:timers/promises';

import { Result } from 'better-result';

import { createCleanupStack } from '../core/cleanup.ts';
import type { CleanupStack } from '../core/cleanup.ts';
import type { PreparedFormField } from '../core/commands.ts';
import type { AgentOverlayPolicy, CursorPacing, ViewPolicy } from '../core/config.ts';
import { GLIDE_GRACE_MS, OPTION_ENABLE_TIMEOUT_MS, READ_GATE_ABORT_WAIT_MS } from '../core/constants.ts';
import type { ViewerPersonInput } from '../core/control.ts';
import {
	decodeFileVerdict,
	decodePosition,
	feed,
	io,
	notApplied,
	prepared,
	uncertain,
	UNSUPPORTED
} from '../core/driver-support.ts';
import type {
	AuthorizedUploadFiles,
	BoundElement,
	CursorEvent,
	DispatchPermit,
	DocumentDriver,
	DriverChooser,
	DriverFieldIdentity,
	PhysicalWriteFailure,
	Point,
	PreparedField,
	PreparedForm,
	PreparedUploadTarget,
	PreparedWrite,
	WriteGate,
	UploadTransport,
	WriteTarget,
	Feature
} from '../core/driver.ts';
import type {
	AbortedError,
	CleanupFailedError,
	CleanupStepFailure,
	PageChangedError,
	RefusedError,
	DriverError
} from '../core/errors.ts';
import {
	UnsupportedCapabilityError,
	abortedError,
	attachAcquisitionCleanup,
	attachmentOf,
	cleanupOf,
	extractCleanupFailure,
	isDocumentReplaced,
	mergeCleanupErrors,
	pageChangedError,
	refusedError
} from '../core/errors.ts';
import type { JsonRecord, JsonValue } from '../core/format.ts';
import { isFiniteNumber, isRecord, isString, presence } from '../core/guards.ts';
import type { CheckedClickRequest, DirectPointerAction } from '../core/page.ts';
import { reportPrivateOperationFailure } from '../core/privacy.ts';
import type { AgentOverlayRequest } from '../core/renderer-input.ts';
import type { DocumentId, ViewportSize } from '../core/session-machine.ts';
import { asSignal, awaitBounded, checkCancel } from '../core/signal.ts';
import type { WaitCancel } from '../core/signal.ts';
import {
	nativeInitScript,
	pageCall,
	RENDERER_HELPERS_SOURCE,
	watchedInitScript
} from '../generated/injected-sources.ts';
import type { PointerOutcome, SelectionWitness } from '../shared/browser-semantics.ts';
import { decodeActivationVerdict, resolveCheckedClickOutcome } from '../shared/browser-semantics.ts';
import {
	consumeEvent,
	decodeDescribedNode,
	decodeEvaluation,
	decodeFileChooser,
	decodeResolvedNode,
	decodeValue
} from './protocol.ts';
import type { OpenedChooser } from './protocol.ts';
import type { DocumentRead } from './reads.ts';
import { KEYPAD_LOCATION, lookupKey, macEditingCommandsFor, MODIFIER_BITS, splitChord } from './us-keyboard-layout.ts';
import type { ResolvedKeySpec } from './us-keyboard-layout.ts';

export type Reply<A> = Promise<Result<A, DriverError>>;

export type Send = (method: string, params: JsonRecord) => Promise<Result<JsonRecord, DriverError>>;

export interface DragDevice {
	readonly down: () => Reply<void>;
	readonly move: (at: Point) => Reply<void>;
	readonly up: () => Reply<void>;
}

export interface InputPage {
	readonly send: Send;
	readonly platform: NodeJS.Platform;
	readonly generation: () => DocumentId;
	readonly viewport: () => ViewportSize;
	readonly drag: { readonly _tag: 'Protocol' } | { readonly _tag: 'Device'; readonly device: DragDevice };
}

const BUTTON_MASK = { none: 0, left: 1, right: 2, middle: 4, back: 8, forward: 16 };
const MODIFIER_BIT = new Map<string, number>(Object.entries(MODIFIER_BITS));
function modifierBit(key: string): number {
	const bit = presence(MODIFIER_BIT, key);
	return bit._tag === 'Present' ? bit.value : 0;
}

const CLICKED = { _tag: 'Activated' } as const;
// EDGE_CASE: All pointer input shares one pointer, so under another's held button a move drags.
const MOUSE_HOLDS = Object.keys(BUTTON_MASK).map((button) => 'mouse-' + button);
export type PointerCheck =
	| { readonly _tag: 'Unchecked' }
	| { readonly _tag: 'Checked'; readonly verify: () => Promise<Result<PointerOutcome, DriverError>> };
const UNCHECKED = { _tag: 'Unchecked' } as const;
const NO_MODIFIERS: ReadonlySet<string> = new Set();
type Key = {
	readonly _tag: 'Key';
	readonly id: string;
	readonly plain: ResolvedKeySpec;
	readonly shifted: ResolvedKeySpec;
};
type KeyAction =
	| Key
	| { readonly _tag: 'Insert'; readonly text: string }
	| { readonly _tag: 'Unknown'; readonly refusal: RefusedError };
type KeyPlan = { readonly action: 'Press' | 'Type'; readonly actions: readonly KeyAction[] };
const SHIFT: ReadonlySet<string> = new Set(['Shift']);

export function discard() {}

type Prepare = { readonly _tag: 'None' } | { readonly _tag: 'Run'; readonly run: () => Promise<void> };
const NO_PREPARE: Prepare = { _tag: 'None' };

function unknownKey(name: string) {
	return refusedError(`Unknown key: "${name}"`);
}

export function prepareKeys(
	action: 'Type' | 'Press',
	text: string,
	platform: NodeJS.Platform
): Result<KeyPlan, RefusedError> {
	const names = action === 'Press' ? splitChord(text, platform) : text;
	const actions: KeyAction[] = [];
	let insertion = '';
	for (const name of names) {
		const plain = lookupKey(name, NO_MODIFIERS, platform);
		const shifted = lookupKey(name, SHIFT, platform);
		if (plain._tag === 'Found' && shifted._tag === 'Found') {
			flush();
			actions.push({ _tag: 'Key', id: 'key-' + plain.spec.code, plain: plain.spec, shifted: shifted.spec });
		} else if (action === 'Type') {
			insertion += name;
		} else {
			const refusal = unknownKey(name);
			if (actions.length === 0) {
				return Result.err(refusal);
			}
			// EDGE_CASE: As Playwright presses them, the keys before the unknown one reach the page.
			actions.push({ _tag: 'Unknown', refusal });
			break;
		}
	}
	flush();
	return action === 'Press' && actions.length === 0 ? Result.err(unknownKey('')) : Result.ok({ action, actions });

	function flush() {
		if (insertion !== '') {
			actions.push({ _tag: 'Insert', text: insertion });
			insertion = '';
		}
	}
}

type MouseButton = keyof typeof BUTTON_MASK;
type HoldState =
	| { readonly _tag: 'Pending' | 'ViewerHeld' }
	| { readonly _tag: 'Releasing'; readonly done: Reply<void> };
interface Hold {
	readonly lease: number;
	readonly operation: symbol;
	readonly id: string;
	readonly buttonMask: number;
	readonly modifierMask: number;
	readonly up: () => Reply<void>;
	state: HoldState;
}
type HoldEvent =
	| { readonly _tag: 'Down'; readonly hold: Hold }
	| { readonly _tag: 'ViewerAck'; readonly hold: Hold }
	| { readonly _tag: 'Release'; readonly hold: Hold; readonly done: Reply<void> }
	| { readonly _tag: 'Released'; readonly hold: Hold }
	| { readonly _tag: 'Move'; readonly point: Point };

export type CursorStep = Pick<CursorEvent, 'point' | 'click' | 'glideMs'>;

type Cover =
	| { readonly _tag: 'Visible' }
	| { readonly _tag: 'Concealed'; readonly count: number; readonly painted: Promise<unknown> };

export function inputOwner(
	input: InputPage,
	pacing: CursorPacing,
	{ pointer, edge }: AgentOverlayPolicy,
	cursor: (step: CursorStep) => void
) {
	const drawing = pointer === 'Animated' ? 'Pointer' : edge === 'Off' ? 'Off' : 'Edge';
	let cover: Cover = { _tag: 'Visible' };
	const { platform, send } = input;
	const held = new Map<string, Hold>();
	const initial = input.viewport();
	let point: Point = { x: initial.width / 2, y: initial.height / 2 };
	// EDGE_CASE: A fill moves only the drawn pointer; a wheel still goes where the physical one is.
	let drawn = point;
	const drag: DragDevice =
		input.drag._tag === 'Device' ? input.drag.device : { down: dragDown, move: dragMove, up: dragUp };

	function transition(event: HoldEvent) {
		switch (event._tag) {
			case 'Down':
				held.set(event.hold.id, event.hold);
				break;
			case 'ViewerAck':
				if (event.hold.state._tag === 'Pending') {
					event.hold.state = { _tag: 'ViewerHeld' };
				}
				break;
			case 'Release':
				event.hold.state = { _tag: 'Releasing', done: event.done };
				break;
			case 'Released':
				held.delete(event.hold.id);
				break;
			case 'Move':
				point = event.point;
				break;
		}
	}

	function masks() {
		let buttons = 0;
		let modifiers = 0;
		for (const entry of held.values()) {
			if (entry.state._tag !== 'Releasing') {
				buttons |= entry.buttonMask;
				modifiers |= entry.modifierMask;
			}
		}
		return { buttons, modifiers };
	}

	function releaseOne(hold: Hold, up = hold.up) {
		if (hold.state._tag === 'Releasing') {
			return hold.state.done;
		}
		const done = Promise.resolve()
			.then(up)
			.then((result) => {
				if (result.isOk()) {
					transition({ _tag: 'Released', hold });
				}
				return result;
			});
		transition({ _tag: 'Release', hold, done });
		return done;
	}

	async function release(lease: number, owner: { _tag: 'Document' } | { _tag: 'Operation'; id: symbol }) {
		const failures: CleanupStepFailure[] = [];
		for (const hold of [...held.values()].reverse()) {
			if (
				hold.lease !== lease ||
				(owner._tag === 'Operation' && (hold.operation !== owner.id || hold.state._tag === 'ViewerHeld'))
			) {
				continue;
			}
			const result = await releaseOne(hold);
			if (result.isErr()) {
				failures.push({ step: 'release browser input', kind: 'Error', error: result.error });
			}
		}
		const cleanup = cleanupOf(failures);
		return cleanup._tag === 'Failed' ? Result.err(cleanup.error) : Result.ok();
	}

	async function paint(request: AgentOverlayRequest): Promise<Result<void, DriverError>> {
		const reply = await send('Runtime.evaluate', {
			expression: `(${RENDERER_HELPERS_SOURCE.agentOverlay})(${JSON.stringify(request)})`,
			awaitPromise: true,
			returnByValue: true
		});
		return reply
			.andThen(decodeValue)
			.andThen((painted) =>
				painted === true ? Result.ok() : Result.err(refusedError('The page did not draw the agent overlay.'))
			);
	}

	function draw(to: Point, click: 'Click' | 'Move', glideMs: number) {
		const from = drawn;
		drawn = to;
		return paint({ _tag: 'Show', pointer, edge, cover: cover._tag, from, to, click, glideMs });
	}

	async function present(to: Point, action: 'Click' | 'Move', signal: AbortSignal): Promise<void> {
		if (signal.aborted) {
			return;
		}
		const from = drawing === 'Pointer' ? drawn : point;
		const distance = Math.hypot(from.x - to.x, from.y - to.y);
		const glide =
			(drawing === 'Pointer' || pacing === 'Demo') && distance > 0
				? Math.round(Math.min(220, Math.max(120, 120 + 20 * Math.log2(distance / 24 + 1))))
				: 0;
		const fallback = pacing === 'Demo' && glide > 0 ? glide : action === 'Click' && pacing !== 'None' ? 50 : 0;
		cursor({ point: to, click: action, glideMs: glide });
		if (drawing === 'Pointer') {
			const arrived = draw(to, action, glide);
			if (glide > 0) {
				// EDGE_CASE: A hidden tab's animations do not advance, so the wait for the arrival is bounded.
				const settled = new AbortController();
				const stop = { signal: AbortSignal.any([signal, settled.signal]) };
				try {
					await Promise.race([
						arrived.then((reply) =>
							reply.isErr() && fallback > 0 ? sleep(fallback, undefined, stop) : undefined
						),
						sleep(glide + GLIDE_GRACE_MS, undefined, stop)
					]);
				} finally {
					settled.abort();
				}
				return;
			}
		}
		if (fallback > 0) {
			await sleep(fallback, undefined, { signal });
		}
	}

	// EDGE_CASE: A fill or an upload has no mouse event of its own, so the pointer is drawn there first.
	async function reachElement(object: HeldObject, signal: AbortSignal): Promise<Result<void, AbortedError>> {
		if (drawing === 'Pointer' && !signal.aborted) {
			const reply = await object.call(RENDERER_HELPERS_SOURCE.formPosition);
			if (
				reply.isOk() &&
				isRecord(reply.value) &&
				isFiniteNumber(reply.value.x) &&
				isFiniteNumber(reply.value.y)
			) {
				const { width, height } = input.viewport();
				const at = {
					x: Math.min(width, Math.max(0, reply.value.x)),
					y: Math.min(height, Math.max(0, reply.value.y))
				};
				await io(() => present(at, 'Move', signal));
			}
		}
		return checkCancel(asSignal(signal), 'Write');
	}

	const agentOverlay: DocumentDriver['agentOverlay'] =
		drawing === 'Off'
			? UNSUPPORTED
			: {
					_tag: 'Available',
					operations: {
						show: (visibility) =>
							visibility === 'Shown' ? draw(drawn, 'Move', 0) : paint({ _tag: 'Remove' })
					}
				};

	function reveal(): void {
		if (cover._tag === 'Visible') {
			return;
		}
		if (cover.count > 1) {
			cover = { ...cover, count: cover.count - 1 };
			return;
		}
		cover = { _tag: 'Visible' };
		void paint({ _tag: 'Reveal' });
	}

	function conceal() {
		const concealed: Cover =
			cover._tag === 'Concealed'
				? { ...cover, count: cover.count + 1 }
				: { _tag: 'Concealed', count: 1, painted: paint({ _tag: 'Conceal' }) };
		cover = concealed;
		return { painted: concealed.painted, reveal };
	}

	const concealment: Feature<{ conceal: typeof conceal }> =
		drawing === 'Off' ? UNSUPPORTED : { _tag: 'Available', operations: { conceal } };

	function viewportPoint(x: number, y: number): Point {
		const viewport = input.viewport();
		return { x: x * viewport.width, y: y * viewport.height };
	}

	async function mouse(
		type: 'mousePressed' | 'mouseReleased' | 'mouseMoved',
		at: Point,
		button: MouseButton,
		clickCount: number,
		buttons: number,
		modifiers: number
	) {
		const sent = await send('Input.dispatchMouseEvent', {
			x: at.x,
			y: at.y,
			type,
			button,
			buttons,
			modifiers,
			clickCount
		});
		return sent.map(() => {
			transition({ _tag: 'Move', point: at });
		});
	}

	function dragDown() {
		const { buttons, modifiers } = masks();
		return mouse('mousePressed', point, 'left', 1, buttons, modifiers);
	}

	function dragMove(at: Point) {
		const { buttons, modifiers } = masks();
		return mouse('mouseMoved', at, buttons & BUTTON_MASK.left ? 'left' : 'none', 0, buttons, modifiers);
	}

	function dragUp() {
		const { buttons, modifiers } = masks();
		return mouse('mouseReleased', point, 'left', 1, buttons, modifiers);
	}

	async function wheel(at: Point, dx: number, dy: number, modifiers: number) {
		const sent = await send('Input.dispatchMouseEvent', {
			x: at.x,
			y: at.y,
			type: 'mouseWheel',
			deltaX: dx,
			deltaY: dy,
			modifiers,
			buttons: masks().buttons
		});
		return sent.map(discard);
	}

	async function insertText(text: string) {
		return (await send('Input.insertText', { text })).map(discard);
	}

	function layoutKey(key: Key) {
		function current(modifiers: number) {
			return modifiers & MODIFIER_BITS.Shift ? key.shifted : key.plain;
		}
		function fields(spec: ResolvedKeySpec, modifiers: number) {
			return {
				modifiers,
				key: spec.key,
				code: spec.code,
				windowsVirtualKeyCode: spec.keyCodeWithoutLocation,
				location: spec.location,
				isKeypad: spec.location === KEYPAD_LOCATION
			};
		}
		return {
			down: async (repeat: boolean) => {
				const { modifiers } = masks();
				const spec = current(modifiers);
				const text = modifiers & ~MODIFIER_BITS.Shift ? '' : spec.text;
				const sent = await send('Input.dispatchKeyEvent', {
					...fields(spec, modifiers),
					type: text === '' ? 'rawKeyDown' : 'keyDown',
					text,
					unmodifiedText: text,
					autoRepeat: repeat,
					commands:
						platform === 'darwin' ? [...macEditingCommandsFor(spec.code, pressedModifiers(modifiers))] : []
				});
				return sent.map(discard);
			},
			up: async () => {
				const { modifiers } = masks();
				const sent = await send('Input.dispatchKeyEvent', {
					...fields(current(modifiers), modifiers),
					type: 'keyUp'
				});
				return sent.map(discard);
			}
		};
	}

	function pressedModifiers(modifiers: number) {
		const pressed = new Set<string>();
		for (const [name, bit] of MODIFIER_BIT) {
			if ((modifiers & bit) !== 0) {
				pressed.add(name);
			}
		}
		return pressed;
	}

	function viewerKey(input: Extract<ViewerPersonInput, { _tag: 'Key' }>): string {
		const { code, key, keyCode, location } = input;
		const name = code !== '' ? code : location === 2 ? key + 'Right' : key;
		const candidate = lookupKey(name, NO_MODIFIERS, platform);
		if (candidate._tag === 'Found' && (code !== '' || candidate.spec.location === location)) {
			return 'key-' + candidate.spec.code;
		}
		return code !== '' ? 'key-' + code : 'virtual-key-' + keyCode + ':' + location;
	}

	function operation(lease: number, retention: 'Viewer' | 'Transient' = 'Transient') {
		const id = Symbol();
		const generation = input.generation();
		type OperationState =
			| { readonly _tag: 'Prepared' | 'Submitted' }
			| { readonly _tag: 'Settling'; readonly done: Promise<Result<void, CleanupFailedError>> };
		let state: OperationState = { _tag: 'Prepared' };

		function transitionOperation(event: 'Submit'): Result<void, DriverError>;
		function transitionOperation(event: 'Release'): Promise<Result<void, CleanupFailedError>>;
		function transitionOperation(
			event: 'Submit' | 'Release'
		): Result<void, DriverError> | Promise<Result<void, CleanupFailedError>> {
			if (event === 'Submit') {
				if (state._tag !== 'Prepared') {
					return Result.err(refusedError('This input operation has already been used.'));
				}
				state = { _tag: 'Submitted' };
				return Result.ok();
			}
			if (state._tag !== 'Settling') {
				state = {
					_tag: 'Settling',
					done: Promise.resolve().then(() => release(lease, { _tag: 'Operation', id }))
				};
			}
			return state.done;
		}

		function admission(permit: DispatchPermit) {
			if (state._tag !== 'Submitted' || permit.signal.aborted) {
				return Result.err(abortedError('Write', 'The physical input was stopped.'));
			}
			return input.generation() === generation ? Result.ok() : Result.err(pageChangedError());
		}

		const conflict = refusedError('This browser input is already held by another operation.');

		function free(key: string) {
			const prior = presence(held, key);
			if (prior._tag !== 'Present') {
				return true;
			}
			const hold = prior.value;
			return (
				hold.lease === lease &&
				hold.state._tag !== 'Releasing' &&
				(hold.operation === id || (retention === 'Viewer' && hold.state._tag === 'ViewerHeld'))
			);
		}

		function admit(permit: DispatchPermit, holds: readonly string[]) {
			return admission(permit).andThen(() => (holds.every(free) ? Result.ok() : Result.err(conflict)));
		}

		async function submit<A>(
			permit: DispatchPermit,
			holds: readonly string[],
			work: () => Promise<Result<A, DriverError>>,
			prepare: Prepare = NO_PREPARE,
			failure: (cause: DriverError) => PhysicalWriteFailure = uncertain
		): Promise<Result<A, PhysicalWriteFailure>> {
			const admitted = transitionOperation('Submit').andThen(() => admit(permit, holds));
			if (admitted.isErr()) {
				return Result.err(notApplied(admitted.error));
			}
			if (prepare._tag === 'Run') {
				const prepared = await io(prepare.run);
				const ready = admit(permit, holds).andThen(() => prepared);
				if (ready.isErr()) {
					return Result.err(notApplied(ready.error));
				}
			}
			return (await work()).mapError(failure);
		}

		async function down(
			key: string,
			buttonMask: number,
			modifierMask: number,
			press: (repeat: boolean) => Reply<void>,
			up: () => Reply<void>
		): Promise<Result<Hold, DriverError>> {
			if (!free(key)) {
				return Result.err(conflict);
			}
			const prior = presence(held, key);
			const hold: Hold =
				prior._tag === 'Present'
					? prior.value
					: { id: key, lease, operation: id, buttonMask, modifierMask, up, state: { _tag: 'Pending' } };
			if (prior._tag !== 'Present') {
				transition({ _tag: 'Down', hold });
			}
			const sent = await press(prior._tag === 'Present');
			return sent.map(() => {
				if (retention === 'Viewer') {
					transition({ _tag: 'ViewerAck', hold });
				}
				return hold;
			});
		}

		function viewerUp(key: string, up: () => Reply<void>) {
			const entry = presence(held, key);
			if (entry._tag !== 'Present') {
				return up();
			}
			const hold = entry.value;
			return hold.lease !== lease || (hold.state._tag !== 'ViewerHeld' && hold.state._tag !== 'Releasing')
				? Promise.resolve(Result.err(conflict))
				: releaseOne(hold, up);
		}

		function mouseDown(at: Point, button: MouseButton, count: number, buttons: number, modifiers: number) {
			return down(
				'mouse-' + button,
				BUTTON_MASK[button],
				0,
				() => mouse('mousePressed', at, button, count, buttons, modifiers),
				() => {
					const rest = masks();
					return mouse('mouseReleased', point, button, count, rest.buttons, rest.modifiers | modifiers);
				}
			);
		}

		function pointer(
			action: DirectPointerAction,
			permit: DispatchPermit,
			presentation: 'Present' | 'Presented' = 'Present',
			targetCheck: PointerCheck = UNCHECKED
		) {
			if (action._tag === 'Wheel') {
				return submit(permit, MOUSE_HOLDS, async () =>
					(await wheel(point, action.dx, action.dy, action.modifiers)).map((): PointerOutcome => CLICKED)
				);
			}
			const at = action._tag === 'Click' ? action.target : { x: action.x, y: action.y };
			return submit(
				permit,
				MOUSE_HOLDS,
				() =>
					Result.gen(async function* () {
						yield* Result.await(mouse('mouseMoved', at, 'none', 0, 0, action.modifiers));
						if (action._tag !== 'Click') {
							return Result.ok<PointerOutcome>(CLICKED);
						}
						if (targetCheck._tag === 'Checked') {
							const verified = yield* Result.await(targetCheck.verify());
							if (verified._tag !== 'Activated') {
								return Result.ok(verified);
							}
						}
						for (let count = 1; count <= action.count; count++) {
							yield* admission(permit);
							const hold = yield* Result.await(
								mouseDown(at, action.button, count, BUTTON_MASK[action.button], action.modifiers)
							);
							yield* Result.await(releaseOne(hold));
						}
						return Result.ok<PointerOutcome>(CLICKED);
					}),
				presentation === 'Present'
					? { _tag: 'Run', run: () => present(at, action._tag, permit.signal) }
					: NO_PREPARE
			);
		}

		function dragPointer(start: Point, moves: readonly Point[], permit: DispatchPermit) {
			let applied = 0;
			return submit(
				permit,
				MOUSE_HOLDS,
				() =>
					Result.gen(async function* () {
						yield* Result.await(move(start));
						yield* admission(permit);
						yield* Result.await(down('mouse-left', BUTTON_MASK.left, 0, drag.down, drag.up));
						for (const at of moves) {
							yield* admission(permit);
							yield* Result.await(move(at));
							cursor({ point: at, click: 'Move', glideMs: 0 });
							if (drawing === 'Pointer' && !permit.signal.aborted) {
								void draw(at, 'Move', 0);
							}
							permit.confirmProgress(++applied);
						}
						return Result.ok();
					}),
				{ _tag: 'Run', run: () => present(start, 'Move', permit.signal) },
				(cause) => uncertain(cause, { _tag: 'Multi', applied, total: moves.length })
			);

			async function move(at: Point) {
				return (await drag.move(at)).map(() => {
					transition({ _tag: 'Move', point: at });
				});
			}
		}

		function keyboard(plan: KeyPlan, permit: DispatchPermit) {
			const keys = plan.actions.flatMap((action) => (action._tag === 'Key' ? [action.id] : []));
			return submit(permit, keys, () =>
				Result.gen(async function* () {
					for (const action of plan.actions) {
						yield* admission(permit);
						if (action._tag === 'Insert') {
							yield* Result.await(insertText(action.text));
							continue;
						}
						if (action._tag === 'Unknown') {
							return Result.err(action.refusal);
						}
						const key = layoutKey(action);
						const hold = yield* Result.await(
							down(action.id, 0, modifierBit(action.plain.key), key.down, key.up)
						);
						if (plan.action === 'Type') {
							yield* Result.await(releaseOne(hold));
						}
					}
					return Result.ok();
				})
			);
		}

		function person(event: ViewerPersonInput, permit: DispatchPermit) {
			return submit(permit, [], async (): Promise<Result<void, DriverError>> => {
				switch (event._tag) {
					case 'InsertText':
						return insertText(event.text);
					case 'Wheel':
						return wheel(viewportPoint(event.x, event.y), event.deltaX, event.deltaY, event.modifiers);
					case 'Pointer': {
						const { button, buttons, clickCount, modifiers } = event;
						const at = viewportPoint(event.x, event.y);
						if (event.kind === 'down') {
							return (await mouseDown(at, button, clickCount, buttons, modifiers)).map(discard);
						}
						if (event.kind === 'up') {
							return viewerUp('mouse-' + button, () =>
								mouse('mouseReleased', at, button, clickCount, buttons, modifiers)
							);
						}
						return (await mouse('mouseMoved', at, button, clickCount, buttons, modifiers)).map(() => {
							cursor({ point: at, click: 'Move', glideMs: 0 });
						});
					}
					case 'Key': {
						const key = viewerKey(event);
						const { code, location, keyCode, text, key: name } = event;
						const fields = {
							key: name,
							code,
							location,
							windowsVirtualKeyCode: keyCode,
							isKeypad: location === KEYPAD_LOCATION
						};
						async function sendUp(modifiers: number) {
							const sent = await send('Input.dispatchKeyEvent', { ...fields, type: 'keyUp', modifiers });
							return sent.map(discard);
						}
						if (event.kind === 'up') {
							return viewerUp(key, () => sendUp(event.modifiers));
						}
						const sent = await down(
							key,
							0,
							modifierBit(event.key),
							async () => {
								const pressed = await send('Input.dispatchKeyEvent', {
									...fields,
									type: text.length > 0 ? 'keyDown' : 'rawKeyDown',
									modifiers: event.modifiers,
									text,
									unmodifiedText: text,
									autoRepeat: event.repeat
								});
								return pressed.map(discard);
							},
							() => sendUp(masks().modifiers)
						);
						return sent.map(discard);
					}
				}
			});
		}

		return { pointer, drag: dragPointer, keyboard, person, release: () => transitionOperation('Release') };
	}

	function keys(action: 'Type' | 'Press', text: string) {
		return prepareKeys(action, text, platform);
	}

	return {
		release,
		operation,
		present,
		reachElement,
		concealment,
		agentOverlay,
		viewportPoint,
		keys
	};
}

export type InputOwner = ReturnType<typeof inputOwner>;

export interface HeldObject {
	readonly call: (fn: string, ...args: readonly JsonValue[]) => Reply<JsonValue>;
	readonly setFiles: (paths: readonly string[]) => Promise<Result<void, PhysicalWriteFailure>>;
	readonly release: () => Reply<void>;
}

export type Retained = { readonly _tag: 'Missing' } | { readonly _tag: 'Held'; readonly object: HeldObject };

export interface FrameRealm {
	detached(): boolean;
	evaluate(source: string): Reply<JsonValue>;
	retain(source: string): Reply<Retained>;
}

export interface DocumentPort {
	readonly read: DocumentRead;
	frames(): readonly [FrameRealm, ...(readonly FrameRealm[])];
	select(selector: string): Reply<Retained>;
	admit(target: WriteTarget, cancel: WaitCancel): Result<void, DriverError>;
	readonly ready: () => Result<void, DriverError>;
	witness(): () => SelectionWitness;
	activationToken(): number;
	register(source: string, resources: CleanupStack): Reply<void>;
}

const EVALUATE = { returnByValue: true, awaitPromise: true };

function protocolValue(reply: JsonRecord) {
	return decodeEvaluation(reply).andThen((evaluation) => {
		if (evaluation._tag === 'Returned') {
			return Result.ok(evaluation);
		}
		const { description } = evaluation;
		return Result.err(refusedError(description._tag === 'Present' ? description.value : 'The page script failed.'));
	});
}

function heldObject(send: Send, objectId: string): HeldObject {
	return {
		call: async (fn, ...args) => {
			const reply = await send('Runtime.callFunctionOn', {
				objectId,
				functionDeclaration: `function (...args) { return (${fn})(this, ...args); }`,
				arguments: args.map((value) => ({ value })),
				...EVALUATE
			});
			return reply.andThen(protocolValue).map(({ value }) => value);
		},
		setFiles: async (files) => {
			const sent = await send('DOM.setFileInputFiles', { objectId, files: [...files] });
			return sent.map(discard).mapError(uncertain);
		},
		// EDGE_CASE: Chromium holds this reply while a navigation is pending, so it is not awaited.
		release() {
			void send('Runtime.releaseObject', { objectId });
			return Promise.resolve(Result.ok());
		}
	};
}

export function protocolRealm(send: Send, contextId: number, detached: () => boolean): FrameRealm {
	return {
		detached,
		async evaluate(expression) {
			const reply = await send('Runtime.evaluate', { expression, contextId, ...EVALUATE });
			return reply.andThen(protocolValue).map(({ value }) => value);
		},
		async retain(expression) {
			const reply = await send('Runtime.evaluate', { expression, contextId, awaitPromise: true });
			return reply
				.andThen(protocolValue)
				.map(({ objectId }): Retained =>
					objectId._tag === 'Present'
						? { _tag: 'Held', object: heldObject(send, objectId.value) }
						: { _tag: 'Missing' }
				);
		}
	};
}

export const MAKE_FILES = `(entries) => entries.map(({ name, mime, base64 }) =>
	new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], name, { type: mime }))`;

const OPTION_POLL_MS = 100;

type FieldOrigin = { readonly _tag: 'Standard' } | { readonly _tag: 'Credential'; readonly expected: string };

// EDGE_CASE: Pages often open a file chooser from a detached box: only page uploads need it attached.
type FileBoxConnectivity = 'Connected' | 'Any';

type FillCommand = {
	readonly _tag: 'Fill';
	readonly value: string;
	readonly origin: FieldOrigin;
	readonly redrawn: string;
	readonly unlisted: 'Refuse' | 'Wait';
};

const REDRAWN = 'The text box is gone because the page redrew it. Observe again.';
const UNCHANGED = 'The text box did not take the text and holds what it held before. Observe again.';

function redrawnBox(index: number, total: number) {
	const filled = index === 0 ? 'no box is filled' : `the ${index} before it ${index === 1 ? 'is' : 'are'} filled`;
	return `Box ${index + 1} of ${total} is gone because the page redrew it; ${filled}. Observe again.`;
}

const FIELD_NODE = `(element, { value, origin, redrawn, unlisted }) => {
	function refuse(message) { return { _tag: 'Refused', message }; }
	const gone = refuse(${JSON.stringify(REDRAWN)});
	if (origin._tag === 'Credential' && element.ownerDocument.location.origin !== origin.expected) return gone;
	const position = (${RENDERER_HELPERS_SOURCE.formPosition})(element)._tag;
	if (position === 'Gone') return refuse(redrawn);
	const type = element instanceof HTMLInputElement ? element.type : 'not-input';
	const direct = directTypes.has(type);
	if (direct) {
		if (element.matches(':disabled') || element.closest('[inert], [aria-disabled="true"]')) return gone;
		if (element.matches('[readonly]') || element.closest('[aria-readonly="true"]')) return gone;
	} else if (type !== 'not-input' && !textTypes.has(type)) {
		return refuse('Input of type "' + type + '" cannot be filled');
	}
	if (position === 'Select') {
		const waiting = { _tag: 'Waiting' };
		const { selected, labels } = (${RENDERER_HELPERS_SOURCE.optionAt})(element, value);
		if (!selected) {
			if (unlisted === 'Wait') return waiting;
			return refuse('The list has no option ' + JSON.stringify(value) + '. Its options: ' + labels + '.');
		}
		const option = element.options[selected.index];
		if (element.matches(':disabled') || option.matches(':disabled') || option.closest('[inert], [aria-disabled="true"]')) {
			return waiting;
		}
		element.selectedIndex = selected.index;
	} else {
		if (type === 'number') {
			value = value.trim();
			if (Number.isNaN(Number(value))) return refuse('Cannot type text into input[type=number]');
		}
		if (!direct) {
			const edit = fillEditable(element, value);
			if (edit === 'Gone') return gone;
			return edit === 'Filled' ? { _tag: 'Filled' } : refuse(${JSON.stringify(UNCHANGED)});
		}
		value = value.trim();
		if (isoTypes.has(type)) {
			const probe = element.ownerDocument.createElement('input');
			probe.type = type;
			setValue.call(probe, value);
			if (value !== '' && probe.value === '') {
				return refuse('A date or time box takes its ISO value, such as 2026-10-17, 14:30 or 2026-10-17T14:30.');
			}
		}
		element.focus();
		if (!element.isConnected) return refuse(redrawn);
		setValue.call(element, value);
	}
	element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
	element.dispatchEvent(new Event('change', { bubbles: true }));
	return { _tag: 'Filled' };
}`;

const FORM_INIT = `;(() => {
	const key = Symbol.for('tabyoke.forms');
	if (Object.getOwnPropertyDescriptor(window, key)) return;
	const assign = ${RENDERER_HELPERS_SOURCE.assignTransferredFiles};
	const makeFiles = ${MAKE_FILES};
	const fillEditable = ${RENDERER_HELPERS_SOURCE.fillEditable};
	const isoTypes = new Set(['date', 'time', 'datetime-local', 'month', 'week']);
	const directTypes = new Set(['color', 'range', ...isoTypes]);
	const textTypes = new Set(['email', 'number', 'password', 'search', 'tel', 'text', 'url']);
	const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
	const fill = ${FIELD_NODE};
	function fileBoxReady(element, count, connectivity) {
		return (connectivity === 'Any' || element.isConnected) && element.type === 'file' &&
			!element.matches(':disabled') && (element.multiple || count <= 1);
	}
	Object.defineProperty(window, key, { value: (element, command) => {
		switch (command._tag) {
			case 'Fill': return fill(element, command);
			case 'Preflight': return fileBoxReady(element, command.count, command.connectivity);
			case 'Assign': return fileBoxReady(element, command.files.length, command.connectivity) && assign(element, makeFiles(command.files));
		}
	} });
})();`;

export function bootstrapSource(view: ViewPolicy) {
	return (view._tag === 'Streamed' ? watchedInitScript() : nativeInitScript()) + FORM_INIT;
}

const RENDER_FORM = `(node, command) => {
	const view = node.ownerDocument.defaultView;
	if (view === null) return command._tag === 'Fill' ? { _tag: 'Refused', message: command.redrawn } : false;
	return Object.getOwnPropertyDescriptor(view, Symbol.for('tabyoke.forms'))?.value(node, command);
}`;

export function uploadTransportOffered(
	files: AuthorizedUploadFiles,
	uploadTransport: UploadTransport
): Result<void, UnsupportedCapabilityError> {
	return files._tag === 'LocalPaths' && uploadTransport._tag !== 'LocalPath'
		? Result.err(
				new UnsupportedCapabilityError({
					capability: 'same-filesystem upload',
					message: 'Same-filesystem upload is not supported on this browser connection.'
				})
			)
		: Result.ok();
}

export function encodeFiles(files: Extract<AuthorizedUploadFiles, { _tag: 'TransferredBytes' }>['files']) {
	return files.map((file) => ({
		name: file.name,
		mime: file.mimeType,
		base64: Buffer.from(file.bytes).toString('base64')
	}));
}

export async function assignFiles(
	object: HeldObject,
	files: AuthorizedUploadFiles,
	refusal: string,
	connectivity: FileBoxConnectivity
): Promise<Result<void, PhysicalWriteFailure>> {
	if (files._tag === 'LocalPaths') {
		const ready = await object.call(RENDER_FORM, { _tag: 'Preflight', count: files.files.length, connectivity });
		if (ready.isErr()) {
			return Result.err(notApplied(ready.error));
		}
		const verdict = decodeFileVerdict(ready.value, refusal);
		return verdict.isErr() ? verdict : object.setFiles(files.files.map((file) => file.stagedPath));
	}
	const reply = await object.call(RENDER_FORM, { _tag: 'Assign', files: encodeFiles(files.files), connectivity });
	return reply.isErr() ? Result.err(uncertain(reply.error)) : decodeFileVerdict(reply.value, refusal);
}

export type LeaseIdentity = Omit<DriverFieldIdentity, 'elementId'>;

const REFS = "Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.refs')).get()";
// EDGE_CASE: As the Playwright locator: pierces open shadow roots and waits 500 ms for one match.
const SELECT_ONE = `(selector) => new Promise((resolve, reject) => {
	const deadline = performance.now() + 500;
	function matches(root, found) {
		found.push(...root.querySelectorAll(selector));
		for (const node of root.querySelectorAll('*')) if (node.shadowRoot) matches(node.shadowRoot, found);
		return found;
	}
	(function poll() {
		const found = matches(document, []);
		if (found.length === 1) resolve(found[0]);
		else if (found.length > 1) reject(new Error('The selector matches ' + found.length + ' elements.'));
		else if (performance.now() >= deadline) reject(new Error('The requested form field is no longer available.'));
		else setTimeout(poll, 50);
	})();
})`;

export function retainSelector(frame: FrameRealm, selector: string) {
	return frame.retain(`(${SELECT_ONE})(${JSON.stringify(selector)})`);
}

type Captured = { readonly _tag: 'Missing' } | BoundCapture;
type BoundCapture = { readonly _tag: 'Bound'; readonly object: HeldObject; readonly element: BoundElement };

export const RELEASE_RETAINED = { _tag: 'Release', fn: releaseRetained } as const;

export function releaseRetained(retained: Retained) {
	return retained._tag === 'Held' ? retained.object.release() : Promise.resolve(Result.ok());
}

type Retention = { readonly object: HeldObject; readonly redrawn: string };

function decodeFillReply(raw: JsonValue | undefined): Result<'Filled' | 'Waiting', PhysicalWriteFailure> {
	if (isRecord(raw)) {
		const { _tag, message } = raw;
		if (_tag === 'Filled' || _tag === 'Waiting') {
			return Result.ok(_tag);
		}
		if (_tag === 'Refused' && isString(message)) {
			return Result.err(notApplied(refusedError(message)));
		}
	}
	return Result.err(uncertain(refusedError('Unconfirmed form fill verdict.')));
}

export function formOwner(port: DocumentPort, lease: LeaseIdentity) {
	const objects = new Map<BoundElement, Retention>();
	let seq = 0;

	async function capture(
		cancel: WaitCancel,
		locate: () => Reply<Retained>,
		redrawn = REDRAWN
	): Promise<Result<Captured, DriverError>> {
		const retained = await port.read(cancel, locate, RELEASE_RETAINED);
		if (retained.isErr()) {
			return retained;
		}
		if (retained.value._tag === 'Missing') {
			return Result.ok({ _tag: 'Missing' });
		}
		const { object } = retained.value;
		const cleanup = createCleanupStack({ _tag: 'StderrOnly' });
		const element: BoundElement = {
			identity: { ...lease, elementId: String(++seq) },
			release: () => cleanup.close()
		};
		objects.set(element, { object, redrawn });
		cleanup.defer('release retained element', object.release);
		cleanup.defer('forget retained element', () => {
			objects.delete(element);
			return Result.ok();
		});
		return Result.ok({ _tag: 'Bound', object, element });
	}

	async function captureField(target: PreparedFormField['target'], cancel: WaitCancel, redrawn: string) {
		const [main] = port.frames();
		switch (target._tag) {
			case 'Selector':
				return capture(cancel, () => port.select(target.selector), redrawn);
			case 'Point':
				return capture(cancel, () => main.retain(atPoint(target, 'Form')), redrawn);
			case 'VerifiedRef':
				return capture(
					cancel,
					() =>
						main.retain(`(() => {
							const resolved = ${REFS}.check(${JSON.stringify({ ref: target.ref, epoch: target.epoch })});
							return resolved._tag === 'Resolved' ? resolved.element : null;
						})()`),
					redrawn
				);
		}
	}

	function atPoint(point: Point, use: 'File' | 'Form') {
		return `(${RENDERER_HELPERS_SOURCE.targetAt})(${JSON.stringify({ x: point.x, y: point.y, use })})`;
	}

	async function prepareForm(
		mode: 'Strict' | 'Fallback',
		fields: readonly PreparedFormField[],
		signal: AbortSignal
	): Promise<Result<PreparedForm, DriverError>> {
		const scope = createCleanupStack({ _tag: 'StderrOnly' });
		const results: PreparedField[] = [];
		const cancel = asSignal(signal);

		async function resolve(field: PreparedFormField, index: number) {
			const { target } = field;
			const located = await captureField(target, cancel, redrawnBox(index, fields.length));
			if (located.isErr()) {
				return located;
			}
			if (located.value._tag === 'Missing') {
				return Result.err(
					refusedError(
						mode === 'Fallback'
							? `No text box is at the position of box ${index + 1} of ${fields.length}, so nothing is filled. Observe again.`
							: 'The requested form field is no longer available.'
					)
				);
			}
			const { element } = located.value;
			scope.defer('release form field', () => element.release());
			const common = { element, value: field.value };
			if (target._tag !== 'VerifiedRef') {
				return Result.ok<PreparedField>({ ...common, check: { _tag: 'Standard' }, target });
			}
			return Result.ok<PreparedField>({
				...common,
				check: {
					_tag: 'CredentialField',
					expectedOrigin: target.origin,
					expectedRef: target.ref,
					expectedEpoch: target.epoch,
					field: element.identity
				},
				target: { ...target, _tag: 'VerifiedField', field: element.identity }
			});
		}

		for (let index = 0; index < fields.length; index += 4) {
			const batch = [];
			for (const [offset, field] of fields.slice(index, index + 4).entries()) {
				batch.push(resolve(field, index + offset));
			}
			const [accepted, errors] = await Result.partitionAsync(batch);
			if (errors.length > 0) {
				const [primary, ...others] = errors;
				const failures = [];
				for (const other of others) {
					failures.push(extractCleanupFailure(other));
				}
				failures.push(attachmentOf(await scope.close()));
				const cleanup = mergeCleanupErrors(...failures);
				return Result.err(
					attachAcquisitionCleanup(
						primary!,
						cleanup._tag === 'Failed' ? Result.err(cleanup.error) : Result.ok()
					)
				);
			}
			results.push(...accepted);
		}
		return Result.ok({ _tag: 'Fields', fields: results, dispose: () => scope.close() });
	}

	function retention(node: BoundElement): Result<Retention, PageChangedError> {
		const captured = presence(objects, node);
		return captured._tag === 'Present' ? Result.ok(captured.value) : Result.err(pageChangedError());
	}

	function bound(node: BoundElement) {
		return retention(node).map(({ object }) => object);
	}

	async function fill(field: PreparedField, signal: AbortSignal): Promise<Result<void, PhysicalWriteFailure>> {
		const captured = retention(field.element);
		if (captured.isErr()) {
			return Result.err(notApplied(captured.error));
		}
		const { object, redrawn } = captured.value;
		const origin: FieldOrigin =
			field.check._tag === 'CredentialField'
				? { _tag: 'Credential', expected: field.check.expectedOrigin }
				: { _tag: 'Standard' };
		const command: FillCommand = { _tag: 'Fill', value: field.value, origin, redrawn, unlisted: 'Refuse' };
		const deadline = performance.now() + OPTION_ENABLE_TIMEOUT_MS;
		let reply = await object.call(RENDER_FORM, command);
		// EDGE_CASE: As Playwright's selectOption, a disabled list or option is awaited.
		for (;;) {
			if (reply.isErr()) {
				return Result.err(uncertain(reply.error));
			}
			const verdict = decodeFillReply(reply.value);
			if (verdict.isErr() || verdict.value === 'Filled') {
				return verdict.map(discard);
			}
			if (performance.now() >= deadline) {
				const message = `elementHandle.selectOption: Timeout ${OPTION_ENABLE_TIMEOUT_MS}ms exceeded.`;
				return Result.err(notApplied(refusedError(message)));
			}
			const paused = await Result.tryPromise({
				try: () => sleep(OPTION_POLL_MS, undefined, { signal }),
				catch: () => abortedError('Write', 'The physical input was stopped.')
			});
			if (paused.isErr()) {
				return Result.err(notApplied(paused.error));
			}
			reply = await object.call(RENDER_FORM, { ...command, unlisted: 'Wait' });
		}
	}

	async function prepareUploadTarget(
		point: Point,
		cancel: WaitCancel,
		indirect: () => PreparedWrite<PointerOutcome>
	): Promise<Result<PreparedUploadTarget, DriverError>> {
		const candidate = await capture(cancel, () => port.frames()[0].retain(atPoint(point, 'File')));
		if (candidate.isErr()) {
			return candidate;
		}
		const file = candidate.value;
		if (file._tag === 'Missing') {
			return Result.ok({ _tag: 'Indirect', click: indirect() });
		}
		const multiple = await port.read(cancel, () => file.object.call('(node) => node.multiple'));
		if (multiple.isErr()) {
			const cleanup = createCleanupStack({ _tag: 'StderrOnly' });
			cleanup.defer('release retained upload target', () => file.element.release());
			return Result.err(attachAcquisitionCleanup(multiple.error, await cleanup.close()));
		}
		return Result.ok({
			_tag: 'Direct',
			element: file.element,
			multiplicity: multiple.value === true ? 'Multiple' : 'Single'
		});
	}

	return { bound, prepareForm, fill, prepareUploadTarget };
}

type Armed = { readonly position: JsonValue; readonly check: PointerCheck };

const ACTIVATION = "Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.ref-activation'))?.value";
const PENDING = "Symbol.for('tabyoke.ref-pending')";
const STALE = { _tag: 'BlockedBeforeInput', reason: 'StaleOrChanged' } as const;
const STALE_ARM: Armed = { position: STALE, check: UNCHECKED };
const ACTIVATION_PRIOR = { Arming: 'Prepared', Dispatching: 'Arming', Dispatched: 'Dispatching' } as const;
const HIT = "Object.getOwnPropertyDescriptor(window, Symbol.for('tabyoke.dom-walk')).value.piercePoint";

// EDGE_CASE: A navigation can reject a ref evaluation before the driver observes it.
function orStale<A>(reply: Result<A, DriverError>, stale: A): Result<A, DriverError> {
	return reply.isErr() && (reply.error._tag === 'Refused' || reply.error._tag === 'PageChanged')
		? Result.ok(stale)
		: reply;
}

export async function checkedClickRef(
	port: DocumentPort,
	input: InputOwner,
	leaseId: number,
	target: WriteTarget,
	request: CheckedClickRequest,
	gate: WriteGate
): Promise<Result<PointerOutcome, DriverError>> {
	const cancel = asSignal(gate.signal);
	const admitted = port.admit(target, cancel);
	if (admitted.isErr()) {
		return admitted;
	}
	const ref = { ref: request.ref, epoch: request.epoch };
	const [main] = port.frames();
	const preview = await port.read(cancel, () => main.evaluate(pageCall('resolveRef', [ref, request.resolve])));
	const atPreview = orStale<JsonValue>(preview, STALE).andThen(decodePosition);
	if (atPreview.isErr()) {
		return atPreview;
	}
	if (atPreview.value._tag !== 'Resolved') {
		return Result.ok(atPreview.value);
	}
	const previewValue = atPreview.value;
	const { tier } = previewValue;
	const shown = await io(() => input.present(previewValue, 'Click', gate.signal));
	const presented = checkCancel(cancel, 'Write').andThen(() => shown);
	if (presented.isErr()) {
		return presented;
	}

	const token = port.activationToken();
	const operation = input.operation(leaseId);
	const witness = port.witness();
	const rowScope = tier === 'Direct' ? 'None' : port.frames().length > 1 ? 'All' : 'Main';
	const resources = createCleanupStack({ _tag: 'StderrOnly' });
	const lookup = JSON.stringify(ref);
	const allowRebind = request.resolve === 'AllowDirectRebind';
	type Settlement = {
		readonly closed: Result<void, CleanupFailedError>;
		readonly verdict: ReturnType<typeof decodeActivationVerdict>;
	};
	type Attempt =
		| { readonly _tag: 'Prepared' }
		| { readonly _tag: 'Arming' | 'Dispatching' | 'Dispatched'; readonly setup: ReturnType<typeof arm> }
		| { readonly _tag: 'Settling'; readonly done: Promise<Settlement> };
	let attempt: Attempt = { _tag: 'Prepared' };

	function transition(event: Exclude<Attempt, { _tag: 'Prepared' }>) {
		if (
			attempt._tag !== 'Settling' &&
			(event._tag === 'Settling' || ACTIVATION_PRIOR[event._tag] === attempt._tag)
		) {
			attempt = event;
		}
		return attempt;
	}

	function selection(): SelectionWitness {
		return port.ready().isOk() ? witness() : 'Replaced';
	}

	function authorize(signal: AbortSignal) {
		return checkCancel(asSignal(signal), 'Write').andThen(() =>
			selection() === 'Current' ? Result.ok() : Result.err(pageChangedError())
		);
	}

	async function finish(frame: FrameRealm, kind: 'Block' | 'Release') {
		if (frame.detached()) {
			return Result.ok(null);
		}
		const result = await frame.evaluate(`(() => {
			const pending = ${PENDING};
			if (Object.getOwnPropertyDescriptor(window, pending)?.value === ${token}) delete window[pending];
			return ${ACTIVATION}?.finish(${token}, ${JSON.stringify(kind)});
		})()`);
		// EDGE_CASE: A navigation destroys the realm holding the activation state, leaving nothing to release.
		return result.isErr() &&
			(frame.detached() || result.error._tag === 'Stopped' || isDocumentReplaced(result.error))
			? Result.ok(null)
			: result;
	}

	async function arm(signal: AbortSignal): Promise<Result<Armed, DriverError>> {
		if (rowScope === 'All') {
			const registered = await port.register(
				`Object.defineProperty(window, ${PENDING}, { configurable: true, value: ${token} });
				${ACTIVATION}?.register(${token});`,
				resources
			);
			if (registered.isErr()) {
				return registered;
			}
		}
		const active = authorize(signal);
		if (active.isErr()) {
			return orStale<Armed>(active, STALE_ARM);
		}
		const resolve =
			rowScope === 'None'
				? `engine.check(${lookup}, { allowRebind: ${allowRebind} })`
				: `${ACTIVATION}?.arm(${token}, ${JSON.stringify({ ...ref, resolve: request.resolve })})`;
		const staged = await Result.gen(async function* () {
			const captured = yield* Result.await(
				main.retain(`(() => {
					const engine = ${REFS};
					const position = ${resolve};
					if (position?._tag !== 'Resolved') return { position };
					const { x, y } = position;
					const element = ${rowScope === 'None' ? 'position.element' : `engine.elementOf(${lookup})`};
					const hitAt = ${HIT};
					const hit = hitAt(x, y).element;
					return { position, verify() {
						const current = engine.check(${lookup});
						if (current._tag !== 'Resolved') return current;
						if (current.tier !== position.tier || current.element !== element) return ${JSON.stringify(STALE)};
						const target = hitAt(x, y).element;
						return target !== null && target === hit && engine.owns(element, target)
							? current : { _tag: 'BlockedBeforeInput', reason: 'Obscured' };
					} };
				})()`)
			);
			if (captured._tag === 'Missing') {
				return Result.ok(STALE_ARM);
			}
			const { object } = captured;
			resources.defer('release checked click target', object.release);
			// EDGE_CASE: A resolved position carries its element, which is not serializable.
			const position = yield* Result.await(
				object.call(`(state) => {
					const { _tag, tier, x, y, reason } = state.position ?? {};
					return { _tag, tier, x, y, reason };
				}`)
			);
			return Result.ok<Armed>({ position, check: { _tag: 'Checked', verify } });

			async function verify(): Promise<Result<PointerOutcome, DriverError>> {
				const raw = await object.call(`(state) => {
					const { _tag, tier, x, y, reason } = state.verify();
					return { _tag, tier, x, y, reason };
				}`);
				return orStale<JsonValue>(raw, STALE)
					.andThen(decodePosition)
					.map((verified): PointerOutcome => {
						if (verified._tag !== 'Resolved') {
							return verified;
						}
						return selection() === 'Current' ? CLICKED : STALE;
					});
			}
		});
		return orStale<Armed>(staged, STALE_ARM);
	}

	function settle(): Promise<Settlement> {
		const prior = attempt;
		if (prior._tag === 'Settling') {
			return prior.done;
		}
		const done = close(prior);
		transition({ _tag: 'Settling', done });
		return done;
	}

	async function close(prior: Exclude<Attempt, { _tag: 'Settling' }>): Promise<Settlement> {
		let verdict: Settlement['verdict'] = { _tag: 'NotActivated' };
		if (prior._tag === 'Prepared') {
			return { closed: Result.ok(), verdict };
		}
		await prior.setup;
		const cleanup: CleanupStack = createCleanupStack({ _tag: 'StderrOnly' });
		if (rowScope !== 'None') {
			cleanup.defer('release activation', releaseTokens);
		}
		cleanup.defer('dispose checked click resources', () => resources.close());
		cleanup.defer('release checked click input', operation.release);
		if (prior._tag === 'Dispatching' && rowScope !== 'None') {
			cleanup.defer('block unsettled activation', async () => (await finish(main, 'Block')).map(discard));
		}
		return { closed: await cleanup.close(), verdict };

		function releaseTokens() {
			const tokens = createCleanupStack({ _tag: 'StderrOnly' });
			if (rowScope === 'All') {
				for (const frame of port.frames().slice(1)) {
					tokens.defer('release child activation', async () => (await finish(frame, 'Release')).map(discard));
				}
			}
			tokens.defer('release main activation', async () => {
				const reply = await finish(main, 'Release');
				if (reply.isOk() && prior._tag === 'Dispatched' && selection() === 'Current') {
					verdict = decodeActivationVerdict(reply.value);
				}
				return reply.map(discard);
			});
			return tokens.close();
		}
	}

	const click = prepared<PointerOutcome>(
		target,
		port.ready,
		async (permit) => {
			const allowed = authorize(permit.signal);
			if (allowed.isErr()) {
				return Result.err(notApplied(allowed.error));
			}
			const setup = arm(permit.signal);
			transition({ _tag: 'Arming', setup });
			const staged = await setup;
			if (staged.isErr()) {
				return Result.err(notApplied(staged.error));
			}
			const position = decodePosition(staged.value.position);
			if (position.isErr()) {
				return Result.err(notApplied(position.error));
			}
			const at = position.value;
			if (at._tag !== 'Resolved') {
				return Result.ok(at);
			}
			if (
				at.tier !== tier ||
				selection() === 'Replaced' ||
				transition({ _tag: 'Dispatching', setup })._tag !== 'Dispatching'
			) {
				return Result.ok(STALE);
			}
			const sent = await operation.pointer(
				{ _tag: 'Click', target: at, button: 'left', count: 1, modifiers: 0 },
				permit,
				'Presented',
				staged.value.check
			);
			if (
				sent.isErr() ||
				sent.value._tag !== 'Activated' ||
				transition({ _tag: 'Dispatched', setup })._tag !== 'Dispatched'
			) {
				return sent;
			}
			const { verdict } = await settle();
			return rowScope === 'None'
				? sent
				: Result.ok(resolveCheckedClickOutcome({ dispatch: 'Dispatched', selection: selection(), verdict }));
		},
		{ _tag: 'Required', release: async () => (await settle()).closed },
		{ _tag: 'CheckedPublication', expected: request.expectedPublication }
	);

	return gate.runUnit({ ...click, ...request.unit });
}

export interface ChooserRoute {
	readonly send: Send;
	isOpen(): boolean;
	readonly detached: Promise<void>;
	onFileChooser(listener: (params: JsonRecord) => void): void;
}

export interface ChooserHost {
	subscribeRoutes(listener: (route: ChooserRoute) => void): () => void;
	visitRoutes(visit: (route: ChooserRoute) => void): void;
	generation(): DocumentId;
	readonly uploadTransport: UploadTransport;
	defer(step: string, finalizer: () => Promise<Result<void, DriverError>>): void;
}

type Choice = { readonly generation: DocumentId; readonly chooser: DriverChooser };
type Sent = Promise<Result<void, DriverError>>;
type Demand =
	| { readonly _tag: 'Off' | 'Closed' }
	| { readonly _tag: 'On'; readonly lease: number; readonly sent: Sent };
type DemandEvent =
	| { readonly _tag: 'On'; readonly lease: number }
	| { readonly _tag: 'Off' | 'Close' }
	| { readonly _tag: 'Failed'; readonly sent: Sent };
const SENT: Sent = Promise.resolve(Result.ok());
export function chooserOwner(host: ChooserHost, view: ViewPolicy) {
	const offers = feed<Choice>('browser.chooser');
	let demand: Demand = { _tag: 'Off' };
	let commands: Sent = SENT;
	let id = 0;

	function enqueue(work: () => Promise<Result<void, DriverError>>) {
		commands = commands.then(work);
		return commands;
	}

	async function interceptRoute(route: ChooserRoute, enabled: boolean) {
		if (!route.isOpen()) {
			return Result.ok();
		}
		const result = await route.send('Page.setInterceptFileChooserDialog', { enabled });
		if (result.isOk()) {
			return Result.ok();
		}
		const detached = await awaitBounded(route.detached, READ_GATE_ABORT_WAIT_MS);
		return detached._tag === 'Settled' ? Result.ok() : Result.err(result.error);
	}

	// EDGE_CASE: Chromium holds this while a navigation is unanswered: a watched view sets it once per route.
	function interceptRoutes(enabled: boolean): Sent {
		if (view._tag !== 'Standalone') {
			return SENT;
		}
		return enqueue(async () => {
			const pending: ReturnType<typeof interceptRoute>[] = [];
			host.visitRoutes((route) => pending.push(interceptRoute(route, enabled)));
			return Result.all(await Promise.all(pending)).map(discard);
		});
	}

	function transition(event: DemandEvent): Sent {
		const before = demand;
		if (before._tag === 'Closed') {
			return SENT;
		}
		switch (event._tag) {
			case 'On': {
				if (before._tag === 'On') {
					if (before.lease !== event.lease) {
						demand = { _tag: 'On', lease: event.lease, sent: before.sent };
					}
					return before.sent;
				}
				const sent = interceptRoutes(true);
				demand = { _tag: 'On', lease: event.lease, sent };
				void sent.then((result) => {
					if (result.isErr()) {
						void transition({ _tag: 'Failed', sent });
					}
				});
				return sent;
			}
			case 'Failed':
				if (before._tag === 'On' && before.sent === event.sent) {
					demand = { _tag: 'Off' };
				}
				return event.sent;
			case 'Off':
				if (before._tag === 'Off') {
					return SENT;
				}
				demand = { _tag: 'Off' };
				return interceptRoutes(false);
			// EDGE_CASE: Interception ends with its session; turning it off would wait behind a pending load.
			case 'Close':
				demand = { _tag: 'Closed' };
				unsubscribe();
				return SENT;
		}
	}

	const unsubscribe = host.subscribeRoutes((route) => {
		route.onFileChooser((params) => {
			const chooser = decodeFileChooser(params);
			consumeEvent('Page.fileChooserOpened', chooser);
			if (chooser.isOk()) {
				void opened(route, chooser.value);
			}
		});
		if (view._tag !== 'Standalone' || demand._tag === 'On') {
			void enqueue(() => interceptRoute(route, true)).then((result) => {
				if (result.isErr() && route.isOpen()) {
					reportPrivateOperationFailure('intercept new file chooser route');
				}
			});
		}
	});

	async function opened(route: ChooserRoute, { backend, multiplicity }: OpenedChooser) {
		const offered = demand;
		if (offered._tag !== 'On') {
			return;
		}
		const { send } = route;
		const { lease } = offered;
		const generation = host.generation();
		const chooserId = ++id;

		function fresh() {
			return offered === demand && generation === host.generation() && chooserId === id && route.isOpen();
		}

		async function apply(
			files: AuthorizedUploadFiles,
			permit: DispatchPermit
		): Promise<Result<void, PhysicalWriteFailure>> {
			if (!fresh() || permit.target.lease.id !== lease || permit.signal.aborted) {
				return Result.err(notApplied(pageChangedError()));
			}
			const transport = uploadTransportOffered(files, host.uploadTransport);
			if (transport.isErr()) {
				return Result.err(notApplied(transport.error));
			}
			if (backend._tag === 'Missing' || (multiplicity === 'Single' && files.files.length > 1)) {
				return Result.err(
					notApplied(refusedError('The file box is no longer available or cannot accept multiple files.'))
				);
			}
			const resolved = (await send('DOM.resolveNode', { backendNodeId: backend.backendNodeId })).andThen(
				decodeResolvedNode
			);
			if (resolved.isErr()) {
				return Result.err(notApplied(resolved.error));
			}
			const held = heldObject(send, resolved.value.objectId);
			const result =
				!fresh() || permit.signal.aborted
					? Result.err(notApplied(pageChangedError()))
					: await assignFiles(held, files, 'The file box is closed.', 'Any');
			await held.release();
			return result;
		}

		let accept = '';
		if (backend._tag === 'Node') {
			const node = (await send('DOM.describeNode', { backendNodeId: backend.backendNodeId })).andThen(
				decodeDescribedNode
			);
			if (node.isOk()) {
				({ accept } = node.value);
			}
		}
		if (fresh()) {
			offers.publish({ generation, chooser: { id: chooserId, multiplicity, accept, apply } });
		}
	}

	host.defer('end file chooser interception', () => transition({ _tag: 'Close' }));

	function feature(lease: number, generation: DocumentId, current: () => Result<void, DriverError>) {
		return {
			_tag: 'Available' as const,
			operations: {
				subscribe(listener: (value: DriverChooser) => void) {
					return offers.subscribe((choice) => {
						if (choice.generation === generation && current().isOk()) {
							listener(choice.chooser);
						}
					});
				},
				intercept(request: 'On' | 'Off') {
					if (request === 'On') {
						const ready = current();
						return ready.isOk() ? transition({ _tag: 'On', lease }) : Promise.resolve(ready);
					}
					return demand._tag === 'On' && demand.lease === lease
						? transition({ _tag: 'Off' })
						: Promise.resolve(Result.ok());
				}
			}
		};
	}

	return { feature };
}
