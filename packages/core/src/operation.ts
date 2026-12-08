/** The operation metric of long-running processes and its attributes, from the server's allowlist. */
export const MetricOperationDuration = 'cli.operation.duration'
export const AttrOperationName = 'cli.operation.name'
export const AttrOperationKind = 'cli.operation.kind'
export const AttrOperationOutcome = 'cli.operation.outcome'

/** What kind of operation a name refers to. */
export const OperationKind = {
  Http: 'http',
  Grpc: 'grpc',
  Rpc: 'rpc',
  Job: 'job',
  Event: 'event',
  Other: 'other',
} as const
export type OperationKind = (typeof OperationKind)[keyof typeof OperationKind]
const KINDS: ReadonlySet<string> = new Set(Object.values(OperationKind))

/** How an operation ended. */
export const Outcome = {
  Ok: 'ok',
  /** A failure the caller caused (an HTTP 4xx). */
  ClientError: 'client_error',
  /** A failure on the process's side (an HTTP 5xx). */
  ServerError: 'server_error',
  /** A caller that gave up first. */
  Canceled: 'canceled',
} as const
export type Outcome = (typeof Outcome)[keyof typeof Outcome]
const OUTCOMES: ReadonlySet<string> = new Set(Object.values(Outcome))

/** Maps an HTTP status code to an {@link Outcome}: 5xx a server error, 4xx a client error, anything else a success. */
export function outcomeForHttpStatus(status: number): Outcome {
  if (status >= 500) return Outcome.ServerError
  if (status >= 400) return Outcome.ClientError
  return Outcome.Ok
}

/** The name of requests that matched no route. */
export const OPERATION_UNMATCHED = 'unmatched'
/** What new names are recorded as once a process has used {@link MAX_OPERATION_NAMES}. */
export const OPERATION_OTHER = 'other'
/** Distinct operation names one Client records before folding new ones into `other`. */
export const MAX_OPERATION_NAMES = 200
/** The server's max length for `cli.operation.name`. */
export const MAX_OPERATION_NAME_LENGTH = 128

const NAME_PATTERN = /^[A-Za-z0-9/][A-Za-z0-9 ._/{}:*-]*$/

/** Whether `name` matches the server's pattern for `cli.operation.name`. */
export function isValidOperationName(name: unknown): name is string {
  return (
    typeof name === 'string' && name.length <= MAX_OPERATION_NAME_LENGTH && NAME_PATTERN.test(name)
  )
}

/** @internal normalizes a kind; an invalid one is `other`. */
export function operationKind(kind: unknown): OperationKind {
  return typeof kind === 'string' && KINDS.has(kind) ? (kind as OperationKind) : OperationKind.Other
}

/** @internal normalizes an outcome; an invalid one is a server error. */
export function operationOutcome(outcome: unknown): Outcome {
  return typeof outcome === 'string' && OUTCOMES.has(outcome)
    ? (outcome as Outcome)
    : Outcome.ServerError
}

/** @internal the distinct names a Client has recorded, capped at {@link MAX_OPERATION_NAMES}. */
export class OperationNames {
  private readonly seen = new Set<string>()

  admit(name: string): string {
    if (this.seen.has(name)) return name
    if (this.seen.size >= MAX_OPERATION_NAMES) return OPERATION_OTHER
    this.seen.add(name)
    return name
  }
}
