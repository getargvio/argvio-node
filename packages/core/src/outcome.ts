/**
 * Whether a command did its job, for a CLI whose exit code doesn't say it: a
 * scanner or a linter that exits 1 because it found something succeeded,
 * while the same code after a network error is a failure.
 */
export const CommandOutcome = {
  /** It did its job, whatever its exit code. */
  Success: 'success',
  /** It did not, whatever its exit code. */
  Failure: 'failure',
} as const
export type CommandOutcome = (typeof CommandOutcome)[keyof typeof CommandOutcome]

/** `outcome`, or undefined (the exit code decides) for anything but the {@link CommandOutcome} values. */
export function commandOutcome(outcome: unknown): CommandOutcome | undefined {
  return Object.values(CommandOutcome).find((o) => o === outcome)
}

/** Whether a command that ended with `outcome` and `exitCode` failed: without an outcome, any non-zero code. */
export function commandFailed(outcome: CommandOutcome | undefined, exitCode: number): boolean {
  return outcome === undefined ? exitCode !== 0 : outcome === CommandOutcome.Failure
}

/** How a command ended, for the `outcome` option of the yargs and commander packages. */
export interface CommandExit {
  /** The command path, such as `"mycli scan"`. */
  commandPath: string
  /** The exit code being recorded. */
  exitCode: number
  /** What the command threw or rejected with, if it did. */
  error?: Error
}

/**
 * Decides whether a run failed. Return undefined to leave it to the verdicts,
 * then to the exit code: any non-zero one is a failure.
 */
export type OutcomeFunction = (exit: CommandExit) => CommandOutcome | undefined

// Registered globally so that two copies of this package agree on it.
const VERDICT = Symbol.for('argvio.verdict')

/**
 * An error that states a result rather than a failure, for a command that
 * throws to exit non-zero: a run ending with one, or with an error caused by
 * one, succeeded.
 *
 *     throw new VerdictError('the token does not match')
 */
export class VerdictError extends Error {
  readonly [VERDICT] = true

  constructor(message?: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'VerdictError'
  }
}

/** Whether `error`, or one of its causes, is a {@link VerdictError}. Never throws. */
export function isVerdict(error: unknown): boolean {
  try {
    const seen = new Set<unknown>()
    let current = error
    while (typeof current === 'object' && current !== null && !seen.has(current)) {
      if (VERDICT in current) return true
      seen.add(current)
      current = (current as { cause?: unknown }).cause
    }
  } catch {
    // an error that can't be read states nothing
  }
  return false
}

/**
 * Decides whether a run failed: `decide` first, then the verdicts, that is a
 * {@link VerdictError}, or for a run with no error an exit code among
 * `verdictCodes`. `decide` must not break the host CLI: if it throws, it
 * declares nothing.
 */
export function decideOutcome(
  decide: OutcomeFunction | undefined,
  exit: CommandExit,
  verdictCodes?: readonly number[],
): CommandOutcome | undefined {
  try {
    const outcome = commandOutcome(decide?.(exit))
    if (outcome) return outcome
  } catch {
    // as if it had returned undefined
  }
  const verdict = exit.error ? isVerdict(exit.error) : verdictCodes?.includes(exit.exitCode)
  return verdict ? CommandOutcome.Success : undefined
}

/**
 * The exit code of an error a command ended with, for a CLI that does not
 * exit with 1 for all of them. It only says what is recorded.
 */
export type ExitCodeFunction = (exit: { commandPath: string; error: Error }) => number | undefined

/** The code `exitCode` gives, or 1 if there is none, it isn't a non-zero integer, or it throws. */
export function errorExitCode(
  exitCode: ExitCodeFunction | undefined,
  exit: { commandPath: string; error: Error },
): number {
  try {
    const code = exitCode?.(exit)
    return typeof code === 'number' && Number.isInteger(code) && code !== 0 ? code : 1
  } catch {
    return 1
  }
}

/**
 * The code the process is set to exit with by `process.exitCode`, if it was
 * set since it was `before`, and 0 otherwise. For a command that returns
 * normally.
 */
export function processExitCode(before: typeof process.exitCode): number {
  if (process.exitCode === before) return 0
  const code = Number(process.exitCode ?? 0)
  return Number.isInteger(code) ? code : 0
}

/** Calls the `commandEnd` option, which must neither throw into the host CLI nor reject. */
export function runCommandEnd(
  commandEnd: ((commandPath: string) => void) | undefined,
  commandPath: string,
): void {
  try {
    const result: unknown = commandEnd?.(commandPath)
    if (result instanceof Promise) result.catch(() => {})
  } catch {
    // the command is recorded all the same
  }
}
