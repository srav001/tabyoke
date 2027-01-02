import type { FileHandle } from 'node:fs/promises';
import { chmod, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { Result } from 'better-result';
import { expect, expectTypeOf, test, vi } from 'vite-plus/test';

import type {
	CompletionContractInput,
	ConfigFileInput,
	ConnectionConfig,
	LaunchConnectionConfig,
	UploadPolicy
} from '../../src/core/config.ts';
import {
	buildLaunchArgv,
	loadConfig,
	normalizeCallContext,
	normalizePolicy,
	parsePersistedProfileLock,
	resolveDataDir,
	resolveUserConfigPath,
	validateConnectionConfig,
	validateEndpointUrl
} from '../../src/core/config.ts';
import { BROWSER_TOOL_IDS, PKG_CONFIG_ENV, PKG_NAME } from '../../src/core/constants.ts';
import { stoppedError } from '../../src/core/errors.ts';
import type { JsonValue } from '../../src/core/format.ts';
import type { ActStep } from '../../src/core/tool-schema.ts';
import { observed, sessionFixture, unexpected } from '../fixtures/core.ts';
import {
	base as basePolicy,
	contract as baseContract,
	driverConfig,
	launch as baseLaunch
} from '../fixtures/policy.ts';

const attach = { _tag: 'Attach', endpoint: 'ws://127.0.0.1:9222', endpointPolicy: { _tag: 'LoopbackOnly' } } as const;
function typedConnection(config: ConnectionConfig): ConfigFileInput {
	return { _tag: 'Absent', source: { _tag: 'Connection', config } };
}

const launch = {
	...baseLaunch,
	headless: { flag: '--headless=new', args: ['--background'] }
} as const;
const fileContent = JSON.stringify({ version: 1, connection: attach });
const requested = {
	configInput: typedConnection(attach),
	profile: basePolicy.profile,
	scriptRuntime: basePolicy.scriptRuntime
};
const shared = { _tag: 'Shared', maxSteps: 320 } as const;

async function withSandbox(run: (dir: string) => Promise<void>): Promise<void> {
	await mkdir('tmp', { recursive: true });
	const dir = await mkdtemp(join('tmp', 'p1b-config-'));
	try {
		await run(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function handlePrototype(path: string): Promise<Pick<FileHandle, 'stat'>> {
	const handle = await open(path, 'r');
	const prototype: unknown = Object.getPrototypeOf(handle);
	await handle.close();
	// SAFETY: Node's FileHandle prototype defines stat.
	return prototype as Pick<FileHandle, 'stat'>;
}

test('config-3-tier-precedence-no-fallback', () =>
	withSandbox(async (dir) => {
		const a = join(dir, 'a.json');
		const b = join(dir, 'b.json');
		const opts = { homeDir: dir, env: { [PKG_CONFIG_ENV]: b }, platform: 'darwin' } as const;
		const c = resolveUserConfigPath(opts);
		await mkdir(dirname(c), { recursive: true });
		await Promise.all([
			writeFile(a, 'bad', { mode: 0o600 }),
			writeFile(b, fileContent, { mode: 0o600 }),
			writeFile(c, fileContent, { mode: 0o600 })
		]);
		expect(await loadConfig({ ...opts, path: a })).toMatchObject({ error: { _tag: 'ConfigError', path: a } });
		expect((await loadConfig(opts)).unwrap().configPath).toBe(b);
		expect((await loadConfig({ ...opts, env: {} })).unwrap().configPath).toBe(c);
		await rm(c);
		expect(await loadConfig({ ...opts, env: {} })).toMatchObject({
			error: { path: c, hint: expect.stringContaining('~/.config/') }
		});
		expect(await loadConfig({ homeDir: 'Q:\\missing-home', platform: 'win32', env: {} })).toMatchObject({
			error: { hint: expect.stringContaining('%APPDATA%\\' + PKG_NAME + '\\config.json') }
		});
		expect(resolveUserConfigPath({ platform: 'win32', env: { APPDATA: 'C:\\Roaming' } })).toBe(
			`C:\\Roaming\\${PKG_NAME}\\config.json`
		);
		expect(resolveDataDir({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Local', APPDATA: 'C:\\Roaming' } })).toBe(
			`C:\\Local\\${PKG_NAME}`
		);
		expect(resolveDataDir({ homeDir: '/home/test', platform: 'linux', env: { XDG_DATA_HOME: 'relative' } })).toBe(
			`/home/test/.local/share/${PKG_NAME}`
		);
		expect(resolveUserConfigPath({ platform: 'linux', env: { XDG_CONFIG_HOME: '/cfg' } })).toBe(
			`/cfg/${PKG_NAME}/config.json`
		);
	}));

test('config-launch-argv-retains-headless-recipe', () => {
	const cfg = validateConnectionConfig(launch).unwrap();
	expect.assert(cfg._tag === 'Launch');
	expect(buildLaunchArgv(cfg, 'Headed', '/tmp/p').unwrap()).toEqual([
		'--data-dir',
		'/tmp/p',
		'--remote-debugging-pipe'
	]);
	expect(buildLaunchArgv(cfg, 'Headless', '/tmp/p').unwrap()).toEqual([
		'--data-dir',
		'/tmp/p',
		'--headless=new',
		'--background',
		'--remote-debugging-pipe'
	]);
	expect(buildLaunchArgv(cfg, 'Headed', '/tmp/$&').unwrap()[1]).toBe('/tmp/$&');
	expect(buildLaunchArgv(cfg, 'Headed', '/tmp/p\n').isErr()).toBe(true);
	for (const control of ['\0', '\r', '\n']) {
		const dataDir = resolveDataDir({ platform: 'linux', env: { XDG_DATA_HOME: '/tmp/configured' + control } });
		expect(buildLaunchArgv(cfg, 'Headed', join(dataDir, 'profiles', 'work'))).toMatchObject({
			error: { _tag: 'ConfigError', message: 'Invalid profile directory.' }
		});
	}
	for (const forbidden of ['--headless', '--remote-debugging-port=9222']) {
		expect(validateConnectionConfig({ ...launch, args: [...launch.args, forbidden] }).isErr()).toBe(true);
		expect(
			validateConnectionConfig({ ...launch, headless: { ...launch.headless, args: [forbidden] } }).isErr()
		).toBe(true);
	}
	expect(validateConnectionConfig({ ...launch, args: [] }).isErr()).toBe(true);
	expect(validateConnectionConfig({ ...launch, args: ['{profileDir}:{profileDir}'] }).isErr()).toBe(true);
	expect(validateConnectionConfig({ ...launch, args: [null] }).isErr()).toBe(true);
	expect(validateConnectionConfig({ ...launch, headless: null }).isErr()).toBe(true);
	expect(validateConnectionConfig({ ...launch, viewport: { width: 3000, height: 3000 } }).isErr()).toBe(true);
	expect(validateConnectionConfig({ _tag: 'ConsentAttach', experimental: false, userDataDir: '/cfg' }).isErr()).toBe(
		true
	);
	expect(
		validateConnectionConfig({ _tag: 'ConsentAttach', experimental: true, userDataDir: '/cfg' }).unwrap()
	).toMatchObject({ consentTimeoutMs: 30_000 });
});

test('an explicit config path never reads the home directory', async () => {
	await withSandbox(async (dir) => {
		const path = join(dir, 'config.json');
		await writeFile(path, fileContent, { mode: 0o600 });
		const explicit = await loadConfig({
			path,
			env: {},
			get homeDir(): string {
				return unexpected();
			}
		});
		const fromEnv = await loadConfig({
			env: { [PKG_CONFIG_ENV]: path },
			get homeDir(): string {
				return unexpected();
			}
		});
		expect([explicit.unwrap().configPath, fromEnv.unwrap().configPath]).toEqual([path, path]);
	});
});

test('config-loopback-endpoint-policy', () => {
	for (const url of ['ws://127.0.0.1:9222', 'http://localhost:9222', 'ws://[::1]:9222']) {
		expect(validateEndpointUrl(url, { _tag: 'LoopbackOnly' }).isOk()).toBe(true);
	}
	for (const url of ['ws://0.0.0.0:9222', 'ws://192.168.1.5:9222', 'http://example.com:9222']) {
		expect(validateEndpointUrl(url, { _tag: 'LoopbackOnly' }).isErr()).toBe(true);
		expect(validateEndpointUrl(url, { _tag: 'AllowRemote' }).isOk()).toBe(true);
	}
	expect(validateEndpointUrl('file:///tmp/a', { _tag: 'AllowRemote' }).isErr()).toBe(true);
	expect(validateEndpointUrl('invalid', { _tag: 'AllowRemote' }).isErr()).toBe(true);
});

test('config-policy-normalization-and-derived-fields', () => {
	const statuses: [string, ...string[]] = ['captured', 'blocked'];
	const settlement = { operationMs: 10, retirementMs: 5 };
	async function clearEvidence() {
		return Result.ok();
	}
	const contract: CompletionContractInput = {
		...baseContract,
		statuses,
		recordingSkippedStatuses: ['blocked', 'captured', 'blocked'],
		account: 'Disabled',
		unopened: 'Disabled',
		evidenceIo: {
			_tag: 'Tracked',
			clearEvidence,
			async saveObservation() {
				return Result.ok();
			}
		},
		settlement
	};
	const configInput: ConfigFileInput = {
		_tag: 'Loaded',
		config: {
			version: 1,
			configPath: 'config.json',
			connection: attach,
			defaultScreenshot: 'Auto',
			pointer: 'Off',
			edge: 'Off',
			maxSteps: 320,
			uploads: { _tag: 'Roots', roots: ['/a'], staging: { _tag: 'Private' } },
			downloads: { _tag: 'SessionTemp' }
		}
	};
	const roots = ['/b'];
	const base = { ...requested, configInput, uploads: { _tag: 'Roots', roots } } as const;
	const text = normalizePolicy({ ...base, completion: { _tag: 'Enabled', contract } }).unwrap();
	expect(text).toMatchObject({
		uploads: { _tag: 'Roots', roots: ['/b'] },
		defaultScreenshot: 'Auto',
		completion: {
			descriptor: { recordingMode: 'TextOnly', recordingSkippedStatuses: ['blocked', 'captured', 'blocked'] },
			evidenceIo: { _tag: 'ClearOnly', clearEvidence }
		}
	});
	const recording = { ...contract, recordingSkippedStatuses: ['blocked', 'blocked'] };
	expect(
		normalizePolicy({ ...base, completion: { _tag: 'Enabled', contract: recording } }).unwrap().completion
	).toMatchObject({
		descriptor: { recordingMode: 'RecordsBrowser' },
		evidenceIo: { _tag: 'Tracked' }
	});
	expect(
		normalizePolicy({
			...base,
			accounting: { _tag: 'Scoped', maxSteps: 320 },
			completion: { _tag: 'Enabled', contract: recording }
		}).unwrap().completion
	).toMatchObject({ evidenceIo: { _tag: 'None' } });
	statuses.push('altered');
	roots.push('/modified');
	settlement.operationMs = 500;
	expect(text).toMatchObject({
		uploads: { roots: ['/b'] },
		completion: { descriptor: { statuses: ['captured', 'blocked'] }, settlement: { operationMs: 10 } }
	});

	expect(normalizeCallContext({ sessionId: 's1', callId: 'c1' }, shared, () => 'generated')).toEqual({
		caller: { _tag: 'Session', sessionId: 's1', callId: 'c1' },
		attribution: { _tag: 'Shared' },
		cancel: { _tag: 'None' }
	});
	expect(
		normalizeCallContext({ sessionId: '', callId: '' }, { _tag: 'Scoped', maxSteps: 320 }, () => 'generated')
	).toMatchObject({
		caller: { _tag: 'Session', callId: 'generated' },
		attribution: { _tag: 'MissingSession' }
	});
	expect(
		normalizeCallContext({ sessionId: 's1' }, { _tag: 'Scoped', maxSteps: 320 }, () => 'generated').attribution
	).toEqual({ _tag: 'Session', id: 's1' });
});

test('config snapshots class-backed providers and binds their prototype methods', async () => {
	class Host {
		private readonly root: string;
		constructor(root: string) {
			this.root = root;
		}

		get _tag() {
			return 'Host' as const;
		}
		async resolveSecret() {
			return Result.ok(this.root);
		}
		async resolveSourceConstant(path: string, name: string) {
			return Result.ok(this.root + path + name);
		}
		async resolveRecoveryUrl(current: string) {
			return Result.ok(this.root + current);
		}
		async validate(name: string) {
			return Result.ok({ path: this.root + name, mimeType: 'text/plain', name });
		}
	}
	class Settlement {
		get operationMs() {
			return 10;
		}
		get retirementMs() {
			return 20;
		}
	}
	class View {
		get _tag() {
			return 'Page' as const;
		}
		get forms() {
			return 'Direct' as const;
		}
	}
	class Accounting {
		get _tag() {
			return 'Shared' as const;
		}
		get maxSteps() {
			return 10;
		}
	}
	class Navigation {
		get _tag() {
			return 'AppOnly' as const;
		}
		get upstream() {
			return 'http://localhost:1234';
		}
		get publicOrigin() {
			return 'https://app.example';
		}
	}
	const host = new Host('/host/');
	const completion = { ...baseContract, settlement: new Settlement() };
	const policy = normalizePolicy({
		...requested,
		credentials: host,
		sourceConstants: host,
		recoveryUrl: host,
		uploads: host,
		view: new View(),
		accounting: new Accounting(),
		navigation: new Navigation(),
		completion: { _tag: 'Enabled', contract: completion }
	}).unwrap();
	const { credentials, sourceConstants, recoveryUrl, uploads } = policy;
	expect.assert(credentials._tag === 'Host');
	expect.assert(sourceConstants._tag === 'Host');
	expect.assert(recoveryUrl._tag === 'Host');
	expect.assert(uploads._tag === 'Host');
	const signal = new AbortController().signal;
	const { resolveSecret } = credentials;
	const { resolveSourceConstant } = sourceConstants;
	const { resolveRecoveryUrl } = recoveryUrl;
	const { validate } = uploads;
	expect(
		(await resolveSecret({ secret: 'password', origin: 'https://app.example', ref: 'r1e1' }, signal)).unwrap()
	).toBe('/host/');
	expect((await resolveSourceConstant('fixture', ':name', signal)).unwrap()).toBe('/host/fixture:name');
	expect((await resolveRecoveryUrl('next', signal)).unwrap()).toBe('/host/next');
	expect((await validate('file.txt', signal)).unwrap()).toEqual({
		path: '/host/file.txt',
		mimeType: 'text/plain',
		name: 'file.txt'
	});
	expect(policy).toMatchObject({
		view: { _tag: 'Page', forms: 'Direct' },
		accounting: { _tag: 'Shared', maxSteps: 10 },
		navigation: { _tag: 'AppOnly', upstream: 'http://localhost:1234', publicOrigin: 'https://app.example' },
		completion: { settlement: { operationMs: 10, retirementMs: 20 } }
	});
	expect.assert(policy.completion._tag === 'Enabled');
	expect(policy.completion.prepareEvidence).toBe(completion.prepareEvidence);
	expect(policy.completion.publishEvidence).toBe(completion.publishEvidence);
	for (const record of [credentials, sourceConstants, recoveryUrl, uploads, policy.completion.settlement]) {
		expect(Object.isFrozen(record)).toBe(true);
	}
});

test.each(['prepareEvidence', 'publishEvidence', 'saveObservation', 'clearEvidence'] as const)(
	'normalized %s executes with its captured receiver and callback identity',
	async function (operation) {
		const calls: string[] = [];
		class Evidence {
			readonly _tag = 'Tracked';
			#calls = calls;

			async saveObservation() {
				this.#calls.push('saveObservation');
				return Result.ok();
			}

			async clearEvidence() {
				this.#calls.push('clearEvidence');
				return Result.ok();
			}
		}
		class Contract implements CompletionContractInput {
			readonly toolId = baseContract.toolId;
			readonly statuses = baseContract.statuses;
			readonly observationRequiredStatuses = baseContract.observationRequiredStatuses;
			readonly passingEvidenceStatuses = baseContract.passingEvidenceStatuses;
			readonly recordingSkippedStatuses = baseContract.recordingSkippedStatuses;
			readonly snapshots = baseContract.snapshots;
			readonly account = baseContract.account;
			readonly unopened = baseContract.unopened;
			readonly evidenceIo = new Evidence();
			readonly settlement = { operationMs: 1_000, retirementMs: 100 };
			#calls = calls;

			async prepareEvidence() {
				this.#calls.push('prepareEvidence');
				return Result.ok({ tokenId: 'token', payload: null });
			}

			async publishEvidence() {
				this.#calls.push('publishEvidence');
				return Result.ok({
					output: 'published',
					url: 'https://example.test/',
					screenshotBytes: new Uint8Array([1])
				});
			}
		}
		const contract: CompletionContractInput = new Contract();
		expect.assert(contract.evidenceIo._tag === 'Tracked');
		if (operation !== 'prepareEvidence') {
			Object.assign(contract, { prepareEvidence: baseContract.prepareEvidence });
		}
		const { completion } = normalizePolicy({
			...requested,
			completion: { _tag: 'Enabled', contract }
		}).unwrap();
		expect.assert(completion._tag === 'Enabled' && completion.evidenceIo._tag === 'Tracked');
		expect(completion.prepareEvidence).toBe(contract.prepareEvidence);
		expect(completion.publishEvidence).toBe(contract.publishEvidence);
		expect(completion.evidenceIo.saveObservation).toBe(contract.evidenceIo.saveObservation);
		expect(completion.evidenceIo.clearEvidence).toBe(contract.evidenceIo.clearEvidence);
		const receiver =
			operation === 'saveObservation' || operation === 'clearEvidence' ? contract.evidenceIo : contract;
		Object.assign(receiver, { [operation]: unexpected });
		const { session, readTarget } = sessionFixture({
			commands: 'Real',
			policy: { completion },
			page: {
				async capture(request) {
					const { document, publication, bytes } = observed(readTarget());
					return Result.ok({
						document,
						publication: request._tag === 'Final' ? { _tag: 'Evidence' } : publication,
						screenshot: { _tag: 'Image', bytes, imageSize: document.viewport },
						state: 'Ready',
						title: 'Dashboard',
						problem: '',
						scroll: { top: 0, height: 0, view: 0, pct: 0 },
						facts: { _tag: 'None' }
					});
				}
			}
		});
		try {
			switch (operation) {
				case 'saveObservation':
					(await session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' })).unwrap();
					break;
				case 'clearEvidence':
					(
						await session.host.drive({
							_tag: 'Activate',
							turn: { session: 's1', order: 1 },
							attribution: { _tag: 'Shared' }
						})
					).unwrap();
					break;
				default:
					(await session.dispatch(contract.toolId, { status: 'captured', summary: 'Done.' })).unwrap();
					break;
			}
		} finally {
			await session.close();
		}
		expect(calls.filter((call) => call === operation)).toEqual([operation]);
	}
);

test('typed class connection matches the raw launch recipe and snapshots getters', () => {
	class Connection implements LaunchConnectionConfig {
		readonly _tag = 'Launch';
		readonly args = [...launch.args];
		get executablePath() {
			return launch.executablePath;
		}
		readonly initialDisplay = launch.initialDisplay;
		readonly headless = launch.headless;
		readonly profile = launch.profile;
		readonly startupTimeoutMs = launch.startupTimeoutMs;
		readonly viewport = launch.viewport;
	}
	const config = new Connection();
	const policy = normalizePolicy({
		...requested,
		configInput: typedConnection(config)
	}).unwrap();
	expect(validateConnectionConfig(config).isErr()).toBe(true);
	config.args.length = 0;
	expect.assert(policy.source._tag === 'Connection' && policy.source.config._tag === 'Launch');
	expect(policy.source.config).toEqual(validateConnectionConfig(launch).unwrap());
	for (const record of [
		policy.source.config,
		policy.source.config.args,
		policy.source.config.headless,
		policy.source.config.viewport
	]) {
		expect(Object.isFrozen(record)).toBe(true);
	}
});

test('loaded policy reuses validated file records and applies explicit overrides once', () =>
	withSandbox(async (dir) => {
		const path = join(dir, 'config.json');
		await writeFile(
			path,
			JSON.stringify({
				version: 1,
				connection: { _tag: 'Attach', endpoint: attach.endpoint },
				defaultScreenshot: 'Auto',
				allowedUploadDirs: ['/a'],
				downloadsDir: '/d'
			}),
			{ mode: 0o600 }
		);
		const config = (await loadConfig({ path })).unwrap();
		let configReads = 0;
		const loaded = {
			...requested,
			configInput: {
				_tag: 'Loaded',
				get config() {
					configReads++;
					return config;
				}
			}
		} as const;
		const policy = normalizePolicy(loaded).unwrap();
		expect.assert(policy.source._tag === 'Connection');
		expect(policy.source.config).toBe(config.connection);
		expect(policy.uploads).toBe(config.uploads);
		expect(policy.downloads).toBe(config.downloads);
		expect(policy.defaultScreenshot).toBe('Auto');
		expect(configReads).toBe(1);
		const overridden = normalizePolicy({
			...loaded,
			downloadsDir: '/override',
			uploads: { _tag: 'Roots', roots: [] }
		}).unwrap();
		expect(overridden.downloads).toEqual({ _tag: 'ConfiguredDir', baseDir: '/override' });
		expect(overridden.uploads).toEqual({ _tag: 'Denied' });
		expect(configReads).toBe(2);
	}));

test('the config file sets the step budget, and an SDK accounting option overrides it', () =>
	withSandbox(async (dir) => {
		const path = join(dir, 'config.json');
		async function load(maxSteps: JsonValue | undefined) {
			const file = { version: 1, connection: { _tag: 'Attach', endpoint: attach.endpoint }, maxSteps };
			await writeFile(path, JSON.stringify(file), { mode: 0o600 });
			return loadConfig({ path });
		}
		expect((await load(undefined)).unwrap().maxSteps).toBe(320);
		const config = (await load(5000)).unwrap();
		expect(config.maxSteps).toBe(5000);
		for (const invalid of [0, -1, 1.5, '10', null]) {
			expect(await load(invalid)).toMatchObject({ error: { _tag: 'ConfigError', path } });
		}
		const configInput = { _tag: 'Loaded', config } as const;
		expect(normalizePolicy({ ...requested, configInput }).unwrap().accounting).toEqual({
			_tag: 'Shared',
			maxSteps: 5000
		});
		const scoped = { _tag: 'Scoped', maxSteps: 7 } as const;
		expect(normalizePolicy({ ...requested, configInput, accounting: scoped }).unwrap().accounting).toEqual(scoped);
	}));

test('pointer and edge are Off by default, and each value comes from the config file or an SDK option', () =>
	withSandbox(async (dir) => {
		const path = join(dir, 'config.json');
		async function load(overlay: Record<string, JsonValue>) {
			const file = { version: 1, connection: { _tag: 'Attach', endpoint: attach.endpoint }, ...overlay };
			await writeFile(path, JSON.stringify(file), { mode: 0o600 });
			return loadConfig({ path });
		}
		const off = { pointer: 'Off', edge: 'Off' } as const;
		expect((await load({})).unwrap()).toMatchObject(off);
		expect(normalizePolicy(requested).unwrap()).toMatchObject(off);
		for (const pointer of ['Off', 'Animated'] as const) {
			for (const edge of ['Off', 'Thin', 'Bold'] as const) {
				const config = (await load({ pointer, edge })).unwrap();
				expect(config).toMatchObject({ pointer, edge });
				const configInput = { _tag: 'Loaded', config } as const;
				expect(normalizePolicy({ ...requested, configInput }).unwrap()).toMatchObject({ pointer, edge });
				expect(normalizePolicy({ ...requested, pointer, edge }).unwrap()).toMatchObject({ pointer, edge });
				expect(normalizePolicy({ ...requested, configInput, ...off }).unwrap()).toMatchObject(off);
			}
		}
		for (const invalid of ['On', 'animated', true, null]) {
			expect(await load({ pointer: invalid })).toMatchObject({
				error: { _tag: 'ConfigError', message: expect.stringContaining('Invalid pointer.'), path }
			});
			expect(await load({ edge: invalid })).toMatchObject({
				error: { _tag: 'ConfigError', message: expect.stringContaining('Invalid edge.'), path }
			});
		}
		// SAFETY: An untyped caller's value.
		const untyped = 'Glow' as 'Off';
		expect(normalizePolicy({ ...requested, pointer: untyped }).isErr()).toBe(true);
		expect(normalizePolicy({ ...requested, edge: untyped }).isErr()).toBe(true);
	}));

test('upload staging is decoded once at the config file and option boundaries', () =>
	withSandbox(async (dir) => {
		const path = join(dir, 'config.json');
		async function load(sharedUploadStagingDir: JsonValue | undefined) {
			const file = {
				version: 1,
				connection: { _tag: 'Attach', endpoint: attach.endpoint },
				allowedUploadDirs: ['/a'],
				sharedUploadStagingDir
			};
			await writeFile(path, JSON.stringify(file), { mode: 0o600 });
			return loadConfig({ path });
		}
		const roots = { _tag: 'Roots', roots: ['/a'] } as const;
		const shared = { _tag: 'Shared', baseDir: '/srv/staging' } as const;
		expect((await load(undefined)).unwrap().uploads).toEqual({ ...roots, staging: { _tag: 'Private' } });
		expect((await load(shared.baseDir)).unwrap().uploads).toEqual({ ...roots, staging: shared });
		for (const invalid of ['', 'relative/staging', '/nul\0', 5, null]) {
			expect(await load(invalid)).toMatchObject({ error: { _tag: 'ConfigError', path } });
		}
		function resolve(uploads: UploadPolicy) {
			return normalizePolicy({ ...requested, uploads });
		}
		function validate(): Promise<never> {
			return Promise.reject(new Error('unused'));
		}
		expect(resolve(roots).unwrap().uploads).toEqual({ ...roots, staging: { _tag: 'Private' } });
		expect(resolve({ ...roots, staging: shared }).unwrap().uploads).toEqual({ ...roots, staging: shared });
		expect(resolve({ _tag: 'Host', validate }).unwrap().uploads).toMatchObject({ staging: { _tag: 'Private' } });
		expect(resolve({ _tag: 'Host', validate, staging: shared }).unwrap().uploads).toMatchObject({
			staging: shared
		});
		const baseDirs = ['', 'relative'];
		if (process.platform !== 'win32') {
			baseDirs.push('C:\\staging', '\\\\host\\share');
		}
		for (const baseDir of baseDirs) {
			expect(resolve({ ...roots, staging: { _tag: 'Shared', baseDir } })).toMatchObject({
				error: { _tag: 'ConfigError' }
			});
		}
	}));

test('typed policy options still validate value constraints', () => {
	const inputs: readonly Parameters<typeof normalizePolicy>[0][] = [
		{ ...requested, accounting: { _tag: 'Shared', maxSteps: 0 } },
		{ ...requested, navigation: { _tag: 'AppOnly', upstream: '/app', publicOrigin: '' } },
		{ ...requested, uploads: { _tag: 'Roots', roots: [''] } },
		{ ...requested, downloadsDir: '/tmp/invalid\0path' }
	];
	for (const input of inputs) {
		expect(normalizePolicy(input)).toMatchObject({ error: { _tag: 'ConfigError' } });
	}
	const invalidConnections = [
		{ ...attach, endpoint: 'ws://example.com:9222' },
		{ _tag: 'ConsentAttach', experimental: true, userDataDir: '/cfg', consentTimeoutMs: 99 },
		{ ...launch, executablePath: '' },
		{ ...launch, args: ['--data-dir', '{profileDir}\n'] },
		{ ...launch, args: ['--data-dir'] },
		{ ...launch, headless: { flag: '--headless', args: ['--remote-debugging-port=9222'] } },
		{ ...launch, profile: { _tag: 'Persistent', name: 'invalid/profile' } },
		{ ...launch, startupTimeoutMs: 100 },
		{ ...launch, viewport: { width: 3000, height: 3000 } }
	] as const;
	for (const config of invalidConnections) {
		const typed = normalizePolicy({
			...requested,
			configInput: typedConnection(config)
		});
		expect.assert(typed.isErr());
		const raw = validateConnectionConfig(config);
		expect.assert(raw.isErr());
		expect(typed.error.message).toBe(raw.error.message);
	}
	const contracts: readonly CompletionContractInput[] = [
		{ ...baseContract, toolId: BROWSER_TOOL_IDS.act },
		{ ...baseContract, statuses: ['captured', 'captured'] },
		{ ...baseContract, passingEvidenceStatuses: ['missing'] },
		{ ...baseContract, summaryMaxLength: 0 },
		{ ...baseContract, settlement: { operationMs: 0, retirementMs: 10 } }
	];
	for (const contract of contracts) {
		expect(normalizePolicy({ ...requested, completion: { _tag: 'Enabled', contract } })).toMatchObject({
			error: { _tag: 'ConfigError' }
		});
	}
});

test('configured-plan-and-tagged-input', () => {
	const direct = normalizePolicy(requested).unwrap();
	expect(direct).toMatchObject({
		profile: 'ChromeDirect',
		uploads: { _tag: 'Denied' },
		downloads: { _tag: 'SessionTemp' }
	});
	expect(direct.allowance.steps.has('ActClipboardAccess')).toBe(false);
	expect(direct.allowance.reads.has('ReadDownloads')).toBe(false);
	const acquired = vi.fn(async () => Result.err(stoppedError('No browser should be acquired by normalization.')));
	const steps = new Set<'ActClick' | 'ActClipboardAccess' | 'ActScrollEdge'>([
		'ActClick',
		'ActClipboardAccess',
		'ActScrollEdge'
	]);
	const reads = new Set(['ReadObserve'] as const);
	const bridge = new Set(['click', 'scroll', 'observe'] as const);
	const policy = normalizePolicy({
		...requested,
		configInput: driverConfig({ steps, reads, bridge }, acquired),
		view: { _tag: 'Page', forms: 'Planning' }
	}).unwrap();
	steps.clear();
	reads.clear();
	bridge.clear();
	expect(policy.profile).toBe('PagePlanning');
	expect([...policy.allowance.steps]).toEqual(['ActClick', 'ActScrollEdge']);
	expect([...policy.allowance.reads]).toEqual(['ReadObserve']);
	expect([...policy.allowance.bridge]).toEqual(['click', 'scroll', 'observe']);
	expectTypeOf(policy.allowance.steps).toEqualTypeOf<ReadonlySet<ActStep['_tag']>>();
	expect(Object.isFrozen(policy.allowance)).toBe(true);
	expect(policy.source._tag === 'Driver' && [...policy.source.declared.operations.steps]).toEqual([
		'ActClick',
		'ActClipboardAccess',
		'ActScrollEdge'
	]);
	expect(acquired).toHaveBeenCalledTimes(0);
	expect(
		normalizePolicy({
			...requested,
			view: { _tag: 'Page', forms: 'Planning' },
			profile: { _tag: 'Explicit', profile: 'ChromeDirect' }
		}).isErr()
	).toBe(true);
	const config: LaunchConnectionConfig = {
		...launch,
		profile: { _tag: 'Persistent', name: 'work' }
	};
	expect(
		normalizePolicy({
			...requested,
			configInput: typedConnection(config),
			scriptRuntime: { _tag: 'Unavailable', reason: 'test' }
		}).unwrap()
	).toMatchObject({
		modeSwitch: 'Enabled',
		scripting: 'Withheld',
		allowance: { bridge: { size: 0 } }
	});
});

test.skipIf(process.platform === 'win32')('config-permission-and-cleanup-ownership', () =>
	withSandbox(async (dir) => {
		const target = join(dir, 'config.json');
		const moved = join(dir, 'original.json');
		await writeFile(target, fileContent, { mode: 0o600 });
		for (const mode of [0o644, 0o664, 0o666]) {
			await chmod(target, mode);
			expect((await loadConfig({ path: target })).isOk()).toBe(mode === 0o644);
		}
		await chmod(target, 0o644);
		const prototype = await handlePrototype(target);
		const closed = vi.fn();
		const intercepted = vi.spyOn(prototype, 'stat').mockImplementationOnce(async function (this: FileHandle) {
			intercepted.mockRestore();
			const metadata = await this.stat();
			const close = this.close.bind(this);
			vi.spyOn(this, 'close').mockImplementationOnce(async () => {
				await close();
				closed();
			});
			await rename(target, moved);
			await writeFile(
				target,
				JSON.stringify({ version: 1, connection: { ...attach, endpoint: 'http://localhost:4455' } }),
				{ mode: 0o666 }
			);
			return metadata;
		});
		try {
			expect((await loadConfig({ path: target })).unwrap().connection).toEqual(attach);
			expect(closed).toHaveBeenCalledTimes(1);
		} finally {
			intercepted.mockRestore();
		}
	})
);

test('config-abort-joins-read-and-preserves-close-failure', () =>
	withSandbox(async (dir) => {
		const path = join(dir, 'config.json');
		const ac = new AbortController();
		await writeFile(path, fileContent, { mode: 0o600 });
		const before = await loadConfig({ path: 'unused', signal: AbortSignal.abort('stopped by caller') });
		expect(before).toMatchObject({
			error: { _tag: 'Aborted', message: 'stopped by caller', phase: 'Acquire', cleanup: { _tag: 'None' } }
		});
		const prototype = await handlePrototype(path);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const closes = vi.fn();
		const intercept = vi.spyOn(prototype, 'stat').mockImplementationOnce(async function (this: FileHandle) {
			const readFile = this.readFile.bind(this);
			const close = this.close.bind(this);
			vi.spyOn(this, 'readFile').mockImplementationOnce(async (options) => {
				started.resolve();
				await release.promise;
				return readFile(options);
			});
			vi.spyOn(this, 'close').mockImplementationOnce(async () => {
				await close();
				closes();
				throw new Error('reported close failure');
			});
			intercept.mockRestore();
			return this.stat();
		});
		try {
			const pending = loadConfig({ path, signal: ac.signal });
			await started.promise;
			ac.abort('stopped mid-read');
			await Promise.resolve();
			expect(closes).toHaveBeenCalledTimes(0);
			release.resolve();
			expect(await pending).toMatchObject({
				error: {
					_tag: 'Aborted',
					phase: 'Acquire',
					reason: 'stopped mid-read',
					cleanup: {
						_tag: 'Failed',
						error: {
							failures: [
								{
									step: 'config.close',
									kind: 'Error',
									error: { message: expect.stringContaining('reported close failure') }
								}
							]
						}
					}
				}
			});
			expect(closes).toHaveBeenCalledTimes(1);
		} finally {
			release.resolve();
			intercept.mockRestore();
		}
	}));

test('config-persisted-lock-roundtrip-and-no-exit-proof', () => {
	for (const _tag of ['Running', 'Retiring']) {
		const record = { _tag, version: 1, leaseId: 'id', holderPid: 1, childPgid: 2 };
		expect(parsePersistedProfileLock(JSON.stringify(record)).unwrap()).toEqual(record);
		expect(parsePersistedProfileLock(JSON.stringify({ ...record, childPgid: 0 })).isErr()).toBe(true);
	}
	for (const _tag of ['Spawning', 'Replacing']) {
		const record = { _tag, version: 1, leaseId: 'id', holderPid: 1 };
		expect(parsePersistedProfileLock(JSON.stringify(record)).unwrap()).toEqual(record);
		expect(parsePersistedProfileLock(JSON.stringify({ ...record, childPgid: null })).isErr()).toBe(true);
	}
	expect(parsePersistedProfileLock('{bad').isErr()).toBe(true);
});
