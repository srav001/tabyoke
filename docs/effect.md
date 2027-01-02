# Effect adapter

`tabyoke/effect` wraps a session in Effect v4. Install `effect` 4 next to the package.

## Create a session

```ts
import { Effect } from 'effect';
import { createSessionScoped } from 'tabyoke/effect';
import type { EffectSessionOptions } from 'tabyoke/effect';

const options: EffectSessionOptions = {
	source: { _tag: 'ConfigFile' },
	appTarget: { _tag: 'StaticWeb' },
	completion: { _tag: 'Disabled' },
	credentials: { _tag: 'Disabled' },
	sourceConstants: { _tag: 'Disabled' },
	uploads: { _tag: 'Denied' },
	recoveryUrl: { _tag: 'CurrentUrl' },
	hooks: {}
};

const program = Effect.scoped(
	Effect.gen(function* () {
		const session = yield* createSessionScoped(options);
		yield* session.act({ steps: [{ action: 'navigate', url: 'https://example.com' }] });
		return yield* session.read({ mode: 'text' });
	})
);
```

The eight fields above are required, so each host decision is visible. `uploads` replaces the config file's upload
settings: with `{ _tag: 'Denied' }`, the file's `allowedUploadDirs` has no effect. The other
[SDK options](usage.md#options) stay optional. There is no `signal`: interrupt the fiber instead.

`createSessionScoped` fails with the SDK's creation errors, such as `ConfigError`, `LaunchFailed` and
`ConnectionFailed`. `browserSessionLayer(options)` provides the same session as the `BrowserSessionService` service.

## Scope ownership

- The session belongs to the enclosing `Scope`. Closing the scope closes the browser session.
- `session.close(reason?)` closes it early. It is uninterruptible and joins the teardown.
- A cleanup failure during scope release is logged as a warning.

## Interruption

Interrupting a fiber aborts the `AbortSignal` of the call underneath, then waits until that call has settled. On
`host`, `take`, `closeHold`, `fenceIdle` and `answerPrompt` take no signal, so an interrupt only waits for them. A
session that finishes opening after the interrupt is closed. Late cleanup failures go to `hooks.onCleanupError`, or to
stderr without it.

## Session surface

| Member                              | Type                                                            |
| ----------------------------------- | --------------------------------------------------------------- |
| `dispatch`, `act`, `read`, `script` | `Effect<SessionReply, CallError>`, no `HostDefect`              |
| `relaunchMode(mode)`                | `Effect<SessionReply, CallError>`, no `HostDefect`              |
| `downloads(mode)`                   | `Effect<readonly DownloadView[], AbortedError>`                 |
| `counters`, `registerSecret(value)` | Effects that cannot fail                                        |
| `ownership`                         | `Effect<PublicOwnershipMetadata, StoppedError \| RefusedError>` |
| `close(reason?)`                    | `Effect<void, CleanupFailedError>`                              |
| `journal`                           | `Stream` of journal events                                      |
| `slots`, `cursor`                   | `Stream` of page state and pointer positions                    |
| `host`                              | `EffectHostControl`, for hosts that share control               |
| `plan`, `scriptRuntime`             | Plain values                                                    |

Calls are `dispatch(toolName, rawInput)`, `act(input)`, `read(input)`, `script(input)` and `relaunchMode(mode)`. Each
also takes an optional `{ sessionId?, callId? }` as its last argument.
`downloads` takes `{ _tag: 'ListAll' }` or `{ _tag: 'Single', downloadId }`.

- `journal` first replays up to 1024 recent events. It drops new events while 1024 wait to be read.
- `slots` starts with the current state. A slow reader gets only the latest; `cursor` keeps the latest 16.
- No stream ends on its own, not even after `close`. Run each in a fiber that a scope of yours interrupts.
- There is no `onTerminated`. `host.changes` reports the end of the session as `phase._tag: 'Stopped'`.

Failures are the same tagged errors as in the [SDK](usage.md#errors), on the Effect error channel. Each method's
channel names only the errors it can return, so `Effect.catchTags` can handle all of them.

A `HostDefectError` is never in the channel: when a driver or the app target host dies, the Effect dies with that
error, and its `cause` holds what was thrown. A `CommandFailedError` whose `cause` is a defect stays a failure, because
it carries the command's progress.

## Host services

Host callbacks can be Effects. They may use services from the context (`R`), which the session captures when it is
created.

| Option            | Effect form                                                             |
| ----------------- | ----------------------------------------------------------------------- |
| `source`          | `{ _tag: 'EffectDriver', declared, acquire }`, a scoped browser binding |
| `credentials`     | `{ _tag: 'EffectSecret', resolve }`                                     |
| `sourceConstants` | `{ _tag: 'EffectSource', resolve }`                                     |
| `uploads`         | `{ _tag: 'EffectUpload', validate, staging? }`                          |
| `recoveryUrl`     | `{ _tag: 'EffectRecovery', resolve }`                                   |

A `RefusedError` failure reaches the model as a refusal. A defect in one of these callbacks comes back as a typed
failure, with the defect in its `cause` chain. When the call underneath is cancelled, the callback is interrupted.

### App target

`appTarget: { _tag: 'Host', host }` takes an `EffectAppTargetHost`, for a host that serves the app under test:

- `currentAndChanges`: a `Stream` of target states. It must emit the current state first.
- `retarget(url, publicUrl, awaitTarget)`: moves the app target and returns `{ previous, target }`. Run
  `awaitTarget(spec)` to move the browser to the new target.
- `publicUrl(url)` and `publicText(text)`: map internal addresses to public ones.

### Completion contract

`completion: { _tag: 'Enabled', contract }` takes an `EffectCompletionContract`:

- `descriptor`: what a finished task must report. It has `toolId`, `statuses`, `observationRequiredStatuses`,
  `passingEvidenceStatuses`, `recordingSkippedStatuses`, `snapshots`, `summaryMaxLength` (1 to 12000), `account` and
  `unopened`, all required.
- `settlement`: `operationMs` and `retirementMs` budgets for host work, in whole milliseconds above 0.
- `evidenceIo`: `{ _tag: 'None' }`, or `Tracked` with `saveObservation` and `clearEvidence`.
- `prepareEvidence` and `publishEvidence`.
