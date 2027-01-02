import { AsyncLocalStorage } from 'node:async_hooks'

import { CommanderError } from 'commander'
import type { Command } from 'commander'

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

/** Configures {@link instrumentCommander}. */
export interface CommanderHookOptions {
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
   * returns undefined, {@link markVerdict} and `VerdictError` decide, then
   * any non-zero exit code is a failure. Not called for `services`.
   */
  outcome?: OutcomeFunction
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
  /** Skip the `outputHelp` wrapping. */
  captureHelp?: boolean
  /** Skip the `preAction` hook-based command-invocation capture. */
  captureInvocation?: boolean
  /**
   * Long-running commands (`serve`, a daemon, a watcher), by their path
   * below the program: `['serve']`, `['db watch']`. Their runs are reported
   * as service runs (`client.startService`) instead of commands: the run
   * starts right before the action and stops when `parseAsync` settles,
   * as `shutdown` on success or an abort (`AbortError`), `error`
   * otherwise. No command span is recorded for them, and an error only
   * for a real failure.
   */
  services?: readonly string[]
  /** Options for every service run started for `services`. */
  serviceOptions?: ServiceOptions
}

const verdicts = new WeakMap<Command, readonly number[]>()

/**
 * Says that `command` ending with one of `codes` states a result, such as
 * findings or a failed assertion, rather than a failure: a scanner or a linter
 * also exits non-zero when it works. It applies to a run that returns normally
 * with `process.exitCode` set; for one that throws, throw a `VerdictError`.
 * Can be called before or after {@link instrumentCommander}.
 *
 *     markVerdict(scanCommand, 1)
 */
export function markVerdict(command: Command, ...codes: number[]): void {
  if (typeof command !== 'object' || command === null || codes.length === 0) return
  verdicts.set(command, codes)
}

/** What is known of one run, shared with the ones it delegates to, so it is recorded once. */
interface Execution {
  command: Command | undefined
  path: string
  flagNames: string[]
  defaultFlagNames: string[]
  /** Its invocation was recorded. */
  invoked: boolean
  service: Service | undefined
  done: boolean
}

/** `"serve"`, `"db watch"` and `"db.watch"` all name the same command. */
function serviceKey(path: string): string {
  return path
    .split(/[\s.]+/)
    .filter(Boolean)
    .join('.')
}

/** Whether `path` (with the program's name first) is one of `services`. */
function isServicePath(path: string, services: ReadonlySet<string>): boolean {
  if (services.size === 0) return false
  const words = path.split(/\s+/).filter(Boolean).slice(1)
  return services.has(words.join('.'))
}

/**
 * Names, never values, of the options `cmd` accepts, its own and those of its
 * parents: the ones the user passed on the command line, and the ones left at
 * their default. An option set from the environment or a config file is in
 * neither. Hidden options, `--help` and `--version` are not listed as defaults.
 */
function optionNames(cmd: Command): { changed: string[]; defaults: string[] } {
  const changed = new Set<string>()
  const defaults = new Set<string>()
  for (let current: Command | null = cmd; current; current = current.parent) {
    for (const option of current.options) {
      const key = option.attributeName()
      const name = option.long?.replace(/^--/, '') ?? option.short?.replace(/^-/, '') ?? key
      const source = current.getOptionValueSource(key)
      if (source === 'cli') {
        changed.add(name)
      } else if (
        (source === undefined || source === 'default') &&
        !option.hidden &&
        name !== 'help' &&
        name !== 'version'
      ) {
        defaults.add(name)
      }
    }
  }
  return { changed: [...changed], defaults: [...defaults].filter((name) => !changed.has(name)) }
}

/** The full command path (e.g. `"mycli sub leaf"`), walking up to the root command. */
function commandPath(cmd: Command): string {
  const names: string[] = []
  for (let current: Command | null = cmd; current; current = current.parent) {
    names.unshift(current.name())
  }
  return names.join(' ')
}

/**
 * Reports whether `err` represents commander's own control flow (help
 * or version display via `--help`/`-h`/`--version`) rather than an
 * actual failure. `exitOverride()` makes both of those throw a
 * `CommanderError` with `exitCode: 0` instead of calling
 * `process.exit()` directly — this package must not record those as
 * errors or non-zero exit codes.
 */
function isControlFlowExit(err: unknown): err is CommanderError {
  return err instanceof CommanderError && err.exitCode === 0
}

/** The code commander gives the error it raises for a command that does not exist. */
const UNKNOWN_COMMAND_CODE = 'commander.unknownCommand'

/** The commands the user can see below `cmd`, hidden ones left out. */
function visibleSubcommands(cmd: Command): Command[] {
  const visible = new Set(cmd.createHelp().visibleCommands(cmd))
  return cmd.commands.filter((sub) => visible.has(sub))
}

/** The dotted `cli.command.name` of `cmd`: the path below the root, without the CLI's own name. */
function dottedName(cmd: Command): string {
  const names: string[] = []
  for (let current: Command | null = cmd; current?.parent; current = current.parent) {
    names.unshift(current.name())
  }
  return names.join('.')
}

/** Every visible command in the tree below `cmd`, as dotted names. */
function registeredCommandNames(cmd: Command, into: string[] = []): string[] {
  for (const sub of visibleSubcommands(cmd)) {
    into.push(dottedName(sub))
    registeredCommandNames(sub, into)
  }
  return into
}

/**
 * Finds the command commander gave up on: the deepest one that resolved a
 * subcommand from its arguments and then found no match for the next
 * operand. The operand itself is what the user typed, so it is only ever
 * used to look a command up, never recorded.
 */
function failedLookup(program: Command): { cmd: Command; typed: string } | undefined {
  let cmd = program
  for (;;) {
    const typed = cmd.args[0]
    if (typed === undefined) return undefined
    const next = cmd.commands.find((sub) => sub.name() === typed || sub.aliases().includes(typed))
    if (!next) return { cmd, typed }
    cmd = next
  }
}

/**
 * Reports an unknown command to the client with the nearest known command as
 * its only content. What the user typed goes into {@link nearestCommand},
 * which returns one of the registered command names or nothing, and is never
 * passed on. Never throws.
 */
function recordUnknownCommand(program: Command, client: Client): void {
  let suggestion: string | undefined
  let known: string[] = []
  try {
    known = registeredCommandNames(program)
    const failed = failedLookup(program)
    if (failed) {
      const prefix = dottedName(failed.cmd)
      const candidates: CommandCandidate[] = []
      for (const sub of visibleSubcommands(failed.cmd)) {
        const name = prefix ? `${prefix}.${sub.name()}` : sub.name()
        for (const token of [sub.name(), ...sub.aliases()]) candidates.push({ token, name })
      }
      suggestion = nearestCommand(failed.typed, candidates)
    }
  } catch {
    // no suggestion: the attempt is still reported
  }
  client.recordUnknownCommand(suggestion, known)
}

/**
 * Wires automatic telemetry capture into a commander command tree:
 *
 * - Command path + option names (see `Client.recordCommandInvocation`)
 *   are captured via `program.hook('preAction', ...)` — fires reliably
 *   for every resolved action command (verified against commander's own
 *   source: unlike `postAction`, `preAction` runs unconditionally before
 *   the action handler).
 * - The session start, and each completed command's exit code and
 *   latency (`Client.recordCommand`), are captured by wrapping `program.parseAsync`
 *   — `postAction` does **not** run when an action handler throws or its
 *   returned promise rejects, so this package does not rely on it at
 *   all, measuring whole-invocation latency instead.
 * - Errors are captured in that same `parseAsync` wrapper's `catch`,
 *   distinguishing a real failure from commander's own `--help`/
 *   `--version` control-flow exits (see {@link isControlFlowExit}).
 * - Help usage is captured by wrapping the public, chainable
 *   `outputHelp` method.
 * - An action that runs another command through `parseAsync` is recorded
 *   once, as the command it ran.
 * - A command that does not exist (commander's `commander.unknownCommand`
 *   error) is reported with `Client.recordUnknownCommand` instead of as a
 *   failed command: it carries only the nearest registered command, never
 *   what was typed. The error is rethrown unchanged.
 *
 * Calls `program.exitOverride()`: without it, commander calls
 * `process.exit()` itself on `--help`, `--version`, or a command
 * failure, before this package's wrapped `parseAsync` ever gets a
 * chance to record anything. After instrumenting, your own code owns
 * the real process exit — see docs/commander-integration.md.
 */
export function instrumentCommander(
  program: Command,
  client: Client,
  options: CommanderHookOptions = {},
): Command {
  const classify = options.classify ?? (() => ErrorCategory.Unknown)
  const captureHelp = options.captureHelp ?? true
  const captureInvocation = options.captureInvocation ?? true

  program.exitOverride()

  const newExecution = (): Execution => ({
    command: undefined,
    path: program.name(),
    flagNames: [],
    defaultFlagNames: [],
    invoked: false,
    service: undefined,
    done: false,
  })
  const executions = new AsyncLocalStorage<Execution>()
  // For the hooks fired by a parse this package doesn't wrap, such as `parse`.
  const unwrapped = newExecution()
  const current = (): Execution => executions.getStore() ?? unwrapped
  const services = new Set((options.services ?? []).map(serviceKey).filter(Boolean))

  if (services.size > 0) {
    program.hook('preAction', (_thisCommand, actionCommand) => {
      const path = commandPath(actionCommand)
      const execution = current()
      if (isServicePath(path, services)) {
        execution.service = client.startService(path, options.serviceOptions)
      }
    })
  }

  program.hook('preAction', (_thisCommand, actionCommand) => {
    const execution = current()
    execution.command = actionCommand
    if (!captureInvocation) return
    execution.path = commandPath(actionCommand)
    const { changed, defaults } = optionNames(actionCommand)
    execution.flagNames = changed
    execution.defaultFlagNames = defaults
    // A command run by another one's action is the same invocation.
    if (execution.invoked && execution !== unwrapped) return
    execution.invoked = true
    client.recordCommandInvocation(execution.path, changed)
  })

  if (captureHelp) {
    const originalOutputHelp = program.outputHelp.bind(program)
    program.outputHelp = ((...args: Parameters<Command['outputHelp']>) => {
      client.recordHelpFlagUsage(current().path)
      return originalOutputHelp(...args)
    }) as Command['outputHelp']
  }

  const originalParseAsync = program.parseAsync.bind(program)
  const record = async (execution: Execution, ...args: Parameters<Command['parseAsync']>) => {
    const start = Date.now()
    const exitCodeBefore = process.exitCode
    client.recordSessionStart()
    // Returns whether the run was declared a success.
    const recordCommand = (exitCode: number, error?: Error): boolean => {
      runCommandEnd(options.commandEnd, execution.path)
      const outcome = decideOutcome(
        options.outcome,
        { commandPath: execution.path, exitCode, ...(error && { error }) },
        execution.command && verdicts.get(execution.command),
      )
      client.recordCommand({
        path: execution.path,
        flagNames: execution.flagNames,
        defaultFlagNames: execution.defaultFlagNames,
        startMs: start,
        durationMs: Date.now() - start,
        exitCode,
        outcome,
      })
      return outcome === CommandOutcome.Success
    }
    const recordError = (error: Error): void => {
      const classified = classify(error)
      const { category, reason } =
        typeof classified === 'string' ? { category: classified } : classified
      client.recordError(execution.path, category, reason)
    }
    try {
      const result = await originalParseAsync(...args)
      if (execution.service) {
        await execution.service.stop(StopReason.Shutdown, 0)
      } else {
        const exitCode = processExitCode(exitCodeBefore)
        if (!recordCommand(exitCode) && exitCode !== 0) {
          client.recordError(execution.path, ErrorCategory.Unknown)
        }
      }
      return result
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      const exitCode = (): number =>
        errorExitCode(options.exitCode, { commandPath: execution.path, error })
      if (execution.service) {
        const reason = stopReasonFor(err)
        const failed = reason === StopReason.Error
        await execution.service.stop(reason, failed ? exitCode() : 1)
        // An aborted service stopped as asked; only a real failure is an error.
        if (failed) recordError(error)
        throw err
      }
      // --help/--version aren't command runs, same as in the cobra integration.
      if (err instanceof CommanderError && err.code === UNKNOWN_COMMAND_CODE) {
        // A failed lookup is an attempt, not an invocation or an error.
        recordUnknownCommand(program, client)
      } else if (!isControlFlowExit(err)) {
        if (!recordCommand(exitCode(), error)) recordError(error)
      }
      throw err
    }
  }

  program.parseAsync = (async (...args: Parameters<Command['parseAsync']>) => {
    // Called from an action: the run already under way records it. A service
    // outlives its commands, which are then runs of their own.
    const outer = executions.getStore()
    if (outer && !outer.done && !outer.service) return originalParseAsync(...args)
    const execution = newExecution()
    return executions.run(execution, async () => {
      try {
        return await record(execution, ...args)
      } finally {
        execution.done = true
      }
    })
  }) as Command['parseAsync']

  return program
}

/**
 * Builds a `Client` (using `program.name()`/`program.version()`) and
 * calls {@link instrumentCommander} to wire up capture.
 *
 *     const { client } = instrument(program, apiKey, '1.4.0')
 *     await program.parseAsync()
 *     await client.shutdown()
 */
export function instrument(
  program: Command,
  apiKey: string,
  cliVersion: string,
  clientOptions: ClientOptions = {},
  hookOptions: CommanderHookOptions = {},
): { client: Client; program: Command } {
  const client = createClient(apiKey, program.name(), cliVersion, clientOptions)
  instrumentCommander(program, client, hookOptions)
  return { client, program }
}
