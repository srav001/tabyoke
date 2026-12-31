import { Result } from 'better-result';

import type {
	CompletionContractInput,
	ConfigFileInput,
	OperationAllowance,
	ResolvedSessionPolicy,
	ViewPolicy
} from '../../src/core/config.ts';
import { normalizePolicy } from '../../src/core/config.ts';
import type { DriverSessionSource } from '../../src/core/driver.ts';

export const launch = {
	_tag: 'Launch',
	executablePath: '/bin/chromium',
	args: ['--data-dir', '{profileDir}'],
	initialDisplay: 'Headed',
	headless: { flag: '--headless', args: [] },
	profile: { _tag: 'Temporary' },
	startupTimeoutMs: 15_000,
	viewport: { width: 1440, height: 900 }
} as const;
const configInput: ConfigFileInput = { _tag: 'Absent', source: { _tag: 'Connection', config: launch } };
export const base = {
	configInput,
	profile: { _tag: 'Natural' },
	scriptRuntime: { _tag: 'NodeRestricted', execPath: process.execPath },
	uploads: { _tag: 'Roots', roots: ['/fixtures'] },
	credentials: {
		_tag: 'Host',
		async resolveSecret() {
			return Result.ok('fixture');
		}
	},
	sourceConstants: {
		_tag: 'Host',
		async resolveSourceConstant() {
			return Result.ok('fixture');
		}
	}
} as const;
export const contract: CompletionContractInput = {
	toolId: 'finish',
	statuses: ['captured', 'blocked'],
	observationRequiredStatuses: [],
	passingEvidenceStatuses: [],
	recordingSkippedStatuses: [],
	snapshots: 'Enabled',
	account: 'Enabled',
	unopened: 'Enabled',
	evidenceIo: { _tag: 'None' },
	settlement: { operationMs: 10, retirementMs: 10 },
	async prepareEvidence() {
		return Result.ok({ tokenId: 'token', payload: null });
	},
	async publishEvidence() {
		return Result.ok({ output: 'done', url: '', screenshotBytes: new Uint8Array() });
	}
};
export const views: readonly ViewPolicy[] = [
	{ _tag: 'Standalone' },
	{ _tag: 'Page', forms: 'Direct' },
	{ _tag: 'Page', forms: 'Planning' }
];

export function asReferenceText(text: string): string {
	if (/\bcw\b/i.test(text)) {
		throw new Error('Our text names `cw`.');
	}
	return text.replaceAll(/\bbrowser(?=\.[a-z*]|`)/g, 'cw');
}

export function* goldenPolicies(): Iterable<ResolvedSessionPolicy> {
	for (const view of views) {
		for (const defaultScreenshot of ['None', 'Auto'] as const) {
			for (const scripting of ['Enabled', 'Withheld'] as const) {
				yield normalizePolicy({
					...base,
					view,
					defaultScreenshot,
					scripting,
					completion: { _tag: 'Enabled', contract }
				}).unwrap();
			}
		}
	}
}

export function driverConfig(operations: OperationAllowance, acquire: DriverSessionSource['acquire']): ConfigFileInput {
	return {
		_tag: 'Absent',
		source: {
			_tag: 'Driver',
			acquire,
			declared: {
				operations,
				uploadTransport: { _tag: 'Unsupported' },
				permissionWrites: 'Denied',
				storageWrites: 'Denied'
			}
		}
	};
}
