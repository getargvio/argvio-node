import { SpanStatusCode } from '@opentelemetry/api'
import type { Context, Counter, Histogram, Tracer } from '@opentelemetry/api'
import { SeverityNumber } from '@opentelemetry/api-logs'
import type { LogAttributes, Logger } from '@opentelemetry/api-logs'
import { LoggerProvider, BatchLogRecordProcessor } from '@opentelemetry/sdk-logs'
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { NodeTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-node'

import type { ClientOptions } from './options.js'
import { DEFAULT_EXPORT_TIMEOUT_MS, resolveConfig } from './options.js'
import type { ConsentProvider } from './consent.js'
import { Service } from './service.js'
import {
  AttrOperationKind,
  AttrOperationName,
  AttrOperationOutcome,
  MetricOperationDuration,
  OperationNames,
  isValidOperationName,
  operationKind,
  operationOutcome,
} from './operation.js'
import type { OperationKind, Outcome } from './operation.js'
import type { ServiceHost, ServiceOptions } from './service.js'
import { buildExporters } from './otlp.js'
import { commandFailed, commandOutcome } from './outcome.js'
import type { CommandOutcome } from './outcome.js'
import { CommandRun, RunIdGenerator } from './run.js'
import { MAX_STEPS, SpanStepPrefix, StepStatus, stepAttrs, stepStatus } from './step.js'
import type { Step } from './step.js'
import { buildResource } from './resource.js'
import { isDoNotTrackRequested } from './consentEnv.js'
import { setDefaultClient } from './defaultClient.js'
import { detectEnvironment } from './environment.js'
import type { AuthState, Lazy } from './sessionFacts.js'
import { resolveAuthState, resolveConfigCustomizedCount } from './sessionFacts.js'
import { Tier, tierAllows, tierToString, isValidTier, RESOURCE_ATTR_TIER } from './tier.js'
import type { ErrorCategory } from './tier.js'
import { ErrorCategory as ErrorCategoryValues, isValidErrorCategory } from './tier.js'
import {
  AttrActivationFeature,
  AttrAuthState,
  AttrCommandName,
  AttrCommandSuggestion,
  AttrConfigCustomizedCount,
  AttrCounterLabel,
  AttrCounterName,
  AttrDimPrefix,
  AttrDurationMs,
  AttrErrorMessage,
  AttrErrorReason,
  AttrErrorStack,
  AttrErrorType,
  AttrExitCode,
  AttrFlagDefaults,
  AttrFlagNames,
  AttrHelpFlag,
  AttrInstallId,
  AttrInstallMethod,
  AttrOutcome,
  AttrMeasureLabel,
  AttrMeasureName,
  AttrPeakRssBytes,
  AttrRuntimeName,
  AttrRuntimeVersion,
  AttrShell,
  AttrStdoutIsTty,
  AttrTerminal,
  AttrCpuTimeMs,
  AttrBinarySizeBytes,
  AttrStartupDurationMs,
  AttrSessionId,
  AttrValueName,
  AttrValueUnit,
  EventCommandCompleted,
  EventCommandInvoked,
  EventCommandUnknown,
  EventErrorRaised,
  EventFeatureActivated,
  EventHelpViewed,
  EventSessionStarted,
  MetricCommandDuration,
  MetricCommandInvocations,
  MetricCounter,
  MetricErrors,
  MetricMeasure,
  MetricValue,
  MAX_ACTIVATION_FEATURE_LENGTH,
  MAX_DEFAULT_FLAG_NAMES,
  MAX_DIMS,
  MEASURE_BUCKET_BOUNDARIES_MS,
  VALUE_BUCKET_BOUNDARIES,
  VALUE_UNITS,
  SpanCommandPrefix,
  commandName,
  isValidIdentifier,
  loadOrCreateInstallId,
  newSessionId,
  readBinarySizeBytes,
  readProcessResourceUsage,
  readStartupDurationMs,
} from './taxonomy.js'
import { MAX_COMMAND_SUGGESTION_LENGTH } from './suggest.js'
import type { Stats } from './safety.js'
import { ARGVIO_DEBUG, DroppedCounters, safeRun } from './safety.js'

/**
 * Identifies this SDK to the OTel SDKs it wraps (tracer/meter/logger name),
 * distinct from the CLI's own resource attributes.
 */
const INSTRUMENTATION_NAME = '@getargvio/argvio'

type Job = () => void | Promise<void>

/**
 * Attribute map used for spans, metrics and log records. `@opentelemetry/api`
 * 1.10 widened its own `Attributes` to `unknown` values, while the logs API
 * still requires `AnyValue`; the stricter logs shape satisfies both.
 */
type Attributes = LogAttributes

/**
 * A small in-process bounded async queue: `push` never blocks the
 * caller, and drops (counted, never applying backpressure) when full.
 * Jobs run on subsequent ticks via `setImmediate`, off the caller's
 * synchronous call stack.
 */
class JobQueue {
  private readonly items: Job[] = []
  private draining = false

  constructor(
    private readonly maxSize: number,
    private readonly counters: DroppedCounters,
  ) {}

  push(job: Job): void {
    if (this.items.length >= this.maxSize) {
      this.counters.queueOverflow++
      return
    }
    this.items.push(job)
    this.scheduleDrain()
  }

  /**
   * Enqueues a control signal (e.g. a drain sentinel) bypassing the size
   * bound, so `waitForDrain` waits for genuine backlog instead of
   * silently racing ahead when the queue happens to be full.
   */
  private pushControl(job: Job): void {
    this.items.push(job)
    this.scheduleDrain()
  }

  private scheduleDrain(): void {
    if (this.draining) return
    this.draining = true
    setImmediate(() => {
      void this.drain()
    })
  }

  private async drain(): Promise<void> {
    for (;;) {
      const job = this.items.shift()
      if (!job) break
      try {
        await job()
      } catch (err) {
        this.counters.recoveredErrors++
        if (ARGVIO_DEBUG) {
          const msg = err instanceof Error ? err.message : '(non-error thrown value)'
          process.stderr.write(`argvio: recovered internal error: ${msg}\n`)
        }
      }
    }
    this.draining = false
  }

  /** Resolves once every job enqueued before this call has finished executing, or `timeoutMs` elapses. */
  async waitForDrain(timeoutMs: number): Promise<void> {
    const done = new Promise<void>((resolve) => {
      this.pushControl(() => {
        resolve()
      })
    })
    await withTimeout(done, timeoutMs)
  }
}

async function withTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
  })
  try {
    await Promise.race([promise, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function isKnownCommandName(value: unknown, known: Iterable<string>): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (value.length > MAX_COMMAND_SUGGESTION_LENGTH) return false
  for (const name of known) if (name === value) return true
  return false
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/** Options for {@link Client.recordCounter}. */
export interface CounterOptions {
  /**
   * Splits the counter into series (e.g. a tool or HTTP verb). A fixed
   * identifier chosen in code, subject to the same rules as the counter name.
   */
  label?: string
}

/** Options for {@link Client.recordDuration}. */
export interface DurationOptions {
  /**
   * Splits the timing into series (e.g. a tool or HTTP verb). A fixed
   * identifier chosen in code, subject to the same rules as the timing name.
   */
  label?: string
}

/** Options for {@link Client.counter} and {@link Client.duration}. */
export interface MetricHandleOptions {
  /** What a {@link Client.value} counts: `'1'` (default), `'By'` or `'%'`. Ignored by other handles. */
  unit?: string
  /**
   * The dimension keys every call passes a value for, at most
   * {@link MAX_DIMS}: `['severity', 'check']`. Fixed identifiers chosen in
   * code, subject to the same rules as the metric name.
   */
  dims?: readonly string[]
}

/** One value per dimension key declared on a handle. */
export type DimValues = Readonly<Record<string, string>>

/** A vendor-defined counter with named dimensions, from {@link Client.counter}. */
export interface CounterHandle {
  /**
   * Adds `n` (a positive integer) with one value per declared dimension.
   * A call with a missing, extra or invalid value is dropped. Never throws.
   */
  add(n: number, values?: DimValues): void
}

/** A vendor-defined timing with named dimensions, from {@link Client.duration}. */
export interface DurationHandle {
  /**
   * Records `ms` (finite, greater than zero) with one value per declared
   * dimension. A call with a missing, extra or invalid value is dropped.
   * Never throws.
   */
  record(ms: number, values?: DimValues): void
}

/** A vendor-defined per-run value with named dimensions, from {@link Client.value}. */
export interface ValueHandle {
  /**
   * Records `v` for one run (finite, not negative; zero is valid and
   * expected) with one value per declared dimension. A call with a
   * missing, extra or invalid value is dropped. Never throws.
   */
  record(v: number, values?: DimValues): void
}

/** One completed command, for {@link Client.recordCommand}. */
export interface CommandResult {
  /** The full command path, as for {@link Client.recordCommandInvocation}. */
  path: string
  /** Names (never values) of the flags the user set. Only sent at `Tier.Basic`+. */
  flagNames?: readonly string[]
  /**
   * Names of the other flags the command accepts, which it ran with the
   * default of. Never their values, which may be computed on the user's
   * machine. Only sent at `Tier.Basic`+, at most 256.
   */
  defaultFlagNames?: readonly string[]
  /** When the command began, in epoch milliseconds. Defaults to `durationMs` before now. */
  startMs?: number
  /** How long the command ran, in milliseconds. */
  durationMs: number
  /** The command's exit code. It is always reported as given. */
  exitCode: number
  /**
   * Whether the command failed, when `exitCode` doesn't say it. Omitted, or
   * anything but a `CommandOutcome`, any non-zero `exitCode` is a failure.
   */
  outcome?: CommandOutcome | undefined
}

interface ClientParams {
  cliName?: string
  installIdPath?: string | undefined
  installMethod?: string | undefined
  configCustomizedCount?: Lazy<number> | undefined
  authState?: Lazy<AuthState> | undefined
  tracer?: Tracer
  idGenerator?: RunIdGenerator
  disabled: boolean
  initError: Error | null
  tier: Tier
  queueSize: number
  shutdownTimeoutMs: number
  exportTimeoutMs?: number
  consentProvider?: ConsentProvider | undefined
  defaultTier?: Tier
  tracerProvider?: NodeTracerProvider
  meterProvider?: MeterProvider
  loggerProvider?: LoggerProvider
  logger?: Logger
  latencyHist?: Histogram
  invocationsCounter?: Counter
  errorEventsCounter?: Counter
  productCounter?: Counter
  measureHist?: Histogram
  valueHist?: Histogram
  operationHist?: Histogram
}

/**
 * The entry point for emitting telemetry. Every method is safe to call
 * on a disabled Client (explicitly disabled, `DO_NOT_TRACK`/`ARGVIO_DISABLED`,
 * or degraded due to a construction error) — vendors never need to
 * check `disabled` before using a Client.
 *
 * Construct via {@link createClient}, never directly.
 */
export class Client {
  /**
   * The consent tier in force: the one resolved for this process, or a
   * lower one a long-running command re-read since (see
   * {@link Client.startService}). It never goes up.
   */
  get tier(): Tier {
    return this.currentTier
  }
  private currentTier: Tier
  private readonly consentProvider: ConsentProvider | undefined
  private readonly defaultTier: Tier
  private readonly exportTimeoutMs: number
  private activeService: Service | undefined
  readonly disabled: boolean
  /** Set if construction encountered a problem; the Client still degrades to a safe disabled no-op. */
  readonly initError: Error | null

  private readonly counters = new DroppedCounters()
  private readonly queue: JobQueue
  private readonly shutdownTimeoutMs: number
  private shuttingDown = false
  private shutdownStarted = false
  private sessionId: string | undefined
  private sessionStarted = false
  private readonly cliName: string
  private readonly installIdPath: string | undefined
  private readonly installMethod: string | undefined
  private readonly configCustomizedCount: Lazy<number> | undefined
  private readonly authState: Lazy<AuthState> | undefined
  private installId: string | undefined
  private installIdLoading = false
  private readonly activatedFeatures = new Set<string>()
  private readonly tracer: Tracer | undefined
  private readonly idGenerator: RunIdGenerator
  /** The last command started, undefined before the first. */
  private run: CommandRun | undefined

  private readonly tracerProvider: NodeTracerProvider | undefined
  private readonly meterProvider: MeterProvider | undefined
  private readonly loggerProvider: LoggerProvider | undefined
  private readonly logger: Logger | undefined
  private readonly latencyHist: Histogram | undefined
  private readonly invocationsCounter: Counter | undefined
  private readonly errorEventsCounter: Counter | undefined
  private readonly productCounter: Counter | undefined
  private readonly measureHist: Histogram | undefined
  private readonly valueHist: Histogram | undefined
  private readonly operationHist: Histogram | undefined
  private readonly operationNames = new OperationNames()
  private lastCommandName: string | undefined

  /** @internal use {@link createClient} */
  constructor(params: ClientParams) {
    this.disabled = params.disabled
    this.initError = params.initError
    this.currentTier = params.tier
    this.consentProvider = params.consentProvider
    this.defaultTier = params.defaultTier ?? Tier.Anonymous
    this.exportTimeoutMs = params.exportTimeoutMs ?? DEFAULT_EXPORT_TIMEOUT_MS
    this.shutdownTimeoutMs = params.shutdownTimeoutMs
    this.queue = new JobQueue(params.queueSize, this.counters)
    this.tracerProvider = params.tracerProvider
    this.meterProvider = params.meterProvider
    this.loggerProvider = params.loggerProvider
    this.logger = params.logger
    this.latencyHist = params.latencyHist
    this.invocationsCounter = params.invocationsCounter
    this.errorEventsCounter = params.errorEventsCounter
    this.productCounter = params.productCounter
    this.measureHist = params.measureHist
    this.valueHist = params.valueHist
    this.operationHist = params.operationHist
    this.cliName = params.cliName ?? ''
    this.installIdPath = params.installIdPath
    this.installMethod = params.installMethod
    this.configCustomizedCount = params.configCustomizedCount
    this.authState = params.authState
    this.tracer = params.tracer
    this.idGenerator = params.idGenerator ?? new RunIdGenerator()
  }

  private enabled(): boolean {
    return !this.disabled && !this.shuttingDown
  }

  /** A snapshot of in-process counters about dropped records. Never sent over the network. */
  stats(): Stats {
    return this.counters.snapshot()
  }

  private gate(required: Tier): boolean {
    if (!this.enabled()) return false
    if (!tierAllows(this.tier, required)) {
      this.counters.belowTierCeil++
      return false
    }
    return true
  }

  private tierAttr(): Record<string, string> {
    return { [RESOURCE_ATTR_TIER]: tierToString(this.tier) }
  }

  private emitEvent(
    name: string,
    severity: SeverityNumber,
    attributes: Attributes = {},
    context?: Context,
  ): void {
    this.queue.push(() => {
      this.emitEventNow(name, severity, attributes, context)
    })
  }

  /** The command being run, started here if `recordCommandInvocation` was not called. */
  private currentRun(): CommandRun {
    if (!this.run || this.run.ended) this.run = new CommandRun()
    return this.run
  }

  /** `context` is a command's, for an event that belongs to one. */
  private emitEventNow(
    name: string,
    severity: SeverityNumber,
    attributes: Attributes = {},
    context?: Context,
  ): void {
    this.logger?.emit({
      ...(context && { context }),
      eventName: name,
      timestamp: Date.now(),
      severityNumber: severity,
      attributes: { ...this.tierAttr(), ...attributes },
    })
  }

  private name(commandPath: string): string {
    return commandName(this.cliName, commandPath)
  }

  /**
   * Lazily generates a session correlation ID at `Tier.Basic`+. A random,
   * non-persistent identifier scoped to a single process invocation —
   * not a user or device identifier.
   */
  private ensureSessionId(): string {
    if (!tierAllows(this.tier, Tier.Basic)) return ''
    if (this.sessionId === undefined) {
      this.sessionId = newSessionId()
    }
    return this.sessionId
  }

  /** Reads or creates the install ID once. May touch the file system: call it from a queued job. */
  private loadInstallId(): string {
    this.installId ??= loadOrCreateInstallId(this.installIdPath)
    return this.installId
  }

  /**
   * The install ID attribute for a vendor metric data point (counter,
   * duration, value), so the server can count the installs a metric
   * reached: only at `Tier.Basic` and above, and only once the ID is
   * loaded. Metric calls run on the caller's stack, so loading is never done
   * here: the first call queues it, and data points recorded before it
   * finishes go without it, which the server reports as lower coverage.
   */
  private metricInstallAttrs(): Attributes {
    if (!tierAllows(this.tier, Tier.Basic)) return {}
    if (this.installId !== undefined) {
      return this.installId ? { [AttrInstallId]: this.installId } : {}
    }
    if (!this.installIdLoading) {
      this.installIdLoading = true
      this.queue.push(() => {
        this.loadInstallId()
      })
    }
    return {}
  }

  /**
   * The session and install ID attributes for a record, empty below
   * `Tier.Basic`. May read or create the install ID file, so call it from
   * inside a queued job rather than on the caller's stack.
   */
  private identityAttrs(sessionId: string): Attributes {
    const attrs: Attributes = {}
    if (sessionId) attrs[AttrSessionId] = sessionId
    if (tierAllows(this.tier, Tier.Basic)) {
      const id = this.loadInstallId()
      if (id) attrs[AttrInstallId] = id
    }
    return attrs
  }

  /**
   * Records the start of a CLI process session, which is what the server
   * counts sessions, active installs and retention from. Call it as early
   * as possible (the yargs/commander integrations do it for you); only the
   * first call per Client emits anything.
   *
   * At `Tier.Anonymous` the event carries no identifiers. At `Tier.Basic`+
   * it also carries the per-process session ID and the install ID, a
   * random UUID persisted in the CLI's config directory the first time it
   * is needed — never derived from the user or machine.
   *
   * At `Tier.Basic`+ it also carries startup overhead
   * (`cli.startup.duration_ms`): the time from process start to this call,
   * so it covers module loading and framework setup. Call it just before
   * the command runs, as the integrations do. And when running as a Node
   * single executable application, it carries the binary's size
   * (`cli.binary.size_bytes`). Either is omitted if unavailable, never 0.
   *
   * Also at `Tier.Basic`+, read locally from the environment with no
   * subprocess: the shell (`cli.shell`) and terminal emulator
   * (`cli.terminal`), each mapped to a small fixed vocabulary rather than
   * sent raw; whether stdout is a TTY (`cli.stdout.is_tty`); and the runtime
   * (`cli.runtime.name`, `cli.runtime.version`). Anything that can't be
   * detected is omitted.
   *
   * Also at `Tier.Basic`+, the vendor-supplied `configCustomizedCount`
   * (`cli.config.customized_count`) and `authState` (`cli.auth.state`)
   * options, when set. A callback is evaluated here, once, and only at a tier
   * that sends it; one that throws or returns an invalid value omits the
   * attribute.
   */
  recordSessionStart(): void {
    safeRun(() => {
      if (!this.enabled() || this.sessionStarted) return
      this.sessionStarted = true
      const sessionId = this.ensureSessionId()
      const basic = tierAllows(this.tier, Tier.Basic)
      // Read now rather than in the queued job, which runs on a later tick.
      const startupMs = basic ? readStartupDurationMs() : undefined
      const environment = basic ? detectEnvironment() : undefined
      const configCustomizedCount = basic
        ? resolveConfigCustomizedCount(this.configCustomizedCount)
        : undefined
      const authState = basic ? resolveAuthState(this.authState) : undefined
      this.queue.push(() => {
        const attrs = this.identityAttrs(sessionId)
        if (startupMs !== undefined) attrs[AttrStartupDurationMs] = startupMs
        if (environment?.shell !== undefined) attrs[AttrShell] = environment.shell
        if (environment?.terminal !== undefined) attrs[AttrTerminal] = environment.terminal
        if (environment?.stdoutIsTty !== undefined) {
          attrs[AttrStdoutIsTty] = environment.stdoutIsTty
        }
        if (environment?.runtimeName !== undefined && environment.runtimeVersion !== undefined) {
          attrs[AttrRuntimeName] = environment.runtimeName
          attrs[AttrRuntimeVersion] = environment.runtimeVersion
        }
        if (configCustomizedCount !== undefined) {
          attrs[AttrConfigCustomizedCount] = configCustomizedCount
        }
        if (authState !== undefined) attrs[AttrAuthState] = authState
        if (basic) {
          const sizeBytes = readBinarySizeBytes()
          if (sizeBytes !== undefined) attrs[AttrBinarySizeBytes] = sizeBytes
        }
        if (this.installMethod) attrs[AttrInstallMethod] = this.installMethod
        this.emitEventNow(EventSessionStarted, SeverityNumber.INFO, attrs)
      })
    }, this.counters)
  }

  /**
   * Records that a command began executing. `commandPath` should be the
   * full command path (e.g. `"mycli sub subsub"`); it is reported as the
   * dotted command name (`"sub.subsub"`). `flagNames` is the list of flag
   * *names* the user set — never flag values, which this SDK never
   * accepts anywhere in the taxonomy.
   *
   * The command name is recorded at every tier; flag names and the
   * session ID at `Tier.Basic`+.
   */
  recordCommandInvocation(commandPath: string, flagNames: readonly string[] = []): void {
    safeRun(() => {
      if (!this.enabled()) return
      const attrs: Attributes = { [AttrCommandName]: this.name(commandPath) }
      if (tierAllows(this.tier, Tier.Basic) && flagNames.length > 0) {
        attrs[AttrFlagNames] = [...flagNames]
      }
      const sessionId = this.ensureSessionId()
      const run = (this.run = new CommandRun())
      this.queue.push(() => {
        this.emitEventNow(
          EventCommandInvoked,
          SeverityNumber.INFO,
          { ...attrs, ...this.identityAttrs(sessionId) },
          run.context,
        )
      })
    }, this.counters)
  }

  /**
   * Records a completed command: a `cli.command.<name>` span covering its
   * execution, plus the `cli.command.invocations` and
   * `cli.command.duration` metrics. This is what the server's command
   * frequency, latency, error-rate and exit-code dashboards are built
   * from, so call it once for every command that ran (the integrations
   * do). Available at every tier; flag names, peak memory and CPU time
   * only at `Tier.Basic`+.
   *
   * Peak memory (`cli.process.peak_rss_bytes`) and CPU time
   * (`cli.process.cpu_time_ms`) are read once from the process, so they are
   * process-wide and cumulative: right for a CLI that runs one command per
   * process, but in a long-lived or multi-command process each call
   * reports totals since the process started. A measure the platform can't
   * provide is omitted.
   */
  recordCommand(result: CommandResult): void {
    safeRun(() => {
      if (!this.enabled()) return
      const durationMs = Math.max(0, result.durationMs)
      const startMs = result.startMs ?? Date.now() - durationMs
      const name = this.name(result.path)
      const attrs: Attributes = {
        ...this.tierAttr(),
        [AttrCommandName]: name,
        [AttrExitCode]: result.exitCode,
      }
      const outcome = commandOutcome(result.outcome)
      const outcomeAttrs: Attributes = outcome ? { [AttrOutcome]: outcome } : {} // not on the metrics
      const spanAttrs: Attributes = {
        ...attrs,
        ...outcomeAttrs,
        [AttrDurationMs]: Math.round(durationMs),
      }
      if (tierAllows(this.tier, Tier.Basic) && result.flagNames && result.flagNames.length > 0) {
        spanAttrs[AttrFlagNames] = [...result.flagNames]
      }
      if (tierAllows(this.tier, Tier.Basic)) {
        const defaults = (result.defaultFlagNames ?? []).slice(0, MAX_DEFAULT_FLAG_NAMES)
        if (defaults.length > 0) spanAttrs[AttrFlagDefaults] = defaults
        // Read now, as the command completes, rather than in the queued job,
        // which runs on a later tick.
        const { peakRssBytes, cpuTimeMs } = readProcessResourceUsage()
        if (peakRssBytes !== undefined) spanAttrs[AttrPeakRssBytes] = peakRssBytes
        if (cpuTimeMs !== undefined) spanAttrs[AttrCpuTimeMs] = cpuTimeMs
      }
      const sessionId = this.ensureSessionId()
      const run = this.currentRun()
      run.ended = true
      this.queue.push(() => {
        const span = this.idGenerator.startAs(run, () =>
          this.tracer?.startSpan(
            SpanCommandPrefix + name,
            { startTime: startMs, attributes: spanAttrs },
            run.parent,
          ),
        )
        if (commandFailed(outcome, result.exitCode)) span?.setStatus({ code: SpanStatusCode.ERROR })
        span?.end(startMs + durationMs)
        this.invocationsCounter?.add(1, attrs)
        this.latencyHist?.record(durationMs, attrs)

        // The completed event ties the outcome to the session and install,
        // which the span can't carry; the server's activation and friction
        // views are built from it.
        this.emitEventNow(
          EventCommandCompleted,
          SeverityNumber.INFO,
          {
            [AttrCommandName]: name,
            [AttrExitCode]: result.exitCode,
            ...outcomeAttrs,
            [AttrDurationMs]: Math.round(durationMs),
            ...this.identityAttrs(sessionId),
          },
          run.context,
        )
      })
    }, this.counters)
  }

  /**
   * Records one step of the running command (a check of a scan, a phase of a
   * build) as a `cli.step.<name>` span, child of the span `recordCommand`
   * emits when the command ends. Call it when the step is over, before the
   * command ends.
   *
   * Report a step repeated over many items once, with `runs`: at most
   * {@link MAX_STEPS} steps are recorded per command. An invalid `name` drops
   * the step, an invalid `reason` or finding only itself. Steps are for
   * commands that end; a long-running process uses {@link recordOperation}.
   *
   * **Accepted at every tier**, like counters: names, reasons and findings
   * must be fixed identifiers chosen in code, never user input. Never throws,
   * and does nothing on a disabled Client.
   */
  recordStep(step: Step): void {
    safeRun(() => {
      if (!isValidIdentifier(step.name) || !this.gate(Tier.Anonymous)) return
      const run = this.currentRun()
      if (++run.steps > MAX_STEPS) return
      const durationMs = Math.max(0, step.durationMs)
      const startMs = step.startMs ?? Date.now() - durationMs
      const status = stepStatus(step.status)
      const attributes: Attributes = { ...this.tierAttr(), ...stepAttrs(step) }
      this.queue.push(() => {
        const span = this.tracer?.startSpan(
          SpanStepPrefix + step.name,
          { startTime: startMs, attributes },
          run.context,
        )
        if (status === StepStatus.Ok) span?.setStatus({ code: SpanStatusCode.OK })
        if (status === StepStatus.Error) span?.setStatus({ code: SpanStatusCode.ERROR })
        span?.end(startMs + durationMs)
      })
    }, this.counters)
  }

  /**
   * Records that the user used one of the vendor's features, so the server
   * can tell which features an install has adopted and how soon after
   * installing. Emitted at `Tier.Basic`+ only; nothing is sent at
   * `Tier.Anonymous`. The event carries the feature name, the command name
   * when `commandPath` is given, and the session and install IDs.
   *
   * `feature` must be a fixed identifier chosen by the vendor in code
   * (e.g. `"export-csv"`), **never user input** such as a flag value, path
   * or argument. It is truncated to the server's 64 character limit.
   *
   * Each feature is reported at most once per process, however often this
   * is called, to keep volume down. The server derives "first use" per
   * install itself, so repeat reports within a run add nothing.
   */
  recordFeatureActivated(feature: string, commandPath?: string): void {
    safeRun(() => {
      if (!this.gate(Tier.Basic)) return
      const name = feature.slice(0, MAX_ACTIVATION_FEATURE_LENGTH)
      if (!name || this.activatedFeatures.has(name)) return
      this.activatedFeatures.add(name)
      const attrs: Attributes = { [AttrActivationFeature]: name }
      if (commandPath) attrs[AttrCommandName] = this.name(commandPath)
      const sessionId = this.ensureSessionId()
      const context = this.run?.context
      this.queue.push(() => {
        this.emitEventNow(
          EventFeatureActivated,
          SeverityNumber.INFO,
          { ...attrs, ...this.identityAttrs(sessionId) },
          context,
        )
      })
    }, this.counters)
  }

  /** Records that a command's help output was requested (`-h`/`--help` or an explicit help command). */
  recordHelpFlagUsage(commandPath: string): void {
    safeRun(() => {
      if (!this.gate(Tier.Anonymous)) return
      this.emitEvent(EventHelpViewed, SeverityNumber.INFO, {
        [AttrCommandName]: this.name(commandPath),
        [AttrHelpFlag]: 'help',
      })
    }, this.counters)
  }

  /**
   * Records an attempt to run a command that does not exist, for the
   * server's unknown-command rate and its "did you mean" ranking. It is not a
   * command invocation, so call it instead of {@link recordCommand} and
   * {@link recordError} for the failed lookup (the integrations do). Emitted
   * at every tier as a bare event with no identifiers.
   *
   * `suggestion` is the nearest known command to what the user typed, as a
   * dotted command name (`"deploy.push"`, the same string `recordCommand`
   * reports), and is sent at `Tier.Basic`+ only. **What the user typed is
   * arbitrary input and may hold secrets or personal data: never pass it, or
   * anything derived from it.** To make that structural, a suggestion is only
   * sent if it is one of `knownCommands`, the CLI's registered command names;
   * with no `knownCommands`, or a value outside them, or one over the
   * server's 128 byte limit, it is dropped and the attempt is sent without it.
   * {@link nearestCommand} picks a suggestion that satisfies this.
   *
   * Never throws, and does nothing on a disabled Client.
   */
  recordUnknownCommand(suggestion?: string, knownCommands: Iterable<string> = []): void {
    safeRun(() => {
      if (!this.enabled()) return
      const attrs: Attributes = {}
      if (tierAllows(this.tier, Tier.Basic) && isKnownCommandName(suggestion, knownCommands)) {
        attrs[AttrCommandSuggestion] = suggestion
      }
      this.queue.push(() => {
        this.emitEventNow(EventCommandUnknown, SeverityNumber.INFO, attrs)
      })
    }, this.counters)
  }

  /**
   * Records that a command failed with an error, classified by
   * `category` rather than its raw message or stack trace — this is
   * deliberately the only error-recording capability available below
   * `Tier.OptIn`. Raw error detail is only reachable via {@link optIn}.
   *
   * At every tier this counts the error on the `cli.errors` metric by
   * command. At `Tier.Basic`+ the category is attached as the error type
   * and a `cli.error.raised` event is emitted too, tied to the session and
   * install.
   *
   * `reason` is an optional, finer classification from a fixed vocabulary
   * you define (e.g. `"no-token"`, `"invalid-url"`), sent at `Tier.Basic`+
   * as `cli.error.reason` on both of those. It must be an identifier chosen
   * in code, **never error text or user input**: this SDK does not scrub it.
   * It must match `^[a-z0-9][a-z0-9._-]*$` and be at most 64 bytes; one that
   * doesn't is dropped (the error is still recorded, without a reason).
   */
  recordError(
    commandPath: string,
    category: ErrorCategory = ErrorCategoryValues.Unknown,
    reason?: string,
  ): void {
    safeRun(() => {
      if (!this.enabled()) return
      const cat = isValidErrorCategory(category) ? category : ErrorCategoryValues.Unknown
      const basic = tierAllows(this.tier, Tier.Basic)
      const attrs: Attributes = { [AttrCommandName]: this.name(commandPath) }
      if (basic) {
        attrs[AttrErrorType] = cat
        if (isValidIdentifier(reason)) attrs[AttrErrorReason] = reason
      }
      const sessionId = this.ensureSessionId()
      const context = this.run?.context
      this.queue.push(() => {
        this.errorEventsCounter?.add(1, { ...this.tierAttr(), ...attrs })
        if (basic) {
          this.emitEventNow(
            EventErrorRaised,
            SeverityNumber.ERROR,
            { ...attrs, ...this.identityAttrs(sessionId) },
            context,
          )
        }
      })
    }, this.counters)
  }

  /**
   * Adds `n` to a vendor-defined counter, sent as the `cli.counter` metric
   * with the `cli.counter.name` and, if given, `cli.counter.label`
   * attributes. Increments are summed in memory: one data point per name
   * and label is sent at each export, however often this is called, so it
   * is cheap in a hot loop.
   *
   * **Counters are accepted at the anonymous tier.** They are sent at every
   * tier, including `Tier.Anonymous` and in CI, even when the user has made
   * no consent choice. Nothing identifies the user, but `name` and `label`
   * are strings you choose, so a mistake here puts text into anonymous
   * data. They must be fixed identifiers chosen in code, **never user
   * input, file paths, host names, URLs, tokens or anything derived from
   * them**. This SDK does not scrub them.
   *
   * `name` and `label` must match `^[a-z0-9][a-z0-9._-]*$` and be at most
   * 64 bytes. If either does not, nothing is recorded: the increment is
   * dropped, not trimmed or sent without its label. `n` must be a positive
   * integer; anything else is ignored. The server caps the number of
   * distinct names and labels per tenant and folds the rest into `other`.
   *
   * Never throws, and does nothing on a disabled Client.
   */
  recordCounter(name: string, n: number, options: CounterOptions = {}): void {
    safeRun(() => {
      if (!this.gate(Tier.Anonymous)) return
      if (!isValidIdentifier(name)) return
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) return
      const label = options?.label
      if (label !== undefined && !isValidIdentifier(label)) return
      const attrs: Attributes = { ...this.tierAttr(), [AttrCounterName]: name }
      if (label !== undefined) attrs[AttrCounterLabel] = label
      // Straight into the OTel counter, not the job queue: it sums per
      // attribute set in memory, so a hot loop neither allocates a record
      // per call nor overflows the queue.
      this.productCounter?.add(n, { ...attrs, ...this.metricInstallAttrs() })
    }, this.counters)
  }

  /**
   * Records how long something took, in milliseconds, for a vendor-defined
   * timing. It is sent as the `cli.measure` histogram with the
   * `cli.measure.name` and, if given, `cli.measure.label` attributes.
   * Values are aggregated in memory into fixed buckets (1, 5, 10, 50, 100,
   * 500, 1000, 5000, 10000, 60000 and 300000 ms): one data point per name
   * and label is sent at each export, however often this is called, so it
   * is cheap in a hot loop.
   *
   * **Timings are accepted at the anonymous tier.** They are sent at every
   * tier, including `Tier.Anonymous` and in CI, even when the user has made
   * no consent choice. Nothing identifies the user, but `name` and `label`
   * are strings you choose, so a mistake here puts text into anonymous
   * data. They must be fixed identifiers chosen in code, **never user
   * input, file paths, host names, URLs, tokens or anything derived from
   * them**. This SDK does not scrub them.
   *
   * `name` and `label` must match `^[a-z0-9][a-z0-9._-]*$` and be at most
   * 64 bytes. If either does not, nothing is recorded: the timing is
   * dropped, not trimmed or sent without its label. `ms` must be a finite
   * number greater than zero; anything else is ignored. The server caps the
   * number of distinct names and labels per tenant and folds the rest into
   * `other`.
   *
   * Never throws, and does nothing on a disabled Client.
   */
  recordDuration(name: string, ms: number, options: DurationOptions = {}): void {
    safeRun(() => {
      if (!this.gate(Tier.Anonymous)) return
      if (!isValidIdentifier(name)) return
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return
      const label = options?.label
      if (label !== undefined && !isValidIdentifier(label)) return
      const attrs: Attributes = { ...this.tierAttr(), [AttrMeasureName]: name }
      if (label !== undefined) attrs[AttrMeasureLabel] = label
      // Straight into the OTel histogram, not the job queue, for the same
      // reason as recordCounter: it aggregates per attribute set in memory.
      this.measureHist?.record(ms, { ...attrs, ...this.metricInstallAttrs() })
    }, this.counters)
  }

  /**
   * Returns a handle on the vendor counter `name`, for counts split by up
   * to {@link MAX_DIMS} named dimensions ("vulnerabilities found, by
   * severity and check"), which one label can't express:
   *
   * ```ts
   * const vulns = client.counter('vulns.found', { dims: ['severity', 'check'] })
   * vulns.add(1, { severity: 'high', check: 'bola' })
   * ```
   *
   * Each value is sent as a `cli.dim.<key>` attribute on the same
   * `cli.counter` metric as {@link recordCounter}, summed in memory per
   * name and dimension values.
   *
   * **Dimensions are accepted at the anonymous tier**, like counters: the
   * name, keys and values must be fixed identifiers chosen in code, **never
   * user input, file paths, host names, URLs, tokens or anything derived
   * from them**. Each must match `^[a-z0-9][a-z0-9._-]*$` and be at most 64
   * bytes. A handle with an invalid or repeated key, or more than
   * {@link MAX_DIMS} keys, drops every call; a call whose values don't
   * match the declared keys exactly, or with an invalid value, is dropped
   * rather than sent without it.
   *
   * Never throws, and does nothing on a disabled Client.
   */
  counter(name: string, options: MetricHandleOptions = {}): CounterHandle {
    const keys = handleKeys(name, options)
    return {
      add: (n: number, values: DimValues = {}) => {
        safeRun(() => {
          if (keys === undefined || !this.gate(Tier.Anonymous)) return
          if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) return
          const attrs = dimAttrs(keys, values)
          if (attrs === undefined) return
          this.productCounter?.add(n, {
            ...this.tierAttr(),
            [AttrCounterName]: name,
            ...attrs,
            ...this.metricInstallAttrs(),
          })
        }, this.counters)
      },
    }
  }

  /**
   * Returns a handle on the vendor timing `name`, for durations split by up
   * to {@link MAX_DIMS} named dimensions:
   *
   * ```ts
   * const scanTime = client.duration('scan.run', { dims: ['target'] })
   * scanTime.record(elapsedMs, { target: 'openapi' })
   * ```
   *
   * Sent on the same `cli.measure` histogram as {@link recordDuration}, with
   * the same rules and warning as {@link counter}.
   */
  duration(name: string, options: MetricHandleOptions = {}): DurationHandle {
    const keys = handleKeys(name, options)
    return {
      record: (ms: number, values: DimValues = {}) => {
        safeRun(() => {
          if (keys === undefined || !this.gate(Tier.Anonymous)) return
          if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return
          const attrs = dimAttrs(keys, values)
          if (attrs === undefined) return
          this.measureHist?.record(ms, {
            ...this.tierAttr(),
            [AttrMeasureName]: name,
            ...attrs,
            ...this.metricInstallAttrs(),
          })
        }, this.counters)
      },
    }
  }

  /**
   * Returns a handle on the vendor value `name`: a quantity recorded once
   * per run, such as findings per scan, operations scanned or spec size,
   * which a counter's running total loses. Sent as the `cli.value`
   * histogram, so the server keeps its distribution: percentiles, mean and
   * the hit rate, the share of runs that recorded more than zero.
   *
   * ```ts
   * const perScan = client.value('scan.findings', { dims: ['severity'] })
   * perScan.record(0, { severity: 'critical' }) // zeros matter
   * ```
   *
   * **Record zeros**: a run that records nothing isn't counted at all.
   * Accepted at the anonymous tier, with the same rules and warning as
   * {@link counter}; `unit` must be `'1'`, `'By'` or `'%'`, or every call
   * is dropped.
   */
  value(name: string, options: MetricHandleOptions = {}): ValueHandle {
    let keys = handleKeys(name, options)
    const unit = options?.unit ?? '1'
    if (!(VALUE_UNITS as readonly string[]).includes(unit)) keys = undefined
    return {
      record: (v: number, values: DimValues = {}) => {
        safeRun(() => {
          if (keys === undefined || !this.gate(Tier.Anonymous)) return
          if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return
          const attrs = dimAttrs(keys, values)
          if (attrs === undefined) return
          this.valueHist?.record(v, {
            ...this.tierAttr(),
            [AttrValueName]: name,
            [AttrValueUnit]: unit,
            ...attrs,
            ...this.metricInstallAttrs(),
          })
        }, this.counters)
      },
    }
  }

  /**
   * Returns an {@link OptInScope} if, and only if, this Client's resolved
   * consent tier is `Tier.OptIn`; otherwise returns `undefined`. There is
   * no other way to reach raw error detail (message, stack trace)
   * anywhere in this package — it's structurally impossible to pass that
   * data through {@link recordError}'s signature.
   */
  optIn(): OptInScope | undefined {
    if (this.enabled() && this.tier === Tier.OptIn) return new OptInScope(this)
    return undefined
  }

  /** @internal called only by {@link OptInScope}. */
  _recordErrorDetail(commandPath: string, err: Error, stack?: string): void {
    safeRun(() => {
      if (!this.gate(Tier.OptIn)) return
      const attrs: Attributes = {
        [AttrCommandName]: this.name(commandPath),
        [AttrErrorMessage]: err.message,
      }
      if (stack) attrs[AttrErrorStack] = stack
      this.emitEvent(EventErrorRaised, SeverityNumber.ERROR, attrs, this.run?.context)
    }, this.counters)
  }

  /**
   * Records one operation a long-running process handled: an HTTP route, an
   * RPC method, a job. Calls are aggregated per name, kind, outcome and
   * command into a histogram of their durations (the `cli.measure` bucket
   * bounds, in milliseconds), exported periodically, so a call per request
   * is cheap and never produces one record per request. `httpHandler`,
   * `expressMiddleware` and `fastifyPlugin` call it for you.
   *
   * **Names are templates**: `"GET /users/{id}"`, `"/pkg.Service/Method"`,
   * `"job.reindex"` — never a concrete path or query string. Operations are
   * accepted at the anonymous tier. The SDK drops a call whose name doesn't
   * match `^[A-Za-z0-9/][A-Za-z0-9 ._/{}:*-]*$` or is longer than 128
   * characters, and once the Client has recorded 200 distinct names it
   * records new ones as `other`. An invalid kind is sent as `other`, an
   * invalid outcome as `server_error`; a negative or non-finite duration
   * counts as 0. At `Tier.Basic`+ the data point carries the install ID, so
   * the server can count the installs using each operation.
   *
   * Never throws, and does nothing on a disabled Client.
   */
  recordOperation(name: string, kind: OperationKind, outcome: Outcome, durationMs: number): void {
    safeRun(() => {
      if (!this.gate(Tier.Anonymous) || !isValidOperationName(name)) return
      const ms =
        typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
          ? durationMs
          : 0
      const attrs: Attributes = {
        ...this.tierAttr(),
        [AttrOperationName]: this.operationNames.admit(name),
        [AttrOperationKind]: operationKind(kind),
        [AttrOperationOutcome]: operationOutcome(outcome),
      }
      if (this.lastCommandName !== undefined) attrs[AttrCommandName] = this.lastCommandName
      this.operationHist?.record(ms, { ...attrs, ...this.metricInstallAttrs() })
    }, this.counters)
  }

  /**
   * Begins a service run for a long-running command (`serve`, a daemon, a
   * watcher): the counterpart, for a process that runs for hours or days,
   * of the `recordCommand` a short command gets when it ends.
   * `commandPath` is the full command path, as for
   * `recordCommandInvocation`.
   *
   * It records the session start (if not done yet), sends
   * `cli.service.started` with the heartbeat interval and the deployment
   * kind, and from then on a `cli.service.heartbeat` every interval with
   * the uptime and, at `Tier.Basic`+, the process's current and peak
   * resident memory and CPU time. Each lifecycle event is flushed when
   * sent. Call {@link Service.stop} when the command ends; a process killed
   * before that stops sending heartbeats, which the server counts as lost.
   *
   * Don't call `recordCommand` for the same command (the integrations
   * don't): a service run is not a command invocation, and its duration
   * would skew command latency.
   *
   * At each heartbeat the Client calls its `consentProvider` again. If the
   * user lowered their tier, the lower tier applies from then on to every
   * record the Client sends; a higher one takes a restart.
   *
   * On a disabled Client it returns a Service that does nothing.
   */
  startService(commandPath: string, options: ServiceOptions = {}): Service {
    let svc: Service | undefined
    safeRun(() => {
      if (this.enabled()) this.recordSessionStart()
      svc = new Service(
        this.enabled() ? this.serviceHost() : undefined,
        commandPath,
        options,
        readProcessResourceUsage,
      )
      this.lastCommandName = this.name(commandPath)
    }, this.counters)
    svc ??= new Service(undefined, commandPath, options, readProcessResourceUsage)
    this.activeService = svc
    return svc
  }

  /** The Service most recently started with {@link Client.startService}, if any. */
  get service(): Service | undefined {
    return this.activeService
  }

  private serviceHost(): ServiceHost {
    return {
      exportTimeoutMs: this.exportTimeoutMs,
      enabled: () => this.enabled(),
      allowsBasic: () => tierAllows(this.tier, Tier.Basic),
      commandName: (path) => this.name(path),
      emit: (event, attributes) => {
        const sessionId = this.ensureSessionId()
        this.queue.push(() => {
          this.emitEventNow(event, SeverityNumber.INFO, {
            ...attributes,
            ...this.identityAttrs(sessionId),
          })
        })
      },
      recheckConsent: () => {
        this.recheckConsent()
      },
      flush: (timeoutMs) => this.flush(timeoutMs),
      gauge: (name, unit) => {
        const handle = this.value(name, unit === undefined ? {} : { unit })
        return (v) => {
          handle.record(v)
        }
      },
    }
  }

  /**
   * Re-reads the consent provider, if there is one, and lowers the tier in
   * force when the user lowered theirs. A higher tier is ignored until the
   * process restarts, so one process never sends more than it started with.
   */
  private recheckConsent(): void {
    if (!this.consentProvider) return
    let next: Tier
    try {
      const t = this.consentProvider.resolve()
      next = isValidTier(t) ? t : this.defaultTier
    } catch {
      next = this.defaultTier
    }
    if (next < this.currentTier) this.currentTier = next
  }

  /**
   * Blocks until all telemetry queued so far has been handed to the
   * exporters and an export attempt has completed, or `timeoutMs`
   * elapses, whichever comes first. Safe to call on a disabled Client
   * (a no-op).
   */
  async flush(timeoutMs: number = this.shutdownTimeoutMs): Promise<void> {
    if (!this.enabled()) return
    await this.queue.waitForDrain(timeoutMs)
    // allSettled: an unreachable collector must never make this reject.
    await withTimeout(
      Promise.allSettled([
        this.tracerProvider?.forceFlush(),
        this.meterProvider?.forceFlush(),
        this.loggerProvider?.forceFlush(),
      ]).then(() => undefined),
      timeoutMs,
    )
  }

  /**
   * Flushes any queued telemetry (best-effort, bounded by `timeoutMs`)
   * and releases all background resources. After `shutdown`, the Client
   * permanently behaves as a disabled no-op. Safe to call on a disabled
   * Client, and safe to call more than once.
   */
  async shutdown(timeoutMs: number = this.shutdownTimeoutMs): Promise<void> {
    if (this.disabled || this.shutdownStarted) return
    this.shutdownStarted = true
    this.shuttingDown = true

    await this.queue.waitForDrain(timeoutMs)
    // allSettled: an unreachable collector must never make this reject.
    await withTimeout(
      Promise.allSettled([
        this.tracerProvider?.shutdown(),
        this.meterProvider?.shutdown(),
        this.loggerProvider?.shutdown(),
      ]).then(() => undefined),
      timeoutMs,
    )
  }
}

/**
 * Exposes telemetry capabilities that require the user's explicit
 * `Tier.OptIn` consent, structurally separated from {@link Client} so
 * that raw error content (messages, stack traces) can never be passed
 * through a lower-tier code path by mistake or misuse.
 */
export class OptInScope {
  constructor(private readonly client: Client) {}

  /** Records an error's message at full fidelity. */
  recordErrorDetail(commandPath: string, err: Error): void {
    this.client._recordErrorDetail(commandPath, err)
  }

  /** Identical to {@link recordErrorDetail} but also attaches a raw stack trace. */
  recordErrorDetailWithStack(commandPath: string, err: Error, stack: string): void {
    this.client._recordErrorDetail(commandPath, err, stack)
  }
}

function resolveConsentTier(cfg: ReturnType<typeof resolveConfig>): Tier {
  if (!cfg.consentProvider) return cfg.defaultTier
  try {
    const tier = cfg.consentProvider.resolve()
    return isValidTier(tier) ? tier : cfg.defaultTier
  } catch {
    return cfg.defaultTier
  }
}

function disabledClient(initError: Error | null = null): Client {
  return new Client({
    disabled: true,
    initError,
    tier: Tier.Anonymous,
    queueSize: 0,
    shutdownTimeoutMs: 0,
  })
}

/**
 * Constructs a {@link Client}. `apiKey`, `cliName`, and `cliVersion` are
 * always required; everything else has a sane default and is set via
 * `options`.
 *
 * `createClient` is synchronous and **never throws**: if construction
 * encounters a problem (e.g. the exporter transport can't be built, or a
 * `ConsentProvider` throws), it returns a Client already degraded to a
 * disabled no-op, with `client.initError` describing why. Callers may
 * inspect `initError` but are not required to before using the returned
 * Client safely.
 *
 * The returned Client also becomes the default one, the target of the
 * module-level `counter`, `duration` and `value` handles, replacing any
 * earlier default. Pass `setAsDefault: false` to leave the default alone
 * (libraries, several clients).
 *
 * `createClient` resolves consent through a synchronous
 * {@link ConsentProvider} — see that interface's doc comment for why
 * resolution has to be synchronous on Node's single-threaded event loop.
 */
export function createClient(
  apiKey: string,
  cliName: string,
  cliVersion: string,
  options: ClientOptions = {},
): Client {
  const client = buildClient(apiKey, cliName, cliVersion, options)
  if (options?.setAsDefault !== false) setDefaultClient(client)
  return client
}

function buildClient(
  apiKey: string,
  cliName: string,
  cliVersion: string,
  options: ClientOptions,
): Client {
  try {
    const cfg = resolveConfig(apiKey, cliName, cliVersion, options)

    if (cfg.disabled || process.env['ARGVIO_DISABLED'] === '1' || isDoNotTrackRequested()) {
      return disabledClient()
    }

    const tier = resolveConsentTier(cfg)
    const exporters = buildExporters(cfg)
    const resource = buildResource(cfg)

    const idGenerator = new RunIdGenerator()
    const tracerProvider = new NodeTracerProvider({
      resource,
      idGenerator,
      spanProcessors: [
        new BatchSpanProcessor(exporters.trace, {
          maxQueueSize: cfg.queueSize,
          exportTimeoutMillis: cfg.exportTimeoutMs,
        }),
      ],
    })
    const meterProvider = new MeterProvider({
      resource,
      readers: [
        new PeriodicExportingMetricReader({
          exporter: exporters.metric,
          exportTimeoutMillis: cfg.exportTimeoutMs,
        }),
      ],
    })
    const loggerProvider = new LoggerProvider({
      resource,
      processors: [
        new BatchLogRecordProcessor({
          exporter: exporters.log,
          maxQueueSize: cfg.queueSize,
          exportTimeoutMillis: cfg.exportTimeoutMs,
        }),
      ],
    })

    const meter = meterProvider.getMeter(INSTRUMENTATION_NAME)
    const logger = loggerProvider.getLogger(INSTRUMENTATION_NAME)

    return new Client({
      cliName,
      installIdPath: cfg.installIdPath,
      installMethod: cfg.installMethod,
      configCustomizedCount: cfg.configCustomizedCount,
      authState: cfg.authState,
      tracer: tracerProvider.getTracer(INSTRUMENTATION_NAME),
      idGenerator,
      disabled: false,
      initError: null,
      tier,
      consentProvider: cfg.consentProvider,
      defaultTier: cfg.defaultTier,
      queueSize: cfg.queueSize,
      shutdownTimeoutMs: cfg.shutdownTimeoutMs,
      exportTimeoutMs: cfg.exportTimeoutMs,
      tracerProvider,
      meterProvider,
      loggerProvider,
      logger,
      latencyHist: meter.createHistogram(MetricCommandDuration, {
        unit: 'ms',
        description: 'Duration of a CLI command invocation.',
      }),
      invocationsCounter: meter.createCounter(MetricCommandInvocations, {
        unit: '1',
        description: 'Count of completed CLI command invocations.',
      }),
      errorEventsCounter: meter.createCounter(MetricErrors, {
        unit: '1',
        description: 'Count of recorded CLI errors.',
      }),
      productCounter: meter.createCounter(MetricCounter, {
        unit: '1',
        description: 'Vendor-defined counters, by fixed name and optional label.',
      }),
      measureHist: meter.createHistogram(MetricMeasure, {
        unit: 'ms',
        description: 'Vendor-defined timings, by fixed name and optional label.',
        advice: { explicitBucketBoundaries: [...MEASURE_BUCKET_BOUNDARIES_MS] },
      }),
      operationHist: meter.createHistogram(MetricOperationDuration, {
        unit: 'ms',
        description: 'Operations a long-running process handled.',
        advice: { explicitBucketBoundaries: [...MEASURE_BUCKET_BOUNDARIES_MS] },
      }),
      valueHist: meter.createHistogram(MetricValue, {
        unit: '1',
        description: 'Vendor-defined per-run values, by fixed name and dimensions.',
        advice: { explicitBucketBoundaries: [...VALUE_BUCKET_BOUNDARIES] },
      }),
    })
  } catch (err) {
    return disabledClient(toError(err))
  }
}

/**
 * Validates a handle's name and dimension keys once; undefined drops every
 * call of the handle.
 */
function handleKeys(
  name: string,
  options: MetricHandleOptions | undefined,
): readonly string[] | undefined {
  try {
    if (!isValidIdentifier(name)) return undefined
    const keys = [...(options?.dims ?? [])]
    if (keys.length > MAX_DIMS) return undefined
    if (new Set(keys).size !== keys.length) return undefined
    if (!keys.every((k) => isValidIdentifier(k))) return undefined
    return keys
  } catch {
    return undefined
  }
}

/**
 * Builds the cli.dim.<key> attributes of one call, or undefined when its
 * values don't match the declared keys exactly or one is invalid.
 */
function dimAttrs(keys: readonly string[], values: DimValues | undefined): Attributes | undefined {
  const given = values ?? {}
  if (typeof given !== 'object' || Object.keys(given).length !== keys.length) return undefined
  const attrs: Attributes = {}
  for (const key of keys) {
    const value = Object.prototype.hasOwnProperty.call(given, key) ? given[key] : undefined
    if (!isValidIdentifier(value)) return undefined
    attrs[AttrDimPrefix + key] = value
  }
  return attrs
}
