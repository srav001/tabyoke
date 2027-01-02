# tabyoke

A fast, text-first browser for coding agents over the user's installed Chromium: an MCP server, a Promise SDK, and
Effect and Playwright adapters. Every name-derived string comes from `PKG_NAME` and `PKG_CONFIG_ENV` in
`src/core/constants.ts`. Page scripts are serialized, so their names (`Symbol.for('tabyoke.…')`, `<tabyoke-agent>`) are
literals; a test ties them to `PKG_NAME`.

## Docs (they ship inside `node_modules/tabyoke/docs/`)

- [`docs/usage.md`](docs/usage.md): config file, SDK, profiles, uploads, downloads, secrets, MCP setup.
- [`docs/effect.md`](docs/effect.md): the `./effect` adapter.
- [`docs/playwright.md`](docs/playwright.md): the `./playwright` adapter.
- [`docs/architecture.md`](docs/architecture.md): ownership, state machines, cancellation, drivers, errors.
- [`docs/benchmarks.md`](docs/benchmarks.md): how behaviour and speed are measured.

## Public entrypoints

| Import                    | Source                         | Provides                                        |
| ------------------------- | ------------------------------ | ----------------------------------------------- |
| `tabyoke`                 | `src/index.ts`                 | `createSession`, `resolveSessionPlan`, config   |
| `tabyoke/effect`          | `src/effect/index.ts`          | `createSessionScoped`, `browserSessionLayer`    |
| `tabyoke/playwright`      | `src/playwright/index.ts`      | `playwrightDriverSource`                        |
| `tabyoke/browser-sources` | `src/browser-sources/index.ts` | injected page-script sources                    |
| `tabyoke/skill`           | `skills/SKILL.md`              | agent skill, generated from `SKILL.template.md` |
| `tabyoke` command (`bin`) | `src/mcp/server.ts`            | MCP server over stdio                           |

## Hard invariants

1. Absence is normalized once, at an input boundary (SDK options, config file, decoded tool input, CDP payloads),
   into a tagged union. After that, no lifecycle, authority, ownership or available-operation decision tests
   `undefined`, `null`, `?.`, `??`, a boolean flag or a missing map entry. Optional output-data fields are fine.
2. Each lifecycle has one explicit state machine and one owner. Every write goes through the owner. Each operation
   has one way to do it.
3. `AbortSignal` is only a trigger. Every cancellation has an explicit physical stop and waits for it to settle.
4. Only `src/effect/` and `src/playwright/` import `effect` or `playwright-core`.
5. Privacy redaction and origin and ref fencing happen before text is clipped or leaves the core.

## Changes and verification

- Strict TypeScript. No `any`. `unknown` only at a real untrusted boundary, decoded once there.
- An `as` assertion (other than `as const`) needs a `SAFETY:` comment directly above it.
- Errors and results use `better-result@3.0.1`: `Result` values and `TaggedError`s.
- Comments are rare: one line with `PERF:`, `EDGE_CASE:` or `SAFETY:`, only for what the code cannot show (a browser or
  protocol quirk, a non-obvious performance choice). Prefer types that need no `as`. Delete dead code.
- Run `pnpm run validate` before calling a change done, and `pnpm conformance` for driver behaviour.
- Never hand-edit `dist/`, `src/generated/` or `skills/SKILL.md`. They are generated.
- Run `npm pack --dry-run` before a release and check the file list.
- Test browsers: only Playwright's Chromium builds, always with `--use-mock-keychain --password-store=basic`
  (`MOCK_KEYCHAIN_ARGS` in `src/core/launcher.ts`), so no test can prompt for the macOS keychain. Never launch a
  personal browser from a test.
