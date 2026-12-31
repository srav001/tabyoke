import { mkdir, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { runGate } from './bh-sim-adapter.ts';
import { evaluateGate } from './gate.ts';

const results = { playwright: 'p2-conformance-results.json', cdp: 'p3-conformance-cdp.json' };
// EDGE_CASE: pnpm passes its own `--` separator through, which would end option parsing.
const args = [];
for (const [index, argument] of process.argv.entries()) {
	if (index > 1 && argument !== '--') {
		args.push(argument);
	}
}
const { values, positionals } = parseArgs({
	args,
	options: { driver: { type: 'string', default: 'playwright' } },
	allowPositionals: true
});
if (!Object.hasOwn(results, values.driver)) {
	console.error('Usage: pnpm conformance -- [--driver playwright|cdp] [/path/to/chromium|/path/to/config.json]');
	process.exit(2);
}
const report = await runGate(values.driver, positionals[0]);
const assessment = await evaluateGate(report);
const directory = new URL('../../tmp/', import.meta.url);
await mkdir(directory, { recursive: true });
await writeFile(new URL(results[values.driver], directory), JSON.stringify({ ...report, assessment }, null, 2) + '\n');
console.log(`${assessment.passed}/${assessment.total} ${values.driver} conformance outcomes passed`);
for (const { id, cause } of assessment.failures) {
	console.error(`${id}: ${cause}`);
}
process.exitCode = assessment.failures.length === 0 ? 0 : 1;
