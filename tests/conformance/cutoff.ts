import assert from 'node:assert/strict';

import type { ScenarioReply } from './registry.ts';

export function requireCutoff(reply: ScenarioReply, marker: string, paths: readonly string[], upperMs: number) {
	assert(reply.output.includes(marker), 'No successful click evidence: ' + reply.output);
	for (const path of paths) {
		assert(
			reply.fixtureEvents.some(({ event, data }) => event === 'request-started' && data.path === path),
			'No request activity for ' + path
		);
	}
	const { browserMs, settle } = reply;
	const [record] = settle;
	assert(
		record &&
			settle.length === 1 &&
			record.blocker === 'none' &&
			record.inflight === 0 &&
			record.ms >= 2500 &&
			record.ms < 2920 &&
			record.ms < record.limit &&
			record.ms <= browserMs &&
			browserMs < upperMs,
		`Expected ~2.5s long-poll cutoff, got ${browserMs}ms with settle ${JSON.stringify(settle)}`
	);
	return browserMs;
}
