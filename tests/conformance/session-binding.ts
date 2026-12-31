import assert from 'node:assert/strict';
import { join } from 'node:path';

import { Result } from 'better-result';

import type { CompletionContractInput, PrepareEvidenceInput, SecretContext } from '../../src/core/config.ts';
import { BROWSER_TOOL_IDS } from '../../src/core/constants.ts';
import type { AppTargetHost } from '../../src/core/control.ts';
import { errorMessage, refusedError } from '../../src/core/errors.ts';
import type { BrowserError } from '../../src/core/errors.ts';
import type { JsonValue } from '../../src/core/format.ts';
import { coordinatesFor } from '../../src/core/format.ts';
import { presence } from '../../src/core/guards.ts';
import type { JournalEvent } from '../../src/core/privacy.ts';
import type { SessionOptions, SessionSource } from '../../src/core/session-plan.ts';
import type { SettleBlocker, SettleJournalRecord } from '../../src/core/settle.ts';
import { createSession } from '../../src/index.ts';
import type { FixtureServer } from './fixture-lifetime.ts';
import { maxSteps } from './gate.ts';
import type { BrowserPlan, SessionCapture } from './gate.ts';
import { captureImage, captureResult } from './registry.ts';
import type { Execution, ScenarioContext } from './registry.ts';
import { APP_ORIGIN } from './scenarios.ts';

const uploads = new Map([
	['fixtures/manifest.csv', { name: 'manifest.csv', mimeType: 'text/csv' }],
	['fixtures/vendor-note.txt', { name: 'vendor-note.txt', mimeType: 'text/plain' }]
]);

async function validate(rawPath: string) {
	const upload = presence(uploads, rawPath);
	return upload._tag === 'Present'
		? Result.ok({ path: join(import.meta.dirname, rawPath), ...upload.value })
		: Result.err(refusedError('Not a conformance upload fixture.'));
}

const APP_START = APP_ORIGIN + '/login';
const APP_TARGET = {
	_tag: 'AppTarget',
	target: {
		_tag: 'Stable',
		spec: { epoch: 1, app: 1, address: APP_START, upstream: APP_ORIGIN, publicOrigin: APP_ORIGIN }
	},
	sourceRevision: 0,
	refreshFloor: 0
} as const;
const appTarget: AppTargetHost = {
	current() {
		return APP_TARGET;
	},
	subscribe(listener) {
		listener(APP_TARGET);
		return () => {};
	},
	async retarget() {
		return Result.err(refusedError('The app fixture has a fixed app target.'));
	},
	publicUrl: String,
	publicText: String
};

const web = { credentials: { _tag: 'Disabled' } } as const;

function completionContract(kind: 'QA' | 'Capture'): CompletionContractInput {
	const statuses =
		kind === 'Capture' ? (['captured', 'blocked'] as const) : (['passed', 'failed', 'blocked'] as const);
	return {
		toolId: kind === 'Capture' ? 'capture_submit_result' : 'qa_submit_result',
		statuses,
		observationRequiredStatuses: statuses.slice(0, -1),
		passingEvidenceStatuses: [],
		recordingSkippedStatuses: statuses,
		snapshots: 'Disabled',
		account: 'Disabled',
		unopened: 'Disabled',
		summaryMaxLength: 2000,
		evidenceIo: { _tag: 'None' },
		settlement: { operationMs: 5000, retirementMs: 5000 },
		async prepareEvidence(input) {
			return Result.ok({ tokenId: input.callId, payload: input });
		},
		async publishEvidence(token) {
			// SAFETY: prepareEvidence is the only token producer.
			const payload = token.payload as PrepareEvidenceInput;
			return Result.ok({
				output: 'Browser-use result submitted.\n' + coordinatesFor(payload.imageSize),
				url: payload.url,
				screenshotBytes: payload.screenshotBytes
			});
		}
	};
}

function settleRecords(journal: readonly Pick<JournalEvent, 'type' | 'details'>[]) {
	const records: SettleJournalRecord[] = [];
	for (const { type, details } of journal) {
		if (type !== 'settle') {
			continue;
		}
		const { ms, limit, blocker, inflight } = details;
		assert(
			typeof ms === 'number' &&
				Number.isFinite(ms) &&
				ms >= 0 &&
				typeof limit === 'number' &&
				Number.isFinite(limit) &&
				limit > 0 &&
				typeof inflight === 'number' &&
				Number.isSafeInteger(inflight) &&
				inflight >= 0 &&
				isSettleBlocker(blocker),
			'Invalid settle journal record'
		);
		records.push({ ms, limit, blocker, inflight });
	}
	return records;
}

const settleBlockers = {
	none: true,
	document: true,
	requests: true,
	DOM: true,
	'revision or DOM': true,
	aborted: true,
	displaced: true
} satisfies Record<SettleBlocker, true>;

function isSettleBlocker(value: JsonValue | undefined): value is SettleBlocker {
	return typeof value === 'string' && Object.hasOwn(settleBlockers, value);
}

function requireResult<A>(result: Result<A, BrowserError>, operation: string): A {
	if (result.isErr()) {
		throw new Error(`${operation}: ${result.error._tag}: ${errorMessage(result.error)}`, { cause: result.error });
	}
	return result.value;
}

export type ConformanceSession = (plan: BrowserPlan, fixture: FixtureServer) => Promise<SessionCapture>;

export async function withSession(
	source: () => SessionSource,
	{ name, profile, fixtures }: BrowserPlan,
	fixture: FixtureServer
): Promise<SessionCapture> {
	const resolverCalls: SecretContext[] = [];
	const access: Pick<SessionOptions, 'credentials' | 'appTarget'> =
		name === 'AppNative' ? { credentials: { _tag: 'Host', resolveSecret }, appTarget } : web;

	async function resolveSecret(ctx: SecretContext) {
		resolverCalls.push(ctx);
		if (ctx.origin !== APP_ORIGIN) {
			return Result.err(refusedError('Conformance credentials are fenced to the fixture app origin.'));
		}
		switch (ctx.secret) {
			case 'username':
				return Result.ok('alice@app.test');
			case 'password':
				return Result.ok('AppSecret#99');
			default:
				return Result.err(refusedError('No conformance credential for that field.'));
		}
	}

	const contract = completionContract(profile.completion);
	const session = 'sim-' + name.toLowerCase();
	const turn = { order: 1, session };
	const accounting = { _tag: profile._tag, maxSteps };
	const options: SessionOptions = {
		source: source(),
		view: { _tag: 'Standalone' },
		defaultScreenshot: profile.defaultScreenshot,
		scripting: 'Enabled',
		askUser: 'Disabled',
		accounting,
		uploads: { _tag: 'Host', validate },
		...access,
		completion: { _tag: 'Enabled', contract }
	};
	const sdk = requireResult(await createSession(options), `${name} createSession`);
	const events: Pick<JournalEvent, 'type' | 'details'>[] = [];
	const unsubscribe = sdk.subscribeJournal(({ type, details }) => {
		events.push({ type, details });
	});
	const executions: Execution[] = [];
	let serial = 0;
	const ctx: ScenarioContext = {
		resetFixture: () => fixture.resetFixture(),
		async dispatch(tool, rawInput) {
			const toolId = tool === 'complete' ? contract.toolId : BROWSER_TOOL_IDS[tool];
			const offset = resolverCalls.length;
			const start = performance.now();
			const result = await sdk.dispatch(toolId, rawInput, { sessionId: session, callId: `c-${++serial}` });
			const browserMs = performance.now() - start;
			const journal = events.splice(0);
			return {
				observed: captureResult(result),
				browserMs,
				counters: sdk.counters(),
				settle: settleRecords(journal),
				journal,
				fixtureEvents: await fixture.getEvents(),
				resolverCalls: resolverCalls.slice(offset)
			};
		}
	};
	try {
		const setup = profile._tag === 'Scoped' ? ({ _tag: 'Unactivated' } as const) : await activate();
		const base = {
			name,
			accounting,
			defaultScreenshot: profile.defaultScreenshot,
			initial: sdk.counters(),
			executions
		};
		for (const scenario of fixtures) {
			executions.push(await scenario.run(ctx));
		}
		if (setup._tag === 'Unactivated') {
			return { ...base, setup };
		}
		const release = requireResult(await sdk.host.drive({ _tag: 'Release', turn }), `${name} release`);
		assert.equal(release._tag, 'Released');
		return { ...base, setup: { ...setup, release: 'Released' } };

		async function activate() {
			const visited = requireResult(
				await sdk.host.visit({ _tag: 'Explicit', url: profile.startUrl }),
				`${name} visit`
			);
			const activation = requireResult(
				await sdk.host.drive({ _tag: 'Activate', turn, attribution: { _tag: 'Shared' } }),
				`${name} activate`
			);
			assert.equal(activation._tag, 'Activated', `${name} did not activate`);
			const settle = settleRecords(events.splice(0));
			const { screenshot, ...reply } = activation;
			return { ...reply, visited, settle, image: captureImage(screenshot) };
		}
	} finally {
		unsubscribe();
		requireResult(await sdk.close('conformance finished'), `${name} close`);
	}
}
