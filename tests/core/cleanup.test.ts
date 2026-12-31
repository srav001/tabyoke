import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

import { Panic, Result } from 'better-result';
import { expect, test } from 'vite-plus/test';

import {
	computeBrowserTeardownBoundMs,
	createCleanupStack,
	hasUnconfirmedTermination,
	killProcessGroup
} from '../../src/core/cleanup.ts';
import type { ProcessKillOps, ProcessProbeState } from '../../src/core/cleanup.ts';
import {
	abortedError,
	attachAcquisitionCleanup,
	CleanupFailedError,
	commandFailed,
	emptyCommandProgress,
	refusedError
} from '../../src/core/errors.ts';

const STDERR_ONLY = { _tag: 'StderrOnly' } as const;

test('cleanup-lifo-and-error-collection', async () => {
	const order: string[] = [];
	const stack = createCleanupStack(STDERR_ONLY);
	stack.defer('a', function finish() {
		order.push('a');
		return Result.ok();
	});
	stack.defer('b', async function fail() {
		order.push('b');
		return Result.err(refusedError('b failed'));
	});
	stack.defer('c', function throwError() {
		order.push('c');
		throw new Error('boom');
	});
	const closed = stack.close();
	expect(stack.close()).toBe(closed);
	const result = await closed;
	expect(await stack.close()).toBe(result);
	assert(result.isErr());
	expect(result.error).toBeInstanceOf(CleanupFailedError);
	expect(result.error.failures).toMatchObject([
		{ step: 'c', kind: 'Error', error: { _tag: 'Refused', message: 'boom' } },
		{ step: 'b', kind: 'Error', error: { _tag: 'Refused', message: 'b failed' } }
	]);
	expect(order).toEqual(['c', 'b', 'a']);
});

test('cleanup-transfer-disarms-source-async-dispose', async () => {
	const order: string[] = [];
	const source = createCleanupStack(STDERR_ONLY);
	source.defer('a', () => {
		order.push('a');
		return Result.ok();
	});
	source.defer('b', () => {
		order.push('b');
		return Result.ok();
	});
	const owned = source.transfer();
	expect(() => source.defer('late', () => Result.ok())).toThrow(Panic);
	{
		await using disarmed = source;
		expect((await disarmed.close()).isOk()).toBe(true);
	}
	expect(order).toEqual([]);
	{
		await using active = owned;
		expect(active).toBe(owned);
	}
	expect(order).toEqual(['b', 'a']);
	expect((await owned.close()).isOk()).toBe(true);
});

test('cleanup-non-recursive-reporter', async function () {
	const observed = await observeChild(
		process.execPath,
		`
		import { Result } from 'better-result';
		import { createCleanupStack, reportCleanupError } from ${CLEANUP_URL};
		import { refusedError } from ${ERRORS_URL};
		const reporter = {
			_tag: 'Callback',
			fn(error) {
				console.log('callback');
				reportCleanupError(reporter, error);
				throw new Error('reporter failed');
			}
		};
		const stack = createCleanupStack(reporter);
		stack.defer('failed', () => Result.err(refusedError('finalizer failed')));
		await Promise.all([stack[Symbol.asyncDispose](), stack[Symbol.asyncDispose]()]);
		await stack[Symbol.asyncDispose]();
		if (!(await stack.close()).isErr()) process.exitCode = 1;
	`,
		'CaptureStderr'
	);
	expect(observed.exit).toEqual([0, null]);
	expect(observed.stdout).toBe('callback\n');
	expect(observed.stderr).toContain('cleanup failed: Browser cleanup failed.');
	expect(observed.stderr).toContain('onCleanupError threw: reporter failed');
});

const unconfirmed = { step: 'terminate', kind: 'ProcessTerminationUnconfirmed', error: refusedError('alive') } as const;
const nestedCleanup = new CleanupFailedError({ message: 'nested', failures: [unconfirmed] });

test('cleanup-flattens-finalizer-failures-and-keeps-unconfirmed-exit', async () => {
	const stack = createCleanupStack(STDERR_ONLY);
	stack.defer('outer', () => Result.err(nestedCleanup));
	const result = await stack.close();
	assert(result.isErr());
	expect(result.error.failures).toEqual([unconfirmed]);
	expect(hasUnconfirmedTermination(result.error)).toBe(true);
});

test('cleanup finds nested unconfirmed termination without duplicating failures', async function () {
	const cleanup = { _tag: 'Failed', error: nestedCleanup } as const;
	const primary = refusedError('primary');
	const envelopes = [
		abortedError('Shutdown', 'cancelled', cleanup),
		attachAcquisitionCleanup(primary, Result.err(cleanup.error)),
		commandFailed(primary, emptyCommandProgress(), cleanup)
	];
	const stack = createCleanupStack(STDERR_ONLY);
	for (const envelope of envelopes) {
		stack.defer(envelope._tag, () => Result.err(envelope));
		const isolated = new CleanupFailedError({
			message: 'outer',
			failures: [{ step: envelope._tag, kind: 'Error', error: envelope }]
		});
		expect(hasUnconfirmedTermination(isolated)).toBe(true);
	}
	const result = await stack.close();
	assert(result.isErr());
	expect(result.error.failures.map(({ step }) => step)).toEqual(['CommandFailed', 'AcquisitionFailed', 'Aborted']);
	for (const [index, envelope] of envelopes.reverse().entries()) {
		expect(result.error.failures[index]?.error).toBe(envelope);
	}
	expect(hasUnconfirmedTermination(result.error)).toBe(true);
});

const ALIVE = { _tag: 'Alive' } as const;
const DEAD = { _tag: 'ConfirmedDead' } as const;

function fakeClock() {
	let now = 0;
	function advance(ms: number) {
		now += ms;
	}
	const ops: ProcessKillOps = {
		signalPosixGroup() {
			throw new Error('Unexpected POSIX signal.');
		},
		async probeWindowsTree() {
			throw new Error('Unexpected Windows probe.');
		},
		async runTaskkillTree() {
			throw new Error('Unexpected taskkill.');
		},
		async sleep(ms) {
			advance(ms);
		},
		now: () => now
	};
	return { ops, advance };
}

test('cleanup-kill-posix-esrch-eperm-unconfirmed', async () => {
	const target = { _tag: 'PosixGroup', pid: 100, pgid: 100 } as const;
	const cases: readonly {
		readonly state: (now: number) => ProcessProbeState;
		readonly elapsed: number;
		readonly signals: readonly string[];
		readonly result: 'Ok' | 'Err';
	}[] = [
		{ state: (now) => (now < 100 ? ALIVE : DEAD), elapsed: 100, signals: ['SIGTERM'], result: 'Ok' },
		{ state: (now) => (now < 850 ? ALIVE : DEAD), elapsed: 850, signals: ['SIGTERM', 'SIGKILL'], result: 'Ok' },
		{
			state: (now) => (now < 800 ? ALIVE : now < 850 ? { _tag: 'PermissionDenied', detail: 'EPERM' } : DEAD),
			elapsed: 850,
			signals: ['SIGTERM', 'SIGKILL'],
			result: 'Ok'
		},
		{
			state: (now) => (now < 800 ? ALIVE : { _tag: 'PermissionDenied', detail: 'EPERM' }),
			elapsed: 3_750,
			signals: ['SIGTERM', 'SIGKILL'],
			result: 'Err'
		},
		{ state: () => ({ _tag: 'PermissionDenied', detail: 'EPERM' }), elapsed: 3_750, signals: [], result: 'Err' },
		{ state: () => ALIVE, elapsed: 3_750, signals: ['SIGTERM', 'SIGKILL'], result: 'Err' },
		{ state: () => DEAD, elapsed: 0, signals: [], result: 'Ok' }
	];
	for (const fixture of cases) {
		const { ops } = fakeClock();
		const signals: string[] = [];
		const result = await killProcessGroup(target, {
			ops: {
				...ops,
				signalPosixGroup(pgid, signal) {
					expect(pgid).toBe(100);
					if (signal !== 0) {
						signals.push(signal);
					}
					return fixture.state(ops.now());
				}
			}
		});
		expect(result.isOk() ? 'Ok' : 'Err').toBe(fixture.result);
		if (result.isErr()) {
			expect(result.error.failures).toHaveLength(1);
			expect(hasUnconfirmedTermination(result.error)).toBe(true);
		} else {
			expect(result.value).toEqual({ _tag: 'ConfirmedDead', elapsedMs: fixture.elapsed });
		}
		expect(ops.now()).toBe(fixture.elapsed);
		expect(signals).toEqual(fixture.signals);
	}
	for (const pgid of [0, 1, 0x1_0000_0000]) {
		await expect(killProcessGroup({ ...target, pgid }, { ops: fakeClock().ops })).rejects.toBeInstanceOf(Panic);
	}
	expect(computeBrowserTeardownBoundMs()).toBe(6_750);
});

test.each([0, 'SIGTERM', 'SIGKILL'] as const)(
	'cleanup verifies group exit after EPERM on %s',
	async function (deniedSignal) {
		const { ops } = fakeClock();
		const signals: (0 | 'SIGTERM' | 'SIGKILL')[] = [];
		for (const outcome of ['Exits', 'StaysDenied'] as const) {
			const start = ops.now();
			signals.length = 0;
			const end = start + (deniedSignal === 'SIGKILL' ? 30 : 10);
			const result = await killProcessGroup(
				{ _tag: 'PosixGroup', pid: 100, pgid: 100 },
				{
					graceMs: 20,
					verifyMs: 30,
					pollIntervalMs: 5,
					ops: {
						...ops,
						signalPosixGroup(pgid, signal) {
							expect(pgid).toBe(100);
							signals.push(signal);
							if (!signals.includes(deniedSignal)) {
								return ALIVE;
							}
							return outcome === 'Exits' && ops.now() >= end
								? DEAD
								: { _tag: 'PermissionDenied', detail: 'EPERM' };
						}
					}
				}
			);
			if (outcome === 'Exits') {
				expect(result.unwrap().elapsedMs).toBe(end - start);
			} else {
				assert(result.isErr());
				expect(hasUnconfirmedTermination(result.error)).toBe(true);
				expect(result.error.message).toContain('EPERM');
				expect(ops.now() - start).toBe(50);
			}
			expect(signals.filter((signal) => signal !== 0)).toEqual(
				deniedSignal === 0 ? [] : deniedSignal === 'SIGTERM' ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL']
			);
		}
	}
);

test.each(['Killed', 'NotFound', 'Failed'] as const)(
	'cleanup-kill-windows-requires-tree-proof (%s)',
	async (outcome) => {
		const { ops, advance } = fakeClock();
		const actions: string[] = [];
		const deadline = 900;
		const result = await killProcessGroup(
			{ _tag: 'WindowsTree', pid: 42 },
			{
				graceMs: 300,
				verifyMs: 600,
				ops: {
					...ops,
					async probeWindowsTree(pid, timeoutMs) {
						expect(pid).toBe(42);
						expect(timeoutMs).toBeLessThanOrEqual(Math.min(500, deadline - ops.now()));
						actions.push('probe');
						advance(timeoutMs);
						return actions.length < 3 || outcome === 'Failed' ? ALIVE : DEAD;
					},
					async runTaskkillTree(pid, timeoutMs) {
						expect(pid).toBe(42);
						expect(timeoutMs).toBe(200);
						actions.push('taskkill');
						advance(timeoutMs);
						return outcome;
					}
				}
			}
		);
		expect(actions).toEqual(['probe', 'taskkill', 'probe']);
		expect(ops.now()).toBe(deadline);
		if (outcome === 'Failed') {
			assert(result.isErr());
			expect(hasUnconfirmedTermination(result.error)).toBe(true);
		} else {
			expect(result.unwrap()).toEqual({ _tag: 'ConfirmedDead', elapsedMs: deadline });
		}
	}
);

test.each(['PosixGroup', 'WindowsTree'] as const)(
	'confirmed %s exit remains valid after timer overshoot',
	async function (_tag) {
		const { ops, advance } = fakeClock();
		const target = _tag === 'PosixGroup' ? { _tag, pid: 100, pgid: 100 } : { _tag, pid: 100 };
		const result = await killProcessGroup(target, {
			graceMs: 0,
			verifyMs: 20,
			pollIntervalMs: 20,
			ops: {
				...ops,
				signalPosixGroup: () => (ops.now() >= 20 ? DEAD : ALIVE),
				async runTaskkillTree() {
					return 'Killed';
				},
				async probeWindowsTree() {
					if (ops.now() === 0) {
						advance(1);
						return ALIVE;
					}
					advance(20);
					return DEAD;
				},
				async sleep(ms) {
					advance(ms + 1);
				}
			}
		});
		expect(result.unwrap()).toEqual({ _tag: 'ConfirmedDead', elapsedMs: 21 });
	}
);

const GRANDCHILD = `
	process.on('SIGTERM', () => {});
	console.log(process.pid);
	setInterval(() => {}, 1000);
`;
const TREE = `
	import { spawn } from 'node:child_process';
	process.on('SIGTERM', () => {});
	spawn(process.execPath, ['-e', ${JSON.stringify(GRANDCHILD)}], { stdio: ['ignore', 'inherit', 'inherit'] });
	setInterval(() => {}, 1000);
`;

test.skipIf(process.platform === 'win32')(
	'cleanup-kill-real-posix-tree-escalates-and-confirms-both-pids-dead',
	async () => {
		const root = spawn(process.execPath, ['--input-type=module', '-e', TREE], {
			detached: true,
			stdio: ['ignore', 'pipe', 'inherit']
		});
		const lines = createInterface({ input: root.stdout });
		const died = once(root, 'exit');
		const pid = root.pid;
		assert(pid !== undefined, 'Could not start the test process tree.');
		const target = { _tag: 'PosixGroup', pgid: pid, pid } as const;
		try {
			const ready = await Promise.race([once(lines, 'line'), died.then(() => [])]);
			const grandchild = Number(ready[0]);
			expect(grandchild).toBeGreaterThan(0);
			process.kill(grandchild, 0);

			const graceMs = 75;
			const verifyMs = 2_000;
			const result = (await killProcessGroup(target, { graceMs, verifyMs, pollIntervalMs: 10 })).unwrap();
			expect(await died).toEqual([null, 'SIGKILL']);
			expect(result.elapsedMs).toBeGreaterThanOrEqual(graceMs);
			expect(result.elapsedMs).toBeLessThanOrEqual(graceMs + verifyMs);
			for (const deadPid of [pid, grandchild, -pid]) {
				expect(() => process.kill(deadPid, 0)).toThrow('ESRCH');
			}
		} finally {
			lines.close();
			await killProcessGroup(target, { graceMs: 0 });
		}
	}
);

test.skipIf(process.platform === 'win32')('cleanup-kill-already-dead-posix-group', async () => {
	const child = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
	const pid = child.pid;
	assert(pid !== undefined, 'Could not start the test process.');
	expect(await once(child, 'exit')).toEqual([0, null]);
	const result = await killProcessGroup({ _tag: 'PosixGroup', pgid: pid, pid });
	expect(result.unwrap()._tag).toBe('ConfirmedDead');
});

test.skipIf(process.platform === 'win32')(
	'cleanup confirms 200 real POSIX groups while children exit',
	async function () {
		for (let cycle = 0; cycle < 200; cycle++) {
			const child = spawn('/bin/sh', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' });
			const exited = once(child, 'exit');
			const pid = child.pid;
			assert(pid !== undefined, 'Could not start the test process.');
			const target = { _tag: 'PosixGroup', pid, pgid: pid } as const;
			const killed = await killProcessGroup(target, { graceMs: 0, pollIntervalMs: 1 });
			await exited;
			expect(killed.unwrap()._tag).toBe('ConfirmedDead');
			expect(() => process.kill(-pid, 0)).toThrow('ESRCH');
		}
	},
	15_000
);

const CLEANUP_URL = JSON.stringify(new URL('../../src/core/cleanup.ts', import.meta.url).href);
const SIGNAL_URL = JSON.stringify(new URL('../../src/core/signal.ts', import.meta.url).href);
const ERRORS_URL = JSON.stringify(new URL('../../src/core/errors.ts', import.meta.url).href);

async function observeChild(executable: string, source: string, stderrMode: 'CloseStderr' | 'CaptureStderr') {
	const child = spawn(executable, ['-e', source], { stdio: ['pipe', 'pipe', 'pipe'] });
	const closed = once(child, 'close');
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
	if (stderrMode === 'CaptureStderr') {
		child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
	} else {
		child.stderr.destroy();
	}
	child.stdin.end();
	return { exit: await closed, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
}

const NO_STDERR = `
	import { writeSync } from 'node:fs';
	import { invokeObserver } from ${SIGNAL_URL};
	process.stdin.once('end', () => {
		try {
			writeSync(2, 'probe');
			process.exitCode = 2;
		} catch (error) {
			if (error.code !== 'EPIPE' && error.code !== 'EBADF') throw error;
		}
		invokeObserver('closed-stderr', () => { throw new Error('observer failure'); }, undefined);
	});
	process.stdin.resume();
`;

const bun = spawnSync('bun', ['--version'], { stdio: 'ignore' });

for (const { runtime, executable, available } of [
	{ runtime: 'Node', executable: process.execPath, available: true },
	{ runtime: 'Bun', executable: 'bun', available: bun.status === 0 }
]) {
	test.skipIf(!available)(`cleanup-closed-stderr-does-not-crash-${runtime}`, async () => {
		expect((await observeChild(executable, NO_STDERR, 'CloseStderr')).exit).toEqual([0, null]);
	});
}
