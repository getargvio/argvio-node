import { mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Attributes } from '@opentelemetry/api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AttrCommandName,
  AttrDeploymentKind,
  AttrExitCode,
  AttrInstallId,
  AttrRssBytes,
  AttrServiceHeartbeatInterval,
  AttrServiceStopReason,
  AttrServiceUptimeMs,
  AttrSessionId,
  Client,
  DeploymentKind,
  EventServiceHeartbeat,
  EventServiceStarted,
  EventServiceStopped,
  EventServiceConfig,
  AttrSettingPrefix,
  MAX_SETTINGS,
  EventSessionStarted,
  StopReason,
  Tier,
  createClient,
  detectDeployment,
  stopReasonFor,
} from '../src/index.js'
import type { ConsentProvider } from '../src/index.js'
import { serviceTiming } from '../src/service.js'
import { loadOrCreateInstallId } from '../src/taxonomy.js'

interface LogRecord {
  eventName: string
  attributes: Attributes
}

function capturingClient(tier: Tier, extra: Record<string, unknown> = {}) {
  const logs: LogRecord[] = []
  const spans: string[] = []
  const client = new Client({
    cliName: 'testcli',
    installIdPath: join(mkdtempSync(join(tmpdir(), 'argvio-')), 'id'),
    disabled: false,
    initError: null,
    tier,
    queueSize: 100,
    shutdownTimeoutMs: 500,
    exportTimeoutMs: 500,
    ...extra,
    logger: {
      emit: (rec: { eventName?: string; attributes?: Attributes }) => {
        logs.push({ eventName: rec.eventName ?? '', attributes: rec.attributes ?? {} })
      },
    },
    tracer: {
      startSpan: (name: string) => {
        spans.push(name)
        return { setStatus: () => undefined, end: () => undefined }
      },
    },
  } as unknown as ConstructorParameters<typeof Client>[0])
  const events = (name: string) => logs.filter((l) => l.eventName === name)
  return { client, logs, spans, events }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

describe('service mode', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    serviceTiming.minIntervalMs = 10
  })
  afterEach(() => {
    vi.useRealTimers()
    serviceTiming.minIntervalMs = 60_000
  })

  it('sends start, heartbeats and stop with the session and install ids', async () => {
    const { client, events, spans } = capturingClient(Tier.Basic)
    const svc = client.startService('testcli serve', {
      heartbeatIntervalMs: 50,
      deployment: DeploymentKind.Kubernetes,
    })
    expect(client.service).toBe(svc)
    await tick()
    const started = events(EventServiceStarted)[0]?.attributes ?? {}
    expect(started[AttrCommandName]).toBe('serve')
    expect(started[AttrDeploymentKind]).toBe('kubernetes')
    expect(started[AttrServiceHeartbeatInterval]).toBe(50)
    expect(started[AttrSessionId]).toBeTruthy()
    expect(started[AttrInstallId]).toMatch(/^[0-9a-f-]{36}$/)
    expect(events(EventSessionStarted)).toHaveLength(1)

    vi.advanceTimersByTime(120)
    await tick()
    const beats = events(EventServiceHeartbeat)
    expect(beats).toHaveLength(2)
    expect(beats[1]?.attributes[AttrServiceUptimeMs]).toBe(100)
    expect(beats[0]?.attributes[AttrRssBytes]).toBeGreaterThan(0)
    expect(beats[0]?.attributes[AttrSessionId]).toBe(started[AttrSessionId])

    await svc.stop(StopReason.Error, 3)
    const stopped = events(EventServiceStopped)
    expect(stopped).toHaveLength(1)
    expect(stopped[0]?.attributes[AttrServiceStopReason]).toBe('error')
    expect(stopped[0]?.attributes[AttrExitCode]).toBe(3)

    await svc.stop()
    vi.advanceTimersByTime(200)
    await tick()
    expect(events(EventServiceHeartbeat)).toHaveLength(2)
    expect(events(EventServiceStopped)).toHaveLength(1)
    expect(spans).toHaveLength(0)
  })

  it('sends no identifiers or resource usage at Tier.Anonymous', async () => {
    const { client, logs } = capturingClient(Tier.Anonymous)
    const svc = client.startService('testcli serve', { heartbeatIntervalMs: 10 })
    vi.advanceTimersByTime(10)
    await svc.stop('bogus' as StopReason)
    for (const l of logs.filter((r) => r.eventName.startsWith('cli.service.'))) {
      for (const k of [AttrSessionId, AttrInstallId, AttrRssBytes]) {
        expect(l.attributes, `${l.eventName} ${k}`).not.toHaveProperty(k)
      }
    }
    expect(
      logs.find((l) => l.eventName === EventServiceStopped)?.attributes[AttrServiceStopReason],
    ).toBe('other')
  })

  it('lowers the tier when consent is lowered, never raises it', async () => {
    let tier: Tier = Tier.Basic
    const provider: ConsentProvider = { resolve: () => tier }
    const { client, events } = capturingClient(Tier.Basic, { consentProvider: provider })
    const svc = client.startService('testcli serve', { heartbeatIntervalMs: 10 })
    tier = Tier.Anonymous
    vi.advanceTimersByTime(10)
    await tick()
    expect(client.tier).toBe(Tier.Anonymous)
    expect(events(EventServiceHeartbeat)[0]?.attributes).not.toHaveProperty(AttrSessionId)
    tier = Tier.OptIn
    vi.advanceTimersByTime(10)
    expect(client.tier).toBe(Tier.Anonymous)
    await svc.stop()
  })

  it('is a no-op on a disabled client', async () => {
    const client = createClient('k', 'cli', '1', { disabled: true, setAsDefault: false })
    const svc = client.startService('cli serve')
    expect(svc.uptimeMs).toBe(0)
    await svc.stop()
  })
})

describe('stopReasonFor', () => {
  it('treats no error and aborts as a graceful shutdown', () => {
    const abort = new Error('aborted')
    abort.name = 'AbortError'
    expect(stopReasonFor(undefined)).toBe('shutdown')
    expect(stopReasonFor(abort)).toBe('shutdown')
    expect(stopReasonFor(new Error('EADDRINUSE'))).toBe('error')
  })
})

describe('detectDeployment', () => {
  const none = () => false
  it.each([
    [{ env: { KUBERNETES_SERVICE_HOST: '10.0.0.1' }, exists: none }, 'kubernetes'],
    [{ env: {}, exists: (p: string) => p === '/.dockerenv' }, 'container'],
    [{ env: { container: 'podman' }, exists: none }, 'container'],
    [
      {
        env: { JOURNAL_STREAM: '8:1' },
        exists: none,
        platform: 'linux' as const,
        stderrId: () => '8:1',
      },
      'systemd',
    ],
    [
      {
        env: { JOURNAL_STREAM: '8:1' },
        exists: none,
        platform: 'linux' as const,
        stderrId: () => '9:2',
      },
      'unmanaged',
    ],
    [{ env: {}, exists: none, platform: 'darwin' as const, ppid: 1 }, 'launchd'],
  ])('%j -> %s', (probe, want) => {
    expect(detectDeployment(probe)).toBe(want)
  })
})

describe('ARGVIO_INSTALL_ID', () => {
  afterEach(() => {
    delete process.env['ARGVIO_INSTALL_ID']
  })
  it('overrides the stored id, unless install ids are off', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'argvio-')), 'id')
    process.env['ARGVIO_INSTALL_ID'] = '6F1C2E5A-0B7D-4C3E-9A8B-1D2E3F4A5B6C'
    expect(loadOrCreateInstallId(path)).toBe('6f1c2e5a-0b7d-4c3e-9a8b-1d2e3f4a5b6c')
    expect(existsSync(path)).toBe(false)
    expect(loadOrCreateInstallId(undefined)).toBe('')
    process.env['ARGVIO_INSTALL_ID'] = 'my-hostname'
    expect(loadOrCreateInstallId(path)).toMatch(/^[0-9a-f-]{36}$/)
  })
})

describe('metric temporality', () => {
  it.each(['http', 'grpc'] as const)(
    'exports counters and histograms as deltas over %s',
    async (transport) => {
      const { buildExporters } = await import('../src/otlp.js')
      const { resolveConfig } = await import('../src/options.js')
      const { AggregationTemporality, InstrumentType } = await import('@opentelemetry/sdk-metrics')
      const exporters = buildExporters(
        resolveConfig('k', 'cli', '1', { transport, endpoint: 'localhost:4318' }),
      )
      for (const kind of [InstrumentType.COUNTER, InstrumentType.HISTOGRAM]) {
        expect(exporters.metric.selectAggregationTemporality?.(kind)).toBe(
          AggregationTemporality.DELTA,
        )
      }
      await exporters.metric.shutdown()
    },
  )
})

describe('settings and gauges', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    serviceTiming.minIntervalMs = 10
  })
  afterEach(() => {
    vi.useRealTimers()
    serviceTiming.minIntervalMs = 60_000
  })

  it('sends a settings snapshot at start and on reportSettings', async () => {
    const { client, events } = capturingClient(Tier.Basic)
    const svc = client.startService('testcli serve', {
      settings: { storage: 'postgres', tls: 'on', url: 'https://db:5432', 'Bad Key': 'on' },
    })
    await tick()
    const first = events(EventServiceConfig)[0]?.attributes ?? {}
    expect(first[`${AttrSettingPrefix}storage`]).toBe('postgres')
    expect(first[`${AttrSettingPrefix}tls`]).toBe('on')
    expect(Object.keys(first).filter((k) => k.startsWith(AttrSettingPrefix))).toHaveLength(2)
    expect(first[AttrSessionId]).toBeTruthy()
    expect(first).not.toHaveProperty(AttrServiceHeartbeatInterval)

    const many: Record<string, string> = {}
    for (let i = 0; i < MAX_SETTINGS + 5; i++) many[`k${String(i).padStart(2, '0')}`] = 'on'
    svc.reportSettings(many)
    await tick()
    const second = events(EventServiceConfig)[1]?.attributes ?? {}
    expect(Object.keys(second).filter((k) => k.startsWith(AttrSettingPrefix))).toHaveLength(
      MAX_SETTINGS,
    )
    expect(second).not.toHaveProperty(`${AttrSettingPrefix}k${MAX_SETTINGS}`)
    await svc.stop()
    svc.reportSettings({ storage: 'sqlite' })
    await tick()
    expect(events(EventServiceConfig)).toHaveLength(2)
  })

  it('samples gauges at each heartbeat as values', async () => {
    const values: { v: number; attributes: Attributes }[] = []
    const { client } = capturingClient(Tier.Anonymous, {
      valueHist: { record: (v: number, attributes: Attributes) => values.push({ v, attributes }) },
    })
    let open = 3
    const svc = client.startService('testcli serve', {
      heartbeatIntervalMs: 10,
      gauges: {
        'conns.open': { read: () => open },
        'queue.bytes': { read: () => 2048, unit: 'By' },
        broken: {
          read: () => {
            throw new Error('no')
          },
        },
        nan: { read: () => Number.NaN },
      },
    })
    vi.advanceTimersByTime(10)
    open = 5
    vi.advanceTimersByTime(10)
    await svc.stop()
    const conns = values
      .filter((r) => r.attributes['cli.value.name'] === 'conns.open')
      .map((r) => r.v)
    expect(conns).toEqual([3, 5])
    expect(
      values.find((r) => r.attributes['cli.value.name'] === 'queue.bytes')?.attributes[
        'cli.value.unit'
      ],
    ).toBe('By')
    expect(
      values.some((r) => ['broken', 'nan'].includes(String(r.attributes['cli.value.name']))),
    ).toBe(false)
  })
})
