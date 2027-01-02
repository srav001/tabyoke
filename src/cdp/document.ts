import { Result } from 'better-result';

import type { CleanupStack } from '../core/cleanup.ts';
import { SCREENSHOT_TIMEOUT_MS } from '../core/constants.ts';
import type { DocumentDriver, DriverCapabilities, DriverFieldIdentity, Point } from '../core/driver.ts';
import { refusedError } from '../core/errors.ts';
import type { DriverError } from '../core/errors.ts';
import type { JsonRecord } from '../core/format.ts';
import { asSignal, checkCancel, unlessCancelled } from '../core/signal.ts';
import type { WaitCancel } from '../core/signal.ts';
import { BROWSER_ROUTE } from './connection.ts';
import { readCursorIcon } from './events.ts';
import { documentMutations } from './mutations.ts';
import type { mutationOwners } from './mutations.ts';
import { decodeAxTree, decodeCookies, decodeFrameTree, decodeLayoutMetrics, decodeScreenshot } from './protocol.ts';
import { documentReads } from './reads.ts';
import type { DocumentAuthority, DocumentRead, ReadPort } from './reads.ts';
import { createCastBridge } from './screencast.ts';
import type { Tab } from './tab.ts';
import type { PromptAuthority } from './tabs.ts';

export interface DocumentContext {
	readonly tab: Tab;
	readonly scope: CleanupStack;
	readonly capabilities: DriverCapabilities;
	readonly authority: DocumentAuthority;
	readonly lease: Omit<DriverFieldIdentity, 'elementId'>;
	readonly read: DocumentRead;
}

const JPEG = { format: 'jpeg', quality: 80 } as const;

function readPort(tab: Tab, concealment: ReadPort['concealment']): ReadPort {
	return {
		tab,
		instrumentation: Result.ok(),
		releaseStep: 'release superseded browser read',
		stopNavigation: tab.stopNavigation,
		async evaluate(source, cancel) {
			const world = await tab.world(tab.mainFrame, cancel);
			return world.isErr() ? world : tab.evaluate(world.value, source);
		},
		async quietRealm(cancel) {
			const world = await tab.world(tab.mainFrame, cancel);
			return world.map((key) => ({
				evaluate: (source: string) => tab.evaluate(key, source),
				current() {
					const now = tab.currentWorld(tab.mainFrame);
					return now._tag === 'Present' && now.value.key === key;
				}
			}));
		},
		async frameTree() {
			return (await tab.call(tab.route, 'Page.getFrameTree')).andThen(decodeFrameTree);
		},
		async axTree(frameId) {
			return (await tab.call(tab.route, 'Accessibility.getFullAXTree', { frameId })).andThen(decodeAxTree);
		},
		async cookies() {
			return (await tab.call(BROWSER_ROUTE, 'Storage.getCookies')).andThen(decodeCookies);
		},
		hover: (point: Point, cancel: WaitCancel) => readCursorIcon(tab, point, cancel),
		concealment,
		async capture(clip, wanted): Promise<Result<Uint8Array, DriverError>> {
			let params: JsonRecord = JPEG;
			if (clip._tag !== 'None') {
				const metrics = (await tab.call(tab.route, 'Page.getLayoutMetrics')).andThen(decodeLayoutMetrics);
				if (metrics.isErr()) {
					return metrics;
				}
				const { scroll } = metrics.value;
				const { x, y, width, height } = clip.rect;
				// EDGE_CASE: The protocol clips in document coordinates, the caller in viewport coordinates.
				params = { ...JPEG, clip: { x: x + scroll.x, y: y + scroll.y, width, height, scale: 1 } };
			}
			const reply = await checkCancel(wanted, 'Read').andThenAsync(() =>
				tab.call(tab.route, 'Page.captureScreenshot', params)
			);
			return reply.andThen(decodeScreenshot);
		}
	};
}

export function documentDriver(
	tab: Tab,
	capabilities: DriverCapabilities,
	scope: CleanupStack,
	authority: PromptAuthority,
	lease: DocumentContext['lease'],
	owners: ReturnType<typeof mutationOwners>
): DocumentDriver {
	const port = readPort(tab, owners.input.concealment);
	const { ready, read, screenshot, members } = documentReads(port, scope, capabilities, authority);

	// EDGE_CASE: Chromium cannot stop a capture, so the deadline ends only this wait.
	async function image(clip: Parameters<DocumentDriver['image']>[0], cancel: WaitCancel) {
		const expiry = AbortSignal.timeout(SCREENSHOT_TIMEOUT_MS);
		const wait = asSignal(expiry);
		const shot = await unlessCancelled(
			wait,
			'Read',
			read(cancel, (scoped) => screenshot(clip, wait, scoped))
		);
		return shot.isErr() && expiry.aborted
			? Result.err(refusedError(`page.screenshot: Timeout ${SCREENSHOT_TIMEOUT_MS}ms exceeded.`))
			: shot;
	}

	return {
		...members,
		image,
		screencast: { _tag: 'Available', operations: createCastBridge(tab.castPage) },
		navigationStop: { _tag: 'Available', operations: { stop: tab.stopNavigation } },
		...documentMutations(
			{ tab, scope, capabilities, authority: { ...authority, current: ready }, lease, read },
			owners
		),
		subscribePrompts: authority.subscribePrompts
	};
}
