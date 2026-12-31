import { createServer } from 'node:http';

import { beforeAll, expect, onTestFinished, test } from 'vite-plus/test';

import { NONE } from '../../src/core/driver-support.ts';
import { isString } from '../../src/core/guards.ts';
import { launchTestBrowser } from '../fixtures/browser.ts';
import { driverOptions, openDriver } from '../fixtures/cdp-driver.ts';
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
