import { onTestFinished } from 'vite-plus/test';

import { createDirectCdpDriver } from '../../src/cdp/driver.ts';
import { prepareTab } from '../../src/cdp/tab.ts';
import { createCleanupStack } from '../../src/core/cleanup.ts';
import { NONE } from '../../src/core/driver-support.ts';
import type { DriverDiagnostic, DriverSelection } from '../../src/core/driver.ts';
import { isBoolean, isJsonArray, isRecord, isString } from '../../src/core/guards.ts';
import type { DirectCdpDriverOptions } from '../../src/core/launcher.ts';
import { createJournalPublisher, createPrivacyVault } from '../../src/core/privacy.ts';
import { nativeInitScript } from '../../src/generated/injected-sources.ts';
import type { TestBrowser } from './browser.ts';
import { fixtureDocument, unexpected } from './core.ts';

export function driverOptions(
	launched: TestBrowser,
	url: string,
	extra: Partial<DirectCdpDriverOptions> = {}
): DirectCdpDriverOptions {
	const privacy = createPrivacyVault();
	return {
		connection: launched.connection,
		mode: { _tag: 'Launched', downloadsDir: '/unused', viewport: { width: 800, height: 600 } },
		initialAddress: { _tag: 'Restore', url },
		view: { _tag: 'Standalone' },
		navigation: { _tag: 'WebHttpOnly' },
		recoveryUrl: { _tag: 'CurrentUrl' },
		privacy,
		journal: createJournalPublisher({ accountingMode: 'Shared', privacy, onJournal: { _tag: 'None' } }),
		appTarget: {
			current: () => ({ _tag: 'StaticWeb' }),
			subscribe: () => () => {},
			retarget: unexpected,
			publicUrl: (address) => address,
			publicText: (text) => text
		},
		sourceRevision: () => 0,
		steering: () => 'agent',
		cursorPacing: 'None',
		overlay: { pointer: 'Off', edge: 'Off' },
		cleanupStack: createCleanupStack({ _tag: 'StderrOnly' }),
		attached: () => {},
		...extra
	};
}

export async function openDriver(options: DirectCdpDriverOptions) {
	const driver = (await createDirectCdpDriver(options)).unwrap();
	onTestFinished(async () => {
		await driver.close();
	});
	const seen: DriverSelection[] = [];
	driver.subscribeSelection((selection) => seen.push(selection));
	return { driver, seen, selection: () => seen.at(-1) ?? unexpected() };
}

export async function preparedTab(chromium: TestBrowser) {
	const { targetId } = await chromium.call('Target.createTarget', { url: 'about:blank' });
	if (!isString(targetId)) {
		return unexpected();
	}
	const { sessionId } = await chromium.call('Target.attachToTarget', { targetId, flatten: true });
	if (!isString(sessionId)) {
		return unexpected();
	}
	const stack = createCleanupStack({ _tag: 'StderrOnly' });
	onTestFinished(async () => {
		await stack.close();
	});
	const diagnostics: DriverDiagnostic[] = [];
	let generation = 0;
	const tab = (
		await prepareTab({
			connection: chromium.connection,
			targetId,
			sessionId,
			viewport: { width: 800, height: 600 },
			initSource: nativeInitScript,
			sourceRevision: () => 0,
			stack,
			cancel: NONE,
			hooks: {
				nextGeneration: () => fixtureDocument(++generation).generation,
				commit: () => {},
				crashed: unexpected,
				diagnostic: (event) => diagnostics.push(event),
				dialog: () => {}
			}
		})
	).unwrap();
	return { tab, stack, diagnostics };
}

export async function targets(chromium: TestBrowser) {
	const { targetInfos } = await chromium.call('Target.getTargets');
	return (isJsonArray(targetInfos) ? targetInfos : unexpected()).map((info) => {
		if (!isRecord(info)) {
			return unexpected();
		}
		const { targetId, type, url, attached } = info;
		return isString(targetId) && isString(type) && isString(url) && isBoolean(attached)
			? { targetId, type, url, attached }
			: unexpected();
	});
}

export async function pageTargets(chromium: TestBrowser) {
	return (await targets(chromium)).filter(({ type }) => type === 'page');
}

export async function sessionAt(chromium: TestBrowser, url: string) {
	const found = (await pageTargets(chromium)).find((target) => target.url === url) ?? unexpected();
	const { sessionId } = await chromium.call('Target.attachToTarget', { targetId: found.targetId, flatten: true });
	const route = { _tag: 'Target', sessionId: isString(sessionId) ? sessionId : unexpected() } as const;
	function evaluate(expression: string, returnByValue: boolean) {
		const params = { expression, userGesture: true, awaitPromise: true, returnByValue };
		return chromium.call('Runtime.evaluate', params, route);
	}
	return {
		targetId: found.targetId,
		route,
		run: (expression: string) => evaluate(expression, false),
		async value(expression: string) {
			const reply = await evaluate(expression, true);
			return isRecord(reply.result) ? reply.result.value : unexpected();
		},
		call: (method: string, params: Record<string, string> = {}) => chromium.call(method, params, route)
	};
}
