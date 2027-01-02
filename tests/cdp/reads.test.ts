import { createServer } from 'node:http';

import { Result } from 'better-result';
import { beforeAll, expect, onTestFinished, test, vi } from 'vite-plus/test';

import { NONE } from '../../src/core/driver-support.ts';
import { isString } from '../../src/core/guards.ts';
import { asSignal } from '../../src/core/signal.ts';
import { createReadGate } from '../../src/shared/browser-semantics.ts';
import { launchTestBrowser } from '../fixtures/browser.ts';
import { driverOptions, openDriver, preparedTab } from '../fixtures/cdp-driver.ts';
import { unexpected } from '../fixtures/core.ts';

let port = 0;
beforeAll(async () => {
	const server = createServer((_request, response) => response.end('<h1>page</h1>'));
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (address === null || isString(address)) {
		return unexpected();
	}
	port = address.port;
	return () => {
		server.closeAllConnections();
		server.close();
	};
});

test('saved sign-in cookies include host cookies of parent domains, as the reference harness does', async () => {
	const chromium = await launchTestBrowser(['--host-resolver-rules=MAP *.example.test 127.0.0.1']);
	onTestFinished(() => chromium.close());
	const { selection } = await openDriver(driverOptions(chromium, `http://app.shop.example.test:${port}/`));
	for (const [name, domain] of [
		['parent', 'shop.example.test'],
		['grandparent', 'example.test'],
		['dotted', '.example.test'],
		['own', 'app.shop.example.test'],
		['child', 'deep.app.shop.example.test'],
		['sibling', 'other.shop.example.test']
	] as const) {
		await chromium.call('Storage.setCookies', {
			cookies: [{ name, value: '1', domain, path: '/' }]
		});
	}
	const current = selection();
	if (current._tag !== 'Selected') {
		return unexpected();
	}
	const { driver } = (await current.acquire(new AbortController().signal)).unwrap();
	const state = (await driver.readSiteState(NONE)).unwrap();
	expect(state.cookies.map(({ name }) => name).sort()).toEqual(['dotted', 'grandparent', 'own', 'parent']);
});

test.each([
	['a pending', 'Before'],
	['a late-sent', 'After']
] as const)('%s evaluation of a replaced document ends an abandoned read quietly', async (_name, sent) => {
	const chromium = await launchTestBrowser();
	onTestFinished(() => chromium.close());
	const { tab } = await preparedTab(chromium);
	const world = (await tab.world(tab.mainFrame, NONE)).unwrap();
	const report = vi.fn();
	const gate = createReadGate({
		stop: NONE,
		retire: async () => Result.ok(),
		onLateError: { _tag: 'Callback', fn: report }
	});
	function evaluate() {
		return tab.evaluate(world, 'new Promise(() => {})');
	}
	const replaced = new AbortController();
	const destroyed = Promise.withResolvers<void>();
	onTestFinished(
		chromium.connection.subscribeTargetEvents(world.sessionId, (method) => {
			if (method === 'Runtime.executionContextsCleared') {
				destroyed.resolve();
			}
		})
	);
	const answered = Promise.withResolvers<Awaited<ReturnType<typeof evaluate>>>();
	const read = gate.run({
		phase: 'Read',
		signal: asSignal(replaced.signal),
		releaseLate: NONE,
		work() {
			const reply = sent === 'Before' ? evaluate() : destroyed.promise.then(evaluate);
			void reply.then(answered.resolve);
			return reply;
		}
	});
	replaced.abort('The document was replaced.');
	(await tab.call(tab.route, 'Page.navigate', { url: `http://127.0.0.1:${port}/` })).unwrap();
	expect(await answered.promise).toMatchObject({ error: { _tag: 'Refused', reason: 'DocumentReplaced' } });
	expect(await read).toMatchObject({ error: { _tag: 'Aborted', cleanup: { _tag: 'None' } } });
	expect(report).not.toHaveBeenCalled();
});
