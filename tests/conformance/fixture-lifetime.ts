import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { JsonRecord } from '../../src/core/format.ts';
import { APP_ORIGIN } from './scenarios.ts';

const servers = { Main: 'fixture-server.mjs', Apps: 'app-fixture-server.cjs' };

export interface FixtureEvent {
	readonly at?: string;
	readonly event: string;
	readonly data: JsonRecord;
}

export interface FixtureServer {
	resetFixture(): Promise<void>;
	getEvents(): Promise<readonly FixtureEvent[]>;
}

async function request(path: string, method = 'GET') {
	const response = await fetch(APP_ORIGIN + path, { method, signal: AbortSignal.timeout(5000) });
	if (!response.ok) {
		throw new Error(`Fixture ${method} ${path}: ${response.status}`);
	}
	return response;
}

export async function withFixtureServer<A>(
	kind: keyof typeof servers,
	run: (fixture: FixtureServer) => Promise<A>
): Promise<A> {
	const script = fileURLToPath(new URL(servers[kind], import.meta.url));
	const child = spawn(process.execPath, [script], {
		env: { ...process.env, BH_SIM_PORT: '4311', BH_SIM_XORIGIN_PORT: '4312' },
		stdio: ['ignore', 'pipe', 'pipe']
	});
	const ready = Promise.withResolvers<void>();
	const deadline = setTimeout(() => ready.reject(new Error(`${kind} fixtures did not bind 4311 and 4312`)), 5000);
	let stderr = '';
	let stdout = '';
	child.stderr.setEncoding('utf8').on('data', (chunk) => {
		stderr += chunk;
	});
	child.stdout.setEncoding('utf8').on('data', (chunk) => {
		stdout += chunk;
		if (stdout.includes('4311 ready\n') && stdout.includes('4312 ready\n')) {
			ready.resolve();
		}
	});
	child.once('error', ready.reject);
	const closed = new Promise<void>((resolve) =>
		child.once('close', (code) => {
			ready.reject(new Error(`${kind} fixture process exited (${code}): ${stderr}`));
			resolve();
		})
	);
	try {
		await ready.promise;
		return await run({
			async resetFixture() {
				await request('/__reset', 'POST');
			},
			async getEvents() {
				return (await request('/__events')).json();
			}
		});
	} finally {
		clearTimeout(deadline);
		child.kill('SIGKILL');
		await closed;
	}
}
