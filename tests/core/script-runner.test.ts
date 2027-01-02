import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { Result } from 'better-result';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import type { RefQuery } from '../../src/core/browser-wire.ts';
import { createCleanupStack } from '../../src/core/cleanup.ts';
import type { ClipboardReadBundle, CommandScriptSharedOps, PresentedCommandReply } from '../../src/core/commands.ts';
import { normalizePolicy } from '../../src/core/config.ts';
import type { OperationAllowance, ResolvedSessionPolicy, ToolProfile } from '../../src/core/config.ts';
import { BROWSER_MAX_SCRIPT_CALLS, BROWSER_TOOL_IDS, SCRIPT_RSS_POLL_OTHER_MS } from '../../src/core/constants.ts';
import { createWriteGate } from '../../src/core/control.ts';
import type { JobRuntime, PromptLookup, SessionReply } from '../../src/core/control.ts';
import type {
	EvaluationContext,
	EvaluatorArgs,
	EvaluatorOp,
	FoundRef,
	PhysicalWriteFailure,
	WriteTarget
} from '../../src/core/driver.ts';
import {
	abortedError,
	CleanupFailedError,
	cleanupFailures,
	cleanupOf,
	driverFailure,
	extractCleanupFailure,
	NONE_CLEANUP,
	PAGE_CHANGED_MESSAGE,
	PageChangedError,
	refusedError,
	WAIT_TIMEOUT_MESSAGES
} from '../../src/core/errors.ts';
import type { BrowserError, DriverError } from '../../src/core/errors.ts';
import type { JsonRecord, JsonValue } from '../../src/core/format.ts';
import type { PageFunctionResult } from '../../src/core/page-functions.ts';
import type {
	ActiveOperationAllowance,
	AdaptiveObservation,
	DiagnosticPrefix,
	PageController,
	PhysicalPrompt
} from '../../src/core/page.ts';
import { createJournalPublisher, createPrivacyVault, createTextProjector } from '../../src/core/privacy.ts';
import { createRuntimeCheck, createScriptCommandRunner, resolveScriptRuntime } from '../../src/core/script-runner.ts';
import { classifyRuntimeVersion } from '../../src/core/script-runtime.ts';
import type { ScriptRuntimeKind } from '../../src/core/script-runtime.ts';
import { sessionCounters, STALE_MESSAGE } from '../../src/core/session-machine.ts';
import type { DocumentIdentity, OwnerId, PromptId } from '../../src/core/session-machine.ts';
import { EMPTY_ACTIVITY, NAVIGATION_SETTLE_POLICY, runSettle } from '../../src/core/settle.ts';
import type { WaitCancel } from '../../src/core/signal.ts';
import { createStateCell } from '../../src/core/signal.ts';
import { resolveToolPlan } from '../../src/core/tool-schema.ts';
import type { ActStep } from '../../src/core/tool-schema.ts';
import {
	capturedImage,
	fixtureDocument,
	fixturePage,
	NON_INPUT,
	observed,
	sessionFixture,
	unexpected
} from '../fixtures/core.ts';
import { base } from '../fixtures/policy.ts';

const exec = promisify(execFile);
const IS_BUN = process.versions.bun !== undefined;
const EXECUTABLE = {
	_tag: IS_BUN ? 'BunVmOnly' : 'NodeRestricted',
	version: process.versions.bun ?? process.version,
	execPath: process.execPath
} satisfies ScriptRuntimeKind;
type Executable = Exclude<ScriptRuntimeKind, { _tag: 'Unavailable' }>;
const NONE = { _tag: 'None' } as const;

function findRuntime(mode: Executable['_tag'], command: string): ScriptRuntimeKind | typeof NONE {
	const found = spawnSync(command, ['-p', "process.execPath + '\\n' + (process.versions.bun ?? process.version)"], {
		encoding: 'utf8'
	});
	if (found.status !== 0) {
		return found.error && 'code' in found.error && found.error.code === 'ENOENT'
			? NONE
			: { _tag: 'Unavailable', reason: found.error?.message ?? found.stderr };
	}
	const [execPath, version] = found.stdout.trim().split('\n');
	if (!execPath || !version) {
		throw new Error('Runtime did not report its executable path and version.');
	}
	return classifyRuntimeVersion({ _tag: mode, execPath, version });
}

const host = classifyRuntimeVersion(EXECUTABLE);
const nodeCandidate = IS_BUN ? findRuntime('NodeRestricted', 'node') : host;
const bunCandidate = IS_BUN ? host : findRuntime('BunVmOnly', 'bun');
const NODE_24 = resolve('tmp/p0fix/n24.9.0/node_modules/.bin/node');
const OLD_NODE = resolve('tmp/node22/node_modules/node/bin/node');

function verify(runtime: Executable): Promise<ScriptRuntimeKind> {
	return resolveScriptRuntime({
		host:
			runtime._tag === 'NodeRestricted'
				? { _tag: 'Node', execPath: runtime.execPath }
				: { _tag: 'Bun', execPath: runtime.execPath, path: '' },
		platform: process.platform
	});
}

const posixTest = test.skipIf(process.platform === 'win32');
const RSS_AVAILABLE =
	process.platform === 'linux' ||
	(process.platform === 'darwin' && spawnSync('ps', ['-o', 'rss=', '-p', String(process.pid)]).status === 0);

if (nodeCandidate._tag === 'NodeRestricted') {
	const node = nodeCandidate;
	test('verified runtime picks Node for a Bun host and rejects a broken first Node', async () => {
		await mkdir('tmp', { recursive: true });
		const root = await mkdtemp(resolve('tmp/runtime-test-'));
		const path = join(root, process.platform === 'win32' ? 'node.exe' : 'node');
		try {
			const input = {
				host: { _tag: 'Bun', execPath: process.execPath, path: root },
				platform: process.platform
			} as const;
			if (process.platform === 'win32') {
				await copyFile(node.execPath, path);
			} else {
				await symlink(node.execPath, path, 'file');
			}
			expect(await resolveScriptRuntime(input)).toMatchObject({
				_tag: 'NodeRestricted',
				version: node.version,
				execPath: path
			});
			await rm(path);
			await writeFile(path, 'not a working Node executable\n');
			await chmod(path, 0o700);
			expect(await resolveScriptRuntime(input)).toMatchObject({ _tag: 'Unavailable' });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
}

if (bunCandidate._tag === 'BunVmOnly') {
	const bun = bunCandidate;
	test('a Bun-compiled host runs its own executable as the bun CLI', async () => {
		await mkdir('tmp', { recursive: true });
		const root = await mkdtemp(resolve('tmp/compiled-host-'));
		try {
			const entry = join(root, 'host.js');
			const app = join(root, process.platform === 'win32' ? 'host.exe' : 'host');
			await writeFile(entry, "console.log('host app');\n");
			await exec(bun.execPath, ['build', '--compile', entry, '--outfile', app], { cwd: root });
			expect(
				await resolveScriptRuntime({
					host: { _tag: 'Bun', execPath: app, path: '' },
					platform: process.platform
				})
			).toEqual({ _tag: 'BunVmOnly', execPath: app, version: bun.version });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
}

posixTest('a host executable that is not a bun CLI is reported by path', async () => {
	await mkdir('tmp', { recursive: true });
	const root = await mkdtemp(resolve('tmp/foreign-host-'));
	try {
		const app = join(root, 'host');
		await writeFile(app, '#!/bin/sh\necho host app\n');
		await chmod(app, 0o700);
		const runtime = await resolveScriptRuntime({
			host: { _tag: 'Bun', execPath: app, path: '' },
			platform: process.platform
		});
		expect(runtime).toMatchObject({ _tag: 'Unavailable', reason: expect.stringContaining(app) });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

posixTest('the Bun script child is started without .env loading', async () => {
	await mkdir('tmp', { recursive: true });
	const root = await mkdtemp(resolve('tmp/env-file-host-'));
	try {
		const app = join(root, 'host');
		const argument = join(root, 'argument');
		await writeFile(
			app,
			`#!/bin/sh\nif [ "$1" = --version ]; then echo 1.4.4; exit; fi\nprintf %s "$1" > '${argument}'\n`
		);
		await chmod(app, 0o700);
		await resolveScriptRuntime({ host: { _tag: 'Bun', execPath: app, path: '' }, platform: process.platform });
		expect(await readFile(argument, 'utf8')).toBe('--no-env-file');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('concurrent default callers join one verified runtime decision', async () => {
	const [first, second] = await Promise.all([resolveScriptRuntime(), resolveScriptRuntime()]);
	expect(first).toBe(second);
	expect(first._tag).toBe(nodeCandidate._tag === 'None' ? host._tag : nodeCandidate._tag);
});

const URL = 'https://example.test/';
const DOCUMENT = fixtureDocument();
const ACTION_DONE = { _tag: 'Completed', reply: { output: 'done', factInserts: [] }, settle: 'Done' } as const;
const SAMPLE: AdaptiveObservation = {
	document: DOCUMENT,
	publication: { _tag: 'Evidence' },
	screenshot: { _tag: 'Omitted', reason: 'RequestedNone' },
	state: '',
	title: 'example',
	problem: '',
	scroll: { top: 0, height: 0, view: 0, pct: 0 },
	facts: NONE
};
const CLIP: ClipboardReadBundle = {
	data: { text: 'clip', characterCount: 4, byteCount: 4, sha256: 'hash', contentTruncated: false },
	reply: { _tag: 'Reply', reply: { output: '', factInserts: [] } }
};
function clipboardText(text: string): CommandScriptSharedOps['readClipboard'] {
	return async () => Result.ok({ ...CLIP, data: { ...CLIP.data, text } });
}
const RESPONSE_BYTES = 512 * 1024;
const FRAME_REFUSAL = 'Script aborted: exceeded 524288-byte IPC frame limit.';

function fixture(
	runtime: ScriptRuntimeKind = EXECUTABLE,
	profile: ToolProfile = 'ChromeDirect',
	operations: (allowance: OperationAllowance) => ActiveOperationAllowance = (allowance) => ({
		_tag: 'Document',
		allowance
	}),
	host: { publicText(text: string): string; publicUrl(url: string): string } = {
		publicText: (text) => text,
		publicUrl: (url) => url
	}
) {
	const abort = new AbortController();
	const prompt = createStateCell<PromptLookup>(NONE);
	const displacement = createStateCell<'Current' | 'Displaced'>('Current');
	const deliveryStack = createCleanupStack({ _tag: 'StderrOnly' });
	const privacy = createPrivacyVault();
	const textProjector = createTextProjector(privacy, host);
	const journal = createJournalPublisher({ accountingMode: 'Shared', privacy, onJournal: NONE });
	const policy = normalizePolicy({
		...base,
		profile: { _tag: 'Explicit', profile },
		view:
			profile === 'ChromeDirect'
				? { _tag: 'Standalone' }
				: {
						_tag: 'Page',
						forms: profile === 'PagePlanning' ? 'Planning' : 'Direct'
					},
		scripting: 'Enabled',
		scriptRuntime: runtime
	}).unwrap();
	const snapshots: string[] = [];
	const commands: ActStep[] = [];
	const prefix: DiagnosticPrefix = [{ source: 'browser', through: 2 }];
	const counters = { steps: 0, calls: 0, accepts: 0, diagnosticEntries: 3 };
	const jobClaim = {
		access: 'Write',
		by: 'agent',
		attribution: { _tag: 'Shared' },
		// SAFETY: The fixture's job has this single owner epoch.
		epoch: 1 as OwnerId,
		jobId: 1
	} as const;
	const page = fixturePage({
		currentOperationAllowance: () => Result.ok(operations(policy.allowance)),
		async document() {
			return Result.ok(DOCUMENT);
		},
		async findRef() {
			return Result.ok({ _tag: 'Found', ref: 'r1e1' });
		}
	});
	const job: JobRuntime = {
		writeGate: createWriteGate({
			job: jobClaim,
			signal: abort.signal,
			getState: unexpected,
			onLateCleanup: unexpected,
			page
		}),
		job: jobClaim,
		commitIdentity: unexpected,
		checkCurrent() {
			return Result.ok();
		},
		counters: unexpected,
		execution: unexpected,
		chargeAction: unexpected,
		escalatePrompt: unexpected,
		answer: unexpected,
		answerInline: unexpected,
		withInlineDialogs: unexpected,
		deliveryStack,
		async awaitDisplacement(cancel) {
			return (await displacement.waitUntil((value) => value === 'Displaced', cancel, 'Script')).map(() => {});
		},
		openPrompt() {
			return prompt.get();
		},
		awaitPrompt(_, cancel) {
			return prompt.waitUntil((value) => value._tag === 'Open', cancel, 'Script');
		},
		finishScript() {
			return 'Clean';
		},
		progress() {
			return 'continue';
		},
		prompted() {
			return 'Unprompted';
		},
		reserve() {
			return Result.ok(++counters.steps);
		},
		dispatch(event) {
			if (event._tag === 'StepScript') {
				counters.calls++;
			}
			if (event._tag === 'SetScriptLog') {
				if (event.logs._tag !== 'Empty') {
					snapshots.push(event.logs.block);
				}
			}
			return Result.ok();
		},
		redeemDiagnostics(sampled) {
			expect(sampled).toBe(prefix);
			counters.diagnosticEntries -= 2;
			return Result.ok();
		},
		acceptItemsOnly() {
			counters.accepts++;
			return {
				_tag: 'Accepted',
				projection: { _tag: 'Items', items: [{ ref: 'r1e1', name: 'control', role: 'button' }] }
			};
		}
	};

	const shared: CommandScriptSharedOps = {
		async prepareStep() {
			return Result.ok(NAVIGATION_SETTLE_POLICY);
		},
		async runStep(step) {
			commands.push(step);
			return Result.ok(ACTION_DONE);
		},
		async observe() {
			return Result.ok(SAMPLE);
		},
		async runFind() {
			return Result.ok({
				count: 1,
				matches: [
					{ visible: true, text: 'result', pct: 50, point: { _tag: 'Point', value: { x: 12, y: 34 } } }
				],
				scrolled: false
			});
		},
		async runReadText() {
			return Result.ok({ found: 'Yes', truncated: 'No', redacted: 'text' });
		},
		async readDiagnostics() {
			return Result.ok({
				data: { entries: [{ message: 'one' }, { message: 'two' }], omittedCount: 0 },
				reply: { _tag: 'Diagnostics', prefix, reply: { output: '', factInserts: [] } }
			});
		},
		async readDownloads() {
			return Result.ok({ entries: [], output: '' });
		},
		async readTabs() {
			return Result.ok([{ index: 0, title: 'example', url: URL, active: true }]);
		},
		async readClipboard() {
			return Result.ok(CLIP);
		},
		async captureFinal(_, __, reply, fallback) {
			return Result.ok(fallback._tag === 'Fallback' ? fallback.value : { _tag: 'Reply', reply });
		}
	};
	const runner = createScriptCommandRunner({
		policy,
		runtimeCheck: createRuntimeCheck(async () => runtime),
		page,
		textProjector,
		journal
	});
	function run(code: string) {
		return runner.runScript({ command: { _tag: 'Script', code, screenshot: 'None' }, job, shared });
	}
	return { run, job, shared, page, prompt, displacement, privacy, journal, snapshots, commands, counters };
}

test('live allowance narrows actions and reads before target lookup or dispatch', async () => {
	const f = fixture(EXECUTABLE, 'ChromeDirect', (allowance) => ({
		_tag: 'Document',
		allowance: {
			...allowance,
			steps: new Set(['ActScroll']),
			reads: new Set(['ReadObserve'])
		}
	}));
	const lookup = vi.spyOn(f.page, 'findRef');
	const read = vi.spyOn(f.shared, 'runReadText');
	const prepare = vi.spyOn(f.shared, 'prepareStep');
	const result = await f.run(`
		const causes = [];
		for (const attempt of [
			() => browser.click({name: 'Save'}),
			() => browser.read({ref: {name: 'Save'}}),
			() => browser.scroll({edge: 'bottom'})
		]) {
			try { await attempt(); } catch (error) { causes.push(error.code); }
		}
		return [causes, (await browser.observe()).title];
	`);
	expect(returned(result)).toEqual([['Disallowed', 'Disallowed', 'Disallowed'], 'example']);
	expect(lookup).not.toHaveBeenCalled();
	expect(read).not.toHaveBeenCalled();
	expect(prepare).not.toHaveBeenCalled();
	expect(f.commands).toEqual([]);
});

test('browser-only allowance permits supported reads without a document', async () => {
	const f = fixture(EXECUTABLE, 'ChromeDirect', () => ({
		_tag: 'BrowserOnly',
		allowance: { steps: new Set(), reads: new Set(['ReadTabs']), bridge: new Set(['tabs']) }
	}));
	const doc = vi.spyOn(f.page, 'document');
	const result = await f.run(`
		let denial;
		try { await browser.observe(); } catch (error) { denial = error.code; }
		return [denial, (await browser.tabs()).tabs[0].index];
	`);
	expect(returned(result)).toEqual(['Disallowed', 0]);
	expect(doc).not.toHaveBeenCalled();
});

test('a script observe projects its URL through the host text projector exactly once', async () => {
	const f = fixture(undefined, undefined, undefined, {
		publicText: (text) => (text.startsWith('https://') ? `${text}|t` : text),
		publicUrl: (url) => `${url}|u`
	});
	expect(returned(await f.run(`return (await browser.observe()).url === ${JSON.stringify(URL + '|t')};`))).toBe(true);
});

test('a script catches a refusal that reports a replaced document as StaleOrChanged', async () => {
	const f = fixture();
	vi.spyOn(f.shared, 'observe').mockResolvedValue(
		Result.err(driverFailure(new Error('Inspected target navigated or closed')))
	);
	const result = await f.run(
		'try { await browser.observe(); } catch (error) { return [error.code, error.message, error.hint]; }'
	);
	expect(returned(result)).toEqual([
		'StaleOrChanged',
		PAGE_CHANGED_MESSAGE,
		'Call browser.observe() before retrying.'
	]);
});

function timedMs(step: ActStep): number {
	if (step._tag !== 'ActWait' || step.until._tag !== 'Time') {
		throw new Error('Expected a timed wait');
	}
	return step.until.milliseconds;
}

function failure<T, E>(result: Result<T, E>): E {
	if (result.isErr()) {
		return result.error;
	}
	throw new Error('Expected a failed result');
}

async function untilCancelled(cancel: WaitCancel) {
	return Result.err(failure(await createStateCell('Waiting').waitUntil(() => false, cancel)));
}

function checkedPid(block: string | undefined): number {
	const pid = Number(block);
	expect(pid).toBeGreaterThan(1);
	return pid;
}

function expectReaped(pid: number): void {
	expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
	expect(() => process.kill(-pid, 0)).toThrow(/ESRCH/);
}

type ScriptReply = Result<PresentedCommandReply | SessionReply, BrowserError>;

function outputOf(value: PresentedCommandReply | SessionReply): string {
	if ('reply' in value) {
		return value.reply.output;
	}
	return value._tag === 'Downloads' ? unexpected() : value.output;
}

function shown(result: ScriptReply): string {
	return outputOf(result.unwrap());
}

function returned(result: ScriptReply): JsonValue {
	const output = shown(result);
	expect(output).toContain('\nReturn:\n');
	return JSON.parse(output.split('\nReturn:\n')[1] ?? '');
}

function urlParity() {
	const tests = [
		() => {
			const url = new globalThis.URL('https://example.test');
			url.href = 'invalid';
			return url.href;
		},
		() => {
			const p = new URLSearchParams('a=1');
			const name = {
				toString() {
					throw new Error('Argument was coerced before the arity check.');
				}
			};
			// SAFETY: JS coerces objects; the omitted argument is deliberate.
			(p.append as (name: { toString(): string }, value?: string) => void)(name);
			return p.toString();
		},
		() => new URLSearchParams('q=a').has('q', undefined),
		() => {
			const p = new URLSearchParams('q=a&q=b');
			p.delete('q', undefined);
			return p.toString();
		},
		() => new URLSearchParams({ ['__proto__']: '1', value: 'false' }).toString(),
		() => new globalThis.URL('/路径', 'https://example.test').href,
		() => globalThis.URL.parse('/p', 'https://example.test')?.pathname,
		() => [globalThis.URL.canParse('invalid'), globalThis.URL.canParse('/x', 'https://example.test')],
		() => {
			const url = new globalThis.URL('https://example.test/?a=1');
			url.searchParams.append('a', '二');
			return url.href;
		},
		() => {
			const url = new globalThis.URL('https://example.test/');
			const p = url.searchParams;
			url.search = '?a=1';
			return [...p];
		},
		() => {
			const p = new URLSearchParams([
				['b', '2'],
				['a', '3'],
				['a', '1']
			]);
			p.sort();
			return [p.size, p.getAll('a'), p.toString()];
		},
		() => {
			try {
				const p = new URLSearchParams();
				// SAFETY: The missing callback is deliberate.
				(p.forEach as (callback?: () => void) => void).call(p);
				return 'no throw';
			} catch (error) {
				return error instanceof TypeError ? error.name : 'other';
			}
		},
		() => {
			const p = new URLSearchParams('a=1');
			const seen: string[] = [];
			p.forEach((value, key) => {
				seen.push(key + value);
				if (key === 'a') {
					p.append('b', '2');
				}
			});
			return seen;
		}
	];
	return tests.map((fn) => {
		try {
			return { ok: true, value: fn() };
		} catch (error) {
			if (!(error instanceof TypeError)) {
				throw error;
			}
			return { ok: false, name: error.name, message: error.message, guestTypeError: error instanceof TypeError };
		}
	});
}

for (const runtime of [
	nodeCandidate,
	bunCandidate,
	nodeCandidate._tag !== 'None' &&
	(nodeCandidate._tag !== 'NodeRestricted' || nodeCandidate.version !== 'v24.9.0') &&
	existsSync(NODE_24)
		? findRuntime('NodeRestricted', NODE_24)
		: NONE
]) {
	if (runtime._tag === 'None' || runtime._tag === 'Unavailable') {
		continue;
	}
	test('native URL parity and verified production exchange: ' + runtime.version, async () => {
		const proof = await verify(runtime);
		expect(proof).toEqual(runtime);
		const source = '(' + urlParity.toString() + ')()';
		const { stdout } = await exec(runtime.execPath, ['-e', 'console.log(JSON.stringify(' + source + '))']);
		const f = fixture(proof);
		expect(returned(await f.run('return ' + source))).toEqual(JSON.parse(stdout));
		if (runtime._tag === 'NodeRestricted') {
			expect(
				returned(
					await f.run(`
				try { void ({}).__proto__; return "allowed"; }
				catch (error) { return error.code; }
			`)
				)
			).toBe('ERR_PROTO_ACCESS');
		}
		expect(
			f.journal.recent().flatMap((event) => (event.type === 'script_sandbox_degraded' ? [event.details] : []))
		).toEqual(runtime._tag === 'BunVmOnly' ? [{ missingBoundary: 'fs_permission_lock' }] : []);
	});
}

test('runtime minimums are Node 24.9 and Bun 1.4', () => {
	const cases = [
		['NodeRestricted', 'v24.8.0'],
		['NodeRestricted', 'v24.9.0'],
		['BunVmOnly', '1.3.9'],
		['BunVmOnly', '1.4.4']
	] as const;
	expect(cases.map(([_tag, version]) => classifyRuntimeVersion({ _tag, execPath: 'runtime', version })._tag)).toEqual(
		['Unavailable', 'NodeRestricted', 'Unavailable', 'BunVmOnly']
	);
});

if (nodeCandidate._tag !== 'None' && existsSync(OLD_NODE)) {
	test('minimum Node is 24.9.0', async () => {
		expect(await verify({ _tag: 'NodeRestricted', execPath: OLD_NODE, version: '' })).toMatchObject({
			_tag: 'Unavailable',
			reason: expect.stringContaining('24.9.0')
		});
	});
}

test('script-concurrent-prompt-queue retains a single physical click through a successor prompt', async () => {
	const f = lifecycleFixture();
	const running = f.run(`
		const [click, observe] = await Promise.all([browser.click("r1e1"), browser.observe()]);
		return [click, observe, await browser.dialog("accept"), await browser.dialog("accept")];
	`);
	await beforeExit(f.entered.promise, running);
	const next = consumed(() => f.physical.resolve(Result.ok()));
	f.open(
		1,
		consumed(() => f.open(2, next, 'prompt')),
		'prompt'
	);
	const p1 = { kind: 'prompt', message: '1' };
	expect(returned(await running)).toEqual([
		{ ok: true, dialog: p1 },
		{
			url: URL,
			title: '',
			scroll: { top: 0, height: 0, view: 0, pct: 0 },
			dialog: p1,
			facts: null,
			refs: []
		},
		{ ok: true, dialog: { ...p1, message: '2' } },
		{ ok: true, url: URL }
	]);
	expect(f.released).toHaveBeenCalledTimes(1);
	expect(next).toHaveBeenCalledTimes(1);
	expect(f.journal.recent().flatMap((event) => (event.type === 'script' ? [event.details.calls] : []))).toEqual([4]);
	expect(f.authority.cell.get().pendingDispatches.size).toBe(0);
});

test.each([127, 128, 129])('script concurrent call budget: %i', async (n) => {
	const f = fixture();
	const result = await f.run(
		`return (await Promise.all(Array.from({ length: ${n} }, () => browser.observe()))).length;`
	);
	if (n < 129) {
		expect(returned(result)).toBe(n);
		expect(f.counters.steps).toBe(n);
	} else {
		expect(shown(result)).toContain('exceeded 128-call limit');
		expect(f.counters.steps).toBeLessThan(129);
	}
	expect(f.prompt.listenerCount()).toBe(0);
});

test.each([false, true])(
	'script-resume-while-next-call-pending: spinning=%s',
	async (spinning) => {
		const f = fixture();
		let began = 0;
		f.shared.runStep = async function wait(step, _, __, cancel) {
			if (step._tag !== 'ActWait' || cancel._tag !== 'Signal') {
				throw new Error('Expected owned wait');
			}
			began = performance.now();
			return sleep(timedMs(step), undefined, { signal: cancel.signal }).then(
				() => Result.ok(ACTION_DONE),
				() => Result.err(abortedError('Read', 'wait cancelled'))
			);
		};
		const result = await f.run(`
		const first = browser.observe();
		const later = browser.wait(1000);
		first.then(() => { ${spinning ? 'while (true) {}' : 'return 42;'} });
		await later; return "ok";
	`);
		const elapsed = performance.now() - began;
		expect(began).toBeGreaterThan(0);
		if (spinning) {
			expect(shown(result)).toContain('exceeded 250ms synchronous CPU limit');
			expect(elapsed).toBeGreaterThan(1200);
			expect(elapsed).toBeLessThan(7000);
		} else {
			expect(returned(result)).toBe('ok');
			expect(elapsed).toBeGreaterThanOrEqual(950);
		}
		expect(f.prompt.listenerCount()).toBe(0);
		// EDGE_CASE: The spin is limited by CPU time, so a busy machine can outlast the default test timeout.
	},
	15_000
);

function lifecycleFixture(
	runtime: ScriptRuntimeKind = EXECUTABLE,
	overrides: Partial<PageController> = {},
	variant: 'Default' | 'Scoped' | 'CloseFails' = 'Default',
	fillPolicy: Partial<Pick<ResolvedSessionPolicy, 'askUser' | 'credentials' | 'sourceConstants'>> = {},
	runtimeCheck = createRuntimeCheck(async () => runtime)
) {
	const physical = Promise.withResolvers<Result<void, PhysicalWriteFailure>>();
	const entered = Promise.withResolvers<void>();
	const cancelled = Promise.withResolvers<void>();
	const released = vi.fn((): Result<void, DriverError> => Result.ok());
	const journaled: string[] = [];
	const page: Partial<PageController> = {
		currentDriverPublication() {
			return Result.ok(f.readTarget().document);
		},
		publishedRefEpoch() {
			return { _tag: 'Found', epoch: 1 };
		},
		async checkedClickRef(target, request, gate) {
			gate.signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
			return (
				await gate.runUnit({
					_tag: 'Input',
					...request.unit,
					target,
					check: { _tag: 'Standard' },
					cleanup: { _tag: 'Required', release: released },
					submit() {
						entered.resolve();
						return physical.promise;
					}
				})
			).map(() => ({ _tag: 'Activated' }));
		},
		async waitForChange() {
			return Result.ok();
		},
		async readClipboard() {
			return Result.err(refusedError('Clipboard unavailable.'));
		},
		async capture() {
			return Result.err(new PageChangedError({ message: 'No final observation.' }));
		},
		...overrides
	};
	const f = sessionFixture({
		policy: normalizePolicy({
			...base,
			...fillPolicy,
			scripting: 'Enabled',
			scriptRuntime: runtime,
			accounting: { _tag: variant === 'Scoped' ? 'Scoped' : 'Shared', maxSteps: 320 }
		}).unwrap(),
		page,
		commands: 'Real',
		scriptRunner: {
			_tag: 'Enabled',
			create(page, policy, textProjector, journal) {
				journal.subscribe((event) => journaled.push(event.type));
				return createScriptCommandRunner({
					page,
					policy,
					runtimeCheck,
					textProjector,
					journal
				});
			}
		}
	});
	onTestFinished(async function closeFixture() {
		const closed = await f.session.close();
		if (variant !== 'CloseFails') {
			closed.unwrap();
		}
	});
	function run(code: string, signal?: AbortSignal) {
		return f.session.dispatch(
			BROWSER_TOOL_IDS.script,
			{ code, screenshot: 'none' },
			{ signal, sessionId: 'script-test' }
		);
	}
	async function awaitScriptLog(block: string, running: Promise<ScriptReply>): Promise<void> {
		const observed = Promise.withResolvers<void>();
		const dispose = f.authority.cell.subscribe(function observe(state) {
			for (const execution of state.executions.values()) {
				if (execution._tag === 'Script' && execution.logs._tag !== 'Empty' && execution.logs.block === block) {
					observed.resolve();
					break;
				}
			}
		});
		try {
			await beforeExit(observed.promise, running);
		} finally {
			dispose();
		}
	}
	return { ...f, physical, entered, cancelled, released, journaled, run, awaitScriptLog };
}

test('the first browser_script call verifies the runtime once for every later call', async () => {
	const probe = vi.fn(async () => EXECUTABLE);
	const check = createRuntimeCheck(probe);
	const f = lifecycleFixture(EXECUTABLE, {}, 'Default', {}, check);
	expect(probe).not.toHaveBeenCalled();
	expect(check.current()).toEqual({ _tag: 'Unverified' });
	for (let call = 0; call < 2; call++) {
		expect((await f.run('return 1;')).isOk()).toBe(true);
	}
	expect(probe).toHaveBeenCalledOnce();
	expect(check.current()).toEqual({ _tag: 'Settled', runtime: EXECUTABLE });
});

test('a runtime that fails verification refuses every browser_script call with its reason', async () => {
	const reason = 'Node 24.9.0 or newer is required (node reported v22.0.0).';
	const probe = vi.fn(async (): Promise<ScriptRuntimeKind> => ({ _tag: 'Unavailable', reason }));
	const f = lifecycleFixture(EXECUTABLE, {}, 'Default', {}, createRuntimeCheck(probe));
	for (let call = 0; call < 2; call++) {
		expect(await f.run('return 1;')).toMatchObject({
			error: { _tag: 'CommandFailed', cause: { _tag: 'Refused', message: reason } }
		});
	}
	expect(probe).toHaveBeenCalledOnce();
	expect(f.journaled).not.toContain('script');
});

test('a call cancelled during verification aborts at once and the verification still settles', async () => {
	const probing = Promise.withResolvers<ScriptRuntimeKind>();
	const probe = vi.fn(() => probing.promise);
	const check = createRuntimeCheck(probe);
	const f = lifecycleFixture(EXECUTABLE, {}, 'Default', {}, check);
	const caller = new AbortController();
	const running = f.run('return 1;', caller.signal);
	await vi.waitFor(() => expect(check.current()._tag).toBe('Verifying'));
	caller.abort('caller left');
	expect(await running).toMatchObject({
		error: { _tag: 'CommandFailed', cause: { _tag: 'Aborted', reason: 'caller left' } }
	});
	probing.resolve(EXECUTABLE);
	await vi.waitFor(() => expect(check.current()._tag).toBe('Settled'));
	expect((await f.run('return 1;')).isOk()).toBe(true);
	expect(probe).toHaveBeenCalledOnce();
});

test.each([
	[
		'take',
		'The user is controlling the page, so this step did not run. Wait for the next message when they hand control back.'
	],
	['release', STALE_MESSAGE]
] as const)('host %s does not wait for the runtime verification', async (move, output) => {
	const probing = Promise.withResolvers<ScriptRuntimeKind>();
	const check = createRuntimeCheck(() => probing.promise);
	const f = lifecycleFixture(
		EXECUTABLE,
		{
			capture: capturing(() => f.readTarget()),
			async downloads() {
				return Result.ok({ items: [], total: 0 });
			}
		},
		'Default',
		{ askUser: 'Enabled' },
		check
	);
	const turn = { session: 'script-test', order: 1 };
	(await f.session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
	const running = f.run('return 1;');
	await vi.waitFor(() => expect(check.current()._tag).toBe('Verifying'));
	const moved =
		move === 'take'
			? await f.session.host.take('person wants control', f.session.host.current().owner.claim)
			: await f.session.host.drive({ _tag: 'Release', turn });
	expect(moved.isOk()).toBe(true);
	expect((await running).unwrap()).toEqual({ _tag: 'Done', output });
	expect(check.current()._tag).toBe('Verifying');
	probing.resolve(EXECUTABLE);
});

test('an already-cancelled runScript never probes the runtime', async () => {
	const f = fixture();
	const probe = vi.fn(async () => EXECUTABLE);
	const runner = createScriptCommandRunner({
		policy: normalizePolicy({ ...base, scripting: 'Enabled', scriptRuntime: EXECUTABLE }).unwrap(),
		runtimeCheck: createRuntimeCheck(probe),
		page: fixturePage({}),
		textProjector: createTextProjector(f.privacy, { publicText: (text) => text, publicUrl: (url) => url }),
		journal: f.journal
	});
	const cancelled = new AbortController();
	cancelled.abort('caller left');
	const result = await runner.runScript({
		command: { _tag: 'Script', code: 'return 1;', screenshot: 'None' },
		job: {
			...f.job,
			writeGate: createWriteGate({
				job: f.job.job,
				signal: cancelled.signal,
				getState: unexpected,
				onLateCleanup: unexpected,
				page: fixturePage({})
			})
		},
		shared: f.shared
	});
	expect(failure(result)).toMatchObject({ _tag: 'Aborted', reason: 'caller left' });
	expect(probe).not.toHaveBeenCalled();
});

test('live narrowing during preparation prevents the real executor from dispatching a click', async () => {
	const canClick = new Set(['ActClick'] as const);
	const checkedClickRef = vi.fn(async function () {
		return Result.ok({ _tag: 'Activated' } as const);
	});
	const f = lifecycleFixture(EXECUTABLE, {
		currentOperationAllowance() {
			return Result.ok({
				_tag: 'Document',
				allowance: { steps: canClick, reads: new Set(), bridge: new Set(['click']) }
			});
		},
		async actionPolicy() {
			canClick.clear();
			return Result.ok(NAVIGATION_SETTLE_POLICY);
		},
		checkedClickRef
	});
	const result = await f.run('try { await browser.click("r1e1"); } catch (error) { return error.code; }');
	expect(returned(result)).toBe('Disallowed');
	expect(checkedClickRef).not.toHaveBeenCalled();
});

function consumed(effect: () => void = () => {}) {
	return vi.fn(async function answer() {
		effect();
		return Result.ok({ _tag: 'Consumed' } as const);
	});
}

function abortedNavigation(f: ReturnType<typeof lifecycleFixture>, disposition: PhysicalWriteFailure['disposition']) {
	return consumed(() =>
		f.physical.resolve(Result.err({ cause: refusedError('net::ERR_ABORTED'), disposition, cleanup: NONE_CLEANUP }))
	);
}

function uncertainClick(): PhysicalWriteFailure {
	return {
		cause: refusedError('Uncertain click.'),
		disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
		cleanup: NONE_CLEANUP
	};
}

test('script-exit-with-inflight-write joins release and preserves submitted progress', async () => {
	const f = lifecycleFixture();
	const cancel = new AbortController();
	const running = f.run('return await browser.click("r1e1");', cancel.signal);
	await beforeExit(f.entered.promise, running);
	cancel.abort('test cancellation');
	expect(f.released).not.toHaveBeenCalled();
	f.physical.resolve(Result.err(uncertainClick()));
	expect(failure(await running)).toMatchObject({
		_tag: 'CommandFailed',
		cause: { _tag: 'Aborted' },
		progress: { completedSteps: 0, currentUnit: { _tag: 'SubmittedUncertain', op: 'click' } }
	});
	expect(f.released).toHaveBeenCalledTimes(1);
	expect(f.authority.cell.get().executions.size).toBe(0);
});

test('a successful click completes its write step before a catchable clipboard refusal', async () => {
	const f = lifecycleFixture();
	const running = f.run(`
		await browser.click("r1e1");
		try { await browser.clipboard(); } catch (error) { return error.code; }
	`);
	await beforeExit(f.entered.promise, running);
	f.physical.resolve(Result.ok());
	expect(returned(await running)).toBe('Refused');
	expect(f.released).toHaveBeenCalledTimes(1);
});

test('answering a transferred script prompt delivers the original write failure', async () => {
	const f = lifecycleFixture();
	const running = f.run('return await browser.click("r1e1");');
	await beforeExit(f.entered.promise, running);
	f.open(
		1,
		consumed(() => f.physical.resolve(Result.err(uncertainClick())))
	);
	expect((await running).unwrap()._tag).toBe('Prompt');
	expect(f.released).not.toHaveBeenCalled();
	const resolved = await f.session.dispatch(BROWSER_TOOL_IDS.act, {
		steps: [{ action: 'dialog', decision: 'accept' }]
	});
	expect(failure(resolved)).toMatchObject({
		_tag: 'CommandFailed',
		cause: { _tag: 'Refused', message: 'Uncertain click.' },
		progress: { completedSteps: 0, currentUnit: { _tag: 'SubmittedUncertain', op: 'click' } }
	});
	expect(f.released).toHaveBeenCalledTimes(1);
	expect(f.authority.cell.get().pendingDispatches.size).toBe(0);
});

async function beforeExit(witness: Promise<void>, running: Promise<ScriptReply>): Promise<void> {
	await Promise.race([
		witness,
		running.then((result) => {
			throw new Error(
				'Script finished before it was ready: ' +
					(result.isErr() ? result.error.message : outputOf(result.value))
			);
		})
	]);
}

function blockedClipboard() {
	const reading = Promise.withResolvers<void>();
	const clipboard = Promise.withResolvers<Result<string, DriverError>>();
	function readClipboard() {
		reading.resolve();
		return clipboard.promise;
	}
	return { reading: reading.promise, resolve: clipboard.resolve, readClipboard };
}

test.each(['wait', 'click', 'suspended read'] as const)(
	'caller cancellation preserves real cancelWait failure during %s',
	async (op) => {
		const waiting = Promise.withResolvers<void>();
		const physical = Promise.withResolvers<void>();
		const send = vi.fn(async () => {
			physical.reject(new Error('The quiet wait did not stop.'));
			return Result.err(refusedError('Driver could not cancel the quiet wait.'));
		});
		const f = lifecycleFixture(
			EXECUTABLE,
			{
				settle,
				waitForChange(limitMs, cancel) {
					return settle(limitMs, NAVIGATION_SETTLE_POLICY, 'Action', cancel);
				},
				async readClipboard(_, cancel) {
					return (await settle(3000, NAVIGATION_SETTLE_POLICY, 'Action', cancel)).map(() => 'clipboard');
				}
			},
			'CloseFails'
		);
		async function settle(
			limitMs: number,
			policy: Parameters<PageController['settle']>[1],
			quietProfile: Parameters<PageController['settle']>[2],
			cancel: WaitCancel
		): Promise<Result<void, DriverError>> {
			const { document } = f.readTarget();
			const activity = createStateCell(EMPTY_ACTIVITY);
			const slot = {
				_tag: 'Ready',
				activeId: document.generation,
				document,
				activityNow: () => activity.get(),
				subscribeActivity: (listener: (value: typeof EMPTY_ACTIVITY) => void) => activity.subscribe(listener),
				navigationStop: { _tag: 'Available', operations: { stop: async () => Result.ok() } },
				publish: () => Result.ok(),
				startQuiet() {
					waiting.resolve();
					return {
						token: 1,
						result: new Promise<never>(() => {}),
						physicallySettled: physical.promise,
						cancelWait: { _tag: 'Supported', send },
						retireLease: () => Promise.resolve(Result.ok())
					} as const;
				}
			} as const;
			const outcome = await runSettle({
				limitMs,
				policy,
				quietProfile,
				cancelSignal: cancel,
				mode: { _tag: 'Quiet' },
				getSlot: () => slot,
				subscribeSlot(listener) {
					listener(slot);
					return () => {};
				},
				subscribeEnded: () => () => {},
				nextToken: () => 1,
				onJournal() {}
			});
			return outcome._tag === 'Aborted' ? Result.err(outcome.error) : Result.ok();
		}
		const cancel = new AbortController();
		const operations = {
			wait: 'await browser.wait(3000);',
			click: 'await browser.click("r1e1");',
			'suspended read':
				'try { await browser.clipboard(); } catch (error) { browser.log("blocked"); } await new Promise(() => {});'
		} as const;
		const running = f.run(operations[op], cancel.signal);
		f.physical.resolve(Result.ok());
		await beforeExit(waiting.promise, running);
		if (op === 'suspended read') {
			f.open(1, consumed());
			await f.awaitScriptLog('blocked', running);
		}
		cancel.abort('Caller interrupted the script.');
		const error = failure(await running);
		expect(error).toMatchObject({
			_tag: 'CommandFailed',
			cause: { _tag: 'Aborted', message: 'Caller interrupted the script.' },
			progress: { completedSteps: 0 }
		});
		expect(send).toHaveBeenCalledTimes(1);
		expect(cleanupFailures(extractCleanupFailure(error))).toMatchObject([
			{ step: 'settle-quiet-join', error: { message: 'The quiet wait did not stop.' } },
			{ step: 'settle-cancel-wait', error: { message: 'Driver could not cancel the quiet wait.' } }
		]);
		expect(failure(await f.session.close())._tag).toBe('CleanupFailed');
	}
);

test('retiring a suspended read after normal guest exit fails on its abort cleanup before observing', async () => {
	const f = fixture();
	const captured = vi.spyOn(f.shared, 'captureFinal');
	const entered = Promise.withResolvers<void>();
	const cleanup = cleanupOf([{ step: 'cancel read', kind: 'Error', error: refusedError('Read did not cancel.') }]);
	f.shared.readClipboard = async (_, cancel) => {
		entered.resolve();
		await untilCancelled(cancel);
		return Result.err(abortedError('Read', 'Read retired.', cleanup));
	};
	const promptOpened = logged(
		f,
		(block) => block === 'PromptOpen',
		() => f.prompt.set(NONE)
	);
	const running = f.run(`
		try { await browser.clipboard(); } catch (error) { browser.log(error.code); }
		return "done";
	`);
	await beforeExit(entered.promise, running);
	f.prompt.set({
		_tag: 'Open',
		openingId: 1,
		prompt: {
			// SAFETY: This fixture opens one prompt.
			id: 1 as PromptId,
			generation: DOCUMENT.generation,
			address: DOCUMENT.url,
			kind: 'alert',
			message: '1',
			defaultValue: ''
		}
	});
	await promptOpened;
	expect(cleanupFailures(extractCleanupFailure(failure(await running)))).toMatchObject([
		{ step: 'cancel read', error: { message: 'Read did not cancel.' } }
	]);
	expect(captured).not.toHaveBeenCalled();
	expect(failure(await f.job.deliveryStack.close()).failures).toMatchObject([
		{ step: 'cancel read', error: { message: 'Read did not cancel.' } }
	]);
	expect(f.prompt.listenerCount()).toBe(0);
});

test('an unknown click outcome ends the script past its catch', async () => {
	const f = lifecycleFixture(EXECUTABLE, {
		async checkedClickRef() {
			return Result.ok({ _tag: 'OutcomeUnknown' });
		}
	});
	const output = shown(await f.run('try { await browser.click("r1e1"); } catch (error) {} return "after";'));
	expect(output).toContain('Click outcome unknown. Verify the result before any retry.');
	expect(output).not.toContain('after');
});

test.each(['cancellation', 'document change', 'after dismissal'] as const)(
	'a settled click stays complete during URL lookup: %s',
	async (interruption) => {
		const lookup = Promise.withResolvers<void>();
		const cancel = new AbortController();
		const settle = vi.fn(async () => Result.ok());
		const f = lifecycleFixture(EXECUTABLE, {
			settle,
			async document(signal) {
				if (settle.mock.calls.length === 0) {
					return Result.ok(f.readTarget().document);
				}
				lookup.resolve();
				return interruption === 'document change'
					? Result.err(new PageChangedError({ message: 'Redirect during URL lookup.' }))
					: untilCancelled(signal);
			}
		});
		const running = f.run(
			interruption === 'after dismissal'
				? 'await browser.click("r1e1"); await browser.dialog("dismiss");'
				: 'await browser.click("r1e1");',
			cancel.signal
		);
		if (interruption === 'after dismissal') {
			await beforeExit(f.entered.promise, running);
			f.open(1, abortedNavigation(f, { _tag: 'Applied', units: { _tag: 'Single' } }), 'beforeunload');
		} else {
			f.physical.resolve(Result.ok());
		}
		await beforeExit(lookup.promise, running);
		if (interruption !== 'document change') {
			cancel.abort('URL lookup interrupted.');
		}
		const result = await running;
		if (interruption === 'document change') {
			expect(shown(result)).toBe('Redirect during URL lookup.');
		} else {
			expect(failure(result)).toMatchObject({
				_tag: 'CommandFailed',
				cause: { _tag: 'Aborted' },
				progress: { completedSteps: 1, currentUnit: { _tag: 'Idle' } }
			});
		}
		expect(settle).toHaveBeenCalledTimes(1);
		expect(f.released).toHaveBeenCalledTimes(1);
	}
);

test.each([refusedError('Read refused.'), new PageChangedError({ message: 'Redirect after dialog.' })])(
	'a blocked read returning $_tag still settles the answered dialog and returns the refreshed URL',
	async (error) => {
		const clipboard = blockedClipboard();
		let url = URL;
		const settle = vi.fn(async () => {
			url = URL + 'after';
			return Result.ok();
		});
		const f = lifecycleFixture(EXECUTABLE, {
			settle,
			async document() {
				return Result.ok({ ...f.readTarget().document, url });
			},
			readClipboard: clipboard.readClipboard
		});
		const running = f.run(`
			try { await browser.clipboard(); } catch (error) {
				if (error.code !== "PromptOpen") throw error;
			}
			return await browser.dialog("accept");
		`);
		await beforeExit(clipboard.reading, running);
		f.open(
			1,
			consumed(() => clipboard.resolve(Result.err(error))),
			'confirm'
		);
		expect(returned(await running)).toEqual({ ok: true, url: URL + 'after' });
		expect(settle).toHaveBeenCalledTimes(1);
	}
);

const TERMINALS = { Ok: 'return "done";', Thrown: 'throw new Error("done");' } as const;

async function expectDrained(runtime: ScriptRuntimeKind, kind: keyof typeof TERMINALS, gate: string) {
	const operations: (string | number)[] = [];
	const f = lifecycleFixture(runtime, {
		async readClipboard() {
			operations.push('clipboard');
			return Result.ok('\x01'.repeat(64 * 1024));
		},
		async waitForChange(milliseconds) {
			operations.push(milliseconds);
			return Result.ok();
		}
	});
	f.physical.resolve(Result.ok());
	f.released.mockImplementation(function releaseClick() {
		operations.push('click');
		return Result.ok();
	});
	const result = await f.run(`
		const clipboard = browser.clipboard(); browser.wait(1); browser.click("r1e1"); browser.wait(2);
		${gate}
		${TERMINALS[kind]}
	`);
	expect(operations).toEqual(['clipboard', 1, 'click', 2]);
	expect(f.released).toHaveBeenCalledTimes(1);
	if (kind === 'Ok') {
		expect(returned(result)).toBe('done');
	} else {
		expect(shown(result)).toMatch(/^Script stopped at call #4 \(2 timed waits \d+\.\d{2}s\): Error: done\nNote: /);
	}
}

test.each(['Ok', 'Thrown'] as const)(
	'guest exit drains accepted unawaited physical calls in order: %s',
	async (kind) => {
		await expectDrained(EXECUTABLE, kind, '');
	}
);

test.runIf(IS_BUN && process.platform !== 'win32').each(['Ok', 'Thrown'] as const)(
	'guest exit drains an in-flight clipboard response before the next physical operation: %s',
	async (kind) => {
		const source = `
			const assert = require('node:assert/strict');
			const freeze = Object.freeze;
			function checkCallback(value) {
				if (typeof value === 'function' && Object.getPrototypeOf(value) === null) {
					assert.throws(() => Reflect.construct(Object, [], value), TypeError);
				}
				return freeze(value);
			}
			Object.freeze = checkCallback;
		`;
		const footer = `
			let response = 'Waiting';
			stdin.on('data', function releaseGuest(chunk) {
				if (response === 'Waiting') {
					if (!chunk.toString().startsWith('{"id":1,')) return;
					if (chunk.includes(10)) throw new Error('Expected a partial response.');
					response = 'Partial';
					stdin.pause();
					vm.runInContext('finishFixture()', ctx);
					setImmediate(() => stdin.resume());
				} else if (chunk.includes(10)) {
					response = 'Drained';
				}
			});
			stdin.once('end', () => {
				assert.equal(vm.runInContext('lateReply', ctx), false);
				require('node:fs').writeFileSync(__dirname + '/eof', response);
			});
		`;
		await scriptedProcess(
			source + `eval(process.argv.at(-1) + ${JSON.stringify(footer)});`,
			async (runtime, root) => {
				await expectDrained(
					runtime,
					kind,
					`
					Array.from(new URL("https://example.test/?x=1").searchParams);
					globalThis.lateReply = false;
					clipboard.then(() => { globalThis.lateReply = true; });
					await new Promise(resolve => { globalThis.finishFixture = resolve; });
				`
				);
				expect(await readFile(join(root, 'eof'), 'utf8')).toBe('Drained');
			}
		);
	}
);

test('mixed source constants and disabled sign-in are refused before script fill preparation', async () => {
	const resolveSourceConstant = vi.fn(async () => Result.ok('label'));
	const findRef = vi.fn(unexpected);
	const prepareForm = vi.fn(unexpected);
	const submitMutation = vi.fn(unexpected);
	const fillPolicy = {
		credentials: { _tag: 'Disabled' },
		sourceConstants: { _tag: 'Host', resolveSourceConstant }
	} as const;
	const f = lifecycleFixture(EXECUTABLE, { findRef, prepareForm, submitMutation }, 'Default', fillPolicy);
	const fields: readonly JsonRecord[] = [
		{ ref: 'r1e1', sourcePath: 'fixture.ts', name: 'LABEL' },
		{ ref: 'r1e2', secret: 'password' }
	];
	const plan = resolveToolPlan(normalizePolicy({ ...base, ...fillPolicy }).unwrap());
	const denial = failure(plan.decode(BROWSER_TOOL_IDS.act, { steps: [{ action: 'fill', fields }] }));
	const result = await f.run(`
		const fields = ${JSON.stringify(fields)};
		const refusals = [];
		for (const batch of [fields, [{ ...fields[0], target: { name: "Label" } }, fields[1]]]) {
			try { await browser.fill(batch); } catch (error) { refusals.push([error.code, error.message]); }
		}
		return refusals;
	`);
	expect(resolveSourceConstant).not.toHaveBeenCalled();
	expect(findRef).not.toHaveBeenCalled();
	expect(prepareForm).not.toHaveBeenCalled();
	expect(submitMutation).not.toHaveBeenCalled();
	expect(returned(result)).toEqual(Array.from({ length: 2 }, () => ['Disallowed', denial.message]));
});

test('script planning fill reports the reference harness message for both invalid value kinds', async () => {
	const f = fixture(EXECUTABLE, 'PagePlanning');
	expect(
		returned(
			await f.run(`
		const messages = [];
		for (const field of [{text:"x".repeat(4001)}, {secret:"password"}]) {
			try { await browser.fill([field]); } catch (error) { messages.push([error.code,error.message]); }
		}
		return messages;
	`)
		)
	).toEqual(
		Array.from({ length: 2 }, () => ['InvalidArguments', 'Planning forms take plain text values (<= 4000 chars).'])
	);
	expect(f.commands).toHaveLength(0);
});

test('a completed click stays counted when the final observation is interrupted', async () => {
	const captured = Promise.withResolvers<void>();
	const controller = new AbortController();
	const f = lifecycleFixture(EXECUTABLE, {
		capture(_request, cancel) {
			captured.resolve();
			return untilCancelled(cancel);
		}
	});
	const running = f.run('await browser.click("r1e1");', controller.signal);
	await beforeExit(f.entered.promise, running);
	f.physical.resolve(Result.ok());
	await beforeExit(captured.promise, running);
	controller.abort('Observation interrupted.');
	expect(failure(await running)).toMatchObject({
		_tag: 'CommandFailed',
		cause: { _tag: 'Aborted' },
		progress: { completedSteps: 1, currentUnit: { _tag: 'Idle' } }
	});
	expect(f.released).toHaveBeenCalledTimes(1);
});

test.each(['click', 'read'] as const)(
	'a successor wins even if the blocked %s completes during the first answer',
	async (op) => {
		const clipboard = blockedClipboard();
		const settle = vi.fn<PageController['settle']>(async () => Result.ok());
		const f = lifecycleFixture(
			EXECUTABLE,
			{
				settle,
				readClipboard: clipboard.readClipboard
			},
			'Scoped'
		);
		const running = f.run(`
		let first;
		try { first = await browser.${op === 'click' ? 'click("r1e1")' : 'clipboard()'}; }
		catch (error) { first = error.code; }
		const second = await browser.dialog("accept");
		return [first, second, await browser.dialog("accept")];
	`);
		await beforeExit(op === 'click' ? f.entered.promise : clipboard.reading, running);
		const next = consumed();
		f.open(
			1,
			consumed(() => {
				f.physical.resolve(Result.ok());
				clipboard.resolve(Result.ok('clipboard value'));
				f.open(2, next);
			})
		);
		expect(returned(await running)).toEqual([
			op === 'click' ? { ok: true, dialog: { kind: 'alert', message: '1' } } : 'PromptOpen',
			{ ok: true, dialog: { kind: 'alert', message: '2' } },
			{ ok: true, url: URL }
		]);
		expect(next).toHaveBeenCalledTimes(1);
		expect(settle).toHaveBeenCalledTimes(1);
		expect(settle).toHaveBeenCalledWith(expect.any(Number), NAVIGATION_SETTLE_POLICY, 'Action', expect.anything(), {
			_tag: 'Session',
			id: 'script-test'
		});
		expect(f.released).toHaveBeenCalledTimes(op === 'click' ? 1 : 0);
		expect(f.authority.cell.get().pendingDispatches.size).toBe(0);
	}
);

test.each(['first', 'successor', 'failed successor'] as const)(
	'a settled click stays complete with an open %s dialog',
	async (interruption) => {
		const settled = Promise.withResolvers<void>();
		const cancel = new AbortController();
		const f = lifecycleFixture(EXECUTABLE, {
			async settle() {
				settled.resolve();
				return Result.ok();
			}
		});
		const running = f.run(
			`
			await browser.click("r1e1");
			${interruption === 'first' ? '' : 'await browser.dialog("accept");'}
			browser.log("ready");
			${interruption === 'failed successor' ? 'await browser.dialog("accept");' : 'await new Promise(() => {});'}
		`,
			cancel.signal
		);
		await beforeExit(f.entered.promise, running);
		const next = vi.fn<PhysicalPrompt['dispatch']>(async (decision) => {
			if (decision._tag === 'Dismiss') {
				return Result.ok({ _tag: 'Consumed' });
			}
			await settled.promise;
			return Result.ok({ _tag: 'FailedAfterDispatch', error: refusedError('Dialog dispatch uncertain.') });
		});
		f.open(
			1,
			interruption === 'first'
				? next
				: consumed(() => {
						f.open(2, next);
						f.physical.resolve(Result.ok());
					})
		);
		await f.awaitScriptLog('ready', running);
		if (interruption === 'first') {
			f.physical.resolve(Result.ok());
		}
		await beforeExit(settled.promise, running);
		if (interruption !== 'failed successor') {
			await new Promise<void>((resolve) => setImmediate(resolve));
			cancel.abort('Dialog open after settlement.');
		}
		expect(failure(await running)).toMatchObject({
			_tag: 'CommandFailed',
			cause: { _tag: interruption === 'failed successor' ? 'Refused' : 'Aborted' },
			progress: { completedSteps: 1, currentUnit: { _tag: 'Idle' } }
		});
		expect(f.released).toHaveBeenCalledTimes(1);
		expect(next.mock.calls.map(([decision]) => decision._tag)).toEqual([
			interruption === 'failed successor' ? 'Accept' : 'Dismiss'
		]);
	}
);

test('a successor during dialog settlement cannot return a URL sampled before its answer', async () => {
	const clipboard = blockedClipboard();
	let url = URL;
	let settles = 0;
	const f = lifecycleFixture(EXECUTABLE, {
		async document() {
			return Result.ok({ ...f.readTarget().document, url });
		},
		readClipboard: clipboard.readClipboard,
		async settle() {
			if (++settles === 1) {
				f.open(
					2,
					consumed(() => (url = URL + 'updated'))
				);
			}
			return Result.ok();
		}
	});
	const running = f.run(`
		try { await browser.clipboard(); } catch (error) {
			if (error.code !== "PromptOpen") throw error;
		}
		return [await browser.dialog("accept"), await browser.dialog("accept")];
	`);
	await beforeExit(clipboard.reading, running);
	f.open(
		1,
		consumed(() => clipboard.resolve(Result.ok('clipboard value')))
	);
	expect(returned(await running)).toEqual([
		{ ok: true, dialog: { kind: 'alert', message: '2' } },
		{ ok: true, url: URL + 'updated' }
	]);
	expect(settles).toBe(2);
});

test('a pre-dispatch dialog refusal is catchable and leaves the same prompt available for retry', async () => {
	const f = lifecycleFixture();
	const running = f.run(`
		await browser.click("r1e1");
		let rejected;
		try { await browser.dialog("accept", "text"); } catch (error) { rejected = error.code; }
		return [rejected, await browser.dialog("accept")];
	`);
	await beforeExit(f.entered.promise, running);
	const answer = consumed(() => f.physical.resolve(Result.ok()));
	f.open(1, answer, 'confirm');
	expect(returned(await running)).toEqual(['Refused', { ok: true, url: URL }]);
	expect(answer).toHaveBeenCalledTimes(1);
	expect(f.released).toHaveBeenCalledTimes(1);
});

test.each([
	{ _tag: 'Applied', units: { _tag: 'Single' } },
	{ _tag: 'Uncertain', units: { _tag: 'Single' } },
	{ _tag: 'NotApplied' }
] as const)(
	'dismissed beforeunload accepts ERR_ABORTED with an applied or unsent write, never an uncertain one: $_tag',
	async (disposition) => {
		const f = lifecycleFixture();
		const running = f.run('await browser.click("r1e1"); return await browser.dialog("dismiss");');
		await beforeExit(f.entered.promise, running);
		f.open(1, abortedNavigation(f, disposition), 'beforeunload');
		const result = await running;
		if (disposition._tag !== 'Uncertain') {
			expect(result.unwrap().output).toContain('Script ok');
		} else {
			expect(failure(result)).toMatchObject({
				_tag: 'CommandFailed',
				cause: { _tag: 'Refused', message: 'net::ERR_ABORTED' },
				progress: {
					completedSteps: 0,
					currentUnit: { _tag: 'SubmittedUncertain' }
				}
			});
		}
		expect(f.released).toHaveBeenCalledTimes(1);
	}
);

test('beforeunload dismissal cannot hide a failed input release', async () => {
	const f = lifecycleFixture(EXECUTABLE, {}, 'CloseFails');
	f.released.mockReturnValueOnce(Result.err(refusedError('Input release failed.')));
	const running = f.run('await browser.click("r1e1"); return await browser.dialog("dismiss");');
	await beforeExit(f.entered.promise, running);
	f.open(1, abortedNavigation(f, { _tag: 'Applied', units: { _tag: 'Single' } }), 'beforeunload');
	expect(failure(await running)).toMatchObject({
		_tag: 'CommandFailed',
		cause: { message: 'net::ERR_ABORTED' },
		cleanup: {
			_tag: 'Failed',
			error: { failures: [{ step: 'release input', error: { message: 'Input release failed.' } }] }
		}
	});
	expect(f.released).toHaveBeenCalledTimes(1);
	expect(failure(await f.session.close())._tag).toBe('CleanupFailed');
});

test('a refused dialog dispatch without proof of non-submission is terminal', async () => {
	const f = lifecycleFixture();
	const running = f.run(`
		await browser.click("r1e1");
		try { await browser.dialog("accept"); } catch (error) { return error.code; }
	`);
	await beforeExit(f.entered.promise, running);
	const answer = vi.fn(async () => {
		f.physical.resolve(Result.ok());
		return Result.ok({ _tag: 'FailedAfterDispatch', error: refusedError('Dialog dispatch uncertain.') } as const);
	});
	f.open(1, answer);
	expect(failure(await running)).toMatchObject({
		_tag: 'CommandFailed',
		cause: { _tag: 'Refused', message: 'Dialog dispatch uncertain.' },
		progress: { completedSteps: 1, currentUnit: { _tag: 'Idle' } }
	});
	expect(answer).toHaveBeenCalledTimes(1);
	expect(f.released).toHaveBeenCalledTimes(1);
});

test('a mutating find completes its real gate step before the next refusal', async () => {
	const writes = vi.fn();
	const f = lifecycleFixture(EXECUTABLE, {
		async evaluate<K extends EvaluatorOp>(
			_document: DocumentIdentity,
			op: K,
			_args: EvaluatorArgs<K>,
			context: EvaluationContext
		) {
			if (op !== 'findInPage' || context._tag !== 'Write') {
				throw new Error('Expected one mutating findInPage evaluation.');
			}

			return context.gate.runUnit({
				...context.unit,
				_tag: 'NonInput',
				cleanup: { _tag: 'NotRequired' },
				check: { _tag: 'Standard' },
				target: f.readTarget(),
				async submit() {
					writes();
					// SAFETY: Request and reply are both findInPage.
					return Result.ok({ count: 0, matches: [], scrolled: false } as PageFunctionResult<K>);
				}
			});
		}
	});
	const result = await f.run(`
		await browser.find("needle");
		try { await browser.clipboard(); } catch (error) { return error.code; }
	`);
	expect(returned(result)).toBe('Refused');
	expect(writes).toHaveBeenCalledTimes(1);
});

test('compound drag and fill target lookup reuse one generation per action', async () => {
	const f = fixture();
	let sampled = 0;
	const generations: number[] = [];
	f.page.document = async () => Result.ok(fixtureDocument(++sampled));
	f.page.findRef = async (generation) => {
		generations.push(generation);
		return Result.ok({ _tag: 'Found', ref: 'r1e1' });
	};
	expect(
		returned(
			await f.run(`
		await browser.drag({name: "from"}, {name: "to"});
		await browser.fill([{target: {name: "one"}, text: "1"}, {target: {name: "two"}, text: "2"}]);
		return "done";
	`)
		)
	).toBe('done');
	expect(generations).toEqual([1, 1, 3, 3]);
});

test('script arguments keep the reference harness defaults and reject invalid operations before dispatch', async () => {
	const f = fixture();
	const moved: ('Scroll' | 'NoScroll')[] = [];
	const find = f.shared.runFind.bind(f.shared);
	f.shared.runFind = function recordFind(query, scroll, job, cancel) {
		moved.push(scroll);
		return find(query, scroll, job, cancel);
	};
	expect(
		returned(
			await f.run(`
		const {text} = await browser.read({scope:null});
		await browser.find("needle", {scroll:"not a boolean"});
		const errors = [];
		for (const op of [
			() => browser.wait(-1), () => browser.navigate(1), () => browser.keypress(""),
			() => browser.upload("r1e1", [""]), () => browser.scroll({deltaX:Infinity, deltaY:1}),
			() => browser.dialog("invalid"), () => browser.read({scope:"bad"})
		]) {
			try { await op(); } catch (error) { errors.push([error.code, error.message]); }
		}
		return [text, errors];
	`)
		)
	).toEqual([
		'text',
		[
			['InvalidArguments', 'milliseconds must be between 0 and 10000.'],
			['InvalidArguments', 'url must be a non-empty string (<= 2048 chars).'],
			['InvalidArguments', 'key must be a non-empty string (<= 50 chars).'],
			['InvalidArguments', 'Each upload sourcePath must be a non-empty string.'],
			['InvalidArguments', 'scroll requires edge (top or bottom) or a finite deltaY/deltaX, not both.'],
			['InvalidArguments', 'dialog decision must be "accept" or "dismiss".'],
			['InvalidArguments', 'scope must be "main", "dialog", or "page".']
		]
	]);
	expect(moved).toEqual(['Scroll']);
	expect(f.commands).toEqual([]);
});

test('encoded arguments, replies, result refusals and model output caps are independent', async () => {
	const f = fixture();
	const controls = '\x01'.repeat(65_536);
	f.shared.readClipboard = clipboardText(controls);
	expect(
		returned(
			await f.run(
				`const escaped = (await browser.clipboard()).text; /*${'\x01'.repeat(32_690)}*/return escaped.length;`
			)
		)
	).toBe(65_536);
	expect(Buffer.byteLength(JSON.stringify({ t: 'res', id: 128, value: controls }) + '\n')).toBe(393_248);
	expect(Buffer.byteLength(JSON.stringify({ code: '\x01'.repeat(32_768) }) + '\n')).toBe(196_620);

	const before = f.counters.steps;
	const overflow = await f.run(
		'try { await browser.upload("r1e1", ["x".repeat(524288)]); } catch { return "caught"; }'
	);
	expect(overflow.isErr() && overflow.error.message).toBe(FRAME_REFUSAL);
	expect(f.counters.steps).toBe(before);
	const bigReturn = await f.run('return "x".repeat(524288);');
	expect(bigReturn.isErr() && bigReturn.error.message).toBe(FRAME_REFUSAL);
	expect(shown(await f.run('return {text:"🚀".repeat(7680)};'))).toMatch(/\n\.\.\.\[return truncated\]$/);
	const thrown = shown(
		await f.run(
			'browser.log("🚀".repeat(1024));browser.log("overflow");browser.log("ignored");throw new Error("🚀".repeat(7680));'
		)
	);
	expect(f.snapshots.map((block) => Buffer.byteLength(block))).toEqual([4096, 4095]);
	expect(f.snapshots[1]).toMatch(/\.\.\.\[logs truncated\]$/);
	expect(Buffer.byteLength(thrown)).toBeLessThanOrEqual(16384);
	expect(thrown).toMatch(/^Script stopped at call #0: Error: 🚀{4082}\n\.\.\.\[output truncated\]$/u);
});

test('a thrown message longer than the output cap is clipped to the cap with the output marker', async () => {
	const f = fixture();
	const thrown = shown(await f.run('throw new Error("x".repeat(24_000));'));
	expect(Buffer.byteLength(thrown)).toBe(16384);
	expect(thrown).toBe('Script stopped at call #0: Error: ' + 'x'.repeat(16328) + '\n...[output truncated]');
	expect(shown(await f.run('throw new Error("done");'))).toBe('Script stopped at call #0: Error: done');
});

test('an empty log entry still opens the Logs block', async () => {
	const f = fixture();
	expect(shown(await f.run('browser.log(); return 1;'))).toContain('\nLogs:\n\nReturn:\n1');
	expect(shown(await f.run('browser.log(""); browser.log("x"); return 1;'))).toContain('\nLogs:\n\nx\nReturn:\n1');
	expect(shown(await f.run('return 1;'))).not.toContain('Logs:');
});

test('a bridge call longer than the CPU gas is not counted as guest CPU', async () => {
	const f = fixture();
	f.shared.runStep = async function wait(step, _, __, cancel) {
		if (step._tag !== 'ActWait' || cancel._tag !== 'Signal') {
			throw new Error('Expected owned wait');
		}
		return sleep(timedMs(step), undefined, { signal: cancel.signal }).then(
			() => Result.ok(ACTION_DONE),
			() => Result.err(abortedError('Read', 'wait cancelled'))
		);
	};
	const began = performance.now();
	const result = await f.run(`
		const pending = browser.wait(400);
		const busy = Date.now();
		while (Date.now() - busy < 300);
		await pending; return "ok";
	`);
	expect(returned(result)).toBe('ok');
	expect(performance.now() - began).toBeGreaterThanOrEqual(400);
});

test.each(['res', 'err'] as const)('encoded %s envelope: cap-1, cap, cap+1', async (t) => {
	for (const offset of [-1, 0, 1]) {
		const f = fixture();
		const bare =
			t === 'res' ? { id: 1, t, value: { ...CLIP.data, text: '' } } : { id: 1, t, code: 'Refused', message: '' };
		const size = RESPONSE_BYTES + offset - Buffer.byteLength(JSON.stringify(bare) + '\n');
		f.shared.readClipboard =
			t === 'res' ? clipboardText('x'.repeat(size)) : async () => Result.err(refusedError('x'.repeat(size)));
		const result = await f.run(
			'try { return (await browser.clipboard()).text.length; } catch (error) { return error.message.length; }'
		);
		if (offset > 0) {
			expect(result.isErr() && result.error.message).toBe(FRAME_REFUSAL);
		} else {
			expect(returned(result)).toBe(size);
		}
	}
});

test('all 21 script operations use one step each and the reference harness result shapes', async () => {
	const f = fixture();
	const secret = 'unredacted-passphrase-157';
	f.privacy.registerPrivate(secret);
	const result = await f.run(`
		const out = [
			await browser.observe(), await browser.find("text", { scroll: false }), await browser.read(),
			await browser.downloads(), await browser.diagnostics("browser"), await browser.tabs(), await browser.clipboard()
		];
		for (const action of [
			() => browser.navigate("https://example.test/"), () => browser.back(), () => browser.forward(), () => browser.reload(),
			() => browser.wait(0), () => browser.click("r1e1"), () => browser.fill([{target:"r1e1",text:${JSON.stringify(secret)}}]),
			() => browser.keypress("Enter"), () => browser.hover("r1e1"), () => browser.scroll({deltaY:10}),
			() => browser.drag({x:1,y:2}, {x:3,y:4}), () => browser.upload("r1e1",["document.txt"]),
			() => browser.dialog("accept"), () => browser.tabSwitch(0)
		]) {
			try { out.push(await action()); } catch (error) { out.push(error.code); }
		}
		browser.log(${JSON.stringify(secret)});
		return { out, direct: ${JSON.stringify(secret)} };
	`);
	const publicValue = returned(result);
	expect(publicValue).toEqual({
		direct: '[private]',
		out: [
			{
				url: URL,
				title: 'example',
				scroll: { top: 0, height: 0, view: 0, pct: 0 },
				facts: null,
				refs: [{ ref: 'r1e1', name: 'control', role: 'button' }]
			},
			{ count: 1, matches: [{ visible: true, pct: 50, text: 'result', x: 12, y: 34 }], scrolled: false },
			{ found: true, text: 'text', truncated: false },
			{ entries: [] },
			{ entries: [{ message: 'one' }, { message: 'two' }], omittedCount: 0 },
			{ tabs: [{ index: 0, title: 'example', url: URL, active: true }] },
			{ text: 'clip', characterCount: 4, byteCount: 4, sha256: 'hash', contentTruncated: false },
			...Array(12).fill({ ok: true, url: URL }),
			'NoPrompt',
			{ ok: true, url: URL }
		]
	});
	expect(f.commands.find((step) => step._tag === 'ActFill')?.fields.items).toMatchObject([
		{ value: { _tag: 'Plain', text: secret } }
	]);
	expect(shown(result)).not.toContain(secret);
	expect([f.counters.steps, f.counters.calls, f.counters.accepts, f.counters.diagnosticEntries]).toEqual([
		21, 21, 1, 1
	]);
	expect(f.prompt.listenerCount()).toBe(0);
});

test('Page policies expose bridge methods but reject unconfigured calls with catchable Disallowed', async () => {
	const f = fixture(EXECUTABLE, 'PageDirect');
	expect(
		returned(
			await f.run(`
		const checks = [];
		for (const name of ['tabs','clipboard','tabSwitch']) {
			try { await browser[name](); } catch (err) { checks.push([name in browser, err.code]); }
		}
		return checks;
	`)
		)
	).toEqual([
		[true, 'Disallowed'],
		[true, 'Disallowed'],
		[true, 'Disallowed']
	]);
	expect(f.counters.steps).toBe(0);
});

function fixtureRow<T>(rows: readonly T[], index: number, operation: string): T {
	const row = rows[index];
	if (row === undefined) {
		throw new Error('Unexpected extra ' + operation + '.');
	}
	return row;
}

test('read tags normalize to booleans and name lookup keeps all five verdicts distinct', async () => {
	const f = fixture();
	const lookups: readonly FoundRef[] = [
		{ _tag: 'Found', ref: 'r1e1' },
		{ _tag: 'Missing' },
		{ _tag: 'BlockedBeforeInput', reason: 'Obscured' },
		{ _tag: 'Ambiguous', count: 3 },
		{ _tag: 'IncompleteScan' }
	];
	let queries = 0;
	f.page.findRef = async function find(_, query) {
		if (queries === 0) {
			expect(query.name).toEqual({ _tag: 'Text', text: '' });
		}
		return Result.ok(fixtureRow(lookups, queries++, 'name lookup'));
	};
	const tags = [
		{ found: 'No', truncated: 'No' },
		{ found: 'No', truncated: 'Yes' },
		{ found: 'Yes', truncated: 'No' },
		{ found: 'Yes', truncated: 'Yes' }
	] as const;
	let read = 0;
	f.shared.runReadText = async () => {
		return Result.ok({ ...fixtureRow(tags, read++, 'region read'), redacted: 'text' });
	};
	const INVALID_TARGET = expect.stringContaining("Target must be a ref string such as 'r1e2' (a refs entry's .ref)");
	const result = returned(
		await f.run(`
		const verdicts = [];
		for (const name of ["","missing","blocked","ambiguous","incomplete","x".repeat(257)]) {
			try { verdicts.push(await browser.click({name})); } catch(error) { verdicts.push([error.code,error.message,error.hint]); }
		}
		for (const target of ["Save", { ref: "r1e2" }, { ref: "r1e2", role: "button", name: "Save" }]) {
			try { verdicts.push(await browser.click(target)); } catch(error) { verdicts.push([error.code,error.message,error.hint]); }
		}
		return [verdicts, await Promise.all(Array.from({length:4}, () => browser.read()))];
	`)
	);
	expect(result).toEqual([
		[
			{ ok: true, url: URL },
			[
				'NotFound',
				'No matching control found on the page.',
				'Call browser.observe() to inspect visible controls.'
			],
			[
				'Obscured',
				'Target covered or off-screen. Wait or scroll, then check again.',
				'Target covered or off-screen. Wait or scroll, then check again.'
			],
			[
				'Ambiguous',
				'Target matched 3 controls; narrow it with role or row, or pass one ref from browser.observe().',
				'Provide row or role, or use an exact ref from browser.observe().'
			],
			[
				'IncompleteScan',
				'Page exceeded the element scan limit, so live target lookup could not verify uniqueness.',
				'Call browser.observe() and target a visible ref directly.'
			],
			['InvalidArguments', expect.stringContaining('256'), null],
			['InvalidArguments', INVALID_TARGET, null],
			['InvalidArguments', INVALID_TARGET, null],
			['InvalidArguments', INVALID_TARGET, null]
		],
		tags.map((tag) => ({ found: tag.found === 'Yes', truncated: tag.truncated === 'Yes', text: 'text' }))
	]);
	expect([queries, read, f.commands.length]).toEqual([5, 4, 1]);
});

test('passes a RegExp live-target name to lookup with its flags and refuses bad patterns', async () => {
	const f = fixture();
	const queries: RefQuery[] = [];
	f.page.findRef = async function find(_, query) {
		queries.push(query);
		return Result.ok({ _tag: 'Missing' } as const);
	};
	const result = returned(
		await f.run(`
		const codes = [];
		for (const name of [/cart/gi, /x/dmsuy, { regexp: "(", flags: "" }, { regexp: "x", flags: "z" }, { regexp: "x", flags: "gg" }, { regexp: "x".repeat(257), flags: "" }]) {
			try { await browser.click({ name }); } catch (error) { codes.push(error.code); }
		}
		try { await browser.find(/cart/); } catch (error) { codes.push(error.code); }
		return codes;
	`)
	);
	expect(result).toEqual([
		'NotFound',
		'NotFound',
		'InvalidArguments',
		'InvalidArguments',
		'InvalidArguments',
		'InvalidArguments',
		'InvalidArguments'
	]);
	expect(queries).toEqual([
		{ name: { _tag: 'Pattern', source: 'cart', flags: 'gi' } },
		{ name: { _tag: 'Pattern', source: 'x', flags: 'dmsuy' } }
	]);
});

test.each(['downloads', 'tabs', 'clipboard'] as const)(
	'cancellation joins blocked %s and prompt subscriptions',
	async (op) => {
		const f = fixture();
		const started = Promise.withResolvers<void>();
		let driving = 0;
		async function blocked(cancel: WaitCancel) {
			driving++;
			started.resolve();
			try {
				return await untilCancelled(cancel);
			} finally {
				driving--;
			}
		}
		f.shared.readDownloads = (_, __, cancel) => blocked(cancel);
		f.shared.readTabs = (_, __, cancel) => blocked(cancel);
		f.shared.readClipboard = (_, cancel) => blocked(cancel);
		const running = f.run(`return await browser.${op}();`);
		await beforeExit(started.promise, running);
		f.displacement.set('Displaced');
		expect(failure(await running)).toMatchObject({ _tag: 'Aborted', reason: 'The user took control of the page.' });
		expect([driving, f.prompt.listenerCount(), f.displacement.listenerCount()]).toEqual([0, 0, 0]);
	}
);

test('script diagnostics redeems a prefix exactly once but preserves it on lost authority', async () => {
	const f = fixture();
	const original = f.shared.readDiagnostics.bind(f.shared);
	f.counters.diagnosticEntries = 2;
	f.shared.readDiagnostics = async (source, job) => {
		const sampled = await original(source, job);
		f.counters.diagnosticEntries++;
		return sampled;
	};
	expect(returned(await f.run('return await browser.diagnostics("browser");'))).toMatchObject({ omittedCount: 0 });
	expect(f.counters.diagnosticEntries).toBe(1);
	f.job.redeemDiagnostics = () => Result.err(refusedError('Lost diagnostic delivery authority.'));
	expect(failure(await f.run('return await browser.diagnostics("browser");')).message).toBe(
		'Lost diagnostic delivery authority.'
	);
	expect(f.counters.diagnosticEntries).toBe(2);
});

test('redaction applies to replies, errors, logs and thrown output, not arguments', async () => {
	const f = fixture();
	const secret = 'outward-only-sensitive-value';
	f.privacy.registerPrivate(secret);
	f.shared.readClipboard = clipboardText(secret);
	expect(returned(await f.run(`return (await browser.clipboard()).text.includes(${JSON.stringify(secret)});`))).toBe(
		false
	);
	f.shared.readClipboard = async () => Result.err(refusedError(secret));
	expect(
		returned(
			await f.run(
				`try { await browser.clipboard(); } catch(e) { return e.message.includes(${JSON.stringify(secret)}); }`
			)
		)
	).toBe(false);
	const thrown = shown(
		await f.run(`browser.log(${JSON.stringify(secret)}); throw new Error(${JSON.stringify(secret)});`)
	);
	expect(thrown).not.toContain(secret);
	expect(thrown).toContain('Logs:');
});

test('log snapshot on displacement uses a single capped block with one marker', async () => {
	const f = fixture();
	const busy = Promise.withResolvers<void>();
	f.shared.runStep = async (_, __, ___, cancel) => {
		busy.resolve();
		return untilCancelled(cancel);
	};
	const running = f.run(
		'browser.log("🚀".repeat(1024)); browser.log("overflow"); browser.log("ignored"); await browser.wait(9000);'
	);
	await beforeExit(busy.promise, running);
	f.displacement.set('Displaced');
	expect(failure(await running)._tag).toBe('Aborted');
	expect(f.snapshots).toHaveLength(2);
	const partial = f.job.writeGate.progress().partialOutput;
	expect(partial?.split('Logs:\n')[1]).toBe(f.snapshots[1]);
	expect(partial?.match(/\[logs truncated\]/g)).toHaveLength(1);
	expect(Buffer.byteLength(f.snapshots[1] ?? '')).toBeLessThanOrEqual(4096);
});

test('a twelve-field escaped call fits; a single oversized valid source constant fails before dispatch', async () => {
	const f = fixture();
	const fieldsSource = "Array.from({length:12},()=>({target:'r1e1',sourcePath:'\\x01'.repeat(7000),name:'x'}))";
	const fields = Array.from({ length: 12 }, () => ({ target: 'r1e1', sourcePath: '\x01'.repeat(7000), name: 'x' }));
	expect(Buffer.byteLength(JSON.stringify({ t: 'call', id: 1, op: 'fill', args: [fields] }) + '\n')).toBe(504_583);
	expect(returned(await f.run(`return browser.fill(${fieldsSource});`))).toEqual({ ok: true, url: URL });
	const result = await f.run("return browser.fill([{target:'r1e1',sourcePath:'\\x01'.repeat(90000),name:'x'}]);");
	expect(failure(result).message).toBe(FRAME_REFUSAL);
	expect(f.commands).toHaveLength(1);
});

function logged(
	f: ReturnType<typeof fixture>,
	matches: (block: string) => boolean,
	onMatch: () => void = () => {}
): Promise<void> {
	const seen = Promise.withResolvers<void>();
	const dispatch = f.job.dispatch.bind(f.job);
	f.job.dispatch = function recordLog(event) {
		if (event._tag === 'SetScriptLog' && event.logs._tag !== 'Empty' && matches(event.logs.block)) {
			onMatch();
			seen.resolve();
		}
		return dispatch(event);
	};
	return seen.promise;
}

function childScript(body: string, startup: 'Immediate' | 'File' = 'Immediate'): string {
	return `
		function afterFile(work) {
			const gate = require('node:path').join(__dirname, 'go');
			const fs = require('node:fs');
			const timer = setInterval(() => {
				if (!fs.existsSync(gate)) return;
				clearInterval(timer);
				work();
			}, 5);
		}
		process.stdin.once('data', () => {
			function send(frame) { console.log(JSON.stringify(frame)); }
			function start() {
				send({t:'start'});
				${body}
				setInterval(() => {}, 1000);
			}
			${startup === 'Immediate' ? 'start();' : 'afterFile(start);'}
		});
	`;
}

const WAIT_AND_LOG_PID = `
	send({t:'call',id:1,op:'wait',args:[5000]});
	send({t:'log',text:String(process.pid)});
`;

function isPidLog(block: string) {
	return /^[1-9][0-9]+$/.test(block);
}

async function scriptedProcess(source: string, run: (runtime: ScriptRuntimeKind, root: string) => Promise<void>) {
	await mkdir('tmp', { recursive: true });
	const root = await mkdtemp(resolve('tmp/script-process-'));
	const exe = join(root, 'child.cjs');
	try {
		await writeFile(
			exe,
			'#!' + EXECUTABLE.execPath + '\nsetTimeout(() => process.exit(1), 4000).unref();\n' + source,
			{
				mode: 0o700
			}
		);
		await run({ ...EXECUTABLE, execPath: exe }, root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

posixTest('a spinning guest after a reply is killed by the CPU gas; child is reaped', async () => {
	await scriptedProcess(
		childScript(`
			send({t:'call',id:1,op:'observe',args:[]});
			process.stdin.once('data', () => {
				send({t:'log',text:String(process.pid)});
				while (true) {}
			});
		`),
		async (runtime) => {
			const f = fixture(runtime);
			expect(shown(await f.run(''))).toContain('exceeded 250ms synchronous CPU limit');
			expect(f.snapshots).toHaveLength(1);
			expectReaped(checkedPid(f.snapshots[0]));
		}
	);
});

posixTest('startup has a 5s limit; the 60s wall budget starts before startup', async () => {
	const source = childScript(
		`
		send({t:'call',id:1,op:'wait',args:[5000]});
		send({t:'log',text:'yielded'});
	`,
		'File'
	);
	await scriptedProcess(source, async (runtime, root) => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
		try {
			const starting = fixture(runtime).run('');
			await vi.advanceTimersByTimeAsync(5000);
			expect(shown(await starting)).toContain('startup timed out');
			const f = fixture(runtime);
			const entered = Promise.withResolvers<void>();
			const yielded = logged(f, (block) => block === 'yielded');
			f.shared.runStep = async (_, __, ___, cancel) => {
				entered.resolve();
				return untilCancelled(cancel);
			};
			const start = performance.now();
			const running = f.run('');
			await vi.advanceTimersByTimeAsync(4000);
			await writeFile(join(root, 'go'), '');
			await beforeExit(
				Promise.all([entered.promise, yielded]).then(() => {}),
				running
			);
			await vi.advanceTimersByTimeAsync(56000);
			expect(shown(await running)).toContain('exceeded 60s wall-clock limit');
			expect(performance.now() - start).toBe(60000);
		} finally {
			vi.useRealTimers();
		}
	});
});

function activeScriptPid(f: ReturnType<typeof lifecycleFixture>): number {
	for (const execution of f.authority.cell.get().executions.values()) {
		if (execution._tag === 'Script') {
			return checkedPid(execution.logs._tag === 'Empty' ? undefined : execution.logs.block);
		}
	}
	throw new Error('Expected an active script execution.');
}

posixTest.each(['return', 'successful wait race', 'crash'] as const)(
	'guest %s during an unsettled click cannot turn a physical failure into success',
	async (exit) => {
		const waitWins = exit === 'successful wait race';
		await scriptedProcess(
			childScript(`
				send({t:'log',text:String(process.pid)});
				${waitWins ? "send({t:'call',id:1,op:'wait',args:[0]});" : ''}
				send({t:'call',id:${waitWins ? 2 : 1},op:'click',args:['r1e1']});
				${exit === 'crash' ? "send({t:'call',id:2,op:'click',args:['r1e1']});" : ''}
				function finish() {
					afterFile(() => {
						send({t:'done',hasValue:true,value:'guest successful'});
						process.exit(0);
					});
				}
				${waitWins ? "process.stdin.once('data', finish);" : 'finish();'}
			`),
			async (runtime, root) => {
				const f = lifecycleFixture(runtime);
				const running = f.run('return null;');
				const delivered = running.then((result) => ({ result, releases: f.released.mock.calls.length }));
				await beforeExit(f.entered.promise, running);
				const childPid = activeScriptPid(f);
				if (exit === 'crash') {
					process.kill(childPid, 'SIGKILL');
					await beforeExit(f.cancelled.promise, running);
				} else {
					await writeFile(join(root, 'go'), '');
					await vi.waitFor(() => expectReaped(childPid));
				}
				expect(f.released).not.toHaveBeenCalled();
				f.physical.resolve(Result.err(uncertainClick()));
				const { releases, result } = await delivered;
				expect(releases).toBe(1);
				expect(failure(result)).toMatchObject({
					_tag: 'CommandFailed',
					cause: {
						message:
							exit === 'crash'
								? expect.stringContaining('subprocess terminated unexpectedly')
								: 'Uncertain click.'
					},
					progress: {
						completedSteps: waitWins ? 1 : 0,
						currentUnit: { _tag: 'SubmittedUncertain', op: 'click' }
					}
				});
				expect(f.released).toHaveBeenCalledTimes(1);
				expectReaped(childPid);
				expect(f.authority.cell.get().executions.size).toBe(0);
			}
		);
	}
);

posixTest('reportable script exit reaps the child before transferring the blocked browser task', async () => {
	await scriptedProcess(
		childScript(`
			send({t:'log',text:String(process.pid)});
			send({t:'call',id:1,op:'click',args:['r1e1']});
			process.stdin.once('data', () => {
				send({t:'done',hasValue:true,value:'paused'});
				process.exit(0);
			});
		`),
		async (runtime) => {
			const started = Promise.withResolvers<void>();
			const answered = Promise.withResolvers<void>();
			const f = lifecycleFixture(runtime, {
				async checkedClickRef() {
					started.resolve();
					await answered.promise;
					return Result.ok({ _tag: 'BlockedBeforeInput', reason: 'Obscured' });
				},
				async capture() {
					return Result.ok(SAMPLE);
				}
			});
			const running = f.run('return null;');
			await beforeExit(started.promise, running);
			const pid = activeScriptPid(f);
			f.open(
				1,
				consumed(() => answered.resolve())
			);
			expect((await running).unwrap()._tag).toBe('Prompt');
			expectReaped(pid);
			expect(f.authority.cell.get().executions.size).toBe(1);
			const resumed = (
				await f.session.dispatch(BROWSER_TOOL_IDS.act, {
					steps: [{ action: 'dialog', decision: 'accept' }],
					screenshot: 'none'
				})
			).unwrap();
			expect(resumed.output).toContain('Target covered or off-screen.');
			expect(f.authority.cell.get().pendingDispatches.size).toBe(0);
		}
	);
});

test('deep JSON output fails with a typed refusal without exhausting the host stack', async () => {
	const f = fixture();
	const result = await f.run('let value = "end"; for (let i=0; i<4200; i++) value = {value}; return value;');
	expect(failure(result)).toMatchObject({ _tag: 'Refused', message: 'Script return value could not be formatted.' });
});

async function expectRssWatchdog(
	runtime: ScriptRuntimeKind,
	message: string,
	onReady: () => Promise<void>
): Promise<number> {
	const f = fixture(runtime);
	const ready = logged(f, isPidLog);
	let stoppedAt = Number.NaN;
	f.shared.runStep = (_, __, ___, cancel) =>
		untilCancelled(cancel).finally(() => {
			stoppedAt = performance.now();
		});
	const running = f.run('');
	await beforeExit(ready, running);
	await onReady();
	expect(shown(await running)).toContain(message);
	expectReaped(checkedPid(f.snapshots[0]));
	return stoppedAt;
}

test.skipIf(!RSS_AVAILABLE)('the RSS watch reaps a child over 96 MiB while the guest is yielded', async () => {
	await scriptedProcess(
		childScript(`
			afterFile(() => { globalThis.memory = Buffer.alloc(110 * 1024 * 1024, 0x4a); });
			${WAIT_AND_LOG_PID}
		`),
		async (runtime, root) => {
			await expectRssWatchdog(runtime, 'exceeded 96 MiB memory limit', () => writeFile(join(root, 'go'), ''));
		}
	);
});

test.skipIf(process.platform !== 'darwin').each([
	{ ps: 'fails', reply: 'exit 1' },
	{ ps: 'omits the CPU time', reply: 'echo 1' },
	{ ps: 'prints a CPU time without its fraction', reply: "echo '1 0:00'" }
])('the RSS watch stops and reaps the child after three failed samples: ps $ps', async ({ reply }) => {
	await scriptedProcess(childScript(WAIT_AND_LOG_PID), async (runtime, root) => {
		const arm = join(root, 'arm');
		const broken = join(root, 'broken');
		await writeFile(
			join(root, 'ps'),
			`#!/bin/sh\n[ -e ${JSON.stringify(broken)} ] && { ${reply}; exit; }\necho '1 0:00.00'\n[ ! -e ${JSON.stringify(arm)} ] || : > ${JSON.stringify(broken)}\n`,
			{ mode: 0o700 }
		);
		vi.stubEnv('PATH', root);
		onTestFinished(() => void vi.unstubAllEnvs());
		let brokenAt = Number.NaN;
		const stoppedAt = await expectRssWatchdog(runtime, 'subprocess could not be monitored', async () => {
			brokenAt = performance.now();
			await writeFile(arm, '');
			await vi.waitFor(
				() => {
					const asked = performance.now();
					const armed = existsSync(broken);
					if (!armed) {
						brokenAt = asked;
					}
					expect(armed).toBe(true);
				},
				{ timeout: 4000, interval: 5 }
			);
		});
		expect(stoppedAt - brokenAt).toBeGreaterThanOrEqual(3 * SCRIPT_RSS_POLL_OTHER_MS - 10);
	});
});

posixTest.each([
	{
		slice: 'within the limit finishes',
		work: `const from = process.cpuUsage();
			for (let now = from; now.user + now.system < from.user + from.system + 100_000; now = process.cpuUsage()) {}
			send({t:'done',hasValue:true,value:'resumed'});
			process.exit(0);`,
		expected: '"resumed"'
	},
	{ slice: 'beyond the limit is stopped', work: 'while (true) {}', expected: 'exceeded 250ms synchronous CPU limit' }
])('time spent waiting for a CPU is not charged: a slice $slice', async ({ work, expected }) => {
	await scriptedProcess(
		childScript(`
			send({t:'log',text:String(process.pid)});
			process.kill(process.pid, 'SIGSTOP');
			${work}
		`),
		async (runtime) => {
			const f = fixture(runtime);
			const stopping = logged(f, isPidLog);
			const running = f.run('');
			await beforeExit(stopping, running);
			await sleep(400);
			process.kill(checkedPid(f.snapshots[0]), 'SIGCONT');
			expect(shown(await running)).toContain(expected);
			expectReaped(checkedPid(f.snapshots[0]));
		}
	);
});

// EDGE_CASE: A sample holds the clock it read at its start, however late it replies.
async function fakePs(root: string, start: string) {
	const clock = join(root, 'clock');
	const gate = join(root, 'gate');
	const held = join(root, 'held');
	const samples = join(root, 'samples');
	async function set(time: string): Promise<void> {
		await writeFile(clock + '.next', time + '\n');
		await rename(clock + '.next', clock);
	}
	async function lines(file: string, count: number, trigger: () => Promise<void> = async () => {}): Promise<void> {
		const before = (await readFile(file, 'utf8')).length;
		await trigger();
		await vi.waitFor(
			async () => expect((await readFile(file, 'utf8')).length).toBeGreaterThanOrEqual(before + count),
			{ timeout: 4000, interval: 5 }
		);
	}
	await set(start);
	await writeFile(held, '');
	await writeFile(samples, '');
	await writeFile(
		join(root, 'ps'),
		`#!/bin/sh
read clock < '${clock}'
if [ -e '${gate}' ]; then echo >> '${held}'; while [ -e '${gate}' ]; do /bin/sleep 0.01; done; echo >> '${held}'; fi
printf '1000 %s\\n' "$clock"
echo >> '${samples}'
`,
		{ mode: 0o700 }
	);
	vi.stubEnv('PATH', root);
	onTestFinished(() => void vi.unstubAllEnvs());
	return {
		set,
		// EDGE_CASE: Only the third new line proves that a sample started after this call has been handled.
		sampled: () => lines(samples, 3),
		hold: () => lines(held, 1, () => writeFile(gate, '')),
		// EDGE_CASE: A held sample killed at its timeout never replies, which would pass a straddle check unseen.
		release: () => lines(held, 1, () => rename(gate, gate + '.released'))
	};
}

test.skipIf(process.platform !== 'darwin')('the CPU limit counts the clock ps reports, not wall time', async () => {
	const stopped = childScript(`send({t:'log',text:String(process.pid)}); process.kill(process.pid, 'SIGSTOP');`);
	await scriptedProcess(stopped, async (runtime, root) => {
		const ps = await fakePs(root, '0:59.99');
		const f = fixture(runtime);
		const ready = logged(f, isPidLog);
		const running = f.run('');
		const settled = vi.fn();
		void running.then(settled);
		await beforeExit(ready, running);
		await ps.sampled();
		await ps.set('1:00.23');
		await ps.sampled();
		expect(settled).not.toHaveBeenCalled();
		await ps.set('1:00.24');
		expect(shown(await running)).toContain('exceeded 250ms synchronous CPU limit');
		expectReaped(checkedPid(f.snapshots[0]));
	});
});

test.skipIf(process.platform !== 'darwin')('a sample that straddles two steps is dropped', async () => {
	const stepping = childScript(`
		send({t:'log',text:String(process.pid)});
		afterFile(() => {
			send({t:'call',id:1,op:'observe',args:[]});
			process.stdin.once('data', () => {
				send({t:'log',text:'stepped'});
				process.kill(process.pid, 'SIGSTOP');
			});
		});
	`);
	await scriptedProcess(stepping, async (runtime, root) => {
		const ps = await fakePs(root, '0:00.00');
		const f = fixture(runtime);
		const ready = logged(f, isPidLog);
		const running = f.run('');
		const settled = vi.fn();
		void running.then(settled);
		await beforeExit(ready, running);
		// EDGE_CASE: The first sample starts before the first step, so the held one must be a later one.
		await ps.sampled();
		await ps.hold();
		const stepped = logged(f, (block) => block.endsWith('stepped'));
		await writeFile(join(root, 'go'), '');
		await beforeExit(stepped, running);
		await ps.set('0:00.30');
		await ps.release();
		await ps.sampled();
		// EDGE_CASE: Had the held sample set this step's baseline to 0, the 300 ms clock would have ended it.
		expect(settled).not.toHaveBeenCalled();
		await ps.set('0:00.55');
		expect(shown(await running)).toContain('exceeded 250ms synchronous CPU limit');
		expectReaped(checkedPid(f.snapshots[0]));
	});
});

test('a step that neither calls nor returns uses no CPU and ends at the 5s backstop', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	onTestFinished(() => void vi.useRealTimers());
	const f = fixture();
	const entered = logged(f, (block) => block === 'entered');
	const running = f.run("browser.log('entered'); await new Promise(() => {});");
	await beforeExit(entered, running);
	// EDGE_CASE: Samples run in real time, so the idle child is measured past the CPU limit's wall duration.
	await sleep(500);
	await vi.advanceTimersByTimeAsync(5000);
	expect(shown(await running)).toContain('no browser call or result within 5s');
});

posixTest('host byte decoder preserves split UTF-8 at the cap and rejects cap + 1 before parsing', async () => {
	const footer = '"}\n';
	const header = '{"t":"done","hasValue":true,"value":"';
	const frameSize = RESPONSE_BYTES - Buffer.byteLength(header + footer);
	await scriptedProcess(
		`
		process.stdin.once('data', () => {
			const size = ${frameSize};
			const frame = Buffer.from(${JSON.stringify(header)} + '🚀' + 'x'.repeat(size - 4) + ${JSON.stringify(footer)});
			process.stdout.write('{"t":"start"}\\n');
			const split = ${Buffer.byteLength(header)} + 1;
			process.stdout.write(frame.subarray(0, split));
			setTimeout(() => { process.stdout.end(frame.subarray(split)); process.stdin.destroy(); }, 15);
		});
	`,
		async (runtime) => {
			const f = fixture(runtime);
			const output = shown(await f.run(''));
			expect(output).toContain('🚀');
			expect(output).not.toContain('\uFFFD');
			expect(Buffer.byteLength(output)).toBe(16384);
		}
	);
	await scriptedProcess(
		childScript(`
			process.stdout.write(Buffer.alloc(${RESPONSE_BYTES}, 'x'));
		`),
		async (runtime) => expect(failure(await fixture(runtime).run('')).message).toBe(FRAME_REFUSAL)
	);
});

function capturing(readTarget: () => WriteTarget) {
	return async function capture() {
		const { document } = readTarget();
		const { publication } = observed(readTarget());
		return Result.ok(capturedImage(document, new Uint8Array([1]), publication));
	};
}

const CUT_OFF_CALLS = {
	click: { op: 'click', args: "'r1e1'", failed: [] },
	'failed release': { op: 'click', args: "'r1e1'", failed: ['release input'] },
	'failed dispose': { op: 'fill', args: "[{x:1,y:2,text:'a'}]", failed: ['dispose form'] }
} as const;

posixTest.each(['click', 'failed release', 'failed dispose'] as const)(
	'the 60s wall limit during an in-flight %s observes only when no cleanup failed',
	async (kind) => {
		const { op, args, failed } = CUT_OFF_CALLS[kind];
		const source = childScript(`send({t:'call',id:1,op:'${op}',args:[${args}]});`, 'File');
		await scriptedProcess(source, async (runtime, root) => {
			const variant = failed.length > 0 ? 'CloseFails' : 'Default';
			const captured = vi.fn(capturing(() => f.readTarget()));
			const overrides: Partial<PageController> = {
				capture: captured,
				async downloads() {
					return Result.ok({ items: [], total: 0 });
				},
				async prepareForm(target) {
					return Result.ok({
						_tag: 'Atomic',
						write: () => ({
							...NON_INPUT,
							target,
							submit() {
								f.entered.resolve();
								return f.physical.promise;
							}
						}),
						async dispose() {
							return Result.err(
								new CleanupFailedError({
									message: 'Browser cleanup failed.',
									failures: [
										{ step: 'dispose form', kind: 'Error', error: refusedError('Dispose failed.') }
									]
								})
							);
						}
					});
				},
				submitForm(write, gate, unit) {
					return gate.runUnit({ ...write, ...unit });
				}
			};
			const f = lifecycleFixture(runtime, overrides, variant);
			if (kind === 'failed release') {
				f.released.mockReturnValueOnce(Result.err(refusedError('Input release failed.')));
			}
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
			try {
				const running = f.session.dispatch(
					BROWSER_TOOL_IDS.script,
					{ code: 'return 0;', screenshot: 'always' },
					{ sessionId: 'script-test' }
				);
				await vi.advanceTimersByTimeAsync(4000);
				await writeFile(join(root, 'go'), '');
				await beforeExit(f.entered.promise, running);
				await vi.advanceTimersByTimeAsync(56000);
				f.physical.resolve(Result.ok());
				const result = await running;
				if (failed.length > 0) {
					expect(cleanupFailures(extractCleanupFailure(failure(result))).map(({ step }) => step)).toEqual(
						failed
					);
				} else {
					expect(shown(result)).toContain(
						'Script stopped at call #1: Script aborted: exceeded 60s wall-clock limit.'
					);
				}
				const observations = failed.length > 0 ? 0 : 1;
				expect(captured).toHaveBeenCalledTimes(observations);
				expect(sessionCounters(f.authority.cell.get()).observations).toBe(observations);
				expect(f.journaled.filter((type) => type === 'script' || type === 'observe')).toEqual(
					observations ? ['script', 'observe'] : ['script']
				);
				expect(f.released).toHaveBeenCalledTimes(op === 'click' ? 1 : 0);
			} finally {
				vi.useRealTimers();
			}
		});
	}
);

posixTest(
	'a release failure known only to the write gate outranks a prompt that opened after the cut-off',
	async () => {
		const source = childScript(`send({t:'call',id:1,op:'click',args:['r1e1']});`, 'File');
		await scriptedProcess(source, async (runtime, root) => {
			const f = lifecycleFixture(runtime, {}, 'CloseFails');
			f.released.mockReturnValueOnce(Result.err(refusedError('Input release failed.')));
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
			try {
				const running = f.run('return 0;');
				await vi.advanceTimersByTimeAsync(4000);
				await writeFile(join(root, 'go'), '');
				await beforeExit(f.entered.promise, running);
				await vi.advanceTimersByTimeAsync(56000);
				f.open(1, consumed());
				f.physical.resolve(
					Result.err({
						cause: abortedError('Write', 'The physical input was stopped.'),
						disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
						cleanup: NONE_CLEANUP
					})
				);
				expect(cleanupFailures(extractCleanupFailure(failure(await running)))).toMatchObject([
					{ step: 'release input' }
				]);
			} finally {
				vi.useRealTimers();
			}
		});
	}
);

posixTest('a release failure known only to the write gate ends a cut-off script before observing', async () => {
	const source = childScript(`
		send({t:'log',text:String(process.pid)});
		send({t:'call',id:1,op:'click',args:['r1e1']});
		afterFile(() => {
			for (let id = 2; id <= ${BROWSER_MAX_SCRIPT_CALLS + 1}; id++) send({t:'call',id,op:'click',args:['r1e1']});
		});
	`);
	await scriptedProcess(source, async (runtime, root) => {
		const captured = vi.fn(capturing(() => f.readTarget()));
		const f = lifecycleFixture(runtime, { capture: captured }, 'CloseFails');
		f.released.mockReturnValueOnce(Result.err(refusedError('Input release failed.')));
		const running = f.run('return 0;');
		await beforeExit(f.entered.promise, running);
		const pid = activeScriptPid(f);
		await writeFile(join(root, 'go'), '');
		await vi.waitFor(() => expectReaped(pid));
		f.physical.resolve(
			Result.err({
				cause: abortedError('Write', 'The physical input was stopped.'),
				disposition: { _tag: 'Uncertain', units: { _tag: 'Single' } },
				cleanup: NONE_CLEANUP
			})
		);
		expect(cleanupFailures(extractCleanupFailure(failure(await running)))).toMatchObject([
			{ step: 'release input' }
		]);
		expect(captured).not.toHaveBeenCalled();
		expect(f.journaled.filter((type) => type === 'script' || type === 'observe')).toEqual(['script']);
	});
});

test.each(['Release', 'Take'] as const)(
	'a %s during a script answers as a job the session no longer owns',
	async (event) => {
		const f = lifecycleFixture(
			EXECUTABLE,
			{
				capture: capturing(() => f.readTarget()),
				async downloads() {
					return Result.ok({ items: [], total: 0 });
				}
			},
			'Default',
			{ askUser: 'Enabled' }
		);
		const turn = { session: 'script-test', order: 1 };
		(await f.session.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } })).unwrap();
		const running = f.run('return await browser.click("r1e1");');
		await beforeExit(f.entered.promise, running);
		const moving =
			event === 'Release'
				? f.session.host.drive({ _tag: 'Release', turn })
				: f.session.host.take('person wants control', f.session.host.current().owner.claim);
		await new Promise<void>((resolve) => setImmediate(resolve));
		f.physical.resolve(Result.ok());
		expect((await moving).isOk()).toBe(true);
		expect((await running).unwrap()).toEqual({
			_tag: 'Done',
			output:
				event === 'Release'
					? STALE_MESSAGE
					: 'Script stopped at call #1: the user took control of the page. Wait for the next message when they hand control back.'
		});
	}
);

test('browser.wait takes a text condition, a gone condition or milliseconds', async () => {
	const f = fixture();
	const result = await f.run(`
		await browser.wait(500);
		await browser.wait({ text: 'a' });
		await browser.wait({ gone: 'a' });
		const errors = [];
		for (const arg of [{}, { text: 'a', gone: 'b' }, 'a', undefined, 20000, { text: '' }, { milliseconds: 5 }]) {
			try { await browser.wait(arg); } catch (error) { errors.push([error.code, error.message]); }
		}
		return errors;
	`);
	const takes = 'browser.wait takes { text }, { gone } or milliseconds.';
	expect(returned(result)).toEqual(
		[
			takes,
			takes,
			takes,
			takes,
			'milliseconds must be between 0 and 10000.',
			'text must contain 1 to 200 non-whitespace characters.',
			takes
		].map((message) => ['InvalidArguments', message])
	);
	expect(f.commands).toEqual([
		{ _tag: 'ActWait', until: { _tag: 'Time', milliseconds: 500 } },
		{ _tag: 'ActWait', until: { _tag: 'Shown', text: 'a' } },
		{ _tag: 'ActWait', until: { _tag: 'Gone', text: 'a' } }
	]);
});

test('a script reply pushes back on timed waits only', async () => {
	const note =
		'Note: actions auto-settle; timed waits only pace polling. If still loading, use browser.wait({ gone }) or browser.wait({ text }).';
	const f = fixture();
	const timed = shown(await f.run('await browser.wait(1); await browser.wait(2); browser.log("x"); return 1;'));
	expect(timed).toMatch(/^Script ok \(2 calls, \d+\.\d{2}s; 2 timed waits \d+\.\d{2}s\)\n/);
	expect(timed.split('\n').slice(1)).toEqual([note, 'Logs:', 'x', 'Return:', '1']);
	const stopped = shown(await f.run('await browser.wait(1); throw new Error("boom");'));
	expect(stopped).toMatch(
		/^Script stopped at call #1 \(1 timed wait \d+\.\d{2}s\): Error: boom\nNote: actions auto-settle; timed waits only pace polling\.[^\n]*$/
	);
	const condition = shown(await f.run('await browser.wait({ text: "a" }); return 1;'));
	expect(condition).toMatch(/^Script ok \(1 call, \d+\.\d{2}s\)\nReturn:\n1$/);
	const failed = shown(await f.run('await browser.wait({ gone: "a" }); throw new Error("boom");'));
	expect(failed).toBe('Script stopped at call #1: Error: boom');
	f.shared.runStep = async () => Result.err(refusedError('The page did not answer.'));
	const uncounted = shown(await f.run('try { await browser.wait(1); } catch {} return 1;'));
	expect(uncounted).toMatch(/^Script ok \(1 call, \d+\.\d{2}s\)\nReturn:\n1$/);
});

test('a script reply says that a load with no response was stopped', async () => {
	const note = 'Note: A page load got no response in 30 s and was stopped.';
	const f = fixture();
	let loads = 0;
	f.page.stoppedLoads = () => loads;
	const run = f.shared.runStep.bind(f.shared);
	f.shared.runStep = async function stopsLoad(...args) {
		loads += 1;
		return run(...args);
	};
	const ok = shown(await f.run('await browser.wait({ text: "a" }); await browser.wait({ text: "a" }); return 1;'));
	expect(ok.split('\n').slice(1)).toEqual([note, 'Return:', '1']);
	const stopped = shown(await f.run('await browser.wait({ text: "a" }); throw new Error("boom");'));
	expect(stopped).toBe('Script stopped at call #1: Error: boom\n' + note);
	const both = shown(await f.run('await browser.wait(1); return 1;'));
	expect(both.split('\n').slice(1)).toEqual([
		'Note: actions auto-settle; timed waits only pace polling. If still loading, use browser.wait({ gone }) or browser.wait({ text }).',
		note,
		'Return:',
		'1'
	]);
	const quiet = shown(await f.run('return 1;'));
	expect(quiet).toMatch(/^Script ok \(0 calls, \d+\.\d{2}s\)\nReturn:\n1$/);
});

test.each([
	['Owed', 1],
	['Done', 0]
] as const)('a dialog answered after a condition wait settles once: settle %s', async (settle, settles) => {
	const f = fixture();
	const settled = vi.fn(async () => Result.ok());
	f.page.settle = settled;
	f.shared.runStep = async function opensDialog() {
		f.prompt.set({
			_tag: 'Open',
			openingId: 1,
			prompt: {
				// SAFETY: Synthetic prompt identity.
				id: 1 as PromptId,
				generation: DOCUMENT.generation,
				kind: 'alert',
				message: 'Saved',
				defaultValue: '',
				address: URL
			}
		});
		return Result.ok({ ...ACTION_DONE, settle });
	};
	f.job.answerInline = async function answer() {
		f.prompt.set(NONE);
		return Result.ok({ dismissedBeforeUnload: 'No' });
	};
	const result = await f.run(`
		const waited = await browser.wait({ text: 'Saved' });
		const before = await browser.dialog('accept');
		return [waited.ok, waited.dialog.message, before.ok];
	`);
	expect(returned(result)).toEqual([true, 'Saved', true]);
	expect(settled).toHaveBeenCalledTimes(settles);
});

test('a script catches a condition wait that timed out', async () => {
	const f = fixture();
	f.shared.runStep = async function timedOut() {
		return Result.err(refusedError(WAIT_TIMEOUT_MESSAGES.Gone));
	};
	const result = await f.run(`
		try { await browser.wait({ gone: 'a' }); } catch (error) { return [error.code, error.message]; }
	`);
	expect(returned(result)).toEqual(['Refused', 'Waited 10 s: the text is still there.']);
});
