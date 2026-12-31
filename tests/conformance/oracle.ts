import assert from 'node:assert/strict';

import type { JsonRecord, JsonValue } from '../../src/core/format.ts';
import type { SessionCounters } from '../../src/core/session-machine.ts';
import type { SettleJournalRecord } from '../../src/core/settle.ts';
import type { Outcome } from './manifest.ts';

type None = { readonly _tag: 'None' };

type OracleCall = {
	readonly caseId: string;
	readonly callIndex: number;
	readonly rawInput: JsonValue;
	readonly decodedOperation: JsonValue;
	readonly semanticRejection: None | { readonly _tag: 'Rejection'; readonly code: string; readonly message: string };
	readonly result: 'Done' | 'Prompt' | 'Refused' | 'Stopped' | 'Failed';
	readonly output: string;
	readonly url: None | { readonly _tag: 'Url'; readonly value: string };
	readonly refs: None | { readonly _tag: 'Refs'; readonly text: string };
	readonly image: 'Image' | 'RequestedNone' | 'Unchanged' | 'NotApplicable';
	readonly dimensions: None | { readonly _tag: 'Measured'; readonly width: number; readonly height: number };
	readonly counters: SessionCounters;
	readonly fixtureEvents: readonly JsonRecord[];
	readonly finalState: JsonValue;
	readonly settle: readonly SettleJournalRecord[];
};

type CapturedReply = {
	readonly tool: string;
	readonly input: JsonValue;
	readonly reply: string;
	readonly refs: string;
	readonly url: string | undefined;
	readonly epoch: number | null;
};

type MeasuredOutcome = Outcome & {
	readonly turnCount: number;
	readonly settleCount: number;
	readonly settleBlockers: readonly string[];
	readonly calls: readonly JsonRecord[];
};

const historicalNonHtml = new Set(['shadow-ax/page/svg', 'shadow-ax/page/plain', 'shadow-ax/page/json']);
const historicalCall = ['tool', 'outputChars', 'refsChars', 'textChars', 'screenshotCount', 'jpegBytes', 'blockers'];
const closedShadow = ['hasText', 'buttonRefFound', 'clicked', 'noCrash'];
const historicalExtra: Readonly<Record<string, readonly string[]>> = {
	'text-first/prices-flow': ['surfacedCount', 'totalCheckpoints', 'missing'],
	'text-first/same-url-form-none': ['surfacedLiveStatus', 'zeroScreenshots'],
	'text-first/builder-completion-no-jpeg': ['accepted', 'preCompleteJpegs'],
	'settle/xhr-50': ['rendered'],
	'settle/spa-400': ['rendered'],
	'settle/click-nav-2200': ['onTarget', 'rendered', 'settledCleanly', 'blockers'],
	'settle/longpoll': ['rendered', 'blockers', 'cutOffCleanly'],
	'refs-delta/same-url-form-6-turns': [
		'turn1Chars',
		'turns2to6Chars',
		'deltaCompressionRatio',
		'stableIdSurvivalRate',
		'survived',
		'totalTurn1Refs',
		'earlierTurnRefClickPassed'
	],
	'refs-delta/pushstate-6-turns': ['turn1Chars', 'turns2to6Chars', 'deltaCompressionRatio', 'stableIdSurvivalRate'],
	'shadow-ax/native/closed-shadow': closedShadow,
	'shadow-ax/page/closed-shadow': closedShadow
};

function fields(value: object, keys: readonly string[], label: string) {
	const entries = new Map<string, unknown>(Object.entries(value));
	const picked: Record<string, unknown> = {};
	for (const key of keys) {
		const field = entries.get(key);
		assert(field !== undefined, `${label} missing ${key}`);
		picked[key] = field;
	}
	return picked;
}

export function recordedFields(row: MeasuredOutcome) {
	assert(Array.isArray(row.calls), row.id + ' missing measured calls');
	return {
		...fields(row, ['pass', 'turnCount', 'settleCount', 'settleBlockers'], row.id),
		...(historicalNonHtml.has(row.id) ? fields(row, ['detail'], row.id) : {}),
		extra: fields(row.extra ?? {}, historicalExtra[row.id] ?? [], row.id + '.extra'),
		calls: row.calls.map((call, index) => fields(call, historicalCall, `${row.id}.calls[${index}]`))
	};
}

export function assertRecordedCase(
	reference: { readonly cases: Readonly<Record<string, object>> },
	result: MeasuredOutcome
): void {
	assert(Object.hasOwn(reference.cases, result.id), 'No recorded reference scenario: ' + result.id);
	assert.deepStrictEqual(
		recordedFields(result),
		reference.cases[result.id],
		'Reference measured-field mismatch: ' + result.id
	);
}

const oracleFields = [
	'caseId',
	'callIndex',
	'rawInput',
	'decodedOperation',
	'semanticRejection',
	'result',
	'output',
	'url',
	'refs',
	'image',
	'dimensions',
	'counters',
	'fixtureEvents',
	'finalState',
	'settle'
] as const;
const isoTimestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const dispositions = ['Image', 'RequestedNone', 'Unchanged', 'NotApplicable'];

function requireTag(value: object, tag: string, stringFields: readonly string[], field: string) {
	const entries = new Map<string, unknown>(Object.entries(value));
	if (entries.get('_tag') === 'None') {
		return;
	}
	assert.equal(entries.get('_tag'), tag, 'Invalid ' + field + ' tag');
	for (const key of stringFields) {
		assert.equal(typeof entries.get(key), 'string', `Missing ${field}.${key}`);
	}
}

function normalizeCall(row: OracleCall) {
	fields(row, oracleFields, 'Full oracle call');
	assert(typeof row.caseId === 'string' && row.caseId.length, 'Invalid caseId');
	assert(Number.isInteger(row.callIndex) && row.callIndex >= 0, 'Invalid callIndex');
	assert(['Done', 'Prompt', 'Refused', 'Stopped', 'Failed'].includes(row.result), 'Invalid result');
	assert.equal(typeof row.output, 'string', 'Invalid output');
	requireTag(row.semanticRejection, 'Rejection', ['code', 'message'], 'semanticRejection');
	requireTag(row.url, 'Url', ['value'], 'url');
	requireTag(row.refs, 'Refs', ['text'], 'refs');
	for (const key of ['steps', 'observations', 'actions', 'snapshots'] as const) {
		assert(Number.isInteger(row.counters[key]) && row.counters[key] >= 0, 'Missing or invalid counter: ' + key);
	}
	assert(dispositions.includes(row.image), 'Missing explicit image disposition');
	assert(
		row.image === 'Image' ? row.dimensions._tag === 'Measured' : row.dimensions._tag === 'None',
		'Missing or mismatched screenshot dimensions'
	);
	if (row.dimensions._tag === 'Measured') {
		for (const key of ['width', 'height'] as const) {
			assert(Number.isInteger(row.dimensions[key]) && row.dimensions[key] > 0, 'Invalid image ' + key);
		}
	}
	return {
		...row,
		settle: row.settle.map(({ ms, ...rest }) => {
			fields(rest, ['limit', 'blocker', 'inflight'], 'Settle record');
			assert(Number.isFinite(ms) && ms >= 0, 'Missing measured settle duration');
			return rest;
		}),
		fixtureEvents: row.fixtureEvents.map((event) =>
			typeof event.at === 'string' && isoTimestamp.test(event.at) ? { ...event, at: '<timestamp>' } : event
		)
	};
}

export function assertFullTrace(
	reference: readonly OracleCall[],
	actual: readonly OracleCall[],
	coverage: readonly { id: string; callCount: number }[]
): void {
	assert(Array.isArray(coverage) && coverage.length > 0, 'Expected full trace coverage is required');
	const remaining = new Map<string, { callCount: number; nextIndex: number }>();
	let total = 0;
	for (const { id, callCount } of coverage) {
		assert(!remaining.has(id), 'Duplicate expected trace coverage: ' + id);
		assert(Number.isInteger(callCount) && callCount > 0, 'Invalid expected call count: ' + id);
		remaining.set(id, { callCount, nextIndex: 0 });
		total += callCount;
	}
	assert.equal(reference.length, total, 'Reference trace coverage differs from expected call count');
	assert.equal(actual.length, total, 'Candidate trace coverage differs from expected call count');
	for (const [index, call] of reference.entries()) {
		const candidate = actual[index];
		assert(candidate, 'Missing candidate call');
		const expected = normalizeCall(call);
		const observed = normalizeCall(candidate);
		const progress = remaining.get(expected.caseId);
		assert(progress, 'Unexpected full oracle case: ' + expected.caseId);
		const key = JSON.stringify([expected.caseId, expected.callIndex]);
		assert.equal(expected.callIndex, progress.nextIndex++, 'Duplicate or noncontiguous full oracle call: ' + key);
		assert(progress.nextIndex <= progress.callCount, 'Too many full oracle calls: ' + expected.caseId);
		for (const field of oracleFields) {
			assert.deepStrictEqual(observed[field], expected[field], `${key}.${field}`);
		}
	}
}

export function assertPushStateParity(
	reference: { readonly turns: readonly CapturedReply[]; readonly finalRead: CapturedReply },
	calls: readonly CapturedReply[]
): void {
	assert.equal(calls.length, 7, 'PushState parity requires six actions and one read');
	function assertTurn(index: number, expected: CapturedReply) {
		const actual = calls[index];
		assert(actual, `PushState turn ${index + 1} is missing`);
		for (const key of ['tool', 'input', 'reply', 'refs', 'url', 'epoch'] as const) {
			assert.deepEqual(
				actual[key],
				expected[key],
				`PushState turn ${index + 1}: ${key} differs from the reference harness`
			);
		}
	}
	for (const [index, expected] of reference.turns.entries()) {
		assertTurn(index, expected);
	}
	assertTurn(reference.turns.length, reference.finalRead);
}
