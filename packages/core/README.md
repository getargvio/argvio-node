# @getargvio/argvio

A Node.js SDK for emitting CLI usage telemetry to Argvio's ingest
server, built around a tiered consent model that this package enforces
on the client side. Works standalone for any CLI; see
[`@getargvio/yargs`](https://www.npmjs.com/package/@getargvio/yargs) and
[`@getargvio/commander`](https://www.npmjs.com/package/@getargvio/commander)
for drop-in framework integrations.

> **Status:** pre-v0.1.0. The taxonomy field list and exact wire values
> for `cli.analytics.tier` mirror what the server-side allowlist is
> expected to look like, but have not yet been checked against that
> file directly (see `TODO(schema)` comments in `tier.ts` and
> `taxonomy.ts`). Treat the public API shape as stable, the exact wire
> values as provisional until that's confirmed.

## Install

```sh
npm install @getargvio/argvio
```

Requires Node.js 22+.

## Quickstart

```ts
import { createClient } from '@getargvio/argvio'

const client = createClient(process.env.MYCLI_ARGVIO_KEY ?? '', 'mycli', '1.4.0')
// client is always safe to use, even if construction hit a problem —
// check client.initError if you want to log why it degraded.

client.recordSessionStart()
process.on('exit', () => client.recordSessionEnd())

const start = Date.now()
try {
  await runCommand()
  client.recordExitCode('mycli run', 0)
} catch (err) {
  client.recordExitCode('mycli run', 1)
  client.recordError('mycli run', 'internal')
} finally {
  client.recordLatency('mycli run', Date.now() - start)
  await client.shutdown(3000)
}
```

For yargs or commander, use the dedicated integration packages instead
of wiring this up by hand.

## Error reasons, counters and timings

`recordError` takes an optional third argument, a `reason` from a fixed
vocabulary you define (sent at `Basic`+ as `cli.error.reason`):

```ts
client.recordError('mycli run', 'auth', 'no-token')
```

`recordCounter` counts something specific to your product. Increments are
summed in memory and sent as one data point per name and label:

```ts
client.recordCounter('rules.generated', 1, { label: 'get' })
```

`recordDuration` reports how long something took, in milliseconds. Values
are aggregated in memory into a `cli.measure` histogram (buckets at 1, 5,
10, 50, 100, 500, 1000, 5000, 10000, 60000 and 300000 ms):

```ts
const start = performance.now()
await fetchRules()
client.recordDuration('rules.fetch', performance.now() - start, { label: 'get' })
```

When one label isn't enough, declare a handle with up to three named
dimensions (`MAX_DIMS`) and pass one value per key on each call; each is sent
as a `cli.dim.<key>` attribute, and the server breaks the metric down by any
of them:

```ts
const vulns = client.counter('vulns.found', { dims: ['severity', 'check'] })
vulns.add(1, { severity: 'high', check: 'bola' })
client.duration('scan.run', { dims: ['target'] }).record(elapsedMs, { target: 'openapi' })
```

`client.value` records a quantity once per run (findings per scan, spec
size), sent as the `cli.value` histogram so the server keeps its
distribution and the share of runs that recorded more than zero. Record
zeros too; `unit` is `'1'` (default), `'By'` or `'%'`:

```ts
const perScan = client.value('scan.findings', { dims: ['severity'] })
perScan.record(0, { severity: 'critical' })
```

To declare metrics at module level, before any client exists, use the
top-level `counter`, `duration` and `value`. They return the same handles,
bound lazily to the default client: the one `createClient` returned last
(pass `setAsDefault: false` to leave it alone, as a library should; use
`setDefaultClient` to set or reset it, e.g. in tests). They do nothing until
there is a default client, and when telemetry is disabled:

```ts
import { counter, duration, value } from '@getargvio/argvio'

const vulnsFound = counter('vulns.found', { dims: ['severity', 'check'] })
const scanTime = duration('scan.time', { dims: ['kind'] })
const opsInSpec = value('spec.operations')

vulnsFound.add(1, { severity: 'high', check: 'bola' })
opsInSpec.record(42)

const stop = scanTime.start({ kind: 'openapi' })
try {
  await scan()
} finally {
  stop() // records the elapsed time, once
}

// Dimension values only known at the end:
const stopLate = scanTime.startLate()
const kind = await scan()
stopLate({ kind })
```

> **Warning: counters, timings and their dimensions are accepted at the
> anonymous tier.** They are sent at every tier, including `Anonymous` and in
> CI, with no consent choice made. Names, labels and dimensions must be fixed
> identifiers chosen in
> code, **never user input, file paths, host names, URLs, tokens or
> anything derived from them**. The SDK does not scrub them.

Reasons, counter and timing names, counter and timing labels, and dimension
keys and values must match
`^[a-z0-9][a-z0-9._-]*$` and be at most 64 bytes; anything else is
dropped, not scrubbed. A counter increment `n` must be a positive integer,
and a duration `ms` a finite number greater than zero.

## Long-running commands (service mode)

A command that runs for hours or days (`serve`, a daemon, a watcher) is
reported as a **service run** instead of a command. A command span sent at
exit would show nothing while it runs, nothing if it is killed, and skew
command latency.

```ts
const service = client.startService('mycli serve', { heartbeatIntervalMs: 15 * 60_000 })
try {
  await server.listen({ signal })
  await service.stop(StopReason.Shutdown, 0)
} catch (err) {
  await service.stop(stopReasonFor(err), 1) // an AbortError is a graceful shutdown
  throw err
}
```

With commander or yargs, pass `services: ['serve']` to `instrumentCommander` /
`instrumentYargs` and the integration does this for you.

| Event                   | When                                          | Carries                                                                                                                                                   |
| ----------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli.service.started`   | once                                          | command, heartbeat interval, deployment kind (`kubernetes`, `container`, `systemd`, `launchd`, `unmanaged`; see `detectDeployment`, or pass `deployment`) |
| `cli.service.heartbeat` | every interval (default 15 min, 1 min to 1 h) | uptime; at `Tier.Basic`+ current and peak resident memory and CPU time                                                                                    |
| `cli.service.stopped`   | on `stop()`                                   | uptime, stop reason, exit code; at `Tier.Basic`+ peak memory and CPU time                                                                                 |

Each lifecycle event is flushed when sent. The heartbeat timer is `unref`'d,
so it never keeps the process alive. A process killed before `stop()` stops
sending heartbeats, and the server counts it as lost after three intervals.

At each heartbeat the client calls its `consentProvider` again: a lower tier
applies to every record from then on, a higher one takes a restart.

In containers, whose file system (and stored install ID) is lost on restart,
set `ARGVIO_INSTALL_ID` to a UUID that stays the same for the deployment.

Metrics are exported as deltas, so a process that exports every period never
has the same count added twice.

### Settings and gauges

Send a snapshot of the service's settings when it starts, and again after a
configuration reload, and sample readings at every heartbeat:

```ts
const service = client.startService('mycli serve', {
  settings: { storage: 'postgres', tls: 'on' },
  gauges: { 'conns.open': { read: () => pool.size } },
})
// after a reload:
service.reportSettings({ storage: 'sqlite', tls: 'off' })
```

> **Settings are sent at every tier.** Keys and values must be fixed
> identifiers from code (`^[a-z0-9][a-z0-9._-]*$`, 64 characters): a backend
> name, `on`/`off`, a mode. Never a path, host, URL, port, user-typed size or
> secret. Invalid entries are dropped, and only the first 32 settings by key
> are sent.

A gauge's reading is recorded as a `cli.value` data point at every heartbeat
(units `'1'`, `'By'` or `'%'`), so the server reports its distribution over
the service's life. Negative, non-finite or throwing readings are skipped.

### Operations

A long-running process handles many operations: HTTP routes, RPC methods,
jobs. `recordOperation` aggregates them in the process (a histogram per name,
kind and outcome, exported periodically), so a call per request is cheap and
never sends one record per request:

```ts
client.recordOperation('job.reindex', OperationKind.Job, Outcome.Ok, elapsedMs)
```

HTTP servers get it for free, with the route template as the name:

```ts
app.use(expressMiddleware(client)) // Express: req.baseUrl + req.route.path
await fastify.register(fastifyPlugin(client)) // Fastify: request.routeOptions.url
http.createServer(httpHandler(client, handler, { route: (req) => matchedTemplate(req) }))
```

> **Operation names are templates.** They are accepted at every tier, so a
> name must come from the product's code or router (`GET /users/:id`), never a
> concrete path or query string. Names failing the server's pattern are
> dropped; past 200 distinct names in a process, new ones are recorded as
> `other`. Requests that match no route are recorded as `unmatched`.

The outcome is `ok`, `client_error` (4xx), `server_error` (5xx) or `canceled`
(the client went away). At `Tier.Basic`+ each data point carries the install
ID, so the server can count the installs using each operation.

## Outcome of a command

A non-zero exit code counts as a failure by default. A scanner or a linter
also exits non-zero to say it found something, often with the same code as
when it breaks, so each CLI can decide with the `outcome` option of the yargs
and commander packages:

```ts
instrumentCommander(program, client, {
  outcome: ({ error }) => (error instanceof FindingsError ? CommandOutcome.Success : undefined), // the exit code decides
})
```

A run declared a success records no error and doesn't count in the error rate.
Its exit code is still reported. Without those packages, set `outcome` in
`recordCommand`.

## Steps of a command

A command that does several distinct things (the checks of a scan, the phases
of a build) can report each one, so a trace of the run shows what it did, how
long each part took and how it ended:

```ts
client.recordStep({
  name: 'jwt.alg_none',
  status: StepStatus.Ok, // or Skipped, Error with a reason
  startMs,
  durationMs: Date.now() - startMs,
  runs: 12, // one step over 12 items, reported once
  findings: ['jwt-alg-none'],
  cleanFindings: ['jwt-weak-secret'],
})
```

Each step is a `cli.step.<name>` span under the command's own span. Record
steps before the command ends (the yargs and commander packages record the
command for you). At most 400 are sent per command, so report a step repeated
over many items once, with `runs`.

> **Steps are accepted at every tier**, anonymous included, like counters.
> Names, reasons and findings must be identifiers fixed in your code, never
> user input. Values that don't match `^[a-z0-9][a-z0-9._-]*$` are dropped.

## Config customization and auth state

Two facts only your CLI knows can be reported on the session start event, at
`Basic`+, as `createClient` options. Each is a value, or a callback that runs
once when `recordSessionStart` is called (useful when the config or
credentials are loaded after the client is created):

```ts
import { AuthState, createClient } from '@getargvio/argvio'

const client = createClient(apiKey, 'mycli', '1.4.0', {
  // How many config keys differ from their defaults: a count, nothing else.
  configCustomizedCount: () => countNonDefaultKeys(config),
  // `AuthState.Authenticated`, `Anonymous` or `Unknown`.
  authState: () => (token ? AuthState.Authenticated : AuthState.Anonymous),
})
```

They are sent as `cli.config.customized_count` (a whole number, clamped to
0 to 1000) and `cli.auth.state`. Leave an option out to send nothing. A
callback that throws, or a value that isn't a number or one of the three
states, is dropped and the attribute omitted; telemetry never breaks your CLI.

> **Never pass key names or values, a user name, email, account ID or
> token.** The count is only a number and the auth state only one of
> `authenticated`, `anonymous` or `unknown`. The SDK checks the shape, not
> what you mean by it.

## Consent tiers

Every signal this SDK emits carries a `cli.analytics.tier` attribute
and is shaped by the tier the current session resolved to:

| Tier                  | Adds                                                                                                                                          |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `Anonymous` (default) | aggregate invocation/session/exit counts only, no identifiers; vendor counters and command steps                                              |
| `Basic`               | command path, names of the flags set and left at their default, session and install IDs, error types and reasons, config count and auth state |
| `Full`                | reserved: nothing beyond `Basic` in this SDK                                                                                                  |
| `OptIn`               | raw error messages and stack traces, via `client.optIn()` only                                                                                |

The SDK enforces this client-side — it is structurally difficult to
call a lower-tier method with a higher-tier field (e.g. `recordError`
has no parameter for a stack trace at all; that only exists on the
`OptInScope` returned by `client.optIn()`, which itself only returns
something usable at `Tier.OptIn`). Server-side allowlist stripping is a
backstop, not the primary mechanism. See [docs/consent.md](docs/consent.md)
for the full model.

## Disabling telemetry

```ts
const client = createClient(apiKey, 'mycli', '1.4.0', { disabled: true })
```

or set `ARGVIO_DISABLED=1`. Either produces a `Client` that performs
**zero network calls** and adds negligible overhead.

The `DO_NOT_TRACK` environment variable ([convention](https://do-not-track.dev))
is also honored automatically. Running in CI (common CI env vars
detected automatically via `isCI()`) does not disable telemetry by
default — pair `EnvConsentProvider` with `chainProviders` to cap CI runs
at `Tier.Anonymous` instead.

## Reliability

No exported method throws under any input (bad options, network
failure, malformed consent config, unreachable endpoint) — every one is
wrapped so a bug here degrades to a no-op instead of crashing the host
CLI. `flush`/`shutdown` are idempotent and bounded by a timeout you
control.

## Design notes

- **Default OTLP transport is HTTP, not gRPC** (`options.transport`
  defaults to `'http'`). This avoids pulling `@grpc/grpc-js` into every
  consumer's dependency tree by default; pass `transport: 'grpc'` if
  you need gRPC.
- **`ConsentProvider.resolve()` is synchronous**, not
  `async (...) => ...`. `createClient` is a synchronous factory (never
  returns a `Promise`), so consent resolution has to be synchronous and
  fast too — see [docs/consent.md](docs/consent.md#why-resolve-is-synchronous).
- **Options are a plain object** (`ClientOptions`) rather than a
  builder pattern — object literals and optional properties already
  cover the need.
- **`createClient` never throws** and returns `client.initError`
  instead.

## Documentation

- [docs/consent.md](docs/consent.md) — the tier model in depth
- [`@getargvio/yargs`](https://www.npmjs.com/package/@getargvio/yargs) — yargs integration
- [`@getargvio/commander`](https://www.npmjs.com/package/@getargvio/commander) — commander integration

## License

MIT — see [LICENSE](../../LICENSE).
