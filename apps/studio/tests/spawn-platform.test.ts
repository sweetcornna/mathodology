import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnLines } from '../src/main/agents/base'

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(), ...mocks
}))

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('platform-specific protocol cancellation', () => {
  it.each(['win32', 'darwin'] as const)('begins cancellation on %s before the protocol can close the root', async (platform) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }))
    const child = Object.assign(new EventEmitter(), {
      pid: 12345, exitCode: null as number | null, signalCode: null,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn()
    })
    const order: string[] = []
    const killer = Object.assign(new EventEmitter(), { kill: vi.fn(), unref: vi.fn() })
    mocks.spawn.mockImplementation((command: string) => {
      if (command === 'taskkill') {
        expect(child.exitCode).toBeNull()
        order.push('kill tree')
        return killer
      }
      return child
    })
    const turn = spawnLines('mock-agent', [], '/project', {}, () => undefined)
    turn.beginStop()
    order.push('protocol interrupt')
    child.exitCode = 0
    // `close` ends the test without delivering a real OS signal for the synthetic PID.
    child.emit('close', 0, null)
    await turn.exited
    if (platform === 'win32') {
      expect(order).toEqual(['kill tree', 'protocol interrupt'])
      expect(mocks.spawn).toHaveBeenCalledWith('taskkill', ['/pid', '12345', '/t', '/f'], expect.objectContaining({ windowsHide: true }))
    } else {
      expect(order).toEqual(['protocol interrupt'])
      expect(mocks.spawn.mock.calls.some(([command]) => command === 'taskkill')).toBe(false)
    }
    turn.beginStop()
    expect(mocks.spawn.mock.calls.filter(([command]) => command === 'taskkill')).toHaveLength(platform === 'win32' ? 1 : 0)
  })
})

it('falls back once if taskkill times out', async () => {
  const { killTree } = await import('../src/main/agents/supervisor')
  vi.useFakeTimers()
  try {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }))
    const killer = Object.assign(new EventEmitter(), { kill: vi.fn(), unref: vi.fn() })
    mocks.spawn.mockReturnValueOnce(killer)
    const child = { pid: 12345, kill: vi.fn() }
    killTree(child as unknown as import('node:child_process').ChildProcess, 'SIGTERM')
    vi.advanceTimersByTime(5000)
    killer.emit('exit', null)
    expect(killer.kill).toHaveBeenCalledOnce()
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
  } finally {
    vi.useRealTimers()
  }
})
