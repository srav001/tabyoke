# OpenCode end-to-end harness

OpenCode 2.6.6 runs `gpt-6-luna` (medium reasoning) and the model browses with this package's `browser_act`,
`browser_read` and `browser_script`, registered by `.opencode/plugins/browser.ts` over the TypeScript SDK.

## Run

Needs: OpenCode at `~/.opencode/bin/opencode` (or `OPENCODE_BIN`), `node` on `PATH`, an installed Playwright headless
shell (or `BW_CHROMIUM_PATH`), and `OPENAI_API_KEY` in `tmp/secrets/opencode.env` (git-ignored with `tmp/`; Bun never auto-loads that name, and the runner passes only this one variable to OpenCode). The calls are billed to that key.

```sh
node tests/opencode/run.mjs read     # open the fixture app, read a value
node tests/opencode/run.mjs form     # fill and submit a form
node tests/opencode/run.mjs script   # one browser_script call over three pages
node tests/opencode/run.mjs all
node tests/opencode/run.mjs all --driver cdp  # direct CDP instead of Playwright (the default)
node tests/opencode/run.mjs all --surface mcp # the package's MCP server instead of the plugin (CDP only)
tsrs -p tests/opencode/tsconfig.json # type check the plugin
```

Each run starts `tests/conformance/fixture-server.mjs` on free ports and writes
`tmp/opencode/<scenario>-<surface>-<timestamp>.json`: pass/fail per check, tool calls, wall seconds, tokens, cost, the
server's event log and the full OpenCode event stream. The exit code is 0 only if every check passes.

The runner is isolated: `--standalone` server, private `XDG_*` directories under `tmp/opencode/home`, only `PATH`,
`HOME`, `TMPDIR` and `OPENAI_API_KEY` inherited. The config denies every tool except the three browser tools, so the
model has no shell or file access.

## Layout

| File                                  | Role                                                             |
| ------------------------------------- | ---------------------------------------------------------------- |
| `.opencode/opencode.json`             | permissions, snapshots off                                       |
| `.opencode/plugins/browser.ts`        | the plugin                                                       |
| `.opencode/plugins/browser-effect.ts` | Effect plugin over `tabyoke/effect`, disabled in `opencode.json` |
| `browser-effect.test.ts`              | drives the Effect plugin's tools without a model                 |
| `run.mjs`, `scenarios.mjs`            | runner; prompts and their checks                                 |

`opencode.json` names the Effect plugin by its id, `${PKG_NAME}.browser-effect`; rename it there when `PKG_NAME`
changes. The Effect plugin shares one browser session across OpenCode sessions; the Promise plugin opens one per
session.

## MCP surface (`--surface mcp`)

The same three scenarios through the package's MCP server, with no plugin loaded. Each `mcp` run:

- writes `tmp/opencode/mcp/opencode.json` (OpenCode config dir, no plugin) and `tmp/opencode/mcp/bw-config.json`
  (`connection` = the same headless-shell `Launch` as the plugin's `--driver cdp` backend). The config is generated
  rather than checked in because it holds absolute paths for this machine.
- registers one local server `bw` under `mcp.servers`: `[process.execPath, src/mcp/server.ts, --config, <bw-config>]`,
  with `codemode: false`. Node 26 strips the TypeScript types, so the server runs from source.
- allows only `bw_browser_act`, `bw_browser_read` and `bw_browser_script`; every other tool is denied.
- counts `bw_browser_*` calls under the plugin's names (`browser_act`, ...) so the checks are shared.
- takes `--driver cdp` only: `--surface mcp --driver playwright` is a usage error (exit 2).

Isolation is unchanged: `--standalone`, the private `XDG_*` directories, `OPENAI_API_KEY` passed only to OpenCode and
not in the server's `environment`. Tool-call names in results are the plugin's names, and `surface` is recorded in the
result JSON. The MCP server's `instructions` are sent in its `initialize` response; whether OpenCode puts them in the
prompt was not verified (see the report for the `browser_script` difference).

## The plugin

- Loads `src/**` TypeScript directly (OpenCode embeds Bun 1.4.4, so no build step).
- With Playwright, launches one headless Chromium when the plugin loads: the tool schemas come from the tool plan, which needs the
  driver source. One `BrowserSession` (own browser context) per OpenCode session is created on its first tool call.
- A session closes on `session.deleted`; everything closes in the plugin's unload cleanup (runs when a standalone
  server exits).
- Adds the plan's `instructions` to the system prompt with the `context` session hook.
- A text reply is `output` plus `refs`; a screenshot is a JPEG file part; a package error is thrown, so the model sees
  its message.
- `browser_script` runs under `node` 24.9+ when one is on `PATH`. Without it the OpenCode binary runs itself as the
  `bun` CLI (`BUN_BE_BUN=1`, embedded Bun 1.4.4), with no filesystem permission lock.

## OpenCode 2.6.6 facts used here

| Fact                                                                                                                                                     | Source                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Plugin is `{ id, setup(ctx) }`; `setup` may return a cleanup; `Plugin.define` returns its argument                                                       | <https://opencode.ai/docs/build/plugins/server/>, `@opencode/plugin@2.6.6` `dist/promise/plugin.js` |
| V2 package is `@opencode/plugin`; `@opencode-ai/plugin` with `tool()` is the V1 API                                                                      | <https://opencode.ai/docs/build/plugins/>, npm                                                      |
| `.opencode/plugins/*.ts` loads automatically                                                                                                             | <https://opencode.ai/docs/plugins/>                                                                 |
| Tools: `ctx.tool.transform(editor => editor.add(...))` with a JSON Schema `input`; `codemode: false` lists them directly instead of behind `execute`     | server plugin docs, <https://opencode.ai/docs/tools/>                                               |
| A thrown `Error` becomes a tool error with the same message                                                                                              | `@opencode/plugin` `dist/promise/adapter.js`                                                        |
| Events: `ctx.event.subscribe()` yields `{ type, data }`, including `session.deleted`                                                                     | server plugin docs, `@opencode/schema` `session-event.js`                                           |
| `permissions` rules; the last match wins                                                                                                                 | <https://opencode.ai/docs/permissions/>                                                             |
| `openai/gpt-6-luna` is in the built-in catalog with variants including `medium`; `#medium` selects it                                                    | `opencode models`, `ctx.model.list()`, <https://opencode.ai/docs/models/>                           |
| A model outside the catalog is declared under `providers.openai.models.<id>`; effort under its `settings.reasoningEffort` (not needed here)              | models docs                                                                                         |
| `AGENTS.md` files up to the home directory join the prompt                                                                                               | <https://opencode.ai/docs/instructions/>                                                            |
| `OPENCODE_DISABLE_PROJECT_CONFIG=1` skips `AGENTS.md` and also project config and plugins, so the runner loads `.opencode` through `OPENCODE_CONFIG_DIR` | observed                                                                                            |

For a manual session, with `OPENAI_API_KEY` exported, `opencode --standalone` inside this directory loads the same config and plugin, but also the
repo's `AGENTS.md` and your global config.
