import { ROOT_CONTEXT, TraceFlags, context, trace } from '@opentelemetry/api'
import type { Context, SpanContext } from '@opentelemetry/api'
import { RandomIdGenerator } from '@opentelemetry/sdk-trace-node'
import type { IdGenerator } from '@opentelemetry/sdk-trace-node'

const random = new RandomIdGenerator()

/**
 * The command being run. Its span is only emitted once the command ends, but
 * its identity is chosen up front so that the steps and events recorded
 * meanwhile can already name it as their parent.
 */
export class CommandRun {
  /** The identity the command's span will have. */
  readonly span: SpanContext
  /** What the command's span is started in: the host CLI's own span, if any. */
  readonly parent: Context
  /** What the command's steps and events are recorded in. */
  readonly context: Context
  steps = 0
  /** Its span was recorded. */
  ended = false

  constructor() {
    const host = trace.getSpanContext(context.active())
    this.parent = host ? trace.setSpanContext(ROOT_CONTEXT, host) : ROOT_CONTEXT
    this.span = {
      traceId: host?.traceId ?? random.generateTraceId(),
      spanId: random.generateSpanId(),
      traceFlags: host?.traceFlags ?? TraceFlags.SAMPLED,
      isRemote: true,
    }
    this.context = trace.setSpanContext(ROOT_CONTEXT, this.span)
  }
}

/**
 * Gives random IDs, like the SDK's own generator, except while a command's
 * span is being started: that one gets the identity its run was given.
 */
export class RunIdGenerator implements IdGenerator {
  private preset: SpanContext | undefined

  generateTraceId = (): string => this.preset?.traceId ?? random.generateTraceId()
  generateSpanId = (): string => this.preset?.spanId ?? random.generateSpanId()

  /** Calls `start`, which must start one span synchronously, with `run`'s identity for it. */
  startAs<T>(run: CommandRun, start: () => T): T {
    this.preset = run.span
    try {
      return start()
    } finally {
      this.preset = undefined
    }
  }
}
