import type { CDPSession } from 'playwright-core';

import { inputOwner as cdpInputOwner } from '../cdp/input.ts';
import type { CursorStep, Send } from '../cdp/input.ts';
import { decodeReply } from '../cdp/protocol.ts';
import type { AgentOverlayPolicy, CursorPacing } from '../core/config.ts';
import { io } from '../core/driver-support.ts';
import type { JsonRecord, JsonValue } from '../core/format.ts';
import type { Tab } from './tab.ts';

export function sessionSend(cdp: CDPSession): Send {
	// SAFETY: Playwright forwards any protocol method with JSON parameters and returns the JSON reply.
	const send = cdp.send.bind(cdp) as (method: string, params: JsonRecord) => Promise<JsonValue>;
	return async (method, params) => (await io(() => send(method, params))).andThen(decodeReply);
}

export function inputOwner(
	tab: Tab,
	pacing: CursorPacing,
	overlay: AgentOverlayPolicy,
	cursor: (step: CursorStep) => void
) {
	return cdpInputOwner(
		{
			send: sessionSend(tab.cdp),
			platform: process.platform,
			generation: () => tab.generation(),
			viewport: () => tab.publication.get().viewport,
			// EDGE_CASE: Playwright's own mouse emulates HTML5 drag and drop.
			drag: {
				_tag: 'Device',
				device: {
					down: () => io(() => tab.page.mouse.down()),
					move: (at) => io(() => tab.page.mouse.move(at.x, at.y)),
					up: () => io(() => tab.page.mouse.up())
				}
			}
		},
		pacing,
		overlay,
		cursor
	);
}
