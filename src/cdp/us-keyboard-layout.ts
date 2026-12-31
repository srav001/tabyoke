export const KEYPAD_LOCATION = 3;
export const MODIFIER_BITS = Object.freeze({ Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const);
export type ModifierKeyName = keyof typeof MODIFIER_BITS;

export interface RawKeyEntry {
	readonly keyCode: number;
	readonly key: string;
	readonly code?: string;
	readonly shiftKey?: string;
	readonly shiftKeyCode?: number;
	readonly text?: string;
	readonly shiftText?: string;
	readonly location?: 0 | 1 | 2 | 3;
	readonly keyCodeWithoutLocation?: number;
}

export interface ResolvedKeySpec {
	readonly key: string;
	readonly code: string;
	readonly text: string;
	readonly keyCode: number;
	readonly keyCodeWithoutLocation: number;
	readonly location: 0 | 1 | 2 | 3;
	readonly isModifier: 'Yes' | 'No';
}

export type KeyLookupResult = { readonly _tag: 'Missing' } | { readonly _tag: 'Found'; readonly spec: ResolvedKeySpec };

export const US_KEYBOARD_LAYOUT: Readonly<Record<string, RawKeyEntry>> = Object.freeze({
	Escape: { keyCode: 27, key: 'Escape' },
	F1: { keyCode: 112, key: 'F1' },
	F2: { keyCode: 113, key: 'F2' },
	F3: { keyCode: 114, key: 'F3' },
	F4: { keyCode: 115, key: 'F4' },
	F5: { keyCode: 116, key: 'F5' },
	F6: { keyCode: 117, key: 'F6' },
	F7: { keyCode: 118, key: 'F7' },
	F8: { keyCode: 119, key: 'F8' },
	F9: { keyCode: 120, key: 'F9' },
	F10: { keyCode: 121, key: 'F10' },
	F11: { keyCode: 122, key: 'F11' },
	F12: { keyCode: 123, key: 'F12' },
	Backquote: { keyCode: 192, shiftKey: '~', key: '`' },
	Digit1: { keyCode: 49, shiftKey: '!', key: '1' },
	Digit2: { keyCode: 50, shiftKey: '@', key: '2' },
	Digit3: { keyCode: 51, shiftKey: '#', key: '3' },
	Digit4: { keyCode: 52, shiftKey: '$', key: '4' },
	Digit5: { keyCode: 53, shiftKey: '%', key: '5' },
	Digit6: { keyCode: 54, shiftKey: '^', key: '6' },
	Digit7: { keyCode: 55, shiftKey: '&', key: '7' },
	Digit8: { keyCode: 56, shiftKey: '*', key: '8' },
	Digit9: { keyCode: 57, shiftKey: '(', key: '9' },
	Digit0: { keyCode: 48, shiftKey: ')', key: '0' },
	Minus: { keyCode: 189, shiftKey: '_', key: '-' },
	Equal: { keyCode: 187, shiftKey: '+', key: '=' },
	Backslash: { keyCode: 220, shiftKey: '|', key: '\\' },
	Backspace: { keyCode: 8, key: 'Backspace' },
	Tab: { keyCode: 9, key: 'Tab' },
	KeyQ: { keyCode: 81, shiftKey: 'Q', key: 'q' },
	KeyW: { keyCode: 87, shiftKey: 'W', key: 'w' },
	KeyE: { keyCode: 69, shiftKey: 'E', key: 'e' },
	KeyR: { keyCode: 82, shiftKey: 'R', key: 'r' },
	KeyT: { keyCode: 84, shiftKey: 'T', key: 't' },
	KeyY: { keyCode: 89, shiftKey: 'Y', key: 'y' },
	KeyU: { keyCode: 85, shiftKey: 'U', key: 'u' },
	KeyI: { keyCode: 73, shiftKey: 'I', key: 'i' },
	KeyO: { keyCode: 79, shiftKey: 'O', key: 'o' },
	KeyP: { keyCode: 80, shiftKey: 'P', key: 'p' },
	BracketLeft: { keyCode: 219, shiftKey: '{', key: '[' },
	BracketRight: { keyCode: 221, shiftKey: '}', key: ']' },
	CapsLock: { keyCode: 20, key: 'CapsLock' },
	KeyA: { keyCode: 65, shiftKey: 'A', key: 'a' },
	KeyS: { keyCode: 83, shiftKey: 'S', key: 's' },
	KeyD: { keyCode: 68, shiftKey: 'D', key: 'd' },
	KeyF: { keyCode: 70, shiftKey: 'F', key: 'f' },
	KeyG: { keyCode: 71, shiftKey: 'G', key: 'g' },
	KeyH: { keyCode: 72, shiftKey: 'H', key: 'h' },
	KeyJ: { keyCode: 74, shiftKey: 'J', key: 'j' },
	KeyK: { keyCode: 75, shiftKey: 'K', key: 'k' },
	KeyL: { keyCode: 76, shiftKey: 'L', key: 'l' },
	Semicolon: { keyCode: 186, shiftKey: ':', key: ';' },
	Quote: { keyCode: 222, shiftKey: '"', key: "'" },
	Enter: { keyCode: 13, key: 'Enter', text: '\r' },
	ShiftLeft: { keyCode: 160, keyCodeWithoutLocation: 16, key: 'Shift', location: 1 },
	KeyZ: { keyCode: 90, shiftKey: 'Z', key: 'z' },
	KeyX: { keyCode: 88, shiftKey: 'X', key: 'x' },
	KeyC: { keyCode: 67, shiftKey: 'C', key: 'c' },
	KeyV: { keyCode: 86, shiftKey: 'V', key: 'v' },
	KeyB: { keyCode: 66, shiftKey: 'B', key: 'b' },
	KeyN: { keyCode: 78, shiftKey: 'N', key: 'n' },
	KeyM: { keyCode: 77, shiftKey: 'M', key: 'm' },
	Comma: { keyCode: 188, shiftKey: '<', key: ',' },
	Period: { keyCode: 190, shiftKey: '>', key: '.' },
	Slash: { keyCode: 191, shiftKey: '?', key: '/' },
	ShiftRight: { keyCode: 161, keyCodeWithoutLocation: 16, key: 'Shift', location: 2 },
	ControlLeft: { keyCode: 162, keyCodeWithoutLocation: 17, key: 'Control', location: 1 },
	MetaLeft: { keyCode: 91, key: 'Meta', location: 1 },
	AltLeft: { keyCode: 164, keyCodeWithoutLocation: 18, key: 'Alt', location: 1 },
	Space: { keyCode: 32, key: ' ' },
	AltRight: { keyCode: 165, keyCodeWithoutLocation: 18, key: 'Alt', location: 2 },
	AltGraph: { keyCode: 225, key: 'AltGraph' },
	MetaRight: { keyCode: 92, key: 'Meta', location: 2 },
	ContextMenu: { keyCode: 93, key: 'ContextMenu' },
	ControlRight: { keyCode: 163, keyCodeWithoutLocation: 17, key: 'Control', location: 2 },
	PrintScreen: { keyCode: 44, key: 'PrintScreen' },
	ScrollLock: { keyCode: 145, key: 'ScrollLock' },
	Pause: { keyCode: 19, key: 'Pause' },
	PageUp: { keyCode: 33, key: 'PageUp' },
	PageDown: { keyCode: 34, key: 'PageDown' },
	Insert: { keyCode: 45, key: 'Insert' },
	Delete: { keyCode: 46, key: 'Delete' },
	Home: { keyCode: 36, key: 'Home' },
	End: { keyCode: 35, key: 'End' },
	ArrowLeft: { keyCode: 37, key: 'ArrowLeft' },
	ArrowUp: { keyCode: 38, key: 'ArrowUp' },
	ArrowRight: { keyCode: 39, key: 'ArrowRight' },
	ArrowDown: { keyCode: 40, key: 'ArrowDown' },
	AudioVolumeMute: { keyCode: 173, key: 'AudioVolumeMute' },
	AudioVolumeDown: { keyCode: 174, key: 'AudioVolumeDown' },
	AudioVolumeUp: { keyCode: 175, key: 'AudioVolumeUp' },
	MediaTrackNext: { keyCode: 176, key: 'MediaTrackNext' },
	MediaTrackPrevious: { keyCode: 177, key: 'MediaTrackPrevious' },
	MediaPlayPause: { keyCode: 179, key: 'MediaPlayPause' },
	NumLock: { keyCode: 144, key: 'NumLock' },
	NumpadDivide: { keyCode: 111, key: '/', location: 3 },
	NumpadMultiply: { keyCode: 106, key: '*', location: 3 },
	NumpadSubtract: { keyCode: 109, key: '-', location: 3 },
	Numpad7: { keyCode: 36, shiftKeyCode: 103, key: 'Home', shiftKey: '7', location: 3 },
	Numpad8: { keyCode: 38, shiftKeyCode: 104, key: 'ArrowUp', shiftKey: '8', location: 3 },
	Numpad9: { keyCode: 33, shiftKeyCode: 105, key: 'PageUp', shiftKey: '9', location: 3 },
	Numpad4: { keyCode: 37, shiftKeyCode: 100, key: 'ArrowLeft', shiftKey: '4', location: 3 },
	Numpad5: { keyCode: 12, shiftKeyCode: 101, key: 'Clear', shiftKey: '5', location: 3 },
	Numpad6: { keyCode: 39, shiftKeyCode: 102, key: 'ArrowRight', shiftKey: '6', location: 3 },
	NumpadAdd: { keyCode: 107, key: '+', location: 3 },
	Numpad1: { keyCode: 35, shiftKeyCode: 97, key: 'End', shiftKey: '1', location: 3 },
	Numpad2: { keyCode: 40, shiftKeyCode: 98, key: 'ArrowDown', shiftKey: '2', location: 3 },
	Numpad3: { keyCode: 34, shiftKeyCode: 99, key: 'PageDown', shiftKey: '3', location: 3 },
	Numpad0: { keyCode: 45, shiftKeyCode: 96, key: 'Insert', shiftKey: '0', location: 3 },
	NumpadDecimal: { keyCode: 46, shiftKeyCode: 110, key: 'Delete', shiftKey: '.', location: 3 },
	NumpadEnter: { keyCode: 13, key: 'Enter', text: '\r', location: 3 }
});

const ALIASES = new Map([
	['ShiftLeft', 'Shift'],
	['ControlLeft', 'Control'],
	['AltLeft', 'Alt'],
	['MetaLeft', 'Meta']
]);

interface KeyPair {
	readonly plain: ResolvedKeySpec;
	readonly shifted: ResolvedKeySpec;
}

const MISSING = { _tag: 'Missing' } as const;
const LAYOUT = compileLayout();

function compileLayout(): ReadonlyMap<string, KeyPair> {
	const layout = new Map<string, KeyPair>();
	for (const [name, raw] of Object.entries(US_KEYBOARD_LAYOUT)) {
		Object.freeze(raw);
		const plain: ResolvedKeySpec = Object.freeze({
			key: raw.key,
			code: raw.code ?? name,
			text: raw.text ?? (raw.key.length === 1 ? raw.key : ''),
			keyCode: raw.keyCode,
			keyCodeWithoutLocation: raw.keyCodeWithoutLocation ?? raw.keyCode,
			location: raw.location ?? 0,
			isModifier: Object.hasOwn(MODIFIER_BITS, raw.key) ? 'Yes' : 'No'
		});
		const shifted =
			raw.shiftKey === undefined
				? plain
				: Object.freeze({
						...plain,
						key: raw.shiftKey,
						text: raw.shiftText ?? raw.shiftKey,
						keyCode: raw.shiftKeyCode ?? plain.keyCode,
						keyCodeWithoutLocation: raw.shiftKeyCode ?? plain.keyCodeWithoutLocation
					});
		const pair = { plain, shifted };
		layout.set(plain.code, pair);
		const alias = ALIASES.get(plain.code);
		if (alias !== undefined) {
			layout.set(alias, pair);
		}
		if (plain.code === 'Enter') {
			layout.set('\r', pair);
			layout.set('\n', pair);
		}
		if (plain.location === 0) {
			if (plain.key.length === 1) {
				layout.set(plain.key, pair);
			}
			if (shifted !== plain) {
				layout.set(shifted.key, { plain: shifted, shifted });
			}
		}
	}
	return layout;
}

export function resolveSmartModifier(token: string, platform: NodeJS.Platform): string {
	return token === 'ControlOrMeta' ? (platform === 'darwin' ? 'Meta' : 'Control') : token;
}

export function splitChord(chord: string, platform: NodeJS.Platform): readonly string[] {
	const keys: string[] = [];
	let building = '';
	for (const ch of chord) {
		if (ch === '+' && building.length > 0) {
			keys.push(resolveSmartModifier(building, platform));
			building = '';
		} else {
			building += ch;
		}
	}
	if (building.length > 0 || keys.length > 0) {
		keys.push(resolveSmartModifier(building, platform));
	}
	return keys;
}

export function modifiersBitmask(pressed: ReadonlySet<string>): number {
	let mask = 0;
	if (pressed.has('Alt')) {
		mask |= MODIFIER_BITS.Alt;
	}
	if (pressed.has('Control')) {
		mask |= MODIFIER_BITS.Control;
	}
	if (pressed.has('Meta')) {
		mask |= MODIFIER_BITS.Meta;
	}
	if (pressed.has('Shift')) {
		mask |= MODIFIER_BITS.Shift;
	}
	return mask;
}

export function hasNonShiftModifier(pressed: ReadonlySet<string>): boolean {
	return pressed.has('Alt') || pressed.has('Control') || pressed.has('Meta');
}

export function lookupKey(
	keyName: string,
	pressedModifiers: ReadonlySet<string>,
	platform: NodeJS.Platform
): KeyLookupResult {
	const pair = LAYOUT.get(resolveSmartModifier(keyName, platform));
	if (pair === undefined) {
		return MISSING;
	}
	const spec = pressedModifiers.has('Shift') ? pair.shifted : pair.plain;
	return {
		_tag: 'Found',
		spec: spec.text !== '' && hasNonShiftModifier(pressedModifiers) ? { ...spec, text: '' } : spec
	};
}

const MAC_MODIFIER_ORDER = ['Shift', 'Control', 'Alt', 'Meta'] as const;
const NO_COMMANDS: readonly string[] = Object.freeze([]);
const MAC_EDITING_COMMANDS = new Map<string, readonly string[]>([
	['Backspace', Object.freeze(['deleteBackward'])],
	['Escape', Object.freeze(['cancelOperation'])],
	['ArrowUp', Object.freeze(['moveUp'])],
	['ArrowDown', Object.freeze(['moveDown'])],
	['ArrowLeft', Object.freeze(['moveLeft'])],
	['ArrowRight', Object.freeze(['moveRight'])],
	['F5', Object.freeze(['complete'])],
	['Delete', Object.freeze(['deleteForward'])],
	['Home', Object.freeze(['scrollToBeginningOfDocument'])],
	['End', Object.freeze(['scrollToEndOfDocument'])],
	['PageUp', Object.freeze(['scrollPageUp'])],
	['PageDown', Object.freeze(['scrollPageDown'])],
	['Shift+Backspace', Object.freeze(['deleteBackward'])],
	['Shift+Escape', Object.freeze(['cancelOperation'])],
	['Shift+ArrowUp', Object.freeze(['moveUpAndModifySelection'])],
	['Shift+ArrowDown', Object.freeze(['moveDownAndModifySelection'])],
	['Shift+ArrowLeft', Object.freeze(['moveLeftAndModifySelection'])],
	['Shift+ArrowRight', Object.freeze(['moveRightAndModifySelection'])],
	['Shift+F5', Object.freeze(['complete'])],
	['Shift+Delete', Object.freeze(['deleteForward'])],
	['Shift+Home', Object.freeze(['moveToBeginningOfDocumentAndModifySelection'])],
	['Shift+End', Object.freeze(['moveToEndOfDocumentAndModifySelection'])],
	['Shift+PageUp', Object.freeze(['pageUpAndModifySelection'])],
	['Shift+PageDown', Object.freeze(['pageDownAndModifySelection'])],
	['Shift+Numpad5', Object.freeze(['delete'])],
	['Control+Tab', Object.freeze(['selectNextKeyView'])],
	['Control+KeyA', Object.freeze(['moveToBeginningOfParagraph'])],
	['Control+KeyB', Object.freeze(['moveBackward'])],
	['Control+KeyD', Object.freeze(['deleteForward'])],
	['Control+KeyE', Object.freeze(['moveToEndOfParagraph'])],
	['Control+KeyF', Object.freeze(['moveForward'])],
	['Control+KeyH', Object.freeze(['deleteBackward'])],
	['Control+KeyK', Object.freeze(['deleteToEndOfParagraph'])],
	['Control+KeyL', Object.freeze(['centerSelectionInVisibleArea'])],
	['Control+KeyN', Object.freeze(['moveDown'])],
	['Control+KeyO', Object.freeze(['moveBackward'])],
	['Control+KeyP', Object.freeze(['moveUp'])],
	['Control+KeyT', Object.freeze(['transpose'])],
	['Control+KeyV', Object.freeze(['pageDown'])],
	['Control+KeyY', Object.freeze(['yank'])],
	['Control+Backspace', Object.freeze(['deleteBackwardByDecomposingPreviousCharacter'])],
	['Control+ArrowUp', Object.freeze(['scrollPageUp'])],
	['Control+ArrowDown', Object.freeze(['scrollPageDown'])],
	['Control+ArrowLeft', Object.freeze(['moveToLeftEndOfLine'])],
	['Control+ArrowRight', Object.freeze(['moveToRightEndOfLine'])],
	['Shift+Control+Tab', Object.freeze(['selectPreviousKeyView'])],
	['Shift+Control+KeyA', Object.freeze(['moveToBeginningOfParagraphAndModifySelection'])],
	['Shift+Control+KeyB', Object.freeze(['moveBackwardAndModifySelection'])],
	['Shift+Control+KeyE', Object.freeze(['moveToEndOfParagraphAndModifySelection'])],
	['Shift+Control+KeyF', Object.freeze(['moveForwardAndModifySelection'])],
	['Shift+Control+KeyN', Object.freeze(['moveDownAndModifySelection'])],
	['Shift+Control+KeyP', Object.freeze(['moveUpAndModifySelection'])],
	['Shift+Control+KeyV', Object.freeze(['pageDownAndModifySelection'])],
	['Shift+Control+Backspace', Object.freeze(['deleteBackwardByDecomposingPreviousCharacter'])],
	['Shift+Control+ArrowUp', Object.freeze(['scrollPageUp'])],
	['Shift+Control+ArrowDown', Object.freeze(['scrollPageDown'])],
	['Shift+Control+ArrowLeft', Object.freeze(['moveToLeftEndOfLineAndModifySelection'])],
	['Shift+Control+ArrowRight', Object.freeze(['moveToRightEndOfLineAndModifySelection'])],
	['Alt+Backspace', Object.freeze(['deleteWordBackward'])],
	['Alt+Escape', Object.freeze(['complete'])],
	['Alt+ArrowUp', Object.freeze(['moveBackward', 'moveToBeginningOfParagraph'])],
	['Alt+ArrowDown', Object.freeze(['moveForward', 'moveToEndOfParagraph'])],
	['Alt+ArrowLeft', Object.freeze(['moveWordLeft'])],
	['Alt+ArrowRight', Object.freeze(['moveWordRight'])],
	['Alt+Delete', Object.freeze(['deleteWordForward'])],
	['Alt+PageUp', Object.freeze(['pageUp'])],
	['Alt+PageDown', Object.freeze(['pageDown'])],
	['Shift+Alt+Backspace', Object.freeze(['deleteWordBackward'])],
	['Shift+Alt+Escape', Object.freeze(['complete'])],
	['Shift+Alt+ArrowUp', Object.freeze(['moveParagraphBackwardAndModifySelection'])],
	['Shift+Alt+ArrowDown', Object.freeze(['moveParagraphForwardAndModifySelection'])],
	['Shift+Alt+ArrowLeft', Object.freeze(['moveWordLeftAndModifySelection'])],
	['Shift+Alt+ArrowRight', Object.freeze(['moveWordRightAndModifySelection'])],
	['Shift+Alt+Delete', Object.freeze(['deleteWordForward'])],
	['Shift+Alt+PageUp', Object.freeze(['pageUp'])],
	['Shift+Alt+PageDown', Object.freeze(['pageDown'])],
	['Control+Alt+KeyB', Object.freeze(['moveWordBackward'])],
	['Control+Alt+KeyF', Object.freeze(['moveWordForward'])],
	['Control+Alt+Backspace', Object.freeze(['deleteWordBackward'])],
	['Shift+Control+Alt+KeyB', Object.freeze(['moveWordBackwardAndModifySelection'])],
	['Shift+Control+Alt+KeyF', Object.freeze(['moveWordForwardAndModifySelection'])],
	['Shift+Control+Alt+Backspace', Object.freeze(['deleteWordBackward'])],
	['Meta+NumpadSubtract', Object.freeze(['cancel'])],
	['Meta+Backspace', Object.freeze(['deleteToBeginningOfLine'])],
	['Meta+ArrowUp', Object.freeze(['moveToBeginningOfDocument'])],
	['Meta+ArrowDown', Object.freeze(['moveToEndOfDocument'])],
	['Meta+ArrowLeft', Object.freeze(['moveToBeginningOfLine'])],
	['Meta+ArrowRight', Object.freeze(['moveToEndOfLine'])],
	['Shift+Meta+NumpadSubtract', Object.freeze(['cancel'])],
	['Shift+Meta+Backspace', Object.freeze(['deleteToBeginningOfLine'])],
	['Shift+Meta+ArrowUp', Object.freeze(['moveToBeginningOfDocumentAndModifySelection'])],
	['Shift+Meta+ArrowDown', Object.freeze(['moveToEndOfDocumentAndModifySelection'])],
	['Shift+Meta+ArrowLeft', Object.freeze(['moveToLeftEndOfLineAndModifySelection'])],
	['Shift+Meta+ArrowRight', Object.freeze(['moveToRightEndOfLineAndModifySelection'])],
	['Meta+KeyA', Object.freeze(['selectAll'])],
	['Meta+KeyC', Object.freeze(['copy'])],
	['Meta+KeyX', Object.freeze(['cut'])],
	['Meta+KeyV', Object.freeze(['paste'])],
	['Meta+KeyZ', Object.freeze(['undo'])],
	['Shift+Meta+KeyZ', Object.freeze(['redo'])]
]);

export function macEditingCommandsFor(code: string, pressed: ReadonlySet<string>): readonly string[] {
	let shortcut = '';
	for (const modifier of MAC_MODIFIER_ORDER) {
		if (pressed.has(modifier)) {
			shortcut += modifier + '+';
		}
	}
	return MAC_EDITING_COMMANDS.get(shortcut + code) ?? NO_COMMANDS;
}
