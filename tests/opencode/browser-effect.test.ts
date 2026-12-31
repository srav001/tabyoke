import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';

import { Tool } from '@opencode/plugin/effect';
import type { Plugin } from '@opencode/plugin/effect';
import type { ToolDomain, ToolEditor } from '@opencode/plugin/effect/tool';
import { Effect, Exit, Scope } from 'effect';
import { expect, test } from 'vite-plus/test';

import type { AcquiredBrowser, DriverSessionSource } from '../../src/core/driver.ts';
import { playwrightDriverSource } from '../../src/playwright/index.ts';
import { launchFixtureChromium } from '../fixtures/playwright.ts';
import { browserPlugin } from './.opencode/plugins/browser-effect.ts';

async function freePort() {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	await new Promise((resolve) => server.close(resolve));
	expect.assert(address !== null && typeof address === 'object');
	return address.port;
}

async function startFixture() {
	const port = await freePort();
	const child = spawn(process.execPath, [join(import.meta.dirname, '../conformance/fixture-server.mjs')], {
		env: { PATH: process.env.PATH, BH_SIM_PORT: String(port), BH_SIM_XORIGIN_PORT: String(await freePort()) },
		stdio: ['ignore', 'pipe', 'inherit']
	});
	await new Promise<void>((resolve) => {
		let printed = '';
		child.stdout.on('data', (chunk) => {
			printed += chunk;
			if (printed.split(' ready\n').length === 3) {
				resolve();
			}
		});
	});
	return { origin: `http://127.0.0.1:${port}`, stop: () => child.kill() };
}

async function load(plugin: ReturnType<typeof browserPlugin>) {
	const tools = new Map<string, Parameters<ToolEditor['add']>[0]>();
	const editor: Pick<ToolEditor, 'add'> = {
		add(tool) {
			tools.set(tool.name, tool);
		}
	};
	const tool: Pick<ToolDomain, 'transform'> = {
		transform: (edit) =>
			Effect.sync(() => {
				// SAFETY: The plugin only adds tools.
				edit(editor as ToolEditor);
				return { dispose: Effect.void };
			})
	};
	const system: { readonly type: string; readonly text: string }[] = [];
	const session: Pick<Plugin.Context['session'], 'hook'> = {
		hook: (_name, run) =>
			Effect.as(
				// SAFETY: The plugin registers only the `context` hook, which reads only `system`.
				run({ system } as Parameters<typeof run>[0]),
				{ dispose: Effect.void }
			)
	};
	const scope = Scope.makeUnsafe();
	// SAFETY: The plugin reads only `ctx.tool.transform` and `ctx.session.hook`.
	const context = { tool, session } as Plugin.Context;
	await Effect.runPromise(Scope.provide(plugin.effect(context), scope));
	return {
		names: [...tools.keys()],
		system,
		execute(name: string, input: object) {
			const registered = tools.get(name);
			expect.assert(registered !== undefined);
			// SAFETY: The plugin reads only the session and call ids.
			return registered.execute(input, { sessionID: 'ses_bw', id: 'call_bw' } as Tool.Context);
		},
		unload: () => Effect.runPromise(Scope.close(scope, Exit.void))
	};
}

test('effect plugin: a lazy browser, one read, one typed error, and each unload closes it once', async () => {
	const fixture = await startFixture();
	const browser = await launchFixtureChromium();
	const counts = { acquired: 0, closed: 0 };
	const inner = playwrightDriverSource({ target: { _tag: 'Browser', browser } });
	function countClose(acquired: AcquiredBrowser): AcquiredBrowser {
		return {
			...acquired,
			close() {
				counts.closed++;
				return acquired.close();
			}
		};
	}
	const source: DriverSessionSource = {
		...inner,
		async acquire(context) {
			counts.acquired++;
			return (await inner.acquire(context)).map(countClose);
		}
	};
	try {
		const plugin = browserPlugin(source);
		const first = await load(plugin);
		expect(first.names).toEqual(['browser_act', 'browser_read', 'browser_script']);
		expect(first.system).toEqual([{ type: 'text', text: expect.stringContaining('browser_act') }]);
		expect(counts).toEqual({ acquired: 0, closed: 0 });

		await Effect.runPromise(
			first.execute('browser_act', { steps: [{ action: 'navigate', url: `${fixture.origin}/nav/north` }] })
		);
		const read = await Effect.runPromise(first.execute('browser_read', { mode: 'text' }));
		expect(JSON.stringify(read.content)).toContain('Juniper 62');

		const refused = await Effect.runPromise(Effect.flip(first.execute('browser_read', { mode: 'nope' })));
		expect(refused).toBeInstanceOf(Tool.Error);
		expect(refused.error).toMatchObject({ _tag: 'CommandFailed', cause: { _tag: 'Refused' } });

		await first.unload();
		expect(counts).toEqual({ acquired: 1, closed: 1 });
		expect(browser.contexts()).toHaveLength(0);

		const second = await load(plugin);
		expect(counts).toEqual({ acquired: 1, closed: 1 });
		await Effect.runPromise(second.execute('browser_read', { mode: 'text' }));
		await second.unload();
		expect(counts).toEqual({ acquired: 2, closed: 2 });
		expect(browser.contexts()).toHaveLength(0);
		console.info('effect plugin closes', counts, 'refusal:', refused.message);
	} finally {
		await browser.close();
		fixture.stop();
	}
});
