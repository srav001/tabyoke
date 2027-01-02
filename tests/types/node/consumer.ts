import { Effect } from 'effect';
import * as root from 'tabyoke';
import * as effect from 'tabyoke/effect';

export type Consumer = [typeof root, typeof effect];

export const hostRefusal = new root.RefusedError({ message: 'Denied.' });

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
type ErrorIn<R> = R extends { readonly status: 'error'; readonly error: infer E } ? E : never;
type ErrorsOf<M> = M extends (...args: never[]) => infer R ? ErrorIn<Awaited<R>> : never;

type Session = root.BrowserSession;
type Host = Session['host'];
type Lease = ReturnType<Host['acquireViewerCast']>;
type OwnershipError = root.StoppedError | root.RefusedError;
type WatchError = root.StoppedError | root.AbortedError | root.RefusedError;

export type MethodErrors = [
	Expect<Equal<ErrorsOf<typeof root.createSession>, root.AcquireError>>,
	Expect<Equal<ErrorsOf<typeof root.resolveSessionPlan>, root.AbortedError | root.ConfigError>>,
	Expect<Equal<ErrorsOf<Session['ownership']>, OwnershipError>>,
	Expect<Equal<ErrorsOf<Session['dispatch']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Session['act']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Session['read']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Session['script']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Session['relaunchMode']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Session['downloads']>, root.AbortedError>>,
	Expect<Equal<ErrorsOf<Session['close']>, root.CleanupFailedError>>,
	Expect<Equal<ErrorsOf<Host['drive']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['take']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['closeHold']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['watch']>, WatchError>>,
	Expect<Equal<ErrorsOf<Host['fenceIdle']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['observeHandBack']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['answerPrompt']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['visit']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['reload']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['retarget']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['view']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['look']>, root.MoveError>>,
	Expect<Equal<ErrorsOf<Host['snapshot']>, root.MoveError>>,
	Expect<Equal<ErrorsOf<Host['captureSiteState']>, root.MoveError>>,
	Expect<Equal<ErrorsOf<Host['problem']>, root.MoveError>>,
	Expect<Equal<ErrorsOf<Host['restore']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['personInput']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['personNavigate']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['hoverIcon']>, root.MoveError>>,
	Expect<Equal<ErrorsOf<Host['applyViewerFiles']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['chooseFiles']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['readClipboardTemporary']>, root.CallError>>,
	Expect<Equal<ErrorsOf<Host['adoptRemoteDocument']>, root.MoveError>>,
	Expect<Equal<ErrorsOf<Lease['ready']>, root.DriverError>>,
	Expect<Equal<ErrorsOf<Lease['flush']>, root.DriverError>>,
	Expect<Equal<ErrorsOf<Lease['release']>, root.DriverError>>
];

export function watchFailure(error: ErrorsOf<Host['watch']>): string {
	switch (error._tag) {
		case 'Stopped':
		case 'Aborted':
			return error.reason;
		case 'Refused':
			return error.message;
		default: {
			const unreachable: never = error;
			return unreachable;
		}
	}
}

type Typed<E> = Exclude<E, root.HostDefectError>;
type FailureOf<M> = M extends (...args: never[]) => infer R ? Effect.Error<R> : Effect.Error<M>;
type Wrapped = effect.EffectBrowserSession;
type WrappedHost = Wrapped['host'];
type WrappedCall = Typed<root.CallError>;
type WrappedMove = Typed<root.MoveError>;

export type EffectErrors = [
	Expect<Equal<FailureOf<typeof effect.createSessionScoped>, Typed<root.AcquireError>>>,
	Expect<Equal<FailureOf<Wrapped['ownership']>, OwnershipError>>,
	Expect<Equal<FailureOf<Wrapped['dispatch']>, WrappedCall>>,
	Expect<Equal<FailureOf<Wrapped['act']>, WrappedCall>>,
	Expect<Equal<FailureOf<Wrapped['read']>, WrappedCall>>,
	Expect<Equal<FailureOf<Wrapped['script']>, WrappedCall>>,
	Expect<Equal<FailureOf<Wrapped['relaunchMode']>, WrappedCall>>,
	Expect<Equal<FailureOf<Wrapped['downloads']>, root.AbortedError>>,
	Expect<Equal<FailureOf<Wrapped['close']>, root.CleanupFailedError>>,
	Expect<Equal<FailureOf<WrappedHost['drive']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['take']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['closeHold']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['watch']>, WatchError>>,
	Expect<Equal<FailureOf<WrappedHost['fenceIdle']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['observeHandBack']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['answerPrompt']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['dismissBlockingPrompt']>, never>>,
	Expect<Equal<FailureOf<WrappedHost['visit']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['reload']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['retarget']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['view']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['look']>, WrappedMove>>,
	Expect<Equal<FailureOf<WrappedHost['snapshot']>, WrappedMove>>,
	Expect<Equal<FailureOf<WrappedHost['captureSiteState']>, WrappedMove>>,
	Expect<Equal<FailureOf<WrappedHost['problem']>, WrappedMove>>,
	Expect<Equal<FailureOf<WrappedHost['restore']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['personInput']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['personNavigate']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['hoverIcon']>, WrappedMove>>,
	Expect<Equal<FailureOf<WrappedHost['applyViewerFiles']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['chooseFiles']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['readClipboardTemporary']>, WrappedCall>>,
	Expect<Equal<FailureOf<WrappedHost['adoptRemoteDocument']>, WrappedMove>>,
	Expect<Equal<FailureOf<WrappedHost['acquireRecording']>, never>>,
	Expect<Equal<FailureOf<WrappedHost['acquireViewer']>, root.RefusedError>>,
	Expect<Equal<FailureOf<effect.EffectCastLease['ready']>, Typed<root.DriverError>>>,
	Expect<Equal<FailureOf<effect.EffectCastLease['flush']>, Typed<root.DriverError>>>
];

function ignore() {
	return Effect.void;
}

const driverCases = {
	Refused: ignore,
	Stopped: ignore,
	PageChanged: ignore,
	PageCrashed: ignore,
	Aborted: ignore,
	CdpProtocolError: ignore,
	UnsupportedCapability: ignore,
	CleanupFailed: ignore,
	AcquisitionFailed: ignore
};
const moveCases = { ...driverCases, PageHidden: ignore };
const callCases = { ...moveCases, CommandFailed: ignore };

export function handled(
	session: Wrapped,
	lease: effect.EffectCastLease,
	options: effect.EffectSessionOptions,
	sizes: Parameters<WrappedHost['acquireViewer']>[0]
) {
	return {
		call: session.dispatch('browser_read', {}).pipe(Effect.catchTags(callCases)),
		move: session.host.look.pipe(Effect.catchTags(moveCases)),
		driver: lease.flush.pipe(Effect.catchTags(driverCases)),
		acquire: effect.createSessionScoped(options).pipe(
			Effect.catchTags({
				...driverCases,
				ConfigError: ignore,
				LaunchFailed: ignore,
				ConnectionFailed: ignore
			})
		),
		watch: session.host
			.watch({ session: 'a', order: 1 }, 0, 0)
			.pipe(Effect.catchTags({ Stopped: ignore, Aborted: ignore, Refused: ignore })),
		ownership: session.ownership.pipe(Effect.catchTags({ Stopped: ignore, Refused: ignore })),
		downloads: session.downloads({ _tag: 'ListAll' }).pipe(Effect.catchTags({ Aborted: ignore })),
		close: session.close().pipe(Effect.catchTags({ CleanupFailed: ignore })),
		viewer: session.host.acquireViewer(sizes).pipe(Effect.catchTags({ Refused: ignore }))
	};
}

type Handled = ReturnType<typeof handled>;

export type Exhaustive = Expect<Equal<{ [K in keyof Handled]: Effect.Error<Handled[K]> }[keyof Handled], never>>;
