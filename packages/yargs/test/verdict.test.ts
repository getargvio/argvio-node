import { afterEach, describe, expect, it, vi } from 'vitest'
import yargs from 'yargs'
import type { Argv } from 'yargs'
import {
  createClient,
  ErrorCategory,
  StaticProvider,
  StepStatus,
  Tier,
  VerdictError,
} from '@getargvio/argvio'
import type { CommandOutcome } from '@getargvio/argvio'

import { instrumentYargs } from '../src/index.js'
import type { YargsHookOptions } from '../src/index.js'

function setup(action: () => unknown, options: YargsHookOptions = {}) {
  const client = createClient('key', 'testcli', '1.0.0', {
    endpoint: 'http://127.0.0.1:1',
    consentProvider: new StaticProvider(Tier.Basic),
    exportTimeoutMs: 50,
  })
  const parser: Argv = yargs([])
    .scriptName('testcli')
    .command(
      ['scan', 's'],
      'scan',
      (b) => b.option('deep', { type: 'boolean' }),
      async () => {
        await action()
      },
    )
    .command('auto', 'auto', {}, async () => {
      await parser.parseAsync(['scan', '--deep'])
    })
  instrumentYargs(parser, client, { onFail: () => {}, ...options })
  return {
    client,
    parser,
    invocation: vi.spyOn(client, 'recordCommandInvocation'),
    command: vi.spyOn(client, 'recordCommand'),
    error: vi.spyOn(client, 'recordError'),
    step: vi.spyOn(client, 'recordStep'),
  }
}

async function run(parser: Argv, ...args: string[]): Promise<void> {
  await Promise.resolve(parser.parseAsync(args)).catch(() => {})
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

  it.each<{
    name: string
    typed?: string
    action: () => void
    options?: YargsHookOptions
    outcome?: CommandOutcome
    code: number
    errors: number
  }>([
    {
      name: 'marked code',
      action: exit(3),
      options: { verdicts: { scan: [1, 3] } },
      outcome: 'success',
      code: 3,
      errors: 0,
    },
    {
      name: 'marked code through an alias',
      typed: 's',
      action: exit(1),
      options: { verdicts: { scan: [1] } },
      outcome: 'success',
      code: 1,
      errors: 0,
    },
    {
      name: 'other code',
      action: exit(2),
      options: { verdicts: { scan: [1] } },
      code: 2,
      errors: 1,
    },
    { name: 'nothing marked', action: exit(1), code: 1, errors: 1 },
    {
      name: 'a thrown error is not a marked code',
      action: fail(new Error('boom')),
      options: { verdicts: { scan: [1] } },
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
      name: 'exit code of an error',
      action: fail(new Error('boom')),
      options: { exitCode: () => 2 },
      code: 2,
      errors: 1,
    },
  ])('$name', async ({ typed = 'scan', action, options, outcome, code, errors }) => {
    const { parser, command, error } = setup(action, options)

    await run(parser, typed)

    expect(command).toHaveBeenCalledTimes(1)
    expect(command.mock.calls[0]?.[0].exitCode).toBe(code)
    expect(command.mock.calls[0]?.[0].outcome).toBe(outcome)
    expect(error).toHaveBeenCalledTimes(errors)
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
    const { client, parser, command, step } = setup(action, {
      commandEnd: (path) => {
        ended.push(path)
        client.recordStep({ name: 'gathered', status: StepStatus.Ok, durationMs: 1 })
      },
    })

    await run(parser, 'scan')

    expect(ended).toEqual(['testcli scan'])
    expect(step.mock.invocationCallOrder[0]).toBeLessThan(command.mock.invocationCallOrder[0] ?? 0)
  })
})

describe('a parse made by a command', () => {
  it('records the run once, as the command the user ran', async () => {
    const { parser, invocation, command, error } = setup(() => {})

    await run(parser, 'auto')
    await run(parser, 'auto')

    expect(invocation).toHaveBeenCalledTimes(2)
    expect(command).toHaveBeenCalledTimes(2)
    for (const [result] of command.mock.calls) {
      expect(result).toMatchObject({ path: 'testcli auto', exitCode: 0 })
    }
    expect(error).not.toHaveBeenCalledWith('testcli auto', ErrorCategory.Unknown, undefined)
  })
})
