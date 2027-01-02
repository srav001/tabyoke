import { Result, TaggedError } from 'better-result';

import { MAX_WAIT_MS, NAVIGATION_RESPONSE_TIMEOUT_MS } from './constants.ts';
import { hasMessage } from './guards.ts';

export type AbortPhase = 'Acquire' | 'Queue' | 'Connect' | 'Read' | 'Write' | 'Settle' | 'Script' | 'Rpc' | 'Shutdown';

export class StoppedError extends TaggedError('Stopped')<{
	readonly reason: string;
	readonly message: string;
	readonly cause?: unknown;
}> {}

export type CleanupAttachment =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Failed'; readonly error: CleanupFailedError };

export const NONE_CLEANUP: CleanupAttachment = Object.freeze({ _tag: 'None' });

export class AbortedError extends TaggedError('Aborted')<{
	readonly reason: string;
	readonly phase: AbortPhase;
	readonly message: string;
	readonly cleanup: CleanupAttachment;
	readonly cause?: unknown;
}> {}

export class ConnectionFailedError extends TaggedError('ConnectionFailed')<{
	readonly message: string;
	readonly endpoint: string;
	readonly hint: string;
	readonly cleanup: CleanupAttachment;
	readonly cause?: unknown;
}> {}

export class CleanupFailedError extends TaggedError('CleanupFailed')<{
	readonly message: string;
	readonly failures: readonly CleanupStepFailure[];
}> {}

export function stoppedError(reason: string, cause?: unknown): StoppedError {
	return new StoppedError({ reason, message: reason, cause });
}

export function abortedError(
	phase: AbortPhase,
	reason: string,
	cleanup: CleanupAttachment = NONE_CLEANUP,
	cause?: unknown
): AbortedError {
	return new AbortedError({
		phase,
		reason,
		message: reason,
		cleanup,
		cause
	});
}

export function abortedFrom(
	phase: AbortPhase,
	cause: unknown,
	cleanup: CleanupAttachment = NONE_CLEANUP
): AbortedError {
	return abortedError(phase, formatUnknownError(cause), cleanup, cause);
}

export interface CleanupStepFailure {
	readonly step: string;
	readonly kind: 'Error' | 'ProcessTerminationUnconfirmed';
	readonly error: BrowserError;
}

export type BrowserError = CommandCause | CommandFailedError;

export type GateError = RefusedError | StoppedError | PageChangedError | PageHiddenError;
export type DriverError =
	| RefusedError
	| StoppedError
	| PageChangedError
	| PageCrashedError
	| AbortedError
	| CdpProtocolError
	| UnsupportedCapabilityError
	| CleanupFailedError
	| AcquisitionFailedError
	| HostDefectError;
export type MoveError = GateError | DriverError;
export type CallError = MoveError | CommandFailedError;
export type AcquireError = DriverError | ConfigError | LaunchFailedError | ConnectionFailedError;

export const PAGE_CHANGED_MESSAGE = 'The page changed; observe it again.';
export const WAIT_TIMEOUT_MESSAGES = {
	Shown: `Waited ${MAX_WAIT_MS / 1_000} s: the text did not show.`,
	Gone: `Waited ${MAX_WAIT_MS / 1_000} s: the text is still there.`
} as const;
export const STOPPED_LOAD_NOTICE = `A page load got no response in ${NAVIGATION_RESPONSE_TIMEOUT_MS / 1_000} s and was stopped.`;
// EDGE_CASE: Chromium and Playwright report a replaced document or detached frame only in these messages.
const DOCUMENT_GONE =
	/Cannot find (context with specified|object with) id|uniqueContextId not found|Inspected target navigated or closed|Execution context was destroyed|Frame was detached/;

export function isDocumentReplaced(error: CommandCause): boolean {
	return error._tag === 'PageChanged' || (error._tag === 'Refused' && error.reason === 'DocumentReplaced');
}

export function formatUnknownError(cause: unknown): string {
	try {
		return hasMessage(cause) ? cause.message : String(cause);
	} catch {
		return 'Unknown error.';
	}
}

export function stoppedFrom(cause: unknown): StoppedError {
	return stoppedError(formatUnknownError(cause), cause);
}

export type LaunchFailure =
	| { readonly _tag: 'SpawnFailed'; readonly message: string }
	| { readonly _tag: 'Exited'; readonly code: number }
	| { readonly _tag: 'Signalled'; readonly signal: string }
	| { readonly _tag: 'TimedOut'; readonly timeoutMs: number }
	| { readonly _tag: 'ProtocolFailed'; readonly message: string };

export type UnitProgress =
	| { readonly _tag: 'Single' }
	| { readonly _tag: 'Multi'; readonly applied: number; readonly total: number }
	| { readonly _tag: 'ViewOnly' };

export type CurrentUnitDisposition =
	| { readonly _tag: 'Idle' }
	| { readonly _tag: 'Prepared'; readonly stepIndex: number; readonly op: string; readonly units: UnitProgress }
	| { readonly _tag: 'Applied'; readonly stepIndex: number; readonly op: string; readonly units: UnitProgress }
	| {
			readonly _tag: 'SubmittedUncertain';
			readonly stepIndex: number;
			readonly op: string;
			readonly units: UnitProgress;
	  };

export interface CommandProgress {
	readonly completedSteps: number;
	readonly currentUnit: CurrentUnitDisposition;
	readonly partialOutput?: string;
}

export class InvalidArgumentsError extends TaggedError('InvalidArguments')<{
	readonly of: string;
	readonly message: string;
}> {}

export class RefusedError extends TaggedError('Refused')<{
	readonly message: string;
	readonly reason: 'Other' | 'DocumentReplaced';
	readonly cause?: unknown;
}> {
	constructor({
		message,
		reason = 'Other',
		cause
	}: {
		readonly message: string;
		readonly reason?: 'Other' | 'DocumentReplaced';
		readonly cause?: unknown;
	}) {
		super({ message, reason, cause });
	}
}

export class PageChangedError extends TaggedError('PageChanged')<{
	readonly message: string;
}> {}

export class PageCrashedError extends TaggedError('PageCrashed')<{
	readonly message: string;
	readonly recoveredUrl?: string;
}> {}

export class PageHiddenError extends TaggedError('PageHidden')<{
	readonly message: string;
	readonly visibilityVersion: number;
}> {}

export class LaunchFailedError extends TaggedError('LaunchFailed')<{
	readonly message: string;
	readonly executablePath: string;
	readonly args: readonly string[];
	readonly failure: LaunchFailure;
	readonly stderrTail: string;
	readonly hint: string;
	readonly cleanup: CleanupAttachment;
	readonly cause?: unknown;
}> {}

export class CdpProtocolError extends TaggedError('CdpProtocolError')<{
	readonly method: string;
	readonly code: number;
	readonly message: string;
	readonly route: 'Browser' | 'Target';
}> {}

export class UnsupportedCapabilityError extends TaggedError('UnsupportedCapability')<{
	readonly capability: string;
	readonly message: string;
}> {}

export class ConfigError extends TaggedError('ConfigError')<{
	readonly path?: string;
	readonly message: string;
	readonly hint: string;
	readonly cause?: unknown;
}> {}

export class HostDefectError extends TaggedError('HostDefect')<{
	readonly message: string;
	readonly cause: unknown;
}> {}

export class AcquisitionFailedError extends TaggedError('AcquisitionFailed')<{
	readonly message: string;
	readonly cause: BrowserError;
	readonly cleanup: Extract<CleanupAttachment, { readonly _tag: 'Failed' }>;
}> {}

export type CommandCause = AcquireError | PageHiddenError | InvalidArgumentsError;

export class CommandFailedError extends TaggedError('CommandFailed')<{
	readonly message: string;
	readonly cause: CommandCause;
	readonly progress: CommandProgress;
	readonly cleanup: CleanupAttachment;
}> {}

export function pageChangedError(): PageChangedError {
	return new PageChangedError({ message: PAGE_CHANGED_MESSAGE });
}

export function refusedError(message: string, cause?: unknown): RefusedError {
	return new RefusedError({ message, cause });
}

export function refusedFrom(cause: unknown): RefusedError {
	return refusedError(formatUnknownError(cause), cause);
}

export function driverFailure(cause: unknown): RefusedError {
	const message = formatUnknownError(cause);
	return DOCUMENT_GONE.test(message)
		? new RefusedError({ message: PAGE_CHANGED_MESSAGE, reason: 'DocumentReplaced', cause })
		: refusedError(message, cause);
}

export function hostDefect(cause: unknown): HostDefectError {
	return new HostDefectError({ message: 'Host operation failed.', cause });
}

export function emptyCommandProgress(): CommandProgress {
	return { completedSteps: 0, currentUnit: { _tag: 'Idle' } };
}

export function isUncertainWrite(progress: CommandProgress): boolean {
	return progress.currentUnit._tag === 'SubmittedUncertain';
}

export function errorMessage(error: BrowserError): string {
	switch (error._tag) {
		case 'CommandFailed':
			return errorMessage(error.cause);
		case 'Stopped':
			return error.reason;
		default:
			return error.message;
	}
}

export function extractCleanupFailure(error: BrowserError): CleanupAttachment {
	switch (error._tag) {
		case 'CleanupFailed':
			return { _tag: 'Failed', error };
		case 'AcquisitionFailed':
		case 'CommandFailed':
			return mergeCleanupErrors(extractCleanupFailure(error.cause), error.cleanup);
		case 'Aborted':
		case 'LaunchFailed':
		case 'ConnectionFailed':
			return error.cleanup;
		default:
			return NONE_CLEANUP;
	}
}

export function attachmentOf(result: Result<void, CleanupFailedError>): CleanupAttachment {
	return result.isErr() ? { _tag: 'Failed', error: result.error } : NONE_CLEANUP;
}

export function cleanupOf(failures: readonly CleanupStepFailure[]): CleanupAttachment {
	return failures.length === 0
		? NONE_CLEANUP
		: { _tag: 'Failed', error: new CleanupFailedError({ message: 'Browser cleanup failed.', failures }) };
}

export function cleanupFailures(attachment: CleanupAttachment): readonly CleanupStepFailure[] {
	return attachment._tag === 'Failed' ? attachment.error.failures : [];
}

export function mergeCleanupErrors(...attachments: readonly CleanupAttachment[]): CleanupAttachment {
	return cleanupOf(attachments.flatMap(cleanupFailures));
}

export function attachAcquisitionCleanup<E extends BrowserError>(
	cause: E,
	closed: Result<void, CleanupFailedError>
): E | AbortedError | AcquisitionFailedError {
	const cleanup = attachmentOf(closed);
	if (cleanup._tag === 'None') {
		return cause;
	}
	return cause._tag === 'Aborted'
		? abortedError(cause.phase, cause.reason, mergeCleanupErrors(cause.cleanup, cleanup), cause.cause)
		: new AcquisitionFailedError({ message: errorMessage(cause), cause, cleanup });
}

export function commandCause(error: BrowserError): CommandCause {
	return error._tag === 'CommandFailed' ? error.cause : error;
}

export function commandFailed(
	cause: CommandCause,
	progress: CommandProgress,
	cleanup: CleanupAttachment = NONE_CLEANUP
): CommandFailedError {
	return new CommandFailedError({ message: errorMessage(cause), cause, progress, cleanup });
}

export function callError(error: BrowserError, progress: CommandProgress): CallError {
	switch (error._tag) {
		case 'InvalidArguments':
		case 'ConfigError':
		case 'LaunchFailed':
		case 'ConnectionFailed':
			return finishFailure(error, progress, NONE_CLEANUP);
		default:
			return error;
	}
}

export function finishOperation<A>(
	outcome: Result<A, BrowserError>,
	progress: CommandProgress,
	cleanup: CleanupAttachment
): Result<A, CommandFailedError> {
	if (outcome.isOk()) {
		return cleanup._tag === 'None' ? Result.ok(outcome.value) : Result.err(commandFailed(cleanup.error, progress));
	}
	return Result.err(finishFailure(outcome.error, progress, cleanup));
}

export async function callHost<A>(
	work: () => Result<A, RefusedError> | Promise<Result<A, RefusedError>>
): Promise<Result<A, RefusedError>> {
	try {
		return await work();
	} catch (cause) {
		return Result.err(refusedFrom(cause));
	}
}

export function finishFailure(
	error: BrowserError,
	progress: CommandProgress,
	cleanup: CleanupAttachment,
	progressPolicy: 'Preserve' | 'Refresh' = 'Preserve'
): CommandFailedError {
	if (progressPolicy === 'Preserve' && error._tag === 'CommandFailed') {
		if (cleanup._tag === 'None') {
			return error;
		}
		progress = error.progress;
	}
	const cause = commandCause(error);
	const seen = new Set(cleanupFailures(extractCleanupFailure(cause)));
	const failures: CleanupStepFailure[] = [];
	let first: CleanupAttachment = NONE_CLEANUP;
	for (const attachment of error._tag === 'CommandFailed' ? [error.cleanup, cleanup] : [cleanup]) {
		if (attachment._tag === 'Failed') {
			if (first._tag === 'None') {
				first = attachment;
			}
			for (const entry of attachment.error.failures) {
				if (!seen.has(entry)) {
					seen.add(entry);
					failures.push(entry);
				}
			}
		}
	}
	const attached =
		first._tag === 'Failed' && failures.length > 0
			? { _tag: 'Failed' as const, error: new CleanupFailedError({ message: first.error.message, failures }) }
			: NONE_CLEANUP;
	return commandFailed(cause, progress, attached);
}

type TextProjection = (text: string) => string;

// EDGE_CASE: A stored error is already projected, so a later exit only reapplies `again`, for secrets registered since.
export interface ProjectedErrors {
	readonly errors: WeakSet<Error>;
	readonly again: TextProjection;
}

interface Rebuild {
	readonly text: TextProjection;
	readonly error: <E extends BrowserError>(error: E) => E;
	readonly cause: (cause: unknown) => BrowserError | Error | string | undefined;
}

const BROWSER_ERRORS = [
	InvalidArgumentsError,
	RefusedError,
	PageChangedError,
	PageCrashedError,
	PageHiddenError,
	StoppedError,
	AbortedError,
	LaunchFailedError,
	ConnectionFailedError,
	CdpProtocolError,
	UnsupportedCapabilityError,
	ConfigError,
	CleanupFailedError,
	AcquisitionFailedError,
	HostDefectError,
	CommandFailedError
];

function isBrowserError(cause: Error): cause is BrowserError {
	return BROWSER_ERRORS.some((errorClass) => cause instanceof errorClass);
}

export function transformErrorText<E extends BrowserError>(
	error: E,
	project: TextProjection,
	projected: ProjectedErrors
): E {
	const ancestors = new Set<Error>();
	let changed = false;
	function tracked(projection: TextProjection): TextProjection {
		return (value) => {
			const out = projection(value);
			changed ||= out !== value;
			return out;
		};
	}
	const again = tracked(projected.again);
	function rebuildError<N extends BrowserError>(source: N, inherited: TextProjection): N {
		// SAFETY: copyError rebuilds the same tagged class it is given.
		return rebuild(source, inherited) as N;
	}
	function rebuild(source: Error, inherited: TextProjection): BrowserError | Error {
		const text = projected.errors.has(source) ? again : inherited;
		const next: Rebuild = {
			text,
			error: (child) => rebuildError(child, text),
			cause(cause) {
				if (!(cause instanceof Error)) {
					return cause === undefined ? undefined : text(formatUnknownError(cause));
				}
				// EDGE_CASE: A cause that is its own ancestor ends the chain.
				return ancestors.has(cause) ? undefined : rebuild(cause, text);
			}
		};
		ancestors.add(source);
		const copy = isBrowserError(source) ? copyError(source, next) : copyForeign(source, next);
		ancestors.delete(source);
		// EDGE_CASE: TaggedError indents the cause's stack into its own, which would split a multi-line secret.
		if (source.stack !== undefined) {
			const [own = ''] = source.stack.split('\nCaused by: ', 1);
			const { cause } = copy;
			copy.stack =
				cause instanceof Error && cause.stack
					? `${text(own)}\nCaused by: ${cause.stack.replace(/\n/g, '\n  ')}`
					: text(own);
		}
		projected.errors.add(copy);
		return Object.freeze(copy);
	}
	const copy = rebuildError(error, tracked(project));
	return projected.errors.has(error) && !changed ? error : copy;
}

function copyForeign(source: Error, { text, cause }: Rebuild): Error {
	const nested = cause(source.cause);
	const copy = new Error(text(formatUnknownError(source)), nested === undefined ? undefined : { cause: nested });
	copy.name = text(source.name);
	return copy;
}

function transformAttachment(attachment: CleanupAttachment, rebuild: Rebuild): CleanupAttachment {
	return attachment._tag === 'None'
		? NONE_CLEANUP
		: Object.freeze({ _tag: 'Failed', error: rebuild.error(attachment.error) });
}

function copyError(error: BrowserError, rebuild: Rebuild): BrowserError {
	const { text: project } = rebuild;
	switch (error._tag) {
		case 'InvalidArguments':
			return new InvalidArgumentsError({ message: project(error.message), of: error.of });
		case 'Refused':
			return new RefusedError({
				message: project(error.message),
				reason: error.reason,
				cause: rebuild.cause(error.cause)
			});
		case 'PageChanged':
			return new PageChangedError({ message: project(error.message) });
		case 'PageCrashed':
			return new PageCrashedError(
				error.recoveredUrl === undefined
					? { message: project(error.message) }
					: { message: project(error.message), recoveredUrl: project(error.recoveredUrl) }
			);
		case 'PageHidden':
			return new PageHiddenError({ message: project(error.message), visibilityVersion: error.visibilityVersion });
		case 'Stopped':
			return stoppedError(project(error.reason), rebuild.cause(error.cause));
		case 'Aborted':
			return abortedError(
				error.phase,
				project(error.reason),
				transformAttachment(error.cleanup, rebuild),
				rebuild.cause(error.cause)
			);
		case 'ConnectionFailed':
			return new ConnectionFailedError({
				message: project(error.message),
				endpoint: project(error.endpoint),
				hint: project(error.hint),
				cleanup: transformAttachment(error.cleanup, rebuild),
				cause: rebuild.cause(error.cause)
			});
		case 'LaunchFailed': {
			const failure = error.failure;
			return new LaunchFailedError({
				message: project(error.message),
				executablePath: project(error.executablePath),
				args: Object.freeze(error.args.map((arg) => project(arg))),
				failure: Object.freeze(
					failure._tag === 'SpawnFailed' || failure._tag === 'ProtocolFailed'
						? { ...failure, message: project(failure.message) }
						: { ...failure }
				),
				stderrTail: project(error.stderrTail),
				hint: project(error.hint),
				cleanup: transformAttachment(error.cleanup, rebuild),
				cause: rebuild.cause(error.cause)
			});
		}
		case 'CdpProtocolError':
			return new CdpProtocolError({
				message: project(error.message),
				method: error.method,
				code: error.code,
				route: error.route
			});
		case 'UnsupportedCapability':
			return new UnsupportedCapabilityError({ message: project(error.message), capability: error.capability });
		case 'ConfigError': {
			const base = {
				message: project(error.message),
				hint: project(error.hint),
				cause: rebuild.cause(error.cause)
			};
			return new ConfigError(error.path === undefined ? base : { ...base, path: project(error.path) });
		}
		case 'HostDefect':
			return new HostDefectError({ message: project(error.message), cause: rebuild.cause(error.cause) });
		case 'AcquisitionFailed': {
			const cause = rebuild.error(error.cause);
			return new AcquisitionFailedError({
				message: errorMessage(cause),
				cause,
				cleanup: Object.freeze({ _tag: 'Failed', error: rebuild.error(error.cleanup.error) })
			});
		}
		case 'CleanupFailed':
			return new CleanupFailedError({
				message: project(error.message),
				failures: Object.freeze(
					error.failures.map((failure) =>
						Object.freeze({
							...failure,
							step: project(failure.step),
							error: rebuild.error(failure.error)
						})
					)
				)
			});
		case 'CommandFailed': {
			const { partialOutput, currentUnit, completedSteps } = error.progress;
			const progress = {
				completedSteps,
				currentUnit: Object.freeze(
					currentUnit._tag === 'Idle'
						? { ...currentUnit }
						: { ...currentUnit, units: Object.freeze({ ...currentUnit.units }) }
				)
			};
			return commandFailed(
				rebuild.error(error.cause),
				Object.freeze(
					partialOutput === undefined ? progress : { ...progress, partialOutput: project(partialOutput) }
				),
				transformAttachment(error.cleanup, rebuild)
			);
		}
	}
}
