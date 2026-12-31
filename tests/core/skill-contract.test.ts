import { readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';

import { Result } from 'better-result';
import { assert, expect, test } from 'vite-plus/test';

import {
	buildLaunchArgv,
	loadConfig,
	normalizePolicy,
	resolveDataDir,
	resolveUserConfigPath
} from '../../src/core/config.ts';
import type { LaunchConnectionConfig, ResolvedConfig } from '../../src/core/config.ts';
import { BROWSER_TOOL_IDS, PKG_CONFIG_ENV, PKG_NAME } from '../../src/core/constants.ts';
import { stoppedError } from '../../src/core/errors.ts';
import type { JsonValue } from '../../src/core/format.ts';
import {
	MCP_INIT_INSTRUCTIONS,
	resolveToolPlan,
	SESSION_MODE_CHOICE_ERROR,
	SESSION_MODE_SOLO_ERROR
} from '../../src/core/tool-schema.ts';
import type { ToolPlan } from '../../src/core/tool-schema.ts';
import { liveBinding, sessionFixture, targetAt } from '../fixtures/core.ts';

interface Call {
	readonly tag: string;
	readonly input: JsonValue;
}

const skill = readFileSync(new URL('../../skills/SKILL.md', import.meta.url), 'utf8');
const template = readFileSync(new URL('../../skills/SKILL.template.md', import.meta.url), 'utf8');
const ADVERTISED = [BROWSER_TOOL_IDS.act, BROWSER_TOOL_IDS.read, BROWSER_TOOL_IDS.script];
const MODES = ['Headed', 'Headless', 'ReadDownloads'];
const RUNTIME = { _tag: 'NodeRestricted' as const, execPath: process.execPath, version: process.version };
const POSIX = { platform: 'linux' as const, homeDir: '/home/u' };
const WINDOWS = { platform: 'win32' as const, homeDir: 'C:\\Users\\u' };

function parse(body: string): JsonValue {
	return JSON.parse(body);
}

const configBodies: string[] = [];
const clients: JsonValue[] = [];
const toolCalls: Call[] = [];
const refused: Call[] = [];
for (const [, info = '', body = ''] of skill.matchAll(/^```json(?: ([^\n]+))?\n([\s\S]*?)\n```$/gm)) {
	const [head = '', tool = ''] = info.split(' ');
	if (head === 'config') {
		configBodies.push(body);
	} else if (head === 'client') {
		clients.push(parse(body));
	} else if (head === 'refused') {
		refused.push({ tag: tool, input: parse(body) });
	} else {
		toolCalls.push({ tag: head, input: parse(body) });
	}
}

async function loadConfigs(): Promise<ResolvedConfig[]> {
	const dir = await mkdtemp(join(tmpdir(), 'bw-skill-contract-'));
	try {
		const loaded: ResolvedConfig[] = [];
		for (const [index, body] of configBodies.entries()) {
			const path = join(dir, `config-${index}.json`);
			await writeFile(path, body);
			await chmod(path, 0o600);
			loaded.push((await loadConfig({ path })).unwrap());
		}
		return loaded;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function decodeModes(plan: ToolPlan) {
	return toolCalls.map(({ tag, input }) => {
		const command = plan.decode(tag, input).unwrap();
		if (command._tag !== 'Act') {
			return command._tag;
		}
		const step = command.steps[0].command;
		return step._tag === 'ActSessionMode' ? step.targetMode : command._tag;
	});
}

function browserOf({ executablePath }: LaunchConnectionConfig) {
	if (executablePath.startsWith('/Applications/Ardia.app/')) {
		return 'Ardia';
	}
	return executablePath.includes('Google Chrome for Testing.app') ? 'Chrome for Testing' : 'Chrome';
}

function backgroundOf(connection: LaunchConnectionConfig) {
	return (['Headless', 'Headed'] as const).map((display) =>
		buildLaunchArgv(connection, display, '/p').unwrap().includes('--background')
	);
}

function compileConfig(config: ResolvedConfig) {
	const policy = normalizePolicy({
		configInput: { _tag: 'Loaded', config },
		profile: { _tag: 'Natural' },
		scriptRuntime: RUNTIME
	}).unwrap();
	const plan = resolveToolPlan(policy);
	const { connection } = config;
	return {
		tools: plan.tools.map((tool) => tool.name),
		storage: [policy.downloads._tag, policy.uploads._tag],
		browser: connection._tag === 'Launch' ? browserOf(connection) : connection._tag,
		background: connection._tag === 'Launch' ? backgroundOf(connection) : [],
		modes: policy.modeSwitch === 'Enabled' ? decodeModes(plan) : []
	};
}

const compiled = (await loadConfigs()).map(compileConfig);

test('skill-examples-classify-as-documented', () => {
	expect(skill.match(/^```json/gm)).toHaveLength(11);
	expect([configBodies.length, clients.length, toolCalls.length, refused.length]).toEqual([4, 2, 3, 2]);
});

test('skill-configs-compile-as-documented', () => {
	const temp = ['SessionTemp', 'Denied'];
	const fixed = [false, false];
	expect(compiled).toEqual([
		{ tools: ADVERTISED, storage: temp, browser: 'Chrome', background: fixed, modes: MODES },
		{ tools: ADVERTISED, storage: temp, browser: 'Ardia', background: [true, false], modes: [] },
		{ tools: ADVERTISED, storage: temp, browser: 'Chrome for Testing', background: fixed, modes: [] },
		{ tools: ADVERTISED, storage: ['ConfiguredDir', 'Roots'], browser: 'Chrome', background: fixed, modes: MODES }
	]);
});

test('skill-client-snippets-match-docs', () => {
	expect(clients).toEqual([
		{ mcp: { servers: { [PKG_NAME]: { type: 'local', command: ['npx', '-y', PKG_NAME] } } } },
		{ mcpServers: { [PKG_NAME]: { command: 'npx', args: ['-y', PKG_NAME] } } }
	]);
	expect(skill).toContain(`\`\`\`bash\nclaude mcp add ${PKG_NAME} -- npx -y ${PKG_NAME}\n\`\`\``);
	expect(skill).toContain(
		`\`\`\`toml\n[mcp_servers.${PKG_NAME}]\ncommand = "npx"\nargs = ["-y", "${PKG_NAME}"]\n\`\`\``
	);
});

test('skill-path-resolution-matches-docs', () => {
	const config = [
		resolveUserConfigPath({ ...POSIX, env: { XDG_CONFIG_HOME: '/xdg' } }),
		resolveUserConfigPath({ ...POSIX, env: { XDG_CONFIG_HOME: 'relative' } }),
		resolveUserConfigPath({ ...POSIX, env: {} }),
		resolveUserConfigPath({ ...WINDOWS, env: { APPDATA: 'C:\\Roaming' } }),
		resolveUserConfigPath({ ...WINDOWS, env: {} })
	];
	const data = [
		resolveDataDir({ ...POSIX, env: { XDG_DATA_HOME: '/xdg' } }),
		resolveDataDir({ ...POSIX, env: { XDG_DATA_HOME: 'relative' } }),
		resolveDataDir({ ...POSIX, env: {} }),
		resolveDataDir({ ...WINDOWS, env: { LOCALAPPDATA: 'C:\\Local', APPDATA: 'C:\\Roaming' } }),
		resolveDataDir({ ...WINDOWS, env: { APPDATA: 'C:\\Roaming' } }),
		resolveDataDir({ ...WINDOWS, env: {} })
	];
	expect(config).toEqual([
		`/xdg/${PKG_NAME}/config.json`,
		`/home/u/.config/${PKG_NAME}/config.json`,
		`/home/u/.config/${PKG_NAME}/config.json`,
		win32.join('C:\\Roaming', PKG_NAME, 'config.json'),
		win32.join('C:\\Users\\u', 'AppData', 'Roaming', PKG_NAME, 'config.json')
	]);
	expect(data).toEqual([
		`/xdg/${PKG_NAME}`,
		`/home/u/.local/share/${PKG_NAME}`,
		`/home/u/.local/share/${PKG_NAME}`,
		win32.join('C:\\Local', PKG_NAME),
		win32.join('C:\\Roaming', PKG_NAME),
		win32.join('C:\\Users\\u', 'AppData', 'Local', PKG_NAME)
	]);
	const docs = [
		`\`$XDG_CONFIG_HOME/${PKG_NAME}/config.json\``,
		`\`~/.config/${PKG_NAME}/config.json\``,
		`\`%APPDATA%\\${PKG_NAME}\\config.json\``,
		`\`${PKG_CONFIG_ENV}\``,
		`\`$XDG_DATA_HOME/${PKG_NAME}/profiles/<name>\``,
		`\`~/.local/share/${PKG_NAME}/profiles/<name>\``,
		`\`%LOCALAPPDATA%\\${PKG_NAME}\\profiles\\<name>\``
	];
	expect(docs.filter((doc) => !skill.includes(doc))).toEqual([]);
});

test('skill-md-renders-from-template', () => {
	const rendered = template
		.replaceAll('{{PKG_NAME}}', () => PKG_NAME)
		.replaceAll('{{PKG_CONFIG_ENV}}', () => PKG_CONFIG_ENV)
		.replaceAll('{{CANONICAL_WORKFLOW}}', () => MCP_INIT_INSTRUCTIONS);
	expect(skill).toBe(rendered);
	expect(skill).toContain(MCP_INIT_INSTRUCTIONS);
	expect(skill).not.toMatch(/\{\s*\{/);
	expect(skill.startsWith(`---\nname: ${PKG_NAME}\n`)).toBe(true);
});

test('page-visible-names-follow-the-package-name', () => {
	const src = new URL('../../src/', import.meta.url);
	const sources = readdirSync(src, { recursive: true, encoding: 'utf8' }).flatMap((path) =>
		path.endsWith('.ts') ? [readFileSync(new URL(path, src), 'utf8')] : []
	);
	sources.push(readFileSync(new URL('../../scripts/build-inject.mjs', import.meta.url), 'utf8'));
	const text = sources.join('\n');
	const keys = Array.from(text.matchAll(/(?:Symbol\.for|guarded)\(\s*\\?['"`]([^'"`\\]*)/g), ([, key = '']) => key);
	expect(keys.length).toBeGreaterThan(0);
	expect(keys.filter((key) => !key.startsWith(`${PKG_NAME}.`))).toEqual([]);
	expect(new Set(text.match(/\b[a-z][\w-]*-agent\b/g))).toEqual(
		new Set([`${PKG_NAME}-agent`, `data-${PKG_NAME}-agent`])
	);
});

test('skill-refused-examples-run-zero-operations', async () => {
	let performed = 0;
	let replaced = 0;
	const { session } = sessionFixture({
		commands: {
			async perform() {
				performed += 1;
				return Result.err(stoppedError('unexpected operation'));
			}
		},
		replacement(install, bind) {
			return {
				_tag: 'Available',
				replacer: {
					replaceChild() {
						replaced += 1;
						install(targetAt(2));
						bind(liveBinding(2));
						return { settled: Promise.resolve(Result.ok()), retire: async () => Result.ok() };
					}
				}
			};
		}
	});
	const outcomes: string[] = [];
	for (const { tag, input } of refused) {
		const result = await session.dispatch(tag, input);
		outcomes.push(result.isErr() ? result.error.message : 'Ok');
	}
	expect(outcomes).toEqual([SESSION_MODE_SOLO_ERROR, SESSION_MODE_CHOICE_ERROR]);
	expect({ performed, replaced }).toEqual({ performed: 0, replaced: 0 });

	await session.dispatch(BROWSER_TOOL_IDS.read, { mode: 'observe' });
	expect(performed).toBe(1);

	const [headed] = toolCalls;
	assert(headed);
	expect((await session.dispatch(headed.tag, headed.input)).isOk()).toBe(true);
	expect({ performed, replaced }).toEqual({ performed: 1, replaced: 1 });
	expect((await session.close()).isOk()).toBe(true);
});
