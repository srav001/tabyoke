import { createHash } from 'node:crypto';

import { Result } from 'better-result';
import { expect, test, vi } from 'vite-plus/test';

import { normalizePolicy } from '../../src/core/config.ts';
import { BROWSER_TOOL_IDS } from '../../src/core/constants.ts';
import { stoppedError } from '../../src/core/errors.ts';
import type { JsonRecord, JsonValue } from '../../src/core/format.ts';
import { isJsonArray, isRecord } from '../../src/core/guards.ts';
import type { ScriptOp } from '../../src/core/script-runner.ts';
import {
	admissionOf,
	CLIP_ERROR,
	DIALOG_PROMPT_TEXT_ERROR,
	FIELDS_ERROR,
	REF_ERROR,
	resolveToolPlan,
	scriptActions,
	scriptReads,
	SCROLL_ERROR,
	SESSION_MODE_CHOICE_ERROR,
	SESSION_MODE_SOLO_ERROR,
	SESSION_MODE_UNAVAILABLE_ERROR,
	TEXT_ERROR,
	UNOPENED_ERROR
} from '../../src/core/tool-schema.ts';
import { base, contract, driverConfig, goldenPolicies, launch } from '../fixtures/policy.ts';

const persistent = {
	_tag: 'Absent',
	source: { _tag: 'Connection', config: { ...launch, profile: { _tag: 'Persistent', name: 'work' } } }
} as const;
const { act, read, script, askUser } = BROWSER_TOOL_IDS;

function step(plan: ReturnType<typeof resolveToolPlan>, action: JsonValue) {
	return plan.decode(act, { steps: [action] }).unwrap();
}

function canonical(value: JsonValue): JsonValue {
	if (isJsonArray(value)) {
		return value.map(canonical);
	}
	if (isRecord(value)) {
		const sorted: Record<string, JsonValue> = {};
		for (const [k, child] of Object.entries(value).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
			sorted[k] = canonical(child);
		}
		return sorted;
	}
	return value;
}

const GOLDENS = [
	'c2893ede0adb0bd76e359ce4d6b953f8560ffb7ab71b7baeac847f897cef3570',
	'8b15575125ecae0b21dbc113f9d1b96448831c87e0eeed11b3c671c65813b74a',
	'01ee9403ce062e6d23d23346d9c93c1137a04b0552200fdeb3f476a9ee0f1a24',
	'3b3915ee0447c2c8fb0ae09c8f7df0eea8ca57c9bc5e830ffaa2ddeab1f38319',
	'ae216a2dd5c95c8a610a2f67eb20a87363169f3d1bf9b3f877022dd1c3349893',
	'b9265435188949b890bf488db3500ed7bf75b3fa2ce5ccef1c5f9e9d7e707ca7',
	'd3036367430a66bc92a3baa960509aeb8a48aa3238ba09d613fbc152256fe702',
	'40ad7db1cac62814d02983fc9674b45a2690788bd507c5936b9d6cd3bf4792a2',
	'dba15d9699040a1b2d48d449e7cd100478147c631cff01951818282d2b1f2176',
	'dc5e9da3c8e5005bd56dc87d7a8c2de1d0aced78a9f5d03f41496fe0043e37f1',
	'36fc955d25c89f15ffc3c396f75c5db68d0028a15191766d1070d16c1b4b7902',
	'e887d5fbb944e0775d812018b7ee57f5a10e4baa0b1ee7acf8153544e5f320cd'
];

test('drag uses the reference harness coordinate errors for malformed start and end points', () => {
	const plan = resolveToolPlan(normalizePolicy(base).unwrap());
	for (const [field, axis] of [
		['fromX', 'x'],
		['fromY', 'y'],
		['toX', 'x'],
		['toY', 'y']
	] as const) {
		const input = { action: 'drag', fromX: 1, fromY: 2, toX: 3, toY: 4 };
		const { [field]: _point, ...rest } = input;
		const expected = {
			steps: [
				{ command: { _tag: 'InvalidArguments', of: 'ActDrag', message: `${axis} must be a finite number.` } }
			]
		};
		for (const malformed of [undefined, null, 'bad', true, {}, [], NaN, Infinity, -Infinity]) {
			expect(step(plan, malformed === undefined ? rest : { ...rest, [field]: malformed })).toMatchObject(
				expected
			);
		}
	}
});

test('schema-golden', () => {
	const hashes: string[] = [];
	for (const policy of goldenPolicies()) {
		const plan = resolveToolPlan(policy);
		const projections = plan.tools.map(({ name, description, parameters: { type, properties, required } }) => ({
			name,
			description,
			parameters: { type, properties, required }
		}));
		expect(JSON.stringify(projections)).not.toMatch(/\bcw\b/i);
		hashes.push(
			createHash('sha256')
				.update(JSON.stringify(canonical(projections)))
				.digest('hex')
		);
		const actEnum = plan.tools.find((tool) => tool.name === act)?.parameters.properties.screenshot;
		expect(actEnum).toMatchObject({
			enum: policy.defaultScreenshot === 'None' ? ['none', 'always'] : ['auto', 'none', 'always']
		});
		if (policy.scripting === 'Enabled') {
			expect(plan.tools.find((tool) => tool.name === script)?.parameters.properties.screenshot).toBe(actEnum);
		}
	}
	expect(hashes).toHaveLength(12);
	expect(hashes).toEqual(GOLDENS);
});

test('schema-array-and-planning-key-order-match-reference', () => {
	const plan = resolveToolPlan(normalizePolicy({ ...base, view: { _tag: 'Page', forms: 'Planning' } }).unwrap());
	const { signature } = plan;
	expect(signature).toContain('"steps":{"type":"array","minItems":1,"maxItems":16,"items":{');
	expect(signature).toContain('"fields":{"type":"array","minItems":1,"maxItems":12,"items":{');
	expect(signature).toContain('"sourcePaths":{"type":"array","items":{"type":"string"},"minItems":1,"maxItems":10,');
	expect(signature).toMatch(/"properties":\{"ref":\{[^}]*\},"selector":\{[^}]*\},"x":/);
});

test('schema-script-guide-is-the-instructions-note', () => {
	const normal = resolveToolPlan(normalizePolicy(base).unwrap());
	expect(normal.scriptGuide).toMatch(/^\*\*`browser_script`\*\*: async JS with real `browser\.\*` calls/);
	expect(normal.instructions).toContain(`\n- ${normal.scriptGuide}`);
	const withheld = resolveToolPlan(normalizePolicy({ ...base, scripting: 'Withheld' }).unwrap());
	expect(withheld.instructions).not.toContain('browser_script');
	expect(withheld.scriptGuide).toBe('');
});

test('schema-standalone-mcp-tool-count', () => {
	const normal = resolveToolPlan(normalizePolicy(base).unwrap());
	expect(normal.tools.map((tool) => tool.name)).toEqual([act, read, script]);
	const withheld = resolveToolPlan(normalizePolicy({ ...base, scripting: 'Withheld' }).unwrap());
	expect(withheld.tools.map((tool) => tool.name)).toEqual([act, read]);
	const switchable = resolveToolPlan(normalizePolicy({ ...base, configInput: persistent }).unwrap());
	expect(switchable.tools).toHaveLength(3);
	const modes = switchable.tools.find((tool) => tool.name === act)?.parameters.properties.steps;
	expect(modes).toMatchObject({
		items: {
			properties: {
				action: { enum: expect.arrayContaining(['session_mode']) },
				mode: { enum: ['headed', 'headless'] }
			}
		}
	});
	expect(modes).toMatchObject({ items: { properties: { action: { enum: { length: 18 } } } } });
	expect(switchable.signature).toBe(JSON.stringify(switchable.tools));
	expect(Object.isFrozen(switchable.tools)).toBe(true);
	expect(Object.isFrozen(modes)).toBe(true);
});

test('schema-empty-bridge-withholds-browser-script', () => {
	const normal = normalizePolicy(base).unwrap();
	const borrowed = { ...normal, allowance: { ...normal.allowance, bridge: new Set<ScriptOp>() } };
	const plan = resolveToolPlan(borrowed);
	expect(plan.tools.map((tool) => tool.name)).toEqual([act, read]);
	expect(plan.scriptGuide).toBe('');
	expect(plan.instructions).not.toContain('`browser.');
	expect(plan.instructions).toBe(resolveToolPlan({ ...normal, scripting: 'Withheld' }).instructions);
	expect(plan.decode(script, { code: 'return 1;' }).isErr()).toBe(true);
	expect(resolveToolPlan(normal).tools.map((tool) => tool.name)).toContain(script);
});

test('schema-plan-is-built-once-per-distinct-policy', () => {
	const first = resolveToolPlan(normalizePolicy(base).unwrap());
	const second = resolveToolPlan(normalizePolicy(base).unwrap());
	expect(second).toBe(first);
	expect(Object.isFrozen(first)).toBe(true);
	expect(Object.isFrozen(first.tools)).toBe(true);
	expect(resolveToolPlan(normalizePolicy({ ...base, scripting: 'Withheld' }).unwrap())).not.toBe(first);
});

test('decoder-p17-semantic-corpus', () => {
	const plan = resolveToolPlan(
		normalizePolicy({
			...base,
			completion: { _tag: 'Enabled', contract: { ...contract, unopened: 'Disabled' } }
		}).unwrap()
	);
	const planning = resolveToolPlan(normalizePolicy({ ...base, view: { _tag: 'Page', forms: 'Planning' } }).unwrap());
	const switchable = resolveToolPlan(normalizePolicy({ ...base, configInput: persistent }).unwrap());
	const plain = resolveToolPlan(
		normalizePolicy({ ...base, credentials: { _tag: 'Disabled' }, sourceConstants: { _tag: 'Disabled' } }).unwrap()
	);
	expect(plan.decode(act, { steps: [{ action: 'reload' }], screenshot: 'auto' }).unwrap()).toMatchObject({
		_tag: 'Act',
		screenshot: 'Auto'
	});
	const badDialog = step(plan, { action: 'dialog', decision: 'dismiss', promptText: 'x' });
	expect(admissionOf(badDialog)).toBe('ResolvePrompt');
	expect(badDialog).toMatchObject({
		steps: [{ command: { _tag: 'InvalidArguments', of: 'ActDialog', message: DIALOG_PROMPT_TEXT_ERROR } }]
	});
	expect(
		step(plan, {
			action: 'fill',
			fields: [
				{ ref: 'r1e1', text: 'ok' },
				{ ref: 'r2e1', text: false }
			]
		})
	).toMatchObject({ steps: [{ command: { _tag: 'InvalidArguments', of: 'ActFill', message: TEXT_ERROR } }] });
	const leadingValues: readonly JsonRecord[] = [{ secret: 'password' }, { sourcePath: 'file', name: 'TOKEN' }];
	for (const leading of leadingValues) {
		expect(
			step(plan, {
				action: 'fill',
				fields: [
					{ ref: 'r1e1', ...leading },
					{ ref: 'r2e1', text: false }
				]
			})
		).toMatchObject({
			steps: [
				{
					command: {
						_tag: 'ActFill',
						fields: { items: { length: 1 }, end: { _tag: 'Rejected', message: TEXT_ERROR } }
					}
				}
			]
		});
	}
	const selector = { action: 'fill', fields: [{ selector: '.ok', text: 'hi' }] };
	expect(
		plan.decode(act, {
			steps: Array.from({ length: 17 }, (_, index) => (index === 16 ? selector : { action: 'reload' }))
		})
	).toMatchObject({
		error: { _tag: 'Refused', message: 'Form selectors are only available in planning page mode.' }
	});
	expect(
		planning.decode(act, { steps: [{ action: 'fill', fields: [{ text: 'literal', secret: 'password' }] }] })
	).toMatchObject({ error: { _tag: 'Refused', message: 'Planning forms take plain text values.' } });
	expect(planning.decode(act, { steps: [selector] }).unwrap()).toMatchObject({
		steps: [{ command: { fields: { items: [{ target: { _tag: 'Selector', selector: '.ok' } }] } } }]
	});
	expect(step(plan, { action: 'fill', fields: [{ secret: 'token' }] })).toMatchObject({
		steps: [{ command: { fields: { items: [{ value: { _tag: 'SignIn', secret: 'Invalid' } }] } } }]
	});
	expect(plain.decode(act, { steps: [{ action: 'fill', fields: [{ secret: 'password' }] }] })).toMatchObject({
		error: { _tag: 'Refused', message: 'Saved app sign-in is not enabled for this session.' }
	});
	expect(
		plain.decode(act, { steps: [{ action: 'fill', fields: [{ sourcePath: 'file', name: 'TOKEN' }] }] })
	).toMatchObject({ error: { _tag: 'Refused', message: 'Source constants are not enabled for this session.' } });
	expect(step(plan, { action: 'scroll', edge: 'top', deltaY: null })).toMatchObject({
		steps: [{ command: { _tag: 'InvalidArguments', of: 'ActScrollEdge', message: SCROLL_ERROR } }]
	});
	expect(step(plan, { action: 'click', ref: 'r1e1\n' })).toMatchObject({
		steps: [{ command: { _tag: 'InvalidArguments', message: REF_ERROR } }]
	});
	const head = { action: 'session_mode', mode: 'headed' };
	const valid = switchable.decode(act, { steps: [head] }).unwrap();
	expect(valid).toMatchObject({ steps: [{ command: { _tag: 'ActSessionMode', targetMode: 'Headed' } }] });
	expect(admissionOf(valid)).toBe('SwitchMode');
	expect(switchable.decode(act, { steps: [{ action: 'reload' }, head] })).toMatchObject({
		error: { message: SESSION_MODE_SOLO_ERROR }
	});
	expect(plan.decode(act, { steps: [head] })).toMatchObject({ error: { message: SESSION_MODE_UNAVAILABLE_ERROR } });
	const malformed = switchable.decode(act, { steps: [{ action: 'session_mode', mode: 'window' }] }).unwrap();
	expect(malformed).toMatchObject({
		steps: [{ command: { _tag: 'InvalidArguments', of: 'ActSessionMode', message: SESSION_MODE_CHOICE_ERROR } }]
	});
	expect(admissionOf(malformed)).toBe('Invalid');
	expect(plan.decode('finish', { status: 'captured', summary: 'Here', account: { username: 42 } }).unwrap()).toEqual({
		_tag: 'Complete',
		status: 'captured',
		summary: 'Here',
		unopened: { _tag: 'Omitted' }
	});
	expect(plan.decode('finish', { status: 'captured', summary: 'Here', unopened: [] }).unwrap()).toMatchObject({
		_tag: 'InvalidArguments',
		of: 'Complete',
		message: UNOPENED_ERROR
	});
	const ask = plan.decode(askUser, { reason: 'Sign in' }).unwrap();
	expect(ask).toEqual({ _tag: 'AskUser', reason: 'Sign in' });
	expect(admissionOf(ask)).toBe('Ask');
	expect(step(plan, { action: 'fill', fields: [] })).toMatchObject({
		steps: [{ command: { message: FIELDS_ERROR } }]
	});
	expect(step(plan, { action: 'upload', ref: 'r1e1', sourcePaths: ['/fixture', null] })).toMatchObject({
		steps: [
			{
				command: {
					sourcePaths: { items: ['/fixture'], end: { _tag: 'Rejected', message: 'sourcePath is required.' } }
				}
			}
		]
	});
	expect(step(plan, { action: 'click', x: 0, y: 0, button: null, count: null })).toMatchObject({
		steps: [{ command: { _tag: 'ActClick', button: 'left', count: 1 } }]
	});
	expect(plan.decode(script, { code: ' \n\t ' }).unwrap()).toMatchObject({ _tag: 'InvalidArguments', of: 'Script' });
	expect(plan.decode(read, { mode: 'observe', clip: { x: 0, y: 0, width: 0, height: 2 } }).unwrap()).toMatchObject({
		message: CLIP_ERROR
	});
});

test('decoded-operation-choices', () => {
	const plan = resolveToolPlan(normalizePolicy(base).unwrap());
	expect(step(plan, { action: 'scroll', deltaY: 1 })).toMatchObject({
		steps: [{ command: { target: { _tag: 'Viewport' } } }]
	});
	expect(step(plan, { action: 'dialog', decision: 'accept' })).toMatchObject({
		steps: [{ command: { decision: { _tag: 'Accept', input: { _tag: 'Default' } } } }]
	});
	expect(step(plan, { action: 'dialog', decision: 'accept', promptText: '' })).toMatchObject({
		steps: [{ command: { decision: { _tag: 'Accept', input: { _tag: 'Text', text: '' } } } }]
	});
	expect(step(plan, { action: 'dialog', decision: 'dismiss' })).toMatchObject({
		steps: [{ command: { decision: { _tag: 'Dismiss' } } }]
	});
	expect(plan.decode(read, { mode: 'observe' }).unwrap()).toEqual({ _tag: 'ReadObserve', clip: { _tag: 'None' } });
	expect(plan.decode(read, { mode: 'observe', clip: { x: 0, y: 1, width: 2, height: 3 } }).unwrap()).toMatchObject({
		clip: { _tag: 'Clip', rect: { x: 0, y: 1, width: 2, height: 3 } }
	});
	expect(plan.decode(read, { mode: 'find', query: 'x' }).unwrap()).toMatchObject({ scroll: 'Scroll' });
	expect(plan.decode(read, { mode: 'find', query: 'x', scroll: false }).unwrap()).toMatchObject({
		scroll: 'NoScroll'
	});
	expect(plan.decode(read, { mode: 'text' }).unwrap()).toMatchObject({ target: { _tag: 'Scope', scope: 'main' } });
	expect(plan.decode(read, { mode: 'text', ref: 'r1e1' }).unwrap()).toMatchObject({
		target: { _tag: 'Ref', ref: 'r1e1' }
	});
	expect(plan.decode(read, { mode: 'downloads' }).unwrap()).toMatchObject({ mode: { _tag: 'ListAll' } });
	expect(plan.decode(read, { mode: 'downloads', downloadId: 'd1' }).unwrap()).toMatchObject({
		mode: { _tag: 'Single', downloadId: 'd1' }
	});
	expect(plan.decode(read, { mode: 'downloads', downloadId: '' }).unwrap()).toMatchObject({
		mode: { _tag: 'ListAll' }
	});
});

test('schema-narrowed-branches-refuse-before-decoding-malformed-input', () => {
	const acquire = vi.fn(async () => Result.err(stoppedError('Unexpected acquire')));
	const policy = normalizePolicy({
		...base,
		configInput: driverConfig(
			{
				steps: new Set(['ActScrollEdge']),
				reads: new Set(['ReadText']),
				bridge: new Set(['scroll', 'read'])
			},
			acquire
		)
	}).unwrap();
	const plan = resolveToolPlan(policy);
	const props = plan.tools.find((tool) => tool.name === act)?.parameters.properties.steps;
	expect(props).toMatchObject({
		items: { properties: { action: { enum: ['scroll'] }, edge: { enum: ['top', 'bottom'] } } }
	});
	expect(props).not.toHaveProperty('items.properties.deltaY');
	expect(plan.decode(act, { steps: [{ action: 'scroll', deltaY: 'bad' }] }).isErr()).toBe(true);
	expect(plan.decode(act, { steps: [{ action: 'scroll', edge: 'bottom' }] }).unwrap()).toMatchObject({
		steps: [{ command: { _tag: 'ActScrollEdge' } }]
	});
	expect(plan.decode(read, { mode: 'observe', clip: false }).isErr()).toBe(true);
	expect(plan.tools.find((tool) => tool.name === act)?.description).not.toMatch(/fill|browser_script/);
	expect(plan.tools.find((tool) => tool.name === script)?.description).toContain(
		'Default for several reads and checks'
	);
	expect(plan.instructions).not.toContain('Targets:');
	expect(plan.instructions).not.toContain('Minimize turns:** Batch all steps for the current screen in one call (');
	expect(plan.decode(read, { mode: 'not_a_mode' }).unwrap()).toMatchObject({
		_tag: 'InvalidArguments',
		of: 'UnknownAction'
	});
	expect(acquire).toHaveBeenCalledTimes(0);
});

test('script operation decoders project canonical values and errors without a tool envelope', () => {
	const plan = resolveToolPlan(normalizePolicy(base).unwrap());
	for (const [op, action, body] of [
		['navigate', 'navigate', { url: 'https://example.test' }],
		['wait', 'wait', { milliseconds: 0 }],
		['wait', 'wait', { milliseconds: -1 }],
		['keypress', 'keypress', { key: 'Enter' }],
		['scroll', 'scroll', { edge: 'bottom' }],
		['scroll', 'scroll', { deltaY: 10 }],
		['scroll', 'scroll', { deltaY: Infinity }],
		['tabSwitch', 'tab_switch', { index: 1 }],
		['dialog', 'dialog', { decision: 'accept', promptText: 'yes' }],
		['dialog', 'dialog', { decision: 'dismiss', promptText: 'no' }]
	] as const) {
		const decoded = scriptActions[op](body);
		const batch = step(plan, { action, ...body });
		expect(batch._tag).toBe('Act');
		if (batch._tag === 'Act') {
			const { command } = batch.steps[0];
			if (command._tag === 'InvalidArguments') {
				expect(decoded.isErr() && decoded.error).toBe(command.message);
			} else {
				expect(decoded.unwrap()).toEqual(command);
			}
		}
	}
	for (const [op, mode, body] of [
		['find', 'find', { query: 'Save' }],
		['find', 'find', { query: '' }],
		['read', 'text', {}],
		['read', 'text', { scope: 'sidebar' }],
		['downloads', 'downloads', {}],
		['diagnostics', 'diagnostics', { source: 'network' }]
	] as const) {
		const decoded = scriptReads[op](body);
		const command = plan.decode(read, { mode, ...body }).unwrap();
		if (command._tag === 'InvalidArguments') {
			expect(decoded.isErr() && decoded.error).toBe(command.message);
		} else {
			expect(decoded.unwrap()).toEqual(command);
		}
	}
	expect(scriptReads.find({ query: 'Save', scroll: undefined }).unwrap().scroll).toBe('Scroll');
	expect(scriptActions.wait({ milliseconds: 0 }).unwrap().milliseconds).toBe(0);
});
