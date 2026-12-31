import { expect, it } from 'vite-plus/test';

import {
	hasNonShiftModifier,
	lookupKey,
	macEditingCommandsFor,
	modifiersBitmask,
	splitChord,
	US_KEYBOARD_LAYOUT
} from '../../src/cdp/us-keyboard-layout.ts';

it('us-keyboard-layout-lookup-chords-and-modifiers', () => {
	const none = new Set<string>();
	const shift = new Set(['Shift']);
	const controlShift = new Set(['Control', 'Shift']);
	const meta = new Set(['Meta']);

	expect(splitChord('ControlOrMeta+Shift+Z', 'darwin')).toEqual(['Meta', 'Shift', 'Z']);
	expect(splitChord('ControlOrMeta+Shift+Z', 'linux')).toEqual(['Control', 'Shift', 'Z']);
	expect(splitChord('Shift++', 'linux')).toEqual(['Shift', '+']);
	expect(splitChord('+', 'linux')).toEqual(['+']);
	expect(splitChord('Shift+', 'linux')).toEqual(['Shift', '']);
	expect(splitChord('Shift+++', 'linux')).toEqual(['Shift', '+', '']);
	expect(lookupKey('a', shift, 'linux')).toEqual({
		_tag: 'Found',
		spec: {
			key: 'A',
			code: 'KeyA',
			text: 'A',
			keyCode: 65,
			keyCodeWithoutLocation: 65,
			location: 0,
			isModifier: 'No'
		}
	});
	expect(lookupKey('!', none, 'linux')).toEqual({
		_tag: 'Found',
		spec: {
			key: '!',
			code: 'Digit1',
			text: '!',
			keyCode: 49,
			keyCodeWithoutLocation: 49,
			location: 0,
			isModifier: 'No'
		}
	});
	expect(lookupKey('🚀', none, 'linux')).toEqual({ _tag: 'Missing' });
	expect(modifiersBitmask(controlShift)).toBe(10);
	expect(macEditingCommandsFor('KeyA', meta)).toEqual(['selectAll']);

	expect(lookupKey('a', controlShift, 'linux')).toMatchObject({ _tag: 'Found', spec: { key: 'A', text: '' } });
	expect(lookupKey('!', shift, 'linux')).toMatchObject({ _tag: 'Found', spec: { key: '!', code: 'Digit1' } });
	expect(lookupKey('+', none, 'linux')).toMatchObject({ _tag: 'Found', spec: { code: 'Equal', location: 0 } });
	expect(lookupKey('Numpad1', shift, 'linux')).toMatchObject({
		_tag: 'Found',
		spec: { key: '1', code: 'Numpad1', keyCode: 97, keyCodeWithoutLocation: 97, location: 3 }
	});
	expect(lookupKey('ControlOrMeta', none, 'darwin')).toMatchObject({
		_tag: 'Found',
		spec: { key: 'Meta', code: 'MetaLeft', location: 1, isModifier: 'Yes' }
	});
	expect(lookupKey('ControlRight', none, 'linux')).toMatchObject({
		_tag: 'Found',
		spec: { key: 'Control', keyCode: 163, keyCodeWithoutLocation: 17, location: 2 }
	});
	expect(lookupKey('\n', none, 'linux')).toEqual(lookupKey('\r', none, 'linux'));
	expect(hasNonShiftModifier(shift)).toBe(false);
	expect(hasNonShiftModifier(controlShift)).toBe(true);
	expect(macEditingCommandsFor('KeyZ', new Set(['Meta', 'Shift']))).toEqual(['redo']);
	expect(macEditingCommandsFor('ArrowLeft', meta)).toEqual(['moveToBeginningOfLine']);
	expect(macEditingCommandsFor('ArrowRight', meta)).toEqual(['moveToEndOfLine']);
	expect(macEditingCommandsFor('KeyO', new Set(['Control']))).toEqual(['moveBackward']);
	expect(macEditingCommandsFor('Enter', none)).toEqual([]);
	expect(Object.isFrozen(US_KEYBOARD_LAYOUT)).toBe(true);
	expect(Object.isFrozen(US_KEYBOARD_LAYOUT.KeyA)).toBe(true);
});
