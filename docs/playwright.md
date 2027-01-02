# Playwright adapter

`tabyoke/playwright` runs a session on a browser you already drive with `playwright-core` (1.50 or newer).
Without it, the harness uses its own direct CDP driver.

```ts
import { chromium } from 'playwright-core';
import { createSession } from 'tabyoke';
import { playwrightDriverSource } from 'tabyoke/playwright';

const browser = await chromium.launch();
const source = playwrightDriverSource({ target: { _tag: 'Browser', browser } });
const session = (await createSession({ source })).unwrap();
// ...
await session.close();
await browser.close();
```

Only Chromium is supported. Other browsers fail with `UnsupportedCapability`.

A driver source reads no config file. Pass `uploads`, `downloadsDir` and the other options to `createSession`.
Uploads are off until you pass the session's `uploads`.

## Options

| Option         | Default        | Meaning                                                    |
| -------------- | -------------- | ---------------------------------------------------------- |
| `target`       | required       | `Browser`, `Context` or `Page` (below)                     |
| `cursorPacing` | `None`         | `Demo` or `Audit` slow pointer actions for a watcher       |
| `uploads`      | `DataTransfer` | `LocalPath` when the browser can read this machine's files |

With no drawn pointer, `Demo` waits 0.12 to 0.22 s for each pointer move and `Audit` waits 50 ms at each click.
Neither draws a pointer; the session's `pointer: 'Animated'` does.

## Ownership

| Target                         | The session creates      | Closed with the session | Left alone               |
| ------------------------------ | ------------------------ | ----------------------- | ------------------------ |
| `{ _tag: 'Browser', browser }` | its own context and tabs | that context            | the browser, your pages  |
| `{ _tag: 'Context', context }` | its own tabs             | those tabs              | the context, your pages  |
| `{ _tag: 'Page', page }`       | nothing                  | nothing                 | the page and its context |

A `Browser` target also accepts `contextOptions`; its viewport is 1440 × 900 unless they set one. You always close the
browser yourself. The session ends when you close its browser or context, or the page of a `Page` target.

## What each target can do

| Capability                          | `Browser` | `Context` | `Page`                |
| ----------------------------------- | --------- | --------- | --------------------- |
| `browser_act` steps                 | yes       | yes       | none                  |
| `browser_read` modes                | all       | all       | `diagnostics`, `tabs` |
| `clipboard_access`                  | yes       | no        | no                    |
| Permission and storage writes       | yes       | no        | no                    |
| `browser_script`                    | yes       | yes       | no                    |
| `session_mode` (headed or headless) | no        | no        | no                    |

A `Page` target is for looking at a page you own, not for driving it. The session installs no page scripts in it, draws
no pointer or edge glow on it, and does not handle its dialogs, downloads, file choosers or popups. Cancelling a call
does not stop a navigation of that page.

Tools are advertised to match, so a model only sees what the target supports.
`playwrightCapabilities(kind, uploads)` returns what a target declares, without a browser.
`requireInstrumentation(mode)` returns an `UnsupportedCapability` error for `{ _tag: 'BorrowedDocument' }` and success
for `{ _tag: 'OwnedDocument' }`.
