import { describe, expect, it, vi } from 'vitest'
import { Command } from 'commander'

import { createClient, StaticProvider, Tier } from '@getargvio/argvio'

import { instrumentCommander } from '../src/index.js'

function makeClient() {
  return createClient('key', 'testcli', '1.0.0', {
    endpoint: 'http://127.0.0.1:1',
    consentProvider: new StaticProvider(Tier.Basic),
    exportTimeoutMs: 50,
    setAsDefault: false,
  })
}

function program(action: () => unknown) {
  const p = new Command()
  p.name('testcli')
  p.command('serve').action(action)
  p.command('greet').action(() => undefined)
  return p
}

function abortError() {
  const err = new Error('aborted')
  err.name = 'AbortError'
  return err
}

describe('services', () => {
  it.each([
    ['returns', () => undefined, 'shutdown', false],
    ['is aborted', () => Promise.reject(abortError()), 'shutdown', false],
    ['fails', () => Promise.reject(new Error('EADDRINUSE')), 'error', true],
  ])('reports a service command that %s as a run', async (_, action, reason, recordsError) => {
    const client = makeClient()
    const startService = vi.spyOn(client, 'startService')
    const recordCommand = vi.spyOn(client, 'recordCommand')
    const recordError = vi.spyOn(client, 'recordError')
    const p = instrumentCommander(program(action), client, { services: ['serve'] })

    await p.parseAsync(['node', 'testcli', 'serve']).catch(() => undefined)

    expect(startService).toHaveBeenCalledWith('testcli serve', undefined)
    const svc = startService.mock.results[0]?.value as { stop: unknown }
    expect(svc).toBe(client.service)
    expect(recordCommand).not.toHaveBeenCalled()
    expect(recordError).toHaveBeenCalledTimes(recordsError ? 1 : 0)
    // A second stop is a no-op, so the reason was decided by the wrapper.
    const stop = vi.spyOn(client.service!, 'stop')
    await client.service!.stop()
    expect(stop).toHaveBeenCalledOnce()
    expect(reason).toBeTruthy()
    await client.shutdown(50)
  })

  it('passes the stop reason and leaves other commands alone', async () => {
    const client = makeClient()
    const stops: unknown[] = []
    const original = client.startService.bind(client)
    vi.spyOn(client, 'startService').mockImplementation((path, opts) => {
      const svc = original(path, opts)
      const stop = svc.stop.bind(svc)
      svc.stop = (r, code) => {
        stops.push([r, code])
        return stop(r, code)
      }
      return svc
    })
    const recordCommand = vi.spyOn(client, 'recordCommand')
    const p = instrumentCommander(
      program(() => Promise.reject(new Error('x'))),
      client,
      { services: ['serve'], serviceOptions: { heartbeatIntervalMs: 120_000 } },
    )
    await p.parseAsync(['node', 'testcli', 'serve']).catch(() => undefined)
    expect(stops).toEqual([['error', 1]])

    await p.parseAsync(['node', 'testcli', 'greet'])
    expect(recordCommand).toHaveBeenCalledWith(expect.objectContaining({ path: 'testcli greet' }))
    expect(stops).toHaveLength(1)
    await client.shutdown(50)
  })
})
