# commander integration

`@getargvio/commander` wires automatic telemetry capture into a
[commander](https://github.com/tj/commander.js) command tree.

## The one-liner

```ts
import { Command } from 'commander'
import { instrument } from '@getargvio/commander'

const program = new Command()
program.name('mycli').version('1.4.0')
// ... add commands as usual ...

const { client } = instrument(program, process.env.MYCLI_ARGVIO_KEY ?? '', '1.4.0')

await program.parseAsync()
await client.shutdown(3000)
```

`instrument` builds a `Client` using `program.name()` (set via
`.name()`) and the `cliVersion` you pass, and calls `instrumentCommander`
to wire up capture. `ClientOptions` and `CommanderHookOptions` pass
through as the 4th/5th arguments if you need to configure either.

If you already construct your `Client` some other way, call
`instrumentCommander(program, client, hookOptions)` directly instead of
`instrument`.

## Why this isn't just `preAction`/`postAction`

This is worth understanding before you customize anything.

Commander's `postAction` hook does **not** run when an action handler
throws or its returned promise rejects — verified directly against
commander's source
(`Command.js`'s `_chainOrCall`/`_chainOrCallHooks` flow): the promise
chain that runs `preAction` → the action handler → `postAction` simply
short-circuits on rejection, skipping `postAction` entirely. A
`postAction`-only integration would silently miss every failing
command.

So `instrumentCommander` uses different extension points for different
concerns:

| Capture                    | Extension point                  | Fires when                                                    |
| -------------------------- | -------------------------------- | ------------------------------------------------------------- |
| Command path, option names | `program.hook('preAction', ...)` | Every resolved action command, reliably (unlike `postAction`) |
| Exit code, latency, errors | wrapping `program.parseAsync`    | The whole parse+dispatch settles, success or failure          |
| Help usage                 | wrapping `program.outputHelp`    | `--help`/`-h`, or an explicit `.help()` call                  |

### `exitOverride()` is required

`instrumentCommander` calls `program.exitOverride()`. Without it,
commander calls `process.exit()` itself on `--help`, `--version`, or a
command failure — before this package's wrapped `parseAsync` ever gets
a chance to run. After instrumenting, **your own code owns the real
process exit**: await `parseAsync()` and decide the exit code yourself
based on whether it resolved or rejected.

### Unknown commands

When commander raises its `commander.unknownCommand` error, the integration
reports the attempt with `Client.recordUnknownCommand` instead of recording a
failed command and an error. The error is rethrown unchanged, so your CLI
prints the same message and exits with the same code as before.

What is sent is the fact of the attempt and, at `Tier.Basic`+, the nearest
_registered_ command as a dotted name (`deploy.push`), never the typed text:
the operand commander could not match is only used to find the closest
command among the visible siblings at that point in the tree (names and
aliases, hidden commands excluded), within a small edit distance. This does
not depend on commander's own `showSuggestionAfterError`. See
`packages/core/docs/consent.md` for the tiers.

Like every error this integration sees, it needs `exitOverride()` to reach a
command: `instrumentCommander` calls it on the program, but commander copies
that setting to a subcommand only when the subcommand is created afterwards.
Call `instrument` before defining your subcommands, or call `.exitOverride()`
on the ones that exist already, or an unknown command below them exits
before it can be reported.

### `--help`/`--version` are not errors

With `exitOverride()` set, commander doesn't call `process.exit()` for
`--help`/`--version` — it throws a `CommanderError` with `exitCode: 0`
instead (verified against commander's own source). `instrumentCommander`
checks for exactly this shape (`err instanceof CommanderError &&
err.exitCode === 0`) and records exit code `0`, never `recordError`, for
those cases — only a `CommanderError` with a _nonzero_ `exitCode`, or a
plain thrown/rejected `Error` from your own action handler, counts as a
real failure.

### Option names, not values

`optionNames` uses `Command#getOptionValueSource(key) === 'cli'`
to find options the user actually passed on the command line (as
opposed to defaults, env-sourced, or config-sourced values). It only
ever extracts option _names_, never values.

The options of the command and of its parents that were left at their default
are reported too, on the command span and by name only. Hidden options,
`--help` and `--version` are left out, and an option set from the environment
or a config file is in neither list.

## Options

```ts
instrumentCommander(program, client, {
  classify: (err) => (err.message.includes('ECONNREFUSED') ? 'network' : 'unknown'),
  captureHelp: true,
  captureInvocation: true,
})
```

- **`classify(err)`** — maps a caught error to an `ErrorCategory`, or
  to `{ category, reason }` to also report a fixed-vocabulary reason
  (sent at `Tier.Basic`+ as `cli.error.reason`). The reason must be an
  identifier you chose in code (`^[a-z0-9][a-z0-9._-]*$`, at most 64
  bytes), never error text or user input; one that doesn't match is
  dropped. Without it, every error is recorded as `ErrorCategory.Unknown`
  with no reason. This package deliberately doesn't try to guess either
  from an error's message or type; only your own error handling knows
  which of your errors are user mistakes vs. network failures vs.
  internal bugs.
- **`outcome({ commandPath, exitCode, error })`** decides whether a run failed,
  for a CLI whose non-zero exit codes are not all failures (a scanner that
  found something). Return `CommandOutcome.Success`, `CommandOutcome.Failure`,
  or `undefined` to leave it to the verdicts, then the exit code. A success
  records no error; the exit code is reported either way. Most commands need no
  function: see [Verdicts and exit codes](#verdicts-and-exit-codes).
- **`exitCode({ commandPath, error })`** gives the exit code of a thrown error.
- **`commandEnd(commandPath)`** runs right before a command is recorded.
- **`captureHelp: false`** — skip the `outputHelp` wrapping, if you have
  your own help instrumentation you don't want touched.
- **`captureInvocation: false`** — skip the `preAction` hook, if you
  want to call `client.recordCommandInvocation` yourself.

## Verdicts and exit codes

A scanner or a linter also exits non-zero when it works. Mark the exit codes
that state a result, or throw a `VerdictError` (or an error whose `cause` is
one):

```ts
import { VerdictError } from '@getargvio/argvio'
import { markVerdict } from '@getargvio/commander'

markVerdict(scanCommand, 1) // returning with process.exitCode = 1 is a success

throw new VerdictError('the token does not match')
```

A thrown error is recorded with exit code 1. A CLI that exits with another one
for some errors says which with `exitCode`; it still exits by itself:

```ts
instrumentCommander(program, client, {
  exitCode: ({ error }) => (error instanceof UnreachableError ? 2 : 1),
})
```

A command that returns normally is recorded with `process.exitCode`, if the run
set it, and 0 otherwise. A non-zero one is a failure unless it is a verdict.

When a step is only complete once the command is over, such as a check run on
several targets, record it from `commandEnd`, which runs right before the
command is recorded, however it ends:

```ts
instrumentCommander(program, client, {
  commandEnd: () => {
    for (const step of gathered.splice(0)) client.recordStep(step)
  },
})
```

An action that runs another command with `parseAsync`, on the program or on
that command, is recorded once, as the command it ran.

## Worked example

```ts
import { Command } from 'commander'
import { instrument } from '@getargvio/commander'
import { ErrorCategory } from '@getargvio/argvio'

function classifyDeployError(err: Error) {
  return err.message.includes('invalid deploy configuration')
    ? { category: ErrorCategory.Validation, reason: 'invalid-deploy-config' }
    : ErrorCategory.Unknown
}

async function main() {
  const program = new Command()
  program.name('mycli')

  program
    .command('deploy')
    .option('--dry-run', 'simulate without applying')
    .action(async (opts) => {
      await runDeploy(opts)
    })

  program.command('status').action(async () => {
    await runStatus()
  })

  const { client } = instrument(
    program,
    process.env.MYCLI_ARGVIO_KEY ?? '',
    '2.0.0',
    {},
    {
      classify: classifyDeployError,
    },
  )

  client.recordSessionStart()

  let exitCode = 0
  try {
    await program.parseAsync()
  } catch {
    exitCode = 1
  }

  client.recordSessionEnd()
  await client.shutdown(3000)
  process.exit(exitCode)
}

main()
```

`deploy`'s `--dry-run` flag, if set, is captured by name only
(`recordCommandInvocation`'s option list will include `"dry-run"`) —
never its value.

## Long-running commands

List the commands that run until stopped (`serve`, a daemon, a watcher) in
`services`, by their path below the program (`'serve'`, `'db watch'`):

```ts
instrumentCommander(program, client, {
  services: ['serve'],
  serviceOptions: { heartbeatIntervalMs: 5 * 60_000 },
})
```

Such a command is reported as a service run (`client.startService`) instead
of a command: the run starts right before it runs and stops when
`parseAsync` settles.

| The command                                                                                             | Stop reason | Error recorded           |
| ------------------------------------------------------------------------------------------------------- | ----------- | ------------------------ |
| resolves                                                                                                | `shutdown`  | no                       |
| rejects with an `AbortError` (how a server usually ends on SIGTERM when it listens on an `AbortSignal`) | `shutdown`  | no                       |
| rejects with another error                                                                              | `error`     | yes, classified as usual |

No command span or completed event is sent for it; the invocation event
still is. The run is available as `client.service` while it lasts.
