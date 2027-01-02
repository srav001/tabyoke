export const PKG_NAME = 'tabyoke';
export const PKG_CONFIG_ENV = 'TABYOKE_CONFIG';

export const BROWSER_MAX_BROWSER_STEPS = 320;
export const BROWSER_MAX_BATCH_STEPS = 16;
export const BROWSER_MAX_SCRIPT_CODE_CHARS = 32_768;
export const BROWSER_MAX_SCRIPT_CALLS = 128;
export const BROWSER_PAGE_WITHHELD_ACT = ['tab_switch', 'viewport', 'media', 'clipboard_access'] as const;
export const BROWSER_PAGE_WITHHELD_READ = ['tabs', 'clipboard'] as const;
export const BROWSER_PAGE_HIDDEN = "The person's tab is not visible.";
export const BROWSER_MAX_VIEWPORT_PIXELS = 8_294_400;
export const BROWSER_MAX_DIAGNOSTIC_OUTPUT_BYTES = 16 * 1024;
export const BROWSER_MAX_CONTENT_OUTPUT_BYTES = 64 * 1024;
export const BROWSER_TOOL_IDS = {
	act: 'browser_act',
	read: 'browser_read',
	script: 'browser_script',
	askUser: 'browser_ask_user',
	snapshot: 'capture_snapshot'
} as const;

export const PAGE_DIALOG_TEXT_MAX = 2_000;
export const PILOT_ACCOUNT_USERNAME_MAX = 320;
export const PILOT_SITE_STATE_MAX = 60_000;
export const PILOT_SCREENSHOT_MAX = 30;
export const SNAPSHOT_LIMIT = PILOT_SCREENSHOT_MAX - 1;
export const PILOT_UNOPENED_MAX = 30;
export const PILOT_UNOPENED_ITEM_MAX = 200;
export const MODEL_IMAGE_MAX_DIMENSION = 3_000;
export const DEFAULT_SUMMARY_LENGTH = 500;
export const MAX_SUMMARY_LENGTH = 12_000;

export const MAX_FILL_FIELDS = 12;
export const MAX_UPLOAD_FILES = 10;
export const MAX_FORM_TEXT_CHARS = 4_000;
export const MAX_PROMPT_TEXT_CHARS = 4_000;
export const MAX_URL_CHARS = 2_048;
export const MAX_WAIT_MS = 10_000;
export const WAIT_POLL_MS = 100;
export const MAX_KEY_CHARS = 50;
export const MAX_FIND_QUERY_CHARS = 200;
export const MAX_ASK_REASON_CHARS = 300;
export const MAX_SNAPSHOT_SUMMARY_CHARS = 300;
export const MAX_READ_REGION_CHARS = 6_144;
export const SESSION_ID_MAX_CHARS = 256;

export const DEFAULT_VIEWPORT = Object.freeze({ width: 1440, height: 900 });
export const DEFAULT_RECORDER_VIEWPORT = Object.freeze({ width: 1280, height: 800 });

export const SCRIPT_MAX_OUTPUT_BYTES = 16 * 1024;
export const SCRIPT_MAX_LOG_BYTES = 4 * 1024;
export const SCRIPT_STDERR_TAIL_CHARS = 2_048;
export const SCRIPT_IPC_MAX_STARTUP_BYTES = 256 * 1024;
export const SCRIPT_IPC_MAX_RESPONSE_BYTES = 512 * 1024;
export const SCRIPT_IPC_MAX_RESULT_BYTES = 512 * 1024;
export const SCRIPT_CPU_GAS_MS = 250;
export const SCRIPT_SLICE_WALL_MS = 5_000;
export const SCRIPT_STARTUP_MS = 5_000;
export const SCRIPT_WALL_MS = 60_000;
export const SCRIPT_RSS_LIMIT_BYTES = 96 * 1024 * 1024;
export const SCRIPT_RSS_POLL_LINUX_MS = 20;
export const SCRIPT_RSS_POLL_OTHER_MS = 100;
export const SCRIPT_NODE_MAX_OLD_SPACE_MB = 48;

export const LONG_POLL_CUTOFF_MS = 2_500;
export const SETTLE_QUIET_NAVIGATION = Object.freeze({ networkMs: 180, domMs: 150 });
export const SETTLE_QUIET_ACTION = Object.freeze({ networkMs: 80, domMs: 60 });
export const SETTLE_QUIET_MICRO = Object.freeze({ networkMs: 40, domMs: 40 });
export const SETTLE_ACTION_BUDGET_MS = 3_000;
export const SETTLE_NAVIGATION_BUDGET_MS = 6_000;
export const SETTLE_CANCEL_WAIT_MS = 250;

export const REF_MAX_SAFE_ID = 9_800;
export const REF_MAX_BYTES = 2_400;
export const REF_NAME_CAP = 48;
export const LIVE_TARGET_NAME_MAX = 256;
export const REF_ROW_CAP = 48;
export const REF_HINT_CAP = 56;
export const OUTLINE_CAP = 250;
export const OUTLINE_LABEL_CAP = 40;
export const FACTS_CAP = 600;
export const ERROR_SUMMARY_CAP = 80;
export const VIEWPORT_TEXT_CAP = 1_500;
export const AX_RAW_ITEM_CAP = 240;
export const AX_MAX_FRAMES = 4;
export const AX_TIMEOUT_MS = 1_800;
export const SCREENSHOT_TIMEOUT_MS = 60_000;
export const OPTION_ENABLE_TIMEOUT_MS = 30_000;
export const GLIDE_GRACE_MS = 100;
export const CONCEAL_WAIT_MS = 150;
export const OVERLAY_REMOVE_TIMEOUT_MS = 500;
export const AX_MAX_LINES = 80;
export const AX_MAX_ITEM_CHARS = 200;
export const AX_OUTPUT_CAP = 4_096;
export const AX_SKIPPED_ROLES = [
	'none',
	'presentation',
	'InlineTextBox',
	'LineBreak',
	'RootWebArea',
	'WebArea'
] as const;

export const DOWNLOAD_MAX_COUNT = 50;
export const DOWNLOAD_CAPTURE_TIMEOUT_MS = 60_000;
export const DOWNLOAD_PENDING_WAIT_MS = 10_000;
export const DOWNLOAD_CANCEL_TIMEOUT_MS = 1_500;
export const INLINE_DOWNLOAD_MAX_BYTES = 4_096;
export const INLINE_DOWNLOAD_MAX_ITEMS = 3;
export const DIAGNOSTIC_BUDGET_BYTES = BROWSER_MAX_DIAGNOSTIC_OUTPUT_BYTES - 256;
export const DRAG_STEPS = 10;

export const DEFAULT_LAUNCH_STARTUP_TIMEOUT_MS = 15_000;
export const DEFAULT_CONSENT_TIMEOUT_MS = 30_000;
export const READ_GATE_ABORT_WAIT_MS = 2_000;
export const LEASE_RETIRE_TIMEOUT_MS = 2_000;
export const WRITE_ORDINARY_DEADLINE_MS = 15_000;
export const WRITE_LONG_DEADLINE_MS = 60_000;
export const NAVIGATION_RESPONSE_TIMEOUT_MS = 30_000;
export const PROMPT_DISMISS_TIMEOUT_MS = 2_000;
export const BROWSER_GRACEFUL_CLOSE_MS = 3_000;
export const PROCESS_KILL_GRACE_MS = 750;
export const PROCESS_EXIT_VERIFY_MS = 3_000;
export const PROCESS_EXIT_POLL_MS = 50;
export const TEMP_KILL_POLL_MS = 5;
export const CRASH_RECOVERY_COOLDOWN_MS = 60_000;
export const CRASH_RECOVERY_TIMEOUT_MS = 15_000;
export const REMOTE_PEER_GRACE_MS = 5_000;
export const JOURNAL_REPLAY_RING_SIZE = 1_024;
export const LAUNCH_STDERR_TAIL_MAX_BYTES = 8_192;
export const SITE_STATE_SECRET_MIN_CHARS = 16;

export const HISTORY_RESET_EVERY = 5;
export const HISTORY_KEEP_SHOTS = 2;

export const MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
	'.txt': 'text/plain',
	'.log': 'text/plain',
	'.md': 'text/plain',
	'.json': 'application/json',
	'.jsonl': 'application/json',
	'.html': 'text/html',
	'.htm': 'text/html',
	'.csv': 'text/csv',
	'.tsv': 'text/tab-separated-values',
	'.xml': 'application/xml',
	'.svg': 'application/xml',
	'.yaml': 'application/yaml',
	'.yml': 'application/yaml',
	'.css': 'text/css',
	'.js': 'text/javascript',
	'.mjs': 'text/javascript',
	'.ts': 'text/javascript',
	'.pdf': 'application/pdf'
});
