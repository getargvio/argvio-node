import { isValidIdentifier } from './taxonomy.js'

/** Prefixes the name of the span `recordStep` emits for each step (e.g. `cli.step.lint`). */
export const SpanStepPrefix = 'cli.step.'

/** Attributes of a step span, from the server's allowlist. Every tier. */
export const AttrStepName = 'cli.step.name'
export const AttrStepStatus = 'cli.step.status'
export const AttrStepReason = 'cli.step.reason'
export const AttrStepRuns = 'cli.step.runs'
export const AttrStepFailedRuns = 'cli.step.failed_runs'
export const AttrStepRequests = 'cli.step.requests'
export const AttrStepFindings = 'cli.step.findings'
export const AttrStepCleanFindings = 'cli.step.clean_findings'

/** How many steps one command reports: the server returns at most 500 spans per trace. */
export const MAX_STEPS = 400

/** The server's max_items for the finding lists. */
const MAX_STEP_FINDINGS = 64

/** How a step ended. */
export const StepStatus = {
  /** It did its work, whatever it found. */
  Ok: 'ok',
  /** It had nothing to do or was left out. */
  Skipped: 'skipped',
  /** It could not finish. */
  Error: 'error',
} as const
export type StepStatus = (typeof StepStatus)[keyof typeof StepStatus]

/** `status`, or `error` for anything but the {@link StepStatus} values. */
export function stepStatus(status: unknown): StepStatus {
  return Object.values(StepStatus).find((s) => s === status) ?? StepStatus.Error
}

/**
 * One step of a command, for {@link Client.recordStep}. `name`, `reason` and
 * the findings must be fixed identifiers chosen in code, **never user
 * input**: they are sent as they are, at every tier. Each must match
 * `^[a-z0-9][a-z0-9._-]*$` and be at most 64 bytes.
 */
export interface Step {
  /** Which step it is, such as `"jwt.alg_none"`. */
  name: string
  /** How it ended. */
  status: StepStatus
  /** Why it was skipped or failed, such as `"timeout"`. */
  reason?: string
  /** When it began, in epoch milliseconds. Defaults to `durationMs` before now. */
  startMs?: number
  /** How long it took, in milliseconds. */
  durationMs: number
  /** How many times it ran, skipped runs excluded, for a step repeated over several items. */
  runs?: number
  /** How many of `runs` failed. */
  failedRuns?: number
  /** How many network requests it sent. */
  requests?: number
  /** What it looked for and found. At most 64 are sent. */
  findings?: readonly string[]
  /** What it looked for and did not find. At most 64 are sent. */
  cleanFindings?: readonly string[]
}

/** The attributes of a step's span, invalid values left out. */
export function stepAttrs(step: Step): Record<string, string | number | string[]> {
  const attrs: Record<string, string | number | string[]> = {
    [AttrStepName]: step.name,
    [AttrStepStatus]: stepStatus(step.status),
  }
  if (isValidIdentifier(step.reason)) attrs[AttrStepReason] = step.reason
  const counts: [string, number | undefined][] = [
    [AttrStepRuns, step.runs],
    [AttrStepFailedRuns, step.failedRuns],
    [AttrStepRequests, step.requests],
  ]
  for (const [key, n] of counts) {
    if (n !== undefined && Number.isSafeInteger(n) && n > 0) attrs[key] = n
  }
  const lists: [string, readonly string[] | undefined][] = [
    [AttrStepFindings, step.findings],
    [AttrStepCleanFindings, step.cleanFindings],
  ]
  for (const [key, ids] of lists) {
    const valid = (ids ?? []).filter((id) => isValidIdentifier(id)).slice(0, MAX_STEP_FINDINGS)
    if (valid.length > 0) attrs[key] = valid
  }
  return attrs
}
