import { PKG_NAME } from '../../../../src/core/constants.ts';
import type { BrowserSession, JsonSchemaTool, SessionSource } from '../../../../src/index.ts';
import { createSession, resolveSessionPlan } from '../../../../src/index.ts';
import { HEADLESS_SHELL } from '../../../fixtures/browser.ts';

type Content =
	| { readonly type: 'text'; readonly text: string }
	| { readonly type: 'file'; readonly uri: string; readonly mime: 'image/jpeg' };

interface ToolCall {
	readonly sessionID: string;
	readonly id: string;
	readonly signal: AbortSignal;
}

interface ToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly input: JsonSchemaTool['parameters'];
	readonly options: { readonly codemode: false };
	execute(input: unknown, call: ToolCall): Promise<{ readonly content: readonly Content[] }>;
}

interface ModelRequest {
	readonly system: { readonly type: 'text'; readonly text: string }[];
}

type SessionDeleted = { readonly type: 'session.deleted'; readonly data: { readonly sessionID: string } };

interface PluginContext {
	readonly tool: { transform(edit: (editor: { add(tool: ToolDefinition): void }) => void): Promise<unknown> };
	readonly session: { hook(name: 'context', run: (request: ModelRequest) => void): Promise<unknown> };
	readonly event: {
		subscribe(options: {
			readonly types: readonly ['session.deleted'];
			readonly signal: AbortSignal;
		}): AsyncIterable<SessionDeleted>;
	};
}

interface Backend {
	readonly source: SessionSource;
	close(): Promise<void>;
}

// EDGE_CASE: Playwright is imported only when selected, so a direct CDP run needs none.
async function playwrightBackend(): Promise<Backend> {
	const { playwrightDriverSource } = await import('../../../../src/playwright/index.ts');
	const { launchFixtureChromium } = await import('../../../fixtures/playwright.ts');
	const browser = await launchFixtureChromium();
	return { source: playwrightDriverSource({ target: { _tag: 'Browser', browser } }), close: () => browser.close() };
}

async function cdpBackend(): Promise<Backend> {
	return {
		source: {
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
		},
		async close() {}
	};
}

async function setup(ctx: PluginContext) {
	const backend = await (process.env.BW_OPENCODE_DRIVER === 'cdp' ? cdpBackend() : playwrightBackend());
	const { source } = backend;
	const planned = await resolveSessionPlan({ source });
	if (planned.isErr()) {
		await backend.close();
		throw planned.error;
	}
	const plan = planned.value;
	const sessions = new Map<string, Promise<BrowserSession>>();
	const unload = new AbortController();

	async function openSession(id: string) {
		const opened = await createSession({ source });
		if (opened.isErr()) {
			sessions.delete(id);
			throw opened.error;
		}
		return opened.value;
	}

	function sessionFor(id: string): Promise<BrowserSession> {
		const known = sessions.get(id);
		if (known !== undefined) {
			return known;
		}
		const opening = openSession(id);
		sessions.set(id, opening);
		return opening;
	}

	async function closeSessions(matches: (id: string) => boolean) {
		const closing: Promise<BrowserSession>[] = [];
		for (const [id, opening] of sessions) {
			if (matches(id)) {
				sessions.delete(id);
				closing.push(opening);
			}
		}
		await Promise.allSettled(closing.map((opening) => opening.then((live) => live[Symbol.asyncDispose]())));
	}

	await ctx.tool.transform((editor) => {
		for (const { name, description, parameters } of plan.tools) {
			editor.add({
				name,
				description,
				input: parameters,
				options: { codemode: false },
				async execute(input, { sessionID, id, signal }) {
					const session = await sessionFor(sessionID);
					const result = await session.dispatch(name, input, { sessionId: sessionID, callId: id, signal });
					if (result.isErr()) {
						throw result.error;
					}
					const reply = result.value;
					if (reply._tag === 'Prompt') {
						return { content: [{ type: 'text', text: reply.output }] };
					}
					const text = reply.refs === undefined ? reply.output : `${reply.output}\n${reply.refs}`;
					const content: Content[] = [{ type: 'text', text }];
					if (reply.screenshot !== undefined) {
						content.push({
							type: 'file',
							uri: `data:image/jpeg;base64,${reply.screenshot}`,
							mime: 'image/jpeg'
						});
					}
					return { content };
				}
			});
		}
	});
	await ctx.session.hook('context', (request) => {
		request.system.push({ type: 'text', text: plan.instructions });
	});
	void (async () => {
		for await (const event of ctx.event.subscribe({ types: ['session.deleted'], signal: unload.signal })) {
			await closeSessions((id) => id === event.data.sessionID);
		}
	})();

	return async function unloadPlugin() {
		unload.abort();
		await closeSessions(() => true);
		await backend.close();
	};
}

export default { id: `${PKG_NAME}.browser`, setup };
