import { Result } from 'better-result';

import { decodePosition } from './driver-support.ts';
import type { EvaluatorOp } from './driver.ts';
import { refusedError } from './errors.ts';
import type { RefusedError } from './errors.ts';
import type { JsonValue } from './format.ts';
import { isBoolean, isFiniteNumber, isJsonArray, isRecord, isString } from './guards.ts';
import type { PageFunctionResult } from './page-functions.ts';

type Wire = JsonValue | undefined;
type Check = (input: Wire) => boolean;

function checkFields(fields: Readonly<Record<string, Check>>): Check {
	const entries = Object.entries(fields);
	return (raw) => isRecord(raw) && entries.every(([key, check]) => check(raw[key]));
}

function oneOf(...options: readonly (string | true)[]): Check {
	return (raw) => options.some((option) => raw === option);
}

function list(check: Check): Check {
	return (raw) => isJsonArray(raw) && raw.every(check);
}

function optional(check: Check): Check {
	return (raw) => raw === undefined || check(raw);
}

function either(...checks: readonly Check[]): Check {
	return (raw) => checks.some((check) => check(raw));
}

function ambiguousCount(raw: Wire): raw is number {
	return isFiniteNumber(raw) && Number.isInteger(raw) && raw > 1;
}

const tier = oneOf('Direct', 'RowBound');
const truncation = optional(oneOf(true));
const facts = checkFields({
	dialog: optional(isString),
	loading: optional(oneOf(true)),
	submit: optional(
		checkFields({
			name: isString,
			reason: oneOf('form busy', 'required fields are empty', 'form has invalid fields', 'reason not shown')
		})
	),
	invalid: optional(
		list(
			checkFields({
				label: isString,
				reason: oneOf(
					'marked invalid',
					'wrong format',
					'does not match required pattern',
					'out of range',
					'invalid value'
				)
			})
		)
	),
	required: optional(list(isString)),
	focus: optional(
		checkFields({
			tag: isString,
			label: isString,
			state: oneOf('', ' [masked]', ' (checked)', ' (unchecked)', ' (empty)')
		})
	),
	selects: optional(
		list(checkFields({ label: isString, selected: isString, options: list(isString), more: isFiniteNumber }))
	)
});
const digest = checkFields({
	title: isString,
	top: isFiniteNumber,
	left: isFiniteNumber,
	height: isFiniteNumber,
	view: isFiniteNumber,
	domRevision: isFiniteNumber,
	headings: list(isString),
	axFallback: either(
		checkFields({ _tag: oneOf('Skip', 'Main') }),
		checkFields({ _tag: oneOf('Child'), urls: list(isString) })
	),
	outline: optional(
		list(
			checkFields({
				label: isString,
				pct: isFiniteNumber,
				kind: oneOf('h1', 'h2', 'h3', 'nav', 'main', 'aside', 'tablist', 'dialog', 'scroll')
			})
		)
	),
	refs: optional(
		list(
			checkFields({
				ref: isString,
				role: isString,
				name: isString,
				row: isString,
				tier,
				isNew: isBoolean,
				hint: optional(isString)
			})
		)
	),
	facts: optional(facts),
	text: optional(
		either(
			checkFields({ _tag: oneOf('Plain'), value: isString, truncated: truncation }),
			checkFields({
				_tag: oneOf('Segmented'),
				truncated: truncation,
				segments: list(
					checkFields({
						text: isString,
						sep: oneOf('None', 'Space', 'Pipe', 'Break'),
						ref: optional(isString),
						raw: optional(isString)
					})
				)
			})
		)
	)
});
const RENDERER_VERDICT = {
	findRef: either(
		checkFields({ _tag: oneOf('Found'), ref: isString, tier }),
		checkFields({ _tag: oneOf('BlockedBeforeInput'), reason: oneOf('Disabled', 'Obscured') }),
		checkFields({ _tag: oneOf('Ambiguous'), count: ambiguousCount }),
		checkFields({ _tag: oneOf('NotFound', 'IncompleteScan') })
	),
	routeTo: isBoolean,
	staleRoutes: isBoolean,
	scrollToText: isBoolean,
	passwordVisible: isBoolean,
	viteProblem: isString,
	agentPointer: isFiniteNumber,
	resolveRef: (raw) =>
		decodePosition(raw).isOk() &&
		isRecord(raw) &&
		(raw._tag === 'BlockedBeforeInput' || (isString(raw.role) && isString(raw.tag))),
	scrollTarget: checkFields({ _tag: oneOf('Scrolled', 'Unavailable') }),
	revealRef: checkFields({ _tag: oneOf('Revealed', 'InPlace') }),
	readRegion: checkFields({ text: isString, truncated: isBoolean, found: isBoolean }),
	findInPage: checkFields({
		count: isFiniteNumber,
		scrolled: isBoolean,
		truncated: truncation,
		matches: list(
			checkFields({
				text: isString,
				at: isFiniteNumber,
				pct: isFiniteNumber,
				visible: isBoolean,
				x: optional(isFiniteNumber),
				y: optional(isFiniteNumber)
			})
		)
	}),
	pageDigest: digest
} satisfies Readonly<Record<EvaluatorOp, Check>>;

export function decodeRendererReply<K extends EvaluatorOp>(
	op: K,
	raw: JsonValue
): Result<PageFunctionResult<K>, RefusedError> {
	if (!RENDERER_VERDICT[op](raw)) {
		return Result.err(refusedError('The renderer returned an invalid result for ' + op + '.'));
	}
	// SAFETY: RENDERER_VERDICT validated the reply against the schema for this operation.
	return Result.ok(raw as PageFunctionResult<K>);
}
