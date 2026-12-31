import { Result } from 'better-result';

import { createDirectCdpDriver } from './cdp/driver.ts';
import { createCastController } from './core/cast.ts';
import { createCleanupStack, defaultProcessKillOps, reporterFor } from './core/cleanup.ts';
import { createCommandExecutor } from './core/commands.ts';
import type { RecoveryUrlPolicy } from './core/config.ts';
import { createSessionAuthorityOwner, createSessionController } from './core/control.ts';
import type { BrowserSession } from './core/control.ts';
import { bufferBinding } from './core/driver-support.ts';
import type { DriverAcquireContext } from './core/driver.ts';
import {
	abortedError,
	attachAcquisitionCleanup,
	extractCleanupFailure,
	hostDefect,
	refusedError,
	stoppedError
} from './core/errors.ts';
import type { AcquireError, BrowserError, CleanupFailedError } from './core/errors.ts';
import { acquireBrowserSession } from './core/launcher.ts';
import { createPageController, createRouteMemory } from './core/page.ts';
import { createJournalPublisher } from './core/privacy.ts';
import { createScriptCommandRunner, hostRuntimeCheck } from './core/script-runner.ts';
import { projectControl } from './core/session-machine.ts';
import { resolveSession } from './core/session-plan.ts';
import type { SessionOptions } from './core/session-plan.ts';
import { checkCancel } from './core/signal.ts';

function recoverRemembered(host: RecoveryUrlPolicy, recoveryAddress: (url: string) => string): RecoveryUrlPolicy {
	return {
		_tag: 'Host',
		resolveRecoveryUrl(url, signal) {
			const address = recoveryAddress(url);
			return host._tag === 'Host'
				? host.resolveRecoveryUrl(address, signal)
				: Promise.resolve(Result.ok(address));
		}
	};
}

export async function createSession(options: SessionOptions = {}): Promise<Result<BrowserSession, AcquireError>> {
	const resolved = await resolveSession(options);
	if (resolved.isErr()) {
		return resolved;
	}
	const { cancel, signal, privacy, devRole, appTarget, textProjector, plan } = resolved.value;
	const { projectError } = textProjector;
	const target = {
		current: appTarget.current.bind(appTarget),
		subscribe: appTarget.subscribe.bind(appTarget),
		retarget: appTarget.retarget.bind(appTarget)
	};
	const routes = createRouteMemory(target.current);
	const policy = Object.freeze({
		...resolved.value.policy,
		recoveryUrl: Object.freeze(recoverRemembered(resolved.value.policy.recoveryUrl, routes.recoveryAddress))
	});
	const authority = createSessionAuthorityOwner(policy, devRole);
	const { source } = policy;
	const journal = createJournalPublisher({
		accountingMode: policy.accounting._tag,
		privacy,
		onJournal: { _tag: 'None' }
	});
	const report = options.hooks?.onCleanupError;
	const reporter = reporterFor(report === undefined ? report : (error) => report(projectError(error)));
	function createStack() {
		return createCleanupStack(reporter);
	}
	const stack = createStack();
	const acquired = (
		await Result.tryPromise({
			try() {
				const context: DriverAcquireContext = {
					signal,
					policy,
					privacy,
					journal,
					appTarget,
					sourceRevision() {
						const current = target.current();
						return current._tag === 'AppTarget' ? current.sourceRevision : 0;
					},
					steering: authority.steering
				};
				return source._tag === 'Driver'
					? source.acquire(context)
					: acquireBrowserSession({
							...context,
							connection: source.config,
							cursorPacing: source.cursorPacing,
							killOps: defaultProcessKillOps(),
							createDriver: createDirectCdpDriver
						});
			},
			catch: hostDefect
		})
	).andThen((result) => result);
	if (acquired.isOk()) {
		const browser = acquired.value;
		stack.defer('close acquired browser', () => browser.close());
	}
	const afterAcquire = checkCancel(cancel, 'Acquire');
	if (afterAcquire.isErr()) {
		const cause = acquired.isErr()
			? abortedError(
					'Acquire',
					afterAcquire.error.reason,
					extractCleanupFailure(acquired.error),
					afterAcquire.error.cause
				)
			: afterAcquire.error;
		return failed(cause, await stack.close());
	}
	if (acquired.isErr()) {
		return failed(acquired.error, await stack.close());
	}

	const browser = acquired.value;
	const cleanupStack = stack.transfer();
	const assembled = Result.try({
		try: assemble,
		catch: (cause) => refusedError('The browser driver failed to initialize session feeds.', cause)
	});
	if (assembled.isErr()) {
		return failed(assembled.error, await cleanupStack.close());
	}
	const { session, start } = assembled.value;
	start();

	const completed = checkCancel(cancel, 'Acquire');
	if (completed.isErr()) {
		return failed(completed.error, await session.close());
	}
	const { phase } = authority.cell.get();
	if (phase._tag !== 'Active') {
		return failed(stoppedError(phase.reason), await session.close());
	}
	return Result.ok(session);

	function assemble() {
		const { binding, start } = bufferBinding(browser.binding, cleanupStack);
		const { cell, deliveryOwner } = authority;

		const page = createPageController({
			binding,
			cleanupStack,
			createStack,
			getControl: () => projectControl(cell.get()),
			subscribeControl: (listener) => cell.subscribe((state) => listener(projectControl(state))),
			commitRemoteInstall(event, ready, commitPage) {
				return controller.commitRemoteInstall(event, ready, commitPage);
			},
			textProjector,
			getAppTarget: target.current,
			deliveryOwner,
			navigation: policy.navigation,
			uploads: policy.uploads,
			downloads: policy.downloads,
			privacy,
			journal,
			devRoutes: devRole === 'None' ? 'Disabled' : 'Enabled',
			routes,
			view: policy.view
		});
		const cast = createCastController({
			getSlot: page.witness,
			subscribeSlot: page.subscribeSlot,
			binding,
			castFor(source) {
				const slot = page.witness();
				if (slot._tag === 'Ready' && slot.document.generation === source.generation) {
					const exact = page.resolveWriteTarget(slot.document);
					if (exact.isOk()) {
						return exact.value.lease.driver.screencast;
					}
				}
				return { _tag: 'Unsupported' };
			},
			journal,
			cleanupStack,
			textProjector
		});
		const dependencies = { policy, privacy, textProjector, journal, page };
		const commands = createCommandExecutor({
			...dependencies,
			appTarget: { current: target.current },
			scriptRunner:
				policy.scripting === 'Enabled'
					? {
							_tag: 'Enabled',
							runner: createScriptCommandRunner({
								policy,
								runtimeCheck: hostRuntimeCheck,
								page,
								textProjector,
								journal
							})
						}
					: { _tag: 'Disabled' }
		});
		let ids = 0;
		const controller = createSessionController({
			...dependencies,
			plan,
			cast,
			commands,
			authority,
			appTarget: target,
			binding,
			replacement: browser.replacement,
			cleanupStack,
			cleanupReporter: reporter,
			nextCallId() {
				return String(++ids);
			}
		});
		return { session: controller.session, start };
	}

	function failed<E extends BrowserError>(cause: E, closed: Result<void, CleanupFailedError>) {
		return Result.err(projectError(attachAcquisitionCleanup(cause, closed)));
	}
}
