import { execFile } from 'node:child_process';
import type { ChildProcess, ExecFileException } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

import { panic, Result } from 'better-result';

import {
	BROWSER_GRACEFUL_CLOSE_MS,
	PROCESS_EXIT_POLL_MS,
	PROCESS_EXIT_VERIFY_MS,
	PROCESS_KILL_GRACE_MS
} from './constants.ts';
import {
	CleanupFailedError,
	cleanupOf,
	extractCleanupFailure,
	formatUnknownError,
	refusedError,
	refusedFrom
} from './errors.ts';
import type { BrowserError, CleanupStepFailure } from './errors.ts';
import { errorCode, presence } from './guards.ts';
import { invokeObserver, writeStderrFallback } from './signal.ts';

export type Finalizer<E extends BrowserError = BrowserError> = () => Result<void, E> | Promise<Result<void, E>>;

export type CleanupReporter =
	| { readonly _tag: 'StderrOnly' }
	| { readonly _tag: 'Callback'; readonly fn: CleanupErrorReporter };

export type CleanupErrorReporter = (error: CleanupFailedError) => void;

export function reporterFor(onCleanupError: CleanupErrorReporter | undefined): CleanupReporter {
	return onCleanupError === undefined ? { _tag: 'StderrOnly' } : { _tag: 'Callback', fn: onCleanupError };
}

export interface CleanupStack extends AsyncDisposable {
	defer(step: string, fn: Finalizer): void;
	transfer(): CleanupStack;
	close(): Promise<Result<void, CleanupFailedError>>;
	[Symbol.asyncDispose](): Promise<void>;
}

type ReporterState = { readonly _tag: 'Idle' } | { readonly _tag: 'Reporting' };
let reporting: ReporterState = { _tag: 'Idle' };

function transitionReporter(event: 'BeginReport' | 'EndReport'): void {
	reporting = event === 'BeginReport' ? { _tag: 'Reporting' } : { _tag: 'Idle' };
}

export function reportCleanupError(reporter: CleanupReporter, error: CleanupFailedError): void {
	if (reporter._tag === 'StderrOnly' || reporting._tag === 'Reporting') {
		writeStderrFallback('cleanup failed', error.message);
		return;
	}
	transitionReporter('BeginReport');
	invokeObserver('onCleanupError', reporter.fn, error);
	transitionReporter('EndReport');
}

export function hasUnconfirmedTermination(error: CleanupFailedError): boolean {
	return error.failures.some((failure) => {
		if (failure.kind === 'ProcessTerminationUnconfirmed') {
			return true;
		}
		const nested = extractCleanupFailure(failure.error);
		return nested._tag === 'Failed' && hasUnconfirmedTermination(nested.error);
	});
}

interface CleanupEntry {
	readonly step: string;
	readonly fn: Finalizer;
}

type CloseResult = Result<void, CleanupFailedError>;

type CleanupStackState =
	| { readonly _tag: 'Open'; readonly entries: CleanupEntry[] }
	| { readonly _tag: 'Transferred' }
	| { readonly _tag: 'Closing'; readonly done: Promise<CloseResult> }
	| { readonly _tag: 'Closed'; readonly result: CloseResult };

type CleanupStackEvent =
	| { readonly _tag: 'Defer'; readonly entry: CleanupEntry }
	| { readonly _tag: 'Transfer' }
	| { readonly _tag: 'BeginClose'; readonly done: Promise<CloseResult> }
	| { readonly _tag: 'FinishClose'; readonly result: CloseResult };

const EMPTY_CLOSE = Promise.resolve(Result.ok());

export function createCleanupStack(reporter: CleanupReporter): CleanupStack {
	return makeStack(reporter, []);
}

function makeStack(reporter: CleanupReporter, entries: CleanupEntry[]): CleanupStack {
	let state: CleanupStackState = { _tag: 'Open', entries };

	function transition(event: Extract<CleanupStackEvent, { _tag: 'Transfer' | 'BeginClose' }>): CleanupEntry[];
	function transition(event: CleanupStackEvent): void;
	function transition(event: CleanupStackEvent): CleanupEntry[] | void {
		if (event._tag === 'FinishClose') {
			state = { _tag: 'Closed', result: event.result };
			return;
		}
		if (state._tag !== 'Open') {
			panic(`Cannot ${event._tag} a cleanup stack in state ${state._tag}.`);
		}
		const moved = state.entries;
		switch (event._tag) {
			case 'Defer':
				moved.push(event.entry);
				return;
			case 'Transfer':
				state = { _tag: 'Transferred' };
				return moved;
			case 'BeginClose':
				state = { _tag: 'Closing', done: event.done };
				return moved;
		}
	}

	async function drain(moved: CleanupEntry[], resolve: (result: CloseResult) => void): Promise<void> {
		const failures: CleanupStepFailure[] = [];
		for (let i = moved.length - 1; i >= 0; i--) {
			const { step, fn } = moved[i]!;
			const result = await Result.tryPromise({
				try: async () => fn(),
				catch: refusedFrom
			});
			const finalized = Result.flatten(result);
			if (finalized.isOk()) {
				continue;
			}
			const { error } = finalized;
			if (error._tag === 'CleanupFailed') {
				failures.push(...error.failures);
			} else {
				failures.push({ step, kind: 'Error', error });
			}
		}
		const cleanup = cleanupOf(failures);
		const result = cleanup._tag === 'Failed' ? Result.err(cleanup.error) : Result.ok();
		transition({ _tag: 'FinishClose', result });
		resolve(result);
	}

	function defer(step: string, fn: Finalizer): void {
		transition({ _tag: 'Defer', entry: { step, fn } });
	}

	function transfer(): CleanupStack {
		return makeStack(reporter, transition({ _tag: 'Transfer' }));
	}

	function close(): Promise<CloseResult> {
		switch (state._tag) {
			case 'Transferred':
				return EMPTY_CLOSE;
			case 'Closing':
				return state.done;
			case 'Closed':
				return Promise.resolve(state.result);
			case 'Open': {
				const { promise, resolve } = Promise.withResolvers<CloseResult>();
				const moved = transition({ _tag: 'BeginClose', done: promise });
				void drain(moved, resolve);
				return promise;
			}
		}
	}

	async function dispose(): Promise<void> {
		switch (state._tag) {
			case 'Open': {
				const result = await close();
				if (result.isErr()) {
					reportCleanupError(reporter, result.error);
				}
				return;
			}
			case 'Closing':
				await state.done;
				return;
			case 'Transferred':
			case 'Closed':
				return;
		}
	}

	return { defer, transfer, close, [Symbol.asyncDispose]: dispose };
}

export type ProcessGroupTarget =
	| { readonly _tag: 'PosixGroup'; readonly pid: number; readonly pgid: number }
	| { readonly _tag: 'WindowsTree'; readonly pid: number };

export type ProcessProbeState =
	| { readonly _tag: 'Alive' }
	| { readonly _tag: 'ConfirmedDead' }
	| { readonly _tag: 'PermissionDenied'; readonly detail: string };

export interface ProcessKillOps {
	readonly signalPosixGroup: (pgid: number, signal: 0 | 'SIGTERM' | 'SIGKILL') => ProcessProbeState;
	readonly runTaskkillTree: (pid: number, timeoutMs: number) => Promise<'Killed' | 'NotFound' | 'Failed'>;
	readonly probeWindowsTree: (pid: number, timeoutMs: number) => Promise<ProcessProbeState>;
	readonly sleep: (ms: number) => Promise<void>;
	readonly now: () => number;
}

export interface KillProcessGroupOptions {
	readonly graceMs?: number;
	readonly verifyMs?: number;
	readonly pollIntervalMs?: number;
	readonly ops?: ProcessKillOps;
}

export interface ProcessTerminated {
	readonly _tag: 'ConfirmedDead';
	readonly elapsedMs: number;
}

const ALIVE = { _tag: 'Alive' } as const;
const DEAD = { _tag: 'ConfirmedDead' } as const;
const WINDOWS_PROBE_TIMEOUT_MS = 500;
const CIM_COMMAND = [
	"$ErrorActionPreference = 'Stop';",
	'Get-CimInstance Win32_Process | ForEach-Object {',
	"$birth = if ($null -eq $_.CreationDate) { '-' } else { $_.CreationDate.ToUniversalTime().Ticks };",
	"'{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $birth",
	'}'
].join(' ');

export function signalProcess(pid: number, signal: 0 | 'SIGTERM' | 'SIGKILL'): ProcessProbeState {
	try {
		process.kill(pid, signal);
		return ALIVE;
	} catch (cause) {
		return errorCode(cause) === 'ESRCH' ? DEAD : { _tag: 'PermissionDenied', detail: formatUnknownError(cause) };
	}
}

type RunFile = (
	file: string,
	args: readonly string[],
	options: { readonly windowsHide: boolean },
	done: (error: ExecFileException | null, stdout: string) => void
) => Pick<ChildProcess, 'kill'>;

function runWindowsCommand(
	runFile: RunFile,
	file: string,
	args: readonly string[],
	timeout: number
): Promise<Result<string, ExecFileException>> {
	const { promise, resolve } = Promise.withResolvers<Result<string, ExecFileException>>();
	const child = runFile(file, args, { windowsHide: true }, function complete(error, stdout) {
		clearTimeout(timer);
		resolve(error === null ? Result.ok(stdout) : Result.err(error));
	});
	const timer = setTimeout(function retireHelper() {
		child.kill('SIGKILL');
		resolve(Result.err(Object.assign(new Error(`${file} timed out.`), { cmd: file })));
	}, Math.floor(timeout));
	return promise;
}

type WindowsIdentity = { readonly pid: number; readonly birth: bigint };
type WindowsRow =
	| { readonly _tag: 'Identified'; readonly identity: WindowsIdentity }
	| { readonly _tag: 'Unidentified' };

type WindowsTree = {
	readonly owned: Map<string, WindowsIdentity>;
	readonly alive: readonly number[];
};

function identityKey({ pid, birth }: WindowsIdentity): string {
	return `${pid}:${birth}`;
}

export function defaultProcessKillOps(runFile: RunFile = execFile): ProcessKillOps {
	const trees = new Map<number, WindowsTree>();

	function signalPosixGroup(pgid: number, signal: 0 | 'SIGTERM' | 'SIGKILL'): ProcessProbeState {
		return signalProcess(-pgid, signal);
	}

	async function runTaskkillTree(pid: number, timeoutMs: number): Promise<'Killed' | 'NotFound' | 'Failed'> {
		// EDGE_CASE: taskkill /T cannot walk down from an exited process, so each is named, but only a PID whose
		// creation time matched the last snapshot: an exited PID may belong to another process by now.
		const tree = presence(trees, pid);
		const targets = tree._tag === 'Present' ? tree.value.alive.flatMap((id) => ['/PID', String(id)]) : [];
		if (targets.length === 0) {
			return 'NotFound';
		}
		const result = await runWindowsCommand(runFile, 'taskkill.exe', [...targets, '/T', '/F'], timeoutMs);
		return result.isOk() ? 'Killed' : result.error.code === 128 ? 'NotFound' : 'Failed';
	}

	async function probeWindowsTree(pid: number, timeoutMs: number): Promise<ProcessProbeState> {
		const root = signalProcess(pid, 0);
		if (root._tag === 'PermissionDenied') {
			return root;
		}
		const result = await runWindowsCommand(
			runFile,
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-Command', CIM_COMMAND],
			timeoutMs
		);
		if (result.isErr()) {
			return { _tag: 'PermissionDenied', detail: formatUnknownError(result.error) };
		}

		const current = new Map<number, WindowsRow>();
		const children = new Map<number, WindowsRow[]>();
		for (const line of result.value.trim().split(/\r?\n/)) {
			const fields = /^(\d+) (\d+) (\d+|-)$/.exec(line);
			if (fields === null) {
				return { _tag: 'PermissionDenied', detail: 'Invalid CIM process snapshot.' };
			}
			const id = Number(fields[1]);
			const parent = Number(fields[2]);
			const row: WindowsRow =
				fields[3] === '-'
					? { _tag: 'Unidentified' }
					: { _tag: 'Identified', identity: { pid: id, birth: BigInt(fields[3]!) } };
			current.set(id, row);
			const siblings = children.get(parent) ?? [];
			siblings.push(row);
			children.set(parent, siblings);
		}

		const previous = presence(trees, pid);
		const owned = previous._tag === 'Present' ? previous.value.owned : new Map<string, WindowsIdentity>();
		const unidentified = {
			_tag: 'PermissionDenied',
			detail: 'CIM could not identify a process in the tree.'
		} as const;
		if (previous._tag === 'Absent') {
			const row = presence(current, pid);
			if (row._tag === 'Present' && (row.value._tag === 'Unidentified' || root._tag === 'ConfirmedDead')) {
				return unidentified;
			}
			// EDGE_CASE: Direct children can still name an already exited root PID.
			const identity =
				row._tag === 'Present' && row.value._tag === 'Identified' ? row.value.identity : { pid, birth: 0n };
			owned.set(identityKey(identity), identity);
		}
		const alive: number[] = [];
		for (const parent of owned.values()) {
			const live = presence(current, parent.pid);
			if (live._tag === 'Present') {
				if (live.value._tag === 'Unidentified') {
					return unidentified;
				}
				if (live.value.identity.birth !== parent.birth) {
					continue;
				}
				alive.push(parent.pid);
			}
			const descendants = presence(children, parent.pid);
			if (descendants._tag === 'Absent') {
				continue;
			}
			for (const row of descendants.value) {
				if (row._tag === 'Unidentified') {
					return unidentified;
				}
				const child = row.identity;
				if (child.birth >= parent.birth) {
					owned.set(identityKey(child), child);
				}
			}
		}
		if (alive.length > 0 || root._tag === 'Alive') {
			trees.set(pid, { owned, alive });
			return ALIVE;
		}
		trees.delete(pid);
		return DEAD;
	}

	return {
		signalPosixGroup,
		runTaskkillTree,
		probeWindowsTree,
		sleep,
		now: () => performance.now()
	};
}

function validPid(pid: number): boolean {
	return Number.isInteger(pid) && pid > 0 && pid <= 0x7fff_ffff;
}

export async function killProcessGroup(
	target: ProcessGroupTarget,
	{
		graceMs = PROCESS_KILL_GRACE_MS,
		verifyMs = PROCESS_EXIT_VERIFY_MS,
		pollIntervalMs = PROCESS_EXIT_POLL_MS,
		ops = defaultProcessKillOps()
	}: KillProcessGroupOptions = {}
): Promise<Result<ProcessTerminated, CleanupFailedError>> {
	const id = target._tag === 'PosixGroup' ? target.pgid : target.pid;
	if (!validPid(target.pid) || (target._tag === 'PosixGroup' && (!validPid(id) || id === 1))) {
		panic('Invalid PID or process group ID. POSIX group 1 addresses all processes.');
	}

	const started = ops.now();
	const graceEnd = started + graceMs;
	const end = graceEnd + verifyMs;

	function remaining(): number {
		return Math.max(0, end - ops.now());
	}

	async function pause(until: number): Promise<void> {
		const time = until - ops.now();
		if (time > 0) {
			await ops.sleep(Math.min(time, pollIntervalMs));
		}
	}

	async function posix(pgid: number): Promise<ProcessProbeState> {
		async function poll(until: number): Promise<ProcessProbeState> {
			let state = ops.signalPosixGroup(pgid, 0);
			// EDGE_CASE: macOS can report EPERM while a group is exiting.
			while (state._tag !== 'ConfirmedDead' && ops.now() < until) {
				await pause(until);
				state = ops.signalPosixGroup(pgid, 0);
			}
			return state;
		}
		let state = ops.signalPosixGroup(pgid, 0);
		if (state._tag === 'Alive' && remaining() > 0) {
			state = ops.signalPosixGroup(pgid, 'SIGTERM');
			if (state._tag === 'Alive') {
				state = await poll(graceEnd);
			}
			if (state._tag === 'Alive' && remaining() > 0) {
				state = ops.signalPosixGroup(pgid, 'SIGKILL');
			}
		}
		return state._tag === 'ConfirmedDead' || remaining() === 0 ? state : poll(end);
	}

	async function windows(pid: number): Promise<ProcessProbeState> {
		function probe(): Promise<ProcessProbeState> {
			const budget = Math.min(WINDOWS_PROBE_TIMEOUT_MS, Math.floor(remaining()));
			return budget < 1 ? Promise.resolve(ALIVE) : ops.probeWindowsTree(pid, budget);
		}
		let state = await probe();
		// EDGE_CASE: A kill can miss processes its tree walk cannot reach.
		while (state._tag === 'Alive' && remaining() >= 1) {
			const left = Math.floor(remaining());
			const verification = Math.min(WINDOWS_PROBE_TIMEOUT_MS, Math.max(1, Math.floor(left / 2)));
			const budget = Math.min(verifyMs, left - verification);
			if (budget >= 1) {
				await ops.runTaskkillTree(pid, budget);
			}
			state = await probe();
			if (state._tag === 'Alive') {
				await pause(end);
			}
		}
		return state;
	}

	const state = await (target._tag === 'PosixGroup' ? posix(id) : windows(id));
	if (state._tag === 'ConfirmedDead') {
		return Result.ok({ _tag: 'ConfirmedDead', elapsedMs: ops.now() - started });
	}
	const detail = state._tag === 'PermissionDenied' ? state.detail : 'Exit was not observed within the deadline.';
	const message = `Could not confirm termination of process group ${id}. ${detail}`;
	return Result.err(
		new CleanupFailedError({
			message,
			failures: [
				{ step: 'killProcessGroup', kind: 'ProcessTerminationUnconfirmed', error: refusedError(message) }
			]
		})
	);
}

export function computeBrowserTeardownBoundMs(): number {
	return BROWSER_GRACEFUL_CLOSE_MS + PROCESS_KILL_GRACE_MS + PROCESS_EXIT_VERIFY_MS;
}
