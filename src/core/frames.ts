import { Result } from 'better-result';

import { stoppedError } from './errors.ts';
import type { StoppedError } from './errors.ts';

export interface NulFrameDecoder {
	push(chunk: Uint8Array): Result<readonly string[], StoppedError>;
	bufferedBytes(): number;
	reset(): void;
}

export function createByteFrameDecoder(
	delimiter: number,
	maxFrameBytes: number,
	stripCr = false,
	text = (frame: Buffer): string => frame.toString('utf8')
): NulFrameDecoder {
	const empty = Buffer.alloc(0);
	let retained = empty;
	let used = 0;

	function reset(): void {
		retained = empty;
		used = 0;
	}

	return {
		push(chunk) {
			const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
			const frames: string[] = [];
			for (let start = 0; start < bytes.length;) {
				const delimiterIndex = bytes.indexOf(delimiter, start);
				const end = delimiterIndex === -1 ? bytes.length : delimiterIndex;
				const total = used + end - start;
				if (total > maxFrameBytes) {
					reset();
					return Result.err(stoppedError(`Frame exceeds ${maxFrameBytes} bytes.`));
				}
				if (used === 0 && delimiterIndex !== -1) {
					frames.push(
						text(bytes.subarray(start, stripCr && end > start && bytes[end - 1] === 13 ? end - 1 : end))
					);
				} else {
					if (total > retained.length) {
						const next = Buffer.allocUnsafe(
							Math.min(maxFrameBytes, Math.max(256, total, retained.length * 2))
						);
						retained.copy(next, 0, 0, used);
						retained = next;
					}
					bytes.copy(retained, used, start, end);
					used = total;
					if (delimiterIndex === -1) {
						break;
					}
					frames.push(text(retained.subarray(0, stripCr && retained[used - 1] === 13 ? used - 1 : used)));
					reset();
				}
				start = end + 1;
			}
			return Result.ok(frames);
		},
		bufferedBytes: () => used,
		reset
	};
}
