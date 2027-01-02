import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import type { MakeDirectoryOptions } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { Result } from 'better-result';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vite-plus/test';

import { computeBrowserTeardownBoundMs, defaultProcessKillOps } from '../../src/core/cleanup.ts';
import type { ProcessKillOps } from '../../src/core/cleanup.ts';
import { validateConnectionConfig } from '../../src/core/config.ts';
import type { ConnectionConfig } from '../../src/core/config.ts';
import { LEASE_RETIRE_TIMEOUT_MS } from '../../src/core/constants.ts';
import type { AcquiredBrowser, BrowserDriver, DriverBindingState } from '../../src/core/driver.ts';
import { CleanupFailedError, refusedError } from '../../src/core/errors.ts';
import type { AcquireError, DriverError } from '../../src/core/errors.ts';
import { isString } from '../../src/core/guards.ts';
import {
	acquireBrowserSession,
	acquireProfileLease,
	createStderrDrain,
	MOCK_KEYCHAIN_ARGS
} from '../../src/core/launcher.ts';
import type { AcquireBrowserParams, DirectCdpDriverOptions } from '../../src/core/launcher.ts';
import { createJournalPublisher, createPrivacyVault } from '../../src/core/privacy.ts';
import { fixturePolicy } from '../fixtures/core.ts';

function playwrightBrowser(prefix: string, binary: string): string {
	const cache = join(homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'ms-playwright');
	const newest = readdirSync(cache)
		.filter((name) => name.startsWith(prefix))
		.sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]))
		.at(-1);
	return join(cache, String(newest), binary);
}

const SHELL =
	process.env.BW_CHROMIUM_PATH ??
	playwrightBrowser(
		'chromium_headless_shell-',
		process.platform === 'darwin'
			? 'chrome-headless-shell-mac-arm64/chrome-headless-shell'
			: 'chrome-headless-shell-linux64/chrome-headless-shell'
	);

const NODE_ARGS = process.versions.bun === undefined ? ['--input-type=module'] : ['--no-env-file'];

let workspace = '';

beforeAll(async () => {
	workspace = await mkdtemp(join(tmpdir(), 'bw-launcher-test-'));
	vi.stubEnv('XDG_DATA_HOME', join(workspace, 'data'));
});

const teardown: (() => Promise<void>)[] = [];

afterAll(async () => {
	vi.unstubAllEnvs();
	await Promise.all(teardown.map((stop) => stop()));
	await rm(workspace, { recursive: true, force: true });
});

interface Row {
	readonly pid: number;
	readonly pgid: number;
	readonly command: string;
}

function processes(): Row[] {
	return execFileSync('ps', ['-ax', '-o', 'pid=,pgid=,command='], { encoding: 'utf8', maxBuffer: 1 << 24 })
		.split('\n')
		.flatMap((line) => {
			const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
			return match ? [{ pid: Number(match[1]), pgid: Number(match[2]), command: String(match[3]) }] : [];
		});
}

function groupMembers(pgid: number): number {
	return processes().reduce((total, row) => total + (row.pgid === pgid ? 1 : 0), 0);
}

interface DriverLog {
	readonly options: DirectCdpDriverOptions[];
	closes: number;
}

const STUB_DRIVER: BrowserDriver = {
	capabilities: {
		operations: { steps: new Set(), reads: new Set(), bridge: new Set() },
		uploadTransport: { _tag: 'Unsupported' },
		permissionWrites: 'Denied',
		storageWrites: 'Denied'
	},
	bindingAuthority: { status: () => 'Active', verify: () => Result.ok() },
	tabs: { _tag: 'Unsupported' },
	tabReplacement: { _tag: 'Unsupported' },
	downloads: { _tag: 'Unsupported' },
	subscribeSelection: () => () => {},
	subscribeDiagnostics: () => () => {},
	subscribeCursor: () => () => {},
	close: async () => Result.ok()
};

function fakeDriver(
	log: DriverLog,
	onClose: () => Result<void, AcquireError> | Promise<Result<void, AcquireError>> = () => Result.ok()
) {
	return async function createDriver(options: DirectCdpDriverOptions): Promise<Result<BrowserDriver, DriverError>> {
		log.options.push(options);
		options.cleanupStack.defer('close fake driver', () => {
			log.closes++;
			return onClose();
		});
		const url = options.initialAddress._tag === 'Restore' ? options.initialAddress.url : 'about:blank';
		const created = await options.connection.send({
			route: { _tag: 'Browser' },
			method: 'Target.createTarget',
			params: { url },
			cancel: { _tag: 'None' }
		});
		return created.map(() => STUB_DRIVER);
	};
}

function driverLog(): DriverLog {
	return { options: [], closes: 0 };
}

function launchConfig(
	extra: {
		executablePath?: string;
		profile?: { _tag: 'Temporary' } | { _tag: 'Persistent'; name: string };
		startupTimeoutMs?: number;
		args?: readonly string[];
		headless?: { flag: string; args: readonly string[] };
	} = {}
): ConnectionConfig {
	return validateConnectionConfig({
		_tag: 'Launch',
		executablePath: SHELL,
		args: ['--user-data-dir={profileDir}', '--no-first-run', ...MOCK_KEYCHAIN_ARGS],
		...extra
	}).unwrap();
}

function params(
	connection: ConnectionConfig,
	log: DriverLog,
	extra: Partial<AcquireBrowserParams> = {}
): AcquireBrowserParams {
	const privacy = createPrivacyVault();
	return {
		connection,
		signal: new AbortController().signal,
		policy: fixturePolicy(),
		privacy,
		journal: createJournalPublisher({ accountingMode: 'Shared', privacy, onJournal: { _tag: 'None' } }),
		appTarget: {
			current: () => ({ _tag: 'StaticWeb' }),
			publicUrl: (url) => url,
			publicText: (text) => text,
			subscribe: () => () => {},
			retarget: async () => Result.err(refusedError('No app target.'))
		},
		sourceRevision: () => 0,
		steering: () => 'agent',
		cursorPacing: 'None',
		killOps: defaultProcessKillOps(),
		createDriver: fakeDriver(log),
		...extra
	};
}

function profileDirOf(options: DirectCdpDriverOptions | undefined): string {
	if (options?.mode._tag !== 'Launched') {
		throw new Error('Expected a launched driver.');
	}
	return dirname(options.mode.downloadsDir);
}

function rowsUsing(path: string): Row[] {
	return processes().filter((row) => row.command.includes(path));
}

function browserGroup(path: string): number {
	const row = rowsUsing(path).find((candidate) => candidate.pid === candidate.pgid);
	if (row === undefined) {
		throw new Error(`No browser group leader uses ${path}.`);
	}
	return row.pgid;
}

async function expectOk(input: AcquireBrowserParams): Promise<AcquiredBrowser> {
	const acquired = await acquireBrowserSession(input);
	if (acquired.isErr()) {
		throw new Error(`${acquired.error.message} ${JSON.stringify(acquired.error)}`);
	}
	const browser = acquired.value;
	teardown.push(async () => {
		await browser.close();
	});
	return browser;
}

async function script(name: string, body: string): Promise<string> {
	const path = join(workspace, name);
	await writeFile(path, `#!/bin/sh\n${body}\n`);
	await chmod(path, 0o755);
	return path;
}

function profileDir(name: string): string {
	return join(workspace, 'data', 'tabyoke', 'profiles', name);
}

function lockPath(name: string): string {
	return join(profileDir(name), '.bh-lock.json');
}

async function serve(handler: RequestListener) {
	const server = createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (address === null || isString(address)) {
		throw new Error('Expected a TCP listener.');
	}
	return {
		url: `http://127.0.0.1:${address.port}`,
		close: () =>
			new Promise((resolve) => {
				server.closeAllConnections();
				server.close(resolve);
			})
	};
}

function replacer(browser: AcquiredBrowser) {
	if (browser.replacement._tag !== 'Available') {
		throw new Error('Expected replacement support.');
	}
	return browser.replacement.replacer;
}

describe('launch', () => {
	test.each([
		{ profile: { _tag: 'Temporary' }, flags: ['--use-mock-keychain', '--password-store=basic'] },
		{ profile: { _tag: 'Persistent', name: 'kept' }, flags: [] }
	] as const)('the $profile._tag profile decides the keychain flags', async ({ profile, flags }) => {
		const executablePath = await script(`argv-${profile._tag}`, 'exit 3');
		const config = launchConfig({ executablePath, profile, args: ['--user-data-dir={profileDir}'] });
		const acquired = await acquireBrowserSession(params(config, driverLog()));
		const args =
			acquired.isErr() && acquired.error._tag === 'LaunchFailed' ? acquired.error.args : ['not launched'];
		const passed = args.filter((arg) => /keychain$|^--password-store/.test(arg));
		console.log(`${profile._tag} profile keychain flags: ${passed.length}`);
		expect(passed).toEqual(flags);
	});

	test.each(['downloads', 'profile'] as const)(
		'a failed %s directory leaves no session directory behind',
		async (failing) => {
			const made: string[] = [];
			async function fillingDisk(path: string, options: MakeDirectoryOptions) {
				made.push(path);
				if (path.endsWith(failing)) {
					throw new Error('injected ENOSPC');
				}
				return mkdir(path, options);
			}
			const leased = await acquireProfileLease(
				{ _tag: 'Temporary' },
				defaultProcessKillOps(),
				new AbortController().signal,
				fillingDisk
			);
			expect(leased.isErr() && leased.error.message).toContain(
				'Cannot create the browser session directory: injected ENOSPC'
			);
			const root = dirname(String(made.at(-1)));
			expect(root).toContain('tabyoke-');
			const leftover = existsSync(root) ? 1 : 0;
			await rm(root, { recursive: true, force: true });
			console.log(`${failing} mkdir failed: ${leftover} leftover session directories`);
			expect(leftover).toBe(0);
		}
	);

	test('a temporary launch leaves 0 processes and removes its session directory', async () => {
		const log = driverLog();
		const started = performance.now();
		const browser = await expectOk(params(launchConfig(), log));
		const launchMs = performance.now() - started;
		const root = profileDirOf(log.options[0]);
		const pgid = browserGroup(root);
		const before = groupMembers(pgid);
		expect(before).toBeGreaterThan(0);
		expect(browser.ownership).toEqual({ _tag: 'Launched', profile: 'Temporary', display: 'Headless' });
		expect(browser.replacement._tag).toBe('Unavailable');
		const closing = performance.now();
		const [first, second] = [browser.close(), browser.close()];
		expect(second).toBe(first);
		expect((await first).isOk()).toBe(true);
		console.log(
			`shell: launch->ready ${launchMs.toFixed(0)} ms, close ${(performance.now() - closing).toFixed(0)} ms, processes ${before} -> ${groupMembers(pgid)}`
		);
		expect(groupMembers(pgid)).toBe(0);
		expect(rowsUsing(root)).toHaveLength(0);
		expect(existsSync(root)).toBe(false);
		expect(log.closes).toBe(1);
		expect(browser.binding.current()._tag).toBe('Terminated');
	});

	test('an externally killed browser terminates the binding and still releases everything', async () => {
		const log = driverLog();
		const browser = await expectOk(params(launchConfig(), log));
		const root = profileDirOf(log.options[0]);
		const lost = Promise.withResolvers<DriverBindingState>();
		browser.binding.subscribe((state) => {
			if (state._tag === 'Terminated') {
				lost.resolve(state);
			}
		});
		process.kill(-browserGroup(root), 'SIGKILL');
		expect((await lost.promise)._tag).toBe('Terminated');
		expect((await browser.close()).isOk()).toBe(true);
		expect(existsSync(root)).toBe(false);
	});

	test('launch failures report a typed cause and leave 0 processes', async () => {
		const log = driverLog();
		const missing = await acquireBrowserSession(params(launchConfig({ executablePath: '/nope/chrome' }), log));
		const exiting = await script('exits', 'echo "boom" >&2; exit 3');
		const exited = await acquireBrowserSession(params(launchConfig({ executablePath: exiting }), log));
		const hanging = await script('hangs', 'sleep 30');
		const started = performance.now();
		const timedOut = await acquireBrowserSession(
			params(launchConfig({ executablePath: hanging, startupTimeoutMs: 1_000 }), log)
		);
		const timeoutMs = performance.now() - started;
		const abort = new AbortController();
		setTimeout(() => abort.abort('stop'), 200);
		const aborted = await acquireBrowserSession(
			params(launchConfig({ executablePath: hanging }), log, { signal: abort.signal })
		);
		const failures = [missing, exited, timedOut].map((result) =>
			result.isErr() && result.error._tag === 'LaunchFailed' ? result.error.failure._tag : 'Other'
		);
		expect(failures).toEqual(['SpawnFailed', 'Exited', 'TimedOut']);
		expect(exited.isErr() && exited.error._tag === 'LaunchFailed' && exited.error.stderrTail).toContain('boom');
		expect(aborted.isErr() && aborted.error._tag).toBe('Aborted');
		expect(timeoutMs).toBeLessThan(3_000);
		expect(rowsUsing(workspace)).toHaveLength(0);
		expect(log.options).toHaveLength(0);
		console.log(`failures: ${failures.join(', ')}, Aborted; timeout settled in ${timeoutMs.toFixed(0)} ms`);
	}, 20_000);

	test('a failing driver surfaces its cause after full teardown', async () => {
		const log = driverLog();
		const failed = await acquireBrowserSession(
			params(launchConfig(), log, {
				createDriver: async (options) => {
					log.options.push(options);
					return Result.err(refusedError('driver refused'));
				}
			})
		);
		expect(failed.isErr() && failed.error.message).toContain('driver refused');
		const root = profileDirOf(log.options[0]);
		expect(rowsUsing(root)).toHaveLength(0);
		expect(existsSync(root)).toBe(false);
	});
});

describe('profile lock', () => {
	test('excludes competing launchers in this and another process until released', async () => {
		const log = driverLog();
		const connection = launchConfig({ profile: { _tag: 'Persistent', name: 'shared' } });
		const attempts = await Promise.all(
			Array.from({ length: 5 }, () => acquireBrowserSession(params(connection, log)))
		);
		const winners = attempts.filter((result) => result.isOk());
		for (const winner of winners) {
			teardown.push(async () => {
				await winner.unwrap().close();
			});
		}
		expect(winners).toHaveLength(1);
		expect(attempts.filter((result) => result.isErr() && result.error._tag === 'ConfigError')).toHaveLength(4);
		expect(JSON.parse(await readFile(lockPath('shared'), 'utf8'))).toMatchObject({
			_tag: 'Running',
			holderPid: process.pid
		});

		const module = fileURLToPath(new URL('../../src/core/launcher.ts', import.meta.url));
		const competitor = execFileSync(
			process.execPath,
			[
				...NODE_ARGS,
				'-e',
				`const { acquireProfileLease } = await import(${JSON.stringify(module)});
				const { signal } = new AbortController();
				const leased = await acquireProfileLease({ _tag: 'Persistent', name: 'shared' }, {}, signal);
				console.log(leased.isErr() ? leased.error.message : 'ACQUIRED');`
			],
			{ encoding: 'utf8', env: process.env }
		);
		expect(competitor).toContain(`held by process ${process.pid}`);

		const profile = profileDir('shared');
		expect((await winners[0]!.unwrap().close()).isOk()).toBe(true);
		expect(existsSync(lockPath('shared'))).toBe(false);
		expect(existsSync(profile)).toBe(true);
		expect(rowsUsing(profile)).toHaveLength(0);
		const next = await expectOk(params(connection, log));
		expect((await next.close()).isOk()).toBe(true);
		console.log('lock: 1/5 concurrent launches won, other-process competitor refused, profile kept');
	}, 30_000);

	test('reclaims only a record whose holder and browser are proven gone', async () => {
		const dead = spawn('true');
		await new Promise((resolve) => dead.once('exit', resolve));
		const orphan = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
		teardown.push(async () => {
			orphan.kill('SIGKILL');
		});
		const directory = profileDir('stale');
		await mkdir(directory, { recursive: true });
		const connection = launchConfig({ profile: { _tag: 'Persistent', name: 'stale' } });
		async function attempt(record: Record<string, string | number | undefined>) {
			await writeFile(lockPath('stale'), JSON.stringify({ version: 1, leaseId: 'old', ...record }));
			const acquired = await acquireBrowserSession(params(connection, driverLog()));
			if (acquired.isOk()) {
				await acquired.value.close();
			}
			return acquired.isOk() ? 'reclaimed' : 'refused';
		}
		const holderPid = dead.pid;
		const outcomes = [
			await attempt({ _tag: 'Replacing', holderPid: process.ppid }),
			await attempt({ _tag: 'Spawning', holderPid }),
			await attempt({ _tag: 'Running', holderPid, childPgid: orphan.pid }),
			await attempt({ _tag: 'Retiring', holderPid, childPgid: orphan.pid }),
			await attempt({ _tag: 'Running', holderPid: 'x' }),
			await attempt({ _tag: 'Replacing', holderPid }),
			await attempt({ _tag: 'Running', holderPid, childPgid: holderPid })
		];
		expect(outcomes).toEqual(['refused', 'refused', 'refused', 'refused', 'refused', 'reclaimed', 'reclaimed']);
		await writeFile(join(directory, '.bh-reclaim.lock'), String(holderPid));
		const started = performance.now();
		const blocked = await acquireBrowserSession(params(connection, driverLog()));
		expect(blocked.isErr() && blocked.error._tag).toBe('ConfigError');
		expect(performance.now() - started).toBeGreaterThanOrEqual(2_000);
		expect(existsSync(join(directory, '.bh-reclaim.lock'))).toBe(true);
		orphan.kill('SIGKILL');
	}, 30_000);

	test('unconfirmed exit retains the lock and session directory', async () => {
		const real = defaultProcessKillOps();
		const stubborn: ProcessKillOps = {
			...real,
			signalPosixGroup(pgid, signal) {
				real.signalPosixGroup(pgid, signal);
				return { _tag: 'Alive' };
			}
		};
		const log = driverLog();
		const connection = launchConfig({ profile: { _tag: 'Persistent', name: 'retained' } });
		const browser = await expectOk(params(connection, log, { killOps: stubborn }));
		const root = profileDirOf(log.options[0]);
		const started = performance.now();
		const closed = await browser.close();
		const elapsed = performance.now() - started;
		expect(closed.isErr() && closed.error.failures.map((failure) => failure.kind)).toEqual([
			'ProcessTerminationUnconfirmed',
			'ProcessTerminationUnconfirmed'
		]);
		expect(existsSync(lockPath('retained'))).toBe(true);
		expect(existsSync(root)).toBe(true);
		expect(elapsed).toBeLessThan(computeBrowserTeardownBoundMs() + 100);
		console.log(`unconfirmed exit: retained lock + session dir, close ${elapsed.toFixed(0)} ms`);
		await rm(root, { recursive: true, force: true });
	}, 30_000);
});

describe('replacement', () => {
	function persistent(name: string) {
		return launchConfig({ profile: { _tag: 'Persistent', name } });
	}

	function request(signal = new AbortController().signal) {
		return { targetMode: 'Headless', targetUrl: 'data:text/html,kept', signal } as const;
	}

	test('retires the old child under the held lock and installs the new one', async () => {
		const log = driverLog();
		const input = params(persistent('swap'), log);
		const browser = await expectOk(input);
		const oldGroup = browserGroup(profileDir('swap'));
		const states: string[] = [];
		browser.binding.subscribe((state) =>
			states.push(state._tag === 'Live' || state._tag === 'Replacing' ? state._tag + state.childId : state._tag)
		);
		const started = performance.now();
		const pending = replacer(browser).replaceChild(request());
		const competitor = await acquireBrowserSession(params(persistent('swap'), driverLog()));
		expect(competitor.isErr() && competitor.error._tag).toBe('ConfigError');
		expect((await pending.settled).isOk()).toBe(true);
		const relaunchMs = performance.now() - started;
		expect(states).toEqual(['Live1', 'Replacing1', 'Live2']);
		expect(groupMembers(oldGroup)).toBe(0);
		expect(log.options[1]?.initialAddress).toEqual({ _tag: 'Restore', url: 'data:text/html,kept' });
		expect(log.options[1]?.steering).toBe(input.steering);
		const newGroup = browserGroup(profileDir('swap'));
		expect((await browser.close()).isOk()).toBe(true);
		expect(groupMembers(newGroup)).toBe(0);
		expect(log.closes).toBe(2);
		expect(existsSync(lockPath('swap'))).toBe(false);
		console.log(`relaunch ${relaunchMs.toFixed(0)} ms, states ${states.join(' -> ')}, driver closes 2/2`);
	}, 30_000);

	test.each(['close', 'retire', 'abort'] as const)(
		'%s at each relaunch boundary orphans nothing',
		async (stop) => {
			const boundaries = [0, 20, 60, 120, 250];
			for (const delay of boundaries) {
				const name = `${stop}-${delay}`;
				const log = driverLog();
				const browser = await expectOk(params(persistent(name), log));
				const abort = new AbortController();
				const pending = replacer(browser).replaceChild(request(abort.signal));
				await sleep(delay);
				if (stop === 'retire') {
					expect((await pending.retire()).isOk()).toBe(true);
				} else if (stop === 'abort') {
					abort.abort('stop');
				} else {
					expect((await browser.close()).isOk()).toBe(true);
				}
				await pending.settled;
				expect((await browser.close()).isOk()).toBe(true);
				expect(browser.binding.current()._tag).toBe('Terminated');
				expect(rowsUsing(profileDir(name))).toHaveLength(0);
				expect(existsSync(lockPath(name))).toBe(false);
				expect(log.closes).toBe(log.options.length);
			}
			console.log(`${stop}: ${boundaries.length}/${boundaries.length} boundaries, 0 orphans, lock released`);
		},
		60_000
	);

	test.each(['close', 'relaunch'] as const)(
		'a browser that misses its graceful exit is killed and %s succeeds',
		async (action) => {
			const name = `stalled-${action}`;
			const log = driverLog();
			const input = params(persistent(name), log);
			const browser = await expectOk(input);
			const group = browserGroup(profileDir(name));
			process.kill(-group, 'SIGSTOP');
			const done =
				action === 'close' ? await browser.close() : await replacer(browser).replaceChild(request()).settled;
			expect(done.isErr() ? done.error.message : 'Ok').toBe('Ok');
			expect(groupMembers(group)).toBe(0);
			expect(input.journal.recent().map(({ type, details }) => [type, details.reply])).toEqual([
				['browser_graceful_exit_missed', 'TimedOut']
			]);
			expect((await browser.close()).isOk()).toBe(true);
			expect(existsSync(lockPath(name))).toBe(false);
			expect(existsSync(profileDirOf(log.options[0]))).toBe(false);
		},
		30_000
	);

	test.each([
		{
			reply: 'closes its pipe',
			onClose: 'readSync(3, chunk); closeSync(3); closeSync(4);',
			failures: 0,
			events: [['browser_graceful_exit_missed', 'Closed']]
		},
		{ reply: 'refuses to close', onClose: 'answer({ error: { code: -32000 } });', failures: 1, events: [] }
	])(
		'a browser that $reply and exits slowly is killed, with $failures close failures',
		async ({ onClose, failures, events }) => {
			const name = `slow-exit-${failures}`;
			const browserSource = [
				'const { closeSync, readSync, writeSync } = require("node:fs");',
				'const chunk = Buffer.alloc(4096);',
				'const request = () => JSON.parse(chunk.toString("utf8", 0, readSync(3, chunk) - 1));',
				'const answer = (reply) => writeSync(4, JSON.stringify({ id: request().id, ...reply }) + "\\0");',
				'answer({ result: {} });',
				onClose,
				'setTimeout(() => {}, 30_000);'
			].join(' ');
			const executablePath = await script(name, `exec '${process.execPath}' -e '${browserSource}' -- "$@"`);
			const connection = launchConfig({ executablePath, profile: { _tag: 'Persistent', name } });
			const input = params(connection, driverLog(), {
				createDriver: () => Promise.resolve(Result.ok(STUB_DRIVER))
			});
			const browser = await expectOk(input);
			const group = browserGroup(profileDir(name));
			const closed = await browser.close();
			expect(closed.isErr() ? closed.error.failures : []).toHaveLength(failures);
			expect(groupMembers(group)).toBe(0);
			expect(input.journal.recent().map(({ type, details }) => [type, details.reply])).toEqual(events);
			expect(existsSync(lockPath(name))).toBe(false);
		},
		30_000
	);

	test('an old-child cleanup failure fails the relaunch without starting a new browser', async () => {
		const log = driverLog();
		const browser = await expectOk(
			params(persistent('dirty'), log, {
				createDriver: fakeDriver(log, () => Result.err(refusedError('driver cleanup failed')))
			})
		);
		const settled = await replacer(browser).replaceChild(request()).settled;
		expect(settled.isErr() && settled.error._tag === 'CleanupFailed' && settled.error.failures).toHaveLength(1);
		expect(log.options).toHaveLength(1);
		const closed = await browser.close();
		expect(closed.isErr() && closed.error.failures).toHaveLength(1);
		expect(existsSync(lockPath('dirty'))).toBe(false);
	}, 30_000);
});

describe('attach', () => {
	async function externalBrowser() {
		const directory = await mkdtemp(join(workspace, 'external-'));
		const args = [`--user-data-dir=${directory}`, '--remote-debugging-port=0', '--headless', ...MOCK_KEYCHAIN_ARGS];
		const child = spawn(SHELL, args, { stdio: 'ignore', detached: true });
		const portFile = join(directory, 'DevToolsActivePort');
		while (!existsSync(portFile) || (await readFile(portFile, 'utf8')).split('\n').length < 2) {
			await sleep(20);
		}
		const [port, path] = (await readFile(portFile, 'utf8')).split('\n');
		// EDGE_CASE: Chromium's renderers can outlive the group leader.
		async function stop() {
			const exited =
				child.exitCode === null && child.signalCode === null
					? new Promise((resolve) => child.once('exit', resolve))
					: Promise.resolve();
			Result.try(() => process.kill(-child.pid!, 'SIGKILL'));
			await exited;
		}
		teardown.push(stop);
		return {
			directory,
			child,
			http: `http://127.0.0.1:${port}`,
			ws: `ws://127.0.0.1:${port}${path}`,
			stop
		};
	}

	function attach(endpoint: string) {
		return validateConnectionConfig({ _tag: 'Attach', endpoint }).unwrap();
	}

	test('attach and consent attach disconnect without closing the browser', async () => {
		const external = await externalBrowser();
		const connections = [
			attach(external.http),
			attach(external.ws),
			validateConnectionConfig({
				_tag: 'ConsentAttach',
				experimental: true,
				userDataDir: external.directory
			}).unwrap()
		];
		const kinds: string[] = [];
		for (const connection of connections) {
			const log = driverLog();
			const browser = await expectOk(params(connection, log));
			kinds.push(browser.ownership._tag === 'Attached' ? browser.ownership.kind : browser.ownership._tag);
			expect((await browser.close()).isOk()).toBe(true);
			expect(log.closes).toBe(1);
			expect(external.child.exitCode).toBeNull();
			expect(external.child.signalCode).toBeNull();
		}
		expect(kinds).toEqual(['Direct', 'Direct', 'Consent']);
		await external.stop();
	}, 30_000);

	test('discovery follows 5 redirects, rejects the 6th and fences non-loopback and non-WebSocket URLs', async () => {
		const external = await externalBrowser();
		const queries: string[] = [];
		const server = await serve((request, response) => {
			const url = new URL(String(request.url), 'http://x');
			const hops = Number(url.searchParams.get('hops') ?? 0);
			const mode = url.searchParams.get('mode');
			queries.push(url.search);
			if (hops > 0) {
				response.writeHead(302, { location: `/json/version?mode=${mode}&hops=${hops - 1}` }).end();
			} else if (mode === 'lan') {
				response.writeHead(302, { location: 'http://10.0.0.1:9/json/version' }).end();
			} else if (mode === 'junk') {
				response.end('not json');
			} else {
				const debuggerUrl = { ok: external.ws, http: external.http, lanws: 'ws://10.0.0.1:9/x' }[String(mode)];
				response.end(JSON.stringify({ webSocketDebuggerUrl: debuggerUrl }));
			}
		});
		async function outcome(query: string) {
			const acquired = await acquireBrowserSession(params(attach(`${server.url}/?${query}`), driverLog()));
			if (acquired.isOk()) {
				await acquired.value.close();
				return 'Ok';
			}
			return acquired.error._tag;
		}
		const outcomes = [
			await outcome('mode=ok&hops=5'),
			await outcome('mode=ok&hops=6'),
			await outcome('mode=lan'),
			await outcome('mode=junk'),
			await outcome('mode=http'),
			await outcome('mode=lanws')
		];
		expect(outcomes).toEqual([
			'Ok',
			'ConnectionFailed',
			'ConfigError',
			'ConnectionFailed',
			'ConnectionFailed',
			'ConfigError'
		]);
		expect(queries[0]).toBe('?mode=ok&hops=5');
		await server.close();
		await external.stop();
	}, 30_000);

	test('a driver error near the connect deadline keeps its cause through a slow cleanup', async () => {
		const external = await externalBrowser();
		const connection = validateConnectionConfig({
			_tag: 'ConsentAttach',
			experimental: true,
			userDataDir: external.directory,
			consentTimeoutMs: 1_000
		}).unwrap();
		const started = performance.now();
		const acquired = await acquireBrowserSession(
			params(connection, driverLog(), {
				createDriver: async (options) => {
					options.cleanupStack.defer('slow cleanup', async () => {
						await sleep(300);
						return Result.ok();
					});
					await sleep(880 - (performance.now() - started));
					return Result.err(refusedError('specific attach error'));
				}
			})
		);
		const elapsed = performance.now() - started;
		const message = acquired.isErr() ? acquired.error.message : 'Ok';
		console.log(`attach driver error at 880 of 1,000 ms, 300 ms cleanup: "${message}" in ${elapsed.toFixed(0)} ms`);
		expect(message).toBe('specific attach error');
		await external.stop();
	}, 30_000);

	test('aborting during discovery, and a missing consent port file, are typed', async () => {
		const server = await serve(() => {});
		const abort = new AbortController();
		setTimeout(() => abort.abort('stop'), 50);
		const aborted = await acquireBrowserSession(params(attach(server.url), driverLog(), { signal: abort.signal }));
		expect(aborted.isErr() && aborted.error._tag).toBe('Aborted');
		const missing = await acquireBrowserSession(
			params(
				validateConnectionConfig({
					_tag: 'ConsentAttach',
					experimental: true,
					userDataDir: workspace
				}).unwrap(),
				driverLog()
			)
		);
		expect(missing.isErr() && missing.error._tag === 'ConnectionFailed' && missing.error.hint).toContain(
			'chrome://inspect'
		);
		void server.close();
	});
});

test('stderr tail stays within 8,192 bytes and never leaks a split secret', async () => {
	const privacy = createPrivacyVault();
	const secret = 'hunter2-SECRET-value-0123456789';
	privacy.registerPrivate(secret);
	let checked = 0;
	for (let offset = 0; offset <= secret.length; offset++) {
		const stream = new PassThrough();
		const drain = createStderrDrain(stream, privacy);
		stream.write('é'.repeat(3_000) + secret.slice(0, 7));
		stream.write(secret.slice(7));
		stream.end('x'.repeat(8_192 - offset));
		await drain.stop(500);
		const tail = drain.tail();
		expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(8_192);
		expect(tail).not.toContain(secret.slice(-6));
		checked++;
	}
	const open = new PassThrough();
	const drain = createStderrDrain(open, privacy);
	open.write(`boot ${secret.slice(0, 12)}`);
	await sleep(10);
	expect(drain.tail()).toBe('boot [private]');
	open.destroy();
	console.log(`stderr: ${checked} clip offsets, 0 leaks`);
});

describe('cancellation and failure paths', () => {
	async function countingShell(name: string): Promise<{ path: string; spawns: () => number }> {
		const count = join(workspace, `${name}.spawns`);
		await writeFile(count, '');
		return {
			path: await script(name, `echo x >> '${count}'\nexec '${SHELL}' "$@"`),
			spawns: () => readFileSync(count, 'utf8').split('\n').length - 1
		};
	}

	test.each(['abort', 'close'] as const)(
		'%s during old-child retirement spawns 0 new browsers',
		async (stop) => {
			const shell = await countingShell(`retire-${stop}`);
			const profile = { _tag: 'Persistent', name: `retiring-${stop}` } as const;
			const browser = await expectOk(params(launchConfig({ executablePath: shell.path, profile }), driverLog()));
			const abort = new AbortController();
			const pending = replacer(browser).replaceChild({
				targetMode: 'Headless',
				targetUrl: 'about:blank',
				signal: abort.signal
			});
			if (stop === 'abort') {
				abort.abort('stop');
			} else {
				expect((await browser.close()).isOk()).toBe(true);
			}
			await pending.settled;
			expect((await browser.close()).isOk()).toBe(true);
			console.log(`${stop} during retirement: ${shell.spawns() - 1} extra spawns`);
			expect(shell.spawns()).toBe(1);
		},
		30_000
	);

	test('abort during the profile lock wait returns Aborted at once with 0 spawns', async () => {
		const shell = await countingShell('locked');
		await mkdir(profileDir('locked'), { recursive: true });
		await writeFile(join(profileDir('locked'), '.bh-reclaim.lock'), '999999');
		const abort = new AbortController();
		setTimeout(() => abort.abort('stop'), 50);
		const started = performance.now();
		const profile = { _tag: 'Persistent', name: 'locked' } as const;
		const acquired = await acquireBrowserSession(
			params(launchConfig({ executablePath: shell.path, profile }), driverLog(), { signal: abort.signal })
		);
		const elapsed = performance.now() - started;
		console.log(`lock wait aborted at 50 ms: settled in ${elapsed.toFixed(0)} ms, ${shell.spawns()} spawns`);
		expect(acquired.isErr() && acquired.error._tag).toBe('Aborted');
		expect(elapsed).toBeLessThan(500);
		expect(shell.spawns()).toBe(0);
	});

	test('an aborted driver setup is joined before return and its deferred close runs once', async () => {
		const abort = new AbortController();
		const seen = { settled: 0, closes: 0 };
		const acquired = await acquireBrowserSession(
			params(launchConfig(), driverLog(), {
				signal: abort.signal,
				createDriver: async (options) => {
					const driver: BrowserDriver = {
						...STUB_DRIVER,
						close: async () => {
							seen.closes++;
							return Result.err(
								new CleanupFailedError({
									message: 'Driver cleanup failed.',
									failures: [
										{
											step: 'driver close',
											kind: 'Error',
											error: refusedError('driver close failed')
										}
									]
								})
							);
						}
					};
					options.cleanupStack.defer('close driver', () => driver.close());
					abort.abort('stop');
					await sleep(300);
					seen.settled++;
					return Result.ok(driver);
				}
			})
		);
		const atReturn = { ...seen };
		const failures =
			acquired.isErr() && acquired.error._tag === 'Aborted' && acquired.error.cleanup._tag === 'Failed'
				? acquired.error.cleanup.error.failures.length
				: -1;
		console.log(`aborted setup at return: ${JSON.stringify(atReturn)}, cleanup failures ${failures}`);
		expect(acquired.isErr() && acquired.error._tag).toBe('Aborted');
		expect(atReturn).toEqual({ settled: 1, closes: 1 });
		expect(failures).toBe(1);
	});

	test('a driver error just before the startup deadline keeps its own cause', async () => {
		const started = performance.now();
		const acquired = await acquireBrowserSession(
			params(launchConfig({ startupTimeoutMs: 2_000 }), driverLog(), {
				createDriver: async () => {
					await sleep(1_850 - (performance.now() - started));
					return Result.err(refusedError('specific driver error'));
				}
			})
		);
		const failure =
			acquired.isErr() && acquired.error._tag === 'LaunchFailed' ? acquired.error.failure._tag : 'Other';
		console.log(`driver error at 1,850 of 2,000 ms: ${failure}, ${(performance.now() - started).toFixed(0)} ms`);
		expect(failure).toBe('ProtocolFailed');
		expect(acquired.isErr() && acquired.error.message).toContain('specific driver error');
	});

	test('a crash then close publishes Terminated once and keeps the crash reason', async () => {
		const log = driverLog();
		const browser = await expectOk(params(launchConfig(), log));
		const reasons: string[] = [];
		const lost = Promise.withResolvers<void>();
		browser.binding.subscribe((state) => {
			if (state._tag === 'Terminated') {
				reasons.push(state.reason);
				lost.resolve();
			}
		});
		process.kill(-browserGroup(profileDirOf(log.options[0])), 'SIGKILL');
		await lost.promise;
		expect((await browser.close()).isOk()).toBe(true);
		console.log(`terminated events: ${reasons.length} (${reasons.join(' | ')})`);
		expect(reasons).toHaveLength(1);
		expect(reasons[0]).not.toBe('Browser session closed.');
	});

	test('a temporary profile close kills its browser without waiting for a graceful exit', async () => {
		const ops = defaultProcessKillOps();
		const steps: (string | number)[] = [];
		const recording: ProcessKillOps = {
			...ops,
			signalPosixGroup(pgid, signal) {
				if (signal !== 0) {
					steps.push(signal);
				} else if (steps.at(-1) === 'SIGKILL') {
					return { _tag: 'Alive' };
				}
				return ops.signalPosixGroup(pgid, signal);
			},
			sleep(ms) {
				steps.push(ms);
				return ops.sleep(ms);
			}
		};
		const log = driverLog();
		const browser = await expectOk(params(launchConfig(), log, { killOps: recording }));
		const root = profileDirOf(log.options[0]);
		const pgid = browserGroup(root);
		process.kill(-pgid, 'SIGSTOP');
		const closed = await browser.close();
		expect(closed.isErr() ? closed.error.failures.map((failure) => failure.error.message) : []).toEqual([]);
		expect(steps.slice(0, 2)).toEqual(['SIGTERM', 'SIGKILL']);
		const polls = steps.slice(2);
		expect(polls.length).toBeGreaterThan(0);
		expect(polls.filter((poll) => !(Number(poll) <= 5))).toEqual([]);
		expect(groupMembers(pgid)).toBe(0);
		expect(existsSync(root)).toBe(false);
	}, 30_000);

	async function closeFrozen(name: string, extra: (log: DriverLog) => Partial<AcquireBrowserParams> = () => ({})) {
		const stubborn: ProcessKillOps = { ...defaultProcessKillOps(), signalPosixGroup: () => ({ _tag: 'Alive' }) };
		const log = driverLog();
		const input = params(launchConfig({ profile: { _tag: 'Persistent', name } }), log, {
			killOps: stubborn,
			...extra(log)
		});
		const browser = await expectOk(input);
		const root = profileDirOf(log.options[0]);
		const pgid = browserGroup(profileDir(name));
		process.kill(-pgid, 'SIGSTOP');
		const started = performance.now();
		const closed = await browser.close();
		const elapsed = performance.now() - started;
		process.kill(-pgid, 'SIGKILL');
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
		const missed = input.journal.recent().filter(({ type }) => type === 'browser_graceful_exit_missed');
		return { elapsed, failures: closed.isErr() ? closed.error.failures : [], missed };
	}

	test('a hung Browser.close with an unconfirmed exit stays within the teardown bound', async () => {
		const { elapsed, failures, missed } = await closeFrozen('frozen');
		const bound = computeBrowserTeardownBoundMs();
		console.log(`hung close: ${elapsed.toFixed(0)} ms (bound ${bound} ms), ${failures.length} failures`);
		expect(elapsed).toBeLessThan(bound + 100);
		expect(missed.map(({ details }) => details.reply)).toEqual(['TimedOut']);
		expect(failures.map((failure) => failure.kind)).toEqual([
			'ProcessTerminationUnconfirmed',
			'ProcessTerminationUnconfirmed'
		]);
		expect(existsSync(lockPath('frozen'))).toBe(true);
	}, 30_000);

	test('a frozen browser whose driver close also hangs stays within one graceful budget', async () => {
		async function hungDriverClose() {
			await sleep(LEASE_RETIRE_TIMEOUT_MS);
			return Result.err(refusedError('driver did not answer'));
		}
		const { elapsed, missed } = await closeFrozen('frozen-driver', (log) => ({
			createDriver: fakeDriver(log, hungDriverClose)
		}));
		const bound = computeBrowserTeardownBoundMs();
		console.log(`frozen driver close + frozen browser: ${elapsed.toFixed(0)} ms (bound ${bound} ms)`);
		expect(elapsed).toBeLessThan(bound + 100);
		const remaining = missed[0]?.details.budgetMs;
		console.log('Browser.close budget left after the hung driver close, ms:', remaining);
		expect(remaining).toBeLessThanOrEqual(1_000);
		expect(missed[0]?.details.reply).toBe('TimedOut');
	}, 30_000);

	test('a failed relaunch reports the cleanup failure through settled and retire', async () => {
		const log = driverLog();
		const healthy = fakeDriver(log);
		const browser = await expectOk(
			params(launchConfig({ profile: { _tag: 'Persistent', name: 'relaunch-cleanup' } }), log, {
				createDriver: (options) => {
					if (log.options.length === 0) {
						return healthy(options);
					}
					log.options.push(options);
					options.cleanupStack.defer('close failing driver', () =>
						Result.err(refusedError('driver cleanup failed'))
					);
					return Promise.resolve(Result.err(refusedError('driver refused the relaunch')));
				}
			})
		);
		const pending = replacer(browser).replaceChild({
			targetMode: 'Headless',
			targetUrl: 'about:blank',
			signal: new AbortController().signal
		});
		const settled = await pending.settled;
		const settledCleanup =
			settled.isErr() && settled.error._tag === 'AcquisitionFailed' && settled.error.cleanup._tag === 'Failed'
				? settled.error.cleanup.error.failures.length
				: -1;
		const retired = await pending.retire();
		console.log(
			`failed relaunch: settled cleanup failures ${settledCleanup}, retired ${retired.isErr() ? 'Err' : 'Ok'}`
		);
		expect(settled.isErr() && settled.error._tag).toBe('AcquisitionFailed');
		expect(settledCleanup).toBe(1);
		expect(retired.isErr() && retired.error.failures).toHaveLength(1);
		expect((await browser.close()).isErr()).toBe(true);
		expect(existsSync(lockPath('relaunch-cleanup'))).toBe(false);
	}, 30_000);

	test('a non-200 discovery response fails without reading its body', async () => {
		const server = await serve((_, response) => {
			response.writeHead(404);
			response.write('never ends');
		});
		const connection = validateConnectionConfig({ _tag: 'Attach', endpoint: server.url }).unwrap();
		const started = performance.now();
		const acquired = await acquireBrowserSession(
			params(connection, driverLog(), { signal: AbortSignal.timeout(2_000) })
		);
		const elapsed = performance.now() - started;
		await server.close();
		console.log(`404 streaming body: ${acquired.isErr() ? acquired.error._tag : 'Ok'} in ${elapsed.toFixed(0)} ms`);
		expect(acquired.isErr() && acquired.error._tag).toBe('ConnectionFailed');
		expect(elapsed).toBeLessThan(500);
	});

	test('a lock mutex that cannot be removed returns the primary error instead of rejecting', async () => {
		const dead = spawn('true');
		await new Promise((resolve) => dead.once('exit', resolve));
		const directory = profileDir('sealed');
		await mkdir(directory, { recursive: true });
		await writeFile(
			lockPath('sealed'),
			JSON.stringify({ version: 1, leaseId: 'old', _tag: 'Running', holderPid: dead.pid, childPgid: dead.pid })
		);
		const sealing: ProcessKillOps = {
			...defaultProcessKillOps(),
			signalPosixGroup() {
				chmodSync(directory, 0o500);
				return { _tag: 'ConfirmedDead' };
			}
		};
		const acquired = await Result.tryPromise({
			try: () =>
				acquireBrowserSession(
					params(launchConfig({ profile: { _tag: 'Persistent', name: 'sealed' } }), driverLog(), {
						killOps: sealing
					})
				),
			catch: (cause) => String(cause)
		});
		await chmod(directory, 0o700);
		console.log(`sealed mutex: ${acquired.isErr() ? `rejected ${acquired.error}` : 'resolved'}`);
		expect(acquired.isOk()).toBe(true);
		const inner = acquired.unwrap();
		expect(inner.isErr() && inner.error.message).toContain('Cannot lock the browser profile');
	});
});

test('stderr tail masks a secret cut inside a percent-escape', async () => {
	const privacy = createPrivacyVault();
	privacy.registerPrivate('topsecreté12345');
	privacy.registerPrivate('café-SECRET-token-99');
	const tails: string[] = [];
	for (const line of ['x=topsecret%c3', 'url=https://ex.test/?k=caf%c3%']) {
		const stream = new PassThrough();
		const drain = createStderrDrain(stream, privacy);
		stream.end(line);
		await drain.stop(500);
		tails.push(drain.tail());
	}
	console.log(`percent-escape tails: ${tails.join(' ; ')}`);
	expect(tails.join()).not.toMatch(/topsecret|caf/);
});

describe('real browsers', () => {
	const executablePath = playwrightBrowser(
		'chromium-',
		'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
	);

	test.skipIf(!existsSync(executablePath))(
		'Chrome for Testing launches from its template and closes cleanly',
		async () => {
			const log = driverLog();
			const config = launchConfig({
				executablePath,
				// EDGE_CASE: Without a mock keychain, Chrome for Testing on macOS stalls its exit for 10 s.
				args: [
					'--user-data-dir={profileDir}',
					'--no-first-run',
					'--no-default-browser-check',
					...MOCK_KEYCHAIN_ARGS
				],
				headless: { flag: '--headless', args: [] }
			});
			const started = performance.now();
			const browser = await expectOk(params(config, log));
			const launchMs = performance.now() - started;
			const root = profileDirOf(log.options[0]);
			const pgid = browserGroup(root);
			expect(readdirSync(join(root, 'profile')).length).toBeGreaterThan(0);
			const closing = performance.now();
			const closed = await browser.close();
			console.log(
				`Chrome for Testing: launch->ready ${launchMs.toFixed(0)} ms, close ${(performance.now() - closing).toFixed(0)} ms, survivors ${groupMembers(pgid)}, close ${closed.isOk() ? 'Ok' : JSON.stringify(closed.error.failures.map((f) => f.error.message))}`
			);
			expect(closed.isOk()).toBe(true);
			expect(groupMembers(pgid)).toBe(0);
			expect(existsSync(root)).toBe(false);
		},
		30_000
	);
});
