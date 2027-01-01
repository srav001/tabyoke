import { readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { Result } from 'better-result';
import { chromium } from 'playwright-core';
import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import { expect } from 'vite-plus/test';

import { writeUnitMetadata } from '../../src/core/commands.ts';
import { NONE } from '../../src/core/driver-support.ts';
import type {
	AcquiredBrowser,
	DriverAcquireContext,
	DriverSelection,
	PhysicalReply,
	PhysicalRequest,
	PhysicalWriteFailure,
	PreparedWrite,
	WriteTarget
} from '../../src/core/driver.ts';
import type { WriteGate } from '../../src/core/driver.ts';
import { cleanupOf, emptyCommandProgress, mergeCleanupErrors } from '../../src/core/errors.ts';
import { isString } from '../../src/core/guards.ts';
import { createJournalPublisher, createPrivacyVault } from '../../src/core/privacy.ts';
import type { PlaywrightTarget } from '../../src/playwright/index.ts';
import { playwrightDriverSource } from '../../src/playwright/index.ts';
import { fixtureDocument, fixturePolicy, unexpected } from './core.ts';

export const FIXTURE_SIGNAL = new AbortController().signal;

const HEADLESS_SHELL = {
	darwin: [
		'Library/Caches/ms-playwright',
		process.arch === 'arm64' ? 'chrome-headless-shell-mac-arm64' : 'chrome-headless-shell-mac-x64'
	],
	linux: [
		'.cache/ms-playwright',
		process.arch === 'arm64' ? 'chrome-headless-shell-linux-arm64' : 'chrome-headless-shell-linux64'
	]
} as const;

function headlessShellPath(): string {
	const configured = process.env.BW_CHROMIUM_PATH;
	if (configured !== undefined && configured !== '') {
		return configured;
	}
	const [cache, folder] = process.platform === 'darwin' ? HEADLESS_SHELL.darwin : HEADLESS_SHELL.linux;
	const root = join(homedir(), cache);
	const newest = readdirSync(root)
		.filter((name) => name.startsWith('chromium_headless_shell-'))
		.sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]))
		.at(-1);
	return newest === undefined ? unexpected() : join(root, newest, folder, 'chrome-headless-shell');
}

export function launchFixtureChromium(args: string[] = [], executablePath = headlessShellPath()) {
	return chromium.launch({ executablePath, headless: true, args });
}

export async function startFixtureServer(handler: RequestListener) {
	const server = createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (address === null || isString(address)) {
		throw new Error('Expected loopback TCP listener');
	}
	return {
		url: `http://127.0.0.1:${address.port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve()))
	};
}

export function acquireContext(overrides: Partial<DriverAcquireContext> = {}): DriverAcquireContext {
	const policy = fixturePolicy();
	const privacy = createPrivacyVault();
	return {
		signal: new AbortController().signal,
		policy,
		privacy,
		journal: createJournalPublisher({ accountingMode: 'Shared', privacy, onJournal: { _tag: 'None' } }),
		appTarget: {
			current: () => ({ _tag: 'StaticWeb' }),
			subscribe: () => () => {},
			retarget: unexpected,
			publicText: String,
			publicUrl: String
		},
		sourceRevision: () => 0,
		steering: unexpected,
		...overrides
	};
}

export async function acquire(target: PlaywrightTarget, context = acquireContext()) {
	return (await playwrightDriverSource({ target }).acquire(context)).unwrap();
}

export function driverOf(acquired: AcquiredBrowser) {
	const state = acquired.binding.current();
	expect(state._tag).toBe('Live');
	return state._tag === 'Live' ? state.driver : unexpected();
}

interface CapturedSelection {
	current: DriverSelection;
}

export function selectionOf(acquired: AcquiredBrowser) {
	const captured: CapturedSelection = { current: { _tag: 'Starting' } };
	driverOf(acquired).subscribeSelection((next) => {
		captured.current = next;
	})();
	return captured.current;
}

export function selectedOf(acquired: AcquiredBrowser) {
	const current = selectionOf(acquired);
	return current._tag === 'Selected' ? current : unexpected();
}

export async function captureSelector(page: Page, selector: string) {
	const locator = page.locator(selector);
	const handle = (await locator.elementHandle()) ?? unexpected();
	const locate = page.locator.bind(page);
	page.locator = (query, options) => (query === selector ? locator : locate(query, options));
	locator.elementHandle = async () => handle;
	return handle;
}

export async function writeTarget(acquired: AcquiredBrowser): Promise<WriteTarget> {
	const selected = selectedOf(acquired);
	const lease = (await selected.acquire(FIXTURE_SIGNAL)).unwrap();
	return {
		activeId: lease.id,
		lease,
		document: fixtureDocument(selected.generation, {
			grant: lease.grant,
			...lease.driver.publication(),
			sourceRevision: lease.driver.sourceRevision
		})
	};
}

export function permitFor(target: WriteTarget) {
	return { id: 1, target, deadline: performance.now() + 2000, signal: FIXTURE_SIGNAL, confirmProgress: () => {} };
}

export async function perform<A>(prepared: PreparedWrite<A>): Promise<Result<A, PhysicalWriteFailure>> {
	const result = await prepared.submit(permitFor(prepared.target));
	if (prepared.cleanup._tag === 'NotRequired') {
		return result;
	}
	const released = await prepared.cleanup.release();
	if (released.isOk()) {
		return result;
	}
	const cleanup = cleanupOf([{ kind: 'Error', step: 'release test write unit', error: released.error }]);
	return result.isErr()
		? Result.err({ ...result.error, cleanup: mergeCleanupErrors(result.error.cleanup, cleanup) })
		: Result.err({
				cause: released.error,
				cleanup,
				disposition: { _tag: 'Applied', units: { _tag: 'Single' } }
			});
}

export const fixtureGate: WriteGate = {
	signal: FIXTURE_SIGNAL,
	async runUnit(spec) {
		return (await perform(spec)).mapError((failure) => failure.cause);
	},
	progress: emptyCommandProgress,
	completeStep() {}
};

export async function mutation<R extends PhysicalRequest>(target: WriteTarget, request: R): Promise<PhysicalReply<R>> {
	const prepared = (await target.lease.driver.prepareMutation(target, request, FIXTURE_SIGNAL)).unwrap();
	const result = await perform(prepared);
	if (result.isErr()) {
		throw result.error.cause;
	}
	return result.value;
}

export function inspectSessions(
	context: BrowserContext,
	inspect: (session: CDPSession, target: Parameters<BrowserContext['newCDPSession']>[0]) => void
) {
	const connect = context.newCDPSession.bind(context);
	context.newCDPSession = async function connectInspected(target) {
		const session = await connect(target);
		inspect(session, target);
		return session;
	};
}

export async function checkedClick(target: WriteTarget, query: { name: string; row?: string }, gate = fixtureGate) {
	const driver = target.lease.driver;
	const found = (
		await driver.evaluate('findRef', [{ ...query, name: { _tag: 'Text', text: query.name } }, 2], {
			_tag: 'Read',
			cancel: NONE
		})
	).unwrap();
	if (found._tag !== 'Found') {
		return unexpected();
	}
	const reply = await driver.checkedClickRef(
		target,
		{
			unit: writeUnitMetadata('click'),
			ref: found.ref,
			epoch: 2,
			resolve: 'Strict',
			expectedPublication: driver.publication()
		},
		gate
	);
	return { tier: found.tier, reply };
}
