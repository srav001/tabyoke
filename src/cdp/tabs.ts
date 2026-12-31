import { Result } from 'better-result';

import { createCleanupStack } from '../core/cleanup.ts';
import type { CleanupStack } from '../core/cleanup.ts';
import type { RecoveryUrlPolicy, ViewPolicy } from '../core/config.ts';
import {
	CRASH_RECOVERY_COOLDOWN_MS,
	CRASH_RECOVERY_TIMEOUT_MS,
	NAVIGATION_RESPONSE_TIMEOUT_MS
} from '../core/constants.ts';
import { NONE, UNSUPPORTED, feed, taskGroup } from '../core/driver-support.ts';
import type {
	BrowserDriver,
	CursorEvent,
	DocumentDriver,
	DocumentLease,
	DriverAcquireContext,
	DriverBindingState,
	DriverCapabilities,
	DriverDiagnostic,
	DriverPrompt,
	DriverSelection,
	ReplacedTab,
	TabView
} from '../core/driver.ts';
import type { CleanupFailedError, CleanupStepFailure, DriverError } from '../core/errors.ts';
import {
	attachAcquisitionCleanup,
	cleanupOf,
	PageCrashedError,
	pageChangedError,
	refusedError,
	stoppedFrom
} from '../core/errors.ts';
import type { JsonValue } from '../core/format.ts';
import { isString, presence } from '../core/guards.ts';
import { APP_MISSING } from '../core/page.ts';
import { reportPrivateOperationFailure } from '../core/privacy.ts';
import type {
	DocumentGrant,
	DocumentGrantStatus,
	DocumentId,
	DriverPublication,
	ViewportSize
} from '../core/session-machine.ts';
import { asSignal, awaitBounded, checkCancel, createStateCell, unlessCancelled } from '../core/signal.ts';
import type { StateCell, WaitCancel } from '../core/signal.ts';
import { createReadGate, selectHandoverTarget } from '../shared/browser-semantics.ts';
import type { OpenerRef } from '../shared/browser-semantics.ts';
import type { CursorStep } from './input.ts';
import type { DocumentAuthority } from './reads.ts';
import { watchedLoad } from './travel.ts';

export const SITE_STORAGE_TYPES = 'local_storage,session_storage,indexeddb,cache_storage,service_workers';
const SHARED = { _tag: 'Shared' } as const;
const TAB_CLOSED = 'The browser tab was closed.';
const NO_TAB = 'No browser tab exists at that index.';

const LOAD_ERRORS = { cause: (error: DriverError) => error, refused: (error: DriverError) => error };

type ReplacedStorage = { readonly _tag: 'Clear'; readonly previousUpstream: string } | { readonly _tag: 'Keep' };

export interface LiveTab {
	readonly tab: { generation(): DocumentId; readonly publication: StateCell<DriverPublication> };
}

type Visibility = 'Private' | 'Public';

type TabState<L> =
	| { readonly _tag: 'Preparing'; readonly ready: PromiseWithResolvers<void> }
	| { readonly _tag: 'Live'; readonly live: L; readonly visibility: Visibility }
	| { readonly _tag: 'Crashed'; readonly closed: Promise<Result<void, CleanupFailedError>> }
	| { readonly _tag: 'Retiring'; readonly done: Promise<Result<void, CleanupFailedError>> };

export interface TabRecord<L> {
	readonly id: string;
	readonly opener: OpenerRef;
	readonly ownership: 'Owned' | 'Borrowed';
	readonly stack: CleanupStack;
	// EDGE_CASE: The crash watch outlives teardown, so a crash during teardown still closes the page.
	readonly physical: CleanupStack;
	readonly gone: AbortController;
	readonly held: Set<DriverPrompt>;
	readonly state: TabState<L>;
}

interface OwnedRecord<L> extends TabRecord<L> {
	state: TabState<L>;
}

export function opens<L>({ state }: TabRecord<L>) {
	return state._tag === 'Preparing' || state._tag === 'Live';
}

export type PromptAuthority = DocumentAuthority & {
	readonly subscribePrompts: (listener: (prompt: DriverPrompt) => void) => () => void;
};

export interface BrowserPort<L extends LiveTab> {
	readonly view: ViewPolicy;
	readonly steering: DriverAcquireContext['steering'];
	readonly privacy: DriverAcquireContext['privacy'];
	readonly journal: DriverAcquireContext['journal'];
	readonly appTarget: DriverAcquireContext['appTarget'];
	readonly recoveryUrl: RecoveryUrlPolicy;
	readonly stack: CleanupStack;
	activate(live: L): Promise<Result<void, DriverError>>;
	title(live: L, cancel: WaitCancel): Promise<Result<string, DriverError>>;
	stopNavigation(live: L): Promise<Result<void, DriverError>>;
	document(
		live: L,
		scope: CleanupStack,
		authority: PromptAuthority,
		lease: { readonly leaseId: number; readonly contextId: string }
	): DocumentDriver;
	openPrivate(cancel: WaitCancel): Promise<Result<TabRecord<L>, DriverError>>;
	resize(live: L, viewport: ViewportSize, cancel: WaitCancel): Promise<Result<void, DriverError>>;
	load(live: L, url: string, cancel: WaitCancel): Promise<Result<'Ok' | 'NotOk', DriverError>>;
	clearStorage(live: L, origin: string): Promise<Result<void, DriverError>>;
	clearCookies(live: L, domain: RegExp): Promise<Result<void, DriverError>>;
	closing(fail: (...failures: CleanupStepFailure[]) => void): () => void;
}

export function createBrowserTabs<L extends LiveTab>(port: BrowserPort<L>) {
	const { view, steering, privacy, stack } = port;

	type Selected = Extract<DriverSelection, { _tag: 'Selected' }> & {
		readonly tab: L['tab'];
		readonly record: OwnedRecord<L>;
		readonly visit: number;
		readonly prompts: ReturnType<typeof feed<DriverPrompt>>;
	};
	type Recovery = Extract<DriverSelection, { _tag: 'Recovering' }>;
	type Acquired = { readonly record: TabRecord<L>; readonly live: L };
	type Candidate = Acquired & { readonly address: string };
	type Selection = Exclude<DriverSelection, { _tag: 'Selected' | 'Recovering' }> | Selected | Recovery;
	type CrashHistory = { readonly _tag: 'NeverRecovered' } | { readonly _tag: 'Recovered'; readonly at: number };
	type Lifetime =
		| { readonly _tag: 'Starting'; readonly selection: Selection }
		| { readonly _tag: 'Live'; readonly selection: Selection; readonly crashes: CrashHistory }
		| {
				readonly _tag: 'Closing';
				readonly selection: Selection;
				readonly terminated: Extract<DriverBindingState, { _tag: 'Terminated' }>;
				readonly done: Promise<Result<void, CleanupFailedError>>;
		  };
	type DriverEvent =
		| { readonly _tag: 'Start'; readonly selected: Selected }
		| { readonly _tag: 'Select' | 'Recover'; readonly selection: Selection }
		| {
				readonly _tag: 'Close';
				readonly reason: string;
				readonly terminal: Selection;
				readonly done: Promise<Result<void, CleanupFailedError>>;
		  };

	const setup = new AbortController();
	const lifetime = createStateCell<Lifetime>({ _tag: 'Starting', selection: { _tag: 'Starting' } });
	const diagnostics = feed<DriverDiagnostic>('browser.diagnostics');
	const cursor = feed<CursorEvent>('browser.cursor');
	const registry = new Map<string, OwnedRecord<L>>();
	const announced = new Set<Promise<void>>();
	const failures: CleanupStepFailure[] = [];
	const work = taskGroup((error) => {
		failures.push({ step: 'browser tab work', kind: 'Error', error });
	});
	let identity = 0;

	function nextId() {
		return ++identity;
	}

	function nextGeneration(): DocumentId {
		// SAFETY: This browser's monotonic counter mints every generation.
		return nextId() as DocumentId;
	}

	function transition(event: DriverEvent) {
		lifetime.update((state): Lifetime => {
			switch (event._tag) {
				case 'Start':
					return state._tag === 'Starting'
						? { _tag: 'Live', selection: event.selected, crashes: { _tag: 'NeverRecovered' } }
						: state;
				case 'Select':
				case 'Recover':
					return state._tag === 'Live'
						? {
								...state,
								selection: event.selection,
								crashes:
									event._tag === 'Recover'
										? { _tag: 'Recovered', at: performance.now() }
										: state.crashes
							}
						: state;
				case 'Close':
					return state._tag === 'Closing'
						? state
						: {
								_tag: 'Closing',
								selection: event.terminal,
								terminated: { _tag: 'Terminated', reason: event.reason },
								done: event.done
							};
			}
		});
	}

	function selectedNow() {
		return lifetime.get().selection;
	}

	function isClosing() {
		return lifetime.get()._tag === 'Closing';
	}

	function watch<A>(project: (state: Lifetime) => A, listener: (value: A) => void) {
		let last: { _tag: 'Initial' } | { _tag: 'Published'; value: A } = { _tag: 'Initial' };
		return lifetime.subscribe((state) => {
			const value = project(state);
			if (last._tag === 'Initial' || last.value !== value) {
				last = { _tag: 'Published', value };
				listener(value);
			}
		});
	}

	type TabEvent = Exclude<TabState<L>, { _tag: 'Preparing' }> | { readonly _tag: 'Promote' };
	function transitionTab(record: OwnedRecord<L>, event: TabEvent) {
		switch (event._tag) {
			case 'Promote':
				if (record.state._tag === 'Live' && record.state.visibility === 'Private') {
					record.state = { ...record.state, visibility: 'Public' };
				}
				break;
			case 'Live':
				if (record.state._tag === 'Preparing') {
					record.state = event;
				}
				break;
			case 'Crashed':
				if (record.state._tag === 'Live' || record.state._tag === 'Preparing') {
					record.state = event;
				}
				break;
			case 'Retiring':
				if (record.state._tag !== 'Retiring') {
					record.state = event;
				}
		}
	}

	function background<A>(step: string, task: Promise<Result<A, DriverError>>) {
		return work.track(
			task.then((result) => {
				if (result.isErr() && result.error._tag !== 'PageChanged' && result.error._tag !== 'Aborted') {
					reportPrivateOperationFailure(step);
				}
			})
		);
	}

	function publicTabs() {
		const tabs = new Map<number, { record: OwnedRecord<L>; live: L }>();
		for (const record of registry.values()) {
			if (record.state._tag === 'Live' && record.state.visibility === 'Public') {
				tabs.set(tabs.size, { record, live: record.state.live });
			}
		}
		return tabs;
	}

	function publish(record: OwnedRecord<L>, live: L, origin: 'Start' | 'Commit' | 'Select' | 'Recover' = 'Select') {
		const { tab } = live;
		const previous = selectedNow();
		transitionTab(record, { _tag: 'Promote' });
		const id = nextId();
		const grant: DocumentGrant = { _tag: 'Native', grantId: id, contextId: record.id };
		const generation = tab.generation();
		const selected: Selected = {
			_tag: 'Selected',
			tab,
			record,
			generation,
			selectionId: id,
			grant,
			visit: origin === 'Commit' && previous._tag === 'Selected' ? previous.visit : id,
			prompts: feed<DriverPrompt>('browser.prompt'),
			async acquire(signal): Promise<Result<DocumentLease, DriverError>> {
				const admitted = checkCancel(asSignal(signal), 'Acquire');
				if (admitted.isErr()) {
					return admitted;
				}
				if (selectedNow() !== selected || record.state._tag !== 'Live') {
					return Result.err(pageChangedError());
				}
				const scope = createCleanupStack({ _tag: 'StderrOnly' });
				const leaseId = nextId();
				return Result.ok({
					id: leaseId,
					grant,
					driver: port.document(
						record.state.live,
						scope,
						{
							current: () => (selectedNow() === selected ? Result.ok() : Result.err(pageChangedError())),
							arrival() {
								const arrived = selectedNow();
								return arrived._tag === 'Selected' && arrived.visit === selected.visit
									? Result.ok({ _tag: 'Native', selectionId: arrived.selectionId })
									: Result.err(pageChangedError());
							},
							tab(index) {
								const listed = publicTabs().has(index);
								const pending = listed ? [] : opening();
								if (!listed && pending.length === 0) {
									return Result.err(refusedError(NO_TAB));
								}
								return Result.ok(async () => {
									await awaitBounded(Promise.all(pending), NAVIGATION_RESPONSE_TIMEOUT_MS);
									const found = presence(publicTabs(), index);
									return found._tag === 'Absent'
										? Result.err(refusedError(NO_TAB))
										: (await foreground(found.value.record, selected)).map(
												(next) => next.tab.publication.get().url
											);
								});
							},
							subscribePrompts(listener) {
								const unsubscribe = selected.prompts.subscribe(listener);
								if (selectedNow() === selected) {
									const { held } = selected.record;
									for (const prompt of held) {
										held.delete(prompt);
										selected.prompts.publish(prompt);
									}
								}
								return unsubscribe;
							},
							retire: () => retireGeneration(record, generation, () => scope.close())
						},
						{ leaseId, contextId: record.id }
					),
					dispose: () => scope.close()
				});
			}
		};
		transition(
			origin === 'Start'
				? { _tag: 'Start', selected }
				: { _tag: origin === 'Recover' ? 'Recover' : 'Select', selection: selected }
		);
		return selected;
	}

	async function open(
		id: string,
		opener: OpenerRef,
		page:
			| { readonly _tag: 'Owned'; readonly close: () => Promise<Result<void, DriverError>> }
			| {
					readonly _tag: 'Borrowed';
			  },
		install: (
			record: TabRecord<L>,
			abort: AbortSignal
		) => Promise<
			Result<
				{
					readonly live: L;
					readonly visibility: Visibility;
					readonly retireDialogs: () => Promise<Result<void, DriverError>>;
				},
				DriverError
			>
		>
	): Promise<Result<TabRecord<L>, DriverError>> {
		const ready = Promise.withResolvers<void>();
		const record: OwnedRecord<L> = {
			id,
			opener,
			ownership: page._tag,
			stack: createCleanupStack({ _tag: 'StderrOnly' }),
			physical: createCleanupStack({ _tag: 'StderrOnly' }),
			gone: new AbortController(),
			held: new Set(),
			state: { _tag: 'Preparing', ready }
		};
		registry.set(id, record);
		if (page._tag === 'Owned') {
			record.physical.defer('close owned page', page.close);
		}
		record.stack.defer('close physical page', () => record.physical.close());
		const installed = Result.flatten(
			await Result.tryPromise({ try: () => install(record, record.gone.signal), catch: stoppedFrom })
		);
		if (installed.isOk()) {
			const { live, visibility, retireDialogs } = installed.value;
			// EDGE_CASE: An open dialog blocks every page command, so dialogs are retired before anything install deferred.
			record.stack.defer('retire captured dialogs', retireDialogs);
			transitionTab(record, { _tag: 'Live', live, visibility });
		}
		ready.resolve();
		return installed.isErr()
			? Result.err(attachAcquisitionCleanup(installed.error, await retire(record)))
			: Result.ok(record);
	}

	function preparing(record: TabRecord<L>) {
		return record.state._tag === 'Preparing' && !isClosing();
	}

	function retireGeneration(
		record: OwnedRecord<L>,
		generation: DocumentId,
		superseded: () => Promise<Result<void, CleanupFailedError>>
	) {
		return record.state._tag === 'Live' && record.state.live.tab.generation() === generation
			? retire(record)
			: superseded();
	}

	function retire(record: OwnedRecord<L>): Promise<Result<void, CleanupFailedError>> {
		if (record.state._tag === 'Retiring') {
			return record.state.done;
		}
		const prior = record.state;
		const deferred = Promise.withResolvers<Result<void, CleanupFailedError>>();
		transitionTab(record, { _tag: 'Retiring', done: deferred.promise });
		record.gone.abort('The browser tab is closing.');
		const current = selectedNow();
		if (current._tag === 'Selected' && current.record === record) {
			handover(record);
		}
		void drainRecord();
		return deferred.promise;
		async function drainRecord() {
			if (prior._tag === 'Preparing') {
				await prior.ready.promise;
			} else if (prior._tag === 'Crashed') {
				await prior.closed;
			}
			const closed = await record.stack.close();
			registry.delete(record.id);
			if (closed.isErr()) {
				failures.push(...closed.error.failures);
			}
			deferred.resolve(closed);
		}
	}

	function exited(record: OwnedRecord<L>) {
		if (record.state._tag !== 'Crashed') {
			void retire(record);
		}
	}

	function handover(record: OwnedRecord<L>) {
		const decision = selectHandoverTarget({
			closingTabId: record.id,
			opener: record.opener,
			candidates: Array.from(registry.values(), ({ id, state }) => ({
				tabId: id,
				state: state._tag === 'Live' ? 'Live' : 'Retiring',
				visibility: state._tag === 'Live' ? state.visibility : 'Private'
			}))
		});
		if (decision._tag === 'CloseSelection') {
			void close(decision.reason);
			return;
		}
		const successor = presence(registry, decision.tabId);
		if (successor._tag === 'Present' && successor.value.state._tag === 'Live') {
			const { live } = successor.value.state;
			publish(successor.value, live);
			void background('foreground successor', port.activate(live));
		}
	}

	async function foreground(
		record: OwnedRecord<L>,
		expected: Selection,
		origin: 'Select' | 'Recover' = 'Select'
	): Promise<Result<Selected, DriverError>> {
		if (record.state._tag !== 'Live' || selectedNow() !== expected) {
			return Result.err(pageChangedError());
		}
		const { live } = record.state;
		const front = await port.activate(live);
		if (front.isErr()) {
			return front;
		}
		if (record.state._tag !== 'Live' || selectedNow() !== expected) {
			return Result.err(pageChangedError());
		}
		return Result.ok(
			expected._tag === 'Selected' && expected.record === record ? expected : publish(record, live, origin)
		);
	}

	function popup(opener: TabRecord<L>) {
		const expected = selectedNow();
		const action =
			isClosing() || !opens(opener)
				? 'ClosePopup'
				: view._tag !== 'Streamed' ||
					  expected._tag !== 'Selected' ||
					  expected.record !== opener ||
					  steering() !== 'person'
					? 'Promote'
					: view.site === 'App'
						? 'ClosePopup'
						: 'PromoteAndForeground';
		async function settle(prepared: Result<OwnedRecord<L>, DriverError>): Promise<Result<void, DriverError>> {
			if (prepared.isErr()) {
				return prepared;
			}
			return action === 'PromoteAndForeground'
				? (await foreground(prepared.value, expected)).map(() => {})
				: Result.ok();
		}
		return { action, settle };
	}

	function committed(record: OwnedRecord<L>) {
		const selected = selectedNow();
		if (selected._tag === 'Selected' && selected.record === record && record.state._tag === 'Live') {
			publish(record, record.state.live, 'Commit');
		}
	}

	function started(record: OwnedRecord<L>): Result<void, DriverError> {
		if (record.state._tag !== 'Live' || isClosing()) {
			return Result.err(pageChangedError());
		}
		publish(record, record.state.live, 'Start');
		return Result.ok();
	}

	function promptTarget(record: TabRecord<L>) {
		const current = selectedNow();
		return current._tag === 'Selected' && current.record === record
			? ({
					_tag: 'Selected',
					address: current.tab.publication.get().url,
					publish: (prompt: DriverPrompt) => offerPrompt(current, prompt)
				} as const)
			: ({ _tag: 'Unselected' } as const);
	}

	function offerPrompt(selected: Selected, prompt: DriverPrompt) {
		if (selected.prompts.hasListeners()) {
			selected.prompts.publish(prompt);
			return;
		}
		const { held } = selected.record;
		held.add(prompt);
		if (prompt.retirement._tag === 'Watch') {
			void prompt.retirement.done.then(() => held.delete(prompt));
		}
	}

	function presentCursor(record: TabRecord<L>, step: CursorStep, icon: () => Promise<Result<string, DriverError>>) {
		const captured = selectedNow();
		if (!cursor.hasListeners() || captured._tag !== 'Selected' || captured.record !== record) {
			return;
		}
		void background(
			'present cursor',
			icon().then((read) =>
				read.map((value) => {
					if (selectedNow() === captured) {
						cursor.publish({ ...step, generation: captured.generation, icon: value });
					}
				})
			)
		);
	}

	function diagnostic(event: DriverDiagnostic) {
		const projected: Record<string, JsonValue> = {};
		for (const [key, value] of Object.entries(event.entry)) {
			projected[key] =
				key === 'url' && isString(value)
					? privacy.redactUrl(value, 'OriginAndPath')
					: isString(value)
						? privacy.redact(value)
						: value;
		}
		diagnostics.publish({ ...event, entry: projected });
	}

	function crashed(record: OwnedRecord<L>) {
		// EDGE_CASE: A crashed renderer is closed before anything else talks to it.
		const closed = record.physical.close();
		const prior = record.state;
		if (prior._tag === 'Preparing') {
			record.gone.abort('The browser tab crashed.');
			transitionTab(record, { _tag: 'Crashed', closed: prior.ready.promise.then(() => closed) });
			void retire(record);
			return;
		}
		if (prior._tag !== 'Live') {
			return;
		}
		transitionTab(record, { _tag: 'Crashed', closed });
		if (record.ownership === 'Borrowed') {
			crashTerminal('The caller-owned Playwright page crashed.');
			return;
		}
		const active = selectedNow();
		if (active._tag !== 'Selected' || active.record !== record) {
			void retire(record);
			return;
		}
		const { url, viewport } = prior.live.tab.publication.get();
		const state = lifetime.get();
		if (
			state._tag === 'Live' &&
			state.crashes._tag === 'Recovered' &&
			performance.now() - state.crashes.at < CRASH_RECOVERY_COOLDOWN_MS
		) {
			const path = privacy.redactUrl(url, 'PathAndQuery').replace(/[?#].*$/, '');
			crashTerminal(`Chrome crashed twice within a minute on ${path}; it most likely ran out of memory.`);
			return;
		}
		void work.track(recover(active, url, viewport));
	}

	async function recover(expected: Selected, url: string, viewport: ViewportSize) {
		const abort = new AbortController();
		const signal = AbortSignal.any([setup.signal, abort.signal]);
		const cancel = asSignal(signal);
		let witness: Selected | Recovery = expected;
		function unchanged() {
			return selectedNow() === witness;
		}
		function fail(message: string) {
			if (unchanged()) {
				port.journal.append('page_recovery_failed', { error: message }, SHARED);
				crashTerminal(message);
			}
		}
		const pending = candidate();
		const outcome = await awaitBounded(pending, CRASH_RECOVERY_TIMEOUT_MS);
		if (outcome._tag !== 'Settled') {
			abort.abort('Browser recovery timed out.');
		}
		const found =
			outcome._tag === 'Settled'
				? outcome.value
				: Result.err(
						refusedError(
							`The page crashed and Chromium could not recover it at ${privacy.redactUrl(url, 'OriginAndPath')}.`
						)
					);
		if (found.isErr()) {
			fail(found.error.message);
			void retire(expected.record);
			await pending;
			return;
		}
		await reload(found.value);

		async function candidate() {
			const policy = port.recoveryUrl;
			const address =
				policy._tag === 'Host'
					? await unlessCancelled(
							cancel,
							'Acquire',
							Result.tryPromise({
								try: () => policy.resolveRecoveryUrl(url, signal),
								catch: stoppedFrom
							}).then((reply) => Result.flatten(reply))
						)
					: Result.ok(url);
			if (address.isErr()) {
				return address;
			}
			if (!unchanged() || checkCancel(cancel, 'Acquire').isErr()) {
				return Result.err(pageChangedError());
			}
			const path = privacy.redactUrl(address.value, 'PathAndQuery');
			const recovering: Recovery = {
				_tag: 'Recovering',
				generation: expected.generation,
				error: new PageCrashedError({
					message: `The page crashed and was reloaded at ${path}, so its state may differ. Observe it and repeat the step.`
				})
			};
			witness = recovering;
			transition({ _tag: 'Select', selection: recovering });
			port.journal.append('page_crashed', { url: privacy.redactUrl(url, 'OriginAndPath') }, SHARED);
			void retire(expected.record);
			const acquired = await acquireCandidate(cancel, async (live) =>
				(await port.resize(live, viewport, cancel)).andThen(() =>
					unchanged() ? Result.ok() : Result.err(pageChangedError())
				)
			);
			if (acquired.isErr()) {
				return acquired;
			}
			return Result.ok({ ...acquired.value, address: address.value });
		}

		async function reload({ record, live, address }: Candidate) {
			const departed = new AbortController();
			const unwatch = watch(
				(state) => state.selection,
				(selection) => {
					if (selection !== witness) {
						departed.abort();
					}
				}
			);
			function load(stop: AbortSignal) {
				return loadWithin(live, address, stop);
			}
			const abandoned = AbortSignal.any([departed.signal, record.gone.signal]);
			const loaded = servedByApp(address)
				? await watchedLoad(load, load, abandoned, LOAD_ERRORS)
				: await load(abandoned);
			unwatch();
			if (loaded.isErr()) {
				port.journal.append('page_recovery_navigation_failed', { error: loaded.error.message }, SHARED);
			}
			// EDGE_CASE: A closed tab fails its load before it is reported gone; activation asks the browser first.
			if ((await foreground(record, witness, 'Recover')).isErr()) {
				fail(TAB_CLOSED);
				await retire(record);
			}
		}
	}

	function servedByApp(address: string) {
		const app = port.appTarget.current();
		if (view._tag !== 'Streamed' || app._tag !== 'AppTarget') {
			return false;
		}
		const { upstream } = app.target._tag === 'Stable' ? app.target.spec : app.target.previous;
		const parsed = URL.parse(address);
		return parsed !== null && parsed.origin === upstream;
	}

	function crashTerminal(message: string) {
		void close(message, { _tag: 'Failed', error: new PageCrashedError({ message }) });
	}

	function close(reason = 'Browser session closed.', terminal: Selection = { _tag: 'Closed', reason }) {
		const state = lifetime.get();
		if (state._tag === 'Closing') {
			return state.done;
		}
		const done = Promise.withResolvers<Result<void, CleanupFailedError>>();
		transition({ _tag: 'Close', reason, terminal, done: done.promise });
		setup.abort(reason);
		const drained = port.closing((...entries) => failures.push(...entries));
		void drain().then((closed) => {
			drained();
			done.resolve(closed);
		});
		return done.promise;
	}

	async function drain() {
		await Promise.all(Array.from(registry.values(), retire));
		await work.drain();
		await Promise.all(Array.from(registry.values(), retire));
		const closed = await stack.close();
		const cleanup = cleanupOf(closed.isErr() ? [...failures, ...closed.error.failures] : failures);
		return cleanup._tag === 'Failed' ? Result.err(cleanup.error) : Result.ok();
	}

	function announce(arrival: Promise<void>) {
		announced.add(arrival);
		void arrival.then(() => announced.delete(arrival));
	}

	function opening() {
		const pending = [...announced];
		for (const { state } of registry.values()) {
			if (state._tag === 'Preparing') {
				pending.push(state.ready.promise);
			}
		}
		return pending;
	}

	async function listTabs(cancel: WaitCancel): Promise<Result<readonly TabView[], DriverError>> {
		const pending = opening();
		if (pending.length > 0) {
			const opened = await unlessCancelled(
				cancel,
				'Read',
				Promise.all(pending).then(() => Result.ok())
			);
			if (opened.isErr()) {
				return opened;
			}
		}
		const current = selectedNow();
		return Result.all(
			await Promise.all(
				Array.from(publicTabs(), async ([index, { record, live }]) => {
					const { tab } = live;
					const generation = tab.generation();
					const title = await createReadGate({
						stop: { _tag: 'Navigation', fn: () => port.stopNavigation(live) },
						retire: () => retireGeneration(record, generation, () => Promise.resolve(Result.ok())),
						onLateError: { _tag: 'StderrOnly' }
					}).run({
						phase: 'Read',
						signal: cancel,
						releaseLate: NONE,
						work: (signal) => port.title(live, asSignal(signal))
					});
					return title.andThen((text): Result<TabView, DriverError> =>
						tab.generation() !== generation
							? Result.err(pageChangedError())
							: Result.ok({
									index,
									title: privacy.redact(text, 500),
									url: privacy.redactUrl(tab.publication.get().url, 'OriginAndPath'),
									selected: current._tag === 'Selected' && current.record === record
								})
					);
				})
			)
		);
	}

	async function loadWithin(live: L, url: string, signal: AbortSignal) {
		const overdue = new AbortController();
		const abandoned = AbortSignal.any([signal, overdue.signal]);
		// EDGE_CASE: An abandoned load keeps navigating, and holds the renderer until it is stopped.
		function stop() {
			void port.stopNavigation(live);
		}
		abandoned.addEventListener('abort', stop, { once: true });
		const timer = setTimeout(
			() => overdue.abort('The page did not respond in time.'),
			NAVIGATION_RESPONSE_TIMEOUT_MS
		);
		try {
			return await port.load(live, url, asSignal(abandoned));
		} finally {
			clearTimeout(timer);
			abandoned.removeEventListener('abort', stop);
		}
	}

	type Replacement = Candidate & { readonly old: OwnedRecord<L> };

	async function acquireCandidate(
		cancel: WaitCancel,
		prepare: (live: L, record: TabRecord<L>) => Promise<Result<void, DriverError>>
	): Promise<Result<Acquired, DriverError>> {
		const created = await port.openPrivate(cancel);
		if (created.isErr()) {
			return created;
		}
		const record = created.value;
		const accepted = await accept();
		return accepted.isErr()
			? Result.err(attachAcquisitionCleanup(accepted.error, await retire(record)))
			: Result.ok({ record, live: accepted.value });

		async function accept(): Promise<Result<L, DriverError>> {
			if (record.state._tag !== 'Live') {
				return Result.err(refusedError(TAB_CLOSED));
			}
			const { live } = record.state;
			const prepared = await prepare(live, record);
			return record.state._tag === 'Live' ? prepared.map(() => live) : Result.err(refusedError(TAB_CLOSED));
		}
	}

	async function replace(address: string, signal: AbortSignal): Promise<Result<Replacement, DriverError>> {
		const expected = selectedNow();
		if (expected._tag !== 'Selected') {
			return Result.err(pageChangedError());
		}
		const old = expected.record;
		const acquired = await acquireCandidate(asSignal(signal), async (live, record) => {
			const loaded = await loadWithin(live, address, AbortSignal.any([signal, record.gone.signal]));
			if (loaded.isErr()) {
				return loaded;
			}
			if (loaded.value !== 'Ok') {
				return Result.err(refusedError(APP_MISSING));
			}
			const current = selectedNow();
			if (current._tag !== 'Selected' || current.record !== old) {
				return Result.err(pageChangedError());
			}
			return (await foreground(record, current)).map(() => {});
		});
		if (acquired.isErr()) {
			return acquired;
		}
		return Result.ok({ ...acquired.value, old, address });
	}

	async function commitReplaced({ old, live, address }: Replacement, storage: ReplacedStorage) {
		const cleanups = [background('close replaced tab', retire(old))];
		if (storage._tag === 'Clear') {
			const previous = URL.parse(storage.previousUpstream);
			if (previous !== null) {
				const next = new URL(address);
				if (previous.origin !== next.origin) {
					cleanups.push(background('clear replaced site storage', port.clearStorage(live, previous.origin)));
				}
				if (previous.hostname !== next.hostname) {
					const domain = new RegExp('^\\.?' + previous.hostname.replaceAll('.', '\\.') + '$');
					cleanups.push(background('clear replaced site cookies', port.clearCookies(live, domain)));
				}
			}
		}
		await Promise.all(cleanups);
	}

	async function restoreReplaced({ old, record }: Replacement) {
		await background('restore replaced tab', foreground(old, selectedNow()));
		// EDGE_CASE: The old tab may be gone by now; closing the only tab would end the browser.
		if (publicTabs().size > 1) {
			await background('close refused tab', retire(record));
		}
	}

	function driver(
		capabilities: DriverCapabilities,
		downloads: BrowserDriver['downloads'],
		pages: 'Owned' | 'Borrowed'
	): BrowserDriver {
		async function replaceTab(address: string, signal: AbortSignal): Promise<Result<ReplacedTab, DriverError>> {
			return (await replace(address, signal)).map((replaced) => ({
				commit: (previousUpstream) =>
					commitReplaced(
						replaced,
						capabilities.storageWrites === 'Owned' ? { _tag: 'Clear', previousUpstream } : { _tag: 'Keep' }
					),
				restore: () => restoreReplaced(replaced)
			}));
		}
		function status(grant: DocumentGrant): DocumentGrantStatus {
			const selected = selectedNow();
			return selected._tag === 'Selected' && selected.grant === grant
				? 'Active'
				: isClosing()
					? 'Revoked'
					: 'Replaced';
		}
		return {
			capabilities,
			bindingAuthority: {
				status,
				verify: (grant, required) => (status(grant) === required ? Result.ok() : Result.err(pageChangedError()))
			},
			tabs: { _tag: 'Available', operations: { list: listTabs } },
			tabReplacement: pages === 'Borrowed' ? UNSUPPORTED : { _tag: 'Available', operations: { replaceTab } },
			downloads,
			subscribeSelection: (listener) => watch((state) => state.selection, listener),
			subscribeDiagnostics: diagnostics.subscribe,
			subscribeCursor: cursor.subscribe,
			close: () => close()
		};
	}

	return {
		lifetime: () => lifetime.get(),
		watch,
		signal: setup.signal,
		nextId,
		nextGeneration,
		find: (id: string) => presence(registry, id),
		background,
		track: work.track,
		open,
		preparing,
		exited,
		crashed,
		close,
		popup,
		announce,
		committed,
		started,
		promptTarget,
		presentCursor,
		diagnostic,
		driver
	};
}
