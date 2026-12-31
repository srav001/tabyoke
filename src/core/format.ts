import { Result } from 'better-result';

import type { AxFallbackResult } from '../shared/browser-semantics.ts';
import type { ExtractedText, OutlineEntry } from './browser-wire.ts';
import {
	AX_MAX_ITEM_CHARS,
	AX_MAX_LINES,
	AX_OUTPUT_CAP,
	ERROR_SUMMARY_CAP,
	FACTS_CAP,
	OUTLINE_CAP,
	OUTLINE_LABEL_CAP,
	VIEWPORT_TEXT_CAP
} from './constants.ts';
import type { BrowserError, RefusedError } from './errors.ts';
import { refusedError } from './errors.ts';
import type { FactsErrorDelta, FactsSample } from './page.ts';
import type { ViewportSize } from './session-machine.ts';
import type { ScreenshotClip } from './tool-schema.ts';

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonRecord = Extract<JsonValue, Readonly<Record<string, JsonValue>>>;

export interface FactInsert {
	readonly at: number;
	readonly sample: FactsSample;
}

export interface BrowserText {
	readonly output: string;
	readonly factInserts: readonly FactInsert[];
}

export interface TextProjector {
	readonly redact: (text: string, limit?: number, boundary?: 'Exact' | 'Prefix') => string;
	readonly projectUrl: (url: string, mode: 'Full' | 'OriginAndPath' | 'PathAndQuery') => string;
	readonly project: (text: string) => string;
	readonly projectError: <E extends BrowserError>(error: E) => E;
}

const LINE_BREAKS = /[\r\n\u2028\u2029]/g;
const WHITESPACE = /\s+/g;
const SEGMENT_GLUES = { None: '', Space: ' ', Pipe: ' | ', Break: '\n' } as const;
const AX_HEADER = 'Accessibility:';
const AX_TRUNCATED_NOTICE = '\n[truncated]';
const AX_NOTICE_BYTES = Buffer.byteLength(AX_TRUNCATED_NOTICE);

export function clipText(text: string, max: number, marker = '…'): string {
	return text.length > max ? text.slice(0, max - marker.length).toWellFormed() + marker : text;
}

export function clampScreenshotClip(clip: ScreenshotClip, viewport: ViewportSize): ScreenshotClip {
	const vw = Math.max(1, Math.floor(viewport.width));
	const vh = Math.max(1, Math.floor(viewport.height));
	const x = Math.min(vw - 1, Math.max(0, Math.round(clip.x)));
	const y = Math.min(vh - 1, Math.max(0, Math.round(clip.y)));
	const width = Math.min(vw - x, Math.max(1, Math.round(clip.width)));
	const height = Math.min(vh - y, Math.max(1, Math.round(clip.height)));
	return { x, y, width, height };
}

export function jpegDimensions(bytes: Uint8Array): Result<ViewportSize, RefusedError> {
	const image = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (image.length >= 4 && image.readUInt16BE(0) === 0xffd8) {
		for (let at = 2; at + 3 < image.length && image[at] === 0xff;) {
			const marker = image.readUInt8(at + 1);
			if (marker === 0xff || marker === 0x01) {
				at += marker === 0xff ? 1 : 2;
				continue;
			}
			const size = image.readUInt16BE(at + 2);
			if (marker === 0xda || marker === 0xd9 || size < 2 || at + 2 + size > image.length) {
				break;
			}
			if (marker >= 0xc0 && marker <= 0xc3 && size >= 11) {
				const height = image.readUInt16BE(at + 5);
				const width = image.readUInt16BE(at + 7);
				const components = image.readUInt8(at + 9);
				if (width > 0 && height > 0 && components > 0 && size === 8 + 3 * components) {
					return Result.ok({ width, height });
				}
				break;
			}
			at += 2 + size;
		}
	}
	return Result.err(refusedError('Screenshot dimensions unavailable.'));
}

export function toBase64(bytes: Uint8Array): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

export function coordinatesFor(size: ViewportSize): string {
	return `Screenshot: ${size.width} × ${size.height} pixels. Use pixel coordinates from the top-left, not a 0–1000 scale.`;
}

export function redactBoundedText(proj: TextProjector, rawText: string, truncated: 'No' | 'Yes'): string {
	const masked = truncated === 'Yes' ? proj.redact(rawText, Infinity, 'Prefix') : rawText;
	return proj.project(masked).trim();
}

export function formatPageOutline(proj: TextProjector, outline: readonly OutlineEntry[]): string {
	if (outline.length === 0) {
		return '';
	}
	let line = '';
	for (const { kind, label, pct } of outline) {
		const clean = clipText(proj.project(label).replace(WHITESPACE, ' ').trim(), OUTLINE_LABEL_CAP);
		line += (line ? ', ' : 'Outline: ') + `${kind} ${JSON.stringify(clean)}@${pct}%`;
	}
	return clipText(proj.project(line), OUTLINE_CAP, '...');
}

export function formatPageText(
	proj: TextProjector,
	extracted: ExtractedText | undefined,
	advertised: ReadonlySet<string>
): string {
	if (extracted === undefined) {
		return '';
	}
	let raw = extracted._tag === 'Plain' ? extracted.value : '';
	let truncated = extracted.truncated === true;
	if (extracted._tag === 'Segmented') {
		let pendingSep: keyof typeof SEGMENT_GLUES = 'None';
		for (const seg of extracted.segments) {
			if (seg.sep === 'Break' || (seg.sep === 'Pipe' && pendingSep !== 'Break') || pendingSep === 'None') {
				pendingSep = seg.sep;
			}
			if ((seg.ref !== undefined && advertised.has(seg.ref)) || seg.text.length === 0) {
				continue;
			}
			let text = seg.text;
			if (seg.raw !== undefined) {
				const redactedRaw = proj.project(seg.raw);
				if (redactedRaw !== seg.raw) {
					const cleanSlice = proj.project(text);
					text = cleanSlice === text && redactedRaw.includes(text) ? text : '[private]';
				}
			}
			const glue = raw.length === 0 ? '' : SEGMENT_GLUES[pendingSep];
			pendingSep = 'None';
			const remaining = VIEWPORT_TEXT_CAP - raw.length;
			if (glue.length + text.length > remaining) {
				if (remaining > glue.length) {
					raw += glue + text.slice(0, remaining - glue.length).toWellFormed();
				}
				truncated = true;
				break;
			}
			raw += glue + text;
		}
	}
	const redacted = raw === '' ? '' : redactBoundedText(proj, raw, truncated ? 'Yes' : 'No');
	return redacted === '' ? '' : '\nText:\n' + redacted + (truncated ? '\n[truncated]' : '');
}

export function formatAxFallback(proj: TextProjector, result: AxFallbackResult): string {
	if (result._tag !== 'Captured') {
		return '';
	}
	function cleanField(raw: string) {
		const singleLine = raw.replace(LINE_BREAKS, ' ').replace(WHITESPACE, ' ').trim();
		if (singleLine.length === 0) {
			return { _tag: 'Empty' } as const;
		}
		return proj.project(raw) === raw && (singleLine === raw || proj.project(singleLine) === singleLine)
			? { _tag: 'Public' as const, text: clipText(singleLine, AX_MAX_ITEM_CHARS) }
			: { _tag: 'Private' as const };
	}
	let out = AX_HEADER;
	let bytes = Buffer.byteLength(out);
	let count = 0;
	let truncated = result.truncated;
	for (const item of result.items) {
		const role = cleanField(item.role);
		const name = cleanField(item.name);
		const value = cleanField(item.value);
		if (role._tag !== 'Public' || name._tag === 'Private' || value._tag === 'Private') {
			continue;
		}
		const shownName = name._tag === 'Public' ? name.text : '';
		const shownVal = value._tag === 'Public' ? value.text : '';
		if (!shownName && !shownVal) {
			continue;
		}
		let entry = '\n' + role.text;
		if (shownName) {
			entry += ' ' + JSON.stringify(shownName);
		}
		if (shownVal && shownVal !== shownName) {
			entry += ' = ' + JSON.stringify(shownVal);
		}
		const length = Buffer.byteLength(entry);
		if (count >= AX_MAX_LINES || bytes + length + AX_NOTICE_BYTES > AX_OUTPUT_CAP) {
			truncated = true;
			break;
		}
		out += entry;
		bytes += length;
		count++;
	}
	if (count === 0) {
		return '';
	}
	if (truncated) {
		out += AX_TRUNCATED_NOTICE;
	}
	return proj.project(out) === out ? out : '';
}

function formatErrorBadge(proj: TextProjector, errors: FactsErrorDelta): string {
	const { browser, network, latest } = errors;
	let counts = browser > 0 ? `${browser} browser` : '';
	if (network > 0) {
		counts += (counts ? ', ' : '') + `${network} network`;
	}
	const detail = latest ? clipText(proj.project(latest).replace(WHITESPACE, ' ').trim(), ERROR_SUMMARY_CAP) : '';
	return `Errors: ${counts}${detail ? ` (${detail})` : ''} — read diagnostics.`;
}

export function formatPageFacts(proj: TextProjector, sample: FactsSample): string {
	const { pending, fields } = sample;
	let body =
		pending > 0
			? `\nFacts: loading (${pending} pending)`
			: fields._tag === 'Fields' && fields.value.loading
				? '\nFacts: loading'
				: '';
	function quote(text: string, kind: 'Label' | 'Option' = 'Label'): string {
		const projected = proj.project(text);
		return JSON.stringify(kind === 'Label' ? projected.trim() : projected.slice(0, 40).toWellFormed());
	}
	function append(line: string): void {
		body += (body ? ' | ' : '\nFacts: ') + line.replace(LINE_BREAKS, ' ');
	}
	if (fields._tag === 'Fields') {
		const { dialog, submit, invalid, required, focus, selects } = fields.value;
		if (dialog) {
			append(`dialog ${quote(dialog)}`);
		}
		if (submit) {
			append(`submit ${quote(submit.name)} disabled (${submit.reason})`);
		}
		if (invalid) {
			for (const { label, reason } of invalid) {
				append(`invalid ${quote(label)}: ${reason}`);
			}
		}
		if (required) {
			const labels: string[] = [];
			for (const label of required) {
				labels.push(quote(label));
			}
			append(`required empty [${labels.join(', ')}]`);
		}
		if (focus) {
			append(`focus ${proj.project(focus.tag)} ${quote(focus.label)}${focus.state}`);
		}
		if (selects) {
			for (const { label, selected, options, more } of selects) {
				const others = options.map((option) => quote(option, 'Option'));
				if (more) {
					others.push(`+${more} more`);
				}
				append(`select ${quote(label)} = ${quote(selected, 'Option')} [${others.join(', ')}]`);
			}
		}
	}
	const projectedBody = body ? proj.redact(body) : '';
	if (sample.errors._tag === 'None') {
		return clipText(projectedBody, FACTS_CAP, '...');
	}
	const badge = proj.redact(formatErrorBadge(proj, sample.errors.value).replace(LINE_BREAKS, ' '));
	if (projectedBody) {
		const combined = projectedBody + ' | ' + badge;
		if (combined.length <= FACTS_CAP) {
			return combined;
		}
		const bodyBudget = FACTS_CAP - badge.length - 6;
		if (bodyBudget >= 9) {
			return projectedBody.slice(0, bodyBudget).toWellFormed() + '... | ' + badge;
		}
	}
	return clipText('\nFacts: ' + badge, FACTS_CAP, '...');
}

export function joinBrowserText(parts: readonly BrowserText[], separator: string, tail = ''): BrowserText {
	let output = '';
	const factInserts: FactInsert[] = [];
	for (const [index, part] of parts.entries()) {
		if (index > 0) {
			output += separator;
		}
		for (const { at, sample } of part.factInserts) {
			factInserts.push({ at: output.length + at, sample });
		}
		output += part.output;
	}
	return { output: tail && parts.length > 0 ? output + separator + tail : output + tail, factInserts };
}

export function projectBrowserText(proj: TextProjector, value: BrowserText): string {
	let output = '';
	let start = 0;
	for (const { at, sample } of value.factInserts) {
		output += proj.project(value.output.slice(start, at)) + formatPageFacts(proj, sample);
		start = at;
	}
	return output + proj.project(value.output.slice(start));
}
