import assert from 'node:assert/strict';

import { Result } from 'better-result';
import { expect, test } from 'vite-plus/test';

import {
	abortedError,
	AcquisitionFailedError,
	attachAcquisitionCleanup,
	attachmentOf,
	CdpProtocolError,
	CleanupFailedError,
	cleanupOf,
	commandFailed,
	ConfigError,
	ConnectionFailedError,
	driverFailure,
	emptyCommandProgress,
	errorMessage,
	extractCleanupFailure,
	hostDefect,
	InvalidArgumentsError,
	isUncertainWrite,
	LaunchFailedError,
	mergeCleanupErrors,
	NONE_CLEANUP,
	PAGE_CHANGED_MESSAGE,
	pageChangedError,
	PageCrashedError,
	PageHiddenError,
	refusedError,
	stoppedError,
	stoppedFrom,
	transformErrorText,
	UnsupportedCapabilityError
} from '../../src/core/errors.ts';
import type { BrowserError, CommandProgress } from '../../src/core/errors.ts';

type ErrorByTag = { readonly [Tag in BrowserError['_tag']]: Extract<BrowserError, { _tag: Tag }> };

function failedCleanup(step: string, text: string) {
	return {
		_tag: 'Failed',
		error: new CleanupFailedError({
			message: text,
			failures: [{ kind: 'ProcessTerminationUnconfirmed', step, error: refusedError(text) }]
		})
	} as const;
}

function launchFailure(text: string, cleanup = failedCleanup('launch', text)) {
	return new LaunchFailedError({
		message: text,
		executablePath: '/browser/' + text,
		args: ['--token=' + text],
		failure: { _tag: 'SpawnFailed', message: text },
		stderrTail: text,
		hint: text,
		cleanup
	});
}

test('errors-command-progress-invariants', () => {
	const inner = failedCleanup('process', 'inner');
	const outer = failedCleanup('lease', 'outer');
	const aborted = abortedError('Read', 'read aborted', inner);
	const uncertain: CommandProgress = {
		completedSteps: 0,
		currentUnit: {
			_tag: 'SubmittedUncertain',
			op: 'click',
			stepIndex: 0,
			units: { _tag: 'Multi', applied: 2, total: 4 }
		}
	};
	const failures = [
		commandFailed(aborted, { ...emptyCommandProgress(), completedSteps: 1 }, outer),
		commandFailed(
			new CdpProtocolError({ method: 'Input.click', code: -1, route: 'Target', message: 'protocol' }),
			uncertain
		),
		commandFailed(launchFailure('replacement'), emptyCommandProgress())
	] as const;
	expect(failures.map(({ progress }) => progress.completedSteps)).toEqual([1, 0, 0]);
	expect(failures.map(({ progress }) => isUncertainWrite(progress))).toEqual([false, true, false]);
	expect(failures[1].progress).toBe(uncertain);
	expectCleanupOrder(failures[0], ['process', 'lease']);
	expect(errorMessage(failures[0])).toBe('read aborted');
});

test('errors-exhaustive-redaction', () => {
	const secret = 's3cr3t';
	const projectedText = '[private]';
	const cleanup = failedCleanup('leaf', secret);
	const launch = launchFailure(secret, cleanup);
	const progress: CommandProgress = {
		completedSteps: 1,
		currentUnit: { _tag: 'Applied', stepIndex: 1, op: 'click', units: { _tag: 'Multi', applied: 2, total: 3 } },
		partialOutput: secret
	};
	const abort = abortedError('Acquire', secret, cleanup);
	const cases: ErrorByTag = {
		InvalidArguments: new InvalidArgumentsError({ message: secret, of: 'Open' }),
		Refused: refusedError(secret),
		PageChanged: pageChangedError(),
		PageCrashed: new PageCrashedError({ message: secret, recoveredUrl: 'https://example.test/' + secret }),
		PageHidden: new PageHiddenError({ message: secret, visibilityVersion: 19 }),
		Stopped: stoppedError(secret),
		Aborted: abort,
		LaunchFailed: launch,
		ConnectionFailed: new ConnectionFailedError({
			message: secret,
			endpoint: 'https://' + secret,
			hint: secret,
			cleanup
		}),
		CdpProtocolError: new CdpProtocolError({ method: 'Page.enable', code: -10, route: 'Browser', message: secret }),
		UnsupportedCapability: new UnsupportedCapabilityError({ capability: 'screenshot', message: secret }),
		ConfigError: new ConfigError({ path: '/' + secret, message: secret, hint: secret }),
		HostDefect: hostDefect(secret),
		CleanupFailed: cleanup.error,
		AcquisitionFailed: new AcquisitionFailedError({
			message: secret,
			cause: abort,
			cleanup: failedCleanup('own', secret)
		}),
		CommandFailed: commandFailed(launch, progress, failedCleanup('command', secret))
	};

	for (const original of Object.values(cases)) {
		expectProjection(original, secret, projectedText);
	}
	expect(cases.PageChanged.message).toBe(PAGE_CHANGED_MESSAGE);
});

function expectProjection(original: BrowserError, secret: string, replacement: string): BrowserError {
	const projected = transformErrorText(original, (text) => text.replaceAll(secret, replacement), {
		errors: new WeakSet(),
		again: String
	});
	function withoutStack(error: BrowserError): string {
		return JSON.stringify(error, (key, value) => (key === 'stack' ? undefined : value));
	}
	expect(JSON.stringify(projected)).not.toContain(secret);
	expect(projected).toBeInstanceOf(original.constructor);
	expect(JSON.parse(withoutStack(projected))).toEqual(
		JSON.parse(withoutStack(original).replaceAll(secret, replacement))
	);
	return projected;
}

test('two error projections preserve A then B without exposing private text', function () {
	const secret = 'first private value';
	const alias = 'second private value';
	const inner = abortedError('Acquire', secret, failedCleanup(secret + ' A', secret));
	const outer = commandFailed(inner, emptyCommandProgress(), failedCleanup(secret + ' B', secret));
	const projected = expectProjection(outer, secret, alias);
	const redacted = expectProjection(projected, alias, '[redacted]');
	expect(JSON.stringify(redacted)).not.toContain(secret);
	expectCleanupOrder(redacted, ['[redacted] A', '[redacted] B']);
});

test('errors-extract-cleanup-from-aborted', () => {
	const inner = failedCleanup('browser', 'inner');
	const outer = failedCleanup('profile', 'outer');
	const aborted = abortedError('Acquire', 'cancelled', inner);
	expect(extractCleanupFailure(aborted)).toBe(inner);
	expect(attachmentOf(Result.ok())).toBe(NONE_CLEANUP);
	expect(attachAcquisitionCleanup(aborted, Result.ok())).toBe(aborted);
	const attached = attachAcquisitionCleanup(aborted, Result.err(outer.error));
	expect(attached._tag).toBe('Aborted');
	expectCleanupOrder(attached, ['browser', 'profile']);

	const cause = launchFailure('launch failed', inner);
	const wrapped = attachAcquisitionCleanup(cause, Result.err(outer.error));
	assert(wrapped._tag === 'AcquisitionFailed');
	expect(wrapped.cause).toBe(cause);
	expect(wrapped.cleanup.error).toBe(outer.error);
	expectCleanupOrder(wrapped, ['browser', 'profile']);
});

function expectCleanupOrder(error: BrowserError, steps: string[]): void {
	const attachment = extractCleanupFailure(error);
	assert(attachment._tag === 'Failed');
	expect(attachment.error.failures.map(({ step }) => step)).toEqual(steps);
}

test('cleanup helpers preserve failure order and normalize thrown causes', () => {
	const failed = { step: 'release', kind: 'Error', error: stoppedFrom(new Error('release failed')) } as const;
	const late = { step: 'retire', kind: 'Error', error: stoppedFrom('retire failed') } as const;
	expect(cleanupOf([])).toBe(NONE_CLEANUP);
	expect(mergeCleanupErrors(cleanupOf([failed]), NONE_CLEANUP, cleanupOf([late]))).toMatchObject({
		_tag: 'Failed',
		error: {
			message: 'Browser cleanup failed.',
			failures: [
				{ step: 'release', error: { _tag: 'Stopped', reason: 'release failed' } },
				{ step: 'retire', error: { _tag: 'Stopped', reason: 'retire failed' } }
			]
		}
	});
});

test.each([
	'Cannot find context with specified id',
	'Cannot find object with id',
	'cdpSession.send: Protocol error (Runtime.evaluate): uniqueContextId not found',
	'Inspected target navigated or closed',
	'page.evaluate: Execution context was destroyed, most likely because of a navigation.',
	'frame.evaluate: Frame was detached'
])('a driver failure that only reports a replaced document is marked DocumentReplaced: %s', (message) => {
	const failure = driverFailure(new Error(message));
	const expected = { _tag: 'Refused', reason: 'DocumentReplaced', message: PAGE_CHANGED_MESSAGE };
	expect(failure).toMatchObject(expected);
	expect(transformErrorText(failure, String, { errors: new WeakSet(), again: String })).toMatchObject(expected);
});

test('any other driver failure is refused with its message and cause', () => {
	const cause = new Error('page.evaluate: Target page, context or browser has been closed');
	expect(driverFailure(cause)).toMatchObject({ _tag: 'Refused', reason: 'Other', message: cause.message, cause });
});
