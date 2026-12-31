import type { ExecFileException } from 'node:child_process';

import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import { defaultProcessKillOps, killProcessGroup } from '../../src/core/cleanup.ts';

interface Row {
	readonly pid: number;
	readonly parent: number;
	readonly birth: number;
}

type Done = (error: ExecFileException | null, stdout: string) => void;

const windows: { rows: Row[]; kills: number[][]; beforeKill: () => void; afterKill: () => void } = {
	rows: [],
	kills: [],
	beforeKill: () => {},
	afterKill: () => {}
};

// EDGE_CASE: taskkill /T walks only live parents.
function taskkill(pid: number): boolean {
	const found = windows.rows.some((row) => row.pid === pid);
	if (found) {
		const children = windows.rows.filter((row) => row.parent === pid);
		windows.rows = windows.rows.filter((row) => row.pid !== pid);
		children.forEach((child) => taskkill(child.pid));
	}
	return found;
}

function execFile(file: string, args: readonly string[], _options: { readonly windowsHide: boolean }, done: Done) {
	queueMicrotask(() => {
		if (file === 'powershell.exe') {
			const lines = ['4 0 1'];
			for (const row of windows.rows) {
				lines.push(`${row.pid} ${row.parent} ${row.birth}`);
			}
			done(null, lines.join('\r\n'));
			return;
		}
		const pids = args.flatMap((arg, index) => (args[index - 1] === '/PID' ? [Number(arg)] : []));
		windows.kills.push(pids);
		windows.beforeKill();
		const killed = pids.map(taskkill);
		windows.afterKill();
		done(killed.every(Boolean) ? null : Object.assign(new Error('not found'), { code: 128, cmd: file }), '');
	});
	return { kill: () => true };
}

const ROOT = 2_000_000_100;

function row(pid: number, parent: number, birth: number): Row {
	return { pid: ROOT + pid, parent: ROOT + parent, birth };
}

function machine(rows: Row[]) {
	windows.rows = rows;
	windows.kills = [];
	windows.beforeKill = () => {};
	windows.afterKill = () => {};
	const spy = vi.spyOn(process, 'kill').mockImplementation((pid) => {
		if (!windows.rows.some((live) => live.pid === pid)) {
			throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
		}
		return true;
	});
	onTestFinished(() => spy.mockRestore());
	let now = 0;
	return {
		...defaultProcessKillOps(execFile),
		now: () => now,
		async sleep(ms: number) {
			now += ms;
		}
	};
}

async function terminate(ops: ReturnType<typeof machine>) {
	const result = await killProcessGroup({ _tag: 'WindowsTree', pid: ROOT }, { ops });
	const survivors = windows.rows.map((live) => live.pid - ROOT);
	console.log(
		`${result.isOk() ? 'ConfirmedDead' : 'Unconfirmed'}: ${windows.kills.length} taskkill calls, survivors [${survivors.join()}]`
	);
	return { result, survivors };
}

test('helpers that outlive an exited root are killed by their own PIDs', async () => {
	const ops = machine([row(2, 0, 10), row(3, 0, 11), row(4, 2, 12)]);
	const { result, survivors } = await terminate(ops);
	expect(result.isOk()).toBe(true);
	expect(survivors).toEqual([]);
	expect(windows.kills).toHaveLength(1);
});

test('a process the first kill could not reach is killed next, and a reused PID is left alone', async () => {
	const ops = machine([row(0, -1, 1), row(4, 0, 2), row(6, 0, 3)]);
	windows.beforeKill = () => {
		windows.rows = windows.rows.map((live) => (live.pid === ROOT + 4 ? row(5, 4, 4) : live));
		windows.beforeKill = () => {};
	};
	windows.afterKill = () => {
		windows.rows.push(row(6, 999, 50));
		windows.afterKill = () => {};
	};
	const { result, survivors } = await terminate(ops);
	expect(result.isOk()).toBe(true);
	expect(survivors).toEqual([6]);
	expect(windows.kills.slice(1)).toEqual([[ROOT + 5]]);
});
