import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';

import { createCdpConnection } from '../../src/cdp/connection.ts';
import type { TargetRoute } from '../../src/cdp/connection.ts';
import { createPipeTransport } from '../../src/cdp/transport.ts';
import type { JsonRecord } from '../../src/core/format.ts';
import { MOCK_KEYCHAIN_ARGS } from '../../src/core/launcher.ts';

export const HEADLESS_SHELL =
	process.env.BW_CHROMIUM_PATH ??
	join(
		homedir(),
		'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell'
	);

export const BROWSER_ROUTE: TargetRoute = { _tag: 'Browser' };

export async function launchTestBrowser(args: readonly string[] = [], executable: string = HEADLESS_SHELL) {
	const profile = await mkdtemp(join(tmpdir(), 'bw-cdp-'));
	const child = spawn(
		executable,
		['--headless', '--remote-debugging-pipe', `--user-data-dir=${profile}`, ...MOCK_KEYCHAIN_ARGS, ...args],
		{
			stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']
		}
	);
	// EDGE_CASE: Subscribed at launch: an exit that already happened is not emitted again.
	const exited = new Promise((resolve) => child.once('exit', resolve));
	const [, , , writePipe, readPipe] = child.stdio;
	if (!(writePipe instanceof Writable) || !(readPipe instanceof Readable)) {
		throw new Error('Chromium pipes are missing.');
	}
	const connection = createCdpConnection({
		transport: createPipeTransport({ writePipe, readPipe }),
		cleanupReporter: { _tag: 'StderrOnly' }
	});
	return {
		connection,
		pid: child.pid,
		async call(method: string, params: JsonRecord = {}, route: TargetRoute = BROWSER_ROUTE) {
			return (await connection.send({ route, method, params, cancel: { _tag: 'None' } })).unwrap();
		},
		async close() {
			child.kill('SIGKILL');
			await exited;
			await connection.close('Test ended.');
			// EDGE_CASE: Chromium's child processes briefly outlive the browser and still write to the profile.
			await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	};
}

export type TestBrowser = Awaited<ReturnType<typeof launchTestBrowser>>;
