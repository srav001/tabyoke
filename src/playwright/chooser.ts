import type { ChooserHost, ChooserRoute } from '../cdp/input.ts';
import { listen } from '../core/driver-support.ts';
import type { UploadTransport } from '../core/driver.ts';
import { protocolEvents } from './boundary.ts';
import { sessionSend } from './input.ts';
import type { FrameRoute, Tab } from './tab.ts';

function chooserRoute(route: FrameRoute): ChooserRoute {
	return {
		send: sessionSend(route.cdp),
		isOpen: () => route.state() === 'Open',
		detached: route.detached,
		onFileChooser(listener) {
			listen(route.lifetime, protocolEvents(route.cdp), 'Page.fileChooserOpened', listener);
		}
	};
}

export function chooserHost(tab: Tab, uploadTransport: UploadTransport): ChooserHost {
	return {
		subscribeRoutes: (listener) => tab.subscribeRoutes((route) => listener(chooserRoute(route))),
		visitRoutes: (visit) => tab.visitRoutes((route) => visit(chooserRoute(route))),
		generation: () => tab.generation(),
		uploadTransport,
		defer: (step, finalizer) => tab.stack.defer(step, finalizer)
	};
}
