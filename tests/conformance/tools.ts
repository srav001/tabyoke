import assert from 'node:assert/strict';

import type { CommandOptions, ScenarioTools } from './registry.ts';
import { APP_ORIGIN, RefTracker } from './scenarios.ts';

type Command = ScenarioTools['command'];

export function navigate(command: Command, path: string, origin = APP_ORIGIN) {
	return command('act', { steps: [{ action: 'navigate', url: origin + path }] });
}

export async function navigateTracked(command: Command, path: string, origin?: string) {
	const refs = new RefTracker();
	refs.update(await navigate(command, path, origin));
	return refs;
}

export function click(command: Command, ref: string, options?: CommandOptions) {
	return command('act', { steps: [{ action: 'click', ref }] }, options);
}

export async function slowNavigation(command: Command) {
	const refs = await navigateTracked(command, '/slow-nav-start');
	const reply = await click(command, refs.require({ name: 'Go slow destination' }));
	const elapsed = Math.round(reply.browserMs);
	assert(
		reply.output.includes('SLOW_NAV_OK_3600'),
		`Did not wait for slow destination (${elapsed}ms): ${reply.output}`
	);
	return elapsed;
}
