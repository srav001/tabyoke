import { Result } from 'better-result';
import type { CDPSession } from 'playwright-core';

import { consumeEvent } from '../cdp/protocol.ts';
import type { CleanupStack } from '../core/cleanup.ts';
import { io, listen } from '../core/driver-support.ts';
import { UnsupportedCapabilityError } from '../core/errors.ts';
import type { RefusedError } from '../core/errors.ts';
import type { JsonRecord } from '../core/format.ts';
import { reportPrivateOperationFailure } from '../core/privacy.ts';

export function unsupported(capability: string, message: string) {
	return new UnsupportedCapabilityError({ capability, message });
}

interface ProtocolEvents {
	on(name: string, listener: (params: JsonRecord) => void): object;
	off(name: string, listener: (params: JsonRecord) => void): object;
}

export function protocolEvents(cdp: CDPSession): ProtocolEvents {
	// SAFETY: Playwright (1.50 too) forwards any raw Chromium event, and each carries parameters.
	return cdp as ProtocolEvents;
}

export function listenProtocol<A>(
	stack: CleanupStack,
	cdp: CDPSession,
	method: string,
	decode: (params: JsonRecord) => Result<A, RefusedError>,
	receive: (value: A) => void
) {
	listen(stack, protocolEvents(cdp), method, (params: JsonRecord) =>
		consumeEvent(method, decode(params).map(receive))
	);
}

export type Instrumentation = { readonly _tag: 'OwnedDocument' } | { readonly _tag: 'BorrowedDocument' };

export function requireInstrumentation(mode: Instrumentation) {
	return mode._tag === 'OwnedDocument'
		? Result.ok()
		: Result.err(
				unsupported(
					'borrowed-page-mutating-init',
					'This operation requires browser instrumentation. Supply a Chromium Browser or BrowserContext instead.'
				)
			);
}

// EDGE_CASE: Detaching a session whose target went first answers with one of these.
const RELEASED_SESSION = /Target page, context or browser has been closed|No session with given id/;

// EDGE_CASE: A detach waits behind a pending navigation, or forever on a crash, so it is not awaited.
export function detachSession(cdp: CDPSession) {
	void io(() => cdp.detach()).then((detached) => {
		if (detached.isErr() && !RELEASED_SESSION.test(detached.error.message)) {
			reportPrivateOperationFailure('detach browser session');
		}
	});
	return Result.ok();
}
