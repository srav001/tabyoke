import { SESSION_ID_MAX_CHARS } from './constants.ts';
import type { JsonRecord, JsonValue } from './format.ts';

export function isString(value: unknown): value is string {
	return typeof value === 'string';
}

export function isObject(value: unknown): value is object {
	return typeof value === 'object' && value !== null;
}

export function isRecord(value: JsonValue | undefined): value is JsonRecord {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function errorCode(cause: unknown): string {
	return isObject(cause) && 'code' in cause && isString(cause.code) ? cause.code : 'Unknown';
}

export function hasMessage(value: unknown): value is { readonly message: string } {
	return isObject(value) && 'message' in value && isString(value.message);
}

export function isThenable(value: unknown): value is PromiseLike<unknown> {
	return isObject(value) && 'then' in value && typeof value.then === 'function';
}

export function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

export function isBoolean(value: unknown): value is boolean {
	return typeof value === 'boolean';
}

export function isList(value: unknown): value is readonly unknown[] {
	return Array.isArray(value);
}

export function isNonEmpty<A>(items: readonly A[]): items is readonly [A, ...A[]] {
	return items.length > 0;
}

export function isJsonArray(value: JsonValue | undefined): value is readonly JsonValue[] {
	return Array.isArray(value);
}

export function validSessionId(id: string): boolean {
	return id.length > 0 && id.length <= SESSION_ID_MAX_CHARS;
}

export type Presence<A> = { readonly _tag: 'Absent' } | { readonly _tag: 'Present'; readonly value: A };

export function presence<K, V>(map: Pick<ReadonlyMap<K, V>, 'get'>, key: K): Presence<V> {
	const value = map.get(key);
	return value === undefined ? { _tag: 'Absent' } : { _tag: 'Present', value };
}
