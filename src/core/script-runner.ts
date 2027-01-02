import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { win32, posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { Result } from 'better-result';

import type { NameQuery, RefQuery } from './browser-wire.ts';
import { killProcessGroup, signalProcess } from './cleanup.ts';
import type { ProcessGroupTarget } from './cleanup.ts';
import { canCapture, hasNoPhysicalEffects, isSettledBeforeUnload, REF_MESSAGES } from './commands.ts';
import type { PresentedCommandReply, ScriptCommandRunner, StepOutcome } from './commands.ts';
import type { OperationAllowance, ResolvedSessionPolicy } from './config.ts';
import {
	BROWSER_MAX_SCRIPT_CODE_CHARS,
	MAX_FILL_FIELDS,
	BROWSER_MAX_SCRIPT_CALLS,
	PROCESS_EXIT_VERIFY_MS,
	SCRIPT_CPU_GAS_MS,
	SETTLE_ACTION_BUDGET_MS,
	SCRIPT_IPC_MAX_RESPONSE_BYTES,
	SCRIPT_IPC_MAX_RESULT_BYTES,
	SCRIPT_IPC_MAX_STARTUP_BYTES,
	SCRIPT_NODE_MAX_OLD_SPACE_MB,
	SCRIPT_STARTUP_MS,
	SCRIPT_STDERR_TAIL_CHARS,
	SCRIPT_RSS_LIMIT_BYTES,
	SCRIPT_RSS_POLL_LINUX_MS,
	SCRIPT_RSS_POLL_OTHER_MS,
	SCRIPT_SLICE_WALL_MS,
	SCRIPT_WALL_MS,
	SCRIPT_MAX_LOG_BYTES,
	SCRIPT_MAX_OUTPUT_BYTES,
	LIVE_TARGET_NAME_MAX
} from './constants.ts';
import type { JobRuntime, PromptAfter, PromptLookup } from './control.ts';
import {
	abortedError,
	cleanupOf,
	extractCleanupFailure,
	formatUnknownError,
	hostDefect,
	isDocumentReplaced,
	mergeCleanupErrors,
	NONE_CLEANUP,
	refusedError,
	STOPPED_LOAD_NOTICE
} from './errors.ts';
import type { AbortedError, BrowserError, CleanupAttachment, RefusedError } from './errors.ts';
import { projectBrowserText } from './format.ts';
import type { BrowserText, JsonRecord, JsonValue, TextProjector } from './format.ts';
import { createByteFrameDecoder } from './frames.ts';
import { isBoolean, isFiniteNumber, isJsonArray, isList, isObject, isRecord, isString } from './guards.ts';
import type { AdaptiveObservation, PageController } from './page.ts';
import type { JournalPublisher } from './privacy.ts';
import { classifyRuntimeVersion, hostRuntimeEnv, selectRuntime } from './script-runtime.ts';
import type { ExecutableRuntime, RuntimeMode, RuntimeProbeEnv, ScriptRuntimeKind } from './script-runtime.ts';
import type { DocumentId, LogState, Prompt } from './session-machine.ts';
import type { SettlePolicy } from './settle.ts';
import { NAVIGATION_SETTLE_POLICY } from './settle.ts';
import { asSignal, awaitBounded, checkCancel, signalOf, unlessCancelled } from './signal.ts';
import type { WaitCancel } from './signal.ts';
import {
	decodeClickOptions,
	decodeFillSubmit,
	decodeAdmittedFillValue,
	projectFillPolicy,
	decodeResolvedText,
	decodeUploadPaths,
	DIALOG_PROMPT_TEXT_ERROR,
	FIELD_TARGET_MISSING_ERROR,
	REF_PATTERN,
	permitsScriptOperation,
	scriptActions,
	scriptReads,
	SCROLL_ERROR,
	SECRET_ERROR,
	WAIT_FORM_ERROR
} from './tool-schema.ts';
import type { ActStep, FillField, ScriptActionByOp, SpatialTarget } from './tool-schema.ts';

export const SCRIPT_OPS = [
	'observe',
	'find',
	'read',
	'downloads',
	'diagnostics',
	'tabs',
	'clipboard',
	'navigate',
	'back',
	'forward',
	'reload',
	'wait',
	'click',
	'fill',
	'keypress',
	'hover',
	'scroll',
	'drag',
	'upload',
	'dialog',
	'tabSwitch'
] as const;

export type ScriptOp = (typeof SCRIPT_OPS)[number];

const GUEST_INIT_SOURCE = `
(function(send, setRecv) {
  'use strict';
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const typeTag = Function.prototype.call.bind(Object.prototype.toString);
  const ops = ${JSON.stringify(SCRIPT_OPS)};
  function encodeArg(key, value) {
    return typeTag(value) === '[object RegExp]' ? { regexp: value.source, flags: value.flags } : value;
  }
  let seq = 0;
  const pending = new Map();
  function decodeResponse(line) {
    const msg = parse(line);
    const entry = pending.get(msg.id);
    return entry === undefined ? { tag: 'Invalid' } : { tag: 'Matched', msg, entry };
  }
  setRecv(function(line) {
    const response = decodeResponse(line);
    if (response.tag === 'Invalid') throw new Error('Unknown bridge response.');
    const { msg, entry } = response;
    pending.delete(msg.id);
    if (msg.t === 'res') {
      entry.resolve(msg.value);
    } else {
      const err = new Error(msg.message);
      err.code = msg.code;
      if (msg.hint) err.hint = msg.hint;
      entry.reject(err);
    }
  });
  const browser = Object.create(null);
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    browser[op] = function(...args) {
      while (args.length > 0 && args[args.length - 1] === undefined) args.pop();
      return new Promise(function(resolve, reject) {
        let payload;
        try {
          payload = stringify(args, encodeArg);
        } catch {
          reject(new TypeError('Arguments to browser.' + op + ' must be JSON-serializable.'));
          return;
        }
        const id = ++seq;
        pending.set(id, { resolve, reject });
        send('{"t":"call","id":' + id + ',"op":"' + op + '","args":' + payload + '}');
      });
    };
  }
  browser.log = function(...values) {
    let text = '';
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      let part;
      if (typeof v === 'string') {
        part = v;
      } else {
        try {
          const s = stringify(v);
          part = s === undefined ? String(v) : s;
        } catch {
          part = String(v);
        }
      }
      text += i ? ' ' + part : part;
    }
    send(stringify({ t: 'log', text }));
  };
  Object.freeze(browser);
  return function(fn, done) {
    Promise.resolve().then(function() { return fn(browser); }).then(
      function(value) {
        if (value === undefined) {
          send(stringify({ t: 'done', hasValue: false }));
        } else {
          let encoded;
          try { encoded = stringify(value); } catch {}
          if (encoded === undefined) {
            send(stringify({ t: 'throw', name: 'TypeError', message: 'Return value must be JSON-serializable.' }));
          } else {
            send('{"t":"done","hasValue":true,"value":' + encoded + '}');
          }
        }
        done();
      },
      function(err) {
        const name = err && typeof err.name === 'string' ? err.name : 'Error';
        const message = err && typeof err.message === 'string' ? err.message : String(err);
        const code = err && typeof err.code === 'string' ? err.code : undefined;
        send(stringify(code ? { t: 'throw', name, message, code } : { t: 'throw', name, message }));
        done();
      }
    );
  };
})
`;

const URL_INIT_SOURCE = `
(function(make) {
  const attached = Symbol();
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  function unwrap(reply) {
    if (reply.ok) return reply.value;
    throw new TypeError(reply.message);
  }
  function string(value) { return \`\${value}\`; }
  function args(values, min = 0) {
    // EDGE_CASE: Native arity errors precede coercion of the supplied arguments.
    return stringify(values.map(value => values.length < min || value === undefined ? null : string(value)));
  }
  function paramRecord(init) {
    const record = Object.create(null);
    for (const [key, value] of Object.entries(init)) record[key] = string(value);
    return record;
  }
  class SafeURLSearchParams {
    #access;
    constructor(init = '', access) {
      this.#access = init === attached ? access : unwrap(make('params', stringify(
        init == null ? '' : typeof init !== 'object' && typeof init !== 'function' ? string(init) :
          Symbol.iterator in init ? Array.from(init, pair => Array.from(pair, string)) :
          paramRecord(init)
      )));
    }
    #invoke(key, values, min) { return parse(unwrap(this.#access('call', key, args(values, min))) ?? 'null'); }
    get size() { return unwrap(this.#access('get', 'size')); }
    append(...values) { this.#invoke('append', values.slice(0, 2), 2); }
    delete(...values) { this.#invoke('delete', values.slice(0, 2), 1); }
    get(...values) { return this.#invoke('get', values.slice(0, 1), 1); }
    getAll(...values) { return this.#invoke('getAll', values.slice(0, 1), 1); }
    has(...values) { return this.#invoke('has', values.slice(0, 2), 1); }
    set(...values) { this.#invoke('set', values.slice(0, 2), 2); }
    sort() { this.#invoke('sort', []); }
    toString() { return this.#invoke('toString', []); }
    *entries() {
      const next = unwrap(this.#access('iterator'));
      for (let pair; (pair = unwrap(next())) !== undefined;) yield parse(pair);
    }
    *keys() { for (const [key] of this) yield key; }
    *values() { for (const [, value] of this) yield value; }
    [Symbol.iterator]() { return this.entries(); }
    forEach(fn, thisArg) {
      if (typeof fn !== 'function') throw new TypeError('The "callback" argument must be of type function.');
      for (const [key, value] of this) fn.call(thisArg, value, key, this);
    }
    get [Symbol.toStringTag]() { return 'URLSearchParams'; }
  }
  class SafeURL {
    #access;
    #params;
    constructor(...values) {
      this.#access = values[0] === attached ? values[1] : unwrap(make('url', args(values.slice(0, 2))));
      this.#params = new SafeURLSearchParams(attached, unwrap(this.#access('params')));
    }
    static canParse(url, base) { return SafeURL.parse(...arguments) !== null; }
    static parse(...values) {
      const access = unwrap(make('parse', args(values.slice(0, 2))));
      return access === null ? null : new SafeURL(attached, access);
    }
    get searchParams() { return this.#params; }
    toString() { return this.href; }
    toJSON() { return this.href; }
    get [Symbol.toStringTag]() { return 'URL'; }
    static {
      for (const key of ['href','origin','protocol','username','password','host','hostname','port','pathname','search','hash']) {
        Object.defineProperty(this.prototype, key, {
          enumerable: true,
          get() { return unwrap(this.#access('get', key)); },
          ...(key === 'origin' ? {} : { set(value) { unwrap(this.#access('set', key, string(value))); } })
        });
      }
    }
  }
  Object.freeze(Object.prototype);
  for (const ctor of [SafeURL, SafeURLSearchParams]) {
    Object.freeze(ctor.prototype);
    Object.freeze(ctor);
  }
  Object.defineProperties(globalThis, {
    URL: { value: SafeURL },
    URLSearchParams: { value: SafeURLSearchParams }
  });
})
`;

function buildBootstrapSource(mode: RuntimeMode): string {
	return `
'use strict';
const vm = require('node:vm');
const { createInterface } = require('node:readline');
const hostProcess = process;
const stdin = hostProcess.stdin;
const stdout = hostProcess.stdout;
// EDGE_CASE: Node 24.9 readline reads process.env during construction.
const lines = createInterface({ input: stdin, crlfDelay: Infinity });
const byteLength = Buffer.byteLength;
const NativeURL = URL;
const NativeParams = URLSearchParams;
const mode = ${JSON.stringify(mode)};
function denyHostModule() { throw new Error('Module loading is disabled.'); }
function lock(obj, keys) {
  for (const key of keys) Object.defineProperty(obj, key, { value: undefined, writable: false, configurable: false });
}
if (mode === 'NodeRestricted') {
  const fs = require('node:fs');
  function expectDenial(check, code, message) {
    try { check(); } catch (error) { if (error.code === code) return; }
    throw new Error(message);
  }
  expectDenial(() => ({}).__proto__, 'ERR_PROTO_ACCESS', 'Node prototype access check failed.');
  expectDenial(() => fs.readFileSync(hostProcess.execPath), 'ERR_ACCESS_DENIED', 'Node filesystem permission check failed.');
  const Mod = require('node:module');
  Mod.registerHooks({ resolve: denyHostModule, load: denyHostModule });
  lock(Mod, ['_load']);
  // EDGE_CASE: Define on absent globals so lazy web APIs never initialize Undici.
  for (const key of ['WebSocket','Request','Response','Headers','FormData']) delete globalThis[key];
  lock(globalThis, [
    'process','fetch','WebSocket','EventSource','XMLHttpRequest','Request','Response','Headers','FormData',
    'WebAssembly','SharedArrayBuffer','Atomics','Buffer',
    'setTimeout','setInterval','setImmediate','clearTimeout','clearInterval','clearImmediate'
  ]);
  lock(hostProcess, [
    'kill','exit','abort','reallyExit','binding','_linkedBinding','dlopen','getBuiltinModule','mainModule',
    'stdin','stdout','stderr','send','disconnect','ppid','pid','env','chdir','cwd','umask','setuid','setgid'
  ]);
}
function harden(fn) { return Object.freeze(Object.setPrototypeOf(fn, null)); }
const ctx = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
const denyMod = vm.runInContext("() => { throw new Error('Module loading is disabled.'); }", ctx);
function attempt(fn) {
  try { return { __proto__: null, ok: true, value: fn() }; }
  catch (error) { return { __proto__: null, ok: false, message: error.message }; }
}
function decodeArgs(value) { return JSON.parse(value).map(arg => arg === null ? undefined : arg); }
function wrap(object) {
  return harden((op, key, value) => attempt(() => {
    switch (op) {
      case 'params': return wrap(object.searchParams);
      case 'get': return object[key];
      case 'set': object[key] = value; return;
      case 'call': return JSON.stringify(object[key](...decodeArgs(value)));
      case 'iterator': {
        const iterator = object.entries();
        return harden(() => attempt(() => JSON.stringify(iterator.next().value)));
      }
    }
  }));
}
vm.runInContext(${JSON.stringify(URL_INIT_SOURCE)}, ctx)(
  harden((kind, input) => attempt(() => {
    if (kind === 'params') return wrap(new NativeParams(JSON.parse(input)));
    const values = decodeArgs(input);
    const url = kind === 'url' ? new NativeURL(...values) : NativeURL.parse(...values);
    return url === null ? null : wrap(url);
  }))
);
for (const proto of [NativeURL.prototype, NativeParams.prototype, Object.prototype]) Object.freeze(proto);
const initGuest = new vm.Script(${JSON.stringify(GUEST_INIT_SOURCE)}, {
  filename: 'script-bridge.js', importModuleDynamically: denyMod
}).runInContext(ctx);
let phase = { tag: 'Waiting' };
function transition(event) {
  switch (event.tag) {
    case 'Start':
      if (phase.tag !== 'Waiting') return 'Rejected';
      phase = { tag: 'Running', recv: event.recv };
      return 'Accepted';
    case 'Close':
      if (phase.tag === 'Closed') return 'Rejected';
      phase = { tag: 'Closed' };
      return 'Accepted';
  }
}
function write(line) { stdout.write(line + '\\n'); }
function finish(line) {
  if (transition({ tag: 'Close' }) === 'Rejected') return;
  if (typeof line === 'string') write(line);
  // EDGE_CASE: Keep draining stdin until EOF; parent responses may still be in flight.
  stdout.end();
}
function fail() { finish('{"t":"invalid"}'); }
function tooLarge() { finish('{"t":"overflow"}'); }
function send(line) {
  if (phase.tag !== 'Running') return;
  if (byteLength(line) + 1 > ${SCRIPT_IPC_MAX_RESULT_BYTES}) {
    tooLarge();
    return;
  }
  write(line);
}
function dispatch(line) {
  if (phase.tag === 'Closed') return;
  try {
    const msg = JSON.parse(line);
    if (phase.tag === 'Waiting') {
      if (typeof msg?.code !== 'string' || msg.code.length > ${BROWSER_MAX_SCRIPT_CODE_CHARS}) {
        fail();
        return;
      }
      if (mode === 'NodeRestricted') lock(globalThis, ['require','module','exports']);
      let fn;
      try {
        fn = new vm.Script('(async (browser) => {\\n' + msg.code + '\\n})', {
          filename: 'browser_script.js', importModuleDynamically: denyMod
        }).runInContext(ctx);
      } catch (error) {
        finish(JSON.stringify({ t: 'throw', name: error.name, message: error.message }));
        return;
      }
      const run = initGuest(harden(line => send(line)), harden(recv => transition({ tag: 'Start', recv })));
      write('{"t":"start"}');
      run(fn, harden(() => finish()));
    } else {
      if ((msg?.t !== 'res' && msg?.t !== 'err') || !Number.isSafeInteger(msg.id)) {
        fail();
        return;
      }
      phase.recv(line);
    }
  } catch { fail(); }
}
lines.on('line', dispatch);
lines.on('close', () => finish());
stdin.on('error', () => finish());
`;
}

const PRODUCTION_ARGV: Readonly<Record<RuntimeMode, readonly string[]>> = {
	BunVmOnly: ['--no-env-file', '-e', buildBootstrapSource('BunVmOnly')],
	NodeRestricted: [
		'--permission',
		'--disable-proto=throw',
		'--disallow-code-generation-from-strings',
		`--max-old-space-size=${SCRIPT_NODE_MAX_OLD_SPACE_MB}`,
		'-e',
		buildBootstrapSource('NodeRestricted')
	]
};

const RUNTIME_ENV: Readonly<Record<RuntimeMode, Readonly<Record<string, string>>>> = {
	// EDGE_CASE: A Bun-compiled host's executable is the host app; this makes it run as the bun CLI.
	BunVmOnly: { BUN_BE_BUN: '1' },
	NodeRestricted: {}
};

function runtimeCwd(execPath: string): string {
	return process.platform === 'win32' ? win32.parse(execPath).root : posix.sep;
}

const VERIFY_SOURCE = `
  if ([typeof process, typeof Bun, typeof require, typeof fetch, typeof setTimeout].some(type => type !== 'undefined'))
    throw new Error('Guest global unexpectedly available.');
  for (const check of [() => eval('1'), () => Function('return 1')(), () => import('node:fs'), () => require('node:fs')]) {
    try { await check(); } catch { continue; }
    throw new Error('Guest evaluated code or loaded a module.');
  }
  const url = new URL('/日本語', 'https://example.test');
  url.searchParams.set('note', '🚀');
  if (url.searchParams.get('note') !== '🚀' || !url.href.includes('note=%F0%9F%9A%80'))
    throw new Error('Guest URL support failed.');
  if (await browser.observe() !== '日本語🚀') throw new Error('Bridge response did not round-trip.');
  return 'verified';
`;

type RuntimeCheckState =
	| { readonly _tag: 'Unverified' }
	| { readonly _tag: 'Verifying'; readonly task: Promise<ScriptRuntimeKind> }
	| { readonly _tag: 'Settled'; readonly runtime: ScriptRuntimeKind };

export interface ScriptRuntimeCheck {
	current(): RuntimeCheckState;
	verify(): Promise<ScriptRuntimeKind>;
}

export function createRuntimeCheck(probe: () => Promise<ScriptRuntimeKind>): ScriptRuntimeCheck {
	let state: RuntimeCheckState = { _tag: 'Unverified' };
	async function settle(): Promise<ScriptRuntimeKind> {
		const runtime = await probe();
		state = { _tag: 'Settled', runtime };
		return runtime;
	}
	return {
		current: () => state,
		verify() {
			if (state._tag === 'Unverified') {
				state = { _tag: 'Verifying', task: settle() };
			}
			return state._tag === 'Verifying' ? state.task : Promise.resolve(state.runtime);
		}
	};
}

export const hostRuntimeCheck = createRuntimeCheck(() => probeProduction(hostRuntimeEnv()));

export function resolveScriptRuntime(envOverride?: RuntimeProbeEnv): Promise<ScriptRuntimeKind> {
	return envOverride === undefined ? hostRuntimeCheck.verify() : probeProduction(envOverride);
}

async function probeProduction(env: RuntimeProbeEnv): Promise<ScriptRuntimeKind> {
	try {
		const { _tag: mode, execPath } = selectRuntime(env);
		const deadline = AbortSignal.timeout(SCRIPT_STARTUP_MS);
		const { stdout } = await exec(execPath, ['--version'], {
			env: RUNTIME_ENV[mode],
			cwd: runtimeCwd(execPath),
			timeout: SCRIPT_STARTUP_MS,
			killSignal: 'SIGKILL',
			windowsHide: true
		});
		const runtime = classifyRuntimeVersion({ _tag: mode, execPath, version: stdout.trim() });
		if (runtime._tag === 'Unavailable') {
			return runtime;
		}
		const { outcome, stderr } = await runIsolatedScript({
			runtime,
			code: VERIFY_SOURCE,
			textProjector: {
				project: (text) => text,
				projectUrl: (url) => url,
				redact: (text) => text,
				projectError: (error) => error
			},
			cancelSignal: deadline,
			awaitDisplacement: async () => Result.err(abortedError('Script', 'A probe has no controller.')),
			onLogBlock: () => Result.ok(),
			executeBridgeCall: async () => Result.ok('日本語🚀')
		});
		const { result, cleanup } = outcome;
		if (cleanup._tag === 'Failed') {
			return { _tag: 'Unavailable', reason: cleanup.error.message };
		}
		if (result._tag === 'Ok' && result.value === '"verified"') {
			return runtime;
		}
		return {
			_tag: 'Unavailable',
			reason: stderr || (result._tag === 'Aborted' ? result.reason : JSON.stringify(result))
		};
	} catch (error) {
		return { _tag: 'Unavailable', reason: formatUnknownError(error) };
	}
}

const CPU_GAS_REASON = 'Script aborted: exceeded 250ms synchronous CPU limit.';
const SLICE_WALL_REASON = 'Script aborted: no browser call or result within 5s.';
const WALL_LIMIT_REASON = 'Script aborted: exceeded 60s wall-clock limit.';
const STARTUP_TIMEOUT_REASON = 'Script aborted: startup timed out.';
const MONITOR_REASON = 'Script aborted: subprocess could not be monitored.';
const RSS_LIMIT_REASON = 'Script aborted: exceeded 96 MiB memory limit.';
const OOM_REASON = 'Script aborted: exceeded memory limit.';
const UNEXPECTED_EXIT_REASON = 'Script aborted: JavaScript subprocess terminated unexpectedly.';
const SPAWN_FAILED_REASON = 'Script aborted: failed to start isolated JavaScript subprocess.';
const DISPLACED_REASON = 'The user took control of the page.';
const SCRIPT_WAIT_ERROR = 'browser.wait takes { text }, { gone } or milliseconds.';
const FRAME_LIMIT_REASON = `Script aborted: exceeded ${SCRIPT_IPC_MAX_RESULT_BYTES}-byte IPC frame limit.`;
const CALL_LIMIT_REASON = `Script aborted: exceeded ${BROWSER_MAX_SCRIPT_CALLS}-call limit.`;
const INVALID_FRAME_REASON = 'Script aborted: invalid subprocess frame.';
const exec = promisify(execFile);
const NONE = { _tag: 'None' } as const;
const OPS = new Set<string>(SCRIPT_OPS);

type ScriptData =
	| string
	| number
	| boolean
	| null
	| undefined
	| readonly ScriptData[]
	| { readonly [key: string]: ScriptData };

type BridgeError =
	| { readonly _tag: 'Catchable'; readonly code: string; readonly message: string; readonly hint?: string }
	| { readonly _tag: 'Uncatchable'; readonly reason: string };

type Exit =
	| { readonly _tag: 'Ok'; readonly value?: string }
	| { readonly _tag: 'Thrown'; readonly name: string; readonly message: string; readonly code?: string }
	| { readonly _tag: 'Aborted'; readonly reason: string; readonly op?: ScriptOp; readonly terminal: Terminal };

interface ScriptOutcome {
	readonly result: Exit;
	readonly calls: number;
	readonly durationMs: number;
	readonly logs: LogState;
	readonly cleanup: CleanupAttachment;
}

interface QueuedBridgeCall {
	readonly id: number;
	readonly op: ScriptOp;
	readonly args: readonly JsonValue[];
}

type ChildFrame =
	| { readonly t: 'start' | 'overflow' }
	| { readonly t: 'log'; readonly text: string }
	| ({ readonly t: 'call' } & QueuedBridgeCall)
	| { readonly t: 'done'; readonly value?: JsonValue }
	| ({ readonly t: 'throw' } & Omit<Extract<Exit, { _tag: 'Thrown' }>, '_tag'>);

function isOp(value: JsonValue | undefined): value is ScriptOp {
	return isString(value) && OPS.has(value);
}

function isSequence(value: JsonValue | undefined): value is number {
	return isFiniteNumber(value) && Number.isSafeInteger(value) && value >= 0;
}

function decodeChildFrame(line: string): Result<ChildFrame, RefusedError> {
	const decoded = Result.try(function parse(): JsonValue {
		return JSON.parse(line);
	});
	if (decoded.isOk() && isRecord(decoded.value)) {
		const msg = decoded.value;
		switch (msg.t) {
			case 'start':
			case 'overflow':
				return Result.ok({ t: msg.t });
			case 'log':
				if (isString(msg.text)) {
					return Result.ok({ t: 'log', text: msg.text });
				}
				break;
			case 'call':
				if (isSequence(msg.id) && isOp(msg.op) && isJsonArray(msg.args)) {
					return Result.ok({ t: 'call', id: msg.id, op: msg.op, args: msg.args });
				}
				break;
			case 'done':
				if (msg.hasValue === false || (msg.hasValue === true && msg.value !== undefined)) {
					return Result.ok({ t: 'done', value: msg.hasValue ? msg.value : undefined });
				}
				break;
			case 'throw':
				if (isString(msg.name) && isString(msg.message) && (msg.code === undefined || isString(msg.code))) {
					return Result.ok({ t: 'throw', name: msg.name, message: msg.message, code: msg.code });
				}
				break;
		}
	}
	return Result.err(refusedError(INVALID_FRAME_REASON));
}

type ChildExit = 'Clean' | 'Abnormal';

function spawnScript(
	mode: RuntimeMode,
	execPath: string,
	receive: (frame: Result<ChildFrame, RefusedError>) => void,
	fail: (error: RefusedError) => void
) {
	const isWindows = process.platform === 'win32';
	const child = spawn(execPath, PRODUCTION_ARGV[mode], {
		env: RUNTIME_ENV[mode],
		cwd: runtimeCwd(execPath),
		stdio: 'pipe',
		detached: !isWindows,
		windowsHide: true
	});
	const target: ProcessGroupTarget | typeof NONE =
		child.pid === undefined
			? NONE
			: isWindows
				? { _tag: 'WindowsTree', pid: child.pid }
				: { _tag: 'PosixGroup', pid: child.pid, pgid: child.pid };
	const decoder = createByteFrameDecoder(10, SCRIPT_IPC_MAX_RESULT_BYTES - 1);
	const exit = Promise.withResolvers<ChildExit>();
	let stderr = '';
	child.stderr.setEncoding('utf8').on('data', function capture(chunk: string) {
		stderr = (stderr + chunk).slice(-SCRIPT_STDERR_TAIL_CHARS);
	});
	for (const stream of [child.stdin, child.stdout, child.stderr]) {
		stream.on('error', function pipeError() {
			fail(refusedError(UNEXPECTED_EXIT_REASON));
		});
	}
	child.on('error', function childError() {
		fail(refusedError(SPAWN_FAILED_REASON));
	});
	child.on('close', function closed(code) {
		exit.resolve(code === 0 && child.stdout.readableEnded && decoder.bufferedBytes() === 0 ? 'Clean' : 'Abnormal');
	});
	child.stdout.on('data', function data(chunk: Buffer) {
		const frames = decoder.push(chunk);
		if (frames.isErr()) {
			receive(Result.err(refusedError(FRAME_LIMIT_REASON)));
		} else {
			for (const line of frames.value) {
				receive(decodeChildFrame(line));
			}
		}
	});

	function send(value: Readonly<Record<string, JsonValue | undefined>>, cap: number): Result<void, RefusedError> {
		const bytes = Buffer.from(JSON.stringify(value) + '\n');
		if (bytes.length > cap) {
			return Result.err(refusedError(FRAME_LIMIT_REASON));
		}
		child.stdin.write(bytes);
		return Result.ok();
	}

	function endInput(): void {
		child.stdin.end();
	}

	async function reap(prior: Exit) {
		function waitForClose() {
			return awaitBounded(exit.promise, PROCESS_EXIT_VERIFY_MS);
		}
		const natural = prior._tag === 'Aborted' ? NONE : await waitForClose();
		let finished = prior;
		if (natural._tag !== 'None' && (natural._tag !== 'Settled' || natural.value !== 'Clean')) {
			const error = natural._tag === 'Settled' ? shellFailure(stderr) : refusedError(UNEXPECTED_EXIT_REASON);
			finished = aborted(error.message, undefined, Result.err(error));
		}
		const killed = target._tag === 'None' ? Result.ok() : await killProcessGroup(target, { graceMs: 0 });
		child.stdin.destroy();
		child.stdout.destroy();
		child.stderr.destroy();
		const reaped = natural._tag === 'Settled' ? natural : await waitForClose();
		const cleanup: CleanupAttachment = killed.isErr()
			? { _tag: 'Failed', error: killed.error }
			: reaped._tag === 'Settled'
				? NONE_CLEANUP
				: cleanupOf([
						{
							step: 'script subprocess streams',
							kind: 'Error',
							error: refusedError('Script subprocess streams did not close.')
						}
					]);
		return { exit: finished, cleanup, stderr };
	}
	return { target, send, endInput, reap, exited: exit.promise, stderr: () => stderr };
}

function redactJson(project: (text: string) => string, value: ScriptData, depth = 0): JsonValue {
	// EDGE_CASE: Reject deep nesting even on runtimes with a larger native stack.
	if (depth >= 4096) {
		throw new RangeError('Script JSON nesting limit exceeded.');
	}
	if (value === undefined || value === null) {
		return null;
	}
	if (isString(value)) {
		return project(value);
	}
	if (!isObject(value)) {
		return value;
	}
	if (isList(value)) {
		return value.map((item) => redactJson(project, item, depth + 1));
	}
	const object: Record<string, JsonValue> = Object.create(null);
	for (const [key, item] of Object.entries<ScriptData>(value)) {
		if (item !== undefined) {
			object[project(key)] = redactJson(project, item, depth + 1);
		}
	}
	return object;
}

function fitScriptBlock(text: string, cap: number, marker: string): string {
	if (Buffer.byteLength(text) <= cap) {
		return text;
	}
	const bytes = Buffer.from(text);
	let end = cap - Buffer.byteLength(marker);
	while (end > 0 && (bytes.readUInt8(end) & 0xc0) === 0x80) {
		end--;
	}
	return bytes.toString('utf8', 0, end) + marker;
}

const TIMED_WAIT_NOTE =
	'\nNote: actions auto-settle; timed waits only pace polling. If still loading, use browser.wait({ gone }) or browser.wait({ text }).';

type TimedWaits = { count: number; ms: number };

function formatScriptOutcome(outcome: ScriptOutcome, { count, ms }: TimedWaits, stoppedLoads: number): string {
	const { result, calls, logs: logState, durationMs } = outcome;
	const logs = logState._tag === 'Empty' ? '' : '\nLogs:\n' + logState.block;
	const waits = `${count} timed wait${count === 1 ? '' : 's'} ${(ms / 1000).toFixed(2)}s`;
	const note = (count === 0 ? '' : TIMED_WAIT_NOTE) + (stoppedLoads === 0 ? '' : '\nNote: ' + STOPPED_LOAD_NOTICE);
	if (result._tag !== 'Ok') {
		const detail =
			result._tag === 'Thrown'
				? `: ${result.name}${result.code === undefined ? '' : ' [' + result.code + ']'}: ${result.message}`
				: `${result.op === undefined ? '' : ' browser.' + result.op}: ${result.reason}`;
		return fitScriptBlock(
			`Script stopped at call #${calls}${count === 0 ? '' : ` (${waits})`}${detail}` + note + logs,
			SCRIPT_MAX_OUTPUT_BYTES,
			'\n...[output truncated]'
		);
	}
	const header =
		`Script ok (${calls} call${calls === 1 ? '' : 's'}, ${(durationMs / 1000).toFixed(2)}s${count === 0 ? '' : `; ${waits}`})` +
		note +
		logs;
	if (result.value === undefined) {
		return header;
	}
	const prefix = header + '\nReturn:\n';
	return (
		prefix +
		fitScriptBlock(result.value, SCRIPT_MAX_OUTPUT_BYTES - Buffer.byteLength(prefix), '\n...[return truncated]')
	);
}

const RSS_PLATFORM = process.platform;
const RSS_POLL_MS = RSS_PLATFORM === 'linux' ? SCRIPT_RSS_POLL_LINUX_MS : SCRIPT_RSS_POLL_OTHER_MS;

// EDGE_CASE: An aborted execFile rejects before its child has exited.
async function sampleOutput(
	file: string,
	args: readonly string[],
	timeout: number,
	signal: AbortSignal
): Promise<string> {
	const running = exec(file, args, { signal, timeout, killSignal: 'SIGKILL', windowsHide: true });
	const closed = new Promise((resolve) => running.child.once('close', resolve));
	try {
		return (await running).stdout;
	} finally {
		await closed;
	}
}

type Sample = { readonly _tag: 'Sample'; readonly rssBytes: number; readonly cpuMs: number };
type ProcessSample = typeof NONE | Sample;

// EDGE_CASE: An exited but unreaped process reports no resident memory.
function processSample(rssBytes: number, cpuMs: number): ProcessSample {
	return rssBytes > 0 ? { _tag: 'Sample', rssBytes, cpuMs } : NONE;
}

async function sampleProcess(pid: number, signal: AbortSignal): Promise<ProcessSample> {
	if (RSS_PLATFORM === 'linux') {
		const status = await readFile(`/proc/${pid}/status`, { encoding: 'utf8', signal });
		const stat = await readFile(`/proc/${pid}/stat`, { encoding: 'utf8', signal });
		const rss = /^VmRSS:\s+(\d+) kB$/m.exec(status);
		// EDGE_CASE: The command name may hold spaces and parentheses, so the match runs to its last one.
		const ticks = /^\d+ \(.*\) \S(?: -?\d+){10} (\d+) (\d+) /s.exec(stat);
		// EDGE_CASE: /proc counts CPU time in USER_HZ ticks, 100 a second on every architecture Node supports.
		return rss && ticks ? processSample(Number(rss[1]) * 1024, (Number(ticks[1]) + Number(ticks[2])) * 10) : NONE;
	}
	if (RSS_PLATFORM === 'win32') {
		// EDGE_CASE: A cast turns a $null CPU time into 0, but its .Ticks prints nothing and fails the match.
		const query = `$ErrorActionPreference = 'Stop'; $p = Get-Process -Id ${pid}; $p.WorkingSet64; $p.TotalProcessorTime.Ticks`;
		// EDGE_CASE: A cold PowerShell start often takes more than 500 ms.
		const stdout = await sampleOutput(
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-Command', query],
			2_000,
			signal
		);
		const fields = /^\s*(\d+)\s+(\d+)\s*$/.exec(stdout);
		return fields ? processSample(Number(fields[1]), Math.round(Number(fields[2]) / 10_000)) : NONE;
	}
	const stdout = await sampleOutput('ps', ['-o', 'rss=,time=', '-p', String(pid)], 500, signal);
	const fields = /^\s*(\d+)\s+(\d+):(\d+\.\d+)\s*$/.exec(stdout);
	return fields
		? processSample(Number(fields[1]) * 1024, Math.round((Number(fields[2]) * 60 + Number(fields[3])) * 1000))
		: NONE;
}

type StepMark = number | typeof NONE;

async function startProcessSampler(
	pid: number,
	signal: AbortSignal,
	currentStep: () => StepMark,
	onSample: (sample: Sample, step: StepMark) => void,
	stop: (reason: string) => void
): Promise<void> {
	const cancel = asSignal(signal);
	let misses = 0;
	while (checkCancel(cancel, 'Script').isOk()) {
		const step = currentStep();
		const sample = (await Result.tryPromise(() => sampleProcess(pid, signal))).unwrapOr(NONE);
		if (checkCancel(cancel, 'Script').isErr()) {
			return;
		}
		if (sample._tag === 'Sample') {
			misses = 0;
			onSample(sample, step);
		} else {
			if (signalProcess(pid, 0)._tag === 'ConfirmedDead') {
				return;
			}
			if (++misses === 3) {
				stop(MONITOR_REASON);
				return;
			}
		}
		await sleep(RSS_POLL_MS, undefined, { signal }).catch(function cancelled() {});
	}
}

type DialogSettle = typeof NONE | SettlePolicy;

type Completion = 'Step' | 'None';
type PresentationError = 'Classify' | 'Preserve';
type TaskKind =
	| { readonly _tag: 'Read'; readonly complete: Completion }
	| { readonly _tag: 'Action' }
	| {
			readonly _tag: 'Settle';
			readonly startedAfter: Resume;
			readonly settle: DialogSettle;
			readonly presentationError: PresentationError;
	  };

type PreparedAction = {
	readonly policy: SettlePolicy;
	readonly dispatch: Result<
		| Exclude<StepOutcome, { _tag: 'NextPrompt' | 'Completed' }>
		| (Omit<Extract<StepOutcome, { _tag: 'Completed' }>, 'reply'> & {
				readonly presentationError: PresentationError;
		  }),
		BrowserError
	>;
};

interface OwnedResult<T> {
	readonly cancel: AbortController;
	readonly done: Promise<BridgeResult<T>>;
}

type OwnedRead<T> = Extract<TaskKind, { _tag: 'Read' }> & OwnedResult<T>;
type OwnedBrowserTask =
	| OwnedRead<ScriptData>
	| (Extract<TaskKind, { _tag: 'Action' }> & OwnedResult<PreparedAction>)
	| (Extract<TaskKind, { _tag: 'Settle' }> & OwnedResult<ScriptData>);

interface RunCounters {
	accepted: number;
	started: number;
	log: LogState;
}

type SuspendedStep =
	| typeof NONE
	| {
			readonly _tag: 'Blocked';
			readonly openingId: OpenPrompt['openingId'];
			readonly task: OwnedBrowserTask;
	  };

type Resume =
	| typeof NONE
	| {
			readonly _tag: 'Answered';
			readonly opening: OpenPrompt;
			readonly dismissedBeforeUnload: 'Yes' | 'No';
	  };

const READ_COMPLETED = { _tag: 'ReadCompleted' } as const;
type JoinedTask = typeof NONE | typeof READ_COMPLETED | Extract<StepOutcome, { _tag: 'Report' }>;

async function joinTask(task: OwnedBrowserTask): Promise<Result<JoinedTask, BrowserError>> {
	if (task._tag === 'Action') {
		const result = (await task.done).andThen(({ dispatch }) => dispatch);
		if (result.isErr()) {
			return terminalOf(result.error).map(() => NONE);
		}
		switch (result.value._tag) {
			case 'Completed':
				return Result.ok(NONE);
			case 'Report':
				return Result.ok(result.value);
			case 'Terminal':
				return Result.err(result.value.error);
		}
	}
	const result = await task.done;
	return result.isErr()
		? terminalOf(result.error).map(() => NONE)
		: Result.ok(task._tag === 'Read' && task.complete === 'Step' ? READ_COMPLETED : NONE);
}

function retainCleanup(job: JobRuntime, attachment: CleanupAttachment): void {
	if (attachment._tag === 'Failed') {
		job.deliveryStack.defer('script cleanup', () => Result.err(attachment.error));
	}
}

type Terminal = Result<void, BrowserError>;
function terminalOf(error: BrowserError | BridgeError): Terminal {
	return error._tag === 'Catchable' || error._tag === 'Uncatchable' ? Result.ok() : Result.err(error);
}

type SliceCpu = { readonly _tag: 'Unmeasured' } | { readonly _tag: 'Measured'; readonly fromMs: number };

type RunPhase =
	| { readonly _tag: 'Starting' }
	| {
			readonly _tag: 'Executing';
			readonly step: number;
			readonly backstop: ReturnType<typeof setTimeout>;
			readonly cpu: SliceCpu;
	  }
	| { readonly _tag: 'Awaiting' }
	| { readonly _tag: 'Draining' }
	| { readonly _tag: 'Finalizing' };

interface ScriptRunInput {
	readonly runtime: ExecutableRuntime;
	readonly code: string;
	readonly textProjector: TextProjector;
	readonly awaitDisplacement: (cancel: WaitCancel) => Promise<Result<void, AbortedError>>;
	readonly cancelSignal: AbortSignal;
	onLogBlock(logs: LogState): Result<void, BrowserError>;
	executeBridgeCall(
		call: QueuedBridgeCall,
		index: number,
		active: AbortSignal
	): Promise<Result<ScriptData, BridgeError | BrowserError>>;
}

function aborted(reason: string, op?: ScriptOp, terminal: Terminal = Result.ok()): Exit {
	return { _tag: 'Aborted', reason, op, terminal };
}

function shellFailure(stderr: string): RefusedError {
	return refusedError(/out of memory|Allocation failed/i.test(stderr) ? OOM_REASON : UNEXPECTED_EXIT_REASON);
}

async function runIsolatedScript(input: ScriptRunInput): Promise<{
	readonly outcome: ScriptOutcome;
	readonly stderr: string;
}> {
	const startedAt = performance.now();
	const scope = new AbortController();
	const finishing = Promise.withResolvers<Exit>();
	const project = input.textProjector.project;
	let phase: RunPhase = { _tag: 'Starting' };
	let steps = 0;
	const record: RunCounters = {
		accepted: 0,
		started: 0,
		log: { _tag: 'Empty' }
	};
	let calls = Promise.resolve<CleanupAttachment>(NONE_CLEANUP);

	function finalized(): boolean {
		return phase._tag === 'Finalizing';
	}
	function transition(next: RunPhase): void {
		if (phase._tag === 'Executing' && (next._tag !== 'Executing' || next.step !== phase.step)) {
			clearTimeout(phase.backstop);
		}
		phase = next;
	}
	function execute(): void {
		const backstop = setTimeout(() => stop(SLICE_WALL_REASON), SCRIPT_SLICE_WALL_MS);
		transition({ _tag: 'Executing', step: ++steps, backstop, cpu: { _tag: 'Unmeasured' } });
	}
	function currentStep(): StepMark {
		return phase._tag === 'Executing' ? phase.step : NONE;
	}
	function onSample({ rssBytes, cpuMs }: Sample, step: StepMark): void {
		if (rssBytes > SCRIPT_RSS_LIMIT_BYTES) {
			stop(RSS_LIMIT_REASON);
		} else if (phase._tag === 'Executing' && phase.step === step) {
			if (phase.cpu._tag === 'Unmeasured') {
				transition({ ...phase, cpu: { _tag: 'Measured', fromMs: cpuMs } });
			} else if (cpuMs - phase.cpu.fromMs >= SCRIPT_CPU_GAS_MS) {
				stop(CPU_GAS_REASON);
			}
		}
	}
	function finalize(exit: Exit): void {
		if (finalized()) {
			return;
		}
		transition({ _tag: 'Finalizing' });
		clearTimeout(startup);
		clearTimeout(wall);
		scope.abort(exit._tag === 'Aborted' && exit.terminal.isErr() ? exit.terminal.error.message : undefined);
		finishing.resolve(exit);
	}
	function stop(reason: string, op?: ScriptOp): void {
		finalize(aborted(project(reason), op));
	}
	function failed(error: BrowserError, op?: ScriptOp): void {
		finalize(aborted(project(error.message), op, Result.err(error)));
	}
	function receive(decoded: Result<ChildFrame, RefusedError>): void {
		if (finalized() || phase._tag === 'Draining') {
			return;
		}
		if (decoded.isErr()) {
			failed(decoded.error);
			return;
		}
		const frame = decoded.value;
		if (phase._tag === 'Starting' && (frame.t === 'log' || frame.t === 'call' || frame.t === 'done')) {
			failed(refusedError(INVALID_FRAME_REASON));
			return;
		}
		switch (frame.t) {
			case 'overflow':
				failed(refusedError(FRAME_LIMIT_REASON));
				return;
			case 'start':
				if (phase._tag !== 'Starting') {
					failed(refusedError(INVALID_FRAME_REASON));
					return;
				}
				clearTimeout(startup);
				execute();
				return;
			case 'log': {
				if (record.log._tag === 'Full') {
					return;
				}
				const line = project(frame.text);
				const text = record.log._tag === 'Empty' ? line : record.log.block + '\n' + line;
				const block = fitScriptBlock(text, SCRIPT_MAX_LOG_BYTES, '...[logs truncated]');
				record.log = { _tag: block === text ? 'Open' : 'Full', block };
				input.onLogBlock(record.log).mapError((error) => failed(error));
				return;
			}
			case 'call':
				if (record.accepted >= BROWSER_MAX_SCRIPT_CALLS) {
					stop(CALL_LIMIT_REASON, frame.op);
				} else if (frame.id !== record.accepted + 1) {
					failed(refusedError(INVALID_FRAME_REASON));
				} else {
					record.accepted = frame.id;
					calls = calls.then(async (prior) =>
						mergeCleanupErrors(
							prior,
							await runCall(frame).catch(function defect(cause) {
								failed(hostDefect(cause), frame.op);
								return NONE_CLEANUP;
							})
						)
					);
				}
				return;
			case 'done':
			case 'throw':
				transition({ _tag: 'Draining' });
				child.endInput();
				void calls.then(function drained() {
					if (!finalized()) {
						finishGuest(frame);
					}
				});
		}
	}

	function finishGuest(frame: Extract<ChildFrame, { t: 'done' | 'throw' }>): void {
		if (frame.t === 'throw') {
			finalize({
				_tag: 'Thrown',
				name: project(frame.name),
				message: project(frame.message),
				code: frame.code === undefined ? undefined : project(frame.code)
			});
			return;
		}
		const { value } = frame;
		const formatted =
			value === undefined
				? Result.ok(value)
				: Result.try({
						try: () => JSON.stringify(redactJson(project, value), null, 2),
						catch: () => refusedError('Script return value could not be formatted.')
					});
		if (formatted.isErr()) {
			failed(formatted.error);
		} else {
			finalize({ _tag: 'Ok', value: formatted.value });
		}
	}

	function done(exit: Exit, cleanup: CleanupAttachment, stderr: string) {
		const outcome: ScriptOutcome = {
			result: exit,
			cleanup,
			calls: record.started,
			durationMs: performance.now() - startedAt,
			logs: record.log
		};
		return { outcome, stderr };
	}

	const startup = setTimeout(() => stop(STARTUP_TIMEOUT_REASON), SCRIPT_STARTUP_MS);
	const wall = setTimeout(() => stop(WALL_LIMIT_REASON), SCRIPT_WALL_MS);
	const spawned = Result.try(() => spawnScript(input.runtime._tag, input.runtime.execPath, receive, failed));
	if (spawned.isErr()) {
		failed(refusedError(SPAWN_FAILED_REASON));
		return done(await finishing.promise, NONE_CLEANUP, '');
	}
	const child = spawned.value;

	async function runCall(call: QueuedBridgeCall): Promise<CleanupAttachment> {
		if (finalized()) {
			return NONE_CLEANUP;
		}
		if (phase._tag === 'Executing') {
			transition({ _tag: 'Awaiting' });
		}
		const result = await input.executeBridgeCall(call, record.started++, scope.signal);
		if (finalized()) {
			return result.isErr() && result.error._tag !== 'Catchable' && result.error._tag !== 'Uncatchable'
				? extractCleanupFailure(result.error)
				: NONE_CLEANUP;
		}
		if (result.isOk()) {
			// EDGE_CASE: Download rows are already public; a second host projection would rewrite them.
			const { redact } = input.textProjector;
			respond(call, { t: 'res', value: redactJson(call.op === 'downloads' ? redact : project, result.value) });
			return NONE_CLEANUP;
		}
		const { error } = result;
		if (error._tag === 'Catchable') {
			const { hint } = error;
			respond(call, {
				t: 'err',
				code: project(error.code),
				message: project(error.message),
				hint: hint === undefined ? undefined : project(hint)
			});
		} else if (error._tag === 'Uncatchable') {
			stop(error.reason, call.op);
		} else {
			failed(error, call.op);
		}
		return NONE_CLEANUP;
	}
	function respond(call: QueuedBridgeCall, body: Record<string, JsonValue | undefined>): void {
		if (phase._tag !== 'Awaiting') {
			return;
		}
		execute();
		child.send({ id: call.id, ...body }, SCRIPT_IPC_MAX_RESPONSE_BYTES).mapError((error) => failed(error, call.op));
	}
	function interrupt(): void {
		checkCancel(asSignal(input.cancelSignal), 'Script').mapError((error) => failed(error));
	}

	input.cancelSignal.addEventListener('abort', interrupt, { once: true, signal: scope.signal });
	interrupt();
	const displaced = input.awaitDisplacement(asSignal(scope.signal)).then(
		(result) => {
			if (result.isOk()) {
				failed(abortedError('Script', DISPLACED_REASON));
			}
		},
		(error) => failed(hostDefect(error))
	);
	const sampler =
		child.target._tag === 'None'
			? Promise.resolve()
			: startProcessSampler(child.target.pid, scope.signal, currentStep, onSample, stop);
	void child.exited.then(function exited(exit) {
		if (!finalized() && (phase._tag !== 'Draining' || exit !== 'Clean')) {
			failed(shellFailure(child.stderr()));
		}
	});
	if (!finalized()) {
		child.send({ code: input.code }, SCRIPT_IPC_MAX_STARTUP_BYTES).mapError((error) => failed(error));
	}

	const { exit, cleanup, stderr } = await child.reap(await finishing.promise);
	const [late] = await Promise.all([calls, sampler, displaced]);
	return done(exit, mergeCleanupErrors(cleanup, late), stderr);
}

const PROMPT_OPEN_CATCHABLE_MSG =
	'A browser dialog opened while running this operation; handle it with browser.dialog(...) before retrying.';
const PROMPT_OPEN_UNCATCHABLE_MSG =
	'An unanswered browser dialog is open; handle it with browser.dialog(...) before another action.';
const SCRIPT_PLANNING_FILL_ERROR = 'Planning forms take plain text values (<= 4000 chars).';
const SCRIPT_FILL_ERROR = 'Use browser.fill([{ target, text }], { submit? }) with 1 to 12 controls.';
const REF_FAILURE_CODES = ['Disabled', 'Obscured', 'StaleOrChanged'] as const;
const OBSERVE_HINT = 'Call browser.observe() before retrying.';
const INVALID_TARGET_MESSAGE = `Target must be a ref string such as 'r1e2' (a refs entry's .ref), { name, role?, row? } with name as text (<= ${LIVE_TARGET_NAME_MAX} chars) or a RegExp, role <= 64 and row <= 256 chars, or { x, y }.`;
type BridgeResult<T> = Result<T, BrowserError | BridgeError>;
type OpenPrompt = Extract<PromptLookup, { _tag: 'Open' }>;

function catchable(code: string, message: string, hint?: string): BridgeError {
	return { _tag: 'Catchable', code, message, hint };
}

function invalid(message: string): BridgeError {
	return catchable('InvalidArguments', message);
}

function uncatchable(reason: string): BridgeError {
	return { _tag: 'Uncatchable', reason };
}

function promptData({ kind, message, defaultValue }: Prompt): ScriptData {
	return defaultValue ? { kind, message, defaultValue } : { kind, message };
}

function promptObservation(prompt: Prompt): ScriptData {
	return {
		url: prompt.address,
		title: '',
		scroll: { top: 0, height: 0, view: 0, pct: 0 },
		dialog: promptData(prompt),
		facts: null,
		refs: []
	};
}

function isBoundedString(value: JsonValue | undefined, max: number): value is string {
	return isString(value) && value.length <= max;
}

function decodeTargetName(value: JsonValue | undefined): NameQuery | typeof NONE {
	if (isBoundedString(value, LIVE_TARGET_NAME_MAX)) {
		return { _tag: 'Text', text: value };
	}
	if (!isRecord(value)) {
		return NONE;
	}
	const { regexp, flags } = value;
	return isBoundedString(regexp, LIVE_TARGET_NAME_MAX) &&
		isString(flags) &&
		Result.try(() => new RegExp(regexp, flags)).isOk()
		? { _tag: 'Pattern', source: regexp, flags }
		: NONE;
}

const TRAVEL_OPS: ReadonlySet<string> = new Set(['navigate', 'back', 'forward', 'reload']);

function classifyBrowserError(error: BrowserError, job: JobRuntime): BrowserError | BridgeError {
	const { currentUnit } = job.writeGate.progress();
	// EDGE_CASE: As in the reference harness, a script catches a navigation that failed after the browser answered it.
	const travelled = currentUnit._tag === 'Applied' && TRAVEL_OPS.has(currentUnit.op);
	if (
		job.progress() !== 'continue' ||
		job.writeGate.cleanupAttachment()._tag !== 'None' ||
		!(travelled || hasNoPhysicalEffects(currentUnit)) ||
		extractCleanupFailure(error)._tag === 'Failed'
	) {
		return error;
	}
	switch (error._tag) {
		case 'PageChanged':
		case 'Refused':
		case 'InvalidArguments':
		case 'UnsupportedCapability':
			if (travelled) {
				job.writeGate.completeStep();
			}
			return isDocumentReplaced(error)
				? catchable('StaleOrChanged', error.message, OBSERVE_HINT)
				: catchable('Refused', error.message);
		default:
			return error;
	}
}

function classifyReport(report: BrowserText, projector: TextProjector): BridgeError {
	if (report.output === REF_MESSAGES.OutcomeUnknown) {
		return uncatchable(report.output);
	}
	for (const code of REF_FAILURE_CODES) {
		if (report.output === REF_MESSAGES[code]) {
			return catchable(code, report.output, report.output);
		}
	}
	return catchable('Refused', projectBrowserText(projector, report));
}

export function createScriptCommandRunner(deps: {
	readonly policy: ResolvedSessionPolicy;
	readonly runtimeCheck: ScriptRuntimeCheck;
	readonly page: PageController;
	readonly textProjector: TextProjector;
	readonly journal: JournalPublisher;
}): ScriptCommandRunner {
	const { policy, runtimeCheck, page, textProjector, journal } = deps;
	const fillPolicy = projectFillPolicy(policy);
	const { forms } = fillPolicy;

	async function runScript({
		command,
		job,
		shared
	}: Parameters<ScriptCommandRunner['runScript']>[0]): Promise<Result<PresentedCommandReply, BrowserError>> {
		const loadsBefore = page.stoppedLoads();
		const cancel = asSignal(job.writeGate.signal);
		const live = checkCancel(cancel, 'Script').andThen(() => job.checkCurrent());
		if (live.isErr()) {
			return live;
		}
		const waiting = new AbortController();
		const displaced = job.awaitDisplacement(asSignal(waiting.signal)).then((result) => {
			if (result.isOk()) {
				waiting.abort(DISPLACED_REASON);
			}
		});
		const verified = await unlessCancelled(
			asSignal(signalOf(cancel, waiting.signal)),
			'Script',
			runtimeCheck.verify().then((kind) => Result.ok(kind))
		);
		waiting.abort();
		await displaced;
		if (verified.isErr()) {
			return verified;
		}
		const runtime = verified.value;
		if (runtime._tag === 'Unavailable') {
			return Result.err(refusedError(runtime.reason));
		}
		const begun = job.dispatch({ _tag: 'BeginScript' });
		if (begun.isErr()) {
			return begun;
		}
		const { attribution } = job.job;
		if (runtime._tag === 'BunVmOnly') {
			journal.append('script_sandbox_degraded', { missingBoundary: 'fs_permission_lock' }, attribution);
		}

		let suspended: SuspendedStep = NONE;

		function transitionSuspended(task: OwnedBrowserTask, next: SuspendedStep): 'Accepted' | 'Rejected' {
			if (suspended._tag === 'Blocked' && suspended.task !== task) {
				return 'Rejected';
			}
			suspended = next;
			return 'Accepted';
		}

		const timedWaits: TimedWaits = { count: 0, ms: 0 };

		async function finalizeRun(
			outcome: ScriptOutcome
		): Promise<Result<Extract<PresentedCommandReply, { readonly _tag: 'Reply' | 'Report' }>, BrowserError>> {
			const blocked = suspended;
			const { result } = outcome;
			const failure: Terminal = result._tag === 'Aborted' ? result.terminal : Result.ok();
			const presented =
				result._tag === 'Ok' && blocked._tag === 'Blocked'
					? aborted('Waiting for the browser dialog and suspended operation.')
					: result;
			const summary: BrowserText = {
				output: formatScriptOutcome(
					{ ...outcome, result: presented },
					timedWaits,
					page.stoppedLoads() - loadsBefore
				),
				factInserts: []
			};
			job.writeGate.setPartialOutput(summary.output);
			retainCleanup(job, outcome.cleanup);
			let { cleanup } = outcome;
			function failedCleanup(): CleanupAttachment {
				return cleanup._tag === 'Failed' ? cleanup : job.writeGate.cleanupAttachment();
			}
			const disposition =
				failure.isOk() && failedCleanup()._tag === 'None' && job.progress() === 'continue'
					? job.finishScript(summary.output)
					: 'Clean';
			if (blocked._tag === 'Blocked') {
				const { task } = blocked;
				if (disposition === 'Clean') {
					task.cancel.abort();
				}
				const owned = await joinTask(task);
				transitionSuspended(task, NONE);
				if (owned.isErr()) {
					if (failure.isOk() && (disposition === 'Prompted' || owned.error._tag !== 'Aborted')) {
						return owned;
					}
					const retired = extractCleanupFailure(owned.error);
					retainCleanup(job, retired);
					cleanup = mergeCleanupErrors(cleanup, retired);
				} else if (disposition === 'Prompted') {
					if (owned.value._tag === 'Report') {
						return Result.ok({ _tag: 'Report', reply: owned.value.reply, observation: NONE });
					}
					if (owned.value._tag === 'ReadCompleted') {
						job.writeGate.completeStep();
					}
				}
			}
			return failure.andThen(() => {
				const failed = failedCleanup();
				return failed._tag === 'Failed'
					? Result.err(failed.error)
					: Result.ok({ _tag: 'Reply' as const, reply: summary });
			});
		}

		async function executeBridgeCall(
			call: QueuedBridgeCall,
			callIndex: number,
			active: AbortSignal
		): Promise<BridgeResult<ScriptData>> {
			const { op, args } = call;
			const configured = policy.allowance;
			function disallowed() {
				return Result.err(catchable('Disallowed', `browser.${op} is not available for this session.`));
			}
			if (!configured.bridge.has(op)) {
				return disallowed();
			}
			const open = job.openPrompt();
			if (open._tag === 'Open' && op !== 'observe' && op !== 'dialog') {
				return Result.err(uncatchable(PROMPT_OPEN_UNCATCHABLE_MSG));
			}
			function liveAllowance(): BridgeResult<OperationAllowance> {
				const live = page.currentOperationAllowance();
				if (live.isErr()) {
					return Result.err(classifyBrowserError(live.error, job));
				}
				const { allowance } = live.value;
				return permitsScriptOperation(op, configured, allowance) ? Result.ok(allowance) : disallowed();
			}
			function allowsStep(allowance: OperationAllowance, tag: ActStep['_tag']): boolean {
				return configured.steps.has(tag) && allowance.steps.has(tag);
			}
			const admitted = liveAllowance();
			if (admitted.isErr()) {
				return admitted;
			}
			const reserved = job.reserve('steps');
			if (reserved.isErr()) {
				return Result.err(uncatchable(reserved.error.message));
			}
			const stepped = job.dispatch({ _tag: 'StepScript' });
			if (stepped.isErr()) {
				return stepped;
			}
			const cancel = asSignal(active);

			async function raceTask(
				task: OwnedBrowserTask,
				resume: Resume
			): Promise<BridgeResult<typeof NONE | OpenPrompt>> {
				const observer = new AbortController();
				const after: PromptAfter =
					resume._tag === 'Answered' ? { _tag: 'After', prompt: resume.opening.prompt } : NONE;
				const wait = job.awaitPrompt(after, asSignal(signalOf(cancel, observer.signal)));
				function cancelTask() {
					task.cancel.abort(active.reason);
				}
				active.addEventListener('abort', cancelTask, { once: true, signal: observer.signal });
				try {
					const winner = await Promise.race([
						task.done.then(() => NONE),
						wait.then((value) => ({ _tag: 'Prompt', value }) as const)
					]);
					const live = checkCancel(cancel, 'Script');
					const current = job.openPrompt();
					if (
						live.isOk() &&
						job.progress() === 'continue' &&
						current._tag === 'Open' &&
						(resume._tag === 'None' || current.openingId !== resume.opening.openingId) &&
						transitionSuspended(task, { _tag: 'Blocked', openingId: current.openingId, task }) ===
							'Accepted'
					) {
						return Result.ok(current);
					}
					if (live.isOk() && winner._tag === 'None') {
						transitionSuspended(task, NONE);
						return Result.ok(NONE);
					}
					cancelTask();
					const failure = await joinTask(task);
					transitionSuspended(task, NONE);
					const cleanup = failure.isErr() ? extractCleanupFailure(failure.error) : NONE_CLEANUP;
					if (failure.isErr() && failure.error._tag !== 'Aborted') {
						return failure;
					}
					if (live.isErr()) {
						return Result.err(
							cleanup._tag === 'Failed'
								? abortedError('Script', live.error.message, cleanup, live.error)
								: hasNoPhysicalEffects(job.writeGate.progress().currentUnit) &&
									  job.writeGate.cleanupAttachment()._tag === 'None'
									? uncatchable(live.error.message)
									: live.error
						);
					}
					const ended =
						winner._tag === 'Prompt' && winner.value.isErr()
							? winner.value.error
							: abortedError('Script', 'The turn ended or the user took control of the page.');
					return Result.err(
						cleanup._tag === 'Failed'
							? abortedError(
									'Script',
									ended.message,
									mergeCleanupErrors(extractCleanupFailure(ended), cleanup),
									ended.cause
								)
							: ended
					);
				} finally {
					observer.abort();
					await wait;
				}
			}

			function startTask<K extends TaskKind, T>(
				kind: K,
				work: (signal: WaitCancel) => Promise<BridgeResult<T>>
			): K & OwnedResult<T> {
				const controller = new AbortController();
				const done = Promise.resolve()
					.then(function start() {
						const signal = asSignal(controller.signal);
						const active = checkCancel(cancel, 'Script').andThen(() => checkCancel(signal, 'Script'));
						return active.isErr() ? active : work(signal);
					})
					.catch(function taskDefect(error): BridgeResult<T> {
						return Result.err(hostDefect(error));
					});
				return { ...kind, cancel: controller, done };
			}

			function classify(error: BrowserError | BridgeError): BrowserError | BridgeError {
				return error._tag === 'Catchable' ||
					error._tag === 'Uncatchable' ||
					checkCancel(cancel, 'Script').isErr()
					? error
					: classifyBrowserError(error, job);
			}

			async function read<T extends ScriptData>(
				work: (signal: WaitCancel) => Promise<BridgeResult<T>>,
				onPrompt: (prompt: Prompt) => BridgeResult<T> = function promptOpen() {
					return Result.err(catchable('PromptOpen', PROMPT_OPEN_CATCHABLE_MSG));
				},
				complete: Completion = 'None'
			): Promise<BridgeResult<T>> {
				const task: OwnedRead<T> = startTask({ _tag: 'Read', complete }, async function readAdmitted(signal) {
					const live = liveAllowance();
					return live.isErr() ? Result.err(live.error) : work(signal);
				});
				const raced = await raceTask(task, NONE);
				if (raced.isErr()) {
					return raced.mapError(classify);
				}
				if (raced.value._tag === 'Open') {
					return onPrompt(raced.value.prompt);
				}
				return (await task.done)
					.map((value) => {
						if (task.complete === 'Step') {
							job.writeGate.completeStep();
						}
						return value;
					})
					.mapError(classify);
			}

			function currentDocument() {
				return Result.await(page.document(cancel).then((result) => result.mapError(classify)));
			}

			async function resolveTarget(
				raw: JsonValue | undefined,
				pinned: { readonly _tag: 'Pinned'; readonly generation: DocumentId } | typeof NONE = NONE
			): Promise<BridgeResult<SpatialTarget>> {
				if (isString(raw) && REF_PATTERN.test(raw)) {
					return Result.ok({ _tag: 'Ref', ref: raw });
				}
				if (!isRecord(raw) || raw.ref !== undefined) {
					return Result.err(invalid(INVALID_TARGET_MESSAGE));
				}
				const { x, y, name, role, row } = raw;
				if (x !== undefined || y !== undefined) {
					return isFiniteNumber(x) && isFiniteNumber(y)
						? Result.ok({ _tag: 'Point', x, y })
						: Result.err(invalid('Point target requires finite x and y numbers.'));
				}
				const wanted = decodeTargetName(name);
				if (
					wanted._tag === 'None' ||
					(role !== undefined && !isBoundedString(role, 64)) ||
					(row !== undefined && !isBoundedString(row, 256))
				) {
					return Result.err(invalid(INVALID_TARGET_MESSAGE));
				}
				const query: RefQuery = { name: wanted, role, row };
				return read<SpatialTarget>(function lookup(signal) {
					return Result.gen(async function* () {
						const generation =
							pinned._tag === 'Pinned'
								? pinned.generation
								: (yield* Result.await(page.document(signal))).generation;
						const found = yield* Result.await(page.findRef(generation, query, signal));
						switch (found._tag) {
							case 'Found':
								return Result.ok<SpatialTarget>({ _tag: 'Ref', ref: found.ref });
							case 'BlockedBeforeInput':
								return Result.err(
									catchable(found.reason, REF_MESSAGES[found.reason], REF_MESSAGES[found.reason])
								);
							case 'Ambiguous':
								return Result.err(
									catchable(
										'Ambiguous',
										`Target matched ${found.count} controls; narrow it with role or row, or pass one ref from browser.observe().`,
										'Provide row or role, or use an exact ref from browser.observe().'
									)
								);
							case 'IncompleteScan':
								return Result.err(
									catchable(
										'IncompleteScan',
										'Page exceeded the element scan limit, so live target lookup could not verify uniqueness.',
										'Call browser.observe() and target a visible ref directly.'
									)
								);
							case 'Missing':
								return Result.err(
									catchable(
										'NotFound',
										'No matching control found on the page.',
										'Call browser.observe() to inspect visible controls.'
									)
								);
						}
					});
				});
			}

			function expectedDismissal(error: BrowserError, resume: Resume): boolean {
				return (
					resume._tag === 'Answered' &&
					resume.dismissedBeforeUnload === 'Yes' &&
					isSettledBeforeUnload(
						error,
						job.writeGate.progress().currentUnit,
						job.writeGate.cleanupAttachment()
					)
				);
			}

			function urlOutput(signal: WaitCancel): Promise<BridgeResult<ScriptData>> {
				return page.document(signal).then((result) =>
					result.map((doc) => ({
						ok: true,
						url: doc.url
					}))
				);
			}

			async function finishTask(task: OwnedBrowserTask, resume: Resume): Promise<BridgeResult<ScriptData>> {
				const raced = await raceTask(task, resume);
				function classifyInitial(error: BrowserError | BridgeError) {
					return resume._tag === 'None' && (task._tag !== 'Settle' || task.presentationError === 'Classify')
						? classify(error)
						: error;
				}
				if (raced.isErr()) {
					return raced.mapError(classifyInitial);
				}
				if (raced.value._tag === 'Open') {
					return Result.ok({ ok: true, dialog: promptData(raced.value.prompt) });
				}
				switch (task._tag) {
					case 'Read': {
						const result = await task.done;
						if (result.isErr() && classify(result.error)._tag !== 'Catchable') {
							return result;
						}
						return settleDialog(resume, NAVIGATION_SETTLE_POLICY, result.isOk() ? task.complete : 'None');
					}
					case 'Settle': {
						const result = await task.done;
						if (
							result.isOk() &&
							resume._tag === 'Answered' &&
							(task.startedAfter._tag === 'None' ||
								task.startedAfter.opening.openingId !== resume.opening.openingId)
						) {
							return settleDialog(resume, task.settle, 'None');
						}
						return result.mapError(classifyInitial);
					}
					case 'Action': {
						const result = await task.done;
						if (result.isErr()) {
							return result.mapError(classifyInitial);
						}
						const { dispatch, policy } = result.value;
						if (dispatch.isErr()) {
							return expectedDismissal(dispatch.error, resume)
								? settleDialog(resume, policy, 'Step')
								: dispatch.mapError(classifyInitial);
						}
						const outcome = dispatch.value;
						switch (outcome._tag) {
							case 'Terminal':
								return expectedDismissal(outcome.error, resume)
									? settleDialog(resume, policy, 'Step')
									: Result.err(outcome.error);
							case 'Report':
								return Result.err(classifyReport(outcome.reply, textProjector));
							case 'Completed':
								return settleDialog(
									resume,
									resume._tag === 'Answered' && outcome.settle === 'Owed' ? policy : NONE,
									'None',
									outcome.presentationError
								);
						}
					}
				}
			}

			function settleDialog(
				resume: Resume,
				settle: DialogSettle,
				complete: Completion,
				presentationError: PresentationError = 'Classify'
			): Promise<BridgeResult<ScriptData>> {
				const kind = { _tag: 'Settle', startedAfter: resume, settle, presentationError } as const;
				const task = startTask(kind, async function observeSettlement(signal) {
					if (settle._tag !== 'None') {
						const settled = await page.settle(
							SETTLE_ACTION_BUDGET_MS,
							settle,
							'Action',
							signal,
							attribution
						);
						if (settled.isErr()) {
							return settled;
						}
					}
					if (complete === 'Step') {
						job.writeGate.completeStep();
					}
					return urlOutput(signal);
				});
				return finishTask(task, resume);
			}

			function strictStep(step: Exclude<ActStep, { _tag: 'ActDialog' }>): Promise<BridgeResult<ScriptData>> {
				return finishTask(
					startTask({ _tag: 'Action' }, function perform(signal) {
						return Result.gen(async function* () {
							const policy = yield* Result.await(shared.prepareStep(step, job, signal));
							if (!allowsStep(yield* liveAllowance(), step._tag)) {
								return disallowed();
							}
							const dispatch = await shared.runStep(
								step,
								{
									policy,
									resolve: 'Strict',
									stepIndex: callIndex,
									nonFinal: 'No',
									nextPrompt: 'StopOnPrompt'
								},
								job,
								signal
							);
							return Result.ok<PreparedAction>({
								policy,
								dispatch: dispatch.map((outcome) => {
									if (outcome._tag !== 'Completed') {
										return outcome;
									}
									const presentationError = hasNoPhysicalEffects(job.writeGate.progress().currentUnit)
										? 'Classify'
										: 'Preserve';
									job.writeGate.completeStep();
									return { _tag: 'Completed', settle: outcome.settle, presentationError };
								})
							});
						});
					}),
					NONE
				);
			}

			async function decodedStep(
				action: Exclude<keyof ScriptActionByOp, 'dialog'>,
				body: Readonly<Record<string, JsonValue | undefined>>,
				message?: string
			): Promise<BridgeResult<ScriptData>> {
				const decoded = scriptActions[action](body);
				return decoded.isErr() ? Result.err(invalid(message ?? decoded.error)) : strictStep(decoded.value);
			}

			function observed(sample: AdaptiveObservation): BridgeResult<ScriptData> {
				const accepted = job.acceptItemsOnly(sample);
				if (accepted._tag === 'Superseded') {
					return Result.err(refusedError('The browser observation was superseded.'));
				}
				const { facts } = sample;
				const factFields =
					facts._tag === 'Sample' && facts.value.fields._tag === 'Fields' ? facts.value.fields.value : null;
				const errors =
					facts._tag === 'Sample' && facts.value.errors._tag === 'Delta'
						? { ...facts.value.errors.value }
						: undefined;
				return Result.ok({
					url: sample.document.url,
					title: sample.title,
					scroll: { ...sample.scroll },
					facts: factFields,
					errors,
					dialog: factFields?.dialog ? { kind: 'dom', message: factFields.dialog } : undefined,
					refs: accepted.projection._tag === 'Items' ? accepted.projection.items : []
				});
			}

			return Result.gen(async function* () {
				switch (op) {
					case 'observe':
						return open._tag === 'Open'
							? Result.ok(promptObservation(open.prompt))
							: read(
									(signal) => shared.observe(job, signal).then((sample) => sample.andThen(observed)),
									(prompt) => Result.ok(promptObservation(prompt))
								);
					case 'find': {
						const opts = isRecord(args[1]) ? args[1] : {};
						const decoded = yield* scriptReads
							.find({
								query: args[0],
								scroll: isBoolean(opts.scroll) ? opts.scroll : undefined
							})
							.mapError(invalid);
						return read<ScriptData>(
							async (signal) => {
								const found = await shared.runFind(decoded.query, decoded.scroll, job, signal);
								if (found.isErr()) {
									return found;
								}
								const matches = found.value.matches.map(({ point, ...match }) =>
									point._tag === 'Point' ? { ...match, ...point.value } : match
								);
								return Result.ok({ ...found.value, matches });
							},
							undefined,
							decoded.scroll === 'Scroll' ? 'Step' : 'None'
						);
					}
					case 'read': {
						const opts = isRecord(args[0]) ? args[0] : {};
						const { target: scope } = yield* scriptReads
							.read({
								scope: opts.scope ?? undefined
							})
							.mapError(() => invalid('scope must be "main", "dialog", or "page".'));
						const doc = yield* currentDocument();
						const target =
							opts.ref === undefined
								? scope
								: yield* Result.await(
										resolveTarget(opts.ref, { _tag: 'Pinned', generation: doc.generation })
									);
						if (target._tag === 'Point') {
							return Result.err(invalid('read ref must be a ref string or { role?, name, row? }.'));
						}
						return read<ScriptData>(async (signal) =>
							(await shared.runReadText(doc, target, job, signal)).map((value) => ({
								found: value.found === 'Yes',
								text: value.redacted,
								truncated: value.truncated === 'Yes'
							}))
						);
					}
					case 'downloads': {
						const { mode } = yield* scriptReads.downloads({ downloadId: args[0] }).mapError(invalid);
						return read<ScriptData>(async (signal) =>
							(await shared.readDownloads(mode, job, signal)).map((value) => ({
								entries: value.entries.map((entry) => ({ ...entry }))
							}))
						);
					}
					case 'diagnostics': {
						const { source } = yield* scriptReads
							.diagnostics({
								source: args[0] ?? undefined
							})
							.mapError(() => invalid('diagnostics source must be "all", "browser", or "network".'));
						const { data, reply } = yield* Result.await(
							shared.readDiagnostics(source, job).then((bundle) => bundle.mapError(classify))
						);
						yield* checkCancel(cancel, 'Script');
						yield* job.redeemDiagnostics(reply.prefix);
						return Result.ok(
							'entries' in data
								? { ...data }
								: { browser: { ...data.browser }, network: { ...data.network } }
						);
					}
					case 'tabs':
						return read<ScriptData>(async (signal) =>
							(await shared.readTabs('No', job, signal)).map((tabs) => ({
								tabs: tabs.map((tab) => ({ ...tab }))
							}))
						);
					case 'clipboard':
						return read<ScriptData>(async (signal) =>
							(await shared.readClipboard(job, signal)).map((value) => value.data)
						);
					case 'navigate':
						return decodedStep(
							'navigate',
							{ url: args[0] },
							'url must be a non-empty string (<= 2048 chars).'
						);
					case 'back':
						return strictStep({ _tag: 'ActBack' });
					case 'forward':
						return strictStep({ _tag: 'ActForward' });
					case 'reload':
						return strictStep({ _tag: 'ActReload' });
					case 'wait': {
						const [until] = args;
						const input = isFiniteNumber(until)
							? Result.ok({ milliseconds: until })
							: isRecord(until) && !Object.hasOwn(until, 'milliseconds')
								? Result.ok(until)
								: Result.err(SCRIPT_WAIT_ERROR);
						const decoded = yield* input
							.andThen(scriptActions.wait)
							.mapError((error) => invalid(error === WAIT_FORM_ERROR ? SCRIPT_WAIT_ERROR : error));
						if (decoded.until._tag !== 'Time') {
							return strictStep(decoded);
						}
						const started = performance.now();
						const waited = await strictStep(decoded);
						if (waited.isOk()) {
							timedWaits.count += 1;
							timedWaits.ms += performance.now() - started;
						}
						return waited;
					}
					case 'keypress':
						return decodedStep(
							'keypress',
							{ key: args[0] },
							'key must be a non-empty string (<= 50 chars).'
						);
					case 'tabSwitch':
						return decodedStep('tabSwitch', { index: args[0] });
					case 'click': {
						const target = yield* Result.await(resolveTarget(args[0]));
						const opts = isRecord(args[1]) ? args[1] : {};
						const options = yield* decodeClickOptions(opts).mapError(invalid);
						return strictStep({ _tag: 'ActClick', target, ...options });
					}
					case 'hover': {
						const target = yield* Result.await(resolveTarget(args[0]));
						return strictStep({ _tag: 'ActHover', target });
					}
					case 'drag': {
						const { generation } = yield* currentDocument();
						const pinned = { _tag: 'Pinned', generation } as const;
						const from = yield* Result.await(resolveTarget(args[0], pinned));
						const to = yield* Result.await(resolveTarget(args[1], pinned));
						return strictStep({ _tag: 'ActDrag', from, to });
					}
					case 'scroll': {
						const opts = args[0];
						if (!isRecord(opts) || opts.deltaX === null || opts.deltaY === null) {
							return Result.err(invalid(SCROLL_ERROR));
						}
						const step = yield* scriptActions
							.scroll({
								edge: opts.edge,
								deltaX: opts.deltaX,
								deltaY: opts.deltaY
							})
							.mapError(() => invalid(SCROLL_ERROR));
						if (!allowsStep(admitted.value, step._tag)) {
							return disallowed();
						}
						const ref = opts.ref ?? opts.target;
						if (step._tag !== 'ActScroll' || ref === undefined) {
							return strictStep(step);
						}
						const target = yield* Result.await(resolveTarget(ref));
						return target._tag === 'Ref'
							? strictStep({ ...step, target })
							: Result.err(invalid('scroll ref must be a ref string or { role?, name, row? }.'));
					}
					case 'upload': {
						const paths = decodeUploadPaths(args[1]);
						if (paths.isErr() && paths.error !== 'sourcePath is required.') {
							return Result.err(invalid(paths.error));
						}
						if (paths.isErr() || paths.value.end._tag === 'Rejected') {
							return Result.err(invalid('Each upload sourcePath must be a non-empty string.'));
						}
						const target = yield* Result.await(resolveTarget(args[0]));
						return strictStep({ _tag: 'ActUpload', target, sourcePaths: paths.value });
					}
					case 'fill': {
						const list = args[0];
						const options = args[1] === undefined ? {} : args[1];
						if (
							!isJsonArray(list) ||
							list.length < 1 ||
							list.length > MAX_FILL_FIELDS ||
							!isRecord(options)
						) {
							return Result.err(invalid(SCRIPT_FILL_ERROR));
						}
						const submit = yield* decodeFillSubmit(options).mapError(invalid);
						const admitted: { field: JsonRecord; value: FillField['value'] }[] = [];
						for (const field of list) {
							if (!isRecord(field)) {
								return Result.err(invalid(SCRIPT_FILL_ERROR));
							}
							const { text, secret, sourcePath, name } = field;
							const sources = Number(text !== undefined) + Number(secret !== undefined);
							if (sources + Number(sourcePath !== undefined) > 1) {
								return Result.err(
									invalid('Provide only one value source per field: text, secret, or sourcePath.')
								);
							}
							const value = yield* decodeAdmittedFillValue(
								{ text, secret, sourcePath, name: sourcePath === undefined ? undefined : name },
								fillPolicy
							).mapError((error) =>
								error._tag === 'AdmissionDenied' && forms === 'Direct'
									? catchable('Disallowed', error.message)
									: invalid(forms === 'Planning' ? SCRIPT_PLANNING_FILL_ERROR : error.message)
							);
							if (value._tag === 'SignIn' && value.secret === 'Invalid') {
								return Result.err(invalid(SECRET_ERROR));
							}
							admitted.push({ field, value });
						}
						const { generation } = yield* currentDocument();
						const pinned = { _tag: 'Pinned', generation } as const;
						const items: FillField[] = [];
						for (const { field, value } of admitted) {
							const { target, ref, x, y, selector, name } = field;
							let resolved: FillField['target'];
							if (target !== undefined || ref !== undefined || x !== undefined || y !== undefined) {
								resolved = yield* Result.await(
									resolveTarget(
										target !== undefined ? target : ref !== undefined ? ref : field,
										pinned
									)
								);
							} else if (selector !== undefined) {
								if (forms !== 'Planning') {
									return Result.err(
										catchable(
											'Disallowed',
											'Form selectors are only available in planning page mode.'
										)
									);
								}
								resolved = {
									_tag: 'Selector',
									selector: yield* decodeResolvedText(selector).mapError(invalid)
								};
							} else if (value._tag !== 'SourceConstant' && name !== undefined) {
								resolved = yield* Result.await(resolveTarget(field, pinned));
							} else if (list.length === 1 && value._tag !== 'SignIn') {
								resolved = { _tag: 'Focused' };
							} else {
								return Result.err(invalid(FIELD_TARGET_MISSING_ERROR));
							}
							items.push({ target: resolved, value });
						}
						return strictStep({
							_tag: 'ActFill',
							forms,
							submit,
							fields: { items, end: { _tag: 'Ready' } }
						});
					}
					case 'dialog': {
						const { decision } = yield* scriptActions
							.dialog({
								decision: args[0],
								promptText: args[1]
							})
							.mapError((message) =>
								invalid(
									message === DIALOG_PROMPT_TEXT_ERROR
										? message
										: args[0] !== 'accept' && args[0] !== 'dismiss'
											? 'dialog decision must be "accept" or "dismiss".'
											: 'promptText must be a string <= 4000 characters.'
								)
							);

						if (open._tag !== 'Open') {
							return Result.err(catchable('NoPrompt', 'No user prompt is pending.'));
						}
						const answered = await job.answerInline(decision);
						if (answered.isErr()) {
							const current = job.openPrompt();
							return answered.error._tag === 'Refused' &&
								current._tag === 'Open' &&
								current.openingId === open.openingId &&
								job.checkCurrent().isOk() &&
								checkCancel(cancel, 'Script').isOk() &&
								job.writeGate.cleanupAttachment()._tag === 'None'
								? Result.err(catchable('Refused', answered.error.message))
								: answered;
						}
						yield* checkCancel(cancel, 'Script');
						const resume: Resume = { _tag: 'Answered', opening: open, ...answered.value };
						const blocked = suspended;
						return blocked._tag === 'Blocked' && blocked.openingId === open.openingId
							? finishTask(blocked.task, resume)
							: job.progress() === 'continue'
								? settleDialog(resume, NAVIGATION_SETTLE_POLICY, 'None')
								: urlOutput(cancel);
					}
				}
			});
		}

		const run = await runIsolatedScript({
			runtime,
			code: command.code,
			textProjector,
			awaitDisplacement: job.awaitDisplacement.bind(job),
			cancelSignal: job.writeGate.signal,
			onLogBlock(logs) {
				return job.dispatch({ _tag: 'SetScriptLog', logs });
			},
			executeBridgeCall
		});
		const value = await finalizeRun(run.outcome);
		journal.append(
			'script',
			{
				outcome: value.isErr() ? 'Aborted' : run.outcome.result._tag,
				calls: run.outcome.calls,
				durationMs: run.outcome.durationMs
			},
			attribution
		);
		if (value.isErr() || !canCapture(job)) {
			return value;
		}
		return shared.captureFinal(job, command.screenshot, value.value.reply, {
			_tag: 'Fallback',
			value: value.value
		});
	}

	return { runScript };
}
