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

## Options

| Option         | Default        | Meaning                                                    |
| -------------- | -------------- | ---------------------------------------------------------- |
| `target`       | required       | `Browser`, `Context` or `Page` (below)                     |
| `cursorPacing` | `None`         | `Demo` or `Audit` pace the visible cursor                  |
| `uploads`      | `DataTransfer` | `LocalPath` when the browser can read this machine's files |

## Ownership

| Target                         | The session creates      | Closed with the session | Left alone               |
| ------------------------------ | ------------------------ | ----------------------- | ------------------------ |
| `{ _tag: 'Browser', browser }` | its own context and tabs | that context            | the browser, your pages  |
| `{ _tag: 'Context', context }` | its own tab              | that tab                | the context, your pages  |
| `{ _tag: 'Page', page }`       | nothing                  | nothing                 | the page and its context |

A `Browser` target also accepts `contextOptions`. You always close the browser yourself.

## What each target can do

| Capability                          | `Browser` | `Context` | `Page`                |
| ----------------------------------- | --------- | --------- | --------------------- |
| `browser_act` steps                 | yes       | yes       | none                  |
| `browser_read` modes                | all       | all       | `diagnostics`, `tabs` |
| `clipboard_access`                  | yes       | no        | no                    |
| Permission and storage writes       | yes       | no        | no                    |
| `session_mode` (headed or headless) | no        | no        | no                    |

A `Page` target is for looking at a page you own, not for driving it. The session installs no page scripts in it and
does not handle its dialogs, downloads, file choosers or popups. Cancelling a call does not stop its navigation.

Tools are advertised to match, so a model only sees what the target supports.
`playwrightCapabilities(kind, uploads)` returns the same information, and `requireInstrumentation` fails with
`UnsupportedCapability` for a document the session did not instrument.
