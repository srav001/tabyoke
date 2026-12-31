import { BROWSER_TOOL_IDS } from './constants.ts';
import type { SessionReply } from './control.ts';
import { commandCause, errorMessage, extractCleanupFailure } from './errors.ts';
import type { BrowserError, CleanupFailedError, CommandProgress } from './errors.ts';
import type { JsonSchemaTool, ToolPlan } from './tool-schema.ts';

export type McpContentBlock =
	| { readonly type: 'text'; readonly text: string }
	| { readonly type: 'image'; readonly data: string; readonly mimeType: 'image/jpeg' };

export interface McpToolResult {
	readonly content: readonly McpContentBlock[];
	readonly isError?: true;
}

export interface McpToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: JsonSchemaTool['parameters'];
}

export function mcpTools(plan: ToolPlan): readonly McpToolDefinition[] {
	return plan.tools.map(({ name, description, parameters }) => ({
		name,
		description: name === BROWSER_TOOL_IDS.script ? `${description}\n\n${plan.scriptGuide}` : description,
		inputSchema: parameters
	}));
}

export function formatMcpToolReply(reply: SessionReply): McpToolResult {
	const content: McpContentBlock[] = [
		{ type: 'text', text: reply.url ? `${reply.output}\nURL: ${reply.url}` : reply.output }
	];
	if (reply._tag === 'Done') {
		if (reply.refs) {
			content.push({ type: 'text', text: reply.refs });
		}
		if (reply.screenshot) {
			content.push({ type: 'image', data: reply.screenshot, mimeType: 'image/jpeg' });
		}
	}
	return { content };
}

export function formatCleanupFailures(error: CleanupFailedError): string {
	const lines: string[] = [];
	for (const failure of error.failures) {
		lines.push(`${failure.step}: ${errorMessage(failure.error)}`);
	}
	return lines.join('; ');
}

function progressLines(progress: CommandProgress): string[] {
	return [
		...(progress.partialOutput === undefined ? [] : [progress.partialOutput]),
		...(progress.completedSteps > 0 ? [`Completed steps: ${progress.completedSteps}.`] : []),
		...(progress.currentUnit._tag === 'SubmittedUncertain'
			? [
					`${progress.currentUnit.op.charAt(0).toUpperCase()}${progress.currentUnit.op.slice(1)} outcome unknown. Verify the result before any retry.`
				]
			: [])
	];
}

export function formatMcpToolError(error: BrowserError): McpToolResult {
	const lines = [errorMessage(error)];
	const cause = commandCause(error);
	const root = cause._tag === 'AcquisitionFailed' ? cause.cause : cause;
	if (error._tag === 'CommandFailed') {
		lines.push(...progressLines(error.progress));
	}
	switch (root._tag) {
		case 'LaunchFailed':
			lines.push(
				`Failure: ${JSON.stringify(root.failure)}`,
				`Browser stderr: ${root.stderrTail}`,
				`Hint: ${root.hint}`
			);
			break;
		case 'ConfigError':
			if (root.path !== undefined && !root.message.includes(root.path)) {
				lines.push(`Config file: ${root.path}`);
			}
			lines.push(`Hint: ${root.hint}`);
			break;
		case 'ConnectionFailed':
			lines.push(`Hint: ${root.hint}`);
	}
	const cleanup = extractCleanupFailure(error);
	if (cleanup._tag === 'Failed') {
		const steps = formatCleanupFailures(cleanup.error);
		lines.push(root._tag === 'CleanupFailed' ? steps : `${cleanup.error.message} ${steps}`);
	}
	return { content: [{ type: 'text', text: lines.join('\n') }], isError: true };
}
