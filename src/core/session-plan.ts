import { Result } from 'better-result';

import type { CleanupErrorReporter } from './cleanup.ts';
import { loadConfig, normalizePolicy } from './config.ts';
import type {
	CompletionPolicyInput,
	CredentialPolicy,
	DefaultScreenshot,
	EdgeStyle,
	NavigationPolicy,
	PointerStyle,
	RecoveryUrlPolicy,
	SessionAccountingPolicy,
	SourceConstantPolicy,
	SourceInput,
	ToolProfile,
	UploadPolicy,
	ViewPolicy
} from './config.ts';
import type { AppTargetHost } from './control.ts';
import { refusedError } from './errors.ts';
import type { AbortedError, ConfigError } from './errors.ts';
import { createPrivacyVault, createTextProjector } from './privacy.ts';
import type { PrivacyVault } from './privacy.ts';
import { selectScriptRuntime } from './script-runtime.ts';
import type { DevRole } from './session-machine.ts';
import { checkCancel, normalizeWaitCancel } from './signal.ts';
import { resolveToolPlan } from './tool-schema.ts';
import type { ToolPlan } from './tool-schema.ts';

export type SessionSource = { readonly _tag: 'ConfigFile'; readonly path?: string } | SourceInput;

export interface SessionHooks {
	readonly onCleanupError?: CleanupErrorReporter;
}

export interface SessionOptions {
	readonly source?: SessionSource;
	readonly signal?: AbortSignal;
	readonly view?: ViewPolicy;
	readonly profile?: ToolProfile;
	readonly defaultScreenshot?: DefaultScreenshot;
	readonly pointer?: PointerStyle;
	readonly edge?: EdgeStyle;
	readonly scripting?: 'Enabled' | 'Withheld';
	readonly askUser?: 'Enabled' | 'Disabled';
	readonly accounting?: SessionAccountingPolicy;
	readonly navigation?: NavigationPolicy;
	readonly uploads?: UploadPolicy;
	readonly downloadsDir?: string;
	readonly credentials?: CredentialPolicy;
	readonly sourceConstants?: SourceConstantPolicy;
	readonly recoveryUrl?: RecoveryUrlPolicy;
	readonly completion?: CompletionPolicyInput;
	readonly appTarget?: AppTargetHost;
	readonly dev?: DevRole;
	readonly privacy?: PrivacyVault;
	readonly hooks?: SessionHooks;
}

const DEFAULT_SOURCE: SessionSource = { _tag: 'ConfigFile' };
const STATIC_WEB: AppTargetHost = {
	current() {
		return { _tag: 'StaticWeb' };
	},
	subscribe(listener) {
		listener(this.current());
		return noop;
	},
	async retarget() {
		return Result.err(refusedError('This session has no app target.'));
	},
	publicUrl: identity,
	publicText: identity
};

function noop(): void {}

function identity(text: string): string {
	return text;
}

export async function resolveSession(options: SessionOptions) {
	const cancel = normalizeWaitCancel(options.signal);
	const signal = cancel._tag === 'Signal' ? cancel.signal : new AbortController().signal;
	const privacy = options.privacy ?? createPrivacyVault();
	const devRole = options.dev ?? 'None';
	const appTarget = options.appTarget ?? STATIC_WEB;
	const textProjector = createTextProjector(privacy, appTarget);
	const resolved = await Result.gen(async function* () {
		yield* checkCancel(cancel, 'Acquire');
		const { source = DEFAULT_SOURCE, profile } = options;
		const configInput =
			source._tag === 'ConfigFile'
				? {
						_tag: 'Loaded' as const,
						config: yield* Result.await(loadConfig({ path: source.path, signal }))
					}
				: { _tag: 'Absent' as const, source };
		const policy = yield* normalizePolicy({
			...options,
			configInput,
			profile: profile === undefined ? { _tag: 'Natural' } : { _tag: 'Explicit', profile },
			scriptRuntime:
				options.scripting === 'Withheld'
					? { _tag: 'Unavailable', reason: 'Scripting is withheld.' }
					: selectScriptRuntime()
		});
		yield* checkCancel(cancel, 'Acquire');
		const plan = resolveToolPlan(policy);
		return Result.ok({ cancel, signal, privacy, devRole, appTarget, textProjector, policy, plan });
	});
	return resolved.mapError(textProjector.projectError);
}

export async function resolveSessionPlan(
	options: SessionOptions = {}
): Promise<Result<ToolPlan, AbortedError | ConfigError>> {
	return (await resolveSession(options)).map(({ plan }) => plan);
}
