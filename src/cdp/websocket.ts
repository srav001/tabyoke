import { isUtf8 } from 'node:buffer';
import { createHash, randomBytes, randomFillSync } from 'node:crypto';
import { connect as connectTcp, isIP } from 'node:net';
import type { Socket } from 'node:net';

const FAILED = 'CDP WebSocket failed.';
const TEXT = 1;
const BINARY = 2;
const CLOSE = 8;
const PING = 9;
const PONG = 10;

export interface WebSocketListener {
	open(): void;
	message(payload: Buffer): void;
	end(reason: string): void;
}

export async function webSocketDialer(url: URL): Promise<() => Socket> {
	const host = url.hostname.replace(/^\[|\]$/g, '');
	if (url.protocol === 'wss:') {
		// PERF: TLS costs megabytes of memory and a loopback endpoint never needs it.
		const { connect } = await import('node:tls');
		return () => connect({ host, port: Number(url.port) || 443, servername: isIP(host) === 0 ? host : '' });
	}
	return () => connectTcp({ host, port: Number(url.port) || 80 });
}

// EDGE_CASE: Node's and Bun's own clients drop the connection on a large message; this one has no cap.
export function openWebSocket(url: URL, dial: () => Socket, listener: WebSocketListener) {
	const key = randomBytes(16).toString('base64');
	const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
	const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
	const authorization =
		credentials === ':' ? '' : `Authorization: Basic ${Buffer.from(credentials).toString('base64')}\r\n`;
	const request = [
		`GET ${url.pathname}${url.search} HTTP/1.1`,
		`Host: ${url.host}`,
		'Upgrade: websocket',
		'Connection: Upgrade',
		`Sec-WebSocket-Key: ${key}`,
		'Sec-WebSocket-Version: 13',
		`${authorization}\r\n`
	].join('\r\n');
	const socket = dial();
	const closed = Promise.withResolvers<void>();
	let state: 'Handshake' | 'Open' | 'Closing' = 'Handshake';
	let pending: Buffer[] = [];
	let size = 0;
	let wanted = 0;
	let parts: Buffer[] = [];

	function transition(event: 'Upgraded' | 'Close'): void {
		state = event === 'Upgraded' ? 'Open' : 'Closing';
	}

	function write(opcode: number, payload: Buffer): void {
		const { length } = payload;
		const head = Buffer.alloc(length < 126 ? 6 : length < 65_536 ? 8 : 14);
		head[0] = 0x80 | opcode;
		if (length < 126) {
			head[1] = 0x80 | length;
		} else if (length < 65_536) {
			head[1] = 0x80 | 126;
			head.writeUInt16BE(length, 2);
		} else {
			head[1] = 0x80 | 127;
			head.writeBigUInt64BE(BigInt(length), 2);
		}
		const mask = randomFillSync(head.subarray(head.length - 4));
		for (let index = 0; index < length; index++) {
			payload[index]! ^= mask[index & 3]!;
		}
		socket.write(Buffer.concat([head, payload]));
	}

	function destroy(): void {
		transition('Close');
		socket.destroy();
	}

	function fail(): void {
		destroy();
		listener.end(FAILED);
	}

	function close(): void {
		if (state === 'Handshake') {
			destroy();
		} else if (state === 'Open') {
			transition('Close');
			const code = Buffer.alloc(2);
			code.writeUInt16BE(1000);
			write(CLOSE, Buffer.concat([code, Buffer.from('CDP transport closing')]));
		}
	}

	function receive(first: number, second: number, payload: Buffer): void {
		const opcode = first & 0x0f;
		const final = first >= 0x80;
		const misplaced = opcode >= CLOSE ? !final || payload.length > 125 : (opcode === 0) === (parts.length === 0);
		if ((first & 0x70) !== 0 || second >= 0x80 || misplaced) {
			fail();
			return;
		}
		switch (opcode) {
			case 0:
			case TEXT: {
				parts.push(payload);
				if (final) {
					const message = parts.length === 1 ? payload : Buffer.concat(parts);
					parts = [];
					if (isUtf8(message)) {
						listener.message(message);
					} else {
						fail();
					}
				}
				break;
			}
			case BINARY:
				listener.end('CDP WebSocket sent a non-text message.');
				break;
			case CLOSE: {
				close();
				const code = payload.length < 2 ? 1005 : payload.readUInt16BE(0);
				listener.end(payload.toString('utf8', 2) || `CDP WebSocket closed (${code}).`);
				break;
			}
			case PING:
				write(PONG, payload);
				break;
			case PONG:
				break;
			default:
				fail();
		}
	}

	socket.setNoDelay();
	socket.write(request);
	socket.on('data', (chunk: Buffer) => {
		pending.push(chunk);
		size += chunk.length;
		if (size < wanted) {
			return;
		}
		let data = Buffer.concat(pending, size);
		wanted = 0;
		if (state === 'Handshake') {
			const end = data.indexOf('\r\n\r\n');
			if (end !== -1) {
				const head = data.toString('latin1', 0, end);
				if (/^HTTP\/1\.1 101\b[^]*?\r\nsec-websocket-accept:[ \t]*(\S+)/i.exec(head)?.[1] !== accept) {
					fail();
					return;
				}
				data = data.subarray(end + 4);
				transition('Upgraded');
				listener.open();
			}
		}
		while (state === 'Open') {
			const short = data.length < 2 ? 0 : data.readUInt8(1) & 0x7f;
			const start = short === 127 ? 10 : short === 126 ? 4 : 2;
			if (data.length < start) {
				wanted = start;
				break;
			}
			const length = short < 126 ? short : short === 126 ? data.readUInt16BE(2) : Number(data.readBigUInt64BE(2));
			if (data.length < start + length) {
				wanted = start + length;
				break;
			}
			receive(data.readUInt8(0), data.readUInt8(1), data.subarray(start, start + length));
			data = data.subarray(start + length);
		}
		pending = [Buffer.from(data)];
		size = data.length;
	});
	// EDGE_CASE: The 'close' event that follows reports every socket error.
	socket.on('error', () => {});
	socket.on('close', () => {
		transition('Close');
		closed.resolve();
		listener.end(FAILED);
	});

	return {
		send: (text: string) => write(TEXT, Buffer.from(text)),
		close,
		destroy,
		closed: closed.promise
	};
}
