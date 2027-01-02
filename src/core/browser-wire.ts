type RefTier = 'RowBound' | 'Direct';

export type RefCandidate = {
	readonly ref: string;
	readonly tier: RefTier;
	readonly role: string;
	readonly name: string;
	readonly row: string;
	readonly hint?: string;
	readonly isNew: boolean;
};

export type OutlineEntry = {
	readonly kind: 'h1' | 'h2' | 'h3' | 'nav' | 'main' | 'aside' | 'tablist' | 'dialog' | 'scroll';
	readonly label: string;
	readonly pct: number;
};

export type NameQuery =
	| { readonly _tag: 'Text'; readonly text: string }
	| { readonly _tag: 'Pattern'; readonly source: string; readonly flags: string };
export type RefQuery = { readonly role?: string; readonly name: NameQuery; readonly row?: string };
export type FindRefResult =
	| { readonly _tag: 'Found'; readonly ref: string; readonly tier: RefTier }
	| { readonly _tag: 'BlockedBeforeInput'; readonly reason: 'Disabled' | 'Obscured' }
	| { readonly _tag: 'NotFound' }
	| { readonly _tag: 'IncompleteScan' }
	| { readonly _tag: 'Ambiguous'; readonly count: number };

type FindInPageMatch = {
	readonly text: string;
	readonly at: number;
	readonly pct: number;
	readonly visible: boolean;
	readonly x?: number;
	readonly y?: number;
};

export type FindInPageResult = {
	readonly count: number;
	readonly matches: readonly FindInPageMatch[];
	readonly scrolled: boolean;
	readonly truncated?: true;
};

export type ReadRegionResult = { readonly text: string; readonly truncated: boolean; readonly found: boolean };

type SubmitReason = 'form busy' | 'required fields are empty' | 'form has invalid fields' | 'reason not shown';
type InvalidReason =
	| 'marked invalid'
	| 'wrong format'
	| 'does not match required pattern'
	| 'out of range'
	| 'invalid value';
type FocusState = '' | ' [masked]' | ' (checked)' | ' (unchecked)' | ' (empty)';

export type PageFacts = {
	readonly dialog?: string;
	readonly loading?: true;
	readonly submit?: { readonly name: string; readonly reason: SubmitReason };
	readonly invalid?: readonly { readonly label: string; readonly reason: InvalidReason }[];
	readonly required?: readonly string[];
	readonly focus?: { readonly tag: string; readonly label: string; readonly state: FocusState };
	readonly selects?: readonly {
		readonly label: string;
		readonly selected: string;
		readonly options: readonly string[];
		readonly more: number;
	}[];
};

type TextSegment = {
	readonly sep: 'None' | 'Space' | 'Pipe' | 'Break';
	readonly text: string;
	readonly ref?: string;
	readonly raw?: string;
};
export type ExtractedText =
	| { readonly _tag: 'Plain'; readonly value: string; readonly truncated?: true }
	| { readonly _tag: 'Segmented'; readonly segments: readonly TextSegment[]; readonly truncated?: true };

export type AxFallback =
	| { readonly _tag: 'Skip' }
	| { readonly _tag: 'Main' }
	| { readonly _tag: 'Child'; readonly urls: readonly string[] };

export type RefResolveMode = 'Strict' | 'AllowDirectRebind';
export type ResolveRefResult =
	| {
			readonly _tag: 'Resolved';
			readonly tier: RefTier;
			readonly x: number;
			readonly y: number;
			readonly role: string;
			readonly tag: string;
	  }
	| { readonly _tag: 'BlockedBeforeInput'; readonly reason: 'StaleOrChanged' | 'Disabled' | 'Obscured' };

export type ScrollTargetResult = { readonly _tag: 'Scrolled' } | { readonly _tag: 'Unavailable' };
export type RevealRefResult = { readonly _tag: 'Revealed' } | { readonly _tag: 'InPlace' };

export type PointerStyle = 'Off' | 'Animated';

export type EdgeStyle = 'Off' | 'Thin' | 'Bold';

export interface AgentOverlayPolicy {
	readonly pointer: PointerStyle;
	readonly edge: EdgeStyle;
}
