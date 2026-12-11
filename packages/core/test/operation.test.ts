import { EventEmitter } from 'node:events'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Attributes } from '@opentelemetry/api'
import { describe, expect, it } from 'vitest'

import {
  AttrCommandName,
  AttrInstallId,
  AttrOperationKind,
  AttrOperationName,
  AttrOperationOutcome,
  Client,
  MAX_OPERATION_NAMES,
  OperationKind,
  Outcome,
  Tier,
  expressMiddleware,
  fastifyPlugin,
  httpHandler,
  outcomeForHttpStatus,
} from '../src/index.js'

interface Rec {
  value: number
  attributes: Attributes
}

function capturingClient(tier = Tier.Anonymous) {
  const records: Rec[] = []
  const client = new Client({
    cliName: 'srv',
    installIdPath: join(mkdtempSync(join(tmpdir(), 'argvio-')), 'id'),
    disabled: false,
    initError: null,
    tier,
    queueSize: 100,
    shutdownTimeoutMs: 500,
    logger: { emit: () => undefined },
    operationHist: {
      record: (value: number, attributes: Attributes) => records.push({ value, attributes }),
    },
  } as unknown as ConstructorParameters<typeof Client>[0])
  const by = (key: string) =>
    records.filter(
      (r) => `${r.attributes[AttrOperationName]}|${r.attributes[AttrOperationOutcome]}` === key,
    )
  return { client, records, by }
}

describe('recordOperation', () => {
  it('records name, kind, outcome and duration, and normalizes bad input', () => {
    const { client, records } = capturingClient()
    client.recordOperation('GET /users/{id}', OperationKind.Http, Outcome.Ok, 12.5)
    client.recordOperation('job.reindex', 'bogus' as OperationKind, 'bogus' as Outcome, -3)
    client.recordOperation('/users?id=1', OperationKind.Http, Outcome.Ok, 1) // fails the pattern
    expect(records).toHaveLength(2)
    expect(records[0]).toEqual({
      value: 12.5,
      attributes: expect.objectContaining({
        [AttrOperationName]: 'GET /users/{id}',
        [AttrOperationKind]: 'http',
        [AttrOperationOutcome]: 'ok',
      }),
    })
    expect(records[1]?.attributes[AttrOperationKind]).toBe('other')
    expect(records[1]?.attributes[AttrOperationOutcome]).toBe('server_error')
    expect(records[1]?.value).toBe(0)
    expect(records[0]?.attributes).not.toHaveProperty(AttrInstallId)
  })

  it('folds names past the cap into other, keeping known ones', () => {
    const { client, records } = capturingClient()
    for (let i = 0; i < MAX_OPERATION_NAMES + 3; i++) {
      client.recordOperation(`job.n${i}`, OperationKind.Job, Outcome.Ok, 1)
    }
    client.recordOperation('job.n0', OperationKind.Job, Outcome.Ok, 1)
    const names = records.map((r) => r.attributes[AttrOperationName])
    expect(names.filter((n) => n === 'other')).toHaveLength(3)
    expect(names.at(-1)).toBe('job.n0')
  })

  it('carries the service command', () => {
    const { client, records } = capturingClient()
    const svc = client.startService('srv serve')
    client.recordOperation('GET /x', OperationKind.Http, Outcome.Ok, 1)
    expect(records[0]?.attributes[AttrCommandName]).toBe('serve')
    void svc.stop()
  })

  it('maps HTTP statuses', () => {
    expect(outcomeForHttpStatus(204)).toBe('ok')
    expect(outcomeForHttpStatus(404)).toBe('client_error')
    expect(outcomeForHttpStatus(502)).toBe('server_error')
  })
})

describe('httpHandler', () => {
  it('records each request of a node:http server by route template', async () => {
    const { client, by } = capturingClient()
    const server = createServer(
      httpHandler(
        client,
        (req, res) => {
          res.statusCode = req.url === '/users/0' ? 404 : 200
          res.end('ok')
        },
        { route: (req) => (req.url?.startsWith('/users/') ? '/users/{id}' : undefined) },
      ),
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const get = (path: string) =>
      new Promise<void>((resolve, reject) => {
        request({ host: '127.0.0.1', port, path }, (res) => {
          res.resume()
          res.on('end', resolve)
        })
          .on('error', reject)
          .end()
      })
    await get('/users/42')
    await get('/users/0')
    await get('/nope')
    await new Promise<void>((resolve) => server.close(() => resolve()))
    expect(by('GET /users/{id}|ok')).toHaveLength(1)
    expect(by('GET /users/{id}|client_error')).toHaveLength(1)
    expect(by('unmatched|ok')).toHaveLength(1)
  })
})

class FakeResponse extends EventEmitter {
  statusCode = 200
  writableFinished = false
  finish(status: number) {
    this.statusCode = status
    this.writableFinished = true
    this.emit('finish')
    this.emit('close')
  }
}

describe('expressMiddleware', () => {
  it('names the request after the matched route, after routing', () => {
    const { client, by } = capturingClient()
    const mw = expressMiddleware(client)
    const matched = {
      method: 'get',
      baseUrl: '/api',
      route: undefined as { path?: unknown } | undefined,
    }
    const res = new FakeResponse()
    let nexted = false
    mw(matched, res, () => {
      nexted = true
      matched.route = { path: '/users/:id' } // set by the router later
    })
    res.finish(500)
    expect(nexted).toBe(true)
    expect(by('GET /api/users/:id|server_error')).toHaveLength(1)

    const aborted = new FakeResponse()
    mw({ method: 'POST' }, aborted, () => undefined)
    aborted.emit('close') // the client went away before a response
    expect(by('unmatched|canceled')).toHaveLength(1)
  })
})

describe('fastifyPlugin', () => {
  it('records responses and aborts on the whole instance', async () => {
    const { client, by, records } = capturingClient()
    const hooks: Record<string, (...args: unknown[]) => Promise<void>> = {}
    const plugin = fastifyPlugin(client)
    expect((plugin as unknown as Record<symbol, unknown>)[Symbol.for('skip-override')]).toBe(true)
    await plugin({
      addHook: (name: string, hook: (...args: unknown[]) => Promise<void>) => {
        hooks[name] = hook
      },
    } as never)
    await hooks['onResponse']?.(
      { method: 'GET', routeOptions: { url: '/users/:id' } },
      { statusCode: 200, elapsedTime: 7 },
    )
    await hooks['onResponse']?.(
      { method: 'GET', routeOptions: {} },
      { statusCode: 404, elapsedTime: 1 },
    )
    await hooks['onRequestAbort']?.({ method: 'PUT', routeOptions: { url: '/x' } })
    expect(by('GET /users/:id|ok')[0]?.value).toBe(7)
    expect(by('unmatched|client_error')).toHaveLength(1)
    expect(by('PUT /x|canceled')).toHaveLength(1)
    expect(records).toHaveLength(3)
  })
})
