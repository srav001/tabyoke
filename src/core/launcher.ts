import { spawn } from 'node:child_process';
import type { MakeDirectoryOptions } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import { Result } from 'better-result';

import { BROWSER_ROUTE, createCdpConnection } from '../cdp/connection.ts';
import type { CdpConnection } from '../cdp/connection.ts';
import { connectWebSocketTransport, createPipeTransport } from '../cdp/transport.ts';
import { createCleanupStack, hasUnconfirmedTermination, killProcessGroup, signalProcess } from './cleanup.ts';
import type { CleanupStack, ProcessGroupTarget, ProcessKillOps } from './cleanup.ts';
import {
	buildLaunchArgv,
	isLoopbackHost,
	parsePersistedProfileLock,
	resolveDataDir,
	validateEndpointUrl
} from './config.ts';
import type {
	AttachConnectionConfig,
	ConnectionConfig,
	ConsentAttachConnectionConfig,
	AgentOverlayPolicy,
	CursorPacing,
	DisplayMode,
	LaunchConnectionConfig,
	NavigationPolicy,
	PersistedProfileLock,
	ProfileConfig,
	RecoveryUrlPolicy,
	ViewPolicy
} from './config.ts';
import {
	BROWSER_GRACEFUL_CLOSE_MS,
	DEFAULT_LAUNCH_STARTUP_TIMEOUT_MS,
	DEFAULT_VIEWPORT,
	LAUNCH_STDERR_TAIL_MAX_BYTES,
	PKG_NAME,
	TEMP_KILL_POLL_MS
} from './constants.ts';
import type {
	AcquiredBrowser,
	BrowserDriver,
	DriverAcquireContext,
	DriverBindingState,
	PublicOwnershipMetadata,
	ReplacementSupport
} from './driver.ts';
import {
	abortedError,
	attachAcquisitionCleanup,
	attachmentOf,
	CleanupFailedError,
	cleanupOf,
	ConfigError,
	ConnectionFailedError,
	formatUnknownError,
	LaunchFailedError,
	mergeCleanupErrors,
	NONE_CLEANUP,
	refusedError,
	stoppedError,
	stoppedFrom,
	abortedFrom
} from './errors.ts';
import type { AcquireError, CleanupAttachment, DriverError, LaunchFailure } from './errors.ts';
import type { JsonValue } from './format.ts';
import { errorCode, isRecord, isString } from './guards.ts';
import type { PrivacyVault } from './privacy.ts';
import type { ViewportSize } from './session-machine.ts';
import { asSignal, awaitBounded, checkCancel, createStateCell } from './signal.ts';

const LOCK_FILENAME = '.bh-lock.json';
const RECLAIM_LOCK_FILENAME = '.bh-reclaim.lock';
const RECLAIM_WAIT_MS = 2_000;
const MAX_DISCOVERY_REDIRECTS = 5;
const DEVTOOLS_ACTIVE_PORT_FILE = 'DevToolsActivePort';
const STDERR_RETAIN_CHARS = 8 * LAUNCH_STDERR_TAIL_MAX_BYTES;
const STDERR_CLOSE_MS = 500;
const EXIT_REPORT_MS = 250;
const STDERR_ONLY = { _tag: 'StderrOnly' } as const;
// EDGE_CASE: Full Chromium prompts for the macOS keychain; only a deleted profile can skip it, as a kept
// profile's cookies are encrypted with the real one.
export const MOCK_KEYCHAIN_ARGS = ['--use-mock-keychain', '--password-store=basic'] as const;

export type DirectAcquisitionMode =
	| { readonly _tag: 'Launched'; readonly downloadsDir: string; readonly viewport: ViewportSize }
	| { readonly _tag: 'Attached'; readonly endpointLocal: 'Loopback' | 'Remote'; readonly viewport: ViewportSize }
	| { readonly _tag: 'ConsentAttached'; readonly viewport: ViewportSize };

export type InitialAddress = { readonly _tag: 'Blank' } | { readonly _tag: 'Restore'; readonly url: string };

export interface DirectCdpDriverOptions {
	readonly connection: CdpConnection;
	readonly mode: DirectAcquisitionMode;
	readonly initialAddress: InitialAddress;
	readonly view: ViewPolicy;
	readonly navigation: NavigationPolicy;
	readonly recoveryUrl: RecoveryUrlPolicy;
	readonly privacy: PrivacyVault;
	readonly journal: DriverAcquireContext['journal'];
	readonly appTarget: DriverAcquireContext['appTarget'];
	readonly sourceRevision: () => number;
	readonly steering: DriverAcquireContext['steering'];
	readonly cursorPacing: CursorPacing;
	readonly overlay: AgentOverlayPolicy;
	readonly cleanupStack: CleanupStack;
	readonly attached: () => void;
}

export interface AcquireBrowserParams extends DriverAcquireContext {
	readonly connection: ConnectionConfig;
	readonly cursorPacing: CursorPacing;
	readonly killOps: ProcessKillOps;
	readonly createDriver: (options: DirectCdpDriverOptions) => Promise<Result<BrowserDriver, DriverError>>;
}

type StderrState = { readonly _tag: 'Retaining'; readonly raw: string } | { readonly _tag: 'Discarded' };

export function createStderrDrain(stderr: Readable, privacy: PrivacyVault) {
	let state: StderrState = { _tag: 'Retaining', raw: '' };
	const closed = Promise.withResolvers<void>();
	function transition(event: { readonly _tag: 'Chunk'; readonly text: string } | { readonly _tag: 'Discard' }): void {
		if (event._tag === 'Discard') {
			state = { _tag: 'Discarded' };
		} else if (state._tag === 'Retaining') {
			state = { _tag: 'Retaining', raw: (state.raw + event.text).slice(-STDERR_RETAIN_CHARS) };
		}
	}
	function retain(text: string): void {
		transition({ _tag: 'Chunk', text });
	}
	stderr
		.setEncoding('utf8')
		.on('data', retain)
		.on('error', (error) => retain(`\n[stderr read failed: ${error.message}]`))
		.once('close', () => closed.resolve());
	return {
		tail(): string {
			const raw = state._tag === 'Retaining' ? state.raw : '';
			// EDGE_CASE: Redaction sees the whole retained window before clipping, so no clipped secret suffix survives.
			const safe = privacy.redactOutput(
				raw,
				'Prefix',
				Infinity,
				Math.max(0, raw.length - LAUNCH_STDERR_TAIL_MAX_BYTES)
			);
			const bytes = Buffer.from(safe);
			let start = Math.max(0, bytes.length - LAUNCH_STDERR_TAIL_MAX_BYTES);
			while ((bytes[start]! & 0xc0) === 0x80) {
				start++;
			}
			return bytes.toString('utf8', start);
		},
		discard(): void {
			stderr.off('data', retain).resume();
			transition({ _tag: 'Discard' });
		},
		async stop(closeWaitMs: number): Promise<void> {
			if (state._tag === 'Retaining' && closeWaitMs > 0) {
				await awaitBounded(closed.promise, closeWaitMs);
			}
			stderr.destroy();
		}
	};
}

type LockPhase =
	| { readonly _tag: 'Running' | 'Retiring'; readonly childPgid: number }
	| { readonly _tag: 'Spawning' | 'Replacing' };

type LeaseError = ConfigError | DriverError;

export interface ProfileLease {
	readonly profileDir: string;
	readonly downloadsDir: string;
	readonly writeState: (phase: LockPhase) => Promise<Result<void, LeaseError>>;
	readonly release: (failed: CleanupAttachment) => Promise<Result<void, CleanupFailedError>>;
}

type LockIdentity = Pick<PersistedProfileLock, 'version' | 'leaseId' | 'holderPid'>;
interface PersistentLock {
	readonly _tag: 'Persistent';
	readonly profileDir: string;
	readonly lockPath: string;
	readonly identity: LockIdentity;
}
type HeldLock = { readonly _tag: 'Temporary' } | PersistentLock;

function profileError(message: string, path: string, cause?: unknown): ConfigError {
	return new ConfigError({
		message,
		path,
		cause,
		hint: `Close the other ${PKG_NAME} session or browser using this profile, or use another profile name. Delete the lock files only when no such process exists.`
	});
}

function releaseFailure(step: string, cause: LeaseError): CleanupFailedError {
	return cause._tag === 'CleanupFailed'
		? cause
		: new CleanupFailedError({
				message: 'Browser profile cleanup failed.',
				failures: [{ step, kind: 'Error', error: cause }]
			});
}

async function withLockMutex<A>(
	profileDir: string,
	signal: AbortSignal,
	work: () => Promise<Result<A, LeaseError>>
): Promise<Result<A, LeaseError>> {
	const path = join(profileDir, RECLAIM_LOCK_FILENAME);
	const deadline = performance.now() + RECLAIM_WAIT_MS;
	function ioError(cause: unknown): ConfigError {
		return profileError(`Cannot lock the browser profile: ${formatUnknownError(cause)}`, path, cause);
	}
	for (;;) {
		const live = checkCancel(asSignal(signal), 'Acquire');
		if (live.isErr()) {
			return live;
		}
		const taken = await Result.tryPromise({
			try: () => writeFile(path, String(process.pid), { flag: 'wx', mode: 0o600 }),
			catch: (cause) => cause
		});
		if (taken.isOk()) {
			break;
		}
		// EDGE_CASE: A mutex left by a killed process is never stolen by age; its recorded pid names the owner.
		if (errorCode(taken.error) !== 'EEXIST' || performance.now() >= deadline) {
			return Result.err(ioError(taken.error));
		}
		await sleep(20);
	}
	const worked = Result.flatten(await Result.tryPromise({ try: work, catch: ioError }));
	const freed = await Result.tryPromise({
		try: () => rm(path, { force: true }),
		catch: (cause) => releaseFailure('remove profile lock mutex', ioError(cause))
	});
	return worked.isErr() ? Result.err(attachAcquisitionCleanup(worked.error, freed)) : freed.map(() => worked.value);
}

async function reclaimable(record: PersistedProfileLock, ops: ProcessKillOps): Promise<boolean> {
	// EDGE_CASE: A holder that died while spawning may have left a browser whose identity was never recorded.
	if (signalProcess(record.holderPid, 0)._tag !== 'ConfirmedDead' || record._tag === 'Spawning') {
		return false;
	}
	if (record._tag === 'Replacing') {
		return true;
	}
	const state =
		process.platform === 'win32'
			? await ops.probeWindowsTree(record.childPgid, EXIT_REPORT_MS * 4)
			: ops.signalPosixGroup(record.childPgid, 0);
	return state._tag === 'ConfirmedDead';
}

type LockFile = { readonly _tag: 'Absent' } | { readonly _tag: 'Present'; readonly record: PersistedProfileLock };

async function readLock(lockPath: string): Promise<Result<LockFile, ConfigError>> {
	try {
		return parsePersistedProfileLock(await readFile(lockPath, 'utf8'))
			.map((record): LockFile => ({ _tag: 'Present', record }))
			.mapError((error) => profileError(error.message, lockPath));
	} catch (cause) {
		if (errorCode(cause) === 'ENOENT') {
			return Result.ok({ _tag: 'Absent' });
		}
		throw cause;
	}
}

async function writeLock(lockPath: string, record: PersistedProfileLock): Promise<void> {
	const staged = `${lockPath}.${record.leaseId}`;
	await writeFile(staged, JSON.stringify(record), { mode: 0o600, flush: true });
	await rename(staged, lockPath);
}

const UNCANCELLABLE = new AbortController().signal;

async function ownedLock(
	lock: HeldLock,
	work: (held: PersistentLock) => Promise<void>
): Promise<Result<void, LeaseError>> {
	if (lock._tag === 'Temporary') {
		return Result.ok();
	}
	return withLockMutex(lock.profileDir, UNCANCELLABLE, async () => {
		const current = await readLock(lock.lockPath);
		if (
			current.isOk() &&
			current.value._tag === 'Present' &&
			current.value.record.leaseId === lock.identity.leaseId
		) {
			await work(lock);
			return Result.ok();
		}
		return Result.err(profileError('The browser profile lock was taken over.', lock.lockPath));
	});
}

type MakeDirectory = (path: string, options: MakeDirectoryOptions) => Promise<string | undefined>;

async function lockProfile(
	profile: ProfileConfig,
	profileDir: string,
	ops: ProcessKillOps,
	signal: AbortSignal,
	makeDirectory: MakeDirectory
): Promise<Result<HeldLock, LeaseError>> {
	if (profile._tag === 'Temporary') {
		return Result.ok({ _tag: 'Temporary' });
	}
	const lockPath = join(profileDir, LOCK_FILENAME);
	const identity: LockIdentity = { version: 1, leaseId: crypto.randomUUID(), holderPid: process.pid };
	const created = await Result.tryPromise({
		try: () => makeDirectory(profileDir, { recursive: true, mode: 0o700 }),
		catch: (cause) =>
			profileError(`Cannot create the browser profile: ${formatUnknownError(cause)}`, profileDir, cause)
	});
	if (created.isErr()) {
		return created;
	}
	const acquired = await withLockMutex(profileDir, signal, async () => {
		const current = await readLock(lockPath);
		if (current.isErr()) {
			return current;
		}
		if (current.value._tag === 'Present' && !(await reclaimable(current.value.record, ops))) {
			return Result.err(
				profileError(
					`Browser profile "${profile.name}" is in use (held by process ${current.value.record.holderPid}).`,
					lockPath
				)
			);
		}
		await writeLock(lockPath, { ...identity, _tag: 'Replacing' });
		return Result.ok();
	});
	return acquired.map((): HeldLock => ({ _tag: 'Persistent', profileDir, lockPath, identity }));
}

function asResult(attachment: CleanupAttachment): Result<void, CleanupFailedError> {
	return attachment._tag === 'None' ? Result.ok() : Result.err(attachment.error);
}

export async function acquireProfileLease(
	profile: ProfileConfig,
	ops: ProcessKillOps,
	signal: AbortSignal,
	makeDirectory: MakeDirectory = mkdir
): Promise<Result<ProfileLease, LeaseError>> {
	function scratchError(cause: unknown): ConfigError {
		return profileError(
			`Cannot create the browser session directory: ${formatUnknownError(cause)}`,
			tmpdir(),
			cause
		);
	}
	const scratch = await Result.tryPromise({
		try: () => mkdtemp(join(tmpdir(), `${PKG_NAME}-`)),
		catch: scratchError
	});
	if (scratch.isErr()) {
		return scratch;
	}
	const root = scratch.value;
	function removeScratch() {
		return Result.tryPromise({
			try: () => rm(root, { recursive: true, force: true, maxRetries: 3 }),
			catch: (cause) => releaseFailure('remove browser session directory', stoppedFrom(cause))
		});
	}
	const profileDir =
		profile._tag === 'Temporary' ? join(root, 'profile') : join(resolveDataDir(), 'profiles', profile.name);
	const filled = await Result.tryPromise({
		try: async () => {
			await makeDirectory(join(root, 'downloads'), { mode: 0o700 });
			if (profile._tag === 'Temporary') {
				await makeDirectory(profileDir, { mode: 0o700 });
			}
		},
		catch: scratchError
	});
	const held = await filled.andThenAsync(() => lockProfile(profile, profileDir, ops, signal, makeDirectory));
	if (held.isErr()) {
		return Result.err(attachAcquisitionCleanup(held.error, await removeScratch()));
	}
	return Result.ok({
		profileDir,
		downloadsDir: join(root, 'downloads'),
		writeState(phase) {
			return ownedLock(held.value, (lock) => writeLock(lock.lockPath, { ...lock.identity, ...phase }));
		},
		async release(failed) {
			if (failed._tag === 'Failed' && hasUnconfirmedTermination(failed.error)) {
				const error = refusedError(`Retained ${profileDir} and its lock: browser exit is unconfirmed.`);
				const retained = cleanupOf([
					{ step: 'release browser profile', kind: 'ProcessTerminationUnconfirmed', error }
				]);
				return asResult(mergeCleanupErrors(failed, retained));
			}
			const unlocked = await ownedLock(held.value, (lock) => rm(lock.lockPath));
			const lockFailure = unlocked.mapError((error) => releaseFailure('release profile lock', error));
			return asResult(mergeCleanupErrors(failed, attachmentOf(lockFailure), attachmentOf(await removeScratch())));
		}
	});
}

type ProcessStatus = { readonly _tag: 'Running' } | Extract<LaunchFailure, { readonly _tag: 'Exited' | 'Signalled' }>;

function spawnBrowser(executablePath: string, args: readonly string[]) {
	return Result.gen(async function* () {
		const child = yield* Result.try({
			try: () =>
				spawn(executablePath, args, {
					stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
					detached: process.platform !== 'win32',
					windowsHide: true
				}),
			catch: (cause) => cause
		});
		const failed = Promise.withResolvers<Error>();
		const exited = Promise.withResolvers<void>();
		let status: ProcessStatus = { _tag: 'Running' };
		child.on('error', (error) => failed.resolve(error));
		child.once('exit', (code, signal) => {
			status = code === null ? { _tag: 'Signalled', signal: String(signal) } : { _tag: 'Exited', code };
			exited.resolve();
		});
		const { pid } = child;
		if (pid === undefined) {
			return Result.err(await failed.promise);
		}
		// SAFETY: A child with a pid has every requested pipe; descriptors 3 and 4 are duplex sockets.
		const [, , stderr, input, output] = child.stdio as [null, null, Readable, Writable, Readable];
		return Result.ok({ pid, stderr, input, output, exited: exited.promise, exitStatus: () => status });
	});
}

interface Child {
	readonly id: number;
	readonly driver: BrowserDriver;
	readonly stack: CleanupStack;
	readonly ownership: PublicOwnershipMetadata;
	readonly lost: Promise<string>;
}

function watchLoss(connection: CdpConnection): Promise<string> {
	const lost = Promise.withResolvers<string>();
	connection.subscribeClose((event) => {
		if (event.kind === 'Unexpected') {
			lost.resolve(event.reason);
		}
	});
	return lost.promise;
}

function acquireAborted(signal: AbortSignal, cleanup: CleanupAttachment = NONE_CLEANUP) {
	return abortedFrom('Acquire', signal.reason, cleanup);
}

async function startDriver(
	params: AcquireBrowserParams,
	connection: CdpConnection,
	mode: DirectAcquisitionMode,
	initialAddress: InitialAddress,
	stack: CleanupStack,
	signal: AbortSignal,
	verified: () => void = () => {},
	attached: () => void = () => {}
) {
	const version = await connection.send({
		route: BROWSER_ROUTE,
		method: 'Browser.getVersion',
		params: {},
		cancel: asSignal(signal)
	});
	if (version.isOk()) {
		verified();
	}
	const ready = version.andThen(() => checkCancel(asSignal(signal), 'Acquire'));
	const cancelled = Promise.withResolvers<Result<never, DriverError>>();
	function onAbort(): void {
		cancelled.resolve(Result.err(acquireAborted(signal)));
	}
	signal.addEventListener('abort', onAbort, { once: true });
	const { policy, privacy, journal, appTarget, sourceRevision, steering, cursorPacing } = params;
	const setup = ready.andThenAsync(() =>
		Result.tryPromise({
			try: () =>
				params.createDriver({
					connection,
					mode,
					initialAddress,
					view: policy.view,
					navigation: policy.navigation,
					recoveryUrl: policy.recoveryUrl,
					privacy,
					journal,
					appTarget,
					sourceRevision,
					steering,
					cursorPacing,
					overlay: { pointer: policy.pointer, edge: policy.edge },
					cleanupStack: stack,
					attached
				}),
			catch: stoppedFrom
		}).then(Result.flatten)
	);
	const outcome = await Promise.race([setup, cancelled.promise]);
	signal.removeEventListener('abort', onAbort);
	async function abandon(): Promise<CleanupAttachment> {
		const closed = attachmentOf(await stack.close());
		await setup;
		return closed;
	}
	return { outcome, abandon };
}

type GracefulClose = { readonly _tag: 'NotStarted' } | { readonly _tag: 'Started'; readonly at: number };

interface AcquireFailure {
	readonly error: AcquireError;
	readonly cleanup: CleanupAttachment;
}

type LaunchedChild = Child & { readonly pgid: number };

async function launchChildLease(
	params: AcquireBrowserParams,
	config: LaunchConnectionConfig,
	profile: ProfileLease,
	request: {
		readonly childId: number;
		readonly display: DisplayMode;
		readonly initialAddress: InitialAddress;
		readonly signal: AbortSignal;
	}
): Promise<Result<LaunchedChild, AcquireFailure>> {
	const { childId, display, initialAddress, signal } = request;
	const { privacy, killOps } = params;
	const argv = buildLaunchArgv(config, display, profile.profileDir);
	if (argv.isErr()) {
		return Result.err({ error: argv.error, cleanup: NONE_CLEANUP });
	}
	const args = config.profile._tag === 'Temporary' ? [...argv.value, ...MOCK_KEYCHAIN_ARGS] : argv.value;
	function launchError(
		failure: LaunchFailure,
		message: string,
		stderrTail: string,
		cause?: unknown
	): LaunchFailedError {
		return new LaunchFailedError({
			cause,
			message: privacy.redact(message),
			executablePath: config.executablePath,
			args: args.map((arg) => privacy.redact(arg)),
			failure,
			stderrTail,
			hint: 'Check executablePath and args in the launch configuration; stderrTail has the browser output.',
			cleanup: NONE_CLEANUP
		});
	}
	const spawned = await Result.gen(async function* () {
		yield* checkCancel(asSignal(signal), 'Acquire');
		yield* Result.await(profile.writeState({ _tag: 'Spawning' }));
		yield* checkCancel(asSignal(signal), 'Acquire');
		return (await spawnBrowser(config.executablePath, args)).mapError((cause) => {
			const message = privacy.redact(formatUnknownError(cause));
			return launchError({ _tag: 'SpawnFailed', message }, `Could not start the browser: ${message}`, '', cause);
		});
	});
	if (spawned.isErr()) {
		return Result.err({ error: spawned.error, cleanup: NONE_CLEANUP });
	}
	const { pid, stderr, input, output, exited, exitStatus } = spawned.value;
	const target: ProcessGroupTarget =
		process.platform === 'win32' ? { _tag: 'WindowsTree', pid } : { _tag: 'PosixGroup', pid, pgid: pid };
	const stack = createCleanupStack(STDERR_ONLY);
	const drain = createStderrDrain(stderr, privacy);
	stack.defer('drain browser stderr', async () => {
		// EDGE_CASE: A browser that survived the group kill never ends stderr.
		await drain.stop(exitStatus()._tag === 'Running' ? 0 : STDERR_CLOSE_MS);
		return Result.ok();
	});
	const transport = createPipeTransport({ writePipe: input, readPipe: output });
	const connection = createCdpConnection({ transport, cleanupReporter: STDERR_ONLY });
	function planClose() {
		if (config.profile._tag === 'Temporary') {
			// PERF: The profile is deleted, so the browser gets no graceful exit, and the kill is confirmed at once.
			const none = () => {};
			return {
				kill: { ops: killOps, graceMs: 0, pollIntervalMs: TEMP_KILL_POLL_MS },
				verified: none,
				started: none
			};
		}
		let graceful: GracefulClose = { _tag: 'NotStarted' };
		async function closeBrowser(): Promise<Result<void, DriverError>> {
			if (transport.state()._tag !== 'Open' || exitStatus()._tag !== 'Running') {
				return Result.ok();
			}
			const budgetMs =
				graceful._tag === 'Started'
					? Math.max(0, Math.floor(BROWSER_GRACEFUL_CLOSE_MS - (performance.now() - graceful.at)))
					: BROWSER_GRACEFUL_CLOSE_MS;
			let reply: 'Ok' | 'TimedOut' | 'Closed' | 'Skipped' = 'Skipped';
			if (budgetMs > 0) {
				const sent = connection.send({
					route: BROWSER_ROUTE,
					method: 'Browser.close',
					params: {},
					cancel: asSignal(AbortSignal.timeout(budgetMs))
				});
				// EDGE_CASE: Browser.close saves persistent cookies; a slower exit is left to the group kill that follows.
				const exit = await awaitBounded(exited, budgetMs);
				if (exit._tag === 'Settled') {
					return Result.ok();
				}
				const answered = await sent;
				if (answered.isOk()) {
					reply = 'Ok';
				} else if (answered.error._tag === 'CdpProtocolError') {
					return answered;
				} else {
					reply = answered.error._tag === 'Aborted' ? 'TimedOut' : 'Closed';
				}
			}
			params.journal.append('browser_graceful_exit_missed', { budgetMs, reply }, { _tag: 'Shared' });
			return Result.ok();
		}
		return {
			kill: { ops: killOps },
			verified: () => stack.defer('close browser', closeBrowser),
			started: () =>
				stack.defer('start graceful close', () => {
					graceful = { _tag: 'Started', at: performance.now() };
					return Result.ok();
				})
		};
	}
	const closing = planClose();
	stack.defer('kill browser process group', async () =>
		(await killProcessGroup(target, closing.kill)).map(() => undefined)
	);
	stack.defer('close CDP pipe', () => connection.close('Browser session closed.'));
	const lost = watchLoss(connection);

	const gone = new AbortController();
	void exited.then(() => gone.abort('The browser process exited.'));
	const limit = AbortSignal.timeout(config.startupTimeoutMs);
	const deadline = new AbortController();
	function expire(): void {
		deadline.abort(limit.reason);
	}
	limit.addEventListener('abort', expire, { once: true });
	const running = await profile.writeState({ _tag: 'Running', childPgid: pid });
	if (running.isErr()) {
		return Result.err({ error: running.error, cleanup: attachmentOf(await stack.close()) });
	}
	const { outcome, abandon } = await startDriver(
		params,
		connection,
		{ _tag: 'Launched', downloadsDir: profile.downloadsDir, viewport: config.viewport },
		initialAddress,
		stack,
		AbortSignal.any([signal, deadline.signal, gone.signal]),
		closing.verified,
		() => limit.removeEventListener('abort', expire)
	);
	closing.started();
	const ready = outcome.andThen((driver) => checkCancel(asSignal(signal), 'Acquire').map(() => driver));
	if (ready.isOk()) {
		drain.discard();
		return Result.ok({
			id: childId,
			pgid: pid,
			driver: ready.value,
			stack,
			lost,
			ownership: { _tag: 'Launched', profile: config.profile._tag, display }
		});
	}
	// EDGE_CASE: Read the deadline before teardown, so a slow teardown cannot turn a startup failure into a timeout.
	const timedOut = deadline.signal.aborted;
	// EDGE_CASE: Pipe EOF can arrive before the exit event; teardown would replace the browser's exit status.
	if (!signal.aborted && !timedOut && transport.state()._tag !== 'Open') {
		await awaitBounded(exited, EXIT_REPORT_MS);
	}
	const exit = exitStatus();
	const cleanup = await abandon();
	if (signal.aborted) {
		return Result.err({ error: acquireAborted(signal), cleanup });
	}
	const timeoutMs = config.startupTimeoutMs;
	const [failure, message]: readonly [LaunchFailure, string] =
		exit._tag === 'Exited'
			? [exit, `The browser exited with code ${exit.code} during startup.`]
			: exit._tag === 'Signalled'
				? [exit, `The browser was stopped by ${exit.signal} during startup.`]
				: timedOut
					? [{ _tag: 'TimedOut', timeoutMs }, `The browser was not ready within ${timeoutMs} ms.`]
					: [
							{ _tag: 'ProtocolFailed', message: privacy.redact(ready.error.message) },
							`The browser failed to start: ${ready.error.message}`
						];
	return Result.err({
		error: launchError(failure, message, drain.tail(), ready.error),
		cleanup
	});
}

type Relaunch<C> =
	| { readonly _tag: 'Unavailable' }
	| {
			readonly _tag: 'Available';
			readonly run: (
				old: C,
				display: DisplayMode,
				url: string,
				signal: AbortSignal
			) => Promise<Result<C, AcquireFailure>>;
	  };

type Teardown = () => Promise<CleanupAttachment>;

function bindBrowser<C extends Child>(
	first: C,
	release: ProfileLease['release'],
	relaunch: Relaunch<C>
): AcquiredBrowser {
	type State = { readonly binding: DriverBindingState; readonly ownership: PublicOwnershipMetadata } & (
		| { readonly _tag: 'Live'; readonly child: C; readonly teardown: Teardown }
		| { readonly _tag: 'Replacing' | 'Terminated'; readonly teardown: Teardown }
		| { readonly _tag: 'Closing'; readonly done: Promise<Result<void, CleanupFailedError>> }
	);
	type Event =
		| { readonly _tag: 'Install'; readonly child: C }
		| { readonly _tag: 'Lose'; readonly childId: number; readonly reason: string }
		| { readonly _tag: 'Replace'; readonly teardown: Teardown }
		| { readonly _tag: 'Fail'; readonly reason: string; readonly failed: CleanupAttachment }
		| { readonly _tag: 'Close'; readonly done: Promise<Result<void, CleanupFailedError>> };

	function live(child: C): State {
		const { id: childId, driver, ownership } = child;
		return {
			_tag: 'Live',
			child,
			teardown: async () => attachmentOf(await child.stack.close()),
			ownership,
			binding: { _tag: 'Live', childId, driver, ownership }
		};
	}
	const cell = createStateCell<State>(live(first));

	function transition(event: Event): void {
		cell.update((state): State => {
			if (state._tag === 'Closing') {
				return state;
			}
			switch (event._tag) {
				case 'Install':
					return state._tag === 'Replacing' ? live(event.child) : state;
				case 'Lose':
					return state._tag === 'Live' && state.child.id === event.childId
						? { ...state, _tag: 'Terminated', binding: { _tag: 'Terminated', reason: event.reason } }
						: state;
				case 'Replace':
					return state._tag === 'Live'
						? {
								...state,
								_tag: 'Replacing',
								teardown: event.teardown,
								binding: { _tag: 'Replacing', childId: state.child.id }
							}
						: state;
				case 'Fail':
					return state._tag === 'Replacing'
						? {
								...state,
								_tag: 'Terminated',
								teardown: () => Promise.resolve(event.failed),
								binding: { _tag: 'Terminated', reason: event.reason }
							}
						: state;
				case 'Close':
					return {
						...state,
						_tag: 'Closing',
						done: event.done,
						binding:
							state.binding._tag === 'Terminated'
								? state.binding
								: { _tag: 'Terminated', reason: 'Browser session closed.' }
					};
			}
		});
	}

	function watch(child: C): void {
		void child.lost.then((reason) => transition({ _tag: 'Lose', childId: child.id, reason }));
	}
	watch(first);

	function close(): Promise<Result<void, CleanupFailedError>> {
		const previous = cell.get();
		if (previous._tag === 'Closing') {
			return previous.done;
		}
		const done = Promise.withResolvers<Result<void, CleanupFailedError>>();
		transition({ _tag: 'Close', done: done.promise });
		void previous.teardown().then(release).then(done.resolve, done.reject);
		return done.promise;
	}

	const replacement: ReplacementSupport =
		relaunch._tag === 'Unavailable'
			? relaunch
			: {
					_tag: 'Available',
					replacer: {
						replaceChild({ targetMode, targetUrl, signal }) {
							const state = cell.get();
							if (state._tag !== 'Live') {
								return {
									settled: Promise.resolve(Result.err(stoppedError('The browser is not live.'))),
									retire: async () => Result.ok()
								};
							}
							const cancel = new AbortController();
							const combined = AbortSignal.any([cancel.signal, signal]);
							const done = Promise.withResolvers<CleanupAttachment>();
							transition({
								_tag: 'Replace',
								teardown() {
									cancel.abort('Browser session closed.');
									return done.promise;
								}
							});
							return {
								settled: relaunch
									.run(state.child, targetMode, targetUrl, combined)
									.then(async (next): Promise<Result<void, AcquireError>> => {
										if (next.isOk() && !combined.aborted) {
											transition({ _tag: 'Install', child: next.value });
											watch(next.value);
											done.resolve(NONE_CLEANUP);
											return Result.ok();
										}
										const cleanup = next.isErr()
											? next.error.cleanup
											: attachmentOf(await next.value.stack.close());
										const error = next.isErr()
											? next.error.error._tag === 'CleanupFailed'
												? next.error.error
												: attachAcquisitionCleanup(next.error.error, asResult(cleanup))
											: abortedError('Acquire', 'Browser replacement was cancelled.', cleanup);
										transition({ _tag: 'Fail', reason: error.message, failed: cleanup });
										done.resolve(cleanup);
										return Result.err(error);
									}),
								async retire() {
									cancel.abort('Browser replacement was retired.');
									return asResult(await done.promise);
								}
							};
						}
					}
				};

	return {
		binding: {
			current: () => cell.get().binding,
			subscribe(listener) {
				let published: DriverBindingState = { _tag: 'Starting' };
				return cell.subscribe(({ binding }) => {
					if (published !== binding) {
						published = binding;
						listener(binding);
					}
				});
			}
		},
		get ownership() {
			return cell.get().ownership;
		},
		replacement,
		close
	};
}

function connectionError(
	privacy: PrivacyVault,
	endpoint: string,
	message: string,
	hint: string,
	cleanup: CleanupAttachment = NONE_CLEANUP,
	cause?: unknown
): ConnectionFailedError {
	return new ConnectionFailedError({
		message: privacy.redact(message),
		endpoint: privacy.redactUrl(endpoint, 'OriginAndPath'),
		hint,
		cleanup,
		cause
	});
}

const ATTACH_HINT = 'Check that the browser is running with remote debugging at this endpoint.';
const CONSENT_HINT =
	'Enable remote debugging in the browser (chrome://inspect/#remote-debugging), then approve the connection prompt.';

async function discoverAttachWebSocket(
	privacy: PrivacyVault,
	config: AttachConnectionConfig,
	signal: AbortSignal
): Promise<Result<URL, AcquireError>> {
	function failed(message: string, cause?: unknown) {
		return Result.err(connectionError(privacy, config.endpoint, message, ATTACH_HINT, NONE_CLEANUP, cause));
	}
	const initial = validateEndpointUrl(config.endpoint, config.endpointPolicy);
	if (initial.isErr() || initial.value.protocol.startsWith('ws')) {
		return initial;
	}
	let url = initial.value;
	if (url.pathname === '/') {
		url.pathname = '/json/version';
	}
	for (let redirects = 1; ; redirects++) {
		const response = await Result.tryPromise({
			try: () => fetch(url, { redirect: 'manual', signal }),
			catch: (cause) => cause
		});
		if (response.isErr()) {
			return failed(`Browser discovery failed: ${formatUnknownError(response.error)}`, response.error);
		}
		const { status, headers } = response.value;
		if (status !== 200) {
			// EDGE_CASE: Cancelling an unread non-200 body frees the socket.
			await response.value.body?.cancel().catch(() => undefined);
			if (status < 300 || status >= 400) {
				return failed(`Browser discovery returned HTTP ${status}.`);
			}
			const location = headers.get('location');
			if (location === null) {
				return failed('Browser discovery redirected without a location.');
			}
			if (redirects > MAX_DISCOVERY_REDIRECTS) {
				return failed(`Browser discovery exceeded ${MAX_DISCOVERY_REDIRECTS} redirects.`);
			}
			const next = validateEndpointUrl(URL.parse(location, url)?.href ?? location, config.endpointPolicy);
			if (next.isErr()) {
				return next;
			}
			if (next.value.protocol.startsWith('ws')) {
				return failed('Browser discovery redirected to a non-HTTP URL.');
			}
			url = next.value;
			continue;
		}
		const body = await Result.tryPromise({
			try: (): Promise<JsonValue> => response.value.text().then((text): JsonValue => JSON.parse(text)),
			catch: () => 'InvalidJson' as const
		});
		if (body.isErr()) {
			return failed('Browser discovery returned no JSON version document.');
		}
		const { value } = body;
		if (!isRecord(value) || !isString(value.webSocketDebuggerUrl)) {
			return failed('Browser discovery returned no webSocketDebuggerUrl.');
		}
		return validateEndpointUrl(value.webSocketDebuggerUrl, config.endpointPolicy).andThen((found) =>
			found.protocol.startsWith('ws')
				? Result.ok(found)
				: failed('Browser discovery returned a non-WebSocket debugger URL.')
		);
	}
}

async function readActivePort(
	privacy: PrivacyVault,
	config: ConsentAttachConnectionConfig,
	signal: AbortSignal
): Promise<Result<URL, ConnectionFailedError>> {
	const path = join(config.userDataDir, DEVTOOLS_ACTIVE_PORT_FILE);
	const text = await Result.tryPromise({
		try: () => readFile(path, { encoding: 'utf8', signal }),
		catch: (cause) => cause
	});
	const [, digits, route] = /^(\d{1,5})\r?\n(\/devtools\/browser\/[\w-]+)\s*$/.exec(text.unwrapOr('')) ?? [];
	const port = Number(digits);
	return port > 0 && port <= 65_535
		? Result.ok(new URL(`ws://127.0.0.1:${port}${route}`))
		: Result.err(
				connectionError(
					privacy,
					`ws://127.0.0.1/`,
					`No valid ${DEVTOOLS_ACTIVE_PORT_FILE} in ${config.userDataDir}.`,
					CONSENT_HINT,
					NONE_CLEANUP,
					text.isErr() ? text.error : undefined
				)
			);
}

async function attachBrowser(
	params: AcquireBrowserParams,
	config: AttachConnectionConfig | ConsentAttachConnectionConfig
): Promise<Result<AcquiredBrowser, AcquireError>> {
	const { privacy } = params;
	const timeoutMs = config._tag === 'Attach' ? DEFAULT_LAUNCH_STARTUP_TIMEOUT_MS : config.consentTimeoutMs;
	const hint = config._tag === 'Attach' ? ATTACH_HINT : CONSENT_HINT;
	const deadline = AbortSignal.timeout(timeoutMs);
	const signal = AbortSignal.any([params.signal, deadline]);
	function classify(
		error: AcquireError,
		endpoint: string,
		cleanup: CleanupAttachment = NONE_CLEANUP,
		timedOut = deadline.aborted
	): AcquireError {
		if (params.signal.aborted) {
			return acquireAborted(params.signal, cleanup);
		}
		return connectionError(
			privacy,
			endpoint,
			timedOut ? `The browser connection was not ready within ${timeoutMs} ms.` : error.message,
			hint,
			cleanup,
			error
		);
	}
	const found =
		config._tag === 'Attach'
			? await discoverAttachWebSocket(privacy, config, signal)
			: await readActivePort(privacy, config, signal);
	if (found.isErr()) {
		const endpoint = config._tag === 'Attach' ? config.endpoint : 'ws://127.0.0.1/';
		return Result.err(signal.aborted ? classify(found.error, endpoint) : found.error);
	}
	const url = found.value;
	const connected = await connectWebSocketTransport({ endpoint: url.href, signal, timeoutMs });
	if (connected.isErr()) {
		return Result.err(classify(connected.error, url.href, connected.error.cleanup));
	}
	const stack = createCleanupStack(STDERR_ONLY);
	const connection = createCdpConnection({ transport: connected.value, cleanupReporter: STDERR_ONLY });
	stack.defer('close CDP connection', () => connection.close('Browser session closed.'));
	const lost = watchLoss(connection);
	const local = isLoopbackHost(url.hostname) ? 'Loopback' : 'Remote';
	const { outcome, abandon } = await startDriver(
		params,
		connection,
		config._tag === 'Attach'
			? { _tag: 'Attached', endpointLocal: local, viewport: DEFAULT_VIEWPORT }
			: { _tag: 'ConsentAttached', viewport: DEFAULT_VIEWPORT },
		{ _tag: 'Blank' },
		stack,
		signal
	);
	const ready = outcome.andThen((driver) => checkCancel(asSignal(params.signal), 'Acquire').map(() => driver));
	if (ready.isErr()) {
		// EDGE_CASE: Read the deadline before teardown, so a slow teardown cannot turn a startup failure into a timeout.
		const timedOut = deadline.aborted;
		const cleanup = await abandon();
		return Result.err(classify(ready.error, url.href, cleanup, timedOut));
	}
	const kind = config._tag === 'Attach' ? 'Direct' : 'Consent';
	const ownership = { _tag: 'Attached', kind, endpointLocal: local } as const;
	const child = { id: 1, driver: ready.value, stack, lost, ownership };
	return Result.ok(bindBrowser(child, async (failed) => asResult(failed), { _tag: 'Unavailable' }));
}

async function launchBrowser(
	params: AcquireBrowserParams,
	config: LaunchConnectionConfig
): Promise<Result<AcquiredBrowser, AcquireError>> {
	const leased = await acquireProfileLease(config.profile, params.killOps, params.signal);
	if (leased.isErr()) {
		return leased;
	}
	const profile = leased.value;
	const first = await launchChildLease(params, config, profile, {
		childId: 1,
		display: config.initialDisplay,
		initialAddress: { _tag: 'Blank' },
		signal: params.signal
	});
	if (first.isErr()) {
		return Result.err(attachAcquisitionCleanup(first.error.error, await profile.release(first.error.cleanup)));
	}
	const relaunch: Relaunch<LaunchedChild> =
		config.profile._tag === 'Temporary'
			? { _tag: 'Unavailable' }
			: {
					_tag: 'Available',
					async run(old, display, url, signal) {
						const retiring = await profile.writeState({ _tag: 'Retiring', childPgid: old.pgid });
						const closed = await old.stack.close();
						if (closed.isErr()) {
							return Result.err({ error: closed.error, cleanup: attachmentOf(closed) });
						}
						const idle = await retiring.andThenAsync(() => profile.writeState({ _tag: 'Replacing' }));
						if (idle.isErr()) {
							return Result.err({ error: idle.error, cleanup: NONE_CLEANUP });
						}
						return launchChildLease(params, config, profile, {
							childId: old.id + 1,
							display,
							initialAddress: { _tag: 'Restore', url },
							signal
						});
					}
				};
	return Result.ok(bindBrowser(first.value, profile.release, relaunch));
}

export async function acquireBrowserSession(
	params: AcquireBrowserParams
): Promise<Result<AcquiredBrowser, AcquireError>> {
	if (params.signal.aborted) {
		return Result.err(acquireAborted(params.signal));
	}
	const { connection } = params;
	return connection._tag === 'Launch' ? launchBrowser(params, connection) : attachBrowser(params, connection);
}
