import { playwrightDriverSource } from '../../src/playwright/index.ts';
import { launchFixtureChromium } from '../fixtures/playwright.ts';
import { viewport } from './gate.ts';
import { withSession } from './session-binding.ts';
import type { ConformanceSession } from './session-binding.ts';

export async function withPlaywright<A>(
	executablePath: string | undefined,
	run: (session: ConformanceSession) => Promise<A>
): Promise<A> {
	const browser = await launchFixtureChromium([], executablePath);
	function source() {
		return playwrightDriverSource({
			target: { _tag: 'Browser', browser, contextOptions: { viewport } },
			cursorPacing: 'None'
		});
	}
	try {
		return await run((plan, fixture) => withSession(source, plan, fixture));
	} finally {
		await browser.close();
	}
}
