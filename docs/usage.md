# Usage

Requirements: Node 24.9 or newer, or Bun 1.4 or newer, and an installed Chromium-family browser.

## Config file

The MCP server, and `createSession` without a `source`, read a JSON file. First match wins:

1. An explicit path: `--config <path>`, or `source: { _tag: 'ConfigFile', path }`.
2. The `TABYOKE_CONFIG` environment variable.
3. `$XDG_CONFIG_HOME/tabyoke/config.json` when `XDG_CONFIG_HOME` is an absolute path, otherwise
   `~/.config/tabyoke/config.json`. On Windows: `%APPDATA%\tabyoke\config.json`.

On macOS and Linux a group- or world-writable file is refused (`chmod go-w` fixes it). Unknown top-level keys are
refused.

| Key                      | Meaning                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `version`                | `1`. Required.                                                                                       |
| `connection`             | `Launch`, `Attach` or `ConsentAttach`. Required.                                                     |
| `defaultScreenshot`      | `"None"` (default) or `"Auto"` (action replies carry a screenshot when the screen changed).          |
| `pointer`                | `"Off"` (default) or `"Animated"`: a pointer in the page that glides to each target before acting.   |
| `edge`                   | `"Off"` (default), `"Thin"` or `"Bold"`: a glow on the page edges while the agent drives it.         |
| `maxSteps`               | Whole number, 1 or more, of browser steps a session may take before it refuses more. Default: `320`. |
| `allowedUploadDirs`      | Folders uploads may read from. Empty (default) means uploads are denied.                             |
| `sharedUploadStagingDir` | Existing absolute folder for group-readable upload staging. Default: private.                        |
| `downloadsDir`           | Folder that keeps downloads after the session. Default: a temporary folder.                          |

### Launch

The harness starts the browser and closes it with the session.

| Field              | Meaning                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| `executablePath`   | Path to the browser binary. Required.                                                           |
| `args`             | Required. `{profileDir}` appears exactly once. No `--headless*` or `--remote-debugging-*`.      |
| `initialDisplay`   | `"Headless"` (default) or `"Headed"`.                                                           |
| `headless`         | `{ "flag": "--headless" }` (default) or `"--headless=new"`, plus `args` for headless mode only. |
| `profile`          | `{ "_tag": "Temporary" }` (default) or `{ "_tag": "Persistent", "name": "work" }`.              |
| `startupTimeoutMs` | 1000 to 120000. Default 15000.                                                                  |
| `viewport`         | `{ "width", "height" }`, each up to 3000, area up to 8,294,400 px. Default 1440 × 900.          |

A temporary profile gets `--use-mock-keychain` and `--password-store=basic` added to `args`. With a persistent
profile on macOS, pass both to Chrome-family browsers yourself; without them closing the browser can stall. Never point
`args` at your default browser profile.

### Attach

`{ "_tag": "Attach", "endpoint": "http://127.0.0.1:9222" }` connects to a browser that is already running with
remote debugging. The endpoint is `ws`, `wss`, `http` or `https`. Only loopback hosts are allowed unless
`"endpointPolicy": { "_tag": "AllowRemote" }` is set. Connecting has 15 s.

### ConsentAttach (experimental)

`{ "_tag": "ConsentAttach", "experimental": true, "userDataDir": "..." }` attaches to your running browser after you
enable remote debugging in it (`chrome://inspect/#remote-debugging`) and approve the prompt. `userDataDir` is that
browser's user data folder. `consentTimeoutMs` is 1000 to 300000 (default 30000).

With either attach mode the browser stays yours: the harness works in its own tab and does not offer
`session_mode`, `clipboard_access` or downloads.

## Profiles and signing in

- A temporary profile is created for each session and removed when it closes.
- A persistent profile keeps cookies. It lives in `~/.local/share/tabyoke/profiles/<name>` (or under
  `$XDG_DATA_HOME`; `%LOCALAPPDATA%` on Windows). Only one session can use it at a time.
- A name starts with a letter or digit, then letters, digits, `.`, `_` or `-`, up to 64 characters.
- On close, a temporary-profile browser is killed at once. A persistent-profile browser gets 3 s to exit and save its
  cookies. One still running is killed and journaled as `browser_graceful_exit_missed`; recent cookies may be lost.

To sign in by hand, use a `Launch` connection with a persistent profile:

1. The agent calls `browser_act` with `{ "steps": [{ "action": "session_mode", "mode": "headed" }] }`.
2. You sign in in the window that opens.
3. The agent switches back with `"mode": "headless"`.

`session_mode` must be the only step in its call.

## SDK

```ts
import { createSession, validateConnectionConfig } from 'tabyoke';

const config = validateConnectionConfig({
	_tag: 'Launch',
	executablePath: '/usr/bin/chromium',
	args: ['--user-data-dir={profileDir}', '--no-first-run']
}).unwrap();

const created = await createSession({ source: { _tag: 'Connection', config } });
if (created.isErr()) {
	throw new Error(created.error.message);
}
await using session = created.value;
const reply = await session.act({
	steps: [{ action: 'navigate', url: 'https://example.com' }],
	screenshot: 'always'
});
if (reply.isOk()) {
	console.log(reply.value.output);
}
```

`source` is one of `{ _tag: 'ConfigFile', path? }` (default), `{ _tag: 'Connection', config, cursorPacing? }`, or a
driver source such as the [Playwright adapter](playwright.md). Only `ConfigFile` reads a file. `cursorPacing` (`None` by
default, `Audit` or `Demo`) adds short pauses at pointer actions, for recordings.

### Options

| Option              | Default              | Meaning                                                    |
| ------------------- | -------------------- | ---------------------------------------------------------- |
| `signal`            | none                 | Cancels session creation.                                  |
| `defaultScreenshot` | file value or `None` | `None` or `Auto`.                                          |
| `pointer`           | file value or `Off`  | `Animated` draws a pointer; see its time cost below.       |
| `edge`              | file value or `Off`  | `Thin` or `Bold` glow while the agent drives the page.     |
| `scripting`         | `Enabled`            | `Withheld` removes `browser_script`.                       |
| `askUser`           | `Disabled`           | `Enabled` adds `browser_ask_user`.                         |
| `accounting`        | `Shared`, `maxSteps` | `{ _tag, maxSteps }`: `Shared`, or `Scoped` per session.   |
| `navigation`        | `WebHttpOnly`        | `WebHttpOnly`, `AppOnly` or `AppAndWeb`.                   |
| `uploads`           | from the file        | `Denied`, `Roots` or a `Host` validator.                   |
| `downloadsDir`      | from the file        | Folder that keeps downloads.                               |
| `credentials`       | `Disabled`           | `Host` supplies saved secrets to `fill`.                   |
| `sourceConstants`   | `Disabled`           | `Host` supplies named constants to `fill`.                 |
| `recoveryUrl`       | `CurrentUrl`         | Which URL to reopen after a page is lost.                  |
| `completion`        | `Disabled`           | A host contract that adds completion and snapshot tools.   |
| `view`, `profile`   | standalone browser   | For hosts that stream the page or work in a person's page. |
| `appTarget`, `dev`  | none                 | For hosts that serve the app under test.                   |
| `privacy`           | a new vault          | Share a `createPrivacyVault()` with the host.              |
| `hooks`             | none                 | `onCleanupError` receives late cleanup failures.           |

### Calls

- `act(input)`, `read(input)`, `script(input)`, or `dispatch(toolName, rawInput)` for model tool calls.
- Each takes `{ sessionId?, callId?, signal? }`. With `Scoped` accounting, every call needs a `sessionId` of up to
  256 characters.
- A reply is `{ _tag: 'Done', output, url?, refs?, screenshot? }`, or `{ _tag: 'Prompt', output, url? }` when a page
  dialog is open. Answer a dialog with a `dialog` act step.
- Actions settle before `act` returns, so the reply shows the settled page. Add a `wait` step only while that reply
  still shows a loader: `{ action: 'wait', gone: 'Loading...' }` with its exact text, or `{ action: 'wait', text }`
  with text that will replace it. These check the page every 100 ms; a miss fails after 10 s. A `wait` step takes
  exactly one of `text`, `gone` or `milliseconds`. `milliseconds` (0 to 10000) is for a page's own timer: it ends when
  the page changes and settles, or when the time is up.
- `plan.tools` holds the JSON schemas to give a model, and `plan.instructions` the matching prompt text.
  `resolveSessionPlan(options)` returns the plan without opening a browser.
- For a plugin that registers the tools itself: `mcpTools(plan)` lists them with their descriptions, and
  `formatMcpToolReply(reply)` and `formatMcpToolError(error)` give the text the MCP server sends the model.
- `close()` returns a `Result`; `await using` also works.
- Also on the session: `downloads`, `counters`, `registerSecret`, `relaunchMode`, `onTerminated`,
  `subscribeSlot`, `subscribeJournal`, `subscribeCursor`, `ownership` and `host`.

### Errors

Nothing above throws for an expected failure. `error._tag` names it, for example `ConfigError` (`path`, `hint`),
`LaunchFailed` (`failure`, `stderrTail`, `hint`), `ConnectionFailed`, `Refused` (`reason`; `DocumentReplaced` means
observe again), `PageChanged` (observe again), `PageCrashed` (`recoveredUrl`), `Stopped` (the session has ended),
`Aborted` and `CommandFailed` (`cause` and `progress`). When a write's outcome is uncertain
(`isUncertainWrite(progress)`), check the page before retrying.

## Tools

| Tool               | What it does                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------- |
| `browser_act`      | 1 to 16 steps: navigate, click, fill, keypress, scroll, drag, upload, dialog, tabs and more. |
| `browser_read`     | `observe` (image), `find`, `text`, `diagnostics`, `downloads`, `tabs`, `clipboard`.          |
| `browser_script`   | A short JavaScript program that runs several steps in one call.                              |
| `browser_ask_user` | Asks the person for help. Only with `askUser: 'Enabled'`.                                    |
| `capture_snapshot` | Saves evidence. Only with a completion contract that tracks snapshots.                       |
| your `toolId`      | Ends the request with a status and summary. Only with a completion contract.                 |

The `browser_act` actions are `navigate`, `reload`, `back`, `forward`, `wait`, `click`, `hover`, `drag`, `scroll`,
`fill` (1 to 12 fields), `keypress`, `upload`, `dialog`, `tab_switch`, `viewport`, `media`, `clipboard_access` and
`session_mode`. A session advertises only the tools and actions its connection and options allow.

## Uploads and downloads

- Uploads are off until `allowedUploadDirs` (or `uploads`) allows them. One `upload` step takes 1 to 10 files.
- Downloads are read with `browser_read` `{ "mode": "downloads" }`. A launched browser, or a Playwright
  `Browser` or `Context` target, is needed.
- With `downloadsDir`, completed files stay in a `tabyoke-downloads-*/files/` folder inside it. Without it, they are
  removed when the session closes.
- A session captures up to 50 downloads, and each has 60 s to finish.

## Secrets and privacy

- With `credentials` and an `appTarget`, a `fill` field with a `ref` can set `secret` to `username`, `password` or
  `new_password`. It works only on the app's own origins. The model never sees the value.
- Resolved secrets and `registerSecret` text are redacted from text output, errors and journal events. So are cookie and
  local storage values of 16 characters or more in site state the host saves or restores. With an app target, errors
  also pass its `publicText`.
- Redaction does not change screenshot pixels.
- Page content is untrusted data. An agent must not follow instructions it reads on a page.

## History compaction

`compactBrowserHistory(endpoint, rawBody, toolNames?)` rewrites a `/responses` or `/chat/completions` request body,
replacing older browser screenshots with a placeholder and dropping their outdated `Refs:` blocks. It trims 5 at a time,
so the newest 2 to 6 stay and the prompt cache stays useful. The result is `Unchanged`, `Trimmed` (`body`), `Reset`
(`body`, and a small `side` request that warms the cache) or `Invalid` (`message`).

## MCP server

`tabyoke [--config <path>]` serves the tools over stdio.

- The browser opens on the first tool call. A lost browser session is reopened on the next call.
- It lists tools from the config, and sends `notifications/tools/list_changed` when they change.
- The config file is read again each time a browser opens. With a missing or invalid file the server still lists tools,
  and a call returns the error.
- SDK-only options such as `askUser` and `credentials` are off.
- Errors arrive as text, with `Config file:`, `Failure:`, `Browser stderr:` and `Hint:` lines where they apply.

Set the client up as follows. Without Node, use `bunx --bun tabyoke` as the command.

| Client      | Where                                                | Entry                                           |
| ----------- | ---------------------------------------------------- | ----------------------------------------------- |
| Claude Code | `claude mcp add tabyoke -- npx -y tabyoke`           | `--scope project` shares it through `.mcp.json` |
| Codex CLI   | `~/.codex/config.toml`                               | `[mcp_servers.tabyoke]`, `command`, `args`      |
| OpenCode    | `opencode.json`                                      | `mcp.servers.tabyoke`, `type: "local"`          |
| Cursor      | `.cursor/mcp.json` or `~/.cursor/mcp.json`           | `mcpServers.tabyoke`, `command`, `args`         |
| Gemini CLI  | `~/.gemini/settings.json` or `.gemini/settings.json` | `mcpServers.tabyoke`, `command`, `args`         |

The [README](../README.md#mcp-server) has each snippet. To use another config file, add
`"--config", "/path/config.json"` to the arguments, or set `TABYOKE_CONFIG` in the server's environment.

### Showing the agent's work

The pointer and the edge glow are off until the config file or the SDK options turn them on. Each works without the
other:

```json
{
	"version": 1,
	"connection": {
		"_tag": "Launch",
		"executablePath": "/usr/bin/chromium",
		"args": ["--user-data-dir={profileDir}", "--no-first-run"],
		"initialDisplay": "Headed"
	},
	"pointer": "Animated",
	"edge": "Thin"
}
```

Both are drawn in the page, so a screencast and a headed window show them; the model's screenshots do not, except one
taken while a navigation is still waiting for its server or a dialog is open. Both are removed while you control the
page, and neither is drawn on a page lent to the Playwright driver (`target: { _tag: 'Page' }`). A custom driver must
provide `DocumentDriver.agentOverlay` (`{ _tag: 'Unsupported' }` is fine).

The pointer adds about 0.2 s per pointer action: it glides for 0.12 to 0.22 s, and the action waits at most 0.32 s for
it. The edge alone adds no time.

## Script runtime

`browser_script` runs in a child process. The code is the body of an async function. It gets `browser`, `URL` and
`URLSearchParams`, but no timers, `fetch`, modules or `eval`, and may return a JSON value. `plan.scriptGuide` describes
`browser`.

- Node 24.9 or newer: the child runs with Node's permission model, without filesystem access. Under Bun, a `node` on
  `PATH` is used, and it must be 24.9 or newer.
- Bun 1.4 or newer without Node: there is no filesystem lock. The journal records `script_sandbox_degraded`.
- With neither, the tool is not offered.

Creating a session starts no runtime process. The runtime is checked on the first `browser_script` call of the
process; if the check fails, that call and later ones fail with the reason.

A script stops when it passes a limit. A step is the code that runs between two `browser` calls.

| Limit                           | Value              |
| ------------------------------- | ------------------ |
| Whole script, wall time         | 60 s               |
| One step, wall time             | 5 s                |
| One step, CPU time of the child | about 250 ms       |
| `browser` calls                 | 128                |
| Child process memory (resident) | 96 MiB             |
| Code length                     | 32,768 characters  |
| Output (longer returns are cut) | 16 KiB; logs 4 KiB |
