import { setTimeout as sleep } from 'node:timers/promises';

import { Result } from 'better-result';
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Queue, Scope, Stream } from 'effect';
import { expect, test } from 'vite-plus/test';

import type { CleanupReporter } from '../../src/core/cleanup.ts';
import type { AppTargetState } from '../../src/core/control.ts';
import type {
	AcquiredBrowser,
	BrowserDriver,
	DocumentDriver,
	DocumentLease,
	DriverAcquireContext,
	DriverBindingState,
	DriverSelection
} from '../../src/core/driver.ts';
import { abortedError, CleanupFailedError, hostDefect, HostDefectError, refusedError } from '../../src/core/errors.ts';
import type { BrowserError, DriverError } from '../../src/core/errors.ts';
import type { PageFunctionResult } from '../../src/core/page-functions.ts';
import { grantStatus, verifyGrant } from '../../src/core/session-machine.ts';
import type { DocumentGrant, DocumentIdentity, PeerId, RemoteSurface } from '../../src/core/session-machine.ts';
import { EMPTY_ACTIVITY } from '../../src/core/settle.ts';
import { createStateCell } from '../../src/core/signal.ts';
import {
	browserSessionLayer,
	BrowserSessionService,
	createSessionScoped,
	fromCoreTask
} from '../../src/effect/index.ts';
import type {
	EffectAppTargetHost,
	EffectBrowserSession,
	EffectHostDriverSource,
	EffectSessionOptions,
	LateDisposer
} from '../../src/effect/index.ts';
import { browserDriver, documentDriver, fixtureDocument, unexpected } from '../fixtures/core.ts';
import { contract } from '../fixtures/policy.ts';

const shared = { _tag: 'Shared' } as const;
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 40, 0, 80, 1, 1, 0x11, 0]);
const digest: PageFunctionResult<'pageDigest'> = {
	title: 'Fixture',
	axFallback: { _tag: 'Skip' },
	top: 0,
	left: 0,
	height: 800,
	view: 800,
	domRevision: 1,
	headings: ['Test'],
	outline: [],
	refs: []
};

interface Counts {
	acquired: number;
	disposed: number;
	finalized: number;
	leases: number;
	retired: number;
	starts: number;
	stops: number;
}

function cleanupError(step: string): CleanupFailedError {
	return new CleanupFailedError({
		message: `${step} failed`,
		failures: [{ step, kind: 'Error', error: refusedError(step) }]
	});
}

function fakeBrowser(
	stopReply: () => Promise<Result<void, DriverError>> = async () => Result.ok(),
	overrides: Partial<DocumentDriver> = {},
	backingOverrides: Partial<BrowserDriver> = {}
) {
	const counts: Counts = { acquired: 0, disposed: 0, finalized: 0, leases: 0, retired: 0, starts: 0, stops: 0 };
	const selected = fixtureDocument();
	const publication = createStateCell({
		url: selected.url,
		viewport: selected.viewport,
		framePublication: selected.framePublication
	});
	const activity = createStateCell(EMPTY_ACTIVITY);
	const remote = createStateCell<() => RemoteSurface>(() => ({ _tag: 'Idle' }));
	const driver: DocumentDriver = {
		...documentDriver,
		screencast: {
			_tag: 'Available',
			operations: {
				async startCast({ attemptId, source }) {
					counts.starts++;
					const done = Promise.withResolvers<Result<void, DriverError>>();
					return Result.ok({
						id: attemptId,
						source,
						requestFlush: async () => Result.ok(),
						async stop() {
							counts.stops++;
							const stopped = await stopReply();
							done.resolve(stopped);
							return stopped;
						},
						done: done.promise
					});
				}
			}
		},
		publication: () => publication.get(),
		subscribePublication: (listener) => publication.subscribe(listener),
		activityNow: () => activity.get(),
		subscribeActivity: (listener) => activity.subscribe(listener),
		subscribePrompts: () => () => {},
		// SAFETY: This fake accepts only pageDigest, and returns its exact typed result.
		evaluate: (async () => Result.ok(digest)) as DocumentDriver['evaluate'],
		startQuiet: () => ({
			token: 1,
			result: Promise.resolve(Result.ok({ _tag: 'Quiet' as const, revision: 0 })),
			physicallySettled: Promise.resolve(),
			cancelWait: { _tag: 'Unsupported' },
			retireLease: async () => Result.ok()
		}),
		image: async () => Result.ok(jpeg),
		readSiteState: unexpected,
		...overrides
	};
	function lease(grant: DocumentGrant): DocumentLease {
		counts.leases++;
		return {
			id: grant.grantId,
			grant,
			driver,
			async dispose() {
				counts.retired++;
				return Result.ok();
			}
		};
	}
	const selection = createStateCell<DriverSelection>({
		_tag: 'Selected',
		selectionId: 1,
		generation: selected.generation,
		grant: selected.grant,
		acquire: async () => Result.ok(lease(selected.grant))
	});
	const backing: BrowserDriver = {
		...browserDriver,
		bindingAuthority: {
			status: (grant) => grantStatus(remote.get()(), grant),
			verify: (grant, required) => verifyGrant(remote.get()(), grant, required)
		},
		subscribeSelection: (listener) => selection.subscribe(listener),
		subscribeDiagnostics: () => () => {},
		subscribeCursor: () => () => {},
		...backingOverrides
	};
	const binding = createStateCell<DriverBindingState>({
		_tag: 'Live',
		childId: 1,
		ownership: { _tag: 'HostDriver', kind: 'Fake' },
		driver: backing
	});
	function browser(close: AcquiredBrowser['close'] = async () => Result.ok()): AcquiredBrowser {
		return {
			binding: { current: () => binding.get(), subscribe: (listener) => binding.subscribe(listener) },
			ownership: { _tag: 'HostDriver', kind: 'Fake' },
			replacement: { _tag: 'Unavailable' },
			close() {
				counts.disposed++;
				return close();
			}
		};
	}
	const finalizer = Effect.acquireRelease(
		Effect.sync(() => {
			counts.acquired++;
		}),
		() =>
			Effect.sync(() => {
				counts.finalized++;
			})
	);
	function source<R = never>(
		acquire: (ctx: DriverAcquireContext) => ReturnType<EffectHostDriverSource<R>['acquire']> = () =>
			finalizer.pipe(Effect.map(() => browser()))
	): EffectHostDriverSource<R> {
		return { _tag: 'EffectDriver', declared: driver.capabilities, acquire };
	}
	return { counts, binding, remote, lease, browser, finalizer, source };
}

function options<R = never>(
	source: EffectSessionOptions<R>['source'],
	overrides: Partial<EffectSessionOptions<R>> = {}
): EffectSessionOptions<R> {
	return {
		source,
		scripting: 'Withheld',
		defaultScreenshot: 'None',
		appTarget: { _tag: 'StaticWeb' },
		completion: { _tag: 'Disabled' },
		credentials: { _tag: 'Disabled' },
		sourceConstants: { _tag: 'Disabled' },
		uploads: { _tag: 'Denied' },
		recoveryUrl: { _tag: 'CurrentUrl' },
		hooks: {},
		...overrides
	};
}

const APP_SPEC = {
	epoch: 0,
	app: 0,
	address: 'a',
	upstream: 'http://127.0.0.1:1/',
	publicOrigin: 'https://app.test'
};

function appState(sourceRevision: number, refreshFloor: number): AppTargetState {
	return { _tag: 'AppTarget', target: { _tag: 'Stable', spec: APP_SPEC }, sourceRevision, refreshFloor };
}

function appHost(currentAndChanges: Stream.Stream<AppTargetState>): EffectAppTargetHost {
	return {
		currentAndChanges,
		retarget: () => Effect.die(new Error('unused')),
		publicUrl: (url) => url,
		publicText: (text) => text
	};
}

function trackedAppHost(order: string[]) {
	const streams = { active: 0 };
	const host = appHost(
		Stream.callback<AppTargetState>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					streams.active++;
					Queue.offerUnsafe(queue, appState(1, 0));
				}),
				() =>
					Effect.sync(() => {
						streams.active--;
						order.push('stream ended');
					})
			)
		)
	);
	return { appTarget: { _tag: 'Host', host } as const, streams };
}

function reports() {
	const errors: CleanupFailedError[] = [];
	const reporter: CleanupReporter = { _tag: 'Callback', fn: (error) => errors.push(error) };
	return { errors, reporter };
}

async function interruptThenRelease(fiber: Fiber.Fiber<unknown, unknown>, release: () => void) {
	let returned = false;
	const interrupted = Effect.runPromise(Fiber.interrupt(fiber)).then(() => {
		returned = true;
	});
	await sleep(20);
	const early = returned;
	release();
	await interrupted;
	return { early, exit: await Effect.runPromise(Fiber.await(fiber)) };
}

test('effect-bridge-interrupted-late-ok-late-err-cleanup-and-defect', async function () {
	async function probe<A>(late: () => Promise<Result<A, DriverError>>, disposer: LateDisposer<A>) {
		const { errors, reporter } = reports();
		let resolved = 0;
		const fiber = Effect.runFork(
			fromCoreTask(
				async () => {
					await sleep(50);
					resolved++;
					return late();
				},
				disposer,
				reporter
			)
		);
		await sleep(5);
		const startedAt = performance.now();
		await Effect.runPromise(Fiber.interrupt(fiber));
		return {
			errors,
			resolved,
			joinedMs: performance.now() - startedAt,
			exit: await Effect.runPromise(Fiber.await(fiber))
		};
	}
	let closes = 0;
	const session = {
		async close() {
			await sleep(5);
			closes++;
			return Result.ok();
		}
	};
	const ok = await probe(async () => Result.ok(session), { _tag: 'Dispose', fn: (value) => value.close() });
	expect({ closes, resolved: ok.resolved, errors: ok.errors.length }).toEqual({ closes: 1, resolved: 1, errors: 0 });

	const cleanup = cleanupError('late cleanup');
	const err = await probe(
		async () => Result.err(abortedError('Acquire', 'cancelled', { _tag: 'Failed', error: cleanup })),
		{ _tag: 'None' }
	);
	// EDGE_CASE: Tagged errors are iterable, so deep equality would run them as generators; compare identities.
	expect(err.errors.map((error) => error === cleanup)).toEqual([true]);
	expect(err.resolved).toBe(1);

	const died = await probe(() => Promise.reject(new Error('boom')), { _tag: 'None' });
	expect.assert(Exit.isFailure(died.exit));
	expect(Cause.hasInterrupts(died.exit.cause)).toBe(true);
	expect(
		died.exit.cause.reasons.flatMap((reason) => (Cause.isDieReason(reason) ? [String(reason.defect)] : []))
	).toEqual(['Error: boom']);

	const disposalFailure = cleanupError('dispose late value');
	const failed = await probe(async () => Result.ok(1), {
		_tag: 'Dispose',
		fn: async () => Result.err(disposalFailure)
	});
	expect(failed.errors.map((error) => error === disposalFailure)).toEqual([true]);
	console.info(
		'bridge interrupt join ms',
		[ok, err, died, failed].map((result) => Math.round(result.joinedMs))
	);
});

function defects<A, E>(exit: Exit.Exit<A, E>): unknown[] {
	expect.assert(Exit.isFailure(exit));
	expect(Cause.hasFails(exit.cause)).toBe(false);
	return exit.cause.reasons.flatMap((reason) => (Cause.isDieReason(reason) ? [reason.defect] : []));
}

test('a top-level host defect dies with the core error, which keeps the thrown object', async function () {
	const thrown = new Error('host broke');
	const defect = hostDefect(thrown);
	const exit = await Effect.runPromiseExit(
		fromCoreTask(async () => Result.err(defect), { _tag: 'None' }, reports().reporter)
	);
	const [died] = defects(exit);
	expect(died === defect).toBe(true);
	expect(defect.cause === thrown).toBe(true);

	const fake = fakeBrowser();
	const acquired = await Effect.runPromiseExit(
		Effect.scoped(createSessionScoped(options(fake.source(() => Effect.die(new Error('acquire defect'))))))
	);
	const [error] = defects(acquired);
	expect.assert(error instanceof HostDefectError);
	expect.assert(error.cause instanceof Error);
	expect(error.cause.message).toBe('acquire defect');
});

test('interrupting a dispatch fiber stops the physical wait and reports the late failure once', async function () {
	const started = Promise.withResolvers<void>();
	const physical = Promise.withResolvers<void>();
	const stops: string[] = [];
	const fake = fakeBrowser(undefined, {
		capabilities: {
			...documentDriver.capabilities,
			operations: { steps: new Set(['ActWait']), reads: new Set(), bridge: new Set() }
		},
		startQuiet: () => {
			started.resolve();
			return {
				token: 1,
				result: new Promise(() => {}),
				physicallySettled: physical.promise,
				cancelWait: {
					_tag: 'Supported',
					send: async () => {
						stops.push('cancel');
						physical.reject(new Error('Quiet wait lost.'));
						return Result.ok();
					}
				},
				retireLease: async () => Result.ok()
			};
		}
	});
	const reported: CleanupFailedError[] = [];
	const seen = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const session = yield* createSessionScoped(
					options(fake.source(), { hooks: { onCleanupError: (error) => reported.push(error) } })
				);
				yield* Stream.runHead(Stream.filter(session.slots, (slot) => slot._tag === 'Ready'));
				const fiber = yield* Effect.forkChild(
					session.dispatch('browser_act', { steps: [{ action: 'wait', milliseconds: 10_000 }] })
				);
				yield* Effect.promise(() => started.promise);
				yield* Fiber.interrupt(fiber);
				const exit = yield* Fiber.await(fiber);
				yield* Effect.sleep(20);
				return { exit, retired: fake.counts.retired, reports: reported.length };
			})
		)
	);
	expect.assert(Exit.isFailure(seen.exit));
	expect(Cause.hasInterruptsOnly(seen.exit.cause)).toBe(true);
	expect({ stops, retired: seen.retired, reports: seen.reports }).toEqual({
		stops: ['cancel'],
		retired: 1,
		reports: 1
	});
});

test('effect-reverse-scoped-lifetime: success, cancellation and late acquisition', async function () {
	const success = fakeBrowser();
	const inside = await Effect.runPromise(
		Effect.scoped(
			createSessionScoped(options(success.source())).pipe(
				Effect.flatMap((session) => session.ownership),
				Effect.map((ownership) => ({ ownership, ...success.counts }))
			)
		)
	);
	expect(inside).toMatchObject({ ownership: { _tag: 'HostDriver' }, disposed: 0, finalized: 0 });
	expect(success.counts).toMatchObject({ acquired: 1, disposed: 1, finalized: 1 });

	const cancelled = fakeBrowser();
	const pending = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const cancelledFiber = Effect.runFork(
		Effect.scoped(
			createSessionScoped(
				options(
					cancelled.source(() =>
						cancelled.finalizer.pipe(
							Effect.andThen(Effect.sync(entered.resolve)),
							Effect.andThen(Effect.promise(() => pending.promise)),
							Effect.map(() => cancelled.browser())
						)
					)
				)
			)
		)
	);
	await entered.promise;
	await Effect.runPromise(Fiber.interrupt(cancelledFiber));
	expect(cancelled.counts).toMatchObject({ acquired: 1, disposed: 0, finalized: 1 });

	// EDGE_CASE: Effect drops the value of an interrupted acquisition; only the host's scope release can reach it.
	const late = fakeBrowser();
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const lateFiber = Effect.runFork(
		Effect.scoped(
			createSessionScoped(
				options(
					late.source(() =>
						late.finalizer.pipe(
							Effect.andThen(Effect.sync(started.resolve)),
							Effect.andThen(Effect.uninterruptible(Effect.promise(() => gate.promise))),
							Effect.map(() => late.browser())
						)
					)
				)
			)
		)
	);
	await started.promise;
	const joined = await interruptThenRelease(lateFiber, gate.resolve);
	expect(joined.early).toBe(false);
	expect(late.counts).toMatchObject({ acquired: 1, disposed: 0, finalized: 1, leases: 0 });

	const delivered = fakeBrowser();
	const deliveredFiber: Fiber.Fiber<unknown, unknown> = Effect.runFork(
		Effect.scoped(
			createSessionScoped(
				options(
					delivered.source(() =>
						delivered.finalizer.pipe(
							Effect.map(() => {
								// EDGE_CASE: The microtask runs after the host effect succeeded and before its delivery.
								queueMicrotask(() => deliveredFiber.interruptUnsafe());
								return delivered.browser();
							})
						)
					)
				)
			).pipe(Effect.andThen(Effect.never))
		)
	);
	const deliveredExit = await Effect.runPromise(Fiber.await(deliveredFiber));
	expect(Exit.isFailure(deliveredExit)).toBe(true);
	expect(delivered.counts).toMatchObject({ acquired: 1, disposed: 1, finalized: 1, leases: 0 });
	console.info('success/cancel/late/delivered', success.counts, cancelled.counts, late.counts, delivered.counts);
});

test('effect-reverse-scoped-lifetime: immediate interruption and simultaneous close/scope exit', async function () {
	const immediate = fakeBrowser();
	const exit = await Effect.runPromiseExit(
		Effect.scoped(createSessionScoped(options(immediate.source())).pipe(Effect.andThen(Effect.interrupt)))
	);
	expect(Exit.isFailure(exit)).toBe(true);
	expect(immediate.counts).toMatchObject({ acquired: 1, disposed: 1, finalized: 1 });

	const racing = fakeBrowser();
	const ended = await Effect.runPromise(
		Effect.scoped(
			createSessionScoped(options(racing.source())).pipe(
				Effect.tap((session) => Effect.forkScoped(session.close('racing'), { startImmediately: true })),
				Effect.tap((session) =>
					Effect.all([session.close('one'), session.close('two')], { concurrency: 'unbounded' })
				),
				Effect.flatMap((session) => Effect.exit(session.ownership))
			)
		)
	);
	expect(Exit.isFailure(ended)).toBe(true);
	expect(racing.counts).toMatchObject({ acquired: 1, disposed: 1, finalized: 1 });
	console.info('immediate/racing', immediate.counts, racing.counts);
});

test('effect-reverse-scoped-lifetime: failed disposal still runs the scope finalizer', async function () {
	for (const [name, close] of [
		['typed', async () => Result.err(cleanupError('typed disposal'))],
		['rejected', () => Promise.reject(new Error('rejected disposal'))]
	] as const) {
		const fake = fakeBrowser();
		const reported: CleanupFailedError[] = [];
		const exit = await Effect.runPromise(
			Effect.scoped(
				createSessionScoped(
					options(
						fake.source(() => fake.finalizer.pipe(Effect.map(() => fake.browser(close)))),
						{ hooks: { onCleanupError: (error) => reported.push(error) } }
					)
				)
			)
		).then(() => 'closed');
		expect(exit).toBe('closed');
		expect(fake.counts).toMatchObject({ disposed: 1, finalized: 1 });
		expect(reported).toHaveLength(1);
		const messages: string[] = [];
		for (const failure of reported[0]?.failures ?? []) {
			messages.push(failure.error.message);
		}
		expect(messages.join()).toContain(`${name} disposal`);
	}
});

test('effect-reverse-scoped-lifetime: mixed defect and typed failure keep the whole redacted cause', async function () {
	const secret = 'effect-host-private-secret';
	const fake = fakeBrowser();
	const mixed = Cause.combine(
		Cause.fail(refusedError(`typed part ${secret}`)),
		Cause.die(new Error(`defect part ${secret}`))
	);
	const died = await Effect.runPromiseExit(
		Effect.scoped(
			createSessionScoped(
				options(
					fake.source((ctx) =>
						Effect.sync(() => ctx.privacy.registerPrivate(secret)).pipe(
							Effect.andThen(fake.finalizer),
							Effect.andThen(Effect.failCause(mixed))
						)
					)
				)
			)
		)
	);
	const [error] = defects(died);
	expect.assert(error instanceof HostDefectError);
	expect(error.cause).toContain('typed part');
	expect(error.cause).toContain('defect part');
	expect(error.cause).not.toContain(secret);
	expect(fake.counts).toMatchObject({ disposed: 0, finalized: 1 });

	const dirty = fakeBrowser();
	const primary = await Effect.runPromise(
		Effect.flip(
			Effect.scoped(
				createSessionScoped(
					options(
						dirty.source(() =>
							Effect.addFinalizer(() => Effect.die(new Error('finalizer defect'))).pipe(
								Effect.andThen(Effect.fail(refusedError('typed primary')))
							)
						)
					)
				)
			)
		)
	);
	expect.assert(primary._tag === 'AcquisitionFailed');
	expect(primary.cause).toMatchObject({ _tag: 'Refused', message: 'typed primary' });
	expect(primary.cleanup.error.failures).toMatchObject([
		{ step: 'close host acquisition scope', error: { cause: { message: 'finalizer defect' } } }
	]);
});

test('effect-reverse-scoped-lifetime: a cancelled remote lease adoption disposes exactly the late lease', async function () {
	const fake = fakeBrowser();
	const disposed = { late: 0, successor: 0 };
	const gate = Promise.withResolvers<void>();
	const leasing = Promise.withResolvers<void>();
	const demand = Promise.withResolvers<Extract<DocumentGrant, { readonly _tag: 'Remote' }>>();
	function counted(grant: DocumentGrant, name: 'late' | 'successor'): DocumentLease {
		return {
			...fake.lease(grant),
			async dispose() {
				disposed[name]++;
				return Result.ok();
			}
		};
	}
	const outcome = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const session = yield* createSessionScoped(
					options(fake.source(), { view: { _tag: 'Page', forms: 'Direct' } })
				);
				fake.remote.set(() => Effect.runSync(session.host.current).remote);
				yield* Stream.runForEach(session.host.remoteDemand, (event) => {
					if (event._tag === 'Drive') {
						return session.host.reportRemoteEvent({ _tag: 'DriveAcked', drive: event.drive });
					}
					return Effect.sync(() => {
						if (event._tag === 'Adopt') {
							demand.resolve(event.grant);
						}
					});
				}).pipe(Effect.forkScoped);
				// SAFETY: This test owns its only peer ID.
				const id = 1 as PeerId;
				yield* session.host.reportRemoteEvent({
					_tag: 'Peer',
					peer: { id, document: 1, targetEpoch: 0 },
					sequence: 1,
					change: { _tag: 'Hello', visibility: 'Visible' }
				});
				const turn = { session: 'remote', order: 1 };
				const drive = yield* session.host
					.drive({ _tag: 'Activate', turn, attribution: shared })
					.pipe(Effect.forkScoped);
				const grant = yield* Effect.promise(() => demand.promise);
				const pending = yield* session.host
					.adoptRemoteDocument(
						grant,
						Effect.acquireRelease(
							Effect.sync(leasing.resolve).pipe(
								Effect.andThen(Effect.promise(() => gate.promise)),
								Effect.map(() => counted(grant, 'late'))
							),
							(lease) => Effect.promise(() => lease.dispose())
						)
					)
					.pipe(Effect.forkScoped);
				yield* Effect.promise(() => leasing.promise);
				const joined = yield* Effect.promise(() => interruptThenRelease(pending, gate.resolve));
				const afterLate = { ...disposed };
				const installed: DocumentIdentity = yield* session.host.adoptRemoteDocument(
					grant,
					Effect.sync(() => counted(grant, 'successor'))
				);
				const activated = yield* Fiber.join(drive);
				yield* Effect.promise(() => sleep(20));
				return { joined, afterLate, installed, activated, beforeExit: { ...disposed } };
			})
		)
	);
	expect(outcome.joined.early).toBe(false);
	expect(outcome.afterLate).toEqual({ late: 1, successor: 0 });
	expect(outcome.installed.grant._tag).toBe('Remote');
	expect(outcome.activated._tag).toBe('Activated');
	expect(outcome.beforeExit).toEqual({ late: 1, successor: 0 });
	expect(disposed).toEqual({ late: 1, successor: 1 });
	console.info('remote adoption', outcome.afterLate, disposed);
});

test('effect-reverse-scoped-lifetime: the app snapshot precedes the first exposed current', async function () {
	const fake = fakeBrowser();
	const seen: number[] = [];
	const order: string[] = [];
	const retargets: string[] = [];
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const states = yield* Queue.unbounded<AppTargetState>();
				const host: EffectAppTargetHost = {
					currentAndChanges: Stream.fromQueue(states),
					retarget: (url) => {
						retargets.push(url);
						return Effect.fail(refusedError('retarget refused by the host'));
					},
					publicUrl: (url) => url,
					publicText: (text) => text
				};
				yield* Effect.sleep(30).pipe(
					Effect.andThen(Effect.sync(() => order.push('initial offered'))),
					Effect.andThen(Queue.offer(states, appState(7, 0))),
					Effect.forkScoped
				);
				let context: DriverAcquireContext | undefined;
				const session = yield* createSessionScoped(
					options(
						fake.source((ctx) => {
							context = ctx;
							order.push('driver acquire');
							seen.push(ctx.sourceRevision());
							return Effect.succeed(fake.browser());
						}),
						{ appTarget: { _tag: 'Host', host } }
					)
				);
				yield* Queue.offer(states, appState(8, 0));
				yield* Effect.sleep(20);
				seen.push(context?.sourceRevision() ?? -1);
				const refused = yield* Effect.flip(session.host.retarget('http://127.0.0.1:2/', { _tag: 'None' }));
				expect(refused).toMatchObject({ message: 'retarget refused by the host' });
			})
		)
	);
	expect(order).toEqual(['initial offered', 'driver acquire']);
	expect(seen).toEqual([7, 8]);
	expect(retargets).toEqual(['http://127.0.0.1:2/']);

	const empty = await Effect.runPromiseExit(
		Effect.scoped(
			createSessionScoped(
				options(fake.source(), {
					appTarget: {
						_tag: 'Host',
						host: {
							currentAndChanges: Stream.empty,
							retarget: () => Effect.die(new Error('unused')),
							publicUrl: (url) => url,
							publicText: (text) => text
						}
					}
				})
			)
		)
	);
	expect.assert(Exit.isFailure(empty));
	expect(Cause.pretty(empty.cause)).toContain('ended before its first state');
});

test('effect-reverse-scoped-lifetime: cast leases leave 0 size listeners and 0 demand', async function () {
	const fake = fakeBrowser();
	let sizeListeners = 0;
	let emit: (width: number) => void = unexpected;
	const sizes = Stream.callback<{ readonly _tag: 'Capped'; readonly width: number; readonly height: number }>(
		(queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					sizeListeners++;
					emit = (width) => {
						Queue.offerUnsafe(queue, { _tag: 'Capped', width, height: 600 });
					};
					emit(800);
				}),
				() =>
					Effect.sync(() => {
						sizeListeners--;
					})
			)
	);
	const inside = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const session = yield* createSessionScoped(options(fake.source()));
				yield* Stream.runHead(Stream.filter(session.slots, (slot) => slot._tag === 'Ready'));
				const viewed = yield* Effect.scoped(
					Effect.gen(function* () {
						const lease = yield* session.host.acquireViewer(sizes);
						const ready = yield* lease.ready;
						yield* Effect.sync(() => emit(1024));
						yield* Effect.sleep(20);
						yield* lease.ready;
						const flushed = yield* lease.flush;
						const frame = yield* Stream.runHead(lease.frames);
						return { ready, flushed, frame: frame._tag, sizeListeners, ...fake.counts };
					})
				);
				const afterViewer = { sizeListeners, starts: fake.counts.starts, stops: fake.counts.stops };
				const recorded = yield* Effect.scoped(
					Effect.gen(function* () {
						const lease = yield* session.host.acquireRecording;
						return { ready: yield* lease.ready, latest: yield* lease.latest };
					})
				);
				yield* Effect.sleep(20);
				return { viewed, afterViewer, recorded, stops: fake.counts.stops, starts: fake.counts.starts };
			})
		)
	);
	expect(inside.viewed).toMatchObject({ ready: 'Live', frame: 'Some', sizeListeners: 1, starts: 2, stops: 1 });
	expect(inside.afterViewer).toEqual({ sizeListeners: 0, starts: 2, stops: 2 });
	expect(inside.recorded).toEqual({ ready: 'Live', latest: { _tag: 'Idle' } });
	expect({ starts: inside.starts, stops: inside.stops }).toEqual({ starts: 3, stops: 3 });
	console.info('viewer', inside.afterViewer, 'all casts', { starts: inside.starts, stops: inside.stops });
});

test('a viewer scope exit joins the physical screencast stop, and the session reports its failure once', async function () {
	for (const ending of ['Stopped', 'Failed'] as const) {
		const stopped = Promise.withResolvers<Result<void, DriverError>>();
		const stopping = Promise.withResolvers<void>();
		const fake = fakeBrowser(() => {
			stopping.resolve();
			return stopped.promise;
		});
		const reported: CleanupFailedError[] = [];
		const seen = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const session = yield* createSessionScoped(
						options(fake.source(), { hooks: { onCleanupError: (error) => reported.push(error) } })
					);
					yield* Stream.runHead(Stream.filter(session.slots, (slot) => slot._tag === 'Ready'));
					const first = yield* Scope.make();
					const second = yield* Scope.make();
					const lease = yield* Scope.provide(session.host.acquireRecording, first);
					yield* Scope.provide(session.host.acquireRecording, second);
					yield* lease.ready;
					yield* Scope.close(first, Exit.void);
					const shared = fake.counts.stops;
					let closed = false;
					const closing = yield* Effect.forkChild(
						Scope.close(second, Exit.void).pipe(
							Effect.tap(() =>
								Effect.sync(() => {
									closed = true;
								})
							)
						)
					);
					yield* Effect.promise(() => stopping.promise);
					yield* Effect.sleep(20);
					const early = closed;
					const stops = fake.counts.stops;
					stopped.resolve(
						ending === 'Stopped' ? Result.ok() : Result.err(refusedError('Stop was not confirmed.'))
					);
					yield* Fiber.join(closing);
					return { shared, early, stops, closed, reportsAtLeaseExit: reported.length };
				})
			)
		);
		expect(seen).toEqual({ shared: 0, early: false, stops: 1, closed: true, reportsAtLeaseExit: 0 });
		expect(reported.map((error) => error.failures.map((failure) => failure.error.message))).toEqual(
			ending === 'Stopped' ? [] : [['Stop was not confirmed.']]
		);
	}
});

test('an interrupted host write leaves the write queue at once', async function () {
	const quiet = Promise.withResolvers<Result<{ _tag: 'Quiet'; revision: number }, DriverError>>();
	const fake = fakeBrowser(async () => Result.ok(), {
		capabilities: {
			...documentDriver.capabilities,
			operations: { steps: new Set(['ActWait']), reads: new Set(), bridge: new Set() }
		},
		startQuiet: () => ({
			token: 1,
			result: quiet.promise,
			physicallySettled: Promise.resolve(),
			cancelWait: { _tag: 'Unsupported' },
			retireLease: async () => Result.ok()
		})
	});
	const waited: number[] = [];
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				// EDGE_CASE: Only an attached page behind the refresh floor queues a host reload.
				const session = yield* createSessionScoped(
					options(fake.source(), {
						view: { _tag: 'Page', forms: 'Direct' },
						appTarget: { _tag: 'Host', host: appHost(Stream.succeed(appState(5, 10))) }
					})
				);
				fake.remote.set(() => Effect.runSync(session.host.current).remote);
				yield* Stream.runForEach(session.host.remoteDemand, (event) => {
					if (event._tag === 'Drive') {
						return session.host.reportRemoteEvent({ _tag: 'DriveAcked', drive: event.drive });
					}
					return event._tag === 'Adopt'
						? session.host.adoptRemoteDocument(
								event.grant,
								Effect.sync(() => fake.lease(event.grant))
							)
						: Effect.void;
				}).pipe(Effect.forkScoped);
				// SAFETY: This test owns its only peer ID.
				const id = 1 as PeerId;
				yield* session.host.reportRemoteEvent({
					_tag: 'Peer',
					peer: { id, document: 1, targetEpoch: 0 },
					sequence: 1,
					change: { _tag: 'Hello', visibility: 'Visible' }
				});
				yield* session.host.drive({
					_tag: 'Activate',
					turn: { session: 'agent', order: 1 },
					attribution: shared
				});
				const slot = yield* Stream.runHead(Stream.filter(session.slots, (view) => view._tag === 'Ready'));
				expect.assert(Option.isSome(slot) && slot.value._tag === 'Ready');
				const { generation } = slot.value.document;
				const { owner } = yield* session.host.current;
				// EDGE_CASE: The unsettled wait step holds the write queue while the host calls arrive.
				const holding = yield* Effect.forkChild(
					session.act({ steps: [{ action: 'wait', milliseconds: 10_000 }] }, { sessionId: 'agent' })
				);
				yield* Effect.sleep(20);
				const files = { _tag: 'Paste' } as const;
				const writes: Effect.Effect<unknown, BrowserError>[] = [
					session.host.visit({ _tag: 'Explicit', url: 'https://example.test/' }),
					session.host.reload,
					session.host.retarget('http://127.0.0.1:1/', { _tag: 'None' }),
					session.host.view({ path: { _tag: 'Current' }, scrollTo: { _tag: 'None' }, patient: false }),
					session.host.restore({ origin: { _tag: 'None' }, cookies: [], localStorage: [] }),
					session.host.personInput(generation, owner.claim, { _tag: 'InsertText', text: 'x' }),
					session.host.personNavigate(generation, owner.claim, { _tag: 'Reload' }),
					session.host.applyViewerFiles(generation, owner.claim, files, []),
					session.host.chooseFiles(generation, owner.claim, 1, [])
				];
				for (const write of writes) {
					const queued = yield* Effect.forkChild(write, { startImmediately: true });
					yield* Effect.sleep(5);
					const startedAt = performance.now();
					yield* Fiber.interrupt(queued).pipe(Effect.timeoutOption(300));
					waited.push(Math.round(performance.now() - startedAt));
				}
				quiet.resolve(Result.ok({ _tag: 'Quiet', revision: 0 }));
				yield* Fiber.join(holding);
			})
		)
	);
	console.info('queued host write interrupt ms', waited);
	expect(waited.filter((ms) => ms < 200)).toHaveLength(9);
});

test('a session close failure is reported once after a termination or an interrupted close', async function () {
	for (const ending of ['Terminated', 'InterruptedClose'] as const) {
		const closed = Promise.withResolvers<Result<void, CleanupFailedError>>();
		const closing = Promise.withResolvers<void>();
		const fake = fakeBrowser();
		const reported: CleanupFailedError[] = [];
		function close() {
			closing.resolve();
			return closed.promise;
		}
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const session = yield* createSessionScoped(
						options(
							fake.source(() => Effect.succeed(fake.browser(close))),
							{ hooks: { onCleanupError: (error) => reported.push(error) } }
						)
					);
					if (ending === 'Terminated') {
						fake.binding.set({ _tag: 'Terminated', reason: 'Browser crashed.' });
						yield* Effect.promise(() => closing.promise);
						closed.resolve(Result.err(cleanupError('close browser')));
					} else {
						const caller = yield* Effect.forkChild(session.close('done'));
						yield* Effect.promise(() => closing.promise);
						const interrupting = yield* Effect.forkChild(Fiber.interrupt(caller));
						yield* Effect.sleep(10);
						closed.resolve(Result.err(cleanupError('close browser')));
						yield* Fiber.join(interrupting);
					}
					yield* Effect.sleep(10);
				})
			)
		);
		expect({ ending, reports: reported.length }).toEqual({ ending, reports: 1 });
	}
});

test('a failed or interrupted session acquire ends the app target stream at once', async function () {
	const order: string[] = [];
	const { appTarget, streams } = trackedAppHost(order);
	const fake = fakeBrowser();
	const seen = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				yield* Effect.exit(
					createSessionScoped(
						options(
							fake.source(() => Effect.fail(refusedError('No browser.'))),
							{ appTarget }
						)
					)
				);
				const afterFailure = streams.active;
				const pending = yield* Effect.forkChild(
					createSessionScoped(
						options(
							fake.source(() => Effect.never),
							{ appTarget }
						)
					)
				);
				yield* Effect.sleep(20);
				yield* Fiber.interrupt(pending);
				const afterInterrupt = streams.active;
				order.length = 0;
				yield* Effect.scoped(
					createSessionScoped(
						options(
							fake.source(() =>
								Effect.succeed(
									fake.browser(async () => {
										order.push('browser closed');
										return Result.ok();
									})
								)
							),
							{ appTarget }
						)
					)
				);
				return { afterFailure, afterInterrupt, afterClose: streams.active };
			})
		)
	);
	expect(seen).toEqual({ afterFailure: 0, afterInterrupt: 0, afterClose: 0 });
	expect(order).toEqual(['browser closed', 'stream ended']);
});

test('each explicit close ends the app target stream inside one live scope', async function () {
	const order: string[] = [];
	const { appTarget, streams } = trackedAppHost(order);
	const fake = fakeBrowser();
	const source = fake.source(() =>
		Effect.succeed(
			fake.browser(async () => {
				order.push('browser closed');
				return Result.ok();
			})
		)
	);
	const create = createSessionScoped(options(source, { appTarget }));
	const seen = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const afterEach: number[] = [];
				for (let cycle = 0; cycle < 3; cycle++) {
					const session = yield* create;
					yield* session.close('cycle');
					afterEach.push(streams.active);
				}
				const racing = yield* create;
				const afterConcurrent = yield* Effect.all(
					['one', 'two'].map((reason) => racing.close(reason).pipe(Effect.map(() => streams.active))),
					{ concurrency: 'unbounded' }
				);
				yield* create;
				return { afterEach, afterConcurrent, unclosed: streams.active };
			})
		)
	);
	console.info('app target streams', { ...seen, afterScopeExit: streams.active });
	expect(seen).toEqual({ afterEach: [0, 0, 0], afterConcurrent: [0, 0], unclosed: 1 });
	expect(streams.active).toBe(0);
	expect(order).toEqual(
		Array.from({ length: 10 }, (_, index) => (index % 2 === 0 ? 'browser closed' : 'stream ended'))
	);
});

test('an abort after the host browser is acquired closes its scope as interrupted', async function () {
	const fake = fakeBrowser();
	const exits: boolean[] = [];
	const fiber: Fiber.Fiber<unknown, BrowserError> = Effect.runFork(
		Effect.scoped(
			createSessionScoped(
				options(
					fake.source(() =>
						Effect.acquireRelease(
							Effect.sync(() => {
								queueMicrotask(() => fiber.interruptUnsafe());
								return fake.browser();
							}),
							(_, exit) => Effect.sync(() => exits.push(Exit.hasInterrupts(exit)))
						)
					)
				)
			).pipe(Effect.andThen(Effect.never))
		)
	);
	await Effect.runPromise(Fiber.await(fiber));
	expect(exits).toEqual([true]);
	expect(fake.counts.disposed).toBe(1);
});

class Vault extends Context.Service<Vault, { readonly value: string }>()('test/Vault') {}

test('a host defect while the app host awaits its target dies once and is never a typed failure', async function () {
	const defect = new Error('replace tab defect');
	const fake = fakeBrowser(undefined, undefined, {
		tabReplacement: {
			_tag: 'Available',
			operations: { replaceTab: async () => Result.err(hostDefect(defect)) }
		}
	});
	const next = { ...APP_SPEC, epoch: 1, address: 'b' };
	const awaited: Exit.Exit<void, unknown>[] = [];
	const host: EffectAppTargetHost = {
		...appHost(Stream.make(appState(1, 0))),
		retarget: (_url, _publicUrl, awaitTarget) =>
			awaitTarget(next).pipe(
				Effect.onExit((exit) => Effect.sync(() => awaited.push(exit))),
				Effect.as({ previous: APP_SPEC, target: next })
			)
	};
	const exit = await Effect.runPromiseExit(
		Effect.scoped(
			Effect.gen(function* () {
				const session = yield* createSessionScoped(
					options(fake.source(), { appTarget: { _tag: 'Host', host } })
				);
				yield* Stream.runHead(Stream.filter(session.slots, (slot) => slot._tag === 'Ready'));
				yield* session.host.retarget('http://127.0.0.1:2/', { _tag: 'None' });
			})
		)
	);
	const [first, ...rest] = awaited;
	expect.assert(rest.length === 0 && first !== undefined && Exit.isFailure(first));
	expect([Cause.hasFails(first.cause), Cause.hasDies(first.cause)]).toEqual([false, true]);
	expect.assert(Exit.isFailure(exit));
	const died = Cause.squash(exit.cause);
	expect.assert(died instanceof HostDefectError);
	expect.assert(died.cause instanceof Error);
	expect([died.cause instanceof HostDefectError, died.cause.message]).toEqual([false, 'replace tab defect']);
});

test('reverse resolvers run once with the caller services and keep refusal and defect contracts', async function () {
	const fake = fakeBrowser();
	const calls: string[] = [];
	function run(name: string) {
		return Effect.gen(function* () {
			const vault = yield* Vault;
			calls.push(name);
			return `${name}:${vault.value}`;
		});
	}
	const captured: DriverAcquireContext[] = [];
	const uploadDefect = new Error('upload defect');
	const signal = new AbortController().signal;
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				yield* createSessionScoped<Vault>(
					options<Vault>(
						fake.source<Vault>((ctx) => {
							captured.push(ctx);
							return Effect.succeed(fake.browser());
						}),
						{
							credentials: { _tag: 'EffectSecret', resolve: () => run('secret') },
							sourceConstants: {
								_tag: 'EffectSource',
								resolve: () => Effect.fail(refusedError('constant refused'))
							},
							uploads: {
								_tag: 'EffectUpload',
								staging: { _tag: 'Shared', baseDir: '/srv/staging' },
								validate: () => Effect.die(uploadDefect)
							},
							recoveryUrl: { _tag: 'EffectRecovery', resolve: () => run('recovery') },
							completion: {
								_tag: 'Enabled',
								contract: {
									descriptor: { ...contract, summaryMaxLength: 100 },
									settlement: contract.settlement,
									evidenceIo: {
										_tag: 'Tracked',
										saveObservation: () => Effect.asVoid(run('save')),
										clearEvidence: Effect.asVoid(run('clear'))
									},
									prepareEvidence: () =>
										run('prepare').pipe(Effect.map((tokenId) => ({ tokenId, payload: 1 }))),
									publishEvidence: (token) =>
										run('publish').pipe(
											Effect.map((output) => ({
												output: `${output}:${token.tokenId}`,
												url: 'https://example.test/',
												screenshotBytes: jpeg
											}))
										)
								}
							}
						}
					)
				);
				const policy = captured[0]?.policy;
				expect.assert(policy !== undefined);
				const { credentials, sourceConstants, uploads, recoveryUrl, completion } = policy;
				expect.assert(
					credentials._tag === 'Host' && sourceConstants._tag === 'Host' && uploads._tag === 'Host'
				);
				expect.assert(recoveryUrl._tag === 'Host' && completion._tag === 'Enabled');
				expect(uploads.staging).toEqual({ _tag: 'Shared', baseDir: '/srv/staging' });
				const { evidenceIo } = completion;
				expect.assert(evidenceIo._tag === 'Tracked');
				yield* Effect.promise(async () => {
					const context = { secret: 'password', origin: 'https://example.test', ref: 'e1' } as const;
					expect((await credentials.resolveSecret(context, signal)).unwrap()).toBe('secret:v');
					expect(await sourceConstants.resolveSourceConstant('a', 'b', signal)).toMatchObject({
						error: { _tag: 'Refused', message: 'constant refused' }
					});
					const [refused] = await Promise.allSettled([uploads.validate('x', signal)]);
					expect.assert(refused.status === 'rejected');
					expect(refused.reason).toMatchObject({ _tag: 'HostDefect' });
					expect(refused.reason.cause === uploadDefect).toBe(true);
					expect((await recoveryUrl.resolveRecoveryUrl('u', signal)).unwrap()).toBe('recovery:v');
					await expect(recoveryUrl.resolveRecoveryUrl('u', AbortSignal.abort('gone'))).rejects.toMatchObject({
						_tag: 'Aborted'
					});
					const prepared = await completion.prepareEvidence.call(
						completion.receiver,
						{
							callId: '1',
							turn: 1,
							status: 'done',
							summary: 's',
							screenshotBytes: jpeg,
							imageSize: { width: 80, height: 40 },
							url: 'u',
							counters: { steps: 0, observations: 0, actions: 0, snapshots: 0 }
						},
						signal
					);
					const published = await completion.publishEvidence.call(
						completion.receiver,
						prepared.unwrap(),
						signal
					);
					expect(published.unwrap().output).toBe('publish:v:prepare:v');
					(await evidenceIo.saveObservation.call(evidenceIo.receiver, 0, jpeg, signal)).unwrap();
					(await evidenceIo.clearEvidence.call(evidenceIo.receiver, signal)).unwrap();
				});
			})
		).pipe(Effect.provide(Layer.succeed(Vault, { value: 'v' })))
	);
	expect(calls).toEqual(['secret', 'recovery', 'prepare', 'publish', 'save', 'clear']);
});

test('the layer provides one session whose streams read the core publishers', async function () {
	const fake = fakeBrowser();
	const layer = browserSessionLayer(
		options(
			fake.source((ctx) =>
				Effect.sync(() => ctx.journal.append('effect_startup', {}, shared)).pipe(
					Effect.andThen(fake.finalizer),
					Effect.map(() => fake.browser())
				)
			)
		)
	);
	const seen = await Effect.runPromise(
		Effect.gen(function* () {
			const session: EffectBrowserSession = yield* BrowserSessionService;
			const journal = yield* Stream.runHead(session.journal);
			const slot = yield* Stream.runHead(Stream.filter(session.slots, (view) => view._tag === 'Ready'));
			const control = yield* Stream.runHead(session.host.changes);
			yield* session.registerSecret('layer-secret');
			return {
				journal,
				slot,
				control,
				counters: yield* session.counters,
				downloads: yield* session.downloads({ _tag: 'ListAll' })
			};
		}).pipe(Effect.provide(layer))
	);
	expect(seen.journal).toMatchObject({ value: { type: 'effect_startup' } });
	expect(seen.slot).toMatchObject({ value: { _tag: 'Ready' } });
	expect(seen.control).toMatchObject({ value: { phase: { _tag: 'Active' } } });
	expect(seen.downloads).toEqual([]);
	expect(seen.counters).toMatchObject({ actions: 0 });
	expect(fake.counts).toMatchObject({ disposed: 1, finalized: 1 });
});
