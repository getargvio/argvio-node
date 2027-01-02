# yargs integration

`@getargvio/yargs` wires automatic telemetry capture into a
[yargs](https://github.com/yargs/yargs) command tree. This document
covers what it captures automatically, what it deliberately doesn't,
and a worked example.

## The one-liner

```ts
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { instrument } from '@getargvio/yargs'

const y = yargs(hideBin(process.argv)).scriptName('mycli')
// ... add commands as usual ...

const { client } = instrument(y, process.env.MYCLI_ARGVIO_KEY ?? '', 'mycli', '1.4.0')

const argv = await y.parseAsync()
await client.shutdown(3000)
```

`instrument` builds a `Client` from the `apiKey`/`cliName`/`cliVersion`
you pass — yargs has no built-in fields to read them from
automatically — and calls `instrumentYargs` to wire up capture.
`ClientOptions` and `YargsHookOptions` pass through as the 5th/6th
arguments if you need to configure either.

If you already construct your `Client` some other way, call
`instrumentYargs(yargsInstance, client, hookOptions)` directly instead
of `instrument`.

## Why this instruments at the whole-invocation level

yargs has no public, reassignable list of individual command handlers
to wrap directly. So this package uses the extension points yargs
_does_ expose, at the whole-invocation level instead of per-command:

| Capture                    | Extension point                               | Fires when                                           |
| -------------------------- | --------------------------------------------- | ---------------------------------------------------- |
| Command path, flag names   | `middleware(fn, applyBeforeValidation: true)` | Command resolved and args parsed, before validation  |
| Exit code, latency, errors | wrapping `parseAsync()`                       | The whole parse+dispatch settles, success or failure |
| Help usage                 | best-effort raw-argv scan before parsing      | `--help`/`-h` present in the raw args                |

### `exitProcess(false)` is required

`instrumentYargs` calls `yargsInstance.exitProcess(false)`. With the
default `exitProcess(true)`, yargs calls `process.exit()` itself on
`--help` or a validation/handler failure — before this package's
wrapped `parseAsync()` or `.fail()` ever get a chance to run. After
instrumenting, **your own code owns the real process exit**: await
`parseAsync()` and call `process.exit()` yourself based on whether it
resolved or rejected, so you capture the _real_ OS exit code.

### `.fail()` is not what you'd expect

yargs only ever routes a failure through `.fail(fn)` for validation
errors and _rejected_ async command handlers — a handler that **throws
synchronously** bypasses `.fail()` entirely and propagates straight out
of `parse()`/`parseAsync()` as a synchronous throw. Verified against
yargs' own source (`command.js`'s `maybeAsyncResult` wrapping). So
`instrumentYargs` does not record anything inside `.fail()` itself
(that would double-count the async-rejection case and miss the
synchronous-throw case); instead, **all** error/exit-code/latency
recording happens uniformly in the wrapped `parseAsync`'s `catch`,
which normalizes both failure modes (a `try`/`catch` around the call
converts a synchronous throw into the same rejected-promise shape as an
async rejection). `.fail()`'s only remaining jobs are:

1. Converting a validation failure into an actual thrown error — without
   this, `exitProcess(false)` makes yargs' default fail behavior
   silently swallow the failure, and `parseAsync()` would resolve as if
   nothing went wrong.
2. Letting you plug in `onFail` for your own failure UX. Note that for
   the async-rejection case specifically, yargs calls `.fail()` purely
   as a side effect and swallows anything it throws — `onFail` cannot
   change whether the original rejection propagates in that case.

`instrumentYargs` cannot chain with a `.fail()` handler you already
installed, the way it can compose with `middleware` — yargs has no
getter for a previously registered fail function. If you have your own
`.fail()` logic, pass it as `onFail` instead of calling `.fail()`
yourself.

### Unknown commands

yargs only fails on a command it does not know when you ask it to:
`strictCommands()` fails with `Unknown command: x`, and `recommendCommands()`
fails with `Did you mean y?` when it has a close match. (`strict()` alone
reports `Unknown argument: x`, which cannot be told apart from an unknown
option, so it is not reported; add `strictCommands()`.) Without either, yargs
carries on and there is nothing to report.

When the `.fail()` handler this package installs sees one of those two
failures, it reports the attempt with `Client.recordUnknownCommand` instead of
recording a failed command and an error, then continues as before: your
`onFail`, or print-and-rethrow, so the message and exit code are unchanged.
The message is only matched against, never read: it holds what the user
typed. Those are yargs' default English texts, so under another `locale()` the
attempt is not reported.

What is sent is the fact of the attempt and, at `Tier.Basic`+, the nearest
_registered_ command as a dotted name (`deploy.push`), never the typed text:
the first word yargs could not match is only used to find the closest command
among those registered where yargs gave up (names and aliases, hidden commands
and the default command excluded), within a small edit distance. yargs builds
a subcommand's own commands only when it runs, so these are the siblings of
the unknown command, not the whole tree. The registered commands are read from
yargs' `getInternalMethods()`, which is not public API: if a yargs version
drops it, the attempt is still reported, without a suggestion. A flag placed
before the command can make the wrong word the one that is compared, which at
worst loses the suggestion. See `packages/core/docs/consent.md` for the tiers.

The command path of an invocation is built from the commands yargs matched,
not from every word it parsed, so a word that is no command (a mistyped
command, or an extra argument) never becomes part of a command name.

### Help capture is best-effort

yargs handles `--help`/`-h` internally before middleware, `.fail()`, or
any command handler ever runs. This
package scans the raw argument array for configured help flags
(`helpFlags`, defaulting to `['--help', '-h']`) _before_ calling the
real parse, and derives a best-effort command path by taking the
leading non-flag tokens. If you've renamed the help flag via
`.help('some-other-name')`, pass `helpFlags: ['--some-other-name']`.

### Flag names, not values

`extractFlagNames` only ever extracts flag _names_ from the raw argv
tokens (`--flag`, `--flag=value`, `-f` → `"flag"`/`"f"`) — never values.
Combined short flags (`-abc`) are captured as a single name rather than
three; this is a deliberate simplicity trade-off for a regex-based
best-effort extraction, not a security boundary being loosened (there
is still no code path anywhere in `@getargvio/argvio` that accepts flag
_values_).

The options the command accepts that were not on the command line are reported
too, on the command span and by name only, without hidden and deprecated ones,
`--help` and `--version`. yargs doesn't say where a value came from, so an
option set by `.env()` or `.config()` counts as left at its default.

## Options

```ts
instrumentYargs(yargsInstance, client, {
  classify: (err) => (err.message.includes('ECONNREFUSED') ? 'network' : 'unknown'),
  captureHelp: true,
  captureInvocation: true,
  helpFlags: ['--help', '-h'],
  onFail: (msg, err, yi) => {
    /* your own failure UX */
  },
})
```

`outcome({ commandPath, exitCode, error })` — decides whether a run failed,
for a CLI whose non-zero exit codes are not all failures (a scanner that
found something). Return `CommandOutcome.Success`, `CommandOutcome.Failure`,
or `undefined` to leave it to the verdicts, then the exit code. A success
records no error; the exit code is reported either way. Most commands need no
function: see [Verdicts and exit codes](#verdicts-and-exit-codes).

`exitCode({ commandPath, error })` — gives the exit code of a thrown error.

`commandEnd(commandPath)` — runs right before a command is recorded.

`classify(err)` — maps a caught error to an `ErrorCategory`, or
to `{ category, reason }` to also report a fixed-vocabulary reason
(sent at `Tier.Basic`+ as `cli.error.reason`). The reason must be an
identifier you chose in code (`^[a-z0-9][a-z0-9._-]*$`, at most 64
bytes), never error text or user input; one that doesn't match is
dropped. Without it, every error is recorded as `ErrorCategory.Unknown`
with no reason. This package deliberately doesn't try to guess either
from an error's message or type; only your own error handling knows
which of your errors are user mistakes vs. network failures vs.
internal bugs.

## Verdicts and exit codes

A scanner or a linter also exits non-zero when it works. List the exit codes
that state a result by command path (`''` for the default command), or throw a
`VerdictError` (or an error whose `cause` is one):

```ts
import { VerdictError } from '@getargvio/argvio'

instrumentYargs(yargsInstance, client, {
  verdicts: { scan: [1] }, // returning with process.exitCode = 1 is a success
})

throw new VerdictError('the token does not match')
```

A thrown error is recorded with exit code 1. A CLI that exits with another one
for some errors says which with `exitCode`; it still exits by itself:

```ts
instrumentYargs(yargsInstance, client, {
  exitCode: ({ error }) => (error instanceof UnreachableError ? 2 : 1),
})
```

A command that returns normally is recorded with `process.exitCode`, if the run
set it, and 0 otherwise. A non-zero one is a failure unless it is a verdict.

When a step is only complete once the command is over, such as a check run on
several targets, record it from `commandEnd`, which runs right before the
command is recorded, however it ends:

```ts
instrumentYargs(yargsInstance, client, {
  commandEnd: () => {
    for (const step of gathered.splice(0)) client.recordStep(step)
  },
})
```

A `parseAsync` made by a command is part of the run under way, which is
recorded once, as the command the user ran.

## Worked example

```ts
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { instrument } from '@getargvio/yargs'
import { ErrorCategory } from '@getargvio/argvio'

function classifyDeployError(err: Error) {
  return err.message.includes('invalid deploy configuration')
    ? { category: ErrorCategory.Validation, reason: 'invalid-deploy-config' }
    : ErrorCategory.Unknown
}

async function main() {
  const y = yargs(hideBin(process.argv)).scriptName('mycli')

  y.command(
    'deploy',
    'deploy the app',
    (b) => b.option('dry-run', { type: 'boolean' }),
    async (argv) => {
      await runDeploy(argv)
    },
  )
  y.command(
    'status',
    'show status',
    () => {},
    async () => {
      await runStatus()
    },
  )

  const { client } = instrument(
    y,
    process.env.MYCLI_ARGVIO_KEY ?? '',
    'mycli',
    '2.0.0',
    {},
    { classify: classifyDeployError },
  )

  client.recordSessionStart()

  let exitCode = 0
  try {
    await y.parseAsync()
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
(`recordCommandInvocation`'s flag list will include `"dry-run"`) —
never its value.

## Long-running commands

List the commands that run until stopped (`serve`, a daemon, a watcher) in
`services`, by their path below the program (`'serve'`, `'db watch'`):

```ts
instrumentYargs(program, client, {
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
