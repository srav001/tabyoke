import { Result } from 'better-result';
import type { ElementHandle, Frame, JSHandle, Page } from 'playwright-core';

import type { DocumentPort, FrameRealm, HeldObject, LeaseIdentity, Retained } from '../cdp/input.ts';
import { documentWrites } from '../cdp/mutations.ts';
import type { WritePage } from '../cdp/mutations.ts';
import type { DocumentRead } from '../cdp/reads.ts';
import type { PromptAuthority } from '../cdp/tabs.ts';
import { travelTab } from '../cdp/travel.ts';
import type { CleanupStack } from '../core/cleanup.ts';
import { io, uncertain } from '../core/driver-support.ts';
import type { DriverCapabilities } from '../core/driver.ts';
import { pageChangedError } from '../core/errors.ts';
import type { JsonValue } from '../core/format.ts';
import { checkCancel } from '../core/signal.ts';
import { RENDERER_HELPERS_SOURCE } from '../generated/injected-sources.ts';
import type { requireInstrumentation } from './boundary.ts';
import { sessionSend } from './input.ts';
import type { inputOwner } from './input.ts';
import type { Tab } from './tab.ts';

type MutationAuthority = Pick<PromptAuthority, 'arrival' | 'tab'> & {
	readonly ready: PromptAuthority['current'];
	readonly instrumentation: ReturnType<typeof requireInstrumentation>;
};

async function retained(handle: JSHandle): Promise<Retained> {
	if (handle.asElement() === null && (await handle.evaluate((value) => value === null))) {
		await handle.dispose();
		return { _tag: 'Missing' };
	}
	const object: HeldObject = {
		call: (fn, ...args) =>
			io(async () => {
				const source = `(node, args) => (${fn})(node, ...args)`;
				// EDGE_CASE: Playwright calls a handle program only when given a function, and sends its `toString`.
				const program = Object.assign(() => undefined, { toString: () => source });
				return (await handle.evaluate<JsonValue | undefined, unknown>(program, args)) ?? null;
			}),
		setFiles: async (paths) => {
			// SAFETY: File box preflight passed, so the node is an element.
			const element = handle as ElementHandle;
			return (await io(() => element.setInputFiles([...paths]))).mapError(uncertain);
		},
		release: () => io(() => handle.dispose())
	};
	return { _tag: 'Held', object };
}

function frameRealm(page: Page, frame: Frame): FrameRealm {
	return {
		detached: () => frame.isDetached() || page.isClosed(),
		evaluate: (source) => io(async () => (await frame.evaluate<JsonValue | undefined>(source)) ?? null),
		retain: (source) => io(async () => retained(await frame.evaluateHandle(source)))
	};
}

export function documentMutations(
	tab: Tab,
	gated: DocumentRead,
	authority: MutationAuthority,
	capabilities: DriverCapabilities,
	lease: LeaseIdentity,
	input: ReturnType<typeof inputOwner>,
	scope: CleanupStack
) {
	const { page, cdp } = tab;
	const generation = tab.generation();
	const { ready, instrumentation } = authority;
	const port: DocumentPort = {
		read: gated,
		frames() {
			const [, ...children] = page.frames();
			const realms: [FrameRealm, ...FrameRealm[]] = [frameRealm(page, page.mainFrame())];
			for (const frame of children) {
				if (!frame.isDetached()) {
					realms.push(frameRealm(page, frame));
				}
			}
			return realms;
		},
		select: (selector) =>
			io(async () => {
				const handle = await page.locator(selector).elementHandle({ timeout: 500 });
				return handle === null ? { _tag: 'Missing' } : retained(handle);
			}),
		admit: (target, cancel) =>
			instrumentation
				.andThen(() => checkCancel(cancel, 'Write'))
				.andThen(ready)
				.andThen(() =>
					target.document.generation === generation ? Result.ok() : Result.err(pageChangedError())
				),
		ready,
		witness() {
			const realm = tab.realm();
			return () => (tab.realm() === realm ? 'Current' : 'Replaced');
		},
		activationToken: () => tab.activationToken(),
		register: (source, resources) =>
			io(async () => {
				const session = await page.context().newCDPSession(page);
				resources.defer('detach activation registration session', () => io(() => session.detach()));
				await session.send('Page.enable');
				await session.send('Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true });
			})
	};
	const send = sessionSend(cdp);
	const writePage: WritePage = {
		send,
		browser: send,
		target: {},
		url: () => tab.publication.get().url,
		travel: { tab: travelTab(tab, send), read: gated },
		arrival: authority.arrival,
		tab: authority.tab,
		resize: (viewport) =>
			io(async () => {
				await page.setViewportSize(viewport);
				tab.resize(viewport);
			}),
		media: (options) =>
			io(async () => {
				await page.emulateMedia(options);
				tab.confirmMediaChange();
			}),
		restoreSite: ({ origin, cookies, localStorage }, cleanup) =>
			io(async () => {
				const context = page.context();
				await context.addCookies([...cookies]);
				if (origin._tag !== 'Origin' || localStorage.length === 0) {
					return;
				}
				const privatePage = await context.newPage();
				cleanup.defer('close private site state page', () => io(() => privatePage.close()));
				await privatePage.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '' }));
				await privatePage.goto(origin.url, { waitUntil: 'domcontentloaded' });
				await privatePage.evaluate(
					`(${RENDERER_HELPERS_SOURCE.restoreLocalStorage})(${JSON.stringify(localStorage)})`
				);
			})
	};
	return documentWrites(port, writePage, input, capabilities, lease, scope);
}
