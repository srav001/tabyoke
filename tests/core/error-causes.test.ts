import { Result } from 'better-result';
import { expect, test } from 'vite-plus/test';

import { createCleanupStack } from '../../src/core/cleanup.ts';
import { loadConfig } from '../../src/core/config.ts';
import { io, taskGroup } from '../../src/core/driver-support.ts';
import { callHost } from '../../src/core/errors.ts';
import { checkCancel } from '../../src/core/signal.ts';
import { createSession } from '../../src/session.ts';

const thrown = new Error('Fixture failure.');

async function fail(): Promise<never> {
	throw thrown;
}

test.each([
	[
		'a driver task',
		async function () {
			const causes: unknown[] = [];
			const group = taskGroup((error) => causes.push(error.cause));
			await expect(group.track(fail())).rejects.toBe(thrown);
			await group.drain();
			return causes[0];
		}
	],
	['a driver call', async () => (await io(fail)).match({ ok: () => undefined, err: (error) => error.cause })],
	['a host call', async () => (await callHost(fail)).match({ ok: () => undefined, err: (error) => error.cause })],
	[
		'a cleanup step',
		async function () {
			const stack = createCleanupStack({ _tag: 'Callback', fn: () => {} });
			stack.defer('fail', () => {
				throw thrown;
			});
			return (await stack.close()).match({ ok: () => undefined, err: (error) => error.failures[0]?.error.cause });
		}
	],
	[
		'a cancelled wait',
		async () =>
			checkCancel({ _tag: 'Signal', signal: AbortSignal.abort(thrown) }, 'Read').match({
				ok: () => undefined,
				err: (error) => error.cause
			})
	]
])('%s keeps the thrown value as its cause', async function (_label, run) {
	expect(await run()).toBe(thrown);
});

test.each([
	['a missing config file', () => loadConfig({ path: '/nonexistent/tabyoke.json' }), 'ENOENT'],
	[
		'a browser that cannot start',
		() =>
			createSession({
				source: {
					_tag: 'Connection',
					config: {
						_tag: 'Launch',
						executablePath: '/nonexistent/browser',
						args: ['--user-data-dir={profileDir}'],
						initialDisplay: 'Headless',
						headless: { flag: '--headless', args: [] },
						profile: { _tag: 'Temporary' },
						startupTimeoutMs: 1_000,
						viewport: { width: 800, height: 600 }
					}
				}
			}),
		'ENOENT'
	],
	[
		'an unreachable endpoint',
		() =>
			createSession({
				source: {
					_tag: 'Connection',
					config: { _tag: 'Attach', endpoint: 'http://127.0.0.1:1', endpointPolicy: { _tag: 'LoopbackOnly' } }
				}
			}),
		/fetch failed|Unable to connect/
	],
	['an aborted acquisition', () => createSession({ signal: AbortSignal.abort(thrown) }), 'Fixture failure.']
])('%s reports its cause', async function (_label, run, expected) {
	const result: Result<unknown, { readonly cause?: unknown }> = await run();
	expect.assert(result.isErr());
	expect.assert(result.error.cause instanceof Error);
	expect(result.error.cause.message).toMatch(expected);
});
