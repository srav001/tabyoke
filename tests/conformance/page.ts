import assert from 'node:assert/strict';

import { requireCutoff } from './cutoff.ts';
import type { Check } from './registry.ts';
import { click, navigateTracked, slowNavigation } from './tools.ts';

export function definePage(check: Check): void {
	check('bug7-pagemode-streamed-longpoll', async ({ command }) => {
		const t = await navigateTracked(command, '/page-stream');
		const btnRef = t.require({ name: 'Start stream' });
		const reply = await click(command, btnRef);
		const elapsed = requireCutoff(reply, 'STREAM_STARTED', ['/stream-6s'], 4500);
		return `reclassified 6s streamed body in ${Math.round(elapsed)}ms`;
	});

	check('bug8-pagemode-iframe-dialog', async ({ command }) => {
		const t = await navigateTracked(command, '/page-iframe-dialog');
		const btnRef = t.require({ name: 'Delete Inside Frame' });
		await click(command, btnRef, {
			expectation: { _tag: 'Prompt', type: 'confirm', message: 'Confirm iframe delete?' }
		});
		const r3 = await command('act', { steps: [{ action: 'dialog', decision: 'accept' }] });
		assert(r3.output.includes('IFRAME_CONFIRMED'), `Iframe dialog accept did not complete: ${r3.output}`);
		return 'same-origin iframe confirm() delegated to root and accepted';
	});

	check('bug15-pagemode-hidden-iframe', async ({ command }) => {
		const t = await navigateTracked(command, '/page-hidden-iframe');
		const emailRefs = t.list().filter((e) => e.name === 'Email');
		const [email] = emailRefs;
		assert(
			email && emailRefs.length === 1,
			`Expected 1 visible Email ref, got ${emailRefs.length}: ${JSON.stringify(emailRefs)}`
		);
		const r2 = await command('act', {
			steps: [{ action: 'fill', fields: [{ ref: email.ref, text: 'ok@test.dev' }], submit: true }]
		});
		assert(r2.output.includes('VISIBLE:ok@test.dev'), `Hidden iframe interfered with fill: ${r2.output}`);
		return 'hidden iframe excluded, visible form filled cleanly';
	});

	check('r2-b7-pagemode-slow-ttfb-click', async ({ command }) => {
		const elapsed = await slowNavigation(command);
		return `Page Mode settled on 3.6s slow destination in ${elapsed}ms`;
	});

	check('bug16-pagemode-iframe-dependent-form', async ({ command }) => {
		const t = await navigateTracked(command, '/page-iframe-dep');
		const cRef = t.require({ name: 'Country' });
		const sRef = t.require({ name: 'State' });
		const r2 = await command('act', {
			steps: [
				{
					action: 'fill',
					fields: [
						{ ref: cRef, text: 'Australia' },
						{ ref: sRef, text: 'Victoria' }
					]
				},
				{ action: 'click', ref: t.require({ name: 'Apply' }) }
			]
		});
		assert(r2.output.includes('DEP:AU/Victoria'), `Dependent iframe fill failed: ${r2.output}`);
		return 'child iframe fetch tracked through form fill (DEP:AU/Victoria)';
	});
}
