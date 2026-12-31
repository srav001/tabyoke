import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { PassThrough } from 'node:stream';

import { expect, test, vi } from 'vite-plus/test';

import { connectWebSocketTransport, createNulFrameDecoder, createPipeTransport } from '../../src/cdp/transport.ts';
import { createByteFrameDecoder } from '../../src/core/frames.ts';

const messages = ['{"title":"日本語🚀"}', '{"result":"✓"}'];

test('decodes consecutive NUL frames at every UTF-8 byte split', () => {
	const bytes = Buffer.from(messages.join('\0') + '\0');
	for (let offset = 0; offset <= bytes.length; offset++) {
		const decoder = createNulFrameDecoder();
		const left = decoder.push(bytes.subarray(0, offset)).unwrap();
		const right = decoder.push(bytes.subarray(offset)).unwrap();
		expect([...left, ...right]).toEqual(messages);
		expect(decoder.bufferedBytes()).toBe(0);
	}
	const decoder = createNulFrameDecoder();
	const byteByByte: string[] = [];
	for (const byte of bytes) {
		byteByByte.push(...decoder.push(Uint8Array.of(byte)).unwrap());
	}
	expect(byteByByte).toEqual(messages);
});

test('bounds pending bytes and supports LF with CR stripping', () => {
	const decoder = createByteFrameDecoder(0, 512);
	expect(decoder.push(Buffer.alloc(512, 65)).unwrap()).toEqual([]);
	expect(decoder.bufferedBytes()).toBe(512);
	expect(decoder.push(Buffer.from('A\0')).isErr()).toBe(true);
	expect(decoder.bufferedBytes()).toBe(0);
	const lf = createByteFrameDecoder(10, 512, true);
	expect(lf.push(Buffer.from('🚀\r')).unwrap()).toEqual([]);
	expect(lf.push(Buffer.from('\n\nx\n')).unwrap()).toEqual(['🚀', '', 'x']);
});

test('a CDP frame has no cap, and a reply too large for one string fails only its own call', () => {
	const large = `{"id":1,"result":{"data":"${'a'.repeat(65 * 1024 * 1024)}"}}`;
	expect(
		createNulFrameDecoder()
			.push(Buffer.from(large + '\0'))
			.unwrap()
	).toEqual([large]);
	const decoder = createNulFrameDecoder(512);
	const reply = `{"id":7,"result":{"data":"${'a'.repeat(600)}"}}`;
	const event = `{"method":"Page.event","params":{"data":"${'a'.repeat(600)}"}}`;
	const bytes = Buffer.from([reply, event, '{"id":8,"result":{}}', ''].join('\0'));
	const frames = [bytes.subarray(0, 100), bytes.subarray(100)].flatMap((chunk) => decoder.push(chunk).unwrap());
	expect(frames).toEqual([
		'{"id":7,"error":{"message":"The browser reply is too large to read."}}',
		'',
		'{"id":8,"result":{}}'
	]);
	expect(decoder.bufferedBytes()).toBe(0);
});

test('EOF publishes one unexpected close and all closes reuse the cleanup task', async () => {
	const writePipe = new PassThrough();
	const readPipe = new PassThrough();
	const transport = createPipeTransport({ writePipe, readPipe });
	const closed = Promise.withResolvers<void>();
	const events: string[] = [];
	transport.subscribe((event) => {
		if (event._tag === 'Closed') {
			events.push(event.kind);
			closed.resolve();
		}
	});
	readPipe.end();
	await closed.promise;
	const done = transport.close('later');
	expect(transport.close('another')).toBe(done);
	expect((await done).isOk()).toBe(true);
	expect(events).toEqual(['Unexpected']);
	expect(transport.send('{}').isErr()).toBe(true);
	expect(readPipe.closed && writePipe.closed).toBe(true);
});

function isTcpAddress(address: AddressInfo | string | null): address is AddressInfo {
	return address !== null && typeof address === 'object';
}

async function fakeServer(serve: (socket: Socket) => void) {
	const connections = new Set<Socket>();
	const server = createServer((socket) => {
		connections.add(socket);
		socket.once('close', () => {
			connections.delete(socket);
		});
		socket.on('error', () => {});
		serve(socket);
	});
	await new Promise<void>((settle) => server.listen(0, '127.0.0.1', settle));
	const address = server.address();
	assert.ok(isTcpAddress(address), 'Test server did not bind a TCP address.');
	return {
		connections,
		endpoint: `ws://127.0.0.1:${address.port}`,
		async close() {
			for (const connection of connections) {
				connection.destroy();
			}
			await new Promise<void>((settle) => server.close(() => settle()));
		}
	};
}

function upgrade(socket: Socket, upgraded: () => void = () => {}) {
	socket.once('data', (request) => {
		const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(request.toString('latin1'));
		assert.ok(key);
		const accept = createHash('sha1')
			.update(key[1] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
			.digest('base64');
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
		);
		upgraded();
	});
}

function serverFrame(first: number, payload: string | Buffer = '') {
	const body = Buffer.from(payload);
	const head = Buffer.alloc(10);
	head[0] = first;
	head[1] = 127;
	head.writeBigUInt64BE(BigInt(body.length), 2);
	return Buffer.concat([body.length < 126 ? Buffer.from([first, body.length]) : head, body]);
}

function clientFrames(bytes: Buffer) {
	const frames: { readonly first: number; readonly payload: Buffer }[] = [];
	for (let at = 0; at + 6 <= bytes.length;) {
		const short = bytes.readUInt8(at + 1) - 128;
		const start = at + (short === 127 ? 10 : short === 126 ? 4 : 2);
		const length =
			short < 126 ? short : short === 126 ? bytes.readUInt16BE(at + 2) : Number(bytes.readBigUInt64BE(at + 2));
		const end = start + 4 + length;
		if (end > bytes.length) {
			break;
		}
		const payload = Buffer.from(bytes.subarray(start + 4, end));
		payload.forEach((byte, index) => {
			payload[index] = byte ^ bytes.readUInt8(start + (index & 3));
		});
		frames.push({ first: bytes.readUInt8(at), payload });
		at = end;
	}
	return frames;
}

async function connect(endpoint: string) {
	const connected = await connectWebSocketTransport({
		endpoint,
		signal: new AbortController().signal,
		timeoutMs: 5_000
	});
	assert.ok(connected.isOk());
	return connected.value;
}

test.each(['success', 'failure'])('concurrent close shares the %s settlement and stops once', async (mode) => {
	const writePipe = new PassThrough();
	const readPipe = new PassThrough();
	const destroy = vi.spyOn(writePipe, 'destroy');
	if (mode === 'failure') {
		destroy.mockImplementationOnce(() => {
			throw new Error('Test stop failure.');
		});
	}
	const transport = createPipeTransport({ writePipe, readPipe });
	try {
		const done = transport.close('first');
		expect(transport.state()._tag).toBe('Closing');
		expect(transport.close('concurrent')).toBe(done);
		const result = await done;
		expect(destroy).toHaveBeenCalledTimes(1);
		expect(transport.state()._tag).toBe('Closed');
		expect(result.isErr()).toBe(mode === 'failure');
		if (result.isErr()) {
			expect(result.error._tag).toBe('CleanupFailed');
			expect(result.error.message).toBe('Test stop failure.');
		}
		expect(transport.close('later')).toBe(done);
		expect(await transport.close('again')).toBe(result);
	} finally {
		destroy.mockRestore();
		writePipe.destroy();
		readPipe.destroy();
	}
});

test.each([
	['abort', 'Aborted', 'cancelled', 5_000],
	['timeout', 'ConnectionFailed', 'CDP WebSocket opening timed out after 250 ms.', 250],
	['refusal before abort', 'ConnectionFailed', 'CDP WebSocket failed.', 5_000]
] as const)('WebSocket %s closes a stalled handshake', async (mode, tag, reason, openingTimeout) => {
	const connected = Promise.withResolvers<void>();
	const dropped = Promise.withResolvers<void>();
	const server = await fakeServer((socket) => {
		socket.once('close', () => dropped.resolve());
		socket.once('data', () => {
			if (mode === 'refusal before abort') {
				socket.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
			}
			connected.resolve();
		});
		socket.resume();
	});
	const schedule = vi.spyOn(globalThis, 'setTimeout');
	const cancel = vi.spyOn(globalThis, 'clearTimeout');
	try {
		const cancellation = new AbortController();
		const pending = connectWebSocketTransport({
			endpoint: server.endpoint,
			signal: cancellation.signal,
			timeoutMs: openingTimeout
		});
		await connected.promise;
		if (mode === 'refusal before abort') {
			await dropped.promise;
		}
		if (mode !== 'timeout') {
			cancellation.abort('cancelled');
		}
		const result = await pending;
		assert.ok(result.isErr());
		expect(result.error._tag).toBe(tag);
		expect(result.error.message).toBe(reason);
		expect(result.error.cleanup._tag).toBe('None');
		await vi.waitFor(() => expect(server.connections.size).toBe(0));
		for (const ms of [openingTimeout, 1_000]) {
			const index = schedule.mock.calls.findIndex(([, delay]) => delay === ms);
			const timer = schedule.mock.results[index];
			expect(timer?.type).toBe('return');
			expect(cancel).toHaveBeenCalledWith(timer?.value);
		}
		expect(getEventListeners(cancellation.signal, 'abort')).toHaveLength(0);
	} finally {
		schedule.mockRestore();
		cancel.mockRestore();
		await server.close();
	}
});

test.each(['wss://127.0.0.1:1', 'not a url'])('an already-aborted connect to %s returns Aborted', async (endpoint) => {
	const result = await connectWebSocketTransport({ endpoint, signal: AbortSignal.abort('gone'), timeoutMs: 5_000 });
	assert.ok(result.isErr());
	expect(result.error).toMatchObject({ _tag: 'Aborted', reason: 'gone' });
});

test('a wss endpoint is opened with a TLS handshake', async () => {
	const first = Promise.withResolvers<number>();
	const server = await fakeServer((socket) => {
		socket.once('data', (chunk: Buffer) => {
			first.resolve(chunk.readUInt8(0));
			socket.destroy();
		});
	});
	try {
		const result = await connectWebSocketTransport({
			endpoint: server.endpoint.replace('ws:', 'wss:'),
			signal: new AbortController().signal,
			timeoutMs: 5_000
		});
		expect(await first.promise).toBe(0x16);
		assert.ok(result.isErr());
		expect(result.error.message).toBe('CDP WebSocket failed.');
	} finally {
		await server.close();
	}
});

test('WebSocket close reports CleanupFailed when the peer never confirms it', async () => {
	const server = await fakeServer((socket) => {
		upgrade(socket);
		socket.resume();
	});
	try {
		const transport = await connect(server.endpoint);
		const started = performance.now();
		const closed = await transport.close('test close');
		const elapsed = performance.now() - started;
		assert.ok(closed.isErr());
		expect(closed.error._tag).toBe('CleanupFailed');
		expect(closed.error.message).toBe('CDP WebSocket close was not confirmed.');
		expect(closed.error.failures.map((failure) => failure.step)).toEqual(['Close CDP WebSocket']);
		expect(elapsed).toBeGreaterThanOrEqual(990);
		expect(elapsed).toBeLessThan(5_000);
		await vi.waitFor(() => expect(server.connections.size).toBe(0));
	} finally {
		await server.close();
	}
});

test('WebSocket takes a message of any size in fragments, answers pings and masks what it sends', async () => {
	const half = Buffer.alloc(70 * 1024 * 1024, 'a');
	const received: Buffer[] = [];
	const server = await fakeServer((socket) => {
		upgrade(socket, () => {
			socket.on('data', (chunk: Buffer) => received.push(chunk));
			socket.write(serverFrame(0x01, half));
			socket.write(serverFrame(0x89, 'beat'));
			socket.write(serverFrame(0x80, half));
		});
	});
	try {
		const transport = await connect(server.endpoint);
		const message = Promise.withResolvers<string>();
		transport.subscribe((event) => {
			if (event._tag === 'Message') {
				message.resolve(event.payload);
			}
		});
		expect((await message.promise).length).toBe(2 * half.length);
		const sent = ['é'.repeat(10), 'b'.repeat(300), 'c'.repeat(70_000)];
		for (const payload of sent) {
			transport.send(payload).unwrap();
		}
		await vi.waitFor(() => expect(clientFrames(Buffer.concat(received))).toHaveLength(4));
		const expected = [[0x8a, 'beat']];
		for (const payload of sent) {
			expected.push([0x81, payload]);
		}
		expect(clientFrames(Buffer.concat(received)).map(({ first, payload }) => [first, payload.toString()])).toEqual(
			expected
		);
		expect(transport.state()._tag).toBe('Open');
		await transport.close('test done');
	} finally {
		await server.close();
	}
});

const closeFrame = serverFrame(0x88, Buffer.concat([Buffer.from([0x03, 0xe9]), Buffer.from('going away')]));

test.each([
	['a close reason', closeFrame, 'going away'],
	['a close code', serverFrame(0x88, Buffer.from([0x03, 0xe9])), 'CDP WebSocket closed (1001).'],
	['a bare close', serverFrame(0x88), 'CDP WebSocket closed (1005).'],
	['a binary message', serverFrame(0x82, 'x'), 'CDP WebSocket sent a non-text message.'],
	['a masked frame', Buffer.from([0x81, 0x81, 0, 0, 0, 0, 97]), 'CDP WebSocket failed.'],
	['invalid UTF-8', serverFrame(0x81, Buffer.from([0xff])), 'CDP WebSocket failed.'],
	['a stray continuation', serverFrame(0x80, 'x'), 'CDP WebSocket failed.'],
	['a dropped connection', Buffer.alloc(0), 'CDP WebSocket failed.']
] as const)('WebSocket ends unexpectedly on %s', async (_name, bytes, reason) => {
	const server = await fakeServer((socket) => {
		upgrade(socket, () => {
			socket.once('data', () => socket.end(bytes));
		});
	});
	try {
		const transport = await connect(server.endpoint);
		const closed = Promise.withResolvers<unknown>();
		transport.subscribe((event) => closed.resolve(event));
		transport.send('{}').unwrap();
		expect(await closed.promise).toEqual({ _tag: 'Closed', kind: 'Unexpected', reason });
	} finally {
		await server.close();
	}
});
