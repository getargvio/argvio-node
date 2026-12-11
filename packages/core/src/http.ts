import type { Client } from './client.js'
import { OPERATION_UNMATCHED, OperationKind, Outcome, outcomeForHttpStatus } from './operation.js'

// Structural types, so the integrations below need no dependency on
// node:http typings beyond events, nor on express or fastify.

interface ResponseLike {
  statusCode: number
  writableFinished?: boolean
  once(event: 'finish' | 'close', listener: () => void): unknown
}

interface RequestLike {
  method?: string | undefined
}

/**
 * Builds "METHOD /path/{template}" from a matched route template, or
 * `unmatched` without one.
 */
function operationName(method: string | undefined, route: string | undefined): string {
  const path = route?.trim()
  if (!path) return OPERATION_UNMATCHED
  return `${(method ?? 'GET').toUpperCase()} ${path}`
}

/**
 * Records one request on `client` when its response ends: `finish` for a
 * completed response, `close` without `finish` for a client that went away
 * (canceled). `route` is read at that point, after routing ran.
 */
function recordOnEnd(
  client: Client,
  req: RequestLike,
  res: ResponseLike,
  route: () => string | undefined,
): void {
  const start = performance.now()
  let done = false
  const record = (canceled: boolean): void => {
    if (done) return
    done = true
    const outcome = canceled ? Outcome.Canceled : outcomeForHttpStatus(res.statusCode)
    client.recordOperation(
      operationName(req.method, route()),
      OperationKind.Http,
      outcome,
      performance.now() - start,
    )
  }
  res.once('finish', () => {
    record(false)
  })
  res.once('close', () => {
    record(res.writableFinished !== true)
  })
}

/**
 * Wraps a `node:http` request handler so every request it serves is
 * recorded as an operation. Plain `node:http` has no router, so `route`
 * must return the matched template for a request (`"/users/{id}"`, never
 * the path itself), or `undefined` when nothing matched (recorded as
 * `unmatched`). The method is added in front.
 *
 * ```ts
 * http.createServer(httpHandler(client, handler, { route: (req) => router.match(req)?.pattern }))
 * ```
 */
export function httpHandler<Req extends RequestLike, Res extends ResponseLike>(
  client: Client,
  handler: (req: Req, res: Res) => void,
  options: { route: (req: Req) => string | undefined },
): (req: Req, res: Res) => void {
  return (req, res) => {
    if (!client.disabled) {
      recordOnEnd(client, req, res, () => {
        try {
          return options.route(req)
        } catch {
          return undefined
        }
      })
    }
    handler(req, res)
  }
}

interface ExpressRequestLike extends RequestLike {
  baseUrl?: string
  route?: { path?: unknown }
}

/**
 * Express middleware recording every request as an operation, named after
 * the route it matched (`req.baseUrl` + `req.route.path`, e.g.
 * `"GET /api/users/:id"`). Register it before the routes:
 *
 * ```ts
 * app.use(expressMiddleware(client))
 * ```
 *
 * A request no route matched (Express's 404) is `unmatched`.
 */
export function expressMiddleware(
  client: Client,
): (req: ExpressRequestLike, res: ResponseLike, next: () => void) => void {
  return (req, res, next) => {
    if (!client.disabled) {
      recordOnEnd(client, req, res, () => {
        const path = req.route?.path
        return typeof path === 'string' ? `${req.baseUrl ?? ''}${path}` : undefined
      })
    }
    next()
  }
}

interface FastifyRequestLike extends RequestLike {
  routeOptions?: { url?: string | undefined }
}
interface FastifyReplyLike {
  statusCode: number
  elapsedTime?: number
}
interface FastifyLike {
  addHook(
    name: 'onResponse',
    hook: (request: FastifyRequestLike, reply: FastifyReplyLike) => Promise<void>,
  ): unknown
  addHook(name: 'onRequestAbort', hook: (request: FastifyRequestLike) => Promise<void>): unknown
}

/**
 * Fastify plugin recording every request as an operation, named after the
 * route it matched (`request.routeOptions.url`, e.g.
 * `"GET /users/:id"`). It applies to the whole instance (it is not
 * encapsulated):
 *
 * ```ts
 * await fastify.register(fastifyPlugin(client))
 * ```
 *
 * A request no route matched is `unmatched`, an aborted one `canceled`.
 */
export function fastifyPlugin(client: Client) {
  const plugin = async (fastify: FastifyLike): Promise<void> => {
    if (client.disabled) return
    const name = (req: FastifyRequestLike): string =>
      operationName(req.method, req.routeOptions?.url)
    fastify.addHook('onResponse', async (request, reply) => {
      client.recordOperation(
        name(request),
        OperationKind.Http,
        outcomeForHttpStatus(reply.statusCode),
        reply.elapsedTime ?? 0,
      )
    })
    fastify.addHook('onRequestAbort', async (request) => {
      client.recordOperation(name(request), OperationKind.Http, Outcome.Canceled, 0)
    })
  }
  // Same as fastify-plugin: register the hooks on the parent instance.
  Object.assign(plugin, { [Symbol.for('skip-override')]: true })
  return plugin
}
