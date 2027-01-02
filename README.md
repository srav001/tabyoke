# tabyoke

A fast, text-first browser for coding agents. It drives the Chromium browser already installed on your machine and
answers mostly in text: page text, element refs and short reports, with screenshots only when asked or configured.
By default it speaks the Chrome DevTools Protocol directly; Playwright is optional. Use it as an MCP server, a
Promise SDK or an Effect service. It runs on Node 24.9 or newer and Bun 1.4 or newer.

## Install

```sh
npm install tabyoke
npm install playwright-core   # only for tabyoke/playwright
npm install effect@4          # only for tabyoke/effect
```

| Import                    | What it is                                  |
| ------------------------- | ------------------------------------------- |
| `tabyoke`                 | Promise SDK: sessions, config, errors       |
| `tabyoke/effect`          | Effect v4 adapter (needs `effect`)          |
| `tabyoke/playwright`      | Playwright driver (needs `playwright-core`) |
| `tabyoke/browser-sources` | The page scripts the harness injects        |
| `tabyoke/skill`           | Agent skill (`skills/SKILL.md`)             |
| `tabyoke` command         | MCP server over stdio                       |

## Configure

Create `~/.config/tabyoke/config.json` (on Windows, `%APPDATA%\tabyoke\config.json`). On macOS and Linux keep it
writable only by you (`chmod 600`):

```json
{
	"version": 1,
	"connection": {
		"_tag": "Launch",
		"executablePath": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"args": [
			"--user-data-dir={profileDir}",
			"--no-first-run",
			"--no-default-browser-check",
			"--use-mock-keychain",
			"--password-store=basic"
		]
	}
}
```

The browser starts headless with a temporary profile. See [`docs/usage.md`](docs/usage.md) for every option.

## MCP server

Claude Code:

```sh
claude mcp add tabyoke -- npx -y tabyoke
```

Codex CLI (`~/.codex/config.toml`):

```toml
[mcp_servers.tabyoke]
command = "npx"
args = ["-y", "tabyoke"]
```

OpenCode (`opencode.json`):

```json
{ "mcp": { "servers": { "tabyoke": { "type": "local", "command": ["npx", "-y", "tabyoke"] } } } }
```

Cursor (`.cursor/mcp.json`) and Gemini CLI (`~/.gemini/settings.json`):

```json
{ "mcpServers": { "tabyoke": { "command": "npx", "args": ["-y", "tabyoke"] } } }
```

## Promise SDK

```ts
import { createSession } from 'tabyoke';

const session = (await createSession()).unwrap(); // reads the config file
(await session.act({ steps: [{ action: 'navigate', url: 'https://example.com' }] })).unwrap();
const page = (await session.read({ mode: 'text' })).unwrap();
console.log(page.output);
await session.close();
```

Calls return a [`better-result`](https://www.npmjs.com/package/better-result) `Result` with a typed error.

## Effect

```ts
import { Effect } from 'effect';
import { createSessionScoped } from 'tabyoke/effect';
import type { EffectSessionOptions } from 'tabyoke/effect';

// `options` names each host decision; see docs/effect.md.
declare const options: EffectSessionOptions;

const program = Effect.scoped(
	Effect.gen(function* () {
		const session = yield* createSessionScoped(options);
		return yield* session.read({ mode: 'text' });
	})
);
console.log((await Effect.runPromise(program)).output);
```

## Docs

- [Usage](docs/usage.md), [Effect](docs/effect.md), [Playwright](docs/playwright.md)
- [Architecture](docs/architecture.md), [Benchmarks](docs/benchmarks.md)
- [`AGENTS.md`](AGENTS.md) for contributors and coding agents

## License

MIT. See [`LICENSE`](LICENSE).
