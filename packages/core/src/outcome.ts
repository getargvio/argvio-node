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
 * Decides whether a run failed. Return undefined to leave it to the exit
 * code: any non-zero one is a failure.
 */
export type OutcomeFunction = (exit: CommandExit) => CommandOutcome | undefined

/** Calls `decide`, which must not break the host CLI: if it throws, the exit code decides. */
export function decideOutcome(
  decide: OutcomeFunction | undefined,
  exit: CommandExit,
): CommandOutcome | undefined {
  try {
    return commandOutcome(decide?.(exit))
  } catch {
    return undefined
  }
}
