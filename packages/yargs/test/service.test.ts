import { describe, expect, it, vi } from 'vitest'
import yargs from 'yargs'

import { createClient, StaticProvider, Tier } from '@getargvio/argvio'

import { instrumentYargs } from '../src/index.js'

function makeClient() {
  return createClient('key', 'testcli', '1.0.0', {
    endpoint: 'http://127.0.0.1:1',
    consentProvider: new StaticProvider(Tier.Basic),
    exportTimeoutMs: 50,
    setAsDefault: false,
  })
}

describe('services', () => {
  it.each([
    ['returns', async () => undefined, 'shutdown', 0],
    ['fails', async () => Promise.reject(new Error('EADDRINUSE')), 'error', 1],
  ])('reports a service command that %s as a run', async (_, handler, reason, errors) => {
    const client = makeClient()
    const stops: unknown[] = []
    const original = client.startService.bind(client)
    const startService = vi.spyOn(client, 'startService').mockImplementation((path, opts) => {
      const svc = original(path, opts)
      const stop = svc.stop.bind(svc)
      svc.stop = (r, code) => {
        stops.push(r)
        return stop(r, code)
      }
      return svc
    })
    const recordCommand = vi.spyOn(client, 'recordCommand')
    const recordError = vi.spyOn(client, 'recordError')
    const y = yargs()
      .scriptName('testcli')
      .command('serve', 'run the server', {}, handler)
      .command('greet', 'say hi', {}, () => undefined)
    instrumentYargs(y, client, { services: ['serve'], onFail: () => undefined })

    await y.parseAsync(['serve']).catch(() => undefined)
    expect(startService).toHaveBeenCalledOnce()
    expect(String(startService.mock.calls[0]?.[0])).toMatch(/serve$/)
    expect(stops).toEqual([reason])
    expect(recordCommand).not.toHaveBeenCalled()
    expect(recordError).toHaveBeenCalledTimes(errors)

    await y.parseAsync(['greet'])
    expect(startService).toHaveBeenCalledOnce()
    expect(recordCommand).toHaveBeenCalledOnce()
    await client.shutdown(50)
  })
})
