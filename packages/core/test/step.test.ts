import { SpanStatusCode, context, trace } from '@opentelemetry/api'
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs'
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  AttrExitCode,
  AttrFlagDefaults,
  AttrOutcome,
  AttrStepCleanFindings,
  AttrStepFailedRuns,
  AttrStepFindings,
  AttrStepReason,
  AttrStepRequests,
  AttrStepRuns,
  AttrStepStatus,
  Client,
  ErrorCategory,
  EventCommandCompleted,
  EventCommandInvoked,
  EventErrorRaised,
  EventFeatureActivated,
  EventSessionStarted,
  MAX_STEPS,
  StepStatus,
  Tier,
} from '../src/index.js'
import { RunIdGenerator } from '../src/run.js'

/** A Client on the real OTel SDK, exporting to memory. */
function memoryClient(tier: Tier) {
  const spanExporter = new InMemorySpanExporter()
  const logExporter = new InMemoryLogRecordExporter()
  const idGenerator = new RunIdGenerator()
  const tracerProvider = new NodeTracerProvider({
    idGenerator,
    spanProcessors: [new SimpleSpanProcessor(spanExporter)],
  })
  const loggerProvider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
  })
  const client = new Client({
    cliName: 'testcli',
    disabled: false,
    initError: null,
    tier,
    queueSize: 1000,
    shutdownTimeoutMs: 1000,
    tracer: tracerProvider.getTracer('test'),
    idGenerator,
    logger: loggerProvider.getLogger('test'),
  })
  const span = (name: string) => {
    const found = spanExporter.getFinishedSpans().find((s) => s.name === name)
    if (!found) throw new Error(`no span ${name}`)
    return found
  }
  const event = (name: string) =>
    logExporter.getFinishedLogRecords().find((l) => l.eventName === name)
  return { client, span, event, spans: () => spanExporter.getFinishedSpans() }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('recordStep', () => {
  it('nests the steps of a command under its span', async () => {
    const { client, span } = memoryClient(Tier.Anonymous)
    const startMs = Date.now() - 1000
    client.recordCommandInvocation('testcli scan')
    client.recordStep({
      name: 'jwt.alg_none',
      status: StepStatus.Ok,
      startMs,
      durationMs: 300,
      runs: 4,
      failedRuns: 1,
      requests: 9,
      findings: ['jwt-alg-none', 'https://target.example'],
      cleanFindings: ['cors'],
    })
    client.recordStep({ name: 'tls', status: StepStatus.Error, reason: 'timeout', durationMs: 1 })
    client.recordStep({
      name: 'graphql',
      status: StepStatus.Skipped,
      reason: 'Not An Identifier',
      durationMs: 0,
    })
    client.recordCommand({ path: 'testcli scan', durationMs: 1000, exitCode: 0 })
    client.recordCommandInvocation('testcli other')
    client.recordStep({ name: 'later', status: StepStatus.Ok, durationMs: 0 })
    client.recordCommand({ path: 'testcli other', durationMs: 1, exitCode: 0 })
    await client.flush()

    const command = span('cli.command.scan')
    expect(command.parentSpanContext).toBeUndefined()
    for (const name of ['cli.step.jwt.alg_none', 'cli.step.tls', 'cli.step.graphql']) {
      expect(span(name).spanContext().traceId).toBe(command.spanContext().traceId)
      expect(span(name).parentSpanContext?.spanId).toBe(command.spanContext().spanId)
      expect(span(name).spanContext().spanId).not.toBe(command.spanContext().spanId)
    }
    const other = span('cli.command.other').spanContext()
    expect(other.traceId).not.toBe(command.spanContext().traceId)
    expect(span('cli.step.later').parentSpanContext?.spanId).toBe(other.spanId)

    const step = span('cli.step.jwt.alg_none')
    expect(step.attributes).toMatchObject({
      [AttrStepStatus]: 'ok',
      [AttrStepRuns]: 4,
      [AttrStepFailedRuns]: 1,
      [AttrStepRequests]: 9,
      [AttrStepFindings]: ['jwt-alg-none'],
      [AttrStepCleanFindings]: ['cors'],
    })
    expect(step.duration).toEqual([0, 300_000_000])
    expect(span('cli.step.tls').status.code).toBe(SpanStatusCode.ERROR)
    expect(span('cli.step.tls').attributes[AttrStepReason]).toBe('timeout')
    expect(span('cli.step.graphql').attributes).not.toHaveProperty(AttrStepReason)
  })

  it("keeps the command and its steps in the trace of the host CLI's span", async () => {
    const { client, span } = memoryClient(Tier.Anonymous)
    const host = { traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: 1 }
    vi.spyOn(context, 'active').mockReturnValue(
      trace.setSpanContext(context.active(), host) as never,
    )
    client.recordCommandInvocation('testcli scan')
    client.recordStep({ name: 'one', status: StepStatus.Ok, durationMs: 0 })
    client.recordCommand({ path: 'testcli scan', durationMs: 1, exitCode: 0 })
    await client.flush()

    const command = span('cli.command.scan')
    expect(command.spanContext().traceId).toBe(host.traceId)
    expect(command.parentSpanContext?.spanId).toBe(host.spanId)
    expect(span('cli.step.one').parentSpanContext?.spanId).toBe(command.spanContext().spanId)
  })

  it('is bounded, validates the name and never throws', async () => {
    const { client, spans } = memoryClient(Tier.Anonymous)
    client.recordStep({ name: 'GET /users/42', status: StepStatus.Ok, durationMs: 0 })
    client.recordStep(undefined as never)
    client.recordStep({ name: 'odd', status: 'exploded' as never, durationMs: 0 })
    for (let i = 0; i < MAX_STEPS + 50; i++) {
      client.recordStep({ name: `s${i}`, status: StepStatus.Ok, durationMs: 0 })
    }
    await client.flush()
    expect(spans()).toHaveLength(MAX_STEPS)
    expect(spans()[0]?.attributes[AttrStepStatus]).toBe('error')
  })
})

describe('the events of a command', () => {
  it('carry its trace, including an error recorded once it is over', async () => {
    const { client, span, event } = memoryClient(Tier.Basic)
    client.recordSessionStart()
    client.recordCommandInvocation('testcli scan')
    client.recordFeatureActivated('scan.budget')
    client.recordCommand({ path: 'testcli scan', durationMs: 1, exitCode: 1 })
    client.recordError('testcli scan', ErrorCategory.Network)
    client.recordStep({ name: 'next', status: StepStatus.Ok, durationMs: 0 })
    await client.flush()

    const command = span('cli.command.scan').spanContext()
    for (const name of [
      EventCommandInvoked,
      EventFeatureActivated,
      EventCommandCompleted,
      EventErrorRaised,
    ]) {
      expect(event(name)?.spanContext, name).toMatchObject({
        traceId: command.traceId,
        spanId: command.spanId,
      })
    }
    expect(event(EventSessionStarted)?.spanContext).toBeUndefined()
    expect(span('cli.step.next').spanContext().traceId).not.toBe(command.traceId)
  })
})

describe('a declared outcome', () => {
  it.each([
    ['success', 1, 'success', false],
    ['failure', 0, 'failure', true],
    [undefined, 1, undefined, true],
    ['whatever', 1, undefined, true],
  ])('%s with exit code %i', async (outcome, exitCode, sent, failed) => {
    const { client, span, event } = memoryClient(Tier.Anonymous)
    client.recordCommand({
      path: 'testcli scan',
      durationMs: 1,
      exitCode,
      outcome: outcome as never,
    })
    await client.flush()
    const command = span('cli.command.scan')
    for (const attrs of [command.attributes, event(EventCommandCompleted)?.attributes ?? {}]) {
      expect(attrs[AttrExitCode]).toBe(exitCode)
      expect(attrs[AttrOutcome]).toBe(sent)
    }
    expect(command.status.code === SpanStatusCode.ERROR).toBe(failed)
  })
})

describe('default flags', () => {
  it.each([
    [Tier.Anonymous, undefined],
    [Tier.Basic, ['budget', 'rate']],
  ])('are on the command span at tier %s: %s', async (tier, want) => {
    const { client, span } = memoryClient(tier)
    client.recordCommand({
      path: 'testcli scan',
      defaultFlagNames: ['budget', 'rate'],
      durationMs: 1,
      exitCode: 0,
    })
    await client.flush()
    expect(span('cli.command.scan').attributes[AttrFlagDefaults]).toEqual(want)
  })
})
