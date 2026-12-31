import { spawnSync } from 'node:child_process';
import { inspect } from 'node:util';

import { expect, test } from 'vite-plus/test';

import {
	AbortedError,
	CleanupFailedError,
	CommandFailedError,
	ConnectionFailedError,
	LaunchFailedError,
	NONE_CLEANUP,
	stoppedError
} from '../../src/core/errors.ts';
import type { JsonValue } from '../../src/core/format.ts';
import {
	createEventPump,
	createJournalPublisher,
	createPrivacyVault,
	createTextProjector,
	projectFrozenJson,
	registerSiteSecrets
} from '../../src/core/privacy.ts';
import type { JournalEvent } from '../../src/core/privacy.ts';

test('privacy-kmp-all-forms-percent-plus-and-fail-closed', () => {
	const vault = createPrivacyVault();
	const secret = 'a+b/c%d\nline2';
	const formSecret = ' lead-secret-77';
	const inspectSecret = "a+b/c%d\r\nline3'tail";
	for (const value of [secret, formSecret, inspectSecret, 'blue 🫐 token', 'abababa']) {
		vault.registerPrivate(value);
	}
	for (const value of [
		secret,
		JSON.stringify(secret).slice(1, -1),
		inspect(inspectSecret).slice(1, -1),
		encodeURIComponent(secret),
		new URLSearchParams([['', formSecret]]).toString().slice(1),
		formSecret.trim(),
		'blue+%f0%9f%ab%90+t%6fken',
		'abababababa'
	]) {
		expect(vault.redact(value)).toBe('[private]');
	}
	expect(vault.redact('line2')).toBe('line2');
	expect(vault.redactOutput('line2', 'Exact')).toBe('[private]');
	expect(vault.redactOutput('abc%e2%80', 'Prefix')).toBe('abc[private]');
	expect(vault.redactOutput('abc%e2%80', 'Exact')).toBe('abc%e2%80');

	expect(vault.redact('leading lead-secr', Infinity, 'Prefix')).toBe('leading[private]');
	expect(vault.redact('leading lead-secr')).toBe('leading lead-secr');
	expect(vault.redactUrl('https://example.org/lead-secr?query=yes#fragment', 'OriginAndPath')).toBe(
		'https://example.org/[private]'
	);
	expect(vault.redactUrl('https://example.org/lead-secret-77?q=ok#fragment', 'PathAndQuery')).toBe('/[private]?q=ok');
	expect(vault.redactOutput('z'.repeat(4200), 'Exact')).toHaveLength(4096);
	expect(
		vault.projectTextSafe(() => {
			throw new Error(secret);
		}, secret)
	).toBe('[private]');
});

test('privacy-site-state-16-char-threshold', () => {
	const vault = createPrivacyVault();
	const short = 'short_15_chars!';
	const long = 'sixteen_char_val';
	const deep = 'deep_nested_secret';
	expect(short).toHaveLength(15);
	expect(long).toHaveLength(16);
	registerSiteSecrets(vault, {
		cookies: [{ value: short }, { value: 'raw_cookie_secret' }],
		localStorage: [
			['tokens', JSON.stringify({ nested: [{ tok: long, flag: true }, null] })],
			['deep', '['.repeat(15000) + JSON.stringify(deep) + ']'.repeat(15000)]
		]
	});
	expect(vault.redact(short)).toBe(short);
	expect(vault.redact(long)).toBe('[private]');
	expect(vault.redact('raw_cookie_secret')).toBe('[private]');
	expect(vault.redact(deep)).toBe('[private]');
});

test('single-session-text-projector fails closed in both channels without logging private text', () => {
	const run = spawnSync(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			`
		import { createPrivacyVault, createTextProjector } from './src/core/privacy.ts';
		const vault = createPrivacyVault();
		vault.registerPrivate('registered-input-secret');
		let observed = [];
		const projector = createTextProjector(vault, {
			publicText(text) { observed.push(text); throw Error('unregistered-text-callback-error'); },
			publicUrl(url) {
				observed.push(url);
				throw { detail: 'unregistered-url-callback-error', toString() { throw Error('cannot stringify'); } };
			}
		});
		const output = [projector.project('registered-input-secret'), projector.projectUrl('https://site/registered-input-secret', 'OriginAndPath')];
		const publicProjector = createTextProjector(vault, {
			publicText() { return 'registered-input-secret'; },
			publicUrl(url) { return url; }
		});
		output.push(publicProjector.project('clean'));
		console.log(JSON.stringify({ output, observed }));
	`
		],
		{ encoding: 'utf8' }
	);
	expect(run.status).toBe(0);
	expect(JSON.parse(run.stdout)).toEqual({
		output: ['[private]', '[private]', '[private]'],
		observed: ['[private]', 'https://site/[private]']
	});
	expect(run.stderr).toBe('Browser text projection refused.\n'.repeat(2));
});

test('privacy-redacts nested typed error messages and preserves cleanup structure', () => {
	const secret = 'private-value';
	const vault = createPrivacyVault();
	vault.registerPrivate(secret);
	const nested = new ConnectionFailedError({
		message: secret,
		endpoint: 'http://' + secret,
		hint: secret,
		cleanup: NONE_CLEANUP
	});
	const cleanup = new CleanupFailedError({
		message: secret,
		failures: [
			{ kind: 'Error', step: 'close', error: nested },
			{ kind: 'ProcessTerminationUnconfirmed', step: 'terminate', error: stoppedError(secret) }
		]
	});
	const { projectError } = createTextProjector(vault, { publicText: String, publicUrl: String });
	const result = projectError(
		new AbortedError({
			message: secret,
			reason: secret,
			phase: 'Acquire',
			cleanup: { _tag: 'Failed', error: cleanup }
		})
	);
	expect(JSON.stringify(result)).not.toContain(secret);
	expect(result).toMatchObject({
		_tag: 'Aborted',
		phase: 'Acquire',
		reason: '[private]',
		cleanup: {
			_tag: 'Failed',
			error: {
				_tag: 'CleanupFailed',
				failures: [
					{
						kind: 'Error',
						step: 'close',
						error: { _tag: 'ConnectionFailed', endpoint: 'http://[private]', hint: '[private]' }
					},
					{
						kind: 'ProcessTerminationUnconfirmed',
						step: 'terminate',
						error: { _tag: 'Stopped', reason: '[private]' }
					}
				]
			}
		}
	});
	const command = new CommandFailedError({
		message: secret,
		cause: new LaunchFailedError({
			message: secret,
			executablePath: '/browser/' + secret,
			args: ['--token=' + secret],
			failure: { _tag: 'SpawnFailed', message: secret },
			stderrTail: secret,
			hint: secret,
			cleanup: { _tag: 'Failed', error: cleanup }
		}),
		progress: { completedSteps: 1, currentUnit: { _tag: 'Idle' }, partialOutput: secret },
		cleanup: NONE_CLEANUP
	});
	const projected = projectError(command);
	expect(JSON.stringify(projected)).not.toContain(secret);
	expect(projected).toMatchObject({
		_tag: 'CommandFailed',
		cause: {
			_tag: 'LaunchFailed',
			executablePath: '/browser/[private]',
			args: ['--token=[private]'],
			failure: { _tag: 'SpawnFailed', message: '[private]' },
			stderrTail: '[private]',
			hint: '[private]',
			cleanup: { _tag: 'Failed', error: { _tag: 'CleanupFailed', message: '[private]' } }
		},
		progress: { completedSteps: 1, currentUnit: { _tag: 'Idle' }, partialOutput: '[private]' }
	});
});

test('privacy-projects-a-secret-registered-after-a-nested-error-was-stored', () => {
	const secret = 'late-secret';
	const vault = createPrivacyVault();
	const { projectError } = createTextProjector(vault, { publicText: String, publicUrl: String });
	const stored = projectError(
		new CommandFailedError({
			message: 'Command failed.',
			cause: new LaunchFailedError({
				message: 'Browser failed to launch.',
				executablePath: '/browser',
				args: ['--token=' + secret],
				failure: { _tag: 'Exited', code: 1 },
				stderrTail: 'fatal: ' + secret,
				hint: 'none',
				cleanup: NONE_CLEANUP
			}),
			progress: { completedSteps: 0, currentUnit: { _tag: 'Idle' }, partialOutput: '' },
			cleanup: NONE_CLEANUP
		})
	);
	expect(projectError(stored) === stored).toBe(true);
	vault.registerPrivate(secret);
	const again = projectError(stored);
	expect(again === stored).toBe(false);
	const { cause } = again;
	expect.assert(cause instanceof LaunchFailedError);
	expect([cause.args, cause.stderrTail]).toEqual([['--token=[private]'], 'fatal: [private]']);
});

function journal(overrides: Partial<Parameters<typeof createJournalPublisher>[0]> = {}) {
	const { privacy = createPrivacyVault(), ...rest } = overrides;
	return createJournalPublisher({ accountingMode: 'Shared', privacy, onJournal: { _tag: 'None' }, ...rest });
}

test('privacy-json-projection-keeps-own-keys-collisions-and-cycle-freezing', function () {
	const input = {
		omit: 'never project',
		first: 'discarded by collision',
		second: 'winner',
		nested: { omit: 'keep nested' },
		array: [],
		get cycle(): JsonValue {
			return input;
		}
	};
	const keys: string[] = [];
	const projected = projectFrozenJson(
		input,
		function key(original) {
			keys.push(original);
			return original === 'first' || original === 'second' ? '__proto__' : original;
		},
		(text, key, level) => level + ':' + key + ':' + text,
		{ _tag: 'Omit', key: 'omit' }
	);
	expect(keys).toEqual(['first', 'second', 'nested', 'omit', 'array', 'cycle']);
	expect(Object.getPrototypeOf(projected)).toBe(Object.prototype);
	expect(Object.hasOwn(projected, '__proto__')).toBe(true);
	expect(projected['__proto__']).toBe('Root:second:winner');
	expect(projected['cycle']).toBeNull();
	expect(projected['nested']).toEqual({ omit: 'Nested:omit:keep nested' });
	expect(Object.isFrozen(projected)).toBe(true);
	expect(Object.isFrozen(projected['nested'])).toBe(true);
	expect(Object.isFrozen(projected['array'])).toBe(true);
});

test('journal-bounded-ring-and-pre-acquire-replay', () => {
	const publisher = journal();
	const attribution = { _tag: 'Session', id: 'unused' } as const;
	for (let i = 1; i <= 1500; i++) {
		publisher.append('page_visit', { i }, attribution);
	}
	expect(publisher.listenerCount()).toBe(0);
	const received: number[] = [];
	const off = publisher.subscribe((event) => received.push(event.seq));
	const expected = Array.from({ length: 1024 }, (_, index) => index + 477);
	expect(publisher.recent().map((event) => event.seq)).toEqual(expected);
	expect(received).toEqual(expected);
	const offThrow = publisher.subscribe((event) => {
		if (event.seq === 1501) {
			throw new Error('intentional observer failure');
		}
	});
	const sibling: number[] = [];
	const offSibling = publisher.subscribe((event) => sibling.push(event.seq));
	publisher.append('settle', {}, attribution);
	expect(received).toEqual([...expected, 1501]);
	expect(sibling).toEqual(received);
	expect(publisher.recent()[0]?.seq).toBe(478);
	expect(publisher.recent().at(-1)).not.toHaveProperty('sessionId');
	expect(publisher.listenerCount()).toBe(3);

	off();
	off();
	offThrow();
	offSibling();
	publisher.append('settle', {}, attribution);
	expect(publisher.listenerCount()).toBe(0);
	expect(received).toHaveLength(1025);
	expect(sibling).toHaveLength(1025);
});

test('journal-redacts keys, nested details and child output before hooks or replay', () => {
	const vault = createPrivacyVault();
	vault.registerPrivate('secrettoken\nline2');
	const events: JournalEvent[] = [];
	const publisher = journal({
		accountingMode: 'Scoped',
		privacy: vault,
		onJournal: { _tag: 'Callback', fn: (event) => events.push(event) },
		ringCapacity: 2
	});
	const attribution = { _tag: 'Session', id: 'session-1' } as const;
	publisher.append('app_output', { text: 'line2%e2%80', boundary: 'Prefix' }, attribution);
	publisher.append('event', { nested: [{ 'secrettoken\nline2': 'secrettoken\nline2', keep: 'line2' }] }, attribution);
	expect(events).toEqual(publisher.recent());
	expect(events[0]).toMatchObject({ seq: 1, type: 'app_output', sessionId: 'session-1' });
	expect(events[0]?.details).toEqual({ text: '[private][private]' });
	expect(events[1]?.details).toEqual({ nested: [{ '[private]': '[private]', keep: 'line2' }] });
	expect(Object.isFrozen(events[0])).toBe(true);
	expect(Object.isFrozen(events[1]?.details.nested)).toBe(true);
	publisher.append('event', {}, { _tag: 'MissingSession' });
	expect(publisher.recent().map((event) => event.seq)).toEqual([2, 3]);
	expect(events[2]).not.toHaveProperty('sessionId');
});

test('journal delivers reentrant appends after replay and never delivers a replayed event twice', () => {
	const attribution = { _tag: 'Shared' } as const;
	const received: number[] = [];
	const duringHook: number[] = [];
	const publisher = journal({
		ringCapacity: 2,
		onJournal: {
			_tag: 'Callback',
			fn(event) {
				if (event.seq === 3) {
					publisher.append('nested', {}, attribution);
					publisher.subscribe((replayed) => duringHook.push(replayed.seq));
				}
			}
		}
	});
	publisher.append('first', {}, attribution);
	publisher.append('second', {}, attribution);
	const off = publisher.subscribe((event) => {
		received.push(event.seq);
		if (event.seq === 1) {
			publisher.append('from_replay', {}, attribution);
		}
	});
	expect(received).toEqual([1, 2, 3, 4]);
	expect(duringHook).toEqual([3, 4]);
	off();
	publisher.append('live', {}, attribution);
	expect(received).toEqual([1, 2, 3, 4]);
	expect(duringHook).toEqual([3, 4, 5]);
});

test('URL projection masks private prefixes before calling the host', () => {
	const vault = createPrivacyVault();
	vault.registerPrivate('reset-code?token=abc');
	vault.registerPrivate('ticket=xyz#tail');
	const host = {
		publicText: String,
		prefix: 'P:',
		publicUrl(url: string) {
			return this.prefix + url;
		}
	};
	const projector = createTextProjector(vault, host);
	for (const [path, mode, expected] of [
		['/reset-code?token=abc', 'OriginAndPath', 'https://site/[private]'],
		['/redirect?ticket=xyz#tail', 'PathAndQuery', '/redirect?[private]'],
		['/a?public=1#anchor', 'PathAndQuery', '/a?public=1']
	] as const) {
		expect(projector.projectUrl('https://site' + path, mode)).toBe('P:' + expected);
	}
	expect(projector.projectUrl('https://site/' + 'x'.repeat(3000), 'OriginAndPath').length).toBe(2050);
});

test('privacy-event-pump-nested-calls-deliver-once-in-order-and-reset-after-throw', () => {
	const delivered: string[] = [];
	const pump = createEventPump<string>((event) => {
		if (event === 'boom') {
			throw new Error('consumer failed');
		}
		delivered.push(event);
	});
	pump.batch(() => {
		pump.enqueue('a');
		pump.batch(() => pump.enqueue('b'));
		pump.enqueue('c');
	});
	pump.enqueue('d');
	expect(delivered).toEqual(['a', 'b', 'c', 'd']);
	expect(() => pump.enqueue('boom')).toThrow('consumer failed');
	pump.enqueue('e');
	expect(delivered).toEqual(['a', 'b', 'c', 'd', 'e']);
});
