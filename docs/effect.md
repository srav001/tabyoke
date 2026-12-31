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

The eight fields above are required, so each host decision is visible. They override the config file: with
`uploads: { _tag: 'Denied' }`, the file's `allowedUploadDirs` has no effect. All other
[SDK options](usage.md#options) except `signal` are optional.

`browserSessionLayer(options)` provides the same session as the `BrowserSessionService` service.

## Scope ownership

- The session belongs to the enclosing `Scope`. Closing the scope closes the browser session.
- `session.close(reason)` closes it early. It is uninterruptible and joins the teardown.
- A cleanup failure during scope release is logged as a warning.

## Interruption

Interrupting a fiber aborts the `AbortSignal` of the call underneath, then waits until that call has settled. A
session that finishes opening after the interrupt is closed. Late cleanup failures go to `hooks.onCleanupError`.

## Session surface

| Member                                    | Type                                               |
| ----------------------------------------- | -------------------------------------------------- |
| `dispatch`, `act`, `read`, `script`       | `Effect<SessionReply, CallError>`, no `HostDefect` |
| `relaunchMode(mode)`                      | `Effect<SessionReply, CallError>`, no `HostDefect` |
| `downloads(mode)`                         | `Effect<readonly DownloadView[], AbortedError>`    |
| `counters`, `ownership`, `registerSecret` | Effects                                            |
| `journal`                                 | `Stream` with a 1024-event buffer                  |
| `slots`, `cursor`                         | `Stream` of page state and pointer positions       |
| `host`                                    | `EffectHostControl`, for hosts that share control  |
| `plan`, `scriptRuntime`                   | Plain values                                       |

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
failure, with the defect in its `cause`.

### App target

`appTarget: { _tag: 'Host', host }` takes an `EffectAppTargetHost`, for a host that serves the app under test:

- `currentAndChanges`: a `Stream` of target states. It must emit the current state first.
- `retarget(url, publicUrl, awaitTarget)`: moves the app target.
- `publicUrl(url)` and `publicText(text)`: map internal addresses to public ones.

### Completion contract

`completion: { _tag: 'Enabled', contract }` takes an `EffectCompletionContract`:

- `descriptor`: what a finished task must report.
- `settlement`: `operationMs` and `retirementMs` budgets for host work.
- `evidenceIo`: `{ _tag: 'None' }`, or `Tracked` with `saveObservation` and `clearEvidence`.
- `prepareEvidence` and `publishEvidence`.
