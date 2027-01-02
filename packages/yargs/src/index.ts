import { AsyncLocalStorage } from 'node:async_hooks'

import type { Argv, Arguments } from 'yargs'

import type { Client, ClientOptions, Service, ServiceOptions } from '@getargvio/argvio'
import {
  CommandOutcome,
  createClient,
  decideOutcome,
  ErrorCategory,
  errorExitCode,
  nearestCommand,
  processExitCode,
  runCommandEnd,
  StopReason,
  stopReasonFor,
} from '@getargvio/argvio'
import type { CommandCandidate, ExitCodeFunction, OutcomeFunction } from '@getargvio/argvio'
import type { ErrorCategory as ErrorCategoryType, ErrorClassification } from '@getargvio/argvio'

const INVOCATION_MARKER = Symbol('argvio.recordedInvocation')

/** Configures {@link instrumentYargs}. */
export interface YargsHookOptions {
  /**
   * Maps a caught error to an {@link ErrorCategoryType}, or to
   * `{ category, reason }` to also report a fixed-vocabulary reason (e.g.
   * `"no-token"`). The reason must be an identifier chosen in code
   * (`^[a-z0-9][a-z0-9._-]*$`, at most 64 bytes), never error text or user
   * input; one that doesn't match is dropped. Without `classify`, every
   * error is recorded as `ErrorCategory.Unknown` with no reason.
   */
  classify?: (err: Error) => ErrorCategoryType | ErrorClassification
  /**
   * Decides whether a run failed, for a CLI whose non-zero exit codes are
   * not all failures: return `CommandOutcome.Success` when the thrown error
   * only says the command found something. A run declared a success records
   * no error; its exit code is still reported. By default, and when this
   * returns undefined, `verdicts` and `VerdictError` decide, then any
   * non-zero exit code is a failure. Not called for `services`.
   */
  outcome?: OutcomeFunction
  /**
   * The exit codes that state a result, such as findings or a failed
   * assertion, rather than a failure, by command path: `{ scan: [1] }`,
   * `{ 'db check': [1, 3] }`, and `''` for the default command. A scanner or a
   * linter also exits non-zero when it works. They apply to a run that returns
   * normally with `process.exitCode` set; for one that throws, throw a
   * `VerdictError`.
   */
  verdicts?: Readonly<Record<string, readonly number[]>>
  /**
   * The exit code of an error a command throws or rejects with, for a CLI that
   * does not exit with 1 for all of them. It only says what is recorded: your
   * code still exits by itself. Without it, and when it returns undefined or
   * 0, the recorded code is 1.
   */
  exitCode?: ExitCodeFunction
  /**
   * Called right before a command is recorded, however it ends, for what can
   * only be recorded once it is over, such as steps gathered over several
   * passes. Not called for `services`.
   */
  commandEnd?: (commandPath: string) => void
  /** Skip the best-effort help-flag capture (see docs/yargs-integration.md for why it's best-effort). */
  captureHelp?: boolean
  /** Skip the `middleware`-based command-invocation capture. */
  captureInvocation?: boolean
  /**
   * Called from inside the installed `.fail()` handler instead of this
   * package's default print-and-rethrow behavior. Use this if you
   * already have your own `.fail()` logic you want preserved —
   * `instrumentYargs` cannot chain with a pre-existing `.fail()` handler
   * the way it can with `middleware` (see docs/yargs-integration.md).
   * Error/exit-code recording itself always happens uniformly in the
   * wrapped `parseAsync`, regardless of whether `onFail` is set. Note
   * `.fail()` only fires for validation errors and *rejected* async
   * handlers — for the async-rejection case specifically, yargs invokes
   * `.fail()` purely as a side effect and swallows anything it throws,
   * so `onFail` cannot change whether the original rejection propagates.
   */
  onFail?: (msg: string, err: Error | undefined, yargsInstance: Argv) => void
  /** Flag tokens treated as a help request for the best-effort help capture. Defaults to `['--help', '-h']`. */
  helpFlags?: readonly string[]
  /**
   * Long-running commands (`serve`, a daemon, a watcher), by their command
   * path: `['serve']`, `['db watch']`. Their runs are reported as service
   * runs (`client.startService`) instead of commands: the run starts in a
   * middleware right before the handler and stops when `parseAsync`
   * settles, as `shutdown` on success or an abort (`AbortError`), `error`
   * otherwise. No command span is recorded for them, and an error only for
   * a real failure.
   */
  services?: readonly string[]
  /** Options for every service run started for `services`. */
  serviceOptions?: ServiceOptions
}

/** `"serve"`, `"db watch"` and `"db.watch"` all name the same command. */
function commandKey(path: string): string {
  return path
    .split(/[\s.]+/)
    .filter(Boolean)
    .join('.')
}

function extractFlagNames(rawArgs: readonly string[]): string[] {
  const names = new Set<string>()
  for (const token of rawArgs) {
    if (!token.startsWith('-') || token === '-' || token === '--') continue
    const name = token.replace(/^--?/, '').split('=')[0]
    if (name) names.add(name)
  }
  return [...names]
}

/** What yargs knows about the options declared so far; `getOptions` is missing from its types. */
interface YargsOptions {
  getOptions?: () => {
    key?: Record<string, unknown>
    alias?: Record<string, readonly string[]>
    hiddenOptions?: readonly string[]
  }
  getDeprecatedOptions?: () => Record<string, unknown>
}

/**
 * Names, never values, of the options the resolved command accepts that were
 * not passed on the command line. Hidden and deprecated options, `--help` and
 * `--version` are left out. Empty if yargs doesn't expose its options.
 */
function defaultFlagNames(yargsInstance: Argv, rawArgs: readonly string[]): string[] {
  try {
    const internals = yargsInstance as unknown as YargsOptions
    const { key = {}, alias = {}, hiddenOptions = [] } = internals.getOptions?.() ?? {}
    const aliases = new Set(Object.values(alias).flat())
    const left = new Set([
      'help',
      'version',
      ...hiddenOptions,
      ...Object.keys(internals.getDeprecatedOptions?.() ?? {}),
    ])
    const camel = (name: string): string =>
      name.replace(/-+([^-])/g, (_, c: string) => c.toUpperCase())
    const passed = new Set<string>()
    for (const token of rawArgs) {
      if (token === '--') break
      for (const name of extractFlagNames([token])) {
        // "-abc" is a, b and c; "--no-color" and "--a.b" set color and a.
        const names = token.startsWith('--')
          ? [name, name.replace(/^no-/, ''), name.split('.')[0] ?? name]
          : [name, ...name]
        for (const n of names) passed.add(camel(n))
      }
    }
    return Object.keys(key).filter(
      (name) =>
        !aliases.has(name) &&
        !left.has(name) &&
        ![name, ...(alias[name] ?? [])].some((n) => passed.has(camel(n))),
    )
  } catch {
    return []
  }
}

/**
 * The command path yargs has resolved, as `"script sub leaf"`. Built from
 * the commands yargs matched, never from `argv._`, which also holds any
 * word that matched no command (a mistyped command, or whatever the user
 * typed in its place). Without the resolved path, just the script.
 */
function commandPathFrom(argv: Arguments, resolved: readonly string[]): string {
  const script = typeof argv['$0'] === 'string' ? argv['$0'] : ''
  return [script, ...resolved].filter(Boolean).join(' ')
}

/**
 * Best-effort command path guess before parsing has happened (used for
 * help capture, which fires before yargs has resolved a command path
 * of its own). No CLI name prefix — the builder-side `Argv` has no
 * public getter for `scriptName`, only a setter.
 */
function guessCommandPathFromRawArgs(rawArgs: readonly string[]): string {
  const segments: string[] = []
  for (const token of rawArgs) {
    if (token.startsWith('-')) break
    segments.push(token)
  }
  return segments.join(' ')
}

/**
 * The failure messages yargs raises for a command that does not exist:
 * `Unknown command: x` with `strictCommands()`, `Did you mean y?` with
 * `recommendCommands()`. The message is only matched against, never read
 * for its content: it carries what the user typed. These are yargs' default
 * (English) texts, so under another `locale()` an unknown command goes
 * unreported rather than risk reporting something else.
 */
const UNKNOWN_COMMAND_MESSAGE = /^(?:Unknown commands?: |Did you mean )/

/** The part of yargs' internals this package reads to find the registered commands. */
interface YargsInternals {
  getInternalMethods?: () => {
    getContext: () => { commands: readonly string[]; fullCommands?: readonly string[] }
    getCommandInstance: () => {
      getCommandHandlers: () => Record<string, { description?: unknown }>
      aliasMap: Record<string, string>
    }
  }
}

/**
 * The commands registered where yargs gave up, as candidates for a
 * suggestion, and the command path it had resolved by then. yargs builds a
 * subcommand's own commands only when it is run, so these are the siblings
 * of the unknown command, not the whole tree. Hidden commands (described as
 * `false`) and the default command are left out.
 */
function registeredCommands(
  yargsInstance: Argv,
): { resolved: readonly string[]; keys: string[]; candidates: CommandCandidate[] } | undefined {
  const internals = (yargsInstance as unknown as YargsInternals).getInternalMethods?.()
  if (!internals) return undefined
  const resolved = internals.getContext().commands
  const commandInstance = internals.getCommandInstance()
  const handlers = commandInstance.getCommandHandlers()
  const aliasMap = commandInstance.aliasMap
  const nameOf = (command: string): string => [...resolved, command].join('.')
  const candidates: CommandCandidate[] = []
  for (const [command, handler] of Object.entries(handlers)) {
    if (command.startsWith('$') || handler.description === false) continue
    candidates.push({ token: command, name: nameOf(command) })
  }
  for (const [alias, command] of Object.entries(aliasMap)) {
    const handler = handlers[command]
    if (!handler || command.startsWith('$') || handler.description === false) continue
    candidates.push({ token: alias, name: nameOf(command) })
  }
  return { resolved, keys: Object.keys(handlers).concat(Object.keys(aliasMap)), candidates }
}

/**
 * The key of the command yargs is running, by the names its commands were
 * declared with rather than the aliases the user may have typed.
 */
function declaredKey(yargsInstance: Argv): string {
  try {
    const context = (yargsInstance as unknown as YargsInternals).getInternalMethods?.().getContext()
    const declared = context?.fullCommands?.map((command) => command.split(' ')[0] ?? command)
    return commandKey((declared ?? context?.commands ?? []).join(' '))
  } catch {
    return ''
  }
}

/**
 * Reports whether `strictCommands()` is about to fail this parse for a word
 * that matches no command, which is yargs' own check: the words after the
 * resolved path, none of which is a command registered there.
 */
function failsAsUnknownCommand(yargsInstance: Argv, argv: Arguments): boolean {
  const strictCommands = (yargsInstance as unknown as { getStrictCommands?: () => boolean })
    .getStrictCommands
  if (!strictCommands?.call(yargsInstance)) return false
  const registered = registeredCommands(yargsInstance)
  if (!registered) return false
  const { resolved, keys } = registered
  if (resolved.length === 0 && keys.length === 0) return false
  return argv._.slice(resolved.length).some((word) => !keys.includes(String(word)))
}

/**
 * The first word after the already resolved command path: what yargs could
 * not match. Only ever used to look a command up, never recorded. A flag's
 * value is indistinguishable from a command here, so with a flag before the
 * command this can pick the wrong word, which at worst loses the suggestion.
 */
function typedCommand(rawArgs: readonly string[], resolved: readonly string[]): string | undefined {
  const end = rawArgs.indexOf('--')
  const words = (end === -1 ? rawArgs : rawArgs.slice(0, end)).filter(
    (token) => !token.startsWith('-'),
  )
  return words[resolved.length]
}

type ParseFn = Argv['parseAsync']

/**
 * Wires automatic telemetry capture into a yargs instance:
 *
 * - Command path + flag names (see `Client.recordCommandInvocation`) are
 *   captured via global `middleware(fn, true)` — applied before
 *   validation, so it still runs even if validation later fails.
 * - The session start, and each completed command (`Client.recordCommand`:
 *   exit code, latency) and its errors, are captured by wrapping
 *   `parseAsync`/`parse` — the one place guaranteed to run exactly once
 *   per invocation, regardless of success or failure.
 * - A `parseAsync` called while one is running is part of that run, which is
 *   recorded once, as the command the user ran.
 * - A command that does not exist (`strictCommands()` or
 *   `recommendCommands()`) is reported with `Client.recordUnknownCommand`
 *   instead of as a failed command: it carries only the nearest registered
 *   command, never what was typed. yargs fails as before.
 * - Help usage is captured on a **best-effort** basis: yargs handles
 *   `--help`/`-h` internally before middleware, `.fail()`, or any
 *   command handler ever runs, so this package scans the raw args
 *   for help flags *before* calling the real parse.
 *
 * Calls `yargsInstance.exitProcess(false)`: with the default
 * `exitProcess(true)`, yargs calls `process.exit()` itself on failure or
 * `--help`, before this package's wrapped `parseAsync`/`.fail()` ever
 * get a chance to record anything. After instrumenting, your own code
 * must await `parseAsync()` and decide the real process exit itself —
 * see docs/yargs-integration.md.
 */
export function instrumentYargs(
  yargsInstance: Argv,
  client: Client,
  options: YargsHookOptions = {},
): Argv {
  const classify = options.classify ?? (() => ErrorCategory.Unknown)
  const captureHelp = options.captureHelp ?? true
  const captureInvocation = options.captureInvocation ?? true
  const helpFlags = options.helpFlags ?? ['--help', '-h']

  yargsInstance.exitProcess(false)

  let lastCommandPath = ''
  let lastDefaultFlagNames: string[] = []
  let rawArgs: readonly string[] = []
  let unknownCommandReported = false
  const services = new Set((options.services ?? []).map(commandKey))
  const verdicts = new Map(
    Object.entries(options.verdicts ?? {}).map(([path, codes]) => [commandKey(path), codes]),
  )
  let service: Service | undefined
  let lastCommandKey = ''
  let invoked = false
  const running = new AsyncLocalStorage<{ done: boolean }>()

  const resolvedCommands = (): readonly string[] => {
    try {
      return registeredCommands(yargsInstance)?.resolved ?? []
    } catch {
      return []
    }
  }

  // Never throws: this runs inside yargs' failure path.
  const reportUnknownCommand = (): void => {
    unknownCommandReported = true
    let suggestion: string | undefined
    let known: string[] = []
    try {
      const registered = registeredCommands(yargsInstance)
      if (registered) {
        known = registered.candidates.map((candidate) => candidate.name)
        suggestion = nearestCommand(
          typedCommand(rawArgs, registered.resolved),
          registered.candidates,
        )
      }
    } catch {
      // no suggestion: the attempt is still reported
    }
    client.recordUnknownCommand(suggestion, known)
  }

  if (captureInvocation) {
    yargsInstance.middleware((argv) => {
      const marker = argv as unknown as Record<symbol, boolean>
      if (marker[INVOCATION_MARKER]) return
      marker[INVOCATION_MARKER] = true
      // The arguments of a parse made by a command are not another invocation.
      if (invoked && running.getStore()) return

      // A command that doesn't exist is not an invocation: it is reported
      // once yargs has failed (below), and its words never become a name.
      if (failsAsUnknownCommand(yargsInstance, argv)) return

      lastCommandPath = commandPathFrom(argv, resolvedCommands())
      lastDefaultFlagNames = defaultFlagNames(yargsInstance, rawArgs)
      invoked = true
      client.recordCommandInvocation(lastCommandPath, extractFlagNames(rawArgs))
    }, true)
  }

  if (verdicts.size > 0) {
    yargsInstance.middleware(() => {
      if (!lastCommandKey) lastCommandKey = declaredKey(yargsInstance)
    }, true)
  }

  if (services.size > 0) {
    yargsInstance.middleware((argv) => {
      if (service || failsAsUnknownCommand(yargsInstance, argv)) return
      const resolved = resolvedCommands()
      if (services.has(resolved.join('.'))) {
        service = client.startService(commandPathFrom(argv, resolved), options.serviceOptions)
      }
    }, true)
  }

  // yargs only ever routes a failure through `.fail()` for validation
  // errors and *rejected* async handlers — a handler that throws
  // synchronously bypasses `.fail()` entirely and propagates straight
  // out of `parse()`/`parseAsync()`. So `.fail()` here does not itself
  // record anything (that would double-count the async-rejection case
  // and miss the synchronous-throw case); its only jobs are (a) letting
  // a vendor plug in `onFail`, and (b) — critically — converting a
  // validation failure into an actual thrown error. Without this, with
  // `exitProcess(false)`, yargs' default fail behavior swallows the
  // failure and `parseAsync()` would resolve as if nothing went wrong.
  // Error/exit-code/latency recording happens uniformly for every
  // failure mode in the `parseAsync` wrapper's `catch` below instead.
  yargsInstance.fail((msg, err, yi) => {
    if (!err && !unknownCommandReported && UNKNOWN_COMMAND_MESSAGE.test(msg)) {
      reportUnknownCommand()
    }
    if (options.onFail) {
      options.onFail(msg, err, yi)
      return
    }
    process.stderr.write(`${msg}\n`)
    throw err ?? new Error(msg)
  })

  const wrapParse = (original: ParseFn): ParseFn => {
    const parseAndRecord = function (this: Argv, ...args: Parameters<ParseFn>) {
      const maybeArgs = args[0]
      rawArgs = Array.isArray(maybeArgs) ? maybeArgs.map(String) : process.argv.slice(2)
      unknownCommandReported = false
      service = undefined
      lastCommandKey = ''
      invoked = false
      const exitCodeBefore = process.exitCode
      client.recordSessionStart()

      const helpRequested = helpFlags.some((flag) => rawArgs.includes(flag))
      if (captureHelp && helpRequested) {
        client.recordHelpFlagUsage(guessCommandPathFromRawArgs(rawArgs))
      }
      // Help output isn't a command run, same as in the cobra integration,
      // and neither is a lookup that found no command.
      // Returns whether the run was declared a success.
      const recordCommand = (exitCode: number, error?: Error): boolean => {
        if (helpRequested || unknownCommandReported) return false
        runCommandEnd(options.commandEnd, lastCommandPath)
        const outcome = decideOutcome(
          options.outcome,
          { commandPath: lastCommandPath, exitCode, ...(error && { error }) },
          verdicts.get(lastCommandKey),
        )
        client.recordCommand({
          path: lastCommandPath,
          flagNames: extractFlagNames(rawArgs),
          defaultFlagNames: lastDefaultFlagNames,
          startMs: start,
          durationMs: Date.now() - start,
          exitCode,
          outcome,
        })
        return outcome === CommandOutcome.Success
      }

      const start = Date.now()
      let resultPromise: Promise<unknown>
      try {
        // A command handler that throws synchronously (as opposed to
        // returning a rejected Promise) makes yargs' own `parse()`
        // throw synchronously too, bypassing `.fail()` entirely — this
        // try/catch normalizes that into a rejected promise so both
        // failure modes go through the same recording path below.
        resultPromise = (original as (...a: unknown[]) => Promise<unknown>).apply(this, args)
      } catch (err) {
        resultPromise = Promise.reject(err)
      }
      return resultPromise
        .then(async (result: unknown) => {
          if (service) {
            await service.stop(StopReason.Shutdown, 0)
          } else {
            const exitCode = processExitCode(exitCodeBefore)
            const success = recordCommand(exitCode)
            if (!success && exitCode !== 0 && !helpRequested && !unknownCommandReported) {
              client.recordError(lastCommandPath, ErrorCategory.Unknown)
            }
          }
          return result
        })
        .catch(async (err: unknown) => {
          const error = err instanceof Error ? err : new Error(String(err))
          const exitCode = (): number =>
            errorExitCode(options.exitCode, { commandPath: lastCommandPath, error })
          if (service) {
            const reason = stopReasonFor(err)
            const failed = reason === StopReason.Error
            await service.stop(reason, failed ? exitCode() : 1)
            // An aborted service stopped as asked; only a real failure is an error.
            if (!failed) throw err
          } else if (recordCommand(exitCode(), error)) {
            throw err
          }
          if (unknownCommandReported) throw err
          const classified = classify(error)
          const { category, reason } =
            typeof classified === 'string' ? { category: classified } : classified
          client.recordError(lastCommandPath, category, reason)
          throw err
        })
    }
    return function wrapped(this: Argv, ...args: Parameters<ParseFn>) {
      // Called from a command: the run already under way records it.
      if (running.getStore()?.done === false) {
        return (original as (...a: unknown[]) => Promise<unknown>).apply(this, args)
      }
      const run = { done: false }
      return running.run(run, () =>
        (parseAndRecord as (...a: unknown[]) => Promise<unknown>).apply(this, args).finally(() => {
          run.done = true
        }),
      )
    } as ParseFn
  }

  yargsInstance.parseAsync = wrapParse(yargsInstance.parseAsync.bind(yargsInstance))

  return yargsInstance
}

/**
 * Builds a `Client` (using `cliName`/`cliVersion` you provide — yargs
 * has no built-in fields to read them from) and calls
 * {@link instrumentYargs} to wire up capture.
 *
 *     const { client } = instrument(yargsInstance, apiKey, 'mycli', '1.4.0')
 *     const argv = await yargsInstance.parseAsync()
 *     await client.shutdown()
 */
export function instrument(
  yargsInstance: Argv,
  apiKey: string,
  cliName: string,
  cliVersion: string,
  clientOptions: ClientOptions = {},
  hookOptions: YargsHookOptions = {},
): { client: Client; yargs: Argv } {
  const client = createClient(apiKey, cliName, cliVersion, clientOptions)
  instrumentYargs(yargsInstance, client, hookOptions)
  return { client, yargs: yargsInstance }
}
