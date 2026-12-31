import { loadConfig } from '../../src/core/config.ts';
import type { SessionSource } from '../../src/core/session-plan.ts';
import { HEADLESS_SHELL } from '../fixtures/browser.ts';
import { viewport } from './gate.ts';
import { withSession } from './session-binding.ts';
import type { ConformanceSession } from './session-binding.ts';

async function connectionFor(executableOrConfig: string | undefined): Promise<SessionSource> {
	if (executableOrConfig?.endsWith('.json')) {
		const { connection } = (await loadConfig({ path: executableOrConfig })).unwrap();
		if (connection._tag !== 'Launch') {
			throw new Error(`${executableOrConfig}: conformance needs a Launch connection.`);
		}
		return { _tag: 'Connection', config: { ...connection, viewport }, cursorPacing: 'None' };
	}
	return {
		_tag: 'Connection',
		config: {
			_tag: 'Launch',
			executablePath: executableOrConfig ?? HEADLESS_SHELL,
			args: ['--user-data-dir={profileDir}'],
			initialDisplay: 'Headless',
			headless: { flag: '--headless', args: [] },
			profile: { _tag: 'Temporary' },
			startupTimeoutMs: 20_000,
			viewport
		},
		cursorPacing: 'None'
	};
}

export async function withCdp<A>(
	executableOrConfig: string | undefined,
	run: (session: ConformanceSession) => Promise<A>
): Promise<A> {
	const source = await connectionFor(executableOrConfig);
	return run((plan, fixture) => withSession(() => source, plan, fixture));
}
