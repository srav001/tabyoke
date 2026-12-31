import type { makeBrowserRefs } from '../core/page-functions.ts';
import type { CheckedClickRequest } from '../core/page.ts';
import type { PointTarget } from '../core/tool-schema.ts';

export type { BrowserDom, findFormOption, PageFunctions } from '../core/page-functions.ts';
export type BrowserRefs = ReturnType<typeof makeBrowserRefs>;
export type PointerAction =
	| { readonly _tag: 'Move'; readonly x: number; readonly y: number }
	| { readonly _tag: 'Click'; readonly target: PointTarget; readonly button: 'left' | 'right'; readonly count: 1 | 2 }
	| {
			readonly _tag: 'Click';
			readonly target: { readonly _tag: 'Ref' } & Pick<CheckedClickRequest, 'ref' | 'epoch' | 'resolve'>;
			readonly button: 'left';
			readonly count: 1;
	  }
	| { readonly _tag: 'Wheel'; readonly dx: number; readonly dy: number };
export {
	browserInitBootstrapSource,
	changesDocument,
	cursorMarkup,
	findFormOptionSource,
	LONG_POLL_CUTOFF_MS,
	pageFunctionsSource
} from '../generated/injected-sources.ts';
