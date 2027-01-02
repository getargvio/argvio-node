import { afterEach, describe, expect, it, vi } from 'vitest'
import { Command } from 'commander'
import {
  CommandOutcome,
  createClient,
  ErrorCategory,
  StaticProvider,
  StepStatus,
  Tier,
  VerdictError,
} from '@getargvio/argvio'

import { instrumentCommander, markVerdict } from '../src/index.js'
import type { CommanderHookOptions } from '../src/index.js'

function setup(action: (program: Command) => unknown, options: CommanderHookOptions = {}) {
  const client = createClient('key', 'testcli', '1.0.0', {
    endpoint: 'http://127.0.0.1:1',
    consentProvider: new StaticProvider(Tier.Basic),
    exportTimeoutMs: 50,
  })
  const program = new Command().name('testcli')
  const scan = program
    .command('scan')
    .option('--deep')
    .action(async () => {
      await action(program)
    })
  instrumentCommander(program, client, options)
  return {
    client,
    program,
    scan,
    invocation: vi.spyOn(client, 'recordCommandInvocation'),
    command: vi.spyOn(client, 'recordCommand'),
    error: vi.spyOn(client, 'recordError'),
    step: vi.spyOn(client, 'recordStep'),
  }
}

async function run(program: Command, ...args: string[]): Promise<void> {
  await program.parseAsync(args, { from: 'user' }).catch(() => {})
}

afterEach(() => {
  process.exitCode = undefined
})

describe('verdicts', () => {
  const exit = (code: number) => () => {
    process.exitCode = code
  }
  const fail = (err: Error) => () => {
    throw err
  }
  const buggy = () => {
    throw new Error('bug')
  }

  it.each<{
    name: string
    marked?: number[]
    action: () => void
    options?: CommanderHookOptions
    outcome?: CommandOutcome
    code: number
    errors: number
  }>([
    {
      name: 'marked code',
      marked: [1, 3],
      action: exit(3),
      outcome: 'success',
      code: 3,
      errors: 0,
    },
    { name: 'other code', marked: [1], action: exit(2), code: 2, errors: 1 },
    { name: 'nothing marked', action: exit(1), code: 1, errors: 1 },
    {
      name: 'a thrown error is not a marked code',
      marked: [1],
      action: fail(new Error('boom')),
      code: 1,
      errors: 1,
    },
    {
      name: 'a VerdictError',
      action: fail(new VerdictError('no match')),
      outcome: 'success',
      code: 1,
      errors: 0,
    },
    {
      name: 'an error caused by a VerdictError',
      action: fail(new Error('scan', { cause: new VerdictError() })),
      outcome: 'success',
      code: 1,
      errors: 0,
    },
    {
      name: 'outcome wins',
      marked: [1],
      action: exit(1),
      options: { outcome: () => CommandOutcome.Failure },
      outcome: 'failure',
      code: 1,
      errors: 1,
    },
    {
      name: 'exit code of an error',
      action: fail(new Error('boom')),
      options: { exitCode: () => 2 },
      code: 2,
      errors: 1,
    },
    {
      name: 'throwing exitCode',
      action: fail(new Error('boom')),
      options: { exitCode: buggy },
      code: 1,
      errors: 1,
    },
    {
      name: 'zero exit code',
      action: fail(new Error('boom')),
      options: { exitCode: () => 0 },
      code: 1,
      errors: 1,
    },
    {
      name: 'throwing commandEnd',
      action: exit(0),
      options: { commandEnd: buggy },
      code: 0,
      errors: 0,
    },
  ])('$name', async ({ marked, action, options, outcome, code, errors }) => {
    const { program, scan, command, error } = setup(action, options)
    markVerdict(scan, ...(marked ?? []))

    await run(program, 'scan')

    expect(command).toHaveBeenCalledTimes(1)
    expect(command.mock.calls[0]?.[0]).toMatchObject({ path: 'testcli scan', exitCode: code })
    expect(command.mock.calls[0]?.[0].outcome).toBe(outcome)
    expect(error).toHaveBeenCalledTimes(errors)
  })

  it('ignores an exit code set before the run', async () => {
    const { program, command } = setup(() => {})
    process.exitCode = 4

    await run(program, 'scan')

    expect(command.mock.calls[0]?.[0].exitCode).toBe(0)
  })

  it('never throws on a bad command', () => {
    expect(() => markVerdict(undefined as unknown as Command, 1)).not.toThrow()
  })
})

describe('commandEnd', () => {
  it.each([
    { name: 'return', action: () => {} },
    {
      name: 'throw',
      action: () => {
        throw new Error('boom')
      },
    },
  ])('runs once, before the command is recorded ($name)', async ({ action }) => {
    const ended: string[] = []
    const { client, program, command, step } = setup(action, {
      commandEnd: (path) => {
        ended.push(path)
        client.recordStep({ name: 'gathered', status: StepStatus.Ok, durationMs: 1 })
      },
    })

    await run(program, 'scan')

    expect(ended).toEqual(['testcli scan'])
    expect(step.mock.invocationCallOrder[0]).toBeLessThan(command.mock.invocationCallOrder[0] ?? 0)
  })

  it('does not let a rejected promise escape', async () => {
    const { program, command } = setup(() => {}, {
      commandEnd: async () => {
        throw new Error('bug')
      },
    })

    await run(program, 'scan')

    expect(command).toHaveBeenCalledTimes(1)
  })
})

describe('a command that runs another one', () => {
  const boom = new Error('boom')
  const delegating = (scan: () => void, after?: Error) => {
    const cli = setup(scan)
    const delegate = (name: string, parse: () => Promise<unknown>) =>
      cli.program.command(name).action(async () => {
        await parse()
        if (after) throw after
      })
    delegate('auto', () => cli.program.parseAsync(['scan', '--deep'], { from: 'user' }))
    delegate('direct', () => cli.scan.parseAsync(['--deep'], { from: 'user' }))
    return cli
  }

  it.each(['auto', 'direct'])('is recorded once, as the one it ran (%s)', async (name) => {
    const { program, invocation, command, error } = delegating(() => {})

    await run(program, name)
    await run(program, name)

    expect(invocation).toHaveBeenCalledTimes(2)
    expect(command).toHaveBeenCalledTimes(2)
    for (const [result] of command.mock.calls) {
      expect(result).toMatchObject({ path: 'testcli scan', flagNames: ['deep'], exitCode: 0 })
    }
    expect(error).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: 'the command it ran fails',
      scan: () => {
        throw boom
      },
      after: undefined,
    },
    { name: 'the caller fails afterwards', scan: () => {}, after: boom },
  ])('records one failure when $name', async ({ scan, after }) => {
    const { program, command, error } = delegating(scan, after)

    await run(program, 'auto')

    expect(command).toHaveBeenCalledTimes(1)
    expect(command.mock.calls[0]?.[0]).toMatchObject({ path: 'testcli scan', exitCode: 1 })
    expect(error).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith('testcli scan', ErrorCategory.Unknown, undefined)
  })

  it('records the commands run by a service', async () => {
    const cli = setup(() => {}, { services: ['serve'] })
    cli.program.command('serve').action(async () => {
      await cli.program.parseAsync(['scan'], { from: 'user' })
    })
    const service = vi.spyOn(cli.client, 'startService')

    await run(cli.program, 'serve')

    expect(service).toHaveBeenCalledTimes(1)
    expect(cli.command).toHaveBeenCalledTimes(1)
    expect(cli.command.mock.calls[0]?.[0]).toMatchObject({ path: 'testcli scan' })
  })
})
