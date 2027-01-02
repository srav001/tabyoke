import type { Page } from 'playwright-core';

import type { chooserOwner, LeaseIdentity } from '../cdp/input.ts';
import { decodeAxTree, decodeFrameTree, decodeValue } from '../cdp/protocol.ts';
import { cursorIcon, documentReads } from '../cdp/reads.ts';
import type { ReadPort } from '../cdp/reads.ts';
import { createCastBridge } from '../cdp/screencast.ts';
import type { PromptAuthority } from '../cdp/tabs.ts';
import type { CleanupStack } from '../core/cleanup.ts';
import { SCREENSHOT_TIMEOUT_MS } from '../core/constants.ts';
import { UNSUPPORTED } from '../core/driver-support.ts';
import { io } from '../core/driver-support.ts';
import type { DocumentDriver, DriverCapabilities } from '../core/driver.ts';
import type { JsonValue } from '../core/format.ts';
import { requireInstrumentation } from './boundary.ts';
import { castPage } from './cast.ts';
import { sessionSend } from './input.ts';
import type { inputOwner } from './input.ts';
import { documentMutations } from './mutations.ts';
import type { Tab } from './tab.ts';

const SCREENSHOT = { type: 'jpeg', quality: 80, scale: 'css', timeout: SCREENSHOT_TIMEOUT_MS } as const;

export function pageEvaluate(page: Page) {
	return (source: string) => io(async () => (await page.evaluate<JsonValue | undefined>(source)) ?? null);
}

export function documentDriver(
	tab: Tab,
	capabilities: DriverCapabilities,
	scope: CleanupStack,
	authority: PromptAuthority,
	lease: LeaseIdentity,
	input: ReturnType<typeof inputOwner>,
	chooser: { readonly _tag: 'Available'; readonly owner: ReturnType<typeof chooserOwner> } | typeof UNSUPPORTED
): DocumentDriver {
	const { page, cdp } = tab;
	const instrumentation = requireInstrumentation({
		_tag: tab.origin._tag === 'Owned' ? 'OwnedDocument' : 'BorrowedDocument'
	});
	const generation = tab.generation();

	const evaluate = pageEvaluate(page);
	const send = sessionSend(cdp);

	const port: ReadPort = {
		tab,
		instrumentation,
		releaseStep: 'release superseded Playwright read',
		evaluate,
		stopNavigation: tab.stopNavigation,
		async quietRealm(cancel) {
			const live = await tab.liveRealm(cancel);
			return live.map((realm) => ({
				async evaluate(source: string) {
					const reply = await send('Runtime.evaluate', {
						expression: source,
						uniqueContextId: realm.id,
						returnByValue: true,
						awaitPromise: true
					});
					return reply.andThen(decodeValue);
				},
				current: () => tab.realm() === realm
			}));
		},
		frameTree: () => send('Page.getFrameTree', {}).then((reply) => reply.andThen(decodeFrameTree)),
		axTree: (frameId) =>
			send('Accessibility.getFullAXTree', { frameId }).then((reply) => reply.andThen(decodeAxTree)),
		cookies: () => io(() => page.context().cookies()),
		hover: (point) => cursorIcon(evaluate, point),
		concealment: input.concealment,
		capture: (clip) =>
			io(() => page.screenshot(clip._tag === 'Clip' ? { ...SCREENSHOT, clip: clip.rect } : SCREENSHOT))
	};

	const { ready, read, members } = documentReads(port, scope, capabilities, authority);
	const mutations = documentMutations(
		tab,
		read,
		{ ...authority, ready, instrumentation },
		capabilities,
		lease,
		input,
		scope
	);

	return {
		...members,
		agentOverlay: input.agentOverlay,
		screencast: { _tag: 'Available', operations: createCastBridge(castPage(tab)) },
		navigationStop:
			tab.origin._tag === 'Owned' ? { _tag: 'Available', operations: { stop: tab.stopNavigation } } : UNSUPPORTED,
		choosers: chooser._tag === 'Available' ? chooser.owner.feature(lease.leaseId, generation, ready) : chooser,
		subscribePrompts: authority.subscribePrompts,
		...mutations
	};
}
