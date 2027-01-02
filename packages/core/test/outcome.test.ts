import { afterEach, describe, expect, it } from 'vitest'

import {
  CommandOutcome,
  decideOutcome,
  errorExitCode,
  isVerdict,
  processExitCode,
  runCommandEnd,
  VerdictError,
} from '../src/index.js'

const exit = { commandPath: 'mycli scan', error: new Error('boom') }

afterEach(() => {
  process.exitCode = undefined
})

describe('isVerdict', () => {
  it('follows causes', () => {
    expect(isVerdict(new Error('scan', { cause: new VerdictError() }))).toBe(true)
    expect(isVerdict(new Error('scan', { cause: new Error('broke') }))).toBe(false)
  })

  it('never throws on what is not a readable error', () => {
    const looping = new Error('loop')
    looping.cause = looping
    const unreadable = Object.defineProperty(new Error('x'), 'cause', {
      get: () => {
        throw new Error('bug')
      },
    })
    for (const value of [undefined, null, 'boom', 1, looping, unreadable]) {
      expect(isVerdict(value)).toBe(false)
    }
  })
})

describe('decideOutcome', () => {
  it('applies verdict codes only to a run with no error', () => {
    expect(decideOutcome(undefined, { commandPath: 'x', exitCode: 1 }, [1])).toBe(
      CommandOutcome.Success,
    )
    expect(decideOutcome(undefined, { ...exit, exitCode: 1 }, [1])).toBeUndefined()
  })
})

describe('errorExitCode', () => {
  it.each([undefined, () => undefined, () => 0, () => 1.5, () => NaN])('falls back to 1', (fn) => {
    expect(errorExitCode(fn, exit)).toBe(1)
  })

  it('never throws', () => {
    const buggy = () => {
      throw new Error('bug')
    }
    expect(errorExitCode(buggy, exit)).toBe(1)
  })
})

describe('processExitCode', () => {
  it('is the code set since the given one', () => {
    process.exitCode = 3
    expect(processExitCode(undefined)).toBe(3)
    expect(processExitCode(3)).toBe(0)
  })
})

describe('runCommandEnd', () => {
  it('never throws', () => {
    expect(() => runCommandEnd(undefined, 'x')).not.toThrow()
    expect(() =>
      runCommandEnd(() => {
        throw new Error('bug')
      }, 'x'),
    ).not.toThrow()
  })
})
