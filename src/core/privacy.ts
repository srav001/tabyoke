import { inspect } from 'node:util';

import { Result } from 'better-result';

import type { AccountingAttribution } from './config.ts';
import { JOURNAL_REPLAY_RING_SIZE, MAX_URL_CHARS, PKG_NAME, SITE_STATE_SECRET_MIN_CHARS } from './constants.ts';
import { transformErrorText } from './errors.ts';
import type { BrowserError, ProjectedErrors } from './errors.ts';
import type { JsonRecord, JsonValue, TextProjector } from './format.ts';
import { isObject, isRecord, isString, presence } from './guards.ts';
import { invokeObserver } from './signal.ts';

export type PrivacyScope = 'Text' | 'ChildOutput';

export type RedactBoundary = 'Exact' | 'Prefix';

export interface PrivacyVault {
	registerPrivate(value: string): void;
	redact(text: string, limit?: number, boundary?: RedactBoundary, from?: number, scope?: PrivacyScope): string;
	redactUrl(url: string, mode: 'OriginAndPath' | 'PathAndQuery'): string;
	redactOutput(text: string, boundary: RedactBoundary, limit?: number, from?: number): string;
	projectTextSafe(hostProject: HostTextProjector, text: string): string;
}

export type HostTextProjector = (text: string) => string;

export interface JournalEvent {
	readonly seq: number;
	readonly timestamp: string;
	readonly type: string;
	readonly sessionId?: string;
	readonly details: JsonRecord;
}

export interface JournalPublisher {
	append(type: string, details: JsonRecord, attribution: AccountingAttribution): void;
	subscribe(listener: (event: JournalEvent) => void): () => void;
	recent(): readonly JournalEvent[];
	listenerCount(): number;
}

const logFormat = {
	customInspect: false,
	breakLength: Infinity,
	depth: Infinity,
	maxArrayLength: Infinity,
	maxStringLength: Infinity
};
const escaped =
	/\+|%(?:[0-7][\da-f]|[cd][\da-f](?:%[89ab][\da-f])|e[\da-f](?:%[89ab][\da-f]){2}|f[0-4](?:%[89ab][\da-f]){3})/iy;

// EDGE_CASE: A clipped pipe record can end partway through a percent-encoded code point.
const partialEscape =
	/%(?:[\da-f]?|[cd][\da-f](?:%[\da-f]?)?|e[\da-f](?:%[89ab][\da-f])?(?:%[\da-f]?)?|f[0-4](?:%[89ab][\da-f]){0,2}(?:%[\da-f]?)?)$/i;

const APP_OUTPUT_LIMIT = 4_096;

type Span = { readonly start: number; readonly end: number; readonly source: number; readonly after: number };
type OnRange = (start: number, end: number) => void;
type SecretEntry = { readonly table: Uint32Array; readonly encoded: 'Encoded' | 'Plain'; readonly scope: PrivacyScope };
type Marks = { readonly _tag: 'Clean' } | { readonly _tag: 'Marked'; readonly ranges: [number, number][] };
const CLEAN: Marks = { _tag: 'Clean' };

function advance(form: string, table: Uint32Array, matched: number, char: string) {
	while (matched && char !== form[matched]) {
		matched = table[matched - 1]!;
	}
	return matched + Number(char === form[matched]);
}
function prefixTable(form: string) {
	const table = new Uint32Array(form.length);
	for (let i = 1, matched = 0; i < form.length; i++) {
		table[i] = matched = advance(form, table, matched, form.charAt(i));
	}
	return table;
}

export function createPrivacyVault(): PrivacyVault {
	const secrets = new Map<string, SecretEntry>();
	let reach = 0;
	function register(value: string, scope: PrivacyScope) {
		if (!value) {
			return;
		}
		const collapsed = value.replace(/\s+/g, ' ').trim();
		const candidates = [
			value,
			JSON.stringify(value).slice(1, -1),
			inspect(value, logFormat).slice(1, -1),
			encodeURIComponent(value.toWellFormed()),
			new URLSearchParams([['', value]]).toString().slice(1)
		];
		// EDGE_CASE: DOM and accessibility extraction trim and collapse whitespace; register the normalized form when non-trivial.
		if (collapsed && collapsed !== value && collapsed.length >= 4) {
			candidates.push(collapsed);
		}
		for (const form of candidates) {
			const existing = presence(secrets, form);
			if (existing._tag === 'Absent') {
				secrets.set(form, {
					table: prefixTable(form),
					encoded: /[%+]/.test(form) ? 'Encoded' : 'Plain',
					scope
				});
			} else if (scope === 'Text' && existing.value.scope === 'ChildOutput') {
				secrets.set(form, { ...existing.value, scope });
			}
		}
		reach = Math.max(reach, value.length * 9);
	}
	function registerPrivate(value: string) {
		register(value, 'Text');
		// EDGE_CASE: Child pipes emit independent lines; fragments must not change public results.
		if (value.includes('\n')) {
			for (const line of value.split(/\r?\n/)) {
				register(line, 'ChildOutput');
			}
		}
	}
	function scan(
		text: string,
		mode: 'Plain' | 'Encoded' | 'Decoded',
		boundary: RedactBoundary,
		scope: PrivacyScope,
		offset: (index: number, edge: 'Start' | 'End') => number,
		onRange: OnRange
	) {
		for (const [form, secret] of secrets) {
			const { table, encoded } = secret;
			if (scope === 'Text' && secret.scope === 'ChildOutput') {
				continue;
			}
			if (mode === 'Decoded' || encoded === mode) {
				for (let at = text.indexOf(form); at >= 0; at = text.indexOf(form, at + 1)) {
					onRange(offset(at, 'Start'), offset(at + form.length, 'End'));
				}
			}
			if (boundary === 'Prefix') {
				let matched = 0;
				for (let i = Math.max(0, text.length - form.length + 1); i < text.length; i++) {
					matched = advance(form, table, matched, text.charAt(i));
				}
				if (matched) {
					onRange(offset(text.length - matched, 'Start'), offset(text.length, 'End'));
				}
			}
		}
	}
	function scanMatches(text: string, boundary: RedactBoundary, scope: PrivacyScope, onRange: OnRange) {
		if (!reach) {
			return;
		}
		scan(text, 'Plain', boundary, scope, (index) => index, onRange);
		let percent = text.indexOf('%');
		let plus = text.indexOf('+');
		if (percent < 0 && plus < 0) {
			return;
		}
		let decoded = '';
		let form = '';
		let copied = 0;
		let to = -1;
		const spans: Span[] = [];
		function offset(index: number, edge: 'Start' | 'End') {
			let lo = 0;
			let hi = spans.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				const span = spans[mid];
				if (span!.start <= index) {
					lo = mid + 1;
				} else {
					hi = mid;
				}
			}
			if (lo === 0) {
				return index + from;
			}
			const span = spans[lo - 1]!;
			// EDGE_CASE: a match touching one UTF-16 half of a decoded point masks the full escape.
			if (index < span.end) {
				return edge === 'Start' || index === span.start ? span.source : span.after;
			}
			return index + span.after - span.end;
		}
		let from = 0;
		function scanWindow() {
			scan(text.slice(from, to), 'Encoded', 'Exact', scope, (index) => index + from, onRange);
			const tail = text.slice(copied, to);
			const cropped = to === text.length ? boundary : 'Exact';
			if (spans.length) {
				scan(decoded + tail, 'Decoded', cropped, scope, offset, onRange);
			}
			if (form !== decoded) {
				scan(form + tail, 'Decoded', cropped, scope, offset, onRange);
			}
		}
		// PERF: encoded literals must touch a marker. Decoded matches can extend at most nine URL bytes per UTF-16 unit.
		while (percent >= 0 || plus >= 0) {
			const isPlus = plus >= 0 && (percent < 0 || plus < percent);
			const index = isPlus ? plus : percent;
			let size = 1;
			let raw = '+';
			let value = ' ';
			if (isPlus) {
				plus = text.indexOf('+', index + 1);
			} else {
				escaped.lastIndex = index;
				const token = escaped.exec(text)?.[0];
				size = token?.length ?? 1;
				percent = text.indexOf('%', index + size);
				raw = value = token ?? '%';
				if (token) {
					const decodedToken = Result.try(() => decodeURIComponent(token));
					if (decodedToken.isOk()) {
						value = decodedToken.value;
					}
				}
			}
			const start = Math.max(0, index - reach);
			if (start > to) {
				if (to >= 0) {
					scanWindow();
				}
				from = copied = start;
				decoded = form = '';
				spans.length = 0;
			}
			const literal = text.slice(copied, index);
			const position = decoded.length + literal.length;
			decoded += literal + (isPlus ? raw : value);
			form += literal + value;
			copied = index + size;
			to = Math.min(text.length, copied + reach);
			if (!isPlus && raw !== value) {
				spans.push({ start: position, end: decoded.length, source: index, after: copied });
			}
		}
		if (to >= 0) {
			scanWindow();
		}
	}
	function redact(
		text: string,
		limit = Infinity,
		boundary: RedactBoundary = 'Exact',
		from = 0,
		scope: PrivacyScope = 'Text'
	) {
		let marks: Marks = CLEAN;
		scanMatches(text, boundary, scope, (start, stop) => {
			if (stop <= from) {
				return;
			}
			if (marks._tag === 'Clean') {
				marks = { _tag: 'Marked', ranges: [] };
			}
			marks.ranges.push([Math.max(start, from), stop]);
		});
		if (marks._tag === 'Clean') {
			return text.slice(from, from + limit);
		}
		let output = '';
		let end = from;
		for (const [start, stop] of marks.ranges.sort((a, b) => a[0] - b[0])) {
			if (stop <= end) {
				continue;
			}
			if (start >= end) {
				output += text.slice(end, start) + '[private]';
			}
			end = stop;
		}
		return (output + text.slice(end)).slice(0, limit);
	}
	function redactUrl(url: string, mode: 'OriginAndPath' | 'PathAndQuery') {
		const from = mode === 'PathAndQuery' ? (/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i.exec(url)?.[0].length ?? 0) : 0;
		const cut = url.search(mode === 'PathAndQuery' ? /#/ : /[?#]/);
		return redact(cut < 0 ? url : url.slice(0, cut), MAX_URL_CHARS, cut < 0 ? 'Exact' : 'Prefix', from);
	}
	function redactOutput(text: string, boundary: RedactBoundary, limit = APP_OUTPUT_LIMIT, from = 0) {
		const partial = boundary === 'Prefix' ? text.search(partialEscape) : -1;
		const raw = partial < 0 ? text : text.slice(0, partial);
		const masked = redact(raw, limit, boundary, from, 'ChildOutput');
		return partial < 0 ? masked : (masked + '[private]').slice(0, limit);
	}
	function projectTextSafe(hostProject: HostTextProjector, text: string): string {
		const masked = redact(text);
		const projected = Result.try({ try: () => hostProject(masked), catch: () => 'ProjectionFailed' as const });
		if (projected.isErr()) {
			try {
				process.stderr.write('Browser text projection refused.\n', () => {});
			} catch {}
			return '[private]';
		}
		return projected.value === masked ? masked : redact(projected.value);
	}
	return { registerPrivate, redact, redactUrl, redactOutput, projectTextSafe };
}

export function createTextProjector(
	vault: PrivacyVault,
	host: { publicText(text: string): string; publicUrl(url: string): string }
): TextProjector {
	const projectText = host.publicText.bind(host);
	const projectUrl = host.publicUrl.bind(host);
	const redact = vault.redact.bind(vault);
	const project = (value: string) => vault.projectTextSafe(projectText, value);
	const projected: ProjectedErrors = { errors: new WeakSet(), again: redact };
	return Object.freeze({
		redact,
		project,
		projectError: <E extends BrowserError>(error: E) => transformErrorText(error, project, projected),
		projectUrl: (value: string, mode: 'Full' | 'OriginAndPath' | 'PathAndQuery') =>
			vault.projectTextSafe(projectUrl, mode === 'Full' ? value : vault.redactUrl(value, mode))
	});
}

export function registerSiteSecrets(
	vault: PrivacyVault,
	site: {
		readonly cookies: readonly { readonly value: string }[];
		readonly localStorage: readonly (readonly [string, string])[];
	}
): void {
	function visit(raw: string): void {
		// SAFETY: JSON.parse without a reviver returns only JSON values.
		const decoded = Result.try(() => JSON.parse(raw) as JsonValue);
		// EDGE_CASE: Valid site state can nest deeply enough to exhaust the JS call stack.
		const remaining = decoded.isOk() ? [decoded.value, raw] : [raw];
		while (remaining.length > 0) {
			const value = remaining.pop()!;
			if (isString(value)) {
				if (value.length >= SITE_STATE_SECRET_MIN_CHARS) {
					vault.registerPrivate(value);
				}
			} else if (isObject(value)) {
				for (const child of Object.values(value)) {
					remaining.push(child);
				}
			}
		}
	}
	for (const { value } of site.cookies) {
		visit(value);
	}
	for (const [, value] of site.localStorage) {
		visit(value);
	}
}

export function reportPrivateOperationFailure(step: string): void {
	try {
		console.error(`[${PKG_NAME}] ${step} failed.`);
	} catch {}
}

export function createEventPump<Event>(consume: (event: Event) => void) {
	let phase: 'Idle' | 'Draining' = 'Idle';
	const pending: Event[] = [];
	function drain(input: { _tag: 'Batch'; operation: () => void } | { _tag: 'Flush' }): void {
		if (phase === 'Draining') {
			// EDGE_CASE: A nested drain delivers nothing; the outer drain delivers events enqueued meanwhile.
			if (input._tag === 'Batch') {
				input.operation();
			}
			return;
		}
		phase = 'Draining';
		try {
			if (input._tag === 'Batch') {
				input.operation();
			}
			for (const event of pending) {
				consume(event);
			}
		} finally {
			pending.length = 0;
			phase = 'Idle';
		}
	}
	function enqueue(event: Event) {
		pending.push(event);
		drain({ _tag: 'Flush' });
	}
	return { batch: (operation: () => void) => drain({ _tag: 'Batch', operation }), enqueue };
}

export function projectFrozenJson(
	record: JsonRecord,
	projectKey: (key: string) => string,
	projectText: (text: string, key: string, level: 'Root' | 'Nested') => string,
	root: { readonly _tag: 'All' } | { readonly _tag: 'Omit'; readonly key: string } = { _tag: 'All' }
): JsonRecord {
	const ancestors = new Set<object>([record]);
	function object(value: JsonRecord, level: 'Root' | 'Nested'): JsonRecord {
		const projected: { [key: string]: JsonValue } = {};
		for (const [key, raw] of Object.entries(value)) {
			if (level !== 'Root' || root._tag !== 'Omit' || key !== root.key) {
				Object.defineProperty(projected, projectKey(key), {
					value: visit(raw, key, level),
					enumerable: true,
					configurable: true
				});
			}
		}
		return Object.freeze(projected);
	}

	function visit(value: JsonValue, key: string, level: 'Root' | 'Nested'): JsonValue {
		if (isString(value)) {
			return projectText(value, key, level);
		}
		if (!isObject(value)) {
			return value;
		}
		if (ancestors.has(value)) {
			return null;
		}
		ancestors.add(value);
		const result = isRecord(value)
			? object(value, 'Nested')
			: Object.freeze(value.map((item) => visit(item, '', 'Nested')));
		ancestors.delete(value);
		return result;
	}
	return object(record, 'Root');
}

export function createJournalPublisher(params: {
	readonly accountingMode: 'Shared' | 'Scoped';
	readonly privacy: PrivacyVault;
	readonly onJournal:
		| { readonly _tag: 'None' }
		| { readonly _tag: 'Callback'; readonly fn: (event: JournalEvent) => void };
	readonly ringCapacity?: number;
}): JournalPublisher {
	const requestedCap = params.ringCapacity ?? JOURNAL_REPLAY_RING_SIZE;
	const cap = Number.isFinite(requestedCap)
		? Math.min(JOURNAL_REPLAY_RING_SIZE, Math.max(0, Math.floor(requestedCap)))
		: JOURNAL_REPLAY_RING_SIZE;
	const { privacy, onJournal, accountingMode } = params;
	const ring: JournalEvent[] = [];
	const listeners = new Map<(event: JournalEvent) => void, number>();
	let seq = 0;
	const delivery = createEventPump<JournalEvent>(function notify(event) {
		if (onJournal._tag === 'Callback') {
			invokeObserver('hooks.onJournal', onJournal.fn, event);
		}
		for (const [listener, through] of Array.from(listeners)) {
			if (event.seq > through) {
				invokeObserver('JournalPublisher.listener', listener, event);
			}
		}
	});

	function redactDetails(type: string, details: JsonRecord): JsonRecord {
		if (type !== 'app_output' || !isString(details.text)) {
			return projectFrozenJson(details, redact, redact);
		}
		const text = privacy.redactOutput(details.text, details.boundary === 'Prefix' ? 'Prefix' : 'Exact');
		return projectFrozenJson(
			details,
			redact,
			(value, key, level) => (level === 'Root' && key === 'text' ? text : redact(value)),
			{ _tag: 'Omit', key: 'boundary' }
		);
	}
	function redact(text: string): string {
		return privacy.redact(text);
	}
	function append(type: string, details: JsonRecord, attribution: AccountingAttribution): void {
		const base = {
			seq: ++seq,
			timestamp: new Date().toISOString(),
			type,
			details: redactDetails(type, details)
		};
		const event: JournalEvent = Object.freeze(
			accountingMode === 'Scoped' && attribution._tag === 'Session'
				? { ...base, sessionId: attribution.id }
				: base
		);
		ring.push(event);
		if (ring.length > cap) {
			ring.shift();
		}
		delivery.enqueue(event);
	}
	function subscribe(listener: (event: JournalEvent) => void): () => void {
		delivery.batch(() => {
			// EDGE_CASE: Reentrant appends queue live delivery until this replay completes.
			const through = seq;
			for (const event of ring.slice()) {
				invokeObserver('JournalPublisher.listener', listener, event);
			}
			listeners.set(listener, through);
		});
		return () => {
			listeners.delete(listener);
		};
	}
	function recent(): readonly JournalEvent[] {
		return ring.slice();
	}
	function listenerCount(): number {
		return listeners.size;
	}
	return { append, subscribe, recent, listenerCount };
}
