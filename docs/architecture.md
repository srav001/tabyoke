# Architecture

## Layers

| Folder                 | Role                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| `src/core/`            | Session and page control, launcher, scripts, commands, settle, refs, config, errors, privacy |
| `src/shared/`          | Read gate, network and download semantics shared by the drivers                              |
| `src/cdp/`             | Direct Chrome DevTools Protocol driver, and protocol logic both use                          |
| `src/playwright/`      | Playwright driver                                                                            |
| `src/session.ts`       | Composition root: `createSession` builds the core session                                    |
| `src/effect/`          | Effect adapter                                                                               |
| `src/mcp/`             | stdio MCP server                                                                             |
| `src/browser-sources/` | Public access to the page scripts                                                            |
| `src/generated/`       | Page scripts as strings, written by the build                                                |

Only `effect/` and `playwright/` import their optional packages.

## One tool call

1. The session's tool plan decodes the raw input into a typed command. Absent or malformed values are resolved here.
2. The session machine admits it, queues it or refuses it.
3. The command runner executes it against the current page through the driver: reads through the read gate, writes
   through the write gate.
4. After a write, settle waits for the page to become quiet.
5. The observation is collected and refs are published.
6. Text is redacted, clipped and returned.

## Ownership

Each piece of state has one owner, and others ask the owner to change it.

| State                                        | Owner                                |
| -------------------------------------------- | ------------------------------------ |
| Session phase, control, work, holds, dialogs | Session controller and its machine   |
| Published refs and observation history       | Ref machine                          |
| Current page, file chooser, downloads        | Page controller                      |
| Tabs                                         | Tab registry, shared by both drivers |
| Browser process and persistent profile       | Launcher and its profile lease       |
| Teardown steps                               | Cleanup stacks                       |
| Script runtime verification                  | Script runner                        |

A cleanup stack runs its steps in reverse order, runs all of them, and reports the failures together. It closes once.

## State machines

State is a tagged union changed by events.

| Machine         | States or parts                                                                                 |
| --------------- | ----------------------------------------------------------------------------------------------- |
| Session         | Phase (`Active`, `Closing`, `Stopped`), control authority, work, holds, remote surface          |
| Control         | `Person`, `Driving`, `Held`, `Manual`, `Moving`, `ResetFailed`, `Stopped`                       |
| Work            | `Idle`, `Running`, `Prompted`, `Draining`                                                       |
| Page slot       | `Starting`, `Ready`, `Recovering`, `Unavailable`, `Failed`, `Closed`                            |
| Refs            | `Empty`, `Sampling`, `Published`, `Stale`                                                       |
| Browser binding | `Starting`, `Live`, `Replacing`, `Terminated`                                                   |
| MCP server      | `Cold`, `Opening`, `CancellingAcquisition`, `Ready`, `RetiringLostSession`, `Closing`, `Closed` |

`src/core/session-machine.ts` holds the session machine. Its `transition(state, event)` is the only writer.

## Read gate

A read can be cancelled without leaving work behind (`src/shared/browser-semantics.ts`).

1. On abort, wait up to 2 s for the browser's reply.
2. If it is still pending and the read can be stopped by stopping navigation, do that and wait another 2 s.
3. Otherwise retire the document lease, and release a late result when it arrives.

A document read that succeeds is checked again: if the document changed meanwhile, it fails with `PageChanged`.

A navigation or frame removal can also end an evaluation before the driver has seen it. The driver boundary marks
that refusal with reason `DocumentReplaced`, and nothing else reads the browser's message. An abandoned read that ends
this way, or with `PageChanged`, is not reported.

## Write gate

Writes run one unit at a time (`src/core/control.ts`).

- A unit is prepared, authorized and only then submitted: the call is not cancelled, the session still allows it,
  and the target page is still the one that was checked.
- A cancelled call does not interrupt a submitted unit, except a page load, which it stops. The unit runs to its reply
  or its deadline (15 s, or 60 s for long operations). A takeover, turn end or close aborts it: input not yet sent is
  dropped and a page load is stopped.
- A failure records whether the write was `NotApplied`, `Applied` or `Uncertain`. Uncertain is the default.
- No new write starts until the previous one has settled.
- Progress (completed steps and the current unit) travels with the error. In `CommandFailed.progress.currentUnit`, a
  write that may have happened is `SubmittedUncertain`; `isUncertainWrite` tests for it.

## Settle

After a step, `src/core/settle.ts` waits for pending network requests to finish and then for the DOM to stay quiet.

- Clicks and fills get up to 3 s and navigations 6 s. While a navigation an action started is in flight, including
  a client redirect from the new page, the settle holds; each new document then gets the 6 s navigation budget. One
  settle is capped at 36 s: the 30 s navigation watchdog plus one navigation budget. The watchdog stops a page load
  that got no response in 30 s.
- The page counts the loads that watchdog stops. An act or script reply says when the count grew while it ran.
- The quiet window is 180 ms without requests and 150 ms without DOM changes. A click or fill that started no request
  or navigation needs less: 80 and 60 ms, or 40 and 40 ms for a step that another step follows and for a fill without
  submit.
- A fetch or XHR request stops counting after 2.5 s, so polling does not hold a reply.
- The in-page wait is cancelled explicitly. A wait that does not stop retires the document lease.
- Condition waits (`text`, `gone`) poll the page's rendered text every 100 ms for up to 10 s and then settle like any
  action; a condition that already held skips the settle. Timed waits (`milliseconds`, up to 10 s) end when the page
  changes and settles, or when the time is up. The deadline only ends polling: no read starts while a navigation is
  pending, and a read already held by a navigation or dialog answers rather than being aborted.
- A dialog ends a condition wait, and the page settles once the dialog is answered. A scan that is incomplete (no body,
  still parsing, or over the element limit) never counts as the text being gone.

## Refs

- A ref is an id such as `r3e7`: epoch 3, element 7.
- Refs are published only for the document they were sampled from, and only refs that were advertised resolve.
- The epoch is kept across samples of the same page and owner, so ids stay stable and replies can list only changes.
- A change of page or control makes published refs stale or empties them.
- A ref whose name or row text would be redacted is not published.

## Injected scripts

`src/core/page-functions.ts`, `activation.ts` and `renderer-input.ts` are written as page code and type-checked
against the DOM. `scripts/build-inject.mjs` turns them into strings in `src/generated/`. Each driver installs them in
the documents of the tabs it owns, guarded so that a second install is a no-op and a half-finished one is an error.

## Pointer and edge glow

The `pointer` and `edge` options draw an overlay into the page; with both off nothing is sent. One page function,
`agentOverlay` in `renderer-input.ts`, owns the `<tabyoke-agent>` host, which takes no input, which page scans skip, and
which is raised into the top layer so that an open dialog does not cover it. The host is the last child of `<body>`,
added once the page is parsed, because React 18 rebuilds a hydrated page over an extra node anywhere else; a page still
parsing after 2 s is drawn on at a later operation. Turbo and htmx swap `<body>` within one document, so an observer in
the page puts a dropped host back, once per task. Each tab's input owner draws the pointer: before a click, hover or
drag, and before a fill or upload writes, it glides there (120 to 220 ms, waiting at most 100 ms longer, in place of the
pacing pause). The page controller alone shows and removes the overlay: on each new document while the agent drives, off
while a person does, and off the previous tab when the selection moves. A draw that reports a failure may still have
reached the page, so it is sent again and still removed. A close waits up to 500 ms for the removal. A screenshot
conceals the overlay first and waits at most 150 ms for the page to answer, because a dialog or a pending navigation
holds that reply; a screenshot taken then can show the overlay. Nothing is drawn on a page lent to the Playwright
driver.

## Cancellation

An `AbortSignal` only says that someone wants to stop. The code that started the work stops it physically and waits.

| Work            | Physical stop                                                |
| --------------- | ------------------------------------------------------------ |
| Navigation      | `Page.stopLoading`                                           |
| Screencast      | `Page.stopScreencast`                                        |
| In-page wait    | An explicit cancel message to the page                       |
| Read            | The read gate (above)                                        |
| Submitted write | Not interrupted, except a page load; bounded by its deadline |
| Browser process | Process-group kill (`taskkill` on Windows)                   |

A launched browser with a persistent profile is sent `Browser.close`, which saves its cookies, and gets 3 s to exit; one
still running is killed and journaled as `browser_graceful_exit_missed` with the close's reply (`TimedOut`: it never
answered, so recent cookies may be lost). One with a temporary profile is killed at once: its profile is deleted anyway.

## Drivers

`src/core/driver.ts` defines the contract. A driver declares its capabilities, and the tool plan offers only what
they cover.

|                | Direct CDP (default)                      | Playwright                      |
| -------------- | ----------------------------------------- | ------------------------------- |
| Browser        | Launched by the harness, or attached to   | Supplied by the host            |
| Transport      | Pipe for launched, WebSocket for attached | Playwright's CDP sessions       |
| `session_mode` | Launched with a persistent profile        | No                              |
| Downloads      | Launched only                             | `Browser` and `Context` targets |

Both share tab, input, read and mutation logic from `src/cdp/`.

## Scripts

`browser_script` runs model code in a separate child process. The child can only ask the parent for operations in the
session's allowance, and each one goes through the same gates as a tool call. A script is bounded by wall time (60 s),
CPU time, resident memory (96 MiB) and call count (128). The CPU limit (250 ms per synchronous step) counts the child's
own CPU time, sampled with its memory, so a busy machine does not use it up; a step with no call or result ends after
5 s of wall time.

The runtime for that child is chosen without starting a process, and verified once per process by the first
`browser_script` call.

## Startup

An MCP server that has only listed its tools holds the protocol, the tool schemas and the config reader. The browser
engine is imported on the first `tools/call`.

## Errors

Expected failures are `TaggedError` values in `Result`s (`src/core/errors.ts`), never exceptions.

- `CommandFailed` wraps a cause with the progress made and any cleanup failure.
- `CleanupFailed` lists each step that failed.
- `HostDefect` reports an unexpected throw or rejection from code that should have returned a `Result`.
- One projection (the privacy vault, then the app target's `publicText`) rewrites an error's message, stack and
  cause chain into a frozen copy. An error is projected when long-lived state stores it, and every `Result` from the
  session and `host`, and every `onCleanupError` report, passes the projection again.

## Privacy

The privacy vault (`src/core/privacy.ts`) keeps each secret in the forms it can appear in: raw, JSON-escaped,
log-escaped, URL-encoded and whitespace-collapsed. Redaction runs before clipping, so a clipped string cannot expose
part of a secret. Journal events pass through the same vault.
