import { fstatSync, existsSync } from 'node:fs'

import type { LogAttributes as Attributes } from '@opentelemetry/api-logs'

import { AttrCommandName, AttrExitCode, AttrCpuTimeMs, AttrPeakRssBytes } from './taxonomy.js'

/** Lifecycle events of a long-running command (serve, a daemon, a watcher), from the server's allowlist. */
export const EventServiceStarted = 'cli.service.started'
export const EventServiceHeartbeat = 'cli.service.heartbeat'
export const EventServiceStopped = 'cli.service.stopped'

export const AttrServiceUptimeMs = 'cli.service.uptime_ms'
export const AttrServiceHeartbeatInterval = 'cli.service.heartbeat_interval_ms'
export const AttrServiceStopReason = 'cli.service.stop_reason'
export const AttrDeploymentKind = 'cli.deployment.kind'
/** `Tier.Basic`+: the current resident set size, in bytes, on heartbeats. */
export const AttrRssBytes = 'cli.process.rss_bytes'

/** The settings snapshot of a long-running command, and the prefix of each setting: `cli.setting.storage`. */
export const EventServiceConfig = 'cli.service.config'
export const AttrSettingPrefix = 'cli.setting.'
/** How many settings one snapshot carries; the server keeps no more. */
export const MAX_SETTINGS = 32

const IDENTIFIER = /^[a-z0-9][a-z0-9._-]*$/

function validIdentifier(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 64 && IDENTIFIER.test(v)
}

/** `cli.setting.*` attributes for `settings`: valid entries only, the first {@link MAX_SETTINGS} by key. */
function settingAttrs(settings: Readonly<Record<string, string>>): Attributes {
  const keys = Object.keys(settings)
    .filter((k) => validIdentifier(k) && validIdentifier(settings[k]))
    .sort()
    .slice(0, MAX_SETTINGS)
  const attrs: Attributes = {}
  for (const k of keys) attrs[AttrSettingPrefix + k] = settings[k] as string
  return attrs
}

/** A reading sampled at every heartbeat; see {@link ServiceOptions.gauges}. */
export interface Gauge {
  /** Returns the current reading; a negative, non-finite or throwing one is skipped. */
  read: () => number
  /** What it counts: `'1'` (default), `'By'` or `'%'`. */
  unit?: string
}

/** Why a long-running command ended: the server's `cli.service.stop_reason` enum. */
export const StopReason = {
  /** A graceful stop: a signal, an API call, the end of the work it was started for. */
  Shutdown: 'shutdown',
  /** A stop on an error the command raised. */
  Error: 'error',
  /** A crash the process could still report. */
  Panic: 'panic',
  /** A stop the process chose for lack of work. */
  Idle: 'idle',
  /** A restart into a new version. */
  Upgrade: 'upgrade',
  /** Any other reason. */
  Other: 'other',
} as const
export type StopReason = (typeof StopReason)[keyof typeof StopReason]

const STOP_REASONS: ReadonlySet<string> = new Set(Object.values(StopReason))

/**
 * Maps how a long-running command ended to a stop reason: no error, or an
 * abort (an `AbortError`, how a server usually ends on SIGTERM when it
 * listens on an `AbortSignal`), is `shutdown`; anything else is `error`.
 */
export function stopReasonFor(err: unknown): StopReason {
  if (err === undefined || err === null) return StopReason.Shutdown
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return StopReason.Shutdown
  }
  return StopReason.Error
}

/** What runs a long-running process: the server's `cli.deployment.kind` enum. */
export const DeploymentKind = {
  Kubernetes: 'kubernetes',
  Container: 'container',
  Systemd: 'systemd',
  Launchd: 'launchd',
  WindowsService: 'windows_service',
  Unmanaged: 'unmanaged',
} as const
export type DeploymentKind = (typeof DeploymentKind)[keyof typeof DeploymentKind]

const DEPLOYMENT_KINDS: ReadonlySet<string> = new Set(Object.values(DeploymentKind))

/** @internal inputs of {@link detectDeployment}, injectable for tests. */
export interface DeploymentProbe {
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  exists: (path: string) => boolean
  stderrId: () => string | undefined
  ppid: number
}

function stderrId(): string | undefined {
  try {
    const st = fstatSync(2)
    return `${st.dev}:${st.ino}`
  } catch {
    return undefined
  }
}

/**
 * Detects what runs the current process, from the environment and a few
 * file checks, without reading any value it would send: a Kubernetes pod
 * (`KUBERNETES_SERVICE_HOST` is set), another container (`/.dockerenv`,
 * `/run/.containerenv`, or the `container` variable systemd-nspawn and
 * Podman set), a systemd service (stderr is the journal stream systemd
 * announces in `JOURNAL_STREAM`), a launchd job (on macOS, the parent is
 * launchd), or none of these. A Windows service can't be told apart from
 * Node: pass `deployment` to `startService` instead.
 */
export function detectDeployment(probe?: Partial<DeploymentProbe>): DeploymentKind {
  const p: DeploymentProbe = {
    env: process.env,
    platform: process.platform,
    exists: existsSync,
    stderrId,
    ppid: process.ppid,
    ...probe,
  }
  try {
    if (p.env['KUBERNETES_SERVICE_HOST']) return DeploymentKind.Kubernetes
    if (p.exists('/.dockerenv') || p.exists('/run/.containerenv') || p.env['container']) {
      return DeploymentKind.Container
    }
    const journal = p.env['JOURNAL_STREAM']
    if (p.platform === 'linux' && journal && p.stderrId() === journal) return DeploymentKind.Systemd
    if (p.platform === 'darwin' && p.ppid === 1) return DeploymentKind.Launchd
  } catch {
    // fall through
  }
  return DeploymentKind.Unmanaged
}

/** Heartbeat interval bounds; the server judges a silent run lost after three intervals. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15 * 60 * 1000
export const MIN_HEARTBEAT_INTERVAL_MS = 60 * 1000
export const MAX_HEARTBEAT_INTERVAL_MS = 60 * 60 * 1000

/** Options for `Client.startService`. */
export interface ServiceOptions {
  /** How often to send a heartbeat, clamped to 1 minute to 1 hour. Defaults to 15 minutes. */
  heartbeatIntervalMs?: number
  /** Reported instead of what {@link detectDeployment} finds (an invalid value is ignored). */
  deployment?: DeploymentKind
  /**
   * The service's settings, sent as its configuration snapshot right after
   * it starts. See {@link Service.reportSettings} for the rules.
   */
  settings?: Readonly<Record<string, string>>
  /**
   * Readings sampled at every heartbeat and recorded as `cli.value` data
   * points under their name (`{ 'conns.open': { read: () => pool.size } }`),
   * so the server reports their distribution over the service's life.
   * Names follow the `client.value` rules: fixed identifiers from code.
   */
  gauges?: Readonly<Record<string, Gauge>>
}

/** @internal the hooks a Service needs from its Client. */
export interface ServiceHost {
  readonly exportTimeoutMs: number
  enabled(): boolean
  allowsBasic(): boolean
  commandName(path: string): string
  /** Queues an event carrying the session and install ids the tier allows. */
  emit(event: string, attributes: Attributes): void
  recheckConsent(): void
  flush(timeoutMs: number): Promise<void>
  /** Returns a recorder for one gauge, a `cli.value` handle. */
  gauge(name: string, unit: string | undefined): (v: number) => void
}

/** @internal test hook: lets a test run heartbeats in milliseconds. */
export const serviceTiming = { minIntervalMs: MIN_HEARTBEAT_INTERVAL_MS }

function clampInterval(ms: number | undefined): number {
  const v = ms !== undefined && Number.isFinite(ms) ? ms : DEFAULT_HEARTBEAT_INTERVAL_MS
  return Math.round(Math.min(Math.max(v, serviceTiming.minIntervalMs), MAX_HEARTBEAT_INTERVAL_MS))
}

function usageAttrs(
  withCurrent: boolean,
  read: () => { peakRssBytes?: number; cpuTimeMs?: number },
): Attributes {
  const attrs: Attributes = {}
  if (withCurrent) {
    try {
      const rss = process.memoryUsage.rss()
      if (Number.isFinite(rss) && rss > 0) attrs[AttrRssBytes] = rss
    } catch {
      // omit
    }
  }
  const { peakRssBytes, cpuTimeMs } = read()
  if (peakRssBytes !== undefined) attrs[AttrPeakRssBytes] = peakRssBytes
  if (cpuTimeMs !== undefined) attrs[AttrCpuTimeMs] = cpuTimeMs
  return attrs
}

/**
 * One run of a long-running command, from `Client.startService` to
 * {@link Service.stop}. While it runs it sends a heartbeat on an interval,
 * so the server can show what is running now and tell a crash (heartbeats
 * stop without a stop event) from a graceful stop. The heartbeat timer is
 * unref'd: it never keeps the process alive. Every method is safe on a
 * Service from a disabled Client (a no-op).
 */
export class Service {
  private readonly start = Date.now()
  private readonly command: string
  private readonly intervalMs: number
  private timer: ReturnType<typeof setInterval> | undefined
  private stopped = false
  private readonly gauges: { read: () => number; record: (v: number) => void }[] = []

  /** @internal use `Client.startService` */
  constructor(
    private readonly host: ServiceHost | undefined,
    commandPath: string,
    options: ServiceOptions,
    private readonly readUsage: () => { peakRssBytes?: number; cpuTimeMs?: number },
  ) {
    this.command = host ? host.commandName(commandPath) : ''
    this.intervalMs = clampInterval(options.heartbeatIntervalMs)
    if (!host?.enabled()) {
      this.stopped = true
      return
    }
    const deployment =
      options.deployment && DEPLOYMENT_KINDS.has(options.deployment)
        ? options.deployment
        : detectDeployment()
    host.emit(EventServiceStarted, { ...this.baseAttrs(), [AttrDeploymentKind]: deployment })
    for (const [name, g] of Object.entries(options.gauges ?? {})) {
      if (typeof g?.read === 'function')
        this.gauges.push({ read: g.read, record: host.gauge(name, g.unit) })
    }
    if (options.settings) {
      this.reportSettings(options.settings) // flushes the start event too
    } else {
      void this.flush()
    }
    this.timer = setInterval(() => {
      this.heartbeat()
    }, this.intervalMs)
    this.timer.unref()
  }

  /** How long the service has been running, in milliseconds; 0 for a no-op Service. */
  get uptimeMs(): number {
    return this.host ? Date.now() - this.start : 0
  }

  /** @internal the attributes every lifecycle event carries. */
  protected baseAttrs(): Attributes {
    return { [AttrCommandName]: this.command, [AttrServiceHeartbeatInterval]: this.intervalMs }
  }

  /** @internal sends one heartbeat now; the timer calls it. */
  heartbeat(): void {
    try {
      const host = this.host
      if (this.stopped || !host?.enabled()) return
      host.recheckConsent()
      this.sampleGauges()
      const attrs: Attributes = { ...this.baseAttrs(), [AttrServiceUptimeMs]: this.uptimeMs }
      if (host.allowsBasic()) Object.assign(attrs, usageAttrs(true, this.readUsage))
      host.emit(EventServiceHeartbeat, attrs)
      void this.flush()
    } catch {
      // telemetry never throws into the host process
    }
  }

  /**
   * Sends a snapshot of the service's settings as `cli.service.config`, for
   * example after a configuration reload (pass the first one as
   * `settings` to `startService`). The server keeps the latest snapshot of
   * each run and reports how many runs use each value.
   *
   * **Keys and values are sent as-is, at every tier.** Each entry becomes
   * `cli.setting.<key>`; both must be fixed identifiers chosen in code,
   * matching `^[a-z0-9][a-z0-9._-]*$` (64 characters at most): a backend name
   * (`postgres`), `on`/`off`, a mode. Never a path, a host, a URL, a port, a
   * size the user typed or a secret, even reduced to that format. Invalid
   * entries are dropped, and past 32 settings, in key order, the rest are.
   * Never throws.
   */
  reportSettings(settings: Readonly<Record<string, string>>): void {
    try {
      const host = this.host
      if (this.stopped || !host?.enabled() || !settings) return
      host.emit(EventServiceConfig, { [AttrCommandName]: this.command, ...settingAttrs(settings) })
      void this.flush()
    } catch {
      // telemetry never throws into the host process
    }
  }

  private sampleGauges(): void {
    for (const g of this.gauges) {
      try {
        const v = g.read()
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) g.record(v)
      } catch {
        // a broken gauge is skipped
      }
    }
  }

  /**
   * Ends the run: stops the heartbeats, sends `cli.service.stopped` with
   * the uptime, the reason, the exit code and, at `Tier.Basic`+, the peak
   * resident memory and CPU time, and flushes. An invalid reason is sent
   * as `other`. Only the first call does anything; never rejects.
   */
  async stop(reason: StopReason = StopReason.Shutdown, exitCode = 0): Promise<void> {
    if (this.stopped || !this.host) return
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    try {
      const host = this.host
      if (!host.enabled()) return
      const attrs: Attributes = {
        ...this.baseAttrs(),
        [AttrServiceUptimeMs]: this.uptimeMs,
        [AttrServiceStopReason]: STOP_REASONS.has(reason) ? reason : StopReason.Other,
        [AttrExitCode]: Number.isInteger(exitCode) ? exitCode : 1,
      }
      if (host.allowsBasic()) Object.assign(attrs, usageAttrs(false, this.readUsage))
      host.emit(EventServiceStopped, attrs)
      await this.flush()
    } catch {
      // never rejects
    }
  }

  private flush(): Promise<void> {
    return this.host
      ? this.host.flush(this.host.exportTimeoutMs).catch(() => undefined)
      : Promise.resolve()
  }
}
