import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, posix, win32 } from 'node:path';

import { Result } from 'better-result';

import type { AgentOverlayPolicy, EdgeStyle, PointerStyle } from './browser-wire.ts';
import {
	BROWSER_MAX_BROWSER_STEPS,
	BROWSER_MAX_VIEWPORT_PIXELS,
	BROWSER_TOOL_IDS,
	DEFAULT_CONSENT_TIMEOUT_MS,
	DEFAULT_LAUNCH_STARTUP_TIMEOUT_MS,
	DEFAULT_SUMMARY_LENGTH,
	DEFAULT_VIEWPORT,
	MAX_SUMMARY_LENGTH,
	MODEL_IMAGE_MAX_DIMENSION,
	PKG_CONFIG_ENV,
	PKG_NAME
} from './constants.ts';
import type { DriverCapabilities, DriverSessionSource } from './driver.ts';
import type { AbortedError, RefusedError } from './errors.ts';
import { abortedError, cleanupOf, ConfigError, formatUnknownError } from './errors.ts';
import type { JsonValue } from './format.ts';
import { errorCode, isFiniteNumber, isList, isObject, isString, validSessionId } from './guards.ts';
import type { ScriptOp } from './script-runner.ts';
import type { ScriptRuntimeSelection } from './script-runtime.ts';
import type { WaitCancel } from './signal.ts';
import { checkCancel, normalizeWaitCancel } from './signal.ts';
import type { ActStep, AllowanceSource, ReadCommand, ToolPlan } from './tool-schema.ts';
import { deriveOperationAllowance, resolveToolPlan } from './tool-schema.ts';

export type ScreenshotPolicy = 'none' | 'auto' | 'always';

export type DefaultScreenshot = 'None' | 'Auto';

export type ToolProfile = 'ChromeDirect' | 'PageDirect' | 'PagePlanning';

export type DisplayMode = 'Headed' | 'Headless';

export type ProfileConfig = { readonly _tag: 'Temporary' } | { readonly _tag: 'Persistent'; readonly name: string };

export interface HeadlessRecipe {
	readonly flag: '--headless' | '--headless=new';
	readonly args: readonly string[];
}

export type EndpointPolicy = { readonly _tag: 'LoopbackOnly' } | { readonly _tag: 'AllowRemote' };

export interface LaunchConnectionConfig {
	readonly _tag: 'Launch';
	readonly executablePath: string;
	readonly args: readonly string[];
	readonly initialDisplay: DisplayMode;
	readonly headless: HeadlessRecipe;
	readonly profile: ProfileConfig;
	readonly startupTimeoutMs: number;
	readonly viewport: { readonly width: number; readonly height: number };
}

export interface AttachConnectionConfig {
	readonly _tag: 'Attach';
	readonly endpoint: string;
	readonly endpointPolicy: EndpointPolicy;
}

export interface ConsentAttachConnectionConfig {
	readonly _tag: 'ConsentAttach';
	readonly experimental: true;
	readonly userDataDir: string;
	readonly consentTimeoutMs: number;
}

export type ConnectionConfig = LaunchConnectionConfig | AttachConnectionConfig | ConsentAttachConnectionConfig;

export type CursorPacing = 'Demo' | 'Audit' | 'None';

export type { AgentOverlayPolicy, EdgeStyle, PointerStyle };

export type SourceInput =
	| { readonly _tag: 'Connection'; readonly config: ConnectionConfig; readonly cursorPacing?: CursorPacing }
	| DriverSessionSource;

export interface ResolvedConfig {
	readonly version: 1;
	readonly configPath: string;
	readonly connection: ConnectionConfig;
	readonly defaultScreenshot: DefaultScreenshot;
	readonly pointer: PointerStyle;
	readonly edge: EdgeStyle;
	readonly maxSteps: number;
	readonly uploads: ResolvedUploadPolicy;
	readonly downloads: DownloadStagingPolicy;
}

export type ConfigFileInput =
	| { readonly _tag: 'Absent'; readonly source: SourceInput }
	| { readonly _tag: 'Loaded'; readonly config: ResolvedConfig };

export type ProfileRequest =
	| { readonly _tag: 'Natural' }
	| { readonly _tag: 'Explicit'; readonly profile: ToolProfile };

export type PersistedProfileLock = {
	readonly version: 1;
	readonly leaseId: string;
	readonly holderPid: number;
} & (
	| (({ readonly _tag: 'Running' } | { readonly _tag: 'Retiring' }) & { readonly childPgid: number })
	| { readonly _tag: 'Spawning' }
	| { readonly _tag: 'Replacing' }
);

export type ViewPolicy =
	| { readonly _tag: 'Standalone' }
	| { readonly _tag: 'Streamed'; readonly site: 'Web' | 'App' }
	| { readonly _tag: 'Page'; readonly forms: 'Direct' | 'Planning' };

export type SessionAccountingPolicy =
	| { readonly _tag: 'Shared'; readonly maxSteps: number }
	| { readonly _tag: 'Scoped'; readonly maxSteps: number };

export interface ValidatedUploadFile {
	readonly path: string;
	readonly mimeType: string;
	readonly name: string;
}

export type UploadStaging = { readonly _tag: 'Private' } | { readonly _tag: 'Shared'; readonly baseDir: string };

export type UploadPolicy =
	| { readonly _tag: 'Denied' }
	| { readonly _tag: 'Roots'; readonly roots: readonly string[]; readonly staging?: UploadStaging }
	| {
			readonly _tag: 'Host';
			readonly validate: (
				rawPath: string,
				signal: AbortSignal
			) => Promise<Result<ValidatedUploadFile, RefusedError>>;
			readonly staging?: UploadStaging;
	  };

export type ResolvedUploadPolicy =
	| Extract<UploadPolicy, { readonly _tag: 'Denied' }>
	| (Exclude<UploadPolicy, { readonly _tag: 'Denied' }> & { readonly staging: UploadStaging });

export type DownloadStagingPolicy =
	| { readonly _tag: 'SessionTemp' }
	| { readonly _tag: 'ConfiguredDir'; readonly baseDir: string };

export type NavigationPolicy =
	| { readonly _tag: 'WebHttpOnly' }
	| { readonly _tag: 'AppOnly'; readonly upstream: string; readonly publicOrigin: string }
	| { readonly _tag: 'AppAndWeb'; readonly upstream: string; readonly publicOrigin: string };

export interface SecretContext {
	readonly secret: 'username' | 'password' | 'new_password';
	readonly origin: string;
	readonly ref: string;
}

export type CredentialPolicy =
	| { readonly _tag: 'Disabled' }
	| {
			readonly _tag: 'Host';
			readonly resolveSecret: (ctx: SecretContext, signal: AbortSignal) => Promise<Result<string, RefusedError>>;
	  };

export type SourceConstantPolicy =
	| { readonly _tag: 'Disabled' }
	| {
			readonly _tag: 'Host';
			readonly resolveSourceConstant: (
				sourcePath: string,
				name: string,
				signal: AbortSignal
			) => Promise<Result<string, RefusedError>>;
	  };

export type RecoveryUrlPolicy =
	| { readonly _tag: 'CurrentUrl' }
	| {
			readonly _tag: 'Host';
			readonly resolveRecoveryUrl: (
				currentUrl: string,
				signal: AbortSignal
			) => Promise<Result<string, RefusedError>>;
	  };

export type ObservationSlot = 0 | 1 | 2;

export interface HostSettlementBudget {
	readonly operationMs: number;
	readonly retirementMs: number;
}

interface EvidenceCallbacks {
	readonly saveObservation: (
		slot: ObservationSlot,
		bytes: Uint8Array,
		signal: AbortSignal
	) => Promise<Result<void, RefusedError>>;
	readonly clearEvidence: (signal: AbortSignal) => Promise<Result<void, RefusedError>>;
}

type EvidenceProvider = { readonly _tag: 'Tracked' } & EvidenceCallbacks;

export type EvidenceIoInput = { readonly _tag: 'None' } | EvidenceProvider;

type ReceiverCallback<F, Receiver> = F extends (...args: infer A) => infer R
	? (this: Receiver | undefined, ...args: A) => R
	: never;

type ResolvedEvidenceCallbacks = {
	readonly [K in keyof EvidenceCallbacks]: ReceiverCallback<EvidenceCallbacks[K], EvidenceProvider>;
} & { readonly receiver?: EvidenceProvider };

export type ResolvedEvidenceIo =
	| { readonly _tag: 'None' }
	| ({ readonly _tag: 'Tracked' } & ResolvedEvidenceCallbacks)
	| ({ readonly _tag: 'ClearOnly' } & Pick<ResolvedEvidenceCallbacks, 'receiver' | 'clearEvidence'>);

export interface CompletionDescriptor {
	readonly toolId: string;
	readonly statuses: readonly [string, ...string[]];
	readonly observationRequiredStatuses: readonly string[];
	readonly passingEvidenceStatuses: readonly string[];
	readonly recordingSkippedStatuses: readonly string[];
	readonly recordingMode: 'RecordsBrowser' | 'TextOnly';
	readonly snapshots: 'Enabled' | 'Disabled';
	readonly summaryMaxLength: number;
	readonly account: 'Enabled' | 'Disabled';
	readonly unopened: 'Enabled' | 'Disabled';
}

export interface PrepareEvidenceInput {
	readonly callId: string;
	readonly turn: number;
	readonly status: string;
	readonly summary: string;
	readonly account?: { readonly username: string };
	readonly unopened?: readonly string[];
	readonly screenshotBytes: Uint8Array;
	readonly imageSize: { readonly width: number; readonly height: number };
	readonly url: string;
	readonly counters: {
		readonly steps: number;
		readonly observations: number;
		readonly actions: number;
		readonly snapshots: number;
	};
}

export interface PreparedEvidenceToken {
	readonly tokenId: string;
	readonly payload: unknown;
}

export interface PublishedEvidenceReply {
	readonly output: string;
	readonly url: string;
	readonly screenshotBytes: Uint8Array;
}

export interface CompletionDescriptorInput extends Omit<CompletionDescriptor, 'recordingMode' | 'summaryMaxLength'> {
	readonly summaryMaxLength?: number;
}

export interface CompletionContractInput extends CompletionDescriptorInput {
	readonly evidenceIo: EvidenceIoInput;
	readonly settlement: HostSettlementBudget;
	readonly prepareEvidence: (
		input: PrepareEvidenceInput,
		signal: AbortSignal
	) => Promise<Result<PreparedEvidenceToken, RefusedError>>;
	readonly publishEvidence: (
		token: PreparedEvidenceToken,
		signal: AbortSignal
	) => Promise<Result<PublishedEvidenceReply, RefusedError>>;
}

export type CompletionPolicyInput =
	| { readonly _tag: 'Disabled' }
	| { readonly _tag: 'Enabled'; readonly contract: CompletionContractInput };

export type ResolvedCompletionPolicy =
	| { readonly _tag: 'Disabled' }
	| {
			readonly _tag: 'Enabled';
			readonly descriptor: CompletionDescriptor;
			readonly evidenceIo: ResolvedEvidenceIo;
			readonly settlement: HostSettlementBudget;
			readonly receiver?: CompletionContractInput;
			readonly prepareEvidence: ReceiverCallback<
				CompletionContractInput['prepareEvidence'],
				CompletionContractInput
			>;
			readonly publishEvidence: ReceiverCallback<
				CompletionContractInput['publishEvidence'],
				CompletionContractInput
			>;
	  };

export type ResolvedSource =
	| { readonly _tag: 'Connection'; readonly config: ConnectionConfig; readonly cursorPacing: CursorPacing }
	| DriverSessionSource;

export interface OperationAllowance {
	readonly steps: ReadonlySet<ActStep['_tag']>;
	readonly reads: ReadonlySet<ReadCommand['_tag']>;
	readonly bridge: ReadonlySet<ScriptOp>;
}

export type CallerIdentity =
	| { readonly _tag: 'Anonymous'; readonly callId: string }
	| { readonly _tag: 'Session'; readonly sessionId: string; readonly callId: string };

export type AccountingAttribution =
	| { readonly _tag: 'Shared' }
	| { readonly _tag: 'MissingSession' }
	| { readonly _tag: 'Session'; readonly id: string };

export interface CallOptions {
	readonly signal?: AbortSignal;
	readonly callId?: string;
	readonly sessionId?: string;
}

export interface NormalizedCall {
	readonly caller: CallerIdentity;
	readonly attribution: AccountingAttribution;
	readonly cancel: WaitCancel;
}

export interface ResolvedSessionPolicy extends AgentOverlayPolicy {
	readonly source: ResolvedSource;
	readonly allowance: OperationAllowance;
	readonly view: ViewPolicy;
	readonly profile: ToolProfile;
	readonly defaultScreenshot: DefaultScreenshot;
	readonly scripting: 'Enabled' | 'Withheld';
	readonly askUser: 'Enabled' | 'Disabled';
	readonly modeSwitch: 'Enabled' | 'Disabled';
	readonly accounting: SessionAccountingPolicy;
	readonly navigation: NavigationPolicy;
	readonly uploads: ResolvedUploadPolicy;
	readonly downloads: DownloadStagingPolicy;
	readonly credentials: CredentialPolicy;
	readonly sourceConstants: SourceConstantPolicy;
	readonly recoveryUrl: RecoveryUrlPolicy;
	readonly completion: ResolvedCompletionPolicy;
	readonly scriptRuntime: ScriptRuntimeSelection;
}

export type PlanCompletion =
	| { readonly _tag: 'Disabled' }
	| { readonly _tag: 'Enabled'; readonly descriptor: CompletionDescriptor };

export interface PlanPolicy {
	readonly allowance: OperationAllowance;
	readonly view: ViewPolicy;
	readonly profile: ToolProfile;
	readonly defaultScreenshot: DefaultScreenshot;
	readonly scripting: 'Enabled' | 'Withheld';
	readonly askUser: 'Enabled' | 'Disabled';
	readonly modeSwitch: 'Enabled' | 'Disabled';
	readonly credentials: Pick<CredentialPolicy, '_tag'>;
	readonly sourceConstants: Pick<SourceConstantPolicy, '_tag'>;
	readonly completion: PlanCompletion;
}

export interface PlanToolsInput {
	readonly capabilities: DriverCapabilities;
	readonly view?: ViewPolicy;
	readonly profile?: ToolProfile;
	readonly defaultScreenshot?: DefaultScreenshot;
	readonly scripting: 'Enabled' | 'Withheld';
	readonly askUser?: 'Enabled' | 'Disabled';
	readonly uploads?: 'Offered' | 'Denied';
	readonly credentials?: CredentialPolicy['_tag'];
	readonly sourceConstants?: SourceConstantPolicy['_tag'];
	readonly completion?:
		| { readonly _tag: 'Disabled' }
		| { readonly _tag: 'Enabled'; readonly descriptor: CompletionDescriptorInput };
}

export interface LoadConfigEnv {
	readonly platform?: NodeJS.Platform;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly homeDir?: string;
}

const PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const RESERVED_TOOL_IDS = new Set<string>(Object.values(BROWSER_TOOL_IDS));
const PROFILE_DIR_PLACEHOLDER = '{profileDir}';
const CONFIG_KEYS = new Set([
	'version',
	'connection',
	'defaultScreenshot',
	'pointer',
	'edge',
	'maxSteps',
	'allowedUploadDirs',
	'sharedUploadStagingDir',
	'downloadsDir'
]);

function pathEnv(opts: LoadConfigEnv | undefined): Required<LoadConfigEnv> {
	return {
		platform: opts?.platform ?? process.platform,
		env: opts?.env ?? process.env,
		homeDir: opts?.homeDir ?? homedir()
	};
}

export function resolveUserConfigPath(opts?: LoadConfigEnv): string {
	const { platform, env, homeDir: home } = pathEnv(opts);
	if (platform === 'win32') {
		return win32.join(env.APPDATA || win32.join(home, 'AppData', 'Roaming'), PKG_NAME, 'config.json');
	}
	const xdg = env.XDG_CONFIG_HOME;
	return posix.join(xdg && posix.isAbsolute(xdg) ? xdg : posix.join(home, '.config'), PKG_NAME, 'config.json');
}

export function resolveDataDir(opts?: LoadConfigEnv): string {
	const { platform, env, homeDir: home } = pathEnv(opts);
	if (platform === 'win32') {
		return win32.join(env.LOCALAPPDATA || env.APPDATA || win32.join(home, 'AppData', 'Local'), PKG_NAME);
	}
	const xdg = env.XDG_DATA_HOME;
	return posix.join(xdg && posix.isAbsolute(xdg) ? xdg : posix.join(home, '.local', 'share'), PKG_NAME);
}

export function isLoopbackHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
	return (
		host === 'localhost' ||
		host === '::1' ||
		host === '0:0:0:0:0:0:0:1' ||
		(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(host) && host.split('.').every((octet) => Number(octet) <= 255))
	);
}

function configError(message: string, hint: string, path?: string, cause?: unknown): ConfigError {
	return new ConfigError(path === undefined ? { message, hint, cause } : { message, hint, path, cause });
}

export function validateEndpointUrl(
	raw: string,
	policy: EndpointPolicy,
	configPath?: string
): Result<URL, ConfigError> {
	const url = Result.try({
		try: () => new URL(raw),
		catch: () => configError('Invalid attach endpoint URL.', 'Use a ws, wss, http or https URL.', configPath)
	});
	if (url.isErr()) {
		return url;
	}
	if (!['ws:', 'wss:', 'http:', 'https:'].includes(url.value.protocol)) {
		return Result.err(configError('Invalid attach endpoint protocol.', 'Use ws, wss, http or https.', configPath));
	}
	if (policy._tag === 'LoopbackOnly' && !isLoopbackHost(url.value.hostname)) {
		return Result.err(
			configError(
				`Attach endpoint host "${url.value.hostname}" is not loopback.`,
				'Use a loopback endpoint (127.0.0.1, localhost, [::1]) or explicitly set endpointPolicy: { _tag: "AllowRemote" }.',
				configPath
			)
		);
	}
	return url;
}

function validPath(path: string): boolean {
	return path.length > 0 && !path.includes('\0');
}

function inRange(value: number, min: number, max: number): boolean {
	return Number.isSafeInteger(value) && value >= min && value <= max;
}

interface RawConfigRecord {
	readonly _tag?: unknown;
	readonly version?: unknown;
	readonly executablePath?: unknown;
	readonly initialDisplay?: unknown;
	readonly args?: unknown;
	readonly headless?: unknown;
	readonly flag?: unknown;
	readonly profile?: unknown;
	readonly name?: unknown;
	readonly startupTimeoutMs?: unknown;
	readonly viewport?: unknown;
	readonly width?: unknown;
	readonly height?: unknown;
	readonly endpoint?: unknown;
	readonly endpointPolicy?: unknown;
	readonly experimental?: unknown;
	readonly userDataDir?: unknown;
	readonly consentTimeoutMs?: unknown;
	readonly defaultScreenshot?: unknown;
	readonly pointer?: unknown;
	readonly edge?: unknown;
	readonly maxSteps?: unknown;
	readonly allowedUploadDirs?: unknown;
	readonly sharedUploadStagingDir?: unknown;
	readonly downloadsDir?: unknown;
	readonly connection?: unknown;
	readonly leaseId?: unknown;
	readonly holderPid?: unknown;
	readonly childPgid?: unknown;
}

function plainRecord<Raw>(raw: Raw): RawConfigRecord | undefined {
	if (!isObject(raw)) {
		return undefined;
	}
	const prototype: object | null = Object.getPrototypeOf(raw);
	return prototype === Object.prototype || prototype === null ? raw : undefined;
}

function validateFlagVector(
	args: readonly unknown[],
	label: string,
	expectedPlaceholders: 0 | 1,
	configPath?: string
): Result<readonly string[], ConfigError> {
	let placeholders = 0;
	const values: string[] = [];
	function invalid(message: string) {
		return Result.err(configError(message, 'Correct the launch argument vector.', configPath));
	}
	for (const arg of args) {
		if (!isString(arg) || arg.length === 0 || /[\0\r\n]/.test(arg)) {
			return invalid(`${label} entries must be non-empty strings without control characters.`);
		}
		if (arg.startsWith('--remote-debugging-')) {
			return invalid(`${label} must not pass ${arg}; the launcher manages --remote-debugging-pipe.`);
		}
		if (arg === '--headless' || arg.startsWith('--headless=')) {
			return invalid(`${label} must not pass ${arg}; configure headless.flag instead.`);
		}
		placeholders += arg.split(PROFILE_DIR_PLACEHOLDER).length - 1;
		values.push(arg);
	}
	if (placeholders !== expectedPlaceholders) {
		return invalid(
			expectedPlaceholders === 1
				? `${label} must contain exactly one ${PROFILE_DIR_PLACEHOLDER} placeholder (found ${placeholders}).`
				: `${label} must not contain ${PROFILE_DIR_PLACEHOLDER}.`
		);
	}
	return Result.ok(Object.freeze(values));
}

export function buildLaunchArgv(
	config: LaunchConnectionConfig,
	display: DisplayMode,
	profileDir: string
): Result<readonly string[], ConfigError> {
	if (profileDir.length === 0 || /[\0\r\n]/.test(profileDir)) {
		return Result.err(
			configError('Invalid profile directory.', 'Use a non-empty profile directory without control characters.')
		);
	}
	const args = config.args.map((arg) => arg.replace(PROFILE_DIR_PLACEHOLDER, () => profileDir));
	if (display === 'Headless') {
		args.push(config.headless.flag, ...config.headless.args);
	}
	args.push('--remote-debugging-pipe');
	return Result.ok(args);
}

const CONNECTION_HINTS = {
	connection: 'Specify a Launch, Attach or ConsentAttach object.',
	'connection.endpointPolicy': 'Specify LoopbackOnly or AllowRemote.',
	'connection.endpoint': 'Specify a URL.',
	'connection.experimental': 'Set experimental: true to opt in to consent attach.',
	'connection.userDataDir': 'Specify a non-empty path without NUL.',
	'connection.consentTimeoutMs': 'Specify an integer in 1000..300000.',
	'connection.executablePath': 'Specify a non-empty path without NUL.',
	'connection.args': 'Specify an argument array.',
	'connection.initialDisplay': 'Specify Headed or Headless.',
	'connection.headless.flag': 'Specify --headless or --headless=new.',
	'connection.headless.args': 'Specify an argument array.',
	'connection.profile': 'Specify Temporary or Persistent with a valid profile name.',
	'connection.startupTimeoutMs': 'Specify an integer in 1000..120000.',
	'connection.viewport': 'Specify positive integer dimensions within the viewport size and area limits.'
} as const;

function invalidConnection(field: keyof typeof CONNECTION_HINTS, path?: string) {
	return Result.err(configError(`Invalid ${field}.`, CONNECTION_HINTS[field], path));
}

function snapshotAttach(endpoint: string, tag: EndpointPolicy['_tag'], path?: string) {
	const endpointPolicy = Object.freeze({ _tag: tag });
	return validateEndpointUrl(endpoint, endpointPolicy, path).map(() =>
		Object.freeze({ _tag: 'Attach', endpoint, endpointPolicy } as const)
	);
}

function snapshotConsentAttach(userDataDir: string, consentTimeoutMs: number, path?: string) {
	if (!validPath(userDataDir)) {
		return invalidConnection('connection.userDataDir', path);
	}
	if (!inRange(consentTimeoutMs, 1_000, 300_000)) {
		return invalidConnection('connection.consentTimeoutMs', path);
	}
	return Result.ok(
		Object.freeze({ _tag: 'ConsentAttach', experimental: true, userDataDir, consentTimeoutMs } as const)
	);
}

type LaunchFields = Omit<LaunchConnectionConfig, '_tag' | 'args' | 'headless' | 'profile'> & {
	readonly args: readonly unknown[];
	readonly headless: { readonly flag: HeadlessRecipe['flag']; readonly args: readonly unknown[] };
};

function snapshotLaunch(
	input: LaunchFields,
	profile: ProfileConfig,
	path?: string
): Result<LaunchConnectionConfig, ConfigError> {
	const {
		executablePath,
		initialDisplay,
		headless: { flag, args: headlessArgs },
		startupTimeoutMs,
		viewport: { width, height }
	} = input;
	return Result.gen(function* () {
		if (!validPath(executablePath)) {
			return invalidConnection('connection.executablePath', path);
		}
		const args = yield* validateFlagVector(input.args, 'connection.args', 1, path);
		const wrapper = yield* validateFlagVector(headlessArgs, 'connection.headless.args', 0, path);
		if (profile._tag === 'Persistent' && !PROFILE_NAME_RE.test(profile.name)) {
			return invalidConnection('connection.profile', path);
		}
		if (!inRange(startupTimeoutMs, 1_000, 120_000)) {
			return invalidConnection('connection.startupTimeoutMs', path);
		}
		if (
			!inRange(width, 1, MODEL_IMAGE_MAX_DIMENSION) ||
			!inRange(height, 1, MODEL_IMAGE_MAX_DIMENSION) ||
			width * height > BROWSER_MAX_VIEWPORT_PIXELS
		) {
			return invalidConnection('connection.viewport', path);
		}
		return Result.ok(
			Object.freeze({
				_tag: 'Launch',
				executablePath,
				args,
				initialDisplay,
				startupTimeoutMs,
				headless: Object.freeze({ flag, args: wrapper }),
				profile: Object.freeze(profile),
				viewport: Object.freeze({ width, height })
			} as const)
		);
	});
}

export function validateConnectionConfig<Raw>(input: Raw, configPath?: string): Result<ConnectionConfig, ConfigError> {
	function invalid(field: keyof typeof CONNECTION_HINTS) {
		return invalidConnection(field, configPath);
	}
	const raw = plainRecord(input);
	switch (raw?._tag) {
		case 'Attach': {
			const { endpoint, endpointPolicy = { _tag: 'LoopbackOnly' } } = raw;
			const policy = plainRecord(endpointPolicy);
			if (policy?._tag !== 'LoopbackOnly' && policy?._tag !== 'AllowRemote') {
				return invalid('connection.endpointPolicy');
			}
			if (!isString(endpoint)) {
				return invalid('connection.endpoint');
			}
			return snapshotAttach(endpoint, policy._tag, configPath);
		}
		case 'ConsentAttach': {
			if (raw.experimental !== true) {
				return invalid('connection.experimental');
			}
			const { userDataDir, consentTimeoutMs = DEFAULT_CONSENT_TIMEOUT_MS } = raw;
			if (!isString(userDataDir)) {
				return invalid('connection.userDataDir');
			}
			if (!isFiniteNumber(consentTimeoutMs)) {
				return invalid('connection.consentTimeoutMs');
			}
			return snapshotConsentAttach(userDataDir, consentTimeoutMs, configPath);
		}
		case 'Launch': {
			const {
				executablePath,
				args,
				initialDisplay = 'Headless',
				headless: headlessInput = { flag: '--headless' },
				profile: profileInput = { _tag: 'Temporary' },
				startupTimeoutMs = DEFAULT_LAUNCH_STARTUP_TIMEOUT_MS,
				viewport: viewportInput = DEFAULT_VIEWPORT
			} = raw;
			if (!isString(executablePath)) {
				return invalid('connection.executablePath');
			}
			if (!isList(args)) {
				return invalid('connection.args');
			}
			if (initialDisplay !== 'Headed' && initialDisplay !== 'Headless') {
				return invalid('connection.initialDisplay');
			}
			const headless = plainRecord(headlessInput);
			if (headless?.flag !== '--headless' && headless?.flag !== '--headless=new') {
				return invalid('connection.headless.flag');
			}
			const { args: headlessArgs = [] } = headless;
			if (!isList(headlessArgs)) {
				return invalid('connection.headless.args');
			}
			const profile = plainRecord(profileInput);
			let profileConfig: ProfileConfig;
			if (profile?._tag === 'Temporary') {
				profileConfig = { _tag: 'Temporary' };
			} else if (profile?._tag === 'Persistent' && isString(profile.name)) {
				profileConfig = { _tag: 'Persistent', name: profile.name };
			} else {
				return invalid('connection.profile');
			}
			if (!isFiniteNumber(startupTimeoutMs)) {
				return invalid('connection.startupTimeoutMs');
			}
			const viewport = plainRecord(viewportInput);
			if (!isFiniteNumber(viewport?.width) || !isFiniteNumber(viewport.height)) {
				return invalid('connection.viewport');
			}
			return snapshotLaunch(
				{
					executablePath,
					args,
					initialDisplay,
					headless: { flag: headless.flag, args: headlessArgs },
					startupTimeoutMs,
					viewport: { width: viewport.width, height: viewport.height }
				},
				profileConfig,
				configPath
			);
		}
		default:
			return invalid('connection');
	}
}

function snapshotProfile(profile: ProfileConfig): ProfileConfig {
	return profile._tag === 'Persistent' ? { _tag: 'Persistent', name: profile.name } : { _tag: 'Temporary' };
}

function snapshotSource(source: SourceInput): Result<ResolvedSource, ConfigError> {
	if (source._tag === 'Driver') {
		return Result.ok(copyDriver(source));
	}
	const { config, cursorPacing = 'None' } = source;
	const snapshot: Result<ConnectionConfig, ConfigError> =
		config._tag === 'Launch'
			? snapshotLaunch(config, snapshotProfile(config.profile))
			: config._tag === 'Attach'
				? snapshotAttach(config.endpoint, config.endpointPolicy._tag)
				: snapshotConsentAttach(config.userDataDir, config.consentTimeoutMs);
	return snapshot.map((config) => Object.freeze({ _tag: 'Connection', config, cursorPacing }));
}

const DENIED_UPLOADS = Object.freeze({ _tag: 'Denied' } as const);
const TEMP_DOWNLOADS = Object.freeze({ _tag: 'SessionTemp' } as const);
const PRIVATE_STAGING = Object.freeze({ _tag: 'Private' } as const);
const FILE_DEFAULTS = {
	defaultScreenshot: 'None',
	pointer: 'Off',
	edge: 'Off',
	maxSteps: BROWSER_MAX_BROWSER_STEPS,
	uploads: DENIED_UPLOADS,
	downloads: TEMP_DOWNLOADS
} as const;
const NO_COMPLETION = Object.freeze({ _tag: 'Disabled' } as const);

function snapshotUploadRoots(
	roots: readonly unknown[],
	staging: UploadStaging,
	targetPath?: string
): Result<ResolvedUploadPolicy, ConfigError> {
	const values: string[] = [];
	for (const root of roots) {
		if (!isString(root) || !validPath(root)) {
			return Result.err(
				configError('Invalid allowedUploadDirs.', 'Specify non-empty paths without NUL.', targetPath)
			);
		}
		values.push(root);
	}
	return Result.ok(
		values.length === 0 ? DENIED_UPLOADS : Object.freeze({ _tag: 'Roots', roots: Object.freeze(values), staging })
	);
}

function invalidStaging(targetPath?: string) {
	return Result.err(
		configError('Invalid upload staging directory.', 'Specify an absolute path without NUL.', targetPath)
	);
}

// EDGE_CASE: The browser resolves a staged path against its own working directory, so a relative base names another file.
function snapshotSharedStaging(baseDir: string, targetPath?: string): Result<UploadStaging, ConfigError> {
	return validPath(baseDir) && isAbsolute(baseDir)
		? Result.ok(Object.freeze({ _tag: 'Shared', baseDir }))
		: invalidStaging(targetPath);
}

function invalidDownloads(targetPath?: string) {
	return Result.err(configError('Invalid downloadsDir.', 'Specify a non-empty path without NUL.', targetPath));
}

function snapshotDownloads(dir: string, targetPath?: string): Result<DownloadStagingPolicy, ConfigError> {
	return validPath(dir)
		? Result.ok(Object.freeze({ _tag: 'ConfiguredDir', baseDir: dir }))
		: invalidDownloads(targetPath);
}

function snapshotUploads(uploads: UploadPolicy): Result<ResolvedUploadPolicy, ConfigError> {
	if (uploads._tag === 'Denied') {
		return Result.ok(DENIED_UPLOADS);
	}
	const { staging: requested = PRIVATE_STAGING } = uploads;
	const staged: Result<UploadStaging, ConfigError> =
		requested._tag === 'Private' ? Result.ok(PRIVATE_STAGING) : snapshotSharedStaging(requested.baseDir);
	return staged.andThen((staging) =>
		uploads._tag === 'Roots'
			? snapshotUploadRoots(uploads.roots, staging)
			: Result.ok(Object.freeze({ _tag: 'Host', validate: uploads.validate.bind(uploads), staging }))
	);
}

export async function loadConfig(
	opts?: {
		readonly path?: string;
		readonly signal?: AbortSignal;
	} & LoadConfigEnv
): Promise<Result<ResolvedConfig, ConfigError | AbortedError>> {
	const cancel = normalizeWaitCancel(opts?.signal);
	const early = checkCancel(cancel, 'Acquire');
	if (early.isErr()) {
		return Result.err(early.error);
	}
	const platform = opts?.platform ?? process.platform;
	const envPath = (opts?.env ?? process.env)[PKG_CONFIG_ENV];
	const target =
		opts?.path !== undefined
			? { _tag: 'ExplicitArg', path: opts.path }
			: envPath
				? { _tag: 'EnvVar', path: envPath }
				: { _tag: 'UserConfig', path: resolveUserConfigPath(opts) };
	const targetPath = target.path;
	function io<A>(verb: 'stat' | 'read' | 'close', run: () => Promise<A>) {
		return Result.tryPromise({
			try: run,
			catch: (cause) =>
				configError(
					`Cannot ${verb} config file: ${formatUnknownError(cause)}`,
					'Check the config file.',
					targetPath,
					cause
				)
		});
	}
	const opened = await Result.tryPromise({
		try: () => open(targetPath, fsConstants.O_RDONLY | (process.platform === 'win32' ? 0 : fsConstants.O_NONBLOCK)),
		catch(cause) {
			if (errorCode(cause) === 'ENOENT') {
				const location =
					platform === 'win32' ? `%APPDATA%\\${PKG_NAME}\\config.json` : `~/.config/${PKG_NAME}/config.json`;
				return configError(
					`Config file not found at ${targetPath}.`,
					target._tag === 'UserConfig'
						? `Create ${targetPath} (default: ${location}, mode 0600) with version: 1 and connection settings.`
						: `Fix the explicit config path (${target._tag}) or create the file.`,
					targetPath,
					cause
				);
			}
			return configError(
				`Cannot open config file: ${formatUnknownError(cause)}`,
				'Check the path and read permissions.',
				targetPath,
				cause
			);
		}
	});
	if (opened.isErr()) {
		const halted = checkCancel(cancel, 'Acquire');
		return halted.isErr() ? Result.err(halted.error) : opened;
	}
	const handle = opened.value;
	let closed: Result<void, ConfigError>;
	let read: Result<string, ConfigError | AbortedError>;
	try {
		read = await Result.gen(async function* () {
			yield* checkCancel(cancel, 'Acquire');
			const stat = yield* Result.await(io('stat', () => handle.stat()));
			yield* checkCancel(cancel, 'Acquire');
			if (!stat.isFile()) {
				return Result.err(
					configError('Config path is not a regular file.', 'Specify a regular config file.', targetPath)
				);
			}
			if (platform !== 'win32' && (stat.mode & 0o022) !== 0) {
				return Result.err(
					configError(
						'Config file is group- or world-writable.',
						'Run chmod go-w on the config file.',
						targetPath
					)
				);
			}
			return await io('read', () => handle.readFile('utf8'));
		});
	} finally {
		closed = await io('close', () => handle.close());
	}
	const halted = checkCancel(cancel, 'Acquire');
	if (halted.isErr()) {
		const unclosed = closed.isOk() ? [] : [{ step: 'config.close', kind: 'Error' as const, error: closed.error }];
		return Result.err(abortedError('Acquire', halted.error.reason, cleanupOf(unclosed), halted.error.cause));
	}
	if (closed.isErr()) {
		return read.isErr()
			? Result.err(
					configError(
						`${read.error.message} ${closed.error.message}`,
						closed.error.hint,
						targetPath,
						closed.error
					)
				)
			: closed;
	}
	return read.andThen((text) => decodeConfigFile(text, targetPath));
}

function decodeOverlay(
	{ pointer, edge }: Pick<RawConfigRecord, 'pointer' | 'edge'>,
	path?: string
): Result<AgentOverlayPolicy, ConfigError> {
	if (pointer !== 'Off' && pointer !== 'Animated') {
		return Result.err(configError('Invalid pointer.', 'Specify Off or Animated.', path));
	}
	if (edge !== 'Off' && edge !== 'Thin' && edge !== 'Bold') {
		return Result.err(configError('Invalid edge.', 'Specify Off, Thin or Bold.', path));
	}
	return Result.ok({ pointer, edge });
}

function decodeConfigFile(text: string, targetPath: string): Result<ResolvedConfig, ConfigError> {
	return Result.gen(function* () {
		const json = yield* Result.try({
			try: (): JsonValue => JSON.parse(text),
			catch: (cause) => configError('Invalid config JSON.', 'Fix the JSON syntax.', targetPath, cause)
		});
		const raw = plainRecord(json);
		if (raw === undefined || raw.version !== 1 || Object.keys(raw).some((key) => !CONFIG_KEYS.has(key))) {
			return Result.err(
				configError(
					'Invalid config object.',
					'Specify version: 1 and use only supported config keys.',
					targetPath
				)
			);
		}
		const connection = yield* validateConnectionConfig(raw.connection, targetPath);
		const {
			defaultScreenshot = FILE_DEFAULTS.defaultScreenshot,
			pointer = FILE_DEFAULTS.pointer,
			edge = FILE_DEFAULTS.edge,
			maxSteps = FILE_DEFAULTS.maxSteps,
			allowedUploadDirs = [],
			sharedUploadStagingDir,
			downloadsDir
		} = raw;
		if (defaultScreenshot !== 'None' && defaultScreenshot !== 'Auto') {
			return Result.err(configError('Invalid defaultScreenshot.', 'Specify None or Auto.', targetPath));
		}
		const overlay = yield* decodeOverlay({ pointer, edge }, targetPath);
		if (!isFiniteNumber(maxSteps) || !inRange(maxSteps, 1, Number.MAX_SAFE_INTEGER)) {
			return Result.err(configError('Invalid maxSteps.', 'Specify a whole number of at least 1.', targetPath));
		}
		if (!isList(allowedUploadDirs)) {
			return Result.err(configError('Invalid allowedUploadDirs.', 'Specify an array of paths.', targetPath));
		}
		if (sharedUploadStagingDir !== undefined && !isString(sharedUploadStagingDir)) {
			return invalidStaging(targetPath);
		}
		const staging =
			sharedUploadStagingDir === undefined
				? PRIVATE_STAGING
				: yield* snapshotSharedStaging(sharedUploadStagingDir, targetPath);
		const uploads = yield* snapshotUploadRoots(allowedUploadDirs, staging, targetPath);
		if (downloadsDir !== undefined && !isString(downloadsDir)) {
			return invalidDownloads(targetPath);
		}
		const downloads =
			downloadsDir === undefined ? TEMP_DOWNLOADS : yield* snapshotDownloads(downloadsDir, targetPath);
		return Result.ok(
			Object.freeze({
				version: 1,
				configPath: targetPath,
				connection,
				defaultScreenshot,
				...overlay,
				maxSteps,
				uploads,
				downloads
			})
		);
	});
}

function invalidCompletion(message: string) {
	return Result.err(configError(message, 'Correct the completion contract.'));
}

function validateCompletionDescriptor(input: CompletionDescriptorInput): Result<CompletionDescriptor, ConfigError> {
	const {
		toolId,
		statuses,
		observationRequiredStatuses,
		passingEvidenceStatuses,
		recordingSkippedStatuses,
		summaryMaxLength = DEFAULT_SUMMARY_LENGTH,
		snapshots,
		account,
		unopened
	} = input;
	if (toolId.length === 0 || toolId.trim() !== toolId || RESERVED_TOOL_IDS.has(toolId)) {
		return invalidCompletion('Completion toolId must be non-empty, trimmed and not reserved.');
	}
	const statusSet = new Set<string>(statuses);
	if (statusSet.size !== statuses.length || statusSet.has('')) {
		return invalidCompletion('Completion statuses must contain unique, non-empty strings.');
	}
	const subsets = [observationRequiredStatuses, passingEvidenceStatuses, recordingSkippedStatuses];
	if (!subsets.every((subset) => subset.every((status) => statusSet.has(status)))) {
		return invalidCompletion('Completion policy names an unknown status.');
	}
	if (!inRange(summaryMaxLength, 1, MAX_SUMMARY_LENGTH)) {
		return invalidCompletion(`Completion summaryMaxLength must be an integer in 1..${MAX_SUMMARY_LENGTH}.`);
	}
	return Result.ok(
		Object.freeze({
			toolId,
			statuses: Object.freeze<CompletionDescriptor['statuses']>([...statuses]),
			observationRequiredStatuses: Object.freeze([...observationRequiredStatuses]),
			passingEvidenceStatuses: Object.freeze([...passingEvidenceStatuses]),
			recordingSkippedStatuses: Object.freeze([...recordingSkippedStatuses]),
			recordingMode: new Set(recordingSkippedStatuses).size === statusSet.size ? 'TextOnly' : 'RecordsBrowser',
			snapshots,
			summaryMaxLength,
			account,
			unopened
		})
	);
}

function validateCompletionContract(
	input: CompletionContractInput,
	accounting: SessionAccountingPolicy
): Result<Extract<ResolvedCompletionPolicy, { readonly _tag: 'Enabled' }>, ConfigError> {
	return Result.gen(function* () {
		const descriptor = yield* validateCompletionDescriptor(input);
		const { settlement, prepareEvidence, publishEvidence, evidenceIo: io } = input;
		const { operationMs, retirementMs } = settlement;
		if (!inRange(operationMs, 1, Number.MAX_SAFE_INTEGER) || !inRange(retirementMs, 1, Number.MAX_SAFE_INTEGER)) {
			return invalidCompletion('Completion settlement budgets must be positive safe integers.');
		}
		const evidenceIo: ResolvedEvidenceIo =
			io._tag === 'None' || accounting._tag === 'Scoped'
				? { _tag: 'None' }
				: descriptor.recordingMode === 'TextOnly'
					? { _tag: 'ClearOnly', receiver: io, clearEvidence: io.clearEvidence }
					: {
							_tag: 'Tracked',
							receiver: io,
							clearEvidence: io.clearEvidence,
							saveObservation: io.saveObservation
						};
		return Result.ok(
			Object.freeze({
				_tag: 'Enabled',
				descriptor,
				evidenceIo: Object.freeze(evidenceIo),
				settlement: Object.freeze({ operationMs, retirementMs }),
				receiver: input,
				prepareEvidence,
				publishEvidence
			})
		);
	});
}

function deriveToolProfile(view: ViewPolicy, requestedProfile: ProfileRequest): Result<ToolProfile, ConfigError> {
	const natural = view._tag !== 'Page' ? 'ChromeDirect' : view.forms === 'Planning' ? 'PagePlanning' : 'PageDirect';
	return requestedProfile._tag === 'Natural' || requestedProfile.profile === natural
		? Result.ok(natural)
		: Result.err(
				configError(
					'Tool profile is incompatible with the session view.',
					'Use the natural profile or explicitly select that same profile.'
				)
			);
}

function copyDriver(source: DriverSessionSource): DriverSessionSource {
	const { operations, permissionWrites, storageWrites, uploadTransport } = source.declared;
	return Object.freeze({
		_tag: 'Driver',
		declared: Object.freeze({
			operations: Object.freeze({
				steps: new Set(operations.steps),
				reads: new Set(operations.reads),
				bridge: new Set(operations.bridge)
			}),
			permissionWrites,
			storageWrites,
			uploadTransport: Object.freeze({ _tag: uploadTransport._tag })
		}),
		acquire: source.acquire.bind(source)
	});
}

function normalizePlanPolicy<Completion extends PlanCompletion>(input: {
	readonly source: AllowanceSource;
	readonly view?: ViewPolicy;
	readonly profile: ProfileRequest;
	readonly defaultScreenshot?: DefaultScreenshot;
	readonly scripting: PlanPolicy['scripting'];
	readonly askUser?: PlanPolicy['askUser'];
	readonly uploads: 'Offered' | 'Denied';
	readonly credentials: PlanPolicy['credentials'];
	readonly sourceConstants: PlanPolicy['sourceConstants'];
	readonly completion: Result<Completion, ConfigError>;
}): Result<PlanPolicy & { readonly completion: Completion }, ConfigError> {
	const {
		source,
		view = { _tag: 'Standalone' },
		defaultScreenshot = FILE_DEFAULTS.defaultScreenshot,
		scripting,
		askUser = 'Disabled',
		uploads,
		credentials,
		sourceConstants
	} = input;
	const viewPolicy = Object.freeze(
		view._tag === 'Page'
			? { _tag: 'Page', forms: view.forms }
			: view._tag === 'Streamed'
				? { _tag: 'Streamed', site: view.site }
				: { _tag: 'Standalone' }
	);
	return Result.gen(function* () {
		const profile = yield* deriveToolProfile(viewPolicy, input.profile);
		const modeSwitch =
			viewPolicy._tag === 'Standalone' &&
			source._tag === 'Connection' &&
			source.config._tag === 'Launch' &&
			source.config.profile._tag === 'Persistent'
				? 'Enabled'
				: 'Disabled';
		const completion = yield* input.completion;
		return Result.ok(
			Object.freeze({
				view: viewPolicy,
				profile,
				defaultScreenshot,
				scripting,
				askUser,
				modeSwitch,
				allowance: Object.freeze(deriveOperationAllowance(source, profile, modeSwitch, uploads, scripting)),
				credentials,
				sourceConstants,
				completion
			})
		);
	});
}

export function planTools(input: PlanToolsInput): Result<ToolPlan, ConfigError> {
	const {
		capabilities,
		profile,
		uploads = 'Denied',
		credentials = 'Disabled',
		sourceConstants = 'Disabled',
		completion = NO_COMPLETION,
		...options
	} = input;
	return normalizePlanPolicy<PlanCompletion>({
		...options,
		source: { _tag: 'Driver', declared: capabilities },
		profile: profile === undefined ? { _tag: 'Natural' } : { _tag: 'Explicit', profile },
		uploads,
		credentials: { _tag: credentials },
		sourceConstants: { _tag: sourceConstants },
		completion:
			completion._tag === 'Enabled'
				? validateCompletionDescriptor(completion.descriptor).map(
						(descriptor) => ({ _tag: 'Enabled', descriptor }) as const
					)
				: Result.ok(NO_COMPLETION)
	}).map(resolveToolPlan);
}

export function normalizePolicy(input: {
	readonly configInput: ConfigFileInput;
	readonly view?: ViewPolicy;
	readonly profile: ProfileRequest;
	readonly defaultScreenshot?: DefaultScreenshot;
	readonly pointer?: PointerStyle;
	readonly edge?: EdgeStyle;
	readonly scripting?: 'Enabled' | 'Withheld';
	readonly askUser?: 'Enabled' | 'Disabled';
	readonly accounting?: SessionAccountingPolicy;
	readonly navigation?: NavigationPolicy;
	readonly uploads?: UploadPolicy;
	readonly downloadsDir?: string;
	readonly credentials?: CredentialPolicy;
	readonly sourceConstants?: SourceConstantPolicy;
	readonly recoveryUrl?: RecoveryUrlPolicy;
	readonly completion?: CompletionPolicyInput;
	readonly scriptRuntime: ScriptRuntimeSelection;
}): Result<ResolvedSessionPolicy, ConfigError> {
	return Result.gen(function* () {
		const {
			configInput,
			defaultScreenshot: requestedScreenshot,
			uploads: requestedUploads,
			downloadsDir,
			navigation = { _tag: 'WebHttpOnly' },
			credentials = { _tag: 'Disabled' },
			sourceConstants = { _tag: 'Disabled' },
			recoveryUrl = { _tag: 'CurrentUrl' },
			completion: requestedCompletion = NO_COMPLETION,
			scriptRuntime
		} = input;
		const { _tag: runtimeKind } = scriptRuntime;
		const runtime = Object.freeze(
			runtimeKind === 'Unavailable'
				? { _tag: runtimeKind, reason: scriptRuntime.reason }
				: { _tag: runtimeKind, execPath: scriptRuntime.execPath }
		);
		const selection =
			configInput._tag === 'Loaded'
				? { _tag: 'Loaded' as const, defaults: configInput.config }
				: { _tag: 'Explicit' as const, defaults: FILE_DEFAULTS, source: configInput.source };
		const { defaults } = selection;
		const overlay = yield* decodeOverlay({
			pointer: input.pointer ?? defaults.pointer,
			edge: input.edge ?? defaults.edge
		});
		const accounting = input.accounting ?? { _tag: 'Shared', maxSteps: defaults.maxSteps };
		const accountingPolicy = Object.freeze({ _tag: accounting._tag, maxSteps: accounting.maxSteps });
		const navigationPolicy = Object.freeze(
			navigation._tag === 'WebHttpOnly'
				? ({ _tag: 'WebHttpOnly' } as const)
				: { _tag: navigation._tag, upstream: navigation.upstream, publicOrigin: navigation.publicOrigin }
		);
		if (
			!inRange(accountingPolicy.maxSteps, 1, Number.MAX_SAFE_INTEGER) ||
			(navigationPolicy._tag !== 'WebHttpOnly' &&
				(!validPath(navigationPolicy.upstream) || !validPath(navigationPolicy.publicOrigin)))
		) {
			return Result.err(configError('Invalid session options.', 'Check the session policy values.'));
		}
		const uploads = requestedUploads === undefined ? defaults.uploads : yield* snapshotUploads(requestedUploads);
		const downloads = downloadsDir === undefined ? defaults.downloads : yield* snapshotDownloads(downloadsDir);
		const source =
			selection._tag === 'Loaded'
				? Object.freeze({
						_tag: 'Connection',
						config: selection.defaults.connection,
						cursorPacing: 'None'
					} as const)
				: yield* snapshotSource(selection.source);
		const completion: Result<ResolvedCompletionPolicy, ConfigError> =
			requestedCompletion._tag === 'Enabled'
				? validateCompletionContract(requestedCompletion.contract, accountingPolicy)
				: Result.ok(NO_COMPLETION);
		const plan = yield* normalizePlanPolicy({
			source,
			view: input.view,
			profile: input.profile,
			defaultScreenshot: requestedScreenshot ?? defaults.defaultScreenshot,
			scripting: runtimeKind === 'Unavailable' ? 'Withheld' : (input.scripting ?? 'Enabled'),
			askUser: input.askUser,
			uploads: uploads._tag === 'Denied' ? 'Denied' : 'Offered',
			credentials,
			sourceConstants,
			completion
		});

		return Result.ok(
			Object.freeze({
				...plan,
				...overlay,
				source,
				uploads,
				downloads,
				accounting: accountingPolicy,
				navigation: navigationPolicy,
				credentials: Object.freeze(
					credentials._tag === 'Disabled'
						? { _tag: 'Disabled' }
						: { _tag: 'Host', resolveSecret: credentials.resolveSecret.bind(credentials) }
				),
				sourceConstants: Object.freeze(
					sourceConstants._tag === 'Disabled'
						? { _tag: 'Disabled' }
						: {
								_tag: 'Host',
								resolveSourceConstant: sourceConstants.resolveSourceConstant.bind(sourceConstants)
							}
				),
				recoveryUrl: Object.freeze(
					recoveryUrl._tag === 'CurrentUrl'
						? { _tag: 'CurrentUrl' }
						: { _tag: 'Host', resolveRecoveryUrl: recoveryUrl.resolveRecoveryUrl.bind(recoveryUrl) }
				),
				scriptRuntime: runtime
			})
		);
	});
}

export function normalizeCallContext(
	opts: CallOptions | undefined,
	accounting: SessionAccountingPolicy,
	nextCallId: () => string
): NormalizedCall {
	const { callId: requestedId = '', sessionId, signal } = opts ?? {};
	const callId = requestedId.length > 0 ? requestedId : nextCallId();
	const caller: CallerIdentity =
		sessionId === undefined ? { _tag: 'Anonymous', callId } : { _tag: 'Session', sessionId, callId };
	const attribution: AccountingAttribution =
		accounting._tag === 'Shared'
			? { _tag: 'Shared' }
			: caller._tag === 'Session' && validSessionId(caller.sessionId)
				? { _tag: 'Session', id: caller.sessionId }
				: { _tag: 'MissingSession' };
	return { caller, attribution, cancel: normalizeWaitCancel(signal) };
}

export function parsePersistedProfileLock(raw: string): Result<PersistedProfileLock, ConfigError> {
	function malformed() {
		return configError(
			'Malformed profile lock record.',
			'Do not treat an invalid lock record as proof of child exit.'
		);
	}
	return Result.try({ try: (): JsonValue => JSON.parse(raw), catch: malformed }).andThen((json) => {
		const record = plainRecord(json);
		if (
			record === undefined ||
			record.version !== 1 ||
			!isString(record.leaseId) ||
			record.leaseId.length === 0 ||
			!isFiniteNumber(record.holderPid) ||
			!inRange(record.holderPid, 1, Number.MAX_SAFE_INTEGER)
		) {
			return Result.err(malformed());
		}
		const { _tag, leaseId, holderPid, childPgid } = record;
		if (_tag === 'Running' || _tag === 'Retiring') {
			return isFiniteNumber(childPgid) && inRange(childPgid, 1, Number.MAX_SAFE_INTEGER)
				? Result.ok({ _tag, version: 1, leaseId, holderPid, childPgid } as const)
				: Result.err(malformed());
		}
		return (_tag === 'Replacing' || _tag === 'Spawning') && !Object.hasOwn(record, 'childPgid')
			? Result.ok({ _tag, version: 1, leaseId, holderPid } as const)
			: Result.err(malformed());
	});
}
