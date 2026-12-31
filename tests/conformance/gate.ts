import assert from 'node:assert/strict';

import type { SessionCounters } from '../../src/core/session-machine.ts';
import type { SettleJournalRecord } from '../../src/core/settle.ts';
import { assertExactIds, assertOutcome, manifest, phasePlan } from './manifest.ts';
import { assertPushStateParity } from './oracle.ts';
import { referencePushstate } from './reference-pushstate.ts';
import { actionSteps, createRegistry } from './registry.ts';
import type { CallCapture, Execution, Fixture, Image, NativeFixture, PureExecution, PureFixture } from './registry.ts';
import { APP_ORIGIN, extractRefsBlock, parseRefsBlock } from './scenarios.ts';

const rows = phasePlan(manifest, 2, 'Playwright');
const phaseRows = new Set(rows);
const planned: Fixture[] = [];
for (const fixture of createRegistry(manifest).values()) {
	if (phaseRows.has(fixture.row)) {
		planned.push(fixture);
	}
}
const pushstateId = 'refs-delta/pushstate-6-turns';
export const maxSteps = 2048;
export const viewport = Object.freeze({ width: 1440, height: 900 });

type Profile = {
	readonly _tag: 'Shared' | 'Scoped';
	readonly startUrl: string;
	readonly defaultScreenshot: 'Auto' | 'None';
	readonly completion: 'QA' | 'Capture';
};

function group(name: 'Main' | 'Builder' | 'PushState' | 'AppNative', profile: Profile) {
	const lifetime = name === 'PushState' ? 'Main' : name;
	const fixtures = planned.filter(
		(fixture): fixture is NativeFixture =>
			fixture.lifetime === lifetime && (name !== 'PushState' || fixture.id === pushstateId)
	);
	return Object.freeze({ name, profile: Object.freeze(profile), fixtures: Object.freeze(fixtures) });
}

const main: Profile = { _tag: 'Shared', startUrl: APP_ORIGIN + '/nav', defaultScreenshot: 'Auto', completion: 'QA' };
export const gatePlan = Object.freeze([
	group('Main', main),
	group('Builder', {
		_tag: 'Scoped',
		startUrl: APP_ORIGIN + '/text-only-prices',
		defaultScreenshot: 'None',
		completion: 'QA'
	}),
	group('PushState', main),
	group('AppNative', {
		_tag: 'Shared',
		startUrl: APP_ORIGIN + '/login',
		defaultScreenshot: 'None',
		completion: 'Capture'
	}),
	Object.freeze({
		name: 'Pure' as const,
		fixtures: Object.freeze(planned.filter((fixture): fixture is PureFixture => fixture.lifetime === 'Pure'))
	})
] as const);
assertExactIds(
	rows.map(({ id }) => id),
	gatePlan.flatMap(({ name, fixtures }) => (name === 'PushState' ? [] : fixtures.map(({ row }) => row.id)))
);
export type BrowserPlan = ReturnType<typeof group>;

type Setup =
	| { readonly _tag: 'Unactivated' }
	| {
			readonly _tag: 'Activated';
			readonly visited: string;
			readonly output: string;
			readonly url: string;
			readonly image: Image;
			readonly release: 'Released';
			readonly settle: readonly SettleJournalRecord[];
	  };

export interface SessionCapture {
	readonly name: BrowserPlan['name'];
	readonly accounting: { readonly _tag: 'Shared' | 'Scoped'; readonly maxSteps: number };
	readonly defaultScreenshot: Profile['defaultScreenshot'];
	readonly setup: Setup;
	readonly initial: SessionCounters;
	readonly executions: readonly Execution[];
}

export interface GateReport {
	readonly captures: readonly (
		| SessionCapture
		| { readonly name: 'Pure'; readonly executions: readonly PureExecution[] }
	)[];
}

function assertSetup({ name, profile }: BrowserPlan, capture: SessionCapture) {
	assert.equal(capture.name, name, 'Wrong capture lifetime');
	assert.deepEqual(capture.accounting, { _tag: profile._tag, maxSteps }, 'Wrong accounting profile');
	assert.equal(capture.defaultScreenshot, profile.defaultScreenshot, 'Wrong default screenshot profile');
	const { setup } = capture;
	if (profile._tag === 'Scoped') {
		assert.deepEqual(setup, { _tag: 'Unactivated' }, 'Builder must not visit or activate during setup');
		assert.deepEqual(
			capture.initial,
			{ steps: 0, observations: 0, actions: 0, snapshots: 0 },
			'Wrong Builder setup counters'
		);
		return;
	}
	assert.equal(setup._tag, 'Activated', 'Missing activation');
	assert(typeof setup.visited === 'string' && setup.visited.trim(), 'Missing setup visit output');
	assert.equal(new URL(setup.visited, profile.startUrl).href, profile.startUrl, 'Wrong setup visit URL');
	assert(typeof setup.output === 'string' && setup.output.trim(), 'Missing activation output');
	assert.equal(setup.url, profile.startUrl, 'Wrong activation URL');
	assert(setup.image._tag === 'Image' && setup.image.bytes > 0, 'Missing activation image');
	assert.deepEqual(setup.image.dimensions, viewport, 'Wrong activation image dimensions');
	assert.equal(setup.release, 'Released', 'Missing release');
	assert(Array.isArray(setup.settle), 'Missing setup journal');
	assert.deepEqual(
		capture.initial,
		{ steps: 1, observations: 1, actions: 0, snapshots: 0 },
		'Wrong activation counters'
	);
}

function assertAccounting(call: CallCapture, prior: SessionCounters, remainingPromptActions: number) {
	const { counters, expectation, journal } = call;
	assert(counters && Object.keys(counters).length === 4, 'Missing command counters');
	for (const key of ['steps', 'actions', 'observations', 'snapshots'] as const) {
		assert(
			Number.isSafeInteger(counters[key]) && counters[key] >= prior[key],
			'Invalid counter progression: ' + key
		);
	}
	const steps = counters.steps - prior.steps;
	const actions = counters.actions - prior.actions;
	const observations = counters.observations - prior.observations;
	assert.equal(counters.snapshots, prior.snapshots, 'Unexpected snapshot counter change');
	assert(steps <= maxSteps, 'Invalid step counter change');
	switch (expectation._tag) {
		case 'Complete':
		case 'TurnEnded':
			assert(steps + actions + observations === 0, 'Unexecuted or completion operation changed counters');
			return 0;
		case 'Read':
			assert(
				steps === 1 &&
					actions === 0 &&
					observations === Number(expectation.event === 'observe' || expectation.event === 'find'),
				'Wrong read counters'
			);
			return 0;
		case 'Script':
		case 'Reported':
			if (call.tool === 'script') {
				const script = journal.find(({ type }) => type === 'script');
				assert(
					script && script.details.calls === steps && steps > 0 && observations === 1,
					'Wrong script counters'
				);
				const charges = journal.reduce(
					(count, { type, details }) =>
						count +
						(Object.hasOwn(details, 'actionCount') ||
						type === 'user_prompt_accept' ||
						type === 'user_prompt_dismiss'
							? 1
							: 0),
					0
				);
				assert.equal(actions, charges, 'Wrong script action counter');
				return 0;
			}
			assert(steps === 1 && actions === 0 && observations === 1, 'Wrong reported action counters');
			return 0;
		case 'Refused':
			assert(steps === 1 && actions === 0 && observations === 0, 'Wrong refusal counters');
			return 0;
		case 'Prompt':
			assert(steps === 1 && actions <= 1 && observations === 0, 'Wrong prompt counters');
			return 2 - actions;
		case 'Actions': {
			const requested = actionSteps(call.rawInput);
			const acted = requested.reduce((count, { action }) => count + (action !== 'dialog' ? 1 : 0), 0);
			const expectedActions = acted + (requested.length > acted ? remainingPromptActions : 0);
			assert(steps === acted && observations === 1 && actions === expectedActions, 'Wrong action counters');
			return 0;
		}
	}
}

async function assertExecution(fixture: NativeFixture, execution: Execution, initial: SessionCounters) {
	const { calls } = execution;
	assert(calls.length > 0, 'Missing command captures');
	let index = 0;
	const replay = await fixture.run({
		async resetFixture() {},
		async dispatch(tool, rawInput) {
			const call = calls[index++];
			assert(call, `Missing command capture #${index}`);
			assert.equal(call.tool, tool, 'Wrong command tool');
			assert.deepEqual(call.rawInput, rawInput, 'Wrong command input');
			assert(Number.isFinite(call.browserMs) && call.browserMs >= 0, 'Missing monotonic command timing');
			assert(
				[call.settle, call.journal, call.fixtureEvents, call.resolverCalls].every(Array.isArray),
				'Missing command evidence'
			);
			return call;
		}
	});
	assertOutcome(fixture.row, replay.outcome);
	assert.deepEqual(replay, execution, 'Fixture evidence or verdict does not match its captures');
	let counters = initial;
	let promptActions = 0;
	for (const call of calls) {
		promptActions = assertAccounting(call, counters, promptActions);
		counters = call.counters;
	}
	assert.equal(promptActions, 0, 'Unanswered fixture prompt');
}

function assertParity(calls: readonly CallCapture[]) {
	assertPushStateParity(
		referencePushstate,
		calls.map(({ tool, rawInput, observed }) => {
			assert(observed._tag === 'Success' && observed.reply._tag === 'Done', 'Missing PushState reply');
			const { reply } = observed;
			const refs = extractRefsBlock(reply);
			const publication = parseRefsBlock(refs);
			const epoch = publication._tag === 'Full' || publication._tag === 'Delta' ? publication.epoch : null;
			return { tool, input: rawInput, reply: reply.output, refs, url: reply.url, epoch };
		})
	);
}

function orderedExecutions<F extends NativeFixture | PureFixture, E extends PureExecution>(
	{ name, fixtures }: { readonly name: string; readonly fixtures: readonly F[] },
	executions: readonly E[]
) {
	assert(Array.isArray(executions) && executions.length === fixtures.length, 'Wrong execution count for ' + name);
	return fixtures.map((fixture, i) => {
		const execution: E | undefined = executions[i];
		assert(execution && execution.outcome.id === fixture.row.id, 'Wrong ordered execution: ' + fixture.row.id);
		return { fixture, execution };
	});
}

export async function evaluateGate(report: GateReport) {
	assert(Array.isArray(report.captures), 'Missing gate captures');
	assert.equal(report.captures.length, gatePlan.length, 'Wrong gate capture count');
	const failures: { id: string; cause: string }[] = [];

	async function judge(id: string, verify: () => Promise<void>) {
		try {
			await verify();
		} catch (error) {
			const cause = error instanceof Error ? error.message : String(error);
			if (!failures.some((failure) => failure.id === id)) {
				failures.push({ id, cause });
			}
		}
	}

	for (const [i, group] of gatePlan.entries()) {
		const capture: GateReport['captures'][number] | undefined = report.captures[i];
		if (group.name === 'Pure') {
			assert(capture && capture.name === 'Pure', 'Wrong ordered capture: Pure');
			for (const { fixture, execution } of orderedExecutions(group, capture.executions)) {
				await judge(fixture.row.id, async () => {
					assertOutcome(fixture.row, execution.outcome);
					assert.deepEqual(execution, await fixture.run(), 'Pure assertion evidence does not match');
				});
			}
		} else {
			assert(
				capture && capture.name !== 'Pure' && capture.name === group.name,
				'Wrong ordered capture: ' + group.name
			);
			assertSetup(group, capture);
			let counters = capture.initial;
			for (const { fixture, execution } of orderedExecutions(group, capture.executions)) {
				assert(Array.isArray(execution.calls), 'Missing command captures: ' + fixture.row.id);
				await judge(fixture.row.id, async () => {
					assertOutcome(fixture.row, execution.outcome);
					await assertExecution(fixture, execution, counters);
					if (group.name === 'PushState') {
						assertParity(execution.calls);
					}
				});
				counters = execution.calls.reduce((_, call) => call.counters, counters);
			}
		}
	}
	return { total: rows.length, passed: rows.length - failures.length, failures };
}
