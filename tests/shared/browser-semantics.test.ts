import { Result } from 'better-result';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import type { DriverError } from '../../src/core/errors.ts';
import { abortedError, CleanupFailedError, stoppedError, driverFailure } from '../../src/core/errors.ts';
import { createPrivacyVault } from '../../src/core/privacy.ts';
import type {
	AxFrameResult,
	DownloadView,
	FrameTreeNode,
	HandoverCandidate,
	LateReleasePolicy,
	NetworkEvent,
	NormalizedAxNode,
	ReadGate
} from '../../src/shared/browser-semantics.ts';
import {
	classifyCdpResourceType,
	createReadGate,
	decodeActivationVerdict,
	extractAxItems,
	formatDownloadsReply,
	initialNetworkState,
	networkTransition,
	rankAxFrames,
	resolveCheckedClickOutcome,
	sameDriverPublication,
	selectHandoverTarget,
	shouldSkipAxFallback
} from '../../src/shared/browser-semantics.ts';

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function reportedGate(retire: () => Promise<Result<void, DriverError>>, abortWaitMs?: number) {
	const report = vi.fn();
	return {
		report,
		gate: createReadGate({
			stop: { _tag: 'None' },
			retire,
			abortWaitMs,
			onLateError: { _tag: 'Callback', fn: report }
		})
	};
}

function abortableRead<A>(
	gate: ReadGate,
	work: (signal: AbortSignal) => Promise<Result<A, DriverError>>,
	releaseLate: LateReleasePolicy<A> = { _tag: 'None' },
	controller = new AbortController()
) {
	const caller = gate.run({
		phase: 'Read',
		signal: { _tag: 'Signal', signal: controller.signal },
		work,
		releaseLate
	});
	return { caller, controller };
}

function pendingRead<A>(gate: ReadGate, releaseLate?: LateReleasePolicy<A>) {
	const pending = Promise.withResolvers<Result<A, DriverError>>();
	return { ...abortableRead(gate, () => pending.promise, releaseLate), pending };
}

test('read-gate-late-release-before-and-after-2s-retire', async () => {
	for (const [handle, replyAt, expectedRetires] of [
		['H1', 200, 0],
		['H2', 2_500, 1]
	] as const) {
		const started = performance.now();
		const pending = Promise.withResolvers<Result<string, DriverError>>();
		const controller = new AbortController();
		const detach = vi.spyOn(controller.signal, 'removeEventListener');
		const retire = vi.fn(async function close() {
			expect(performance.now() - started).toBe(2_050);
			return Result.ok();
		});
		const release = vi.fn(async function releaseLate(value: string) {
			expect(value).toBe(handle);
			expect(performance.now() - started).toBe(replyAt);
			return Result.ok();
		});
		const { gate, report } = reportedGate(retire);
		const observeAbort = vi.fn();
		const { caller } = abortableRead(
			gate,
			(signal) => {
				signal.addEventListener('abort', observeAbort, { once: true });
				return pending.promise;
			},
			{ _tag: 'Release', fn: release },
			controller
		);
		const delivered = vi.fn();
		void caller.then(delivered);

		await vi.advanceTimersByTimeAsync(50);
		controller.abort('leave');
		expect(observeAbort).toHaveBeenCalledOnce();
		expect(detach).toHaveBeenCalledOnce();
		if (expectedRetires === 1) {
			await vi.advanceTimersByTimeAsync(1_999);
			expect(retire).not.toHaveBeenCalled();
			expect(delivered).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(retire).toHaveBeenCalledOnce();
			expect(delivered).toHaveBeenCalledOnce();
			expect(release).not.toHaveBeenCalled();
		}
		await vi.advanceTimersByTimeAsync(replyAt - (performance.now() - started));
		pending.resolve(Result.ok(handle));
		await vi.advanceTimersByTimeAsync(0);
		expect(await caller).toMatchObject({ error: { _tag: 'Aborted', reason: 'leave', cleanup: { _tag: 'None' } } });
		expect(delivered).toHaveBeenCalledOnce();
		expect(release).toHaveBeenCalledExactlyOnceWith(handle);
		expect(retire).toHaveBeenCalledTimes(expectedRetires);
		expect(report).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	}
});

test('read gate bounds wedged release and retirement without double release or delivery', async () => {
	const retiring = Promise.withResolvers<Result<void, DriverError>>();
	const releasing = Promise.withResolvers<Result<void, DriverError>>();
	const retire = vi.fn(() => retiring.promise);
	const releaseLate = vi.fn((_value: string) => releasing.promise);
	const { gate, report } = reportedGate(retire);
	const delivered = vi.fn();
	const { caller, controller, pending } = pendingRead(gate, { _tag: 'Release', fn: releaseLate });
	void caller.then(delivered);
	await vi.advanceTimersByTimeAsync(50);
	controller.abort();
	await vi.advanceTimersByTimeAsync(150);
	pending.resolve(Result.ok('H'));
	await vi.advanceTimersByTimeAsync(0);
	expect(releaseLate).toHaveBeenCalledExactlyOnceWith('H');
	expect(delivered).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1_849);
	expect(retire).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(retire).toHaveBeenCalledOnce();
	expect(performance.now()).toBe(2_050);
	await vi.advanceTimersByTimeAsync(1_999);
	expect(delivered).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(performance.now()).toBe(4_050);
	expect(await caller).toMatchObject({
		error: { _tag: 'Aborted', cleanup: { _tag: 'Failed', error: { failures: [{ step: 'read-retire' }] } } }
	});
	const releaseError = stoppedError('release failed late');
	releasing.resolve(Result.err(releaseError));
	retiring.reject(new Error('retirement failed late'));
	await vi.advanceTimersByTimeAsync(0);
	const reports = report.mock.calls;
	expect(reports.filter(([step]) => step === 'read-retire')).toHaveLength(2);
	const releases = reports.filter(([step]) => step === 'read-late-release');
	expect(releases).toHaveLength(1);
	expect(releases[0]?.[1]).toBe(releaseError);
	expect(await caller).toMatchObject({
		error: { cleanup: { error: { failures: [{ step: 'read-retire' }] } } }
	});
	expect(delivered).toHaveBeenCalledOnce();
	expect(releaseLate).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

test('read gate refuses pre-aborted work, detaches normal delivery, and converts synchronous throws', async () => {
	const retire = vi.fn(async () => Result.ok());
	const { gate, report } = reportedGate(retire);
	const work = vi.fn(async () => Result.ok(42));
	const release = vi.fn(async () => Result.ok());
	const controller = new AbortController();
	const add = vi.spyOn(controller.signal, 'addEventListener');
	const remove = vi.spyOn(controller.signal, 'removeEventListener');
	const read = {
		phase: 'Read',
		signal: { _tag: 'Signal', signal: controller.signal },
		work,
		releaseLate: { _tag: 'Release', fn: release }
	} as const;
	expect(await gate.run(read)).toMatchObject({ value: 42 });
	controller.abort('already done');
	expect(await gate.run(read)).toMatchObject({ error: { _tag: 'Aborted', reason: 'already done' } });
	expect(work).toHaveBeenCalledOnce();
	expect(add).toHaveBeenCalledOnce();
	expect(remove).toHaveBeenCalledOnce();
	expect(release).not.toHaveBeenCalled();
	expect(retire).not.toHaveBeenCalled();
	expect(report).not.toHaveBeenCalled();

	expect(
		await gate.run({
			...read,
			signal: { _tag: 'None' },
			work() {
				throw new Error('work threw');
			}
		})
	).toMatchObject({ error: { _tag: 'Stopped', message: 'work threw' } });
	expect(vi.getTimerCount()).toBe(0);
});

test('read gate reports a late work rejection and attaches a rejected release or a refused retirement', async () => {
	const retirementError = stoppedError('retirement refused');
	const retire = vi.fn(async () => Result.err(retirementError));
	const { gate, report } = reportedGate(retire, 50);
	for (const branch of ['Work', 'Release', 'Retire'] as const) {
		const { caller, controller, pending } = pendingRead<string>(gate, {
			_tag: 'Release',
			async fn() {
				throw new Error('release rejected');
			}
		});
		controller.abort('test');
		if (branch === 'Work') {
			pending.reject(new Error('work rejected'));
			expect(await caller).toMatchObject({ error: { _tag: 'Aborted', cleanup: { _tag: 'None' } } });
			expect(report).toHaveBeenLastCalledWith(
				'read-late-work',
				expect.objectContaining({ message: 'work rejected' })
			);
		} else if (branch === 'Release') {
			pending.resolve(Result.ok('H'));
			expect(await caller).toMatchObject({
				error: { _tag: 'Aborted', cleanup: { error: { failures: [{ step: 'read-late-release' }] } } }
			});
			expect(report).toHaveBeenLastCalledWith(
				'read-late-release',
				expect.objectContaining({ message: 'release rejected' })
			);
		} else {
			await vi.advanceTimersByTimeAsync(50);
			expect(await caller).toMatchObject({
				error: {
					_tag: 'Aborted',
					cleanup: {
						error: { failures: [{ step: 'read-retire', error: { message: 'retirement refused' } }] }
					}
				}
			});
			expect(report.mock.lastCall?.[0]).toBe('read-retire');
			expect(report.mock.lastCall?.[1]).toBe(retirementError);
		}
		expect(vi.getTimerCount()).toBe(0);
	}
	expect(retire).toHaveBeenCalledOnce();
});

function started(
	requestId: string,
	loaderId = 'base',
	type: 'Timed' | 'BlockingDocument' | 'BlockingScript' = 'Timed',
	frameId = 'root',
	sourceRevision = 0
): NetworkEvent {
	return {
		_tag: 'RequestWillBeSent',
		frameId,
		requestId,
		loaderId,
		hasExplicitFrame: 'Yes',
		resource: { _tag: type },
		sourceRevision
	};
}

function sse(requestId: string, mimeType = 'text/event-stream'): NetworkEvent {
	return { _tag: 'ResponseReceived', requestId, resource: { _tag: 'Timed' }, mimeType };
}

function committed(loaderId: string, frameId = 'root', sourceRevision = 10): NetworkEvent {
	return { _tag: 'FrameNavigated', frameId, url: 'https://example.com/next', loaderId, sourceRevision };
}

function network() {
	let state = initialNetworkState('root', 'base');
	return {
		get state() {
			return state;
		},
		step(event: NetworkEvent, at: number) {
			const { directives, next } = networkTransition(state, event, at);
			state = next;
			return {
				directives,
				activities: directives.flatMap((directive) =>
					directive._tag === 'PublishActivity' ? [directive.activity] : []
				)
			};
		}
	};
}

test('network-reducer-cutoff-redirects-sse-and-provisional-fail', () => {
	const n = network();
	const trace = [
		...n.step(started('r1'), 100).activities,
		...n.step(started('r2'), 400).activities,
		...n.step(started('r1'), 900).activities
	];
	expect(n.state.cutoff).toEqual({ _tag: 'Armed', at: 2_600 });
	expect(n.state.requests.get('r1')).toMatchObject({ _tag: 'Timed', startedAt: 100 });
	trace.push(...n.step(sse('r2', 'TEXT/EVENT-STREAM'), 950).activities);
	expect(n.state.requests.get('r2')).toMatchObject({ _tag: 'Streaming' });
	expect(n.state.inflight).toBe(1);
	expect(n.step({ _tag: 'ExpireCutoff' }, 2_599).directives).toEqual([]);
	expect(n.state.cutoff).toEqual({ _tag: 'Armed', at: 2_600 });
	trace.push(...n.step({ _tag: 'ExpireCutoff' }, 2_600).activities);
	expect(n.state.requests.get('r1')).toMatchObject({ _tag: 'LongRunning' });
	expect(n.state.cutoff).toEqual({ _tag: 'Idle' });
	expect(trace.map(({ revision, count, at }) => [revision, count, at])).toEqual([
		[1, 1, 100],
		[2, 2, 400],
		[3, 2, 900],
		[4, 1, 950],
		[5, 0, 2_600]
	]);
	n.step(started('r3', 'base', 'BlockingScript'), 2_700);
	expect(n.step(sse('r3'), 2_701).activities).toEqual([]);
	expect(n.state.requests.get('r3')).toMatchObject({ _tag: 'Blocking' });
	expect(n.step(started('r4', 'next', 'BlockingDocument'), 2_800).activities.map((x) => x.navigation)).toEqual([
		'Provisional',
		'Provisional'
	]);
	expect(n.step({ _tag: 'LoadingFailed', requestId: 'r4' }, 2_900).activities.map((x) => x.navigation)).toEqual([
		'Committed',
		'Committed'
	]);
	expect(n.state.loads.get('root')).toEqual({ _tag: 'Committed', current: 'base' });
	expect(n.step(committed('base'), 3_000).directives).toEqual([
		{ _tag: 'PublishUrl', url: 'https://example.com/next' }
	]);
	const next = n.step(committed('different'), 3_100);
	expect(next.directives).toContainEqual({
		_tag: 'NewMainDocument',
		url: 'https://example.com/next',
		inflight: 0,
		sourceRevision: 10,
		activityRev: 12
	});
	expect(n.state.requests.size).toBe(0);
	expect(n.state.loads.size).toBe(1);
});

test.each(['expire', 'detach'] as const)('network scans surviving cutoff timestamps once during %s', function (mode) {
	const n = network();
	n.step(committed('child-loader', 'child'), 1);
	n.step(started('earliest', 'child-loader', 'Timed', 'child'), 2);
	for (let index = 0; index < 199; index++) {
		n.step(started('surviving-' + index), 3 + index);
	}
	let reads = 0;
	const requests = new Map(n.state.requests);
	for (const [id, request] of requests) {
		if (request._tag === 'Timed') {
			requests.set(id, {
				...request,
				get startedAt() {
					reads++;
					return request.startedAt;
				}
			});
		}
	}
	const event: NetworkEvent =
		mode === 'expire' ? { _tag: 'ExpireCutoff' } : { _tag: 'FrameDetached', frameId: 'child' };
	const { next } = networkTransition({ ...n.state, requests }, event, 2502);
	expect(next.inflight).toBe(199);
	expect(next.cutoff).toEqual({ _tag: 'Armed', at: 2503 });
	expect(reads).toBe(mode === 'expire' ? 200 : 199);
});

test('network mutations preserve serial revisions for provisional replacement, prune, commit, and detach', () => {
	const n = network();
	const original = n.state;
	expect(
		n
			.step(started('r0', 'candidate1', 'BlockingDocument', 'root', 7), 100)
			.activities.map(({ revision, count, navigation }) => [revision, count, navigation])
	).toEqual([
		[1, 0, 'Provisional'],
		[2, 1, 'Provisional']
	]);
	expect(original.requests.size).toBe(0);
	expect(original.loads.get('root')).toEqual({ _tag: 'Committed', current: 'base' });
	expect(
		n
			.step(started('r1', 'candidate2', 'BlockingDocument', 'root', 8), 200)
			.activities.map(({ revision, count, navigation }) => [revision, count, navigation])
	).toEqual([
		[3, 0, 'Provisional'],
		[4, 1, 'Provisional']
	]);
	n.step(committed('child-loader', 'child'), 250);
	n.step(started('child-request', 'child-loader', 'Timed', 'child'), 260);
	n.step(started('base-request'), 270);
	const next = n.step(committed('candidate2', 'root', 20), 300);
	expect(next.activities.map(({ revision, count, navigation }) => [revision, count, navigation])).toEqual([
		[7, 2, 'Committed'],
		[8, 2, 'Committed']
	]);
	expect(next.directives.at(-1)).toMatchObject({
		_tag: 'NewMainDocument',
		activityRev: 9,
		sourceRevision: 8,
		inflight: 1
	});
	expect(n.state.cutoff).toEqual({ _tag: 'Idle' });
	expect([...n.state.requests.keys()]).toEqual(['r1']);
	expect(n.step({ _tag: 'LoadingFinished', requestId: 'r1' }, 310).activities).toMatchObject([
		{ count: 0, revision: 10 }
	]);
	expect(n.step({ _tag: 'FrameAttached' }, 320).directives).toEqual([{ _tag: 'FrameChanged' }]);
	n.step(committed('child2', 'child'), 330);
	n.step(started('child2-request', 'child2', 'Timed', 'child'), 340);
	const detached = n.step({ _tag: 'FrameDetached', frameId: 'child' }, 350);
	expect(detached.activities).toMatchObject([{ count: 0, revision: 12 }]);
	expect(detached.directives.at(-1)).toEqual({ _tag: 'FrameChanged' });
	expect(n.step({ _tag: 'NavigatedWithinDocument', frameId: 'root', url: '#hash' }, 360).directives).toEqual([
		{ _tag: 'PublishUrl', url: '#hash' }
	]);
	for (const [type, tag] of [
		['Fetch', 'Timed'],
		['XHR', 'Timed'],
		['Document', 'BlockingDocument'],
		['Script', 'BlockingScript'],
		['Image', 'Ignored']
	] as const) {
		expect(classifyCdpResourceType(type)).toEqual({ _tag: tag });
	}
});

test('handover-opener-then-first-public-then-close', () => {
	const t1: HandoverCandidate = { tabId: 't1', state: 'Live', visibility: 'Public' };
	const t2: HandoverCandidate = { ...t1, tabId: 't2' };
	const base = { closingTabId: 'closing', opener: { _tag: 'Opener', tabId: 't1' } } as const;
	expect(selectHandoverTarget({ ...base, candidates: [t2, t1] })).toEqual({ _tag: 'SelectTab', tabId: 't1' });
	expect(selectHandoverTarget({ ...base, candidates: [{ ...t1, visibility: 'Private' }, t2] })).toEqual({
		_tag: 'SelectTab',
		tabId: 't2'
	});
	expect(
		selectHandoverTarget({
			...base,
			candidates: [
				{ ...t1, visibility: 'Private' },
				{ ...t2, state: 'Retiring' },
				{ ...t2, tabId: 'closing' }
			]
		})
	).toEqual({ _tag: 'CloseSelection', reason: 'No browser tabs are open.' });
});

function axNode(nodeId: string, name: string, fields: Partial<NormalizedAxNode> = {}): NormalizedAxNode {
	return { nodeId, name, ignored: false, parentId: { _tag: 'None' }, role: 'StaticText', value: '', ...fields };
}

test('ax-ranking-4-frames-total-and-r3-b14', () => {
	const url = 'https://top.example/';
	const childFrames: FrameTreeNode[] = [];
	for (const i of [1, 2, 3, 4]) {
		childFrames.push({ id: 'child' + i, url: url + i, childFrames: [] });
	}
	childFrames.push({ id: 'cross-origin', url: 'https://foreign.example/', childFrames: [] });
	const root: FrameTreeNode = { id: 'root', url, childFrames };
	expect(rankAxFrames(root, { _tag: 'Child', urls: [url + 4] })).toEqual({
		frameIds: ['child4', 'child1', 'child2', 'child3'],
		truncated: true
	});
	expect(rankAxFrames(root, { _tag: 'Main' })).toEqual({
		frameIds: ['root', 'child1', 'child2', 'child3'],
		truncated: true
	});
	expect(shouldSkipAxFallback('about:blank')).toBe(true);
	expect(shouldSkipAxFallback('chrome-error://chromewebdata/')).toBe(true);
	expect(shouldSkipAxFallback(root.url)).toBe(false);

	const captured: AxFrameResult = {
		_tag: 'Captured',
		nodes: Array.from({ length: 245 }, (_, i) => axNode(String(i), 'AX node ' + i))
	};
	const full = extractAxItems([captured], false);
	expect(full).toMatchObject({ _tag: 'Captured', truncated: true });
	expect(full._tag === 'Captured' ? full.items.length : 0).toBe(240);
	const partial = extractAxItems([captured, { _tag: 'Unavailable' }, captured, captured], false);
	expect(partial._tag === 'Captured' ? partial.items.length : 0).toBe(180);
	expect(partial).toMatchObject({ truncated: true });

	const nodes = [
		axNode('button', ' Open workspace ', { role: ' button ' }),
		axNode('wrapper', '', { role: 'none', parentId: { _tag: 'Parent', id: 'button' } }),
		axNode('label', ' workspace ', { parentId: { _tag: 'Parent', id: 'wrapper' } }),
		axNode('other', 'Details'),
		axNode('dup', '  Details\n')
	];
	expect(extractAxItems([{ _tag: 'Captured', nodes }], false)).toEqual({
		_tag: 'Captured',
		truncated: false,
		items: [
			{ role: 'button', name: ' Open workspace ', value: '' },
			{ role: 'StaticText', name: 'Details', value: '' }
		]
	});
	expect(extractAxItems([{ _tag: 'Unavailable' }], false)).toEqual({ _tag: 'Unavailable' });
});

function download(
	id: string,
	text: string,
	truncated = false,
	suggestedFilename = 'safe.txt',
	byteCount = Buffer.byteLength(text)
): DownloadView {
	return {
		downloadId: id,
		suggestedFilename,
		capturedAt: '2026-01-01T00:00:00.000Z',
		state: {
			_tag: 'Completed',
			byteCount,
			sha256: 'hash',
			mimeType: 'text/plain',
			path: '/private/test-host-path',
			content: { _tag: 'Text', text, truncated }
		}
	};
}

test('AX ranks deeply nested browser frames without depending on the JS call stack', () => {
	let root: FrameTreeNode = { id: 'wanted', url: 'https://example.test/deep', childFrames: [] };
	for (let i = 0; i < 15_000; i++) {
		root = { id: String(i), url: 'https://example.test/', childFrames: [root] };
	}
	expect(rankAxFrames(root, { _tag: 'Child', urls: ['https://example.test/deep'] })).toEqual({
		frameIds: ['wanted', '14998', '14997', '14996'],
		truncated: true
	});
});

test('downloads-format-inline-budget-and-no-host-path', () => {
	const list = formatDownloadsReply({
		mode: { _tag: 'ListAll' },
		items: Array.from({ length: 5 }, (_, i) => download(String(i), 'x'.repeat(2_048)))
	}).unwrap();
	expect(
		list.entries.map((entry) => ('text' in entry ? 'inline' : 'inspect' in entry ? 'inspect' : 'empty'))
	).toEqual(['inline', 'inline', 'inline', 'inspect', 'inspect']);
	expect(list.entries.filter((entry) => 'path' in entry)).toHaveLength(0);
	expect(list.output).not.toContain('/private/test-host-path');

	const detail = formatDownloadsReply({
		mode: { _tag: 'Single', downloadId: 'a' },
		items: [download('a', 'a'.repeat(71_680))]
	}).unwrap();
	expect(detail.entries).toMatchObject([{ contentTruncated: true }]);
	expect(Buffer.byteLength(detail.output)).toBeLessThanOrEqual(65_536);

	const unicode = formatDownloadsReply({
		mode: { _tag: 'Single', downloadId: 'a' },
		items: [download('a', '😀'.repeat(17_921))]
	}).unwrap();
	expect(Buffer.byteLength(unicode.output)).toBeLessThanOrEqual(65_536);
	expect(unicode.entries[0]?.content?.isWellFormed()).toBe(true);
});

test('downloads retain projected fields, stored truncation, and refuse unshrinkable metadata', () => {
	const mode = { _tag: 'Single', downloadId: 'a' } as const;
	const result = formatDownloadsReply({
		mode,
		items: [download('a', 'stored prefix', true, '[private].txt')]
	}).unwrap();
	expect(result.entries).toMatchObject([
		{ content: 'stored prefix', contentTruncated: true, suggestedFilename: '[private].txt' }
	]);
	expect(result.output).not.toContain('secret');

	expect(formatDownloadsReply({ mode, items: [] })).toMatchObject({
		error: { message: 'Unknown downloadId: a' }
	});
	expect(
		formatDownloadsReply({
			mode,
			items: [download('a', '', false, 'x'.repeat(70_000))]
		})
	).toMatchObject({ error: { message: 'Download details exceed the bounded browser-use output size.' } });
	expect(
		formatDownloadsReply({
			mode: { _tag: 'ListAll' },
			items: [download('a', 'one'), download('b', 'x'.repeat(70_000), false, 'safe.txt', 3)]
		}).unwrap().entries
	).toMatchObject([{ text: 'one' }, { inspect: expect.any(String) }]);
});

test('browser publication and activation require matching viewport, publication, and current selection', () => {
	const a = { url: 'https://example.com', framePublication: 1, viewport: { width: 800, height: 600 } };
	expect(sameDriverPublication(a, { ...a })).toBe(true);
	expect(sameDriverPublication(a, { ...a, framePublication: 2 })).toBe(false);
	expect(sameDriverPublication(a, { ...a, viewport: { width: 801, height: 600 } })).toBe(false);
	const verdict = decodeActivationVerdict({ _tag: 'Activated', extra: 'discarded' });
	expect(verdict).toEqual({ _tag: 'Activated' });
	expect(decodeActivationVerdict(null)).toEqual({ _tag: 'NotActivated' });
	expect(decodeActivationVerdict('Activated')).toEqual({ _tag: 'NotActivated' });
	expect(resolveCheckedClickOutcome({ dispatch: 'Dispatched', selection: 'Current', verdict })).toEqual({
		_tag: 'Activated'
	});
	expect(resolveCheckedClickOutcome({ dispatch: 'Dispatched', selection: 'Replaced', verdict })).toEqual({
		_tag: 'OutcomeUnknown'
	});
	expect(resolveCheckedClickOutcome({ dispatch: 'Failed', selection: 'Current', verdict })).toEqual({
		_tag: 'OutcomeUnknown'
	});
});

test('read gate reports an early retirement rejection with no late-release policy', async () => {
	const { gate, report } = reportedGate(async () => {
		throw new Error('retire rejected');
	}, 10);
	const { caller: result, controller, pending } = pendingRead<number>(gate);
	controller.abort();
	await vi.advanceTimersByTimeAsync(10);
	expect(await result).toMatchObject({
		error: {
			_tag: 'Aborted',
			cleanup: { error: { failures: [{ step: 'read-retire', error: { message: 'retire rejected' } }] } }
		}
	});
	pending.resolve(Result.ok(42));
	await vi.advanceTimersByTimeAsync(0);
	expect(report).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

test('read gate logs a late failure label without printing registered private text', async () => {
	const vault = createPrivacyVault();
	const marker = 'private-late-read-marker';
	vault.registerPrivate(marker);
	const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
	const gate = createReadGate({
		stop: { _tag: 'None' },
		retire: async () => Result.ok(),
		onLateError: { _tag: 'StderrOnly' }
	});
	const { caller, controller, pending } = pendingRead<string>(gate);
	controller.abort();
	pending.resolve(Result.err(stoppedError(marker)));
	expect(await caller).toMatchObject({ error: { _tag: 'Aborted' } });
	let log = '';
	for (const [chunk] of stderr.mock.calls) {
		log += String(chunk);
	}
	expect(log).toContain('read-late-work');
	expect(log).not.toContain(marker);
});

test('read gate reports nothing when an abandoned read ends with its replaced document', async () => {
	const { gate, report } = reportedGate(async () => Result.ok());
	const { caller, controller, pending } = pendingRead<string>(gate);
	controller.abort();
	pending.resolve(Result.err(driverFailure(new Error('Execution context was destroyed'))));
	expect(await caller).toMatchObject({ error: { _tag: 'Aborted', cleanup: { _tag: 'None' } } });
	expect(report).not.toHaveBeenCalled();
});

test.each([1999, 2001])('read gate attaches only nested cleanup observed by delivery (%d ms)', async (at) => {
	const { gate, report } = reportedGate(async () => Result.ok());
	const { caller, controller, pending } = pendingRead<void>(gate);
	const error = stoppedError('Could not release remote read resource.');
	const cleanup = new CleanupFailedError({
		message: error.message,
		failures: [{ step: 'remote release', kind: 'Error', error }]
	});
	const failure = abortedError('Read', 'driver replaced', { _tag: 'Failed', error: cleanup });
	controller.abort('read cancelled');
	await vi.advanceTimersByTimeAsync(at);
	pending.resolve(Result.err(failure));
	const delivered = await caller;
	await vi.advanceTimersByTimeAsync(0);
	expect(report).toHaveBeenCalledOnce();
	expect(report.mock.calls[0]?.[0]).toBe('read-late-work');
	expect(report.mock.calls[0]?.[1]).toBe(failure);
	expect(delivered).toMatchObject({
		error: {
			_tag: 'Aborted',
			cleanup:
				at < 2000 ? { _tag: 'Failed', error: { failures: [{ step: 'remote release' }] } } : { _tag: 'None' }
		}
	});
});

test('read gate keeps the lease when the stop releases a held read', async () => {
	const pending = Promise.withResolvers<Result<void, DriverError>>();
	const retire = vi.fn(async () => Result.ok());
	const gate = createReadGate({
		stop: {
			_tag: 'Navigation',
			fn: async () => {
				pending.resolve(Result.ok());
				return Result.ok();
			}
		},
		retire,
		onLateError: { _tag: 'StderrOnly' }
	});
	const { caller, controller } = abortableRead(gate, () => pending.promise);
	controller.abort('read cancelled');
	await vi.advanceTimersByTimeAsync(2_000);
	expect(await caller).toMatchObject({ error: { _tag: 'Aborted', cleanup: { _tag: 'None' } } });
	expect(retire).not.toHaveBeenCalled();
});
