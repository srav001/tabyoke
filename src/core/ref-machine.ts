import { Buffer } from 'node:buffer';

import { refLabels } from '../generated/injected-sources.ts';
import {
	LIVE_TARGET_NAME_MAX,
	REF_HINT_CAP,
	REF_MAX_BYTES,
	REF_MAX_SAFE_ID,
	REF_NAME_CAP,
	REF_ROW_CAP
} from './constants.ts';
import { clipText } from './format.ts';
import type { AcceptedProjection } from './page.ts';
import type { DocumentGrant, DocumentId, DocumentIdentity, OwnerId, PageSlotView, Peer } from './session-machine.ts';

export type RefTier = 'RowBound' | 'Direct';

export interface RefCandidate {
	readonly ref: string;
	readonly tier: RefTier;
	readonly role: string;
	readonly name: string;
	readonly row: string;
	readonly hint: RefHint;
	readonly isNew: boolean;
}

export type PublicRef = {
	readonly ref: string;
	readonly role: string;
	readonly name: string;
	readonly row?: string;
	readonly hint?: string;
	readonly isNew?: boolean;
};

export type RefBaseline =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Active'; readonly lines: ReadonlyMap<string, string> };

type RefRevision = { readonly epoch: number; readonly acceptedSample: number };

type OwnedRefs = {
	readonly owner: OwnerId;
	readonly baseline: RefBaseline;
	readonly maxId: number;
};

export type RefState = RefRevision &
	(
		| { readonly _tag: 'Empty' }
		| (OwnedRefs &
				(
					| { readonly _tag: 'Sampling'; readonly sample: number }
					| {
							readonly _tag: 'Published';
							readonly document: DocumentIdentity;
							readonly advertised: ReadonlySet<string>;
					  }
					| { readonly _tag: 'Stale'; readonly generation: DocumentId; readonly url: string }
				))
	);

export type RefHint = { readonly _tag: 'None' } | { readonly _tag: 'Hint'; readonly text: string };

export type SelectedRefBlock =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Full' | 'Delta'; readonly text: string }
	| { readonly _tag: 'Unchanged'; readonly text: 'Refs: unchanged.' };

export type RefAcceptanceMode =
	| { readonly _tag: 'Auto'; readonly baseline: RefBaseline }
	| { readonly _tag: 'ItemsOnly' }
	| { readonly _tag: 'Lookup' };

export type SurfaceAuthority =
	| { readonly _tag: 'Revoked' }
	| { readonly _tag: 'Current'; readonly owner: OwnerId; readonly grant: DocumentGrant };

export type AcceptRefs = {
	readonly _tag: 'Accept';
	readonly sample: number;
	readonly document: DocumentIdentity;
	readonly advertised: ReadonlySet<string>;
	readonly maxId: number;
	readonly mode: RefAcceptanceMode;
};

export type RefEvent =
	| {
			readonly _tag: 'Reserve';
			readonly owner: OwnerId;
			readonly document: DocumentIdentity;
			readonly sample: number;
	  }
	| AcceptRefs
	| { readonly _tag: 'Cancel'; readonly sample: number }
	| { readonly _tag: 'Advertise'; readonly document: DocumentIdentity; readonly epoch: number; readonly ref: string }
	| { readonly _tag: 'InvalidateSlot'; readonly slot: PageSlotView }
	| { readonly _tag: 'InvalidateSurface'; readonly authority: SurfaceAuthority };

export type RefProjectionResult =
	| {
			readonly _tag: 'Projected';
			readonly block: SelectedRefBlock;
			readonly advertised: ReadonlySet<string>;
			readonly baseline: RefBaseline;
			readonly maxId: number;
			readonly items: readonly PublicRef[];
	  }
	| { readonly _tag: 'SuppressedByPrivacy' };

export interface ScreenFingerprint {
	readonly owner: OwnerId;
	readonly generation: DocumentId;
	readonly framePublication: number;
	readonly url: string;
	readonly domRevision: number;
	readonly scrollTop: number;
	readonly scrollLeft: number;
	readonly width: number;
	readonly height: number;
	readonly dialog: string;
}

export type LastScreen =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Delivered'; readonly fingerprint: ScreenFingerprint };

export type OutlineHistory =
	| { readonly _tag: 'None' }
	| { readonly _tag: 'Shown'; readonly generation: DocumentId; readonly pathAndQuery: string };

export interface ErrorWatermark {
	readonly browser: number;
	readonly network: number;
}

export interface ObservationHistory {
	readonly refs: RefState;
	readonly lastScreen: LastScreen;
	readonly outline: OutlineHistory;
	readonly errorWatermark: ErrorWatermark;
}

export type CaptureCommitInput = {
	readonly ticketSample: number;
	readonly document: DocumentIdentity;
	readonly refMode: 'Auto' | 'ItemsOnly';
	readonly projection: RefProjectionResult;
	readonly screenshotUpdate:
		| { readonly _tag: 'Keep' }
		| { readonly _tag: 'Clear' }
		| { readonly _tag: 'Set'; readonly fingerprint: ScreenFingerprint };
	readonly outlineUpdate: { readonly _tag: 'Keep' } | { readonly _tag: 'Shown'; readonly pathAndQuery: string };
	readonly errorUpdate: ErrorWatermark;
};

export type CaptureCommitOutcome =
	| { readonly _tag: 'Superseded' }
	| {
			readonly _tag: 'Accepted';
			readonly next: ObservationHistory;
			readonly projection: AcceptedProjection;
	  };

export type PublishedRefLookup = { readonly _tag: 'Found'; readonly epoch: number } | { readonly _tag: 'Missing' };

const REF_WHITESPACE = /\s+/g;
const NO_BASELINE: RefBaseline = { _tag: 'None' };

export function initialRefState(): RefState {
	return { _tag: 'Empty', epoch: 0, acceptedSample: 0 };
}

export function initialObservationHistory(): ObservationHistory {
	return {
		refs: initialRefState(),
		lastScreen: { _tag: 'None' },
		outline: { _tag: 'None' },
		errorWatermark: { browser: 0, network: 0 }
	};
}

export function refIndexOf(ref: string): number {
	return Number(ref.slice(ref.indexOf('e') + 1));
}

export function samePeer(a: Peer, b: Peer): boolean {
	return a.id === b.id && a.document === b.document && a.targetEpoch === b.targetEpoch;
}

export function sameDocumentGrant(a: DocumentGrant, b: DocumentGrant): boolean {
	return (
		a.grantId === b.grantId &&
		(a._tag === 'Native'
			? b._tag === 'Native' && a.contextId === b.contextId
			: b._tag === 'Remote' &&
				a.drive.id === b.drive.id &&
				samePeer(a.drive.peer, b.drive.peer) &&
				a.drive.attempt === b.drive.attempt &&
				a.drive.owner === b.drive.owner &&
				a.drive.steering === b.drive.steering)
	);
}

export function sameDocumentIdentity(a: DocumentIdentity, b: DocumentIdentity): boolean {
	return (
		a.generation === b.generation &&
		a.publication === b.publication &&
		a.framePublication === b.framePublication &&
		a.sourceRevision === b.sourceRevision &&
		a.url === b.url &&
		sameDocumentGrant(a.grant, b.grant)
	);
}

export function sameEpochIdentity(
	state: Extract<RefState, { readonly _tag: 'Published' | 'Stale' }>,
	owner: OwnerId,
	document: Pick<DocumentIdentity, 'generation' | 'url'>
): boolean {
	const { generation, url } = state._tag === 'Published' ? state.document : state;
	return state.owner === owner && generation === document.generation && url === document.url;
}

export function sameScreenFingerprint(a: ScreenFingerprint, b: ScreenFingerprint): boolean {
	return (
		a.owner === b.owner &&
		a.generation === b.generation &&
		a.framePublication === b.framePublication &&
		a.url === b.url &&
		a.domRevision === b.domRevision &&
		a.scrollTop === b.scrollTop &&
		a.scrollLeft === b.scrollLeft &&
		a.width === b.width &&
		a.height === b.height &&
		a.dialog === b.dialog
	);
}

function emptied({ epoch, acceptedSample }: RefState): RefState {
	return { _tag: 'Empty', epoch, acceptedSample };
}

export function refTransition(state: RefState, event: RefEvent): RefState {
	switch (event._tag) {
		case 'Reserve': {
			const kept =
				(state._tag === 'Published' || state._tag === 'Stale') &&
				sameEpochIdentity(state, event.owner, event.document) &&
				state.maxId < REF_MAX_SAFE_ID
					? state
					: { epoch: state.epoch + 1, baseline: NO_BASELINE, maxId: 0 };
			return {
				_tag: 'Sampling',
				owner: event.owner,
				epoch: kept.epoch,
				sample: event.sample,
				acceptedSample: state.acceptedSample,
				baseline: kept.baseline,
				maxId: kept.maxId
			};
		}
		case 'Cancel':
		case 'Accept': {
			if (state._tag !== 'Sampling' || state.sample !== event.sample) {
				return state;
			}
			if (event._tag === 'Cancel') {
				return emptied(state);
			}
			return {
				_tag: 'Published',
				owner: state.owner,
				document: event.document,
				epoch: state.epoch,
				acceptedSample: event.mode._tag === 'Auto' ? state.sample : state.acceptedSample,
				advertised: event.advertised,
				baseline: event.mode._tag === 'Auto' ? event.mode.baseline : state.baseline,
				maxId: Math.max(state.maxId, event.maxId)
			};
		}
		case 'Advertise': {
			if (
				state._tag !== 'Published' ||
				state.epoch !== event.epoch ||
				!sameDocumentIdentity(state.document, event.document)
			) {
				return state;
			}
			const advertised = new Set(state.advertised);
			advertised.add(event.ref);
			return { ...state, advertised, maxId: Math.max(state.maxId, refIndexOf(event.ref)) };
		}
		case 'InvalidateSlot': {
			const { slot } = event;
			if (state._tag !== 'Published' && state._tag !== 'Stale') {
				return state;
			}
			if (slot._tag !== 'Ready' || !sameEpochIdentity(state, state.owner, slot.document)) {
				return emptied(state);
			}
			if (state._tag === 'Stale' || sameDocumentIdentity(slot.document, state.document)) {
				return state;
			}
			return {
				_tag: 'Stale',
				owner: state.owner,
				generation: state.document.generation,
				url: state.document.url,
				epoch: state.epoch,
				acceptedSample: state.acceptedSample,
				baseline: state.baseline,
				maxId: state.maxId
			};
		}
		case 'InvalidateSurface': {
			const { authority } = event;
			if (
				state._tag === 'Stale' ||
				(state._tag === 'Published' &&
					(authority._tag === 'Revoked' ||
						authority.owner !== state.owner ||
						!sameDocumentGrant(authority.grant, state.document.grant)))
			) {
				return emptied(state);
			}
			return state;
		}
	}
}

export function lookupPublishedRef(state: RefState, document: DocumentIdentity, ref: string): PublishedRefLookup {
	return state._tag === 'Published' && sameDocumentIdentity(state.document, document) && state.advertised.has(ref)
		? { _tag: 'Found', epoch: state.epoch }
		: { _tag: 'Missing' };
}

type RefProjectionInput = {
	readonly candidates: readonly RefCandidate[];
	readonly epoch: number;
	readonly baseline: RefBaseline;
	readonly previousMaxId: number;
	readonly projectText: (text: string) => string;
};

export function projectPublicRefs(params: RefProjectionInput): RefProjectionResult {
	const { candidates, epoch, baseline, previousMaxId, projectText } = params;
	function isPublic(text: string): boolean {
		return projectText(text) === text;
	}
	function isPublicRecord(text: string): boolean {
		const contiguous = text.replaceAll('\u001f', '');
		return isPublic(contiguous) && (contiguous === text || isPublic(text.replaceAll('\u001f', ' ')));
	}
	const prefix = `r${epoch}e`;
	const advertised = new Set<string>();
	const lines = new Map<string, string>();
	const items: PublicRef[] = [];
	let maxId = previousMaxId;
	let fullBlock = 'Refs:';
	let bytes = Buffer.byteLength(fullBlock);
	let addedCount = 0;
	let addedLines = '';

	for (const { ref, tier, role, name: rawName, row: rawRow, hint: rawHint, isNew } of candidates) {
		if (!ref.startsWith(prefix)) {
			continue;
		}
		const idx = refIndexOf(ref);
		if (idx > maxId) {
			maxId = idx;
		}
		if (
			lines.has(ref) ||
			!isPublic(role) ||
			!isPublic(rawName) ||
			(rawRow.length > 0 && !isPublicRecord(rawRow)) ||
			(rawHint._tag === 'Hint' && !isPublic(rawHint.text))
		) {
			continue;
		}
		let fullName: string;
		let row = '';
		let hint = '';
		let suffix = '';
		if (tier === 'RowBound') {
			const labels = refLabels(rawName, rawRow);
			if (labels === undefined) {
				continue;
			}
			fullName = labels.name;
			if (labels.row.length > 0) {
				row = clipText(labels.row, REF_ROW_CAP);
				suffix = ' @' + JSON.stringify(row);
			}
		} else {
			fullName = rawName.replace(REF_WHITESPACE, ' ').trim();
			if (rawHint._tag === 'Hint') {
				hint = clipText(rawHint.text.replace(REF_WHITESPACE, ' ').trim(), REF_HINT_CAP);
				if (hint.length > 0) {
					suffix = ' ' + hint;
				}
			}
		}
		const baseLine = `${ref} ${role} ${JSON.stringify(clipText(fullName, REF_NAME_CAP))}${suffix}`;
		const shownLine = isNew ? '*' + baseLine : baseLine;
		const line = '\n' + shownLine;
		const length = Buffer.byteLength(line);
		if (bytes + length > REF_MAX_BYTES) {
			continue;
		}
		fullBlock += line;
		bytes += length;
		advertised.add(ref);
		lines.set(ref, baseLine);
		if (baseline._tag === 'Active' && baseline.lines.get(ref) !== baseLine) {
			addedCount++;
			addedLines += '\n+ ' + shownLine;
		}
		items.push({
			ref,
			role,
			name: clipText(fullName, LIVE_TARGET_NAME_MAX),
			...(row ? { row } : undefined),
			...(hint ? { hint } : undefined),
			...(isNew ? { isNew: true } : undefined)
		});
	}

	if (advertised.size === 0 && baseline._tag !== 'Active') {
		return { _tag: 'Projected', block: { _tag: 'None' }, advertised, baseline, maxId, items };
	}
	if (advertised.size > 0 && !isPublic(fullBlock)) {
		return { _tag: 'SuppressedByPrivacy' };
	}
	let block: SelectedRefBlock = advertised.size > 0 ? { _tag: 'Full', text: fullBlock } : { _tag: 'None' };
	if (baseline._tag === 'Active') {
		const removed: string[] = [];
		for (const ref of baseline.lines.keys()) {
			if (!lines.has(ref)) {
				removed.push(ref);
			}
		}
		if (removed.length === 0 && addedCount === 0) {
			block = { _tag: 'Unchanged', text: 'Refs: unchanged.' };
		} else if (advertised.size === 0 || baseline.lines.size > 0) {
			const removedLine = removed.length > 0 ? '\n- ' + removed.join(' ') : '';
			const delta = `Refs [delta -${removed.length} +${addedCount}]:${removedLine}${addedLines}`;
			if (advertised.size === 0 || Buffer.byteLength(delta) < bytes) {
				block = { _tag: 'Delta', text: delta };
			}
		}
		if ((block._tag === 'Delta' || block._tag === 'Unchanged') && !isPublic(block.text)) {
			return { _tag: 'SuppressedByPrivacy' };
		}
	}
	return { _tag: 'Projected', block, advertised, baseline: { _tag: 'Active', lines }, maxId, items };
}

export function commitCaptureHistory(history: ObservationHistory, input: CaptureCommitInput): CaptureCommitOutcome {
	const { ticketSample, document, projection, refMode, screenshotUpdate, outlineUpdate, errorUpdate } = input;
	const refs = refTransition(
		history.refs,
		projection._tag === 'Projected'
			? {
					_tag: 'Accept',
					sample: ticketSample,
					document,
					advertised: projection.advertised,
					maxId: projection.maxId,
					mode: refMode === 'Auto' ? { _tag: 'Auto', baseline: projection.baseline } : { _tag: 'ItemsOnly' }
				}
			: { _tag: 'Cancel', sample: ticketSample }
	);
	if (refs === history.refs) {
		return { _tag: 'Superseded' };
	}
	const lastScreen: LastScreen =
		screenshotUpdate._tag === 'Set'
			? { _tag: 'Delivered', fingerprint: screenshotUpdate.fingerprint }
			: screenshotUpdate._tag === 'Clear'
				? { _tag: 'None' }
				: history.lastScreen;
	const outline: OutlineHistory =
		outlineUpdate._tag === 'Shown'
			? { _tag: 'Shown', generation: document.generation, pathAndQuery: outlineUpdate.pathAndQuery }
			: history.outline;
	const errorWatermark = {
		browser: Math.max(history.errorWatermark.browser, errorUpdate.browser),
		network: Math.max(history.errorWatermark.network, errorUpdate.network)
	};
	const accepted: AcceptedProjection =
		projection._tag !== 'Projected'
			? { _tag: 'None' }
			: refMode === 'ItemsOnly'
				? { _tag: 'Items', items: projection.items }
				: projection.block._tag === 'None'
					? { _tag: 'None' }
					: { _tag: 'Block', text: projection.block.text };
	return { _tag: 'Accepted', next: { refs, lastScreen, outline, errorWatermark }, projection: accepted };
}
