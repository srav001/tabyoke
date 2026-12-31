import { withFixtureServer } from './fixture-lifetime.ts';
import { gatePlan } from './gate.ts';
import type { GateReport } from './gate.ts';

export type ConformanceDriver = 'playwright' | 'cdp';

const bindings = {
	async playwright() {
		return (await import('./playwright-binding.ts')).withPlaywright;
	},
	async cdp() {
		return (await import('./cdp-binding.ts')).withCdp;
	}
};

export async function runGate(driver: ConformanceDriver, executablePath?: string): Promise<GateReport> {
	const withDriver = await bindings[driver]();
	const [main, builder, pushState, appNative, pure] = gatePlan;
	return withDriver(executablePath, async (session) => {
		const captures: GateReport['captures'][number][] = [];
		await withFixtureServer('Main', async (fixture) => {
			for (const plan of [main, builder, pushState]) {
				captures.push(await session(plan, fixture));
			}
		});
		await withFixtureServer('Apps', async (fixture) => {
			captures.push(await session(appNative, fixture));
		});
		captures.push({
			name: pure.name,
			executions: await Promise.all(pure.fixtures.map((fixture) => fixture.run()))
		});
		return { captures };
	});
}
