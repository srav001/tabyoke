import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';

import { HEADLESS_SHELL } from '../fixtures/browser.ts';
import { scenarios } from './scenarios.mjs';

const MODEL = 'openai/gpt-6-luna#medium';
const TIMEOUT_MS = 300_000;
const SERVER = 'bw';
const project = fileURLToPath(new URL('.', import.meta.url));
const root = fileURLToPath(new URL('../..', import.meta.url));
const output = join(root, 'tmp/opencode');
const binary = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode');

async function freePort() {
	const server = createServer();
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	return port;
}

async function startFixture() {
	const port = await freePort();
	const child = spawn(process.execPath, [join(root, 'tests/conformance/fixture-server.mjs')], {
		env: { ...process.env, BH_SIM_PORT: String(port), BH_SIM_XORIGIN_PORT: String(await freePort()) },
		stdio: ['ignore', 'pipe', 'inherit']
	});
	await new Promise((resolve, reject) => {
		let printed = '';
		child.stdout.on('data', (chunk) => {
			printed += chunk;
			if (printed.split(' ready\n').length === 3) {
				resolve();
			}
		});
		child.once('close', (code) => reject(new Error(`Fixture server exited with ${code}`)));
	});
	return { child, origin: `http://127.0.0.1:${port}` };
}

function isolated() {
	const home = join(output, 'home');
	return {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		TMPDIR: process.env.TMPDIR,
		XDG_CONFIG_HOME: join(home, 'config'),
		XDG_DATA_HOME: join(home, 'data'),
		XDG_STATE_HOME: join(home, 'state'),
		XDG_CACHE_HOME: join(home, 'cache')
	};
}

async function writeMcpConfig() {
	const dir = join(output, 'mcp');
	const serverConfig = join(dir, 'bw-config.json');
	const browser = {
		_tag: 'Launch',
		executablePath: HEADLESS_SHELL,
		args: ['--user-data-dir={profileDir}'],
		initialDisplay: 'Headless',
		headless: { flag: '--headless', args: [] },
		profile: { _tag: 'Temporary' },
		startupTimeoutMs: 20_000,
		viewport: { width: 1280, height: 720 }
	};
	const config = {
		$schema: 'https://opencode.ai/config.json',
		snapshots: false,
		mcp: {
			servers: {
				[SERVER]: {
					type: 'local',
					command: [process.execPath, join(root, 'src/mcp/server.ts'), '--config', serverConfig],
					environment: isolated(),
					codemode: false
				}
			}
		},
		permissions: [
			{ action: '*', resource: '*', effect: 'deny' },
			{ action: `${SERVER}_browser_act`, resource: '*', effect: 'allow' },
			{ action: `${SERVER}_browser_read`, resource: '*', effect: 'allow' },
			{ action: `${SERVER}_browser_script`, resource: '*', effect: 'allow' }
		]
	};
	await mkdir(dir, { recursive: true });
	await writeFile(serverConfig, JSON.stringify({ version: 1, connection: browser }, null, 2) + '\n');
	await writeFile(join(dir, 'opencode.json'), JSON.stringify(config, null, 2) + '\n');
	return dir;
}

// EDGE_CASE: Project discovery is off, so the repo's AGENTS.md stays out of the prompt.
function environment(apiKey, configDir) {
	return {
		...isolated(),
		OPENAI_API_KEY: apiKey,
		BW_OPENCODE_DRIVER: driver,
		OPENCODE_CONFIG_DIR: configDir,
		OPENCODE_DISABLE_PROJECT_CONFIG: '1',
		OPENCODE_DISABLE_CLAUDE_CODE: '1'
	};
}

async function opencode(args, env) {
	const child = spawn(binary, args, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: TIMEOUT_MS });
	let stdout = '';
	let stderr = '';
	child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
	child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
	const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve));
	return { code, stdout, stderr };
}

// EDGE_CASE: The MCP surface names tools `<server>_browser_*`; the plugin names them `browser_*`.
function toolName(tool) {
	return tool.startsWith(`${SERVER}_`) ? tool.slice(SERVER.length + 1) : tool;
}

async function run(name, apiKey, configDir) {
	const scenario = scenarios[name];
	const fixture = await startFixture();
	try {
		const prompt = scenario.prompt(fixture.origin);
		const args = ['run', '--standalone', '--format', 'json', '--title', name, '--model', MODEL, prompt];
		const started = performance.now();
		const ran = await opencode(args, environment(apiKey, configDir));
		const wallSeconds = Number(((performance.now() - started) / 1000).toFixed(1));
		const transcript = [];
		for (const line of ran.stdout.split('\n')) {
			if (line.startsWith('{')) {
				transcript.push(JSON.parse(line));
			}
		}
		const toolCalls = {};
		const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
		let cost = 0;
		let answer = '';
		for (const { type, part } of transcript) {
			if (type === 'tool_use') {
				const tool = toolName(part.tool);
				toolCalls[tool] = (toolCalls[tool] ?? 0) + 1;
			} else if (type === 'text') {
				answer = part.text;
			} else if (type === 'step_finish') {
				tokens.input += part.tokens.input;
				tokens.output += part.tokens.output;
				tokens.reasoning += part.tokens.reasoning;
				tokens.cacheRead += part.tokens.cache.read;
				tokens.cacheWrite += part.tokens.cache.write;
				cost += part.cost;
			}
		}
		const events = await (await fetch(`${fixture.origin}/__events`)).json();
		const checks = scenario.checks({ events, answer, toolCalls });
		const success = ran.code === 0 && Object.values(checks).every(Boolean);
		const result = {
			scenario: name,
			surface,
			success,
			checks,
			model: MODEL,
			driver,
			exitCode: ran.code,
			wallSeconds,
			toolCalls,
			tokens,
			costUsd: Number(cost.toFixed(4)),
			prompt,
			answer,
			events,
			transcript,
			stderr: ran.stderr
		};
		const stamp = new Date().toISOString().replaceAll(':', '-');
		const file = join(output, `${name}-${surface}-${stamp}.json`);
		await writeFile(file, JSON.stringify(result, null, 2).replaceAll(apiKey, '<redacted>') + '\n');
		const calls = Object.entries(toolCalls).map(([tool, count]) => `${tool}=${count}`);
		const total = Object.values(tokens).reduce((sum, count) => sum + count, 0);
		console.log(
			`${success ? 'PASS' : 'FAIL'} ${name} [${surface}]: ${wallSeconds}s, ${calls.join(' ')}, ${total} tokens`
		);
		console.log(`  ${file}`);
		return success;
	} finally {
		fixture.child.kill();
	}
}

const {
	values: { driver: requestedDriver, surface },
	positionals: [requested]
} = parseArgs({
	options: { driver: { type: 'string' }, surface: { type: 'string', default: 'sdk' } },
	allowPositionals: true
});
const driver = requestedDriver ?? (surface === 'mcp' ? 'cdp' : 'playwright');
const names = requested === 'all' ? Object.keys(scenarios) : [requested];
const usage = `Usage: node tests/opencode/run.mjs <${Object.keys(scenarios).join('|')}|all> [--surface sdk|mcp] [--driver playwright|cdp]`;
if (
	!names.every((name) => Object.hasOwn(scenarios, name)) ||
	!['sdk', 'mcp'].includes(surface) ||
	!['playwright', 'cdp'].includes(driver)
) {
	console.error(usage);
	process.exit(2);
}
if (surface === 'mcp' && driver !== 'cdp') {
	console.error('--surface mcp starts the package MCP server, which drives the browser directly: use --driver cdp');
	process.exit(2);
}
const { OPENAI_API_KEY: apiKey } = parseEnv(await readFile(join(root, 'tmp', 'secrets', 'opencode.env'), 'utf8'));
await mkdir(output, { recursive: true });
const configDir = surface === 'mcp' ? await writeMcpConfig() : join(project, '.opencode');
let failed = 0;
for (const name of names) {
	failed += (await run(name, apiKey, configDir)) ? 0 : 1;
}
process.exitCode = failed === 0 ? 0 : 1;
