import { expect, onTestFinished, test } from 'vite-plus/test';

import { BROWSER_TOOL_IDS } from '../../src/core/constants.ts';
import { hostRuntimeCheck } from '../../src/core/script-runner.ts';
import { resolveSessionPlan } from '../../src/core/session-plan.ts';
import { createSession } from '../../src/session.ts';
import { HEADLESS_SHELL } from '../fixtures/browser.ts';

test('a session starts no runtime process until its first browser_script call', async () => {
	const options = {
		source: {
			_tag: 'Connection',
			config: {
				_tag: 'Launch',
				executablePath: HEADLESS_SHELL,
				args: ['--user-data-dir={profileDir}'],
				initialDisplay: 'Headless',
				headless: { flag: '--headless', args: [] },
				profile: { _tag: 'Temporary' },
				startupTimeoutMs: 20_000,
				viewport: { width: 800, height: 600 }
			}
		}
	} as const;
	const planned = (await resolveSessionPlan(options)).unwrap();
	const session = (await createSession(options)).unwrap();
	onTestFinished(async () => {
		(await session.close()).unwrap();
	});
	expect(planned.tools.map((tool) => tool.name)).toContain(BROWSER_TOOL_IDS.script);
	expect(session.plan.signature).toBe(planned.signature);
	expect(hostRuntimeCheck.current()).toEqual({ _tag: 'Unverified' });
	for (let call = 0; call < 2; call++) {
		const reply = await session.script({ code: 'return 7;', screenshot: 'none' }, { sessionId: 'agent' });
		expect(reply.unwrap().output).toContain('7');
	}
	expect(hostRuntimeCheck.current()).toMatchObject({ _tag: 'Settled', runtime: session.policy.scriptRuntime });
});
