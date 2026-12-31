import { Plugin, Tool } from '@opencode/plugin/effect';
import { Effect, Scope } from 'effect';

import { PKG_NAME } from '../../../../src/core/constants.ts';
import { createSessionScoped } from '../../../../src/effect/index.ts';
import type { EffectSessionOptions } from '../../../../src/effect/index.ts';
import { formatMcpToolError, formatMcpToolReply, mcpTools, resolveSessionPlan } from '../../../../src/index.ts';
import type { McpContentBlock, SessionSource } from '../../../../src/index.ts';
import { HEADLESS_SHELL } from '../../../fixtures/browser.ts';

function toolContent(block: McpContentBlock): Tool.Content {
	return block.type === 'text'
		? block
		: { type: 'file', uri: `data:${block.mimeType};base64,${block.data}`, mime: block.mimeType };
}

function textOf(content: readonly McpContentBlock[]): string {
	let text = '';
	for (const block of content) {
		text += block.type === 'text' ? block.text : '';
	}
	return text;
}

export function browserPlugin(source: SessionSource) {
	const policy = {
		completion: { _tag: 'Disabled' },
		credentials: { _tag: 'Disabled' },
		sourceConstants: { _tag: 'Disabled' },
		uploads: { _tag: 'Denied' },
		recoveryUrl: { _tag: 'CurrentUrl' }
	} as const;
	const options: EffectSessionOptions = { source, appTarget: { _tag: 'StaticWeb' }, hooks: {}, ...policy };
	return Plugin.define({
		id: `${PKG_NAME}.browser-effect`,
		effect: (ctx) =>
			Effect.gen(function* () {
				const scope = yield* Effect.scope;
				const plan = (yield* Effect.promise(() => resolveSessionPlan({ source, ...policy }))).unwrap();
				const open = yield* Effect.cached(createSessionScoped(options).pipe(Scope.provide(scope)));
				yield* ctx.tool.transform((editor) => {
					for (const { name, description, inputSchema } of mcpTools(plan)) {
						editor.add({
							name,
							description,
							input: inputSchema,
							options: { codemode: false },
							execute: (input, { sessionID, id }) =>
								open.pipe(
									Effect.flatMap((session) =>
										session.dispatch(name, input, { sessionId: sessionID, callId: id })
									),
									Effect.map((reply) => ({
										content: formatMcpToolReply(reply).content.map(toolContent)
									})),
									Effect.mapError(
										(error) =>
											new Tool.Error({
												message: textOf(formatMcpToolError(error).content),
												error
											})
									)
								)
						});
					}
				});
				yield* ctx.session.hook('context', (request) =>
					Effect.sync(() => {
						request.system.push({ type: 'text', text: plan.instructions });
					})
				);
			})
	});
}

export default browserPlugin({
	_tag: 'Connection',
	config: {
		_tag: 'Launch',
		executablePath: HEADLESS_SHELL,
		args: ['--user-data-dir={profileDir}'],
		initialDisplay: 'Headless',
		headless: { flag: '--headless', args: [] },
		profile: { _tag: 'Temporary' },
		startupTimeoutMs: 20_000,
		viewport: { width: 1280, height: 720 }
	}
});
