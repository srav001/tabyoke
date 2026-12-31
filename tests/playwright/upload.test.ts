import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Browser, Page } from 'playwright-core';
import { beforeAll, expect, it, onTestFinished } from 'vite-plus/test';

import { playwrightCapabilities, playwrightDriverSource } from '../../src/playwright/index.ts';
import type { PlaywrightDriverOptions } from '../../src/playwright/index.ts';
import { createSession } from '../../src/session.ts';
import { launchFixtureChromium, startFixtureServer } from '../fixtures/playwright.ts';

const CONTENT = 'field,value\nname,Ada\n';

let browser: Browser;
let url = '';

beforeAll(async () => {
	const server = await startFixtureServer((_request, response) => {
		response.setHeader('Content-Type', 'text/html');
		response.end(`<!doctype html><style>input, button { position: absolute; left: 0; width: 200px; height: 30px }</style>
			<input id="file" type="file" style="top:0"><button style="top:100px"
			onclick="document.querySelector('#hidden').click()">Attach</button><input id="hidden" type="file" hidden>`);
	});
	url = server.url;
	browser = await launchFixtureChromium();
	return async () => {
		await browser.close();
		await server.close();
	};
});

async function seen(page: Page, selector: string) {
	return page.locator(selector).evaluate(async (input) => {
		const file = input instanceof HTMLInputElement ? input.files?.item(0) : undefined;
		return file ? { name: file.name, size: file.size, text: await file.text() } : 'Empty';
	});
}

// EDGE_CASE: Windows reports no POSIX mode bits.
function mode(bits: number) {
	return process.platform === 'win32' ? 'any' : bits;
}

async function stagedModes(base: string) {
	const entries = await readdir(base, { recursive: true });
	return Promise.all(
		entries.sort().map(async (entry) => {
			const found = await stat(join(base, entry));
			return [found.isFile() ? 'file' : 'directory', mode(found.mode & 0o777)];
		})
	);
}

it.each([
	['LocalPath', '#file', 15],
	['LocalPath', '#hidden', 115],
	['DataTransfer', '#file', 15],
	['DataTransfer', '#hidden', 115]
] as const)('uploads by %s into %s from shared staging', async (uploads, selector, y) => {
	const working = await mkdtemp(join(tmpdir(), 'bw-upload-test-'));
	onTestFinished(() => rm(working, { recursive: true, force: true }));
	const shared = await mkdtemp(join(working, 'shared-'));
	const path = join(working, 'manifest.csv');
	await writeFile(path, CONTENT, { mode: 0o600 });
	const session = (
		await createSession({
			source: playwrightDriverSource({ target: { _tag: 'Browser', browser }, uploads }),
			defaultScreenshot: 'None',
			uploads: { _tag: 'Roots', roots: [working], staging: { _tag: 'Shared', baseDir: shared } }
		})
	).unwrap();
	onTestFinished(async () => {
		await session.close();
	});
	(await session.host.visit({ _tag: 'Explicit', url })).unwrap();
	(
		await session.host.drive({
			_tag: 'Activate',
			turn: { session: 'upload', order: 1 },
			attribution: { _tag: 'Shared' }
		})
	).unwrap();
	const page = browser.contexts().at(-1)!.pages()[0]!;
	const result = await session.act(
		{ steps: [{ action: 'upload', x: 20, y, sourcePaths: [path] }] },
		{ sessionId: 'upload', callId: 'upload' }
	);
	expect(result.isErr() ? result.error.message : 'Ok').toBe('Ok');
	expect(await seen(page, selector)).toEqual({ name: 'manifest.csv', size: CONTENT.length, text: CONTENT });
	expect(await stagedModes(shared)).toEqual(
		uploads === 'LocalPath'
			? [
					['directory', mode(0o750)],
					['directory', mode(0o750)],
					['directory', mode(0o750)],
					['file', mode(0o640)]
				]
			: [['directory', mode(0o750)]]
	);
	(await session.close()).unwrap();
	expect(await readdir(shared)).toEqual([]);
});

it.each([
	['Browser', 'DataTransfer', 'DataTransfer'],
	['Browser', 'LocalPath', 'LocalPath'],
	['Context', 'DataTransfer', 'DataTransfer'],
	['Context', 'LocalPath', 'LocalPath'],
	['Page', 'DataTransfer', 'Unsupported'],
	['Page', 'LocalPath', 'Unsupported']
] as const)('offers %s targets asked for %s uploads the %s transport without a browser', (kind, uploads, offered) => {
	expect(playwrightCapabilities(kind, uploads).uploadTransport).toEqual({ _tag: offered });
});

it('declares the exported capabilities, with byte uploads unless the host asks for paths', () => {
	function declared(uploads: PlaywrightDriverOptions['uploads']) {
		const target = { _tag: 'Browser', browser } as const;
		return playwrightDriverSource(uploads === undefined ? { target } : { target, uploads }).declared;
	}
	expect(declared(undefined)).toEqual(playwrightCapabilities('Browser', 'DataTransfer'));
	expect(declared('LocalPath')).toEqual(playwrightCapabilities('Browser', 'LocalPath'));
});
