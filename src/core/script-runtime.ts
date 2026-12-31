import { accessSync, constants, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

export type ScriptRuntimeKind =
	| { readonly _tag: 'NodeRestricted'; readonly execPath: string; readonly version: string }
	| { readonly _tag: 'BunVmOnly'; readonly execPath: string; readonly version: string }
	| { readonly _tag: 'Unavailable'; readonly reason: string };

export type RuntimeMode = Exclude<ScriptRuntimeKind['_tag'], 'Unavailable'>;
export type ExecutableRuntime = Extract<ScriptRuntimeKind, { _tag: RuntimeMode }>;

type RuntimeExecutable = { readonly _tag: RuntimeMode; readonly execPath: string };

export type ScriptRuntimeSelection = RuntimeExecutable | Extract<ScriptRuntimeKind, { _tag: 'Unavailable' }>;

type RuntimeHost =
	| { readonly _tag: 'Node'; readonly execPath: string }
	| { readonly _tag: 'Bun'; readonly execPath: string; readonly path: string };
export interface RuntimeProbeEnv {
	readonly host: RuntimeHost;
	readonly platform: NodeJS.Platform;
}

function currentHost(): RuntimeHost & { readonly version: string } {
	const { execPath, version, versions } = process;
	return versions.bun === undefined
		? { _tag: 'Node', execPath, version }
		: { _tag: 'Bun', execPath, path: process.env.PATH ?? '', version: versions.bun };
}

export function hostRuntimeEnv(): RuntimeProbeEnv {
	return { host: currentHost(), platform: process.platform };
}

export function selectRuntime({ host, platform }: RuntimeProbeEnv): RuntimeExecutable {
	if (host._tag === 'Node') {
		return { _tag: 'NodeRestricted', execPath: host.execPath };
	}
	const path = platform === 'win32' ? win32 : posix;
	for (const entry of host.path.split(path.delimiter)) {
		if (entry.length === 0) {
			continue;
		}
		const execPath = path.resolve(entry, platform === 'win32' ? 'node.exe' : 'node');
		try {
			accessSync(execPath, constants.X_OK);
			if (statSync(execPath).isFile()) {
				return { _tag: 'NodeRestricted', execPath };
			}
		} catch {}
	}
	return { _tag: 'BunVmOnly', execPath: host.execPath };
}

const MIN_RUNTIME = { NodeRestricted: [24, 9, 'Node'], BunVmOnly: [1, 4, 'Bun'] } as const;

export function classifyRuntimeVersion(runtime: ExecutableRuntime): ScriptRuntimeKind {
	const { _tag, execPath, version } = runtime;
	const [majorText, minorText] = version.replace(/^v/, '').split('.', 2);
	const major = Number(majorText);
	const minor = Number(minorText);
	const [minMajor, minMinor, name] = MIN_RUNTIME[_tag];
	return major > minMajor || (major === minMajor && minor >= minMinor)
		? runtime
		: {
				_tag: 'Unavailable',
				reason: `${name} ${minMajor}.${minMinor}.0 or newer is required (${execPath} reported ${version}).`
			};
}

export function selectScriptRuntime(): ScriptRuntimeSelection {
	const host = currentHost();
	const selected = selectRuntime({ host, platform: process.platform });
	if (host._tag === 'Node' || selected._tag === 'BunVmOnly') {
		const runtime = classifyRuntimeVersion({ ...selected, version: host.version });
		if (runtime._tag === 'Unavailable') {
			return runtime;
		}
	}
	return selected;
}
