import { Result } from 'better-result';

import { consumeEvent, decodeScreencastFrame } from '../cdp/protocol.ts';
import type { CastPage, CastSession } from '../cdp/screencast.ts';
import type { JsonRecord } from '../core/format.ts';
import { protocolEvents } from './boundary.ts';
import { sessionSend } from './input.ts';
import type { Tab } from './tab.ts';

const PENDING_PAINT = {
	expression: 'new Promise((done) => requestAnimationFrame(() => done(0)))',
	awaitPromise: true
};

// EDGE_CASE: A session detach waits on a held renderer, so a cast uses the tab's session.
export function castPage(tab: Tab): CastPage {
	const { page, cdp } = tab;
	const send = sessionSend(cdp);
	const session: CastSession = {
		async send(method, params) {
			const sent = (await send(method, params)).map(() => {});
			// EDGE_CASE: A closed page already ended the cast; a failed stop would block every later cast.
			return sent.isErr() && method === 'Page.stopScreencast' && page.isClosed() ? Result.ok() : sent;
		},
		subscribeFrames(listener) {
			const events = protocolEvents(cdp);
			function received(params: JsonRecord) {
				consumeEvent('Page.screencastFrame', decodeScreencastFrame(params).map(listener));
			}
			events.on('Page.screencastFrame', received);
			return () => {
				events.off('Page.screencastFrame', received);
			};
		},
		detach: () => Promise.resolve(Result.ok())
	};
	return {
		openSession: () => Promise.resolve(Result.ok(session)),
		publication() {
			const { url, framePublication } = tab.publication.get();
			return { generation: tab.generation(), url, framePublication, framePublishedAt: tab.publishedAt() };
		},
		async paint() {
			return (await send('Runtime.evaluate', PENDING_PAINT)).map(() => {});
		}
	};
}
